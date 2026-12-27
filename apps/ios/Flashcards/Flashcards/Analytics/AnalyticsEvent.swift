import Foundation

enum AnalyticsFirstReviewOnboardingSource: String, Sendable, Equatable {
    case review
    case settings
}

/**
 * Hand-written mirror of the backend product analytics catalog in
 * `apps/backend/src/productAnalytics/catalog.ts`. The server rejects anything it does not declare,
 * so the client API is type-strict per event: every case carries exactly the properties the catalog
 * declares and there is deliberately no `track(name:properties:)` anywhere. A typo or an undeclared
 * property does not compile instead of becoming a silent server-side rejection.
 *
 * Only the server can report a committed answer, including one submitted offline.
 */
enum AnalyticsEvent: Sendable, Equatable {
    case firstReviewOnboardingCompleted(source: AnalyticsFirstReviewOnboardingSource)
    case firstReviewOnboardingReset
    case appleAdsAttribution(AppleAdsAttribution)
    case appOpened(launchType: AnalyticsLaunchType)
    /// `reviewPromptConfigVersion` is set only on a prompt chosen by the after-review prompt walk.
    case screenViewed(screen: AnalyticsSurface, reviewPromptConfigVersion: String?)
    case navigationSelected(screen: AnalyticsSurface, destination: AppTab, entryPoint: AnalyticsNavigationEntryPoint)
    /**
     * The two middle steps of the sign-in funnel, read against `signInFailed`.
     *
     * Each carries the surface its sign-in is running on, which the catalog requires and which is
     * `screen` in its ordinary reading — where the person is now. That is deliberately not
     * `signInFailed`'s entry point: the ordinary flow is `signin` wherever the sheet was opened
     * from, and only the credential-recovery gate, which replaces the app root instead of
     * presenting over a screen, reports itself.
     */
    case signInCodeRequested(screen: AnalyticsSurface)
    case signInSucceeded(screen: AnalyticsSurface)
    case signInFailed(reason: AnalyticsSignInFailureReason)
    // Legacy producers keep their constructors; method-aware callers opt in explicitly.
    case signInCodeRequestedWithMethod(method: AnalyticsAuthMethod, screen: AnalyticsSurface)
    case signInSucceededWithMethod(method: AnalyticsAuthMethod, screen: AnalyticsSurface)
    case signInFailedWithMethod(method: AnalyticsAuthMethod, reason: AnalyticsSignInFailureReason)
    case authMethodSelected(method: AnalyticsAuthMethod, screen: AnalyticsSurface)
    case authCodeFormShown(method: AnalyticsAuthMethod, screen: AnalyticsSurface)
    case authCodeSubmitted(method: AnalyticsAuthMethod, screen: AnalyticsSurface)
    case authCodeResendRequested(method: AnalyticsAuthMethod, screen: AnalyticsSurface)
    case authCodeRequestFinished(
        method: AnalyticsAuthMethod,
        action: AnalyticsAuthCodeRequestAction,
        outcome: AnalyticsAuthCodeRequestOutcome,
        screen: AnalyticsSurface
    )
    case authCodeVerificationFinished(
        method: AnalyticsAuthMethod,
        outcome: AnalyticsAuthCodeVerificationOutcome,
        screen: AnalyticsSurface
    )
    case authProviderRequested(method: AnalyticsAuthProvider, screen: AnalyticsSurface)
    case authProviderFinished(method: AnalyticsAuthProvider, outcome: AnalyticsAuthProviderOutcome, screen: AnalyticsSurface)
    case authSessionAccepted(method: AnalyticsAuthMethod, screen: AnalyticsSurface)
    case authAccountReady(method: AnalyticsAuthMethod, screen: AnalyticsSurface)
    case authAccountLinkFinished(method: AnalyticsAuthMethod, outcome: AnalyticsAuthAccountLinkOutcome, screen: AnalyticsSurface)
    case authGuestUpgradeFinished(
        method: AnalyticsAuthMethod,
        outcome: AnalyticsAuthGuestUpgradeOutcome,
        screen: AnalyticsSurface
    )
    /**
     * The end of this install's account relationship, the counterpart to `signInSucceeded`.
     *
     * This client emits exactly one of the catalog's three reasons, `userInitiated`, from the two
     * controls a person presses to leave an account — the account screen's *Log out* and the one
     * inside the sign-in sheet. It is emitted at the press, not at the teardown, and the press then
     * waits for a bounded drain before the credentials are cleared, because the boundary discards
     * whatever is still queued.
     *
     * The other two reasons have no producer here at all, and the mirror still declares them,
     * because the vocabulary is the shared contract rather than an inventory of what this app can
     * do. The facts themselves do occur on this client: `credentialExpired` describes the teardowns
     * nobody pressed, and `accountDeleted` the deletion. Neither is reported, for the same reason in
     * two forms — there is no control to hold a bounded wait on at a teardown nobody pressed, and
     * the ingest refuses this credential with `410 ACCOUNT_DELETED` once the account is gone — so a
     * row written at either would only survive by losing a race with the identity rotation, and a
     * row that survives that race is filed under the *next* person's identity, on an append-only
     * table with no repair path. The catalog entry states all of this so an empty series is not read
     * as nobody signing out.
     */
    case signedOut(reason: AnalyticsSignedOutReason)
    /// The card flip: the answer side being shown, once per card presentation. It never reaches the
    /// backend on its own, so only a client can report it, and it is the denominator the
    /// server-derived `review_answered` is read against.
    case reviewCardRevealed
    case reviewAnswerFailed(reason: AnalyticsReviewAnswerFailureReason)
    case reviewMenuOpened(mode: AnalyticsReviewMode)
    case reviewMenuAction(mode: AnalyticsReviewMode, action: AnalyticsReviewMenuAction)
    case reviewMenuClosed(mode: AnalyticsReviewMode)
    case reviewModeSelected(previousMode: AnalyticsReviewMode, mode: AnalyticsReviewMode)
    case reviewModeChanged(previousMode: AnalyticsReviewMode, mode: AnalyticsReviewMode)
    case reviewQueueOpened(mode: AnalyticsReviewMode)
    case reviewQueueClosed(mode: AnalyticsReviewMode)
    case reviewLaterToggled(enabled: Bool)
    case reviewTimingSaved(control: AnalyticsReviewTimingControl, delaySeconds: Int)
    case reviewDeferred(mode: AnalyticsReviewMode, delaySeconds: Int)
    case reviewActionFailed(action: AnalyticsReviewAction, reason: AnalyticsReviewActionFailureReason)
    case reviewTimingInvalid(control: AnalyticsReviewTimingControl)
    case practiceStarted
    case practiceEnded(reason: AnalyticsPracticeEndReason)
    case practiceCardShown(shownEarly: Bool)
    case practiceCardRevealed(shownEarly: Bool)
    /**
     * One of our own in-app prompts was answered.
     *
     * This is not the same fact as `permissionPromptAnswered` and the two must never be merged: this
     * one is ours to decide when to show, while that one is an OS dialog whose outcome the app only
     * observes, and a person can accept ours and still deny the system's. The prompt being *shown*
     * is a third fact, recorded as `screen_viewed` on the prompt's own surface, so the conversion
     * between showing and answering is a query rather than something a client has to compute.
     */
    case promptAnswered(prompt: AnalyticsPrompt, outcome: AnalyticsPromptOutcome)
    /**
     * An OS permission dialog was answered.
     *
     * The surface is carried by the event's own `screen` and never duplicated into a property: an OS
     * dialog can be answered after the app was backgrounded and resumed somewhere else, so the
     * surface that asked for the permission is not necessarily where the person is when the answer
     * arrives, and only the latter is what `screen` means here.
     */
    case permissionPromptAnswered(permission: AnalyticsPermission, outcome: AnalyticsPermissionOutcome)
    /**
     * An image reached the chat draft or the card being edited.
     *
     * The attachment itself, read against the `photoLibrary` and `camera` answers
     * `permissionPromptAnswered` already records: granting the permission and opening the picker is
     * not the same fact as ending up with an image on a card. It is emitted where the asset is
     * appended, never where a picker is presented, because a picker a person backs out of attached
     * nothing.
     *
     * The surface travels with the event because the catalog requires one and this app attaches from
     * two screens, so leaving it to a `track(screen:)` a call site can forget would produce an event
     * the server rejects `missing_screen`.
     */
    case mediaAttached(source: AnalyticsMediaSource, screen: AnalyticsSurface)
    /// The failure half of `mediaAttached`, emitted only on the paths that also report the success,
    /// so the two stay countable against each other. Build the reason with
    /// `analyticsMediaUploadFailureReason(error:)` rather than choosing one at a call site.
    case mediaUploadFailed(reason: AnalyticsMediaUploadFailureReason)
    case chatAttachmentSendRejected(reason: AnalyticsChatAttachmentSendRejection)
    case chatFileUploadAttempted(outcome: AnalyticsChatFileUploadOutcome, sizeBytes: Int?)
    /**
     * One reminder the OS accepted, reported once per distinct scheduled notification.
     *
     * Reconciliation runs on many triggers and re-schedules the same slots every time, so an emit
     * site must report only the slots it has not reported before; a slot id is built from the
     * reminder kind and the wall clock it fires at — except inactivity reminders, whose id is the
     * local day and position — never from the scheduling request identifier, which is what makes
     * that comparison a comparison of scheduled notifications rather than of reconciliation runs.
     * The slot identity is defined in `ScheduledNotificationFactReporting`.
     */
    case notificationScheduled(notificationKind: AnalyticsNotificationKind)
    /// A reminder tap that brought the person back, reported where the OS hands the response to the
    /// app. It is the numerator `notificationScheduled` is the denominator of.
    case notificationOpened(notificationKind: AnalyticsNotificationKind)
    /// A Home Screen widget tap, reported once when the app consumes it.
    case widgetOpened(widgetSize: AnalyticsWidgetSize, widgetKind: AnalyticsWidgetKind)
    /// How many widgets of one kind are placed now, by size, reported only when the counts differ from
    /// the last report of that kind on this installation; all zeros means none of that kind is placed.
    case widgetPlacementChanged(
        widgetKind: AnalyticsWidgetKind,
        smallCount: Int,
        mediumCount: Int,
        largeCount: Int,
        accessoryCounts: AnalyticsWidgetAccessoryCounts?
    )
    case cardCreateStarted(entryPoint: AnalyticsCardCreateEntryPoint)
    case manualCardSaved
    /**
     * Voice input reached the microphone: the recorder really started, not the button being pressed.
     *
     * A permission the person refuses therefore produces `dictationFailed` and no start at all, which
     * is what keeps the pair readable — every start is an attempt that could have produced a
     * transcript. Nothing about the recording is reported here or on the failure: a transcript is
     * content a person spoke.
     */
    case dictationStarted
    /// The catalog allows this one to carry no surface, but every call site passes `screen: .ai`:
    /// dictation exists nowhere else on this client, so the failure names the same surface its start
    /// declares. Web takes the caller's route instead, because its composer opens over one.
    case dictationFailed(reason: AnalyticsDictationFailureReason)
    /// Emit only through `Analytics.reportSyncFailure(reason:)`. Sync is retried on a timer, so a
    /// direct `track` measures poll cadence instead of failure incidence.
    case syncFailed(reason: AnalyticsSyncFailureReason)
    #if !os(watchOS)
    case importOpened
    case importSourceSelected(source: WorkspaceImportFormat)
    case importStarted(source: WorkspaceImportFormat, fileCount: Int)
    case exportOpened
    case exportFormatSelected(format: WorkspacePackageExportFormat)
    case exportStarted(format: WorkspacePackageExportFormat)
    case filePickerOpened(origin: AnalyticsFileOrigin, kind: AnalyticsFilePickerKind)
    case fileAttached(origin: AnalyticsFileOrigin, format: AnalyticsAttachmentFormat, sizeBytes: Int?)
    case catalogOpened(entryPoint: AnalyticsCatalogEntryPoint)
    case catalogSearched(query: AnalyticsCatalogQuery, resultCount: Int)
    case catalogFiltered(resultCount: Int)
    case catalogSorted(sort: CatalogSortOrder, resultCount: Int)
    case catalogDeckOpened(packageSlug: String)
    case catalogInstallFailed(packageVersionId: String, stage: AnalyticsCatalogInstallStage, reason: AnalyticsCatalogInstallFailureReason)
    case librarySearched(queryLength: Int, resultCount: Int)
    case libraryFiltered
    case librarySorted
    case reviewFilterSelected(kind: AnalyticsReviewFilterKind)
    case reviewUndoRequested
    case reviewSpeechRequested(side: ReviewSpeechSide)
    case deckReviewRequested
    case reviewCardAIRequested
    case chatReviewRequested
    case chatSuggestionsShown(count: Int)
    case chatSuggestionSelected(index: Int)
    case aiConsentShown
    case chatNewRequested
    case chatHistoryOpened
    case chatSwitched
    case chatStopRequested
    #endif
    case catalogDeckInstallStarted(packageSlug: String, packageVersionId: String?)
    case catalogAIDeckClicked(resultCount: Int)
    case styleSettingsOpened(entryPoint: AnalyticsStyleEntryPoint)
    case stylePreviewStarted(previewId: UUID, entryPoint: AnalyticsStyleEntryPoint)
    case stylePreviewKeepRequested(previewId: UUID, presentationId: UUID)
    case stylePreviewExpired(previewId: UUID)
    case paywallHintShown(presentationId: UUID, contentVersion: String, createdCardCount: Int)
    case paywallHintTapped(presentationId: UUID, contentVersion: String)
    case paywallEligible(presentationId: UUID)
    case paywallSkipped(reason: AnalyticsPaywallSkipReason, presentationId: UUID?)
    case paywallFailed(reason: AnalyticsPaywallFailureReason, presentationId: UUID?)
    case premiumSettingsTapped(presentationId: UUID)
    case paywallOpened(presentation: AnalyticsPaywallPresentation)
    case paywallShown(
        presentation: AnalyticsPaywallPresentation, localDate: String, timeZone: String,
        accountKind: AnalyticsPaywallAccountKind?, offerType: AnalyticsPurchaseOfferType?,
        reviewPromptConfigVersion: String?, period: AnalyticsSubscriptionPeriod?, quotes: AnalyticsPremiumQuotes?
    )
    case paywallChoice(
        presentation: AnalyticsPaywallPresentation, outcome: AnalyticsPaywallChoiceOutcome,
        offerType: AnalyticsPurchaseOfferType?, period: AnalyticsSubscriptionPeriod?
    )
    case purchaseStarted(
        offerType: AnalyticsPurchaseOfferType?, presentation: AnalyticsPaywallPresentation?,
        kind: AnalyticsPurchaseKind, period: AnalyticsSubscriptionPeriod?
    )
    /// Only the server can confirm a sale after StoreKit completes.
    case purchaseFinished(
        outcome: AnalyticsPurchaseOutcome, presentation: AnalyticsPaywallPresentation?,
        kind: AnalyticsPurchaseKind, period: AnalyticsSubscriptionPeriod?
    )
    /// What the App Store returned for the restore. `restored` means it returned a premium
    /// transaction, whether or not the server then accepted it.
    case purchaseRestoreFinished(outcome: AnalyticsPurchaseRestoreOutcome)
    case subscriptionManagementOpened(destination: AnalyticsSubscriptionManagementDestination)
    /// The app asked StoreKit for its rating dialog. StoreKit reports neither whether the dialog
    /// appeared nor the answer, so this is the request alone.
    case storeReviewRequested(reviewPromptConfigVersion: String)
    case analyticsEventsDropped(reason: AnalyticsDroppedReason, count: Int)
}

