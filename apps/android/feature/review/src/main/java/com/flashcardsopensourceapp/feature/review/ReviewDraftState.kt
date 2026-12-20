package com.flashcardsopensourceapp.feature.review

import com.flashcardsopensourceapp.data.local.model.cards.normalizeTagKey
import com.flashcardsopensourceapp.data.local.model.review.PendingReviewedCard
import com.flashcardsopensourceapp.data.local.model.review.ReviewCard
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.data.local.model.review.ReviewSessionQueryInputs
import com.flashcardsopensourceapp.data.local.model.review.ReviewSessionQueryResult
import com.flashcardsopensourceapp.data.local.model.review.ReviewSessionSnapshot
import com.flashcardsopensourceapp.data.local.model.review.StudyRestore

internal data class ReviewDraftState(
    val requestedFilter: ReviewFilter,
    val restored: StudyRestore?,
    val presentedCard: ReviewCard?,
    /** The prepared next card, pinned across background refreshes; see docs/fsrs-scheduling-logic.md#non-blocking-review. */
    val preparedNextCardId: String?,
    val revealedCardId: String?,
    val widgetPresentation: ReviewWidgetPresentation?,
    val reviewedInSessionCount: Int,
    val pendingReviewedCards: Set<PendingReviewedCard>,
    val ratingRevision: Long,
    val committedCountRatings: Map<PendingReviewedCard, Long>,
    val optimisticPreparedCurrentCard: PreparedReviewCardPresentation?,
    val previewGeneration: Long,
    val previewCards: List<ReviewCard>,
    val nextPreviewOffset: Int,
    val hasMorePreviewCards: Boolean,
    val isPreviewLoading: Boolean,
    val previewErrorMessage: String,
    val errorMessage: String,
    val isNotificationPermissionPromptVisible: Boolean,
    val isHardAnswerReminderVisible: Boolean
)

internal data class ReviewSubmissionSessionContext(
    val requestedFilter: ReviewFilter,
    val observedRequestedFilter: ReviewFilter,
    val selectedFilter: ReviewFilter,
    val sessionGeneration: Long,
    val filterGeneration: Long
)

internal enum class OwnedReviewSubmissionObservationState {
    LOCAL_WRITE_PENDING,
    COMMIT_PENDING_OBSERVATION
}

internal data class OwnedReviewSubmission(
    val pendingReviewedCard: PendingReviewedCard,
    val reviewedCard: ReviewCard,
    val presentedCard: ReviewCard?,
    val observationState: OwnedReviewSubmissionObservationState
)

internal data class OwnedReviewSessionObservationSuppression(
    val consumedPendingReviewedCards: Set<PendingReviewedCard>
)

internal data class FailedReviewSubmissionRollbackLookup(
    val currentContext: ReviewSubmissionSessionContext,
    val rollbackCard: ReviewCard?
)

internal enum class ReviewQueueReadiness { PENDING, PROVISIONAL, READY }

internal data class ObservedReviewSessionState(
    val requestedFilter: ReviewFilter,
    val result: ReviewSessionQueryResult,
    val readiness: ReviewQueueReadiness
) {
    val sessionSnapshot: ReviewSessionSnapshot get() = result.snapshot
}

internal fun ReviewSessionQueryInputs.matchesPresentation(state: ReviewDraftState): Boolean {
    return pendingReviewedCards == state.pendingReviewedCards &&
        ratingRevision == state.ratingRevision &&
        presentedCardId == state.presentedCard?.cardId &&
        preparedNextCardId == state.preparedNextCardId
}

internal fun unreflectedReviewRatings(
    state: ReviewDraftState,
    observedRevision: Long
): Set<PendingReviewedCard> {
    val unobservedCommits = state.committedCountRatings.filterValues { revision -> revision > observedRevision }
    return state.pendingReviewedCards + unobservedCommits.keys
}

internal fun displayedReviewRemainingCount(
    observed: ObservedReviewSessionState,
    draft: ReviewDraftState
): Int? {
    if (observed.readiness == ReviewQueueReadiness.PENDING) return null
    val queryInputs = observed.result.queryInputs ?: return observed.sessionSnapshot.remainingCount
    val unreflectedRatings = unreflectedReviewRatings(state = draft, observedRevision = queryInputs.ratingRevision)
    return observed.sessionSnapshot.dueCount - unreflectedRatings.count(observed.result.countedCardVersions::contains)
}

internal fun ObservedReviewSessionState.isSettledFilteredEmpty(draft: ReviewDraftState): Boolean {
    val inputs = result.queryInputs ?: return false
    return readiness == ReviewQueueReadiness.READY && !sessionSnapshot.isLoading &&
        requestedFilter == draft.requestedFilter &&
        sessionSnapshot.selectedFilter != ReviewFilter.AllCards &&
        sessionSnapshot.dueCount == 0 &&
        unreflectedReviewRatings(state = draft, observedRevision = inputs.ratingRevision).isEmpty()
}

