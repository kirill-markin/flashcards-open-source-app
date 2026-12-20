package com.flashcardsopensourceapp.feature.review

import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewMode
import com.flashcardsopensourceapp.data.local.model.progress.ProgressLeaderboardSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSummarySnapshot
import com.flashcardsopensourceapp.data.local.model.media.MediaAsset
import com.flashcardsopensourceapp.data.local.model.review.PendingReviewedCard
import com.flashcardsopensourceapp.data.local.model.review.ReviewAnswerOption
import com.flashcardsopensourceapp.data.local.model.review.ReviewCard
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilterOptions
import com.flashcardsopensourceapp.data.local.model.review.ReviewSessionSnapshot
import java.util.UUID

/** Collect the controls, card and callback key together, including on an immediate same-card repeat. */
@ConsistentCopyVisibility
data class ReviewPresentationState internal constructor(
    val uiState: ReviewUiState,
    val mode: AnalyticsReviewMode,
    val isLaterEnabled: Boolean,
    internal val current: ReviewPresentationSlot?,
    internal val next: ReviewPresentationSlot?,
    val alternateCurrentCard: PreparedReviewCardPresentation?,
    val alternateNextCard: PreparedReviewCardPresentation?,
    val undoTarget: StudyUndoTarget?,
    internal val reserve: List<PreparedReviewCardPresentation>
) {
    val presentationId: String? get() = current?.key
    val preparedPresentationId: String? get() = next?.key
}

internal data class ReviewPresentationSlot(val sourceId: String, val key: String)

internal fun makeReviewPresentation(
    previous: ReviewPresentationState?,
    scheduled: ReviewUiState,
    mode: AnalyticsReviewMode,
    practice: PreparedPracticeWindow?,
    prewarming: AnalyticsReviewMode?,
    laterEnabled: Boolean,
    revealedPracticeId: String?,
    scheduledReserve: Map<String, PreparedReviewCardPresentation>
): ReviewPresentationState {
    val inPractice = mode == AnalyticsReviewMode.PRACTICE
    val sameMode = previous?.takeIf { it.mode == mode }
    val currentId = if (inPractice) {
        practice?.takeIf { it.current != null }?.window?.current?.presentationId
    } else scheduled.preparedCurrentCard?.card?.cardId
    val nextId = if (inPractice) practice?.window?.prepared?.presentationId else scheduled.preparedNextCard?.card?.cardId
    val current = currentId?.let { id ->
        sameMode?.current?.takeIf { it.sourceId == id } ?: sameMode?.next?.takeIf { it.sourceId == id }
            ?: ReviewPresentationSlot(id, UUID.randomUUID().toString())
    }
    val next = nextId?.let { id ->
        sameMode?.next?.takeIf { it.sourceId == id } ?: ReviewPresentationSlot(id, UUID.randomUUID().toString())
    }
    val state = if (inPractice) {
        val loading = practice == null || practice.window.isLoading ||
            (practice.window.current != null && practice.current == null)
        scheduled.copy(
            isLoading = loading,
            widgetPresentation = null,
            preparedCurrentCard = practice?.current,
            preparedNextCard = practice?.next,
            currentCardIdForEditing = practice?.current?.card?.cardId,
            isAnswerVisible = current != null && current.sourceId == revealedPracticeId,
            emptyState = if (loading || current != null) null else ReviewEmptyState(
                isWorkspaceEmpty = scheduled.emptyState?.isWorkspaceEmpty == true,
                nextDueAtMillis = null,
                allCardsDueCount = 0
            ),
            isNotificationPermissionPromptVisible = false,
            isHardAnswerReminderVisible = false
        )
    } else scheduled
    val alternate = prewarming?.takeUnless { it == mode }
    return ReviewPresentationState(
        uiState = state,
        undoTarget = null,
        mode = mode,
        isLaterEnabled = laterEnabled,
        current = current,
        next = next,
        alternateCurrentCard = when (alternate) {
            AnalyticsReviewMode.PRACTICE -> practice?.current
            AnalyticsReviewMode.REVIEW -> scheduled.preparedCurrentCard
            null -> null
        },
        alternateNextCard = when (alternate) {
            AnalyticsReviewMode.PRACTICE -> practice?.next
            AnalyticsReviewMode.REVIEW -> scheduled.preparedNextCard
            null -> null
        },
        reserve = buildList {
            if (!inPractice || alternate == AnalyticsReviewMode.REVIEW) addAll(scheduledReserve.values)
            if (inPractice || alternate == AnalyticsReviewMode.PRACTICE) {
                practice?.let { addAll(it.ready.values) }
            }
        }
    )
}

