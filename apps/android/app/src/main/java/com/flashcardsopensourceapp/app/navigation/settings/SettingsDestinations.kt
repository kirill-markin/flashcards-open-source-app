package com.flashcardsopensourceapp.app.navigation.settings

import androidx.navigation.NavBackStackEntry
import com.flashcardsopensourceapp.app.navigation.SettingsDestination
import com.flashcardsopensourceapp.app.navigation.ai.AiChatCustomInstructionsDestination
import com.flashcardsopensourceapp.app.navigation.isWithinRoutePrefix
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsStyleEntryPoint
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.feature.settings.access.AccessCapability

internal data object SettingsRootGraph {
    const val route: String = "settings/root"
}

internal data object SettingsAccountAuthGraph {
    const val route: String = "settings/account/auth/graph"
}

internal data object SettingsAccessGraph {
    const val route: String = "settings/access/graph"
}

data object SettingsSubscriptionDestination {
    const val route: String = "settings/subscription"
}

data object SettingsCurrentWorkspaceDestination {
    const val route: String = "settings/current-workspace"
}

data object SettingsOfflineMediaDestination {
    const val route: String = "settings/offline-media"
}

data object SettingsLanguageDestination {
    const val route: String = "settings/language"
}

internal fun settingsAnalyticsSurface(route: String, entry: NavBackStackEntry): AnalyticsSurface? {
    if (route.isWithinRoutePrefix(SettingsAccountSignInEmailDestination.routePrefix)) {
        return AnalyticsSurface.SIGNIN
    }
    return when (route) {
        SettingsDestination.route -> AnalyticsSurface.SETTINGS
        SettingsSubscriptionDestination.route -> AnalyticsSurface.SETTINGS_SUBSCRIPTION
        SettingsCurrentWorkspaceDestination.route -> AnalyticsSurface.SETTINGS_CURRENT_WORKSPACE
        AiChatCustomInstructionsDestination.SETTINGS.route,
        AiChatCustomInstructionsDestination.AI.route -> AnalyticsSurface.SETTINGS_CHAT_INSTRUCTIONS
        SettingsThemeDestination.route -> AnalyticsStyleEntryPoint.THEME.screen
        SettingsAccentColorDestination.route -> AnalyticsStyleEntryPoint.ACCENT_COLOR.screen
        SettingsAccentTextColorDestination.route -> AnalyticsStyleEntryPoint.ACCENT_TEXT_COLOR.screen
        SettingsReviewAnimationsDestination.route -> AnalyticsStyleEntryPoint.REVIEW_ANIMATIONS.screen
        SettingsAiChatSuggestionsDestination.route -> AnalyticsStyleEntryPoint.AI_CHAT_SUGGESTIONS.screen
        SettingsAppIconDestination.route -> AnalyticsStyleEntryPoint.APP_ICON.screen
        SettingsLaterDestination.route -> AnalyticsSurface.SETTINGS_LATER
        SettingsPracticeDestination.route -> AnalyticsSurface.SETTINGS_PRACTICE
        SettingsOwnOpenAiKeyDestination.route -> AnalyticsSurface.SETTINGS_OWN_OPENAI_KEY
        SettingsLeaderboardParticipationDestination.route -> AnalyticsSurface.SETTINGS_LEADERBOARD_PARTICIPATION
        SettingsProductAnalyticsDestination.route -> AnalyticsSurface.SETTINGS_ANALYTICS
        SettingsOfflineMediaDestination.route -> AnalyticsSurface.SETTINGS_OFFLINE_MEDIA
        SettingsLanguageDestination.route -> AnalyticsSurface.SETTINGS_LANGUAGE
        SettingsFeedbackDestination.route -> AnalyticsSurface.SETTINGS_FEEDBACK
        SettingsDeviceDestination.route -> AnalyticsSurface.SETTINGS_DEVICE
        SettingsAccessDestination.route -> AnalyticsSurface.SETTINGS_ACCESS
        SettingsAccessDetailDestination.routePattern -> entry.accessCapability().analyticsSurface
        SettingsNotificationsDestination.route -> AnalyticsSurface.SETTINGS_NOTIFICATIONS
        SettingsWorkspaceSchedulerDestination.route -> AnalyticsSurface.SETTINGS_SCHEDULING
        SettingsAccountStatusDestination.route -> AnalyticsSurface.SETTINGS_ACCOUNT
        SettingsAccountMethodsDestination.route -> AnalyticsSurface.SETTINGS_ACCOUNT_METHODS
        SettingsAccountLegalDestination.route -> AnalyticsSurface.SETTINGS_LEGAL
        SettingsAccountSupportDestination.route -> AnalyticsSurface.SETTINGS_SUPPORT
        SettingsAccountOpenSourceDestination.route -> AnalyticsSurface.SETTINGS_OPEN_SOURCE
        SettingsAccountServerDestination.route -> AnalyticsSurface.SETTINGS_SERVER
        SettingsAccountAgentConnectionsDestination.route -> AnalyticsSurface.SETTINGS_AGENT_CONNECTIONS
        SettingsAccountDangerZoneDestination.route -> AnalyticsSurface.SETTINGS_DANGER_ZONE
        SettingsWorkspaceResetStudyProgressDestination.route -> AnalyticsSurface.SETTINGS_RESET_STUDY_PROGRESS
        SettingsWorkspaceDeleteCurrentDestination.route -> AnalyticsSurface.SETTINGS_DELETE_CURRENT_WORKSPACE
        SettingsFirstReviewOnboardingDestination.route -> AnalyticsSurface.SETTINGS_FIRST_REVIEW_ONBOARDING
        SettingsFirstCardAdditionOnboardingDestination.route -> AnalyticsSurface.SETTINGS_FIRST_CARD_ADDITION_ONBOARDING
        else -> null
    }
}

