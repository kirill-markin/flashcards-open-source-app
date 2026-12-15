import Foundation

enum LiveSmokeIdentifier {
    static let aiCompanionToggle: String = "ai.companion.toggle"
    static let aiCompanionBackButton: String = "ai.companion.back"
    static let uiTestLaunchPreparationStatus: String = "uiTest.launchPreparationStatus"
    static let cloudWorkspaceChooserScreen: String = "cloudSignIn.workspaceChooserScreen"
    static let cloudSignInScreen: String = "cloudSignIn.screen"
    static let cloudSignInInlineAuthError: String = "cloudSignIn.inlineAuthError"
    static let cloudSignInInlineAuthErrorMessage: String = "cloudSignIn.inlineAuthErrorMessage"
    static let cloudSignInPostAuthLoadingScreen: String = "cloudSignIn.postAuthLoading.screen"
    static let cloudSignInPostAuthSyncScreen: String = "cloudSignIn.postAuthSync.screen"
    static let cloudSignInPostAuthFailureScreen: String = "cloudSignIn.postAuthFailure.screen"
    static let cloudSignInPostAuthFailureMessage: String = "cloudSignIn.postAuthFailure.message"
    static let cloudSignInExistingWorkspacePrefix: String = "cloudSignIn.existingWorkspace."
    static let rootTabReviewItem: String = "rootTab.review.item"
    static let rootTabAIItem: String = "rootTab.ai.item"
    static let rootTabProgressItem: String = "rootTab.progress.item"
    static let rootTabLibraryItem: String = "rootTab.library.item"
    static let rootTabLibraryCardsItem: String = "rootTab.library.cards.item"
    static let rootTabLibraryTagsItem: String = "rootTab.library.tags.item"
    static let rootTabLibraryDecksItem: String = "rootTab.library.decks.item"
    static let rootTabLibraryImportItem: String = "rootTab.library.import.item"
    static let rootTabLibraryExportItem: String = "rootTab.library.export.item"
    static let rootTabSettingsItem: String = "rootTab.settings.item"
    static let reviewScreen: String = "review.screen"
    static let reviewFilterMenu: String = "review.filter.menu"
    static let reviewCardTagChipPrefix: String = "review.cardTagChip."
    static let reviewCardTagsButton: String = "review.cardTagsButton"
    static let reviewTagFilterCancelButton: String = "review.tagFilter.cancelButton"
    static let reviewFilterScrollSurface: String = "review.filter.scrollSurface"
    static let reviewFilterAllCardsToggle: String = "review.filter.allCards"
    static let reviewFilterTagTogglePrefix: String = "review.filter.tag."
    // UIKit exposes the transparent tap-catching region behind a presented popover under this
    // fixed accessibility identifier. Tapping it is the deterministic way to dismiss a popover,
    // instead of guessing a screen coordinate that happens to fall outside it.
    static let popoverDismissRegion: String = "PopoverDismissRegion"
    static let aiScreen: String = "ai.screen"
    static let progressScreen: String = "progress.screen"
    static let progressStreakSection: String = "progress.streakSection"
    static let progressReviewsSection: String = "progress.reviewsSection"
    static let progressLeaderboardSection: String = "progress.leaderboardSection"
    static let cardsScreen: String = "cards.screen"
    static let libraryScreen: String = "library.screen"
    static let libraryCardsRow: String = "library.cardsRow"
    static let libraryTagsRow: String = "library.tagsRow"
    static let libraryDecksRow: String = "library.decksRow"
    static let libraryImportRow: String = "library.importRow"
    static let libraryNibomoImportRow: String = "library.nibomoImportRow"
    static let libraryQuizletImportRow: String = "library.quizletImportRow"
    static let libraryAnkiImportRow: String = "library.ankiImportRow"
    static let librarySpreadsheetImportRow: String = "library.spreadsheetImportRow"
    static let workspaceImportChooseFileButton: String = "workspaceImport.chooseFileButton"
    static let workspaceAIImportChooseFilesButton: String = "workspaceAIImport.chooseFilesButton"
    static let workspaceSpreadsheetImportSource: String = "workspaceImport.spreadsheetSource"
    static let libraryExportRow: String = "library.exportRow"
    static let libraryNibomoExportRow: String = "library.exportNibomoRow"
    static let libraryAnkiExportRow: String = "library.exportAnkiRow"
    static let workspacePackageExportPreviewButton: String = "workspacePackageExport.previewButton"
    static let decksScreen: String = "decks.screen"
    static let tagsScreen: String = "tags.screen"
    static let decksAllCardsRow: String = "decks.allCardsRow"
    static let deckDetailScreen: String = "deckDetail.screen"
    static let settingsScreen: String = "settings.screen"
    static let notificationsSettingsScreen: String = "notificationsSettings.screen"
    static let accessSettingsScreen: String = "accessSettings.screen"
    static let schedulerSettingsScreen: String = "schedulerSettings.screen"
    static let serverSettingsScreen: String = "serverSettings.screen"
    static let thisDeviceSettingsScreen: String = "thisDeviceSettings.screen"
    static let settingsReviewInAppStoreRow: String = "settings.reviewInAppStoreRow"
    static let settingsPrivateFeedbackRow: String = "settings.privateFeedbackRow"
    static let settingsAccountStatusRow: String = "settings.accountStatusRow"
    static let settingsCurrentWorkspaceRow: String = "settings.currentWorkspaceRow"
    static let settingsSubscriptionRow: String = "settings.subscriptionRow"
    static let subscriptionSettingsPremiumButton: String = "subscriptionSettings.premiumButton"
    static let premiumOfferSheet: String = "premium.offerSheet"
    static let premiumContinueFreeButton: String = "premium.continueFreeButton"
    static let settingsReviewRemindersRow: String = "settings.reviewRemindersRow"
    static let settingsReviewAnimationsRow: String = "settings.reviewAnimationsRow"
    static let settingsAIChatSuggestionsRow: String = "settings.aiChatSuggestionsRow"
    static let settingsLeaderboardParticipationRow: String = "settings.leaderboardParticipationRow"
    static let settingsLanguageRow: String = "settings.languageRow"
    static let settingsAccessRow: String = "settings.accessRow"
    static let settingsFeedbackRow: String = "settings.feedbackRow"
    static let settingsLegalRow: String = "settings.legalRow"
    static let settingsSupportRow: String = "settings.supportRow"
    static let settingsOpenSourceRow: String = "settings.openSourceRow"
    static let settingsSchedulingRow: String = "settings.schedulingRow"
    static let settingsAgentConnectionsRow: String = "settings.agentConnectionsRow"
    static let settingsServerRow: String = "settings.serverRow"
    static let settingsDeviceDiagnosticsRow: String = "settings.deviceDiagnosticsRow"
    static let settingsResetStudyProgressRow: String = "settings.resetStudyProgressRow"
    static let settingsDeleteCurrentWorkspaceRow: String = "settings.deleteCurrentWorkspaceRow"
    static let settingsDeleteAccountRow: String = "settings.deleteAccountRow"
    static let settingsTestRow: String = "settings.testRow"
    static let reviewAnimationsSettingsScreen: String = "reviewAnimationsSettings.screen"
    static let aiChatSuggestionsSettingsScreen: String = "aiChatSuggestionsSettings.screen"
    static let aiChatSuggestionsSettingsToggle: String = "aiChatSuggestionsSettings.toggle"
    static let leaderboardParticipationSettingsScreen: String = "leaderboardParticipationSettings.screen"
    static let languageSettingsScreen: String = "languageSettings.screen"
    static let languageSettingsSystemText: String = "languageSettings.systemText"
    static let languageSettingsSupportedLanguagesList: String = "languageSettings.supportedLanguagesList"
    static let currentWorkspaceScreen: String = "currentWorkspace.screen"
    static let currentWorkspaceChangeButton: String = "currentWorkspace.changeButton"
    static let currentWorkspaceRenameButton: String = "currentWorkspace.renameButton"
    static let currentWorkspaceRenameSheet: String = "currentWorkspace.renameSheet"
    static let currentWorkspaceNameField: String = "currentWorkspace.nameField"
    static let currentWorkspaceSaveNameButton: String = "currentWorkspace.saveNameButton"
    static let workspaceSettingsResetProgressButton: String = "workspaceSettings.resetProgressButton"
    static let accountStatusScreen: String = "accountStatus.screen"
    static let dangerZoneScreen: String = "dangerZone.screen"
    static let dangerZoneDeleteAccountButton: String = "dangerZone.deleteAccountButton"
    static let resetWorkspaceProgressConfirmationPhrase: String = "resetWorkspaceProgress.confirmationPhrase"
    static let resetWorkspaceProgressConfirmationField: String = "resetWorkspaceProgress.confirmationField"
    static let resetWorkspaceProgressContinueButton: String = "resetWorkspaceProgress.continueButton"
    static let resetWorkspaceProgressCardsCount: String = "resetWorkspaceProgress.cardsToResetCount"
    static let resetWorkspaceProgressButton: String = "resetWorkspaceProgress.resetButton"
    static let resetStudyProgressScreen: String = "resetStudyProgress.screen"
    static let deleteCurrentWorkspaceScreen: String = "deleteCurrentWorkspace.screen"
    static let accountStatusSignInButton: String = "accountStatus.signInButton"
    static let accountStatusLinkedEmailValue: String = "accountStatus.linkedEmailValue"
    static let accountStatusSyncNowButton: String = "accountStatus.syncNowButton"
    static let accountStatusSwitchAccountButton: String = "accountStatus.switchAccountButton"
    static let accountStatusLogoutButton: String = "accountStatus.logoutButton"
    static let cloudSignInEmailField: String = "cloudSignIn.emailField"
    static let cloudSignInEmailMethodButton: String = "cloudSignIn.emailMethod"
    static let cloudSignInSendCodeButton: String = "cloudSignIn.sendCodeButton"
    static let cloudSignInCreateWorkspaceButton: String = "cloudSignIn.createWorkspaceButton"
    static let currentWorkspacePickerScreen: String = "currentWorkspace.pickerScreen"
    static let currentWorkspaceCreateButton: String = "currentWorkspace.createButton"
    static let cloudWorkspaceCreateNameField: String = "cloudWorkspace.createNameField"
    static let cloudWorkspaceCreateNameConfirmButton: String = "cloudWorkspace.createNameConfirmButton"
    static let workspaceOverviewDeleteWorkspaceButton: String = "workspaceOverview.deleteWorkspaceButton"
    static let deleteWorkspaceConfirmationPhrase: String = "deleteWorkspace.confirmationPhrase"
    static let deleteWorkspaceConfirmationField: String = "deleteWorkspace.confirmationField"
    static let deleteWorkspaceConfirmationButton: String = "deleteWorkspace.confirmationButton"
    static let cardsAddButton: String = "cards.addButton"
    static let cardsCardRow: String = "cards.cardRow"
    static let cardEditorScreen: String = "cardEditor.screen"
    static let cardEditorEditWithAIButton: String = "cardEditor.editWithAIButton"
    static let cardEditorFrontRow: String = "cardEditor.frontRow"
    static let cardEditorBackRow: String = "cardEditor.backRow"
    static let cardEditorSaveButton: String = "cardEditor.saveButton"
    static let cardEditorCancelButton: String = "cardEditor.cancelButton"
    static let cardEditorFrontTextEditor: String = "cardEditor.frontTextEditor"
    static let cardEditorBackTextEditor: String = "cardEditor.backTextEditor"
    static let reviewProgressBadge: String = "review.progressBadge"
    static let reviewLeaderboardShortcut: String = "review.leaderboardShortcut"
    static let reviewOptionsButton: String = "review.optionsButton"
    static let reviewOptionsCloseButton: String = "review.options.closeButton"
    static let reviewQueueButton: String = "review.queueButton"
    static let reviewShowAnswerButton: String = "review.showAnswerButton"
    static let reviewAiButton: String = "review.aiButton"
    static let reviewEditCardButton: String = "review.editCardButton"
    static let reviewEditBackCardButton: String = "review.editBackCardButton"
    static let reviewRateGoodButton: String = "review.rateGoodButton"
    static let reviewFrontSelectableText: String = "review.frontSelectableText"
    static let reviewBackSelectableText: String = "review.backSelectableText"
    static let aiConsentAcceptButton: String = "ai.consentAcceptButton"
    static let accountStatusLogoutConfirmButton: String = "accountStatus.logoutConfirmButton"
    static let aiConsentTitle: String = "ai.consentTitle"
    static let aiConsentBody: String = "ai.consentBody"
    static let aiConsentNotNowButton: String = "ai.consentNotNowButton"
    static let aiConsentPrivacyLink: String = "ai.consentPrivacyLink"
    static let aiConsentSaving: String = "ai.consentSaving"
    static let aiConsentFailure: String = "ai.consentFailure"
    static let aiConsentRetryButton: String = "ai.consentRetryButton"
    static let aiConsentReviewButton: String = "ai.consentReviewButton"
    static let aiConsentWithdrawButton: String = "ai.consentWithdrawButton"
    static let aiConsentActionTime: String = "ai.consentActionTime"
    static let aiConsentVersion: String = "ai.consentVersion"
    static let aiConsentReceivedTime: String = "ai.consentReceivedTime"
    static let aiConsentReceiptId: String = "ai.consentReceiptId"
    static let aiConsentPending: String = "ai.consentPending"
    static let aiComposerDictationButton: String = "ai.composerDictationButton"
    static let aiComposerAttachmentButton: String = "ai.composerAttachmentButton"
    static let aiDictationStatus: String = "ai.dictationStatus"
    static let aiNewChatButton: String = "ai.newChatButton"
    static let aiHistoryButton: String = "ai.historyButton"
    static let aiHistoryList: String = "ai.history.list"
    static let aiHistorySearchField: String = "ai.history.searchField"
    static let settingsThemeRow: String = "settings.themeRow"
    static let aiHistorySessionRow: String = "ai.history.sessionRow"
    static let aiHistoryCurrentSessionRow: String = "ai.history.currentSessionRow"
    static let aiMessageRow: String = "ai.messageRow"
    static let aiComposerTextField: String = "ai.composerTextField"
    static let aiComposerSendButton: String = "ai.composerSendButton"
    static let aiComposerCardAttachmentChip: String = "ai.composerCardAttachmentChip"
    static let aiComposerSuggestionRow: String = "ai.composerSuggestionRow"
    static let aiComposerSuggestionPrefix: String = "ai.composerSuggestion."
    static let aiToolCallSummary: String = "ai.toolCallSummary"
    static let aiToolCallRequestText: String = "ai.toolCallRequestText"
    static let aiToolCallResponseText: String = "ai.toolCallResponseText"
    static let aiToolCallCompletedStatus: String = "ai.toolCallCompletedStatus"
    static let aiWorkBlock: String = "ai.workBlock"
    static let aiWorkBlockToggle: String = "ai.workBlockToggle"
    static let aiWorkBlockContent: String = "ai.workBlockContent"
    static let aiAssistantErrorMessage: String = "ai.assistantErrorMessage"
    static let aiAssistantVisibleText: String = "ai.assistantVisibleText"
}