/**
 * Platform-independent surfaces from the backend catalog. Native screens are mapped onto these and a
 * native screen name is never sent, because cross-client funnel comparison is the only reason the
 * surface list is shared at all.
 *
 * Existing spellings are never renamed: they are already in production data and a rename silently
 * splits a series in two. The catalog surfaces missing here name screens this app does not have —
 * the public catalog import steps, the friend-invitation landing page and the platform-links share
 * page are web routes, and the mobile-app promo is a web dialog — so this client sends no `screen`
 * where it has no screen, rather than the nearest wrong one.
 */
enum AnalyticsSurface: String, Sendable, Equatable, CaseIterable {
    case review
    case catalog
    case deckDetail = "deck_detail"
    case cardEditor = "card_editor"
    case cards
    case library
    case libraryImport = "library_import"
    case libraryImportSource = "library_import_source"
    case libraryImportNibomo = "library_import_nibomo"
    case libraryImportSpreadsheet = "library_import_spreadsheet"
    case libraryExport = "library_export"
    case libraryExportNibomo = "library_export_nibomo"
    case libraryExportAnki = "library_export_anki"
    case catalogDeck = "catalog_deck"
    case progress
    case settings
    case settingsSubscription = "settings_subscription"
    case settingsCurrentWorkspace = "settings_current_workspace"
    case settingsChatInstructions = "settings_chat_instructions"
    case settingsTheme = "settings_theme"
    case settingsAccentColor = "settings_accent_color"
    case settingsAccentTextColor = "settings_accent_text_color"
    case settingsReviewAnimations = "settings_review_animations"
    case settingsAIChatSuggestions = "settings_ai_chat_suggestions"
    case settingsAppIcon = "settings_app_icon"
    case settingsTextSize = "settings_text_size"
    case settingsOwnOpenAIKey = "settings_own_openai_key"
    case settingsLeaderboardParticipation = "settings_leaderboard_participation"
    case settingsAnalytics = "settings_analytics"
    case settingsOfflineMedia = "settings_offline_media"
    case settingsLanguage = "settings_language"
    case settingsFeedback = "settings_feedback"
    case settingsDevice = "settings_device"
    case settingsAccess = "settings_access"
    case settingsAccessDetail = "settings_access_detail"
    case settingsAccessCamera = "settings_access_camera"
    case settingsAccessMicrophone = "settings_access_microphone"
    case settingsAccessPhotoLibrary = "settings_access_photo_library"
    case settingsAccessNotifications = "settings_access_notifications"
    case settingsNotifications = "settings_notifications"
    case settingsScheduling = "settings_scheduling"
    case settingsAccount = "settings_account"
    case settingsAccountMethods = "settings_account_methods"
    case settingsSupport = "settings_support"
    case settingsOpenSource = "settings_open_source"
    case settingsServer = "settings_server"
    case settingsAgentConnections = "settings_agent_connections"
    case settingsDangerZone = "settings_danger_zone"
    case settingsResetStudyProgress = "settings_reset_study_progress"
    case settingsDeleteCurrentWorkspace = "settings_delete_current_workspace"
    case settingsFirstReviewOnboarding = "settings_first_review_onboarding"
    case settingsFirstCardAdditionOnboarding = "settings_first_card_addition_onboarding"
    case settingsLegal = "settings_legal"
    case settingsLater = "settings_later"
    case settingsPractice = "settings_practice"
    case ai
    // Workspace content management. These are pushed under Settings here only as a routing accident:
    // they act on the person's own decks, cards and tags, the same object family `cards`,
    // `cardEditor` and `deckDetail` already name.
    case decks
    case deckEditor = "deck_editor"
    case tags
    // Authentication. `signin` is the whole sign-in sheet whatever it splits into — the email step,
    // the code step and the workspace choice are one screen in the catalog. `credentialRecovery` is
    // the gate that replaces the app root when stored credentials can no longer be used.
    case signin
    case credentialRecovery = "credential_recovery"
    // Our own in-app prompts, each a screen a person has to answer before anything else continues.
    // `AnalyticsPrompt` repeats these two spellings verbatim, so an answer joins to the
    // `screen_viewed` that recorded its showing by equality; the two must stay identical.
    case notificationsPrePrompt = "notifications_pre_prompt"
    case signInAfterReviewPrompt = "signin_after_review_prompt"
    // The one-button "Hard" guidance alert after a review. It is shown but never answered, so it has
    // no `AnalyticsPrompt` value; its effect is read from the following `review_answered.rating`.
    case reviewHardReminder = "review_hard_reminder"
    // The friend-invitation creation screen. Its counterpart, the landing page the invited person
    // opens, is a web route with no iOS screen.
    case friendInvite = "friend_invite"
}

