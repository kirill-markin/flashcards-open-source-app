package com.flashcardsopensourceapp.data.local.database.review

import androidx.room.Dao
import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.Index
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.Upsert
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewModeSyncStateEntity
import com.flashcardsopensourceapp.data.local.database.entities.PracticeAnswerEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.database.progress.PersonalReview
import com.flashcardsopensourceapp.data.local.database.sync.deferralRejectedKey
import com.flashcardsopensourceapp.data.local.database.sync.practiceRejectedKey
import kotlinx.coroutines.flow.Flow

@Entity(
    tableName = "study_state", primaryKeys = ["ownerKey", "workspaceId"],
    foreignKeys = [ForeignKey(
        entity = ReviewModeSyncStateEntity::class, parentColumns = ["ownerKey", "workspaceId"],
        childColumns = ["ownerKey", "workspaceId"], onDelete = ForeignKey.CASCADE
    )]
)
data class StudyState(
    val ownerKey: String,
    val workspaceId: String,
    val stackJson: String,
    val cancellationCursor: Long,
    val refreshCardsJson: String?,
    val reconciliationError: String?,
    val deviceAheadMillis: Long?,
    val stackReceivedAtMillis: Long?,
    val replayCancellations: Boolean
) {
    val requestedCursor: Long get() = if (replayCancellations) 0L else cancellationCursor
}

@Entity(
    tableName = "study_cancellations", indices = [Index("workspaceId", "actionId")],
    primaryKeys = ["ownerKey", "workspaceId", "actionId"],
    foreignKeys = [ForeignKey(
        entity = ReviewModeSyncStateEntity::class, parentColumns = ["ownerKey", "workspaceId"],
        childColumns = ["ownerKey", "workspaceId"], onDelete = ForeignKey.CASCADE
    )]
)
data class StudyCancellationRow(
    val ownerKey: String,
    val workspaceId: String,
    val actionId: String,
    val kind: String,
    val pendingUndoId: String?,
    val confirmedUndoId: String?,
    val sequenceId: Long?,
    val afterCancellation: Long,
    val dispatched: Boolean
)

@Entity(
    tableName = "study_schedule_receipts", primaryKeys = ["ownerKey", "workspaceId", "installationId", "cardId"],
    foreignKeys = [ForeignKey(
        entity = ReviewModeSyncStateEntity::class, parentColumns = ["ownerKey", "workspaceId"],
        childColumns = ["ownerKey", "workspaceId"], onDelete = ForeignKey.CASCADE
    )]
)
data class StudyScheduleReceipt(
    val ownerKey: String,
    val workspaceId: String,
    val installationId: String,
    val cardId: String,
    val operationId: String,
    val expectedRevision: Long
)

@Entity(
    tableName = "study_pending",
    indices = [Index("ownerKey", "workspaceId", "cardId")],
    foreignKeys = [ForeignKey(
        entity = OutboxEntryEntity::class, parentColumns = ["outboxEntryId"],
        childColumns = ["operationId"], onDelete = ForeignKey.CASCADE
    )]
)
data class PendingStudyRow(
    @PrimaryKey val operationId: String,
    val ownerKey: String,
    val workspaceId: String,
    val cardId: String,
    val kind: String,
    val predatesRejection: Boolean,
    val dispatched: Boolean
)

@Entity(
    tableName = "study_invalidations",
    foreignKeys = [ForeignKey(
        entity = OutboxEntryEntity::class, parentColumns = ["outboxEntryId"],
        childColumns = ["operationId"], onDelete = ForeignKey.CASCADE
    )]
)
data class StudyInvalidation(@PrimaryKey val operationId: String, val refused: Boolean)

data class StudyInvalidationTarget(val operationId: String, val workspaceId: String, val cardId: String)

@Entity(
    tableName = "study_pulls", primaryKeys = ["ownerKey", "workspaceId"],
    foreignKeys = [ForeignKey(
        entity = ReviewModeSyncStateEntity::class, parentColumns = ["ownerKey", "workspaceId"],
        childColumns = ["ownerKey", "workspaceId"], onDelete = ForeignKey.CASCADE
    )]
)
data class StudyPull(val ownerKey: String, val workspaceId: String, val requestId: String, val afterCancellation: Long)

