package com.flashcardsopensourceapp.feature.settings

import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsStyleEntryPoint
import com.flashcardsopensourceapp.data.local.model.sync.ReviewTimingPreferences
import com.flashcardsopensourceapp.data.local.model.sync.ReviewTimingStatus
import com.flashcardsopensourceapp.feature.settings.theme.ThemeChoice

enum class SettingsSchedulingSection {
    LATER,
    PRACTICE,
    WORKSPACE
}

data class ReviewTimingUiState(
    val preferences: ReviewTimingPreferences,
    val status: ReviewTimingStatus
)

enum class SettingsFriendInviteAvailability {
    LOADING,
    AVAILABLE,
    SIGN_IN_REQUIRED
}

data class SettingsStyleUiState(
    val isFree: Boolean,
    val stylesOnly: Boolean,
    val changed: Set<AnalyticsStyleEntryPoint>,
    val manualAccentTextSample: String?,
    val previewPanel: (@Composable (field: AnalyticsStyleEntryPoint?, resetEditor: () -> Unit) -> Unit)?
)

val LocalSettingsStyles = compositionLocalOf {
    SettingsStyleUiState(
        isFree = false,
        stylesOnly = false,
        changed = emptySet(),
        manualAccentTextSample = null,
        previewPanel = null
    )
}

data class SettingsUiState(
    val currentWorkspaceName: String,
    val workspaceName: String,
    val cardCount: Int,
    val deckCount: Int,
    val storageLabel: String,
    val syncStatusText: String,
    val accountStatusTitle: String,
    val accountStatusAttentionCount: Int,
    val friendInviteAvailability: SettingsFriendInviteAvailability,
    val theme: ThemeChoice,
    val reviewReactionAnimationsEnabled: Boolean,
    /** The resolved answer the switch shows: an unanswered account reads as on. */
    val productAnalyticsEnabled: Boolean,
    val firstReviewOnboardingCompleted: Boolean?,
    val firstCardAdditionOnboardingCompleted: Boolean?,
    val aiChatComposerSuggestionsEnabled: Boolean,
    val ownOpenAiKeyEnabled: Boolean,
    val canManageAccountPreferences: Boolean,
    val isTestModeEnabled: Boolean
)
