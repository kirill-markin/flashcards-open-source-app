package com.flashcardsopensourceapp.data.local.model.review

import com.flashcardsopensourceapp.data.local.database.review.PracticeCardKey
import com.flashcardsopensourceapp.data.local.database.review.ReviewQueueDao
import com.flashcardsopensourceapp.data.local.repository.cards.toCardSummary
import com.flashcardsopensourceapp.data.local.repository.review.ReviewQueuePredicate
import com.flashcardsopensourceapp.data.local.repository.review.ReviewTagPredicate
import com.flashcardsopensourceapp.data.local.repository.shared.TimeProvider
import java.util.PriorityQueue
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private const val practiceKeyPageSize: Int = 128
private const val practiceContentBatchSize: Int = 8
private const val practiceTagBatchSize: Int = 900

data class PracticeTiming(
    val againSeconds: Int,
    val hardSeconds: Int,
    val goodSeconds: Int,
    val easySeconds: Int,
    val laterSeconds: Int
) {
    init {
        require(minOf(againSeconds, hardSeconds, goodSeconds, easySeconds, laterSeconds) > 0) {
            "Practice delays must be positive whole seconds."
        }
    }

    fun delaySeconds(rating: ReviewRating): Int = when (rating) {
        ReviewRating.AGAIN -> againSeconds
        ReviewRating.HARD -> hardSeconds
        ReviewRating.GOOD -> goodSeconds
        ReviewRating.EASY -> easySeconds
    }

    companion object {
        val Default = PracticeTiming(
            againSeconds = 60,
            hardSeconds = 600,
            goodSeconds = 900,
            easySeconds = 1200,
            laterSeconds = 1500
        )
    }
}

@ConsistentCopyVisibility
data class PracticePresentation internal constructor(
    val presentationId: String,
    val card: ReviewCard,
    internal val timer: PracticeReturn?,
    val shownEarly: Boolean
) {
    val returnAtMillis: Long? get() = timer?.returnAtMillis
}

data class PracticeWindow(
    val current: PracticePresentation?,
    val prepared: PracticePresentation?,
    val isLoading: Boolean,
    val warmCards: Map<String, ReviewCard>
) {
    constructor(current: PracticePresentation?, prepared: PracticePresentation?, isLoading: Boolean) :
        this(current, prepared, isLoading, listOfNotNull(current?.card, prepared?.card).associateBy(ReviewCard::cardId))
}

class PracticeAdvance internal constructor(
    val sessionId: String,
    internal val turn: Long,
    val presentation: PracticePresentation,
    val tappedAtMillis: Long,
    val delaySeconds: Int,
    val window: PracticeWindow
)

internal data class PracticeReturn(val cardId: String, val returnAtMillis: Long, val turn: Long)

private val practiceReturnOrder = compareBy<PracticeReturn>({ it.returnAtMillis }, { it.turn }, { it.cardId })

private data class FirstPass(
    val after: PracticeCardKey?,
    val pending: List<String>,
    val exhausted: Boolean
)

