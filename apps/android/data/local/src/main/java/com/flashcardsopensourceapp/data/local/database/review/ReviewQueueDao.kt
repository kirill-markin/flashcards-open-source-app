package com.flashcardsopensourceapp.data.local.database.review

import androidx.room.Dao
import androidx.room.Query
import androidx.room.Transaction
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardWithRelations
import com.flashcardsopensourceapp.data.local.database.entities.cardsRecentlyReviewedDueIndexName
import com.flashcardsopensourceapp.data.local.database.entities.cardsReviewQueueIndexName
import kotlinx.coroutines.flow.Flow

data class PracticeCardKey(
    val createdAtMillis: Long,
    val cardId: String
)

data class ReviewQueueKey(
    val cardId: String,
    val dueAtMillis: Long?,
    val createdAtMillis: Long,
    val updatedAtMillis: Long
)

// IDs come from a scoped key page. Adding workspaceId here makes SQLite scan the workspace index.
internal const val reviewCardsSql = "SELECT * FROM cards WHERE cardId IN (:cardIds)"

// Each preview page needs the current tag set. Stop at the first live member of each tag.
internal const val timelineTagNamesSql = """
    SELECT tags.name FROM tags
    WHERE tags.workspaceId = :workspaceId AND EXISTS (
        SELECT 1 FROM card_tags CROSS JOIN cards ON cards.cardId = card_tags.cardId
        WHERE card_tags.tagId = tags.tagId AND cards.workspaceId = tags.workspaceId
            AND cards.deletedAtMillis IS NULL
    )
    ORDER BY tags.name
"""

// Room delivers invalidations after commit. Its writer also sees these temporary triggers
// inside the transaction, before a changed card or tag can invalidate a page asynchronously.
internal val timelineContentTables = listOf("cards", "card_tags", "tags")
private val timelineTriggers = timelineContentTables.flatMap { table ->
    listOf("INSERT", "UPDATE", "DELETE").map { event ->
        "review_timeline_${table}_$event" to "$event ON main.$table"
    }
}

internal fun AppDatabase.startTimelineTracking() {
    val writer = openHelper.writableDatabase
    writer.execSQL("CREATE TEMP TABLE IF NOT EXISTS review_timeline AS SELECT 0 AS revision, 0 AS observers")
    writer.execSQL("UPDATE review_timeline SET observers = observers + 1")
    for ((name, event) in timelineTriggers) {
        writer.execSQL(
            "CREATE TEMP TRIGGER IF NOT EXISTS $name AFTER $event " +
                "BEGIN UPDATE review_timeline SET revision = revision + 1; END"
        )
    }
}

internal fun AppDatabase.loadTimelineRevision(): Long =
    openHelper.writableDatabase.compileStatement("SELECT revision FROM temp.review_timeline").use {
        it.simpleQueryForLong()
    }

internal fun AppDatabase.stopTimelineTracking() {
    val writer = openHelper.writableDatabase
    writer.execSQL("UPDATE review_timeline SET observers = observers - 1")
    val observers = writer.compileStatement("SELECT observers FROM temp.review_timeline").use { it.simpleQueryForLong() }
    if (observers == 0L) {
        for ((name, _) in timelineTriggers) writer.execSQL("DROP TRIGGER temp.$name")
        writer.execSQL("DROP TABLE temp.review_timeline")
    }
}

private const val reviewKeyColumns = "SELECT cardId, dueAtMillis, createdAtMillis, updatedAtMillis FROM cards INDEXED BY "
// Probe the candidate's tag links first, even when the filter has hundreds of names.
private const val reviewKeyScope = """
    WHERE workspaceId = :workspaceId AND deletedAtMillis IS NULL AND status = 'active'
        AND (:allCards OR EXISTS (
            SELECT 1 FROM card_tags
            CROSS JOIN tags ON tags.tagId = card_tags.tagId
            WHERE card_tags.cardId = cards.cardId AND tags.workspaceId = cards.workspaceId
                AND tags.name IN (:tagNames)
        ))
"""
private const val scheduledKeyOrder = """
    AND (dueAtMillis, createdAtMillis, cardId) > (:afterDueAtMillis, :afterCreatedAtMillis, :afterCardId)
    ORDER BY dueAtMillis, createdAtMillis, cardId
    LIMIT :limit
"""
internal const val recentReviewKeysSql = reviewKeyColumns + cardsRecentlyReviewedDueIndexName + reviewKeyScope + """
    AND dueAtMillis <= :nowMillis AND fsrsLastReviewedAtMillis BETWEEN :cutoffMillis AND :nowMillis
""" + scheduledKeyOrder
private const val indexedReviewKeys = reviewKeyColumns + cardsReviewQueueIndexName + reviewKeyScope +
    " AND cardId NOT IN (:excludedIds)"