data class StudyWriteOrder(val operationId: String, val enqueueOrder: Long)

private const val pending = """
    SELECT o.* FROM study_pending p JOIN outbox_entries o ON p.operationId = o.outboxEntryId
    WHERE p.ownerKey = :owner AND p.workspaceId = :workspace
"""

@Dao
interface StudyDao {
    @Query("INSERT OR IGNORE INTO review_mode_sync_state(ownerKey, workspaceId) VALUES (:owner, :workspace)")
    suspend fun ensureScope(owner: String, workspace: String)

    @Query("SELECT * FROM study_state WHERE ownerKey = :owner AND workspaceId = :workspace")
    suspend fun state(owner: String, workspace: String): StudyState?

    @Query("SELECT reconciliationError FROM study_state WHERE ownerKey = :owner AND workspaceId = :workspace")
    fun observeRejection(owner: String, workspace: String): Flow<String?>

    @Upsert
    suspend fun saveState(state: StudyState)

    @Upsert
    suspend fun index(row: PendingStudyRow)

    @Upsert
    suspend fun beginPull(pull: StudyPull)

    @Query("DELETE FROM study_pulls WHERE ownerKey = :owner AND workspaceId = :workspace AND requestId = :request")
    suspend fun finishPull(owner: String, workspace: String, request: String): Int

    @Query("DELETE FROM study_pulls WHERE ownerKey = :owner AND workspaceId = :workspace")
    suspend fun invalidatePull(owner: String, workspace: String)

    @Upsert
    suspend fun invalidate(row: StudyInvalidation)

    @Query("""
        SELECT EXISTS(
            SELECT 1 FROM outbox_entries o JOIN study_invalidations i ON i.operationId = o.outboxEntryId
            WHERE o.workspaceId = :workspace AND o.entityType = 'card' AND o.entityId = :card AND i.refused = 0
              AND o.rowid > COALESCE((SELECT rowid FROM outbox_entries WHERE outboxEntryId = :action), 0)
        )
    """)
    suspend fun invalidated(workspace: String, card: String, action: String): Boolean

    @Query("""
        SELECT EXISTS(SELECT 1 FROM cards WHERE cardId = :card AND workspaceId = :workspace
            AND deletedAtMillis IS NULL AND status = 'active')
    """)
    suspend fun activeCard(workspace: String, card: String): Boolean

    @Query("""
        SELECT i.operationId, o.workspaceId, o.entityId AS cardId
        FROM study_invalidations i JOIN outbox_entries o ON o.outboxEntryId = i.operationId
        WHERE i.operationId IN (:ids)
    """)
    suspend fun invalidations(ids: List<String>): List<StudyInvalidationTarget>

    @Query("UPDATE study_invalidations SET refused = 1 WHERE operationId IN (:ids)")
    suspend fun refuseInvalidations(ids: List<String>)

    @Query("DELETE FROM study_invalidations WHERE operationId IN (:ids)")
    suspend fun releaseInvalidations(ids: List<String>)

    @Query("SELECT outboxEntryId AS operationId, rowid AS enqueueOrder FROM outbox_entries WHERE outboxEntryId IN (:ids)")
    suspend fun writeOrder(ids: List<String>): List<StudyWriteOrder>

    @Query("$pending AND o.installationId = :installation AND p.cardId = :card ORDER BY o.rowid DESC LIMIT 1")
    suspend fun predecessor(owner: String, workspace: String, installation: String, card: String): OutboxEntryEntity?

    @Query("$pending AND o.installationId = :installation AND p.operationId IN (:ids) ORDER BY o.rowid")
    suspend fun accepted(owner: String, workspace: String, installation: String, ids: List<String>): List<OutboxEntryEntity>

    @Upsert
    suspend fun saveScheduleReceipt(receipt: StudyScheduleReceipt)

