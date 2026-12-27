import Combine
import GoogleSignIn
import SwiftUI
import UIKit

private struct AppleSubscriptionRuntimeState: Equatable {
    let identity: AppleSubscriptionIdentity?
    let isActive: Bool
}

private struct CloudSyncPollingTaskID: Hashable {
    let isStartupReady: Bool
    let isSceneActive: Bool
    let isRecoveryGateActive: Bool
    let selectedTab: AppTab
    let fastPollingUntil: Date?
    let isSyncBlocked: Bool
}

private struct ProgressContextWatcherTaskID: Hashable {
    let isStartupReady: Bool
    let isSceneActive: Bool
    let isRecoveryGateActive: Bool
    let refreshToken: Int
}

private func nextProgressContextRolloverDate(now: Date) -> Date {
    let calendar = Calendar.autoupdatingCurrent
    let startOfCurrentDay = calendar.startOfDay(for: now)
    guard let nextDay = calendar.date(byAdding: .day, value: 1, to: startOfCurrentDay) else {
        preconditionFailure("Expected to compute the next local day boundary.")
    }

    return nextDay
}

private func analyticsWidgetSize(size: WidgetDeepLinkSize) -> AnalyticsWidgetSize {
    switch size {
    case .small:
        return .small
    case .medium:
        return .medium
    case .large:
        return .large
    case .accessoryCircular:
        return .accessoryCircular
    case .accessoryRectangular:
        return .accessoryRectangular
    case .accessoryInline:
        return .accessoryInline
    }
}

private func analyticsWidgetKind(kind: WidgetDeepLinkKind) -> AnalyticsWidgetKind {
    switch kind {
    case .review:
        return .review
    case .activity:
        return .activity
    case .year:
        return .year
    case .today:
        return .today
    case .lockScreen:
        return .lockScreen
    case .reviewsChart:
        return .reviewsChart
    case .streaks:
        return .streaks
    case .monthCalendar:
        return .monthCalendar
    case .comingUp:
        return .comingUp
    case .dashboard:
        return .dashboard
    case .question:
        return .question
    }
}

private struct DisplayedAccountStyle: ViewModifier {
    let store: FlashcardsStore
    @Environment(\.colorScheme) private var windowColorScheme: ColorScheme

    func body(content: Content) -> some View {
        let selection = self.store.effectiveAccountThemeSelection.colorScheme
        let scheme = selection ?? self.windowColorScheme
        let accent = self.store.displayedAccountAccentColor(colorScheme: scheme)
        content
            .environment(\.colorScheme, scheme)
            .appAccent(accent.color)
            .environment(\.appAccentForeground, self.store.selectedAccountAccentTextColor.resolved(on: accent).color)
            #if targetEnvironment(macCatalyst)
            .background {
                MacWindowStyle(color: UIColor(accent.color), style: selection.map(UIUserInterfaceStyle.init) ?? .unspecified)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
            #endif
    }
}

#if targetEnvironment(macCatalyst)
/// Clearing a SwiftUI preference on Catalyst can restore the launch theme instead of the system appearance.
private struct MacWindowStyle: UIViewRepresentable {
    let color: UIColor
    let style: UIUserInterfaceStyle

    func makeUIView(context: Context) -> WindowView {
        WindowView(appearance: self)
    }

    func updateUIView(_ view: WindowView, context: Context) {
        view.appearance = self
    }

    final class WindowView: UIView {
        var appearance: MacWindowStyle {
            didSet { self.applyToWindow() }
        }

        init(appearance: MacWindowStyle) {
            self.appearance = appearance
            super.init(frame: .zero)
            self.isUserInteractionEnabled = false
        }

        required init?(coder: NSCoder) {
            fatalError("WindowView is created in code")
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            self.applyToWindow()
        }

        private func applyToWindow() {
            guard let window = self.window else { return }
            if window.overrideUserInterfaceStyle != self.appearance.style {
                window.overrideUserInterfaceStyle = self.appearance.style
            }
            if window.tintColor != self.appearance.color {
                window.tintColor = self.appearance.color
            }
        }
    }
}
#endif

@main
struct FlashcardsApp: App {
    @Environment(\.scenePhase) private var scenePhase
    @UIApplicationDelegateAdaptor(ReviewNotificationsAppDelegate.self) private var reviewNotificationsAppDelegate
    @State private var appleSubscriptions: AppleSubscriptionService
    @State private var store: FlashcardsStore
    @State private var navigation: AppNavigationModel
    @State private var settingsScroll: SettingsScrollModel
    @State private var cardsScreenModel: CardsScreenModel
    @State private var reviewScreen: ReviewScreenModel
    @State private var progressScreenState: ProgressScreenState
    @State private var catalogIndexStore: CatalogIndexStore
    @State private var progressContextWatcherRefreshToken: Int
    @State private var uiTestLaunchScenario: FlashcardsUITestLaunchScenario?
    @State private var uiTestAIHandoffCard: FlashcardsUITestAIHandoffCard?
    @State private var hasRunInitialStartup: Bool
    @State private var hasPresentedFirstScene: Bool
    @State private var isStartupReadyForBackgroundWork: Bool
    @State private var isLowPowerModeEnabled: Bool
    /// Holds the latest widget tap while cloud credential recovery gates navigation.
    @State private var pendingWidgetDeepLink: WidgetDeepLink?
    #if targetEnvironment(macCatalyst)
    @State private var readingTextSize: MacReadingTextSize
    #endif
    #if os(iOS) && !targetEnvironment(macCatalyst)
    @State private var watchHandoffResponder: WatchHandoffResponder
    #endif

