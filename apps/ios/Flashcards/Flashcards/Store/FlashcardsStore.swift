import Foundation
import Observation

let accountDeletionPendingUserDefaultsKey: String = "account-deletion-pending"
let testModeEnabledUserDefaultsKey: String = "test-mode-enabled"
let accountDeletionConfirmationText: String = "delete my account"
let cloudSyncFastPollingIntervalSeconds: TimeInterval = 15
let cloudSyncDefaultPollingIntervalSeconds: TimeInterval = 60
let cloudSyncFastPollingDurationSeconds: TimeInterval = 120
let cloudImmediateSyncDebounceIntervalSeconds: TimeInterval = 1

func usesFastCloudSyncPolling(tab: AppTab) -> Bool {
    tab == .review || tab == .library
}

func isProgressConsumerTab(tab: AppTab) -> Bool {
    tab == .review || tab == .progress
}

func isCloudSyncFastPollingActive(selectedTab: AppTab, fastPollingUntil: Date?, now: Date) -> Bool {
    if usesFastCloudSyncPolling(tab: selectedTab) {
        return true
    }

    guard let fastPollingUntil else {
        return false
    }

    return now < fastPollingUntil
}

func currentCloudSyncPollingInterval(selectedTab: AppTab, fastPollingUntil: Date?, now: Date) -> TimeInterval {
    if isCloudSyncFastPollingActive(selectedTab: selectedTab, fastPollingUntil: fastPollingUntil, now: now) {
        return cloudSyncFastPollingIntervalSeconds
    }

    return cloudSyncDefaultPollingIntervalSeconds
}

func extendCloudSyncFastPollingUntil(currentDeadline: Date?, now: Date, duration: TimeInterval) -> Date {
    let nextDeadline = now.addingTimeInterval(duration)

    guard let currentDeadline else {
        return nextDeadline
    }

    return max(currentDeadline, nextDeadline)
}

enum AccountDeletionState: Equatable {
    case hidden
    case inProgress
    case failed
}

