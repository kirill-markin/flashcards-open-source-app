import SwiftUI
import UIKit

enum SyncStatusTone: Equatable {
    case success
    case inProgress
    case failure
    case neutral
}

struct SyncStatusPresentation: Equatable {
    let title: String
    let tone: SyncStatusTone
}

struct SettingsView: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @Environment(SettingsScrollModel.self) private var settingsScroll: SettingsScrollModel
    #if targetEnvironment(macCatalyst)
    @Environment(MacReadingTextSize.self) private var readingTextSize: MacReadingTextSize
    #endif
    @Environment(\.colorScheme) private var colorScheme: ColorScheme
    /// iPad beside the side chat, whose bar spans both columns; the selected tab or sidebar row names the section.
    @Environment(\.showsAICompanionBarBackground) private var isBesideCompanion

    @State private var isCloudSignInPresented: Bool = false
    @State private var isFriendInvitePresented: Bool = false
    @State private var pendingFirstCardAdditionCompletion: Bool?

    private var firstCardAdditionOnboardingToggle: some View {
        Toggle(isOn: Binding(
            get: { self.pendingFirstCardAdditionCompletion ?? self.store.firstCardAdditionOnboardingCompleted ?? true },
            set: { completed in
                let installationId = self.store.cloudSettings?.installationId
                let identityKey = self.store.accountPreferencesIdentityKey
                let serverRevision = self.store.cloudServerIdentityRevision
                self.pendingFirstCardAdditionCompletion = completed
                Task { @MainActor in
                    defer { self.pendingFirstCardAdditionCompletion = nil }
                    guard self.store.cloudSettings?.installationId == installationId,
                          self.store.accountPreferencesIdentityKey == identityKey,
                          self.store.cloudServerIdentityRevision == serverRevision else { return }
                    do {
                        try await self.store.updateFirstCardAdditionOnboardingCompleted(completed: completed)
                    } catch {
                        if isRequestCancellationError(error: error) == false {
                            self.store.presentTechnicalError(error)
                        }
                    }
                }
            }
        )) {
            VStack(alignment: .leading, spacing: 4) {
                Text(aiSettingsLocalized("settings.firstCardAdditionOnboarding.title", "First card creation guide completed"))
                Text(aiSettingsLocalized(
                    "settings.firstCardAdditionOnboarding.note",
                    "Turn off to see the guide again when no cards are due."
                ))
                .font(.footnote)
                .foregroundStyle(.secondary)
            }
        }
        .disabled(self.pendingFirstCardAdditionCompletion != nil || !self.store.canChangeFirstCardAdditionOnboarding)
        .accessibilityIdentifier(UITestIdentifier.settingsFirstCardAdditionOnboardingToggle)
        .rememberedListRow(id: UITestIdentifier.settingsFirstCardAdditionOnboardingToggle)
    }

    private var accountStatusValue: String {
        displayCloudAccountStateTitle(cloudState: store.cloudSettings?.cloudState ?? .disconnected)
    }

    private var currentWorkspaceValue: String {
        store.workspace?.name ?? aiSettingsLocalized("common.unavailable", "Unavailable")
    }

    private var leaderboardParticipationValue: String? {
        guard let communityProfile = store.communityPublicProfile else {
            return nil
        }

        return communityProfile.leaderboardParticipationEnabled
            ? aiSettingsLocalized("common.on", "On")
            : aiSettingsLocalized("common.off", "Off")
    }

    private var aiChatSuggestionsValue: String {
        store.effectiveAIChatComposerSuggestionsEnabled
            ? aiSettingsLocalized("common.on", "On")
            : aiSettingsLocalized("common.off", "Off")
    }

    private var settingsAttentionSummary: SettingsAttentionSummary {
        makeSettingsAttentionSummary(
            issues: makeSettingsAttentionIssues(cloudState: store.cloudSettings?.cloudState)
        )
    }

    var body: some View {
        List {
            Section {
                PremiumSettingsRow()
                    .accessibilityIdentifier(UITestIdentifier.settingsSubscriptionRow)
                    .rememberedListRow(id: UITestIdentifier.settingsSubscriptionRow)
            }

            Section(aiSettingsLocalized("settings.section.feedback", "Feedback")) {
                Link(destination: flashcardsAppStoreUrl) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.row.reviewInAppStore", "Review in App Store"),
                        value: nil,
                        systemImage: "star",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsReviewInAppStoreRow)
                .rememberedListRow(id: UITestIdentifier.settingsReviewInAppStoreRow)

                NavigationLink(value: SettingsNavigationDestination.feedback) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.row.sharePrivateFeedback", "Share private feedback"),
                        value: nil,
                        systemImage: "text.bubble",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsPrivateFeedbackRow)
                .rememberedListRow(id: UITestIdentifier.settingsPrivateFeedbackRow)
            }

            Section(aiSettingsLocalized("settings.section.share", "Share")) {
                self.friendInviteButton

                ShareLink(item: flashcardsAppShareUrl) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.row.shareApp", "Share Nibomo"),
                        value: nil,
                        systemImage: "square.and.arrow.up",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsShareAppRow)
                .rememberedListRow(id: UITestIdentifier.settingsShareAppRow)
            }

            Section(aiSettingsLocalized("settings.section.account", "Account")) {
                NavigationLink(value: SettingsNavigationDestination.accountStatus) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.row.accountStatus", "Account Status"),
                        value: self.accountStatusValue,
                        systemImage: "person.crop.circle",
                        attentionCount: self.settingsAttentionSummary.accountStatusRowCount
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsAccountStatusRow)
                .rememberedListRow(id: UITestIdentifier.settingsAccountStatusRow)

                NavigationLink(value: SettingsNavigationDestination.currentWorkspace) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.row.currentWorkspace", "Workspace"),
                        value: self.currentWorkspaceValue,
                        systemImage: "square.stack",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsCurrentWorkspaceRow)
                .rememberedListRow(id: UITestIdentifier.settingsCurrentWorkspaceRow)

                NavigationLink(value: SettingsNavigationDestination.offlineMedia) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("offlineMedia.title", "Offline media"),
                        value: store.offlineMedia.status.progressText,
                        systemImage: "arrow.down.circle",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsOfflineMediaRow)
                .rememberedListRow(id: UITestIdentifier.settingsOfflineMediaRow)
            }

            Section(aiSettingsLocalized("settings.section.style", "Style")) {
                NavigationLink(value: SettingsNavigationDestination.theme) {
                    self.styleRow(.theme, systemImage: "circle.lefthalf.filled") {
                        Text(store.effectiveAccountThemeSelection.title)
                    }
                }
                .accessibilityIdentifier(UITestIdentifier.settingsThemeRow)
                .rememberedListRow(id: UITestIdentifier.settingsThemeRow)

                NavigationLink(value: SettingsNavigationDestination.accentColor) {
                    self.styleRow(.accentColor, systemImage: "paintpalette") {
                        Circle()
                            .fill(store.displayedAccountAccentColor(colorScheme: self.colorScheme).color)
                            .frame(width: 22, height: 22)
                            .accessibilityLabel(store.selectedAccountAccentColor.hex)
                    }
                }
                .accessibilityIdentifier(UITestIdentifier.settingsAccentColorRow)
                .rememberedListRow(id: UITestIdentifier.settingsAccentColorRow)

                NavigationLink(value: SettingsNavigationDestination.reviewAnimations) {
                    self.styleRow(.reviewAnimations, systemImage: "sparkles") {
                        Text(store.effectiveReviewReactionAnimationsEnabled
                            ? aiSettingsLocalized("common.on", "On")
                            : aiSettingsLocalized("common.off", "Off"))
                    }
                }
                .accessibilityIdentifier(UITestIdentifier.settingsReviewAnimationsRow)
                .rememberedListRow(id: UITestIdentifier.settingsReviewAnimationsRow)

                NavigationLink(value: SettingsNavigationDestination.aiChatSuggestions) {
                    self.styleRow(.aiChatSuggestions, systemImage: "lightbulb") {
                        Text(self.aiChatSuggestionsValue)
                    }
                }
                .accessibilityIdentifier(UITestIdentifier.settingsAIChatSuggestionsRow)
                .rememberedListRow(id: UITestIdentifier.settingsAIChatSuggestionsRow)

                if UIApplication.shared.supportsAlternateIcons {
                    NavigationLink(value: SettingsNavigationDestination.appIcon) {
                        self.styleRow(.appIcon, systemImage: "apps.iphone") {
                            Text(store.effectiveAppIcon.title)
                        }
                    }
                    .accessibilityIdentifier(UITestIdentifier.settingsAppIconRow)
                    .rememberedListRow(id: UITestIdentifier.settingsAppIconRow)
                }

                #if targetEnvironment(macCatalyst)
                NavigationLink(value: SettingsNavigationDestination.textSize) {
                    SettingsNavigationRow(
                        title: macTextSizeSettingsTitle(),
                        value: self.readingTextSize.level.title,
                        systemImage: "textformat.size",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsTextSizeRow)
                .rememberedListRow(id: UITestIdentifier.settingsTextSizeRow)
                #endif
            }

            StylePreviewSection(setting: nil)

            Section(aiSettingsLocalized("settings.section.general", "General")) {
                NavigationLink(value: SettingsNavigationDestination.notifications) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.row.notifications", "Notifications"),
                        value: nil,
                        systemImage: "bell.badge",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsReviewRemindersRow)
                .rememberedListRow(id: UITestIdentifier.settingsReviewRemindersRow)

                NavigationLink(value: SettingsNavigationDestination.leaderboardParticipation) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.row.leaderboardParticipation", "Leaderboard participation"),
                        value: self.leaderboardParticipationValue,
                        systemImage: "list.number",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsLeaderboardParticipationRow)
                .rememberedListRow(id: UITestIdentifier.settingsLeaderboardParticipationRow)

                NavigationLink(value: SettingsNavigationDestination.language) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.row.language", "Language"),
                        value: currentAppLanguageSettingsTitle(),
                        systemImage: "globe",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsLanguageRow)
                .rememberedListRow(id: UITestIdentifier.settingsLanguageRow)

                NavigationLink(value: SettingsNavigationDestination.access) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.row.access", "Access"),
                        value: aiSettingsLocalized("settings.row.access.permissionsCount", "3 permissions"),
                        systemImage: "hand.raised",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsAccessRow)
                .rememberedListRow(id: UITestIdentifier.settingsAccessRow)
            }

            Section(aiSettingsLocalized("settings.section.support", "Support")) {
                NavigationLink(value: SettingsNavigationDestination.feedback) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.row.sendFeedback", "Send Feedback"),
                        value: aiSettingsLocalized("settings.row.sendFeedback.value", "Share an idea"),
                        systemImage: "text.bubble",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsFeedbackRow)
                .rememberedListRow(id: UITestIdentifier.settingsFeedbackRow)

                NavigationLink(value: SettingsNavigationDestination.accountSupport) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.row.support", "Support"),
                        value: nil,
                        systemImage: "questionmark.circle",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsSupportRow)
                .rememberedListRow(id: UITestIdentifier.settingsSupportRow)

                NavigationLink(value: SettingsNavigationDestination.accountLegal) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.row.legal", "Legal"),
                        value: nil,
                        systemImage: "doc.text",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsLegalRow)
                .rememberedListRow(id: UITestIdentifier.settingsLegalRow)

                NavigationLink(value: SettingsNavigationDestination.accountOpenSource) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.row.openSource", "Open Source"),
                        value: aiSettingsLocalized("settings.account.row.openSourceValue", "GitHub + MIT"),
                        systemImage: "chevron.left.forwardslash.chevron.right",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsOpenSourceRow)
                .rememberedListRow(id: UITestIdentifier.settingsOpenSourceRow)
            }

            Section(aiSettingsLocalized("settings.section.advanced", "Advanced")) {
                NavigationLink(value: SettingsNavigationDestination.later) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.later.title", "Later"),
                        value: store.reviewTiming.reviewLaterEnabled
                            ? aiSettingsLocalized("common.on", "On")
                            : aiSettingsLocalized("common.off", "Off"),
                        systemImage: "clock.arrow.circlepath",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsLaterRow)
                .rememberedListRow(id: UITestIdentifier.settingsLaterRow)

                NavigationLink(value: SettingsNavigationDestination.practice) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.practice.title", "Practice"),
                        value: nil,
                        systemImage: "repeat",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsPracticeRow)
                .rememberedListRow(id: UITestIdentifier.settingsPracticeRow)

                Toggle(isOn: Binding(
                    get: { self.store.firstReviewOnboardingCompleted ?? true },
                    set: { completed in
                        do {
                            try self.store.updateFirstReviewOnboardingCompleted(completed: completed)
                        } catch {
                            self.store.presentTechnicalError(error)
                        }
                    }
                )) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(aiSettingsLocalized("settings.firstReviewOnboarding.title", "First review onboarding completed"))
                        Text(aiSettingsLocalized("settings.firstReviewOnboarding.note", "Turn off to see the guide again when you review a card."))
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }
                .accessibilityIdentifier(UITestIdentifier.settingsFirstReviewOnboardingToggle)
                .rememberedListRow(id: UITestIdentifier.settingsFirstReviewOnboardingToggle)

                self.firstCardAdditionOnboardingToggle

                NavigationLink(value: SettingsNavigationDestination.ownOpenAIKey) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.ownOpenAIKey.title", "Your OpenAI key"),
                        value: store.isOwnOpenAIKeyEnabled
                            ? aiSettingsLocalized("common.on", "On")
                            : aiSettingsLocalized("common.off", "Off"),
                        systemImage: "key",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsOwnOpenAIKeyRow)
                .rememberedListRow(id: UITestIdentifier.settingsOwnOpenAIKeyRow)

                NavigationLink(value: SettingsNavigationDestination.workspaceScheduler) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.row.scheduling", "Scheduling / FSRS"),
                        value: "FSRS",
                        systemImage: "calendar.badge.clock",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsSchedulingRow)
                .rememberedListRow(id: UITestIdentifier.settingsSchedulingRow)

                NavigationLink(value: SettingsNavigationDestination.accountAgentConnections) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.row.agentConnections", "Agent Connections"),
                        value: aiSettingsLocalized("settings.row.agentConnections.value", "API keys"),
                        systemImage: "link",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsAgentConnectionsRow)
                .rememberedListRow(id: UITestIdentifier.settingsAgentConnectionsRow)

                NavigationLink(value: SettingsNavigationDestination.accountServer) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.row.server", "Server"),
                        value: aiSettingsLocalized("settings.row.server.value", "Domain"),
                        systemImage: "network",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsServerRow)
                .rememberedListRow(id: UITestIdentifier.settingsServerRow)

                NavigationLink(value: SettingsNavigationDestination.device) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.row.deviceDiagnostics", "Device"),
                        value: nil,
                        systemImage: "internaldrive",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsDeviceDiagnosticsRow)
                .rememberedListRow(id: UITestIdentifier.settingsDeviceDiagnosticsRow)

                NavigationLink(value: SettingsNavigationDestination.productAnalytics) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.productAnalytics.title", "Product Analytics"),
                        value: store.isProductAnalyticsEnabled
                            ? aiSettingsLocalized("common.on", "On")
                            : aiSettingsLocalized("common.off", "Off"),
                        systemImage: "chart.bar",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsProductAnalyticsRow)
                .rememberedListRow(id: UITestIdentifier.settingsProductAnalyticsRow)

                NavigationLink(value: SettingsNavigationDestination.resetStudyProgress) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.row.resetStudyProgress", "Reset Study Progress"),
                        value: aiSettingsLocalized("settings.row.resetStudyProgress.value", "Progress"),
                        systemImage: "arrow.counterclockwise.circle",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsResetStudyProgressRow)
                .rememberedListRow(id: UITestIdentifier.settingsResetStudyProgressRow)

                NavigationLink(value: SettingsNavigationDestination.deleteCurrentWorkspace) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.row.deleteCurrentWorkspace", "Delete Current Workspace"),
                        value: aiSettingsLocalized("settings.row.permanent.value", "Permanent"),
                        systemImage: "trash",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsDeleteCurrentWorkspaceRow)
                .rememberedListRow(id: UITestIdentifier.settingsDeleteCurrentWorkspaceRow)

                NavigationLink(value: SettingsNavigationDestination.accountDangerZone) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.row.deleteAccount", "Delete Account"),
                        value: aiSettingsLocalized("settings.row.permanent.value", "Permanent"),
                        systemImage: "person.crop.circle.badge.xmark",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.settingsDeleteAccountRow)
                .rememberedListRow(id: UITestIdentifier.settingsDeleteAccountRow)

                if store.isTestModeEnabled {
                    NavigationLink(value: SettingsNavigationDestination.test) {
                        SettingsNavigationRow(
                            title: aiSettingsLocalized("settings.row.test", "Test"),
                            value: nil,
                            systemImage: "wrench.and.screwdriver",
                            attentionCount: nil
                        )
                    }
                    .accessibilityIdentifier(UITestIdentifier.settingsTestRow)
                    .rememberedListRow(id: UITestIdentifier.settingsTestRow)
                }
            }
        }
        .listStyle(.insetGrouped)
        .rememberedListScroll(topRowID: Bindable(self.settingsScroll).settingsTopRowID, isContentReady: true)
        .accessibilityIdentifier(UITestIdentifier.settingsScreen)
        .nativeNavigationTitle(aiSettingsLocalized("settings.title", "Settings"))
        // Beside the side chat a large title leaves an empty band in the shared bar, and a centred one would straddle
        // both columns; the title stays for the back menu and VoiceOver.
        .navigationBarTitleDisplayMode(self.isBesideCompanion ? .inline : .automatic)
        .toolbar(removing: self.isBesideCompanion ? .title : nil)
        .aiCompanionAccessibilityHeading(aiSettingsLocalized("settings.title", "Settings"), isBesideCompanion: self.isBesideCompanion)
        #if !targetEnvironment(macCatalyst)
        .toolbar { AICompanionToolbarItem() }
        #endif
        .onAppear {
            store.triggerCloudAccountContextRefreshIfActive(surfacesGlobalErrorMessage: false)
        }
        .cloudSignInSheet(
            isPresented: self.$isCloudSignInPresented,
            presentationContext: .standard(originSurface: .settings)
        )
        .friendInviteSheet(isPresented: self.$isFriendInvitePresented, store: self.store)
    }

    private func styleRow<Value: View>(
        _ setting: AnalyticsStyleEntryPoint, systemImage: String, @ViewBuilder value: () -> Value
    ) -> some View {
        let changed = self.store.activeStylePreview?.changedSettings.contains(setting) == true
        return HStack(alignment: .top) {
            LabeledContent {
                value()
                    .font(.subheadline.monospacedDigit())
                    .foregroundStyle(.secondary)
            } label: {
                Label {
                    HStack(spacing: 6) {
                        Text(setting.settingsTitle).foregroundStyle(Color.primary)
                        if !changed { PremiumCrown(size: 16) }
                    }
                } icon: {
                    Image(systemName: systemImage)
                }
            }
            if changed {
                SettingsAttentionBadgeView(count: 1)
                    .accessibilityLabel(PremiumCopy.changedLabel)
            }
        }
    }

    private var friendInviteButton: some View {
        Button {
            self.openFriendInviteFlow()
        } label: {
            SettingsNavigationRow(
                title: aiSettingsLocalized("settings.inviteFriend.button", "Add Friend"),
                value: nil,
                systemImage: "person.crop.circle.badge.plus",
                attentionCount: nil
            )
        }
        .accessibilityIdentifier(UITestIdentifier.settingsInviteFriendButton)
        .rememberedListRow(id: UITestIdentifier.settingsInviteFriendButton)
        .accessibilityLabel(aiSettingsLocalized("settings.inviteFriend.button", "Add Friend"))
    }

    private func openFriendInviteFlow() {
        guard self.store.cloudSettings?.cloudState == .linked else {
            self.isCloudSignInPresented = true
            return
        }

        self.isFriendInvitePresented = true
    }
}

