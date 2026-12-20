package com.flashcardsopensourceapp.data.local.database.progress

import androidx.room.Dao
import androidx.room.Embedded
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import com.flashcardsopensourceapp.data.local.database.entities.ProgressLocalCacheStateEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressLocalDayCountEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressReviewHistoryStateEntity
import kotlinx.coroutines.flow.Flow

private const val effectivePersonalReview = """
    r.ownerKey = :owner AND r.workspaceId = :workspace
    AND NOT EXISTS (SELECT 1 FROM study_cancellations c WHERE c.ownerKey = r.ownerKey
        AND c.workspaceId = r.workspaceId AND c.actionId = r.actionId AND c.kind = 'review_rating')
"""

private const val confirmedReviewDays = """
    SELECT localDate, MAX(afterSequence) AS afterSequence,
        MAX(throughSequence) AS throughSequence FROM progress_personal_reviews r
"""

private const val cancelledAnswerSql = """
    SELECT c.workspaceId, c.actionId, c.sequenceId, c.afterCancellation, c.dispatched,
        COALESCE(a.localDate, r.localDate) AS localDate, r.rating AS reviewRating,
        COALESCE(a.practiceSequenceId, r.throughSequence) AS throughSequence, a.cardId AS practiceCardId,
        c.kind = 'practice_rating' AS isPractice
    FROM study_cancellations c
    LEFT JOIN progress_personal_reviews r ON c.kind = 'review_rating' AND r.ownerKey = c.ownerKey
        AND r.workspaceId = c.workspaceId AND r.actionId = c.actionId
    LEFT JOIN practice_answers a ON c.kind = 'practice_rating' AND a.ownerKey = c.ownerKey
        AND a.workspaceId = c.workspaceId AND a.attemptId = c.actionId
    WHERE c.ownerKey = :owner AND c.workspaceId = :workspace AND c.kind IN ('review_rating','practice_rating')
"""

data class PersonalReviewHistoryRow(@Embedded val review: PersonalReview, val cancelled: Boolean)

@Dao
interface ProgressLocalCacheDao {
    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun rememberReview(review: PersonalReview)

    @Query("""
        SELECT actionId FROM progress_personal_reviews
        WHERE ownerKey = :owner AND workspaceId = :workspace AND actionId IN (:ids)
    """)
    suspend fun personalIds(owner: String, workspace: String, ids: List<String>): List<String>

    @Query("""
        SELECT r.actionId FROM review_mode_sync_state s JOIN progress_personal_reviews r
            ON s.ownerKey = r.ownerKey AND s.workspaceId = r.workspaceId
        WHERE s.workspaceId = :workspace AND r.actionId IN (:ids)
    """)
    suspend fun attributedReviews(workspace: String, ids: List<String>): List<String>

    @Query("""
        UPDATE progress_personal_reviews SET afterSequence = MAX(afterSequence, :after),
            throughSequence = MIN(COALESCE(throughSequence, :through), :through), dispatched = 1
        WHERE ownerKey = :owner AND workspaceId = :workspace AND actionId = :id
    """)
    suspend fun confirmReview(owner: String, workspace: String, id: String, after: Long, through: Long)

    @Query("""
        SELECT reviewHistoryWatermarksJson FROM (
            SELECT reviewHistoryWatermarksJson FROM progress_summary_cache ORDER BY updatedAtMillis DESC LIMIT 1
        ) UNION ALL SELECT reviewHistoryWatermarksJson FROM (
            SELECT reviewHistoryWatermarksJson FROM progress_series_cache ORDER BY updatedAtMillis DESC LIMIT 1
        )
    """)
    suspend fun latestReportHistories(): List<String>

    @Query("""
        UPDATE progress_personal_reviews SET dispatched = 1, afterSequence = MAX(afterSequence, :after)
        WHERE ownerKey = :owner AND workspaceId = :workspace AND actionId IN (:ids) AND dispatched = 0
    """)
    suspend fun dispatchReviews(owner: String, workspace: String, ids: List<String>, after: Long)

    @Query("DELETE FROM progress_personal_reviews WHERE ownerKey = :owner AND workspaceId = :workspace AND actionId = :id")
    suspend fun forgetReview(owner: String, workspace: String, id: String)

    @Query("""
        SELECT r.*, EXISTS (
            SELECT 1 FROM study_cancellations c WHERE c.ownerKey = r.ownerKey AND c.workspaceId = r.workspaceId
                AND c.actionId = r.actionId AND c.kind = 'review_rating') AS cancelled
        FROM progress_personal_reviews r
    """)
    fun observePersonalReviews(): Flow<List<PersonalReviewHistoryRow>>

    @Query("""
        SELECT actionId FROM progress_personal_reviews
        WHERE ownerKey = :owner AND workspaceId = :workspace AND throughSequence IS NULL AND dispatched = 0
        LIMIT :limit
    """)
    suspend fun undispatchedReviewIds(owner: String, workspace: String, limit: Int): List<String>

    @Query("""
        $confirmedReviewDays WHERE $effectivePersonalReview AND throughSequence IS NOT NULL
            AND localDate IS NOT NULL GROUP BY localDate
    """)
    suspend fun reviewDays(owner: String, workspace: String): List<PersonalReviewDay>

    // Grouping by date here makes SQLite scan the date index instead of probing the changed IDs.
    @Query("SELECT r.* FROM progress_personal_reviews r WHERE $effectivePersonalReview AND r.actionId IN (:ids)")
    suspend fun changedReviews(owner: String, workspace: String, ids: List<String>): List<PersonalReview>