enum LiveSmokeLaunchScenario: String {
    case guestEmptyWorkspace = "guest_empty_workspace"
    case guestManualReviewCard = "guest_manual_review_card"
    case guestAIReviewCard = "guest_ai_review_card"
    #if targetEnvironment(macCatalyst)
    case guestRichReviewCard = "guest_rich_review_card"
    #endif
    case marketingScreenshots = "marketing_screenshots"
    case marketingGuestSessionCleanup = "marketing_guest_session_cleanup"
}

struct LiveSmokeTabBarItemLookup {
    let identifier: String
    let localizedTitle: String
    let stableIndex: Int
}

enum LiveSmokeSelectedTab: String {
    case review
    case progress
    case ai
    case library
    /// The Library tab showing Cards: a launch pushes Cards, while a tab tap shows Cards only
    /// when the Library stack still holds it. The Mac sidebar lists Cards itself.
    case cards
    case settings

    var itemIdentifier: String {
        switch self {
        case .review:
            return LiveSmokeIdentifier.rootTabReviewItem
        case .progress:
            return LiveSmokeIdentifier.rootTabProgressItem
        case .ai:
            return LiveSmokeIdentifier.rootTabAIItem
        case .library:
            return LiveSmokeIdentifier.rootTabLibraryItem
        case .cards:
            #if targetEnvironment(macCatalyst)
            return LiveSmokeIdentifier.rootTabLibraryCardsItem
            #else
            return LiveSmokeIdentifier.rootTabLibraryItem
            #endif
        case .settings:
            return LiveSmokeIdentifier.rootTabSettingsItem
        }
    }