/// Maps a top-level tab onto the shared, platform-independent surface enum. A native screen name is
/// never sent.
func analyticsSurface(tab: AppTab) -> AnalyticsSurface {
    switch tab {
    case .review:
        return .review
    case .progress:
        return .progress
    case .ai:
        return .ai
    case .library:
        return .library
    case .settings:
        return .settings
    }
}

enum AnalyticsNavigationEntryPoint: String, Sendable, Equatable {
    case tabBar = "tab_bar"
    case sidebar
    case streakBadge = "streak_badge"
    case leaderboardBadge = "leaderboard_badge"
    case reviewMenu = "review_menu"
    case navigationCommand = "navigation_command"
}

/**
 * Captured when the event is created rather than when the batch flushes. A queued batch can only
 * ever be sent while online, so a flush-time reading could never record `offline`, which is the one
 * value the column exists for.
 */
enum AnalyticsNetworkState: String, Sendable, Equatable {
    case wifi
    case cellular
    case offline
    case unknown
}

/**
 * Deliberately only the two values a client can know.
 *
 * The catalog declares a third, `unknown`, and it is server-only in practice rather than in the
 * schema: it exists for the days migration `0121` reconstructed from stored activity long after the
 * fact, which cannot know whether a launch was cold or warm, while a live client always can. Ingest
 * accepts `unknown` from a client, so this union is the only thing preventing one from being sent.
 * Do not widen it when mirroring the catalog.
 */
enum AnalyticsLaunchType: String, Sendable, Equatable {
    case cold
    case warm
}

/**
 * The in-app prompts, spelled exactly as their own surfaces in `AnalyticsSurface` so an answer joins
 * to the `screen_viewed` that recorded its showing without a mapping.
 */
enum AnalyticsPrompt: String, Sendable, Equatable {
    case signInAfterReviewPrompt = "signin_after_review_prompt"
    case notificationsPrePrompt = "notifications_pre_prompt"
}

/**
 * How one of our own prompts was answered.
 *
 * Both iOS prompts are UIKit-backed alerts, which cannot be closed without pressing a button, so
 * every answer here comes from a button and each prompt produces only the outcomes its buttons mean:
 * both report `accepted` or `snoozed`, because each one's decline button only postpones it — the
 * after-review sign-in prompt's "Later" for a week, the notifications pre-prompt's "Not now" until
 * its cooldown ends. A programmatic teardown, such as a cloud identity reset closing a prompt nobody
 * answered, reports nothing.
 */
enum AnalyticsPromptOutcome: String, Sendable, Equatable {
    case accepted
    case dismissed
    case snoozed
}

enum AnalyticsPermission: String, Sendable, Equatable {
    case notifications
    case photoLibrary = "photo_library"
    case camera
    case microphone
}

enum AnalyticsPermissionOutcome: String, Sendable, Equatable {
    case granted
    case denied
    case dismissed
}

/**
 * Where an attached asset came from, spelled exactly as the matching `AnalyticsPermission` values so
 * an attachment joins to its own permission answer by equality.
 *
 * The file importer has no value here and reports nothing: a document picked out of Files is neither
 * of these two, and the catalog would rather count fewer attachments than store a wrong origin in an
 * append-only table.
 */
enum AnalyticsMediaSource: String, Sendable, Equatable {
    case photoLibrary = "photo_library"
    case camera
}

/**
 * Why an attachment did not happen. Deliberately narrower than the catalog, which also declares
 * `offline`, `timeout` and `cancelled` for the upload path that will produce them: attaching is
 * entirely local here — the asset is written to the draft or to the card and uploaded later by the
 * media upload path, which reports nothing — so nothing on these paths can observe a transport
 * failure, and the one cancellation this app raises is an import superseded by the next one rather
 * than a person walking away. Leaving the three out is what stops one being constructed with no
 * mapping behind it. The web and Android mirrors are narrowed to the same three.
 */
enum AnalyticsMediaUploadFailureReason: String, Sendable, Equatable {
    case tooLarge = "too_large"
    case unsupportedType = "unsupported_type"
    case serverError = "server_error"
}

enum AnalyticsChatAttachmentSendRejection: String, Sendable {
    case tooManyAttachments = "too_many_attachments"
    case imagesTooLarge = "images_too_large"
}

enum AnalyticsChatFileUploadOutcome: String, Sendable, Equatable {
    case uploaded
    case selectionFailed = "selection_failed"
    case uploadFailed = "upload_failed"
}

enum AnalyticsAuthMethod: String, Sendable, Equatable {
    case email
    case apple
    case google
}

enum AnalyticsAuthProvider: String, Sendable, Equatable {
    case apple
    case google
}

enum AnalyticsAuthCodeRequestAction: String, Sendable, Equatable {
    case initial
    case resend
}