    @Query("""
        SELECT * FROM study_schedule_receipts WHERE ownerKey = :owner AND workspaceId = :workspace
            AND installationId = :installation AND cardId = :card
    """)
    suspend fun scheduleReceipt(owner: String, workspace: String, installation: String, card: String): StudyScheduleReceipt?

    @Query("""
        DELETE FROM study_schedule_receipts WHERE ownerKey = :owner AND workspaceId = :workspace
            AND installationId = :installation AND cardId = :card AND expectedRevision <= :revision
    """)
    suspend fun retireScheduleReceipt(owner: String, workspace: String, installation: String, card: String, revision: Long)

    @Query("$pending AND p.cardId = :card AND p.kind = 'review_rating' ORDER BY o.rowid DESC LIMIT 1")
    suspend fun schedule(owner: String, workspace: String, card: String): OutboxEntryEntity?

    @Query("$pending AND p.cardId = :card AND p.kind IN ('review_rating','review_later') ORDER BY o.rowid DESC LIMIT 1")
    suspend fun hold(owner: String, workspace: String, card: String): OutboxEntryEntity?

    @Query("""
        SELECT o.* FROM study_pending p JOIN outbox_entries o ON p.operationId = o.outboxEntryId
        WHERE p.workspaceId = :workspace AND p.cardId = :card AND p.kind = 'review_rating'
        ORDER BY o.rowid LIMIT 1
    """)
    suspend fun firstGrade(workspace: String, card: String): OutboxEntryEntity?

    @Query("$pending ORDER BY o.rowid")
    suspend fun writes(owner: String, workspace: String): List<OutboxEntryEntity>

    @Query("UPDATE study_pending SET dispatched = 1 WHERE operationId IN (:operations) AND dispatched = 0")
    suspend fun dispatch(operations: List<String>)

    @Query("UPDATE study_pending SET predatesRejection = 1 WHERE ownerKey = :owner AND workspaceId = :workspace")
    suspend fun markBeforeRejection(owner: String, workspace: String)

    @Query("""
        $pending AND o.entityType = 'study_action' AND (p.predatesRejection = 0 OR NOT :reconciling)
        ORDER BY o.rowid DESC LIMIT 20
    """)
    suspend fun latest(owner: String, workspace: String, reconciling: Boolean): List<OutboxEntryEntity>

    @Query("""
        SELECT o.entityId FROM study_pending p JOIN outbox_entries o ON p.operationId = o.outboxEntryId
        WHERE p.workspaceId = :workspace AND p.kind = 'review_rating'
    """)
    suspend fun pendingGradeIds(workspace: String): List<String>

    @Query("SELECT COUNT(*) FROM study_pending WHERE ownerKey = :owner AND workspaceId = :workspace AND kind = 'review_rating'")
    suspend fun pendingReviewGradeCount(owner: String, workspace: String): Long

    @Query("""
        UPDATE outbox_entries SET workspaceId = :destination
        WHERE workspaceId = :source AND entityType IN ('study_action','study_undo')
    """)
    suspend fun moveOutbox(source: String, destination: String)

    @Query("""
        UPDATE study_pending SET ownerKey = :owner, workspaceId = :workspace, cardId = :card
        WHERE operationId = :operation AND ownerKey = :sourceOwner AND workspaceId = :sourceWorkspace AND dispatched = 0
    """)
    suspend fun movePending(
        operation: String, sourceOwner: String, sourceWorkspace: String, owner: String, workspace: String, card: String
    ): Int

    @Query("""
        SELECT r.* FROM review_mode_sync_state s JOIN progress_personal_reviews r
            ON r.ownerKey = s.ownerKey AND r.workspaceId = s.workspaceId
        WHERE s.workspaceId = :workspace
    """)
    suspend fun personalReviewsForFork(workspace: String): List<PersonalReview>

    @Query("""
        UPDATE progress_personal_reviews SET ownerKey = :destination
        WHERE ownerKey = :source AND workspaceId = :workspace
    """)
    suspend fun transferReviewOwner(source: String, destination: String, workspace: String)

