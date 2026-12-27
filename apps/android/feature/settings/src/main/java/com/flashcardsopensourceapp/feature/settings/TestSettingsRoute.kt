package com.flashcardsopensourceapp.feature.settings

import android.os.Build
import androidx.annotation.StringRes
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.BugReport
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.RestartAlt
import androidx.compose.material.icons.outlined.Sync
import androidx.compose.material3.Card
import androidx.compose.material3.Icon
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.collapse
import androidx.compose.ui.semantics.expand
import androidx.compose.ui.semantics.semantics
import com.flashcardsopensourceapp.core.ui.components.SectionTitle
import com.flashcardsopensourceapp.data.local.review.prompts.ReviewPromptConfig
import com.flashcardsopensourceapp.data.local.review.prompts.ReviewPromptId
import com.flashcardsopensourceapp.data.local.review.prompts.ReviewPromptSettings
import java.text.NumberFormat

enum class TestPreviewGroup(@StringRes val title: Int) {
    AI_CHAT(R.string.settings_test_ai_chat),
    PREMIUM(R.string.settings_premium_title),
    STYLES(R.string.settings_test_styles)
}

enum class TestOfferPreview(val group: TestPreviewGroup, @StringRes val title: Int) {
    ONE_LEFT(TestPreviewGroup.AI_CHAT, R.string.settings_test_one_left),
    GUEST_LIMIT(TestPreviewGroup.AI_CHAT, R.string.settings_test_guest_limit),
    FREE_LIMIT(TestPreviewGroup.AI_CHAT, R.string.settings_test_free_limit),
    PREMIUM_LIMIT(TestPreviewGroup.AI_CHAT, R.string.settings_test_premium_limit),
    CARDS_CREATED(TestPreviewGroup.AI_CHAT, R.string.settings_test_cards_created),
    WITH_TRIAL(TestPreviewGroup.PREMIUM, R.string.settings_test_with_trial),
    WITHOUT_TRIAL(TestPreviewGroup.PREMIUM, R.string.settings_test_without_trial),
    STYLES_UPGRADE(TestPreviewGroup.PREMIUM, R.string.settings_test_styles_upgrade),
    SUBSCRIPTION(TestPreviewGroup.PREMIUM, R.string.settings_test_subscription),
    ACTIVE_STYLE(TestPreviewGroup.STYLES, R.string.settings_test_active_style),
    EXPIRED_STYLE(TestPreviewGroup.STYLES, R.string.settings_test_expired_style),
    BUY_STYLE(TestPreviewGroup.STYLES, R.string.settings_test_buy_style)
}

enum class TestReviewPromptPreview(val promptId: ReviewPromptId, @StringRes val title: Int) {
    HARD_REMINDER(ReviewPromptId.HARD_REMINDER, R.string.settings_test_hard_reminder),
    NOTIFICATIONS_PRE_PROMPT_SYSTEM_DIALOG(ReviewPromptId.NOTIFICATIONS_PRE_PROMPT, R.string.settings_test_notification_dialog),
    NOTIFICATIONS_PRE_PROMPT_SETTINGS(ReviewPromptId.NOTIFICATIONS_PRE_PROMPT, R.string.settings_test_notification_settings),
    RATING_REQUEST(ReviewPromptId.RATING_REQUEST, R.string.settings_review_in_google_play_title),
    GUEST_SIGN_IN(ReviewPromptId.GUEST_SIGN_IN, R.string.settings_test_guest_sign_in),
    AUTOMATIC_FEEDBACK(ReviewPromptId.AUTOMATIC_FEEDBACK, R.string.settings_root_feedback_title)
}

