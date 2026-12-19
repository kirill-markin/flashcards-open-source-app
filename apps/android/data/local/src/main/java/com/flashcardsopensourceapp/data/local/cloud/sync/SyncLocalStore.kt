package com.flashcardsopensourceapp.data.local.cloud.sync

import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.ai.store.AiGuestDraftTransfers
import com.flashcardsopensourceapp.data.local.cloud.FirstCardAdditionAccount
import com.flashcardsopensourceapp.data.local.cloud.recordCardAdditionGuideRefresh
import java.time.Instant
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestUpgradeState
import com.flashcardsopensourceapp.data.local.cloud.identity.WorkspaceIdentityLocalStore
import com.flashcardsopensourceapp.data.local.cloud.identity.forkedCardId
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapEntry
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemotePushAcknowledgement
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteReviewHistoryEvent
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteSyncChange
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.database.entities.DeckEntity
import com.flashcardsopensourceapp.data.local.database.entities.PracticeAnswerEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewDeferralEntity
import com.flashcardsopensourceapp.data.local.database.entities.reviewModeOwnerKey
import com.flashcardsopensourceapp.data.local.database.sync.ReviewDeferralSnapshot
import com.flashcardsopensourceapp.data.local.database.sync.practiceRejectedKey
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.database.entities.SyncStateEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceSchedulerSettingsEntity
import com.flashcardsopensourceapp.data.local.model.ai.StoredGuestAiSession
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCardMaintenanceAttempt
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.isSameCloudService
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkSelection
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.sync.CloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.model.sync.CloudAuthenticatedAccountIdentity
import com.flashcardsopensourceapp.data.local.model.sync.PersistedOutboxEntry
import com.flashcardsopensourceapp.data.local.model.sync.ReviewEventSyncPayload
import com.flashcardsopensourceapp.data.local.model.sync.SyncEntityType
import com.flashcardsopensourceapp.data.local.model.sync.SyncOperationPayload
import com.flashcardsopensourceapp.data.local.repository.progress.cache.LocalProgressCacheStore
import com.flashcardsopensourceapp.data.local.repository.cloudsync.account.resolveLinkedCredentialRecoveryPreferredWorkspaceIdOrNull
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.missingGuestReviewOwners
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.reviewModeOwnerForWorkspace
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.verifiedUpgradeGuestId
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.runLocalOutboxMutationTransaction
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.buildClientWorkspaceReplicaId
import com.flashcardsopensourceapp.data.local.repository.media.sha256Hex
import com.flashcardsopensourceapp.data.local.repository.shared.TimeProvider
import com.flashcardsopensourceapp.data.local.review.ReviewPreferencesStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

/*
 Keep Android bootstrap and sync application aligned with:
 - apps/ios/Flashcards/Flashcards/CloudSync/CloudSyncRunner.swift
 - apps/ios/Flashcards/Flashcards/LocalDatabase+Sync.swift
 */

internal data class ReviewSyncScope(
    val workspaceId: String,
    val installationId: String,
    val apiBaseUrl: String,
    val userId: String,
    val accountState: CloudAccountState,
    val authenticatedIdentity: CloudAuthenticatedAccountIdentity?
) {
    init {
        require(workspaceId.isNotBlank() && installationId.isNotBlank() && userId.isNotBlank()) {
            "Review sync requires a workspace, installation and account."
        }
        if (authenticatedIdentity != null) {
            check(accountState == CloudAccountState.LINKED && userId in authenticatedIdentity.linkedAccountIds &&
                authenticatedIdentity.canonicalAccountId in authenticatedIdentity.linkedAccountIds &&
                authenticatedIdentity.originalClientUserId in authenticatedIdentity.linkedAccountIds
            ) { "Review sync requires the linked user and canonical account to share verified membership." }
        }
    }

    fun snapshotScope(previous: String?): String {
        val owner = JSONArray(listOf(apiBaseUrl, installationId, workspaceId, accountState.name, userId))
        val key = sha256Hex(owner.toString().toByteArray())
        // A response without membership metadata cannot undo a verified account union.
        val identity = authenticatedIdentity ?: return previous?.takeIf { it.startsWith("$key:") } ?: key
        val membership = JSONArray(listOf(identity.canonicalAccountId, identity.linkedAccountIds.distinct().sorted()))
        return "$key:${sha256Hex(membership.toString().toByteArray())}"
    }

    suspend fun requireOwner(preferences: CloudPreferencesStore): String {
        val settings = preferences.requirePersistedCloudSettings()
        check(preferences.currentServerConfiguration().apiBaseUrl == apiBaseUrl &&
            settings.installationId == installationId && settings.cloudState == accountState &&
            (settings.activeWorkspaceId ?: settings.linkedWorkspaceId) == workspaceId &&
            (settings.linkedUserId == userId || (accountState == CloudAccountState.GUEST && settings.linkedUserId == null &&
                preferences.verifiedUpgradeGuestId(workspaceId) == userId))
        ) { "Account, server or workspace changed during review sync." }
        return reviewModeOwnerKey(settings.copy(linkedUserId = userId), apiBaseUrl)
    }
}