    @Query("""
        $confirmedReviewDays WHERE $effectivePersonalReview AND localDate = :date
            AND throughSequence IS NOT NULL GROUP BY localDate
    """)
    suspend fun reviewDay(owner: String, workspace: String, date: String): PersonalReviewDay?

    @Query("SELECT r.* FROM progress_personal_reviews r WHERE $effectivePersonalReview AND throughSequence IS NULL")
    suspend fun unsequencedReviews(owner: String, workspace: String): List<PersonalReview>

    @Query(cancelledAnswerSql)
    suspend fun cancelledAnswers(owner: String, workspace: String): List<CancelledAnswer>

    @Query("$cancelledAnswerSql AND c.actionId IN (:ids)")
    suspend fun cancelledAnswers(owner: String, workspace: String, ids: List<String>): List<CancelledAnswer>

    @Query("SELECT * FROM progress_local_cache_state WHERE workspaceId = :workspace")
    suspend fun workspaceCaches(workspace: String): List<ProgressLocalCacheStateEntity>

    @Query("SELECT * FROM progress_local_day_counts ORDER BY timeZone ASC, workspaceId ASC, localDate ASC")
    fun observeProgressLocalDayCounts(): Flow<List<ProgressLocalDayCountEntity>>

    @Query(
        """
        SELECT * FROM progress_local_day_counts
        WHERE timeZone = :timeZone AND workspaceId = :workspaceId AND localDate = :localDate
        LIMIT 1
        """
    )
    suspend fun loadProgressLocalDayCount(
        timeZone: String,
        workspaceId: String,
        localDate: String
    ): ProgressLocalDayCountEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertProgressLocalDayCount(entry: ProgressLocalDayCountEntity)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertProgressLocalDayCounts(entries: List<ProgressLocalDayCountEntity>)

    @Query(
        """
        DELETE FROM progress_local_day_counts
        WHERE timeZone = :timeZone AND workspaceId = :workspaceId
        """
    )
    suspend fun deleteProgressLocalDayCounts(
        timeZone: String,
        workspaceId: String
    )

    @Query("DELETE FROM progress_local_day_counts WHERE timeZone = :timeZone")
    suspend fun deleteProgressLocalDayCounts(timeZone: String)

    @Query("DELETE FROM progress_local_day_counts")
    suspend fun deleteAllProgressLocalDayCounts()

    @Query(
        """
        UPDATE progress_local_day_counts
        SET workspaceId = :newWorkspaceId
        WHERE workspaceId = :oldWorkspaceId
        """
    )
    suspend fun reassignWorkspaceProgressLocalDayCounts(
        oldWorkspaceId: String,
        newWorkspaceId: String
    )

    @Query("SELECT * FROM progress_review_history_state ORDER BY workspaceId ASC")
    fun observeProgressReviewHistoryStates(): Flow<List<ProgressReviewHistoryStateEntity>>

    @Query("SELECT * FROM progress_review_history_state ORDER BY workspaceId ASC")
    suspend fun loadProgressReviewHistoryStates(): List<ProgressReviewHistoryStateEntity>

    @Query("SELECT * FROM progress_review_history_state WHERE workspaceId = :workspaceId LIMIT 1")
    suspend fun loadProgressReviewHistoryState(workspaceId: String): ProgressReviewHistoryStateEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertProgressReviewHistoryState(entry: ProgressReviewHistoryStateEntity)

    @Query("DELETE FROM progress_review_history_state WHERE workspaceId = :workspaceId")
    suspend fun deleteProgressReviewHistoryState(workspaceId: String)

    @Query("DELETE FROM progress_review_history_state")
    suspend fun deleteAllProgressReviewHistoryStates()

    @Query(
        """
        UPDATE progress_review_history_state
        SET workspaceId = :newWorkspaceId
        WHERE workspaceId = :oldWorkspaceId
        """
    )
    suspend fun reassignProgressReviewHistoryState(
        oldWorkspaceId: String,
        newWorkspaceId: String
    )

    @Query("SELECT * FROM progress_local_cache_state ORDER BY timeZone ASC, workspaceId ASC")
    fun observeProgressLocalCacheStates(): Flow<List<ProgressLocalCacheStateEntity>>

    @Query(
        """
        SELECT * FROM progress_local_cache_state
        WHERE timeZone = :timeZone AND workspaceId = :workspaceId
        LIMIT 1
        """
    )
    suspend fun loadProgressLocalCacheState(
        timeZone: String,
        workspaceId: String
    ): ProgressLocalCacheStateEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertProgressLocalCacheState(entry: ProgressLocalCacheStateEntity)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertProgressLocalCacheStates(entries: List<ProgressLocalCacheStateEntity>)

    @Query(
        """
        DELETE FROM progress_local_cache_state
        WHERE timeZone = :timeZone AND workspaceId = :workspaceId
        """
    )
    suspend fun deleteProgressLocalCacheState(
        timeZone: String,
        workspaceId: String
    )

    @Query("DELETE FROM progress_local_cache_state WHERE timeZone = :timeZone")
    suspend fun deleteProgressLocalCacheStates(timeZone: String)

    @Query("DELETE FROM progress_local_cache_state")
    suspend fun deleteAllProgressLocalCacheStates()

    @Query(
        """
        UPDATE progress_local_cache_state
        SET workspaceId = :newWorkspaceId
        WHERE workspaceId = :oldWorkspaceId
        """
    )
    suspend fun reassignProgressLocalCacheStates(
        oldWorkspaceId: String,
        newWorkspaceId: String
    )
}
