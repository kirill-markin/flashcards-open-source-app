package com.flashcardsopensourceapp.app.premium

import androidx.compose.foundation.Image
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.colorResource
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextDirection
import androidx.compose.ui.unit.dp
import androidx.core.graphics.ColorUtils
import androidx.core.graphics.toColorInt
import com.flashcardsopensourceapp.app.R
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallEntryPoint
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsStyleEntryPoint
import com.flashcardsopensourceapp.core.ui.theme.FlashcardsAppearance
import com.flashcardsopensourceapp.core.ui.theme.FlashcardsTheme
import com.flashcardsopensourceapp.core.ui.theme.displayedAccentColor
import com.flashcardsopensourceapp.data.local.appicon.AppIcon
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferences
import com.flashcardsopensourceapp.feature.cards.R as CardsR
import com.flashcardsopensourceapp.feature.settings.R as SettingsR
import com.flashcardsopensourceapp.feature.settings.accent.accentTextColorLabel
import com.flashcardsopensourceapp.feature.settings.theme.ThemeChoice
import com.flashcardsopensourceapp.feature.settings.theme.savedThemeChoice
import com.flashcardsopensourceapp.feature.settings.theme.themeChoiceLabel
import java.text.NumberFormat

@Composable
internal fun PremiumOfferHeading(reason: PremiumReason) {
    val title = when {
        reason is PremiumReason.AiLimit || reason == PremiumReason.AiLimitPreview -> R.string.premium_chat_heading
        reason is PremiumReason.Feature -> SettingsR.string.settings_style_preview_keep
        reason.paywallEntryPoint == AnalyticsPaywallEntryPoint.CHAT_RESULT -> R.string.premium_next_lecture_heading
        else -> R.string.premium_notes_heading
    }
    Text(
        text = stringResource(title),
        style = MaterialTheme.typography.headlineSmall,
        modifier = Modifier.testTag("premium_heading").semantics { heading() }
    )
}

@Composable
internal fun PremiumExample(selection: StyleSelection?, preferences: AccountPreferences?) {
    if (selection == null) {
        ExampleCard()
        return
    }
    if (preferences == null) {
        CircularProgressIndicator()
        return
    }
    val changed = selection.changed
    val theme = if (AnalyticsStyleEntryPoint.THEME in changed) selection.theme else savedThemeChoice(preferences)
    val color = if (AnalyticsStyleEntryPoint.ACCENT_COLOR in changed) selection.accentColor else preferences.accentColor
    val textColor = if (AnalyticsStyleEntryPoint.ACCENT_TEXT_COLOR in changed) selection.accentTextColor else preferences.accentTextColor
    val appearance = when (theme) {
        ThemeChoice.DARK -> FlashcardsAppearance.DARK
        ThemeChoice.LIGHT -> FlashcardsAppearance.LIGHT
        ThemeChoice.SYSTEM -> if (isSystemInDarkTheme()) FlashcardsAppearance.DARK else FlashcardsAppearance.LIGHT
    }
    val accent = displayedAccentColor(Color(color.toColorInt()), appearance)
    val overrideArgb = textColor.overrideArgb
    FlashcardsTheme(
        appearance = appearance,
        accentColor = accent,
        accentTextOverrideArgb = overrideArgb
    ) {
        ExampleCard()
    }
    if (overrideArgb != null && ColorUtils.calculateContrast(overrideArgb, accent.toArgb()) < 4.5) {
        Text(stringResource(SettingsR.string.settings_accent_text_warning), color = MaterialTheme.colorScheme.error)
    }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp), modifier = Modifier.testTag("premium_style_selection")) {
        changed.forEach { change ->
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

@Composable
private fun ExampleCard() {
    val numbers = NumberFormat.getIntegerInstance(LocalConfiguration.current.locales[0])
    Card(modifier = Modifier.fillMaxWidth().testTag("premium_example_card")) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(stringResource(CardsR.string.cards_front_title), style = MaterialTheme.typography.labelMedium)
            Text(
                "√(${numbers.format(3)}² + ${numbers.format(4)}²) = ?",
                style = MaterialTheme.typography.titleLarge.copy(textDirection = TextDirection.Ltr)
            )
            Text(stringResource(CardsR.string.cards_back_title), style = MaterialTheme.typography.labelMedium)
            Surface(
                color = MaterialTheme.colorScheme.primary,
                contentColor = MaterialTheme.colorScheme.onPrimary,
                shape = MaterialTheme.shapes.small
            ) {
                Text(numbers.format(5), Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                    style = MaterialTheme.typography.titleMedium)
            }
        }
    }
}
