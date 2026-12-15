package com.flashcardsopensourceapp.feature.settings.review

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Card
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewTimingControl
import com.flashcardsopensourceapp.feature.settings.R
import com.flashcardsopensourceapp.feature.settings.ReviewTimingUiState

const val settingsLaterScreenTag: String = "settings_later_screen"
const val settingsLaterToggleTag: String = "settings_later_toggle"

@Composable
fun LaterSettingsRoute(
    uiState: ReviewTimingUiState?,
    onToggleLater: (String) -> Unit,
    onSubmitDuration: (String, AnalyticsReviewTimingControl, Int?) -> Unit,
    onBack: () -> Unit
) {
    ReviewTimingSettingsScreen(
        title = stringResource(R.string.settings_later_title),
        screenTag = settingsLaterScreenTag,
        uiState = uiState,
        onBack = onBack
    ) { state ->
        val focusManager = LocalFocusManager.current
        val enabled = state.preferences.reviewLaterEnabled
        Card(modifier = Modifier.fillMaxWidth()) {
            ListItem(
                content = { Text(stringResource(R.string.settings_later_enabled)) },
                trailingContent = { Switch(checked = enabled, onCheckedChange = null) },
                modifier = Modifier
                    .testTag(settingsLaterToggleTag)
                    .toggleable(value = enabled, role = Role.Switch) {
                        focusManager.clearFocus()
                        onToggleLater(state.status.owner)
                    }
            )
        }
        if (state.status.rejected?.reviewLaterEnabled != null) {
            Text(
                text = stringResource(R.string.settings_review_preferences_save_failed),
                color = MaterialTheme.colorScheme.error
            )
        }
        if (enabled) {
            val reviewFocus = remember { FocusRequester() }
            val practiceFocus = remember { FocusRequester() }
            ReviewDurationField(
                state = state,
                control = AnalyticsReviewTimingControl.REVIEW_LATER,
                label = stringResource(R.string.settings_later_review_hours_label),
                focusRequester = reviewFocus,
                nextFocusRequester = practiceFocus,
                onSubmit = onSubmitDuration
            )
            ReviewDurationField(
                state = state,
                control = AnalyticsReviewTimingControl.PRACTICE_LATER_IN_LATER_SETTINGS,
                label = stringResource(
                    R.string.settings_review_duration_minutes_label,
                    stringResource(R.string.settings_practice_title)
                ),
                focusRequester = practiceFocus,
                nextFocusRequester = null,
                onSubmit = onSubmitDuration
            )
        }
    }
}
