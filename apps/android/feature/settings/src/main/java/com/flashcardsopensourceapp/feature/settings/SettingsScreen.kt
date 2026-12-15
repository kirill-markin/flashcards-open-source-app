package com.flashcardsopensourceapp.feature.settings

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material3.Card
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItem
import androidx.compose.material3.ListItemColors
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import com.flashcardsopensourceapp.core.ui.components.SectionTitle
import com.flashcardsopensourceapp.feature.settings.subscription.SubscriptionUiState
import com.flashcardsopensourceapp.feature.settings.theme.themeChoiceLabel
import com.flashcardsopensourceapp.feature.friendinvite.R as FriendInviteR

internal val settingsScreenCardSpacing = 16.dp
internal val settingsScreenHorizontalPadding = 16.dp
internal val settingsScreenBottomPadding = 24.dp
const val settingsLaterRowTag: String = "settings_row_later"
const val settingsPracticeRowTag: String = "settings_row_practice"

internal fun settingsScreenContentPadding(innerPadding: PaddingValues): PaddingValues {
    return PaddingValues(
        start = settingsScreenHorizontalPadding,
        top = innerPadding.calculateTopPadding() + settingsScreenCardSpacing,
        end = settingsScreenHorizontalPadding,
        bottom = innerPadding.calculateBottomPadding() + settingsScreenBottomPadding
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun SettingsScreenScaffold(
    title: String,
    onBack: (() -> Unit)?,
    isBackEnabled: Boolean,
    content: @Composable (PaddingValues) -> Unit
) {
    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Text(title)
                },
                navigationIcon = {
                    if (onBack != null) {
                        IconButton(
                            onClick = onBack,
                            enabled = isBackEnabled
                        ) {
                            Icon(
                                imageVector = Icons.AutoMirrored.Outlined.ArrowBack,
                                contentDescription = stringResource(R.string.settings_back_content_description)
                            )
                        }
                    }
                }
            )
        }
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(paddingValues = innerPadding)
                .consumeWindowInsets(innerPadding)
                .imePadding()
        ) {
            content(PaddingValues(all = 0.dp))
        }
    }
}

