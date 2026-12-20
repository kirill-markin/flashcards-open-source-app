package com.flashcardsopensourceapp.data.local.repository.review

import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardWithRelations
import com.flashcardsopensourceapp.data.local.database.entities.DeckEntity
import com.flashcardsopensourceapp.data.local.database.review.ReviewBucket
import com.flashcardsopensourceapp.data.local.database.review.ReviewDueBadgeCountRow
import com.flashcardsopensourceapp.data.local.database.review.ReviewHold
import com.flashcardsopensourceapp.data.local.database.review.ReviewKeyPosition
import com.flashcardsopensourceapp.data.local.database.review.ReviewTagCardRow
import com.flashcardsopensourceapp.data.local.database.review.activeReviewBuckets
import com.flashcardsopensourceapp.data.local.database.review.filterReviewHolds
import com.flashcardsopensourceapp.data.local.database.review.loadReviewHolds
import com.flashcardsopensourceapp.data.local.database.review.reviewKeyPageSize
import com.flashcardsopensourceapp.data.local.database.review.reviewKeys
import com.flashcardsopensourceapp.data.local.database.review.activeReviewRecentPriorityWindowMillis
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.cards.CardSummary
import com.flashcardsopensourceapp.data.local.model.cards.DeckFilterDefinition
import com.flashcardsopensourceapp.data.local.model.cards.DeckSummary
import com.flashcardsopensourceapp.data.local.model.review.PendingReviewedCard
import com.flashcardsopensourceapp.data.local.model.review.ReviewCardQueueStatus
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.data.local.model.review.ReviewTimelinePage
import com.flashcardsopensourceapp.data.local.model.review.resolveReviewFilterFromTagNames
import com.flashcardsopensourceapp.data.local.model.review.toReviewCard
import com.flashcardsopensourceapp.data.local.repository.cards.toCardSummary
import com.flashcardsopensourceapp.data.local.model.review.ReviewDueDay
import com.flashcardsopensourceapp.data.local.model.review.ReviewQueueHead
import com.flashcardsopensourceapp.data.local.model.review.ReviewQueueHeadCard
import com.flashcardsopensourceapp.data.local.model.review.reviewQueueHeadCardLimit
import com.flashcardsopensourceapp.data.local.model.review.WorkspaceReviewDueCount
import com.flashcardsopensourceapp.data.local.model.review.ReviewSessionSnapshot
import com.flashcardsopensourceapp.data.local.model.review.ReviewTagFilterOption
import com.flashcardsopensourceapp.data.local.model.scheduling.WorkspaceSchedulerSettings
import com.flashcardsopensourceapp.data.local.model.review.buildBoundedReviewSessionSnapshot
import com.flashcardsopensourceapp.data.local.model.cards.isCardDue
import com.flashcardsopensourceapp.data.local.model.scheduling.makeDefaultWorkspaceSchedulerSettings
import com.flashcardsopensourceapp.data.local.model.review.matchesReviewFilter
import com.flashcardsopensourceapp.data.local.model.cards.normalizeTagKey
import com.flashcardsopensourceapp.data.local.repository.decks.decodeDeckFilterDefinition
import com.flashcardsopensourceapp.data.local.repository.shared.TimeProvider
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.takeWhile
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.withTimeoutOrNull

internal const val reviewSessionCanonicalQueueSize: Int = 8
internal const val reviewSessionQueueLookaheadSize: Int = 1

internal sealed interface ReviewTagPredicate {
    data object None : ReviewTagPredicate

    data object MatchNone : ReviewTagPredicate

    data class ExactTagNames(
        val tagNames: List<String>
    ) : ReviewTagPredicate {
        init {
            require(tagNames.isNotEmpty()) {
                "Exact review tag predicate must include at least one stored tag name."
            }
        }
    }
}

internal data class ReviewQueuePredicate(
    val tagPredicate: ReviewTagPredicate,
    val importId: String?
) {
    constructor(tagPredicate: ReviewTagPredicate) : this(tagPredicate, null)
}

internal data class ReviewScope(val ownerKey: String, val workspaceId: String)

