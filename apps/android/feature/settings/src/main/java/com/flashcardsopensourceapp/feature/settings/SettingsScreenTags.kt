package com.flashcardsopensourceapp.feature.settings

const val settingsSubscriptionRowTag: String = "settings_row_subscription"
const val settingsAccountStatusRowTag: String = "settings_row_account_status"
const val settingsInviteFriendButtonTag: String = "settings_invite_friend_button"
const val settingsShareAppRowTag: String = "settings_row_share_app"
const val settingsReviewAppRowTag: String = "settings_row_review_app"
const val settingsPrivateFeedbackRowTag: String = "settings_row_private_feedback"
const val settingsInviteFriendDisplayNameFieldTag: String = "settings_invite_friend_display_name_field"
const val settingsCurrentWorkspaceRowTag: String = "settings_row_current_workspace"
const val settingsReviewRemindersRowTag: String = "settings_row_review_reminders"
const val settingsReviewAnimationsRowTag: String = "settings_row_review_animations"
const val settingsAiChatSuggestionsRowTag: String = "settings_row_ai_chat_suggestions"
const val settingsAppIconRowTag: String = "settings_row_app_icon"
const val settingsOwnOpenAiKeyRowTag: String = "settings_row_own_openai_key"
const val settingsLeaderboardParticipationRowTag: String = "settings_row_leaderboard_participation"
const val settingsProductAnalyticsRowTag: String = "settings_row_product_analytics"
const val settingsLanguageRowTag: String = "settings_row_language"
const val settingsAccessRowTag: String = "settings_row_access"
const val settingsFeedbackRowTag: String = "settings_row_feedback"
const val settingsLegalRowTag: String = "settings_row_legal"
const val settingsSupportRowTag: String = "settings_row_support"
const val settingsOpenSourceRowTag: String = "settings_row_open_source"
const val settingsSchedulingRowTag: String = "settings_row_scheduling"
const val settingsAgentConnectionsRowTag: String = "settings_row_agent_connections"
const val settingsServerRowTag: String = "settings_row_server"
const val settingsDeviceDiagnosticsRowTag: String = "settings_row_device_diagnostics"
const val settingsResetStudyProgressRowTag: String = "settings_row_reset_study_progress"
const val settingsDeleteCurrentWorkspaceRowTag: String = "settings_row_delete_current_workspace"
const val settingsDeleteAccountRowTag: String = "settings_row_delete_account"
const val settingsRootScreenTag: String = "settings_root_screen"
const val settingsShareSectionTag: String = "settings_section_share"
const val settingsFeedbackSectionTag: String = "settings_section_feedback"
const val settingsAccountSectionTag: String = "settings_section_account"
const val settingsStyleSectionTag: String = "settings_section_style"
const val settingsGeneralSectionTag: String = "settings_section_general"
const val settingsSupportSectionTag: String = "settings_section_support"
const val settingsAdvancedSectionTag: String = "settings_section_advanced"
const val settingsTestRowTag: String = "settings_row_test"
const val testSettingsScreenTag: String = "test_settings_screen"
const val testSettingsAnimationsRowTag: String = "test_settings_animations_row"
const val testSettingsTechnicalErrorRowTag: String = "test_settings_technical_error_row"
const val testSettingsNotificationDiagnosticsRowTag: String = "test_settings_notification_diagnostics_row"
const val testSettingsLocalSyncDiagnosticsRowTag: String = "test_settings_local_sync_diagnostics_row"
const val testSettingsReviewPromptsConfigTag: String = "test_settings_review_prompts_config"
const val testSettingsReviewPromptsResetRowTag: String = "test_settings_review_prompts_reset_row"

