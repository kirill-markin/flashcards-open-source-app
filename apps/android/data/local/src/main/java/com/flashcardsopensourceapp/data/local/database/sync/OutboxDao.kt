package com.flashcardsopensourceapp.data.local.database.sync

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Update
import com.flashcardsopensourceapp.data.local.database.entities.CardAdditionGuideRefreshEntity
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.model.sync.RejectedReviewDeferral
import kotlinx.coroutines.flow.Flow

internal const val archivedPracticeWorkspaceKey = "_localPracticeWorkspace"
internal const val practiceRejectedKey = "_localPracticeRejected"
internal const val deferralRejectedKey = "_localDeferralRejected"
internal const val archivedDeferralWorkspaceKey = "_localDeferralWorkspace"
internal const val deferralReplayKey = "_localDeferralReplay"
private const val rejectedDeferral = """(entityType = 'review_deferral' AND instr(payloadJson, '"$deferralRejectedKey":true') > 0)"""
private const val rejectedPractice = """(entityType = 'practice_answer' AND instr(payloadJson, '"$practiceRejectedKey":true') > 0)"""
private const val replayedDeferral = """(entityType = 'review_deferral' AND operationType = 'upsert'
    AND instr(payloadJson, '"$deferralReplayKey":true') > 0 AND NOT $rejectedDeferral)"""
private const val localOnlyPersonal = "($rejectedPractice OR $rejectedDeferral OR $replayedDeferral)"
private const val archivedDeferral = """instr(payloadJson, '"$archivedDeferralWorkspaceKey":') > 0"""
private const val archivedPractice = """instr(payloadJson, '"$archivedPracticeWorkspaceKey":') > 0"""

private const val deferralScope = """
    workspaceId = :workspaceId AND installationId = :installationId
        AND NOT ($archivedDeferral) AND instr(payloadJson, :reviewScope) > 0
"""
private const val earlierDeferralRejection = """
    $rejectedDeferral AND EXISTS (
        SELECT 1 FROM outbox_entries AS receipt
        WHERE receipt.outboxEntryId IN (:operationIds) AND receipt.entityId = outbox_entries.entityId
            AND receipt.rowid > outbox_entries.rowid
    )
"""

data class LocalSyncDiagnosticsOutboxAggregate(
    val pendingOperationCount: Int,
    val failedOperationCount: Int,
    val oldestPendingOperationAtMillis: Long?
)

data class LocalSyncDiagnosticsOutboxProblemRow(
    val outboxEntryId: String,
    val entityId: String,
    val createdAtMillis: Long,
    val attemptCount: Int,
    val lastError: String?
)

@Dao
interface OutboxDao {
    @Query("""
        SELECT o.* FROM outbox_entries o LEFT JOIN study_pending p ON p.operationId = o.outboxEntryId
        WHERE o.workspaceId = :workspace AND (o.entityType = 'workspace_scheduler_settings'
            OR (o.entityType = 'study_action' AND p.kind = 'review_rating' AND p.ownerKey = :owner))
        ORDER BY o.rowid
    """)
    suspend fun schedulerReplay(workspace: String, owner: String): List<OutboxEntryEntity>

    @Query("""
        SELECT clientUpdatedAtIso FROM outbox_entries WHERE workspaceId = :workspace
            AND entityType = 'workspace_scheduler_settings' ORDER BY rowid DESC LIMIT 1
    """)
    suspend fun pendingSettingsVersion(workspace: String): String?

    @Query("SELECT * FROM card_addition_guide_refresh")
    suspend fun loadCardAdditionGuideRefreshes(): List<CardAdditionGuideRefreshEntity>

    @Query("SELECT * FROM card_addition_guide_refresh WHERE accountKey = :accountKey")
    suspend fun loadCardAdditionGuideRefresh(accountKey: String): CardAdditionGuideRefreshEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun saveCardAdditionGuideRefresh(refresh: CardAdditionGuideRefreshEntity)

