package com.flashcardsopensourceapp.feature.settings

import android.text.format.Formatter
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.flashcardsopensourceapp.core.ui.R as CoreR
import com.flashcardsopensourceapp.core.ui.currentResourceLocale
import com.flashcardsopensourceapp.data.local.model.media.OfflineMediaFailure
import com.flashcardsopensourceapp.data.local.model.media.OfflineMediaStatus
import java.text.NumberFormat

const val settingsOfflineMediaRowTag = "settings_row_offline_media"

@Composable
fun OfflineMediaRoute(
    status: OfflineMediaStatus,
    generationFailedLabel: String,
    onDownloadAll: () -> Unit,
    onAllowCellular: (Boolean) -> Unit,
    onBack: () -> Unit
) {
    val context = LocalContext.current
    val numbers = NumberFormat.getIntegerInstance(currentResourceLocale(context.resources))
    val busy = status.checking || status.downloading
    SettingsScreenScaffold(
        title = stringResource(CoreR.string.offline_media_title),
        onBack = onBack,
        isBackEnabled = true
    ) { innerPadding ->
        LazyColumn(
            contentPadding = settingsScreenContentPadding(innerPadding),
            verticalArrangement = Arrangement.spacedBy(settingsScreenCardSpacing),
            modifier = Modifier.fillMaxSize().testTag("settings_offline_media")
        ) {
            item {
                Card(modifier = Modifier.fillMaxWidth()) {
                    if (busy) LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    if (status.workspaceId != null) {
                        MediaCount(
                            stringResource(CoreR.string.offline_media_available),
                            "${numbers.format(status.available)} / ${numbers.format(status.total)}"
                        )
                        MediaCount(
                            stringResource(CoreR.string.offline_media_storage),
                            Formatter.formatFileSize(context, status.bytes)
                        )
                    }
                    if (status.syncing > 0) {
                        MediaCount(stringResource(CoreR.string.offline_media_syncing), numbers.format(status.syncing))
                    }
                    status.failures[OfflineMediaFailure.UNREGISTERED]?.let { count ->
                        MediaCount(
                            stringResource(R.string.settings_local_sync_diagnostics_missing_media_refs_section),
                            numbers.format(count)
                        )
                    }
                    status.failures[OfflineMediaFailure.PROTECTED_ORIGINAL]?.let { count ->
                        MediaCount(stringResource(CoreR.string.offline_media_corrupt), numbers.format(count))
                    }
                    status.failures[OfflineMediaFailure.GENERATION_FAILED]?.let { count ->
                        MediaCount(generationFailedLabel, numbers.format(count))
                    }
                    MediaCount(stringResource(CoreR.string.offline_media_failed), numbers.format(status.failed))
                    val messages = buildSet {
                        if (status.ready) add(CoreR.string.offline_media_ready)
                        if (status.waitingForWifi) add(CoreR.string.offline_media_wifi_waiting)
                        if (!status.online && status.downloadable > 0) {
                            add(CoreR.string.offline_media_offline)
                        }
                        for (failure in status.failures.keys) {
                            when (failure) {
                                OfflineMediaFailure.SPACE -> add(CoreR.string.offline_media_space)
                                OfflineMediaFailure.MISSING -> add(CoreR.string.offline_media_missing)
                                OfflineMediaFailure.CORRUPT -> add(CoreR.string.offline_media_corrupt)
                                OfflineMediaFailure.RANGE_UNSUPPORTED, OfflineMediaFailure.TEMPORARY ->
                                    add(CoreR.string.offline_media_temporary)
                                else -> Unit
                            }
                        }
                    }
                    messages.forEach { message ->
                        Text(
                            text = stringResource(message),
                            style = MaterialTheme.typography.bodyMedium,
                            modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp)
                        )
                    }
                    Button(
                        onClick = onDownloadAll,
                        enabled = status.canDownload,
                        modifier = Modifier.padding(16.dp).testTag("settings_offline_media_download")
                    ) {
                        val label = if (status.failed > 0) {
                            CoreR.string.offline_media_retry
                        } else {
                            CoreR.string.offline_media_download
                        }
                        Text(stringResource(label))
                    }
                }
            }
            item {
                Card(
                    modifier = Modifier.fillMaxWidth().testTag("settings_offline_media_cellular")
                        .toggleable(value = status.allowCellular, role = Role.Switch, onValueChange = onAllowCellular)
                ) {
                    ListItem(
                        content = { Text(stringResource(CoreR.string.offline_media_cellular)) },
                        trailingContent = { Switch(checked = status.allowCellular, onCheckedChange = null) }
                    )
                }
            }
        }
    }
}

@Composable
private fun MediaCount(label: String, value: String) {
    ListItem(
        content = { Text(label) },
        trailingContent = { Text(value) },
        modifier = Modifier.semantics(mergeDescendants = true) {}
    )
}
