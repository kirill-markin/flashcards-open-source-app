package com.flashcardsopensourceapp.feature.review

import com.flashcardsopensourceapp.data.local.model.cards.normalizeTagKey
import com.flashcardsopensourceapp.data.local.model.cloud.parseIsoTimestamp
import com.flashcardsopensourceapp.data.local.model.review.PendingReviewedCard
import com.flashcardsopensourceapp.data.local.model.review.ReviewCard
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.data.local.model.review.ReviewSessionQueryInputs
import com.flashcardsopensourceapp.data.local.model.review.StudyAction
import com.flashcardsopensourceapp.data.local.model.review.StudyRestore

/** The button can be tapped before the local transaction has assigned its action ID. */
class StudyUndoTarget internal constructor(internal var actionId: String?)

internal fun ReviewFilter.sameStudySelection(other: ReviewFilter): Boolean = when {
    this is ReviewFilter.Tags && other is ReviewFilter.Tags ->
        tags.map(::normalizeTagKey).toSet() == other.tags.map(::normalizeTagKey).toSet()
    this is ReviewFilter.CatalogImport && other is ReviewFilter.CatalogImport -> importId == other.importId
    else -> this == other
}

private fun ReviewCard.version(): PendingReviewedCard = PendingReviewedCard(cardId, updatedAtMillis)

// A short interval or hold may already have expired outside the bounded window.
private fun StudyRestore.couldAlreadyBeDue(now: Long): Boolean = when (val action = entry.payload) {
    is StudyAction.ReviewRating -> action.afterSchedule.dueAt?.let(::parseIsoTimestamp)?.let { it <= now } == true
    is StudyAction.ReviewLater -> parseIsoTimestamp(action.deferredUntil) <= now && (card.dueAtMillis ?: now) <= now
    else -> false
}

/** Keep the bounded, ordinarily due window behind the pin while Room resolves the queue. */
internal fun ObservedReviewSessionState.withRestoredFront(
    restore: StudyRestore,
    prior: ReviewDraftState,
    state: ReviewDraftState,
    workspaceId: String,
    now: Long
): ObservedReviewSessionState {
    val filter = state.requestedFilter
    val card = restore.card
    val inputs = result.queryInputs
    val sameQueue = inputs != null && result.workspaceId == workspaceId &&
        prior.requestedFilter.sameStudySelection(filter) && sessionSnapshot.selectedFilter.sameStudySelection(filter)
    val outstanding = inputs?.let { unreflectedReviewRatings(prior, it.ratingRevision) }.orEmpty()
    val counted = if (sameQueue) result.countedCardVersions - outstanding else emptySet()
    val candidates = if (sameQueue) {
        val window = listOfNotNull(sessionSnapshot.presentedCard, sessionSnapshot.preparedNextCard) + sessionSnapshot.cards
        val pins = listOfNotNull(prior.presentedCard?.cardId, prior.preparedNextCardId)
        (pins.mapNotNull { id -> window.firstOrNull { it.cardId == id } } + window)
            .distinctBy { it.cardId }
            .filter { it.cardId != card.cardId && it.version() in counted }
    } else emptyList()
    val successor = candidates.firstOrNull()
    val options = candidates.associate { it.cardId to sessionSnapshot.answerOptionsByCardId.getValue(it.cardId) } +
        (card.cardId to restore.answerOptions)
    val eligible = restore.inSelection && (card.dueAtMillis ?: now) <= now &&
        (restore.entry.previousDeferredUntil?.let(::parseIsoTimestamp) ?: now) <= now
    val versions = counted.filterTo(mutableSetOf()) { it.cardId != card.cardId }
    val wasCounted = versions.size < counted.size
    if (eligible) versions.add(card.version())
    val uncertain = inputs != null && sessionSnapshot.hasMoreCards && !wasCounted && restore.inSelection &&
        restore.couldAlreadyBeDue(inputs.nowMillis)
    val priorCount = if (sameQueue && !uncertain) displayedReviewRemainingCount(this, prior) else null
    val count = priorCount?.let {
        when {
            wasCounted == eligible -> it
            eligible -> it + 1
            else -> (it - 1).coerceAtLeast(0)
        }
    }
    val snapshot = sessionSnapshot.copy(
        selectedFilter = filter,
        selectedFilterTitle = restore.deckName,
        presentedCard = card,
        preparedNextCard = successor,
        cards = candidates,
        answerOptions = restore.answerOptions,
        nextAnswerOptions = successor?.let { options[it.cardId] }.orEmpty(),
        answerOptionsByCardId = options,
        dueCount = count ?: 0,
        remainingCount = count ?: 0,
        totalCount = if (sameQueue) sessionSnapshot.totalCount else 0,
        isLoading = false,
        nextDueAtMillis = null
    )
    return ObservedReviewSessionState(filter, result.copy(
        workspaceId = workspaceId,
        snapshot = snapshot,
        queryInputs = ReviewSessionQueryInputs(
            state.pendingReviewedCards, card.cardId, successor?.cardId, now, state.ratingRevision, restore
        ),
        workspaceHasCards = true,
        countedCardVersions = versions,
        timelineCount = if (sameQueue) result.timelineCount else 0
    ), if (count == null) ReviewQueueReadiness.PENDING else ReviewQueueReadiness.PROVISIONAL)
}