internal data class ReviewSessionQueryBase(
    val scope: ReviewScope,
    val resolvedFilter: ReviewFilter,
    val predicate: ReviewQueuePredicate,
    val decksForResolution: List<DeckSummary>,
    val storedTagNames: List<String>,
    val settings: WorkspaceSchedulerSettings
)

internal fun makeEmptyReviewSessionSnapshot(nowMillis: Long): ReviewSessionSnapshot {
    return buildBoundedReviewSessionSnapshot(
        selectedFilter = ReviewFilter.AllCards,
        decks = emptyList(),
        canonicalCards = emptyList(),
        presentedCard = null,
        preparedNextCard = null,
        dueCount = 0,
        remainingCount = 0,
        totalCount = 0,
        hasMoreCards = false,
        reviewTagNames = emptyList(),
        nextDueAtMillis = null,
        settings = makeDefaultWorkspaceSchedulerSettings(
            workspaceId = "",
            updatedAtMillis = nowMillis
        ),
        reviewedAtMillis = nowMillis
    )
}

internal fun makeReviewQueuePredicate(
    selectedFilter: ReviewFilter,
    decks: List<DeckSummary>,
    storedTagNames: List<String>
): ReviewQueuePredicate {
    return when (selectedFilter) {
        ReviewFilter.AllCards -> ReviewQueuePredicate(
            tagPredicate = ReviewTagPredicate.None
        )

        is ReviewFilter.CatalogImport -> ReviewQueuePredicate(ReviewTagPredicate.None, selectedFilter.importId)
        is ReviewFilter.Deck -> {
            val deck: DeckSummary = requireNotNull(decks.firstOrNull { deck ->
                deck.deckId == selectedFilter.deckId
            }) {
                "Cannot build review queue predicate for missing deck: ${selectedFilter.deckId}"
            }
            makeReviewQueuePredicate(
                filterDefinition = deck.filterDefinition,
                storedTagNames = storedTagNames
            )
        }

        is ReviewFilter.Tags -> ReviewQueuePredicate(
            tagPredicate = makeReviewTagPredicate(
                requestedTagNames = selectedFilter.tags,
                storedTagNames = storedTagNames,
                emptySelectionMatchesNone = true
            )
        )
    }
}

internal fun makeReviewQueuePredicate(
    filterDefinition: DeckFilterDefinition,
    storedTagNames: List<String>
): ReviewQueuePredicate {
    return ReviewQueuePredicate(
        tagPredicate = makeReviewTagPredicate(
            requestedTagNames = filterDefinition.tags,
            storedTagNames = storedTagNames,
            emptySelectionMatchesNone = false
        )
    )
}

private fun makeReviewTagPredicate(
    requestedTagNames: List<String>,
    storedTagNames: List<String>,
    emptySelectionMatchesNone: Boolean
): ReviewTagPredicate {
    val requestedTagKeys: List<String> = requestedTagNames.map { tagName ->
        normalizeTagKey(tag = tagName)
    }.filter { tagKey ->
        tagKey.isNotEmpty()
    }.distinct()
    if (requestedTagKeys.isEmpty()) {
        return if (emptySelectionMatchesNone) {
            ReviewTagPredicate.MatchNone
        } else {
            ReviewTagPredicate.None
        }
    }

    val requestedTagKeySet: Set<String> = requestedTagKeys.toSet()
    val exactTagNames: List<String> = storedTagNames.filter { storedTagName ->
        requestedTagKeySet.contains(normalizeTagKey(tag = storedTagName))
    }.distinct()

    return if (exactTagNames.isEmpty()) {
        ReviewTagPredicate.MatchNone
    } else {
        ReviewTagPredicate.ExactTagNames(tagNames = exactTagNames)
    }
}