@Composable
fun TestSettingsRoute(
    onPreviewOffer: (TestOfferPreview) -> Unit,
    animationCount: Int,
    onOpenAnimations: () -> Unit,
    onShowTechnicalErrorDialogPreview: () -> Unit,
    onOpenNotificationDiagnostics: () -> Unit,
    onOpenLocalSyncDiagnostics: () -> Unit,
    reviewPromptConfig: ReviewPromptConfig,
    onPreviewReviewPrompt: (TestReviewPromptPreview) -> Unit,
    onResetReviewPromptState: () -> Unit,
    onBack: () -> Unit
) {
    var openGroup by rememberSaveable { mutableStateOf<TestPreviewGroup?>(null) }
    var isReviewPromptStateReset by rememberSaveable { mutableStateOf(false) }

    SettingsScreenScaffold(
        title = stringResource(R.string.settings_test_title),
        onBack = onBack,
        isBackEnabled = true
    ) { innerPadding ->
        LazyColumn(
            contentPadding = settingsScreenContentPadding(innerPadding = innerPadding),
            verticalArrangement = Arrangement.spacedBy(settingsScreenCardSpacing),
            modifier = Modifier
                .fillMaxSize()
                .testTag(tag = testSettingsScreenTag)
        ) {
            item {
                SectionTitle(text = stringResource(R.string.settings_test_previews))
            }
            items(TestPreviewGroup.entries, key = { it.name }) { group ->
                val isOpen = group == openGroup
                Card(modifier = Modifier.fillMaxWidth()) {
                    ListItem(
                        content = { Text(stringResource(group.title), style = MaterialTheme.typography.titleMedium) },
                        trailingContent = {
                            Icon(if (isOpen) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore, contentDescription = null)
                        },
                        modifier = Modifier.testTag("test_group_${group.name.lowercase()}")
                            .semantics {
                                if (isOpen) collapse { openGroup = null; true }
                                else expand { openGroup = group; true }
                            }
                            .clickable { openGroup = if (isOpen) null else group }
                    )
                    if (isOpen) {
                        TestOfferPreview.entries.filter { it.group == group }.forEach { preview ->
                            ListItem(
                                content = { Text(stringResource(preview.title)) },
                                modifier = Modifier.testTag("test_preview_${preview.name.lowercase()}")
                                    .clickable { onPreviewOffer(preview) }
                            )
                        }
                    }
                }
            }

            item {
                SectionTitle(text = stringResource(R.string.settings_test_tools_section))
            }

            item {
                Card(modifier = Modifier.fillMaxWidth()) {
                    ListItem(
                        content = {
                            Text(stringResource(R.string.settings_test_animations_title))
                        },
                        supportingContent = {
                            val locale = LocalConfiguration.current.locales[0]
                            Text(NumberFormat.getIntegerInstance(locale).format(animationCount))
                        },
                        leadingContent = {
                            Icon(
                                imageVector = Icons.Outlined.AutoAwesome,
                                contentDescription = null
                            )
                        },
                        modifier = Modifier
                            .testTag(tag = testSettingsAnimationsRowTag)
                            .clickable(onClick = onOpenAnimations)
                    )
                }
            }

            item {
                Card(modifier = Modifier.fillMaxWidth()) {
                    ListItem(
                        content = {
                            Text(stringResource(R.string.settings_test_technical_error_title))
                        },
                        supportingContent = {
                            Text(stringResource(R.string.settings_test_technical_error_summary))
                        },
                        leadingContent = {
                            Icon(
                                imageVector = Icons.Outlined.BugReport,
                                contentDescription = null
                            )
                        },
                        modifier = Modifier
                            .testTag(tag = testSettingsTechnicalErrorRowTag)
                            .clickable(onClick = onShowTechnicalErrorDialogPreview)
                    )
                }
            }

            item {
                Card(modifier = Modifier.fillMaxWidth()) {
                    ListItem(
                        content = {
                            Text(stringResource(R.string.settings_test_notification_diagnostics_title))
                        },
                        supportingContent = {
                            Text(stringResource(R.string.settings_test_notification_diagnostics_summary))
                        },
                        leadingContent = {
                            Icon(
                                imageVector = Icons.Outlined.Notifications,
                                contentDescription = null
                            )
                        },
                        modifier = Modifier
                            .testTag(tag = testSettingsNotificationDiagnosticsRowTag)
                            .clickable(onClick = onOpenNotificationDiagnostics)
                    )
                }
            }

            item {
                Card(modifier = Modifier.fillMaxWidth()) {
                    ListItem(
                        content = {
                            Text(stringResource(R.string.settings_test_local_sync_diagnostics_title))
                        },
                        supportingContent = {
                            Text(stringResource(R.string.settings_test_local_sync_diagnostics_summary))
                        },
                        leadingContent = {
                            Icon(
                                imageVector = Icons.Outlined.Sync,
                                contentDescription = null
                            )
                        },
                        modifier = Modifier
                            .testTag(tag = testSettingsLocalSyncDiagnosticsRowTag)
                            .clickable(onClick = onOpenLocalSyncDiagnostics)
                    )
                }
            }

            item {
                SectionTitle(text = stringResource(R.string.settings_test_review_prompts_section))
            }

            item {
                Column(modifier = Modifier.testTag(testSettingsReviewPromptsConfigTag)) {
                    Text(
                        text = "schemaVersion=${reviewPromptConfig.schemaVersion} version=${reviewPromptConfig.version}",
                        style = MaterialTheme.typography.bodyMedium
                    )
                    listOf(ReviewPromptId.PAYWALL_INITIAL, ReviewPromptId.PAYWALL_SECOND, ReviewPromptId.PAYWALL_PERIODIC)
                        .forEach { id ->
                            Text(
                                text = "${id.wireValue} · ${formatReviewPromptSettings(reviewPromptConfig.prompts[id])}",
                                style = MaterialTheme.typography.bodySmall
                            )
                        }
                }
            }

            items(
                items = listTestReviewPromptPreviews(config = reviewPromptConfig),
                key = { preview -> preview.name }
            ) { preview ->
                Card(modifier = Modifier.fillMaxWidth()) {
                    ListItem(
                        content = {
                            Text(stringResource(preview.title))
                        },
                        supportingContent = {
                            Text(formatReviewPromptSettings(settings = reviewPromptConfig.prompts[preview.promptId]))
                        },
                        modifier = Modifier
                            .testTag(tag = testSettingsReviewPromptRowTag(preview = preview))
                            .clickable(onClick = { onPreviewReviewPrompt(preview) })
                    )
                }
            }

            item {
                Card(modifier = Modifier.fillMaxWidth()) {
                    ListItem(
                        content = {
                            Text(stringResource(R.string.settings_test_review_prompts_reset))
                        },
                        leadingContent = {
                            Icon(
                                imageVector = Icons.Outlined.RestartAlt,
                                contentDescription = null
                            )
                        },
                        trailingContent = if (isReviewPromptStateReset) {
                            {
                                Icon(
                                    imageVector = Icons.Outlined.Check,
                                    contentDescription = null
                                )
                            }
                        } else {
                            null
                        },
                        modifier = Modifier
                            .testTag(tag = testSettingsReviewPromptsResetRowTag)
                            .clickable(
                                onClick = {
                                    onResetReviewPromptState()
                                    isReviewPromptStateReset = true
                                }
                            )
                    )
                }
            }
        }
    }
}

private fun listTestReviewPromptPreviews(config: ReviewPromptConfig): List<TestReviewPromptPreview> {
    return (config.order + ReviewPromptId.entries).distinct().flatMap { promptId ->
        TestReviewPromptPreview.entries.filter { preview ->
            preview.promptId == promptId && isTestReviewPromptPreviewAvailable(preview = preview)
        }
    }
}

private fun isTestReviewPromptPreviewAvailable(preview: TestReviewPromptPreview): Boolean {
    return preview != TestReviewPromptPreview.NOTIFICATIONS_PRE_PROMPT_SYSTEM_DIALOG ||
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
}

private fun formatReviewPromptSettings(settings: ReviewPromptSettings?): String {
    if (settings == null) {
        return "absent"
    }
    return listOfNotNull(
        "enabled=${settings.enabled}",
        settings.minTotalReviews?.let { count -> "minTotalReviews=$count" },
        settings.minReviewsToday?.let { count -> "minReviewsToday=$count" },
        settings.minReviewDays?.let { count -> "minReviewDays=$count" },
        settings.cooldownDays?.let { count -> "cooldownDays=$count" }
    ).joinToString(separator = ", ")
}