private struct PremiumSettingsRow: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @Environment(PremiumPresenter.self) private var presenter: PremiumPresenter
    @Environment(AppNavigationModel.self) private var navigation: AppNavigationModel
    @Environment(\.scenePhase) private var scenePhase
    @State private var openingPresentationId: UUID?
    @State private var expiredMonthEnd: Date?

    private struct UsageExpiry: Equatable {
        let identity: AppleSubscriptionIdentity?
        let monthEndsAt: Date?
    }

    private var premiumUsageIdentity: AppleSubscriptionIdentity? {
        guard self.store.cloudEntitlement?.hasPremiumAi == true,
              let identity = try? self.store.appleSubscriptionIdentity() else { return nil }
        guard identity.isGuest else { return identity }
        guard !self.store.isCloudSyncBlocked else { return nil }
        let runtime = self.store.cloudRuntime
        guard let session = runtime.activeCloudSession() else {
            return runtime.state.activeGuestCloudSessionPreparation == nil ? nil : identity
        }
        guard session.authorization.isGuest, session.userId == identity.userId,
              session.configurationMode == identity.configurationMode, session.apiBaseUrl == identity.apiBaseUrl else {
            return nil
        }
        return identity
    }

    private func premiumUsage(for identity: AppleSubscriptionIdentity?) -> AIMonthlyUsage? {
        guard let identity, let usage = self.store.currentAIMonthlyUsage,
              usage.premiumAccountKind == (identity.isGuest ? .guest : .account) else { return nil }
        return usage
    }

    private func refreshUsage(for identity: AppleSubscriptionIdentity) async {
        if identity.isGuest, self.store.cloudRuntime.activeCloudSession() == nil,
           let preparation = self.store.cloudRuntime.state.activeGuestCloudSessionPreparation {
            guard case .success = await preparation.task.result else { return }
        }
        guard !Task.isCancelled, self.premiumUsageIdentity == identity else { return }
        self.store.aiChatStore.refreshAIUsage()
    }

    var body: some View {
        Group {
            if let entitlement = self.store.cloudEntitlement, !entitlement.canPurchasePremium {
                let usageIdentity = self.premiumUsageIdentity
                let usage = self.premiumUsage(for: usageIdentity)
                let activeUsageIdentity = self.scenePhase == .active ? usageIdentity : nil
                let expiry = UsageExpiry(identity: activeUsageIdentity, monthEndsAt: usage?.monthEndsAt)
                NavigationLink(value: SettingsNavigationDestination.subscription) {
                    self.label(usage: usage)
                }
                .task(id: activeUsageIdentity) {
                    guard let identity = activeUsageIdentity else { return }
                    if let usage, usage.monthEndsAt <= .now { return }
                    await self.refreshUsage(for: identity)
                }
                .task(id: expiry) {
                    guard let identity = expiry.identity, let deadline = expiry.monthEndsAt else { return }
                    do {
                        while deadline > .now {
                            try await Task.sleep(for: .seconds(max(0, deadline.timeIntervalSinceNow)))
                        }
                    } catch {
                        return
                    }
                    guard !Task.isCancelled else { return }
                    self.expiredMonthEnd = deadline
                    guard self.premiumUsage(for: identity)?.monthEndsAt == deadline else { return }
                    await self.refreshUsage(for: identity)
                }
            } else {
                Button {
                    self.openingPresentationId = self.presenter.recordSettingsTap()
                } label: {
                    self.label(usage: nil)
                }
                .disabled(self.openingPresentationId != nil)
            }
        }
        .task(id: self.openingPresentationId) { [openingPresentationId] in
            guard let openingPresentationId else { return }
            defer { self.openingPresentationId = nil }
            do {
                let identity = try await self.store.prepareAppleSubscriptionIdentity()
                if self.store.cloudEntitlement == nil {
                    try await self.store.refreshAppleSubscriptionEntitlement(identity: identity)
                }
                let entitlement = try self.store.currentAppleSubscriptionEntitlement(identity: identity)
                guard self.navigation.selectedTab == .settings, self.navigation.settingsPath.isEmpty else { return }
                if entitlement.canPurchasePremium {
                    self.presenter.presentSettingsOffer(
                        presentationId: openingPresentationId, entitlement: entitlement, identity: identity
                    )
                } else {
                    self.navigation.openSettings(destination: .subscription)
                }
            } catch {
                if !isRequestCancellationError(error: error) { self.store.presentTechnicalError(error) }
            }
        }
    }

    private func label(usage: AIMonthlyUsage?) -> some View {
        Label {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(premiumOfferTitle()).font(.headline).foregroundStyle(Color.primary)
                    PremiumCrown(size: 20)
                    if self.openingPresentationId != nil { ProgressView() }
                }
                if let entitlement = self.store.cloudEntitlement {
                    if entitlement.isKnownFree {
                        Text(PremiumCopy.settingsSubtitle)
                    } else if entitlement.ownsStyles == true && entitlement.canPurchasePremium {
                        Text(PremiumCopy.stylesPurchased)
                        Text(PremiumCopy.moreAI).foregroundStyle(Color.primary)
                    } else if entitlement.hasStyleAccess {
                        if entitlement.status == .inGrace {
                            Text(aiSettingsLocalized("settings.subscription.status.inGrace", "Grace period"))
                        } else if entitlement.isTrial {
                            Text(aiSettingsLocalized("settings.subscription.status.trial", "Free trial"))
                        } else if entitlement.tierDisplayName != premiumOfferTitle() {
                            Text(entitlement.tierDisplayName)
                        } else {
                            Text(aiSettingsLocalized("settings.subscription.manage", "Manage subscription"))
                        }
                        if let usage, usage.monthEndsAt != self.expiredMonthEnd,
                           usage.monthEndsAt > .now, let remaining = usage.remainingMessages {
                            LabeledContent(PremiumCopy.messagesRemaining, value: remaining.formatted())
                        }
                    }
                }
            }
            .font(.subheadline)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.leading)
            .frame(maxWidth: .infinity, alignment: .leading)
        } icon: {
            Image(systemName: "creditcard")
        }
        .contentShape(Rectangle())
    }
}

