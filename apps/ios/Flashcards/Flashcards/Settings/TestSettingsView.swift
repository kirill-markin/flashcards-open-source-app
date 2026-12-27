import StoreKit
import SwiftUI
import UIKit

struct TestSettingsView: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore

    var body: some View {
        List {
            Section {
                ForEach(TestPreviewGroup.allCases, id: \.self) { group in
                    NavigationLink(value: SettingsNavigationDestination.testPreviews(group)) {
                        SettingsNavigationRow(
                            title: group.title, value: group.scenarios.count.formatted(),
                            systemImage: group.symbol, attentionCount: nil
                        )
                    }
                    .accessibilityIdentifier(UITestIdentifier.testPreviewGroupPrefix + group.rawValue)
                }
            }

            Section(aiSettingsLocalized("settings.test.section.tools", "Tools")) {
                NavigationLink(value: SettingsNavigationDestination.testAnimations) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.test.animations", "Animations"),
                        value: allReviewReactionVariantDistributionEntries.count.formatted(),
                        systemImage: "sparkles",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.testSettingsAnimationsRow)

                NavigationLink(value: SettingsNavigationDestination.notificationDiagnostics) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized(
                            "settings.test.notificationDiagnostics",
                            "Notification Diagnostics"
                        ),
                        value: aiSettingsLocalized(
                            "settings.test.notificationDiagnostics.value",
                            "Read-only"
                        ),
                        systemImage: "bell.badge",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.testSettingsNotificationDiagnosticsRow)

                NavigationLink(value: SettingsNavigationDestination.localSyncDiagnostics) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized(
                            "settings.test.localSyncDiagnostics",
                            "Local Sync Diagnostics"
                        ),
                        value: aiSettingsLocalized(
                            "settings.test.localSyncDiagnostics.value",
                            "Read-only"
                        ),
                        systemImage: "externaldrive.badge.icloud",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.testSettingsLocalSyncDiagnosticsRow)

                Button {
                    store.presentTechnicalErrorPreview()
                } label: {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized(
                            "settings.test.technicalErrorPreview",
                            "Technical error preview"
                        ),
                        value: aiSettingsLocalized(
                            "settings.test.technicalErrorPreview.value",
                            "Preview sheet"
                        ),
                        systemImage: "exclamationmark.triangle",
                        attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.testSettingsTechnicalErrorPreviewRow)

                NavigationLink(value: SettingsNavigationDestination.testReviewPrompts) {
                    SettingsNavigationRow(
                        title: aiSettingsLocalized("settings.test.section.reviewPrompts", "Prompts after review"),
                        value: nil, systemImage: "rectangle.on.rectangle", attentionCount: nil
                    )
                }
                .accessibilityIdentifier(UITestIdentifier.testReviewPromptsRow)
            }
        }
        .listStyle(.insetGrouped)
        .accessibilityIdentifier(UITestIdentifier.testSettingsScreen)
        .nativeNavigationTitle(aiSettingsLocalized("settings.test.title", "Test"))
    }
}

struct TestReviewPromptsView: View {
    @Environment(\.requestReview) private var requestReview
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore

    @State private var isHardReminderPreviewPresented: Bool = false
    @State private var isNotificationPrePromptPreviewPresented: Bool = false
    @State private var notificationPrePromptPreviewPermissionStatus: ReviewNotificationPermissionStatus = .notRequested
    @State private var isGuestSignInPreviewPresented: Bool = false
    @State private var isGuestSignInCloudSignInPresented: Bool = false
    @State private var hasResetReviewPromptState: Bool = false

