import SwiftUI

struct TestOfferSample {
    static let cards = 5
    static let premiumLimit = 1_000
    static let activeStatus = aiSettingsLocalized("settings.subscription.status.active", "Active")
    private static let monthly = Decimal(699).formatted(.currency(code: "USD").scale(0.01))
    static let standard = PremiumPriceText(monthly: monthly)
    static let styles = PremiumPriceText(styles: Decimal(999).formatted(.currency(code: "USD").scale(0.01)))

    let timestamp: String
    let reset: Date
    let renewal: Date
    let trial: PremiumPriceText

    init(now: Date) {
        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = .gmt
        let calendar = Calendar.current
        guard let reset = utc.dateInterval(of: .month, for: now)?.end,
              let renewal = calendar.date(byAdding: .month, value: 1, to: now),
              let firstCharge = calendar.date(byAdding: .day, value: 7, to: now) else {
            preconditionFailure("Cannot compute offer preview dates")
        }
        self.timestamp = formatIsoTimestamp(date: now)
        self.reset = reset
        self.renewal = renewal
        self.trial = PremiumPriceText(
            monthly: Self.monthly,
            duration: Duration.seconds(7 * 86400).formatted(.units(allowed: [.days], width: .wide)),
            firstCharge: firstCharge, days: 7
        )
    }
}

struct TestOfferPreview: View {
    @Environment(\.dismiss) private var dismiss
    let scenario: TestPreviewScenario
    let selection: StylePreview?
    let sample: TestOfferSample
    @State private var selectedProduct: AppleStoreProduct?
    @State private var showsPurchaseNotice = false

    private var usedMessages: Int? {
        switch self.scenario {
        case .guestLimit: 3
        case .freeLimit: 7
        case .premiumLimit: TestOfferSample.premiumLimit
        default: nil
        }
    }

    private var product: AppleStoreProduct {
        self.selectedProduct ?? (self.scenario == .buyStyles ? .styles : .premium)
    }

    private var title: String {
        if self.usedMessages != nil { return PremiumCopy.resumeChat }
        if self.selection != nil { return PremiumCopy.keepStyles }
        if self.product == .styles { return PremiumCopy.stylesTitle }
        switch self.scenario {
        case .stylesUpgrade: return PremiumCopy.moreAI
        case .cardsReady: return PremiumCopy.lectureTitle
        default: return PremiumCopy.notesTitle
        }
    }

    private var price: PremiumPriceText {
        if self.product == .styles { return TestOfferSample.styles }
        return self.scenario == .noTrial ? TestOfferSample.standard : self.sample.trial
    }

    var body: some View {
        NavigationStack {
            PremiumOfferPage(
                navigationTitle: self.usedMessages == nil ? premiumOfferTitle() : premiumAILimitTitle(),
                title: self.title, isAILimit: self.usedMessages != nil,
                showsContinue: true, onContinue: { self.dismiss() }
            ) {
                if let usedMessages {
                    LabeledContent(PremiumCopy.messagesUsed, value: usedMessages.formatted())
                        .accessibilityIdentifier(UITestIdentifier.premiumLimitMessage)
                    PremiumMessageUsage(remaining: 0, monthEndsAt: self.sample.reset)
                } else {
                    PremiumCardExample(sample: self.selection)
                    if let selection {
                        Text(PremiumCopy.styleSelection).font(.headline)
                        PremiumStyleChoices(selection: selection)
                    }
                    if self.scenario == .stylesUpgrade {
                        Label(PremiumCopy.stylesPurchased, systemImage: "checkmark.circle")
                    }
                }
                if self.scenario == .guestLimit && self.selectedProduct == nil {
                    PremiumGuestActions(signIn: { self.dismiss() }, viewPremium: { self.selectedProduct = .premium })
                } else if self.scenario != .premiumLimit {
                    PremiumPurchaseSection(
                        product: self.product, price: self.price, messageLimit: PremiumCopy.messageLimit(TestOfferSample.premiumLimit),
                        offersStyles: self.usedMessages == nil && self.scenario != .oneLeft && self.scenario != .stylesUpgrade,
                        hasSelection: self.selection != nil, hasStylesPrice: true, hasPremiumPrice: true,
                        isBusy: false, isPurchasing: false, checkoutBlocked: false,
                        selectedProduct: self.$selectedProduct, purchase: { self.showsPurchaseNotice = true },
                        onPriceVisibility: { _ in }
                    )
                }
                if self.usedMessages != nil {
                    PremiumAlternatives(isPreview: true).disabled(true)
                }
                Divider()
                AppleSubscriptionButtons(isRestoreDisabled: true, restore: {}, manage: {}).disabled(true)
                PremiumLegalLinks().disabled(true)
            }
            .toolbar { PremiumCloseToolbar { self.dismiss() } }
        }
        .tint(Color.primary)
        .macModalSheetNavigation()
        .alert(aiSettingsLocalized("settings.test.title", "Test"), isPresented: self.$showsPurchaseNotice) {
            Button(aiSettingsLocalized("common.ok", "OK"), role: .cancel) {}
        } message: {
            Text(aiSettingsLocalized("premium.offer.previewPurchaseMessage", "This is a test preview. No purchase will be made."))
        }
    }
}