private extension UITestIdentifier {
    static let settingsOfflineMediaRow = "settings.offlineMediaRow"
    static let settingsLaterRow = "settings.laterRow"
    static let settingsPracticeRow = "settings.practiceRow"
}

struct SettingsNavigationRow: View {
    let title: String
    let value: String?
    let systemImage: String
    let attentionCount: Int?

    var body: some View {
        LabeledContent {
            HStack(spacing: 12) {
                if let value {
                    Text(value)
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(.secondary)
                }

                if let attentionCount, attentionCount > 0 {
                    SettingsAttentionBadgeView(count: attentionCount)
                }
            }
        } label: {
            Label {
                Text(title)
                    .foregroundStyle(Color.primary)
            } icon: {
                Image(systemName: systemImage)
            }
        }
    }
}

func makeSyncStatusPresentation(status: SyncStatus, cloudState: CloudAccountState) -> SyncStatusPresentation {
    switch status {
    case .idle:
        switch cloudState {
        case .linked:
            return SyncStatusPresentation(
                title: aiSettingsLocalized("settings.sync.success", "Successfully synced"),
                tone: .success
            )
        case .guest:
            return SyncStatusPresentation(
                title: aiSettingsLocalized("settings.sync.guestAiActive", "Guest AI is active"),
                tone: .neutral
            )
        case .disconnected, .linkingReady:
            return SyncStatusPresentation(
                title: aiSettingsLocalized("settings.sync.notSyncing", "Not syncing"),
                tone: .neutral
            )
        }
    case .syncing:
        return SyncStatusPresentation(
            title: aiSettingsLocalized("settings.sync.syncing", "Syncing"),
            tone: .inProgress
        )
    case .blocked(let message):
        return SyncStatusPresentation(
            title: aiSettingsLocalizedFormat("settings.sync.blocked", "Sync blocked: %@", message),
            tone: .failure
        )
    case .failed(let message):
        return SyncStatusPresentation(
            title: message.isEmpty
                ? aiSettingsLocalized("settings.sync.failed.generic", "Sync failed")
                : aiSettingsLocalizedFormat("settings.sync.failed", "Sync failed: %@", message),
            tone: .failure
        )
    case .localStorageFull:
        return SyncStatusPresentation(
            title: localizedSyncStorageFullMessage(),
            tone: .failure
        )
    }
}

