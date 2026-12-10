package com.flashcardsopensourceapp.data.local.cloud.sync

import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.cloud.FirstCardAdditionAccount
import com.flashcardsopensourceapp.data.local.cloud.recordCardAdditionGuideRefresh
import java.time.Instant
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.identity.WorkspaceIdentityLocalStore
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapEntry
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteReviewHistoryEvent
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteSyncChange
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.database.entities.DeckEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.database.entities.SyncStateEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceSchedulerSettingsEntity
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCardMaintenanceAttempt
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.sync.CloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.model.sync.PersistedOutboxEntry
import com.flashcardsopensourceapp.data.local.model.sync.ReviewEventSyncPayload
import com.flashcardsopensourceapp.data.local.model.sync.SyncEntityType
import com.flashcardsopensourceapp.data.local.model.sync.SyncOperationPayload
import com.flashcardsopensourceapp.data.local.repository.progress.cache.LocalProgressCacheStore
import com.flashcardsopensourceapp.data.local.repository.shared.TimeProvider
import com.flashcardsopensourceapp.data.local.review.ReviewPreferencesStore
import kotlinx.coroutines.flow.Flow
import org.json.JSONObject

/*
 Keep Android bootstrap and sync application aligned with:
 - apps/ios/Flashcards/Flashcards/CloudSync/CloudSyncRunner.swift
 - apps/ios/Flashcards/Flashcards/LocalDatabase+Sync.swift
 */

class SyncLocalStore(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    reviewPreferencesStore: ReviewPreferencesStore,
    localProgressCacheStore: LocalProgressCacheStore,
    timeProvider: TimeProvider
) {
    private val reviewHistoryChangePublisher = ReviewHistoryChangePublisher()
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

    suspend fun loadOutboxEntries(workspaceId: String): List<PersistedOutboxEntry> {
        return outboxLocalStore.loadOutboxEntries(workspaceId = workspaceId)
    }

    internal suspend fun claimOutboxPushBatch(
        workspaceId: String,
        retainedAcknowledgements: Set<String>,
        scope: OutboxPushScope,
        guideAccount: FirstCardAdditionAccount?,
        deferredGuideOwners: Set<String>
    ): ClaimedOutboxBatch = database.withTransaction {
        val batch = outboxLocalStore.claimOutboxPushBatch(workspaceId, retainedAcknowledgements, scope, deferredGuideOwners)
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
        guideAccount: FirstCardAdditionAccount?
    ) = database.withTransaction {
        val latestAddition = acknowledgedAdditions.mapNotNull { (it.operation.payload as? SyncOperationPayload.Card)?.payload?.createdAt }
            .maxOfOrNull(Instant::parse)
        if (guideAccount != null && latestAddition != null) {
            database.recordCardAdditionGuideRefresh(guideAccount.refreshKey, latestAddition, settingsAttempt = null)
        }
        val dao = database.outboxDao()
        val retainedReplayOperations = if (retainReplayBoundary && operationIds.isNotEmpty()) {
            dao.loadOutboxEntriesByIds(workspaceId, operationIds).filter {
                JSONObject(it.payloadJson).optBoolean(bootstrapCardReplayKey)
            }.mapTo(mutableSetOf()) { it.outboxEntryId }
        } else emptySet()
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
    ): String {
        return workspaceIdentityLocalStore.reidentifyWorkspaceForkConflictEntity(
            workspaceId = workspaceId,
            entityType = entityType,
            entityId = entityId
        )
    }

    suspend fun forkWorkspaceIdentity(
        currentLocalWorkspaceId: String,
        sourceWorkspaceId: String,
        destinationWorkspaceId: String
    ): WorkspaceEntity {
        return workspaceIdentityLocalStore.forkWorkspaceIdentity(
            currentLocalWorkspaceId = currentLocalWorkspaceId,
            sourceWorkspaceId = sourceWorkspaceId,
            destinationWorkspaceId = destinationWorkspaceId
        )
    }

    suspend fun forkWorkspaceIdentity(
        currentLocalWorkspaceId: String,
        sourceWorkspaceId: String,
        destinationWorkspace: CloudWorkspaceSummary
    ): WorkspaceEntity {
        return workspaceIdentityLocalStore.forkWorkspaceIdentity(
            currentLocalWorkspaceId = currentLocalWorkspaceId,
            sourceWorkspaceId = sourceWorkspaceId,
            destinationWorkspace = destinationWorkspace
        )
    }

    suspend fun migrateLocalShellToLinkedWorkspace(
        workspace: CloudWorkspaceSummary,
        remoteWorkspaceIsEmpty: Boolean
    ): WorkspaceEntity {
        return workspaceIdentityLocalStore.migrateLocalShellToLinkedWorkspace(
            workspace = workspace,
            remoteWorkspaceIsEmpty = remoteWorkspaceIsEmpty
        )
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

    suspend fun bindGuestUpgradeToLinkedWorkspace(workspace: CloudWorkspaceSummary): WorkspaceEntity {
        return workspaceIdentityLocalStore.bindGuestUpgradeToLinkedWorkspace(workspace = workspace)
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
        return bootstrapLocalStore.applyBootstrapEntries(workspaceId = workspaceId, entries = entries)
    }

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
        applyPullChanges(workspaceId = workspaceId, changes = changes, acknowledgedStatusOperations = emptyMap())
    }

    internal suspend fun applyPullChanges(
        workspaceId: String,
        changes: List<RemoteSyncChange>,
        acknowledgedStatusOperations: Map<String, Set<String>>,
        preservePendingRows: Boolean = false
    ): Set<String> {
        return hotStateLocalStore.applyRemoteHotEntries(
            workspaceId = workspaceId,
            entries = changes.map { change ->
                RemoteBootstrapEntry(change.entityType, change.entityId, change.action, change.payload)
            },
            acknowledgedStatusOperations = acknowledgedStatusOperations,
            preservePendingRows = preservePendingRows,
            fieldPath = "pull.changes"
        )
    }

    internal suspend fun applyStatusReconciliationBootstrapEntries(
        workspaceId: String,
        entries: List<RemoteBootstrapEntry>,
        acknowledgedStatusOperations: Map<String, Set<String>>,
        refreshAllHotState: Boolean
    ): Set<String> {
        val entriesToApply = if (refreshAllHotState) {
            entries
        } else {
            entries.filter { entry ->
                entry.entityType == SyncEntityType.CARD && entry.entityId in acknowledgedStatusOperations
            }
        }
        return hotStateLocalStore.applyRemoteHotEntries(
            workspaceId = workspaceId,
            entries = entriesToApply,
            acknowledgedStatusOperations = acknowledgedStatusOperations,
            preservePendingRows = refreshAllHotState,
            fieldPath = "bootstrap.entries"
        )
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
