package com.flashcardsopensourceapp.feature.settings.review

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ListItem
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.flashcardsopensourceapp.feature.settings.R
import com.flashcardsopensourceapp.feature.settings.SettingsScreenScaffold
import com.flashcardsopensourceapp.feature.settings.settingsFirstCardAdditionOnboardingScreenTag
import com.flashcardsopensourceapp.feature.settings.settingsFirstCardAdditionOnboardingToggleTag
import com.flashcardsopensourceapp.feature.settings.settingsFirstReviewOnboardingScreenTag
import com.flashcardsopensourceapp.feature.settings.settingsFirstReviewOnboardingToggleTag
import com.flashcardsopensourceapp.feature.settings.settingsScreenCardSpacing
import com.flashcardsopensourceapp.feature.settings.settingsScreenContentPadding

enum class OnboardingGuideSettings(
    val titleResId: Int,
    val completedResId: Int,
    val bodyResId: Int,
    val screenTag: String,
    val toggleTag: String
) {
    FIRST_REVIEW(
        R.string.settings_first_review_onboarding_title,
        R.string.settings_first_review_onboarding_completed,
        R.string.settings_first_review_onboarding_body,
        settingsFirstReviewOnboardingScreenTag,
        settingsFirstReviewOnboardingToggleTag
    ),
    FIRST_CARD_ADDITION(
        R.string.settings_first_card_addition_title,
        R.string.settings_first_card_addition_completed,
        R.string.settings_first_card_addition_body,
        settingsFirstCardAdditionOnboardingScreenTag,
        settingsFirstCardAdditionOnboardingToggleTag
    )
}

@Composable
fun OnboardingGuideSettingsScreen(
    guide: OnboardingGuideSettings,
    completed: Boolean?,
    isSaving: Boolean,
    onCompletedChanged: (Boolean) -> Unit,
    onBack: () -> Unit
) {
    SettingsScreenScaffold(
        title = stringResource(guide.titleResId),
        onBack = onBack,
        isBackEnabled = true
    ) { innerPadding ->
        LazyColumn(
            contentPadding = settingsScreenContentPadding(innerPadding),
            verticalArrangement = Arrangement.spacedBy(settingsScreenCardSpacing),
            modifier = Modifier.fillMaxSize().testTag(guide.screenTag)
        ) {
            item {
                Card(modifier = Modifier.fillMaxWidth()) {
                    ListItem(
                        headlineContent = { Text(stringResource(guide.completedResId)) },
                        supportingContent = { Text(stringResource(guide.bodyResId)) },
                        trailingContent = {
                            if (completed == null || isSaving) {
                                CircularProgressIndicator(modifier = Modifier.size(24.dp))
                            } else {
                                Switch(
                                    checked = completed,
                                    onCheckedChange = onCompletedChanged,
                                    modifier = Modifier.testTag(guide.toggleTag)
                                )
                            }
                        }
                    )
                }
            }
        }
    }
}