@Composable
fun SettingsRoute(
    uiState: SettingsUiState,
    subscriptionUiState: SubscriptionUiState,
    onOpenSubscription: () -> Unit,
    onOpenFriendInvite: () -> Unit,
    onShareApp: () -> Unit,
    onReviewApp: () -> Unit,
    onOpenAccountStatus: () -> Unit,
    onOpenCurrentWorkspace: () -> Unit,
    onOpenReviewReminders: () -> Unit,
    onOpenReviewAnimations: () -> Unit,
    onOpenTheme: () -> Unit,
    onOpenAccentColor: () -> Unit,
    onOpenAiChatSuggestions: () -> Unit,
    onOpenAppIcon: () -> Unit,
    onOpenOwnOpenAiKey: () -> Unit,
    onOpenLeaderboardParticipation: () -> Unit,
    onOpenProductAnalytics: () -> Unit,
    onOpenFirstReviewOnboarding: () -> Unit,
    onOpenFirstCardAdditionOnboarding: () -> Unit,
    onOpenLanguage: () -> Unit,
    onOpenAccess: () -> Unit,
    onOpenFeedback: () -> Unit,
    onOpenLegal: () -> Unit,
    onOpenSupport: () -> Unit,
    onOpenOpenSource: () -> Unit,
    onOpenScheduling: (SettingsSchedulingSection) -> Unit,
    onOpenAgentConnections: () -> Unit,
    onOpenServer: () -> Unit,
    onOpenDeviceDiagnostics: () -> Unit,
    onOpenResetStudyProgress: () -> Unit,
    onOpenDeleteCurrentWorkspace: () -> Unit,
    onOpenDeleteAccount: () -> Unit,
    onOpenTest: () -> Unit
) {
    SettingsScreenScaffold(
        title = stringResource(R.string.settings_root_title),
        onBack = null,
        isBackEnabled = false
    ) { innerPadding ->
        LazyColumn(
            contentPadding = settingsScreenContentPadding(innerPadding = innerPadding),
            verticalArrangement = Arrangement.spacedBy(settingsScreenCardSpacing),
            modifier = Modifier
                .fillMaxSize()
                .testTag(tag = settingsRootScreenTag)
        ) {
            item {
                SettingsRootSectionTitle(
                    title = stringResource(R.string.settings_section_feedback),
                    testTag = settingsFeedbackSectionTag
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_review_in_google_play_title),
                    summary = null,
                    attentionCount = null,
                    testTag = settingsReviewAppRowTag,
                    onClick = onReviewApp
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_share_private_feedback_title),
                    summary = null,
                    attentionCount = null,
                    testTag = settingsPrivateFeedbackRowTag,
                    onClick = onOpenFeedback
                )
            }

            item {
                SettingsRootSectionTitle(
                    title = stringResource(R.string.settings_section_share),
                    testTag = settingsShareSectionTag
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(FriendInviteR.string.friend_invite_button),
                    summary = null,
                    attentionCount = null,
                    testTag = settingsInviteFriendButtonTag,
                    isEnabled = uiState.friendInviteAvailability != SettingsFriendInviteAvailability.LOADING,
                    role = Role.Button,
                    onClick = onOpenFriendInvite
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_share_app_title),
                    summary = stringResource(R.string.settings_share_app_summary),
                    attentionCount = null,
                    testTag = settingsShareAppRowTag,
                    onClick = onShareApp
                )
            }

            item {
                SettingsRootSectionTitle(
                    title = stringResource(R.string.settings_section_account),
                    testTag = settingsAccountSectionTag
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_account_status_title),
                    summary = uiState.accountStatusTitle,
                    attentionCount = uiState.accountStatusAttentionCount,
                    testTag = settingsAccountStatusRowTag,
                    onClick = onOpenAccountStatus
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_root_current_workspace_title),
                    summary = uiState.currentWorkspaceName,
                    attentionCount = null,
                    testTag = settingsCurrentWorkspaceRowTag,
                    onClick = onOpenCurrentWorkspace
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_subscription_title),
                    summary = subscriptionUiState.planName,
                    attentionCount = null,
                    testTag = settingsSubscriptionRowTag,
                    onClick = onOpenSubscription
                )
            }

            item {
                SettingsRootSectionTitle(
                    title = stringResource(R.string.settings_section_style),
                    testTag = settingsStyleSectionTag
                )
            }

            if (uiState.canManageAccountPreferences) {
                item {
                    SettingsRootRow(
                        title = stringResource(R.string.settings_theme_title),
                        summary = stringResource(themeChoiceLabel(theme = uiState.theme)),
                        attentionCount = null,
                        testTag = settingsThemeRowTag,
                        onClick = onOpenTheme
                    )
                }

                item {
                    SettingsRootRow(
                        title = stringResource(R.string.settings_accent_title),
                        summary = null,
                        attentionCount = null,
                        testTag = settingsAccentColorRowTag,
                        onClick = onOpenAccentColor
                    )
                }

                item {
                    SettingsRootRow(
                        title = stringResource(R.string.settings_review_animations_title),
                        summary = if (uiState.reviewReactionAnimationsEnabled) {
                            stringResource(R.string.settings_common_on)
                        } else {
                            stringResource(R.string.settings_common_off)
                        },
                        attentionCount = null,
                        testTag = settingsReviewAnimationsRowTag,
                        onClick = onOpenReviewAnimations
                    )
                }
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_ai_chat_suggestions_title),
                    summary = if (uiState.aiChatComposerSuggestionsEnabled) {
                        stringResource(R.string.settings_common_on)
                    } else {
                        stringResource(R.string.settings_common_off)
                    },
                    attentionCount = null,
                    testTag = settingsAiChatSuggestionsRowTag,
                    onClick = onOpenAiChatSuggestions
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_app_icon_title),
                    summary = null,
                    attentionCount = null,
                    testTag = settingsAppIconRowTag,
                    onClick = onOpenAppIcon
                )
            }

            item {
                SettingsRootSectionTitle(
                    title = stringResource(R.string.settings_section_general),
                    testTag = settingsGeneralSectionTag
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_review_reminders_title),
                    summary = stringResource(R.string.settings_review_reminders_summary),
                    attentionCount = null,
                    testTag = settingsReviewRemindersRowTag,
                    onClick = onOpenReviewReminders
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_leaderboard_participation_title),
                    summary = stringResource(R.string.settings_leaderboard_participation_summary),
                    attentionCount = null,
                    testTag = settingsLeaderboardParticipationRowTag,
                    onClick = onOpenLeaderboardParticipation
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_language_title),
                    summary = stringResource(R.string.settings_language_summary),
                    attentionCount = null,
                    testTag = settingsLanguageRowTag,
                    onClick = onOpenLanguage
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_root_access_title),
                    summary = stringResource(R.string.settings_root_access_summary),
                    attentionCount = null,
                    testTag = settingsAccessRowTag,
                    onClick = onOpenAccess
                )
            }

            item {
                SettingsRootSectionTitle(
                    title = stringResource(R.string.settings_section_support),
                    testTag = settingsSupportSectionTag
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_root_feedback_title),
                    summary = stringResource(R.string.settings_root_feedback_summary),
                    attentionCount = null,
                    testTag = settingsFeedbackRowTag,
                    onClick = onOpenFeedback
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_account_support_title),
                    summary = null,
                    attentionCount = null,
                    testTag = settingsSupportRowTag,
                    onClick = onOpenSupport
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_account_legal_title),
                    summary = null,
                    attentionCount = null,
                    testTag = settingsLegalRowTag,
                    onClick = onOpenLegal
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_account_open_source_title),
                    summary = stringResource(R.string.settings_account_open_source_summary),
                    attentionCount = null,
                    testTag = settingsOpenSourceRowTag,
                    onClick = onOpenOpenSource
                )
            }

            item {
                SettingsRootSectionTitle(
                    title = stringResource(R.string.settings_section_advanced),
                    testTag = settingsAdvancedSectionTag
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_later_title),
                    summary = stringResource(R.string.settings_later_summary),
                    attentionCount = null,
                    testTag = settingsLaterRowTag,
                    onClick = { onOpenScheduling(SettingsSchedulingSection.LATER) }
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_practice_title),
                    summary = stringResource(R.string.settings_practice_summary),
                    attentionCount = null,
                    testTag = settingsPracticeRowTag,
                    onClick = { onOpenScheduling(SettingsSchedulingSection.PRACTICE) }
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_first_review_onboarding_title),
                    summary = stringResource(R.string.settings_first_review_onboarding_body),
                    attentionCount = null,
                    testTag = settingsFirstReviewOnboardingRowTag,
                    onClick = onOpenFirstReviewOnboarding
                )
            }

            if (uiState.firstCardAdditionOnboardingCompleted != null) {
                item {
                    SettingsRootRow(
                        title = stringResource(R.string.settings_first_card_addition_title),
                        summary = stringResource(R.string.settings_first_card_addition_body),
                        attentionCount = null,
                        testTag = settingsFirstCardAdditionOnboardingRowTag,
                        onClick = onOpenFirstCardAdditionOnboarding
                    )
                }
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_own_openai_key_title),
                    summary = if (uiState.ownOpenAiKeyEnabled) {
                        stringResource(R.string.settings_common_on)
                    } else {
                        stringResource(R.string.settings_common_off)
                    },
                    attentionCount = null,
                    testTag = settingsOwnOpenAiKeyRowTag,
                    onClick = onOpenOwnOpenAiKey
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_scheduling_title),
                    summary = stringResource(R.string.settings_scheduling_summary),
                    attentionCount = null,
                    testTag = settingsSchedulingRowTag,
                    onClick = { onOpenScheduling(SettingsSchedulingSection.WORKSPACE) }
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_account_agent_connections_title),
                    summary = stringResource(R.string.settings_account_agent_connections_summary),
                    attentionCount = null,
                    testTag = settingsAgentConnectionsRowTag,
                    onClick = onOpenAgentConnections
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_server_title),
                    summary = stringResource(R.string.settings_server_summary),
                    attentionCount = null,
                    testTag = settingsServerRowTag,
                    onClick = onOpenServer
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_device_diagnostics_title),
                    summary = null,
                    attentionCount = null,
                    testTag = settingsDeviceDiagnosticsRowTag,
                    onClick = onOpenDeviceDiagnostics
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_product_analytics_title),
                    summary = if (uiState.productAnalyticsEnabled) {
                        stringResource(R.string.settings_common_on)
                    } else {
                        stringResource(R.string.settings_common_off)
                    },
                    attentionCount = null,
                    testTag = settingsProductAnalyticsRowTag,
                    onClick = onOpenProductAnalytics
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_reset_study_progress_title),
                    summary = stringResource(R.string.settings_workspace_reset_body),
                    attentionCount = null,
                    testTag = settingsResetStudyProgressRowTag,
                    onClick = onOpenResetStudyProgress
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_delete_current_workspace_title),
                    summary = stringResource(R.string.settings_workspace_delete_body),
                    attentionCount = null,
                    testTag = settingsDeleteCurrentWorkspaceRowTag,
                    onClick = onOpenDeleteCurrentWorkspace
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_account_danger_zone_dialog_title),
                    summary = stringResource(R.string.settings_account_danger_zone_body),
                    attentionCount = null,
                    testTag = settingsDeleteAccountRowTag,
                    onClick = onOpenDeleteAccount
                )
            }

            if (uiState.isTestModeEnabled) {
                item {
                    SettingsRootRow(
                        title = stringResource(R.string.settings_root_test_title),
                        summary = stringResource(R.string.settings_root_test_summary),
                        attentionCount = null,
                        testTag = settingsTestRowTag,
                        onClick = onOpenTest
                    )
                }
            }
        }
    }
}