    @Query("""
        UPDATE progress_personal_reviews SET actionId = :newId
        WHERE ownerKey IN (SELECT ownerKey FROM review_mode_sync_state WHERE workspaceId = :workspace)
            AND workspaceId = :workspace AND actionId = :oldId
    """)
    suspend fun reidentifyPersonalReview(workspace: String, oldId: String, newId: String)

    @Query("""
        INSERT OR IGNORE INTO study_cancellations(
            ownerKey, workspaceId, actionId, kind, pendingUndoId, confirmedUndoId, sequenceId, afterCancellation, dispatched
        )
        SELECT :destination, workspaceId, actionId, kind, NULL, NULL, sequenceId, afterCancellation, dispatched
        FROM study_cancellations
        WHERE ownerKey = :source AND workspaceId = :workspace AND kind = 'review_rating' AND pendingUndoId IS NULL
    """)
    suspend fun copySharedCancellations(source: String, destination: String, workspace: String)

    @Query("""
        SELECT r.reviewLogId FROM review_logs r WHERE r.workspaceId = :workspace
            AND r.reviewLogId = r.clientEventId AND NOT EXISTS (
                SELECT 1 FROM study_pending p WHERE p.workspaceId = r.workspaceId AND p.operationId = r.reviewLogId
            ) LIMIT 1
    """)
    suspend fun unverifiedGrade(workspace: String): String?

    @Query("""
        SELECT a.attemptId FROM practice_answers a WHERE a.workspaceId = :workspace AND (
            a.practiceSequenceId IS NOT NULL OR a.answeredAtServerIso IS NOT NULL OR NOT EXISTS (
                SELECT 1 FROM outbox_entries o WHERE o.workspaceId = a.workspaceId AND o.entityId = a.attemptId
                    AND o.entityType IN ('practice_answer','study_action')
            )
        ) LIMIT 1
    """)
    suspend fun untransferablePractice(workspace: String): String?

    @Query("""
        SELECT EXISTS(SELECT 1 FROM outbox_entries WHERE workspaceId = :workspace AND (
            (entityType = 'practice_answer' AND instr(payloadJson, '"$practiceRejectedKey":true') > 0) OR
            (entityType = 'review_deferral' AND instr(payloadJson, '"$deferralRejectedKey":true') > 0)
        ))
    """)
    suspend fun hasRejectedReviewDiagnostics(workspace: String): Boolean

    @Query("""
        SELECT outboxEntryId FROM outbox_entries
        WHERE workspaceId = :workspace AND entityType IN ('study_action','study_undo','practice_answer')
            AND (attemptCount > 0 OR instr(payloadJson, :marker) > 0 OR EXISTS (
                SELECT 1 FROM study_pending p WHERE p.operationId = outbox_entries.outboxEntryId AND p.dispatched = 1
            )) LIMIT 1
    """)
    suspend fun dispatchedStudy(workspace: String, marker: String): String?

    @Query("SELECT EXISTS(SELECT 1 FROM study_schedule_receipts WHERE workspaceId = :workspace AND cardId = :card)")
    suspend fun hasScheduleReceipt(workspace: String, card: String): Boolean

    @Query("SELECT COUNT(*) FROM study_pending WHERE workspaceId = :workspace")
    suspend fun pendingCount(workspace: String): Int

    @Query("""
        SELECT r.* FROM review_logs r WHERE r.workspaceId = :workspace AND NOT EXISTS (
            SELECT 1 FROM study_cancellations c WHERE (c.ownerKey = :owner OR c.pendingUndoId IS NULL) AND c.workspaceId = r.workspaceId
                AND c.actionId = r.reviewLogId AND c.kind = 'review_rating'
        ) ORDER BY r.reviewedAtMillis DESC
    """)
    suspend fun effectiveReviews(owner: String, workspace: String): List<ReviewLogEntity>

    @Query("""
        SELECT a.* FROM practice_answers a WHERE a.ownerKey = :owner AND a.workspaceId = :workspace AND NOT EXISTS (
            SELECT 1 FROM study_cancellations c WHERE c.ownerKey = a.ownerKey AND c.workspaceId = a.workspaceId
                AND c.actionId = a.attemptId AND c.kind = 'practice_rating'
        ) ORDER BY a.answeredAtMillis DESC
    """)
    suspend fun effectivePractice(owner: String, workspace: String): List<PracticeAnswerEntity>

