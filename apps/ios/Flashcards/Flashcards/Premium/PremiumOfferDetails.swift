import OSLog
import StoreKit
import SwiftUI

private let reviewCardsStringsTableName = "ReviewCards"

struct PremiumUsageReport: Decodable, Sendable {
    let usage: AIMonthlyUsage
    let usedMessages: Int
    let allowance: PremiumAIUsageStatusResponse
    let entitlement: CloudEntitlement
    let canContinueWithFreeAccount: Bool?
    let standaloneGuestChatCanSignIn: Bool?

    private enum CodingKeys: CodingKey {
        case usage, usedMessages, entitlement, canContinueWithFreeAccount, standaloneGuestChatCanSignIn
    }

    init(from decoder: Decoder) throws {
        let response = try decoder.container(keyedBy: CodingKeys.self)
        let usage = try response.nestedContainer(keyedBy: CodingKeys.self, forKey: .usage)
        self.usedMessages = try usage.decode(Int.self, forKey: .usedMessages)
        self.usage = try response.decode(AIMonthlyUsage.self, forKey: .usage)
        self.allowance = try PremiumAIUsageStatusResponse(from: decoder)
        self.entitlement = try response.decode(CloudEntitlement.self, forKey: .entitlement)
        self.canContinueWithFreeAccount = try response.decodeIfPresent(Bool.self, forKey: .canContinueWithFreeAccount)
        self.standaloneGuestChatCanSignIn = try response.decodeIfPresent(Bool.self, forKey: .standaloneGuestChatCanSignIn)
        guard self.usedMessages >= 0, self.usage.remainingMessages.map({ $0 >= 0 }) != false else {
            throw DecodingError.dataCorruptedError(forKey: .usage, in: response, debugDescription: "Negative AI usage count")
        }
    }

    static func offerPath(for session: CloudLinkedSession) async throws -> String {
        let path = "/me/ai-usage"
        #if DEBUG || NIBOMO_TESTFLIGHT_SANDBOX_OFFERS
        guard session.configurationMode == .official else { return path }
        #if DEBUG
        guard ProcessInfo.processInfo.environment["NIBOMO_SANDBOX_OFFERS"] == "1" else { return path }
        #else
        let environment = try await AppTransaction.shared.payloadValue.environment
        Logger(subsystem: appBundleIdentifier(), category: "apple_subscription").log(
            "event=offer_app_transaction_verified environment=\(environment.rawValue, privacy: .public)"
        )
        guard environment == .sandbox else { throw AppleSubscriptionError.productUnavailable }
        #endif
        return "\(path)?offerEnvironment=sandbox"
        #else
        return path
        #endif
    }

    @MainActor
    static func load(store: FlashcardsStore, identity: AppleSubscriptionIdentity) async throws -> Self {
        try await store.withAppleSubscriptionSession(identity: identity) { session in
            try await CloudSyncTransport(session: .shared).request(
                apiBaseUrl: session.apiBaseUrl, authorizationHeader: session.authorizationHeaderValue,
                path: Self.offerPath(for: session), method: "GET", body: Optional<String>.none
            )
        }
    }
}

struct PremiumMessageUsage: View {
    let remaining: Int?
    let monthEndsAt: Date

    var body: some View {
        if let remaining {
            LabeledContent(PremiumCopy.messagesRemaining, value: remaining.formatted())
            Text(PremiumCopy.resetDate(self.monthEndsAt))
                .font(.footnote)
                .foregroundStyle(.secondary)
        } else {
            Text(aiSettingsLocalized("premium.offer.unlimitedAI", "AI messages with no monthly cap"))
        }
    }
}

// The scene's appearance precedes the app's window override, even after a preview expires.
private struct PremiumSystemAppearance: UIViewRepresentable {
    let onChange: (ColorScheme) -> Void

    func makeUIView(context: Context) -> AppearanceView {
        let view = AppearanceView()
        view.onChange = self.onChange
        return view
    }

    func updateUIView(_ view: AppearanceView, context: Context) {
        view.onChange = self.onChange
    }