internal fun observeActiveReviewQueue(
    database: AppDatabase,
    workspaceId: String,
    nowMillis: Long,
    predicate: ReviewQueuePredicate,
    limit: Int
): Flow<List<CardWithRelations>> {
    require(limit > 0) {
        "Review queue load limit must be positive."
    }

    val cutoffMillis = nowMillis - activeReviewRecentPriorityWindowMillis
    return when (val tagPredicate: ReviewTagPredicate = predicate.tagPredicate) {
        ReviewTagPredicate.MatchNone -> flowOf(emptyList<CardWithRelations>())
        ReviewTagPredicate.None -> database.reviewQueueDao().observeBucketedActiveReviewQueue(
            workspaceId = workspaceId,
            cutoffMillis = cutoffMillis,
            nowMillis = nowMillis,
            limit = limit
        )

        is ReviewTagPredicate.ExactTagNames -> database.reviewQueueDao().observeBucketedActiveReviewQueueByAnyTags(
            workspaceId = workspaceId,
            cutoffMillis = cutoffMillis,
            nowMillis = nowMillis,
            tagNames = tagPredicate.tagNames,
            limit = limit
        )
    }
}

internal fun AppDatabase.observeDeferralChanges(scope: ReviewScope): Flow<Unit> =
    syncStateDao().observeReviewModeSyncState(scope.ownerKey, scope.workspaceId)
        .map { it?.deferralRevision ?: 0L }.distinctUntilChanged().map { }

internal fun AppDatabase.observeReviewChanges(scope: ReviewScope, vararg tables: String): Flow<Unit> =
    combine(invalidationTracker.createFlow(*tables), observeDeferralChanges(scope)) { _, _ -> }

internal suspend fun AppDatabase.readReview(scope: ReviewScope, nowMillis: Long): ReviewRead =
    ReviewRead(
        database = this,
        workspaceId = scope.workspaceId,
        nowMillis = nowMillis,
        predicate = ReviewQueuePredicate(ReviewTagPredicate.None),
        holds = loadReviewHolds(scope.ownerKey, scope.workspaceId, nowMillis)
    )

/** One transaction shares the same clock and sparse deferrals across the queue and both counts. */
internal data class ReviewRead(
    val database: AppDatabase,
    val workspaceId: String,
    val nowMillis: Long,
    val predicate: ReviewQueuePredicate,
    val holds: Map<String, ReviewHold>
) {
    suspend fun filtered(filter: ReviewQueuePredicate): ReviewRead {
        if (filter.importId != null) {
            val matched = holds.keys.chunked(reviewKeyPageSize).flatMap {
                database.reviewCountDao().heldImportCards(it, filter.importId)
            }.toSet()
            return copy(predicate = filter, holds = holds.filterKeys(matched::contains))
        }
        val names = when (val tags = filter.tagPredicate) {
            ReviewTagPredicate.None -> return this
            ReviewTagPredicate.MatchNone -> return copy(predicate = filter, holds = emptyMap())
            is ReviewTagPredicate.ExactTagNames -> tags.tagNames
        }
        return copy(predicate = filter, holds = database.reviewCountDao().filterReviewHolds(workspaceId, holds, names))
    }

    fun keys(buckets: List<ReviewBucket>, after: ReviewKeyPosition?, limit: Int): Flow<ReviewKeyPosition> {
        val tags = when (val filter = predicate.tagPredicate) {
            ReviewTagPredicate.MatchNone -> return flowOf()
            ReviewTagPredicate.None -> emptyList()
            is ReviewTagPredicate.ExactTagNames -> filter.tagNames
        }
        return database.reviewQueueDao().reviewKeys(workspaceId, nowMillis, predicate.importId, tags, holds, buckets, after, limit)
    }

    suspend fun cards(ids: List<String>): List<CardWithRelations> = ids.chunked(reviewKeyPageSize).flatMap { batch ->
        val rows = database.reviewQueueDao().loadReviewCards(batch).associateBy { it.card.cardId }
        batch.map { id ->
            val row = rows.getValue(id)
            check(row.card.workspaceId == workspaceId) { "Review card $id is outside workspace $workspaceId." }
            row
        }
    }

    suspend fun activeCards(limit: Int): List<CardWithRelations> {
        if (holds.isEmpty() && predicate.importId == null) {
            return observeActiveReviewQueue(database, workspaceId, nowMillis, predicate, limit).first()
        }
        val page = keys(activeReviewBuckets, after = null, limit = limit).toList()
        return cards(page.map { it.key.cardId })
    }

    suspend fun dueCount(): ReviewDueBadgeCountRow {
        val raw = observeReviewDueCountRow(database, workspaceId, nowMillis, predicate).first()
        return effectiveCount(raw)
    }

    suspend fun effectiveCount(raw: ReviewDueBadgeCountRow): ReviewDueBadgeCountRow {
        if (holds.isEmpty()) return raw
        val heldDue = holds.values.count { (it.dueAtMillis ?: nowMillis) <= nowMillis }
        val firstReturn = holds.values.minOf { maxOf(it.dueAtMillis ?: nowMillis, it.deferredUntilMillis) }
        val next = raw.nextDueAtMillis
        val unheld = if (next != null && holds.values.any { it.dueAtMillis == next }) {
            keys(listOf(ReviewBucket.FUTURE), after = null, limit = 1).firstOrNull()?.key?.dueAtMillis
        } else {
            next
        }
        return ReviewDueBadgeCountRow(raw.dueCount - heldDue, minOf(firstReturn, unheld ?: firstReturn))
    }
}

