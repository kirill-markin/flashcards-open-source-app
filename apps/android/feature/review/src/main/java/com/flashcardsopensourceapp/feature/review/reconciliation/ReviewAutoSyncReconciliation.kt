package com.flashcardsopensourceapp.feature.review

import com.flashcardsopensourceapp.data.local.model.review.ReviewCard
import com.flashcardsopensourceapp.data.local.model.review.ReviewSessionSnapshot

internal data class VisibleAutoSyncChangeSignature(
    val lastActionId: String?,
    val card: ReviewCard?
)

internal fun shouldShowReviewUpdatedOnAnotherDeviceMessage(
    before: VisibleAutoSyncChangeSignature,
    after: VisibleAutoSyncChangeSignature,
    lastReported: VisibleAutoSyncChangeSignature?
): Boolean = before.lastActionId == after.lastActionId && before.card != after.card && after != lastReported

/** Only a bounded Room result for the current pins can replace either slot, including after sync. */
internal fun ReviewDraftState.reconcileReviewPins(snapshot: ReviewSessionSnapshot): ReviewDraftState {
    val shown = snapshot.presentedCard
    val nextId = snapshot.preparedNextCard?.cardId
    if (shown == presentedCard && nextId == preparedNextCardId && optimisticPreparedCurrentCard == null) return this
    return copy(
        presentedCard = shown,
        preparedNextCardId = nextId,
        widgetPresentation = widgetPresentation?.let {
            if (it.cardId == shown?.cardId) it else it.copy(cardId = null, needsAnswerPosition = false)
        },
        revealedCardId = revealedCardId?.takeIf { it == shown?.cardId },
        optimisticPreparedCurrentCard = null
    )
}