/** Keep one instance for the committed scope, including while its settings or queue is open. */
class PracticeSession internal constructor(
    private val dao: ReviewQueueDao,
    val workspaceId: String,
    val selectedFilter: ReviewFilter,
    predicate: ReviewQueuePredicate,
    private val timeProvider: TimeProvider
) {
    val sessionId: String = UUID.randomUUID().toString()
    private var pages = PracticePages(dao, workspaceId, predicate.tagPredicate)
    private var generation = 0L
    private var ended = false
    private var turn = 0L
    private val returns = PriorityQueue<PracticeReturn>(practiceReturnOrder)
    private val scheduled = ConcurrentHashMap<String, PracticeReturn>()
    private var firstPass = pages.initialPass
    private var refreshFirstPass = false
    private var warmCards = emptyMap<String, ReviewCard>()
    private var current: PracticePresentation? = null
    private var prepared: PracticePresentation? = null

    @Synchronized
    fun window(): PracticeWindow = PracticeWindow(
        current = current,
        prepared = prepared,
        isLoading = current == null && !ended && hasCandidates(),
        warmCards = warmCards
    )

    private fun hasCandidates(): Boolean =
        refreshFirstPass || returns.isNotEmpty() || firstPass.pending.isNotEmpty() || !firstPass.exhausted

    /** Rebind the same selection after membership changes, retaining its timers and eligible pins. */
    @Synchronized
    internal fun invalidateCards(predicate: ReviewQueuePredicate) {
        generation++
        pages = PracticePages(dao, workspaceId, predicate.tagPredicate)
        // Keep the last warm pass usable until its replacement arrives. Only a tap owns a turn.
        refreshFirstPass = true
        if (pages.initialPass.exhausted) resetCandidates()
    }

    @Synchronized
    fun end() {
        ended = true
        generation++
        resetCandidates()
    }

    private fun resetCandidates() {
        firstPass = pages.initialPass
        refreshFirstPass = false
        warmCards = emptyMap()
        current = null
        prepared = null
        returns.clear()
        scheduled.clear()
    }

    fun grade(presentationId: String, rating: ReviewRating, timing: PracticeTiming): PracticeAdvance? =
        advance(presentationId, timing.delaySeconds(rating))

    fun later(presentationId: String, timing: PracticeTiming): PracticeAdvance? =
        advance(presentationId, timing.laterSeconds)

    @Synchronized
    private fun advance(presentationId: String, delaySeconds: Int): PracticeAdvance? {
        val shown = current?.takeIf { it.presentationId == presentationId } ?: return null
        val now = timeProvider.currentTimeMillis()
        generation++
        schedule(PracticeReturn(shown.card.cardId, now + delaySeconds * 1_000L, ++turn))
        current = null
        fillFromMemory(now)
        return PracticeAdvance(sessionId, turn, shown, now, delaySeconds, window())
    }

    /** Null means no restoration. Check [window] because an ineligible card may have left either slot. */
    suspend fun rejectAdvance(advance: PracticeAdvance): PracticeWindow? {
        val id = advance.presentation.card.cardId
        while (true) {
            val (revision, source, ids) = synchronized(this) {
                if (!canReject(advance)) return null
                val pins = listOfNotNull(id, current?.card?.cardId, prepared?.card?.cardId)
                Triple(generation, pages, (warmCards.keys + pins).toList())
            }
            val cards = withContext(Dispatchers.IO) { source.cards(ids) }
            synchronized(this) {
                if (!canReject(advance)) return null
                // A refill can supply the successor without another tap. Retry against its new pins.
                if (revision == generation) return applyRejection(advance.presentation, ids, cards)
            }
        }
    }

    private fun canReject(advance: PracticeAdvance): Boolean {
        if (ended || advance.sessionId != sessionId || advance.turn != turn) return false

        val id = advance.presentation.card.cardId
        return current?.card?.cardId == id || prepared?.card?.cardId == id || scheduled.containsKey(id)
    }

    private fun applyRejection(
        presentation: PracticePresentation,
        ids: List<String>,
        cards: Map<String, ReviewCard>
    ): PracticeWindow? {
        generation++
        turn++
        val id = presentation.card.cardId
        scheduled.remove(id)?.let { returns.remove(it) }
        current = current?.takeUnless { it.card.cardId == id }
        prepared = prepared?.takeUnless { it.card.cardId == id }
        refreshCandidates(firstPass, ids, cards)
        val restored = presentation.withActiveCard(cards)
        if (restored == null) {
            fillFromMemory(timeProvider.currentTimeMillis())
            return null
        }
        val displaced = prepared
        if (current != null && displaced != null) {
            if (displaced.timer != null) {
                schedule(displaced.timer)
            } else {
                firstPass = firstPass.copy(pending = listOf(displaced.card.cardId) + firstPass.pending)
            }
        }
        prepared = current?.copy(shownEarly = false) ?: prepared
        current = restored
        fillFromMemory(timeProvider.currentTimeMillis())
        return window()
    }

    private fun schedule(timer: PracticeReturn) {
        check(scheduled.putIfAbsent(timer.cardId, timer) == null) {
            "Practice card ${timer.cardId} already has a return time."
        }
        returns.add(timer)
    }

    /** Null means that a newer read, a tap or an exit superseded this read. */
    suspend fun refill(): PracticeWindow? = withContext(Dispatchers.IO) {
        val (request, source) = synchronized(this@PracticeSession) {
            if (ended) return@withContext null
            ++generation to pages
        }
        var revision = request
        do {
            val pass = synchronized(this@PracticeSession) {
                if (revision != generation) return@withContext null
                if (refreshFirstPass) source.initialPass else firstPass
            }
            val keys = if (!pass.exhausted && pass.pending.size < practiceContentBatchSize) {
                source.keys(pass.after)
            } else {
                null
            }
            val (nextPass, ids) = synchronized(this@PracticeSession) {
                if (revision != generation) return@withContext null
                val next = if (keys == null) pass else appendKeys(pass, keys)
                val pins = listOfNotNull(current?.card?.cardId, prepared?.card?.cardId)
                val batch = List(minOf(returns.size, practiceContentBatchSize)) { returns.remove() }
                returns.addAll(batch)
                next to (pins + batch.map { it.cardId } + next.pending.take(practiceContentBatchSize))
            }
            val cards = source.cards(ids)
            val refillAgain = synchronized(this@PracticeSession) {
                if (revision != generation) return@withContext null
                revision = ++generation
                refreshFirstPass = false
                refreshCandidates(nextPass, ids, cards)
                fillFromMemory(timeProvider.currentTimeMillis())
                prepared == null && hasCandidates()
            }
        } while (refillAgain)
        synchronized(this@PracticeSession) { if (revision == generation) window() else null }
    }

    private fun refreshCandidates(pass: FirstPass, ids: List<String>, cards: Map<String, ReviewCard>) {
        warmCards = cards
        current = current?.withActiveCard(cards)
        prepared = prepared?.withActiveCard(cards)
        while (returns.peek()?.cardId?.let { it in ids && it !in cards } == true) removeFirstReturn()
        firstPass = pass.copy(pending = pass.pending.filterNot { it in ids && it !in cards })
    }

    private fun appendKeys(pass: FirstPass, keys: List<PracticeCardKey>): FirstPass {
        val unseen = keys.map { it.cardId }.filterNot {
            scheduled.containsKey(it) || it == current?.card?.cardId || it == prepared?.card?.cardId
        }
        return FirstPass(keys.lastOrNull() ?: pass.after, pass.pending + unseen, keys.size < practiceKeyPageSize)
    }

    private fun PracticePresentation.withActiveCard(cards: Map<String, ReviewCard>): PracticePresentation? =
        cards[card.cardId]?.let { copy(card = it) }

    private fun fillFromMemory(nowMillis: Long) {
        if (current == null) {
            val next = prepared ?: takeNext(nowMillis) ?: return
            current = next.copy(shownEarly = next.returnAtMillis?.let { it > nowMillis } == true)
            prepared = null
        }
        if (prepared == null) prepared = takeNext(nowMillis)
    }

    private fun takeNext(nowMillis: Long): PracticePresentation? {
        val first = returns.peek()
        val timer = first?.takeIf {
            it.returnAtMillis <= nowMillis || (firstPass.exhausted && firstPass.pending.isEmpty())
        }
        val id = timer?.cardId ?: firstPass.pending.firstOrNull() ?: return null
        val card = warmCards[id] ?: return null
        if (timer != null) {
            removeFirstReturn()
        } else {
            firstPass = firstPass.copy(pending = firstPass.pending.drop(1))
        }
        return PracticePresentation(UUID.randomUUID().toString(), card, timer, shownEarly = false)
    }

    private fun removeFirstReturn() {
        scheduled.remove(returns.remove().cardId)
    }

    @Synchronized
    fun preview(): PracticePreview {
        check(!ended) { "Cannot preview a finished practice session." }
        return PracticePreview()
    }

    /** One read-only cursor per open preview. Its clock stays fixed across page boundaries. */
    inner class PracticePreview internal constructor() {
        private val revision = generation
        private val source = pages
        private val now = timeProvider.currentTimeMillis()
        private var position = PreviewPosition(
            pins = listOfNotNull(current, prepared).map { PreviewEntry(it.card.cardId, it.returnAtMillis) },
            pass = if (refreshFirstPass) source.initialPass else firstPass,
            afterReturn = null,
            upcoming = null,
            buffered = emptyList()
        )

        suspend fun loadNextPage(limit: Int): ReviewTimelinePage? = withContext(Dispatchers.IO) {
            require(limit in 1..practiceKeyPageSize) { "Invalid Practice preview page size: $limit" }
            val start = synchronized(this@PracticeSession) {
                if (revision != generation) return@withContext null
                position
            }
            var cursor = start
            val result = start.buffered.toMutableList()
            while (result.size <= limit) {
                if (synchronized(this@PracticeSession) { revision != generation }) return@withContext null
                val pins = cursor.pins.isNotEmpty()
                val entries: List<PreviewEntry>
                if (pins) {
                    entries = cursor.pins
                    cursor = cursor.copy(pins = emptyList())
                } else {
                    val timers = cursor.upcoming ?: previewReturns(cursor.afterReturn)
                    cursor = cursor.copy(upcoming = timers)
                    val pass = cursor.pass
                    val noUnseen = pass.exhausted && pass.pending.isEmpty()
                    if (noUnseen || timers.firstOrNull()?.let { it.returnAtMillis <= now } == true) {
                        if (timers.isEmpty()) break
                        val batch = timers.take(practiceContentBatchSize).takeWhile {
                            noUnseen || it.returnAtMillis <= now
                        }
                        entries = batch.map { PreviewEntry(it.cardId, it.returnAtMillis) }
                        cursor = cursor.copy(
                            afterReturn = batch.last(),
                            upcoming = timers.drop(batch.size).takeIf { it.isNotEmpty() }
                        )
                    } else if (pass.pending.isEmpty()) {
                        val keys = source.keys(pass.after)
                        val next = synchronized(this@PracticeSession) {
                            if (revision != generation) return@withContext null
                            appendKeys(pass, keys)
                        }
                        cursor = cursor.copy(pass = next)
                        continue
                    } else {
                        entries = pass.pending.take(practiceContentBatchSize).map { PreviewEntry(it, null) }
                        cursor = cursor.copy(pass = pass.copy(pending = pass.pending.drop(entries.size)))
                    }
                }
                val cards = source.cards(entries.map { it.cardId })
                for (entry in entries) {
                    val card = cards[entry.cardId] ?: continue
                    val waiting = !pins && entry.returnAtMillis != null && entry.returnAtMillis > now
                    result.add(card.copy(
                        dueAtMillis = entry.returnAtMillis,
                        queueStatus = if (waiting) ReviewCardQueueStatus.FUTURE else ReviewCardQueueStatus.ACTIVE
                    ))
                }
            }
            synchronized(this@PracticeSession) {
                if (revision != generation || position !== start) return@withContext null
                position = cursor.copy(buffered = result.drop(limit))
                ReviewTimelinePage(cards = result.take(limit), hasMoreCards = result.size > limit)
            }
        }
    }

    // Scan the ID index on IO without locking taps or copying the live heap. A tap invalidates the cursor.
    private fun previewReturns(after: PracticeReturn?): List<PracticeReturn> {
        val batch = PriorityQueue<PracticeReturn>(practiceReturnOrder.reversed())
        for (timer in scheduled.values) {
            if (after != null && practiceReturnOrder.compare(timer, after) <= 0) continue
            if (batch.size == practiceKeyPageSize) {
                if (practiceReturnOrder.compare(timer, batch.element()) >= 0) continue
                batch.remove()
            }
            batch.add(timer)
        }
        return batch.sortedWith(practiceReturnOrder)
    }
}