internal const val otherReviewKeysSql = indexedReviewKeys + """
    AND dueAtMillis <= :nowMillis
    AND (fsrsLastReviewedAtMillis IS NULL OR fsrsLastReviewedAtMillis NOT BETWEEN :cutoffMillis AND :nowMillis)
""" + scheduledKeyOrder
internal const val newReviewKeysSql = indexedReviewKeys + """
    AND dueAtMillis IS NULL
    AND (createdAtMillis, cardId) > (:afterCreatedAtMillis, :afterCardId)
    ORDER BY createdAtMillis, cardId
    LIMIT :limit
"""
internal const val futureReviewKeysSql = indexedReviewKeys + """
    AND dueAtMillis > :nowMillis
""" + scheduledKeyOrder

private const val practiceScope = """
    FROM cards
    WHERE workspaceId = :workspaceId
        AND deletedAtMillis IS NULL
        AND status = 'active'
        AND (:allCards OR EXISTS (
            SELECT 1
            FROM card_tags
            INNER JOIN tags ON tags.tagId = card_tags.tagId
            WHERE card_tags.cardId = cards.cardId
                AND tags.workspaceId = cards.workspaceId
                AND tags.name IN (:tagNames)
        ))
"""

internal const val importScope = """
    FROM catalog_review_cards AS membership CROSS JOIN cards ON cards.cardId = membership.cardId
    WHERE membership.importId = :importId AND cards.workspaceId = :workspaceId
        AND cards.deletedAtMillis IS NULL AND cards.status = 'active'
"""

@Dao
interface ReviewQueueDao {
    @Query("""
        SELECT cards.cardId, createdAtMillis $importScope
            AND (:afterCreated IS NULL OR (createdAtMillis, cards.cardId) > (:afterCreated, :afterId))
        ORDER BY createdAtMillis, cards.cardId LIMIT :limit
    """)
    suspend fun practiceImportKeys(
        workspaceId: String, importId: String, afterCreated: Long?, afterId: String?, limit: Int
    ): List<PracticeCardKey>

    @Query("""
        SELECT cards.cardId, dueAtMillis, createdAtMillis, updatedAtMillis $importScope
            AND (CASE
                WHEN dueAtMillis IS NULL THEN 'NEW'
                WHEN dueAtMillis > :now THEN 'FUTURE'
                WHEN fsrsLastReviewedAtMillis BETWEEN :cutoff AND :now THEN 'RECENT'
                ELSE 'OTHER'
            END) = :bucket
            AND (COALESCE(dueAtMillis, 0), createdAtMillis, cards.cardId) > (:due, :created, :id)
        ORDER BY dueAtMillis, createdAtMillis, cards.cardId LIMIT :limit
    """)
    suspend fun reviewImportKeys(
        workspaceId: String, importId: String, bucket: String, now: Long, cutoff: Long,
        due: Long, created: Long, id: String, limit: Int
    ): List<ReviewQueueKey>

    @Query(
        """
        SELECT createdAtMillis, cardId
        $practiceScope
            AND (:afterCreatedAtMillis IS NULL
                OR createdAtMillis > :afterCreatedAtMillis
                OR (createdAtMillis = :afterCreatedAtMillis AND cardId > :afterCardId))
        ORDER BY createdAtMillis ASC, cardId ASC
        LIMIT :limit
        """
    )
    suspend fun loadPracticeCardKeys(
        workspaceId: String,
        allCards: Boolean,
        tagNames: List<String>,
        afterCreatedAtMillis: Long?,
        afterCardId: String?,
        limit: Int
    ): List<PracticeCardKey>