enum AnalyticsAuthCodeRequestOutcome: String, Sendable, Equatable {
    case accepted
    case rateLimited = "rate_limited"
    case offline
    case timeout
    case serverError = "server_error"
}

enum AnalyticsAuthCodeVerificationOutcome: String, Sendable, Equatable {
    case verified
    case invalidCode = "invalid_code"
    case expiredCode = "expired_code"
    case codeAlreadyUsed = "code_already_used"
    case rateLimited = "rate_limited"
    case offline
    case timeout
    case serverError = "server_error"
}

enum AnalyticsAuthProviderOutcome: String, Sendable, Equatable {
    case credentialReceived = "credential_received"
    case cancelled
    case denied
    case unavailable
    case invalidResponse = "invalid_response"
    case offline
    case timeout
    case providerError = "provider_error"
    case serverError = "server_error"
}

enum AnalyticsAuthAccountLinkOutcome: String, Sendable, Equatable {
    case linked
    case alreadyLinked = "already_linked"
    case conflict
    case verificationRequired = "verification_required"
    case cancelled
    case offline
    case timeout
    case serverError = "server_error"
}

enum AnalyticsAuthGuestUpgradeOutcome: String, Sendable, Equatable {
    case completed
    case conflict
    case offline
    case timeout
    case storageError = "storage_error"
    case serverError = "server_error"
}

/**
 * `codeAlreadyUsed` is reported only by app versions whose mapping separates the auth service's
 * `OTP_CHALLENGE_CONSUMED` from an expired session. One that folds them reports `expiredCode` for
 * both, so an `expired_code` series is not like-for-like across that boundary.
 */
enum AnalyticsSignInFailureReason: String, Sendable, Equatable {
    case invalidCode = "invalid_code"
    case expiredCode = "expired_code"
    case codeAlreadyUsed = "code_already_used"
    case rateLimited = "rate_limited"
    case offline
    case serverError = "server_error"
    case cancelled
}

/// Why this install's account relationship ended. Only `userInitiated` has a producer here; see
/// `AnalyticsEvent.signedOut` for why the other two are declared and not emitted.
enum AnalyticsSignedOutReason: String, Sendable, Equatable {
    case userInitiated = "user_initiated"
    case credentialExpired = "credential_expired"
    case accountDeleted = "account_deleted"
}

enum AnalyticsReviewAnswerFailureReason: String, Sendable, Equatable {
    case offline
    case timeout
    case syncConflict = "sync_conflict"
    case serverError = "server_error"
}

enum AnalyticsReviewMode: String, Sendable, Equatable {
    case review
    case practice
}

enum AnalyticsReviewMenuAction: String, Sendable, Equatable {
    case queue
    case settingsLater = "settings_later"
    case settingsPractice = "settings_practice"
    case filter
    case leaderboard
}

enum AnalyticsReviewTimingControl: Sendable, Equatable {
    case reviewLater
    case practiceLaterInLaterSettings
    case practiceAgain
    case practiceHard
    case practiceGood
    case practiceEasy
    case practiceLaterInPracticeSettings

    var screen: AnalyticsSurface {
        switch self {
        case .reviewLater, .practiceLaterInLaterSettings:
            return .settingsLater
        case .practiceAgain, .practiceHard, .practiceGood, .practiceEasy, .practiceLaterInPracticeSettings:
            return .settingsPractice
        }
    }

    var field: String {
        switch self {
        case .reviewLater:
            return "review_later"
        case .practiceLaterInLaterSettings, .practiceLaterInPracticeSettings:
            return "practice_later"
        case .practiceAgain:
            return "practice_again"
        case .practiceHard:
            return "practice_hard"
        case .practiceGood:
            return "practice_good"
        case .practiceEasy:
            return "practice_easy"
        }
    }
}

enum AnalyticsReviewAction: Sendable, Equatable {
    case deferCard(mode: AnalyticsReviewMode)
    case practiceAnswer
    case changeMode(mode: AnalyticsReviewMode)
    case openQueue(mode: AnalyticsReviewMode)
    case saveTiming(control: AnalyticsReviewTimingControl)
    case toggleLater

    var screen: AnalyticsSurface {
        switch self {
        case .deferCard, .practiceAnswer, .changeMode, .openQueue:
            return .review
        case .saveTiming(let control):
            return control.screen
        case .toggleLater:
            return .settingsLater
        }
    }

    var properties: [String: AnalyticsPropertyValue] {
        switch self {
        case .deferCard(let mode):
            return ["action": .string("defer"), "mode": .string(mode.rawValue)]
        case .practiceAnswer:
            return ["action": .string("practice_answer"), "mode": .string(AnalyticsReviewMode.practice.rawValue)]
        case .changeMode(let mode):
            return ["action": .string("change_mode"), "mode": .string(mode.rawValue)]
        case .openQueue(let mode):
            return ["action": .string("open_queue"), "mode": .string(mode.rawValue)]
        case .saveTiming(let control):
            return ["action": .string("save_timing"), "field": .string(control.field)]
        case .toggleLater:
            return ["action": .string("toggle_later")]
        }
    }
}

enum AnalyticsReviewActionFailureReason: String, Sendable, Equatable {
    case storageFull = "storage_full"
    case storageError = "storage_error"
    case unavailable
    case conflict
    case serverError = "server_error"
}

enum AnalyticsPracticeEndReason: String, Sendable, Equatable {
    case modeChanged = "mode_changed"
    case scopeChanged = "scope_changed"
    case noActiveCards = "no_active_cards"
    case reviewExited = "review_exited"
}

/// The two reminders this app schedules with `UNUserNotificationCenter`.
enum AnalyticsNotificationKind: String, Sendable, Equatable {
    case reviewReminder = "review_reminder"
    case strictReminder = "strict_reminder"
}

enum AnalyticsWidgetSize: String, Sendable, Equatable {
    case small
    case medium
    case large
    case accessoryCircular = "accessory_circular"
    case accessoryRectangular = "accessory_rectangular"
    case accessoryInline = "accessory_inline"
}

enum AnalyticsWidgetKind: String, Sendable, Equatable, CaseIterable {
    case review
    case activity
    case year
    case today
    case lockScreen = "lock_screen"
    case reviewsChart = "reviews_chart"
    case streaks
    case monthCalendar = "month_calendar"
    case comingUp = "coming_up"
    case dashboard
    case question
}

/// Sent only with the Lock Screen kind.
struct AnalyticsWidgetAccessoryCounts: Sendable, Equatable {
    let circularCount: Int
    let rectangularCount: Int
    let inlineCount: Int
}

enum AnalyticsCardCreateEntryPoint: String, Sendable, Equatable {
    case cards
    case deckDetail = "deck_detail"
    case review
    case ai
    case quickAction = "quick_action"
}

/**
 * Why one dictation attempt ended without a transcript.
 *
 * `permissionDenied` is the microphone refusal, both the answer to the OS dialog and the refusal it
 * already holds; `noSpeech` an empty recording; `cancelled` the attempt being abandoned, which on
 * this client is a recording cancelled before it was stopped or a cancelled dictation task; and
 * `serverError` the remaining bucket, which carries the reading it has on
 * `AnalyticsSyncFailureReason` — the attempt could not complete for a reason the person cannot act
 * on, a recorder that refused to start included.
 *
 * `offline` comes from the transport failures that reach the dictation paths with their `URLError`
 * intact, and `timeout` from those plus the 408 and 504 the transcription client names apart, which
 * is the reading web gives that status too. That is the only status distinction
 * `analyticsDictationFailureReason` is handed, and it comes from the transcription request alone, so
 * a 408 or 504 answered on the session or `/chat/new` leg of the same attempt is `serverError` there
 * despite its error carrying the status. The client also collapses its own transport failures into
 * `AIChatTranscriptionError.serviceUnavailable`, so those land in `serverError` too; the event's own
 * `network_state` field is what still says whether the device had a connection.
 */
enum AnalyticsDictationFailureReason: String, Sendable, Equatable {
    case permissionDenied = "permission_denied"
    case offline
    case timeout
    case serverError = "server_error"
    case cancelled
    case noSpeech = "no_speech"
}

enum AnalyticsSyncFailureReason: String, Sendable, Equatable {
    case offline
    case timeout
    case conflict
    case unauthorized
    case serverError = "server_error"
    case storageFull = "storage_full"
}