    @Query("""
        SELECT actionId FROM study_cancellations
        WHERE workspaceId = :workspace AND kind = 'review_rating' AND pendingUndoId IS NULL
        LIMIT 1
    """)
    suspend fun confirmedReviewCancellation(workspace: String): String?

    @Query("""
        SELECT DISTINCT actionId FROM study_cancellations
        WHERE workspaceId = :workspace AND kind = 'review_rating' AND pendingUndoId IS NULL
    """)
    suspend fun confirmedReviewCancellationIds(workspace: String): List<String>

    @Query("""
        SELECT EXISTS(SELECT 1 FROM study_cancellations
            WHERE workspaceId = :workspace AND actionId = :id AND kind = 'review_rating' AND pendingUndoId IS NULL)
    """)
    suspend fun confirmedReviewCancelled(workspace: String, id: String): Boolean

    @Query("SELECT * FROM study_cancellations WHERE ownerKey = :owner AND workspaceId = :workspace")
    fun observeCancellations(owner: String, workspace: String): Flow<List<StudyCancellationRow>>

    @Query("""
        SELECT actionId FROM study_cancellations
        WHERE ownerKey = :owner AND workspaceId = :workspace AND actionId IN (:ids)
    """)
    suspend fun cancelled(owner: String, workspace: String, ids: List<String>): List<String>

    @Query("""
        SELECT * FROM study_cancellations WHERE ownerKey = :owner AND workspaceId = :workspace
            AND actionId IN (:ids) AND confirmedUndoId IS NOT NULL
    """)
    suspend fun confirmedUndos(owner: String, workspace: String, ids: List<String>): List<StudyCancellationRow>

    @Query("""
        SELECT EXISTS(SELECT 1 FROM study_cancellations WHERE ownerKey = :owner AND workspaceId = :workspace
            AND actionId = :action AND (pendingUndoId = :operation OR confirmedUndoId = :operation))
    """)
    suspend fun hasUndo(owner: String, workspace: String, action: String, operation: String): Boolean

    @Upsert
    suspend fun cancel(rows: List<StudyCancellationRow>)

    @Query("DELETE FROM study_cancellations WHERE ownerKey = :owner AND workspaceId = :workspace AND pendingUndoId = :id")
    suspend fun revoke(owner: String, workspace: String, id: String)

    @Query("""
        DELETE FROM review_deferrals
        WHERE ownerKey = :owner AND workspaceId = :workspace AND lastModifiedByReplicaId = :replica
          AND NOT EXISTS (
            SELECT 1 FROM study_pending p WHERE p.ownerKey = :owner AND p.workspaceId = :workspace
                AND p.cardId = review_deferrals.cardId AND p.kind IN ('review_rating','review_later')
          )
    """)
    suspend fun removeUnconfirmedHolds(owner: String, workspace: String, replica: String): Int

    @Query("""
        UPDATE study_cancellations SET dispatched = 1, afterCancellation = MAX(afterCancellation, :after)
        WHERE workspaceId = :workspace AND pendingUndoId IN (:operations) AND dispatched = 0
    """)
    suspend fun dispatchUndos(workspace: String, operations: List<String>, after: Long)

    @Query("""
        UPDATE study_cancellations SET dispatched = 1, pendingUndoId = NULL, confirmedUndoId = :operation
        WHERE ownerKey = :owner AND workspaceId = :workspace AND actionId = :action
    """)
    suspend fun confirmUndo(owner: String, workspace: String, action: String, operation: String): Int

    @Query("UPDATE review_mode_sync_state SET practiceRevision = practiceRevision + 1 WHERE ownerKey = :owner AND workspaceId = :workspace")
    suspend fun invalidatePractice(owner: String, workspace: String)

    @Query("DELETE FROM progress_review_schedule_cache")
    suspend fun invalidateSchedule()
}