internal suspend fun AppDatabase.reviewTimelinePredicate(
    workspaceId: String,
    filter: ReviewFilter
): ReviewQueuePredicate {
    if (filter is ReviewFilter.CatalogImport) return makeReviewQueuePredicate(filter, emptyList(), emptyList())
    if (filter == ReviewFilter.AllCards) return ReviewQueuePredicate(ReviewTagPredicate.None)
    val decks = if (filter is ReviewFilter.Deck) {
        listOfNotNull(deckDao().loadDeck(filter.deckId))
            .filter { it.workspaceId == workspaceId && it.deletedAtMillis == null }
            .map { toReviewDeckSummary(it, 0) }
    } else emptyList()
    val tags = reviewQueueDao().loadTimelineTagNames(workspaceId)
    val resolved = resolveReviewFilterFromTagNames(filter, decks, tags)
    return makeReviewQueuePredicate(resolved, decks, tags)
}

private suspend fun ReviewRead.eligibleTimelinePins(
    ids: List<String>,
    pending: Set<PendingReviewedCard>
): List<CardWithRelations> {
    if (ids.isEmpty()) return emptyList()
    val rows = database.reviewQueueDao().loadReviewCards(ids).associateBy { it.card.cardId }
    return ids.mapNotNull { id ->
        rows[id]?.takeIf { row ->
            row.card.workspaceId == workspaceId && id !in holds &&
                isCardCountedInReviewScope(row, predicate, nowMillis) &&
                PendingReviewedCard(id, row.card.updatedAtMillis) !in pending
        }
    }
}

private data class ReviewTimelineCursor(
    val read: ReviewRead,
    val pending: Set<PendingReviewedCard>,
    val pinnedIds: List<String>,
    val offset: Int,
    val after: ReviewKeyPosition?,
    val rated: List<String>
)

