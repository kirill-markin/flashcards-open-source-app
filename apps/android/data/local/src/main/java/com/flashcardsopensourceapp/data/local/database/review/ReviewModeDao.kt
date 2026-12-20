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
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticeCard
import java.time.Instant

data class PracticeProgressDate(
    val localDate: String,
    val sequenceId: Long?
)

data class PracticeProgressCounts(
    val answerCount: Int,
    val distinctCardCount: Int,
    val coveredAnswers: Int,
    val coveredCards: Int,
    val newAnswers: Int,
    val newCards: Int
)

data class PracticeProgressAnswer(
    val attemptId: String,
    val localDate: String,
    val sequenceId: Long?,
    val afterSequence: Long?
)

private const val unsentPractice = """EXISTS (
    SELECT 1 FROM study_pending p WHERE p.operationId = a.attemptId AND p.ownerKey = a.ownerKey
        AND p.workspaceId = a.workspaceId AND p.kind = 'practice_rating' AND p.dispatched = 0
)"""

private const val newPractice = """(practiceSequenceId > :watermark OR
    (practiceSequenceId IS NULL AND answeredAtServerIso IS NULL AND
        (progressAfterSequence >= :watermark OR (progressAfterSequence IS NULL AND rowid > :baseRowId) OR $unsentPractice)))"""

private const val effectivePractice = """NOT EXISTS (
    SELECT 1 FROM study_cancellations c WHERE c.ownerKey = a.ownerKey AND c.workspaceId = a.workspaceId
        AND c.actionId = a.attemptId AND c.kind = 'practice_rating'
)"""