    @MainActor
    init() {
        FlashcardsObservability.configure(bundle: .main, processInfo: ProcessInfo.processInfo)
        AutomationRun.logDecision()
        TestDistribution.startResolution()
        logAppLifecycleBreadcrumb(
            action: .appInitConfigured,
            store: nil,
            stage: "app_init",
            scenePhase: nil,
            selectedTab: nil,
            isStartupReady: false,
            isRecoveryGateActive: nil,
            messageSummary: nil
        )
        Analytics.setEnabled(ProductAnalyticsPreference.effectiveIsEnabled(userDefaults: .standard))
        let store = FlashcardsStore()
        store.offlineMedia.start(store: store)
        let processInfo = ProcessInfo.processInfo
        if AutomationRun.current.isAutomation == false {
            Analytics.configure(
                credentialsProvider: { [weak store] in
                    store?.analyticsCredentials()
                },
                guestCredentialMinter: { [weak store] in
                    guard let store else {
                        return .skipped
                    }

                    return await store.mintAnalyticsGuestCredential()
                },
                storageDiagnostics: AnalyticsStorageDiagnostics(
                    observeStorageFull: store.storageFullEpisode.observe,
                    pendingOutboxCount: { [weak store] installation in
                        store?.pendingStorageOutboxCount(installation: installation)
                    }
                )
            )
        }
        let uiTestSelectedTab = processInfo.environment[flashcardsUITestSelectedTabEnvironmentKey]
            .flatMap(FlashcardsUITestSelectedTab.init(rawValue:))
        let selectedTab = uiTestSelectedTab.map(\.appTab) ?? .review
        let initialNavigation = AppNavigationModel(
            selectedTab: selectedTab,
            settingsPath: [],
            libraryPath: uiTestSelectedTab.map(\.libraryPath) ?? [],
            cardsPresentationRequest: nil,
            aiChatPresentationRequest: nil,
            progressPresentationRequest: nil
        )
        let launchScenario = processInfo.environment[flashcardsUITestLaunchScenarioEnvironmentKey]
            .flatMap(FlashcardsUITestLaunchScenario.init(rawValue:))
        let aiHandoffCard = makeFlashcardsUITestAIHandoffCard(processInfo: processInfo)
        logAppLifecycleBreadcrumb(
            action: .appStoreInitialized,
            store: store,
            stage: "store_init",
            scenePhase: nil,
            selectedTab: selectedTab,
            isStartupReady: false,
            isRecoveryGateActive: store.cloudCredentialRecoveryState != nil,
            messageSummary: nil
        )
        if let launchScenario {
            store.uiTestLaunchPreparationStatus = .running(launchScenario: launchScenario)
        }
        if let request = consumeFlashcardsUITestAppNotificationTapRequest(
            processInfo: processInfo,
            workspaceId: store.workspace?.workspaceId
        ) {
            let receivedMetadata = makeAppNotificationTapLogMetadata(
                request: request,
                source: .uiTestEnvironment,
                appState: "ui_test_launch",
                scenePhase: nil,
                receivedAtMillis: nil,
                stage: "receive",
                reason: nil,
                details: nil
            )
            logAppNotificationTapEvent(action: "notification_tap_received", metadata: receivedMetadata)

            do {
                let envelope = try AppNotificationTapCoordinator.persist(
                    request: request,
                    source: .uiTestEnvironment,
                    userDefaults: .standard
                )
                let persistedMetadata = makeAppNotificationTapLogMetadata(
                    request: request,
                    source: envelope.source,
                    appState: "ui_test_launch",
                    scenePhase: nil,
                    receivedAtMillis: envelope.receivedAtMillis,
                    stage: "persist",
                    reason: nil,
                    details: nil
                )
                logAppNotificationTapEvent(action: "notification_tap_persisted", metadata: persistedMetadata)
            } catch {
                let droppedMetadata = makeAppNotificationTapLogMetadata(
                    request: request,
                    source: .uiTestEnvironment,
                    appState: "ui_test_launch",
                    scenePhase: nil,
                    receivedAtMillis: nil,
                    stage: "persist",
                    reason: "persistence_failed",
                    details: Flashcards.errorMessage(error: error)
                )
                logAppNotificationTapEvent(action: "notification_tap_dropped", metadata: droppedMetadata)
            }
        }

        _store = State(initialValue: store)
        _appleSubscriptions = State(initialValue: AppleSubscriptionService(store: store, session: .shared))
        _navigation = State(initialValue: initialNavigation)
        _settingsScroll = State(initialValue: SettingsScrollModel())
        _cardsScreenModel = State(initialValue: CardsScreenModel())
        _reviewScreen = State(initialValue: ReviewScreenModel())
        _progressScreenState = State(initialValue: ProgressScreenState())
        _catalogIndexStore = State(initialValue: CatalogIndexStore(urlSession: .shared))
        _progressContextWatcherRefreshToken = State(initialValue: 0)
        _uiTestLaunchScenario = State(initialValue: launchScenario)
        _uiTestAIHandoffCard = State(initialValue: aiHandoffCard)
        _hasRunInitialStartup = State(initialValue: false)
        _hasPresentedFirstScene = State(initialValue: false)
        _isStartupReadyForBackgroundWork = State(initialValue: false)
        _isLowPowerModeEnabled = State(initialValue: processInfo.isLowPowerModeEnabled)
        _pendingWidgetDeepLink = State(initialValue: nil)
        #if targetEnvironment(macCatalyst)
        _readingTextSize = State(initialValue: MacReadingTextSize(userDefaults: .standard))
        #endif
        #if os(iOS) && !targetEnvironment(macCatalyst)
        // A watch message can launch the app in the background, before any scene exists.
        let watchHandoffResponder = WatchHandoffResponder(store: store)
        watchHandoffResponder.activate()
        _watchHandoffResponder = State(initialValue: watchHandoffResponder)
        #endif
    }

