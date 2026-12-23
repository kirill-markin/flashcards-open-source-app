package com.flashcardsopensourceapp.app.widget

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.ColorFilter
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.GlanceTheme
import androidx.glance.Image
import androidx.glance.ImageProvider
import androidx.glance.LocalContext
import androidx.glance.LocalSize
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.SizeMode
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.components.Scaffold
import androidx.glance.layout.Alignment
import androidx.glance.layout.Column
import androidx.glance.layout.ColumnScope
import androidx.glance.layout.ContentScale
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.size
import androidx.glance.layout.width
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextStyle
import androidx.glance.unit.ColorProvider
import com.flashcardsopensourceapp.app.R

/** The smallest widget that shows the medium layout; anything smaller shows the small one. */
private val streaksWidgetMediumMinSize = DpSize(width = 220.dp, height = 100.dp)
private val streaksWidgetSmallDotsHeight: Dp = 28.dp
private val streaksWidgetMediumDotsHeight: Dp = 36.dp

class StreaksWidget : GlanceAppWidget() {
    /** Exact, so [LocalSize] is the real widget size and the dots bitmap is drawn at it, never upscaled. */
    override val sizeMode: SizeMode = SizeMode.Exact

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        provideStyledWidgetContent(context = context, observe = ::observeWidgetProgressContent) { content ->
            StreaksWidgetBody(content = content, widgetSize = LocalSize.current)
        }
    }
}

class StreaksWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = StreaksWidget()
}

internal fun streaksWidgetSize(widgetSize: DpSize): ReviewWidgetSize {
    val fitsMedium: Boolean = widgetSize.width >= streaksWidgetMediumMinSize.width &&
        widgetSize.height >= streaksWidgetMediumMinSize.height
    return if (fitsMedium) ReviewWidgetSize.MEDIUM else ReviewWidgetSize.SMALL
}

@Composable
private fun StreaksWidgetBody(content: WidgetProgressContent?, widgetSize: DpSize) {
    val context = LocalContext.current
    val size: ReviewWidgetSize = streaksWidgetSize(widgetSize = widgetSize)
    Scaffold(
        backgroundColor = GlanceTheme.colors.surface,
        horizontalPadding = widgetContentPadding,
        modifier = GlanceModifier.clickable(
            onClick = actionStartActivity(
                intent = ReviewWidgetTapContract.makeOpenProgressIntent(
                    context = context,
                    size = size,
                    kind = WidgetKind.STREAKS
                )
            )
        )
    ) {
        Column(modifier = GlanceModifier.fillMaxSize().padding(vertical = widgetContentPadding)) {
            when {
                content == null -> StreaksWidgetOpenApp()
                size == ReviewWidgetSize.MEDIUM -> StreaksWidgetMedium(content = content, widgetSize = widgetSize)
                else -> StreaksWidgetSmall(content = content, widgetSize = widgetSize)
            }
        }
    }
}

@Composable
private fun ColumnScope.StreaksWidgetOpenApp() {
    val context = LocalContext.current
    Text(text = context.getString(R.string.app_name), style = streaksTitleStyle(), maxLines = 2)
    Spacer(modifier = GlanceModifier.height(4.dp))
    Text(
        text = context.getString(R.string.review_widget_open_app_message),
        style = streaksSecondaryStyle(),
        maxLines = 3
    )
}

/** The streak with its freezes, and the last 7 days. */
@Composable
private fun ColumnScope.StreaksWidgetSmall(content: WidgetProgressContent, widgetSize: DpSize) {
    val context = LocalContext.current
    val dayCountText: String = context.getString(R.string.streaks_widget_day_count, content.currentStreakDays)
    Row(modifier = GlanceModifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        StreaksWidgetFlame(content = content, iconSize = 20.dp)
        Spacer(modifier = GlanceModifier.width(4.dp))
        Text(
            text = dayCountText,
            style = TextStyle(
                color = GlanceTheme.colors.primary,
                fontSize = streaksSmallDayCountFontSize(digitCount = dayCountText.length),
                fontWeight = FontWeight.Bold
            ),
            maxLines = 1,
            modifier = GlanceModifier.defaultWeight()
        )
        StreaksWidgetFreezeCredits(content = content)
    }
    Text(text = context.getString(R.string.streaks_widget_day_streak_label), style = streaksSecondaryStyle(), maxLines = 1)
    Spacer(modifier = GlanceModifier.defaultWeight())
    StreaksWidgetDots(content = content, widgetSize = widgetSize, dotsHeight = streaksWidgetSmallDotsHeight)
}