fun testSettingsReviewPromptRowTag(preview: TestReviewPromptPreview): String {
    return "test_settings_review_prompt_row_${preview.name.lowercase()}"
}
const val notificationDiagnosticsScreenTag: String = "notification_diagnostics_screen"
const val localSyncDiagnosticsScreenTag: String = "local_sync_diagnostics_screen"
const val localSyncDiagnosticsRefreshButtonTag: String = "local_sync_diagnostics_refresh_button"
const val localSyncDiagnosticsCopyButtonTag: String = "local_sync_diagnostics_copy_button"
const val settingsReviewAnimationsToggleTag: String = "settings_review_animations_toggle"
const val settingsAiChatSuggestionsToggleTag: String = "settings_ai_chat_suggestions_toggle"
const val settingsAppIconScreenTag: String = "settings_app_icon_screen"
const val settingsOwnOpenAiKeyToggleTag: String = "settings_own_openai_key_toggle"
const val settingsOwnOpenAiKeyFieldTag: String = "settings_own_openai_key_field"
const val settingsOwnOpenAiKeyMonthMessagesTag: String = "settings_own_openai_key_month_messages"
const val settingsLeaderboardParticipationToggleTag: String = "settings_leaderboard_participation_toggle"
const val settingsProductAnalyticsToggleTag: String = "settings_product_analytics_toggle"
const val workspaceExportScreenTag: String = "workspace_export_screen"
const val workspacePackageExportPreviewButtonTag: String = "workspace_package_export_preview_button"
const val workspaceAnkiExportAdvancedTag: String = "workspace_anki_export_advanced"
const val workspaceAnkiExportStudyProgressToggleTag: String = "workspace_anki_export_study_progress_toggle"
const val workspacePackageExportSaveButtonTag: String = "workspace_package_export_save_button"
const val workspacePackageExportShareButtonTag: String = "workspace_package_export_share_button"
const val workspacePackageExportErrorMessageTag: String = "workspace_package_export_error_message"
const val workspacePackageExportMetadataLabelFieldTag: String = "workspace_package_export_metadata_label_field"
const val workspacePackageExportMetadataAuthorFieldTag: String = "workspace_package_export_metadata_author_field"
const val workspacePackageExportMetadataCreatedAtFieldTag: String = "workspace_package_export_metadata_created_at_field"
const val workspacePackageExportMetadataSourceUrlFieldTag: String = "workspace_package_export_metadata_source_url_field"
const val workspacePackageExportMetadataCommentFieldTag: String = "workspace_package_export_metadata_comment_field"
const val workspacePackageExportCardSelectionTagToggleTagPrefix: String = "workspace_package_export_card_selection_tag_toggle:"
const val workspacePackageExportIncludedTagToggleTagPrefix: String = "workspace_package_export_included_tag_toggle:"
const val workspaceImportScreenTag: String = "workspace_import_screen"
const val workspaceImportChooseFileButtonTag: String = "workspace_import_choose_file_button"
const val workspaceImportAddImportTagToggleTag: String = "workspace_import_add_import_tag_toggle"
const val workspaceImportTagFieldTag: String = "workspace_import_tag_field"
const val workspaceImportConfirmButtonTag: String = "workspace_import_confirm_button"
const val workspaceImportErrorMessageTag: String = "workspace_import_error_message"
const val workspaceImportTagToggleTagPrefix: String = "workspace_import_tag_toggle:"

fun workspaceImportTagToggleTag(tag: String): String {
    return workspaceImportTagToggleTagPrefix + tag
}

fun workspacePackageExportCardSelectionTagToggleTag(tag: String): String {
    return workspacePackageExportCardSelectionTagToggleTagPrefix + tag
}

fun workspacePackageExportIncludedTagToggleTag(tag: String): String {
    return workspacePackageExportIncludedTagToggleTagPrefix + tag
}

const val settingsAccentColorRowTag: String = "settings.accentColor"
const val settingsAccentTextColorRowTag: String = "settings.accentTextColor"

const val settingsThemeRowTag: String = "settings.theme"
const val settingsThemeScreenTag: String = "settings.theme.screen"

fun settingsThemeOptionTag(theme: String): String {
    return "settings.theme.option." + theme
}

const val settingsFirstCardAdditionOnboardingRowTag: String = "settings_row_first_card_addition_onboarding"
const val settingsFirstCardAdditionOnboardingScreenTag: String = "settings_first_card_addition_onboarding_screen"
const val settingsFirstCardAdditionOnboardingToggleTag: String = "settings_first_card_addition_onboarding_toggle"
const val settingsFirstReviewOnboardingRowTag: String = "settings_row_first_review_onboarding"
const val settingsFirstReviewOnboardingScreenTag: String = "settings_first_review_onboarding_screen"
const val settingsFirstReviewOnboardingToggleTag: String = "settings_first_review_onboarding_toggle"
