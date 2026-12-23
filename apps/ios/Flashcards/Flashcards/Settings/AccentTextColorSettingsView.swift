import SwiftUI

func accentTextColorSettingsTitle() -> String {
    aiSettingsLocalized("settings.accentTextColor.title", "Text on accent color")
}

extension AccountAccentTextColor {
    var title: String {
        switch self {
        case .automatic: aiSettingsLocalized("settings.accentTextColor.automatic", "Automatic")
        case .black: aiSettingsLocalized("settings.accentTextColor.black", "Black")
        case .white: aiSettingsLocalized("settings.accentTextColor.white", "White")
        }
    }
}

struct AccentTextColorSample: View {
    let accent: AccountAccentColor
    let choice: AccountAccentTextColor

    var body: some View {
        Label(String(localized: "Show answer", table: "ReviewCards"), systemImage: "eye")
            .fontWeight(.semibold)
            .labelStyle(.titleAndIcon)
            .foregroundStyle(self.choice.resolved(on: self.accent).color)
            .padding(.horizontal)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity)
            .background(self.accent.color, in: Capsule())
    }
}

struct AccentTextColorWarning: View {
    let accent: AccountAccentColor
    let choice: AccountAccentTextColor

    var body: some View {
        if self.choice.resolved(on: self.accent).contrastRatio < 4.5 {
            Label(
                aiSettingsLocalized("settings.accentTextColor.warning", "Low contrast. This text may be hard to read."),
                systemImage: "exclamationmark.triangle"
            )
        }
    }
}

struct AccentTextColorPreviewSection: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let accent = self.store.displayedAccountAccentColor(colorScheme: self.colorScheme)
        let selection = self.store.selectedAccountAccentTextColor
        Section {
            AccentTextColorSample(accent: accent, choice: selection)
                .accessibilityIdentifier(UITestIdentifier.accentTextColorPreview)
        } footer: {
            AccentTextColorWarning(accent: accent, choice: selection)
                .accessibilityIdentifier(UITestIdentifier.accentTextColorWarning)
        }
    }
}

struct AccentTextColorSettingsView: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @State private var isPreparingAccount = false
    @State private var accountError: String?
    @State private var accountAttempt = 0

    var body: some View {
        let selection = self.store.selectedAccountAccentTextColor
        List {
            Section {
                ForEach(AccountAccentTextColor.allCases, id: \.self) { choice in
                    Button {
                        do {
                            try self.store.selectAccentTextColor(choice)
                        } catch {
                            self.store.presentAccentTextColorError(error)
                        }
                    } label: {
                        HStack {
                            Text(choice.title).foregroundStyle(Color.primary)
                            if choice != .automatic { PremiumCrown(size: 16) }
                            Spacer()
                            if self.store.pendingAccentTextColor?.color == choice {
                                ProgressView()
                            } else if selection == choice {
                                Image(systemName: "checkmark").foregroundStyle(.tint)
                            }
                        }
                    }
                    .accessibilityAddTraits(selection == choice ? [.isSelected] : [])
                    .accessibilityIdentifier(UITestIdentifier.accentTextColorOptionPrefix + choice.rawValue)
                }
            }
            .disabled(self.isPreparingAccount || !self.store.canPersistAccountPreferences)

            AccentTextColorPreviewSection()

            if self.isPreparingAccount {
                ProgressView(aiSettingsLocalized("common.loading", "Loading..."))
            }
            if let accountError {
                Section {
                    Text(accountError).foregroundStyle(.red)
                    Button(aiSettingsLocalized("common.retry", "Retry")) {
                        self.accountAttempt += 1
                    }
                }
            }
            StylePreviewSection(setting: .accentTextColor)
        }
        .listStyle(.insetGrouped)
        .nativeNavigationTitle(accentTextColorSettingsTitle())
        .accessibilityIdentifier(UITestIdentifier.accentTextColorSettingsScreen)
        .task(id: self.accountAttempt) {
            self.accountError = nil
            do {
                if !self.store.canPersistAccountPreferences {
                    self.isPreparingAccount = true
                    defer { self.isPreparingAccount = false }
                    _ = try await self.store.prepareAppleSubscriptionIdentity()
                }
                try await self.store.refreshCloudAccountContextIfActive()
            } catch {
                guard !Task.isCancelled, !isRequestCancellationError(error: error) else { return }
                self.accountError = self.store.blockedCloudIdentityConflictMessage(error: error)
                    ?? aiSettingsLocalized("settings.sync.failed.generic", "Sync failed") + "\n" + error.localizedDescription
            }
        }
        .onChange(of: self.store.accountPreferencesIdentityKey) {
            self.accountError = nil
        }
    }
}
