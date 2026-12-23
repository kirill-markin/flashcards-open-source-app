package com.flashcardsopensourceapp.feature.settings.accent

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Slider
import androidx.compose.material3.rememberSliderState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.core.graphics.toColorInt
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsStyleEntryPoint
import com.flashcardsopensourceapp.core.ui.theme.LocalFlashcardsAppearance
import com.flashcardsopensourceapp.core.ui.theme.displayedAccentColor
import com.flashcardsopensourceapp.data.local.model.sync.defaultAccentColor
import com.flashcardsopensourceapp.feature.settings.LocalSettingsStyles
import com.flashcardsopensourceapp.feature.settings.R
import com.flashcardsopensourceapp.feature.settings.SettingsScreenScaffold
import com.flashcardsopensourceapp.feature.settings.StyleLabel
import com.flashcardsopensourceapp.feature.settings.optionMarker
import com.flashcardsopensourceapp.feature.settings.settingsScreenCardSpacing
import com.flashcardsopensourceapp.feature.settings.settingsScreenContentPadding
import com.flashcardsopensourceapp.feature.settings.stylePreviewItem
import java.util.Locale
import kotlin.math.roundToInt

private data class AccentPreset(val color: String, @param:StringRes val label: Int)

private val accentPresets: List<AccentPreset> = listOf(
    AccentPreset(defaultAccentColor, R.string.settings_accent_default),
    AccentPreset("#4D8DFF", R.string.settings_accent_blue),
    AccentPreset("#A78BFA", R.string.settings_accent_purple),
    AccentPreset("#F472B6", R.string.settings_accent_pink),
    AccentPreset("#2DD4BF", R.string.settings_accent_teal),
    AccentPreset("#EAB308", R.string.settings_accent_gold)
)

@Composable
fun AccentColorRoute(
    uiState: AccentColorUiState<String>,
    effectiveColor: String,
    expiredPreviewId: String?,
    onSelectColor: (String) -> Unit,
    onBack: () -> Unit
) {
    AccentColorRoute(
        uiState = uiState,
        effectiveColor = effectiveColor,
        currentPreviewColor = { if (expiredPreviewId == null) effectiveColor else defaultAccentColor },
        onSelectColor = onSelectColor,
        onBack = onBack
    )
}

@Composable
fun AccentColorRoute(
    uiState: AccentColorUiState<String>,
    effectiveColor: String,
    currentPreviewColor: () -> String?,
    onSelectColor: (String) -> Unit,
    onBack: () -> Unit
) {
    var isCustomDialogVisible by rememberSaveable { mutableStateOf(false) }
    val isEnabled = uiState.canManagePreferences
    val styles = LocalSettingsStyles.current
    val field = AnalyticsStyleEntryPoint.ACCENT_COLOR
    var editedPaidColor by remember(styles.isFree) { mutableStateOf<String?>(null) }
    val settledPaidColor = effectiveColor.takeIf { !styles.isFree && !uiState.isSaving }
    LaunchedEffect(settledPaidColor) {
        if (settledPaidColor != null) editedPaidColor = null
    }
    fun currentColor(): String = editedPaidColor ?: effectiveColor
    fun select(color: String) {
        if (!styles.isFree) editedPaidColor = color
        onSelectColor(color)
    }
    SettingsScreenScaffold(
        title = stringResource(R.string.settings_accent_title),
        onBack = onBack,
        isBackEnabled = true
    ) { innerPadding ->
        LazyColumn(
            contentPadding = settingsScreenContentPadding(innerPadding = innerPadding),
            verticalArrangement = Arrangement.spacedBy(settingsScreenCardSpacing),
            modifier = Modifier.fillMaxSize().selectableGroup().testTag("settings.accent.screen")
        ) {
            item {
                Text(stringResource(R.string.settings_accent_selected, currentColor()))
            }
            if (!isCustomDialogVisible) {
                styles.manualAccentTextSample?.let { sample ->
                    item { AccentTextSample(sample) }
                }
            }
            uiState.errorMessage?.let { message ->
                item {
                    Text(text = message, color = MaterialTheme.colorScheme.error)
                }
            }
            if (uiState.isSaving) {
                item {
                    LinearProgressIndicator(
                        modifier = Modifier.fillMaxWidth().testTag("settings.accent.saving")
                    )
                }
            }
            items(items = accentPresets, key = { preset -> preset.color }) { preset ->
                val selected = currentColor() == preset.color
                Card(
                    modifier = Modifier.fillMaxWidth()
                        .testTag("settings.accent.preset." + preset.color.drop(1))
                        .selectable(
                            selected = selected,
                            enabled = isEnabled,
                            role = Role.RadioButton,
                            onClick = { select(preset.color) }
                        )
                ) {
                    ListItem(
                        content = {
                            StyleLabel(
                                title = stringResource(preset.label),
                                marker = styles.optionMarker(field, isDefault = preset.color == defaultAccentColor, selected = selected)
                            )
                        },
                        supportingContent = { Text(preset.color) },
                        leadingContent = { AccentSwatch(color = preset.color) },
                        trailingContent = {
                            RadioButton(selected = selected, onClick = null, enabled = isEnabled)
                        }
                    )
                }
            }
            item {
                val color = currentColor()
                val selected = accentPresets.none { preset -> preset.color == color }
                Card(
                    modifier = Modifier.fillMaxWidth().testTag("settings.accent.custom")
                        .selectable(
                            selected = selected,
                            enabled = isEnabled,
                            role = Role.RadioButton,
                            onClick = { isCustomDialogVisible = true }
                        )
                ) {
                    ListItem(
                        content = {
                            StyleLabel(
                                title = stringResource(R.string.settings_accent_custom),
                                marker = styles.optionMarker(field, isDefault = false, selected = selected)
                            )
                        },
                        supportingContent = if (selected) {
                            { Text(color) }
                        } else {
                            null
                        },
                        leadingContent = { AccentSwatch(color = color) },
                        trailingContent = {
                            RadioButton(selected = selected, onClick = null, enabled = isEnabled)
                        }
                    )
                }
            }
            if (!isCustomDialogVisible) stylePreviewItem(styles, field)
        }
    }
    if (isCustomDialogVisible) {
        CustomAccentColorDialog(
            color = currentColor(),
            // Another channel can change before the next recomposition.
            currentColor = { if (styles.isFree) currentPreviewColor() ?: effectiveColor else currentColor() },
            errorMessage = uiState.errorMessage,
            isEnabled = isEnabled,
            onSelectColor = ::select,
            onDismiss = { isCustomDialogVisible = false }
        )
    }
}