    @Transaction
    @Query("SELECT * $practiceScope AND cardId IN (:cardIds)")
    suspend fun loadPracticeCards(
        workspaceId: String,
        allCards: Boolean,
        tagNames: List<String>,
        cardIds: List<String>
    ): List<CardWithRelations>

    @Query(timelineTagNamesSql)
    suspend fun loadTimelineTagNames(workspaceId: String): List<String>

    @Query(recentReviewKeysSql)
    suspend fun loadRecentReviewKeys(
        workspaceId: String, allCards: Boolean, tagNames: List<String>, cutoffMillis: Long, nowMillis: Long,
        afterDueAtMillis: Long, afterCreatedAtMillis: Long, afterCardId: String, limit: Int
    ): List<ReviewQueueKey>

    @Query(otherReviewKeysSql)
    suspend fun loadOtherReviewKeys(
        workspaceId: String, allCards: Boolean, tagNames: List<String>, excludedIds: List<String>,
        cutoffMillis: Long, nowMillis: Long, afterDueAtMillis: Long,
        afterCreatedAtMillis: Long, afterCardId: String, limit: Int
    ): List<ReviewQueueKey>

    @Query(newReviewKeysSql)
    suspend fun loadNewReviewKeys(
        workspaceId: String, allCards: Boolean, tagNames: List<String>, excludedIds: List<String>,
        afterCreatedAtMillis: Long, afterCardId: String, limit: Int
    ): List<ReviewQueueKey>

    @Query(futureReviewKeysSql)
    suspend fun loadFutureReviewKeys(
        workspaceId: String, allCards: Boolean, tagNames: List<String>, excludedIds: List<String>,
        nowMillis: Long, afterDueAtMillis: Long, afterCreatedAtMillis: Long, afterCardId: String, limit: Int
    ): List<ReviewQueueKey>

    @Transaction
    @Query(reviewCardsSql)
    suspend fun loadReviewCards(cardIds: List<String>): List<CardWithRelations>

    @Transaction
    @Query(
        """
        SELECT * FROM cards INDEXED BY index_cards_workspaceId_fsrsLastReviewedAtMillis_dueAtMillis_createdAtMillis_cardId
        WHERE workspaceId = :workspaceId
            AND deletedAtMillis IS NULL
            AND status = 'active'
            AND dueAtMillis IS NOT NULL
            AND dueAtMillis <= :nowMillis
            AND fsrsLastReviewedAtMillis IS NOT NULL
            AND fsrsLastReviewedAtMillis >= :cutoffMillis
            AND fsrsLastReviewedAtMillis <= :nowMillis
        ORDER BY dueAtMillis ASC, createdAtMillis ASC, cardId ASC
        LIMIT :limit
        """
    )
    fun observeRecentlyReviewedDueReviewQueue(
        workspaceId: String,
        cutoffMillis: Long,
        nowMillis: Long,
        limit: Int
    ): Flow<List<CardWithRelations>>

    @Transaction
    @Query(
        """
        SELECT * FROM cards INDEXED BY index_cards_workspaceId_fsrsLastReviewedAtMillis_dueAtMillis_createdAtMillis_cardId
        WHERE workspaceId = :workspaceId
            AND deletedAtMillis IS NULL
            AND status = 'active'
            AND dueAtMillis IS NOT NULL
            AND dueAtMillis <= :nowMillis
            AND fsrsLastReviewedAtMillis IS NOT NULL
            AND fsrsLastReviewedAtMillis >= :cutoffMillis
            AND fsrsLastReviewedAtMillis <= :nowMillis
            AND EXISTS (
                SELECT 1
                FROM card_tags
                INNER JOIN tags ON tags.tagId = card_tags.tagId
                WHERE card_tags.cardId = cards.cardId
                    AND tags.workspaceId = cards.workspaceId
                    AND tags.name IN (:tagNames)
            )
        ORDER BY dueAtMillis ASC, createdAtMillis ASC, cardId ASC
        LIMIT :limit
        """
    )
    fun observeRecentlyReviewedDueReviewQueueByAnyTags(
        workspaceId: String,
        cutoffMillis: Long,
        nowMillis: Long,
        tagNames: List<String>,
        limit: Int
    ): Flow<List<CardWithRelations>>