@MainActor
@Observable
final class FlashcardsStore {
    let offlineMedia = OfflineMediaDownloads()
    var workspace: Workspace? {
        didSet {
            if oldValue?.workspaceId != workspace?.workspaceId { offlineMedia.reconcile() }
        }
    }
    var userSettings: UserSettings?
    var schedulerSettings: WorkspaceSchedulerSettings?
    var cloudSettings: CloudSettings? {
        didSet {
            self.storageFullEpisode.updateInstallation(self.cloudSettings)
            offlineMedia.contextChanged()
        }
    }
    @ObservationIgnored let storageFullEpisode: StorageFullEpisode
    var preservedGuestWorkspaceLink: PreservedGuestWorkspaceLink? = nil
    var cloudServerIdentityRevision: UUID = UUID() {
        didSet { offlineMedia.contextChanged() }
    }
    var firstReviewOnboardingCompleted: Bool? = nil
    var firstCardAdditionOnboardingCompleted: Bool? = nil
    var serverSupportsFirstCardAdditionOnboarding: Bool? = nil
    var accountPreferences: AccountPreferences
    var pendingAccentColor: PendingAccountAccent<AccountAccentColor>? = nil
    var pendingAccentTextColor: PendingAccountAccent<AccountAccentTextColor>? = nil
    @ObservationIgnored var isAccentColorSaveScheduled: Bool = false
    /// Users whose app language this process already tried to save; a failure waits for the next launch.
    @ObservationIgnored var attemptedAppLanguageSaveUserIds: Set<String> = []
    /// The product-analytics switch as the client actually holds it, which is the stored answer except
    /// in a UI-test launch, where it is forced off. Read at init so it is right offline and before the
    /// launch's first `/me`; see `ProductAnalyticsPreference`.
    var isProductAnalyticsEnabled: Bool
    var cards: [Card]
    var decks: [Deck]
    var selectedReviewFilter: ReviewFilter {
        didSet {
            if self.selectedReviewFilter != oldValue {
                self.appliedReviewDueCutoff = nil
                self.scheduleNextDueRefresh(nextDueAt: nil)
            }
        }
    }
    var reviewQueue: [Card]
    var presentedReviewCard: Card?
    /// Signals a transient Review presentation reset after an explicit workspace switch or progress reset.
    var reviewPresentationResetRevision: Int = 0
    var workspaceReviewDue: WorkspaceReviewDueState? = nil
    var workspaceReviewDueRatingVersion: Int = 0
    @ObservationIgnored var workspaceReviewDueRatingSavesInFlight: Int = 0
    var appliedReviewDueCutoff: Date? = nil
    var appliedReviewLoadState: AppliedReviewLoadState = .settled
    var reviewCounts: ReviewCounts
    var isReviewHeadLoading: Bool
    var isReviewCountsLoading: Bool
    var isReviewQueueChunkLoading: Bool
    var progressScreenSnapshot: ProgressScreenSnapshot?
    var progressSnapshot: ProgressSnapshot? {
        self.progressScreenSnapshot?.progress
    }
    #if !targetEnvironment(macCatalyst)
    /// The Progress history the Home Screen widgets show: the Progress screen's snapshot when it publishes, otherwise
    /// one built from the Review streak badge's render, which `progressSnapshot` deliberately skips.
    var widgetProgressSnapshot: ProgressSnapshot? = nil
    /// The `progressReviewScheduleLocalRevision` `reviewScheduleSnapshot` was published at; a rating or sync on
    /// another tab moves past it without republishing.
    @ObservationIgnored var reviewScheduleSnapshotPublishedLocalRevision: Int? = nil
    #endif
    var reviewScheduleSnapshot: ReviewScheduleSnapshot?
    var progressLeaderboardSnapshot: ProgressLeaderboardSnapshot?
    var progressStreakLeaderboardSnapshot: ProgressStreakLeaderboardSnapshot?
    var reviewLeaderboardBadgeState: ReviewLeaderboardBadgeState
    var reviewProgressBadgeState: ReviewProgressBadgeState
    var progressErrorMessage: String
    var isProgressRefreshing: Bool
    var communityPublicProfile: CommunityPublicProfile?
    var cloudEntitlement: CloudEntitlement? {
        didSet {
            if oldValue != self.cloudEntitlement { self.invalidateAIUsageForEntitlementChange() }
        }
    }
    var stylePreviewState = StylePreviewState()
    @ObservationIgnored var stylePreviewStorageKey: String?
    @ObservationIgnored var stylePreviewExpiryTask: Task<Void, Never>?
    @ObservationIgnored var stylePreviewSaveId: UUID?
    var globalErrorMessage: String
    var syncStatus: SyncStatus
    var lastSuccessfulCloudSyncAt: String?
    var cloudSyncFastPollingUntil: Date?
    var isStudyingDuringCredentialRecovery = false
    var cloudCredentialRecoveryState: CloudCredentialRecoveryState? {
        didSet {
            isStudyingDuringCredentialRecovery = false
            offlineMedia.contextChanged()
        }
    }
    var customGuestWorkspacePauseState: CustomGuestWorkspacePauseState? {
        didSet { offlineMedia.contextChanged() }
    }
    var pendingReviewCardIds: Set<String>
    var reviewSubmissionFailure: ReviewSubmissionFailure?
    var pendingStudyTarget: StudyUndoTarget?
    var studyHistoryVersion = 0
    var studyRejections: (ReviewStudyScope, StudyRejections)?
    @ObservationIgnored var restoredStudyCards: [AnalyticsReviewMode: RestoredStudyCard] = [:]
    /// Session-only buffer used to decide when to show the frequent-"Hard" reminder.
    @ObservationIgnored var reviewHardReminderRecentRatings: [ReviewRating]
    var isReviewHardReminderPresented: Bool
    var currentTransientBanner: TransientBanner?
    var queuedTransientBanners: [TransientBanner]
    var isTestModeEnabled: Bool
    var appIconSelection: AppIconOption
    @ObservationIgnored var isAppIconChangeInFlight: Bool
    /// The "Use my own OpenAI key" switch; the key itself is read from the Keychain only when needed.
    var isOwnOpenAIKeyEnabled: Bool
    /// Whether AI requests carry the person's own key now: the switch is on and the stored key is not empty.
    var isOwnOpenAIKeyActive: Bool
    /// The last `GET /me/ai-usage` read; see `FlashcardsStore+AIUsage`.
    var aiUsageSnapshot: AIUsageSnapshot?
    @ObservationIgnored var aiUsageRefreshGeneration = 0
    var reviewNotificationsSettings: ReviewNotificationsSettings
    var strictRemindersSettings: StrictRemindersSettings
    var reviewReminderAttentionState: ReviewReminderAttentionState?
    var isReviewNotificationPrePromptPresented: Bool
    /// The OS permission read when the pre-prompt was presented; it decides what "Continue" opens.
    var reviewNotificationPrePromptPermissionStatus: ReviewNotificationPermissionStatus
    @ObservationIgnored var reviewNotificationPrePromptLastShownAt: Date?
    var guestSignInAfterReviewPromptState: GuestSignInAfterReviewPromptState
    var isGuestSignInAfterReviewPromptPresented: Bool
    var feedbackPresentation: FeedbackPresentation?
    @ObservationIgnored var pendingAutomaticFeedbackClaim: PendingAutomaticFeedbackClaim?
    private(set) var presentedTechnicalError: TechnicalErrorPresentation?
    var feedbackPromptState: PersistedFeedbackPromptState
    var activeCloudSignInSheetCount: Int
    /// What the presented sign-in sheet is showing and the work it started. Owned here because
    /// SwiftUI rebuilds that sheet's content within one presentation.
    var cloudSignInAttempt: CloudSignInAttemptState
    let cloudNativeSignIn = CloudNativeSignInCoordinator(
        social: CloudSocialAuthService(session: URLSession(configuration: .ephemeral)),
        email: CloudAuthService(),
        hintStore: CloudSignInHintStore(service: appBundleIdentifier() + ".sign-in-hint")
    )
    var accountDeletionState: AccountDeletionState
    var accountDeletionSuccessMessage: String?
    /// The after-review prompt rules: the cached remote config from `GET /me`, else the built-in defaults.
    var activeReviewPromptConfig: ReviewPromptConfig
    var savedReviewPromptOpportunity: SavedReviewPromptOpportunity? = nil
    var isPremiumPresentationActive: Bool = false
    var isSavedReviewPromptSurfaceAvailable: Bool = false {
        didSet {
            if self.isSavedReviewPromptSurfaceAvailable == false {
                self.savedReviewPromptOpportunity = nil
                self.pendingStoreReviewRequestAttempt = nil
            }
        }
    }
    @ObservationIgnored var paywallStateSyncId: UUID? = nil
    @ObservationIgnored var activePaywallStateSyncTask: Task<Void, Never>? = nil
    var pendingStoreReviewRequestAttempt: StoreReviewRequestAttempt?
    var uiTestLaunchPreparationStatus: FlashcardsUITestLaunchPreparationStatus
    var localReadVersion: Int {
        didSet { offlineMedia.reconcile() }
    }
    var deckDeletionVersion: Int = 0
    var recentTagBadgeSnapshot: RecentTagBadgeSnapshot?
    /// Card and deck snapshots can publish before the rest of the committed sync refresh finishes.
    var reviewDueSourceVersion: Int = 0
    /// Bumped when a rating or elapsed time changes due data; screens showing due data listen to it and
    /// `localReadVersion`, other screens only to `localReadVersion`.
    var reviewScheduleVersion: Int = 0
    @ObservationIgnored var activeReviewDataRebuildTask: Task<Void, Never>? = nil
    @ObservationIgnored var reviewDataLeftForegroundAt: Date? = nil
    @ObservationIgnored var nextDueRefreshTask: Task<Void, Never>? = nil
    var scheduledReviewDueRefresh: ScheduledReviewDueRefresh? = nil
    @ObservationIgnored var appliedReviewDueReconcileState: AppliedReviewDueReconcileState = .idle
    /// The database holds sync writes Review has not rebuilt from yet: set as soon as a sync applied remote
    /// changes, or failed after possibly applying pulled pages, and cleared by the sync rebuild in
    /// `applySyncResultWithoutBlockingReset`. See docs/fsrs-scheduling-logic.md#non-blocking-review.
    @ObservationIgnored var hasUnrebuiltSyncWrites: Bool = false
    @ObservationIgnored var executingCardMaintenanceWorkspaceIds: Set<String> = []
    @ObservationIgnored var cardMaintenanceRefreshGeneration = UUID()

