package com.flashcardsopensourceapp.data.local.database.review

import android.icu.util.TimeZone
import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Transaction
import androidx.room.Update
import com.flashcardsopensourceapp.data.local.database.entities.PracticeAnswerEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewDeferralEntity
import java.time.Instant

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

    @Query(
        """
        UPDATE practice_answers SET practiceSequenceId = NULL
        WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId AND practiceSequenceId IS NOT NULL
        """
    )
    abstract suspend fun clearTransferredPracticeSequences(ownerKey: String, workspaceId: String)

    @Query(
        """
        SELECT * FROM practice_answers
        WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId AND attemptId IN (:attemptIds)
        """
    )
    protected abstract suspend fun loadDuplicateAnswers(
        ownerKey: String,
        workspaceId: String,
        attemptIds: List<String>
    ): List<PracticeAnswerEntity>

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    protected abstract suspend fun insertAnswers(answers: List<PracticeAnswerEntity>): List<Long>

    @Update
    protected abstract suspend fun updateAnswers(answers: List<PracticeAnswerEntity>)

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
        val duplicates = answers.filterIndexed { index, _ -> rowIds[index] == -1L }
        val inserted = answers.size - duplicates.size
        val updates = mutableListOf<PracticeAnswerEntity>()
        val byAttempt = duplicates.groupBy(PracticeAnswerEntity::attemptId)
        for (ids in byAttempt.keys.chunked(900)) {
            val existing = loadDuplicateAnswers(ownerKey, workspaceId, ids).associateBy(PracticeAnswerEntity::attemptId)
            for (id in ids) {
                val stored = checkNotNull(existing[id]) {
                    "Practice sequence ${byAttempt.getValue(id).first().practiceSequenceId} already belongs to another attempt."
                }
                val merged = byAttempt.getValue(id).fold(stored) { current, answer -> current.mergeReplay(answer) }
                if (merged != stored) updates.add(merged)
            }
        }
        if (updates.isNotEmpty()) updateAnswers(updates)
        if (inserted > 0 || updates.isNotEmpty()) invalidatePractice(ownerKey, workspaceId)
        return inserted
    }
}

// Intl resolves both of these ICU canonical IDs to UTC on the server.
private fun canonicalPracticeTimeZone(id: String): String? = when (val zone = TimeZone.getCanonicalID(id)) {
    "Etc/GMT" -> "Etc/UTC"
    else -> zone
}

private fun PracticeAnswerEntity.mergeReplay(other: PracticeAnswerEntity): PracticeAnswerEntity {
    val merged = withServerMetadataFrom(other)
    val replay = other.withServerMetadataFrom(this)
    val sameZone = timeZone == other.timeZone ||
        canonicalPracticeTimeZone(timeZone)?.let { it == canonicalPracticeTimeZone(other.timeZone) } == true
    val sameServerTime = merged.answeredAtServerIso == replay.answeredAtServerIso ||
        merged.answeredAtServerIso?.let(Instant::parse) == replay.answeredAtServerIso?.let(Instant::parse)
    require(sameZone && sameServerTime &&
        merged == replay.copy(timeZone = timeZone, answeredAtServerIso = merged.answeredAtServerIso)
    ) { "Conflicting practice answer for attempt $attemptId." }
    return merged
}

private fun PracticeAnswerEntity.withServerMetadataFrom(other: PracticeAnswerEntity): PracticeAnswerEntity {
    // A pending answer's day can differ near midnight across time zone database versions.
    val confirming = answeredAtServerIso == null && practiceSequenceId == null &&
        other.answeredAtServerIso != null && other.practiceSequenceId != null
    return copy(
        localDate = if (confirming) other.localDate else localDate,
        answeredAtServerIso = answeredAtServerIso ?: other.answeredAtServerIso,
        practiceSequenceId = practiceSequenceId ?: other.practiceSequenceId
    )
}