@Composable
private fun AccentSwatch(color: String) {
    Box(
        modifier = Modifier.size(32.dp)
            .background(
                displayedAccentColor(color = Color(color.toColorInt()), appearance = LocalFlashcardsAppearance.current),
                CircleShape
            )
    )
}

@Composable
private fun CustomAccentColorDialog(
    color: String,
    currentColor: () -> String,
    errorMessage: String?,
    isEnabled: Boolean,
    onSelectColor: (String) -> Unit,
    onDismiss: () -> Unit
) {
    val styles = LocalSettingsStyles.current
    var incompleteHex by rememberSaveable(styles.isFree) { mutableStateOf<String?>(null) }
    val rgb = color.drop(1).toInt(radix = 16)
    val channels = listOf(
        Triple(R.string.settings_accent_red, 16, "red"),
        Triple(R.string.settings_accent_green, 8, "green"),
        Triple(R.string.settings_accent_blue_channel, 0, "blue")
    )
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.settings_accent_custom)) },
        text = {
            Column(
                verticalArrangement = Arrangement.spacedBy(12.dp),
                modifier = Modifier.verticalScroll(rememberScrollState())
                    .testTag("settings.accent.customDialog")
            ) {
                val sample = styles.manualAccentTextSample
                if (sample == null) {
                    AccentSwatch(color = color)
                } else {
                    AccentTextSample(sample)
                }
                val selectedPreset = accentPresets.firstOrNull { preset -> preset.color == color }
                Text(stringResource(selectedPreset?.label ?: R.string.settings_accent_custom))
                Text(stringResource(R.string.settings_accent_selected, color))
                errorMessage?.let { message ->
                    Text(text = message, color = MaterialTheme.colorScheme.error)
                }
                OutlinedTextField(
                    value = incompleteHex ?: color,
                    onValueChange = { value ->
                        if (Regex("^#[0-9A-Fa-f]{6}$").matches(value)) {
                            incompleteHex = null
                            onSelectColor(value.uppercase(Locale.ROOT))
                        } else {
                            incompleteHex = value
                        }
                    },
                    label = { Text(stringResource(R.string.settings_accent_hex)) },
                    supportingText = {
                        Text(stringResource(R.string.settings_accent_hex_format))
                    },
                    enabled = isEnabled,
                    isError = incompleteHex != null,
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth().testTag("settings.accent.hex")
                )
                channels.forEach { (label, shift, tag) ->
                    val channel = (rgb shr shift) and 255
                    val channelLabel = stringResource(label)
                    val sliderState = rememberSliderState(value = channel.toFloat(), steps = 254, trackRange = 0f..255f)
                    sliderState.value = channel.toFloat()
                    Text(stringResource(R.string.settings_accent_channel_value, channelLabel, channel))
                    Slider(
                        state = sliderState,
                        onValueChange = { value ->
                            val currentRgb = currentColor().drop(1).toInt(radix = 16)
                            val updatedRgb = (currentRgb and (255 shl shift).inv()) or
                                (value.roundToInt() shl shift)
                            incompleteHex = null
                            onSelectColor(String.format(Locale.ROOT, "#%06X", updatedRgb))
                        },
                        enabled = isEnabled,
                        modifier = Modifier.testTag("settings.accent." + tag)
                            .semantics { contentDescription = channelLabel }
                    )
                }
                styles.previewPanel?.invoke(AnalyticsStyleEntryPoint.ACCENT_COLOR) {
                    incompleteHex = null
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss, modifier = Modifier.testTag("settings.accent.close")) {
                Text(stringResource(R.string.settings_accent_close))
            }
        }
    )
}
