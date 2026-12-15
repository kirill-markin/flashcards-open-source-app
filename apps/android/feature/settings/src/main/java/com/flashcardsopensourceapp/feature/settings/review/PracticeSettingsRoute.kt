package com.flashcardsopensourceapp.feature.settings.review

import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.res.stringResource
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewTimingControl
import com.flashcardsopensourceapp.feature.settings.R
import com.flashcardsopensourceapp.feature.settings.ReviewTimingUiState

const val settingsPracticeScreenTag: String = "settings_practice_screen"

private val practiceControls = listOf(
    AnalyticsReviewTimingControl.PRACTICE_AGAIN to R.string.settings_effort_again,
    AnalyticsReviewTimingControl.PRACTICE_HARD to R.string.settings_effort_hard,
    AnalyticsReviewTimingControl.PRACTICE_GOOD to R.string.settings_effort_good,
    AnalyticsReviewTimingControl.PRACTICE_EASY to R.string.settings_effort_easy,
    AnalyticsReviewTimingControl.PRACTICE_LATER_IN_PRACTICE_SETTINGS to R.string.settings_later_title
)

@Composable
fun PracticeSettingsRoute(
    uiState: ReviewTimingUiState?,
    onSubmitDuration: (String, AnalyticsReviewTimingControl, Int?) -> Unit,
    onBack: () -> Unit
) {
    ReviewTimingSettingsScreen(
        title = stringResource(R.string.settings_practice_title),
        screenTag = settingsPracticeScreenTag,
        uiState = uiState,
        onBack = onBack
    ) { state ->
        val focusRequesters = remember { List(practiceControls.size) { FocusRequester() } }
        practiceControls.forEachIndexed { index, (control, title) ->
            ReviewDurationField(
                state = state,
                control = control,
                label = stringResource(R.string.settings_review_duration_minutes_label, stringResource(title)),
                focusRequester = focusRequesters[index],
                nextFocusRequester = focusRequesters.getOrNull(index + 1),
                onSubmit = onSubmitDuration
            )
        }
    }
}
