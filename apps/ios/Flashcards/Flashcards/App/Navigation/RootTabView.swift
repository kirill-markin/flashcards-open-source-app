import Foundation
import StoreKit
import SwiftUI
import UIKit

struct ChatQuotaSignInAction: Sendable {
    let start: @MainActor @Sendable (AppleSubscriptionIdentity, AIChatSessionScope) -> Void
}

extension EnvironmentValues {
    @Entry var requestChatQuotaSignIn: ChatQuotaSignInAction?
}

private struct StoreReviewRequestTaskID: Hashable {
    let isSceneActive: Bool
    let isPresentationBlocked: Bool
    let requestAttemptId: String?
}

private struct ReviewDueRefreshTaskID: Hashable {
    let workspaceId: String?
    let reviewFilter: ReviewFilter
    let reviewDueSourceVersion: Int
    let cutoff: Date?
    let loadState: AppliedReviewLoadState
    let isLoading: Bool
    let isSceneActive: Bool
}

private struct WorkspaceReviewDueTaskID: Hashable {
    let workspaceId: String?
    let reviewDueSourceVersion: Int
    let ratingVersion: Int
    let isSceneActive: Bool
}

#if targetEnvironment(macCatalyst)
private enum MacSidebarSelection: Hashable {
    case tab(AppTab)
    case librarySection(LibrarySection)
}

private func librarySidebarItemIdentifier(_ section: LibrarySection) -> String {
    switch section {
    case .cards: UITestIdentifier.rootTabLibraryCardsItem
    case .tags: UITestIdentifier.rootTabLibraryTagsItem
    case .decks: UITestIdentifier.rootTabLibraryDecksItem
    case .deckCatalog: UITestIdentifier.rootTabLibraryDeckCatalogItem
    case .importData: UITestIdentifier.rootTabLibraryImportItem
    case .exportData: UITestIdentifier.rootTabLibraryExportItem
    }
}
#endif

#if !targetEnvironment(macCatalyst)
private struct WidgetSnapshotTaskID: Hashable {
    let workspaceId: String?
    let reviewFilter: ReviewFilter
    let workspaceDueCount: Int
    let localReadVersion: Int
    let reviewScheduleVersion: Int
    let presentedReviewCardId: String?
    let progressBadgeState: ReviewProgressBadgeState
    let progressSnapshot: ProgressSnapshot?
    let reviewScheduleSnapshot: ReviewScheduleSnapshot?
    let accent: CompanionAccent
    let scenePhase: ScenePhase
}
#endif

