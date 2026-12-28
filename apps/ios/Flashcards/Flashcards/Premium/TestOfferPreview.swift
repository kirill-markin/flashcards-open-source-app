import SwiftUI

struct TestOfferSample {
    static let cards = 5
    static let draft = aiSettingsLocalized("settings.test.samplePrompt", "Create 5 cards about derivatives.")
    static let premiumLimit = ApplePremiumTerms.current.rawValue
    static let activeStatus = aiSettingsLocalized("settings.subscription.status.active", "Active")
    private static let format = Decimal.FormatStyle.Currency(code: "USD")
    private static let annual = Decimal(3199) / 100
    private static let monthly = Decimal(699) / 100
    static let standard = PremiumPriceText(period: .annual, displayPrice: annual.formatted(format), firstCharge: nil)
    static let monthlyPrice = PremiumPriceText(period: .monthly, displayPrice: monthly.formatted(format), firstCharge: nil)
    static let comparison = PremiumPriceComparison(annual: annual, monthly: monthly, format: format)
    static let styles = PremiumPriceText(styles: (Decimal(999) / 100).formatted(format))

    let timestamp: String
    let reset: Date
    let renewal: Date
    let trial: PremiumPriceText

    init(now: Date) {
        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = .gmt
        let calendar = Calendar.current
        guard let reset = utc.dateInterval(of: .month, for: now)?.end,
              let renewal = calendar.date(byAdding: .year, value: 1, to: now),
              let firstCharge = calendar.date(byAdding: .day, value: 7, to: now) else {
            preconditionFailure("Cannot compute offer preview dates")
        }
        self.timestamp = formatIsoTimestamp(date: now)
        self.reset = reset
        self.renewal = renewal
        self.trial = PremiumPriceText(period: .annual, displayPrice: Self.annual.formatted(Self.format), firstCharge: firstCharge)
    }
}

struct TestOfferPreview: View {
    @Environment(\.dismiss) private var dismiss
    let scenario: TestPreviewScenario
    let selection: StylePreview?
    let sample: TestOfferSample
    @State private var choice = PremiumOfferChoice()
    @State private var showsPurchaseNotice = false

    private var usedMessages: Int? {
        switch self.scenario {
        case .guestLimit: 3
        case .freeLimit: 7
        case .premiumLimit: TestOfferSample.premiumLimit
        default: nil
        }
    }

    private var offersStyles: Bool {
        self.usedMessages == nil && self.scenario != .oneLeft && self.scenario != .stylesUpgrade
    }

    private var options: PremiumPriceOptions {
        PremiumPriceOptions(
            annual: self.scenario == .noTrial ? TestOfferSample.standard : self.sample.trial,
            monthly: TestOfferSample.monthlyPrice,
            styles: self.offersStyles ? TestOfferSample.styles : nil,
            comparison: TestOfferSample.comparison
        )
    }

    private var product: AppleStoreProduct {
        self.choice.product(options: self.options, stylesFirst: self.scenario == .buyStyles)
    }

    private var leadsWithSignIn: Bool {
        self.scenario == .guestLimit && self.choice.wantsStyles == nil
    }

    var body: some View {
        NavigationStack {
            PremiumOfferPage(
                showsStyles: self.product == .styles, isAILimit: self.usedMessages != nil,
                showsContinue: true, onContinue: { self.dismiss() }
            ) {
                if let usedMessages {
                    PremiumLimitIntro(
                        draft: TestOfferSample.draft,
                        premiumLimit: self.leadsWithSignIn || self.scenario == .premiumLimit ? nil : TestOfferSample.premiumLimit
                    )
                    PremiumLimitUsage(used: usedMessages, limit: usedMessages, remaining: 0, reset: self.sample.reset)
                } else {
                    PremiumOfferIntro(
                        product: self.product, messageLimit: TestOfferSample.premiumLimit,
                        offersStyles: self.offersStyles, ownsStyles: self.scenario == .stylesUpgrade,
                        isChatResult: self.scenario == .cardsReady, selection: self.selection,
                        example: PremiumCardExample(sample: self.selection)
                    )
                }
                if self.leadsWithSignIn {
                    PremiumGuestActions(signIn: { self.dismiss() }, viewPremium: { self.choice.wantsStyles = false })
                } else if self.scenario != .premiumLimit {
                    PremiumPurchaseSection(
                        product: self.product, options: self.options,
                        isBusy: false, isPurchasing: false, checkoutBlocked: false,
                        choice: self.$choice, purchase: { self.showsPurchaseNotice = true },
                        onPriceVisibility: { _, _ in }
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