    @Query("""
        UPDATE card_addition_guide_refresh
        SET settings_completed = NULL, settings_previousCompleted = NULL, settings_previousCutoff = NULL,
            latestAdditionAt = CASE WHEN :completed THEN latestAdditionAt ELSE NULL END
        WHERE accountKey = :accountKey AND revision = :revision
    """)
    suspend fun acknowledgeCardAdditionGuideSettings(accountKey: String, revision: String, completed: Boolean)

    @Query("DELETE FROM card_addition_guide_refresh WHERE accountKey = :accountKey AND revision = :revision")
    suspend fun finishCardAdditionGuideRefresh(accountKey: String, revision: String)

    @Update
    suspend fun updateOutboxEntries(entries: List<OutboxEntryEntity>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertOutboxEntry(entry: OutboxEntryEntity)

    @Query("SELECT COUNT(*) FROM outbox_entries WHERE NOT $localOnlyPersonal")
    fun observeOutboxEntriesCount(): Flow<Int>

    @Query("""
        SELECT * FROM outbox_entries
        WHERE entityType = 'card' AND operationType = 'upsert'
          AND instr(payloadJson, '"_localCardAdditionOwner":') > 0
    """)
    suspend fun loadPendingCardAdditions(): List<OutboxEntryEntity>

    @Query("SELECT COUNT(*) FROM outbox_entries WHERE NOT $localOnlyPersonal")
    suspend fun countOutboxEntries(): Int

    @Query("SELECT COUNT(*) FROM outbox_entries WHERE workspaceId = :workspaceId AND NOT $localOnlyPersonal")
    suspend fun countOutboxEntriesForWorkspace(workspaceId: String): Int

    @Query("""
        SELECT COUNT(*) FROM outbox_entries WHERE (:workspaceId IS NULL OR workspaceId = :workspaceId)
            AND entityType NOT IN ('review_deferral', 'practice_answer', 'study_action', 'study_undo')
    """)
    suspend fun countSharedOutboxEntries(workspaceId: String?): Int

    // The rowid preserves enqueue order across wall-clock corrections and in-place fork rewrites.
    @Query("SELECT * FROM outbox_entries WHERE workspaceId = :workspaceId AND NOT $localOnlyPersonal ORDER BY rowid ASC LIMIT :limit")
    suspend fun loadOutboxEntries(workspaceId: String, limit: Int): List<OutboxEntryEntity>

    @Query("""
        SELECT * FROM outbox_entries
        WHERE workspaceId = :workspaceId
          AND (entityType NOT IN ('review_deferral', 'practice_answer', 'study_action', 'study_undo')
            OR (installationId = :installationId AND instr(payloadJson, :reviewScope) > 0))
          AND NOT $localOnlyPersonal
          AND NOT (:reviewScope IS NULL AND entityType IN ('card', 'review_event', 'workspace_scheduler_settings')
            AND EXISTS (
                SELECT 1 FROM study_pending p JOIN outbox_entries earlier ON earlier.outboxEntryId = p.operationId
                WHERE p.workspaceId = :workspaceId AND earlier.rowid < outbox_entries.rowid AND (
                    (outbox_entries.entityType = 'card' AND p.cardId = outbox_entries.entityId)
                    OR (outbox_entries.entityType = 'review_event'
                        AND instr(outbox_entries.payloadJson, '"cardId":"' || p.cardId || '"') > 0)
                    OR (outbox_entries.entityType = 'workspace_scheduler_settings'
                        AND earlier.entityType = 'study_action' AND p.kind = 'review_rating')
                )
            ))
          AND (:serializedMarker IS NULL OR rowid <= (
            SELECT rowid FROM outbox_entries
            WHERE workspaceId = :workspaceId
              AND ((entityType = 'card' AND operationType = 'upsert')
                OR (entityType = 'review_event' AND operationType = 'append'))
              AND instr(payloadJson, :serializedMarker) > 0
            ORDER BY rowid DESC LIMIT 1
        ))
        ORDER BY rowid ASC LIMIT :limit
    """)
    suspend fun loadPushCandidates(
        workspaceId: String, installationId: String, limit: Int, reviewScope: String?, serializedMarker: String?
    ): List<OutboxEntryEntity>

    @Query("""
        SELECT entityId AS cardId, lastError AS reason FROM outbox_entries
        WHERE $deferralScope AND $rejectedDeferral AND lastError IS NOT NULL
        ORDER BY rowid DESC
    """)
    fun observeRejectedDeferrals(
        workspaceId: String, installationId: String, reviewScope: String
    ): Flow<List<RejectedReviewDeferral>>

    @Query("""
        SELECT * FROM outbox_entries
        WHERE $deferralScope AND $replayedDeferral AND outboxEntryId IN (:operationIds)
    """)
    suspend fun loadDeferralReplays(
        workspaceId: String, installationId: String, reviewScope: String, operationIds: List<String>
    ): List<OutboxEntryEntity>

    @Query("""
        DELETE FROM review_deferrals
        WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId AND lastModifiedByReplicaId = :replicaId
            AND (cardId, lastOperationId) IN (
                SELECT entityId, outboxEntryId FROM outbox_entries WHERE $deferralScope AND $replayedDeferral
            )
    """)
    suspend fun deleteMissingDeferralVersions(
        ownerKey: String, workspaceId: String, installationId: String, reviewScope: String, replicaId: String
    ): Int

    @Query("DELETE FROM outbox_entries WHERE $deferralScope AND $replayedDeferral")
    suspend fun finishDeferralReplays(workspaceId: String, installationId: String, reviewScope: String)

    @Query("DELETE FROM outbox_entries WHERE $deferralScope AND $earlierDeferralRejection")
    suspend fun deleteEarlierDeferralRejections(
        workspaceId: String, installationId: String, reviewScope: String, operationIds: List<String>
    )

    @Query("""
        SELECT lastError FROM outbox_entries
        WHERE workspaceId = :workspaceId AND installationId = :installationId AND instr(payloadJson, :reviewScope) > 0
            AND $rejectedPractice AND NOT ($archivedPractice)
        ORDER BY rowid DESC LIMIT 1
    """)
    suspend fun latestPracticeRejection(workspaceId: String, installationId: String, reviewScope: String): String?

    @Query("""
        SELECT * FROM outbox_entries
        WHERE workspaceId = :workspaceId AND $rejectedPractice AND $archivedPractice ORDER BY rowid
    """)
    suspend fun loadArchivedPracticeRejections(workspaceId: String): List<OutboxEntryEntity>

    // Transfers include warnings and unsent work. Replay receipts belong to the original workspace and replica.
    @Query("""
        SELECT * FROM outbox_entries
        WHERE workspaceId = :workspaceId AND entityType IN ('review_deferral', 'practice_answer', 'study_action', 'study_undo')
            AND instr(payloadJson, :reviewScope) > 0 AND NOT $replayedDeferral
        ORDER BY rowid
    """)
    suspend fun loadPersonalOutbox(workspaceId: String, reviewScope: String): List<OutboxEntryEntity>

    @Query("""
        SELECT EXISTS(SELECT 1 FROM outbox_entries
            WHERE workspaceId = :workspaceId AND entityType IN ('review_deferral', 'practice_answer', 'study_action', 'study_undo')
                AND installationId = :installationId AND instr(payloadJson, :reviewScope) > 0 AND NOT $localOnlyPersonal)
    """)
    suspend fun hasPersonalOutbox(workspaceId: String, installationId: String, reviewScope: String): Boolean

    @Query("""
        SELECT COUNT(*) FROM outbox_entries
        WHERE workspaceId = :workspaceId AND entityType IN ('review_deferral', 'practice_answer', 'study_action', 'study_undo') AND NOT $replayedDeferral
    """)
    suspend fun countPersonalOutbox(workspaceId: String): Int

    @Query("""
        SELECT EXISTS(SELECT 1 FROM outbox_entries
            WHERE workspaceId = :workspaceId AND entityType IN ('review_deferral', 'practice_answer', 'study_action', 'study_undo') AND NOT $localOnlyPersonal)
    """)
    suspend fun hasPersonalOutbox(workspaceId: String): Boolean

    @Query("""
        DELETE FROM practice_answers WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId AND attemptId = :attemptId
    """)
    suspend fun removePracticeAnswerForRemap(ownerKey: String, workspaceId: String, attemptId: String)

    @Query("SELECT EXISTS(SELECT 1 FROM outbox_entries WHERE outboxEntryId = :operationId)")
    suspend fun hasOutboxEntry(operationId: String): Boolean

    @Query("""
        SELECT clientUpdatedAtIso FROM outbox_entries
        WHERE $deferralScope AND outboxEntryId = :operationId AND entityId = :cardId
            AND entityType = 'review_deferral' AND operationType = 'upsert' AND NOT $localOnlyPersonal
    """)
    suspend fun pendingDeferralTime(
        workspaceId: String, installationId: String, reviewScope: String, cardId: String, operationId: String
    ): String?

    @Query("""
        DELETE FROM outbox_entries
        WHERE workspaceId = :workspaceId AND entityType IN ('review_deferral', 'practice_answer', 'study_action', 'study_undo')
            AND instr(payloadJson, :reviewScope) > 0
    """)
    suspend fun deletePersonalOutbox(workspaceId: String, reviewScope: String)

    @Query("""
        DELETE FROM review_deferrals
        WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId AND cardId = :cardId AND lastOperationId = :operationId
    """)
    suspend fun deleteDeferralVersion(ownerKey: String, workspaceId: String, cardId: String, operationId: String): Int

    @Query("""
        UPDATE review_mode_sync_state SET deferralRevision = deferralRevision + 1
        WHERE ownerKey = :ownerKey AND workspaceId = :workspaceId
    """)
    suspend fun invalidateDeferrals(ownerKey: String, workspaceId: String)

    @Query("SELECT * FROM outbox_entries WHERE workspaceId = :workspaceId AND outboxEntryId IN (:operationIds)")
    suspend fun loadOutboxEntriesByIds(workspaceId: String, operationIds: List<String>): List<OutboxEntryEntity>

    @Query("UPDATE outbox_entries SET payloadJson = :payloadJson WHERE outboxEntryId = :operationId")
    suspend fun updateOutboxPayload(operationId: String, payloadJson: String)

    @Query(
        """
        SELECT
            COUNT(CASE WHEN NOT $localOnlyPersonal THEN 1 END) AS pendingOperationCount,
            COUNT(CASE WHEN lastError IS NOT NULL AND lastError != '' THEN 1 END) AS failedOperationCount,
            MIN(CASE WHEN NOT $localOnlyPersonal THEN createdAtMillis END) AS oldestPendingOperationAtMillis
        FROM outbox_entries
        WHERE workspaceId = :workspaceId
            AND entityType = :entityType
            AND operationType = :operationType
        """
    )
    fun observeLocalSyncDiagnosticsOutboxAggregate(
        workspaceId: String,
        entityType: String,
        operationType: String
    ): Flow<LocalSyncDiagnosticsOutboxAggregate>

    @Query(
        """
        SELECT outboxEntryId, entityId, createdAtMillis, attemptCount, lastError
        FROM outbox_entries
        WHERE workspaceId = :workspaceId
            AND entityType = :entityType
            AND operationType = :operationType
            AND lastError IS NOT NULL
            AND lastError != ''
        ORDER BY createdAtMillis DESC, rowid DESC
        LIMIT :limit
        """
    )
    fun observeLocalSyncDiagnosticsOutboxProblemRows(
        workspaceId: String,
        entityType: String,
        operationType: String,
        limit: Int
    ): Flow<List<LocalSyncDiagnosticsOutboxProblemRow>>

    @Query(
        """
        SELECT * FROM outbox_entries
        WHERE workspaceId = :workspaceId AND entityType = 'card' AND entityId IN (:cardIds)
        ORDER BY rowid ASC
        """
    )
    suspend fun loadCardOutboxEntries(workspaceId: String, cardIds: List<String>): List<OutboxEntryEntity>

    // Cleanup deletes a shared card, so even study writes outside the current owner's push must protect it.
    @Query("""
        SELECT EXISTS(
            SELECT 1 FROM outbox_entries WHERE workspaceId = :workspaceId AND entityId = :cardId
                AND entityType = 'card' AND operationType = 'upsert'
        ) OR EXISTS(
            SELECT 1 FROM study_pending WHERE workspaceId = :workspaceId AND cardId = :cardId
        )
    """)
    suspend fun hasGuestDemoCleanupConflict(workspaceId: String, cardId: String): Boolean

    @Query("""
        SELECT clientUpdatedAtIso FROM outbox_entries
        WHERE workspaceId = :workspaceId AND entityType = 'card' AND entityId = :cardId
    """)
    suspend fun loadCardOutboxMutationTimes(workspaceId: String, cardId: String): List<String>

    @Query("""
        SELECT EXISTS(SELECT 1 FROM outbox_entries
            WHERE workspaceId = :workspaceId
              AND ((entityType = 'card' AND operationType = 'upsert')
                OR (entityType = 'review_event' AND operationType = 'append'))
              AND instr(payloadJson, :serializedMarker) > 0)
    """)
    suspend fun hasBootstrapCardReplay(workspaceId: String, serializedMarker: String): Boolean

    // Workspace snapshots, forks and history imports have no personal owner. Private rows require a scoped read.
    @Query("""
        SELECT * FROM outbox_entries WHERE workspaceId = :workspaceId
            AND entityType NOT IN ('review_deferral', 'practice_answer', 'study_action', 'study_undo')
        ORDER BY rowid ASC
    """)
    suspend fun loadAllOutboxEntries(workspaceId: String): List<OutboxEntryEntity>

    @Query(
        """
        SELECT * FROM outbox_entries
        WHERE workspaceId = :workspaceId
            AND entityType = 'review_event'
            AND operationType = 'append'
        ORDER BY createdAtMillis ASC, rowid ASC
        """
    )
    suspend fun loadPendingReviewEventOutboxEntries(workspaceId: String): List<OutboxEntryEntity>

    @Query(
        """
        SELECT * FROM outbox_entries
        WHERE entityType = 'review_event'
            AND operationType = 'append'
        ORDER BY createdAtMillis ASC, rowid ASC
        """
    )
    fun observePendingReviewEventOutboxEntries(): Flow<List<OutboxEntryEntity>>

    @Query(
        """
        SELECT * FROM outbox_entries
        WHERE entityType = 'card'
            AND operationType = 'upsert'
            AND affectsReviewSchedule = 1
        ORDER BY workspaceId ASC, createdAtMillis ASC, rowid ASC
        """
    )
    fun observePendingReviewScheduleCardUpsertOutboxEntries(): Flow<List<OutboxEntryEntity>>

    @Query("DELETE FROM outbox_entries WHERE workspaceId = :workspaceId")
    suspend fun deleteOutboxEntriesForWorkspace(workspaceId: String)

    @Query("DELETE FROM outbox_entries WHERE outboxEntryId IN (:operationIds)")
    suspend fun deleteOutboxEntries(operationIds: List<String>)

    @Query(
        """
        UPDATE outbox_entries
        SET attemptCount = attemptCount + 1, lastError = :errorMessage
        WHERE outboxEntryId IN (:operationIds)
        """
    )
    suspend fun markOutboxEntriesFailed(operationIds: List<String>, errorMessage: String)

}