    @ObservationIgnored let database: LocalDatabase?
    @ObservationIgnored let dependencies: FlashcardsStoreDependencies
    @ObservationIgnored let userDefaults: UserDefaults
    @ObservationIgnored let encoder: JSONEncoder
    @ObservationIgnored let decoder: JSONDecoder
    @ObservationIgnored var cloudServiceConfigurationValidator: any CloudServiceConfigurationValidating
    @ObservationIgnored var reviewRuntime: ReviewQueueRuntime
    @ObservationIgnored var reviewSubmissionOutboxMutationGate: ReviewSubmissionOutboxMutationGate
    /// Incremented when a bootstrap content load starts.
    @ObservationIgnored var bootstrapLoadStartSequence: Int
    /// Start sequence of the bootstrap load whose content is published; an older load never publishes over it.
    @ObservationIgnored var publishedBootstrapLoadSequence: Int
    @ObservationIgnored var cloudRuntime: CloudSessionRuntime
    var accountPreferencesIdentityKey: String? {
        didSet {
            if oldValue != self.accountPreferencesIdentityKey {
                self.pendingAccentColor = nil
                self.pendingAccentTextColor = nil
                self.accentColorIdentityGeneration += 1
            }
        }
    }
    @ObservationIgnored var accentColorIdentityGeneration: Int = 0
    @ObservationIgnored var accountPreferencesRefreshGeneration: Int
    @ObservationIgnored var communityProfileRefreshGeneration: Int
    @ObservationIgnored var isAccountPreferencesUpdateInFlight: Bool
    @ObservationIgnored var accountPreferencesUpdateTask: Task<Void, Never>?
    @ObservationIgnored var isAccountDeletionRunning: Bool
    var guestUpgradeStage: GuestUpgradeStage?
    var isGuestUpgradeLocalOutboxMutationBlocked: Bool
    var isDrainingGuestChatAttachments = false
    @ObservationIgnored var activeSpreadsheetImportTask: Task<Int, Error>?
    /// Whether the `signed_out` row for the sign-out currently being attempted has already been
    /// written, so a retry after a teardown that threw cannot write a second permanent row. Released
    /// by the identity boundary, where the credential that row went out under is cleared, so it
    /// cannot outlive the identity it describes; see `signOutCloudAccountFromPressedControl`.
    @ObservationIgnored var hasReportedPendingSignOut: Bool
    /// Whether the presented sign-in sheet still owes one `signin_failed`.
    @ObservationIgnored var isCloudSignInAttemptOpen: Bool
    /// The surface the presented sign-in sheet was opened from, and the `screen` its `signin_failed`
    /// carries. Latched when the attempt begins because the OTP step and the abandonment report both
    /// emit from places that no longer know the presenter.
    @ObservationIgnored var cloudSignInOriginSurface: AnalyticsSurface?
    /// Whether the credential-recovery gate was already up when the sign-in attempt began. A gate
    /// that flips while the sheet is on screen takes the surface away instead of the person closing
    /// it, and the abandonment report is suppressed on that mismatch.
    @ObservationIgnored var wasCredentialRecoveryGateActiveAtSignInStart: Bool
    /// Whether a background analytics guest identity claim is already in flight. Sign-in and startup
    /// both start one, and two claims racing would send the same guest token twice.
    @ObservationIgnored var isAnalyticsGuestIdentityLinkResumeRunning: Bool
    /// The analytics guest credential stages that have already reported a failure in this process, so
    /// a stage that repeats every flush or every launch costs one report rather than one per attempt.
    @ObservationIgnored var reportedAnalyticsGuestCredentialFailureStages: Set<String>
    /// The product-analytics push stages that have already reported a failure in this process. These
    /// stages run on every launch and every foreground for any install whose answer is still owed, so
    /// an install that cannot settle its debt would otherwise cost one Sentry event per launch,
    /// indefinitely, across that whole cohort.
    @ObservationIgnored var reportedProductAnalyticsPushFailureStages: Set<String>
    @ObservationIgnored var cachedAIChatStore: AIChatStore?
    @ObservationIgnored var deferredGuestUpgradeChatRequests: Set<GuestUpgradeChatRequest> = []
    @ObservationIgnored var cachedAIConsentStore: AIConsentStore?
    @ObservationIgnored var aiConsentRegistrationTask: Task<Void, Never>?
    @ObservationIgnored var currentVisibleTab: AppTab
    @ObservationIgnored var currentLibraryAnalyticsSurface: AnalyticsSurface
    @ObservationIgnored var currentAIAnalyticsSurface: AnalyticsSurface = .ai
    @ObservationIgnored var currentSettingsAnalyticsSurface: AnalyticsSurface = .settings
    @ObservationIgnored var lastImmediateCloudSyncTriggerAt: Date?
    @ObservationIgnored var activeReviewNotificationsRescheduleTask: Task<Void, Never>?
    @ObservationIgnored var reviewNotificationsRescheduleGeneration: Int
    @ObservationIgnored var pendingReviewNotificationsDeliveredCleanup: Bool
    @ObservationIgnored var pendingReviewNotificationsAttentionClear: Bool
    @ObservationIgnored var activeStrictRemindersRescheduleTask: Task<Void, Never>?
    @ObservationIgnored var strictRemindersRescheduleGeneration: Int
    @ObservationIgnored var pendingStrictRemindersReconcileRequest: StrictRemindersReconcileRequest?
    @ObservationIgnored var reviewHardReminderLastShownAt: Date?
    @ObservationIgnored var progressSummaryServerBaseCache: PersistedProgressSummaryServerBase?
    @ObservationIgnored var progressSeriesServerBaseCache: PersistedProgressSeriesServerBase?
    @ObservationIgnored var progressReviewScheduleServerBaseCache: PersistedReviewScheduleServerBase?
    @ObservationIgnored var progressLeaderboardServerBaseCache: PersistedProgressLeaderboardServerBase?
    @ObservationIgnored var progressStreakLeaderboardServerBaseCache: PersistedProgressStreakLeaderboardServerBase?
    @ObservationIgnored var visibleProgressRefreshTasks: [UUID: Task<Void, Never>] = [:]
    @ObservationIgnored var deferredProgressRefreshTask: Task<Void, Never>?
    @ObservationIgnored var isDeferredProgressRefreshPending: Bool = false
    @ObservationIgnored var reviewProgressBadgeSource: ReviewProgressBadgeSource?
    /// What the app last handed the Home Screen widget in this process; see `FlashcardsStore+WidgetSnapshot`.
    @ObservationIgnored var lastWrittenWidgetSnapshot: WidgetSnapshot? = nil
    @ObservationIgnored var widgetSnapshotRequestSequence: Int = 0
    #if !targetEnvironment(macCatalyst)
    @ObservationIgnored var remoteCardRefreshAwaitingWidget: (database: LocalDatabase, workspaceId: String, token: String)?
    #endif
    @ObservationIgnored var progressSnapshotPublishedClientRevision: Int?
    @ObservationIgnored var progressCancellationCoverage: [String: Int64] = [:]
    @ObservationIgnored var progressStudyState = ProgressStudyState()
    @ObservationIgnored var progressMembershipObservation = 0
    @ObservationIgnored var progressMembershipConfirmation: ProgressMembershipConfirmation?
    @ObservationIgnored var progressStudyRefreshes: Set<StudyHistoryRefresh> = []
    @ObservationIgnored var progressObservedScopeKey: ProgressScopeKey?
    @ObservationIgnored var progressErrorState: ProgressErrorState
    @ObservationIgnored var progressSummaryInvalidatedScopeKeys: Set<ProgressSummaryScopeKey>
    @ObservationIgnored var progressSeriesInvalidatedScopeKeys: Set<ProgressScopeKey>
    @ObservationIgnored var progressReviewScheduleInvalidatedScopeKeys: Set<ReviewScheduleScopeKey>
    @ObservationIgnored var progressLeaderboardInvalidatedScopeKeys: Set<ProgressLeaderboardScopeKey>
    @ObservationIgnored var progressStreakLeaderboardInvalidatedScopeKeys: Set<ProgressLeaderboardScopeKey>
    @ObservationIgnored var progressSummaryRefreshToken: Int
    @ObservationIgnored var progressSeriesRefreshToken: Int
    @ObservationIgnored var progressReviewScheduleRefreshToken: Int
    @ObservationIgnored var progressLeaderboardRefreshToken: Int
    @ObservationIgnored var progressStreakLeaderboardRefreshToken: Int
    @ObservationIgnored var progressActiveSummaryRefreshScopeKey: ProgressSummaryScopeKey?
    @ObservationIgnored var progressActiveSeriesRefreshScopeKey: ProgressScopeKey?
    @ObservationIgnored var progressActiveReviewScheduleRefreshScopeKey: ReviewScheduleScopeKey?
    @ObservationIgnored var progressActiveLeaderboardRefreshScopeKey: ProgressLeaderboardScopeKey?
    @ObservationIgnored var progressActiveStreakLeaderboardRefreshScopeKey: ProgressLeaderboardScopeKey?
    @ObservationIgnored var progressActiveSummaryRefreshToken: Int?
    @ObservationIgnored var progressActiveSeriesRefreshToken: Int?
    @ObservationIgnored var progressActiveReviewScheduleRefreshToken: Int?
    @ObservationIgnored var progressActiveLeaderboardRefreshToken: Int?
    @ObservationIgnored var progressActiveStreakLeaderboardRefreshToken: Int?
    @ObservationIgnored var isProgressSummaryRefreshing: Bool
    @ObservationIgnored var isProgressSeriesRefreshing: Bool
    @ObservationIgnored var isProgressReviewScheduleRefreshing: Bool
    @ObservationIgnored var isProgressLeaderboardRefreshing: Bool
    @ObservationIgnored var isProgressStreakLeaderboardRefreshing: Bool
    @ObservationIgnored var isCommunityProfileUpdateInFlight: Bool
    @ObservationIgnored var progressReviewedAtClientRevision: Int
    @ObservationIgnored var progressLeaderboardPublishedClientRevision: Int?
    @ObservationIgnored var progressStreakLeaderboardPublishedClientRevision: Int?
    @ObservationIgnored var progressReviewScheduleLocalRevision: Int
    @ObservationIgnored var progressReviewScheduleObservedChangeTokens: [String: String] = [:]
    @ObservationIgnored var progressReviewedAtClientCache: ProgressReviewedAtClientCacheEntry?
    @ObservationIgnored var progressReviewScheduleLocalCache: ProgressReviewScheduleLocalCacheEntry?
    @ObservationIgnored var capturedTechnicalErrorCaptureContextIDs: Set<String>
    @ObservationIgnored var customGuestWorkspaceRetrySession: CloudLinkedSession?

