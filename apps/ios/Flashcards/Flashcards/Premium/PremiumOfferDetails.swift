import OSLog
import StoreKit
import SwiftUI

private let reviewCardsStringsTableName = "ReviewCards"

struct PremiumUsageReport: Decodable, Sendable {
    let usage: AIMonthlyUsage
    let usedMessages: Int
    let monthlyLimit: Int?
    let allowance: PremiumAIUsageStatusResponse
    let entitlement: CloudEntitlement
    let canContinueWithFreeAccount: Bool?
    let standaloneGuestChatCanSignIn: Bool?

    private enum CodingKeys: CodingKey {
        case usage, usedMessages, entitlement, canContinueWithFreeAccount, standaloneGuestChatCanSignIn
    }

    private enum LimitKeys: CodingKey {
        case limits, aiMonthlyMessages
    }

    init(from decoder: Decoder) throws {
        let response = try decoder.container(keyedBy: CodingKeys.self)
        let usage = try response.nestedContainer(keyedBy: CodingKeys.self, forKey: .usage)
        self.usedMessages = try usage.decode(Int.self, forKey: .usedMessages)
        self.usage = try response.decode(AIMonthlyUsage.self, forKey: .usage)
        self.allowance = try PremiumAIUsageStatusResponse(from: decoder)
        self.entitlement = try response.decode(CloudEntitlement.self, forKey: .entitlement)
        let entitlement = try response.nestedContainer(keyedBy: LimitKeys.self, forKey: .entitlement)
        if entitlement.contains(.limits) {
            let limits = try entitlement.nestedContainer(keyedBy: LimitKeys.self, forKey: .limits)
            self.monthlyLimit = try limits.decodeIfPresent(Int.self, forKey: .aiMonthlyMessages)
        } else {
            self.monthlyLimit = nil
        }
        self.canContinueWithFreeAccount = try response.decodeIfPresent(Bool.self, forKey: .canContinueWithFreeAccount)
        self.standaloneGuestChatCanSignIn = try response.decodeIfPresent(Bool.self, forKey: .standaloneGuestChatCanSignIn)
        guard self.usedMessages >= 0, self.monthlyLimit.map({ $0 >= 0 }) != false, self.usage.remainingMessages.map({ $0 >= 0 }) != false else {
            throw DecodingError.dataCorruptedError(forKey: .usage, in: response, debugDescription: "Negative AI usage count")
        }
    }

    static func offerPath(for session: CloudLinkedSession) async throws -> String {
        let path = "/me/ai-usage"
        guard session.configurationMode == .official else { return path }
        let sandboxPath = "\(path)?offerEnvironment=sandbox"
        #if DEBUG
        return ProcessInfo.processInfo.environment["NIBOMO_SANDBOX_OFFERS"] == "1" ? sandboxPath : path
        #else
        let logger = Logger(subsystem: appBundleIdentifier(), category: "apple_subscription")
        do {
            let environment = try await AppTransaction.shared.payloadValue.environment
            logger.log("event=offer_app_transaction_verified environment=\(environment.rawValue, privacy: .public)")
            if environment == .sandbox { return sandboxPath }
        } catch {
            if Task.isCancelled || isRequestCancellationError(error: error) { throw error }
            logger.warning("event=offer_app_transaction_failed error=\(String(describing: error), privacy: .public)")
            #if NIBOMO_TESTFLIGHT_SANDBOX_OFFERS
            throw error
            #endif
        }
        #if NIBOMO_TESTFLIGHT_SANDBOX_OFFERS
        throw AppleSubscriptionError.productUnavailable
        #else
        return path
        #endif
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
    @State private var sampleAccent: AccountAccentColor?
    @State private var showsBack = false
    let theme: AccountThemeSelection?
    let accentColor: AccountAccentColor
    let textColor: AccountAccentTextColor?
    let card: Card?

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
        self.card = selection == nil ? nil : (store.presentedReviewCard ?? store.cards.first(where: \.isReviewable))
    }

    init(sample: StylePreview?) {
        self.theme = sample?.theme
        self.accentColor = sample?.accentColor ?? .defaultColor
        self.textColor = sample?.accentTextColor
        self.card = nil
    }

    var body: some View {
        if theme == .automatic {
            Group {
                if let systemScheme {
                    self.preview(scheme: systemScheme)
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
            self.preview(scheme: theme?.colorScheme ?? self.colorScheme)
        }
    }

    private var presets: [AccentColorPreset] {
        var colors = accentColorPresets()
        if !colors.contains(where: { $0.color == self.accentColor }) {
            colors.append(AccentColorPreset(name: self.accentColor.hex, color: self.accentColor))
        }
        return colors
    }

    private func preview(scheme: ColorScheme) -> some View {
        let selection = self.sampleAccent ?? self.accentColor
        let accent = selection.displayed(colorScheme: scheme)
        let choice = self.textColor ?? .automatic
        let front = String(localized: "Front", table: reviewCardsStringsTableName)
        let back = String(localized: "Back", table: reviewCardsStringsTableName)
        return VStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 16) {
                HStack {
                    Text(self.showsBack ? back : front)
                    Spacer()
                    Text(aiSettingsLocalized("premium.styles.previewOnly", "Preview only"))
                }
                .font(.caption.weight(.medium))
                .foregroundStyle(.secondary)
                if let card {
                    let content = makeReviewPreviewText(text: self.showsBack ? card.backText : card.frontText)
                    MathContentText(text: content.text, textStyle: .title3, weight: .semibold, lineLimit: 3, parsedBlocks: content.mathBlocks)
                } else {
                    Text(verbatim: self.showsBack ? "Orange" : "La naranja").font(.title2.bold())
                }
                Button {
                    self.showsBack.toggle()
                } label: {
                    Text(self.showsBack ? front : String(localized: "Show answer", table: reviewCardsStringsTableName))
                        .font(.subheadline.bold())
                        .foregroundStyle(choice.resolved(on: accent).color)
                        .frame(maxWidth: .infinity, minHeight: appMinimumTouchTarget)
                        .background(accent.color, in: .rect(cornerRadius: 12))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("premium.example.flip")
                AccentTextColorWarning(accent: accent, choice: choice).font(.footnote)
            }
            .padding()
            .background(Color(uiColor: .secondarySystemGroupedBackground), in: .rect(cornerRadius: 18))
            .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(Color(uiColor: .separator), lineWidth: 0.5))
            .environment(\.colorScheme, scheme)

            let presets = self.presets
            let columns = [GridItem(.adaptive(minimum: appMinimumTouchTarget), spacing: 0)]
            LazyVGrid(columns: columns, spacing: 0) {
                ForEach(presets) { preset in
                    let selected = selection == preset.color
                    let fill = preset.color.displayed(colorScheme: scheme)
                    Button {
                        self.sampleAccent = preset.color
                    } label: {
                        Circle()
                            .fill(fill.color)
                            .frame(width: 27, height: 27)
                            .overlay {
                                if selected {
                                    Image(systemName: "checkmark")
                                        .font(.caption.bold())
                                        .foregroundStyle(fill.contrastingForegroundColor)
                                }
                            }
                            .padding(4)
                            .overlay(Circle().strokeBorder(selected ? Color.primary : .clear, lineWidth: 2))
                            .frame(width: appMinimumTouchTarget, height: appMinimumTouchTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(preset.name)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                    .accessibilityIdentifier("premium.example.accent." + preset.id)
                }
            }
            .frame(maxWidth: CGFloat(presets.count) * appMinimumTouchTarget)
        }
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