    var body: some View {
        List {
            self.reviewPromptsSection
        }
        .listStyle(.insetGrouped)
        .nativeNavigationTitle(aiSettingsLocalized("settings.test.section.reviewPrompts", "Prompts after review"))
        .reviewHardReminderAlert(isPresented: self.$isHardReminderPreviewPresented, onOK: {})
        .reviewNotificationPrePromptAlert(
            isPresented: self.$isNotificationPrePromptPreviewPresented,
            permissionStatus: self.notificationPrePromptPreviewPermissionStatus,
            onNotNow: {},
            onContinue: {
                store.continueToReviewNotificationPermission(
                    permissionStatus: self.notificationPrePromptPreviewPermissionStatus
                )
            }
        )
        .guestSignInAfterReviewPromptAlert(
            isPresented: self.$isGuestSignInPreviewPresented,
            onLater: {},
            onSignIn: {
                self.isGuestSignInCloudSignInPresented = true
            }
        )
        .cloudSignInSheet(
            isPresented: self.$isGuestSignInCloudSignInPresented,
            presentationContext: .standard(originSurface: .settings)
        )
    }

    private var reviewPromptsSection: some View {
        let config: ReviewPromptConfig = store.activeReviewPromptConfig
        return Section(aiSettingsLocalized("settings.test.section.reviewPrompts", "Prompts after review")) {
            LabeledContent {
                Text(verbatim: config.version)
                    .font(.body.monospaced())
            } label: {
                Text(verbatim: "version")
                    .font(.body.monospaced())
            }
            .accessibilityIdentifier(UITestIdentifier.testSettingsReviewPromptsConfigVersion)

            ForEach(makeTestReviewPromptRows(config: config)) { row in
                VStack(alignment: .leading, spacing: 4) {
                    if let title = row.title {
                        Button(title) { self.openReviewPromptPreview(row: row) }
                            .accessibilityIdentifier(UITestIdentifier.testSettingsReviewPromptRowPrefix + row.id)
                    } else {
                        Text(verbatim: row.id).font(.body.monospaced())
                    }
                    Text(verbatim: testReviewPromptSettingsText(settings: config.prompts[row.promptId.rawValue]))
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                }
            }

            Button {
                store.clearReviewPromptStateForTests()
                self.hasResetReviewPromptState = true
            } label: {
                SettingsNavigationRow(
                    title: aiSettingsLocalized("settings.test.reviewPromptsReset", "Reset all prompt state"),
                    value: self.hasResetReviewPromptState ? aiSettingsLocalized("common.ok", "OK") : nil,
                    systemImage: "arrow.counterclockwise",
                    attentionCount: nil
                )
            }
            .accessibilityIdentifier(UITestIdentifier.testSettingsReviewPromptsResetRow)
        }
    }

    private func openReviewPromptPreview(row: TestReviewPromptRow) {
        switch row.promptId {
        case .hardReminder:
            self.isHardReminderPreviewPresented = true
        case .paywallInitial, .paywallSecond, .paywallPeriodic:
            preconditionFailure("Paywall configuration has no preview action")
        case .notificationsPrePrompt:
            guard let permissionStatus = row.notificationPermissionStatus else {
                preconditionFailure("A notifications pre-prompt test row has no permission status: \(row.id)")
            }
            self.notificationPrePromptPreviewPermissionStatus = permissionStatus
            self.isNotificationPrePromptPreviewPresented = true
        case .ratingRequest:
            // The OS decides whether its rating dialog appears at all, e.g. never in TestFlight.
            self.requestReview()
        case .guestSignIn:
            self.isGuestSignInPreviewPresented = true
        case .automaticFeedback:
            store.presentAutomaticFeedbackPromptTestPreview()
        }
    }
}

private struct TestReviewPromptRow: Identifiable {
    let id: String
    var title: String? {
        switch self.promptId {
        case .hardReminder:
            String(localized: "Hard is for difficult recall", table: "ReviewCards")
        case .paywallInitial, .paywallSecond, .paywallPeriodic:
            nil
        case .notificationsPrePrompt:
            localizedReviewNotificationPermissionActionTitle(self.notificationPermissionStatus ?? .notRequested)
        case .ratingRequest:
            aiSettingsLocalized("settings.row.reviewInAppStore", "Review in App Store")
        case .guestSignIn:
            aiSettingsLocalized("settings.account.cloudSignIn.title", "Sign in")
        case .automaticFeedback:
            aiSettingsLocalized("settings.section.feedback", "Feedback")
        }
    }

