package com.flashcardsopensourceapp.feature.review.reaction.drawing

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.drawscope.DrawScope
import com.flashcardsopensourceapp.feature.review.reaction.ReviewReactionMotionMode
import com.flashcardsopensourceapp.feature.review.reaction.ReviewReactionVariant
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.min
import kotlin.math.sin

internal fun DrawScope.drawEasyReviewReaction(
    variant: ReviewReactionVariant,
    progress: Float,
    motionMode: ReviewReactionMotionMode
) {
    when (variant) {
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
        ReviewReactionVariant.FALLBACK_CROWN_BOUNCE -> drawEasyCrownBounce(
            progress = progress,
            motionMode = motionMode
        )
    }
}

private fun DrawScope.drawEasyCrownBounce(
    progress: Float,
    motionMode: ReviewReactionMotionMode
) {
    val phase: ReviewReactionPhaseProgress = reviewReactionPhaseProgress(
        progress = progress,
        enterEnd = 0.44f,
        exitStart = 0.82f
    )
    val targetCenter: Offset = Offset(
        x = size.width * reviewReactionCenterX,
        y = size.height * reviewReactionCenterY
    )
    val bounce: Float = if (motionMode == ReviewReactionMotionMode.REDUCED) {
        sin(progress * PI.toFloat())
    } else {
        sin(phase.hold * PI.toFloat() * 3f) * (1f - phase.hold)
    }
    val center: Offset = targetCenter
    val scaleMultiplier: Float = if (motionMode == ReviewReactionMotionMode.REDUCED) {
        1f
    } else {
        reviewReactionPopScale(
            progress = progress,
            enterEnd = 0.44f,
            exitStart = 0.82f,
            baseScale = 0.76f,
            peakScale = 1.16f,
            settledScale = 1.00f
        )
    }
    val scale: Float = min(size.width, size.height) / 360f * scaleMultiplier
    val rotationDegrees: Float = if (motionMode == ReviewReactionMotionMode.REDUCED) {
        -3f
    } else {
        -14f + reviewReactionEaseOutBack(progress = phase.enter, overshoot = 1.20f) * 18f + bounce * 4f
    }
    drawCrown(center = center, scale = scale, rotationDegrees = rotationDegrees)
    drawSparkle(
        center = Offset(x = center.x + 76f * scale + phase.hold * 16f, y = center.y - 48f * scale - abs(bounce) * 10f),
        radius = 14f * scale * (0.80f + sin(progress * PI.toFloat() * 5f) * 0.18f + phase.enter * 0.20f),
        color = reviewReactionYellowColor
    )
}