/// Deliberately narrower than the catalog: `guest_return` names the web app reopening the offer
/// after a guest signed in, a flow this app does not have.
enum AnalyticsPaywallEntryPoint: String, Sendable, Equatable {
    case subscriptionSettings = "subscription_settings"
    case aiLimit = "ai_limit"
    case appOpen = "app_open"
    case chatResult = "chat_result"
    case theme
    case accentColor = "accent_color"
    case accentTextColor = "accent_text_color"
    case reviewAnimations = "review_animations"
    case aiChatSuggestions = "ai_chat_suggestions"
    case appIcon = "app_icon"
    case review
    case aiLowBalance = "ai_low_balance"
}

let premiumOfferContentVersion = "premium-styles-v1"

enum AnalyticsPaywallSkipReason: String, Sendable {
    case navigation
    case interaction
    case reviewActive = "review_active"
    case otherPrompt = "other_prompt"
    case offline
    case access
    case cooldown
    case serverDeclined = "server_declined"
    case notReady = "not_ready"
    case expired
    case interrupted
}

enum AnalyticsPaywallFailureReason: String, Sendable {
    case state
    case claim
    case price
    case presentation
}

private func appOpenPaywallProperties(presentationId: UUID?, reason: String?) -> [String: AnalyticsPropertyValue] {
    var properties: [String: AnalyticsPropertyValue] = [
        "entry_point": .string(AnalyticsPaywallEntryPoint.appOpen.rawValue),
        "content_version": .string(premiumOfferContentVersion)
    ]
    if let presentationId { properties["presentation_id"] = .string(presentationId.uuidString.lowercased()) }
    if let reason { properties["reason"] = .string(reason) }
    return properties
}

enum AnalyticsStyleEntryPoint: String, Sendable, Equatable {
    case theme
    case accentColor = "accent_color"
    case accentTextColor = "accent_text_color"
    case reviewAnimations = "review_animations"
    case aiChatSuggestions = "ai_chat_suggestions"
    case appIcon = "app_icon"
}

struct AnalyticsPaywallPresentation: Sendable, Equatable {
    let id: UUID
    let entryPoint: AnalyticsPaywallEntryPoint
    let reviewTrigger: ReviewPaywallTrigger?
    let contentVersion: String

    var attributionProperties: [String: AnalyticsPropertyValue] {
        var properties: [String: AnalyticsPropertyValue] = [
            "presentation_id": .string(self.id.uuidString.lowercased()),
            "entry_point": .string(self.entryPoint.rawValue),
            "content_version": .string(self.contentVersion)
        ]
        if let reviewTrigger = self.reviewTrigger {
            properties["review_trigger"] = .string(reviewTrigger.rawValue)
        }
        return properties
    }
}

extension AnalyticsPaywallPresentation {
    init(id: UUID, entryPoint: AnalyticsPaywallEntryPoint, reviewTrigger: ReviewPaywallTrigger?) {
        self.init(id: id, entryPoint: entryPoint, reviewTrigger: reviewTrigger, contentVersion: "union-v1")
    }
}

enum AnalyticsPaywallAccountKind: String, Sendable, Equatable {
    case guest
    case registered
}

enum AnalyticsPaywallChoiceOutcome: String, Sendable, Equatable {
    case free
    case premium
    case styles
    case dismissed
}

enum AnalyticsSubscriptionPeriod: String, Sendable, Equatable {
    case monthly
    case annual
}

struct AnalyticsPremiumQuotes: Sendable, Equatable {
    let currency: String
    let monthlyMicros: Int?
    let annualMicros: Int?
}

enum AnalyticsPurchaseKind: String, Sendable, Equatable {
    case subscription
    case oneTime = "one_time"
}

/// Whether the offer being bought starts with an App Store free trial for this person.
enum AnalyticsPurchaseOfferType: String, Sendable, Equatable {
    case freeTrial = "free_trial"
    case standard
}

/// Only `failed` carries a code, because the catalog admits `error_code` with no other outcome.
enum AnalyticsPurchaseOutcome: Sendable, Equatable {
    case completed
    case cancelled
    case failed(errorCode: AnalyticsPurchaseErrorCode)
    case pending

    var catalogValue: String {
        switch self {
        case .completed:
            return "completed"
        case .cancelled:
            return "cancelled"
        case .failed:
            return "failed"
        case .pending:
            return "pending"
        }
    }
}

/**
 * Mirrors `productAnalyticsPurchaseErrorCodePattern`: `^(storekit|play|stripe|app|nserror):[A-Za-z0-9_.-]{1,96}$`.
 * The initializer is the only way to build one and always produces a match, because a code outside
 * the pattern makes the server reject the whole event.
 */
struct AnalyticsPurchaseErrorCode: Sendable, Equatable {
    /// Only the sources this client produces.
    enum Source: String, Sendable, Equatable {
        case storekit
        case app
        case nserror
    }

    let value: String

    /// Keeps the first 96 scalars of `code` and replaces each one outside `[A-Za-z0-9_.-]` with `_`.
    init(source: Source, code: String) {
        precondition(code.isEmpty == false, "A purchase error code needs at least one character after its source prefix.")
        var sanitized = String.UnicodeScalarView()
        for scalar in code.unicodeScalars.prefix(96) {
            sanitized.append(isAnalyticsPurchaseErrorCodeScalar(scalar: scalar) ? scalar : "_")
        }
        self.value = "\(source.rawValue):\(String(sanitized))"
    }
}

private func isAnalyticsPurchaseErrorCodeScalar(scalar: Unicode.Scalar) -> Bool {
    switch scalar {
    case "A"..."Z", "a"..."z", "0"..."9", "_", ".", "-":
        return true
    default:
        return false
    }
}

enum AnalyticsPurchaseRestoreOutcome: String, Sendable, Equatable {
    case restored
    case nothingToRestore = "nothing_to_restore"
    case failed
}

/// Deliberately only the App Store: `stripe_portal` and `google_play` are the web and Android
/// destinations.
enum AnalyticsSubscriptionManagementDestination: String, Sendable, Equatable {
    case appStore = "app_store"
}

/**
 * The catalog name of the loss-reporting event, needed by the delivery path: a refused
 * `analytics_events_dropped` must never be counted into a replacement, or the replacement is refused
 * for the same reason and the client posts forever without the queue ever changing.
 */
let analyticsEventsDroppedEventName: String = "analytics_events_dropped"

enum AnalyticsDroppedReason: String, Sendable, Equatable {
    case queueOverflow = "queue_overflow"
    case ttlExpired = "ttl_expired"
    case rejected
}

enum AnalyticsPropertyValue: Sendable, Equatable, Codable {
    case string(String)
    case integer(Int)
    case boolean(Bool)

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let integer = try? container.decode(Int.self) {
            self = .integer(integer)
            return
        }
        if let boolean = try? container.decode(Bool.self) {
            self = .boolean(boolean)
            return
        }

        self = .string(try container.decode(String.self))
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let value):
            try container.encode(value)
        case .integer(let value):
            try container.encode(value)
        case .boolean(let value):
            try container.encode(value)
        }
    }
}

extension AnalyticsEvent {
    static func catalogDeckInstallStarted(packageSlug: String) -> Self {
        .catalogDeckInstallStarted(packageSlug: packageSlug, packageVersionId: nil)
    }