    var screen: LiveSmokeScreen {
        switch self {
        case .review:
            return .review
        case .progress:
            return .progress
        case .ai:
            return .ai
        case .library:
            return .library
        case .cards:
            return .cards
        case .settings:
            return .settings
        }
    }

    func tabBarItemLookup(localization: LiveSmokeLaunchLocalization) -> LiveSmokeTabBarItemLookup {
        LiveSmokeTabBarItemLookup(
            identifier: self.itemIdentifier,
            localizedTitle: self.localizedTitle(localization: localization),
            stableIndex: self.stableTabIndex
        )
    }

    var stableTabIndex: Int {
        switch self {
        case .review:
            return 0
        case .progress:
            return 1
        case .ai:
            return 2
        case .library, .cards:
            return 3
        case .settings:
            return 4
        }
    }

    func localizedTitle(localization: LiveSmokeLaunchLocalization) -> String {
        switch (self, localization) {
        case (.review, .english):
            return "Review"
        case (.review, .arabic):
            return "المراجعة"
        case (.review, .chineseSimplified):
            return "复习"
        case (.review, .german):
            return "Wiederholen"
        case (.review, .hindi):
            return "समीक्षा"
        case (.review, .japanese):
            return "復習"
        case (.review, .russian):
            return "Повторение"
        case (.review, .spanishMexico):
            return "Repasar"
        case (.review, .spanishSpain):
            return "Repasar"
        case (.progress, .english):
            return "Progress"
        case (.progress, .arabic):
            return "التقدم"
        case (.progress, .chineseSimplified):
            return "进度"
        case (.progress, .german):
            return "Fortschritt"
        case (.progress, .hindi):
            return "प्रगति"
        case (.progress, .japanese):
            return "進捗"
        case (.progress, .russian):
            return "Прогресс"
        case (.progress, .spanishMexico):
            return "Progreso"
        case (.progress, .spanishSpain):
            return "Progreso"
        case (.ai, .english):
            return "AI"
        case (.ai, .arabic):
            return "الذكاء الاصطناعي"
        case (.ai, .chineseSimplified):
            return "AI"
        case (.ai, .german):
            return "KI"
        case (.ai, .hindi):
            return "AI"
        case (.ai, .japanese):
            return "AI"
        case (.ai, .russian):
            return "ИИ"
        case (.ai, .spanishMexico):
            return "IA"
        case (.ai, .spanishSpain):
            return "IA"
        case (.library, .english), (.cards, .english):
            return "Library"
        case (.library, .arabic), (.cards, .arabic):
            return "المكتبة"
        case (.library, .chineseSimplified), (.cards, .chineseSimplified):
            return "资料库"
        case (.library, .german), (.cards, .german):
            return "Bibliothek"
        case (.library, .hindi), (.cards, .hindi):
            return "लाइब्रेरी"
        case (.library, .japanese), (.cards, .japanese):
            return "ライブラリ"
        case (.library, .russian), (.cards, .russian):
            return "Библиотека"
        case (.library, .spanishMexico), (.cards, .spanishMexico):
            return "Biblioteca"
        case (.library, .spanishSpain), (.cards, .spanishSpain):
            return "Biblioteca"
        case (.settings, .english):
            return "Settings"
        case (.settings, .arabic):
            return "الإعدادات"
        case (.settings, .chineseSimplified):
            return "设置"
        case (.settings, .german):
            return "Einstellungen"
        case (.settings, .hindi):
            return "सेटिंग्स"
        case (.settings, .japanese):
            return "設定"
        case (.settings, .russian):
            return "Настройки"
        case (.settings, .spanishMexico):
            return "Ajustes"
        case (.settings, .spanishSpain):
            return "Ajustes"
        }
    }
}