    var body: some Scene {
        WindowGroup {
            ReviewKeyCommandOwner {
                // Keep the content and picker in the same update, even inside the iPad and Mac hosting controller.
                RootTabView(appOpenPaywall: self.reviewNotificationsAppDelegate.appOpenPaywall)
                    .modifier(DisplayedAccountStyle(store: store))
            }
                #if targetEnvironment(macCatalyst)
                .macSidebarCommandOwner()
                #else
                .preferredColorScheme(store.effectiveAccountThemeSelection.colorScheme)
                #endif
                .onOpenURL { url in
                    self.reviewNotificationsAppDelegate.appOpenPaywall.cancelForExternalNavigation()
                    if let widgetDeepLink = parseWidgetDeepLinkURL(url: url) {
                        self.openWidgetDeepLink(widgetDeepLink)
                        return
                    }
                    _ = GIDSignIn.sharedInstance.handle(url)
                }
                .environment(store)
                .environment(self.appleSubscriptions)
                .environment(navigation)
                .environment(self.settingsScroll)
                .onChange(of: self.navigation.visibleAIAnalyticsSurface) { _, surface in
                    self.store.currentAIAnalyticsSurface = surface
                }
                .onChange(of: self.navigation.visibleAnalyticsSurface(tab: self.navigation.selectedTab)) { previous, surface in
                    // Tab switches report synchronously. A path change underneath a sheet must not replace its screen.
                    Analytics.trackScreenViewedOnDismiss(of: previous, restoring: surface)
                }
                .onChange(of: self.navigation.visibleSettingsAnalyticsSurface) { _, surface in
                    self.store.currentSettingsAnalyticsSurface = surface
                }
                .onChange(of: self.navigation.libraryPath) {
                    self.libraryPageDidChange()
                }
                .onChange(of: self.navigation.selectedTab) { previous, _ in
                    if previous == .review { self.store.applyEffectiveAppIcon() }
                }
                #if targetEnvironment(macCatalyst)
                .onChange(of: self.navigation.librarySection) {
                    self.libraryPageDidChange()
                }
                .environment(self.readingTextSize)
                #endif
                .environment(self.cardsScreenModel)
                .environment(self.reviewScreen)
                .environment(self.progressScreenState)
                .environment(self.catalogIndexStore)
                .environment(\.isLowPowerModeEnabled, self.isLowPowerModeEnabled)
                .onAppear {
                    // A scene can also be connected while the app stays in the background.
                    guard UIApplication.shared.applicationState != .background else {
                        self.reviewNotificationsAppDelegate.appOpenPaywall.close(reason: .interrupted)
                        return
                    }
                    self.presentFirstSceneIfNeeded()
                }
                .task(id: self.isCloudCredentialRecoveryGateActive) {
                    await self.runInitialAppStartupIfNeeded()
                }
                .onChange(of: scenePhase) { _, nextPhase in
                    if nextPhase == .active {
                        self.store.offlineMedia.contextChanged()
                        self.presentFirstSceneIfNeeded()
                        self.refreshLowPowerModeState()
                        self.store.refreshStylePreview()
                        self.store.applyEffectiveAppIcon()
                    }
                    logAppLifecycleBreadcrumb(
                        action: .scenePhaseChanged,
                        store: store,
                        stage: "scene_phase",
                        scenePhase: nextPhase,
                        selectedTab: navigation.selectedTab,
                        isStartupReady: self.isStartupReadyForBackgroundWork,
                        isRecoveryGateActive: self.isCloudCredentialRecoveryGateActive,
                        messageSummary: nil
                    )
                    guard self.isStartupReadyForBackgroundWork else {
                        return
                    }
                    guard self.isCloudCredentialRecoveryGateActive == false else {
                        return
                    }

                    if nextPhase == .active {
                        let now = Date()
                        self.refreshProgressContext(now: now, restartWatcher: true)
                        store.triggerCloudSyncIfLinked(
                            trigger: CloudSyncTrigger(
                                source: .appForeground,
                                now: now,
                                extendsFastPolling: usesFastCloudSyncPolling(tab: navigation.selectedTab),
                                allowsVisibleChangeBanner: true,
                                surfacesGlobalErrorMessage: false,
                                capturesTechnicalFailures: false
                            )
                        )
                        store.triggerCloudAccountContextRefreshIfActive(surfacesGlobalErrorMessage: false)
                        store.reconcileReviewNotifications(trigger: .appActive, now: now)
                        store.reconcileStrictReminders(trigger: .appActive, now: now)
                        store.rebuildReviewDataAfterReturningIfNeeded(now: now)
                    } else if nextPhase == .background {
                        // No analytics work in this branch on purpose. `scenePhase` is per scene and
                        // `UIApplicationSupportsMultipleScenes` is on, while every analytics reaction
                        // to leaving or returning to the foreground — the warm open, the review
                        // session, the flush — is a statement about the process. They are subscribed
                        // once, to the app-level `UIApplication` notifications, in
                        // `ReviewNotificationsAppDelegate`.
                        let now = Date()
                        store.recordReviewDataLeftForeground(now: now)
                        runAppBackgroundTask(name: "AppBackgroundNotificationReconcile") {
                            await store.reconcileAppBackgroundNotifications(now: now)
                        }
                        // A rating patches only the streak badge, so until its debounced refresh lands the widgets
                        // drop the history that no longer matches; a suspended app must not keep them that way.
                        // Only a pending refresh runs, and once, though every window's handler sees this change.
                        if store.takePendingDeferredProgressRefresh() {
                            runAppBackgroundTask(name: "AppBackgroundDeferredProgressRefresh") {
                                await store.runDeferredProgressRefresh(now: Date())
                                #if !targetEnvironment(macCatalyst)
                                await store.refreshWidgetSnapshot()
                                #endif
                            }
                        }
                    }
                }
                .onReceive(
                    NotificationCenter.default.publisher(for: .NSCalendarDayChanged)
                        .receive(on: DispatchQueue.main)
                ) { _ in
                    self.handleProgressContextSystemChange()
                }
                .onReceive(
                    NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange)
                        .receive(on: DispatchQueue.main)
                ) { _ in
                    self.refreshLowPowerModeState()
                }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.significantTimeChangeNotification)) { _ in
                    self.store.refreshStylePreview()
                    self.handleProgressContextSystemChange()
                }
                .onReceive(
                    NotificationCenter.default.publisher(for: .NSSystemTimeZoneDidChange)
                        .receive(on: DispatchQueue.main)
                ) { _ in
                    self.handleProgressContextSystemChange()
                }
                .onReceive(NotificationCenter.default.publisher(for: reviewReminderAttentionStateDidChangeNotificationName)) { _ in
                    let now = Date()
                    self.store.reloadReviewReminderAttentionState()
                    self.store.reconcileReviewReminderAttentionAfterReviewLogs(now: now)
                }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in
                    logAppLifecycleBreadcrumb(
                        action: .memoryWarningReceived,
                        store: self.store,
                        stage: "memory_warning",
                        scenePhase: self.scenePhase,
                        selectedTab: self.navigation.selectedTab,
                        isStartupReady: self.isStartupReadyForBackgroundWork,
                        isRecoveryGateActive: self.isCloudCredentialRecoveryGateActive,
                        messageSummary: nil
                    )
                }
                .task(id: self.isAppNotificationTapConsumptionReady) {
                    await self.consumePendingAppNotificationTapIfNeeded()
                }
                .onChange(of: self.isCloudCredentialRecoveryGateActive) { _, isRecovering in
                    if isRecovering == false, let deepLink = self.pendingWidgetDeepLink {
                        self.openWidgetDeepLink(deepLink)
                    }
                }
                .task(id: self.progressContextWatcherTaskID) {
                    await self.runProgressContextWatcherLoop()
                }
                .task(id: self.cloudSyncPollingTaskID) {
                    await self.runCloudSyncPollingLoop()
                }
                .task(id: self.isReviewDataSafetyRebuildActive) {
                    guard self.isReviewDataSafetyRebuildActive else {
                        return
                    }
                    await self.store.runReviewDataSafetyRebuilds()
                }
                .technicalErrorSheet(store: self.store)
        }
        .commands {
            #if targetEnvironment(macCatalyst)
            MacNavigationCommands(
                navigation: self.navigation,
                readingTextSize: self.readingTextSize,
                appOpenPaywall: self.reviewNotificationsAppDelegate.appOpenPaywall,
                isAvailable: self.isStartupReadyForBackgroundWork && self.isCloudCredentialRecoveryGateActive == false
            )
            #endif
            ReviewCommands()
        }
        .onChange(of: self.appleSubscriptionRuntimeState, initial: true) { _, state in
            self.appleSubscriptions.updateRuntime(identity: state.identity, isActive: state.isActive)
        }
    }

    private var appleSubscriptionRuntimeState: AppleSubscriptionRuntimeState {
        AppleSubscriptionRuntimeState(
            identity: try? self.store.appleSubscriptionIdentity(),
            isActive: self.scenePhase == .active
        )
    }

    private var cloudSyncPollingTaskID: CloudSyncPollingTaskID {
        CloudSyncPollingTaskID(
            isStartupReady: self.isStartupReadyForBackgroundWork,
            isSceneActive: self.scenePhase == .active,
            isRecoveryGateActive: self.isCloudCredentialRecoveryGateActive,
            selectedTab: self.navigation.selectedTab,
            fastPollingUntil: self.store.cloudSyncFastPollingUntil,
            isSyncBlocked: self.store.isCloudSyncBlocked
        )
    }

    private var isReviewDataSafetyRebuildActive: Bool {
        self.isStartupReadyForBackgroundWork
            && self.scenePhase == .active
            && self.isCloudCredentialRecoveryGateActive == false
    }

    private var isAppNotificationTapConsumptionReady: Bool {
        self.isStartupReadyForBackgroundWork
            && self.scenePhase == .active
            && self.isCloudCredentialRecoveryGateActive == false
    }

    private var progressContextWatcherTaskID: ProgressContextWatcherTaskID {
        ProgressContextWatcherTaskID(
            isStartupReady: self.isStartupReadyForBackgroundWork,
            isSceneActive: self.scenePhase == .active,
            isRecoveryGateActive: self.isCloudCredentialRecoveryGateActive,
            refreshToken: self.progressContextWatcherRefreshToken
        )
    }

    private var isCloudCredentialRecoveryGateActive: Bool {
        self.store.cloudCredentialRecoveryState != nil
    }

    @MainActor
    private func libraryPageDidChange() {
        self.settingsScroll.forgetRowsOffLibraryPath(navigation: self.navigation)
        self.store.updateCurrentLibraryAnalyticsSurface(surface: self.navigation.visibleLibraryAnalyticsSurface)
    }

    @MainActor
    private func refreshLowPowerModeState() {
        self.isLowPowerModeEnabled = ProcessInfo.processInfo.isLowPowerModeEnabled
    }

    /// Once per process, when a person first sees the app. A watch message or prewarming can start the
    /// process in the background, so the cold open and the launch tab's preparation wait for this instead
    /// of process start; `.onAppear` still runs it before the first frame of a user launch.
    @MainActor
    private func presentFirstSceneIfNeeded() {
        guard self.hasPresentedFirstScene == false else {
            return
        }
        self.hasPresentedFirstScene = true

        // Ahead of the launch screen's screen_viewed.
        Analytics.trackAppColdOpened()
        self.reviewNotificationsAppDelegate.appOpenPaywall.trackEarlySkipIfNeeded()
        guard self.isCloudCredentialRecoveryGateActive == false else {
            Analytics.trackScreenViewed(.credentialRecovery)
            return
        }

        let selectedTab = self.navigation.selectedTab
        logAppLifecycleBreadcrumb(
            action: .visibleTabPrepareStart,
            store: self.store,
            stage: "visible_tab_prepare",
            scenePhase: self.scenePhase,
            selectedTab: selectedTab,
            isStartupReady: self.isStartupReadyForBackgroundWork,
            isRecoveryGateActive: false,
            messageSummary: nil
        )
        self.store.currentAIAnalyticsSurface = self.navigation.visibleAIAnalyticsSurface
        self.store.currentSettingsAnalyticsSurface = self.navigation.visibleSettingsAnalyticsSurface
        prepareVisibleTabForPresentationWithBreadcrumb(
            store: self.store,
            selectedTab: selectedTab,
            librarySurface: self.navigation.visibleLibraryAnalyticsSurface,
            previousTab: nil,
            scenePhase: self.scenePhase,
            isStartupReady: self.isStartupReadyForBackgroundWork,
            isRecoveryGateActive: false,
            now: Date()
        )
        logAppLifecycleBreadcrumb(
            action: .visibleTabPrepareSuccess,
            store: self.store,
            stage: "visible_tab_prepare",
            scenePhase: self.scenePhase,
            selectedTab: selectedTab,
            isStartupReady: self.isStartupReadyForBackgroundWork,
            isRecoveryGateActive: false,
            messageSummary: nil
        )
    }

    @MainActor
    private func runInitialAppStartupIfNeeded() async {
        guard self.hasRunInitialStartup == false else {
            return
        }

        logAppLifecycleBreadcrumb(
            action: .initialStartupStart,
            store: self.store,
            stage: "initial_startup",
            scenePhase: self.scenePhase,
            selectedTab: self.navigation.selectedTab,
            isStartupReady: self.isStartupReadyForBackgroundWork,
            isRecoveryGateActive: self.isCloudCredentialRecoveryGateActive,
            messageSummary: nil
        )
        if self.isCloudCredentialRecoveryGateActive {
            if let launchScenario = self.uiTestLaunchScenario {
                self.store.uiTestLaunchPreparationStatus = .failed(
                    launchScenario: launchScenario,
                    message: "UI test launch scenario is blocked while cloud credential recovery is active."
                )
                self.uiTestLaunchScenario = nil
            }
            self.uiTestAIHandoffCard = nil
            return
        }

        let initialStartupStartedAt = Date()
        logAppForegroundOperationBreadcrumb(
            action: .initialStartup,
            phase: .start,
            store: self.store,
            selectedTab: self.navigation.selectedTab,
            previousTab: nil,
            scenePhase: self.scenePhase,
            isStartupReady: self.isStartupReadyForBackgroundWork,
            isRecoveryGateActive: self.isCloudCredentialRecoveryGateActive,
            startedAt: nil,
            finishedAt: nil,
            error: nil
        )
        self.hasRunInitialStartup = true
        self.isStartupReadyForBackgroundWork = false

        do {
            try await self.runUITestLaunchScenarioIfNeeded()
            try self.applyUITestAIHandoffIfNeeded()

            self.store.updateCurrentVisibleTab(tab: self.navigation.selectedTab)
            await self.store.resumePendingAccountDeletionIfNeeded()
            // Finishes a guest identity claim a retryable failure left behind at sign-in. Started, not
            // awaited: it must not delay startup and cannot fail it.
            self.store.resumeAnalyticsGuestIdentityLinkIfNeeded()

            let now = Date()
            logAppLifecycleBreadcrumb(
                action: .progressContextRefresh,
                store: self.store,
                stage: "initial_startup",
                scenePhase: self.scenePhase,
                selectedTab: self.navigation.selectedTab,
                isStartupReady: self.isStartupReadyForBackgroundWork,
                isRecoveryGateActive: self.isCloudCredentialRecoveryGateActive,
                messageSummary: nil
            )
            let progressContextRefreshStartedAt = Date()
            logAppForegroundOperationBreadcrumb(
                action: .initialProgressContextRefresh,
                phase: .start,
                store: self.store,
                selectedTab: self.navigation.selectedTab,
                previousTab: nil,
                scenePhase: self.scenePhase,
                isStartupReady: self.isStartupReadyForBackgroundWork,
                isRecoveryGateActive: self.isCloudCredentialRecoveryGateActive,
                startedAt: nil,
                finishedAt: nil,
                error: nil
            )
            self.refreshProgressContext(now: now, restartWatcher: false)
            logAppForegroundOperationBreadcrumb(
                action: .initialProgressContextRefresh,
                phase: .success,
                store: self.store,
                selectedTab: self.navigation.selectedTab,
                previousTab: nil,
                scenePhase: self.scenePhase,
                isStartupReady: self.isStartupReadyForBackgroundWork,
                isRecoveryGateActive: self.isCloudCredentialRecoveryGateActive,
                startedAt: progressContextRefreshStartedAt,
                finishedAt: Date(),
                error: nil
            )
            if self.uiTestLaunchScenario == nil {
                logAppLifecycleBreadcrumb(
                    action: .launchCloudSyncTriggered,
                    store: self.store,
                    stage: "initial_startup",
                    scenePhase: self.scenePhase,
                    selectedTab: self.navigation.selectedTab,
                    isStartupReady: self.isStartupReadyForBackgroundWork,
                    isRecoveryGateActive: self.isCloudCredentialRecoveryGateActive,
                    messageSummary: nil
                )
                self.store.triggerCloudSyncIfLinked(
                    trigger: CloudSyncTrigger(
                        source: .appLaunch,
                        now: now,
                        extendsFastPolling: usesFastCloudSyncPolling(tab: self.navigation.selectedTab),
                        allowsVisibleChangeBanner: true,
                        surfacesGlobalErrorMessage: false,
                        capturesTechnicalFailures: false
                    )
                )
                self.store.triggerCloudAccountContextRefreshIfActive(surfacesGlobalErrorMessage: false)
            }
            logAppLifecycleBreadcrumb(
                action: .launchNotificationReconcileTriggered,
                store: self.store,
                stage: "initial_startup",
                scenePhase: self.scenePhase,
                selectedTab: self.navigation.selectedTab,
                isStartupReady: self.isStartupReadyForBackgroundWork,
                isRecoveryGateActive: self.isCloudCredentialRecoveryGateActive,
                messageSummary: nil
            )
            let notificationReconcileStartedAt = Date()
            logAppForegroundOperationBreadcrumb(
                action: .initialNotificationReconcile,
                phase: .start,
                store: self.store,
                selectedTab: self.navigation.selectedTab,
                previousTab: nil,
                scenePhase: self.scenePhase,
                isStartupReady: self.isStartupReadyForBackgroundWork,
                isRecoveryGateActive: self.isCloudCredentialRecoveryGateActive,
                startedAt: nil,
                finishedAt: nil,
                error: nil
            )
            self.store.reconcileReviewNotifications(trigger: .appActive, now: now)
            self.store.reconcileStrictReminders(trigger: .appActive, now: now)
            logAppForegroundOperationBreadcrumb(
                action: .initialNotificationReconcile,
                phase: .success,
                store: self.store,
                selectedTab: self.navigation.selectedTab,
                previousTab: nil,
                scenePhase: self.scenePhase,
                isStartupReady: self.isStartupReadyForBackgroundWork,
                isRecoveryGateActive: self.isCloudCredentialRecoveryGateActive,
                startedAt: notificationReconcileStartedAt,
                finishedAt: Date(),
                error: nil
            )

            if let launchScenario = self.uiTestLaunchScenario {
                self.store.uiTestLaunchPreparationStatus = .ready(launchScenario: launchScenario)
            }
            self.isStartupReadyForBackgroundWork = true
            logAppLifecycleBreadcrumb(
                action: .initialStartupReady,
                store: self.store,
                stage: "initial_startup",
                scenePhase: self.scenePhase,
                selectedTab: self.navigation.selectedTab,
                isStartupReady: self.isStartupReadyForBackgroundWork,
                isRecoveryGateActive: self.isCloudCredentialRecoveryGateActive,
                messageSummary: nil
            )
            logAppForegroundOperationBreadcrumb(
                action: .initialStartup,
                phase: .success,
                store: self.store,
                selectedTab: self.navigation.selectedTab,
                previousTab: nil,
                scenePhase: self.scenePhase,
                isStartupReady: self.isStartupReadyForBackgroundWork,
                isRecoveryGateActive: self.isCloudCredentialRecoveryGateActive,
                startedAt: initialStartupStartedAt,
                finishedAt: Date(),
                error: nil
            )
        } catch {
            self.store.globalErrorMessage = Flashcards.errorMessage(error: error)
            logAppLifecycleBreadcrumb(
                action: .initialStartupFailed,
                store: self.store,
                stage: "initial_startup",
                scenePhase: self.scenePhase,
                selectedTab: self.navigation.selectedTab,
                isStartupReady: self.isStartupReadyForBackgroundWork,
                isRecoveryGateActive: self.isCloudCredentialRecoveryGateActive,
                messageSummary: Flashcards.errorMessage(error: error)
            )
            logAppForegroundOperationBreadcrumb(
                action: .initialStartup,
                phase: .failure,
                store: self.store,
                selectedTab: self.navigation.selectedTab,
                previousTab: nil,
                scenePhase: self.scenePhase,
                isStartupReady: self.isStartupReadyForBackgroundWork,
                isRecoveryGateActive: self.isCloudCredentialRecoveryGateActive,
                startedAt: initialStartupStartedAt,
                finishedAt: Date(),
                error: error
            )
            if let launchScenario = self.uiTestLaunchScenario {
                self.store.uiTestLaunchPreparationStatus = .failed(
                    launchScenario: launchScenario,
                    message: Flashcards.errorMessage(error: error)
                )
            }
        }
    }

    @MainActor
    private func runUITestLaunchScenarioIfNeeded() async throws {
        guard let launchScenario = self.uiTestLaunchScenario else {
            return
        }

        try await self.store.executeUITestLaunchScenario(
            launchScenario: launchScenario,
            processInfo: ProcessInfo.processInfo
        )
    }

    @MainActor
    private func applyUITestAIHandoffIfNeeded() throws {
        guard let handoffCard = self.uiTestAIHandoffCard else {
            return
        }

        self.navigation.aiChatPresentationRequest = try makeFlashcardsUITestAIChatPresentationRequest(
            handoffCard: handoffCard,
            store: self.store
        )
    }

    @MainActor
    private func refreshProgressContext(now: Date, restartWatcher: Bool) {
        self.store.updateCurrentVisibleTab(tab: self.navigation.selectedTab)
        self.store.handleProgressContextDidChange(now: now)
        if restartWatcher {
            self.progressContextWatcherRefreshToken = self.progressContextWatcherRefreshToken &+ 1
        }
    }

    @MainActor
    private func handleProgressContextSystemChange() {
        guard self.isStartupReadyForBackgroundWork,
              self.scenePhase == .active,
              self.isCloudCredentialRecoveryGateActive == false else {
            return
        }

        self.refreshProgressContext(now: Date(), restartWatcher: true)
    }

    @MainActor
    private func consumePendingAppNotificationTapIfNeeded() async {
        guard self.isStartupReadyForBackgroundWork,
              self.scenePhase == .active,
              self.isCloudCredentialRecoveryGateActive == false else {
            return
        }

        await Task.yield()
        guard self.isStartupReadyForBackgroundWork,
              self.scenePhase == .active,
              self.isCloudCredentialRecoveryGateActive == false else {
            return
        }

        let envelope: PendingAppNotificationTapEnvelope
        do {
            guard let loadedEnvelope = try AppNotificationTapCoordinator.takePendingEnvelope(userDefaults: .standard) else {
                return
            }
            self.reviewNotificationsAppDelegate.appOpenPaywall.cancelForExternalNavigation()
            envelope = loadedEnvelope
        } catch {
            let droppedMetadata = makeAppNotificationTapLogMetadata(
                request: .fallback(
                    AppNotificationTapFallback(
                        stage: "consume",
                        reason: "invalid_pending_envelope",
                        notificationType: nil,
                        details: Flashcards.errorMessage(error: error)
                    )
                ),
                source: nil,
                appState: nil,
                scenePhase: "active",
                receivedAtMillis: nil,
                stage: "consume",
                reason: "invalid_pending_envelope",
                details: Flashcards.errorMessage(error: error)
            )
            logAppNotificationTapEvent(action: "notification_tap_dropped", metadata: droppedMetadata)
            return
        }

        if let fallback = appNotificationTapWorkspaceOwnershipFallback(
            request: envelope.request,
            currentWorkspaceId: self.store.workspace?.workspaceId
        ) {
            if let workspaceId = reviewReminderWorkspaceId(request: envelope.request) {
                self.store.clearReviewReminderAttention(workspaceId: workspaceId)
            }
            let droppedMetadata = makeAppNotificationTapLogMetadata(
                request: envelope.request,
                source: envelope.source,
                appState: nil,
                scenePhase: "active",
                receivedAtMillis: envelope.receivedAtMillis,
                stage: fallback.stage,
                reason: fallback.reason,
                details: fallback.details
            )
            logAppNotificationTapEvent(action: "notification_tap_dropped", metadata: droppedMetadata)
            return
        }

        self.store.handleAppNotificationTap(request: envelope.request, navigation: self.navigation)
        let consumedMetadata = makeAppNotificationTapLogMetadata(
            request: envelope.request,
            source: envelope.source,
            appState: nil,
            scenePhase: "active",
            receivedAtMillis: envelope.receivedAtMillis,
            stage: "consume",
            reason: nil,
            details: nil
        )
        logAppNotificationTapEvent(action: "notification_tap_consumed", metadata: consumedMetadata)
    }

    @MainActor
    private func openWidgetDeepLink(_ deepLink: WidgetDeepLink) {
        guard self.isCloudCredentialRecoveryGateActive == false else {
            self.pendingWidgetDeepLink = deepLink
            return
        }

        self.pendingWidgetDeepLink = nil
        let didRevealAnswer: Bool
        switch deepLink.destination {
        case .review, .reviewAnswer:
            // The local store is available before background startup. Apply the card and its side before
            // switching tabs so no question-only presentation can render between the two updates.
            let card = self.store.prepareReviewCardFromWidget(deepLink: deepLink, now: Date())
            self.reviewScreen.commitMode(.review, in: self.store)
            if let card {
                didRevealAnswer = self.reviewScreen.presentWidgetCard(
                    card: card,
                    reviewFilter: self.store.selectedReviewFilter,
                    resetRevision: self.store.reviewPresentationResetRevision,
                    initialSide: deepLink.destination == .reviewAnswer ? .answer : .question
                )
            } else {
                didRevealAnswer = false
            }
            self.navigation.selectTab(.review)
        case .progress:
            didRevealAnswer = false
            self.navigation.selectTab(.progress)
        }
        Analytics.track(
            .widgetOpened(
                widgetSize: analyticsWidgetSize(size: deepLink.size),
                widgetKind: analyticsWidgetKind(kind: deepLink.kind)
            )
        )
        if didRevealAnswer {
            Analytics.track(.reviewCardRevealed)
        }
    }

    @MainActor
    private func runCloudSyncPollingLoop() async {
        guard self.isStartupReadyForBackgroundWork,
              self.scenePhase == .active,
              self.isCloudCredentialRecoveryGateActive == false else {
            return
        }
        guard self.store.isCloudSyncBlocked == false else {
            return
        }

        while Task.isCancelled == false
            && self.isStartupReadyForBackgroundWork
            && self.scenePhase == .active
            && self.isCloudCredentialRecoveryGateActive == false {
            let intervalSeconds = self.store.currentCloudSyncPollingInterval(
                selectedTab: self.navigation.selectedTab,
                now: Date()
            )
            let intervalNanoseconds = UInt64(intervalSeconds * 1_000_000_000)

            do {
                try await Task.sleep(nanoseconds: intervalNanoseconds)
            } catch is CancellationError {
                return
            } catch {
                FlashcardsObservability.captureSilentFailure(
                    error: error,
                    scope: IOSObservationScope(
                        feature: .cloudSync,
                        userId: self.store.cloudSettings?.linkedUserId,
                        workspaceId: self.store.workspace?.workspaceId,
                        requestId: nil,
                        clientRequestId: nil,
                        sessionId: nil,
                        runId: nil,
                        cloudState: self.store.cloudSettings?.cloudState,
                        configurationMode: try? self.store.currentCloudServiceConfiguration().mode
                    ),
                    action: "cloud_sync_polling_loop_sleep",
                    stage: "sleep",
                    statusCode: nil,
                    backendCode: nil,
                    requestId: nil
                )
                return
            }

            guard Task.isCancelled == false,
                  self.isStartupReadyForBackgroundWork,
                  self.scenePhase == .active,
                  self.isCloudCredentialRecoveryGateActive == false else {
                return
            }
            guard self.store.isCloudSyncBlocked == false else {
                return
            }

            await self.store.syncCloudIfLinked(
                trigger: CloudSyncTrigger(
                    source: .polling,
                    now: Date(),
                    extendsFastPolling: false,
                    allowsVisibleChangeBanner: true,
                    surfacesGlobalErrorMessage: false,
                    capturesTechnicalFailures: false
                )
            )
        }
    }

    @MainActor
    private func runProgressContextWatcherLoop() async {
        guard self.isStartupReadyForBackgroundWork,
              self.scenePhase == .active,
              self.isCloudCredentialRecoveryGateActive == false else {
            return
        }

        while Task.isCancelled == false
            && self.isStartupReadyForBackgroundWork
            && self.scenePhase == .active
            && self.isCloudCredentialRecoveryGateActive == false {
            let now = Date()
            let nextRollover = nextProgressContextRolloverDate(now: now)
            let intervalSeconds = nextRollover.timeIntervalSince(now)
            if intervalSeconds <= 0 {
                self.refreshProgressContext(now: now, restartWatcher: false)
                await Task.yield()
                continue
            }

            let intervalNanoseconds = UInt64(intervalSeconds * 1_000_000_000)

            do {
                try await Task.sleep(nanoseconds: intervalNanoseconds)
            } catch is CancellationError {
                return
            } catch {
                FlashcardsObservability.captureSilentFailure(
                    error: error,
                    scope: IOSObservationScope(
                        feature: .progress,
                        userId: self.store.cloudSettings?.linkedUserId,
                        workspaceId: self.store.workspace?.workspaceId,
                        requestId: nil,
                        clientRequestId: nil,
                        sessionId: nil,
                        runId: nil,
                        cloudState: self.store.cloudSettings?.cloudState,
                        configurationMode: try? self.store.currentCloudServiceConfiguration().mode
                    ),
                    action: "progress_context_watcher_sleep",
                    stage: "sleep",
                    statusCode: nil,
                    backendCode: nil,
                    requestId: nil
                )
                return
            }

            guard Task.isCancelled == false,
                  self.isStartupReadyForBackgroundWork,
                  self.scenePhase == .active,
                  self.isCloudCredentialRecoveryGateActive == false else {
                return
            }

            self.refreshProgressContext(now: Date(), restartWatcher: false)
        }
    }
}
