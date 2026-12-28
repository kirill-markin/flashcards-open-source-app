package com.flashcardsopensourceapp.data.local.cloud.sync

import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.database.review.StudyPull
import com.flashcardsopensourceapp.data.local.database.review.StudyState
import com.flashcardsopensourceapp.data.local.model.review.StudyPage
import com.flashcardsopensourceapp.data.local.model.review.StudySettlement
import com.flashcardsopensourceapp.data.local.model.sync.PersonalSyncEntityType
import com.flashcardsopensourceapp.data.local.ai.store.AiGuestDraftTransfers
import com.flashcardsopensourceapp.data.local.cloud.FirstCardAdditionAccount
import com.flashcardsopensourceapp.data.local.cloud.recordCardAdditionGuideRefresh
import java.time.Instant
import java.util.UUID
import com.flashcardsopensourceapp.data.local.cloud.BootstrapUpload
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestUpgradeState
import com.flashcardsopensourceapp.data.local.cloud.wire.isStatusOnlyCardOutboxPayload
import com.flashcardsopensourceapp.data.local.cloud.wire.outboxContentOnlyKey
import com.flashcardsopensourceapp.data.local.cloud.identity.WorkspaceIdentityLocalStore
import com.flashcardsopensourceapp.data.local.cloud.identity.forkedCardId
import com.flashcardsopensourceapp.data.local.cloud.identity.forkedDeckId
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapEntry
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemotePushAcknowledgement
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteReviewHistoryEvent
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteReviewHistoryPullResponse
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
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.filter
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

    fun bootstrapScope(): String = bootstrapScope(apiBaseUrl, installationId, workspaceId, userId)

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

internal fun bootstrapScope(apiBaseUrl: String, installationId: String, workspaceId: String, userId: String): String =
    sha256Hex(JSONArray(listOf(apiBaseUrl, installationId, workspaceId, userId)).toString().toByteArray())

private const val retainedCardReceiptKey = "_localRetainedCardReceipt"

internal data class StudyCardReceipt(val cardId: String, val acknowledgement: RemotePushAcknowledgement?)