enum LiveSmokeAppNotificationTapType: String {
    case reviewReminder = "reviewReminder"
    case unsupported = "unsupported"
}

enum LiveSmokeScreen: CaseIterable {
    case review
    case ai
    case progress
    case library
    case cards
    case settings
    case cloudSignIn
    case cloudWorkspaceChooser
    case cloudSignInPostAuthLoading
    case cloudSignInPostAuthSync
    case cloudSignInPostAuthFailure
    case currentWorkspace
    case reviewAnimationsSettings
    case aiChatSuggestionsSettings
    case leaderboardParticipationSettings
    case languageSettings
    case resetStudyProgress
    case deleteCurrentWorkspace
    case accountStatus
    case dangerZone

    var identifier: String {
        switch self {
        case .review:
            return LiveSmokeIdentifier.reviewScreen
        case .ai:
            return LiveSmokeIdentifier.aiScreen
        case .progress:
            return LiveSmokeIdentifier.progressScreen
        case .library:
            return LiveSmokeIdentifier.libraryScreen
        case .cards:
            return LiveSmokeIdentifier.cardsScreen
        case .settings:
            return LiveSmokeIdentifier.settingsScreen
        case .cloudSignIn:
            return LiveSmokeIdentifier.cloudSignInScreen
        case .cloudWorkspaceChooser:
            return LiveSmokeIdentifier.cloudWorkspaceChooserScreen
        case .cloudSignInPostAuthLoading:
            return LiveSmokeIdentifier.cloudSignInPostAuthLoadingScreen
        case .cloudSignInPostAuthSync:
            return LiveSmokeIdentifier.cloudSignInPostAuthSyncScreen
        case .cloudSignInPostAuthFailure:
            return LiveSmokeIdentifier.cloudSignInPostAuthFailureScreen
        case .currentWorkspace:
            return LiveSmokeIdentifier.currentWorkspaceScreen
        case .reviewAnimationsSettings:
            return LiveSmokeIdentifier.reviewAnimationsSettingsScreen
        case .aiChatSuggestionsSettings:
            return LiveSmokeIdentifier.aiChatSuggestionsSettingsScreen
        case .leaderboardParticipationSettings:
            return LiveSmokeIdentifier.leaderboardParticipationSettingsScreen
        case .languageSettings:
            return LiveSmokeIdentifier.languageSettingsScreen
        case .resetStudyProgress:
            return LiveSmokeIdentifier.resetStudyProgressScreen
        case .deleteCurrentWorkspace:
            return LiveSmokeIdentifier.deleteCurrentWorkspaceScreen
        case .accountStatus:
            return LiveSmokeIdentifier.accountStatusScreen
        case .dangerZone:
            return LiveSmokeIdentifier.dangerZoneScreen
        }
    }

