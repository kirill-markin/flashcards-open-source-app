package com.flashcardsopensourceapp.data.local.database.sync

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Upsert
import com.flashcardsopensourceapp.data.local.database.entities.ReviewModeSyncStateEntity
import com.flashcardsopensourceapp.data.local.database.entities.SyncStateEntity
import kotlinx.coroutines.flow.Flow

data class PracticeHistoryCheckpoint(
    val ownerKey: String,
    val workspaceId: String,
    val lastPracticeSequenceId: Long,
    val hasHydratedPracticeHistory: Boolean
)

data class ReviewDeferralSnapshot(
    val ownerKey: String,
    val workspaceId: String,
    val reviewDeferralsSnapshotHotChangeId: Long?
)

// A verified union can change the account behind the local owner's checkpoint.
// A separate key keeps the cursor, answer rows and deferrals under their original local owner.
private const val practiceBindingPrefix = "'practice-history:' || length(:ownerKey) || ':' || :ownerKey || ':'"

@Dao
interface SyncStateDao {
    @Query("SELECT * FROM review_mode_sync_state WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId")
    suspend fun loadReviewModeSyncState(ownerKey: String, workspaceId: String): ReviewModeSyncStateEntity?

    @Query("SELECT * FROM review_mode_sync_state WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId")
    fun observeReviewModeSyncState(ownerKey: String, workspaceId: String): Flow<ReviewModeSyncStateEntity?>

    @Upsert(entity = ReviewModeSyncStateEntity::class)
    suspend fun savePracticeHistoryCheckpoint(checkpoint: PracticeHistoryCheckpoint)

    @Upsert(entity = ReviewModeSyncStateEntity::class)
    suspend fun saveReviewDeferralSnapshot(snapshot: ReviewDeferralSnapshot)

    @Query(
        """
        SELECT substr(ownerKey, length($practiceBindingPrefix) + 1) FROM review_mode_sync_state
        WHERE workspaceId = :workspaceId AND instr(ownerKey, $practiceBindingPrefix) = 1
        """
    )
    suspend fun loadPracticeHistoryAccountIds(ownerKey: String, workspaceId: String): List<String>

    @Query(
        """
        INSERT INTO review_mode_sync_state(ownerKey, workspaceId)
        VALUES ($practiceBindingPrefix || :canonicalAccountId, :workspaceId)
        """
    )
    suspend fun insertPracticeHistoryBinding(ownerKey: String, workspaceId: String, canonicalAccountId: String)

    @Query(
        """
        DELETE FROM review_mode_sync_state
        WHERE workspaceId = :workspaceId AND instr(ownerKey, $practiceBindingPrefix) = 1
        """
    )
    suspend fun deletePracticeHistoryBinding(ownerKey: String, workspaceId: String)

    @Query(
        """
        DELETE FROM review_mode_sync_state
        WHERE workspaceId = :workspaceId AND (ownerKey = :ownerKey OR instr(ownerKey, $practiceBindingPrefix) = 1)
        """
    )
    suspend fun deleteReviewModeScope(ownerKey: String, workspaceId: String)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertSyncState(syncState: SyncStateEntity)

    @Query("SELECT * FROM sync_state WHERE workspaceId = :workspaceId LIMIT 1")
    fun observeSyncState(workspaceId: String): Flow<SyncStateEntity?>

    @Query("SELECT * FROM sync_state WHERE workspaceId = :workspaceId LIMIT 1")
    suspend fun loadSyncState(workspaceId: String): SyncStateEntity?

    @Query("SELECT * FROM sync_state ORDER BY workspaceId ASC")
    fun observeSyncStates(): Flow<List<SyncStateEntity>>

    @Query("DELETE FROM sync_state")
    suspend fun deleteAllSyncState()

    @Query("DELETE FROM sync_state WHERE workspaceId = :workspaceId")
    suspend fun deleteSyncState(workspaceId: String)

    @Query("UPDATE sync_state SET workspaceId = :newWorkspaceId WHERE workspaceId = :oldWorkspaceId")
    suspend fun reassignWorkspace(oldWorkspaceId: String, newWorkspaceId: String)

    @Query(
        """
        UPDATE sync_state
        SET lastSyncError = NULL, blockedInstallationId = NULL
        WHERE blockedInstallationId IS NOT NULL
        """
    )
    suspend fun clearBlockedSyncState()
}
