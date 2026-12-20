package com.flashcardsopensourceapp.data.local.repository.progress.snapshots

import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressReviewHistoryStateEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressReviewScheduleCardDueEntity
import com.flashcardsopensourceapp.data.local.database.entities.SyncStateEntity
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticeIdentity
import com.flashcardsopensourceapp.data.local.model.progress.ProgressReviewHistoryWatermark
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatus
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.PracticeProgressVersion
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressObservedInputs
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressPendingReviewFingerprintEntry

internal fun createReviewHistoryFingerprint(
    reviewHistoryStates: List<ProgressReviewHistoryStateEntity>,
    pendingReviewEntries: List<ProgressPendingReviewFingerprintEntry>,
    syncStates: List<SyncStateEntity>,
    workspaceIds: List<String>
): String {
    val workspaceIdSet = workspaceIds.toSet()
    val relevantHistoryStates = reviewHistoryStates.filter { historyState ->
        workspaceIdSet.contains(historyState.workspaceId)
    }.sortedBy(ProgressReviewHistoryStateEntity::workspaceId)
    val relevantPendingReviewEntries = pendingReviewEntries.filter { entry ->
        workspaceIdSet.contains(entry.workspaceId)
    }
    val relevantSyncStates = syncStates.filter { syncState ->
        workspaceIdSet.contains(syncState.workspaceId)
    }.sortedBy(SyncStateEntity::workspaceId)

    val historyFingerprint = relevantHistoryStates.joinToString(separator = "|") { historyState ->
        "${historyState.workspaceId}:${historyState.historyVersion}"
    }
    val pendingReviewIds = relevantPendingReviewEntries.map(ProgressPendingReviewFingerprintEntry::outboxEntryId).sorted()
    val reviewSequenceFingerprint = relevantSyncStates.joinToString(separator = "|") { syncState ->
        "${syncState.workspaceId}:${syncState.lastReviewSequenceId}"
    }
    return "$historyFingerprint:${pendingReviewIds.joinToString(separator = ",")}:$reviewSequenceFingerprint"
}

internal fun createReviewScheduleFingerprint(
    reviewScheduleCards: List<ProgressReviewScheduleCardDueEntity>,
    pendingCardUpsertOutboxEntries: List<OutboxEntryEntity>,
    workspaceIds: List<String>
): String {
    val workspaceIdSet = workspaceIds.toSet()
    val cardFingerprint = reviewScheduleCards.filter { card ->
        workspaceIdSet.contains(card.workspaceId)
    }.sortedWith(
        compareBy<ProgressReviewScheduleCardDueEntity> { card -> card.workspaceId }
            .thenBy { card -> card.cardId }
    ).joinToString(separator = "|") { card ->
        "${card.workspaceId}:${card.cardId}:${card.dueAtMillis ?: "new"}"
    }
    val pendingCardFingerprint = pendingCardUpsertOutboxEntries.filter { entry ->
        workspaceIdSet.contains(entry.workspaceId) &&
            entry.entityType == "card" &&
            entry.operationType == "upsert" &&
            entry.affectsReviewSchedule
    }.sortedWith(
        compareBy<OutboxEntryEntity> { entry -> entry.workspaceId }
            .thenBy { entry -> entry.outboxEntryId }
    ).joinToString(separator = "|") { entry ->
        "${entry.workspaceId}:${entry.outboxEntryId}:${entry.entityId}"
    }

    return "$cardFingerprint::$pendingCardFingerprint"
}

internal fun isProgressReviewScheduleLocalScopeHydrated(
    syncStates: List<SyncStateEntity>,
    workspaceIds: List<String>
): Boolean {
    val syncStatesByWorkspaceId = syncStates.associateBy(SyncStateEntity::workspaceId)
    return workspaceIds.all { workspaceId ->
        syncStatesByWorkspaceId[workspaceId]?.hasHydratedHotState == true
    }
}

internal data class ProgressReviewHistoryVersion(
    val scopeKey: String,
    val workspaceId: String,
    val reviewHistoryFingerprint: String,
    val reviewSequenceId: Long,
    val practiceIdentity: ProgressPracticeIdentity?,
    val practiceVersions: List<PracticeProgressVersion>
)

private data class ProgressReviewHistoryObservation(
    val history: ProgressReviewHistoryVersion,
    val lastSuccessfulSyncAtMillis: Long?,
    val hasUnacknowledgedChange: Boolean,
    val acknowledgedSequenceId: Long?,
    val acknowledgedPracticeSequences: Map<String, Long>?
)

internal class ProgressReviewHistorySyncCheckpoint {
    private var observation: ProgressReviewHistoryObservation? = null

