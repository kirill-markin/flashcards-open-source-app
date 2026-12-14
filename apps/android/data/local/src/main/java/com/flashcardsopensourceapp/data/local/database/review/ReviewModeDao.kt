package com.flashcardsopensourceapp.data.local.database.review

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Transaction
import androidx.room.Update
import com.flashcardsopensourceapp.data.local.database.entities.PracticeAnswerEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewDeferralEntity

@Dao
abstract class ReviewModeDao {
    @Query("INSERT OR IGNORE INTO review_mode_sync_state(ownerKey, workspaceId) VALUES (:ownerKey, :workspaceId)")
    protected abstract suspend fun ensureScope(ownerKey: String, workspaceId: String)

    @Query("SELECT * FROM review_deferrals WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId AND cardId = :cardId")
    abstract suspend fun loadDeferral(ownerKey: String, workspaceId: String, cardId: String): ReviewDeferralEntity?

    @Query(
        """
        SELECT * FROM review_deferrals
        WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId AND deferralId = :deferralId
        """
    )
    abstract suspend fun loadDeferralById(ownerKey: String, workspaceId: String, deferralId: String): ReviewDeferralEntity?

    @Query(
        """
        SELECT * FROM review_deferrals
        WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId
            AND deletedAtMillis IS NULL AND deferredUntilMillis > :nowMillis
            AND (deferredUntilMillis, cardId) > (:afterDeadlineMillis, :afterCardId)
        ORDER BY deferredUntilMillis, cardId
        LIMIT :limit
        """
    )
    abstract suspend fun loadActiveDeferrals(
        ownerKey: String,
        workspaceId: String,
        nowMillis: Long,
        afterDeadlineMillis: Long,
        afterCardId: String,
        limit: Int
    ): List<ReviewDeferralEntity>

    @Insert
    protected abstract suspend fun insertDeferral(deferral: ReviewDeferralEntity)

    @Update
    protected abstract suspend fun updateDeferral(deferral: ReviewDeferralEntity)

    @Query(
        """
        UPDATE review_mode_sync_state SET deferralRevision = deferralRevision + 1
        WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId
        """
    )
    protected abstract suspend fun invalidateDeferrals(ownerKey: String, workspaceId: String)

    @Transaction
    open suspend fun upsertDeferral(deferral: ReviewDeferralEntity) {
        val existing = loadDeferral(deferral.ownerKey, deferral.workspaceId, deferral.cardId)
        if (existing == null) {
            ensureScope(deferral.ownerKey, deferral.workspaceId)
            insertDeferral(deferral)
        } else {
            val next = deferral.copy(deferralId = deferral.deferralId ?: existing.deferralId)
            if (next == existing) return
            updateDeferral(next)
        }
        invalidateDeferrals(deferral.ownerKey, deferral.workspaceId)
    }

    @Query(
        """
        SELECT * FROM practice_answers
        WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId AND attemptId = :attemptId
        """
    )
    abstract suspend fun loadPracticeAnswer(ownerKey: String, workspaceId: String, attemptId: String): PracticeAnswerEntity?

    @Query(
        """
        SELECT * FROM practice_answers
        WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId AND practiceSequenceId > :afterSequenceId
        ORDER BY practiceSequenceId
        LIMIT :limit
        """
    )
    abstract suspend fun loadPracticeHistory(
        ownerKey: String,
        workspaceId: String,
        afterSequenceId: Long,
        limit: Int
    ): List<PracticeAnswerEntity>

    suspend fun loadLocalPracticeHistory(
        ownerKey: String,
        workspaceId: String,
        before: PracticeAnswerEntity?,
        limit: Int
    ): List<PracticeAnswerEntity> {
        require(limit > 0) { "Practice history page size must be positive, got $limit." }
        if (before == null) return loadLatestPracticeAnswers(ownerKey, workspaceId, limit)
        require(before.ownerKey == ownerKey && before.workspaceId == workspaceId) {
            "Practice history cursor must belong to the requested owner and workspace."
        }
        return loadPracticeAnswersBefore(
            ownerKey, workspaceId, before.localDate, before.answeredAtMillis, before.attemptId, limit
        )
    }