    var aiChatStore: AIChatStore {
        if let cachedAIChatStore {
            return cachedAIChatStore
        }

        let aiChatStore = self.makeAIChatStore()
        self.cachedAIChatStore = aiChatStore
        return aiChatStore
    }

    func shutdownForTests() {
        self.stylePreviewExpiryTask?.cancel()
        self.visibleProgressRefreshTasks.values.forEach { $0.cancel() }
        self.visibleProgressRefreshTasks.removeAll()
        self.deferredProgressRefreshTask?.cancel()
        self.aiConsentRegistrationTask?.cancel()
        self.activeReviewDataRebuildTask?.cancel()
        self.nextDueRefreshTask?.cancel()
        self.cachedAIChatStore?.shutdownForTests()
        self.reviewRuntime.cancelForAccountDeletion()
        self.cloudRuntime.cancelForAccountDeletion()
    }

    convenience init() {
        let userDefaults = UserDefaults.standard
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()
        let cloudAuthService = CloudAuthService()
        let credentialStore = CloudCredentialStore()
        let guestCloudAuthService = GuestCloudAuthService()
        let guestCredentialStore = GuestCloudCredentialStore(
            bundle: .main,
            userDefaults: userDefaults
        )
        let database: LocalDatabase?
        let initialGlobalErrorMessage: String

        do {
            let localDatabase = try LocalDatabase()
            localDatabase.seedOnboardingDemoCardReportingFailure()
            database = localDatabase
            initialGlobalErrorMessage = ""
        } catch {
            database = nil
            initialGlobalErrorMessage = Flashcards.errorMessage(error: error)
        }

        self.init(
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder,
            database: database,
            cloudAuthService: cloudAuthService,
            credentialStore: credentialStore,
            guestCloudAuthService: guestCloudAuthService,
            guestCredentialStore: guestCredentialStore,
            initialGlobalErrorMessage: initialGlobalErrorMessage
        )
    }

