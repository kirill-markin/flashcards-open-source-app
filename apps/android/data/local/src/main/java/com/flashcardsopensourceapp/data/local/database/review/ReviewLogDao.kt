package com.flashcardsopensourceapp.data.local.database.review

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import kotlinx.coroutines.flow.Flow

@Dao
interface ReviewLogDao {
    @Insert(onConflict = OnConflictStrategy.ABORT)
    suspend fun insertReviewLog(reviewLog: ReviewLogEntity)

    @Query("SELECT * FROM review_logs")
    fun observeReviewLogs(): Flow<List<ReviewLogEntity>>

    @Query("SELECT COUNT(*) FROM review_logs")
    suspend fun countReviewLogs(): Int

    @Query("SELECT COUNT(*) FROM review_logs WHERE workspaceId = :workspaceId")
    suspend fun countReviewLogs(workspaceId: String): Int

    @Query(
        """
        SELECT COUNT(*)
        FROM review_logs
        WHERE workspaceId = :workspaceId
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
            WHERE workspaceId = :workspaceId
                AND reviewedAtMillis >= :startMillis
                AND reviewedAtMillis < :endMillis
            LIMIT 1
        )
        """
    )
    suspend fun hasWorkspaceReviewLogsBetween(
        workspaceId: String,
        startMillis: Long,
        endMillis: Long
    ): Boolean

    @Query(
        """
        SELECT EXISTS(
            SELECT 1
            FROM review_logs
            WHERE workspaceId = :workspaceId
                AND reviewedAtMillis < :beforeMillis
            LIMIT 1
        )
        """
    )
    suspend fun hasReviewLogsBefore(workspaceId: String, beforeMillis: Long): Boolean

    @Query("SELECT workspaceId FROM workspaces")
    suspend fun reviewWorkspaceIds(): List<String>

    // Shared scheduled history has no reviewer IDs. Practice history has a private owner.
    @Query(
        """
        SELECT MAX(answeredAt) FROM (
            SELECT MAX(reviewedAtMillis) AS answeredAt FROM review_logs
            WHERE replicaId IN (:replicaIds) AND reviewedAtMillis < :beforeMillis
            UNION ALL
            SELECT MAX(answeredAtMillis) AS answeredAt FROM practice_answers
            WHERE ownerKey = :ownerKey AND answeredAtMillis < :beforeMillis
        )
        """
    )
    suspend fun latestPersonalAnswerBefore(replicaIds: List<String>, ownerKey: String, beforeMillis: Long): Long?

    @Query("SELECT DISTINCT reviewedAtMillis / :bucketMillis FROM review_logs")
    suspend fun loadDistinctReviewTimeBuckets(bucketMillis: Long): List<Long>

    @Query(
        """
        SELECT COUNT(*)
        FROM review_logs
        WHERE reviewedAtMillis >= :startMillis
            AND reviewedAtMillis < :endMillis
        """
    )
    suspend fun countReviewLogsBetween(startMillis: Long, endMillis: Long): Int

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