    final class AppearanceView: UIView {
        var onChange: ((ColorScheme) -> Void)?
        private weak var scene: UIWindowScene?
        private var registration: (any UITraitChangeRegistration)?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if let registration { self.scene?.unregisterForTraitChanges(registration) }
            self.scene = self.window?.windowScene
            self.registration = self.scene?.registerForTraitChanges([UITraitUserInterfaceStyle.self]) {
                [weak self] (_: UIWindowScene, _: UITraitCollection) in self?.reportAppearance()
            }
            self.reportAppearance()
        }

        private func reportAppearance() {
            DispatchQueue.main.async { [weak self] in
                guard let self, let scene = self.scene,
                      let scheme = ColorScheme(scene.traitCollection.userInterfaceStyle) else { return }
                self.onChange?(scheme)
            }
        }
    }
}

struct PremiumCardExample: View {
    @Environment(\.colorScheme) private var colorScheme
    @State private var systemScheme: ColorScheme?
    let theme: AccountThemeSelection?
    let accentColor: AccountAccentColor
    let textColor: AccountAccentTextColor?
    let frontText: String?

    init(selection: StylePreview?, store: FlashcardsStore) {
        self.theme = selection.map { selection in
            selection.theme ?? AccountThemeSelection(
                theme: store.accountPreferences.theme,
                followSystemAppearance: store.accountPreferences.followSystemAppearance
            )
        }
        self.accentColor = selection.map { $0.accentColor ?? store.accountPreferences.accentColor }
            ?? store.selectedAccountAccentColor
        self.textColor = selection.map { $0.accentTextColor ?? store.accountPreferences.accentTextColor }
        self.frontText = selection == nil ? nil : (store.presentedReviewCard ?? store.cards.first(where: \.isReviewable))?.frontText
    }

    init(sample: StylePreview?) {
        self.theme = sample?.theme
        self.accentColor = sample?.accentColor ?? .defaultColor
        self.textColor = sample?.accentTextColor
        self.frontText = nil
    }

    var body: some View {
        if theme == .automatic {
            Group {
                if let systemScheme {
                    self.card(scheme: systemScheme)
                } else {
                    ProgressView()
                }
            }
            .background {
                PremiumSystemAppearance { self.systemScheme = $0 }
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        } else {
            self.card(scheme: theme?.colorScheme ?? self.colorScheme)
        }
    }

    private func card(scheme: ColorScheme) -> some View {
        let accent = self.accentColor.displayed(colorScheme: scheme)
        return VStack(alignment: .leading, spacing: 8) {
            if let frontText {
                let front = makeReviewPreviewText(text: frontText)
                MathContentText(text: front.text, textStyle: .headline, weight: .semibold, lineLimit: 3, parsedBlocks: front.mathBlocks)
            } else {
                LabeledContent(String(localized: "Front", table: reviewCardsStringsTableName)) {
                    Text(verbatim: "f(x) = x²   f′(x) = ?")
                }
                Divider()
                LabeledContent(String(localized: "Back", table: reviewCardsStringsTableName)) {
                    Text(verbatim: "2x")
                }
            }
            if let textColor, textColor != .automatic {
                AccentTextColorSample(accent: accent, choice: textColor)
                AccentTextColorWarning(accent: accent, choice: textColor)
                    .font(.footnote)
            }
        }
        .padding()
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16))
        .overlay(alignment: .leading) {
            Capsule().fill(accent.color).frame(width: 5).padding(.vertical, 12)
        }
        .environment(\.colorScheme, scheme)
        .accessibilityElement(children: .combine)
    }
}

@MainActor
func styleSettingNames() -> String {
    var names = [
        themeSettingsTitle(), accentColorSettingsTitle(), accentTextColorSettingsTitle(),
        aiSettingsLocalized("settings.reviewAnimations.title", "Review Animations"),
        aiSettingsLocalized("settings.aiChatSuggestions.title", "AI Chat Suggestions")
    ]
    if UIApplication.shared.supportsAlternateIcons { names.append(appIconSettingsTitle()) }
    return names.formatted(.list(type: .and))
}