private data class PreviewEntry(val cardId: String, val returnAtMillis: Long?)

private data class PreviewPosition(
    val pins: List<PreviewEntry>,
    val pass: FirstPass,
    val afterReturn: PracticeReturn?,
    val upcoming: List<PracticeReturn>?,
    val buffered: List<ReviewCard>
)

private class PracticePages(
    private val dao: ReviewQueueDao,
    private val workspaceId: String,
    predicate: ReviewTagPredicate
) {
    private val tagBatches: List<List<String>> = when (predicate) {
        ReviewTagPredicate.MatchNone -> emptyList()
        ReviewTagPredicate.None -> listOf(emptyList())
        is ReviewTagPredicate.ExactTagNames -> predicate.tagNames.chunked(practiceTagBatchSize)
    }

    val initialPass = FirstPass(after = null, pending = emptyList(), exhausted = tagBatches.isEmpty())

    suspend fun keys(after: PracticeCardKey?): List<PracticeCardKey> {
        var page = emptyList<PracticeCardKey>()
        for (tags in tagBatches) {
            val rows = dao.loadPracticeCardKeys(
                workspaceId = workspaceId,
                allCards = tags.isEmpty(),
                tagNames = tags,
                afterCreatedAtMillis = after?.createdAtMillis,
                afterCardId = after?.cardId,
                limit = practiceKeyPageSize
            )
            page = if (page.isEmpty()) rows else (page + rows).distinctBy { it.cardId }
                .sortedWith(compareBy({ it.createdAtMillis }, { it.cardId }))
                .take(practiceKeyPageSize)
        }
        return page
    }

    suspend fun cards(ids: List<String>): Map<String, ReviewCard> {
        if (ids.isEmpty()) return emptyMap()
        val cards = mutableMapOf<String, ReviewCard>()
        for (tags in tagBatches) {
            val rows = dao.loadPracticeCards(
                workspaceId = workspaceId,
                allCards = tags.isEmpty(),
                tagNames = tags,
                cardIds = ids
            )
            for (row in rows) {
                cards[row.card.cardId] = toReviewCard(toCardSummary(row))
            }
        }
        return cards
    }
}