@Composable
private fun SettingsRootSectionTitle(title: String, testTag: String) {
    Box(modifier = Modifier.testTag(tag = testTag)) {
        SectionTitle(text = title)
    }
}

@Composable
private fun SettingsRootRow(
    title: String,
    summary: String?,
    attentionCount: Int?,
    testTag: String,
    onClick: () -> Unit
) {
    SettingsRootRow(
        title = title,
        summary = summary,
        attentionCount = attentionCount,
        testTag = testTag,
        isEnabled = true,
        role = null,
        onClick = onClick
    )
}

@Composable
private fun SettingsRootRow(
    title: String,
    summary: String?,
    attentionCount: Int?,
    testTag: String,
    isEnabled: Boolean,
    role: Role?,
    onClick: () -> Unit
) {
    val supportingContent: (@Composable () -> Unit)? = summary?.let { rowSummary ->
        {
            Text(rowSummary)
        }
    }
    val positiveAttentionCount: Int? = attentionCount?.takeIf { count -> count > 0 }
    val trailingContent: (@Composable () -> Unit)? = if (positiveAttentionCount == null) {
        null
    } else {
        val badgeCount: Int = positiveAttentionCount
        {
            SettingsAttentionBadge(count = badgeCount)
        }
    }
    val colors: ListItemColors = ListItemDefaults.colors()

    Card(
        modifier = Modifier
            .fillMaxWidth()
            .testTag(tag = testTag)
            .clickable(enabled = isEnabled, role = role, onClick = onClick)
    ) {
        ListItem(
            content = {
                Text(title)
            },
            supportingContent = supportingContent,
            trailingContent = trailingContent,
            colors = if (isEnabled) {
                colors
            } else {
                colors.copy(
                    contentColor = colors.disabledContentColor,
                    supportingContentColor = colors.disabledContentColor
                )
            }
        )
    }
}

@Composable
fun SettingsPlaceholderRoute(title: String, body: String) {
    LazyColumn(
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
        modifier = Modifier.fillMaxSize()
    ) {
        item {
            Card(modifier = Modifier.fillMaxWidth()) {
                Text(
                    text = title,
                    style = MaterialTheme.typography.headlineSmall,
                    modifier = Modifier.padding(start = 16.dp, top = 16.dp, end = 16.dp)
                )
                Text(
                    text = body,
                    style = MaterialTheme.typography.bodyLarge,
                    modifier = Modifier.padding(16.dp)
                )
            }
        }
    }
}