    var eventName: String {
        switch self {
        case .firstReviewOnboardingCompleted:
            return "first_review_onboarding_completed"
        case .firstReviewOnboardingReset:
            return "first_review_onboarding_reset"
        case .appleAdsAttribution:
            return "apple_ads_attribution"
        case .appOpened:
            return "app_opened"
        case .screenViewed:
            return "screen_viewed"
        case .navigationSelected:
            return "navigation_selected"
        case .signInCodeRequested, .signInCodeRequestedWithMethod:
            return "signin_code_requested"
        case .signInSucceeded, .signInSucceededWithMethod:
            return "signin_succeeded"
        case .signInFailed, .signInFailedWithMethod:
            return "signin_failed"
        case .authMethodSelected:
            return "auth_method_selected"
        case .authCodeFormShown:
            return "auth_code_form_shown"
        case .authCodeSubmitted:
            return "auth_code_submitted"
        case .authCodeResendRequested:
            return "auth_code_resend_requested"
        case .authCodeRequestFinished:
            return "auth_code_request_finished"
        case .authCodeVerificationFinished:
            return "auth_code_verification_finished"
        case .authProviderRequested:
            return "auth_provider_requested"
        case .authProviderFinished:
            return "auth_provider_finished"
        case .authSessionAccepted:
            return "auth_session_accepted"
        case .authAccountReady:
            return "auth_account_ready"
        case .authAccountLinkFinished:
            return "auth_account_link_finished"
        case .authGuestUpgradeFinished:
            return "auth_guest_upgrade_finished"
        case .signedOut:
            return "signed_out"
        case .reviewCardRevealed:
            return "review_card_revealed"
        case .reviewAnswerFailed:
            return "review_answer_failed"
        case .reviewMenuOpened:
            return "review_menu_opened"
        case .reviewMenuAction:
            return "review_menu_action"
        case .reviewMenuClosed:
            return "review_menu_closed"
        case .reviewModeSelected:
            return "review_mode_selected"
        case .reviewModeChanged:
            return "review_mode_changed"
        case .reviewQueueOpened:
            return "review_queue_opened"
        case .reviewQueueClosed:
            return "review_queue_closed"
        case .reviewLaterToggled:
            return "review_later_toggled"
        case .reviewTimingSaved:
            return "review_timing_saved"
        case .reviewDeferred:
            return "review_deferred"
        case .reviewActionFailed, .reviewTimingInvalid:
            return "review_action_failed"
        case .practiceStarted:
            return "practice_started"
        case .practiceEnded:
            return "practice_ended"
        case .practiceCardShown:
            return "practice_card_shown"
        case .practiceCardRevealed:
            return "practice_card_revealed"
        case .promptAnswered:
            return "prompt_answered"
        case .permissionPromptAnswered:
            return "permission_prompt_answered"
        case .mediaAttached:
            return "media_attached"
        case .mediaUploadFailed:
            return "media_upload_failed"
        case .chatAttachmentSendRejected:
            return "chat_attachment_send_rejected"
        case .chatFileUploadAttempted:
            return "chat_file_upload_attempted"
        case .notificationScheduled:
            return "notification_scheduled"
        case .notificationOpened:
            return "notification_opened"
        case .widgetOpened:
            return "widget_opened"
        case .widgetPlacementChanged:
            return "widget_placement_changed"
        case .cardCreateStarted:
            return "card_create_started"
        case .manualCardSaved:
            return "manual_card_saved"
        case .dictationStarted:
            return "dictation_started"
        case .dictationFailed:
            return "dictation_failed"
        case .syncFailed:
            return "sync_failed"
        #if !os(watchOS)
        case .importOpened:
            return "import_opened"
        case .importSourceSelected:
            return "import_source_selected"
        case .importStarted:
            return "import_started"
        case .exportOpened:
            return "export_opened"
        case .exportFormatSelected:
            return "export_format_selected"
        case .exportStarted:
            return "export_started"
        case .filePickerOpened:
            return "file_picker_opened"
        case .fileAttached:
            return "file_attached"
        case .catalogOpened:
            return "catalog_opened"
        case .catalogSearched:
            return "catalog_searched"
        case .catalogFiltered:
            return "catalog_filtered"
        case .catalogSorted:
            return "catalog_sorted"
        case .catalogDeckOpened:
            return "catalog_deck_opened"
        case .catalogInstallFailed:
            return "catalog_install_failed"
        case .librarySearched:
            return "library_searched"
        case .libraryFiltered:
            return "library_filtered"
        case .librarySorted:
            return "library_sorted"
        case .reviewFilterSelected:
            return "review_filter_selected"
        case .reviewUndoRequested:
            return "review_undo_requested"
        case .reviewSpeechRequested:
            return "review_speech_requested"
        case .deckReviewRequested:
            return "deck_review_requested"
        case .reviewCardAIRequested:
            return "review_card_ai_requested"
        case .chatReviewRequested:
            return "chat_review_requested"
        case .chatSuggestionsShown:
            return "chat_suggestions_shown"
        case .chatSuggestionSelected:
            return "chat_suggestion_selected"
        case .aiConsentShown:
            return "ai_consent_shown"
        case .chatNewRequested:
            return "chat_new_requested"
        case .chatHistoryOpened:
            return "chat_history_opened"
        case .chatSwitched:
            return "chat_switched"
        case .chatStopRequested:
            return "chat_stop_requested"
        #endif
        case .catalogDeckInstallStarted:
            return "catalog_deck_install_started"
        case .catalogAIDeckClicked:
            return "catalog_ai_deck_clicked"
        case .styleSettingsOpened:
            return "style_settings_opened"
        case .stylePreviewStarted:
            return "style_preview_started"
        case .stylePreviewKeepRequested:
            return "style_preview_keep_requested"
        case .stylePreviewExpired:
            return "style_preview_expired"
        case .paywallHintShown:
            return "paywall_hint_shown"
        case .paywallHintTapped:
            return "paywall_hint_tapped"
        case .paywallEligible:
            return "paywall_eligible"
        case .paywallSkipped:
            return "paywall_skipped"
        case .paywallFailed:
            return "paywall_failed"
        case .premiumSettingsTapped:
            return "premium_settings_tapped"
        case .paywallOpened:
            return "paywall_opened"
        case .paywallShown:
            return "paywall_shown"
        case .paywallChoice:
            return "paywall_choice"
        case .purchaseStarted:
            return "purchase_started"
        case .purchaseFinished:
            return "purchase_finished"
        case .purchaseRestoreFinished:
            return "purchase_restore_finished"
        case .subscriptionManagementOpened:
            return "subscription_management_opened"
        case .storeReviewRequested:
            return "store_review_requested"
        case .analyticsEventsDropped:
            return analyticsEventsDroppedEventName
        }
    }

    /**
     * `screen` is a top-level event field on the wire, never a property: a surface placed inside
     * `properties` is rejected `unknown_property`. The cases below carry one of their own, and they
     * are exactly the events the server catalog marks `requiresScreen`; every other event takes the
     * surface the caller was on, if any.
     */
    var declaredScreen: AnalyticsSurface? {
        switch self {
        case .screenViewed(let screen, _), .navigationSelected(let screen, _, _):
            return screen
        case .reviewCardRevealed, .reviewMenuOpened, .reviewMenuAction, .reviewMenuClosed,
             .reviewModeSelected, .reviewModeChanged, .reviewQueueOpened, .reviewQueueClosed,
             .reviewDeferred, .practiceStarted, .practiceEnded, .practiceCardShown, .practiceCardRevealed:
            return .review
        case .styleSettingsOpened, .premiumSettingsTapped:
            return .settings
        case .paywallOpened(let presentation):
            return presentation.entryPoint == .subscriptionSettings ? .settings : nil
        case .paywallHintTapped:
            return .ai
        case .reviewLaterToggled:
            return .settingsLater
        case .reviewTimingSaved(let control, _), .reviewTimingInvalid(let control):
            return control.screen
        case .reviewActionFailed(let action, _):
            return action.screen
        case .manualCardSaved:
            return .cardEditor
        // The catalog requires a surface on both sign-in steps, and the sign-in flow always knows
        // which of its two surfaces it is running on, so the value travels with the event instead
        // of being left to a `track(screen:)` a call site can forget.
        case .signInCodeRequested(let screen), .signInSucceeded(let screen):
            return screen
        case .signInCodeRequestedWithMethod(_, let screen), .signInSucceededWithMethod(_, let screen):
            return screen
        case .authMethodSelected(_, let screen),
             .authCodeFormShown(_, let screen),
             .authCodeSubmitted(_, let screen),
             .authCodeResendRequested(_, let screen),
             .authProviderRequested(_, let screen),
             .authSessionAccepted(_, let screen),
             .authAccountReady(_, let screen):
            return screen
        case .authCodeVerificationFinished(_, _, let screen),
             .authProviderFinished(_, _, let screen),
             .authAccountLinkFinished(_, _, let screen),
             .authGuestUpgradeFinished(_, _, let screen):
            return screen
        case .authCodeRequestFinished(_, _, _, let screen):
            return screen
        // The catalog requires a surface on the attachment, and this app attaches from the chat and
        // from the card editor, so the screen is carried by the event rather than left to the call
        // site: a caller that forgot it would produce an event the server rejects `missing_screen`.
        case .mediaAttached(_, let screen):
            return screen
        // The catalog requires a surface on the start, and dictation has no home on this client
        // other than the AI chat composer, so there is nothing for a call site to choose.
        case .dictationStarted:
            return .ai
        default:
            return nil
        }
    }