struct RootTabView: View {
    let appOpenPaywall: AppOpenPaywallOpportunity
    @Environment(\.requestReview) private var requestReview
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.layoutDirection) private var layoutDirection
    #if !targetEnvironment(macCatalyst)
    @State private var companionComposerHost = AICompanionComposerHost()
    #endif
    @Environment(\.scenePhase) private var scenePhase
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @Environment(AppNavigationModel.self) private var navigation: AppNavigationModel

    @Environment(AppleSubscriptionService.self) private var appleSubscriptions: AppleSubscriptionService
    @State private var premiumPresenter: PremiumPresenter = PremiumPresenter()
    @State private var isGuestSignInCloudSignInPresented: Bool = false
    @State private var chatQuotaPresentationId: UUID?
    @State private var quotaSignInRequestId: UUID?
    @State private var isQuotaSignInPresented = false
    @State private var catalogSearch = SettledSearchAnalytics()
    @State private var loadedTagsCount: (workspaceId: String, count: Int)?
    #if targetEnvironment(macCatalyst)
    @State private var macSidebarVisibility: NavigationSplitViewVisibility = .all
    @State private var macWindowPresentation = MacWindowPresentation()
    @Environment(\.macSidebarCommandTarget) private var macSidebarCommandTarget
    @Environment(\.sidebarRowSize) private var sidebarRowSize
    #endif

    private var isGuestSignInAfterReviewPromptBlockedByModal: Bool {
        self.isGuestSignInCloudSignInPresented
            || self.isQuotaSignInPresented
            || self.premiumPresenter.request != nil
            || store.feedbackPresentation != nil
            || store.activeCloudSignInSheetCount > 0
            || store.accountDeletionState != .hidden
            || store.accountDeletionSuccessMessage != nil
            || store.reviewSubmissionFailure != nil
            || store.isReviewNotificationPrePromptPresented
            || store.isReviewHardReminderPresented
    }

    private var isStoreReviewRequestBlockedByPresentation: Bool {
        self.isGuestSignInAfterReviewPromptBlockedByModal
            || store.isGuestSignInAfterReviewPromptPresented
    }

    private var storeReviewRequestTaskID: StoreReviewRequestTaskID {
        StoreReviewRequestTaskID(
            isSceneActive: self.scenePhase == .active,
            isPresentationBlocked: self.isStoreReviewRequestBlockedByPresentation,
            requestAttemptId: store.pendingStoreReviewRequestAttempt?.id
        )
    }

    private var settingsAttentionSummary: SettingsAttentionSummary {
        var issues = makeSettingsAttentionIssues(cloudState: store.cloudSettings?.cloudState)
        if self.store.activeStylePreview != nil { issues.append(.stylePreview) }
        return makeSettingsAttentionSummary(issues: issues)
    }

    private var tagsCount: Int? {
        guard let workspaceId = self.store.workspace?.workspaceId, self.store.database != nil else {
            return 0
        }

        guard let loadedTagsCount = self.loadedTagsCount, loadedTagsCount.workspaceId == workspaceId else {
            return nil
        }

        return loadedTagsCount.count
    }

    private var tagsSourceKey: String {
        "\(self.store.workspace?.workspaceId ?? "")|\(self.store.localReadVersion)"
    }

    @MainActor
    private func reloadTagsCount() async {
        guard let database = self.store.database, let workspaceId = self.store.workspace?.workspaceId else {
            self.loadedTagsCount = nil
            return
        }

        let sourceKey = self.tagsSourceKey
        do {
            let count = try await loadWorkspaceTagCountInBackground(
                databaseURL: database.databaseURL,
                workspaceId: workspaceId
            )
            guard Task.isCancelled == false, self.tagsSourceKey == sourceKey else {
                return
            }
            self.loadedTagsCount = (workspaceId, count)
        } catch {
            guard Task.isCancelled == false, self.tagsSourceKey == sourceKey else {
                return
            }
            #if targetEnvironment(macCatalyst)
            self.loadedTagsCount = nil
            FlashcardsObservability.captureSilentFailure(
                error: error,
                scope: IOSObservationScope(
                    feature: .localData,
                    userId: self.store.cloudSettings?.linkedUserId,
                    workspaceId: workspaceId,
                    requestId: nil,
                    clientRequestId: nil,
                    sessionId: nil,
                    runId: nil,
                    cloudState: self.store.cloudSettings?.cloudState,
                    configurationMode: try? self.store.currentCloudServiceConfiguration().mode
                ),
                action: "library_sidebar_tag_count",
                stage: "local_read",
                statusCode: nil,
                backendCode: nil,
                requestId: nil
            )
            #else
            self.store.presentTechnicalError(error)
            #endif
        }
    }

    private var reviewDueRefreshTaskID: ReviewDueRefreshTaskID {
        ReviewDueRefreshTaskID(
            workspaceId: store.workspace?.workspaceId,
            reviewFilter: store.selectedReviewFilter,
            reviewDueSourceVersion: store.reviewDueSourceVersion,
            cutoff: store.appliedReviewDueCutoff,
            loadState: store.appliedReviewLoadState,
            isLoading: store.isReviewHeadLoading || store.isReviewCountsLoading,
            isSceneActive: self.scenePhase == .active
        )
    }

    private var workspaceReviewDueTaskID: WorkspaceReviewDueTaskID {
        WorkspaceReviewDueTaskID(
            workspaceId: store.workspace?.workspaceId,
            reviewDueSourceVersion: store.reviewDueSourceVersion,
            ratingVersion: store.workspaceReviewDueRatingVersion,
            isSceneActive: self.scenePhase == .active
        )
    }

    #if !targetEnvironment(macCatalyst)
    private var widgetSnapshotTaskID: WidgetSnapshotTaskID {
        WidgetSnapshotTaskID(
            workspaceId: store.workspace?.workspaceId,
            reviewFilter: store.selectedReviewFilter,
            workspaceDueCount: store.workspaceReviewDueCount,
            localReadVersion: store.localReadVersion,
            reviewScheduleVersion: store.reviewScheduleVersion,
            presentedReviewCardId: store.presentedReviewCard?.cardId,
            progressBadgeState: store.reviewProgressBadgeState,
            progressSnapshot: store.widgetProgressSnapshot,
            reviewScheduleSnapshot: store.reviewScheduleSnapshot,
            accent: store.savedCompanionAccent,
            scenePhase: self.scenePhase
        )
    }
    #endif

    private var reviewDueBadgeLabel: Text? {
        guard self.navigation.selectedTab != .review else {
            return nil
        }
        return makeReviewDueBadgeLabel(dueCount: store.workspaceReviewDueCount).map(Text.init(verbatim:))
    }

    private var guestSignInAfterReviewPromptPresentation: Binding<Bool> {
        Binding<Bool>(
            get: {
                store.isGuestSignInAfterReviewPromptPresented
            },
            set: { isPresented in
                if isPresented == false {
                    store.dismissGuestSignInAfterReviewPrompt()
                }
            }
        )
    }

    private var accountDeletionSuccessPresentation: Binding<Bool> {
        Binding<Bool>(
            get: {
                store.accountDeletionSuccessMessage != nil
            },
            set: { isPresented in
                if isPresented == false {
                    store.dismissAccountDeletionSuccessMessage()
                }
            }
        )
    }

    private var canShowPremiumPresentation: Bool {
        store.feedbackPresentation == nil
            && store.presentedTechnicalError == nil
            && store.activeCloudSignInSheetCount == 0
            && self.isGuestSignInCloudSignInPresented == false
            && !self.isQuotaSignInPresented
            && store.isGuestSignInAfterReviewPromptPresented == false
    }

    private var hasPromptBlockingAppOpen: Bool {
        self.store.hasSystemPromptForPaywall || self.isGuestSignInCloudSignInPresented
            || self.isQuotaSignInPresented || self.chatQuotaPresentationId != nil
            || self.store.cachedAIChatStore?.quotaSignIn != nil || self.store.cachedAIChatStore?.quotaRefusal != nil
    }

    private var appOpenBlocker: AnalyticsPaywallSkipReason? {
        if self.navigation.selectedTab != .review || self.navigation.isAIChatVisible { return .navigation }
        if !self.navigation.reviewKeyboardBlockingPresentationIDs.isEmpty { return .otherPrompt }
        if self.store.presentedReviewCard != nil { return .reviewActive }
        if self.store.savedReviewPromptOpportunity != nil || self.hasPromptBlockingAppOpen
            || self.premiumPresenter.request != nil || self.store.cachedAIChatStore?.currentCardBatch != nil {
            return .otherPrompt
        }
        return nil
    }

    private func appOpenInterruption(
        workspaceId: String, identity: AppleSubscriptionIdentity, started: ContinuousClock.Instant
    ) -> AnalyticsPaywallSkipReason? {
        if Task.isCancelled { return .interrupted }
        guard self.appOpenPaywall.isOpen else { return self.appOpenPaywall.closeReason ?? .interrupted }
        if let blocker = self.appOpenBlocker { return blocker }
        guard self.store.isSavedReviewPromptSurfaceAvailable,
              let window = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow })
                .first(where: { isActiveKeyboardWindow($0) }),
              let root = window.rootViewController else { return .notReady }
        if hasCoveringPresentation(root) { return .otherPrompt }
        let responder = keyboardFirstResponderView(in: window)
        if responder is UITextInput || responder is UIKeyInput { return .interaction }
        guard UIApplication.shared.applicationState == .active,
              self.store.workspace?.workspaceId == workspaceId, self.subscriptionIdentity == identity else { return .interrupted }
        return started.duration(to: .now) < .seconds(1) ? nil : .expired
    }

    private func offerOnFirstLaunchIfReady() async {
        guard self.scenePhase == .active, self.appOpenPaywall.begin(presenter: self.premiumPresenter) else { return }
        defer { self.appOpenPaywall.endAttempt() }
        let started = ContinuousClock.now
        if let blocker = self.appOpenBlocker {
            Analytics.track(.paywallSkipped(reason: blocker, presentationId: nil))
            return
        }
        let identity: AppleSubscriptionIdentity
        do {
            identity = try self.store.appleSubscriptionIdentity()
        } catch AppleSubscriptionError.accountUnavailable {
            Analytics.track(.paywallSkipped(reason: .notReady, presentationId: nil))
            return
        } catch {
            Analytics.track(.paywallFailed(reason: .state, presentationId: nil))
            return
        }
        guard let workspaceId = self.store.workspace?.workspaceId else {
            Analytics.track(.paywallSkipped(reason: .notReady, presentationId: nil))
            return
        }
        guard let claim = await self.store.claimPaywall(.appOpen, identity: identity) else { return }
        if let reason = self.appOpenInterruption(workspaceId: workspaceId, identity: identity, started: started) {
            self.store.releasePaywallClaim(claim.request)
            self.store.trackAppOpenBlock(.skipped(reason), request: claim.request)
            return
        }
        self.premiumPresenter.presentAppOpen(claim, store: self.store)
    }

    private var premiumPresentation: Binding<PremiumPresentationRequest?> {
        Binding(
            get: {
                self.canShowPremiumPresentation ? self.premiumPresenter.request : nil
            },
            set: { presentation in
                if presentation == nil, self.canShowPremiumPresentation {
                    self.premiumPresenter.finish(outcome: .dismissed)
                }
            }
        )
    }

    private func clearPremiumPresentationForIdentityChange() {
        self.premiumPresenter.finish(outcome: .identityChanged)
        self.appleSubscriptions.runtimeErrorMessage = nil
        self.store.aiChatStore.quotaRefusal = nil
    }

    private var feedbackPresentation: Binding<FeedbackPresentation?> {
        Binding<FeedbackPresentation?>(
            get: {
                store.feedbackPresentation
            },
            set: { presentation in
                if presentation == nil {
                    store.dismissFeedbackSheet()
                } else {
                    store.feedbackPresentation = presentation
                }
            }
        )
    }

    private var accountDeletedTitle: String {
        String(
            localized: "root_tab.account_deleted.title",
            table: "Foundation",
            comment: "Account deletion success alert title"
        )
    }

    private var confirmationButtonTitle: String {
        String(
            localized: "shared.ok",
            table: "Foundation",
            comment: "Confirmation button title"
        )
    }

    @MainActor
    private func requestStoreReviewIfNeeded() async {
        guard let requestAttempt = store.pendingStoreReviewRequestAttempt else { return }
        guard AutomationRun.current.isAutomation == false,
              self.scenePhase == .active, self.isStoreReviewRequestBlockedByPresentation == false,
              self.store.isSavedReviewPromptSurfaceAvailable else {
            store.consumeStoreReviewRequestAttempt(attemptId: requestAttempt.id)
            return
        }
        guard store.recordStoreReviewRequestAttempt(requestAttempt: requestAttempt, now: Date()) else {
            return
        }

        self.requestReview()
        store.consumeStoreReviewRequestAttempt(attemptId: requestAttempt.id)
    }

    @MainActor
    private func prepareTabForPresentationIfNeeded(nextTab: AppTab) {
        guard self.store.currentVisibleTab != nextTab else {
            return
        }

        self.prepareTabForPresentation(nextTab: nextTab, previousTab: self.store.currentVisibleTab)
    }

    @MainActor
    private func prepareTabForPresentation(nextTab: AppTab, previousTab: AppTab) {
        self.store.currentAIAnalyticsSurface = self.navigation.visibleAIAnalyticsSurface
        self.store.currentSettingsAnalyticsSurface = self.navigation.visibleSettingsAnalyticsSurface
        prepareVisibleTabForPresentationWithBreadcrumb(
            store: self.store,
            selectedTab: nextTab,
            librarySurface: self.navigation.visibleLibraryAnalyticsSurface,
            previousTab: previousTab,
            scenePhase: self.scenePhase,
            isStartupReady: nil,
            isRecoveryGateActive: self.store.presentedCredentialRecovery != nil,
            now: Date()
        )
    }

    @MainActor
    private func refreshSelectedTabIfNeeded(nextTab: AppTab) async {
        guard self.store.isCloudSyncBlocked == false else {
            return
        }

        switch nextTab {
        case .review:
            await self.store.refreshReviewBadgesIfNeeded()
        case .progress:
            await self.store.refreshProgressIfNeeded()
        case .ai, .library, .settings:
            return
        }
    }

    private var subscriptionIdentity: AppleSubscriptionIdentity? {
        try? self.store.appleSubscriptionIdentity()
    }

    var body: some View {
        Group {
            if let recoveryState = store.presentedCredentialRecovery {
                CloudCredentialRecoveryGateView(recoveryState: recoveryState)
                    .environment(store)
                    .overlay {
                        self.uiTestLaunchPreparationStatusMarker
                    }
            } else {
                self.tabRoot
                    .onDisappear {
                        self.isQuotaSignInPresented = false
                        self.finishOwnedQuotaSignIn()
                    }
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            if store.isStudyingDuringCredentialRecovery && store.canStudyDuringCredentialRecovery {
                Button {
                    store.isStudyingDuringCredentialRecovery = false
                } label: {
                    Label(
                        aiSettingsLocalized("settings.sync.recoveryGate.linkedCredentialsMissing.title", "Sign in again to reconnect"),
                        systemImage: "icloud.slash"
                    )
                    .font(.subheadline)
                    .padding(8)
                    .frame(maxWidth: .infinity)
                    .background(.bar)
                }
                .accessibilityIdentifier(UITestIdentifier.cloudCredentialRecoveryReconnect)
            } else if let stage = store.guestUpgradeStage, store.activeCloudSignInSheetCount == 0 {
                HStack {
                    ProgressView()
                    Text(stage.localizedTitle)
                }
                .font(.subheadline)
                .padding(8)
                .frame(maxWidth: .infinity)
                .background(.bar)
            }
        }
        #if targetEnvironment(macCatalyst)
        .environment(\.macWindowPresentation, self.macWindowPresentation)
        .backgroundPreferenceValue(MacToolbarPreferenceKey.self) { preferences in
            MacWindowAppearance(
                configuration: self.macToolbarConfiguration(preferences),
                sidebarCommandTarget: self.macSidebarCommandTarget,
                windowPresentation: self.macWindowPresentation,
                onSidebarVisibilityChange: { isVisible in
                    self.appOpenPaywall.close(reason: .interaction)
                    withAnimation(self.reduceMotion ? nil : .default) {
                        self.macSidebarVisibility = isVisible ? .all : .detailOnly
                    }
                }
            )
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
        .onChange(of: self.macSidebarVisibility, initial: true) { _, visibility in
            self.macSidebarCommandTarget?.isSidebarVisible = visibility != .detailOnly
        }
        #endif
        .simultaneousGesture(
            DragGesture(minimumDistance: 0).onChanged { _ in self.appOpenPaywall.close(reason: .interaction) },
            isEnabled: self.appOpenPaywall.isOpen
        )
        .onChange(of: self.appOpenPaywall.isOpen ? self.appOpenBlocker : nil, initial: true) { _, reason in
            if let reason { self.appOpenPaywall.close(reason: reason) }
        }
        .onChange(of: self.scenePhase) { previous, next in
            if previous == .active || next == .background { self.appOpenPaywall.close(reason: .interrupted) }
        }
        .onChange(of: self.scenePhase != .active || self.hasPromptBlockingAppOpen) { _, blocked in
            if blocked {
                self.premiumPresenter.cancelUnshownAppOpen(.skipped(self.scenePhase == .active ? .otherPrompt : .interrupted))
            }
        }
        .task(id: self.scenePhase) {
            await self.offerOnFirstLaunchIfReady()
        }
        .onChange(of: self.isQuotaSignInPresented) { _, presented in
            if !presented { self.finishOwnedQuotaSignIn() }
        }
        .onChange(of: self.subscriptionIdentity) { _, _ in
            self.clearPremiumPresentationForIdentityChange()
        }
        .onChange(of: self.appleSubscriptions.confirmationRevision) { _, _ in
            self.premiumPresenter.confirmAppleAccess(entitlement: self.store.cloudEntitlement, identity: self.subscriptionIdentity)
        }
        .onChange(of: store.cloudEntitlement) { _, entitlement in
            self.premiumPresenter.reconcileAccess(entitlement: entitlement, identity: self.subscriptionIdentity)
            self.store.applyEffectiveAppIcon()
        }
    }

    @ViewBuilder
    private var uiTestLaunchPreparationStatusMarker: some View {
        if AutomationRun.current.isUITestLaunch {
            let preparationValue = store.uiTestLaunchPreparationStatus.accessibilityValue ?? "state=notRequested;launchScenario=none"
            let automationValue = "event=automation_run_decided;isAutomation=\(AutomationRun.current.isAutomation)"
            Text("ui-test-launch-preparation-status")
                .font(.system(size: 1))
                .foregroundStyle(.clear)
                .allowsHitTesting(false)
                .accessibilityElement(children: .ignore)
                .accessibilityIdentifier(UITestIdentifier.uiTestLaunchPreparationStatus)
                .accessibilityLabel("UI test launch preparation status")
                .accessibilityValue("\(preparationValue);\(automationValue)")
        }
    }

    private var tabRoot: some View {
        self.tabRootAlerts
            .onChange(of: self.navigation.visibleStyleSetting, initial: true) {
                self.navigation.trackVisibleStyleSettingIfNeeded()
            }
            .environment(self.premiumPresenter)
            .environment(\.requestChatQuotaSignIn, ChatQuotaSignInAction(start: self.requestChatQuotaSignIn))
            #if !targetEnvironment(macCatalyst)
            .environment(self.companionComposerHost)
            .background {
                AICompanionComposerParking(host: self.companionComposerHost)
                    .frame(width: 0, height: 0)
            }
            .onChange(of: self.navigation.isLiveAIChatVisible) { _, isVisible in
                if isVisible == false {
                    if let sceneIdentifier = self.companionComposerHost.sceneIdentifier {
                        self.store.aiChatStore.focusedComposerHosts[sceneIdentifier] = nil
                    }
                    self.companionComposerHost.releaseKeyboard()
                }
            }
            #endif
    }

    private func selectTabFromControl(_ nextTab: AppTab) {
        self.appOpenPaywall.close(reason: .interaction)
        self.prepareTabForPresentation(nextTab: nextTab, previousTab: self.navigation.selectedTab)
        self.navigation.selectTab(nextTab)
    }

    #if !targetEnvironment(macCatalyst)
    private var selectedTabBinding: Binding<AppTab> {
        Binding<AppTab>(
            get: {
                self.navigation.selectedTab
            },
            set: { nextTab in
                self.navigation.trackNavigationSelection(from: self.navigation.selectedTab, to: nextTab, entryPoint: .tabBar)
                self.selectTabFromControl(nextTab)
            }
        )
    }

    private var tabRootBase: some View {
        @Bindable var navigation = self.navigation
        return TabView(selection: self.selectedTabBinding) {
            Tab(value: AppTab.review) {
                self.reviewTab
                    .background {
                        if UIDevice.current.userInterfaceIdiom == .phone {
                            RootTabAccessibilityMetadataAdapter()
                                .allowsHitTesting(false)
                                .accessibilityHidden(true)
                        }
                    }
            } label: {
                self.tabLabel(.review, identifier: UITestIdentifier.rootTabReviewItem)
            }
            .accessibilityIdentifier(UITestIdentifier.rootTabReviewItem, isEnabled: true)
            .badge(self.reviewDueBadgeLabel)

            Tab(value: AppTab.progress) {
                self.progressTab
                    .background {
                        if UIDevice.current.userInterfaceIdiom == .phone {
                            RootTabAccessibilityMetadataAdapter()
                                .allowsHitTesting(false)
                                .accessibilityHidden(true)
                        }
                    }
            } label: {
                self.tabLabel(.progress, identifier: UITestIdentifier.rootTabProgressItem)
            }
            .accessibilityIdentifier(UITestIdentifier.rootTabProgressItem, isEnabled: true)

            Tab(value: AppTab.ai) {
                self.aiTab(aiPath: $navigation.aiPath)
                    .background {
                        if UIDevice.current.userInterfaceIdiom == .phone {
                            RootTabAccessibilityMetadataAdapter()
                                .allowsHitTesting(false)
                                .accessibilityHidden(true)
                        }
                    }
            } label: {
                self.tabLabel(.ai, identifier: UITestIdentifier.rootTabAIItem)
            }
            .accessibilityIdentifier(UITestIdentifier.rootTabAIItem, isEnabled: true)

            Tab(value: AppTab.library) {
                self.libraryTab(libraryPath: Binding(get: { self.navigation.libraryPath }, set: self.setLibraryLinkPath))
                    .background {
                        if UIDevice.current.userInterfaceIdiom == .phone {
                            RootTabAccessibilityMetadataAdapter()
                                .allowsHitTesting(false)
                                .accessibilityHidden(true)
                        }
                    }
            } label: {
                self.tabLabel(.library, identifier: UITestIdentifier.rootTabLibraryItem)
            }
            .accessibilityIdentifier(UITestIdentifier.rootTabLibraryItem, isEnabled: true)

            Tab(value: AppTab.settings) {
                self.settingsTab(settingsPath: $navigation.settingsPath)
                    .background {
                        if UIDevice.current.userInterfaceIdiom == .phone {
                            RootTabAccessibilityMetadataAdapter()
                                .allowsHitTesting(false)
                                .accessibilityHidden(true)
                        }
                    }
            } label: {
                self.tabLabel(.settings, identifier: UITestIdentifier.rootTabSettingsItem)
            }
            .accessibilityIdentifier(UITestIdentifier.rootTabSettingsItem, isEnabled: true)
            .badge(self.settingsAttentionSummary.settingsTabCount)
        }
    }
    #endif

    @ViewBuilder
    private var tabRootPresentation: some View {
        #if targetEnvironment(macCatalyst)
        NavigationSplitView(columnVisibility: self.$macSidebarVisibility) {
            self.macSidebar
        } detail: {
            self.macDetail(for: self.macPresentedTab)
                .modifier(MacDetailToolbarBackdrop(context: MacToolbarBackdropContext(
                    selectedTab: self.macPresentedTab,
                    companionVisible: self.allowsCatalogAIPresentation && self.navigation.isAICompanionVisible,
                    aiDepth: self.navigation.aiPath.count,
                    librarySection: self.navigation.librarySection,
                    libraryDepth: self.navigation.libraryPath.count,
                    settingsDepth: self.navigation.settingsPath.count
                )))
                .overlay {
                    MacReadingTextSizeIndicator()
                }
                .background {
                    AICompanionAvailabilityObserver { isAvailable, sceneID in
                        self.macSidebarCommandTarget?.sceneID = sceneID
                        self.navigation.updateAICompanionAvailability(isAvailable, sceneID: sceneID)
                    }
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                }
        }
        .ignoresSafeArea(.container, edges: .top)
        #else
        if #available(iOS 26.0, *) {
            self.tabRootBase
                .tabViewStyle(.sidebarAdaptable)
                .tabBarMinimizeBehavior(.never)
        } else {
            self.tabRootBase
                .tabViewStyle(.sidebarAdaptable)
        }
        #endif
    }

    #if targetEnvironment(macCatalyst)
    private var allowsCatalogAIPresentation: Bool {
        self.navigation.allowsCatalogAIPresentation(in: self.macWindowPresentation.sceneID)
    }

    private var macPresentedTab: AppTab {
        self.navigation.macPresentedTab(in: self.macWindowPresentation.sceneID)
    }

    /// The detail shows only the selected section; what must survive a switch lives in
    /// the navigation model and the app-owned screen models.
    @ViewBuilder
    private func macDetail(for tab: AppTab) -> some View {
        switch tab {
        case .review:
            self.reviewTab
        case .progress:
            self.progressTab
        case .ai:
            self.aiTab(aiPath: self.macSectionPath(\.aiPath, section: .ai))
        case .library:
            self.libraryTab(libraryPath: self.macLibraryPath(section: self.navigation.librarySection))
        case .settings:
            self.settingsTab(settingsPath: self.macSectionPath(\.settingsPath, section: .settings))
        }
    }

    /// SwiftUI writes an empty path back while it tears down a section's stack, after the
    /// selection has moved on; accept writes only from the shown section to keep its pages.
    private func macSectionPath<Path>(
        _ path: ReferenceWritableKeyPath<AppNavigationModel, Path>,
        section: AppTab
    ) -> Binding<Path> {
        Binding(
            get: { self.navigation[keyPath: path] },
            set: { nextPath in
                guard self.navigation.selectedTab == section else { return }
                self.navigation[keyPath: path] = nextPath
            }
        )
    }

    /// Like `macSectionPath`, and also drops the empty path a replaced section's stack writes back
    /// while SwiftUI tears it down.
    private func macLibraryPath(section: LibrarySection?) -> Binding<LibraryNavigationPath> {
        Binding(
            get: { self.navigation.libraryPath },
            set: { nextPath in
                guard self.navigation.selectedTab == .library, self.navigation.librarySection == section else { return }
                self.setLibraryLinkPath(nextPath)
            }
        )
    }

    private var macSidebar: some View {
        List(selection: Binding<MacSidebarSelection?>(
            get: {
                if self.macPresentedTab == .library, let section = self.navigation.librarySection {
                    return .librarySection(section)
                }
                return .tab(self.macPresentedTab)
            },
            set: { selection in
                switch selection {
                case .tab(let tab):
                    self.navigation.trackNavigationSelection(from: self.macPresentedTab, to: tab, entryPoint: .sidebar)
                    self.selectTabFromControl(tab)
                case .librarySection(let section):
                    if self.macPresentedTab != .library || self.navigation.librarySection != section {
                        self.navigation.trackLibraryTransferSelection(section.destination, from: self.macPresentedTab)
                        if section == .deckCatalog {
                            Analytics.track(.catalogOpened(entryPoint: .library), screen: .library)
                        }
                    }
                    self.navigation.trackNavigationSelection(from: self.macPresentedTab, to: .library, entryPoint: .sidebar)
                    // Before the tab switch, so it reports the section's page.
                    self.navigation.showLibrarySection(section)
                    self.selectTabFromControl(.library)
                case nil:
                    break
                }
            }
        )) {
            self.macSidebarRow(.review, identifier: UITestIdentifier.rootTabReviewItem, shortcutKey: MacNavigationShortcut.review.key)
                .badge(self.reviewDueBadgeLabel)
                .tag(MacSidebarSelection.tab(.review))
            self.macSidebarRow(.progress, identifier: UITestIdentifier.rootTabProgressItem, shortcutKey: MacNavigationShortcut.progress.key)
            self.macSidebarRow(.ai, identifier: UITestIdentifier.rootTabAIItem, shortcutKey: MacNavigationShortcut.ai.key)
            Section(AppTab.library.localizedTitle) {
                ForEach(LibrarySection.allCases.filter { $0 != .exportData }, id: \.self) { section in
                    self.macLibrarySidebarRow(section)
                }
            }
            Section(String(localized: "library.section.transfer", table: "Foundation")) {
                self.macLibrarySidebarRow(.exportData)
            }
            Section(String(localized: "mac.sidebar.app_section.title", table: "Foundation")) {
                self.macSidebarRow(.settings, identifier: UITestIdentifier.rootTabSettingsItem, shortcutKey: macAppSettingsShortcutKey)
                    .badge(self.settingsAttentionSummary.settingsTabCount)
                    .tag(MacSidebarSelection.tab(.settings))
            }
        }
        .listStyle(.sidebar)
        .environment(\.defaultMinListRowHeight, MacSidebarRowMetrics(size: self.sidebarRowSize).rowHeight)
        .scrollContentBackground(.hidden)
        .navigationSplitViewColumnWidth(min: 220, ideal: 280, max: 400)
        .toolbar(.hidden, for: .navigationBar)
        .task(id: self.tagsSourceKey) {
            await self.reloadTagsCount()
        }
    }

    private func macLibrarySidebarRow(_ section: LibrarySection) -> some View {
        let count: Int? = switch section {
        case .cards: self.store.cards.count
        case .tags: self.tagsCount
        case .decks: self.store.decks.count
        case .deckCatalog, .importData, .exportData: nil
        }
        let row = Label(section.localizedTitle, systemImage: section.systemImage)
            .lineLimit(1)
            .badge(count.map { Text($0.formatted()) })
            .accessibilityIdentifier(librarySidebarItemIdentifier(section))
            .macSidebarIconColumn(MacSidebarRowMetrics(size: self.sidebarRowSize))
        return Group {
            if section == .cards {
                row.macSidebarShortcutHelp(title: section.localizedTitle, key: MacNavigationShortcut.cards.key)
            } else {
                row
            }
        }
        .tag(MacSidebarSelection.librarySection(section))
    }

    private func macSidebarRow(_ tab: AppTab, identifier: String, shortcutKey: KeyEquivalent) -> some View {
        Label(tab.localizedTitle, systemImage: tab.systemImage)
            .macSidebarIconColumn(MacSidebarRowMetrics(size: self.sidebarRowSize))
            .macSidebarShortcutHelp(title: tab.localizedTitle, key: shortcutKey)
            .tag(MacSidebarSelection.tab(tab))
            .accessibilityIdentifier(identifier)
    }
    #endif

    private func tabLabel(_ tab: AppTab, identifier: String) -> some View {
        Label(tab.localizedTitle, systemImage: tab.systemImage)
            .accessibilityIdentifier(identifier)
    }

    /// Every section hosts the side chat the same way. On iPad the pane sits inside the section's one navigation stack,
    /// so both share a bar beside a floating tab bar; on Duo's inner display and the Mac it sits beside that stack.
    @ViewBuilder
    private func aiCompanionHost<Content: View>(for hostTab: AppTab, @ViewBuilder content: () -> Content) -> some View {
        #if targetEnvironment(macCatalyst)
        NavigationStack {
            AICompanionColumns(hostTab: hostTab, content: content())
                .toolbar(.hidden, for: .navigationBar)
        }
        #else
        if UIDevice.current.userInterfaceIdiom == .pad {
            NavigationStack {
                AICompanionSectionPage(hostTab: hostTab, isTopPage: { _ in true }) {
                    content()
                }
            }
        } else {
            AICompanionColumns(hostTab: hostTab) {
                NavigationStack {
                    content()
                        .aiCompanionColumnPage()
                }
            }
        }
        #endif
    }

    #if targetEnvironment(macCatalyst)
    private func macToolbarConfiguration(_ preferences: MacToolbarPreferences) -> MacWindowToolbarConfiguration {
        let tab = self.macPresentedTab
        if let recovery = self.store.presentedCredentialRecovery {
            return MacWindowToolbarConfiguration(
                tab: tab, title: makeCloudCredentialRecoveryGatePresentation(reason: recovery.reason).title,
                leading: [], trailing: []
            )
        }
        let header = preferences.headers.last { $0.tab == tab }
        let isNested = (tab == .ai && self.navigation.aiPath.isEmpty == false)
            || (tab == .library && self.navigation.libraryPath.isEmpty == false)
            || (tab == .settings && self.navigation.settingsPath.isEmpty == false)
        // Library pages contribute as pushed pages, also with their section at the bottom of the stack.
        let isLibraryPage = tab == .library && self.navigation.librarySection != nil
        let role: MacToolbarContribution.Role = isNested || isLibraryPage ? .navigation : .screen
        let screen = preferences.contributions.last { $0.tab == tab && $0.role == role }
        var leading: [MacToolbarGroup] = []
        if isNested {
            leading.append(MacToolbarGroup(identifier: "nibomo.navigation", actions: [MacToolbarAction(
                identifier: "mac.navigation.back", symbol: "chevron.backward",
                label: aiSettingsLocalized("common.back", "Back"),
                perform: { _ in
                    if let header, header.isPresented {
                        header.dismiss()
                    } else if tab == .ai, self.navigation.aiPath.isEmpty == false {
                        self.navigation.aiPath.removeLast()
                    } else if tab == .library, self.navigation.libraryPath.isEmpty == false {
                        self.navigation.libraryPath.removeLast()
                    } else if tab == .settings, self.navigation.settingsPath.isEmpty == false {
                        self.navigation.settingsPath.removeLast()
                    }
                }
            )]))
        }
        if self.allowsCatalogAIPresentation && self.navigation.canPresentAICompanion && tab != .ai && tab != .settings {
            let companion = preferences.contributions.last { $0.tab == tab && $0.role == .companion }
            let toggle = MacToolbarAction(
                identifier: UITestIdentifier.aiCompanionToggle,
                symbol: "bubble.left.and.bubble.right",
                label: String(localized: self.navigation.isAICompanionVisible ? "ai_companion.hide" : "ai_companion.show", table: "Foundation"),
                isSelected: self.navigation.isAICompanionVisible,
                perform: { _ in
                    guard self.allowsCatalogAIPresentation else { return }
                    withAnimation(self.reduceMotion ? nil : .smooth(duration: 0.35)) {
                        self.navigation.toggleAICompanion()
                    }
                }
            )
            leading.append(MacToolbarGroup(identifier: "nibomo.companion", actions: [toggle] + (companion?.companionActions ?? [])))
        }
        leading += screen?.leading ?? []
        let title: String
        if !isNested, tab == .library, let section = self.navigation.librarySection {
            title = section.localizedTitle
        } else {
            title = header.flatMap { $0.title.isEmpty ? nil : $0.title } ?? tab.localizedTitle
        }
        return MacWindowToolbarConfiguration(
            tab: tab, title: title,
            leading: leading, trailing: screen?.trailing ?? [], search: screen?.search
        )
    }
    #endif

    private var tabRootTasks: some View {
        DockedKeyboardEnvironment {
            self.tabRootPresentation
        }
        #if !targetEnvironment(macCatalyst)
        .background {
            AICompanionAvailabilityObserver { isAvailable, sceneID in
                self.navigation.updateAICompanionAvailability(isAvailable, sceneID: sceneID)
            }
            .ignoresSafeArea()
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
        #endif
        .onChange(of: self.navigation.isLiveAIChatVisible) { _, isVisible in
            #if targetEnvironment(macCatalyst)
            guard self.allowsCatalogAIPresentation else { return }
            #endif
            if isVisible == false {
                self.navigation.updateLiveChatImpression(.hidden)
                self.store.aiChatStore.cancelDictation()
            }
        }
        .onChange(of: self.navigation.isAIChatVisible) { _, isVisible in
            #if targetEnvironment(macCatalyst)
            guard self.allowsCatalogAIPresentation else { return }
            #endif
            // Both AI presentations share one chat session and composer draft.
            self.store.aiChatStore.updateSurface(activity: AIChatSurfaceActivity(
                isSceneActive: self.scenePhase == .active,
                isAITabSelected: isVisible,
                hasExternalProviderConsent: self.store.aiChatStore.hasExternalProviderConsent,
                workspaceId: self.store.workspace?.workspaceId,
                cloudState: self.store.cloudSettings?.cloudState,
                linkedUserId: self.store.cloudSettings?.linkedUserId,
                activeWorkspaceId: self.store.cloudSettings?.activeWorkspaceId
            ))
        }
        .task {
            self.store.retryAIConsentSync()
            self.prepareTabForPresentation(nextTab: self.navigation.selectedTab, previousTab: self.store.currentVisibleTab)
        }
        .task(id: self.subscriptionIdentity) {
            self.store.syncPaywallStateIfNeeded()
        }
        .task(id: self.storeReviewRequestTaskID) {
            await self.requestStoreReviewIfNeeded()
        }
        .task(id: self.reviewDueRefreshTaskID) {
            await self.store.refreshAppliedReviewDueTimer()
        }
        .task(id: self.workspaceReviewDueTaskID) {
            guard self.scenePhase == .active else {
                return
            }
            await self.store.runWorkspaceReviewDueUpdates()
        }
        #if !targetEnvironment(macCatalyst)
        .task(id: self.widgetSnapshotTaskID) {
            // Leaving the foreground writes at once; while active the widget is hidden, so it trails
            // the last rating like other non-visible screens instead of re-reading after every rating.
            if self.scenePhase == .active {
                do {
                    try await Task.sleep(for: progressDeferredRefreshDelay)
                } catch {
                    return
                }
            }
            await self.store.refreshWidgetSnapshot()
        }
        .task(id: self.scenePhase) {
            // Runs on cold and warm foregrounds alike; widgets are added and removed outside the app.
            guard self.scenePhase == .active else {
                return
            }
            await self.store.reportWidgetPlacementIfChanged()
        }
        #endif
        .overlay {
            ZStack {
                GlobalTransientBannerHost()

                if store.accountDeletionState != .hidden {
                    AccountDeletionProgressView()
                        .environment(store)
                }

                self.uiTestLaunchPreparationStatusMarker
            }
        }
    }

    private var pendingCatalogDeckAccessContext: AICatalogDeckAccessContext? {
        guard self.navigation.pendingCatalogAIDeckRequest != nil else { return nil }
        return self.store.aiChatStore.currentCatalogDeckAccessContext()
    }

    private var tabRootChangeHandlers: some View {
        self.tabRootTasks
        .onChange(of: self.navigation.selectedTab) { _, nextTab in
            self.prepareTabForPresentationIfNeeded(nextTab: nextTab)
            Task { @MainActor in
                await self.refreshSelectedTabIfNeeded(nextTab: nextTab)
            }

            guard usesFastCloudSyncPolling(tab: nextTab) else {
                return
            }

            let triggerSource: CloudSyncTriggerSource = nextTab == .review ? .reviewTabSelected : .libraryTabSelected
            store.triggerCloudSyncIfLinked(
                trigger: CloudSyncTrigger(
                    source: triggerSource,
                    now: Date(),
                    extendsFastPolling: true,
                    allowsVisibleChangeBanner: true,
                    surfacesGlobalErrorMessage: false,
                    capturesTechnicalFailures: false
                )
            )
        }
        .onChange(of: store.cloudSettings?.cloudState) { _, _ in
            self.store.retryAIConsentSync()
        }
        .onChange(of: self.pendingCatalogDeckAccessContext) { _, accessContext in
            guard let accessContext else { return }
            self.navigation.retireStaleCatalogAIDeckRequest(
                accessContext: accessContext,
                preservedGuestLink: self.store.preservedGuestWorkspaceLink
            )
        }
        // Chat history belongs to one workspace and account. Its pages close here, where every AI stack is reached,
        // including a side chat that is closed or a section that is not on screen.
        .onChange(of: aiChatHistoryScope(flashcardsStore: self.store)) { previousScope, nextScope in
            guard isPreservedGuestHistoryBootstrap(
                previousScope: previousScope,
                nextScope: nextScope,
                link: self.store.preservedGuestWorkspaceLink
            ) == false else {
                return
            }
            self.navigation.popAIToLiveChat()
        }
        .onChange(of: store.lastSuccessfulCloudSyncAt) { _, _ in
            self.store.syncPaywallStateIfNeeded()
        }
        .onChange(of: self.premiumPresenter.request) { _, request in
            self.store.isPremiumPresentationActive = request != nil
        }
        .onChange(of: self.scenePhase) { _, nextPhase in
            if nextPhase == .active {
                self.store.retryAIConsentSync()
                self.store.syncPaywallStateIfNeeded()
            }
        }
    }

    private var tabRootSheets: some View {
        self.tabRootChangeHandlers
        .cloudSignInSheet(
            isPresented: self.$isGuestSignInCloudSignInPresented,
            presentationContext: .standard(originSurface: .review)
        )
        .cloudSignInSheet(
            isPresented: self.$isQuotaSignInPresented,
            presentationContext: .standard(originSurface: .ai)
        )
        .sheet(item: self.premiumPresentation, onDismiss: self.finishChatQuotaPresentation) { request in
            self.premiumOffer(request: request)
        }
        .sheet(item: self.feedbackPresentation) { presentation in
            FeedbackSheet(presentation: presentation)
                .environment(store)
        }
    }

    private func requestChatQuotaSignIn(identity: AppleSubscriptionIdentity, scope: AIChatSessionScope) {
        let chat = self.store.aiChatStore
        guard identity.isGuest, identity == self.subscriptionIdentity, scope == chat.currentSessionScope(),
              chat.quotaSignIn == nil, chat.composerPhase == .idle, chat.activeAttachmentTransferCount == 0,
              self.store.activeCloudSignInSheetCount == 0, self.premiumPresenter.request == nil else { return }
        let requestId = self.chatQuotaPresentationId ?? UUID()
        self.quotaSignInRequestId = requestId
        chat.beginQuotaSignIn(requestId: requestId, identity: identity)
        if self.chatQuotaPresentationId == nil { self.isQuotaSignInPresented = true }
    }

    private func finishOwnedQuotaSignIn() {
        guard let id = self.quotaSignInRequestId else { return }
        self.quotaSignInRequestId = nil
        let chat = self.store.aiChatStore
        guard chat.quotaSignIn?.requestId == id else { return }
        chat.finishQuotaSignIn()
        guard !self.store.deferChatRequestDuringGuestUpgrade(.usage),
              !self.store.isCloudCredentialRecoveryRequired else { return }
        chat.refreshAIUsage()
    }

    private func finishChatQuotaPresentation() {
        Analytics.trackScreenViewedOnDismiss(of: .settingsOwnOpenAIKey, restoring: self.store.currentVisibleAnalyticsSurface)
        guard let id = self.chatQuotaPresentationId, self.premiumPresenter.result?.requestId == id else { return }
        self.chatQuotaPresentationId = nil
        let chat = self.store.aiChatStore
        guard let signIn = chat.quotaSignIn, signIn.requestId == id else {
            chat.refreshAIUsage()
            return
        }
        guard signIn.identity == self.subscriptionIdentity, signIn.scope == chat.currentSessionScope(),
              chat.activeAttachmentTransferCount == 0, self.store.activeCloudSignInSheetCount == 0 else {
            self.finishOwnedQuotaSignIn()
            return
        }
        self.isQuotaSignInPresented = true
    }

    private func premiumOffer(request: PremiumPresentationRequest) -> some View {
        self.recordPremiumPresentation(
            request: request, phase: .preparing, isSubscriptionServiceExplicitlyInjected: false
        )
        let content = PremiumOfferView(request: request)
            .environment(self.store)
            .environment(self.premiumPresenter)
            .environment(self.appleSubscriptions)
        self.recordPremiumPresentation(
            request: request, phase: .contentPrepared, isSubscriptionServiceExplicitlyInjected: true
        )
        return content
            .onAppear {
                self.chatQuotaPresentationId = request.isAIEntry && request.analyticsEntryPoint != nil ? request.id : nil
                self.recordPremiumPresentation(
                    request: request, phase: .appeared, isSubscriptionServiceExplicitlyInjected: true
                )
            }
            .onDisappear {
                self.recordPremiumPresentation(
                    request: request, phase: .disappeared, isSubscriptionServiceExplicitlyInjected: true
                )
            }
    }

    private func recordPremiumPresentation(
        request: PremiumPresentationRequest,
        phase: PremiumPresentationPhase,
        isSubscriptionServiceExplicitlyInjected: Bool
    ) {
        FlashcardsObservability.addBreadcrumb(.premiumPresentation(PremiumPresentationObservation(
            phase: phase,
            requestId: request.id,
            reason: request.reason,
            entryPoint: request.analyticsEntryPoint,
            selectedTab: analyticsSurface(tab: self.navigation.selectedTab).rawValue,
            scenePhase: String(describing: self.scenePhase),
            isSubscriptionServiceExplicitlyInjected: isSubscriptionServiceExplicitlyInjected
        )))
    }

    private var tabRootAlerts: some View {
        self.tabRootSheets
        .guestSignInAfterReviewPromptAlert(
            isPresented: self.guestSignInAfterReviewPromptPresentation,
            onLater: {
                store.snoozeGuestSignInAfterReviewPrompt()
            },
            onSignIn: {
                store.acceptGuestSignInAfterReviewPrompt()
                self.isGuestSignInCloudSignInPresented = true
            }
        )
        .alert(
            self.accountDeletedTitle,
            isPresented: self.accountDeletionSuccessPresentation
        ) {
            Button(
                self.confirmationButtonTitle,
                role: .cancel
            ) {
                store.dismissAccountDeletionSuccessMessage()
            }
        } message: {
            Text(store.accountDeletionSuccessMessage ?? "")
        }
    }

    private var reviewTab: some View {
        self.aiCompanionHost(for: .review) {
            ReviewView(appOpenPaywall: self.appOpenPaywall)
        }
        #if targetEnvironment(macCatalyst)
        .environment(\.macToolbarOwnerTab, .review)
        #endif
    }

    private var progressTab: some View {
        self.aiCompanionHost(for: .progress) {
            ProgressScreen()
        }
        #if targetEnvironment(macCatalyst)
        .environment(\.macToolbarOwnerTab, .progress)
        #endif
    }

    private func aiTab(aiPath: Binding<NavigationPath>) -> some View {
        NavigationStack(path: aiPath) {
            AITabChat()
            .aiChatHistoryDestinations(chatStore: store.aiChatStore)
            .navigationDestination(for: AIChatCustomInstructionsRoute.self) { _ in
                AIChatCustomInstructionsView(cachedText: store.aiChatStore.currentCustomInstructionsReading?.text)
                    .aiCompanionColumnPage()
                    #if targetEnvironment(macCatalyst)
                    .environment(\.macToolbarOwnerTab, .ai)
                    #endif
            }
            #if targetEnvironment(macCatalyst)
            .toolbar(.hidden, for: .navigationBar)
            #endif
        }
        #if targetEnvironment(macCatalyst)
        .environment(\.macToolbarOwnerTab, .ai)
        #endif
    }

    private func setLibraryLinkPath(_ nextPath: LibraryNavigationPath) {
        if nextPath.count == self.navigation.libraryPath.count + 1 {
            #if !targetEnvironment(macCatalyst)
            if nextPath == [.deckCatalog] {
                Analytics.track(.catalogOpened(entryPoint: .library), screen: .library)
            }
            #endif
            if self.navigation.visibleLibraryAnalyticsSurface == .catalog {
                self.catalogSearch.commit()
                self.navigation.beginCatalogDeckOpen()
            }
        }
        self.navigation.libraryLinkPath = nextPath
    }

    @ViewBuilder
    private func libraryTab(libraryPath: Binding<LibraryNavigationPath>) -> some View {
        #if !targetEnvironment(macCatalyst)
        if UIDevice.current.userInterfaceIdiom == .pad {
            NavigationStack(path: libraryPath) {
                AICompanionSectionPage(hostTab: .library, isTopPage: { $0.libraryPath.isEmpty }) {
                    self.libraryRoot
                }
                .navigationDestination(for: LibraryNavigationDestination.self) { destination in
                    AICompanionSectionPage(hostTab: .library, isTopPage: { $0.libraryPath.last == destination }) {
                        self.libraryDestinationView(destination: destination)
                    }
                }
            }
        } else {
            self.libraryColumns(libraryPath: libraryPath)
        }
        #else
        self.libraryColumns(libraryPath: libraryPath)
        #endif
    }

    /// The Mac's Library, and Duo's beside the pane's own stack; iPad's shares one stack with the pane above.
    private func libraryColumns(libraryPath: Binding<LibraryNavigationPath>) -> some View {
        AICompanionColumns(hostTab: .library) {
            NavigationStack(path: libraryPath) {
                self.libraryRoot
                    .aiCompanionColumnPage()
                    .navigationDestination(for: LibraryNavigationDestination.self) { destination in
                        self.libraryDestinationView(destination: destination)
                            .aiCompanionColumnPage()
                            #if targetEnvironment(macCatalyst)
                            .environment(\.macToolbarOwnerTab, .library)
                            #endif
                    }
                    #if targetEnvironment(macCatalyst)
                    .toolbar(.hidden, for: .navigationBar)
                    #endif
            }
            #if targetEnvironment(macCatalyst)
            .id(self.navigation.librarySection)
            #endif
        }
        #if targetEnvironment(macCatalyst)
        .environment(\.macToolbarOwnerTab, .library)
        #endif
    }

    /// The Mac sidebar lists Library's sections instead of a hub, so the shown section is the root.
    @ViewBuilder
    private var libraryRoot: some View {
        #if targetEnvironment(macCatalyst)
        if let section = self.navigation.librarySection {
            self.libraryDestinationView(destination: section.destination)
        }
        #else
        LibraryScreen(tagsCount: self.tagsCount)
            .task(id: self.tagsSourceKey) {
                await self.reloadTagsCount()
            }
        #endif
    }

    @ViewBuilder
    private func libraryDestinationView(destination: LibraryNavigationDestination) -> some View {
        switch destination {
        case .cards:
            CardsScreen()
        case .tags:
            TagsScreen()
        case .tagDetail(let tag, let workspaceId):
            TagDetailScreen(tag: tag, workspaceId: workspaceId)
        case .decks:
            DecksScreen()
        case .deckDetail(let deck):
            DeckDetailScreen(destination: deck)
        case .deckCatalog:
            CatalogListScreen(searchAnalytics: self.catalogSearch)
        case .catalogDeck(let deck):
            CatalogDeckScreen(deck: deck)
        case .importData:
            LibraryImportScreen()
        case .importFormat(.nibomo):
            WorkspaceImportView()
        case .importFormat(.aiImport(let source)):
            WorkspaceAIImportView(source: source)
        case .importFormat(.spreadsheet):
            WorkspaceSpreadsheetImportView()
        case .exportData:
            LibraryExportScreen()
        case .exportFormat(let format):
            WorkspaceExportView(format: format)
        }
    }

    @ViewBuilder
    private func settingsTab(settingsPath: Binding<SettingsNavigationPath>) -> some View {
        #if targetEnvironment(macCatalyst)
        self.settingsStack(settingsPath: settingsPath)
            .environment(\.macToolbarOwnerTab, .settings)
        #else
        if UIDevice.current.userInterfaceIdiom == .pad {
            NavigationStack(path: settingsPath) {
                AICompanionSectionPage(hostTab: .settings, isTopPage: { $0.settingsPath.isEmpty }) {
                    SettingsView()
                }
                .navigationDestination(for: SettingsNavigationDestination.self) { destination in
                    AICompanionSectionPage(hostTab: .settings, isTopPage: { $0.settingsPath.last == destination }) {
                        self.settingsDestinationView(destination: destination)
                    }
                }
            }
        } else {
            // Duo: Settings pages push inside their column while the side chat stays open beside them.
            AICompanionColumns(hostTab: .settings) {
                self.settingsStack(settingsPath: settingsPath)
            }
        }
        #endif
    }

    private func settingsStack(settingsPath: Binding<SettingsNavigationPath>) -> some View {
        NavigationStack(path: settingsPath) {
            SettingsView()
                .aiCompanionColumnPage()
                .navigationDestination(for: SettingsNavigationDestination.self) { destination in
                    self.settingsDestinationView(destination: destination)
                        .aiCompanionColumnPage()
                        #if targetEnvironment(macCatalyst)
                        .environment(\.macToolbarOwnerTab, .settings)
                        #endif
                }
                #if targetEnvironment(macCatalyst)
                .toolbar(.hidden, for: .navigationBar)
                #endif
        }
    }

    @ViewBuilder
    private func settingsDestinationView(destination: SettingsNavigationDestination) -> some View {
        switch destination {
        case .subscription:
            SubscriptionSettingsView()
        case .currentWorkspace:
            CurrentWorkspaceView()
        case .chatCustomInstructions:
            AIChatCustomInstructionsView(cachedText: store.aiChatStore.currentCustomInstructionsReading?.text)
        case .theme:
            ThemeSettingsView()
        case .accentColor:
            AccentColorSettingsView()
        case .accentTextColor:
            AccentTextColorSettingsView()
        case .reviewAnimations:
            ReviewAnimationsSettingsView()
        case .aiChatSuggestions:
            AIChatSuggestionsSettingsView()
        case .appIcon:
            AppIconSettingsView()
        #if targetEnvironment(macCatalyst)
        case .textSize:
            MacTextSizeSettingsView()
        #endif
        case .ownOpenAIKey:
            OwnOpenAIKeySettingsView()
        case .leaderboardParticipation:
            LeaderboardParticipationSettingsView()
        case .productAnalytics:
            ProductAnalyticsSettingsView()
        case .offlineMedia:
            OfflineMediaSettingsView()
        case .language:
            LanguageSettingsView()
        case .feedback:
            FeedbackSettingsView()
        case .device:
            ThisDeviceSettingsView()
        case .access:
            AccessSettingsView()
        case .accessPermissionDetail(let kind):
            AccessPermissionDetailView(kind: kind)
        case .test:
            TestSettingsView()
        case .testPreviews(let group):
            TestPreviewList(group: group)
        case .testReviewPrompts:
            TestReviewPromptsView()
        case .testAnimations:
            TestAnimationsView()
        case .notificationDiagnostics:
            NotificationDiagnosticsView()
        case .localSyncDiagnostics:
            LocalSyncDiagnosticsView()
        case .notifications:
            NotificationsSettingsView()
        case .later:
            LaterSettingsView(hostTab: .settings)
        case .practice:
            PracticeSettingsView(hostTab: .settings)
        case .workspaceScheduler:
            SchedulerSettingsDetailView()
        case .accountStatus:
            AccountStatusView()
        case .accountLegal:
            AccountLegalView()
        case .accountSupport:
            AccountSupportView()
        case .accountOpenSource:
            AccountOpenSourceView()
        case .accountServer:
            ServerSettingsView()
        case .accountAgentConnections:
            AgentConnectionsView()
        case .accountDangerZone:
            DangerZoneView()
        case .resetStudyProgress:
            ResetStudyProgressView()
        case .deleteCurrentWorkspace:
            DeleteCurrentWorkspaceView()
        }
    }
}

#if targetEnvironment(macCatalyst)
private struct MacDetailToolbarBackdrop: ViewModifier {
    let context: MacToolbarBackdropContext

    @ViewBuilder
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content
                .scrollEdgeEffectHidden(true, for: .top)
                .overlay {
                    MacSharedToolbarBackdrop(contextID: self.context)
                        .ignoresSafeArea(.container, edges: .top)
                        .allowsHitTesting(false)
                }
        } else {
            content
        }
    }
}