/** The streak with its best and its freezes, and the last 7 days. */
@Composable
private fun ColumnScope.StreaksWidgetMedium(content: WidgetProgressContent, widgetSize: DpSize) {
    val context = LocalContext.current
    Row(modifier = GlanceModifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        StreaksWidgetFlame(content = content, iconSize = 26.dp)
        Spacer(modifier = GlanceModifier.width(4.dp))
        Text(
            text = context.getString(R.string.streaks_widget_day_count, content.currentStreakDays),
            style = TextStyle(color = GlanceTheme.colors.primary, fontSize = 30.sp, fontWeight = FontWeight.Bold),
            maxLines = 1
        )
        Spacer(modifier = GlanceModifier.width(8.dp))
        Column(modifier = GlanceModifier.defaultWeight()) {
            Text(
                text = context.getString(R.string.streaks_widget_day_streak_label),
                style = TextStyle(color = GlanceTheme.colors.onSurface, fontSize = 13.sp, fontWeight = FontWeight.Medium),
                maxLines = 1
            )
            Text(
                text = context.getString(R.string.streaks_widget_best, content.longestStreakDays),
                style = streaksSecondaryStyle(),
                maxLines = 1
            )
        }
        StreaksWidgetFreezeCredits(content = content)
    }
    Spacer(modifier = GlanceModifier.defaultWeight())
    StreaksWidgetDots(content = content, widgetSize = widgetSize, dotsHeight = streaksWidgetMediumDotsHeight)
}

/** The flame is in the accent color once the user has reviewed today, grey while today is open. */
@Composable
private fun StreaksWidgetFlame(content: WidgetProgressContent, iconSize: Dp) {
    val context = LocalContext.current
    val tint: ColorProvider = if (content.todayReviewCount > 0) GlanceTheme.colors.primary else GlanceTheme.colors.onSurfaceVariant
    Image(
        provider = ImageProvider(resId = R.drawable.widget_streak_flame),
        contentDescription = context.resources.getQuantityString(
            R.plurals.review_widget_streak_days,
            content.currentStreakDays,
            content.currentStreakDays
        ),
        colorFilter = ColorFilter.tint(colorProvider = tint),
        modifier = GlanceModifier.size(iconSize)
    )
}

@Composable
private fun StreaksWidgetFreezeCredits(content: WidgetProgressContent) {
    val context = LocalContext.current
    Text(
        text = context.getString(R.string.streaks_widget_freeze_credits, content.availableFreezeCredits),
        style = streaksSecondaryStyle(),
        maxLines = 1
    )
}

/** Drawn at the content width and [dotsHeight], the size it is shown at. */
@Composable
private fun StreaksWidgetDots(content: WidgetProgressContent, widgetSize: DpSize, dotsHeight: Dp) {
    val context = LocalContext.current
    Image(
        provider = ImageProvider(
            bitmap = drawStreakDotsBitmap(
                context = context,
                dots = makeStreakDots(content = content),
                accentArgb = widgetAccentColor().toArgb(),
                checkArgb = GlanceTheme.colors.onPrimary.getColor(context).toArgb(),
                size = DpSize(
                    width = (widgetSize.width - widgetContentPadding * 2).coerceAtLeast(1.dp),
                    height = dotsHeight
                )
            )
        ),
        contentDescription = context.getString(R.string.streaks_widget_days_description),
        contentScale = ContentScale.Fit,
        modifier = GlanceModifier.fillMaxWidth().height(dotsHeight)
    )
}

/** The flame, the count and the freezes share the small widget's content width, 76dp at its narrowest. */
private fun streaksSmallDayCountFontSize(digitCount: Int): TextUnit {
    return when {
        digitCount <= 2 -> 26.sp
        digitCount == 3 -> 21.sp
        else -> 17.sp
    }
}

@Composable
private fun streaksTitleStyle(): TextStyle {
    return TextStyle(color = GlanceTheme.colors.onSurface, fontSize = 18.sp, fontWeight = FontWeight.Bold)
}

@Composable
private fun streaksSecondaryStyle(): TextStyle {
    return TextStyle(color = GlanceTheme.colors.onSurfaceVariant, fontSize = 13.sp)
}
