package com.flashcardsopensourceapp.feature.settings.ai

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Card
import androidx.compose.material3.ListItem
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsStyleEntryPoint
import com.flashcardsopensourceapp.feature.settings.LocalSettingsStyles
import com.flashcardsopensourceapp.feature.settings.R
import com.flashcardsopensourceapp.feature.settings.SettingsScreenScaffold
import com.flashcardsopensourceapp.feature.settings.StyleLabel
import com.flashcardsopensourceapp.feature.settings.marker
import com.flashcardsopensourceapp.feature.settings.settingsAiChatSuggestionsToggleTag
import com.flashcardsopensourceapp.feature.settings.settingsScreenCardSpacing
import com.flashcardsopensourceapp.feature.settings.settingsScreenContentPadding
import com.flashcardsopensourceapp.feature.settings.stylePreviewItem

@Composable
fun AiChatSuggestionsRoute(
    aiChatComposerSuggestionsEnabled: Boolean,
    canManageAccountPreferences: Boolean,
    onUpdateAiChatComposerSuggestionsEnabled: (Boolean) -> Unit,
    onBack: () -> Unit
) {
    val styles = LocalSettingsStyles.current
    val field = AnalyticsStyleEntryPoint.AI_CHAT_SUGGESTIONS
    SettingsScreenScaffold(
        title = stringResource(R.string.settings_ai_chat_suggestions_title),
        onBack = onBack,
        isBackEnabled = true
    ) { innerPadding ->
        LazyColumn(
            contentPadding = settingsScreenContentPadding(innerPadding = innerPadding),
            verticalArrangement = Arrangement.spacedBy(settingsScreenCardSpacing),
            modifier = Modifier.fillMaxSize()
        ) {
            item {
                Card(
                    modifier = Modifier.fillMaxWidth().testTag(settingsAiChatSuggestionsToggleTag)
                        .toggleable(
                            value = aiChatComposerSuggestionsEnabled,
                            enabled = canManageAccountPreferences,
                            role = Role.Switch,
                            onValueChange = onUpdateAiChatComposerSuggestionsEnabled
                        )
                ) {
                    ListItem(
                        content = {
                            StyleLabel(stringResource(R.string.settings_ai_chat_suggestions_toggle_title), styles.marker(field))
                        },
                        supportingContent = {
                            Text(stringResource(R.string.settings_ai_chat_suggestions_toggle_body))
                        },
                        trailingContent = {
                            Switch(
                                checked = aiChatComposerSuggestionsEnabled,
                                onCheckedChange = null,
                                enabled = canManageAccountPreferences
                            )
                        }
                    )
                }
            }
            stylePreviewItem(styles, field)
        }
    }
}