class SyncLocalStore(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    reviewPreferencesStore: ReviewPreferencesStore,
    localProgressCacheStore: LocalProgressCacheStore,
    private val timeProvider: TimeProvider,
    private val guestDrafts: AiGuestDraftTransfers? = null
) {
    private val reviewHistoryChangePublisher = ReviewHistoryChangePublisher()
    private var onGuestMerged: (suspend (apiBaseUrl: String, guestId: String, userId: String) -> Unit)? = null

    private var onBootstrapMediaReady: (() -> Unit)? = null

    fun bindBootstrapMediaUploads(resume: () -> Unit) {
        onBootstrapMediaReady = resume
    }

    fun bindGuestMerge(handler: suspend (apiBaseUrl: String, guestId: String, userId: String) -> Unit) {
        onGuestMerged = handler
    }

    internal val outboxLocalStore = SyncOutboxLocalStore(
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
    internal val reviewHistoryLocalStore = SyncReviewHistoryLocalStore(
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
            contentOnly = false,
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
        contentOnly: Boolean,
        reviewScheduleCardDelta: Int?,
        cardAdditionOwner: String?
    ) {
        outboxLocalStore.enqueueCardUpsert(
            card = card,
            tags = tags,
            affectsReviewSchedule = affectsReviewSchedule,
            status = status,
            statusOnly = statusOnly,
            contentOnly = contentOnly,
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

    private val studySettlements = MutableSharedFlow<StudySettlement>(extraBufferCapacity = 8)

    internal fun observeStudySettlements(owner: String, workspace: String): Flow<StudySettlement> =
        studySettlements.filter { it.owner == owner && it.workspace == workspace }

    internal suspend fun acknowledgeStudyPush(
        scope: ReviewSyncScope,
        cardReceipts: Map<String, StudyCardReceipt>,
        acceptedIds: List<String>,
        retainedAcceptedIds: List<String>,
        failures: Map<String, String>,
        refresh: Boolean
    ) = withContext(NonCancellable) {
        val result = database.withTransaction {
            val dao = database.studyDao()
            val writes = dao.invalidations(cardReceipts.keys.toList())
            check(writes.all {
                it.workspaceId == scope.workspaceId && it.cardId == cardReceipts.getValue(it.operationId).cardId
            }) { "Card invalidation moved during push for '${scope.workspaceId}'." }
            val (refused, acknowledged) = writes.partition { cardReceipts.getValue(it.operationId).acknowledgement == null }
            if (refused.isNotEmpty()) dao.refuseInvalidations(refused.map { it.operationId })
            // An ignored write must stay released on replay. A duplicate or combined edit can still
            // have lost the status comparison, so only a fresh study page can confirm eligibility.
            if (acknowledged.isNotEmpty()) dao.releaseInvalidations(acknowledged.map { it.operationId })
            val invalidations = acknowledged.filter {
                cardReceipts.getValue(it.operationId).acknowledgement != RemotePushAcknowledgement.IGNORED
            }
            if (invalidations.isEmpty() && acceptedIds.isEmpty() && failures.isEmpty()) return@withTransaction null
            val owner = scope.requireOwner(preferencesStore)
            dao.invalidatePull(owner, scope.workspaceId)
            val settlement = database.settleStudy(
                owner, scope.workspaceId, scope.installationId, acceptedIds, failures, refresh, invalidations
            )
            for (id in retainedAcceptedIds) {
                check(id !in settlement.rejected) {
                    "Accepted study operation '$id' in '${scope.workspaceId}' conflicts with rejection: ${settlement.rejected[id]}"
                }
            }
            settlement
        }
        if (result != null && (acceptedIds.isNotEmpty() || failures.isNotEmpty())) {
            studySettlements.emit(result)
        }
    }

    internal suspend fun acknowledgeOutboxPush(
        workspaceId: String,
        canonicalSettings: RemoteBootstrapEntry?,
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
                payload.remove(bootstrapCardReplayKey)
                payload.remove(dispatchedCardReplayKey)
                payload.put(retainedCardReceiptKey, true)
                dao.updateOutboxPayload(row.outboxEntryId, payload.toString())
            }
        }
        outboxLocalStore.deleteOutboxEntries(operationIds.filterNot(retainedReplayOperations::contains))
        if (canonicalSettings != null) {
            hotStateLocalStore.applyHotPayloadInTransaction(
                workspaceId, canonicalSettings, reviewOwner = null, fieldPath = "bootstrap.entries[0].payload"
            )
        }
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

    internal fun recordLocalBootstrap(workspaceId: String, userId: String) {
        val scope = bootstrapScope(
            preferencesStore.currentServerConfiguration().apiBaseUrl, preferencesStore.currentCloudSettings().installationId,
            workspaceId, userId
        )
        preferencesStore.saveBootstrapUpload(scope, BootstrapUpload.Local)
    }

    internal suspend fun markReviewHistoryImportPending(scope: ReviewSyncScope) {
        scope.requireOwner(preferencesStore)
        syncStateLocalStore.markReviewHistoryImportPending(scope.workspaceId)
    }

    internal suspend fun clearLocalBootstrapBeforeDispatch(scope: ReviewSyncScope) {
        if (bootstrapUpload(scope) == BootstrapUpload.Local) {
            preferencesStore.saveBootstrapUpload(scope.bootstrapScope(), null)
        }
    }

    internal suspend fun recordBootstrapOutboxDispatch(scope: ReviewSyncScope, writes: Set<String>): String? {
        val upload = bootstrapUpload(scope)
        if (upload == BootstrapUpload.Acknowledged) return null
        val attempt = upload as? BootstrapUpload.Dispatched
        val nonce = attempt?.nonce ?: UUID.randomUUID().toString()
        preferencesStore.saveBootstrapUpload(
            scope.bootstrapScope(), BootstrapUpload.Dispatched(nonce, attempt?.ordinaryWrites.orEmpty() + writes)
        )
        return nonce
    }

    internal suspend fun markReviewHistoryImportComplete(scope: ReviewSyncScope) {
        val acknowledged = bootstrapUpload(scope) == BootstrapUpload.Acknowledged
        syncStateLocalStore.markReviewHistoryImportComplete(scope.workspaceId)
        preferencesStore.saveBootstrapUpload(scope.bootstrapScope(), null)
        if (!acknowledged) resumeBootstrapMediaUploads(scope.workspaceId)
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
        if (entityType == SyncEntityType.REVIEW_EVENT) {
            check(!database.studyDao().confirmedReviewCancelled(workspaceId, entityId)) {
                "Cannot reidentify cancelled Review '$entityId' in '$workspaceId' without its cancellation."
            }
            check(entityId !in database.studyDao().pendingGradeIds(workspaceId)) {
                "Cannot reidentify provisional grade '$entityId' independently of its study operation in '$workspaceId'."
            }
        }
        if (entityType == SyncEntityType.CARD) {
            check(!database.studyDao().hasScheduleReceipt(workspaceId, entityId)) {
                "Cannot reidentify card '$entityId' with an unreconciled study receipt in '$workspaceId'."
            }
        }
        val pending = when (entityType) {
            SyncEntityType.CARD, SyncEntityType.DECK -> pendingReviewWrites(workspaceId)
            else -> null
        }
        if (entityType == SyncEntityType.CARD) {
            pending?.copy(entries = pending.entries.filter { JSONObject(it.payloadJson).optString("cardId") == entityId })
                ?.verifyStudyFork()
        }
        val newId = workspaceIdentityLocalStore.reidentifyWorkspaceForkConflictEntity(
            workspaceId = workspaceId,
            entityType = entityType,
            entityId = entityId
        )
        if (pending != null) {
            outboxLocalStore.remapReviewWrites(
                pending, pending.owner, workspaceId,
                destinationDeckId = { if (entityType == SyncEntityType.DECK && it == entityId) newId else it },
                destinationCardId = { if (entityType == SyncEntityType.CARD && it == entityId) newId else it }
            )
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
        forkSource: String?
    ) {
        val expected = sources.flatMap { it.entries }.map { it.outboxEntryId }
        for (writes in sources) {
            if (writes.owner != target) {
                database.studyDao().ensureScope(target, destination)
                database.studyDao().transferReviewOwner(writes.owner, target, destination)
            }
            if (writes.owner != target || writes.workspaceId != destination || forkSource != null && forkSource != destination) {
                writes.verifyStudyFork(remapCards = forkSource != null && forkSource != destination)
            }
            outboxLocalStore.remapReviewWrites(
                writes, target, destination,
                destinationDeckId = { if (forkSource == null) it else forkedDeckId(forkSource, destination, it) },
                destinationCardId = { if (forkSource == null) it else forkedCardId(forkSource, destination, it) }
            )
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
            moveReviewWrites(writes, owner, destination, forkSource = null)
            database.retireReviewOwner(local, owner, destination)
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
            if (source != null && source != destination && !remoteWorkspaceIsEmpty) {
                requireReplaceableOfflineWorkspace(source)
            }
            val verifiedOwners = if (recovery?.linkedUserId == account.userId && source == destination) setOf(local, owner) else setOf(local)
            val writes = if (source == null) emptyList() else verifiedReviewWrites(source, verifiedOwners)
            check(source == destination || remoteWorkspaceIsEmpty || writes.all { it.entries.isEmpty() }) {
                "Sync pending Review Later and Practice actions before replacing this workspace."
            }
            val result = workspaceIdentityLocalStore.migrateLocalShellToLinkedWorkspaceInTransaction(workspace, remoteWorkspaceIsEmpty, linkedAccount = null)
            moveReviewWrites(writes, owner, destination, forkSource = source)
            if (source == destination) database.retireReviewOwner(local, owner, destination)
            result
        }
        workspaceIdentityLocalStore.publishLinkedWorkspaceShellMigration(migration, remoteWorkspaceIsEmpty)
    }

    private suspend fun missingGuestReviewWrites(
        recovery: CloudCredentialRecoveryState,
        source: String
    ): List<PendingReviewWrites> {
        val owners = preferencesStore.missingGuestReviewOwners(recovery, source)
        val scope = bootstrapScope(recovery.apiBaseUrl, recovery.installationId, source, requireNotNull(recovery.linkedUserId))
        if (preferencesStore.bootstrapUpload(scope) != BootstrapUpload.Local) requireBootstrapComplete(source)
        return verifyIndependentTransfer(source, owners)
    }

    internal suspend fun requireBootstrapComplete(source: String) {
        check(database.syncStateDao().loadSyncState(source)?.pendingReviewHistoryImport != true) {
            "Finish the pending upload in workspace '$source' before switching workspaces."
        }
    }

    internal suspend fun requireReplaceableOfflineWorkspace(source: String) {
        val dao = database.outboxDao()
        check(!dao.hasPersonalOutbox(source)) { "Sync pending review actions in '$source' before selecting a nonempty workspace." }
        check(dao.countPersonalOutbox(source) == 0) {
            "Rejected Practice or Later records in '$source' cannot transfer. Review them on the original account."
        }
    }

    internal suspend fun verifyOfflineStudyFork(source: String): Unit = database.withTransaction {
        val owner = preferencesStore.reviewModeOwnerForWorkspace(database, source)
        requireBootstrapComplete(source)
        verifyIndependentTransfer(source, setOf(owner))
    }

    private suspend fun verifyIndependentTransfer(source: String, owners: Set<String>): List<PendingReviewWrites> {
        check(!hasDispatchedCardReplay(source)) {
            "Finish pending card replay in workspace '$source' before moving its local data."
        }
        workspaceIdentityLocalStore.verifyReviewFork(source, linkedAccount = null)
        return verifiedReviewWrites(source, owners).onEach { it.verifyStudyFork() }
    }

    internal suspend fun verifyStudyFork(source: String, account: CloudAccountSnapshot) = database.withTransaction {
        val settings = preferencesStore.requirePersistedCloudSettings()
        if (settings.cloudState == CloudAccountState.LINKED) {
            workspaceIdentityLocalStore.verifyReviewFork(source, account)
        } else {
            verifyOfflineStudyFork(source)
        }
    }

    internal suspend fun verifyMissingGuestReviewSource(recovery: CloudCredentialRecoveryState, retainedId: String?) {
        // Reject unknown owners before creating a cloud workspace. Recheck under the write gate during the fork.
        database.withTransaction {
            val source = requireNotNull(database.workspaceDao().loadWorkspaces().singleOrNull()).workspaceId
            check(source != retainedId) { "Guest recovery cannot fork '$source' into itself." }
            missingGuestReviewWrites(recovery, source)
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
            val result = workspaceIdentityLocalStore.migrateLocalShellToLinkedWorkspaceInTransaction(destination, true, linkedAccount = null)
            moveReviewWrites(pending, target, destination.workspaceId, forkSource = source)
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
            moveReviewWrites(listOf(pending), pending.owner, destinationId, forkSource = sourceId)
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
            val result = workspaceIdentityLocalStore.migrateLocalShellToLinkedWorkspaceInTransaction(workspace, remoteWorkspaceIsEmpty, linkedAccount = null)
            if (pending != null) {
                moveReviewWrites(listOf(pending), pending.owner, workspace.workspaceId, forkSource = pending.workspaceId)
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
                moveReviewWrites(writes, owner, targetId, forkSource = null)
                database.retireReviewOwner(unbound, owner, targetId)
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
                destination, remoteWorkspaceIsEmpty = false, linkedAccount = null
            )
            if (rejected != null) moveReviewWrites(listOf(rejected), owner, targetId, forkSource = null)
            if (guest.workspaceId == targetId) {
                val retired = reviewModeOwnerKey(settings.copy(linkedUserId = guest.userId), host)
                database.retireReviewOwner(retired, owner, targetId)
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

    private suspend fun requireNoPendingWorkspaceWrites(workspaceId: String) {
        check(database.outboxDao().countOutboxEntriesForWorkspace(workspaceId) == 0 &&
            !hasPendingStudy(workspaceId) && !bootstrapLocalStore.hasPendingMediaUploads(workspaceId) &&
            !bootstrapLocalStore.hasReferencedFailedUpload(workspaceId)
        ) {
            "Workspace '$workspaceId' disappeared with unsynced changes. Local data was kept."
        }
    }

    internal suspend fun replaceMissingWorkspaceShellInTransaction(
        deletedWorkspaceId: String,
        replacementWorkspace: CloudWorkspaceSummary
    ): ReviewHistoryChangedEvent? {
        requireBootstrapComplete(deletedWorkspaceId)
        requireNoPendingWorkspaceWrites(deletedWorkspaceId)
        return replaceDeletedWorkspaceShellInTransaction(deletedWorkspaceId, replacementWorkspace)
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
        bootstrapLocalStore.buildBootstrapPushBatch(workspaceId, deferredGuideOwners, emptyList(), retryNonce = null)

    internal suspend fun buildBootstrapPushBatch(
        scope: ReviewSyncScope, deferredGuideOwners: Set<String>, remoteEntries: List<RemoteBootstrapEntry>
    ): BootstrapPushBatch {
        val upload = bootstrapUpload(scope).takeIf { ensureSyncState(scope.workspaceId).pendingReviewHistoryImport }
        // The first request may still win after an empty retry probe.
        return bootstrapLocalStore.buildBootstrapPushBatch(
            scope.workspaceId, deferredGuideOwners, remoteEntries, (upload as? BootstrapUpload.Dispatched)?.nonce
        )
    }

    internal suspend fun recordBootstrapDispatch(scope: ReviewSyncScope, batch: BootstrapPushBatch): Boolean {
        scope.requireOwner(preferencesStore)
        // An interrupted default settings push must not strand an empty linked shell behind an import marker.
        if (scope.accountState == CloudAccountState.LINKED && batch.isDefaultSettingsOnly &&
            !ensureSyncState(scope.workspaceId).pendingReviewHistoryImport
        ) return false
        database.withTransaction {
            syncStateLocalStore.markReviewHistoryImportPending(scope.workspaceId)
            for (ids in batch.createOperationIds.chunked(outboxBatchLimit)) {
                bootstrapLocalStore.recordDispatchedCardCreates(scope.workspaceId, ids)
            }
        }
        // Scheduler settings leave the remote empty. Preserve any earlier proof or local-only state.
        if (!batch.hasCardsOrDecks) return true
        val previous = bootstrapUpload(scope) as? BootstrapUpload.Dispatched
        val attempt = previous?.takeIf { it.nonce == batch.attempt } ?: BootstrapUpload.Dispatched(batch.attempt, emptySet())
        preferencesStore.saveBootstrapUpload(scope.bootstrapScope(), attempt)
        return true
    }

    internal suspend fun bootstrapUpload(scope: ReviewSyncScope): BootstrapUpload? {
        scope.requireOwner(preferencesStore)
        return preferencesStore.bootstrapUpload(scope.bootstrapScope())
    }

    internal suspend fun acknowledgeBootstrap(scope: ReviewSyncScope, nonce: String) = withContext(NonCancellable) {
        check((bootstrapUpload(scope) as? BootstrapUpload.Dispatched)?.nonce == nonce) {
            "Bootstrap changed while confirming workspace '${scope.workspaceId}'. Local data was kept."
        }
        preferencesStore.saveBootstrapUpload(scope.bootstrapScope(), BootstrapUpload.Acknowledged)
        resumeBootstrapMediaUploads(scope.workspaceId)
    }

    internal suspend fun resumeBootstrapMediaUploads(workspaceId: String) {
        val resume = onBootstrapMediaReady ?: return
        if (bootstrapLocalStore.hasPendingMediaUploads(workspaceId)) resume()
    }

    internal suspend fun pendingFullCardSnapshots(workspaceId: String): Set<String> =
        database.outboxDao().loadAllOutboxEntries(workspaceId).mapNotNullTo(mutableSetOf()) { row ->
            if (row.entityType != "card" || row.operationType != "upsert") return@mapNotNullTo null
            val payload = JSONObject(row.payloadJson)
            row.entityId.takeUnless { isStatusOnlyCardOutboxPayload(payload) || payload.optBoolean(outboxContentOnlyKey) }
        }

    internal suspend fun retainedCardReceipts(workspaceId: String): Map<String, Set<String>> =
        database.outboxDao().loadAllOutboxEntries(workspaceId)
            .filter { it.entityType == "card" && JSONObject(it.payloadJson).optBoolean(retainedCardReceiptKey) }
            .groupBy({ it.entityId }, { it.outboxEntryId }).mapValues { it.value.toSet() }

    internal suspend fun hasPendingBootstrapCardReplay(workspaceId: String): Boolean =
        bootstrapLocalStore.hasPendingCardReplay(workspaceId)

    internal suspend fun hasDispatchedCardReplay(workspaceId: String): Boolean =
        bootstrapLocalStore.hasDispatchedCardReplay(workspaceId)

    internal suspend fun buildReviewHistoryImportBatch(
        scope: ReviewSyncScope,
        confirmedCardIds: Set<String>,
        deferredGuideOwners: Set<String>,
        retryCardIds: Set<String>?
    ): ReviewHistoryImportBatch {
        scope.requireOwner(preferencesStore)
        return bootstrapLocalStore.buildReviewHistoryImportBatch(scope, confirmedCardIds, deferredGuideOwners, retryCardIds)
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
        if (database.studyDao().removeUnconfirmedHolds(owner, scope.workspaceId, localStudyReplica) > 0) {
            database.outboxDao().invalidateDeferrals(owner, scope.workspaceId)
        }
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
            val reset = scopeChanged || !ensureSyncState(workspaceId).hasHydratedHotState
            if (reset) resetStudyCursor(scope)
            if (reset &&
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

    internal suspend fun studyState(scope: ReviewSyncScope): StudyState? =
        database.studyDao().state(scope.requireOwner(preferencesStore), scope.workspaceId)

    internal suspend fun hasPendingStudy(workspaceId: String): Boolean = database.studyDao().pendingCount(workspaceId) > 0

    internal suspend fun beginStudyPull(scope: ReviewSyncScope): StudyPull = database.withTransaction {
        val dao = database.studyDao()
        val owner = scope.requireOwner(preferencesStore)
        dao.ensureScope(owner, scope.workspaceId)
        val after = dao.state(owner, scope.workspaceId)?.requestedCursor ?: 0L
        StudyPull(owner, scope.workspaceId, UUID.randomUUID().toString(), after).also { dao.beginPull(it) }
    }

    internal suspend fun resetStudyCursor(scope: ReviewSyncScope) = database.withTransaction {
        val dao = database.studyDao()
        val owner = scope.requireOwner(preferencesStore)
        dao.invalidatePull(owner, scope.workspaceId)
        dao.state(owner, scope.workspaceId)?.let { dao.saveState(it.copy(replayCancellations = true)) }
    }

    internal suspend fun finishStudyRefresh(scope: ReviewSyncScope): String? = database.withTransaction {
        val state = requireNotNull(studyState(scope))
        val rejection = state.reconciliationError.studyRejection()
        database.studyDao().saveState(state.copy(
            refreshCardsJson = null, reconciliationError = rejection.copy(reason = null).encode()
        ))
        rejection.reason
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
        hasMoreHotChanges: Boolean,
        acknowledgedStatusOperations: Map<String, Set<String>>,
        preservePendingRows: Boolean,
        nextHotChangeId: Long?,
        study: StudyPage?,
        deviceAheadMillis: Long?,
        studyPull: StudyPull,
        reviewDeferralsIncluded: Boolean
    ): Set<String> = database.withTransaction {
        val owner = scope.requireOwner(preferencesStore)
        // The cancellation cursor need not change when a newer stack or card receipt wins.
        check(database.studyDao().finishPull(owner, scope.workspaceId, studyPull.requestId) == 1) {
            "Study pull '${studyPull.requestId}' was superseded in '${scope.workspaceId}'. Retry sync."
        }
        check(reviewDeferralsIncluded || changes.none { it.entityType is PersonalSyncEntityType }) {
            "Unexpected private change in a shared pull for '${scope.workspaceId}'."
        }
        val observed = hotStateLocalStore.applyRemoteHotEntries(
            workspaceId = scope.workspaceId,
            entries = changes.map { change ->
                RemoteBootstrapEntry(change.entityType, change.entityId, change.action, change.payload)
            },
            reviewOwner = owner,
            acknowledgedStatusOperations = acknowledgedStatusOperations,
            preservePendingRows = preservePendingRows,
            hasMoreHotChanges = hasMoreHotChanges,
            fieldPath = "pull.changes"
        )
        if (study != null) {
            database.applyStudyPage(
                owner, scope.workspaceId, studyPull.afterCancellation, study, deviceAheadMillis, timeProvider.currentTimeMillis()
            )
        }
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

    internal suspend fun applyTransitionReviewHistory(
        scope: ReviewSyncScope,
        afterReviewSequenceId: Long,
        page: RemoteReviewHistoryPullResponse
    ): Unit = database.withTransaction {
        val owner = scope.requireOwner(preferencesStore)
        reviewHistoryLocalStore.applyPageInTransaction(owner, scope.workspaceId, afterReviewSequenceId, page)
        scope.requireOwner(preferencesStore)
    }

    suspend fun applyReviewHistory(events: List<RemoteReviewHistoryEvent>) {
        reviewHistoryLocalStore.applyReviewHistory(events = events)
    }
}