class SyncLocalStore(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    reviewPreferencesStore: ReviewPreferencesStore,
    localProgressCacheStore: LocalProgressCacheStore,
    timeProvider: TimeProvider,
    private val guestDrafts: AiGuestDraftTransfers? = null
) {
    private val reviewHistoryChangePublisher = ReviewHistoryChangePublisher()
    private var onGuestMerged: (suspend (apiBaseUrl: String, guestId: String, userId: String) -> Unit)? = null

    fun bindGuestMerge(handler: suspend (apiBaseUrl: String, guestId: String, userId: String) -> Unit) {
        onGuestMerged = handler
    }

    private val outboxLocalStore = SyncOutboxLocalStore(
        database = database,
        preferencesStore = preferencesStore,
        timeProvider = timeProvider
    )
    private val syncStateLocalStore = SyncStateLocalStore(database = database)
    private val hotStateLocalStore = SyncHotStateLocalStore(
        database = database,
        outboxLocalStore = outboxLocalStore
    )
    private val bootstrapLocalStore = SyncBootstrapLocalStore(
        database = database,
        preferencesStore = preferencesStore,
        outboxLocalStore = outboxLocalStore,
        hotStateLocalStore = hotStateLocalStore,
        timeProvider = timeProvider
    )
    private val reviewHistoryLocalStore = SyncReviewHistoryLocalStore(
        database = database,
        localProgressCacheStore = localProgressCacheStore,
        reviewHistoryChangePublisher = reviewHistoryChangePublisher
    )
    private val workspaceIdentityLocalStore = WorkspaceIdentityLocalStore(
        database = database,
        outboxLocalStore = outboxLocalStore,
        preferencesStore = preferencesStore,
        reviewPreferencesStore = reviewPreferencesStore,
        localProgressCacheStore = localProgressCacheStore,
        reviewHistoryChangePublisher = reviewHistoryChangePublisher
    )

    fun observeReviewHistoryChangedEvents(): Flow<ReviewHistoryChangedEvent> {
        return reviewHistoryChangePublisher.observeReviewHistoryChangedEvents()
    }

    fun beginReviewHistoryChangeBatch() {
        reviewHistoryChangePublisher.beginReviewHistoryChangeBatch()
    }

    fun flushReviewHistoryChangeBatch() {
        reviewHistoryChangePublisher.flushReviewHistoryChangeBatch()
    }

    fun discardReviewHistoryChangeBatch() {
        reviewHistoryChangePublisher.discardReviewHistoryChangeBatch()
    }

    internal suspend fun nextCardMutationTime(card: CardEntity, eventTimeMillis: Long): Long =
        outboxLocalStore.nextCardMutationTime(card, eventTimeMillis)

    suspend fun enqueueCardUpsert(card: CardEntity, tags: List<String>, affectsReviewSchedule: Boolean) {
        enqueueCardUpsert(
            card = card,
            tags = tags,
            affectsReviewSchedule = affectsReviewSchedule,
            status = null,
            statusOnly = false,
            reviewScheduleCardDelta = null,
            cardAdditionOwner = null
        )
    }

    internal suspend fun enqueueCardUpsert(
        card: CardEntity,
        tags: List<String>,
        affectsReviewSchedule: Boolean,
        status: CardStatus?,
        statusOnly: Boolean,
        reviewScheduleCardDelta: Int?,
        cardAdditionOwner: String?
    ) {
        outboxLocalStore.enqueueCardUpsert(
            card = card,
            tags = tags,
            affectsReviewSchedule = affectsReviewSchedule,
            status = status,
            statusOnly = statusOnly,
            reviewScheduleCardDelta = reviewScheduleCardDelta,
            cardAdditionOwner = cardAdditionOwner
        )
    }

    suspend fun enqueueDeckUpsert(deck: DeckEntity) {
        outboxLocalStore.enqueueDeckUpsert(deck = deck)
    }

    internal suspend fun enqueueGuestDemoCleanup(
        card: CardEntity,
        expectedVersion: SyncOperationPayload.GuestDemoCleanup
    ) {
        outboxLocalStore.enqueueGuestDemoCleanup(card = card, expectedVersion = expectedVersion)
    }

    suspend fun enqueueWorkspaceSchedulerSettingsUpsert(settings: WorkspaceSchedulerSettingsEntity) {
        outboxLocalStore.enqueueWorkspaceSchedulerSettingsUpsert(settings = settings)
    }

    suspend fun enqueueReviewEventAppend(reviewLog: ReviewLogEntity) {
        outboxLocalStore.enqueueReviewEventAppend(reviewLog = reviewLog)
    }

    internal suspend fun saveReviewDeferral(deferral: ReviewDeferralEntity): Boolean = withContext(Dispatchers.IO) {
        runLocalOutboxMutationTransaction(database, preferencesStore) {
            val owner = preferencesStore.reviewModeOwnerForWorkspace(database, deferral.workspaceId)
            val replica = buildClientWorkspaceReplicaId(deferral.workspaceId, preferencesStore.currentCloudSettings().installationId)
            require(deferral.ownerKey == owner && deferral.lastModifiedByReplicaId == replica &&
                deferral.deletedAtMillis == null && requireNotNull(deferral.deferredUntilMillis) > deferral.clientUpdatedAtMillis
            ) { "Review deferral does not match the active owner, replica or deadline." }
            val previous = database.reviewModeDao().loadDeferral(owner, deferral.workspaceId, deferral.cardId)
            if (previous?.lastOperationId == deferral.lastOperationId ||
                database.outboxDao().hasOutboxEntry(deferral.lastOperationId)
            ) return@runLocalOutboxMutationTransaction false
            if (previous != null) {
                // Published timestamps can be ahead of the actual tap after a clock correction.
                val authoredAt = outboxLocalStore.pendingDeferralTime(previous)
                if (authoredAt != null && previous.deletedAtMillis == null &&
                    previous.fsrsLastReviewedAtMillis == deferral.fsrsLastReviewedAtMillis &&
                    (previous.maintenanceRevision ?: 0L) == (deferral.maintenanceRevision ?: 0L) &&
                    compareDeferralVersions(deferral, previous.copy(clientUpdatedAtMillis = authoredAt)) <= 0
                ) return@runLocalOutboxMutationTransaction false
            }
            database.reviewModeDao().upsertDeferral(deferral)
            outboxLocalStore.enqueueReviewDeferralUpsert(deferral)
            true
        }
    }

    internal suspend fun savePracticeAnswer(answer: PracticeAnswerEntity): Boolean = withContext(Dispatchers.IO) {
        runLocalOutboxMutationTransaction(database, preferencesStore) {
            val owner = preferencesStore.reviewModeOwnerForWorkspace(database, answer.workspaceId)
            require(answer.ownerKey == owner && answer.practiceSequenceId == null && answer.answeredAtServerIso == null) {
                "Local practice answer does not match the active owner or already has a server receipt."
            }
            val inserted = database.reviewModeDao().savePracticeAnswers(owner, answer.workspaceId, listOf(answer)) == 1
            if (inserted) outboxLocalStore.enqueuePracticeAnswerAppend(answer)
            inserted
        }
    }

    suspend fun loadOutboxEntries(workspaceId: String): List<PersistedOutboxEntry> {
        return outboxLocalStore.loadOutboxEntries(workspaceId = workspaceId)
    }

    internal suspend fun claimOutboxPushBatch(
        workspaceId: String,
        retainedAcknowledgements: Set<String>,
        scope: OutboxPushScope,
        guideAccount: FirstCardAdditionAccount?,
        deferredGuideOwners: Set<String>
    ): ClaimedOutboxBatch = claimOutboxPushBatch(
        workspaceId, retainedAcknowledgements, scope, guideAccount, deferredGuideOwners, reviewScope = null
    )

    internal suspend fun claimOutboxPushBatch(
        workspaceId: String,
        retainedAcknowledgements: Set<String>,
        scope: OutboxPushScope,
        guideAccount: FirstCardAdditionAccount?,
        deferredGuideOwners: Set<String>,
        reviewScope: ReviewSyncScope?
    ): ClaimedOutboxBatch = database.withTransaction {
        val batch = outboxLocalStore.claimOutboxPushBatch(
            workspaceId, retainedAcknowledgements, scope, deferredGuideOwners, reviewScope?.requireOwner(preferencesStore)
        )
        val createIds = batch.entries.filter {
            guideAccount != null && preferencesStore.ownsPendingCardAddition(it.cardAdditionOwner)
        }.map(PersistedOutboxEntry::operationId)
        bootstrapLocalStore.recordDispatchedCardCreates(workspaceId, createIds)
        batch
    }

    internal suspend fun acknowledgeOutboxPush(
        workspaceId: String,
        operationIds: List<String>,
        acknowledgedAdditions: List<PersistedOutboxEntry>,
        acknowledgedStatusOperationIds: List<String>,
        retainReplayBoundary: Boolean,
        guideAccount: FirstCardAdditionAccount?,
        reviewScope: ReviewSyncScope?,
        deferralReceipts: List<DeferralReceipt>,
        refusedPractice: Map<String, String>,
        refreshDeferrals: Boolean
    ) = database.withTransaction {
        val latestAddition = acknowledgedAdditions.mapNotNull { (it.operation.payload as? SyncOperationPayload.Card)?.payload?.createdAt }
            .maxOfOrNull(Instant::parse)
        if (guideAccount != null && latestAddition != null) {
            database.recordCardAdditionGuideRefresh(guideAccount.refreshKey, latestAddition, settingsAttempt = null)
        }
        val dao = database.outboxDao()
        if (reviewScope != null) {
            val owner = reviewScope.requireOwner(preferencesStore)
            if (refusedPractice.isNotEmpty()) {
                for (row in dao.loadOutboxEntriesByIds(workspaceId, refusedPractice.keys.toList())) {
                    check(row.entityType == "practice_answer" && row.installationId == reviewScope.installationId &&
                        reviewScopeMarker(owner) in row.payloadJson
                    ) {
                        "Practice owner changed before processing rejection '${row.outboxEntryId}'."
                    }
                    val payload = JSONObject(row.payloadJson).put(practiceRejectedKey, true)
                    dao.updateOutboxPayload(row.outboxEntryId, payload.toString())
                    dao.markOutboxEntriesFailed(listOf(row.outboxEntryId), refusedPractice.getValue(row.outboxEntryId))
                }
            }
            val removed = outboxLocalStore.applyDeferralReceipts(reviewScope, owner, deferralReceipts)
            if (removed || refreshDeferrals) {
                database.syncStateDao().saveReviewDeferralSnapshot(ReviewDeferralSnapshot(owner, workspaceId, null))
            }
        }
        val retainedReplayOperations = deferralReceipts.filter {
            it.acknowledgement == RemotePushAcknowledgement.DUPLICATE
        }.mapTo(mutableSetOf(), DeferralReceipt::operationId)
        if (retainReplayBoundary && operationIds.isNotEmpty()) {
            dao.loadOutboxEntriesByIds(workspaceId, operationIds).filter {
                JSONObject(it.payloadJson).optBoolean(bootstrapCardReplayKey)
            }.mapTo(retainedReplayOperations) { it.outboxEntryId }
        }
        if (!retainReplayBoundary && acknowledgedStatusOperationIds.isNotEmpty()) {
            // These writes still need local status reconciliation, but their replay is complete.
            for (row in dao.loadOutboxEntriesByIds(workspaceId, acknowledgedStatusOperationIds)) {
                val payload = JSONObject(row.payloadJson)
                if (payload.remove(bootstrapCardReplayKey) != null) {
                    payload.remove(dispatchedCardReplayKey)
                    dao.updateOutboxPayload(row.outboxEntryId, payload.toString())
                }
            }
        }
        outboxLocalStore.deleteOutboxEntries(operationIds.filterNot(retainedReplayOperations::contains))
    }

    internal suspend fun recordRefusedOutboxPush(
        workspaceId: String,
        operationIds: List<String>,
        firstCleanupIds: Set<String>,
        errorMessage: String
    ) {
        outboxLocalStore.recordRefusedOutboxPush(workspaceId, operationIds, firstCleanupIds, errorMessage)
    }

    suspend fun loadPendingReviewEventPayloads(workspaceId: String): List<ReviewEventSyncPayload> {
        return outboxLocalStore.loadPendingReviewEventPayloads(workspaceId = workspaceId)
    }

    suspend fun deleteOutboxEntries(operationIds: List<String>) {
        outboxLocalStore.deleteOutboxEntries(operationIds = operationIds)
    }

    suspend fun markOutboxEntriesFailed(operationIds: List<String>, errorMessage: String) {
        outboxLocalStore.markOutboxEntriesFailed(operationIds = operationIds, errorMessage = errorMessage)
    }

    suspend fun countOutboxEntries(workspaceId: String): Int {
        return outboxLocalStore.countOutboxEntries(workspaceId = workspaceId)
    }

    suspend fun ensureSyncState(workspaceId: String): SyncStateEntity {
        return syncStateLocalStore.ensureSyncState(workspaceId = workspaceId)
    }

    suspend fun loadBlockedSyncMessage(workspaceId: String, installationId: String): String? {
        return syncStateLocalStore.loadBlockedSyncMessage(
            workspaceId = workspaceId,
            installationId = installationId
        )
    }

    suspend fun recordSyncAttempt(workspaceId: String) {
        syncStateLocalStore.recordSyncAttempt(workspaceId = workspaceId)
    }

    suspend fun markSyncFailure(workspaceId: String, errorMessage: String) {
        syncStateLocalStore.markSyncFailure(workspaceId = workspaceId, errorMessage = errorMessage)
    }

    suspend fun markSyncBlocked(
        workspaceId: String,
        installationId: String,
        errorMessage: String
    ) {
        syncStateLocalStore.markSyncBlocked(
            workspaceId = workspaceId,
            installationId = installationId,
            errorMessage = errorMessage
        )
    }

    suspend fun markReviewHistoryImportPending(workspaceId: String) {
        syncStateLocalStore.markReviewHistoryImportPending(workspaceId = workspaceId)
    }

    suspend fun markReviewHistoryImportComplete(workspaceId: String) {
        syncStateLocalStore.markReviewHistoryImportComplete(workspaceId = workspaceId)
    }

    suspend fun recordSyncResult(
        workspaceId: String,
        lastSyncCursor: String,
        lastReviewSequenceId: Long,
        hasHydratedHotState: Boolean,
        hasHydratedReviewHistory: Boolean,
        errorMessage: String?
    ) {
        syncStateLocalStore.recordSyncResult(
            workspaceId = workspaceId,
            lastSyncCursor = lastSyncCursor,
            lastReviewSequenceId = lastReviewSequenceId,
            hasHydratedHotState = hasHydratedHotState,
            hasHydratedReviewHistory = hasHydratedReviewHistory,
            errorMessage = errorMessage
        )
    }

    internal fun loadPendingCardMaintenance(workspaceId: String): CloudCardMaintenanceAttempt? {
        return preferencesStore.cardMaintenanceAttemptStore.load(workspaceId = workspaceId)
            ?.takeUnless { attempt -> attempt.isRefreshComplete }
    }

    internal suspend fun finishCardMaintenanceRefresh(workspaceId: String, attempt: CloudCardMaintenanceAttempt) {
        if (attempt.affectedCardsCount == null) {
            preferencesStore.cardMaintenanceAttemptStore.clear(workspaceId = workspaceId)
        } else {
            // Keep the acknowledged result available to the restored confirmation screen after sync.
            preferencesStore.cardMaintenanceAttemptStore.save(
                workspaceId = workspaceId,
                attempt = attempt.copy(isRefreshComplete = true)
            )
        }
    }

    suspend fun reidentifyWorkspaceForkConflictEntity(
        workspaceId: String,
        entityType: SyncEntityType,
        entityId: String
    ): String = database.withTransaction {
        val pending = if (entityType == SyncEntityType.CARD) pendingReviewWrites(workspaceId) else null
        val newId = workspaceIdentityLocalStore.reidentifyWorkspaceForkConflictEntity(
            workspaceId = workspaceId,
            entityType = entityType,
            entityId = entityId
        )
        if (pending != null) {
            outboxLocalStore.remapReviewWrites(pending, pending.owner, workspaceId) { if (it == entityId) newId else it }
        }
        newId
    }

    private suspend fun pendingReviewWrites(workspaceId: String): PendingReviewWrites? {
        if (database.outboxDao().countPersonalOutbox(workspaceId) == 0) return null
        val owner = preferencesStore.reviewModeOwnerForWorkspace(database, workspaceId)
        return verifiedReviewWrites(workspaceId, setOf(owner)).single()
    }

    private suspend fun verifiedReviewWrites(workspaceId: String, owners: Set<String>): List<PendingReviewWrites> {
        val installationId = preferencesStore.currentCloudSettings().installationId
        val writes = owners.map { outboxLocalStore.pendingReviewWrites(it, workspaceId) }
        check(writes.sumOf { it.entries.size } == database.outboxDao().countPersonalOutbox(workspaceId) &&
            writes.all { source -> source.entries.all { it.installationId == installationId } }
        ) { "Cannot move this workspace because some pending review actions belong to an unverified owner or installation." }
        return writes
    }

    private suspend fun moveReviewWrites(
        sources: List<PendingReviewWrites>,
        target: String,
        destination: String,
        cardId: (String) -> String
    ) {
        val expected = sources.flatMap { it.entries }.map { it.outboxEntryId }
        for (writes in sources) {
            outboxLocalStore.remapReviewWrites(writes, target, destination, cardId)
        }
        val moved = database.outboxDao().loadPersonalOutbox(destination, reviewScopeMarker(target))
        check(moved.size == expected.size && moved.map { it.outboxEntryId }.toSet() == expected.toSet()) {
            "The workspace transfer did not preserve every pending review operation."
        }
    }

    internal suspend fun commitGuestActivation(previous: CloudSettings, guest: StoredGuestAiSession) {
        val destination = guest.workspaceId
        preferencesStore.commitWorkspaceOwner(CloudAccountState.GUEST, guest.userId, null, destination) { settings ->
            val configuration = preferencesStore.currentServerConfiguration()
            val disconnected = settings.cloudState == CloudAccountState.DISCONNECTED &&
                settings.linkedUserId == null && settings.linkedWorkspaceId == null
            val sameGuest = settings.cloudState == CloudAccountState.GUEST && settings.linkedUserId == guest.userId &&
                (settings.linkedWorkspaceId == null || settings.linkedWorkspaceId == destination)
            check(settings == previous && (disconnected || sameGuest) && !guest.isAnalyticsOnly &&
                isSameCloudService(guest.configurationMode, guest.apiBaseUrl, configuration.mode, configuration.apiBaseUrl) &&
                preferencesStore.loadCloudCredentialRecoveryState() == null && preferencesStore.loadGuestUpgradeCheckpoint() == null &&
                database.workspaceDao().loadWorkspaces().singleOrNull()?.workspaceId == destination
            ) { "The installation, guest or workspace changed before completing guest activation." }
            val local = reviewModeOwnerKey(settings.copy(linkedUserId = null), configuration.apiBaseUrl)
            val owner = reviewModeOwnerKey(settings.copy(linkedUserId = guest.userId), configuration.apiBaseUrl)
            val writes = verifiedReviewWrites(destination, if (sameGuest) setOf(local, owner) else setOf(local))
            moveReviewWrites(writes, owner, destination) { it }
            database.syncStateDao().deleteReviewModeScope(local, destination)
        }
    }

    internal suspend fun commitInitialLinkedWorkspace(
        previous: CloudSettings,
        account: CloudAccountSnapshot,
        workspace: CloudWorkspaceSummary,
        remoteWorkspaceIsEmpty: Boolean
    ) {
        val destination = workspace.workspaceId
        val configuration = preferencesStore.currentServerConfiguration()
        val migration = preferencesStore.commitWorkspaceSelection(account, destination) { settings ->
            val recovery = preferencesStore.loadCloudCredentialRecoveryState()
            check(settings == previous && configuration == preferencesStore.currentServerConfiguration() &&
                settings.cloudState == CloudAccountState.DISCONNECTED && settings.linkedUserId == null &&
                settings.linkedWorkspaceId == null && preferencesStore.loadGuestUpgradeCheckpoint() == null
            ) { "The installation, account or server changed while linking this workspace." }
            val workspaces = database.workspaceDao().loadWorkspaces()
            check(workspaces.size <= 1) { "Cannot identify a single workspace to link." }
            val source = workspaces.singleOrNull()?.workspaceId
            val local = reviewModeOwnerKey(settings, configuration.apiBaseUrl)
            val owner = reviewModeOwnerKey(settings.copy(linkedUserId = account.userId), configuration.apiBaseUrl)
            if (recovery != null) {
                check(recovery.installationId == settings.installationId &&
                    resolveLinkedCredentialRecoveryPreferredWorkspaceIdOrNull(recovery, configuration, account) == destination
                ) { "The recovered workspace belongs to a different account or installation." }
            }
            val verifiedOwners = if (recovery?.linkedUserId == account.userId && source == destination) setOf(local, owner) else setOf(local)
            val writes = if (source == null) emptyList() else verifiedReviewWrites(source, verifiedOwners)
            check(source == destination || remoteWorkspaceIsEmpty || writes.all { it.entries.isEmpty() }) {
                "Sync pending Review Later and Practice actions before replacing this workspace."
            }
            val result = workspaceIdentityLocalStore.migrateLocalShellToLinkedWorkspaceInTransaction(workspace, remoteWorkspaceIsEmpty)
            moveReviewWrites(writes, owner, destination) { id ->
                if (source == null || source == destination) id else forkedCardId(source, destination, id)
            }
            if (source == destination) database.syncStateDao().deleteReviewModeScope(local, destination)
            result
        }
        workspaceIdentityLocalStore.publishLinkedWorkspaceShellMigration(migration, remoteWorkspaceIsEmpty)
    }

    private suspend fun missingGuestReviewWrites(
        recovery: CloudCredentialRecoveryState,
        source: String
    ): List<PendingReviewWrites> {
        return verifiedReviewWrites(source, preferencesStore.missingGuestReviewOwners(recovery, source))
    }

    internal suspend fun verifyMissingGuestReviewSource(recovery: CloudCredentialRecoveryState) {
        // Reject unknown owners before creating a cloud workspace. Recheck under the write gate during the fork.
        database.withTransaction {
            val source = requireNotNull(database.workspaceDao().loadWorkspaces().singleOrNull()).workspaceId
            missingGuestReviewWrites(recovery, source)
            check(!hasDispatchedCardReplay(source)) {
                "Finish pending card replay in workspace '$source' before moving its local data."
            }
        }
    }

    internal suspend fun recoverMissingGuestWorkspace(
        recovery: CloudCredentialRecoveryState,
        account: CloudAccountSnapshot,
        destination: CloudWorkspaceSummary
    ) {
        val migration = preferencesStore.commitRecoveredGuestSelection(account, destination.workspaceId) {
            val source = requireNotNull(database.workspaceDao().loadWorkspaces().singleOrNull()).workspaceId
            check(source != destination.workspaceId && account.userId.isNotBlank()) {
                "Guest recovery requires a new workspace in the verified account."
            }
            val host = preferencesStore.currentServerConfiguration().apiBaseUrl
            val settings = preferencesStore.currentCloudSettings()
            val target = reviewModeOwnerKey(settings.copy(linkedUserId = account.userId), host)
            val pending = missingGuestReviewWrites(recovery, source)
            val result = workspaceIdentityLocalStore.migrateLocalShellToLinkedWorkspaceInTransaction(destination, true)
            moveReviewWrites(pending, target, destination.workspaceId) {
                forkedCardId(source, destination.workspaceId, it)
            }
            result
        }
        workspaceIdentityLocalStore.publishLinkedWorkspaceShellMigration(migration, remoteWorkspaceIsEmpty = true)
    }

    private suspend fun withReviewFork(
        localId: String,
        sourceId: String,
        destinationId: String,
        fork: suspend () -> WorkspaceEntity
    ): WorkspaceEntity = database.withTransaction {
        val pending = pendingReviewWrites(localId)
        check(localId == destinationId || database.outboxDao().countPersonalOutbox(destinationId) == 0) {
            "Cannot replace a workspace with pending review actions."
        }
        val result = fork()
        if (pending != null) {
            moveReviewWrites(listOf(pending), pending.owner, destinationId) {
                forkedCardId(sourceId, destinationId, it)
            }
        }
        result
    }

    suspend fun forkWorkspaceIdentity(
        currentLocalWorkspaceId: String,
        sourceWorkspaceId: String,
        destinationWorkspaceId: String
    ): WorkspaceEntity {
        return withReviewFork(currentLocalWorkspaceId, sourceWorkspaceId, destinationWorkspaceId) {
            workspaceIdentityLocalStore.forkWorkspaceIdentity(currentLocalWorkspaceId, sourceWorkspaceId, destinationWorkspaceId)
        }
    }

    suspend fun forkWorkspaceIdentity(
        currentLocalWorkspaceId: String,
        sourceWorkspaceId: String,
        destinationWorkspace: CloudWorkspaceSummary
    ): WorkspaceEntity {
        return withReviewFork(currentLocalWorkspaceId, sourceWorkspaceId, destinationWorkspace.workspaceId) {
            workspaceIdentityLocalStore.forkWorkspaceIdentity(currentLocalWorkspaceId, sourceWorkspaceId, destinationWorkspace)
        }
    }

    suspend fun migrateLocalShellToLinkedWorkspace(
        workspace: CloudWorkspaceSummary,
        remoteWorkspaceIsEmpty: Boolean
    ): WorkspaceEntity {
        val migration = database.withTransaction {
            val workspaces = database.workspaceDao().loadWorkspaces()
            check(workspaces.size <= 1) { "Cannot identify a single workspace to activate." }
            val localId = workspaces.singleOrNull()?.workspaceId
            val pending = localId?.takeIf { it != workspace.workspaceId }?.let { pendingReviewWrites(it) }
            if (pending != null) {
                val settings = preferencesStore.requirePersistedCloudSettings()
                check(remoteWorkspaceIsEmpty && settings.cloudState == CloudAccountState.DISCONNECTED &&
                    settings.linkedUserId == null && settings.linkedWorkspaceId == null &&
                    preferencesStore.loadCloudCredentialRecoveryState() == null &&
                    database.outboxDao().countPersonalOutbox(workspace.workspaceId) == 0
                ) { "Sync pending Review Later and Practice actions before replacing this workspace." }
            }
            val result = workspaceIdentityLocalStore.migrateLocalShellToLinkedWorkspaceInTransaction(workspace, remoteWorkspaceIsEmpty)
            if (pending != null) {
                moveReviewWrites(listOf(pending), pending.owner, workspace.workspaceId) {
                    forkedCardId(pending.workspaceId, workspace.workspaceId, it)
                }
            }
            result
        }
        workspaceIdentityLocalStore.publishLinkedWorkspaceShellMigration(migration, remoteWorkspaceIsEmpty)
        return migration.workspace
    }

    internal suspend fun verifyDrainedGuestWorkspace(guest: StoredGuestAiSession) {
        database.withTransaction { drainedGuestReviewWrites(guest) }
    }

    private suspend fun drainedGuestReviewWrites(guest: StoredGuestAiSession): PendingReviewWrites? {
        val source = guest.workspaceId
        val settings = preferencesStore.requirePersistedCloudSettings()
        val owner = preferencesStore.reviewModeOwnerForWorkspace(database, source)
        val configuration = preferencesStore.currentServerConfiguration()
        check(settings.cloudState == CloudAccountState.GUEST && !guest.isAnalyticsOnly &&
            database.workspaceDao().loadWorkspaces().singleOrNull()?.workspaceId == source &&
            (settings.linkedWorkspaceId == null || settings.linkedWorkspaceId == source) &&
            isSameCloudService(guest.configurationMode, guest.apiBaseUrl, configuration.mode, configuration.apiBaseUrl) &&
            owner == reviewModeOwnerKey(settings.copy(linkedUserId = guest.userId), configuration.apiBaseUrl)
        ) { "Cannot transfer an unverified guest workspace." }
        check(countOutboxEntries(source) == 0) { "Finish syncing the guest workspace before merging it." }
        if (database.outboxDao().countPersonalOutbox(source) == 0) return null
        return verifiedReviewWrites(source, setOf(owner)).single()
    }

    internal suspend fun commitGuestUpgrade(pending: PendingGuestUpgradeState) = withContext(NonCancellable) {
        val destination = requireNotNull(pending.completion).workspace
        val targetId = destination.workspaceId
        val guest = pending.guestSession
        val userId = pending.accountSnapshot.userId
        val configuration = pending.configuration
        val migration = preferencesStore.commitWorkspaceSelection(pending.accountSnapshot, targetId) { settings ->
            val local = requireNotNull(database.workspaceDao().loadWorkspaces().singleOrNull())
            val checkpoint = requireNotNull(preferencesStore.loadGuestUpgradeCheckpoint() as? PendingGuestUpgradeState)
            val bound = pending.guestUpgradeMode == CloudGuestUpgradeMode.BOUND
            val installation = pending.boundCloudLink?.installationId ?: pending.mergeLink?.installationId
            val source = pending.boundCloudLink?.sourceWorkspaceId ?: pending.mergeLink?.sourceWorkspaceId
            val selection = pending.selection
            val wasLinked = settings.cloudState == CloudAccountState.LINKED && settings.linkedUserId == userId &&
                settings.linkedWorkspaceId == targetId && settings.activeWorkspaceId == targetId && local.workspaceId == targetId
            val wasGuest = settings.cloudState == CloudAccountState.GUEST && settings.activeWorkspaceId == guest.workspaceId &&
                (settings.linkedWorkspaceId == null || settings.linkedWorkspaceId == guest.workspaceId) &&
                (settings.linkedUserId == guest.userId || settings.linkedUserId == null && installation != null)
            check((wasLinked || wasGuest) && !guest.isAnalyticsOnly && !pending.requiresReauthentication &&
                configuration == preferencesStore.currentServerConfiguration() &&
                isSameCloudService(guest.configurationMode, guest.apiBaseUrl, configuration.mode, configuration.apiBaseUrl) &&
                (installation == null || installation == settings.installationId && source == guest.workspaceId) &&
                checkpoint.accountSnapshot.userId == userId && checkpoint.copy(accountSnapshot = pending.accountSnapshot) == pending &&
                bound == (guest.userId == userId)
            ) { "Guest workspace, server, account or selection changed before applying the transfer." }
            // A merge can create a separate workspace for conflicting chat instructions. The checkpoint
            // retains both the original selection for replay and the server's actual destination.
            if (selection is CloudWorkspaceLinkSelection.Existing && selection.workspaceId != targetId) {
                check(pending.guestUpgradeMode == CloudGuestUpgradeMode.MERGE_REQUIRED && !selection.discardDemoOnly &&
                    selection.workspaceId.isNotBlank() && selection.workspaceId != guest.workspaceId &&
                    targetId != guest.workspaceId && destination.isSelected
                ) { "The server returned an unexpected guest upgrade destination." }
            }
            val host = configuration.apiBaseUrl
            val owner = reviewModeOwnerKey(settings.copy(linkedUserId = userId), host)
            if (bound) {
                check(guest.workspaceId == targetId && pending.boundCloudLink?.sourceConfirmed != false) {
                    "A bound guest must keep the original confirmed workspace."
                }
                workspaceIdentityLocalStore.bindGuestUpgradeToLinkedWorkspace(destination)
                val unbound = reviewModeOwnerKey(settings.copy(cloudState = CloudAccountState.DISCONNECTED, linkedUserId = null), host)
                val writes = verifiedReviewWrites(targetId, setOf(unbound, owner))
                moveReviewWrites(writes, owner, targetId) { it }
                database.syncStateDao().deleteReviewModeScope(unbound, targetId)
                return@commitWorkspaceSelection null
            }
            if (wasLinked || local.workspaceId == targetId && guest.workspaceId != targetId) {
                // Older versions could replace the shell before committing the linked settings.
                verifiedReviewWrites(targetId, setOf(owner))
                database.workspaceDao().updateWorkspace(local.copy(name = destination.name, createdAtMillis = destination.createdAtMillis))
                return@commitWorkspaceSelection null
            }
            val rejected = drainedGuestReviewWrites(guest)
            val result = workspaceIdentityLocalStore.migrateLocalShellToLinkedWorkspaceInTransaction(
                destination, remoteWorkspaceIsEmpty = false
            )
            if (rejected != null) moveReviewWrites(listOf(rejected), owner, targetId) { it }
            if (guest.workspaceId == targetId) {
                val retired = reviewModeOwnerKey(settings.copy(linkedUserId = guest.userId), host)
                database.outboxDao().deletePersonalOutbox(targetId, reviewScopeMarker(retired))
                database.syncStateDao().deleteReviewModeScope(retired, targetId)
            }
            result
        }
        // The verified upgrade checkpoint remains replayable until this binding is durable.
        guestDrafts?.bind(pending)
        if (guest.userId != userId) {
            onGuestMerged?.invoke(configuration.apiBaseUrl, guest.userId, userId)
        }
        if (migration != null) {
            workspaceIdentityLocalStore.publishLinkedWorkspaceShellMigration(migration, remoteWorkspaceIsEmpty = false)
        }
    }

    internal suspend fun commitLinkedWorkspaceSwitch(
        accountSnapshot: CloudAccountSnapshot,
        workspace: CloudWorkspaceSummary,
        remoteWorkspaceIsEmpty: Boolean
    ) {
        workspaceIdentityLocalStore.commitLinkedWorkspaceSwitch(accountSnapshot, workspace, remoteWorkspaceIsEmpty)
    }

    internal suspend fun replaceDeletedWorkspaceShellInTransaction(
        deletedWorkspaceId: String,
        replacementWorkspace: CloudWorkspaceSummary
    ): ReviewHistoryChangedEvent? {
        return workspaceIdentityLocalStore.replaceDeletedWorkspaceShellInTransaction(
            deletedWorkspaceId = deletedWorkspaceId,
            replacementWorkspace = replacementWorkspace
        )
    }

    internal fun publishReviewHistoryChangedEvent(event: ReviewHistoryChangedEvent) {
        reviewHistoryChangePublisher.publishReviewHistoryChangedEvent(event)
    }

    suspend fun prepareReferencedMediaAssetUploads(workspaceId: String) {
        bootstrapLocalStore.prepareReferencedMediaAssetUploads(workspaceId = workspaceId)
    }

    internal suspend fun buildBootstrapPushBatch(workspaceId: String, deferredGuideOwners: Set<String>): BootstrapPushBatch =
        bootstrapLocalStore.buildBootstrapPushBatch(workspaceId, deferredGuideOwners)

    internal suspend fun recordDispatchedBootstrapCreates(workspaceId: String, createOperationIds: List<String>) {
        database.withTransaction {
            for (ids in createOperationIds.chunked(outboxBatchLimit)) {
                bootstrapLocalStore.recordDispatchedCardCreates(workspaceId, ids)
            }
        }
    }

    internal suspend fun hasPendingBootstrapCardReplay(workspaceId: String): Boolean =
        bootstrapLocalStore.hasPendingCardReplay(workspaceId)

    internal suspend fun hasDispatchedCardReplay(workspaceId: String): Boolean =
        bootstrapLocalStore.hasDispatchedCardReplay(workspaceId)

    internal suspend fun buildReviewHistoryImportBatch(
        workspaceId: String,
        confirmedCardIds: Set<String>,
        deferredGuideOwners: Set<String>,
        retryCardIds: Set<String>?
    ): ReviewHistoryImportBatch {
        return bootstrapLocalStore.buildReviewHistoryImportBatch(workspaceId, confirmedCardIds, deferredGuideOwners, retryCardIds)
    }

    internal suspend fun applyBootstrapEntries(workspaceId: String, entries: List<RemoteBootstrapEntry>): BootstrapApplyResult {
        return bootstrapLocalStore.applyBootstrapEntries(workspaceId, entries, reviewOwner = null)
    }

    internal suspend fun applyBootstrapPage(
        scope: ReviewSyncScope,
        entries: List<RemoteBootstrapEntry>,
        snapshotHotChangeId: Long?
    ): BootstrapApplyResult = database.withTransaction {
        val owner = scope.requireOwner(preferencesStore)
        val result = bootstrapLocalStore.applyBootstrapEntries(scope.workspaceId, entries, owner)
        if (snapshotHotChangeId != null) completeDeferralSnapshot(scope, owner, snapshotHotChangeId)
        result
    }

    private suspend fun completeDeferralSnapshot(scope: ReviewSyncScope, owner: String, snapshotHotChangeId: Long) {
        outboxLocalStore.finishDeferralReplays(scope, owner)
        database.syncStateDao().saveReviewDeferralSnapshot(ReviewDeferralSnapshot(owner, scope.workspaceId, snapshotHotChangeId))
    }

    internal suspend fun prepareReviewSync(scope: ReviewSyncScope) = withContext(Dispatchers.IO) {
        val previousScope = preferencesStore.reviewDeferralSnapshotScope()
        val snapshotScope = scope.snapshotScope(previousScope)
        val scopeChanged = previousScope != snapshotScope
        database.withTransaction {
            val owner = scope.requireOwner(preferencesStore)
            val workspaceId = scope.workspaceId
            val stateDao = database.syncStateDao()
            if ((scopeChanged || !ensureSyncState(workspaceId).hasHydratedHotState) &&
                stateDao.loadReviewModeSyncState(owner, workspaceId)?.reviewDeferralsSnapshotHotChangeId != null
            ) {
                stateDao.saveReviewDeferralSnapshot(ReviewDeferralSnapshot(owner, workspaceId, null))
            }
        }
        // Clear the old checkpoint first. A crash between stores can only cause an extra snapshot.
        if (scopeChanged) {
            val previous = preferencesStore.observeReviewSyncWarning().value?.forAccount(
                preferencesStore.currentCloudSettings().copy(linkedUserId = scope.userId), scope.apiBaseUrl
            )
            reportReviewSyncWarning(scope, previous?.unsupportedServer == true)
            preferencesStore.saveReviewDeferralSnapshotScope(snapshotScope)
        }
    }

    internal suspend fun hasDeferralSnapshot(scope: ReviewSyncScope): Boolean =
        database.syncStateDao().loadReviewModeSyncState(scope.requireOwner(preferencesStore), scope.workspaceId)
            ?.reviewDeferralsSnapshotHotChangeId != null

    internal suspend fun invalidateDeferralSnapshot(scope: ReviewSyncScope) {
        database.syncStateDao().saveReviewDeferralSnapshot(
            ReviewDeferralSnapshot(scope.requireOwner(preferencesStore), scope.workspaceId, null)
        )
    }

    internal suspend fun hasPendingOfflineReviewActions(workspaceId: String): Boolean {
        val settings = preferencesStore.currentCloudSettings()
        check(settings.cloudState == CloudAccountState.DISCONNECTED && settings.linkedUserId == null &&
            settings.activeWorkspaceId == workspaceId) { "Offline review actions require the current local workspace." }
        val owner = reviewModeOwnerKey(settings, preferencesStore.currentServerConfiguration().apiBaseUrl)
        return database.outboxDao().hasPersonalOutbox(workspaceId, settings.installationId, reviewScopeMarker(owner))
    }

    internal suspend fun reportReviewSyncWarning(scope: ReviewSyncScope, unsupportedServer: Boolean) {
        val marker = reviewScopeMarker(scope.requireOwner(preferencesStore))
        val rejectedAnswer = database.outboxDao().latestPracticeRejection(scope.workspaceId, scope.installationId, marker)
        preferencesStore.saveReviewSyncWarning(scope, unsupportedServer, rejectedAnswer)
    }

    internal suspend fun hasReviewWorkspaceWritesToDrain(workspaceId: String): Boolean =
        database.outboxDao().countPersonalOutbox(workspaceId) > 0 &&
            database.outboxDao().countOutboxEntriesForWorkspace(workspaceId) > 0

    internal suspend fun hasPendingReviewActions(scope: ReviewSyncScope): Boolean =
        database.outboxDao().hasPersonalOutbox(
            scope.workspaceId, scope.installationId, reviewScopeMarker(scope.requireOwner(preferencesStore))
        )

    internal suspend fun hasPendingLocalHotRowsForAppliedBootstrapKeys(
        workspaceId: String,
        appliedHotEntityKeys: Set<PendingLocalHotEntityKey>
    ): Boolean {
        return bootstrapLocalStore.hasPendingLocalHotRowsForAppliedBootstrapKeys(
            workspaceId = workspaceId,
            appliedHotEntityKeys = appliedHotEntityKeys
        )
    }

    suspend fun applyPullChanges(workspaceId: String, changes: List<RemoteSyncChange>) {
        hotStateLocalStore.applyRemoteHotEntries(
            workspaceId, changes.map { RemoteBootstrapEntry(it.entityType, it.entityId, it.action, it.payload) },
            reviewOwner = null, acknowledgedStatusOperations = emptyMap(), preservePendingRows = false, fieldPath = "pull.changes"
        )
    }

    internal suspend fun applyPullChanges(
        scope: ReviewSyncScope,
        changes: List<RemoteSyncChange>,
        acknowledgedStatusOperations: Map<String, Set<String>>,
        preservePendingRows: Boolean,
        nextHotChangeId: Long?,
        reviewDeferralsIncluded: Boolean
    ): Set<String> = database.withTransaction {
        val owner = scope.requireOwner(preferencesStore)
        val observed = hotStateLocalStore.applyRemoteHotEntries(
            workspaceId = scope.workspaceId,
            entries = changes.map { change ->
                RemoteBootstrapEntry(change.entityType, change.entityId, change.action, change.payload)
            },
            reviewOwner = owner.takeIf { reviewDeferralsIncluded },
            acknowledgedStatusOperations = acknowledgedStatusOperations,
            preservePendingRows = preservePendingRows,
            fieldPath = "pull.changes"
        )
        if (!reviewDeferralsIncluded && hasDeferralSnapshot(scope)) {
            database.syncStateDao().saveReviewDeferralSnapshot(ReviewDeferralSnapshot(owner, scope.workspaceId, null))
        }
        if (nextHotChangeId != null) {
            val state = ensureSyncState(scope.workspaceId)
            database.syncStateDao().insertSyncState(state.copy(lastSyncCursor = nextHotChangeId.toString(), hasHydratedHotState = true))
        }
        observed
    }

    internal suspend fun applyStatusReconciliationBootstrapEntries(
        scope: ReviewSyncScope,
        entries: List<RemoteBootstrapEntry>,
        acknowledgedStatusOperations: Map<String, Set<String>>,
        refreshAllHotState: Boolean,
        snapshotHotChangeId: Long?
    ): Set<String> = database.withTransaction {
        val entriesToApply = if (refreshAllHotState) {
            entries
        } else {
            entries.filter { entry ->
                entry.entityType == SyncEntityType.CARD && entry.entityId in acknowledgedStatusOperations
            }
        }
        val owner = scope.requireOwner(preferencesStore)
        val observed = hotStateLocalStore.applyRemoteHotEntries(
            workspaceId = scope.workspaceId,
            entries = entriesToApply,
            reviewOwner = owner,
            acknowledgedStatusOperations = acknowledgedStatusOperations,
            preservePendingRows = refreshAllHotState,
            fieldPath = "bootstrap.entries"
        )
        if (snapshotHotChangeId != null) completeDeferralSnapshot(scope, owner, snapshotHotChangeId)
        observed
    }

    internal suspend fun reconcileMissingStatusCards(
        workspaceId: String,
        acknowledgedStatusOperations: Map<String, Set<String>>
    ) {
        hotStateLocalStore.reconcileMissingStatusCards(
            workspaceId = workspaceId,
            acknowledgedStatusOperations = acknowledgedStatusOperations
        )
    }

    fun saveEntitlement(entitlement: CloudEntitlement) {
        preferencesStore.saveEntitlement(entitlement = entitlement)
    }

    suspend fun applyReviewHistory(events: List<RemoteReviewHistoryEvent>) {
        reviewHistoryLocalStore.applyReviewHistory(events = events)
    }
}
