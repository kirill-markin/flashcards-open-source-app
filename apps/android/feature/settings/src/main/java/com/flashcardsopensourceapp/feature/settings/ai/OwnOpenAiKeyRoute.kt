package com.flashcardsopensourceapp.feature.settings.ai

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.TextObfuscationMode
import androidx.compose.material3.Card
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedSecureTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import com.flashcardsopensourceapp.feature.settings.R
import com.flashcardsopensourceapp.feature.settings.SettingsScreenScaffold
import com.flashcardsopensourceapp.feature.settings.settingsOwnOpenAiKeyFieldTag
import com.flashcardsopensourceapp.feature.settings.settingsOwnOpenAiKeyMonthMessagesTag
import com.flashcardsopensourceapp.feature.settings.settingsOwnOpenAiKeyToggleTag
import com.flashcardsopensourceapp.feature.settings.settingsScreenCardSpacing
import com.flashcardsopensourceapp.feature.settings.settingsScreenContentPadding

@Composable
fun OwnOpenAiKeyRoute(
    uiState: OwnOpenAiKeyUiState,
    onUpdateEnabled: (Boolean) -> Unit,
    onUpdateApiKey: (String, Long) -> Unit,
    onBack: () -> Unit
) {
    val storageGeneration = uiState.storageGeneration
    // Keep the draft in memory and restart it when the store invalidates it.
    val apiKeyDraft = remember(uiState.isEnabled, uiState.isApiKeyFieldEnabled, storageGeneration) {
        TextFieldState(initialText = uiState.apiKey)
    }
    val updateApiKey by rememberUpdatedState(onUpdateApiKey)
    var lastDeliveredApiKey by remember(apiKeyDraft) { mutableStateOf(uiState.apiKey) }

    fun persistDraft(apiKey: String) {
        if (apiKey != lastDeliveredApiKey) {
            lastDeliveredApiKey = apiKey
            updateApiKey(apiKey, storageGeneration)
        }
    }

    LaunchedEffect(apiKeyDraft) {
        snapshotFlow { apiKeyDraft.text.toString() }.collect(::persistDraft)
    }
    DisposableEffect(apiKeyDraft) {
        onDispose { persistDraft(apiKeyDraft.text.toString()) }
    }

    SettingsScreenScaffold(
        title = stringResource(R.string.settings_own_openai_key_title),
        onBack = {
            persistDraft(apiKeyDraft.text.toString())
            onBack()
        },
        isBackEnabled = true
    ) { innerPadding ->
        LazyColumn(
            contentPadding = settingsScreenContentPadding(innerPadding = innerPadding),
            verticalArrangement = Arrangement.spacedBy(settingsScreenCardSpacing),
            modifier = Modifier.fillMaxSize()
        ) {
            item {
                Card(modifier = Modifier.fillMaxWidth()) {
                    ListItem(
                        content = {
                            Text(stringResource(R.string.settings_own_openai_key_toggle_title))
                        },
                        supportingContent = {
                            Text(stringResource(R.string.settings_own_openai_key_toggle_body))
                        },
                        trailingContent = {
                            Switch(
                                checked = uiState.isEnabled,
                                onCheckedChange = { isEnabled ->
                                    persistDraft(apiKeyDraft.text.toString())
                                    onUpdateEnabled(isEnabled)
                                },
                                modifier = Modifier.testTag(tag = settingsOwnOpenAiKeyToggleTag)
                            )
                        }
                    )
                }
            }

            if (uiState.isEnabled) {
                item {
                    OutlinedSecureTextField(
                        state = apiKeyDraft,
                        label = {
                            Text(stringResource(R.string.settings_own_openai_key_field_label))
                        },
                        enabled = uiState.isApiKeyFieldEnabled,
                        textObfuscationMode = TextObfuscationMode.Hidden,
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag(tag = settingsOwnOpenAiKeyFieldTag)
                    )
                }

                if (uiState.isStoredKeyUnreadable) {
                    item {
                        Text(
                            text = stringResource(R.string.settings_own_openai_key_storage_unreadable),
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.error
                        )
                    }
                }

                uiState.ownKeyMessages?.let { ownKeyMessages ->
                    item {
                        Text(
                            text = pluralStringResource(
                                id = R.plurals.settings_own_openai_key_month_messages,
                                count = ownKeyMessages,
                                ownKeyMessages
                            ),
                            style = MaterialTheme.typography.bodyMedium,
                            modifier = Modifier.testTag(tag = settingsOwnOpenAiKeyMonthMessagesTag)
                        )
                    }
                }

                if (uiState.usageErrorMessage.isNotEmpty()) {
                    item {
                        Text(
                            text = uiState.usageErrorMessage,
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.error
                        )
                    }
                }
            }
        }
    }
}
