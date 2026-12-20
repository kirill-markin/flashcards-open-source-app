package com.flashcardsopensourceapp.feature.review.onboarding

import androidx.compose.foundation.Canvas
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.produceState
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Canvas
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Paint
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.CanvasDrawScope
import androidx.compose.ui.graphics.drawscope.Fill
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import com.flashcardsopensourceapp.core.ui.theme.FlashcardsAppearance
import com.flashcardsopensourceapp.core.ui.theme.LocalFlashcardsAppearance
import com.flashcardsopensourceapp.feature.review.reviewFirstCardAdditionOverlayTag
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlin.math.ceil
import kotlin.math.floor

internal enum class ReviewOnboardingGuide(val overlayTag: String, val outlinePadding: Float) {
    FIRST_REVIEW("review_first_review_onboarding_overlay", 16f),
    FIRST_CARD_ADDITION(reviewFirstCardAdditionOverlayTag, 5f)
}

// Dark lifts the pencil off the dark card with a hard shadow and a light outline; Light needs only a soft shadow.
// `layerAlpha` fades the shadow as one shape, so overlapping marks do not stack it darker.
private data class PencilShadowStyle(
    val left: Float,
    val top: Float,
    val pathAlpha: Float,
    val layerAlpha: Float,
    val drawsContrastOutline: Boolean
)

private val darkPencilShadowStyle = PencilShadowStyle(
    left = 1.5f,
    top = 3.5f,
    pathAlpha = .92f,
    layerAlpha = 1f,
    drawsContrastOutline = true
)
private val lightPencilShadowStyle = PencilShadowStyle(
    left = 0f,
    top = 1f,
    pathAlpha = 1f,
    layerAlpha = .18f,
    drawsContrastOutline = false
)

@Composable
internal fun ReviewOnboardingOverlay(
    guide: ReviewOnboardingGuide,
    target: Rect,
    viewport: Size,
    availableTop: Float,
    animationsEnabled: Boolean,
    modifier: Modifier
) {
    val density = LocalDensity.current
    val direction = LocalLayoutDirection.current
    val accent = MaterialTheme.colorScheme.primary
    val shadowStyle = when (LocalFlashcardsAppearance.current) {
        FlashcardsAppearance.DARK -> darkPencilShadowStyle
        FlashcardsAppearance.LIGHT -> lightPencilShadowStyle
    }
    val scale = density.density
    // Keep x in viewport coordinates for the arrow clamps. Scrolling only moves the frame vertically.
    val bounds = Rect(target.left / scale, 0f, target.right / scale, target.height / scale)
    val clearance = ((target.top - availableTop) / scale).coerceAtMost(guide.outlinePadding + maxArrowClearance)
    val frame by key(guide, bounds, viewport.width, clearance, density, direction, accent, shadowStyle, animationsEnabled) {
        produceState<PencilFrame?>(null) {
            suspend fun render(index: Int): PencilFrame = withContext(Dispatchers.Default) {
                val marks = reviewOnboardingDrawing(guide, bounds, viewport.width / scale, -clearance, index)
                ensureActive()
                renderPencilFrame(marks, density, direction, accent, shadowStyle)
            }

            val first = render(0)
            value = first
            if (animationsEnabled) {
                val second = async { render(1) }
                while (true) {
                    delay(235L)
                    value = if (value === first) second.await() else first
                }
            }
        }
    }
    Canvas(modifier.clearAndSetSemantics { hideFromAccessibility() }.testTag(guide.overlayTag)) {
        frame?.let { drawImage(it.image, topLeft = it.origin + Offset(0f, target.top)) }
    }
}

private data class PencilFrame(val image: ImageBitmap, val origin: Offset)

// Rasterize the thousands of overlapping pencil paths once per frame, keeping only the ink area.
private suspend fun renderPencilFrame(
    marks: List<PencilMark>,
    density: Density,
    direction: LayoutDirection,
    accent: Color,
    shadowStyle: PencilShadowStyle
): PencilFrame {
    val scale = density.density
    val context = currentCoroutineContext()
    val paths = marks.map { it.path.getBounds() }
    val margin = pencilShadowRadius + maxOf(shadowStyle.left, shadowStyle.top) + 1f
    val left = floor((paths.minOf { it.left } - margin) * scale)
    val top = floor((paths.minOf { it.top } - margin) * scale)
    val right = ceil((paths.maxOf { it.right } + margin) * scale)
    val bottom = ceil((paths.maxOf { it.bottom } + margin) * scale)
    val image = ImageBitmap((right - left).toInt(), (bottom - top).toInt())
    val size = Size(image.width.toFloat(), image.height.toFloat())
    CanvasDrawScope().draw(density, direction, Canvas(image), size) {
        withTransform({
            translate(-left, -top)
            scale(scale, scale, pivot = Offset.Zero)
        }) {
            val layer = Rect(left / scale, top / scale, right / scale, bottom / scale)
            drawContext.canvas.saveLayer(layer, Paint().apply { alpha = shadowStyle.layerAlpha })
            translate(left = shadowStyle.left, top = shadowStyle.top) {
                marks.forEach { mark ->
                    context.ensureActive()
                    if (mark.strokeWidth == null) {
                        drawPath(mark.path, Color.Black, alpha = shadowStyle.pathAlpha)
                    }
                    drawPath(
                        mark.path,
                        Color.Black,
                        alpha = shadowStyle.pathAlpha,
                        style = Stroke(
                            width = (mark.strokeWidth ?: 0f) + pencilShadowRadius * 2f,
                            cap = StrokeCap.Round,
                            join = StrokeJoin.Round
                        )
                    )
                }
            }
            drawContext.canvas.restore()
            if (shadowStyle.drawsContrastOutline) {
                marks.forEach { mark ->
                    context.ensureActive()
                    drawPath(
                        mark.path,
                        Color.White,
                        alpha = .72f,
                        style = Stroke(
                            width = (mark.strokeWidth ?: 0f) + pencilContrastRadius * 2f,
                            cap = StrokeCap.Round,
                            join = StrokeJoin.Round
                        )
                    )
                }
            }
            marks.forEach { mark ->
                context.ensureActive()
                val style = mark.strokeWidth?.let { Stroke(width = it) } ?: Fill
                drawPath(mark.path, accent, alpha = mark.opacity, style = style)
            }
        }
    }
    return PencilFrame(image, Offset(left, top))
}