/** One cursor per observed preview generation. Room serializes page reads in the transaction. */
internal class ReviewTimeline(
    val scope: ReviewScope,
    val filter: ReviewFilter,
    val read: ReviewRead,
    private val revision: Long?,
    val firstFutureAtMillis: Long?
) {
    val expiresAtMillis = listOfNotNull(
        firstFutureAtMillis, read.holds.values.minOfOrNull { it.deferredUntilMillis }
    ).minOrNull()
    private var cursor: ReviewTimelineCursor? = null

    fun canContinue(current: ReviewRead, currentRevision: Long): Boolean =
        revision == currentRevision && read.predicate == current.predicate &&
            read.holds.keys == current.holds.keys &&
            (firstFutureAtMillis == null || current.nowMillis < firstFutureAtMillis)

    suspend fun page(
        current: ReviewRead,
        pending: Set<PendingReviewedCard>,
        pinnedIds: List<String>,
        offset: Int,
        limit: Int
    ): ReviewTimelinePage {
        val pins = current.eligibleTimelinePins(pinnedIds, pending)
        val eligibleIds = pins.map { it.card.cardId }
        val prior = cursor?.takeIf { it.offset == offset && it.pending == pending && it.pinnedIds == eligibleIds }
        val pageRead = prior?.read ?: current
        val prefix = pins.drop(offset).take(limit)
        val capacity = limit - prefix.size
        var skip = if (prior == null) (offset - pins.size).coerceAtLeast(0) else 0
        var after = prior?.after
        val rated = prior?.rated.orEmpty().toMutableList()
        val entries = mutableMapOf<String, ReviewCardQueueStatus>()
        var more = offset + prefix.size < pins.size
        val demand = (skip.toLong() + capacity + pins.size + pending.size - rated.size + 1)
            .coerceAtMost(Int.MAX_VALUE.toLong())
        pageRead.keys(ReviewBucket.entries, after, demand.toInt()).takeWhile { position ->
            val key = position.key
            val future = position.bucket == ReviewBucket.FUTURE
            when {
                key.cardId in eligibleIds -> Unit
                !future && PendingReviewedCard(key.cardId, key.updatedAtMillis) in pending -> rated.add(key.cardId)
                skip > 0 -> skip--
                entries.size == capacity -> {
                    more = true
                    return@takeWhile false
                }
                else -> entries[key.cardId] = if (future) ReviewCardQueueStatus.FUTURE else ReviewCardQueueStatus.ACTIVE
            }
            after = position
            true
        }.collect {}
        val remaining = if (more) rated else {
            val tail = rated.drop(skip)
            val shown = tail.take(capacity - entries.size)
            shown.forEach { entries[it] = ReviewCardQueueStatus.RATED }
            tail.drop(shown.size)
        }
        val cards = prefix.map { toReviewCard(toCardSummary(it)) } + pageRead.cards(entries.keys.toList()).map {
            toReviewCard(toCardSummary(it), entries.getValue(it.card.cardId))
        }
        val hasMore = more || remaining.isNotEmpty()
        cursor = if (hasMore) {
            ReviewTimelineCursor(pageRead, pending, eligibleIds, offset + cards.size, after, remaining)
        } else null
        return ReviewTimelinePage(cards, hasMore)
    }
}

internal fun observeWorkspaceDueCount(database: AppDatabase, scope: ReviewScope): Flow<WorkspaceReviewDueCount> {
    return database.observeReviewChanges(scope, "cards").observeAtReviewDueClock(
        read = { now -> database.withTransaction { database.readReview(scope, now).dueCount() } },
        nextDueAtMillis = ReviewDueBadgeCountRow::nextDueAtMillis
    ).map { row -> WorkspaceReviewDueCount(workspaceId = scope.workspaceId, dueCount = row.dueCount) }
}

@OptIn(ExperimentalCoroutinesApi::class)
internal fun observeWidgetReviewQueueHead(
    database: AppDatabase,
    scope: ReviewScope,
    savedPredicates: Flow<ReviewQueuePredicate>
): Flow<ReviewQueueHead> {
    return savedPredicates.flatMapLatest { predicate ->
        database.observeReviewChanges(scope, "cards", "card_tags", "tags").observeAtReviewDueClock(
            read = { now ->
                database.withTransaction {
                    val workspace = database.readReview(scope, now)
                    val raw = database.reviewCountDao().observeReviewWidgetDueCount(scope.workspaceId, now).first()
                    val row = workspace.effectiveCount(ReviewDueBadgeCountRow(raw.dueCount, raw.nextDueAtMillis))
                    val nextCards = workspace.filtered(predicate).activeCards(reviewQueueHeadCardLimit).map {
                        ReviewQueueHeadCard(cardId = it.card.cardId, frontText = it.card.frontText)
                    }
                    ReviewQueueHead(
                        workspaceId = scope.workspaceId,
                        dueCount = row.dueCount,
                        newCount = raw.newCount - workspace.holds.values.count { it.dueAtMillis == null },
                        nextDueAtMillis = row.nextDueAtMillis,
                        topCard = nextCards.firstOrNull(),
                        nextCards = nextCards,
                        filterMatchesNone = predicate.tagPredicate == ReviewTagPredicate.MatchNone
                    )
                }
            },
            nextDueAtMillis = ReviewQueueHead::nextDueAtMillis
        )
    }
}