/** Only Room can confirm that a restored queue has no successor. */
internal fun ObservedReviewSessionState.remainingForPresentation(draft: ReviewDraftState): Int? =
    displayedReviewRemainingCount(this, draft)?.coerceAtLeast(0)?.takeIf {
        it > 0 || readiness == ReviewQueueReadiness.READY
    }

internal fun ReviewUiState.promoteReviewCard(
    current: PreparedReviewCardPresentation?,
    next: PreparedReviewCardPresentation?,
    remaining: Int?
): ReviewUiState {
    return copy(
        isLoading = current == null && remaining != 0,
        preparedCurrentCard = current,
        currentCardIdForEditing = current?.card?.cardId,
        preparedNextCard = next,
        isAnswerVisible = false,
        remainingCount = remaining ?: 0,
        widgetPresentation = widgetPresentation?.copy(cardId = null),
        emptyState = if (current == null && remaining == 0) ReviewEmptyState(
            isWorkspaceEmpty = false,
            nextDueAtMillis = null,
            allCardsDueCount = 0
        ) else null,
        errorMessage = ""
    )
}

internal fun initialReviewUiState(textProvider: ReviewTextProvider): ReviewUiState {
    return ReviewUiState(
        isLoading = true,
        widgetPresentation = null,
        sessionWorkspaceId = null,
        requestedFilter = ReviewFilter.AllCards,
        isRequestedFilterSessionPending = false,
        selectedFilter = ReviewFilter.AllCards,
        selectedFilterTitle = textProvider.allCardsTitle(),
        remainingCount = 0,
        totalCount = 0,
        reviewTimelineCount = 0,
        reviewedInSessionCount = 0,
        isAnswerVisible = false,
        currentCardIdForEditing = null,
        preparedCurrentCard = null,
        preparedNextCard = null,
        availableDeckFilters = emptyList(),
        availableTagFilters = emptyList(),
        areFilterOptionsLoaded = false,
        reviewLeaderboardBadge = createEmptyReviewLeaderboardBadgeState(),
        reviewProgressBadge = createEmptyReviewProgressBadgeState(),
        previewGeneration = 0L,
        isPreviewLoading = false,
        previewItems = emptyList(),
        hasMorePreviewCards = true,
        emptyState = null,
        previewErrorMessage = "",
        errorMessage = "",
        isNotificationPermissionPromptVisible = false,
        isHardAnswerReminderVisible = false
    )
}

internal fun loadingReviewSessionSnapshot(textProvider: ReviewTextProvider): ReviewSessionSnapshot {
    return ReviewSessionSnapshot(
        selectedFilter = ReviewFilter.AllCards,
        selectedFilterTitle = textProvider.allCardsTitle(),
        cards = emptyList(),
        presentedCard = null,
        preparedNextCard = null,
        answerOptions = emptyList(),
        nextAnswerOptions = emptyList(),
        answerOptionsByCardId = emptyMap(),
        dueCount = 0,
        remainingCount = 0,
        totalCount = 0,
        hasMoreCards = false,
        reviewTagNames = emptyList(),
        nextDueAtMillis = null,
        isLoading = true
    )
}

internal data class ReviewUiUpdate(
    val observed: ObservedReviewSessionState,
    val draft: ReviewDraftState,
    val mediaAssetsById: Map<String, MediaAsset>,
    val state: ReviewUiState,
    val reserve: Map<String, PreparedReviewCardPresentation>
)

