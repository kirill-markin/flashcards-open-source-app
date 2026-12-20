package com.flashcardsopensourceapp.data.local.model.review

import com.flashcardsopensourceapp.data.local.database.review.PracticeCardKey
import com.flashcardsopensourceapp.data.local.database.review.ReviewQueueDao
import com.flashcardsopensourceapp.data.local.repository.cards.toCardSummary
import com.flashcardsopensourceapp.data.local.repository.review.ReviewQueuePredicate
import com.flashcardsopensourceapp.data.local.repository.review.ReviewTagPredicate
import com.flashcardsopensourceapp.data.local.repository.shared.TimeProvider
import java.util.TreeSet
import java.util.UUID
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
    val actionId: String,
    internal val restored: StudyRestore?,
    val presentation: PracticePresentation,
    val tappedAtMillis: Long,
    val delaySeconds: Int,
    val window: PracticeWindow
)

internal data class PracticeReturn(val cardId: String, val returnAtMillis: Long, val turn: Long)

private val practiceReturnOrder = compareBy<PracticeReturn>({ it.returnAtMillis }, { it.turn }, { it.cardId })

private data class PracticeChange(
    val cardId: String,
    val before: PracticeReturn?,
    val previous: String?,
    val undo: Boolean,
    val rebased: Boolean = false
)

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
    private var pages = PracticePages(dao, workspaceId, predicate)
    private var generation = 0L
    private var ended = false
    private var turn = 0L
    private val returns = TreeSet(practiceReturnOrder)
    private val scheduled = mutableMapOf<String, PracticeReturn>()
    private var firstPass = pages.initialPass
    private var refreshFirstPass = false
    private var warmCards = emptyMap<String, ReviewCard>()
    private var current: PracticePresentation? = null
    private var prepared: PracticePresentation? = null
    private var restored: StudyRestore? = null
    private var bound = false
    private var pinInSelection = false
    private val pending = mutableMapOf<String, PracticeChange>()
    private val latest = mutableMapOf<String, String>()
    private val confirmed = linkedMapOf<String, PracticeChange>()

    @Synchronized
    fun window(): PracticeWindow = PracticeWindow(
        current = current,
        prepared = prepared,
        isLoading = current == null && !ended && hasCandidates(),
        warmCards = warmCards
    )

    private fun hasCandidates(): Boolean =
        !bound || refreshFirstPass || returns.isNotEmpty() || firstPass.pending.isNotEmpty() || !firstPass.exhausted

    /** Rebind the same selection after membership changes, retaining its timers and eligible pins. */
    @Synchronized
    internal fun invalidateCards(predicate: ReviewQueuePredicate) {
        generation++
        pages = PracticePages(dao, workspaceId, predicate)
        // Keep the last warm pass usable until its replacement arrives. Only a tap owns a turn.
        refreshFirstPass = true
        bound = true
    }

    @Synchronized
    fun end() {
        ended = true
        generation++
        resetCandidates()
        pending.clear()
        latest.clear()
        confirmed.clear()
        restored = null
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
        val id = shown.card.cardId
        val actionId = UUID.randomUUID().toString()
        val pin = restored
        pending[actionId] = PracticeChange(id, shown.timer, latest.put(id, actionId), undo = false)
        schedule(PracticeReturn(id, now + delaySeconds * 1_000L, ++turn))
        if (pin != null && !pinInSelection) warmCards = warmCards - id
        restored = null
        current = null
        fillFromMemory(now)
        return PracticeAdvance(sessionId, actionId, pin, shown, now, delaySeconds, window())
    }

    private fun detach(id: String): PracticeReturn? {
        val timer = scheduled.remove(id)?.also { returns.remove(it) }
        val shown = current?.takeIf { it.card.cardId == id }
        val next = prepared?.takeIf { it.card.cardId == id }
        if (shown != null) {
            current = null
            restored = null
        }
        if (next != null) prepared = null
        firstPass = firstPass.copy(pending = firstPass.pending - id)
        return timer ?: shown?.timer ?: next?.timer
    }

    private fun displace(card: PracticePresentation) {
        if (card.timer != null) schedule(card.timer)
        else firstPass = firstPass.copy(pending = listOf(card.card.cardId) + firstPass.pending)
    }

    @Synchronized
    fun restore(result: StudyRestore): PracticeWindow {
        check(!ended) { "Cannot restore Practice in a finished session." }
        generation++
        val id = result.card.cardId
        val target = result.entry.actionId
        val previous = pending[target] ?: confirmed[target]
        val displacedTimer = detach(id)
        val timer = if (previous != null) previous.before else displacedTimer
        val operation = result.undoOperationId
        pending[operation] = PracticeChange(id, displacedTimer, latest.put(id, operation), undo = true)
        val shown = current
        if (shown != null) {
            if (restored != null && !pinInSelection) {
                warmCards = warmCards - shown.card.cardId
                shown.timer?.let(::schedule)
                refreshFirstPass = true
            } else {
                prepared?.let(::displace)
                prepared = shown.copy(shownEarly = false)
            }
        }
        restored = result
        pinInSelection = result.inSelection
        warmCards = warmCards + (id to result.card)
        current = PracticePresentation(
            UUID.randomUUID().toString(), result.card, timer,
            timer != null && timer.returnAtMillis > timeProvider.currentTimeMillis()
        )
        fillFromMemory(timeProvider.currentTimeMillis())
        return window()
    }

    @Synchronized
    fun rejectTurn(advance: PracticeAdvance, restoreTurn: Boolean): Boolean {
        val change = pending[advance.actionId] ?: return false
        if (!settle(emptyList(), setOf(advance.actionId))) return false
        if (restoreTurn && !change.rebased) restoreFailedTurn(advance)
        return true
    }

    private fun restoreFailedTurn(advance: PracticeAdvance) {
        if (ended || advance.sessionId != sessionId) return
        val shown = advance.presentation
        val id = shown.card.cardId
        generation++
        detach(id)
        current?.let {
            prepared?.let(::displace)
            prepared = it.copy(shownEarly = false)
        }
        warmCards = warmCards + (id to shown.card)
        current = shown
        restored = advance.restored
        pinInSelection = advance.restored?.inSelection == true
        fillFromMemory(timeProvider.currentTimeMillis())
    }

    @Synchronized
    fun settle(accepted: List<String>, rejected: Set<String>): Boolean {
        for (operation in accepted) {
            val change = pending.remove(operation) ?: continue
            latest.remove(change.cardId, operation)
            if (!change.undo) {
                confirmed[operation] = change
                if (confirmed.size > 20) confirmed.remove(confirmed.keys.first())
            }
        }
        if (rejected.isEmpty()) return false
        var changed = false
        var mayHaveUnseen = false
        // Walk dependents backwards. A regrade can have moved the provisional pin into either slot or the timer queue.
        for (operation in pending.keys.filter(rejected::contains).asReversed()) {
            val change = pending.remove(operation) ?: continue
            val id = change.cardId
            if (latest[id] != operation) {
                val successor = pending.entries.firstOrNull { it.value.previous == operation }
                successor?.setValue(successor.value.copy(before = change.before, previous = change.previous, rebased = true))
                continue
            }
            latest.remove(id)
            change.previous?.takeIf(pending::containsKey)?.let { latest[id] = it }
            detach(id)
            warmCards = warmCards - id
            if (change.before == null) mayHaveUnseen = true else schedule(change.before)
            refreshFirstPass = true
            generation++
            changed = true
        }
        if (changed) {
            val now = timeProvider.currentTimeMillis()
            // A rejected turn can put an unseen card ahead of a prepared early repeat.
            prepared?.timer?.takeIf { mayHaveUnseen && it.returnAtMillis > now }?.let {
                prepared = null
                schedule(it)
            }
            fillFromMemory(now)
        }
        return changed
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
            if (ended || !bound) return@withContext null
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
            val (nextPass, ids, pin) = synchronized(this@PracticeSession) {
                if (revision != generation) return@withContext null
                val next = if (keys == null) pass else appendKeys(pass, keys)
                val pins = listOfNotNull(current?.card?.cardId, prepared?.card?.cardId)
                val batch = returns.take(practiceContentBatchSize)
                Triple(next, pins + batch.map { it.cardId } + next.pending.take(practiceContentBatchSize), restored)
            }
            val selected = source.cards(ids)
            val pinnedId = pin?.card?.cardId
            val cards = if (pinnedId != null && pinnedId !in selected && selectedFilter !is ReviewFilter.CatalogImport) {
                selected + source.activeCard(pinnedId)
            } else selected
            val refillAgain = synchronized(this@PracticeSession) {
                if (revision != generation) return@withContext null
                revision = ++generation
                refreshFirstPass = false
                pinInSelection = pinnedId != null && pinnedId in selected
                refreshCandidates(nextPass, ids, cards)
                if (current == null) restored = null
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
        while (returns.firstOrNull()?.cardId?.let { it in ids && it !in cards } == true) removeFirstReturn()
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
        val first = returns.firstOrNull()
        val noUnseen = bound && !refreshFirstPass && firstPass.exhausted && firstPass.pending.isEmpty()
        val timer = first?.takeIf { it.returnAtMillis <= nowMillis || noUnseen }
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
        scheduled.remove(checkNotNull(returns.pollFirst()).cardId)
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
        private val pinnedId = restored?.card?.cardId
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
                val cards = if (pins && pinnedId != null && selectedFilter !is ReviewFilter.CatalogImport) {
                    source.cards(entries.map { it.cardId }) + source.activeCard(pinnedId)
                } else source.cards(entries.map { it.cardId })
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

    @Synchronized
    private fun previewReturns(after: PracticeReturn?): List<PracticeReturn> =
        (if (after == null) returns else returns.tailSet(after, false)).take(practiceKeyPageSize)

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
    private val filter: ReviewQueuePredicate
) {
    private val tagBatches: List<List<String>> = when (val predicate = filter.tagPredicate) {
        ReviewTagPredicate.MatchNone -> emptyList()
        ReviewTagPredicate.None -> listOf(emptyList())
        is ReviewTagPredicate.ExactTagNames -> predicate.tagNames.chunked(practiceTagBatchSize)
    }

    val initialPass = FirstPass(after = null, pending = emptyList(), exhausted = tagBatches.isEmpty())

    suspend fun keys(after: PracticeCardKey?): List<PracticeCardKey> {
        filter.importId?.let {
            return dao.practiceImportKeys(workspaceId, it, after?.createdAtMillis, after?.cardId, practiceKeyPageSize)
        }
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

    suspend fun activeCard(id: String): Map<String, ReviewCard> =
        dao.loadPracticeCards(workspaceId, true, emptyList(), listOf(id)).associate {
            id to toReviewCard(toCardSummary(it))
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
                val card = toCardSummary(row)
                if (filter.importId == null || card.metadata.source?.importId == filter.importId) {
                    cards[row.card.cardId] = toReviewCard(card)
                }
            }
        }
        return cards
    }
}