/** Re-queries at each local midnight, so the days stay the ones after the current today. */
internal fun observeUpcomingWorkspaceReviewDueDays(
    database: AppDatabase,
    workspaceId: String,
    dayCount: Int,
    timeProvider: TimeProvider
): Flow<List<ReviewDueDay>> {
    require(dayCount > 0) {
        "Upcoming review due day count must be positive."
    }

    return flow {
        while (true) {
            val zoneId: ZoneId = timeProvider.currentZoneId()
            val nowMillis: Long = timeProvider.currentTimeMillis()
            val today: LocalDate = Instant.ofEpochMilli(nowMillis).atZone(zoneId).toLocalDate()
            val days: List<LocalDate> = (1..dayCount).map { offset -> today.plusDays(offset.toLong()) }
            val fromMillis: Long = startOfLocalDayMillis(date = days.first(), zoneId = zoneId)
            val toMillis: Long = startOfLocalDayMillis(date = days.last().plusDays(1L), zoneId = zoneId)
            withTimeoutOrNull(timeMillis = fromMillis - nowMillis) {
                emitAll(
                    database.reviewCountDao().observeReviewDueAtMillisInRange(
                        workspaceId = workspaceId,
                        fromMillis = fromMillis,
                        toMillis = toMillis
                    ).map { dueAtMillisList ->
                        val dueCountsByDate: Map<LocalDate, Int> = dueAtMillisList.groupingBy { dueAtMillis ->
                            Instant.ofEpochMilli(dueAtMillis).atZone(zoneId).toLocalDate()
                        }.eachCount()
                        days.map { date ->
                            ReviewDueDay(localDate = date, dueCount = dueCountsByDate[date] ?: 0)
                        }
                    }
                )
            }
        }
    }.distinctUntilChanged()
}

private fun startOfLocalDayMillis(date: LocalDate, zoneId: ZoneId): Long {
    return date.atStartOfDay(zoneId).toInstant().toEpochMilli()
}

@OptIn(ExperimentalCoroutinesApi::class)
internal fun <T> Flow<Unit>.observeAtReviewDueClock(
    read: suspend (nowMillis: Long) -> T,
    nextDueAtMillis: (T) -> Long?
): Flow<T> = transformLatest {
    var now = System.currentTimeMillis()
    while (true) {
        val value = read(now)
        emit(value)
        val next = nextDueAtMillis(value) ?: break
        delay(next - System.currentTimeMillis())
        now = maxOf(next, System.currentTimeMillis())
    }
}

internal fun observeReviewDueCountRow(
    database: AppDatabase,
    workspaceId: String,
    nowMillis: Long,
    predicate: ReviewQueuePredicate
): Flow<ReviewDueBadgeCountRow> {
    predicate.importId?.let { return database.reviewCountDao().observeImportDueCount(workspaceId, it, nowMillis) }
    return when (val tagPredicate: ReviewTagPredicate = predicate.tagPredicate) {
        ReviewTagPredicate.MatchNone -> flowOf(ReviewDueBadgeCountRow(dueCount = 0, nextDueAtMillis = null))
        ReviewTagPredicate.None -> database.reviewCountDao().observeReviewDueBadgeCount(
            workspaceId = workspaceId,
            nowMillis = nowMillis
        )

        is ReviewTagPredicate.ExactTagNames -> database.reviewCountDao().observeReviewDueBadgeCountByAnyTags(
            workspaceId = workspaceId,
            nowMillis = nowMillis,
            tagNames = tagPredicate.tagNames
        )
    }
}

internal fun observeReviewTotalCount(
    database: AppDatabase,
    workspaceId: String,
    predicate: ReviewQueuePredicate
): Flow<Int> {
    predicate.importId?.let { return database.reviewCountDao().observeImportCount(workspaceId, it) }
    return when (val tagPredicate: ReviewTagPredicate = predicate.tagPredicate) {
        ReviewTagPredicate.MatchNone -> flowOf(0)
        ReviewTagPredicate.None -> database.reviewCountDao().observeReviewTotalCount(workspaceId = workspaceId)

        is ReviewTagPredicate.ExactTagNames -> database.reviewCountDao().observeReviewTotalCountByAnyTags(
            workspaceId = workspaceId,
            tagNames = tagPredicate.tagNames
        )
    }
}