private const val practiceProgressAnswers = """
    SELECT attemptId, localDate, practiceSequenceId AS sequenceId,
        CASE WHEN answeredAtServerIso IS NULL THEN
            CASE WHEN $unsentPractice THEN 9223372036854775807 ELSE progressAfterSequence END
        END AS afterSequence
    FROM practice_answers a
    WHERE $effectivePractice AND ownerKey = :owner AND workspaceId = :workspace
"""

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
        SELECT rowid FROM practice_answers
        WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId AND practiceSequenceId IS NULL
        ORDER BY rowid DESC LIMIT 1
        """
    )
    abstract suspend fun latestLocalPracticeRowId(ownerKey: String, workspaceId: String): Long?

    @Query(
        """
        SELECT rowid FROM practice_answers a
        WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId AND rowid > :afterRowId AND NOT $unsentPractice
            AND practiceSequenceId IS NULL AND answeredAtServerIso IS NULL
            AND attemptId NOT IN (
                SELECT entityId FROM outbox_entries
                WHERE workspaceId = :workspaceId AND installationId = :installationId
                    AND entityType = 'practice_answer' AND operationType = 'append'
                    AND attemptCount = 0 AND instr(payloadJson, :reviewScope) > 0
            )
        ORDER BY rowid DESC LIMIT 1
        """
    )
    abstract suspend fun latestPossiblySentPracticeRowId(
        ownerKey: String, workspaceId: String, afterRowId: Long, installationId: String, reviewScope: String
    ): Long?

    @Query(
        """
        SELECT localDate, MIN(practiceSequenceId) AS sequenceId FROM practice_answers a
        WHERE $effectivePractice AND ownerKey = :ownerKey AND workspaceId = :workspaceId
        GROUP BY localDate
        """
    )
    abstract suspend fun loadPracticeDates(ownerKey: String, workspaceId: String): List<PracticeProgressDate>

    @Query("$practiceProgressAnswers AND practiceSequenceId IS NULL")
    abstract suspend fun unsequencedPractice(owner: String, workspace: String): List<PracticeProgressAnswer>

    @Query("$practiceProgressAnswers AND attemptId IN (:ids)")
    abstract suspend fun changedPractice(
        owner: String, workspace: String, ids: List<String>
    ): List<PracticeProgressAnswer>

    @Query("""
        UPDATE practice_answers SET progressAfterSequence = :after
        WHERE ownerKey = :owner AND workspaceId = :workspace AND attemptId IN (:ids)
            AND progressAfterSequence IS NULL AND practiceSequenceId IS NULL AND answeredAtServerIso IS NULL
    """)
    abstract suspend fun dispatchPractice(owner: String, workspace: String, ids: List<String>, after: Long)

    @Query("""
        SELECT MIN(practiceSequenceId) FROM practice_answers a
        WHERE $effectivePractice AND ownerKey = :owner AND workspaceId = :workspace AND localDate = :date
    """)
    abstract suspend fun firstPracticeSequence(owner: String, workspace: String, date: String): Long?

    @Query("""
        SELECT EXISTS(SELECT 1 FROM practice_answers a
            WHERE $effectivePractice AND ownerKey = :owner AND workspaceId = :workspace AND cardId = :card
                AND localDate BETWEEN :from AND :to AND practiceSequenceId <= :watermark)
    """)
    abstract suspend fun hasCoveredCard(
        owner: String, workspace: String, card: String, from: String, to: String, watermark: Long
    ): Boolean

    @Query(
        """
        SELECT COUNT(*) AS answerCount, COUNT(DISTINCT cardId) AS distinctCardCount,
            COUNT(CASE WHEN practiceSequenceId <= :watermark THEN 1 END) AS coveredAnswers,
            COUNT(DISTINCT CASE WHEN practiceSequenceId <= :watermark THEN cardId END) AS coveredCards,
            COUNT(CASE WHEN $newPractice THEN 1 END) AS newAnswers,
            COUNT(DISTINCT CASE WHEN $newPractice THEN cardId END) AS newCards
        FROM practice_answers a
        WHERE $effectivePractice AND ownerKey = :ownerKey AND workspaceId = :workspaceId
            AND localDate BETWEEN :from AND :to
        """
    )
    abstract suspend fun loadPracticeProgressCounts(
        ownerKey: String, workspaceId: String, from: String, to: String, watermark: Long?, baseRowId: Long?
    ): PracticeProgressCounts

    @Query(
        """
        SELECT a.workspaceId, a.cardId, substr(c.frontText, 1, 200) AS frontText, COUNT(*) AS answerCount
        FROM practice_answers a
        LEFT JOIN cards c ON c.workspaceId = a.workspaceId AND c.cardId = a.cardId AND c.deletedAtMillis IS NULL
        WHERE $effectivePractice AND a.ownerKey = :ownerKey AND a.workspaceId IN (:workspaceIds)
            AND a.localDate BETWEEN :from AND :to
        GROUP BY a.workspaceId, a.cardId
        ORDER BY answerCount DESC, a.workspaceId, a.cardId
        LIMIT :limit OFFSET :offset
        """
    )
    abstract suspend fun loadPracticeProgressCards(
        ownerKey: String, workspaceIds: List<String>, from: String, to: String, limit: Int, offset: Int
    ): List<ProgressPracticeCard>

    @Query(
        """
        SELECT * FROM practice_answers a
        WHERE $effectivePractice AND ownerKey = :ownerKey AND workspaceId = :workspaceId AND practiceSequenceId > :afterSequenceId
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
        SELECT * FROM practice_answers a
        WHERE $effectivePractice AND ownerKey = :ownerKey AND workspaceId = :workspaceId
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
        SELECT * FROM practice_answers a
        WHERE $effectivePractice AND ownerKey = :ownerKey AND workspaceId = :workspaceId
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
        SELECT * FROM practice_answers a
        WHERE $effectivePractice AND ownerKey = :ownerKey AND workspaceId = :workspaceId AND localDate = :localDate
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
        SELECT * FROM practice_answers a
        WHERE $effectivePractice AND ownerKey = :ownerKey AND workspaceId = :workspaceId AND cardId = :cardId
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
        progressAfterSequence = if (practiceSequenceId != null || other.practiceSequenceId != null) null
            else progressAfterSequence ?: other.progressAfterSequence,
        practiceSequenceId = practiceSequenceId ?: other.practiceSequenceId
    )
}