    let promptId: ReviewPromptId
    /// Set only for the notifications pre-prompt: the permission status its Continue acts on.
    let notificationPermissionStatus: ReviewNotificationPermissionStatus?
}

/// The prompts in config `order`, with the notifications pre-prompt split into its two Continue variants.
private func makeTestReviewPromptRows(config: ReviewPromptConfig) -> [TestReviewPromptRow] {
    reviewPromptWalk(config: config).flatMap { promptId -> [TestReviewPromptRow] in
        guard promptId == .notificationsPrePrompt else {
            return [
                TestReviewPromptRow(
                    id: promptId.rawValue,
                    promptId: promptId,
                    notificationPermissionStatus: nil
                )
            ]
        }
        return [
            TestReviewPromptRow(
                id: "\(promptId.rawValue).system-dialog",
                promptId: promptId,
                notificationPermissionStatus: .notRequested
            ),
            TestReviewPromptRow(
                id: "\(promptId.rawValue).settings",
                promptId: promptId,
                notificationPermissionStatus: .blocked
            )
        ]
    }
}

/// The prompt's raw config settings as JSON; a prompt missing from `prompts` is `null`.
private func testReviewPromptSettingsText(settings: ReviewPromptSettings?) -> String {
    guard let settings else {
        return "null"
    }
    let conditions: [(key: String, value: Int?)] = [
        ("minTotalReviews", settings.minTotalReviews),
        ("minReviewsToday", settings.minReviewsToday),
        ("minReviewDays", settings.minReviewDays),
        ("cooldownDays", settings.cooldownDays)
    ]
    let fields: [String] = ["\"enabled\":\(settings.enabled)"] + conditions.compactMap { condition in
        condition.value.map { value in "\"\(condition.key)\":\(value)" }
    }
    return "{\(fields.joined(separator: ","))}"
}