/**
 * Review tag names, re-read with the full join only when tags, card-tag links, or the live card count
 * change. A rating writes none of them, so it never re-reads every card for this.
 * See docs/fsrs-scheduling-logic.md#non-blocking-review.
 */
internal fun observeReviewTagNamesOffRatingPath(
    database: AppDatabase,
    workspaceId: String
): Flow<List<String>> {
    return combine(
        database.invalidationTracker.createFlow("tags", "card_tags"),
        // A local delete writes only the card row; the live count is how it reaches this flow.
        database.reviewCountDao().observeLiveCardCount(workspaceId = workspaceId).distinctUntilChanged()
    ) { _, _ ->
        Unit
    }.map {
        database.tagDao().loadReviewTagNames(workspaceId = workspaceId)
    }.distinctUntilChanged()
}

internal fun observeTrackedReviewCards(
    database: AppDatabase,
    workspaceId: String,
    cardIds: List<String>
): Flow<List<CardWithRelations>> {
    return if (cardIds.isEmpty()) {
        flowOf(emptyList())
    } else {
        database.cardDao().observeCardsWithRelationsByWorkspaceAndIds(
            workspaceId = workspaceId,
            cardIds = cardIds
        )
    }
}

internal fun isCardCountedInReviewScope(
    card: CardWithRelations,
    predicate: ReviewQueuePredicate,
    nowMillis: Long
): Boolean {
    if (predicate.importId != null && toCardSummary(card).metadata.source?.importId != predicate.importId) return false
    val dueAtMillis = card.card.dueAtMillis
    if (card.card.deletedAtMillis != null || card.card.status != CardStatus.ACTIVE ||
        (dueAtMillis != null && dueAtMillis > nowMillis)
    ) {
        return false
    }
    return when (val tagPredicate = predicate.tagPredicate) {
        ReviewTagPredicate.MatchNone -> false
        ReviewTagPredicate.None -> true
        is ReviewTagPredicate.ExactTagNames -> card.tags.any { tag ->
            tag.workspaceId == card.card.workspaceId && tag.name in tagPredicate.tagNames
        }
    }
}

/** The pinned card while it is still in review: in the queue window, or loaded and still due in the filter. */
internal fun resolvePinnedCardStillInReview(
    canonicalCards: List<CardSummary>,
    loadedPinnedCard: CardSummary?,
    pinnedCardId: String?,
    pendingReviewedCards: Set<PendingReviewedCard>,
    selectedFilter: ReviewFilter,
    decks: List<DeckSummary>,
    nowMillis: Long
): CardSummary? {
    if (pinnedCardId == null) {
        return null
    }

    val canonicalPinnedCard: CardSummary? = canonicalCards.firstOrNull { card ->
        card.cardId == pinnedCardId
    }
    if (canonicalPinnedCard != null) {
        return canonicalPinnedCard
    }

    val candidate: CardSummary = loadedPinnedCard ?: return null
    return if (
        isPreservablePinnedCard(
            card = candidate,
            pendingReviewedCards = pendingReviewedCards,
            selectedFilter = selectedFilter,
            decks = decks,
            nowMillis = nowMillis
        )
    ) {
        candidate
    } else {
        null
    }
}

/**
 * The shown card stays until rated; if it leaves review, the prepared next card takes its place.
 * See docs/fsrs-scheduling-logic.md#non-blocking-review.
 */
internal fun resolvePresentedCardSummary(
    canonicalCards: List<CardSummary>,
    presentedCardStillInReview: CardSummary?,
    presentedCardId: String?,
    preparedNextCardStillInReview: CardSummary?
): CardSummary? {
    if (presentedCardId == null) {
        return canonicalCards.firstOrNull()
    }

    return presentedCardStillInReview ?: preparedNextCardStillInReview ?: canonicalCards.firstOrNull()
}