internal fun mapToReviewUiState(
    observedSession: ObservedReviewSessionState,
    state: ReviewDraftState,
    progressSummarySnapshot: ProgressSummarySnapshot?,
    progressLeaderboardSnapshot: ProgressLeaderboardSnapshot?,
    mediaAssetsById: Map<String, MediaAsset>,
    filterOptions: ReviewFilterOptions?,
    textProvider: ReviewTextProvider
): ReviewUiUpdate {
    val sessionSnapshot = observedSession.sessionSnapshot
    val queryInputs = observedSession.result.queryInputs
    val unreflectedRatings = queryInputs?.let { inputs ->
        unreflectedReviewRatings(state = state, observedRevision = inputs.ratingRevision)
    }.orEmpty()
    val displayedCurrentCard = state.presentedCard?.takeIf { pin ->
        pin == sessionSnapshot.presentedCard || pin == sessionSnapshot.preparedNextCard || pin in sessionSnapshot.cards
    }
    val optimisticPreparedCurrentCard = state.optimisticPreparedCurrentCard?.let { presentation ->
        refreshPreparedReviewCardPresentationMedia(
            presentation = presentation,
            mediaAssetsById = mediaAssetsById,
            textProvider = textProvider
        )
    }
    val sessionPreparedCurrentCard = if (optimisticPreparedCurrentCard == null) {
        prepareDisplayedSessionCardPresentation(
            displayedCard = displayedCurrentCard,
            answerOptionsByCardId = sessionSnapshot.answerOptionsByCardId,
            mediaAssetsById = mediaAssetsById,
            textProvider = textProvider
        )
    } else {
        null
    }
    val currentPreparedCard = optimisticPreparedCurrentCard ?: sessionPreparedCurrentCard
    val successors = observedSession.reviewSuccessors(state)
    val reserve = successors.associate { card ->
        card.cardId to checkNotNull(prepareDisplayedSessionCardPresentation(
            displayedCard = card,
            answerOptionsByCardId = sessionSnapshot.answerOptionsByCardId,
            mediaAssetsById = mediaAssetsById,
            textProvider = textProvider
        ))
    }
    val preparedNextCard = successors.firstOrNull()?.let { reserve[it.cardId] }
    val remainingCount = observedSession.remainingForPresentation(state)
    val sessionWorkspaceId = observedSession.result.workspaceId
    val isRequestedFilterSessionPending = observedSession.requestedFilter != state.requestedFilter
    val isLoading = sessionSnapshot.isLoading || (currentPreparedCard == null && remainingCount != 0)
    val emptyState = if (!isLoading && currentPreparedCard == null && remainingCount == 0) {
        val allCardsDueCount = observedSession.result.recoveryDueCount.takeIf {
            observedSession.isSettledFilteredEmpty(draft = state)
        } ?: 0
        ReviewEmptyState(
            isWorkspaceEmpty = !observedSession.result.workspaceHasCards,
            nextDueAtMillis = sessionSnapshot.nextDueAtMillis?.takeIf {
                !isRequestedFilterSessionPending && unreflectedRatings.isEmpty()
            },
            allCardsDueCount = allCardsDueCount
        )
    } else {
        null
    }

    // A resolved target outside the old bounded queue is first drawable once the pinned query
    // emits. The request must reach the screen in the same state as the resulting card and side.
    val widgetPresentation = state.widgetPresentation?.takeIf { presentation ->
        presentation.cardId == null ||
            (!sessionSnapshot.isLoading && observedSession.result.workspaceId == presentation.workspaceId &&
                observedSession.requestedFilter == state.requestedFilter &&
                (queryInputs?.presentedCardId == presentation.cardId ||
                    currentPreparedCard?.card?.cardId == presentation.cardId))
    }

    val ui = ReviewUiState(
        isLoading = isLoading,
        widgetPresentation = widgetPresentation,
        sessionWorkspaceId = sessionWorkspaceId,
        requestedFilter = state.requestedFilter,
        isRequestedFilterSessionPending = isRequestedFilterSessionPending,
        selectedFilter = sessionSnapshot.selectedFilter,
        selectedFilterTitle = textProvider.filterTitle(
            selectedFilter = sessionSnapshot.selectedFilter,
            deckTitle = sessionSnapshot.selectedFilterTitle
        ),
        remainingCount = remainingCount ?: 0,
        totalCount = sessionSnapshot.totalCount,
        reviewTimelineCount = observedSession.result.timelineCount,
        reviewedInSessionCount = state.reviewedInSessionCount,
        isAnswerVisible = currentPreparedCard != null && state.revealedCardId == currentPreparedCard.card.cardId,
        currentCardIdForEditing = currentPreparedCard?.card?.cardId,
        preparedCurrentCard = currentPreparedCard,
        preparedNextCard = preparedNextCard,
        availableDeckFilters = filterOptions?.deckFilters ?: emptyList(),
        availableTagFilters = filterOptions?.tagFilters ?: emptyList(),
        areFilterOptionsLoaded = filterOptions != null,
        reviewLeaderboardBadge = progressLeaderboardSnapshot?.toReviewLeaderboardBadgeState()
            ?: createEmptyReviewLeaderboardBadgeState(),
        reviewProgressBadge = progressSummarySnapshot?.toReviewProgressBadgeState()
            ?: createEmptyReviewProgressBadgeState(),
        previewGeneration = state.previewGeneration,
        isPreviewLoading = state.isPreviewLoading,
        previewItems = buildReviewPreviewItems(
            cards = state.previewCards,
            currentCardId = currentPreparedCard?.card?.cardId,
            textProvider = textProvider
        ),
        hasMorePreviewCards = state.hasMorePreviewCards,
        emptyState = emptyState,
        previewErrorMessage = state.previewErrorMessage,
        errorMessage = state.errorMessage,
        isNotificationPermissionPromptVisible = state.isNotificationPermissionPromptVisible,
        isHardAnswerReminderVisible = state.isHardAnswerReminderVisible
    )
    return ReviewUiUpdate(observedSession, state, mediaAssetsById, ui, reserve)
}