struct TestAnimationsView: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.isLowPowerModeEnabled) private var isLowPowerModeEnabled: Bool

    @State private var isReviewReactionScreenVisible: Bool = false
    @State private var reviewReactionLottiePrewarmTask: Task<Void, Never>?
    @State private var reviewReactionLottiePrewarmId: UUID?
    @State private var reviewReactionLottieAssetStore: ReviewReactionLottieAssetStore = makePendingReviewReactionLottieAssetStore()
    @State private var preparedReviewReactions: [ReviewReactionRating: ReviewReactionEvent] = [:]
    @State private var activeReviewReactionPlayback: ReviewReactionPlayback? = nil

    var body: some View {
        ZStack {
            List {
                ForEach(ReviewReactionRating.allCases, id: \.self) { rating in
                    Section(localizedReviewReactionRatingTitle(rating: rating)) {
                        ForEach(reviewReactionVariantDistributionEntries(rating: rating)) { entry in
                            let assetStatus: ReviewReactionLottieAssetStatus = self.assetStatus(entry: entry)
                            Button {
                                self.playAnimation(entry: entry)
                            } label: {
                                HStack(spacing: 12) {
                                    Text(entry.variant.debugIdentifier)
                                        .font(.body.monospaced())
                                        .foregroundStyle(.primary)

                                    Spacer(minLength: 0)

                                    Text(
                                        testAnimationDetailText(
                                            entry: entry,
                                            assetStatus: assetStatus,
                                            isLowPowerModeEnabled: self.isLowPowerModeEnabled
                                        )
                                    )
                                        .font(.subheadline.monospacedDigit())
                                        .foregroundStyle(.secondary)
                                }
                            }
                            .disabled(self.isLowPowerModeEnabled || assetStatus != .ready)
                            .accessibilityLabel(
                                testAnimationAccessibilityLabel(
                                    entry: entry,
                                    assetStatus: assetStatus,
                                    isLowPowerModeEnabled: self.isLowPowerModeEnabled
                                )
                            )
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .accessibilityIdentifier(UITestIdentifier.testAnimationsScreen)

            ReviewReactionLayer(
                preparedReactions: self.preparedReviewReactions,
                playback: self.activeReviewReactionPlayback,
                lottieAssetStore: self.reviewReactionLottieAssetStore,
                source: .testAnimations,
                onPlaybackEnded: self.finishReviewReactionPlayback(playbackId:action:reason:)
            )
        }
        .nativeNavigationTitle(aiSettingsLocalized("settings.test.animations.title", "Animations"))
        .onAppear {
            self.isReviewReactionScreenVisible = true
            self.prewarmReviewReactionLottieAssets()
        }
        .onChange(of: self.isLowPowerModeEnabled) { _, isEnabled in
            if isEnabled {
                self.cancelReviewReactionLottiePrewarm()
                self.releaseReviewReactions(reason: "low_power_mode")
            } else {
                self.prewarmReviewReactionLottieAssets()
            }
        }
        .onChange(of: self.scenePhase) { _, phase in
            if phase == .active {
                self.prewarmReviewReactionLottieAssets()
            } else {
                self.cancelReviewReactionLottiePrewarm()
                self.releaseReviewReactions(reason: "scene_inactive")
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in
            self.cancelReviewReactionLottiePrewarm()
            self.releaseReviewReactions(reason: "memory_warning")
        }
        .onDisappear {
            self.isReviewReactionScreenVisible = false
            self.cancelReviewReactionLottiePrewarm()
            self.releaseReviewReactions(reason: "screen_disappeared")
        }
    }

    private func prewarmReviewReactionLottieAssets() {
        guard self.isReviewReactionScreenVisible, self.isLowPowerModeEnabled == false, self.scenePhase == .active else {
            return
        }
        guard self.reviewReactionLottiePrewarmTask == nil else {
            return
        }
        let pendingVariants: Set<ReviewReactionVariant> = self.reviewReactionLottieAssetStore.pendingVariants
        guard pendingVariants.isEmpty == false else {
            return
        }

        let prewarmId = UUID()
        self.reviewReactionLottiePrewarmId = prewarmId
        self.reviewReactionLottiePrewarmTask = startReviewReactionLottieAssetPrewarm(
            pendingVariants: pendingVariants,
            onLoadResult: { loadResult in
                guard self.reviewReactionLottiePrewarmId == prewarmId else { return }
                if case .failed(let failure) = loadResult,
                   self.reviewReactionLottieAssetStore.failedAssets[failure.variant] == nil {
                    FlashcardsObservability.captureReviewReactionFailure(failure: failure, source: .testAnimations)
                }
                self.reviewReactionLottieAssetStore = self.reviewReactionLottieAssetStore.recordingLoadResult(
                    loadResult: loadResult
                )
            },
            onCompletion: {
                self.finishReviewReactionLottiePrewarm(prewarmId: prewarmId)
            }
        )
    }

    private func cancelReviewReactionLottiePrewarm() {
        self.reviewReactionLottiePrewarmTask?.cancel()
        self.reviewReactionLottiePrewarmTask = nil
        self.reviewReactionLottiePrewarmId = nil
    }

    private func finishReviewReactionLottiePrewarm(prewarmId: UUID) {
        guard self.reviewReactionLottiePrewarmId == prewarmId else {
            return
        }

        self.reviewReactionLottiePrewarmTask = nil
        self.reviewReactionLottiePrewarmId = nil
    }

    private func playAnimation(entry: ReviewReactionVariantDistributionEntry) {
        guard self.isReviewReactionScreenVisible, self.isLowPowerModeEnabled == false, self.scenePhase == .active else {
            return
        }
        guard self.assetStatus(entry: entry) == .ready else {
            FlashcardsObservability.recordReviewReaction(
                action: .skip, variant: entry.variant, source: .testAnimations, reason: "asset_not_ready"
            )
            return
        }

        let reaction = ReviewReactionEvent(
            id: UUID(),
            rating: entry.rating,
            variant: entry.variant
        )
        self.dismissActiveReviewReactions(reason: "replacement")
        // This screen mounts the chosen reaction on tap and plays it once its view is on screen.
        self.preparedReviewReactions = [entry.rating: reaction]
        let playback = ReviewReactionPlayback(id: UUID(), rating: entry.rating, reaction: reaction, isStarted: false)
        self.activeReviewReactionPlayback = playback
        performOnNextDisplayRefresh {
            guard self.activeReviewReactionPlayback == playback else { return }
            self.activeReviewReactionPlayback = ReviewReactionPlayback(
                id: playback.id, rating: entry.rating, reaction: reaction, isStarted: true
            )
        }
    }

    private func dismissActiveReviewReactions(reason: String) {
        guard let playback = self.activeReviewReactionPlayback else { return }
        FlashcardsObservability.recordReviewReaction(
            action: .cancel, variant: playback.reaction?.variant, source: .testAnimations, reason: reason
        )
        self.activeReviewReactionPlayback = nil
    }

    private func releaseReviewReactions(reason: String) {
        self.dismissActiveReviewReactions(reason: reason)
        self.preparedReviewReactions = [:]
    }

    private func finishReviewReactionPlayback(
        playbackId: UUID, action: ReviewReactionLifecycleAction, reason: String
    ) {
        guard let playback = self.activeReviewReactionPlayback, playback.id == playbackId else { return }
        FlashcardsObservability.recordReviewReaction(
            action: action, variant: playback.reaction?.variant, source: .testAnimations, reason: reason
        )
        self.activeReviewReactionPlayback = nil
    }

    private func assetStatus(entry: ReviewReactionVariantDistributionEntry) -> ReviewReactionLottieAssetStatus {
        reviewReactionLottieAssetStatus(
            variant: entry.variant,
            readiness: self.reviewReactionLottieAssetStore.readiness
        )
    }
}

private func localizedReviewReactionRatingTitle(rating: ReviewReactionRating) -> String {
    switch rating {
    case .again:
        return localizedReviewRatingTitle(rating: .again)
    case .hard:
        return localizedReviewRatingTitle(rating: .hard)
    case .good:
        return localizedReviewRatingTitle(rating: .good)
    case .easy:
        return localizedReviewRatingTitle(rating: .easy)
    }
}

private func testAnimationProbabilityText(entry: ReviewReactionVariantDistributionEntry) -> String {
    let percentText: String = "\(Int(entry.probabilityPercent.rounded()))%"
    return aiSettingsLocalizedFormat(
        "settings.test.animations.probability",
        "%@ probability",
        percentText
    )
}

private func testAnimationDetailText(
    entry: ReviewReactionVariantDistributionEntry,
    assetStatus: ReviewReactionLottieAssetStatus,
    isLowPowerModeEnabled: Bool
) -> String {
    if isLowPowerModeEnabled {
        return aiSettingsLocalized(
            "settings.reviewAnimations.lowPowerMode.paused",
            "Paused by Low Power Mode"
        )
    }

    switch assetStatus {
    case .pending:
        return aiSettingsLocalized("common.loading", "Loading...")
    case .failed, .notLottie:
        return aiSettingsLocalized("common.unavailable", "Unavailable")
    case .ready:
        return testAnimationProbabilityText(entry: entry)
    }
}

private func testAnimationAccessibilityLabel(
    entry: ReviewReactionVariantDistributionEntry,
    assetStatus: ReviewReactionLottieAssetStatus,
    isLowPowerModeEnabled: Bool
) -> String {
    aiSettingsLocalizedFormat(
        "settings.test.animations.playAccessibility",
        "Play %@ animation, %@",
        entry.variant.debugIdentifier,
        testAnimationDetailText(
            entry: entry,
            assetStatus: assetStatus,
            isLowPowerModeEnabled: isLowPowerModeEnabled
        )
    )
}

#Preview("Test") {
    NavigationStack {
        TestSettingsView()
            .environment(FlashcardsStore())
    }
}

#Preview("Animations") {
    NavigationStack {
        TestAnimationsView()
    }
}
