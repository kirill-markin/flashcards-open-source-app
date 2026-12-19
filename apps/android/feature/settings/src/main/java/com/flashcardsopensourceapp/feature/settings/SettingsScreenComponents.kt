package com.flashcardsopensourceapp.feature.settings

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.Icon
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsStyleEntryPoint
import com.flashcardsopensourceapp.core.ui.bidiWrap
import kotlinx.coroutines.flow.StateFlow

internal fun LazyListScope.stylePreviewItem(styles: SettingsStyleUiState, field: AnalyticsStyleEntryPoint?) {
    stylePreviewItem(styles, field) { }
}

internal fun LazyListScope.stylePreviewItem(
    styles: SettingsStyleUiState,
    field: AnalyticsStyleEntryPoint?,
    resetEditor: () -> Unit
) {
    val panel = styles.previewPanel ?: return
    item(key = "style_preview") {
        if (field == null) Spacer(Modifier.height(10.dp))
        panel(field, resetEditor)
    }
}

@Composable
fun stylePreviewTime(remainingSeconds: StateFlow<Int>): String {
    val seconds by remainingSeconds.collectAsStateWithLifecycle()
    val locale = LocalConfiguration.current.locales[0]
    return bidiWrap(String.format(locale, "%d:%02d", seconds / 60, seconds % 60), locale)
}

@Composable
private fun StylePreviewClock(remainingSeconds: StateFlow<Int>) {
    Text(
        text = stringResource(R.string.settings_style_preview_timer, stylePreviewTime(remainingSeconds)),
        style = MaterialTheme.typography.titleMedium,
        modifier = Modifier.testTag("settings_style_preview_timer")
    )
}

@Composable
fun SettingsStylePreviewPanel(
    remainingSeconds: StateFlow<Int>?,
    lastSelection: List<Pair<String, String>>,
    onKeep: () -> Unit,
    onReset: () -> Unit
) {
    Card(modifier = Modifier.fillMaxWidth()) {
        Column(
            verticalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier.padding(16.dp)
        ) {
            if (remainingSeconds != null) {
                StylePreviewClock(remainingSeconds)
                Text(stringResource(R.string.settings_style_preview_reset_hint))
            } else {
                Text(stringResource(R.string.settings_style_preview_ended), style = MaterialTheme.typography.titleMedium)
                lastSelection.forEach { (label, value) ->
                    Column {
                        Text(label, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        Text(value)
                    }
                }
            }
            Button(
                onClick = onKeep,
                modifier = Modifier.fillMaxWidth().testTag("settings_style_preview_keep")
            ) {
                Text(stringResource(if (remainingSeconds != null) {
                    R.string.settings_style_preview_keep
                } else {
                    R.string.settings_style_preview_keep_last
                }))
            }
            if (remainingSeconds != null) {
                TextButton(
                    onClick = onReset,
                    modifier = Modifier.fillMaxWidth().testTag("settings_style_preview_reset")
                ) {
                    Text(
                        text = stringResource(R.string.settings_style_preview_reset),
                        color = MaterialTheme.colorScheme.onSurface
                    )
                }
            }
        }
    }
}

@Composable
internal fun SettingsLinkItem(
    title: String,
    summary: String,
    icon: ImageVector,
    onClick: () -> Unit
) {
    ListItem(
        content = {
            Text(title)
        },
        supportingContent = {
            Text(summary)
        },
        leadingContent = {
            Icon(
                imageVector = icon,
                contentDescription = null
            )
        },
        trailingContent = {
            Icon(
                imageVector = Icons.AutoMirrored.Outlined.OpenInNew,
                contentDescription = null
            )
        },
        modifier = Modifier.clickable(onClick = onClick)
    )
}

@Composable
internal fun DeviceInfoCard(title: String, rows: List<Pair<String, String>>) {
    Card(modifier = Modifier.fillMaxWidth()) {
        Column(
            verticalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier.padding(20.dp)
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.titleMedium
            )

            rows.forEach { row ->
                Text(
                    text = row.first,
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                Text(
                    text = row.second,
                    style = MaterialTheme.typography.bodyLarge
                )
            }
        }
    }
}

@Composable
internal fun OverviewRow(title: String, value: Int) {
    OverviewRow(
        title = title,
        value = value,
        valueTag = null
    )
}

@Composable
internal fun OverviewRow(title: String, value: Int, valueTag: String?) {
    val valueModifier: Modifier = if (valueTag != null) {
        Modifier.testTag(tag = valueTag)
    } else {
        Modifier
    }

    Row(
        modifier = Modifier.fillMaxWidth()
    ) {
        Text(
            text = title,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.weight(1f)
        )
        Text(
            text = value.toString(),
            style = MaterialTheme.typography.titleSmall,
            modifier = valueModifier
        )
    }
}
