package com.flashcardsopensourceapp.data.local.database.review

import androidx.room.Dao
import androidx.room.Query
import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.database.entities.reviewModeOwnerKey
import com.flashcardsopensourceapp.data.local.model.cards.decodeCardMetadataJson
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.data.local.repository.review.ReviewScope
import com.flashcardsopensourceapp.data.local.repository.review.readReview
import com.flashcardsopensourceapp.data.local.repository.review.resolveReviewActionScope
import com.flashcardsopensourceapp.data.local.repository.review.reviewTimelinePredicate
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.flow.flow

internal const val activeReviewRecentPriorityWindowMillis: Long = 60L * 60L * 1_000L
internal const val reviewKeyPageSize = 128
// Leave room for a page of card IDs in the same statement on SQLite with a 999-bind limit.
internal const val reviewTagBatchSize = 800

internal data class ReviewHold(val position: ReviewKeyPosition, val deferredUntilMillis: Long) {
    val dueAtMillis: Long? get() = position.key.dueAtMillis
}

// Tag removal also advances the revision. A reset with an unchanged last review needs its sync tombstone.
internal fun matchesReviewMaintenanceBasis(observedRevision: Long?, cardRevision: Long?): Boolean =
    (observedRevision ?: 0L) <= (cardRevision ?: 0L)

internal fun CloudPreferencesStore.currentReviewOwnerKey(): String =
    reviewModeOwnerKey(currentCloudSettings(), currentServerConfiguration().apiBaseUrl)

internal suspend fun AppDatabase.loadReviewHolds(
    ownerKey: String,
    workspaceId: String,
    nowMillis: Long
): Map<String, ReviewHold> {
    val holds = mutableMapOf<String, ReviewHold>()
    val recent = (nowMillis - activeReviewRecentPriorityWindowMillis)..nowMillis
    var deadline = nowMillis
    var cardId = ""
    do {
        val rows = reviewCountDao().loadReviewDeferralCandidates(
            ownerKey, workspaceId, nowMillis, deadline, cardId, reviewKeyPageSize
        )
        for (row in rows) {
            val revision = row.metadataJson?.let(::decodeCardMetadataJson)?.maintenanceRevision
            if (!matchesReviewMaintenanceBasis(row.maintenanceRevision, revision)) continue
            val bucket = when {
                row.key.dueAtMillis == null -> ReviewBucket.NEW
                row.key.dueAtMillis > nowMillis -> ReviewBucket.FUTURE
                row.fsrsLastReviewedAtMillis != null && row.fsrsLastReviewedAtMillis in recent -> ReviewBucket.RECENT
                else -> ReviewBucket.OTHER
            }
            holds[row.key.cardId] = ReviewHold(ReviewKeyPosition(bucket, row.key), row.deferredUntilMillis)
        }
        if (rows.size < reviewKeyPageSize) break
        deadline = rows.last().deferredUntilMillis
        cardId = rows.last().key.cardId
    } while (true)
    return holds
}

internal suspend fun ReviewCountDao.filterReviewHolds(
    workspaceId: String,
    holds: Map<String, ReviewHold>,
    tagNames: List<String>
): Map<String, ReviewHold> {
    if (holds.isEmpty() || tagNames.isEmpty()) return holds
    val tags = tagNames.chunked(reviewTagBatchSize)
    val matched = mutableSetOf<String>()
    for (ids in holds.keys.chunked(reviewKeyPageSize)) {
        for (batch in tags) matched.addAll(loadHeldIdsByAnyTags(workspaceId, ids, batch))
    }
    return holds.filterKeys(matched::contains)
}

internal enum class ReviewBucket { RECENT, OTHER, NEW, FUTURE }

internal val activeReviewBuckets = listOf(ReviewBucket.RECENT, ReviewBucket.OTHER, ReviewBucket.NEW)

internal data class ReviewKeyPosition(val bucket: ReviewBucket, val key: ReviewQueueKey)

private val reviewKeyOrder = compareBy<ReviewQueueKey>({ it.dueAtMillis }, { it.createdAtMillis }, { it.cardId })

