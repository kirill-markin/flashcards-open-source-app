package com.flashcardsopensourceapp.data.local.cloud.sync

import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.SyncStateEntity
import com.flashcardsopensourceapp.data.local.database.sync.PracticeHistoryCheckpoint
import com.flashcardsopensourceapp.data.local.model.sync.PracticeHistoryPage

internal class SyncStateLocalStore(
    private val database: AppDatabase
) {
    suspend fun ensureSyncState(workspaceId: String): SyncStateEntity {
        val existingSyncState = database.syncStateDao().loadSyncState(workspaceId = workspaceId)
        if (existingSyncState != null) {
            return existingSyncState
        }

        val syncState = emptySyncStateEntity(workspaceId = workspaceId)
        database.syncStateDao().insertSyncState(syncState = syncState)
        return syncState
    }

    suspend fun loadBlockedSyncMessage(workspaceId: String, installationId: String): String? {
        val syncState = database.syncStateDao().loadSyncState(workspaceId = workspaceId) ?: return null
        if (syncState.blockedInstallationId != installationId) {
            return null
        }

        return syncState.lastSyncError ?: "Cloud sync is blocked for this installation."
    }

    suspend fun recordSyncAttempt(workspaceId: String) {
        val syncState = ensureSyncState(workspaceId = workspaceId)
        database.syncStateDao().insertSyncState(
            syncState = syncState.copy(lastSyncAttemptAtMillis = System.currentTimeMillis())
        )
    }

    suspend fun markSyncFailure(workspaceId: String, errorMessage: String) {
        val syncState = ensureSyncState(workspaceId = workspaceId)
        database.syncStateDao().insertSyncState(
            syncState = syncState.copy(
                lastSyncAttemptAtMillis = System.currentTimeMillis(),
                lastSyncError = errorMessage,
                blockedInstallationId = null
            )
        )
    }

    suspend fun markSyncBlocked(
        workspaceId: String,
        installationId: String,
        errorMessage: String
    ) {
        val syncState = ensureSyncState(workspaceId = workspaceId)
        database.syncStateDao().insertSyncState(
            syncState = syncState.copy(
                lastSyncAttemptAtMillis = System.currentTimeMillis(),
                lastSyncError = errorMessage,
                blockedInstallationId = installationId
            )
        )
    }

    suspend fun markReviewHistoryImportPending(workspaceId: String) {
        val syncState = ensureSyncState(workspaceId = workspaceId)
        database.syncStateDao().insertSyncState(
            syncState = syncState.copy(
                hasHydratedReviewHistory = false,
                pendingReviewHistoryImport = true
            )
        )
    }

    suspend fun markReviewHistoryImportComplete(workspaceId: String) {
        val syncState = ensureSyncState(workspaceId = workspaceId)
        database.syncStateDao().insertSyncState(
            syncState = syncState.copy(pendingReviewHistoryImport = false)
        )
    }

    suspend fun loadPracticeHistoryCheckpoint(ownerKey: String, workspaceId: String): PracticeHistoryCheckpoint {
        val state = database.syncStateDao().loadReviewModeSyncState(ownerKey, workspaceId)
        return PracticeHistoryCheckpoint(
            ownerKey = ownerKey,
            workspaceId = workspaceId,
            lastPracticeSequenceId = state?.lastPracticeSequenceId ?: 0L,
            hasHydratedPracticeHistory = state?.hasHydratedPracticeHistory == true
        )
    }

    suspend fun saveHistoryCheckpointsInTransaction(
        workspaceId: String,
        checkpoint: PracticeHistoryCheckpoint?,
        practiceHistory: PracticeHistoryPage?,
        nextReviewSequenceId: Long,
        hasMoreReviews: Boolean
    ) {
        val dao = database.syncStateDao()
        val state = checkNotNull(dao.loadSyncState(workspaceId)) {
            "Missing sync state for history in workspace '$workspaceId'."
        }
        val reviewState = state.copy(
            lastReviewSequenceId = nextReviewSequenceId,
            hasHydratedReviewHistory = !hasMoreReviews && !state.pendingReviewHistoryImport
        )
        if (reviewState != state) dao.insertSyncState(reviewState)

        if (checkpoint == null) return
        val next = checkpoint.copy(
            lastPracticeSequenceId = practiceHistory?.nextPracticeSequenceId ?: checkpoint.lastPracticeSequenceId,
            hasHydratedPracticeHistory = practiceHistory?.practiceHasMore == false
        )
        if (next != checkpoint) dao.savePracticeHistoryCheckpoint(next)
    }

    suspend fun recordSyncResult(
        workspaceId: String,
        lastSyncCursor: String,
        lastReviewSequenceId: Long,
        hasHydratedHotState: Boolean,
        hasHydratedReviewHistory: Boolean,
        errorMessage: String?
    ) {
        val syncState = ensureSyncState(workspaceId = workspaceId)
        val nowMillis = System.currentTimeMillis()
        database.syncStateDao().insertSyncState(
            syncState = SyncStateEntity(
                workspaceId = workspaceId,
                lastSyncCursor = lastSyncCursor,
                lastReviewSequenceId = lastReviewSequenceId,
                hasHydratedHotState = hasHydratedHotState,
                hasHydratedReviewHistory = hasHydratedReviewHistory,
                pendingReviewHistoryImport = syncState.pendingReviewHistoryImport,
                lastSyncAttemptAtMillis = nowMillis,
                lastSuccessfulSyncAtMillis = if (errorMessage == null) nowMillis else syncState.lastSuccessfulSyncAtMillis,
                lastSyncError = errorMessage,
                blockedInstallationId = null
            )
        )
    }
}

internal fun emptySyncStateEntity(workspaceId: String): SyncStateEntity {
    return SyncStateEntity(
        workspaceId = workspaceId,
        lastSyncCursor = null,
        lastReviewSequenceId = 0L,
        hasHydratedHotState = false,
        hasHydratedReviewHistory = false,
        pendingReviewHistoryImport = false,
        lastSyncAttemptAtMillis = null,
        lastSuccessfulSyncAtMillis = null,
        lastSyncError = null,
        blockedInstallationId = null
    )
}