    convenience init(
        userDefaults: UserDefaults,
        encoder: JSONEncoder,
        decoder: JSONDecoder,
        database: LocalDatabase?,
        cloudAuthService: any CloudAuthServing,
        credentialStore: CloudCredentialStore,
        guestCloudAuthService: GuestCloudAuthService,
        guestCredentialStore: GuestCloudCredentialStore,
        initialGlobalErrorMessage: String
    ) {
        let reviewSubmissionOutboxMutationGate = ReviewSubmissionOutboxMutationGate()
        let reviewSubmissionExecutor: ReviewSubmissionExecuting? = database.map { initializedDatabase in
            ReviewSubmissionExecutor(
                databaseURL: initializedDatabase.databaseURL,
                outboxMutationGate: reviewSubmissionOutboxMutationGate
            )
        }
        self.init(
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder,
            database: database,
            cloudAuthService: cloudAuthService,
            credentialStore: credentialStore,
            guestCloudAuthService: guestCloudAuthService,
            guestCredentialStore: guestCredentialStore,
            reviewSubmissionOutboxMutationGate: reviewSubmissionOutboxMutationGate,
            reviewSubmissionExecutor: reviewSubmissionExecutor,
            reviewHeadLoader: defaultReviewHeadLoader,
            reviewCountsLoader: defaultReviewCountsLoader,
            reviewQueueChunkLoader: defaultReviewQueueChunkLoader,
            reviewQueueWindowLoader: defaultReviewQueueWindowLoader,
            reviewTimelinePageLoader: defaultReviewTimelinePageLoader,
            initialGlobalErrorMessage: initialGlobalErrorMessage
        )
    }

    convenience init(
        userDefaults: UserDefaults,
        encoder: JSONEncoder,
        decoder: JSONDecoder,
        database: LocalDatabase?,
        cloudAuthService: any CloudAuthServing,
        credentialStore: CloudCredentialStore,
        guestCloudAuthService: GuestCloudAuthService,
        guestCredentialStore: GuestCloudCredentialStore,
        reviewSubmissionOutboxMutationGate: ReviewSubmissionOutboxMutationGate,
        reviewSubmissionExecutor: ReviewSubmissionExecuting?,
        reviewHeadLoader: @escaping ReviewHeadLoader,
        reviewCountsLoader: @escaping ReviewCountsLoader,
        reviewQueueChunkLoader: @escaping ReviewQueueChunkLoader,
        reviewQueueWindowLoader: @escaping ReviewQueueWindowLoader,
        reviewTimelinePageLoader: @escaping ReviewTimelinePageLoader,
        initialGlobalErrorMessage: String
    ) {
        let storageFullEpisode = StorageFullEpisode()
        let cloudSyncService = database.map { initializedDatabase in
            let databaseURL = initializedDatabase.databaseURL
            return CloudSyncService(
                database: initializedDatabase,
                successfulSyncObserver: { installationId, workspaceId in
                    storageFullEpisode.logRecoveryIfNeeded(
                        installationId: installationId,
                        workspaceId: workspaceId,
                        databaseURL: databaseURL
                    )
                }
            )
        }

        self.init(
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder,
            database: database,
            cloudAuthService: cloudAuthService,
            cloudSyncService: cloudSyncService,
            storageFullEpisode: storageFullEpisode,
            credentialStore: credentialStore,
            guestCloudAuthService: guestCloudAuthService,
            guestCredentialStore: guestCredentialStore,
            reviewSubmissionOutboxMutationGate: reviewSubmissionOutboxMutationGate,
            reviewSubmissionExecutor: reviewSubmissionExecutor,
            reviewHeadLoader: reviewHeadLoader,
            reviewCountsLoader: reviewCountsLoader,
            reviewQueueChunkLoader: reviewQueueChunkLoader,
            reviewQueueWindowLoader: reviewQueueWindowLoader,
            reviewTimelinePageLoader: reviewTimelinePageLoader,
            initialGlobalErrorMessage: initialGlobalErrorMessage
        )
    }