internal fun resolveDisplayedCurrentCard(
    sessionCards: List<ReviewCard>,
    presentedCard: ReviewCard?
): ReviewCard? {
    val presentedCardId = presentedCard?.cardId
    return sessionCards.firstOrNull { card ->
        card.cardId == presentedCardId
    } ?: presentedCard ?: sessionCards.firstOrNull()
}

/**
 * The pinned prepared next card while it is still queued, so background refreshes queue newly due cards
 * behind it. A rating pins its choice before the session re-emits, so the draft pin wins over the
 * session's own choice. See docs/fsrs-scheduling-logic.md#non-blocking-review.
 */
internal fun resolveDisplayedNextCard(
    sessionCards: List<ReviewCard>,
    sessionPreparedNextCard: ReviewCard?,
    preparedNextCardId: String?,
    displayedCurrentCard: ReviewCard?
): ReviewCard? {
    fun isSuccessor(card: ReviewCard): Boolean {
        return card.cardId != displayedCurrentCard?.cardId
    }
    val pinnedNextCard = sessionCards.firstOrNull { card ->
        card.cardId == preparedNextCardId
    }
    return pinnedNextCard?.takeIf(::isSuccessor)
        ?: sessionPreparedNextCard?.takeIf(::isSuccessor)
        ?: sessionCards.firstOrNull(::isSuccessor)
}

/** Use the same reconciled pins and bounded candidates on the worker and between rapid taps. */
internal fun ObservedReviewSessionState.reviewSuccessors(draft: ReviewDraftState): List<ReviewCard> {
    val current = draft.presentedCard ?: return emptyList()
    val inputs = result.queryInputs ?: return emptyList()
    val excluded = draft.pendingReviewedCards.mapTo(mutableSetOf(), PendingReviewedCard::cardId)
    val ratings = unreflectedReviewRatings(draft, inputs.ratingRevision)
    fun available(card: ReviewCard): Boolean = card.cardId != current.cardId &&
        card.isAvailableForPresentation(excluded, ratings)

    val candidates = sessionSnapshot.cards.filter(::available)
    val pinned = listOfNotNull(sessionSnapshot.preparedNextCard, sessionSnapshot.presentedCard)
        .firstOrNull { it.cardId == draft.preparedNextCardId && available(it) }
    val next = resolveDisplayedNextCard(candidates, pinned, draft.preparedNextCardId, current) ?: return emptyList()
    return listOf(next) + candidates.filterNot { it.cardId == next.cardId }
}

private fun ReviewCard.isAvailableForPresentation(
    excludedCardIds: Set<String>,
    excludedRatings: Set<PendingReviewedCard>
): Boolean {
    return cardId !in excludedCardIds && (
        excludedRatings.isEmpty() || PendingReviewedCard(cardId = cardId, updatedAtMillis = updatedAtMillis) !in excludedRatings
    )
}

internal fun resolveDisplayedSessionAnswerOptions(
    displayedCard: ReviewCard?,
    answerOptionsByCardId: Map<String, List<ReviewAnswerOption>>
): List<ReviewAnswerOption>? {
    val card = displayedCard ?: return null
    return answerOptionsByCardId[card.cardId]
}

internal fun prepareDisplayedSessionCardPresentation(
    displayedCard: ReviewCard?,
    answerOptionsByCardId: Map<String, List<ReviewAnswerOption>>,
    mediaAssetsById: Map<String, MediaAsset>,
    textProvider: ReviewTextProvider
): PreparedReviewCardPresentation? {
    val card = displayedCard ?: return null
    val answerOptions = requireNotNull(
        resolveDisplayedSessionAnswerOptions(
            displayedCard = card,
            answerOptionsByCardId = answerOptionsByCardId
        )
    ) {
        "Review answer options are missing for displayed card: ${card.cardId}"
    }
    require(answerOptions.isNotEmpty()) {
        "Review answer options are empty for displayed card: ${card.cardId}"
    }

    return prepareReviewCardPresentation(
        card = card,
        answerOptions = answerOptions,
        mediaAssetsById = mediaAssetsById,
        textProvider = textProvider
    )
}
