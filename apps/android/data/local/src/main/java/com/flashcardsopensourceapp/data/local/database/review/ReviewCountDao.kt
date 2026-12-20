package com.flashcardsopensourceapp.data.local.database.review

import androidx.room.Dao
import androidx.room.Embedded
import androidx.room.Query
import kotlinx.coroutines.flow.Flow

data class ReviewTagCardRow(
    val tag: String,
    val cardId: String
)

data class ReviewDueBadgeCountRow(
    val dueCount: Int,
    val nextDueAtMillis: Long?
)

/** [ReviewDueBadgeCountRow] with the new cards among [dueCount], for Home Screen widgets. */
data class ReviewWidgetDueCountRow(
    val dueCount: Int,
    val newCount: Int,
    val nextDueAtMillis: Long?
)

data class ReviewDeferralCandidate(
    @Embedded val key: ReviewQueueKey,
    val deferredUntilMillis: Long,
    val maintenanceRevision: Long?,
    val metadataJson: String?,
    val fsrsLastReviewedAtMillis: Long?
)

// Keep the sparse deadline range on the outside of the join, even for large workspaces.
internal const val reviewDeferralCandidatesSql = """
    SELECT h.cardId, cards.dueAtMillis, cards.createdAtMillis, cards.updatedAtMillis,
        h.deferredUntilMillis, h.maintenanceRevision, cards.fsrsLastReviewedAtMillis,
        CASE WHEN h.maintenanceRevision > 0 THEN cards.metadataJson END AS metadataJson
    FROM review_deferrals AS h
    CROSS JOIN cards ON cards.cardId = h.cardId AND cards.workspaceId = h.workspaceId
    WHERE h.ownerKey = :ownerKey AND h.workspaceId = :workspaceId
        AND h.deletedAtMillis IS NULL AND h.deferredUntilMillis > :nowMillis
        AND (h.deferredUntilMillis, h.cardId) > (:afterDeadlineMillis, :afterCardId)
        AND cards.deletedAtMillis IS NULL AND cards.status = 'active'
        AND cards.fsrsLastReviewedAtMillis IS h.fsrsLastReviewedAtMillis
    ORDER BY h.deferredUntilMillis, h.cardId
    LIMIT :limit
"""

internal const val reviewHeldTagsSql = """
    SELECT DISTINCT card_tags.cardId
    FROM card_tags CROSS JOIN tags ON tags.tagId = card_tags.tagId
    WHERE card_tags.cardId IN (:heldIds) AND tags.workspaceId = :workspaceId AND tags.name IN (:tagNames)
"""

@Dao
interface ReviewCountDao {
    @Query(reviewDeferralCandidatesSql)
    suspend fun loadReviewDeferralCandidates(
        ownerKey: String,
        workspaceId: String,
        nowMillis: Long,
        afterDeadlineMillis: Long,
        afterCardId: String,
        limit: Int
    ): List<ReviewDeferralCandidate>

    @Query("SELECT cardId FROM catalog_review_cards WHERE cardId IN (:ids) AND importId = :importId")
    suspend fun heldImportCards(ids: List<String>, importId: String): List<String>

    @Query("""
        SELECT COUNT(*) $importScope
    """)
    fun observeImportCount(workspaceId: String, importId: String): Flow<Int>

    @Query("""
        SELECT COUNT(CASE WHEN dueAtMillis IS NULL OR dueAtMillis <= :now THEN 1 END) AS dueCount,
            MIN(CASE WHEN dueAtMillis > :now THEN dueAtMillis END) AS nextDueAtMillis
        $importScope
    """)
    fun observeImportDueCount(workspaceId: String, importId: String, now: Long): Flow<ReviewDueBadgeCountRow>

    @Query(reviewHeldTagsSql)
    suspend fun loadHeldIdsByAnyTags(workspaceId: String, heldIds: List<String>, tagNames: List<String>): List<String>

    @Query("SELECT COUNT(*) FROM cards WHERE workspaceId = :workspaceId AND deletedAtMillis IS NULL")
    fun observeLiveCardCount(workspaceId: String): Flow<Int>

    @Query(
        """
        SELECT COUNT(*) FROM cards
        WHERE workspaceId = :workspaceId
            AND deletedAtMillis IS NULL
            AND status = 'active'
        """
    )
    fun observeReviewTotalCount(workspaceId: String): Flow<Int>

    @Query(
        """
        SELECT COUNT(*) FROM cards
        WHERE workspaceId = :workspaceId
            AND deletedAtMillis IS NULL
            AND status = 'active'
            AND EXISTS (
                SELECT 1
                FROM card_tags
                INNER JOIN tags ON tags.tagId = card_tags.tagId
                WHERE card_tags.cardId = cards.cardId
                    AND tags.workspaceId = cards.workspaceId
                    AND tags.name IN (:tagNames)
            )
        """
    )
    fun observeReviewTotalCountByAnyTags(
        workspaceId: String,
        tagNames: List<String>
    ): Flow<Int>

    @Query(
        """
        SELECT COUNT(*) FROM cards
        WHERE workspaceId = :workspaceId
            AND deletedAtMillis IS NULL
            AND status = 'active'
            AND (dueAtMillis IS NULL OR dueAtMillis <= :nowMillis)
        """
    )
    fun observeReviewDueCount(workspaceId: String, nowMillis: Long): Flow<Int>

