import Foundation
import StoreKit

struct PremiumOfferPrice: Equatable {
    let product: AppleStoreProduct
    let price: String
    let terms: String
    let action: String
    let offerType: AnalyticsPurchaseOfferType?
    private let amount: Decimal
    private let currencyCode: String
    private let isEligibleForIntroOffer: Bool
    private let introductoryOffer: Product.SubscriptionOffer?

    init(styles: AppleStylesOffer) {
        self.product = .styles
        self.amount = styles.product.price
        self.currencyCode = styles.product.priceFormatStyle.currencyCode
        self.isEligibleForIntroOffer = false
        self.introductoryOffer = nil
        self.price = PremiumCopy.chargeToday(displayPrice: styles.displayPrice)
        self.terms = PremiumCopy.stylesTerms
        self.action = PremiumCopy.buyStyles(displayPrice: styles.displayPrice)
        self.offerType = nil
    }

    init(premium: AppleSubscriptionOffer, now: Date) throws {
        guard AppleStoreProduct.premium.matches(premium.product), let subscription = premium.product.subscription else {
            throw AppleSubscriptionError.productUnavailable
        }
        let price = premium.displayPrice
        self.product = .premium
        self.amount = premium.product.price
        self.currencyCode = premium.product.priceFormatStyle.currencyCode
        self.isEligibleForIntroOffer = premium.isEligibleForIntroOffer
        self.introductoryOffer = premium.isEligibleForIntroOffer ? subscription.introductoryOffer : nil
        self.price = PremiumCopy.monthlyPrice(displayPrice: price)
        if let intro = self.introductoryOffer {
            guard premium.includesFreeTrial else { throw AppleSubscriptionError.productUnavailable }
            let period = intro.period
            let count = period.value * intro.periodCount
            guard count > 0 else { throw AppleSubscriptionError.productUnavailable }
            var components = DateComponents()
            switch period.unit {
            case .day: components.day = count
            case .week: components.day = count * 7
            case .month: components.month = count
            case .year: components.year = count
            @unknown default: throw AppleSubscriptionError.productUnavailable
            }
            let formatter = DateComponentsFormatter()
            formatter.unitsStyle = .full
            guard let duration = formatter.string(from: components),
                  let firstCharge = Calendar.current.date(byAdding: components, to: now) else {
                throw AppleSubscriptionError.productUnavailable
            }
            self.terms = PremiumCopy.trialTerms(duration: duration, displayPrice: price, firstChargeDate: firstCharge)
            self.action = components.day == 7
                ? aiSettingsLocalized("premium.offer.startSevenDayTrial", "Start 7-day free trial")
                : aiSettingsLocalizedFormat("premium.offer.startTrial", "Start free trial: %@", duration)
            self.offerType = .freeTrial
        } else {
            self.terms = PremiumCopy.chargeToday(displayPrice: price)
            self.action = aiSettingsLocalizedFormat("premium.offer.subscribeWithPrice", "Subscribe — %@", price)
            self.offerType = .standard
        }
    }
}
