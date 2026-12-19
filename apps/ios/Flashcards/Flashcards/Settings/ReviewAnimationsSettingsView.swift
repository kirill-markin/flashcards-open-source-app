import SwiftUI

struct ReviewAnimationsSettingsView: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore

    @State private var pendingIsEnabled: Bool? = nil
    @State private var guidanceMessage: String = ""

    var body: some View {
        List {
            Section {
                if self.guidanceMessage.isEmpty == false {
                    Text(self.guidanceMessage)
                        .foregroundStyle(.secondary)
                }

                Toggle(
                    aiSettingsLocalized(
                        "settings.reviewAnimations.toggle",
                        "Show animations after rating a card"
                    ),
                    isOn: Binding(
                        get: {
                            self.pendingIsEnabled ?? store.effectiveReviewReactionAnimationsEnabled
                        },
                        set: { isEnabled in
                            self.selectReviewAnimationsEnabled(isEnabled: isEnabled)
                        }
                    )
                )
                .disabled(self.pendingIsEnabled != nil || store.canPersistAccountPreferences == false)
                .accessibilityIdentifier(UITestIdentifier.reviewAnimationsSettingsToggle)
            } footer: {
                Text(
                    aiSettingsLocalized(
                        "settings.reviewAnimations.lowPowerMode.footer",
                        "Low Power Mode temporarily disables review animations without changing this setting."
                    )
                )
            }

            StylePreviewSection(setting: .reviewAnimations)
        }
        .listStyle(.insetGrouped)
        .accessibilityIdentifier(UITestIdentifier.reviewAnimationsSettingsScreen)
        .nativeNavigationTitle(aiSettingsLocalized("settings.reviewAnimations.title", "Review Animations"))
        .task {
            await self.refreshCloudAccountContext()
        }
    }

    private func selectReviewAnimationsEnabled(isEnabled: Bool) {
        guard self.pendingIsEnabled == nil else {
            return
        }
        self.pendingIsEnabled = isEnabled

        Task { @MainActor in
            defer {
                self.pendingIsEnabled = nil
            }

            do {
                try await store.updateReviewReactionAnimationsEnabled(isEnabled: isEnabled)
                self.guidanceMessage = ""
            } catch {
                self.handleReviewAnimationsFailure(error: error)
            }
        }
    }

    private func refreshCloudAccountContext() async {
        do {
            try await store.refreshCloudAccountContextIfActive()
            self.guidanceMessage = ""
        } catch {
            self.handleReviewAnimationsFailure(error: error)
        }
    }

    private func handleReviewAnimationsFailure(error: Error) {
        if isRequestCancellationError(error: error) {
            return
        }
        if isRetryableNetworkTransportFailure(error: error) {
            self.guidanceMessage = aiSettingsLocalized("settings.sync.failed.generic", "Sync failed")
            return
        }
        if let guidanceMessage = self.store.blockedCloudIdentityConflictMessage(error: error) {
            self.guidanceMessage = guidanceMessage
            return
        }

        self.store.presentTechnicalError(error)
    }
}

#Preview {
    NavigationStack {
        ReviewAnimationsSettingsView()
            .environment(FlashcardsStore())
            .environment(PremiumPresenter())
    }
}