    // Room publishes the cursor, sync result and cache on separate flows.
    @Synchronized
    fun shouldRefresh(
        scopeKey: String,
        reviewHistoryFingerprint: String,
        inputs: ProgressObservedInputs,
        cachedWatermarks: List<ProgressReviewHistoryWatermark>?,
        cachedPracticeWatermarks: Map<String, Long>?,
        isLocalCacheReady: Boolean
    ): Boolean {
        val workspaceId = inputs.cloudSettings.activeWorkspaceId ?: inputs.cloudSettings.linkedWorkspaceId
        val syncState = inputs.syncStates.firstOrNull { it.workspaceId == workspaceId }
        if (syncState == null) {
            observation = null
            return false
        }
        val history = ProgressReviewHistoryVersion(
            scopeKey = scopeKey,
            workspaceId = syncState.workspaceId,
            reviewHistoryFingerprint = reviewHistoryFingerprint,
            reviewSequenceId = syncState.lastReviewSequenceId,
            practiceIdentity = inputs.practice.identity,
            practiceVersions = inputs.practice.versions
        )
        val sameScope = observation?.takeIf {
            it.history.scopeKey == scopeKey && it.history.workspaceId == workspaceId
        }
        val previous = sameScope?.takeIf { it.history.practiceIdentity == history.practiceIdentity }
        val changed = sameScope != null && sameScope.history != history
        val status = inputs.syncStatus
        val success = status.lastSuccessfulSyncAtMillis
        val successful = isLocalCacheReady && status.status == SyncStatus.Idle && status.lastErrorMessage.isEmpty() &&
            success != null &&
            (syncState.lastSuccessfulSyncAtMillis == success || (syncState.lastSyncAttemptAtMillis == null && changed))
        val newSuccess = successful && success != previous?.lastSuccessfulSyncAtMillis
        val pending = previous?.hasUnacknowledgedChange == true || changed
        if (!newSuccess && previous != null && !changed) return false

        val cached = cachedWatermarks?.firstOrNull { it.workspaceId == workspaceId }?.reviewSequenceId ?: 0L
        val acknowledged = previous?.acknowledgedSequenceId?.takeUnless { changed }
        val acknowledgedPractice = previous?.acknowledgedPracticeSequences?.takeUnless { changed }
        val practiceBehind = history.practiceVersions.any { version ->
            version.lastPracticeSequenceId > ((acknowledgedPractice ?: cachedPracticeWatermarks)?.get(version.workspaceId) ?: 0L)
        }
        val cancellationBehind = history.practiceVersions.any { version ->
            val watermark = cachedWatermarks?.firstOrNull { it.workspaceId == version.workspaceId }
            version.cancellationCursor > (watermark?.cancellationSequenceId ?: 0L)
        }
        val behind = syncState.lastReviewSequenceId > (acknowledged ?: cached) || practiceBehind || cancellationBehind
        val latePage = successful && previous != null && practiceBehind && history.practiceVersions.any { version ->
            val prior = previous.history.practiceVersions.firstOrNull { it.workspaceId == version.workspaceId }
            version.lastPracticeSequenceId > (prior?.lastPracticeSequenceId ?: 0L)
        }
        observation = ProgressReviewHistoryObservation(
            history = history,
            lastSuccessfulSyncAtMillis = if (newSuccess) success else previous?.lastSuccessfulSyncAtMillis,
            hasUnacknowledgedChange = pending,
            acknowledgedSequenceId = acknowledged,
            acknowledgedPracticeSequences = acknowledgedPractice
        )
        val lateUndo = successful && cancellationBehind && history.practiceVersions.any { version ->
            val prior = previous?.history?.practiceVersions?.firstOrNull { it.workspaceId == version.workspaceId }
            prior != null && version.cancellationCursor > prior.cancellationCursor
        }
        return latePage || lateUndo || newSuccess && (behind || pending)
    }

    @Synchronized
    fun historyForRefresh(
        scopeKey: String,
        reviewHistoryFingerprint: String,
        practiceIdentity: ProgressPracticeIdentity
    ): ProgressReviewHistoryVersion? {
        return observation?.history?.takeIf {
            it.scopeKey == scopeKey && it.reviewHistoryFingerprint == reviewHistoryFingerprint &&
                it.practiceIdentity == practiceIdentity
        }
    }

    @Synchronized
    fun recordCacheWrite(
        history: ProgressReviewHistoryVersion?,
        watermarks: List<ProgressReviewHistoryWatermark>,
        practiceWatermarks: Map<String, Long>?
    ) {
        val current = observation ?: return
        if (history == null || history != current.history) return
        // Legacy responses omit the watermark. Only this process can vouch for the observed history.
        val acknowledged = watermarks.firstOrNull { it.workspaceId == history.workspaceId }?.reviewSequenceId
            ?: history.reviewSequenceId
        val practice = history.practiceVersions.associate { version ->
            version.workspaceId to (practiceWatermarks?.get(version.workspaceId) ?: version.lastPracticeSequenceId)
        }
        observation = current.copy(
            hasUnacknowledgedChange = acknowledged < history.reviewSequenceId ||
                history.practiceVersions.any { practice.getValue(it.workspaceId) < it.lastPracticeSequenceId },
            acknowledgedSequenceId = acknowledged,
            acknowledgedPracticeSequences = practice
        )
    }
}

