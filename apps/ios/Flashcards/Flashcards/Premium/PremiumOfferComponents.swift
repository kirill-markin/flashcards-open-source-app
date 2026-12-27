import SwiftUI

struct PremiumOfferPage<Content: View>: View {
    let navigationTitle: String
    let title: String?
    let isAILimit: Bool
    let showsContinue: Bool
    let onContinue: () -> Void
    @ViewBuilder let content: Content

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if self.showsContinue {
                    Button(self.isAILimit ? PremiumCopy.backToDraft : PremiumCopy.continueFree) {
                        self.onContinue()
                    }
                    .frame(minHeight: appMinimumTouchTarget)
                    .accessibilityIdentifier(UITestIdentifier.premiumContinueFreeButton)
                }
                if let title {
                    Text(title)
                        .font(.largeTitle.bold())
                        .accessibilityAddTraits(.isHeader)
                }
                self.content
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: 600, alignment: .leading)
            .padding(.horizontal, 20)
            .padding(.bottom, 24)
            .frame(maxWidth: .infinity)
        }
        .background(Color(uiColor: .systemGroupedBackground))
        .navigationTitle(self.navigationTitle)
        .navigationBarTitleDisplayMode(.inline)
        .accessibilityIdentifier(UITestIdentifier.premiumOfferSheet)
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
        Button {
            self.signIn()
        } label: {
            Text(PremiumCopy.signIn)
                .foregroundStyle(Color(uiColor: .systemBackground))
                .frame(maxWidth: .infinity)
        }
        .nativeProminentActionButtonStyle()
        .controlSize(.large)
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
        VStack(alignment: .leading, spacing: 16) {
            if let privacyURL = URL(string: flashcardsPrivacyPolicyUrl) {
                Link(aiSettingsLocalized("common.privacyPolicy", "Privacy Policy"), destination: privacyURL)
                    .accessibilityIdentifier(UITestIdentifier.premiumPrivacyLink)
            }
            if let eulaURL = URL(string: "https://www.apple.com/legal/internet-services/itunes/dev/stdeula/") {
                Link(aiSettingsLocalized("common.termsOfService", "Terms of Service"), destination: eulaURL)
                    .accessibilityIdentifier(UITestIdentifier.premiumEULALink)
            }
        }
        .font(.footnote)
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

struct PremiumPurchaseSection: View {
    let product: AppleStoreProduct
    let options: PremiumPriceOptions
    let messageLimit: String?
    let offersStyles: Bool
    let hasSelection: Bool
    let isBusy: Bool
    let isPurchasing: Bool
    let checkoutBlocked: Bool
    @Binding var choice: PremiumOfferChoice
    let purchase: () -> Void
    let onPriceVisibility: (AppleStoreProduct, Bool) -> Void

    var body: some View {
        if self.product != .styles {
            if let messageLimit {
                Label(messageLimit, systemImage: "message")
            }
            if self.offersStyles {
                Label(PremiumCopy.stylesIncluded, systemImage: "paintpalette")
            }
        } else {
            Label(PremiumCopy.allStyles, systemImage: "paintpalette")
            if !self.hasSelection {
                Text(styleSettingNames()).font(.subheadline)
            }
        }

        let price = self.options[self.product]
        if self.product != .styles, self.options.hasSubscription,
           price == nil || (self.options.annual != nil && self.options.monthly != nil) {
            VStack(alignment: .leading, spacing: 12) {
                if let annual = self.options.annual { self.periodButton(.annual, price: annual) }
                if let monthly = self.options.monthly { self.periodButton(.monthly, price: monthly) }
            }
        } else if let price {
            VStack(alignment: .leading, spacing: 12) {
                self.priceLabel(price, product: self.product)
                    .accessibilityIdentifier(UITestIdentifier.premiumPrice)
                if self.product == .annual { self.annualComparison }
            }
        }
        if let price {
            VStack(alignment: .leading, spacing: 6) {
                Text(price.terms)
                if self.product != .styles {
                    Text(aiSettingsLocalized("premium.apple.renewal", "Auto-renews. Manage or cancel in App Store subscriptions."))
                }
            }
            .font(.subheadline)
            Button { self.purchase() } label: {
                HStack {
                    Text(price.action).frame(maxWidth: .infinity)
                    if self.isPurchasing { ProgressView().tint(Color(uiColor: .systemBackground)) }
                }
                .foregroundStyle(Color(uiColor: .systemBackground))
            }
            .nativeProminentActionButtonStyle()
            .controlSize(.large)
            .disabled(self.checkoutBlocked || (self.product != .styles && self.messageLimit == nil))
            .accessibilityIdentifier(UITestIdentifier.premiumPurchaseButton)
        }
        if self.product != .styles, self.options.styles != nil {
            Button(PremiumCopy.stylesOnly) { self.choice.wantsStyles = true }
                .disabled(self.isBusy)
                .accessibilityIdentifier("premium.showStyles")
        } else if self.product == .styles, self.options.hasSubscription {
            Button(PremiumCopy.stylesIncluded) { self.choice.wantsStyles = false }
                .disabled(self.isBusy)
                .accessibilityIdentifier("premium.showSubscription")
        }
    }

    private func priceLabel(_ price: PremiumPriceText, product: AppleStoreProduct) -> some View {
        Text(price.price)
            .font(.title2.bold())
            .onScrollVisibilityChange(threshold: 0.5) { self.onPriceVisibility(product, $0) }
            .onDisappear { self.onPriceVisibility(product, false) }
            .id(product)
    }

    private func periodButton(_ period: AnalyticsSubscriptionPeriod, price: PremiumPriceText) -> some View {
        let selected = self.product.period == period
        return Button {
            self.choice.wantsStyles = false
            self.choice.period = period
        } label: {
            HStack(alignment: .firstTextBaseline) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                VStack(alignment: .leading, spacing: 4) {
                    self.priceLabel(price, product: period == .annual ? .annual : .monthly)
                    if period == .annual { self.annualComparison }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
        }
        .buttonStyle(.bordered)
        .disabled(self.isBusy)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("premium.period." + period.rawValue)
    }

    @ViewBuilder
    private var annualComparison: some View {
        if let comparison = self.options.comparison {
            Text(comparison.equivalent).font(.subheadline)
            if let savings = comparison.savings { Text(savings).font(.subheadline) }
        }
    }
}