    @Query(
        """
        SELECT COUNT(*) FROM cards
        WHERE workspaceId = :workspaceId
            AND deletedAtMillis IS NULL
            AND status = 'active'
            AND (dueAtMillis IS NULL OR dueAtMillis <= :nowMillis)
            AND EXISTS (
                SELECT 1
                FROM card_tags
                INNER JOIN tags ON tags.tagId = card_tags.tagId
                WHERE card_tags.cardId = cards.cardId
                    AND tags.workspaceId = cards.workspaceId
                    AND tags.name IN (:tagNames)
            )
        """
    )
    fun observeReviewDueCountByAnyTags(
        workspaceId: String,
        nowMillis: Long,
        tagNames: List<String>
    ): Flow<Int>

    @Query(
        """
        SELECT COUNT(*) FROM cards
        WHERE workspaceId = :workspaceId
            AND deletedAtMillis IS NULL
            AND status = 'active'
            AND (dueAtMillis IS NULL OR dueAtMillis <= :nowMillis)
        """
    )
    suspend fun countReviewDueCards(workspaceId: String, nowMillis: Long): Int

    @Query(
        """
        SELECT COUNT(*) FROM cards
        WHERE workspaceId = :workspaceId
            AND deletedAtMillis IS NULL
            AND status = 'active'
            AND (dueAtMillis IS NULL OR dueAtMillis <= :nowMillis)
            AND EXISTS (
                SELECT 1
                FROM card_tags
                INNER JOIN tags ON tags.tagId = card_tags.tagId
                WHERE card_tags.cardId = cards.cardId
                    AND tags.workspaceId = cards.workspaceId
                    AND tags.name IN (:tagNames)
            )
        """
    )
    suspend fun countReviewDueCardsByAnyTags(
        workspaceId: String,
        nowMillis: Long,
        tagNames: List<String>
    ): Int

    @Query(
        """
        SELECT
            COUNT(CASE WHEN dueAtMillis IS NULL OR dueAtMillis <= :nowMillis THEN 1 END) AS dueCount,
            MIN(CASE WHEN dueAtMillis > :nowMillis THEN dueAtMillis END) AS nextDueAtMillis
        FROM cards
        WHERE workspaceId = :workspaceId
            AND deletedAtMillis IS NULL
            AND status = 'active'
        """
    )
    fun observeReviewDueBadgeCount(workspaceId: String, nowMillis: Long): Flow<ReviewDueBadgeCountRow>

    @Query(
        """
        SELECT
            COUNT(CASE WHEN dueAtMillis IS NULL OR dueAtMillis <= :nowMillis THEN 1 END) AS dueCount,
            COUNT(CASE WHEN dueAtMillis IS NULL THEN 1 END) AS newCount,
            MIN(CASE WHEN dueAtMillis > :nowMillis THEN dueAtMillis END) AS nextDueAtMillis
        FROM cards
        WHERE workspaceId = :workspaceId
            AND deletedAtMillis IS NULL
            AND status = 'active'
        """
    )
    fun observeReviewWidgetDueCount(workspaceId: String, nowMillis: Long): Flow<ReviewWidgetDueCountRow>

    @Query(
        """
        SELECT
            COUNT(CASE WHEN dueAtMillis IS NULL OR dueAtMillis <= :nowMillis THEN 1 END) AS dueCount,
            MIN(CASE WHEN dueAtMillis > :nowMillis THEN dueAtMillis END) AS nextDueAtMillis
        FROM cards
        WHERE workspaceId = :workspaceId
            AND deletedAtMillis IS NULL
            AND status = 'active'
            AND EXISTS (
                SELECT 1
                FROM card_tags
                INNER JOIN tags ON tags.tagId = card_tags.tagId
                WHERE card_tags.cardId = cards.cardId
                    AND tags.workspaceId = cards.workspaceId
                    AND tags.name IN (:tagNames)
            )
        """
    )
    fun observeReviewDueBadgeCountByAnyTags(
        workspaceId: String,
        nowMillis: Long,
        tagNames: List<String>
    ): Flow<ReviewDueBadgeCountRow>

    @Query(
        """
        SELECT dueAtMillis FROM cards
        WHERE workspaceId = :workspaceId
            AND deletedAtMillis IS NULL
            AND status = 'active'
            AND dueAtMillis >= :fromMillis
            AND dueAtMillis < :toMillis
        """
    )
    fun observeReviewDueAtMillisInRange(workspaceId: String, fromMillis: Long, toMillis: Long): Flow<List<Long>>

    @Query(
        """
        SELECT DISTINCT tags.name AS tag, cards.cardId AS cardId
        FROM cards
        INNER JOIN card_tags ON card_tags.cardId = cards.cardId
        INNER JOIN tags ON tags.tagId = card_tags.tagId
        WHERE cards.workspaceId = :workspaceId
            AND tags.workspaceId = cards.workspaceId
            AND cards.deletedAtMillis IS NULL
            AND cards.status = 'active'
            AND (cards.dueAtMillis IS NULL OR cards.dueAtMillis <= :nowMillis)
        """
    )
    fun observeReviewTagDueCards(workspaceId: String, nowMillis: Long): Flow<List<ReviewTagCardRow>>
}
