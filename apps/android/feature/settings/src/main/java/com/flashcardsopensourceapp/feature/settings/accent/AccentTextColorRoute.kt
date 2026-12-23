package com.flashcardsopensourceapp.feature.settings.accent

import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material3.Card
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.core.graphics.ColorUtils
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsStyleEntryPoint
import com.flashcardsopensourceapp.data.local.model.sync.AccentTextColor
import com.flashcardsopensourceapp.feature.settings.LocalSettingsStyles
import com.flashcardsopensourceapp.feature.settings.R
import com.flashcardsopensourceapp.feature.settings.SettingsScreenScaffold
import com.flashcardsopensourceapp.feature.settings.StyleLabel
import com.flashcardsopensourceapp.feature.settings.optionMarker
import com.flashcardsopensourceapp.feature.settings.settingsScreenCardSpacing
import com.flashcardsopensourceapp.feature.settings.settingsScreenContentPadding
import com.flashcardsopensourceapp.feature.settings.stylePreviewItem

@StringRes
fun accentTextColorLabel(color: AccentTextColor): Int = when (color) {
    AccentTextColor.AUTOMATIC -> R.string.settings_accent_text_automatic
    AccentTextColor.BLACK -> R.string.settings_accent_text_black
    AccentTextColor.WHITE -> R.string.settings_accent_text_white
}

@Composable
internal fun AccentTextSample(sample: String) {
    val colors = MaterialTheme.colorScheme
    Column(verticalArrangement = Arrangement.spacedBy(settingsScreenCardSpacing)) {
        Surface(
            color = colors.primary,
            contentColor = colors.onPrimary,
            shape = MaterialTheme.shapes.extraLarge,
            modifier = Modifier.fillMaxWidth().testTag("settings.accentTextColor.sample")
        ) {
            Row(
                modifier = Modifier.padding(16.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Icon(Icons.Outlined.Visibility, contentDescription = null)
                Text(sample, style = MaterialTheme.typography.titleMediumEmphasized)
            }
        }
        if (ColorUtils.calculateContrast(colors.onPrimary.toArgb(), colors.primary.toArgb()) < 4.5) {
            Text(
                stringResource(R.string.settings_accent_text_warning),
                modifier = Modifier.testTag("settings.accentTextColor.warning"),
                color = colors.error
            )
        }
    }
}

@Composable
fun AccentTextColorRoute(
    uiState: AccentColorUiState<AccentTextColor>,
    effectiveColor: AccentTextColor,
    sample: String,
    onSelectColor: (AccentTextColor) -> Unit,
    onBack: () -> Unit
) {
    val styles = LocalSettingsStyles.current
    val field = AnalyticsStyleEntryPoint.ACCENT_TEXT_COLOR
    val colors = MaterialTheme.colorScheme
    SettingsScreenScaffold(
        title = stringResource(R.string.settings_accent_text_title),
        onBack = onBack,
        isBackEnabled = true
    ) { innerPadding ->
        LazyColumn(
            contentPadding = settingsScreenContentPadding(innerPadding = innerPadding),
            verticalArrangement = Arrangement.spacedBy(settingsScreenCardSpacing),
            modifier = Modifier.fillMaxSize().selectableGroup().testTag("settings.accentTextColor.screen")
        ) {
            item { AccentTextSample(sample) }
            uiState.errorMessage?.let { message ->
                item { Text(message, color = colors.error) }
            }
            if (uiState.isSaving) {
                item { LinearProgressIndicator(modifier = Modifier.fillMaxWidth()) }
            }
            items(AccentTextColor.entries, key = { it.wireValue }) { color ->
                val selected = effectiveColor == color
                Card(
                    modifier = Modifier.fillMaxWidth()
                        .testTag("settings.accentTextColor." + color.wireValue)
                        .selectable(
                            selected = selected,
                            enabled = uiState.canManagePreferences,
                            role = Role.RadioButton,
                            onClick = { onSelectColor(color) }
                        )
                ) {
                    ListItem(
                        content = {
                            StyleLabel(
                                title = stringResource(accentTextColorLabel(color)),
                                marker = styles.optionMarker(
                                    field, isDefault = color == AccentTextColor.AUTOMATIC, selected = selected
                                )
                            )
                        },
                        trailingContent = {
                            RadioButton(selected = selected, onClick = null, enabled = uiState.canManagePreferences)
                        }
                    )
                }
            }
            stylePreviewItem(styles, field)
        }
    }
}