internal fun ReviewQueueDao.reviewKeys(
    workspaceId: String,
    nowMillis: Long,
    importId: String?,
    tagNames: List<String>,
    holds: Map<String, ReviewHold>,
    buckets: List<ReviewBucket>,
    after: ReviewKeyPosition?,
    limit: Int
): Flow<ReviewKeyPosition> = flow {
    require(limit > 0) { "Review key limit must be positive, got $limit." }
    var remaining = limit
    val tagBatches = tagNames.chunked(reviewTagBatchSize).ifEmpty { listOf(emptyList()) }
    val cutoff = nowMillis - activeReviewRecentPriorityWindowMillis
    for (bucket in buckets) {
        if (after != null && bucket < after.bucket) continue
        val start = after?.takeIf { it.bucket == bucket }?.key
        var cursor = start
        val held = holds.values.mapNotNull { (position) ->
            position.key.takeIf { key ->
                position.bucket == bucket && (start == null || reviewKeyOrder.compare(key, start) > 0)
            }
        }.sortedWith(reviewKeyOrder)
        // The recent index and catalog membership join sort the entire range on each read.
        val sortsRange = importId != null || bucket == ReviewBucket.RECENT
        var passed = 0
        while (true) {
            val padding = if (sortsRange) held.size - passed else 0
            val pageSize = minOf(remaining, reviewKeyPageSize) + padding
            // After hitting a hold, skip a bounded cluster without asking SQLite for a distant extra match.
            val excluded = if (passed > 0 && !sortsRange) {
                held.subList(passed, minOf(held.size, passed + reviewKeyPageSize)).map { it.cardId }
            } else emptyList()
            val due = cursor?.dueAtMillis ?: Long.MIN_VALUE
            val created = cursor?.createdAtMillis ?: Long.MIN_VALUE
            val id = cursor?.cardId.orEmpty()
            var page = emptyList<ReviewQueueKey>()
            for (tags in tagBatches) {
                val batch = if (importId != null) {
                    reviewImportKeys(
                        workspaceId, importId, bucket.name, nowMillis, cutoff,
                        if (bucket == ReviewBucket.NEW) 0L else due, created, id, pageSize
                    )
                } else when (bucket) {
                    ReviewBucket.RECENT -> loadRecentReviewKeys(
                        workspaceId, tags.isEmpty(), tags, cutoff, nowMillis, due, created, id, pageSize
                    )
                    ReviewBucket.OTHER -> loadOtherReviewKeys(
                        workspaceId, tags.isEmpty(), tags, excluded, cutoff, nowMillis, due, created, id, pageSize
                    )
                    ReviewBucket.NEW -> loadNewReviewKeys(
                        workspaceId, tags.isEmpty(), tags, excluded, created, id, pageSize
                    )
                    ReviewBucket.FUTURE -> loadFutureReviewKeys(
                        workspaceId, tags.isEmpty(), tags, excluded, nowMillis, due, created, id, pageSize
                    )
                }
                page = if (page.isEmpty()) batch else (page + batch).distinctBy { it.cardId }
                    .sortedWith(reviewKeyOrder)
                    .take(pageSize)
            }
            for (key in page) {
                if (key.cardId in holds) continue
                emit(ReviewKeyPosition(bucket, key))
                remaining--
                if (remaining == 0) return@flow
            }
            if (page.size < pageSize) break
            cursor = page.last()
            while (passed < held.size && reviewKeyOrder.compare(held[passed], cursor) <= 0) passed++
        }
    }
}

