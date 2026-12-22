package com.flashcardsopensourceapp.feature.review.reaction.drawing

import androidx.compose.ui.graphics.drawscope.DrawScope
import com.flashcardsopensourceapp.feature.review.reaction.ReviewReactionEvent
import com.flashcardsopensourceapp.feature.review.reaction.ReviewReactionMotionMode
import com.flashcardsopensourceapp.feature.review.reaction.ReviewReactionVariant

internal fun DrawScope.drawReviewReaction(
    event: ReviewReactionEvent,
    progress: Float,
    motionMode: ReviewReactionMotionMode
) {
    when (event.variant) {
        ReviewReactionVariant.AGAIN_SNAIL,
        ReviewReactionVariant.AGAIN_HEDGEHOG,
        ReviewReactionVariant.AGAIN_GHOST,
        ReviewReactionVariant.AGAIN_SPROUT,
        ReviewReactionVariant.HARD_DRAGON,
        ReviewReactionVariant.HARD_CRAB,
        ReviewReactionVariant.HARD_MOLE,
        ReviewReactionVariant.HARD_YETI,
        ReviewReactionVariant.GOOD_CAT,
        ReviewReactionVariant.GOOD_FROG,
        ReviewReactionVariant.GOOD_PENGUIN,
        ReviewReactionVariant.GOOD_FOX,
        ReviewReactionVariant.EASY_AXOLOTL,
        ReviewReactionVariant.EASY_JACKALOPE,
        ReviewReactionVariant.EASY_MOTH,
        ReviewReactionVariant.EASY_PHOENIX,
        ReviewReactionVariant.FALLBACK_CROWN_BOUNCE -> drawEasyReviewReaction(
            variant = event.variant,
            progress = progress,
            motionMode = motionMode
        )
    }
}
