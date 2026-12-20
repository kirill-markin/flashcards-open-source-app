package com.flashcardsopensourceapp.data.local.database.review

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import kotlinx.coroutines.flow.Flow

internal const val effectiveReview = """NOT EXISTS (
    SELECT 1 FROM study_cancellations c WHERE c.workspaceId = review_logs.workspaceId
        AND c.actionId = review_logs.reviewLogId AND c.kind = 'review_rating'
)"""

@Dao
interface ReviewLogDao {
    @Insert(onConflict = OnConflictStrategy.ABORT)
    suspend fun insertReviewLog(reviewLog: ReviewLogEntity)

    @Query("SELECT * FROM review_logs WHERE $effectiveReview")
    fun observeReviewLogs(): Flow<List<ReviewLogEntity>>

    @Query("SELECT * FROM review_logs WHERE $effectiveReview")
    suspend fun effectiveLogs(): List<ReviewLogEntity>

    @Query("SELECT * FROM review_logs WHERE workspaceId = :workspace AND $effectiveReview")
    suspend fun effectiveLogs(workspace: String): List<ReviewLogEntity>

    @Query("SELECT reviewLogId FROM review_logs WHERE reviewLogId IN (:ids) AND $effectiveReview")
    suspend fun effectiveIds(ids: List<String>): List<String>

    @Query("SELECT reviewedAtMillis FROM review_logs INDEXED BY index_review_logs_reviewedAtMillis WHERE workspaceId = :workspace AND $effectiveReview ORDER BY reviewedAtMillis DESC LIMIT 1")
    suspend fun latestEffectiveReview(workspace: String): Long?

    @Query("SELECT COUNT(*) FROM review_logs")
    suspend fun countReviewLogs(): Int

    @Query("SELECT COUNT(*) FROM review_logs WHERE workspaceId = :workspaceId AND $effectiveReview")
    suspend fun countReviewLogs(workspaceId: String): Int

    @Query(
        """
        SELECT COUNT(*)
        FROM review_logs
        WHERE workspaceId = :workspaceId AND $effectiveReview
            AND reviewedAtMillis >= :startMillis
            AND reviewedAtMillis < :endMillis
        """
    )
    suspend fun countReviewLogsBetween(workspaceId: String, startMillis: Long, endMillis: Long): Int

    @Query(
        """
        SELECT EXISTS(
            SELECT 1
            FROM review_logs
            WHERE workspaceId = :workspaceId AND $effectiveReview
                AND reviewedAtMillis < :beforeMillis
            LIMIT 1
        )
        """
    )
    suspend fun hasReviewLogsBefore(workspaceId: String, beforeMillis: Long): Boolean

    @Query("SELECT * FROM review_logs ORDER BY reviewedAtMillis DESC")
    suspend fun loadReviewLogs(): List<ReviewLogEntity>

    @Query("SELECT * FROM review_logs WHERE reviewLogId IN (:reviewLogIds)")
    suspend fun loadReviewLogs(reviewLogIds: List<String>): List<ReviewLogEntity>

    @Query("SELECT * FROM review_logs WHERE reviewLogId = :reviewLogId LIMIT 1")
    suspend fun loadReviewLog(reviewLogId: String): ReviewLogEntity?

    @Query("SELECT * FROM review_logs WHERE workspaceId = :workspaceId ORDER BY reviewedAtMillis DESC")
    suspend fun loadReviewLogs(workspaceId: String): List<ReviewLogEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertReviewLogs(reviewLogs: List<ReviewLogEntity>)

    @Query("UPDATE review_logs SET cardId = :newCardId WHERE workspaceId = :workspaceId AND cardId = :oldCardId")
    suspend fun reassignReviewLogsToCard(workspaceId: String, oldCardId: String, newCardId: String)

    @Query("DELETE FROM review_logs WHERE reviewLogId IN (:reviewLogIds)")
    suspend fun deleteReviewLogs(reviewLogIds: List<String>)

    @Query("DELETE FROM review_logs")
    suspend fun deleteAllReviewLogs()

    @Query("UPDATE review_logs SET workspaceId = :newWorkspaceId WHERE workspaceId = :oldWorkspaceId")
    suspend fun reassignWorkspace(oldWorkspaceId: String, newWorkspaceId: String)
}