@Dao
interface ReviewCardSelectionDao {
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
        LIMIT 1
        """
    )
    suspend fun loadTopRecentlyReviewedDueReviewCard(
        workspaceId: String,
        cutoffMillis: Long,
        nowMillis: Long
    ): CardEntity?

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
        LIMIT 1
        """
    )
    suspend fun loadTopRecentlyReviewedDueReviewCardByAnyTags(
        workspaceId: String,
        cutoffMillis: Long,
        nowMillis: Long,
        tagNames: List<String>
    ): CardEntity?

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
        LIMIT 1
        """
    )
    suspend fun loadTopOtherDueReviewCard(
        workspaceId: String,
        cutoffMillis: Long,
        nowMillis: Long
    ): CardEntity?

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
        LIMIT 1
        """
    )
    suspend fun loadTopOtherDueReviewCardByAnyTags(
        workspaceId: String,
        cutoffMillis: Long,
        nowMillis: Long,
        tagNames: List<String>
    ): CardEntity?

    @Query(
        """
        SELECT * FROM cards INDEXED BY index_cards_workspaceId_dueAtMillis_createdAtMillis_cardId
        WHERE workspaceId = :workspaceId
            AND deletedAtMillis IS NULL
            AND status = 'active'
            AND dueAtMillis IS NULL
        ORDER BY createdAtMillis ASC, cardId ASC
        LIMIT 1
        """
    )
    suspend fun loadTopNewReviewCard(workspaceId: String): CardEntity?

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
        LIMIT 1
        """
    )
    suspend fun loadTopNewReviewCardByAnyTags(
        workspaceId: String,
        tagNames: List<String>
    ): CardEntity?
}

suspend fun loadTopCatalogReviewCard(
    database: AppDatabase, preferencesStore: CloudPreferencesStore, workspaceId: String,
    nowMillis: Long, catalog: ReviewFilter.CatalogImport
): CardEntity? = database.withTransaction {
    val owner = preferencesStore.resolveReviewActionScope(database, workspaceId).owner.key
    val read = database.readReview(ReviewScope(owner, workspaceId), nowMillis)
        .filtered(database.reviewTimelinePredicate(workspaceId, catalog))
    read.activeCards(1).firstOrNull()?.card
}

suspend fun loadTopActiveReviewCard(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    workspaceId: String,
    nowMillis: Long,
    tagNames: List<String>
): CardEntity? = database.withTransaction {
    val ownerKey = preferencesStore.resolveReviewActionScope(database, workspaceId).owner.key
    val holds = database.reviewCountDao().filterReviewHolds(
        workspaceId, database.loadReviewHolds(ownerKey, workspaceId, nowMillis), tagNames
    )
    if (holds.isEmpty()) {
        return@withTransaction loadTopActiveReviewCard(database.reviewCardSelectionDao(), workspaceId, nowMillis, tagNames)
    }
    val first = database.reviewQueueDao().reviewKeys(
        workspaceId, nowMillis, null, tagNames, holds, activeReviewBuckets, after = null, limit = 1
    ).firstOrNull() ?: return@withTransaction null
    database.cardDao().loadCard(first.key.cardId)
}

suspend fun loadTopActiveReviewCard(
    reviewCardSelectionDao: ReviewCardSelectionDao,
    workspaceId: String,
    nowMillis: Long,
    tagNames: List<String>
): CardEntity? {
    val cutoffMillis = nowMillis - activeReviewRecentPriorityWindowMillis
    return loadTopRecentlyReviewedDueReviewCardForPredicate(
        reviewCardSelectionDao = reviewCardSelectionDao,
        workspaceId = workspaceId,
        cutoffMillis = cutoffMillis,
        nowMillis = nowMillis,
        tagNames = tagNames
    ) ?: loadTopOtherDueReviewCardForPredicate(
        reviewCardSelectionDao = reviewCardSelectionDao,
        workspaceId = workspaceId,
        cutoffMillis = cutoffMillis,
        nowMillis = nowMillis,
        tagNames = tagNames
    ) ?: loadTopNewReviewCardForPredicate(
        reviewCardSelectionDao = reviewCardSelectionDao,
        workspaceId = workspaceId,
        tagNames = tagNames
    )
}

private suspend fun loadTopRecentlyReviewedDueReviewCardForPredicate(
    reviewCardSelectionDao: ReviewCardSelectionDao,
    workspaceId: String,
    cutoffMillis: Long,
    nowMillis: Long,
    tagNames: List<String>
): CardEntity? {
    return if (tagNames.isEmpty()) {
        reviewCardSelectionDao.loadTopRecentlyReviewedDueReviewCard(
            workspaceId = workspaceId,
            cutoffMillis = cutoffMillis,
            nowMillis = nowMillis
        )
    } else {
        reviewCardSelectionDao.loadTopRecentlyReviewedDueReviewCardByAnyTags(
            workspaceId = workspaceId,
            cutoffMillis = cutoffMillis,
            nowMillis = nowMillis,
            tagNames = tagNames
        )
    }
}

private suspend fun loadTopOtherDueReviewCardForPredicate(
    reviewCardSelectionDao: ReviewCardSelectionDao,
    workspaceId: String,
    cutoffMillis: Long,
    nowMillis: Long,
    tagNames: List<String>
): CardEntity? {
    return if (tagNames.isEmpty()) {
        reviewCardSelectionDao.loadTopOtherDueReviewCard(
            workspaceId = workspaceId,
            cutoffMillis = cutoffMillis,
            nowMillis = nowMillis
        )
    } else {
        reviewCardSelectionDao.loadTopOtherDueReviewCardByAnyTags(
            workspaceId = workspaceId,
            cutoffMillis = cutoffMillis,
            nowMillis = nowMillis,
            tagNames = tagNames
        )
    }
}

private suspend fun loadTopNewReviewCardForPredicate(
    reviewCardSelectionDao: ReviewCardSelectionDao,
    workspaceId: String,
    tagNames: List<String>
): CardEntity? {
    return if (tagNames.isEmpty()) {
        reviewCardSelectionDao.loadTopNewReviewCard(workspaceId = workspaceId)
    } else {
        reviewCardSelectionDao.loadTopNewReviewCardByAnyTags(
            workspaceId = workspaceId,
            tagNames = tagNames
        )
    }
}
