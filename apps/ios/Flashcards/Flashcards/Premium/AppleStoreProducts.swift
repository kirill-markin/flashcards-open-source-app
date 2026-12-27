import Foundation
import StoreKit

// Older sync models don't expose the independent ownership flags.
private protocol AppleStoreAccessFlags {
    var ownsStyles: Bool? { get }
    var hasPremiumAi: Bool? { get }
}

private extension AppleStoreAccessFlags {
    var ownsStyles: Bool? { nil }
    var hasPremiumAi: Bool? { nil }
}

extension CloudEntitlement: AppleStoreAccessFlags {}

enum AppleStoreProduct: String, CaseIterable, Sendable {
    case annual = "premium_annual"
    case monthly = "premium_monthly"
    case styles = "styles_lifetime"

    var period: AnalyticsSubscriptionPeriod? {
        switch self {
        case .annual: return .annual
        case .monthly: return .monthly
        case .styles: return nil
        }
    }

    var title: String {
        switch self {
        case .annual: return PremiumCopy.annualProduct
        case .monthly: return PremiumCopy.monthlyProduct
        case .styles: return PremiumCopy.stylesTitle
        }
    }

    var type: Product.ProductType {
        switch self {
        case .annual, .monthly: return .autoRenewable
        case .styles: return .nonConsumable
        }
    }

    var analyticsKind: AnalyticsPurchaseKind {
        switch self {
        case .annual, .monthly: return .subscription
        case .styles: return .oneTime
        }
    }

    func matches(_ product: Product) -> Bool {
        guard product.id == self.rawValue, product.type == self.type,
              product.price > 0, !product.displayPrice.isEmpty,
              product.priceFormatStyle.currencyCode.wholeMatch(of: /[A-Z]{3}/) != nil else { return false }
        switch self {
        case .annual, .monthly:
            guard let subscription = product.subscription, subscription.subscriptionGroupID == "22415526" else { return false }
            let period = subscription.subscriptionPeriod
            return period.unit == (self == .annual ? .year : .month) && period.value == 1
        case .styles:
            return product.subscription == nil
        }
    }

    func isConfirmed(by entitlement: CloudEntitlement, intent: AppleBillingTransactionIntent) -> Bool {
        guard entitlement.status != .noEntitlement else { return false }
        switch self {
        case .annual, .monthly:
            guard entitlement.hasPremiumAi != false else { return false }
            if entitlement.tier == "premium" { return true }
            // A lifetime gift outranks a subscription, but passive replay cannot establish its owner.
            return intent == .explicit && entitlement.tier == "lifetime" && entitlement.status == .active
        case .styles:
            let ownsStyles = entitlement.ownsStyles
            if ownsStyles == true { return true }
            return ownsStyles != false && entitlement.tier == "styles" && entitlement.status == .active
        }
    }

    func requireAvailablePurchase(entitlement: CloudEntitlement) throws {
        // Styles and Premium share a rank, but a styles-only owner can still subscribe.
        if entitlement.hasPremiumAi == true { throw AppleSubscriptionError.premiumAlreadyAvailable }
        guard entitlement.canPurchasePremium else { throw AppleSubscriptionError.entitlementNotConfirmed }
        if self == .styles && !entitlement.isKnownFree { throw AppleSubscriptionError.stylesAlreadyAvailable }
    }
}

struct AppleStoreOffers {
    let products: [AppleStoreProduct: Product]
    let isEligibleForIntroOffer: Bool

    static func load() async throws -> AppleStoreOffers {
        let products = try await Product.products(for: AppleStoreProduct.allCases.map(\.rawValue))
        var available: [AppleStoreProduct: Product] = [:]
        for product in products {
            guard let id = AppleStoreProduct(rawValue: product.id), id.matches(product) else { continue }
            available[id] = product
        }
        // Introductory eligibility belongs to the subscription group.
        let subscription = available[.annual]?.subscription ?? available[.monthly]?.subscription
        return AppleStoreOffers(
            products: available,
            isEligibleForIntroOffer: await subscription?.isEligibleForIntroOffer == true
        )
    }
}

// A renewal can change the Premium period between StoreKit reads.
enum AppleStorePurchaseID: Hashable {
    case subscription(environment: String, originalID: UInt64)
    case styles(environment: String, id: UInt64)

    init(_ transaction: StoreKit.Transaction) {
        if transaction.productType == .autoRenewable {
            self = .subscription(environment: transaction.environment.rawValue, originalID: transaction.originalID)
        } else {
            self = .styles(environment: transaction.environment.rawValue, id: transaction.id)
        }
    }
}

struct AppleStoreTransaction {
    let product: AppleStoreProduct
    let transaction: StoreKit.Transaction
    let signedTransaction: String

    var purchaseID: AppleStorePurchaseID { AppleStorePurchaseID(self.transaction) }

    init?(_ verification: VerificationResult<StoreKit.Transaction>) throws {
        switch verification {
        case .verified(let transaction):
            guard let product = AppleStoreProduct(rawValue: transaction.productID) else { return nil }
            guard transaction.productType == product.type else { throw AppleSubscriptionError.unexpectedPurchaseResult }
            self.product = product
            self.transaction = transaction
            self.signedTransaction = verification.jwsRepresentation
        case .unverified(let transaction, let error):
            guard AppleStoreProduct(rawValue: transaction.productID) != nil else { return nil }
            throw error
        }
    }
}