    /**
     * Counters are clamped at zero because the
     * catalog admits no negative value and the table they land in is append-only.
     */
    var properties: [String: AnalyticsPropertyValue] {
        switch self {
        case .firstReviewOnboardingCompleted(let source):
            return ["source": .string(source.rawValue)]
        case .firstReviewOnboardingReset:
            return [:]
        case .appleAdsAttribution(let result):
            return result.properties
        case .appOpened(let launchType):
            return ["launch_type": .string(launchType.rawValue)]
        case .screenViewed(_, let reviewPromptConfigVersion):
            guard let reviewPromptConfigVersion else { return [:] }
            return ["review_prompt_config_version": .string(reviewPromptConfigVersion)]
        case .navigationSelected(_, let destination, let entryPoint):
            return [
                "destination": .string(analyticsSurface(tab: destination).rawValue),
                "entry_point": .string(entryPoint.rawValue)
            ]
        case .signInCodeRequested, .signInSucceeded:
            return [:]
        case .signInFailed(let reason):
            return ["reason": .string(reason.rawValue)]
        case .signInCodeRequestedWithMethod(let method, _), .signInSucceededWithMethod(let method, _):
            return ["method": .string(method.rawValue)]
        case .signInFailedWithMethod(let method, let reason):
            return ["method": .string(method.rawValue), "reason": .string(reason.rawValue)]
        case .authMethodSelected(let method, _):
            return ["method": .string(method.rawValue)]
        case .authCodeFormShown(let method, _):
            return ["method": .string(method.rawValue)]
        case .authCodeSubmitted(let method, _):
            return ["method": .string(method.rawValue)]
        case .authCodeResendRequested(let method, _):
            return ["method": .string(method.rawValue)]
        case .authCodeRequestFinished(let method, let action, let outcome, _):
            return ["method": .string(method.rawValue), "action": .string(action.rawValue), "outcome": .string(outcome.rawValue)]
        case .authCodeVerificationFinished(let method, let outcome, _):
            return ["method": .string(method.rawValue), "outcome": .string(outcome.rawValue)]
        case .authProviderRequested(let method, _):
            return ["method": .string(method.rawValue)]
        case .authProviderFinished(let method, let outcome, _):
            return ["method": .string(method.rawValue), "outcome": .string(outcome.rawValue)]
        case .authSessionAccepted(let method, _):
            return ["method": .string(method.rawValue)]
        case .authAccountReady(let method, _):
            return ["method": .string(method.rawValue)]
        case .authAccountLinkFinished(let method, let outcome, _):
            return ["method": .string(method.rawValue), "outcome": .string(outcome.rawValue)]
        case .authGuestUpgradeFinished(let method, let outcome, _):
            return ["method": .string(method.rawValue), "outcome": .string(outcome.rawValue)]
        case .signedOut(let reason):
            return ["reason": .string(reason.rawValue)]
        case .reviewCardRevealed:
            return [:]
        case .reviewAnswerFailed(let reason):
            return ["reason": .string(reason.rawValue)]
        case .reviewMenuOpened(let mode), .reviewMenuClosed(let mode),
             .reviewQueueOpened(let mode), .reviewQueueClosed(let mode):
            return ["mode": .string(mode.rawValue)]
        case .reviewMenuAction(let mode, let action):
            return ["mode": .string(mode.rawValue), "action": .string(action.rawValue)]
        case .reviewModeSelected(let previousMode, let mode), .reviewModeChanged(let previousMode, let mode):
            return ["previous_mode": .string(previousMode.rawValue), "mode": .string(mode.rawValue)]
        case .reviewLaterToggled(let enabled):
            return ["enabled": .boolean(enabled)]
        case .reviewTimingSaved(let control, let delaySeconds):
            return ["field": .string(control.field), "delay_seconds": .integer(delaySeconds)]
        case .reviewDeferred(let mode, let delaySeconds):
            return ["mode": .string(mode.rawValue), "delay_seconds": .integer(delaySeconds)]
        case .reviewActionFailed(let action, let reason):
            var properties = action.properties
            properties["reason"] = .string(reason.rawValue)
            return properties
        case .reviewTimingInvalid(let control):
            var properties = AnalyticsReviewAction.saveTiming(control: control).properties
            properties["reason"] = .string("invalid_duration")
            return properties
        case .practiceStarted:
            return [:]
        case .practiceEnded(let reason):
            return ["reason": .string(reason.rawValue)]
        case .practiceCardShown(let shownEarly), .practiceCardRevealed(let shownEarly):
            return ["shown_early": .boolean(shownEarly)]
        case .promptAnswered(let prompt, let outcome):
            return [
                "prompt": .string(prompt.rawValue),
                "outcome": .string(outcome.rawValue)
            ]
        case .permissionPromptAnswered(let permission, let outcome):
            return [
                "permission": .string(permission.rawValue),
                "outcome": .string(outcome.rawValue)
            ]
        case .mediaAttached(let source, _):
            return ["source": .string(source.rawValue)]
        case .mediaUploadFailed(let reason):
            return ["reason": .string(reason.rawValue)]
        case .chatAttachmentSendRejected(let reason):
            return ["reason": .string(reason.rawValue)]
        case .chatFileUploadAttempted(let outcome, let sizeBytes):
            var properties: [String: AnalyticsPropertyValue] = ["outcome": .string(outcome.rawValue)]
            if let sizeBytes {
                properties["size_bytes"] = .integer(sizeBytes)
            }
            return properties
        case .notificationScheduled(let notificationKind), .notificationOpened(let notificationKind):
            return ["notification_kind": .string(notificationKind.rawValue)]
        case .widgetOpened(let widgetSize, let widgetKind):
            return [
                "widget_size": .string(widgetSize.rawValue),
                "widget_kind": .string(widgetKind.rawValue)
            ]
        case .widgetPlacementChanged(let widgetKind, let smallCount, let mediumCount, let largeCount, let accessoryCounts):
            var properties: [String: AnalyticsPropertyValue] = [
                "widget_kind": .string(widgetKind.rawValue),
                "small_count": .integer(max(0, smallCount)),
                "medium_count": .integer(max(0, mediumCount)),
                "large_count": .integer(max(0, largeCount))
            ]
            if let accessoryCounts {
                properties["accessory_circular_count"] = .integer(max(0, accessoryCounts.circularCount))
                properties["accessory_rectangular_count"] = .integer(max(0, accessoryCounts.rectangularCount))
                properties["accessory_inline_count"] = .integer(max(0, accessoryCounts.inlineCount))
            }
            return properties
        case .cardCreateStarted(let entryPoint):
            return ["entry_point": .string(entryPoint.rawValue)]
        case .manualCardSaved:
            return [:]
        case .dictationStarted:
            return [:]
        case .dictationFailed(let reason):
            return ["reason": .string(reason.rawValue)]
        case .syncFailed(let reason):
            return ["reason": .string(reason.rawValue)]
        #if !os(watchOS)
        case .importOpened, .exportOpened, .libraryFiltered, .librarySorted, .reviewUndoRequested,
             .deckReviewRequested, .reviewCardAIRequested, .chatReviewRequested, .aiConsentShown,
             .chatNewRequested, .chatHistoryOpened, .chatSwitched, .chatStopRequested:
            return [:]
        case .importSourceSelected(let source):
            return ["source": .string(source.analyticsSource)]
        case .importStarted(let source, let fileCount):
            return ["source": .string(source.analyticsSource), "file_count": .integer(max(0, fileCount))]
        case .exportFormatSelected(let format), .exportStarted(let format):
            return ["format": .string(format.analyticsFormat)]
        case .filePickerOpened(let origin, let kind):
            var properties = origin.properties
            properties["kind"] = .string(kind.rawValue)
            return properties
        case .fileAttached(let origin, let format, let sizeBytes):
            var properties = origin.properties
            properties["format"] = .string(format.rawValue)
            if let sizeBytes { properties["size_bytes"] = .integer(max(0, sizeBytes)) }
            return properties
        case .catalogOpened(let entryPoint):
            return ["entry_point": .string(entryPoint.rawValue)]
        case .catalogSearched(let query, let resultCount):
            var properties: [String: AnalyticsPropertyValue] = [
                "query_length": .integer(query.length),
                "result_count": .integer(max(0, resultCount))
            ]
            if let text = query.text { properties["query_text"] = .string(text) }
            return properties
        case .catalogFiltered(let resultCount):
            return ["result_count": .integer(max(0, resultCount))]
        case .catalogSorted(let sort, let resultCount):
            return ["sort": .string(sort.analyticsSort), "result_count": .integer(max(0, resultCount))]
        case .catalogDeckOpened(let packageSlug):
            return ["package_slug": .string(packageSlug)]
        case .catalogInstallFailed(let packageVersionId, let stage, let reason):
            return [
                "package_version_id": .string(packageVersionId),
                "stage": .string(stage.rawValue),
                "reason": .string(reason.rawValue)
            ]
        case .librarySearched(let queryLength, let resultCount):
            return ["query_length": .integer(max(0, queryLength)), "result_count": .integer(max(0, resultCount))]
        case .reviewFilterSelected(let kind):
            return ["kind": .string(kind.rawValue)]
        case .reviewSpeechRequested(let side):
            return ["side": .string(side == .front ? "front" : "back")]
        case .chatSuggestionsShown(let count):
            return ["count": .integer(max(0, count))]
        case .chatSuggestionSelected(let index):
            return ["index": .integer(max(0, index))]
        #endif
        case .catalogDeckInstallStarted(let packageSlug, let packageVersionId):
            var properties: [String: AnalyticsPropertyValue] = ["package_slug": .string(packageSlug)]
            if let packageVersionId { properties["package_version_id"] = .string(packageVersionId) }
            return properties
        case .catalogAIDeckClicked(let resultCount):
            return ["result_count": .integer(max(0, resultCount))]
        case .styleSettingsOpened(let entryPoint):
            return ["entry_point": .string(entryPoint.rawValue)]
        case .stylePreviewStarted(let previewId, let entryPoint):
            return ["preview_id": .string(previewId.uuidString.lowercased()), "entry_point": .string(entryPoint.rawValue)]
        case .stylePreviewKeepRequested(let previewId, let presentationId):
            return [
                "preview_id": .string(previewId.uuidString.lowercased()),
                "presentation_id": .string(presentationId.uuidString.lowercased())
            ]
        case .stylePreviewExpired(let previewId):
            return ["preview_id": .string(previewId.uuidString.lowercased())]
        case .paywallHintShown(let presentationId, let contentVersion, let createdCardCount):
            return [
                "presentation_id": .string(presentationId.uuidString.lowercased()),
                "entry_point": .string(AnalyticsPaywallEntryPoint.chatResult.rawValue),
                "content_version": .string(contentVersion),
                "created_card_count": .integer(createdCardCount)
            ]
        case .paywallHintTapped(let presentationId, let contentVersion):
            return AnalyticsPaywallPresentation(
                id: presentationId, entryPoint: .chatResult, reviewTrigger: nil, contentVersion: contentVersion
            ).attributionProperties
        case .paywallEligible(let presentationId):
            return appOpenPaywallProperties(presentationId: presentationId, reason: nil)
        case .paywallSkipped(let reason, let presentationId):
            return appOpenPaywallProperties(presentationId: presentationId, reason: reason.rawValue)
        case .paywallFailed(let reason, let presentationId):
            return appOpenPaywallProperties(presentationId: presentationId, reason: reason.rawValue)
        case .premiumSettingsTapped(let presentationId):
            return AnalyticsPaywallPresentation(
                id: presentationId, entryPoint: .subscriptionSettings, reviewTrigger: nil, contentVersion: premiumOfferContentVersion
            ).attributionProperties
        case .paywallOpened(let presentation):
            return presentation.attributionProperties
        case .paywallShown(
            let presentation, let localDate, let timeZone, let accountKind, let offerType,
            let reviewPromptConfigVersion, let period, let quotes
        ):
            var properties = presentation.attributionProperties
            properties["local_date"] = .string(localDate)
            properties["time_zone"] = .string(timeZone)
            if let period { properties["period"] = .string(period.rawValue) }
            if let quotes {
                properties["price_currency"] = .string(quotes.currency)
                if let monthly = quotes.monthlyMicros { properties["monthly_price_micros"] = .integer(monthly) }
                if let annual = quotes.annualMicros { properties["annual_price_micros"] = .integer(annual) }
            }
            if let accountKind { properties["account_kind"] = .string(accountKind.rawValue) }
            if let offerType { properties["offer_type"] = .string(offerType.rawValue) }
            if let reviewPromptConfigVersion { properties["review_prompt_config_version"] = .string(reviewPromptConfigVersion) }
            return properties
        case .paywallChoice(let presentation, let outcome, let offerType, let period):
            var properties = presentation.attributionProperties
            properties["outcome"] = .string(outcome.rawValue)
            if outcome == .styles { properties["kind"] = .string(AnalyticsPurchaseKind.oneTime.rawValue) }
            if outcome == .premium {
                properties["kind"] = .string(AnalyticsPurchaseKind.subscription.rawValue)
                if let period { properties["period"] = .string(period.rawValue) }
            }
            if outcome != .styles, let offerType { properties["offer_type"] = .string(offerType.rawValue) }
            return properties
        case .purchaseStarted(let offerType, let presentation, let kind, let period):
            var properties = presentation?.attributionProperties ?? [:]
            if let period { properties["period"] = .string(period.rawValue) }
            properties["kind"] = .string(kind.rawValue)
            if let offerType { properties["offer_type"] = .string(offerType.rawValue) }
            return properties
        case .purchaseFinished(let outcome, let presentation, let kind, let period):
            var properties = presentation?.attributionProperties ?? [:]
            if let period { properties["period"] = .string(period.rawValue) }
            properties["kind"] = .string(kind.rawValue)
            properties["outcome"] = .string(outcome.catalogValue)
            if case .failed(let errorCode) = outcome { properties["error_code"] = .string(errorCode.value) }
            return properties
        case .purchaseRestoreFinished(let outcome):
            return ["outcome": .string(outcome.rawValue)]
        case .subscriptionManagementOpened(let destination):
            return ["destination": .string(destination.rawValue)]
        case .storeReviewRequested(let reviewPromptConfigVersion):
            return ["review_prompt_config_version": .string(reviewPromptConfigVersion)]
        case .analyticsEventsDropped(let reason, let count):
            return [
                "reason": .string(reason.rawValue),
                "count": .integer(max(0, count))
            ]
        }
    }