    var title: String {
        switch self {
        case .review:
            return "Review"
        case .ai:
            return "AI"
        case .progress:
            return "Progress"
        case .library:
            return "Library"
        case .cards:
            return "Cards"
        case .settings:
            return "Settings"
        case .cloudSignIn:
            return "Cloud Sign In"
        case .cloudWorkspaceChooser:
            return "Cloud Workspace Chooser"
        case .cloudSignInPostAuthLoading:
            return "Cloud Sign In Post-Auth Loading"
        case .cloudSignInPostAuthSync:
            return "Cloud Sign In Post-Auth Sync"
        case .cloudSignInPostAuthFailure:
            return "Cloud Sign In Post-Auth Failure"
        case .currentWorkspace:
            return "Workspace"
        case .reviewAnimationsSettings:
            return "Review Animations"
        case .aiChatSuggestionsSettings:
            return "AI Chat Suggestions"
        case .leaderboardParticipationSettings:
            return "Leaderboard participation"
        case .languageSettings:
            return "Language"
        case .resetStudyProgress:
            return "Reset Study Progress"
        case .deleteCurrentWorkspace:
            return "Delete Current Workspace"
        case .accountStatus:
            return "Account Status"
        case .dangerZone:
            return "Danger Zone"
        }
    }
}

struct LiveSmokeBreadcrumb {
    let line: String
}

