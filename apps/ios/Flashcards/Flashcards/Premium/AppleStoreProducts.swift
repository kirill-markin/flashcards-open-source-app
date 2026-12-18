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
    case premium = "premium_monthly"
    case styles = "styles_lifetime"

    var type: Product.ProductType {
        switch self {
        case .premium: return .autoRenewable
        case .styles: return .nonConsumable
        }
    }

    var analyticsKind: AnalyticsPurchaseKind {
        switch self {
        case .premium: return .subscription
        case .styles: return .oneTime
        }
    }

    func matches(_ product: Product) -> Bool {
        guard product.id == self.rawValue, product.type == self.type,
              product.price > 0, product.displayPrice.isEmpty == false else { return false }
        switch self {
        case .premium:
            guard let period = product.subscription?.subscriptionPeriod else { return false }
            return period.unit == .month && period.value == 1
        case .styles:
            return product.subscription == nil
        }
    }

    func isConfirmed(by entitlement: CloudEntitlement, intent: AppleBillingTransactionIntent) -> Bool {
        guard entitlement.status != .noEntitlement else { return false }
        switch self {
        case .premium:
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
        switch entitlement.tier {
        case "free": return
        case "styles":
            guard self == .premium else { throw AppleSubscriptionError.stylesAlreadyAvailable }
        case "premium", "lifetime":
            throw AppleSubscriptionError.premiumAlreadyAvailable
        default:
            throw AppleSubscriptionError.entitlementNotConfirmed
        }
    }
}

struct AppleStylesOffer {
    let product: Product

    var displayPrice: String { self.product.displayPrice }
}

struct AppleStoreOffers {
    let premium: AppleSubscriptionOffer?
    let styles: AppleStylesOffer?

    static func load() async throws -> AppleStoreOffers {
        let products = try await Product.products(for: AppleStoreProduct.allCases.map(\.rawValue))
        let premium: AppleSubscriptionOffer?
        if let product = products.first(where: AppleStoreProduct.premium.matches),
           let subscription = product.subscription {
            premium = AppleSubscriptionOffer(
                product: product,
                isEligibleForIntroOffer: await subscription.isEligibleForIntroOffer
            )
        } else {
            premium = nil
        }
        let styles = products.first(where: AppleStoreProduct.styles.matches).map(AppleStylesOffer.init)
        return AppleStoreOffers(premium: premium, styles: styles)
    }
}

struct AppleStoreTransaction {
    let product: AppleStoreProduct
    let transaction: StoreKit.Transaction
    let signedTransaction: String

    func matchesCurrentPurchase(_ current: StoreKit.Transaction) -> Bool {
        guard self.transaction.productID == current.productID else { return false }
        switch self.product {
        case .premium: return self.transaction.originalID == current.originalID
        case .styles: return self.transaction.id == current.id
        }
    }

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