struct PremiumStyleChoices: View {
    let selection: StylePreview

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let theme = self.selection.theme {
                LabeledContent(themeSettingsTitle(), value: theme.title)
            }
            if let accent = self.selection.accentColor {
                LabeledContent(accentColorSettingsTitle(), value: accent.hex)
            }
            if let textColor = self.selection.accentTextColor {
                LabeledContent(accentTextColorSettingsTitle(), value: textColor.title)
            }
            if let enabled = self.selection.reviewReactionAnimationsEnabled {
                LabeledContent(aiSettingsLocalized("settings.reviewAnimations.title", "Review Animations"), value: self.toggleText(enabled))
            }
            if let enabled = self.selection.aiChatComposerSuggestionsEnabled {
                LabeledContent(aiSettingsLocalized("settings.aiChatSuggestions.title", "AI Chat Suggestions"), value: self.toggleText(enabled))
            }
            if let icon = self.selection.appIcon {
                LabeledContent(appIconSettingsTitle()) {
                    Image(icon.previewImageName).resizable().frame(width: 32, height: 32).accessibilityHidden(true)
                    Text(icon.title)
                }
            }
        }
        .font(.subheadline)
    }

    private func toggleText(_ enabled: Bool) -> String {
        enabled ? aiSettingsLocalized("common.on", "On") : aiSettingsLocalized("common.off", "Off")
    }
}

struct MergedStyleChoices: View {
    private struct Request: Equatable {
        let ownerKey: String
        let captures: [StylePreviewPurchase]
        let attempt: Int
    }

    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @State private var loaded: (request: Request, revision: String?)?
    @State private var errorMessage: String?
    @State private var attempt = 0

    var body: some View {
        if self.store.stylePreviewPurchaseCaptures.count > 1, self.store.cloudEntitlement?.hasStyleAccess == true,
           let key = self.store.stylePreviewStorageKey {
            let request = Request(ownerKey: key, captures: self.store.stylePreviewPurchaseCaptures, attempt: self.attempt)
            Section(PremiumCopy.styleSelection) {
                if let errorMessage {
                    Text(errorMessage).foregroundStyle(.red)
                    Button(aiSettingsLocalized("common.retry", "Retry")) { self.attempt += 1 }
                } else if let loaded, loaded.request == request, self.store.stylePreviewState.pulledAccessKey == key {
                    let choices = self.store.stylePreviewState.mergedChoices(suggestionsRevision: loaded.revision)
                    ForEach(choices, id: \.id) { purchase in
                        VStack(alignment: .leading, spacing: 12) {
                            if let selection = purchase.selection {
                                PremiumStyleChoices(selection: selection)
                            } else {
                                Text(String(localized: "Current", table: reviewCardsStringsTableName))
                            }
                            Button(PremiumCopy.keepPrevious) {
                                do {
                                    try self.store.selectMergedStylePreviewPurchase(
                                        purchase, ownerKey: key, suggestionsRevision: loaded.revision
                                    )
                                } catch {
                                    self.errorMessage = error.localizedDescription
                                }
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                } else {
                    ProgressView(aiSettingsLocalized("common.loading", "Loading..."))
                }
            }
            .task(id: request) {
                self.errorMessage = nil
                self.loaded = nil
                do {
                    let identity = try self.store.appleBillingIdentity()
                    guard identity.stylePreviewOwnerKey == key else { throw AppleSubscriptionError.identityChanged }
                    if self.store.stylePreviewState.pulledAccessKey != key {
                        try await self.store.refreshAppleSubscriptionEntitlement(identity: identity)
                    }
                    guard self.store.stylePreviewPurchaseCaptures == request.captures else { return }
                    let revision = self.store.stylePreviewState.hasConflictingSuggestionsRevisions
                        ? try await self.store.checkoutSuggestionsRevision(identity: identity) : nil
                    try self.store.requireAppleSubscriptionIdentity(identity)
                    self.loaded = (request, revision)
                } catch {
                    if !Task.isCancelled { self.errorMessage = error.localizedDescription }
                }
            }
        }
    }
}