/**
 * The prepared next card stays next while it is still in review, so newly due or reordered cards queue
 * behind it; otherwise the first other queued card is prepared.
 * See docs/fsrs-scheduling-logic.md#non-blocking-review.
 */
internal fun resolvePreparedNextCardSummary(
    canonicalCards: List<CardSummary>,
    presentedCard: CardSummary?,
    preparedNextCardStillInReview: CardSummary?
): CardSummary? {
    val presentedCardId: String? = presentedCard?.cardId
    if (preparedNextCardStillInReview != null && preparedNextCardStillInReview.cardId != presentedCardId) {
        return preparedNextCardStillInReview
    }

    return canonicalCards.firstOrNull { card ->
        card.cardId != presentedCardId
    }
}

private fun isPreservablePinnedCard(
    card: CardSummary,
    pendingReviewedCards: Set<PendingReviewedCard>,
    selectedFilter: ReviewFilter,
    decks: List<DeckSummary>,
    nowMillis: Long
): Boolean {
    if (matchesPendingReviewedCard(pendingReviewedCards = pendingReviewedCards, card = card)) {
        return false
    }
    if (card.deletedAtMillis != null) {
        return false
    }
    if (isCardDue(card = card, nowMillis = nowMillis).not()) {
        return false
    }

    return matchesReviewFilter(
        filter = selectedFilter,
        decks = decks,
        card = card
    )
}

internal fun buildReviewTagFilterOptionsFromRows(
    rows: List<ReviewTagCardRow>,
    storedTagNames: List<String>
): List<ReviewTagFilterOption> {
    val cardIdsByTagKey: Map<String, Set<String>> = rows.groupBy { row ->
        normalizeTagKey(tag = row.tag)
    }.mapValues { (_, tagRows) ->
        tagRows.map(ReviewTagCardRow::cardId).toSet()
    }
    return storedTagNames.groupBy { tagName ->
        normalizeTagKey(tag = tagName)
    }.map { (tagKey, equivalentTagNames) ->
        val canonicalTagName: String = equivalentTagNames.minWith(
            compareBy<String> { tagName ->
                tagName.lowercase()
            }.thenBy { tagName ->
                tagName
            }
        )
        ReviewTagFilterOption(
            tag = canonicalTagName,
            totalCount = cardIdsByTagKey[tagKey]?.size ?: 0
        )
    }.sortedWith(
        compareBy<ReviewTagFilterOption> { option ->
            option.tag.lowercase()
        }.thenBy { option ->
            option.tag
        }
    )
}

internal fun reviewDeckSummaries(
    deckEntities: List<DeckEntity>,
    dueRows: List<ReviewTagCardRow>,
    workspaceDueCount: Int
): List<DeckSummary> {
    val idsByTag = dueRows.groupBy({ normalizeTagKey(it.tag) }, ReviewTagCardRow::cardId)
    return deckEntities.map { deck ->
        val tags = decodeDeckFilterDefinition(deck.filterDefinitionJson).tags
        val due = if (tags.isEmpty()) workspaceDueCount else tags.flatMapTo(mutableSetOf()) {
            idsByTag[normalizeTagKey(it)].orEmpty()
        }.size
        toReviewDeckSummary(deck, due)
    }
}

internal fun toReviewDeckSummary(deck: DeckEntity, dueCards: Int): DeckSummary {
    return DeckSummary(
        deckId = deck.deckId,
        workspaceId = deck.workspaceId,
        name = deck.name,
        filterDefinition = decodeDeckFilterDefinition(filterDefinitionJson = deck.filterDefinitionJson),
        totalCards = dueCards,
        dueCards = dueCards,
        newCards = 0,
        reviewedCards = 0,
        createdAtMillis = deck.createdAtMillis,
        updatedAtMillis = deck.updatedAtMillis
    )
}

internal fun matchesPendingReviewedCard(
    pendingReviewedCards: Set<PendingReviewedCard>,
    card: CardSummary
): Boolean {
    return pendingReviewedCards.contains(
        PendingReviewedCard(
            cardId = card.cardId,
            updatedAtMillis = card.updatedAtMillis
        )
    )
}
