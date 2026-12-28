import SwiftUI

struct PremiumOfferPage<Content: View>: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var position = ScrollPosition(edge: .top)
    let showsStyles: Bool
    let isAILimit: Bool
    let showsContinue: Bool
    let onContinue: () -> Void
    @ViewBuilder let content: Content

    private var title: String {
        if self.isAILimit { return aiSettingsLocalized("ai.title", "AI") }
        return self.showsStyles ? PremiumCopy.stylesTitle : premiumOfferTitle()
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                if self.showsContinue && self.typeSize.isAccessibilitySize {
                    self.continueButton
                }
                self.content
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: 500)
            .padding(.horizontal, 20)
            .padding(.bottom, 24)
            .frame(maxWidth: .infinity)
        }
        #if targetEnvironment(macCatalyst)
        .presentationBackground {
            Color(uiColor: .systemGroupedBackground)
                .mix(with: Color(uiColor: .secondarySystemGroupedBackground), by: 0.4)
                .overlay {
                    ContainerRelativeShape().stroke(.separator, lineWidth: 2)
                }
                .allowsHitTesting(false)
        }
        #else
        .background(Color(uiColor: .systemGroupedBackground))
        #endif
        .scrollPosition(self.$position)
        .onChange(of: self.showsStyles) { self.position.scrollTo(edge: .top) }
        .navigationTitle(self.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if self.showsContinue && !self.typeSize.isAccessibilitySize {
                ToolbarItem(placement: .topBarTrailing) {
                    self.continueButton
                }
            }
        }
        .accessibilityIdentifier(UITestIdentifier.premiumOfferSheet)
    }

    private var continueButton: some View {
        Button(self.isAILimit ? PremiumCopy.backToDraft : PremiumCopy.continueFree, action: self.onContinue)
            .font(.subheadline.weight(.medium))
            .accessibilityIdentifier(UITestIdentifier.premiumContinueFreeButton)
    }
}

struct PremiumCloseToolbar: ToolbarContent {
    let close: () -> Void

    var body: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button { self.close() } label: {
                Label(aiSettingsLocalized("common.close", "Close"), systemImage: "xmark")
                    .labelStyle(.iconOnly)
            }
            .keyboardShortcut(.cancelAction)
            .accessibilityIdentifier(UITestIdentifier.premiumCloseButton)
        }
    }
}

struct PremiumGuestActions: View {
    let signIn: () -> Void
    let viewPremium: (() -> Void)?

    var body: some View {
        PremiumPrimaryButton(title: PremiumCopy.signIn, inProgress: false, action: self.signIn)
            .accessibilityIdentifier("premium.signIn")
        if let viewPremium {
            Button(aiSettingsLocalized("premium.offer.view", "View Premium"), action: viewPremium)
                .accessibilityIdentifier("premium.viewPremium")
        }
    }
}

struct PremiumAlternatives: View {
    let isPreview: Bool

    var body: some View {
        Group {
            NavigationLink(value: PremiumNavigationDestination.ownOpenAIKey) {
                Label(PremiumCopy.ownKey, systemImage: "key")
            }
            .disabled(self.isPreview)
            .accessibilityIdentifier(UITestIdentifier.premiumOwnKeyButton)
            if let url = URL(string: "https://nibomo.com/docs/mcp-connector/") {
                Link(PremiumCopy.externalAI, destination: url)
                    .accessibilityIdentifier("premium.mcp")
            }
        }
    }
}

struct PremiumLegalLinks: View {
    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 24) { self.links }
            VStack(spacing: 12) { self.links }
        }
        .font(.footnote)
    }

    @ViewBuilder private var links: some View {
        if let privacyURL = URL(string: flashcardsPrivacyPolicyUrl) {
            Link(aiSettingsLocalized("common.privacyPolicy", "Privacy Policy"), destination: privacyURL)
                .accessibilityIdentifier(UITestIdentifier.premiumPrivacyLink)
        }
        if let eulaURL = URL(string: "https://www.apple.com/legal/internet-services/itunes/dev/stdeula/") {
            Link(aiSettingsLocalized("common.termsOfService", "Terms of Service"), destination: eulaURL)
                .accessibilityIdentifier(UITestIdentifier.premiumEULALink)
        }
    }
}

struct PremiumOfferChoice {
    var wantsStyles: Bool?
    var period: AnalyticsSubscriptionPeriod?

    func product(options: PremiumPriceOptions, stylesFirst: Bool) -> AppleStoreProduct {
        if self.wantsStyles == true { return .styles }
        if let period { return period == .annual ? .annual : .monthly }
        if self.wantsStyles == nil, options.styles != nil, stylesFirst || !options.hasSubscription { return .styles }
        return options.annual != nil ? .annual : .monthly
    }
}

struct PremiumPriceOptions {
    let annual: PremiumPriceText?
    let monthly: PremiumPriceText?
    let styles: PremiumPriceText?
    let comparison: PremiumPriceComparison?

    var hasSubscription: Bool { self.annual != nil || self.monthly != nil }

    subscript(product: AppleStoreProduct) -> PremiumPriceText? {
        switch product {
        case .annual: self.annual
        case .monthly: self.monthly
        case .styles: self.styles
        }
    }
}
