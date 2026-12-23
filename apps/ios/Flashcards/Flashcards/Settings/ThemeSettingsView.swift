import SwiftUI

func themeSettingsTitle() -> String {
    aiSettingsLocalized("settings.theme.title", "Theme")
}

struct ThemeSettingsView: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore

    @State private var pendingTheme: AccountThemeSelection? = nil
    @State private var guidanceMessage: String = ""
    @State private var isPreparingAccount: Bool = false
    @State private var accountPreparationError: String?
    @State private var accountPreparationAttempt: Int = 0

    private var isUnavailable: Bool {
        self.isPreparingAccount || self.store.canPersistAccountPreferences == false
    }

    var body: some View {
        List {
            Section {
                if self.guidanceMessage.isEmpty == false {
                    Text(self.guidanceMessage)
                        .foregroundStyle(.secondary)
                }

                ForEach(AccountThemeSelection.allCases) { theme in
                    Button {
                        self.selectTheme(theme: theme)
                    } label: {
                        HStack {
                            Text(theme.title)
                                .foregroundStyle(Color.primary)
                            if theme != .defaultSelection { PremiumCrown(size: 16) }
                            Spacer()
                            if self.pendingTheme == theme {
                                ProgressView()
                            } else if self.store.effectiveAccountThemeSelection == theme {
                                Image(systemName: "checkmark")
                                    .foregroundStyle(.tint)
                            }
                        }
                    }
                    .accessibilityAddTraits(self.store.effectiveAccountThemeSelection == theme ? [.isSelected] : [])
                    .accessibilityIdentifier(UITestIdentifier.themeOptionPrefix + theme.rawValue)
                }
            }
            .disabled(self.pendingTheme != nil || self.isUnavailable)

            if self.store.selectedAccountAccentTextColor != .automatic {
                AccentTextColorPreviewSection()
            }

            if self.isPreparingAccount {
                Section {
                    ProgressView(aiSettingsLocalized("common.loading", "Loading..."))
                }
            }
            if let accountPreparationError {
                Section {
                    Text(accountPreparationError).foregroundStyle(.red)
                    Button(aiSettingsLocalized("common.retry", "Retry")) {
                        self.accountPreparationAttempt += 1
                    }
                    .disabled(self.isPreparingAccount)
                }
            }

            StylePreviewSection(setting: .theme)
        }
        .listStyle(.insetGrouped)
        .accessibilityIdentifier(UITestIdentifier.themeSettingsScreen)
        .nativeNavigationTitle(themeSettingsTitle())
        .task(id: self.accountPreparationAttempt) {
            self.accountPreparationError = nil
            if !self.store.canPersistAccountPreferences {
                self.isPreparingAccount = true
                defer { self.isPreparingAccount = false }
                do {
                    _ = try await self.store.prepareAppleSubscriptionIdentity()
                } catch {
                    guard !Task.isCancelled, !isRequestCancellationError(error: error) else { return }
                    self.accountPreparationError = aiSettingsLocalized("settings.sync.failed.generic", "Sync failed")
                        + "\n" + error.localizedDescription
                    return
                }
            }
            await self.refreshCloudAccountContext()
        }
    }

    private func selectTheme(theme: AccountThemeSelection) {
        guard self.isUnavailable == false else { return }
        guard theme != self.store.effectiveAccountThemeSelection else { return }
        guard self.pendingTheme == nil else {
            return
        }
        self.pendingTheme = theme

        Task { @MainActor in
            defer {
                self.pendingTheme = nil
            }

            do {
                try await self.store.updateThemeSelection(theme)
                self.guidanceMessage = ""
            } catch {
                self.handleThemeFailure(error: error)
            }
        }
    }

    private func refreshCloudAccountContext() async {
        do {
            try await self.store.refreshCloudAccountContextIfActive()
            self.guidanceMessage = ""
        } catch {
            self.handleThemeFailure(error: error)
        }
    }

    private func handleThemeFailure(error: Error) {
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
        ThemeSettingsView()
            .environment(FlashcardsStore())
            .environment(PremiumPresenter())
    }
}