func localizedSyncStorageFullMessage() -> String {
    aiSettingsLocalized("settings.sync.storageFull", "Free up space on this device to resume syncing.")
}

func displayCloudAccountStateTitle(cloudState: CloudAccountState) -> String {
    switch cloudState {
    case .linked:
        return localizedCloudAccountStateTitle(cloudState)
    case .guest:
        return localizedCloudAccountStateTitle(cloudState)
    case .disconnected, .linkingReady:
        return localizedCloudAccountStateTitle(.disconnected)
    }
}

func isSyncInFlight(status: SyncStatus) -> Bool {
    switch status {
    case .syncing:
        return true
    case .idle, .blocked, .failed, .localStorageFull:
        return false
    }
}

#Preview("Default") {
    NavigationStack {
        SettingsView()
            .environment(FlashcardsStore())
            .environment(SettingsScrollModel())
            .environment(PremiumPresenter())
            .environment(AppNavigationModel())
            #if targetEnvironment(macCatalyst)
            .environment(MacReadingTextSize(userDefaults: .standard))
            #endif
    }
}

#Preview("Arabic RTL") {
    NavigationStack {
        SettingsView()
            .environment(FlashcardsStore())
            .environment(SettingsScrollModel())
            .environment(PremiumPresenter())
            .environment(AppNavigationModel())
            #if targetEnvironment(macCatalyst)
            .environment(MacReadingTextSize(userDefaults: .standard))
            #endif
    }
    .arabicRTLPreview()
}