    init(
        userDefaults: UserDefaults,
        encoder: JSONEncoder,
        decoder: JSONDecoder,
        database: LocalDatabase?,
        cloudAuthService: any CloudAuthServing,
        cloudSyncService: (any CloudSyncServing)?,
        storageFullEpisode: StorageFullEpisode = StorageFullEpisode(),
        credentialStore: CloudCredentialStore,
        guestCloudAuthService: GuestCloudAuthService,
        guestCredentialStore: GuestCloudCredentialStore,
        reviewSubmissionOutboxMutationGate: ReviewSubmissionOutboxMutationGate,
        reviewSubmissionExecutor: ReviewSubmissionExecuting?,
        reviewHeadLoader: @escaping ReviewHeadLoader,
        reviewCountsLoader: @escaping ReviewCountsLoader,
        reviewQueueChunkLoader: @escaping ReviewQueueChunkLoader,
        reviewQueueWindowLoader: @escaping ReviewQueueWindowLoader,
        reviewTimelinePageLoader: @escaping ReviewTimelinePageLoader,
        initialGlobalErrorMessage: String
    ) {
        let initialSelectedReviewFilter = FlashcardsStore.loadSelectedReviewFilter(
            userDefaults: userDefaults,
            decoder: decoder,
            workspaceId: nil
        )
        let initialReviewPublishedState = ReviewQueueRuntime.makeInitialPublishedState(
            selectedReviewFilter: initialSelectedReviewFilter
        )
        let storedCloudCredentialRecoveryState = loadCloudCredentialRecoveryState(
            userDefaults: userDefaults,
            decoder: decoder
        )
        // This initializer cannot throw, and a configuration this install cannot read already fails
        // every cloud path with its own error, so the record is left exactly as it was stored.
        let initialCloudCredentialRecoveryState: CloudCredentialRecoveryState?
        if let storedState = storedCloudCredentialRecoveryState,
            let configuration = try? loadCloudServiceConfiguration(
                bundle: .main,
                userDefaults: userDefaults,
                decoder: decoder
            ) {
            initialCloudCredentialRecoveryState = canonicalizedCloudCredentialRecoveryState(
                state: storedState,
                configuration: configuration
            )
        } else {
            initialCloudCredentialRecoveryState = storedCloudCredentialRecoveryState
        }
        let initialCustomGuestWorkspacePauseState = loadCustomGuestWorkspacePauseState(
            userDefaults: userDefaults,
            decoder: decoder
        )
        let dependencies = FlashcardsStoreDependencies(
            cloudAuthService: cloudAuthService,
            cloudSyncService: cloudSyncService,
            credentialStore: credentialStore,
            guestCloudAuthService: guestCloudAuthService,
            guestCredentialStore: guestCredentialStore,
            reviewSubmissionExecutor: reviewSubmissionExecutor,
            reviewHeadLoader: reviewHeadLoader,
            reviewCountsLoader: reviewCountsLoader,
            reviewQueueChunkLoader: reviewQueueChunkLoader,
            reviewQueueWindowLoader: reviewQueueWindowLoader,
            reviewTimelinePageLoader: reviewTimelinePageLoader
        )

        self.workspace = nil
        self.userSettings = nil
        self.schedulerSettings = nil
        self.storageFullEpisode = storageFullEpisode
        self.cloudSettings = nil
        self.accountPreferences = makeDefaultAccountPreferences()
        self.isProductAnalyticsEnabled = ProductAnalyticsPreference.effectiveIsEnabled(
            userDefaults: userDefaults
        )
        self.cards = []
        self.decks = []
        self.selectedReviewFilter = initialReviewPublishedState.selectedReviewFilter
        self.reviewQueue = initialReviewPublishedState.reviewQueue
        self.presentedReviewCard = initialReviewPublishedState.presentedReviewCard
        self.reviewCounts = initialReviewPublishedState.reviewCounts
        self.isReviewHeadLoading = initialReviewPublishedState.isReviewHeadLoading
        self.isReviewCountsLoading = initialReviewPublishedState.isReviewCountsLoading
        self.isReviewQueueChunkLoading = initialReviewPublishedState.isReviewQueueChunkLoading
        self.progressScreenSnapshot = nil
        self.reviewScheduleSnapshot = nil
        self.progressLeaderboardSnapshot = nil
        self.progressStreakLeaderboardSnapshot = nil
        self.reviewLeaderboardBadgeState = makeEmptyReviewLeaderboardBadgeState()
        self.reviewProgressBadgeState = makeEmptyReviewProgressBadgeState()
        self.progressErrorMessage = ""
        self.isProgressRefreshing = false
        self.communityPublicProfile = nil
        self.cloudEntitlement = nil
        self.globalErrorMessage = initialGlobalErrorMessage
        if let initialCloudCredentialRecoveryState {
            self.syncStatus = .blocked(
                message: localizedCloudCredentialRecoveryBlockedMessage(
                    reason: initialCloudCredentialRecoveryState.reason
                )
            )
        } else if initialCustomGuestWorkspacePauseState != nil {
            self.syncStatus = .blocked(message: localizedCustomGuestWorkspacePauseMessage())
        } else {
            self.syncStatus = .idle
        }
        self.lastSuccessfulCloudSyncAt = nil
        self.cloudSyncFastPollingUntil = nil
        self.cloudCredentialRecoveryState = initialCloudCredentialRecoveryState
        self.customGuestWorkspacePauseState = initialCustomGuestWorkspacePauseState
        self.pendingReviewCardIds = initialReviewPublishedState.pendingReviewCardIds
        self.reviewSubmissionFailure = initialReviewPublishedState.reviewSubmissionFailure
        self.reviewHardReminderRecentRatings = []
        self.isReviewHardReminderPresented = false
        self.currentTransientBanner = nil
        self.queuedTransientBanners = []
        self.isTestModeEnabled = userDefaults.bool(forKey: testModeEnabledUserDefaultsKey)
        self.appIconSelection = loadAppIconSelection(userDefaults: userDefaults)
        self.isAppIconChangeInFlight = false
        self.isOwnOpenAIKeyEnabled = loadOwnOpenAIKeyEnabled(userDefaults: userDefaults)
        // Read from the Keychain once every property is set, at the end of this initializer.
        self.isOwnOpenAIKeyActive = false
        self.aiUsageSnapshot = nil
        self.reviewNotificationsSettings = makeDefaultReviewNotificationsSettings()
        self.strictRemindersSettings = loadStrictRemindersSettings(
            userDefaults: userDefaults,
            decoder: decoder
        )
        self.reviewReminderAttentionState = loadReviewReminderAttentionState(
            userDefaults: userDefaults,
            decoder: decoder
        )
        self.isReviewNotificationPrePromptPresented = false
        self.reviewNotificationPrePromptPermissionStatus = .notRequested
        self.reviewNotificationPrePromptLastShownAt = loadReviewNotificationPrePromptLastShownAt(userDefaults: userDefaults)
        self.guestSignInAfterReviewPromptState = loadGuestSignInAfterReviewPromptState(
            userDefaults: userDefaults,
            decoder: decoder
        )
        self.isGuestSignInAfterReviewPromptPresented = false
        self.activeReviewPromptConfig = loadActiveReviewPromptConfig(userDefaults: userDefaults, decoder: decoder)
        self.feedbackPresentation = nil
        self.presentedTechnicalError = nil
        self.feedbackPromptState = loadFeedbackPromptState(
            identityKey: makeFeedbackPromptIdentityKey(cloudSettings: nil),
            userDefaults: userDefaults,
            decoder: decoder
        )
        self.activeCloudSignInSheetCount = 0
        self.cloudSignInAttempt = CloudSignInAttemptState()
        self.accountDeletionState = .hidden
        self.accountDeletionSuccessMessage = nil
        self.pendingStoreReviewRequestAttempt = nil
        self.uiTestLaunchPreparationStatus = .hidden
        self.localReadVersion = 0
        self.database = database
        self.dependencies = dependencies
        self.userDefaults = userDefaults
        self.encoder = encoder
        self.decoder = decoder
        self.cloudServiceConfigurationValidator = CloudServiceConfigurationValidator()
        self.reviewRuntime = ReviewQueueRuntime(
            reviewSeedQueueSize: reviewSeedQueueSize,
            reviewQueueReplenishmentThreshold: reviewQueueReplenishmentThreshold
        )
        self.reviewSubmissionOutboxMutationGate = reviewSubmissionOutboxMutationGate
        self.bootstrapLoadStartSequence = 0
        self.publishedBootstrapLoadSequence = 0
        self.cloudRuntime = CloudSessionRuntime(
            cloudAuthService: dependencies.cloudAuthService,
            cloudSyncService: dependencies.cloudSyncService,
            credentialStore: dependencies.credentialStore
        )
        self.accountPreferencesIdentityKey = nil
        self.accountPreferencesRefreshGeneration = 0
        self.communityProfileRefreshGeneration = 0
        self.isAccountPreferencesUpdateInFlight = false
        self.accountPreferencesUpdateTask = nil
        self.isAccountDeletionRunning = false
        self.isGuestUpgradeLocalOutboxMutationBlocked = false
        self.hasReportedPendingSignOut = false
        self.isCloudSignInAttemptOpen = false
        self.cloudSignInOriginSurface = nil
        self.wasCredentialRecoveryGateActiveAtSignInStart = false
        self.isAnalyticsGuestIdentityLinkResumeRunning = false
        self.reportedAnalyticsGuestCredentialFailureStages = []
        self.reportedProductAnalyticsPushFailureStages = []
        self.currentVisibleTab = .review
        self.currentLibraryAnalyticsSurface = .library
        self.lastImmediateCloudSyncTriggerAt = nil
        self.activeReviewNotificationsRescheduleTask = nil
        self.reviewNotificationsRescheduleGeneration = 0
        self.pendingReviewNotificationsDeliveredCleanup = false
        self.pendingReviewNotificationsAttentionClear = false
        self.activeStrictRemindersRescheduleTask = nil
        self.strictRemindersRescheduleGeneration = 0
        self.pendingStrictRemindersReconcileRequest = nil
        self.reviewHardReminderLastShownAt = loadReviewHardReminderLastShownAt(userDefaults: userDefaults)
        self.progressSummaryServerBaseCache = nil
        self.progressSeriesServerBaseCache = nil
        self.progressReviewScheduleServerBaseCache = nil
        self.progressLeaderboardServerBaseCache = nil
        self.progressStreakLeaderboardServerBaseCache = nil
        self.progressObservedScopeKey = nil
        self.progressErrorState = makeEmptyProgressErrorState()
        self.progressSummaryInvalidatedScopeKeys = []
        self.progressSeriesInvalidatedScopeKeys = []
        self.progressReviewScheduleInvalidatedScopeKeys = []
        self.progressLeaderboardInvalidatedScopeKeys = []
        self.progressStreakLeaderboardInvalidatedScopeKeys = []
        self.progressSummaryRefreshToken = 0
        self.progressSeriesRefreshToken = 0
        self.progressReviewScheduleRefreshToken = 0
        self.progressLeaderboardRefreshToken = 0
        self.progressStreakLeaderboardRefreshToken = 0
        self.progressActiveSummaryRefreshScopeKey = nil
        self.progressActiveSeriesRefreshScopeKey = nil
        self.progressActiveReviewScheduleRefreshScopeKey = nil
        self.progressActiveLeaderboardRefreshScopeKey = nil
        self.progressActiveStreakLeaderboardRefreshScopeKey = nil
        self.progressActiveSummaryRefreshToken = nil
        self.progressActiveSeriesRefreshToken = nil
        self.progressActiveReviewScheduleRefreshToken = nil
        self.progressActiveLeaderboardRefreshToken = nil
        self.progressActiveStreakLeaderboardRefreshToken = nil
        self.isProgressSummaryRefreshing = false
        self.isProgressSeriesRefreshing = false
        self.isProgressReviewScheduleRefreshing = false
        self.isProgressLeaderboardRefreshing = false
        self.isProgressStreakLeaderboardRefreshing = false
        self.isCommunityProfileUpdateInFlight = false
        self.progressReviewedAtClientRevision = 0
        self.progressLeaderboardPublishedClientRevision = nil
        self.progressStreakLeaderboardPublishedClientRevision = nil
        self.progressReviewScheduleLocalRevision = 0
        self.progressReviewedAtClientCache = nil
        self.progressReviewScheduleLocalCache = nil
        self.capturedTechnicalErrorCaptureContextIDs = []
        self.customGuestWorkspaceRetrySession = nil

        if database != nil && initialGlobalErrorMessage.isEmpty {
            do {
                let now = Date()
                if initialCloudCredentialRecoveryState == nil {
                    try self.rebuildReviewData(reason: .initialLoad, now: now)
                } else {
                    try self.reloadLocalStateForCredentialRecoveryGate(now: now)
                }
            } catch {
                self.globalErrorMessage = Flashcards.errorMessage(error: error)
            }
        }
        do {
            try self.reconcileCustomGuestWorkspacePauseWithCurrentIdentity()
        } catch {
            self.globalErrorMessage = Flashcards.errorMessage(error: error)
        }
        self.reviewNotificationsSettings = loadReviewNotificationsSettings(
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder,
            workspaceId: self.workspace?.workspaceId
        )

        do {
            try self.reloadOwnOpenAIKeyActive()
        } catch {
            // Sending reads the same Keychain item and fails with its own error, so no request runs on the platform key.
            logAIChatStoreEvent(
                action: "own_openai_key_read_failed",
                metadata: ["error": Flashcards.errorMessage(error: error)]
            )
        }

        if self.userDefaults.bool(forKey: accountDeletionPendingUserDefaultsKey) {
            self.accountDeletionState = .inProgress
        }
    }

