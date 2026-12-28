package com.flashcardsopensourceapp.app.premium

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.colorResource
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.core.graphics.ColorUtils
import com.flashcardsopensourceapp.app.R
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallEntryPoint
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsStyleEntryPoint
import com.flashcardsopensourceapp.core.ui.theme.FlashcardsOrange
import com.flashcardsopensourceapp.data.local.appicon.AppIcon
import com.flashcardsopensourceapp.data.local.cloud.remote.billing.GooglePlayProduct
import com.flashcardsopensourceapp.feature.ai.R as AiR
import com.flashcardsopensourceapp.feature.settings.R as SettingsR
import com.flashcardsopensourceapp.feature.settings.accent.accentTextColorLabel
import com.flashcardsopensourceapp.feature.settings.theme.themeChoiceLabel

@Composable
internal fun offerAccent(): Color {
    val colors = MaterialTheme.colorScheme
    val surface = colors.surface.toArgb()
    val accent = colors.primary.toArgb()
    if (ColorUtils.calculateContrast(accent, surface) >= 4.5) return colors.primary
    val shaded = ColorUtils.blendARGB(accent, colors.onSurface.toArgb(), 0.35f)
    return if (ColorUtils.calculateContrast(shaded, surface) >= 4.5) Color(shaded) else colors.onSurface
}

@Composable
internal fun PremiumOfferIntro(reason: PremiumReason, products: List<GooglePlayProduct>, usage: PremiumUsage) {
    val limit = reason.paywallEntryPoint == AnalyticsPaywallEntryPoint.AI_LIMIT
    Column(
        modifier = Modifier.fillMaxWidth(),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(6.dp)
    ) {
        if (!limit) {
            Image(
                painterResource(R.drawable.premium_cards), contentDescription = null,
                modifier = Modifier.fillMaxWidth().height(150.dp).testTag("premium_example_card")
                    .background(Brush.radialGradient(listOf(FlashcardsOrange.copy(alpha = 0.14f), Color.Transparent)))
            )
        }
        OfferHeading(stringResource(when (reason.paywallEntryPoint) {
            AnalyticsPaywallEntryPoint.AI_LIMIT -> R.string.premium_chat_heading
            AnalyticsPaywallEntryPoint.CHAT_RESULT -> R.string.premium_next_lecture_heading
            else -> R.string.premium_notes_heading
        }))
        if (GooglePlayProduct.PREMIUM in products) {
            if (usage.status == null) {
                PremiumUsageLoading(usage)
            } else {
                val count = usage.status.premiumAiMonthlyMessages
                val allowance = if (count != null) pluralStringResource(AiR.plurals.ai_premium_monthly_messages, count, count)
                    else stringResource(R.string.premium_ai_unlimited)
                val benefit = if (GooglePlayProduct.STYLES in products) {
                    allowance + "\n" + stringResource(R.string.premium_styles_included)
                } else allowance
                Text(
                    benefit, textAlign = TextAlign.Center, style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.testTag("premium_ai_allowance")
                )
            }
        }
    }
}

@Composable
internal fun OfferHeading(title: String) {
    Text(
        title, textAlign = TextAlign.Center,
        style = MaterialTheme.typography.headlineMedium.copy(fontWeight = FontWeight.Bold, lineBreak = LineBreak.Heading),
        modifier = Modifier.fillMaxWidth().testTag("premium_heading").semantics { heading() }
    )
}

@Composable
internal fun StyleSummary(selection: StyleSelection) {
    Column(
        verticalArrangement = Arrangement.spacedBy(4.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        modifier = Modifier.fillMaxWidth().testTag("premium_style_selection")
    ) {
        selection.changed.forEach { change ->
            when (change) {
                AnalyticsStyleEntryPoint.THEME -> StyleValue(
                    stringResource(SettingsR.string.settings_theme_title), stringResource(themeChoiceLabel(selection.theme))
                )
                AnalyticsStyleEntryPoint.ACCENT_COLOR -> Text(
                    stringResource(SettingsR.string.settings_accent_selected, selection.accentColor)
                )
                AnalyticsStyleEntryPoint.ACCENT_TEXT_COLOR -> StyleValue(
                    stringResource(SettingsR.string.settings_accent_text_title),
                    stringResource(accentTextColorLabel(selection.accentTextColor))
                )
                AnalyticsStyleEntryPoint.REVIEW_ANIMATIONS -> StyleValue(
                    stringResource(SettingsR.string.settings_review_animations_title), stringResource(SettingsR.string.settings_off)
                )
                AnalyticsStyleEntryPoint.AI_CHAT_SUGGESTIONS -> StyleValue(
                    stringResource(SettingsR.string.settings_ai_chat_suggestions_title), stringResource(SettingsR.string.settings_off)
                )
                AnalyticsStyleEntryPoint.APP_ICON -> Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Surface(color = colorResource(R.color.launcher_light_background), shape = MaterialTheme.shapes.small) {
                        Image(painterResource(R.drawable.ic_launcher_light_foreground), null, Modifier.size(40.dp))
                    }
                    StyleValue(stringResource(SettingsR.string.settings_app_icon_title), stringResource(when (selection.appIcon) {
                        AppIcon.LIGHT -> SettingsR.string.settings_app_icon_light
                        AppIcon.DEFAULT -> SettingsR.string.settings_app_icon_default
                    }))
                }
            }
        }
    }
}

@Composable
private fun StyleValue(label: String, value: String) {
    Text("$label · $value", style = MaterialTheme.typography.bodyMedium)
}