struct LiveSmokeRunContext {
    let createdWorkspaceName: String
    let workspaceName: String
    let manualFrontText: String
    let manualBackText: String
}

struct LiveSmokeAIToolCallCheck {
    let matchingInsertFound: Bool
    let completedSqlSummaries: [String]
}

enum LiveSmokeLaunchFixtureData {
    static let manualReviewFrontText: String = "Smoke guest manual review question"
    static let aiReviewFrontText: String = "Smoke guest AI review question"
}

let aiComposerPlaceholderText: String = "Ask about cards, review history, or propose a change..."
let aiCreatePromptText: String = "Create exactly one flashcard with these exact field values. Question (frontText): What is the smoke test AI card? "
    + "Answer (backText): The smoke test AI card was created successfully. I approve the create operation; do not ask a follow-up."
let aiResetPromptText: String = "Reply with exactly: reset ok"
// The failed, loading, and empty chat surfaces expose no accessibility identifier XCUITest can
// resolve, so their English titles are the only way to name them from the tests; probes using them
// must first check that the app launched in English. "Loading chat" is also the composer primary
// button label while bootstrap loads, and both usages mean the same bootstrap phase.
let aiFailedChatStateTitleText: String = "Chat unavailable"
let aiLoadingChatStateTitleText: String = "Loading chat"
let aiEmptyChatStateTitleText: String = "Start a new AI chat"
let aiCreatePromptMaximumAttempts: Int = 3
let aiResetPromptMaximumAttempts: Int = 3
let aiCreateRunCompletionTimeoutSeconds: TimeInterval = 90
let liveSmokeFocusPollIntervalSeconds: TimeInterval = 0.2
