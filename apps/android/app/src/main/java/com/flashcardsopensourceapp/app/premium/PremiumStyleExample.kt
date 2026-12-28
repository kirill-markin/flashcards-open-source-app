package com.flashcardsopensourceapp.app.premium

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.core.graphics.ColorUtils
import androidx.core.graphics.toColorInt
import com.flashcardsopensourceapp.app.R
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsStyleEntryPoint
import com.flashcardsopensourceapp.core.ui.theme.FlashcardsAppearance
import com.flashcardsopensourceapp.core.ui.theme.FlashcardsTheme
import com.flashcardsopensourceapp.core.ui.theme.displayedAccentColor
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferences
import com.flashcardsopensourceapp.feature.cards.R as CardsR
import com.flashcardsopensourceapp.feature.review.R as ReviewR
import com.flashcardsopensourceapp.feature.settings.R as SettingsR
import com.flashcardsopensourceapp.feature.settings.accent.AccentPreset
import com.flashcardsopensourceapp.feature.settings.accent.accentPresets
import com.flashcardsopensourceapp.feature.settings.theme.ThemeChoice
import com.flashcardsopensourceapp.feature.settings.theme.savedThemeChoice

@Composable
internal fun PremiumExample(selection: StyleSelection?, preferences: AccountPreferences?) {
    if (preferences == null) {
        CircularProgressIndicator()
        return
    }
    val changed = selection?.changed.orEmpty()
    val theme = selection?.theme?.takeIf { AnalyticsStyleEntryPoint.THEME in changed } ?: savedThemeChoice(preferences)
    val color = selection?.accentColor?.takeIf { AnalyticsStyleEntryPoint.ACCENT_COLOR in changed } ?: preferences.accentColor
    val textColor = selection?.accentTextColor?.takeIf { AnalyticsStyleEntryPoint.ACCENT_TEXT_COLOR in changed }
        ?: preferences.accentTextColor
    val appearance = when (theme) {
        ThemeChoice.DARK -> FlashcardsAppearance.DARK
        ThemeChoice.LIGHT -> FlashcardsAppearance.LIGHT
        ThemeChoice.SYSTEM -> if (isSystemInDarkTheme()) FlashcardsAppearance.DARK else FlashcardsAppearance.LIGHT
    }
    var sample by remember(color) { mutableStateOf(color) }
    val accent = displayedAccentColor(Color(sample.toColorInt()), appearance)
    val overrideArgb = textColor.overrideArgb
    val outline = MaterialTheme.colorScheme.onSurface
    FlashcardsTheme(appearance = appearance, accentColor = accent, accentTextOverrideArgb = overrideArgb) {
        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
            ExampleCard()
            val choices = if (accentPresets.any { it.color == color }) accentPresets
                else listOf(AccentPreset(color, SettingsR.string.settings_accent_custom)) + accentPresets
            FlowRow(modifier = Modifier.fillMaxWidth().selectableGroup(), horizontalArrangement = Arrangement.Center) {
                choices.forEach { preset ->
                    val label = stringResource(preset.label)
                    val selected = sample == preset.color
                    val fill = displayedAccentColor(Color(preset.color.toColorInt()), appearance)
                    Box(
                        modifier = Modifier.size(48.dp).testTag("premium_sample_" + preset.color.drop(1))
                            .semantics { contentDescription = label }
                            .selectable(selected, role = Role.RadioButton, onClick = { sample = preset.color })
                            .padding(5.dp)
                            .then(if (selected) Modifier.border(2.dp, outline, CircleShape) else Modifier)
                            .padding(5.dp).border(1.dp, outline.copy(alpha = 0.25f), CircleShape).background(fill, CircleShape)
                    )
                }
            }
        }
    }
    Text(
        stringResource(R.string.premium_preview_only), textAlign = TextAlign.Center,
        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant
    )
    if (overrideArgb != null && ColorUtils.calculateContrast(overrideArgb, accent.toArgb()) < 4.5) {
        Text(stringResource(SettingsR.string.settings_accent_text_warning), color = MaterialTheme.colorScheme.error)
    }
}

@Composable
private fun ExampleCard() {
    var answer by remember { mutableStateOf(false) }
    Surface(
        modifier = Modifier.fillMaxWidth().testTag("premium_example_card"),
        color = MaterialTheme.colorScheme.surface,
        shape = MaterialTheme.shapes.large,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        shadowElevation = 2.dp
    ) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(
                stringResource(if (answer) CardsR.string.cards_back_title else CardsR.string.cards_front_title),
                style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Text(
                stringResource(if (answer) R.string.premium_demo_answer else R.string.premium_demo_question),
                style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold
            )
            Button(
                onClick = { answer = !answer },
                modifier = Modifier.fillMaxWidth().testTag("premium_flip_sample"),
                shape = MaterialTheme.shapes.medium
            ) {
                Text(stringResource(if (answer) R.string.premium_show_question else ReviewR.string.review_show_answer))
            }
        }
    }
}
