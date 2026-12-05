package com.flashcardsopensourceapp.data.local.database.sync

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Update
import com.flashcardsopensourceapp.data.local.database.entities.CardAdditionGuideRefreshEntity
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import kotlinx.coroutines.flow.Flow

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

    @Query("SELECT COUNT(*) FROM outbox_entries")
    fun observeOutboxEntriesCount(): Flow<Int>

    @Query("""
        SELECT * FROM outbox_entries
        WHERE entityType = 'card' AND operationType = 'upsert'
          AND instr(payloadJson, '"_localCardAdditionOwner":') > 0
    """)
    suspend fun loadPendingCardAdditions(): List<OutboxEntryEntity>

    @Query("SELECT COUNT(*) FROM outbox_entries")
    suspend fun countOutboxEntries(): Int

    @Query("SELECT COUNT(*) FROM outbox_entries WHERE workspaceId = :workspaceId")
    suspend fun countOutboxEntriesForWorkspace(workspaceId: String): Int

    // The rowid preserves enqueue order across wall-clock corrections and in-place fork rewrites.
    @Query("SELECT * FROM outbox_entries WHERE workspaceId = :workspaceId ORDER BY rowid ASC LIMIT :limit")
    suspend fun loadOutboxEntries(workspaceId: String, limit: Int): List<OutboxEntryEntity>

    @Query("""
        SELECT * FROM outbox_entries
        WHERE workspaceId = :workspaceId AND rowid <= (
            SELECT rowid FROM outbox_entries
            WHERE workspaceId = :workspaceId
              AND ((entityType = 'card' AND operationType = 'upsert')
                OR (entityType = 'review_event' AND operationType = 'append'))
              AND instr(payloadJson, :serializedMarker) > 0
            ORDER BY rowid DESC LIMIT 1
        )
        ORDER BY rowid ASC LIMIT :limit
    """)
    suspend fun loadOutboxReplayPrefix(workspaceId: String, limit: Int, serializedMarker: String): List<OutboxEntryEntity>

    @Query("SELECT * FROM outbox_entries WHERE workspaceId = :workspaceId AND outboxEntryId IN (:operationIds)")
    suspend fun loadOutboxEntriesByIds(workspaceId: String, operationIds: List<String>): List<OutboxEntryEntity>

    @Query("UPDATE outbox_entries SET payloadJson = :payloadJson WHERE outboxEntryId = :operationId")
    suspend fun updateOutboxPayload(operationId: String, payloadJson: String)

    @Query(
        """
        SELECT
            COUNT(*) AS pendingOperationCount,
            COUNT(CASE WHEN lastError IS NOT NULL AND lastError != '' THEN 1 END) AS failedOperationCount,
            MIN(createdAtMillis) AS oldestPendingOperationAtMillis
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

    @Query("SELECT * FROM outbox_entries WHERE workspaceId = :workspaceId ORDER BY rowid ASC")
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
