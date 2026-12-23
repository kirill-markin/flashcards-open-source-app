package com.flashcardsopensourceapp.feature.settings

import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material3.Card
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ProvideTextStyle
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SegmentedListItem
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsStyleEntryPoint
import com.flashcardsopensourceapp.core.ui.R as CoreR
import com.flashcardsopensourceapp.core.ui.theme.FlashcardsAppearance
import com.flashcardsopensourceapp.core.ui.theme.LocalFlashcardsAppearance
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

@OptIn(ExperimentalMaterial3Api::class, ExperimentalMaterial3ExpressiveApi::class)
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
                expandedHeight = if (onBack == null) 80.dp else TopAppBarDefaults.TopAppBarExpandedHeight,
                title = {
                    if (onBack == null) {
                        Text(
                            text = title,
                            style = MaterialTheme.typography.headlineLargeEmphasized,
                            fontWeight = FontWeight.Bold
                        )
                    } else {
                        Text(title)
                    }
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

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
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
    onOpenOfflineMedia: () -> Unit,
    onOpenReviewReminders: () -> Unit,
    onOpenReviewAnimations: () -> Unit,
    onOpenTheme: () -> Unit,
    onOpenAccentColor: () -> Unit,
    onOpenAccentTextColor: () -> Unit,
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
    val styles = LocalSettingsStyles.current
    val accountStyleRowCount = if (uiState.canManageAccountPreferences) 4 else 0
    val styleGroupSize = accountStyleRowCount + 2
    val firstCardOnboardingRowCount = if (uiState.firstCardAdditionOnboardingCompleted != null) 1 else 0
    val advancedGroupSize = 12 + firstCardOnboardingRowCount + if (uiState.isTestModeEnabled) 1 else 0

    SettingsScreenScaffold(
        title = stringResource(R.string.settings_root_title),
        onBack = null,
        isBackEnabled = false
    ) { innerPadding ->
        LazyColumn(
            contentPadding = settingsScreenContentPadding(innerPadding = innerPadding),
            verticalArrangement = Arrangement.spacedBy(ListItemDefaults.SegmentedGap),
            modifier = Modifier
                .fillMaxSize()
                .testTag(tag = settingsRootScreenTag)
        ) {
            item {
                val value = if (styles.isFree || styles.stylesOnly) {
                    R.string.settings_premium_upgrade
                } else {
                    subscriptionUiState.premiumStatusResId
                }
                val trailingContent: (@Composable () -> Unit)? = value?.let { label ->
                    { Text(stringResource(label), fontWeight = FontWeight.Normal) }
                }
                SettingsRootRow(
                    title = stringResource(R.string.settings_premium_title),
                    titleStyle = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Normal),
                    summary = null,
                    trailingContent = trailingContent,
                    icon = R.drawable.ms_workspace_premium,
                    index = 0,
                    groupSize = 1,
                    testTag = settingsSubscriptionRowTag,
                    isEnabled = true,
                    role = Role.Button,
                    marker = if (styles.isFree) StyleMarker.PREMIUM else StyleMarker.NONE,
                    onClick = onOpenSubscription
                )
            }

            item {
                SettingsRootSectionTitle(
                    title = stringResource(R.string.settings_section_feedback),
                    topPadding = 18.dp,
                    testTag = settingsFeedbackSectionTag
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_review_in_google_play_title),
                    summary = null,
                    attentionCount = null,
                    icon = R.drawable.ms_star_rate,
                    index = 0,
                    groupSize = 2,
                    testTag = settingsReviewAppRowTag,
                    onClick = onReviewApp
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_share_private_feedback_title),
                    summary = null,
                    attentionCount = null,
                    icon = R.drawable.ms_feedback,
                    index = 1,
                    groupSize = 2,
                    testTag = settingsPrivateFeedbackRowTag,
                    onClick = onOpenFeedback
                )
            }

            item {
                SettingsRootSectionTitle(
                    title = stringResource(R.string.settings_section_share),
                    topPadding = 18.dp,
                    testTag = settingsShareSectionTag
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(FriendInviteR.string.friend_invite_button),
                    titleStyle = MaterialTheme.typography.titleMedium,
                    summary = null,
                    trailingContent = null,
                    icon = R.drawable.ms_person_add,
                    index = 0,
                    groupSize = 2,
                    testTag = settingsInviteFriendButtonTag,
                    isEnabled = uiState.friendInviteAvailability != SettingsFriendInviteAvailability.LOADING,
                    role = Role.Button,
                    marker = StyleMarker.NONE,
                    onClick = onOpenFriendInvite
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_share_app_title),
                    summary = stringResource(R.string.settings_share_app_summary),
                    attentionCount = null,
                    icon = R.drawable.ms_share,
                    index = 1,
                    groupSize = 2,
                    testTag = settingsShareAppRowTag,
                    onClick = onShareApp
                )
            }

            item {
                SettingsRootSectionTitle(
                    title = stringResource(R.string.settings_section_account),
                    topPadding = 18.dp,
                    testTag = settingsAccountSectionTag
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_account_status_title),
                    summary = uiState.accountStatusTitle,
                    attentionCount = uiState.accountStatusAttentionCount,
                    icon = R.drawable.ms_account_circle,
                    index = 0,
                    groupSize = 2,
                    testTag = settingsAccountStatusRowTag,
                    onClick = onOpenAccountStatus
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_root_current_workspace_title),
                    summary = uiState.currentWorkspaceName,
                    attentionCount = null,
                    icon = R.drawable.ms_workspaces,
                    index = 1,
                    groupSize = 2,
                    testTag = settingsCurrentWorkspaceRowTag,
                    onClick = onOpenCurrentWorkspace
                )
            }

            item {
                SettingsRootSectionTitle(
                    title = stringResource(R.string.settings_section_style),
                    topPadding = 18.dp,
                    testTag = settingsStyleSectionTag
                )
            }

            if (uiState.canManageAccountPreferences) {
                item {
                    SettingsRootRow(
                        title = stringResource(R.string.settings_theme_title),
                        titleStyle = MaterialTheme.typography.titleMedium,
                        summary = stringResource(themeChoiceLabel(theme = uiState.theme)),
                        trailingContent = null,
                        icon = null,
                        index = 0,
                        groupSize = styleGroupSize,
                        testTag = settingsThemeRowTag,
                        isEnabled = true,
                        role = Role.Button,
                        marker = styles.marker(AnalyticsStyleEntryPoint.THEME),
                        onClick = onOpenTheme
                    )
                }

                item {
                    SettingsRootRow(
                        title = stringResource(R.string.settings_accent_title),
                        titleStyle = MaterialTheme.typography.titleMedium,
                        summary = null,
                        trailingContent = null,
                        icon = null,
                        index = 1,
                        groupSize = styleGroupSize,
                        testTag = settingsAccentColorRowTag,
                        isEnabled = true,
                        role = Role.Button,
                        marker = styles.marker(AnalyticsStyleEntryPoint.ACCENT_COLOR),
                        onClick = onOpenAccentColor
                    )
                }

                item {
                    SettingsRootRow(
                        title = stringResource(R.string.settings_accent_text_title),
                        titleStyle = MaterialTheme.typography.titleMedium,
                        summary = null,
                        trailingContent = null,
                        icon = null,
                        index = 2,
                        groupSize = styleGroupSize,
                        testTag = settingsAccentTextColorRowTag,
                        isEnabled = true,
                        role = Role.Button,
                        marker = styles.marker(AnalyticsStyleEntryPoint.ACCENT_TEXT_COLOR),
                        onClick = onOpenAccentTextColor
                    )
                }

                item {
                    SettingsRootRow(
                        title = stringResource(R.string.settings_review_animations_title),
                        titleStyle = MaterialTheme.typography.titleMedium,
                        summary = if (uiState.reviewReactionAnimationsEnabled) {
                            stringResource(R.string.settings_common_on)
                        } else {
                            stringResource(R.string.settings_common_off)
                        },
                        trailingContent = null,
                        icon = null,
                        index = 3,
                        groupSize = styleGroupSize,
                        testTag = settingsReviewAnimationsRowTag,
                        isEnabled = true,
                        role = Role.Button,
                        marker = styles.marker(AnalyticsStyleEntryPoint.REVIEW_ANIMATIONS),
                        onClick = onOpenReviewAnimations
                    )
                }
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_ai_chat_suggestions_title),
                    titleStyle = MaterialTheme.typography.titleMedium,
                    summary = if (uiState.aiChatComposerSuggestionsEnabled) {
                        stringResource(R.string.settings_common_on)
                    } else {
                        stringResource(R.string.settings_common_off)
                    },
                    trailingContent = null,
                    icon = null,
                    index = accountStyleRowCount,
                    groupSize = styleGroupSize,
                    testTag = settingsAiChatSuggestionsRowTag,
                    isEnabled = true,
                    role = Role.Button,
                    marker = styles.marker(AnalyticsStyleEntryPoint.AI_CHAT_SUGGESTIONS),
                    onClick = onOpenAiChatSuggestions
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_app_icon_title),
                    titleStyle = MaterialTheme.typography.titleMedium,
                    summary = null,
                    trailingContent = null,
                    icon = null,
                    index = accountStyleRowCount + 1,
                    groupSize = styleGroupSize,
                    testTag = settingsAppIconRowTag,
                    isEnabled = true,
                    role = Role.Button,
                    marker = styles.marker(AnalyticsStyleEntryPoint.APP_ICON),
                    onClick = onOpenAppIcon
                )
            }

            stylePreviewItem(styles, field = null)

            item {
                SettingsRootSectionTitle(
                    title = stringResource(R.string.settings_section_general),
                    topPadding = 18.dp,
                    testTag = settingsGeneralSectionTag
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_review_reminders_title),
                    summary = stringResource(R.string.settings_review_reminders_summary),
                    attentionCount = null,
                    icon = null,
                    index = 0,
                    groupSize = 5,
                    testTag = settingsReviewRemindersRowTag,
                    onClick = onOpenReviewReminders
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_leaderboard_participation_title),
                    summary = stringResource(R.string.settings_leaderboard_participation_summary),
                    attentionCount = null,
                    icon = null,
                    index = 1,
                    groupSize = 5,
                    testTag = settingsLeaderboardParticipationRowTag,
                    onClick = onOpenLeaderboardParticipation
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_language_title),
                    summary = stringResource(R.string.settings_language_summary),
                    attentionCount = null,
                    icon = null,
                    index = 2,
                    groupSize = 5,
                    testTag = settingsLanguageRowTag,
                    onClick = onOpenLanguage
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_root_access_title),
                    summary = stringResource(R.string.settings_root_access_summary),
                    attentionCount = null,
                    icon = null,
                    index = 3,
                    groupSize = 5,
                    testTag = settingsAccessRowTag,
                    onClick = onOpenAccess
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(CoreR.string.offline_media_title),
                    summary = null,
                    attentionCount = null,
                    icon = null,
                    index = 4,
                    groupSize = 5,
                    testTag = settingsOfflineMediaRowTag,
                    onClick = onOpenOfflineMedia
                )
            }

            item {
                SettingsRootSectionTitle(
                    title = stringResource(R.string.settings_section_support),
                    topPadding = 18.dp,
                    testTag = settingsSupportSectionTag
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_root_feedback_title),
                    summary = stringResource(R.string.settings_root_feedback_summary),
                    attentionCount = null,
                    icon = null,
                    index = 0,
                    groupSize = 4,
                    testTag = settingsFeedbackRowTag,
                    onClick = onOpenFeedback
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_account_support_title),
                    summary = null,
                    attentionCount = null,
                    icon = null,
                    index = 1,
                    groupSize = 4,
                    testTag = settingsSupportRowTag,
                    onClick = onOpenSupport
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_account_legal_title),
                    summary = null,
                    attentionCount = null,
                    icon = null,
                    index = 2,
                    groupSize = 4,
                    testTag = settingsLegalRowTag,
                    onClick = onOpenLegal
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_account_open_source_title),
                    summary = stringResource(R.string.settings_account_open_source_summary),
                    attentionCount = null,
                    icon = null,
                    index = 3,
                    groupSize = 4,
                    testTag = settingsOpenSourceRowTag,
                    onClick = onOpenOpenSource
                )
            }

            item {
                SettingsRootSectionTitle(
                    title = stringResource(R.string.settings_section_advanced),
                    topPadding = 18.dp,
                    testTag = settingsAdvancedSectionTag
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_later_title),
                    summary = stringResource(R.string.settings_later_summary),
                    attentionCount = null,
                    icon = null,
                    index = 0,
                    groupSize = advancedGroupSize,
                    testTag = settingsLaterRowTag,
                    onClick = { onOpenScheduling(SettingsSchedulingSection.LATER) }
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_practice_title),
                    summary = stringResource(R.string.settings_practice_summary),
                    attentionCount = null,
                    icon = null,
                    index = 1,
                    groupSize = advancedGroupSize,
                    testTag = settingsPracticeRowTag,
                    onClick = { onOpenScheduling(SettingsSchedulingSection.PRACTICE) }
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_first_review_onboarding_title),
                    summary = stringResource(R.string.settings_first_review_onboarding_body),
                    attentionCount = null,
                    icon = null,
                    index = 2,
                    groupSize = advancedGroupSize,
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
                        icon = null,
                        index = 3,
                        groupSize = advancedGroupSize,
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
                    icon = null,
                    index = 3 + firstCardOnboardingRowCount,
                    groupSize = advancedGroupSize,
                    testTag = settingsOwnOpenAiKeyRowTag,
                    onClick = onOpenOwnOpenAiKey
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_scheduling_title),
                    summary = stringResource(R.string.settings_scheduling_summary),
                    attentionCount = null,
                    icon = null,
                    index = 4 + firstCardOnboardingRowCount,
                    groupSize = advancedGroupSize,
                    testTag = settingsSchedulingRowTag,
                    onClick = { onOpenScheduling(SettingsSchedulingSection.WORKSPACE) }
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_account_agent_connections_title),
                    summary = stringResource(R.string.settings_account_agent_connections_summary),
                    attentionCount = null,
                    icon = null,
                    index = 5 + firstCardOnboardingRowCount,
                    groupSize = advancedGroupSize,
                    testTag = settingsAgentConnectionsRowTag,
                    onClick = onOpenAgentConnections
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_server_title),
                    summary = stringResource(R.string.settings_server_summary),
                    attentionCount = null,
                    icon = null,
                    index = 6 + firstCardOnboardingRowCount,
                    groupSize = advancedGroupSize,
                    testTag = settingsServerRowTag,
                    onClick = onOpenServer
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_device_diagnostics_title),
                    summary = null,
                    attentionCount = null,
                    icon = null,
                    index = 7 + firstCardOnboardingRowCount,
                    groupSize = advancedGroupSize,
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
                    icon = null,
                    index = 8 + firstCardOnboardingRowCount,
                    groupSize = advancedGroupSize,
                    testTag = settingsProductAnalyticsRowTag,
                    onClick = onOpenProductAnalytics
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_reset_study_progress_title),
                    summary = stringResource(R.string.settings_workspace_reset_body),
                    attentionCount = null,
                    icon = null,
                    index = 9 + firstCardOnboardingRowCount,
                    groupSize = advancedGroupSize,
                    testTag = settingsResetStudyProgressRowTag,
                    onClick = onOpenResetStudyProgress
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_delete_current_workspace_title),
                    summary = stringResource(R.string.settings_workspace_delete_body),
                    attentionCount = null,
                    icon = null,
                    index = 10 + firstCardOnboardingRowCount,
                    groupSize = advancedGroupSize,
                    testTag = settingsDeleteCurrentWorkspaceRowTag,
                    onClick = onOpenDeleteCurrentWorkspace
                )
            }

            item {
                SettingsRootRow(
                    title = stringResource(R.string.settings_account_danger_zone_dialog_title),
                    summary = stringResource(R.string.settings_account_danger_zone_body),
                    attentionCount = null,
                    icon = null,
                    index = 11 + firstCardOnboardingRowCount,
                    groupSize = advancedGroupSize,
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
                        icon = null,
                        index = 12 + firstCardOnboardingRowCount,
                        groupSize = advancedGroupSize,
                        testTag = settingsTestRowTag,
                        onClick = onOpenTest
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
private fun SettingsRootSectionTitle(title: String, topPadding: Dp, testTag: String) {
    Text(
        text = title,
        style = MaterialTheme.typography.titleSmallEmphasized,
        color = when (LocalFlashcardsAppearance.current) {
            FlashcardsAppearance.DARK -> MaterialTheme.colorScheme.secondary
            FlashcardsAppearance.LIGHT -> MaterialTheme.colorScheme.onSurfaceVariant
        },
        modifier = Modifier
            .testTag(tag = testTag)
            .padding(start = 12.dp, top = topPadding, end = 12.dp, bottom = 10.dp)
            .semantics { heading() }
    )
}

@Composable
private fun SettingsRootRow(
    title: String,
    summary: String?,
    attentionCount: Int?,
    @DrawableRes icon: Int?,
    index: Int,
    groupSize: Int,
    testTag: String,
    onClick: () -> Unit
) {
    val trailingContent: (@Composable () -> Unit)? = attentionCount?.takeIf { it > 0 }?.let { count ->
        { SettingsAttentionBadge(count = count) }
    }
    SettingsRootRow(
        title = title,
        titleStyle = MaterialTheme.typography.titleMedium,
        summary = summary,
        trailingContent = trailingContent,
        icon = icon,
        index = index,
        groupSize = groupSize,
        testTag = testTag,
        isEnabled = true,
        role = null,
        marker = StyleMarker.NONE,
        onClick = onClick
    )
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
private fun SettingsRootRow(
    title: String,
    titleStyle: TextStyle,
    summary: String?,
    trailingContent: (@Composable () -> Unit)?,
    @DrawableRes icon: Int?,
    index: Int,
    groupSize: Int,
    testTag: String,
    isEnabled: Boolean,
    role: Role?,
    marker: StyleMarker,
    onClick: () -> Unit
) {
    val supportingContent: (@Composable () -> Unit)? = summary?.let { rowSummary ->
        {
            Text(rowSummary)
        }
    }
    val leadingContent: (@Composable () -> Unit)? = icon?.let { rowIcon ->
        {
            Icon(
                painter = painterResource(id = rowIcon),
                contentDescription = null,
                modifier = Modifier.size(24.dp)
            )
        }
    }

    SegmentedListItem(
        onClick = onClick,
        modifier = Modifier
            .fillMaxWidth()
            .testTag(tag = testTag)
            .semantics { if (role != null) this.role = role },
        enabled = isEnabled,
        shapes = ListItemDefaults.segmentedShapes(index, groupSize),
        colors = ListItemDefaults.segmentedColors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 16.dp),
        leadingContent = leadingContent,
        supportingContent = supportingContent,
        trailingContent = trailingContent
    ) {
        ProvideTextStyle(titleStyle) {
            StyleLabel(title, marker)
        }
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