    @Transaction
    @Query(
        """
        SELECT * FROM cards INDEXED BY index_cards_workspaceId_dueAtMillis_createdAtMillis_cardId
        WHERE workspaceId = :workspaceId
            AND deletedAtMillis IS NULL
            AND status = 'active'
            AND dueAtMillis IS NOT NULL
            AND dueAtMillis <= :nowMillis
            AND (
                fsrsLastReviewedAtMillis IS NULL
                OR fsrsLastReviewedAtMillis < :cutoffMillis
                OR fsrsLastReviewedAtMillis > :nowMillis
            )
        ORDER BY dueAtMillis ASC, createdAtMillis ASC, cardId ASC
        LIMIT :limit
        """
    )
    fun observeOtherDueReviewQueue(
        workspaceId: String,
        cutoffMillis: Long,
        nowMillis: Long,
        limit: Int
    ): Flow<List<CardWithRelations>>

    @Transaction
    @Query(
        """
        SELECT * FROM cards INDEXED BY index_cards_workspaceId_dueAtMillis_createdAtMillis_cardId
        WHERE workspaceId = :workspaceId
            AND deletedAtMillis IS NULL
            AND status = 'active'
            AND dueAtMillis IS NOT NULL
            AND dueAtMillis <= :nowMillis
            AND (
                fsrsLastReviewedAtMillis IS NULL
                OR fsrsLastReviewedAtMillis < :cutoffMillis
                OR fsrsLastReviewedAtMillis > :nowMillis
            )
            AND EXISTS (
                SELECT 1
                FROM card_tags
                INNER JOIN tags ON tags.tagId = card_tags.tagId
                WHERE card_tags.cardId = cards.cardId
                    AND tags.workspaceId = cards.workspaceId
                    AND tags.name IN (:tagNames)
            )
        ORDER BY dueAtMillis ASC, createdAtMillis ASC, cardId ASC
        LIMIT :limit
        """
    )
    fun observeOtherDueReviewQueueByAnyTags(
        workspaceId: String,
        cutoffMillis: Long,
        nowMillis: Long,
        tagNames: List<String>,
        limit: Int
    ): Flow<List<CardWithRelations>>

    @Transaction
    @Query(
        """
        SELECT * FROM cards INDEXED BY index_cards_workspaceId_dueAtMillis_createdAtMillis_cardId
        WHERE workspaceId = :workspaceId
            AND deletedAtMillis IS NULL
            AND status = 'active'
            AND dueAtMillis IS NULL
        ORDER BY createdAtMillis ASC, cardId ASC
        LIMIT :limit
        """
    )
    fun observeNewReviewQueue(
        workspaceId: String,
        limit: Int
    ): Flow<List<CardWithRelations>>

    @Transaction
    @Query(
        """
        SELECT * FROM cards INDEXED BY index_cards_workspaceId_dueAtMillis_createdAtMillis_cardId
        WHERE workspaceId = :workspaceId
            AND deletedAtMillis IS NULL
            AND status = 'active'
            AND dueAtMillis IS NULL
            AND EXISTS (
                SELECT 1
                FROM card_tags
                INNER JOIN tags ON tags.tagId = card_tags.tagId
                WHERE card_tags.cardId = cards.cardId
                    AND tags.workspaceId = cards.workspaceId
                    AND tags.name IN (:tagNames)
            )
        ORDER BY createdAtMillis ASC, cardId ASC
        LIMIT :limit
        """
    )
    fun observeNewReviewQueueByAnyTags(
        workspaceId: String,
        tagNames: List<String>,
        limit: Int
    ): Flow<List<CardWithRelations>>