internal data class ObservedReviewSessionSignature(
    val requestedFilter: ReviewFilter,
    val selectedFilter: ReviewFilter,
    val selectedFilterTitle: String,
    val reviewCards: List<ReviewCard>,
    val presentedCard: ReviewCard?,
    val dueCount: Int,
    val remainingCount: Int,
    val totalCount: Int,
    val hasMoreCards: Boolean
)

internal fun makeWorkspaceScopedDraftState(reviewFilter: ReviewFilter): ReviewDraftState {
    return ReviewDraftState(
        requestedFilter = reviewFilter,
        restored = null,
        presentedCard = null,
        preparedNextCardId = null,
        revealedCardId = null,
        widgetPresentation = null,
        reviewedInSessionCount = 0,
        pendingReviewedCards = emptySet(),
        ratingRevision = 0L,
        committedCountRatings = emptyMap(),
        optimisticPreparedCurrentCard = null,
        previewGeneration = 0L,
        previewCards = emptyList(),
        nextPreviewOffset = 0,
        hasMorePreviewCards = true,
        isPreviewLoading = false,
        previewErrorMessage = "",
        errorMessage = "",
        isNotificationPermissionPromptVisible = false,
        isHardAnswerReminderVisible = false
    )
}

internal fun applyReviewFilterChange(
    state: ReviewDraftState,
    reviewFilter: ReviewFilter
): ReviewDraftState {
    return state.copy(
        requestedFilter = reviewFilter,
        restored = null,
        presentedCard = null,
        preparedNextCardId = null,
        revealedCardId = null,
        widgetPresentation = state.widgetPresentation?.copy(cardId = null),
        optimisticPreparedCurrentCard = null,
        previewCards = emptyList(),
        nextPreviewOffset = 0,
        hasMorePreviewCards = true,
        isPreviewLoading = false,
        previewErrorMessage = "",
        errorMessage = "",
        isNotificationPermissionPromptVisible = false,
        isHardAnswerReminderVisible = false
    )
}

/** A new session in the same scope that shows [card] first. */
internal fun applyReviewSessionStartOnCard(
    state: ReviewDraftState,
    card: ReviewCard
): ReviewDraftState {
    return applyReviewFilterChange(
        state = state,
        reviewFilter = state.requestedFilter
    ).copy(presentedCard = card)
}

internal fun applyResolvedReviewFilter(
    state: ReviewDraftState,
    reviewFilter: ReviewFilter
): ReviewDraftState {
    return state.copy(
        requestedFilter = reviewFilter,
        restored = null,
        presentedCard = null,
        preparedNextCardId = null,
        revealedCardId = null,
        widgetPresentation = state.widgetPresentation?.copy(cardId = null),
        optimisticPreparedCurrentCard = null,
        previewCards = emptyList(),
        nextPreviewOffset = 0,
        hasMorePreviewCards = true,
        isPreviewLoading = false,
        previewErrorMessage = "",
        errorMessage = "",
        isNotificationPermissionPromptVisible = false,
        isHardAnswerReminderVisible = false
    )
}

internal fun reviewFilterResolutionToApply(
    requestedFilter: ReviewFilter,
    resolvedFilter: ReviewFilter,
    availableTagNames: List<String>
): ReviewFilter? {
    if (requestedFilter == resolvedFilter) {
        return null
    }
    if (requestedFilter is ReviewFilter.Tags) {
        val availableTagKeys: Set<String> = availableTagNames.map { tagName ->
            normalizeTagKey(tag = tagName)
        }.toSet()
        val hasMissingRequestedTag: Boolean = requestedFilter.tags.any { tagName ->
            availableTagKeys.contains(normalizeTagKey(tag = tagName)).not()
        }
        if (hasMissingRequestedTag) {
            return null
        }
    }

    return resolvedFilter
}

internal fun nextReviewFilterGenerationAfterSelection(
    requestedFilter: ReviewFilter,
    selectedFilter: ReviewFilter,
    currentFilterGeneration: Long
): Long {
    if (requestedFilter == selectedFilter) {
        return currentFilterGeneration
    }

    return currentFilterGeneration + 1L
}

internal fun makeObservedReviewSessionSignature(
    observedState: ObservedReviewSessionState
): ObservedReviewSessionSignature {
    val sessionSnapshot = observedState.sessionSnapshot
    return ObservedReviewSessionSignature(
        requestedFilter = observedState.requestedFilter,
        selectedFilter = sessionSnapshot.selectedFilter,
        selectedFilterTitle = sessionSnapshot.selectedFilterTitle,
        reviewCards = sessionSnapshot.cards,
        presentedCard = sessionSnapshot.presentedCard,
        dueCount = sessionSnapshot.dueCount,
        remainingCount = sessionSnapshot.remainingCount,
        totalCount = sessionSnapshot.totalCount,
        hasMoreCards = sessionSnapshot.hasMoreCards
    )
}