internal fun didSyncCompleteWithReviewHistoryChange(
    previousSuccessfulSyncAtMillis: Long?,
    currentSuccessfulSyncAtMillis: Long?,
    previousReviewHistoryFingerprint: String?,
    currentReviewHistoryFingerprint: String
): Boolean {
    if (previousReviewHistoryFingerprint == null) {
        return false
    }
    if (currentSuccessfulSyncAtMillis == null || currentSuccessfulSyncAtMillis == previousSuccessfulSyncAtMillis) {
        return false
    }

    return previousReviewHistoryFingerprint != currentReviewHistoryFingerprint
}

internal fun didSyncCompleteWithReviewScheduleChange(
    previousSuccessfulSyncAtMillis: Long?,
    currentSuccessfulSyncAtMillis: Long?,
    previousReviewScheduleFingerprint: String?,
    currentReviewScheduleFingerprint: String
): Boolean {
    if (previousReviewScheduleFingerprint == null) {
        return false
    }
    if (currentSuccessfulSyncAtMillis == null || currentSuccessfulSyncAtMillis == previousSuccessfulSyncAtMillis) {
        return false
    }

    return previousReviewScheduleFingerprint != currentReviewScheduleFingerprint
}

internal data class ProgressReviewScheduleSyncRefreshTrackerState(
    val serializedScopeKey: String,
    val reviewScheduleFingerprint: String,
    val hasUnacknowledgedReviewScheduleChange: Boolean,
    val sawSyncSuccessAfterReviewScheduleChange: Boolean,
    val lastSuccessfulSyncAtMillis: Long?
)

internal data class ProgressReviewScheduleSyncRefreshTrackerResult(
    val state: ProgressReviewScheduleSyncRefreshTrackerState,
    val shouldRefresh: Boolean
)

internal fun updateProgressReviewScheduleSyncRefreshTrackerState(
    previousState: ProgressReviewScheduleSyncRefreshTrackerState?,
    serializedScopeKey: String,
    reviewScheduleFingerprint: String,
    hasPendingScheduleImpactingCardChanges: Boolean,
    currentSuccessfulSyncAtMillis: Long?
): ProgressReviewScheduleSyncRefreshTrackerResult {
    val scopedPreviousState = previousState?.takeIf { state ->
        state.serializedScopeKey == serializedScopeKey
    }
    val previousSuccessfulSyncAtMillis = scopedPreviousState?.lastSuccessfulSyncAtMillis
    val didSyncSuccessAdvance = scopedPreviousState != null &&
        currentSuccessfulSyncAtMillis != null &&
        currentSuccessfulSyncAtMillis != previousSuccessfulSyncAtMillis
    val didReviewScheduleFingerprintChange = scopedPreviousState != null &&
        scopedPreviousState.reviewScheduleFingerprint != reviewScheduleFingerprint
    val hasUnacknowledgedReviewScheduleChange = scopedPreviousState
        ?.hasUnacknowledgedReviewScheduleChange == true ||
        hasPendingScheduleImpactingCardChanges ||
        didReviewScheduleFingerprintChange
    val sawSyncSuccessAfterReviewScheduleChange = scopedPreviousState
        ?.sawSyncSuccessAfterReviewScheduleChange == true ||
        (hasUnacknowledgedReviewScheduleChange && didSyncSuccessAdvance)
    val shouldRefresh = hasUnacknowledgedReviewScheduleChange &&
        sawSyncSuccessAfterReviewScheduleChange &&
        hasPendingScheduleImpactingCardChanges.not()

    return ProgressReviewScheduleSyncRefreshTrackerResult(
        state = ProgressReviewScheduleSyncRefreshTrackerState(
            serializedScopeKey = serializedScopeKey,
            reviewScheduleFingerprint = reviewScheduleFingerprint,
            hasUnacknowledgedReviewScheduleChange = if (shouldRefresh) {
                false
            } else {
                hasUnacknowledgedReviewScheduleChange
            },
            sawSyncSuccessAfterReviewScheduleChange = if (shouldRefresh) {
                false
            } else {
                sawSyncSuccessAfterReviewScheduleChange
            },
            lastSuccessfulSyncAtMillis = currentSuccessfulSyncAtMillis
        ),
        shouldRefresh = shouldRefresh
    )
}