    func currentCloudSyncPollingInterval(selectedTab: AppTab, now: Date) -> TimeInterval {
        Flashcards.currentCloudSyncPollingInterval(
            selectedTab: selectedTab,
            fastPollingUntil: self.cloudSyncFastPollingUntil,
            now: now
        )
    }

    func extendCloudSyncFastPolling(now: Date) {
        self.cloudSyncFastPollingUntil = extendCloudSyncFastPollingUntil(
            currentDeadline: self.cloudSyncFastPollingUntil,
            now: now,
            duration: cloudSyncFastPollingDurationSeconds
        )
    }

    func presentTechnicalError(_ error: Error) {
        if isRequestCancellationError(error: error) {
            return
        }

        let presentationError = technicalErrorPresentationSource(error: error)
        let presentation: TechnicalErrorPresentation = Flashcards.makeTechnicalErrorPresentation(error: presentationError)
        if isTechnicalErrorObserved(error: error) == false {
            self.captureTechnicalErrorForVisiblePresentation(error: presentationError)
        }
        self.presentedTechnicalError = presentation
    }

    func presentAccentTextColorError(_ error: Error) {
        guard !isRequestCancellationError(error: error) else { return }
        let presentation = self.makeTechnicalErrorPresentation(action: Flashcards.makeTechnicalErrorAction(error: error))
        self.presentedTechnicalError = TechnicalErrorPresentation(
            id: presentation.id,
            title: presentation.title,
            message: aiSettingsLocalized("settings.accentTextColor.error", "Couldn’t save the text color. Try again."),
            technicalDetails: presentation.technicalDetails
        )
    }

