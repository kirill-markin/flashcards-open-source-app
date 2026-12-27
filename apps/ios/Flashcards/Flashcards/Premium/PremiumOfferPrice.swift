import Foundation
import StoreKit

// The advertised allowance identifies the offer, independently of personal access.
enum ApplePremiumTerms: Int {
    case legacy = 1_000
    case current = 100
}

struct PremiumOfferPrice: Equatable {
    let product: AppleStoreProduct
    let amount: Decimal
    let currencyCode: String
    let text: PremiumPriceText
    let offerType: AnalyticsPurchaseOfferType?
    let messageLimit: Int?

    var micros: Int {
        NSDecimalNumber(decimal: self.amount * 1_000_000).intValue
    }

    init?(id: AppleStoreProduct, offers: AppleStoreOffers, messageLimit: Int?, now: Date) {
        guard let product = offers.products[id] else { return nil }
        self.product = id
        self.amount = product.price
        self.currencyCode = product.priceFormatStyle.currencyCode
        guard let period = id.period else {
            self.messageLimit = nil
            self.text = PremiumPriceText(styles: product.displayPrice)
            self.offerType = nil
            return
        }

        guard let terms = messageLimit.flatMap(ApplePremiumTerms.init(rawValue:)),
              terms == .current || period == .monthly else { return nil }
        self.messageLimit = terms.rawValue
        let firstCharge: Date?
        if offers.isEligibleForIntroOffer, let intro = product.subscription?.introductoryOffer {
            // StoreKit applies eligible introductory offers automatically.
            guard period == .annual || terms == .legacy,
                  intro.paymentMode == .freeTrial, intro.price == 0, intro.periodCount == 1,
                  (intro.period.unit == .week && intro.period.value == 1)
                    || (intro.period.unit == .day && intro.period.value == 7),
                  let date = Calendar.current.date(byAdding: .day, value: 7, to: now) else { return nil }
            firstCharge = date
        } else {
            firstCharge = nil
        }
        self.offerType = firstCharge == nil ? .standard : .freeTrial
        self.text = PremiumPriceText(period: period, displayPrice: product.displayPrice, firstCharge: firstCharge)
    }
}

struct PremiumOfferPrices {
    let annual: PremiumOfferPrice?
    let monthly: PremiumOfferPrice?
    let styles: PremiumOfferPrice?
    let comparison: PremiumPriceComparison?

    init(offers: AppleStoreOffers, messageLimit: Int?, now: Date) {
        self.annual = PremiumOfferPrice(id: .annual, offers: offers, messageLimit: messageLimit, now: now)
        self.monthly = PremiumOfferPrice(id: .monthly, offers: offers, messageLimit: messageLimit, now: now)
        self.styles = PremiumOfferPrice(id: .styles, offers: offers, messageLimit: messageLimit, now: now)
        if let annual, let format = offers.products[.annual]?.priceFormatStyle {
            self.comparison = PremiumPriceComparison(
                annual: annual.amount,
                monthly: self.monthly?.currencyCode == annual.currencyCode ? self.monthly?.amount : nil,
                format: format
            )
        } else {
            self.comparison = nil
        }
    }

    subscript(product: AppleStoreProduct) -> PremiumOfferPrice? {
        switch product {
        case .annual: self.annual
        case .monthly: self.monthly
        case .styles: self.styles
        }
    }

    func analyticsQuotes(for price: PremiumOfferPrice) -> AnalyticsPremiumQuotes? {
        guard price.product != .styles else { return nil }
        return AnalyticsPremiumQuotes(
            currency: price.currencyCode,
            monthlyMicros: self.monthly?.currencyCode == price.currencyCode ? self.monthly?.micros : nil,
            annualMicros: self.annual?.currencyCode == price.currencyCode ? self.annual?.micros : nil
        )
    }
}

struct PremiumPriceComparison: Equatable {
    let equivalent: String
    let savings: String?

    init(annual: Decimal, monthly: Decimal?, format: Decimal.FormatStyle.Currency) {
        self.equivalent = PremiumCopy.monthlyEquivalent((annual / 12).formatted(format))
        if let monthly, monthly * 12 > annual {
            self.savings = PremiumCopy.annualSavings((monthly * 12 - annual).formatted(format))
        } else {
            self.savings = nil
        }
    }
}

struct PremiumPriceText: Equatable {
    let price: String
    let terms: String
    let action: String

    init(styles displayPrice: String) {
        self.price = PremiumCopy.chargeToday(displayPrice: displayPrice)
        self.terms = PremiumCopy.stylesTerms
        self.action = PremiumCopy.buyStyles(displayPrice: displayPrice)
    }

    init(period: AnalyticsSubscriptionPeriod, displayPrice: String, firstCharge: Date?) {
        self.price = period == .annual
            ? PremiumCopy.annualPrice(displayPrice: displayPrice)
            : PremiumCopy.monthlyPrice(displayPrice: displayPrice)
        if let firstCharge {
            let duration = Duration.seconds(7 * 86400).formatted(.units(allowed: [.days], width: .wide))
            self.terms = period == .annual
                ? PremiumCopy.annualTrialTerms(duration: duration, displayPrice: displayPrice, firstChargeDate: firstCharge)
                : PremiumCopy.trialTerms(duration: duration, displayPrice: displayPrice, firstChargeDate: firstCharge)
            self.action = aiSettingsLocalized("premium.offer.startSevenDayTrial", "Start 7-day free trial")
        } else {
            self.terms = PremiumCopy.chargeToday(displayPrice: displayPrice)
            self.action = aiSettingsLocalizedFormat("premium.offer.subscribeWithPrice", "Subscribe — %@", displayPrice)
        }
    }
}
