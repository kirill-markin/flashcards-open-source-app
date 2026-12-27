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

struct PremiumPurchaseSection: View {
    let product: AppleStoreProduct
    let price: PremiumPriceText?
    let messageLimit: String?
    let offersStyles: Bool
    let hasSelection: Bool
    let hasStylesPrice: Bool
    let hasPremiumPrice: Bool
    let isBusy: Bool
    let isPurchasing: Bool
    let checkoutBlocked: Bool
    @Binding var selectedProduct: AppleStoreProduct?
    let purchase: () -> Void
    let onPriceVisibility: (Bool) -> Void

    var body: some View {
        if self.product == .premium {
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

        if let price {
            Text(price.price)
                .font(.title2.bold())
                .accessibilityIdentifier(UITestIdentifier.premiumPrice)
                .onScrollVisibilityChange(threshold: 0.5) { visible in
                    self.onPriceVisibility(visible)
                }
                .id(self.product)
            VStack(alignment: .leading, spacing: 6) {
                Text(price.terms)
                if self.product == .premium {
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
            .disabled(self.checkoutBlocked || (self.product == .premium && self.messageLimit == nil))
            .accessibilityIdentifier(UITestIdentifier.premiumPurchaseButton)
        }
        if self.offersStyles {
            if self.product == .premium, self.hasStylesPrice {
                Button(PremiumCopy.stylesOnly) { self.selectedProduct = .styles }
                    .disabled(self.isBusy)
                    .accessibilityIdentifier("premium.showStyles")
            } else if self.product == .styles, self.hasPremiumPrice {
                Button(PremiumCopy.stylesIncluded) { self.selectedProduct = .premium }
                    .disabled(self.isBusy)
                    .accessibilityIdentifier("premium.showSubscription")
            }
        }
    }
}