    func makeTechnicalErrorPresentation(action: TechnicalErrorAction) -> TechnicalErrorPresentation {
        let presentationError = technicalErrorPresentationSource(error: action.error)
        let presentation: TechnicalErrorPresentation = Flashcards.makeTechnicalErrorPresentation(error: presentationError)

        switch action.capturePolicy {
        case .captureOnPresentation:
            if isTechnicalErrorObserved(error: action.error) == false {
                self.captureTechnicalErrorForVisiblePresentation(error: presentationError)
            }
        case .alreadyCaptured:
            break
        }

        return presentation
    }

    func makeTechnicalErrorPresentationIfNeeded(action: TechnicalErrorAction) -> TechnicalErrorPresentation? {
        if isRequestCancellationError(error: action.error) {
            return nil
        }

        return self.makeTechnicalErrorPresentation(action: action)
    }

    func captureTechnicalErrorActionIfNeeded(action: TechnicalErrorAction) -> TechnicalErrorAction {
        if isRequestCancellationError(error: action.error) {
            return TechnicalErrorAction(
                error: action.error,
                capturePolicy: .alreadyCaptured
            )
        }

        switch action.capturePolicy {
        case .captureOnPresentation:
            if isTechnicalErrorObserved(error: action.error) == false {
                let presentationError = technicalErrorPresentationSource(error: action.error)
                self.captureTechnicalErrorForVisiblePresentation(error: presentationError)
            }
            return TechnicalErrorAction(
                error: action.error,
                capturePolicy: .alreadyCaptured
            )
        case .alreadyCaptured:
            return action
        }
    }

    func beginTechnicalErrorCaptureContext() -> TechnicalErrorCaptureContext {
        TechnicalErrorCaptureContext()
    }

    func makeTechnicalErrorAction(
        error: Error,
        captureContext: TechnicalErrorCaptureContext
    ) -> TechnicalErrorAction {
        let capturePolicy: TechnicalErrorCapturePolicy = self.consumeTechnicalErrorCaptureContext(captureContext)
            ? .alreadyCaptured
            : .captureOnPresentation
        return Flashcards.makeTechnicalErrorAction(error: error, capturePolicy: capturePolicy)
    }

    func markTechnicalErrorCaptured(captureContext: TechnicalErrorCaptureContext?) {
        guard let captureContext else {
            return
        }

        self.capturedTechnicalErrorCaptureContextIDs.insert(captureContext.id)
    }

    func presentTechnicalErrorPreview() {
        self.presentedTechnicalError = makeTechnicalErrorPreviewPresentation()
    }

    func dismissTechnicalError() {
        self.presentedTechnicalError = nil
    }

    private func captureTechnicalErrorForVisiblePresentation(error: Error) {
        FlashcardsObservability.captureSilentFailure(
            error: error,
            scope: IOSObservationScope(
                feature: .technicalError,
                userId: self.cloudSettings?.linkedUserId,
                workspaceId: self.workspace?.workspaceId,
                requestId: nil,
                clientRequestId: nil,
                sessionId: nil,
                runId: nil,
                cloudState: self.cloudSettings?.cloudState,
                configurationMode: try? self.currentCloudServiceConfiguration().mode
            ),
            action: "technical_error_presented",
            stage: "presentation",
            statusCode: nil,
            backendCode: nil,
            requestId: nil
        )
    }

    private func consumeTechnicalErrorCaptureContext(_ captureContext: TechnicalErrorCaptureContext) -> Bool {
        self.capturedTechnicalErrorCaptureContextIDs.remove(captureContext.id) != nil
    }
}