    @Transaction
    @Query(
        """
        SELECT cardId, workspaceId, frontText, backText, cardType, metadataJson, dueAtMillis, createdAtMillis, updatedAtMillis, reps, lapses, fsrsCardState, fsrsStepIndex, fsrsStability, fsrsDifficulty, fsrsLastReviewedAtMillis, fsrsScheduledDays, deletedAtMillis, status, lastSyncedOperationId
        FROM (
            SELECT 0 AS activeQueueBucket, cardId, workspaceId, frontText, backText, cardType, metadataJson, dueAtMillis, createdAtMillis, updatedAtMillis, reps, lapses, fsrsCardState, fsrsStepIndex, fsrsStability, fsrsDifficulty, fsrsLastReviewedAtMillis, fsrsScheduledDays, deletedAtMillis, status, lastSyncedOperationId
            FROM (
                SELECT * FROM cards INDEXED BY index_cards_workspaceId_fsrsLastReviewedAtMillis_dueAtMillis_createdAtMillis_cardId
                WHERE workspaceId = :workspaceId
                    AND deletedAtMillis IS NULL
                    AND status = 'active'
                    AND dueAtMillis IS NOT NULL
                    AND dueAtMillis <= :nowMillis
                    AND fsrsLastReviewedAtMillis IS NOT NULL
                    AND fsrsLastReviewedAtMillis >= :cutoffMillis
                    AND fsrsLastReviewedAtMillis <= :nowMillis
                ORDER BY dueAtMillis ASC, createdAtMillis ASC, cardId ASC
                LIMIT :limit
            )
            UNION ALL
            SELECT 1 AS activeQueueBucket, cardId, workspaceId, frontText, backText, cardType, metadataJson, dueAtMillis, createdAtMillis, updatedAtMillis, reps, lapses, fsrsCardState, fsrsStepIndex, fsrsStability, fsrsDifficulty, fsrsLastReviewedAtMillis, fsrsScheduledDays, deletedAtMillis, status, lastSyncedOperationId
            FROM (
                SELECT * FROM cards INDEXED BY index_cards_workspaceId_dueAtMillis_createdAtMillis_cardId
                WHERE workspaceId = :workspaceId
                    AND deletedAtMillis IS NULL
                    AND status = 'active'
                    AND dueAtMillis IS NOT NULL
                    AND dueAtMillis <= :nowMillis
                    AND (
                        fsrsLastReviewedAtMillis IS NULL
                        OR fsrsLastReviewedAtMillis < :cutoffMillis
                        OR fsrsLastReviewedAtMillis > :nowMillis
                    )
                ORDER BY dueAtMillis ASC, createdAtMillis ASC, cardId ASC
                LIMIT :limit
            )
            UNION ALL
            SELECT 2 AS activeQueueBucket, cardId, workspaceId, frontText, backText, cardType, metadataJson, dueAtMillis, createdAtMillis, updatedAtMillis, reps, lapses, fsrsCardState, fsrsStepIndex, fsrsStability, fsrsDifficulty, fsrsLastReviewedAtMillis, fsrsScheduledDays, deletedAtMillis, status, lastSyncedOperationId
            FROM (
                SELECT * FROM cards INDEXED BY index_cards_workspaceId_dueAtMillis_createdAtMillis_cardId
                WHERE workspaceId = :workspaceId
                    AND deletedAtMillis IS NULL
                    AND status = 'active'
                    AND dueAtMillis IS NULL
                ORDER BY createdAtMillis ASC, cardId ASC
                LIMIT :limit
            )
        )
        ORDER BY activeQueueBucket ASC, dueAtMillis ASC, createdAtMillis ASC, cardId ASC
        LIMIT :limit
        """
    )
    fun observeBucketedActiveReviewQueue(
        workspaceId: String,
        cutoffMillis: Long,
        nowMillis: Long,
        limit: Int
    ): Flow<List<CardWithRelations>>