    var satisfiesCatalogValueConstraints: Bool {
        switch self {
        case .reviewModeChanged(let previousMode, let mode):
            return previousMode != mode
        case .reviewTimingSaved(_, let seconds), .reviewDeferred(_, let seconds):
            return (1...Int(Int32.max)).contains(seconds)
        case .paywallHintShown(_, _, let createdCardCount):
            return createdCardCount >= 0
        case .purchaseStarted(let offerType, _, let kind, _):
            return kind != .oneTime || offerType != .freeTrial
        #if !os(watchOS)
        case .catalogDeckOpened(let packageSlug):
            return isAnalyticsCatalogSlug(value: packageSlug)
        case .catalogInstallFailed(let packageVersionId, _, _):
            return isAnalyticsPackageVersionId(packageVersionId)
        #endif
        case .catalogDeckInstallStarted(let packageSlug, let packageVersionId):
            return isAnalyticsCatalogSlug(value: packageSlug) && (packageVersionId.map(isAnalyticsPackageVersionId) ?? true)
        default:
            return true
        }
    }
}

private func isAnalyticsPackageVersionId(_ value: String) -> Bool {
    guard isAnalyticsUuidString(value: value), let uuid = UUID(uuidString: value) else { return false }
    return (1...8).contains(uuid.uuid.6 >> 4) && uuid.uuid.8 >> 6 == 2
}

/// Mirrors `productAnalyticsSlugPattern`: `^[a-z0-9](?:[a-z0-9-]{0,118}[a-z0-9])?$`.
func isAnalyticsCatalogSlug(value: String) -> Bool {
    let characters = Array(value.utf8)
    guard characters.count >= 1 && characters.count <= 120 else {
        return false
    }

    func isLowercaseAlphanumeric(_ byte: UInt8) -> Bool {
        (byte >= 97 && byte <= 122) || (byte >= 48 && byte <= 57)
    }

    guard isLowercaseAlphanumeric(characters[0]) else {
        return false
    }
    guard characters.count > 1 else {
        return true
    }
    guard isLowercaseAlphanumeric(characters[characters.count - 1]) else {
        return false
    }

    for byte in characters[1..<(characters.count - 1)] {
        guard isLowercaseAlphanumeric(byte) || byte == 45 else {
            return false
        }
    }

    return true
}