    @Query(
        """
        SELECT * FROM practice_answers
        WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId
        ORDER BY localDate DESC, answeredAtMillis DESC, attemptId DESC
        LIMIT :limit
        """
    )
    protected abstract suspend fun loadLatestPracticeAnswers(
        ownerKey: String,
        workspaceId: String,
        limit: Int
    ): List<PracticeAnswerEntity>

    @Query(
        """
        SELECT * FROM practice_answers
        WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId
            AND (localDate, answeredAtMillis, attemptId) < (:beforeLocalDate, :beforeMillis, :beforeAttemptId)
        ORDER BY localDate DESC, answeredAtMillis DESC, attemptId DESC
        LIMIT :limit
        """
    )
    protected abstract suspend fun loadPracticeAnswersBefore(
        ownerKey: String,
        workspaceId: String,
        beforeLocalDate: String,
        beforeMillis: Long,
        beforeAttemptId: String,
        limit: Int
    ): List<PracticeAnswerEntity>

    @Query(
        """
        SELECT * FROM practice_answers
        WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId AND localDate = :localDate
            AND (answeredAtMillis, attemptId) < (:beforeMillis, :beforeAttemptId)
        ORDER BY answeredAtMillis DESC, attemptId DESC
        LIMIT :limit
        """
    )
    abstract suspend fun loadPracticeAnswersForDate(
        ownerKey: String,
        workspaceId: String,
        localDate: String,
        beforeMillis: Long,
        beforeAttemptId: String,
        limit: Int
    ): List<PracticeAnswerEntity>

    @Query(
        """
        SELECT * FROM practice_answers
        WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId AND cardId = :cardId
            AND (answeredAtMillis, attemptId) < (:beforeMillis, :beforeAttemptId)
        ORDER BY answeredAtMillis DESC, attemptId DESC
        LIMIT :limit
        """
    )
    abstract suspend fun loadPracticeAnswersForCard(
        ownerKey: String,
        workspaceId: String,
        cardId: String,
        beforeMillis: Long,
        beforeAttemptId: String,
        limit: Int
    ): List<PracticeAnswerEntity>

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    protected abstract suspend fun insertAnswers(answers: List<PracticeAnswerEntity>): List<Long>

    @Update
    protected abstract suspend fun updateAnswer(answer: PracticeAnswerEntity)

    @Query(
        """
        UPDATE review_mode_sync_state SET practiceRevision = practiceRevision + 1
        WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId
        """
    )
    protected abstract suspend fun invalidatePractice(ownerKey: String, workspaceId: String)

    @Transaction
    open suspend fun savePracticeAnswers(
        ownerKey: String,
        workspaceId: String,
        answers: List<PracticeAnswerEntity>
    ): Int {
        if (answers.isEmpty()) return 0
        require(answers.all { it.ownerKey == ownerKey && it.workspaceId == workspaceId }) {
            "Practice answers must belong to the requested owner and workspace."
        }
        ensureScope(ownerKey, workspaceId)
        val rowIds = insertAnswers(answers)
        var inserted = 0
        var enriched = false
        rowIds.forEachIndexed { index, rowId ->
            if (rowId != -1L) {
                inserted++
                return@forEachIndexed
            }
            val answer = answers[index]
            val stored = checkNotNull(loadPracticeAnswer(ownerKey, workspaceId, answer.attemptId)) {
                "Practice sequence ${answer.practiceSequenceId} already belongs to another attempt."
            }
            val merged = stored.withServerMetadataFrom(answer)
            require(merged == answer.withServerMetadataFrom(stored)) {
                "Conflicting practice answer for attempt ${answer.attemptId}."
            }
            if (merged != stored) {
                updateAnswer(merged)
                enriched = true
            }
        }
        if (inserted > 0 || enriched) invalidatePractice(ownerKey, workspaceId)
        return inserted
    }
}

private fun PracticeAnswerEntity.withServerMetadataFrom(other: PracticeAnswerEntity): PracticeAnswerEntity {
    return copy(
        answeredAtServerIso = answeredAtServerIso ?: other.answeredAtServerIso,
        practiceSequenceId = practiceSequenceId ?: other.practiceSequenceId
    )
}