    @Transaction
    @Query(
        """
        SELECT cardId, workspaceId, frontText, backText, cardType, metadataJson, dueAtMillis, createdAtMillis, updatedAtMillis, reps, lapses, fsrsCardState, fsrsStepIndex, fsrsStability, fsrsDifficulty, fsrsLastReviewedAtMillis, fsrsScheduledDays, deletedAtMillis, status, lastSyncedOperationId
        FROM (
            SELECT 0 AS activeQueueBucket, cardId, workspaceId, frontText, backText, cardType, metadataJson, dueAtMillis, createdAtMillis, updatedAtMillis, reps, lapses, fsrsCardState, fsrsStepIndex, fsrsStability, fsrsDifficulty, fsrsLastReviewedAtMillis, fsrsScheduledDays, deletedAtMillis, status, lastSyncedOperationId
            FROM (
                SELECT * FROM cards INDEXED BY index_cards_workspaceId_fsrsLastReviewedAtMillis_dueAtMillis_createdAtMillis_cardId
                WHERE workspaceId = :workspaceId
                    AND deletedAtMillis IS NULL
                    AND status = 'active'
                    AND dueAtMillis IS NOT NULL
                    AND dueAtMillis <= :nowMillis
                    AND fsrsLastReviewedAtMillis IS NOT NULL
                    AND fsrsLastReviewedAtMillis >= :cutoffMillis
                    AND fsrsLastReviewedAtMillis <= :nowMillis
                    AND EXISTS (
                        SELECT 1
                        FROM card_tags
                        INNER JOIN tags ON tags.tagId = card_tags.tagId
                        WHERE card_tags.cardId = cards.cardId
                            AND tags.workspaceId = cards.workspaceId
                            AND tags.name IN (:tagNames)
                    )
                ORDER BY dueAtMillis ASC, createdAtMillis ASC, cardId ASC
                LIMIT :limit
            )
            UNION ALL
            SELECT 1 AS activeQueueBucket, cardId, workspaceId, frontText, backText, cardType, metadataJson, dueAtMillis, createdAtMillis, updatedAtMillis, reps, lapses, fsrsCardState, fsrsStepIndex, fsrsStability, fsrsDifficulty, fsrsLastReviewedAtMillis, fsrsScheduledDays, deletedAtMillis, status, lastSyncedOperationId
            FROM (
                SELECT * FROM cards INDEXED BY index_cards_workspaceId_dueAtMillis_createdAtMillis_cardId
                WHERE workspaceId = :workspaceId
                    AND deletedAtMillis IS NULL
                    AND status = 'active'
                    AND dueAtMillis IS NOT NULL
                    AND dueAtMillis <= :nowMillis
                    AND (
                        fsrsLastReviewedAtMillis IS NULL
                        OR fsrsLastReviewedAtMillis < :cutoffMillis
                        OR fsrsLastReviewedAtMillis > :nowMillis
                    )
                    AND EXISTS (
                        SELECT 1
                        FROM card_tags
                        INNER JOIN tags ON tags.tagId = card_tags.tagId
                        WHERE card_tags.cardId = cards.cardId
                            AND tags.workspaceId = cards.workspaceId
                            AND tags.name IN (:tagNames)
                    )
                ORDER BY dueAtMillis ASC, createdAtMillis ASC, cardId ASC
                LIMIT :limit
            )
            UNION ALL
            SELECT 2 AS activeQueueBucket, cardId, workspaceId, frontText, backText, cardType, metadataJson, dueAtMillis, createdAtMillis, updatedAtMillis, reps, lapses, fsrsCardState, fsrsStepIndex, fsrsStability, fsrsDifficulty, fsrsLastReviewedAtMillis, fsrsScheduledDays, deletedAtMillis, status, lastSyncedOperationId
            FROM (
                SELECT * FROM cards INDEXED BY index_cards_workspaceId_dueAtMillis_createdAtMillis_cardId
                WHERE workspaceId = :workspaceId
                    AND deletedAtMillis IS NULL
                    AND status = 'active'
                    AND dueAtMillis IS NULL
                    AND EXISTS (
                        SELECT 1
                        FROM card_tags
                        INNER JOIN tags ON tags.tagId = card_tags.tagId
                        WHERE card_tags.cardId = cards.cardId
                            AND tags.workspaceId = cards.workspaceId
                            AND tags.name IN (:tagNames)
                    )
                ORDER BY createdAtMillis ASC, cardId ASC
                LIMIT :limit
            )
        )
        ORDER BY activeQueueBucket ASC, dueAtMillis ASC, createdAtMillis ASC, cardId ASC
        LIMIT :limit
        """
    )
    fun observeBucketedActiveReviewQueueByAnyTags(
        workspaceId: String,
        cutoffMillis: Long,
        nowMillis: Long,
        tagNames: List<String>,
        limit: Int
    ): Flow<List<CardWithRelations>>
}