data object SettingsThemeDestination {
    const val route: String = "settings/theme"
}

data object SettingsAccentColorDestination {
    const val route: String = "settings/accent-color"
}

data object SettingsAccentTextColorDestination {
    const val route: String = "settings/accent-text-color"
}

data object SettingsReviewAnimationsDestination {
    const val route: String = "settings/review-animations"
}

data object SettingsLaterDestination {
    const val route: String = "settings/later"
}

data object SettingsPracticeDestination {
    const val route: String = "settings/practice"
}

data object SettingsAiChatSuggestionsDestination {
    const val route: String = "settings/ai-chat-suggestions"
}

data object SettingsAppIconDestination {
    const val route: String = "settings/app-icon"
}

data object SettingsOwnOpenAiKeyDestination {
    const val route: String = "settings/own-openai-key"
}

data object SettingsLeaderboardParticipationDestination {
    const val route: String = "settings/leaderboard-participation"
}

data object SettingsProductAnalyticsDestination {
    const val route: String = "settings/product-analytics"
}

data object SettingsFeedbackDestination {
    const val route: String = "settings/feedback"
}

data object SettingsWorkspaceSchedulerDestination {
    const val route: String = "settings/scheduling"
}

data object SettingsNotificationsDestination {
    const val route: String = "settings/review-reminders"
}

data object SettingsWorkspaceResetStudyProgressDestination {
    const val route: String = "settings/workspace/reset-study-progress"
}

data object SettingsWorkspaceDeleteCurrentDestination {
    const val route: String = "settings/workspace/delete-current"
}

data object SettingsAccountServerDestination {
    const val route: String = "settings/server"
}

data object SettingsAccountMethodsDestination {
    const val route: String = "settings/account-methods"
}

data object SettingsAccountStatusDestination {
    const val route: String = "settings/account-status"
}

/**
 * Start destination of [SettingsAccountAuthGraph]. It lives under a `settings/` path but is opened
 * from settings, the progress screen, the AI screen and the after-review guest prompt alike, so the
 * surface that owns the tapped control rides along as an optional query argument and ends up on the
 * graph's back stack entry, which is where `signin_failed` reads it from.
 */
data object SettingsAccountSignInEmailDestination {
    const val routePrefix: String = "settings/account/sign-in"
    const val routeArgument: String = "origin"
    const val routePattern: String = "$routePrefix?$routeArgument={$routeArgument}"

    fun createRoute(origin: AnalyticsSurface): String {
        return "$routePrefix?$routeArgument=${origin.wireValue}"
    }
}

data object SettingsAccountSignInCodeDestination {
    const val route: String = "${SettingsAccountSignInEmailDestination.routePrefix}/code"
}

data object SettingsAccountPostAuthDestination {
    const val route: String = "${SettingsAccountSignInEmailDestination.routePrefix}/post-auth"
}

data object SettingsAccountLegalDestination {
    const val route: String = "settings/legal"
}

data object SettingsAccountSupportDestination {
    const val route: String = "settings/support"
}

data object SettingsAccountOpenSourceDestination {
    const val route: String = "settings/open-source"
}

data object SettingsAccountAgentConnectionsDestination {
    const val route: String = "settings/agent-connections"
}

data object SettingsAccountDangerZoneDestination {
    const val route: String = "settings/delete-account"
}

data object SettingsDeviceDestination {
    const val route: String = "settings/device"
}

data object SettingsAccessDestination {
    const val route: String = "settings/access"
}

data object SettingsTestDestination {
    const val route: String = "settings/test"
}

data object SettingsTestAnimationsDestination {
    const val route: String = "settings/test/animations"
}

data object SettingsNotificationDiagnosticsDestination {
    const val route: String = "settings/test/notification-diagnostics"
}

data object SettingsLocalSyncDiagnosticsDestination {
    const val route: String = "settings/test/local-sync-diagnostics"
}

internal fun NavBackStackEntry.accessCapability(): AccessCapability {
    val argument = requireNotNull(arguments?.getString(SettingsAccessDetailDestination.routeArgument)) {
        "Access detail route requires capability."
    }
    return AccessCapability.valueOf(argument.uppercase())
}

internal val AccessCapability.analyticsSurface: AnalyticsSurface
    get() = when (this) {
        AccessCapability.CAMERA -> AnalyticsSurface.SETTINGS_ACCESS_CAMERA
        AccessCapability.MICROPHONE -> AnalyticsSurface.SETTINGS_ACCESS_MICROPHONE
        AccessCapability.PHOTOS -> AnalyticsSurface.SETTINGS_ACCESS_PHOTO_LIBRARY
        AccessCapability.FILES -> AnalyticsSurface.SETTINGS_ACCESS_DETAIL
    }

data object SettingsAccessDetailDestination {
    const val routePrefix: String = "settings/access/detail"
    const val routeArgument: String = "capability"
    const val routePattern: String = "$routePrefix/{$routeArgument}"

    fun createRoute(capability: String): String {
        return "$routePrefix/$capability"
    }
}

data object SettingsFirstReviewOnboardingDestination {
    const val route: String = "settings/first-review-onboarding"
}

data object SettingsFirstCardAdditionOnboardingDestination {
    const val route: String = "settings/first-card-addition-onboarding"
}
