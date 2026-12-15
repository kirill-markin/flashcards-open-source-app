package com.flashcardsopensourceapp.feature.review

import com.flashcardsopensourceapp.data.local.model.media.MediaAsset
import com.flashcardsopensourceapp.data.local.model.review.PracticePresentation
import com.flashcardsopensourceapp.data.local.model.review.PracticeTiming
import com.flashcardsopensourceapp.data.local.model.review.PracticeWindow
import com.flashcardsopensourceapp.data.local.model.review.ReviewAnswerOption
import com.flashcardsopensourceapp.data.local.model.review.ReviewCard
import com.flashcardsopensourceapp.data.local.model.review.ReviewCardQueueStatus
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.model.review.resolveReviewIntervalDescription
import com.flashcardsopensourceapp.data.local.model.sync.ReviewDelay
import com.flashcardsopensourceapp.data.local.model.sync.ReviewTimingPreferences

internal fun ReviewTimingPreferences.practiceTiming(): PracticeTiming = PracticeTiming(
    againSeconds = seconds(ReviewDelay.PRACTICE_AGAIN),
    hardSeconds = seconds(ReviewDelay.PRACTICE_HARD),
    goodSeconds = seconds(ReviewDelay.PRACTICE_GOOD),
    easySeconds = seconds(ReviewDelay.PRACTICE_EASY),
    laterSeconds = seconds(ReviewDelay.PRACTICE_LATER)
)

internal data class PreparedPracticeWindow(
    val window: PracticeWindow,
    val timing: PracticeTiming,
    val mediaAssetsById: Map<String, MediaAsset>,
    val ready: Map<String, PreparedReviewCardPresentation>
) {
    val current: PreparedReviewCardPresentation? get() = prepared(window.current)
    val next: PreparedReviewCardPresentation? get() = prepared(window.prepared)
    val isComplete: Boolean get() = ready.size == window.warmCards.size &&
        window.warmCards.all { (id, card) -> ready[id]?.card == card }

    private fun prepared(presentation: PracticePresentation?): PreparedReviewCardPresentation? =
        presentation?.card?.let { card -> ready[card.cardId]?.takeIf { it.card == card } }

    // Rendered faces can be shared across turns. Reveal and input belong to the new presentation.
    fun promote(successor: PracticeWindow): PreparedPracticeWindow = copy(
        window = successor,
        ready = if (window.warmCards === successor.warmCards) ready else ready.filter { (id, presentation) ->
            presentation.card == successor.warmCards[id]
        }
    )
}

internal fun PreparedPracticeWindow.prepareMissingCards(textProvider: ReviewTextProvider): PreparedPracticeWindow {
    val options = ReviewRating.entries.map { rating ->
        ReviewAnswerOption(
            rating = rating,
            intervalDescription = resolveReviewIntervalDescription(
                nowMillis = 0L,
                dueAtMillis = timing.delaySeconds(rating) * 1_000L
            )
        )
    }
    return copy(ready = window.warmCards.mapValues { (id, card) ->
        ready[id]?.takeIf { it.card == card }
            ?: prepareReviewCardPresentation(card, options, mediaAssetsById, textProvider)
    })
}

fun prepareReviewCardPresentation(
    card: ReviewCard,
    answerOptions: List<ReviewAnswerOption>,
    mediaAssetsById: Map<String, MediaAsset>,
    textProvider: ReviewTextProvider
): PreparedReviewCardPresentation {
    val normalizedBackText: String = if (card.backText.trim().isEmpty()) {
        textProvider.emptyBackTextPlaceholder()
    } else {
        card.backText
    }
    val preparedFrontContent: PreparedReviewContent = prepareReviewContent(
        text = card.frontText,
        mediaAssetsById = mediaAssetsById
    )
    val preparedBackContent: PreparedReviewContent = prepareReviewContent(
        text = normalizedBackText,
        mediaAssetsById = mediaAssetsById
    )

    return PreparedReviewCardPresentation(
        card = card,
        tagsLabel = textProvider.tagsLabel(tags = card.tags),
        frontContent = preparedFrontContent.renderedContent,
        backContent = preparedBackContent.renderedContent,
        frontSpeakableText = preparedFrontContent.speakableText,
        backSpeakableText = if (card.backText.trim().isEmpty()) {
            ""
        } else {
            preparedBackContent.speakableText
        },
        answerOptions = answerOptions.map { option ->
            PreparedReviewAnswerOption(
                rating = option.rating,
                intervalDescription = textProvider.intervalDescription(
                    intervalDescription = option.intervalDescription
                )
            )
        }
    )
}

fun refreshPreparedReviewCardPresentationMedia(
    presentation: PreparedReviewCardPresentation,
    mediaAssetsById: Map<String, MediaAsset>,
    textProvider: ReviewTextProvider
): PreparedReviewCardPresentation {
    val card: ReviewCard = presentation.card
    val normalizedBackText: String = if (card.backText.trim().isEmpty()) {
        textProvider.emptyBackTextPlaceholder()
    } else {
        card.backText
    }
    val preparedFrontContent: PreparedReviewContent = prepareReviewContent(
        text = card.frontText,
        mediaAssetsById = mediaAssetsById
    )
    val preparedBackContent: PreparedReviewContent = prepareReviewContent(
        text = normalizedBackText,
        mediaAssetsById = mediaAssetsById
    )

    return presentation.copy(
        tagsLabel = textProvider.tagsLabel(tags = card.tags),
        frontContent = preparedFrontContent.renderedContent,
        backContent = preparedBackContent.renderedContent,
        frontSpeakableText = preparedFrontContent.speakableText,
        backSpeakableText = if (card.backText.trim().isEmpty()) {
            ""
        } else {
            preparedBackContent.speakableText
        }
    )
}

fun prepareReviewPreviewCardPresentation(
    card: ReviewCard,
    textProvider: ReviewTextProvider
): PreparedReviewPreviewCardPresentation {
    return PreparedReviewPreviewCardPresentation(
        card = card,
        tagsLabel = textProvider.tagsLabel(tags = card.tags),
        dueLabel = textProvider.dueLabel(dueAtMillis = card.dueAtMillis),
        backText = card.backText
    )
}

fun buildReviewPreviewItems(
    cards: List<ReviewCard>,
    currentCardId: String?,
    textProvider: ReviewTextProvider
): List<ReviewPreviewListItem> {
    val visibleCards: List<ReviewCard> = cards.filter { card ->
        card.queueStatus != ReviewCardQueueStatus.RATED
    }
    val firstFutureCardId: String? = visibleCards.firstOrNull { card ->
        card.queueStatus == ReviewCardQueueStatus.FUTURE
    }?.cardId

    return buildList {
        visibleCards.forEach { card ->
            if (card.cardId == firstFutureCardId) {
                add(
                    ReviewPreviewListItem.SectionHeader(
                        itemId = "section-future",
                        title = textProvider.laterSectionTitle()
                    )
                )
            }

            add(
                ReviewPreviewListItem.CardEntry(
                    presentation = prepareReviewPreviewCardPresentation(
                        card = card,
                        textProvider = textProvider
                    ),
                    isCurrent = currentCardId == card.cardId
                )
            )
        }
    }
}