/// Native macOS sidebar geometry for the System Settings sidebar size, which Catalyst
/// reports as `sidebarRowSize` and already applies to the row's text and symbol.
/// Mac points come from AppKit's source list on macOS 27.2: 24/32/40-point rows, with the
/// icon centred 17/19/20 and the title starting 32.5/36/38.5 points inside the selection.
/// Widths count from Catalyst's own 6.2-point content inset, which badged rows also keep;
/// a custom leading row inset would misalign them. Divided by Catalyst's 77% scale.
private struct MacSidebarRowMetrics {
    private static let interfaceScale: CGFloat = 0.77

    let rowHeight: CGFloat
    let iconWidth: CGFloat
    let iconToTitleSpacing: CGFloat

    init(size: SidebarRowSize) {
        let mac: (row: CGFloat, icon: CGFloat, spacing: CGFloat)
        switch size {
        case .small:
            mac = (24, 21.6, 4.7)
        case .large:
            mac = (40, 27.6, 4.7)
        case .medium:
            mac = (32, 25.6, 4.2)
        @unknown default:
            mac = (32, 25.6, 4.2)
        }
        self.rowHeight = mac.row / Self.interfaceScale
        self.iconWidth = mac.icon / Self.interfaceScale
        self.iconToTitleSpacing = mac.spacing / Self.interfaceScale
    }
}

private extension View {
    @ViewBuilder
    func macSidebarIconColumn(_ metrics: MacSidebarRowMetrics) -> some View {
        if #available(iOS 26.0, *) {
            self.labelReservedIconWidth(metrics.iconWidth)
                .labelIconToTitleSpacing(metrics.iconToTitleSpacing)
        } else {
            self
        }
    }
}
#endif

#Preview {
    let store = FlashcardsStore()
    RootTabView(appOpenPaywall: AppOpenPaywallOpportunity())
        .environment(store)
        .environment(AppleSubscriptionService(store: store, session: .shared))
        .environment(AppNavigationModel())
        .environment(SettingsScrollModel())
        .environment(CardsScreenModel())
        .environment(ReviewScreenModel())
        .environment(ProgressScreenState())
        .environment(CatalogIndexStore(urlSession: .shared))
}
