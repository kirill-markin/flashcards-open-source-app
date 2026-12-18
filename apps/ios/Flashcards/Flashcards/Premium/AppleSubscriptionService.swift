import Foundation
import Observation
import OSLog
import StoreKit
import UIKit

private let appleSubscriptionLogger: Logger = Logger(
    subsystem: appBundleIdentifier(),
    category: "apple_subscription"
)

enum AppleSubscriptionError: LocalizedError {
    case accountUnavailable
    case identityChanged
    case productUnavailable
    case attachmentNotConfirmed
    case entitlementNotConfirmed
    case premiumAlreadyAvailable
    case stylesAlreadyAvailable
    case unexpectedPurchaseResult
    case subscriptionManagementOpenFailed

    var errorDescription: String? {
        switch self {
        case .accountUnavailable:
            return "An authenticated guest or linked account is required for Apple subscriptions."
        case .identityChanged:
            return "The account changed during the Apple subscription operation. Retry from the current account."
        case .productUnavailable:
            return PremiumCopy.subscriptionUnavailable
        case .attachmentNotConfirmed:
            return "The server did not confirm processing of the Apple transaction."
        case .entitlementNotConfirmed:
            return aiSettingsLocalized("premium.apple.pending", "Waiting for Apple or account confirmation. Restore purchases to retry.")
        case .premiumAlreadyAvailable:
            return "Your account already has Premium access. No purchase is needed."
        case .stylesAlreadyAvailable:
            return PremiumCopy.stylesPurchased
        case .unexpectedPurchaseResult:
            return "The App Store returned an unsupported purchase result."
        case .subscriptionManagementOpenFailed:
            return "Apple's subscription management page could not be opened. Open https://apps.apple.com/account/subscriptions to manage your subscription."
        }
    }
}

struct AppleSubscriptionOffer {
    let product: Product
    let isEligibleForIntroOffer: Bool

    var displayPrice: String { self.product.displayPrice }

    var includesFreeTrial: Bool {
        self.isEligibleForIntroOffer && self.product.subscription?.introductoryOffer?.paymentMode == .freeTrial
    }
}

enum AppleSubscriptionPurchaseResult {
    case attached
    case pending
    case cancelled
}

struct AppleSubscriptionRestoreResult {
    let confirmed: Set<AppleStoreProduct>
    let unconfirmed: Set<AppleStoreProduct>
}

private enum AppleStorePurchase {
    case verified(AppleStoreTransaction)
    case pending
    case cancelled

    var analyticsOutcome: AnalyticsPurchaseOutcome {
        switch self {
        case .verified:
            return .completed
        case .pending:
            return .pending
        case .cancelled:
            return .cancelled
        }
    }
}

private func analyticsPurchaseErrorCode(error: any Error) -> AnalyticsPurchaseErrorCode {
    switch error {
    case let storeKitError as StoreKitError:
        switch storeKitError {
        case .unknown:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "unknown")
        case .userCancelled:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "userCancelled")
        case .networkError(let urlError):
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "networkError.\(urlError.code.rawValue)")
        case .systemError(let systemError):
            let nsError = systemError as NSError
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "systemError.\(nsError.domain).\(nsError.code)")
        case .notAvailableInStorefront:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "notAvailableInStorefront")
        case .notEntitled:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "notEntitled")
        case .unsupported:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "unsupported")
        case .invalidPresentationContext:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "invalidPresentationContext")
        @unknown default:
            return nsErrorPurchaseErrorCode(error: storeKitError)
        }
    case let purchaseError as Product.PurchaseError:
        switch purchaseError {
        case .invalidQuantity:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "invalidQuantity")
        case .productUnavailable:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "productUnavailable")
        case .purchaseNotAllowed:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "purchaseNotAllowed")
        case .ineligibleForOffer:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "ineligibleForOffer")
        case .invalidOfferIdentifier:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "invalidOfferIdentifier")
        case .invalidOfferPrice:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "invalidOfferPrice")
        case .invalidOfferSignature:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "invalidOfferSignature")
        case .missingOfferParameters:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "missingOfferParameters")
        case .paymentMethodBindingConfigurationRequired:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "paymentMethodBindingConfigurationRequired")
        case .multiSeatPurchaseDisabled:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "multiSeatPurchaseDisabled")
        case .seatReductionNotAllowed:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "seatReductionNotAllowed")
        @unknown default:
            return nsErrorPurchaseErrorCode(error: purchaseError)
        }
    case let verificationError as VerificationResult<StoreKit.Transaction>.VerificationError:
        switch verificationError {
        case .revokedCertificate:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "revokedCertificate")
        case .invalidCertificateChain:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "invalidCertificateChain")
        case .invalidDeviceVerification:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "invalidDeviceVerification")
        case .invalidEncoding:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "invalidEncoding")
        case .invalidSignature:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "invalidSignature")
        case .missingRequiredProperties:
            return AnalyticsPurchaseErrorCode(source: .storekit, code: "missingRequiredProperties")
        @unknown default:
            return nsErrorPurchaseErrorCode(error: verificationError)
        }
    case let subscriptionError as AppleSubscriptionError:
        switch subscriptionError {
        case .accountUnavailable:
            return AnalyticsPurchaseErrorCode(source: .app, code: "accountUnavailable")
        case .identityChanged:
            return AnalyticsPurchaseErrorCode(source: .app, code: "identityChanged")
        case .productUnavailable:
            return AnalyticsPurchaseErrorCode(source: .app, code: "productUnavailable")
        case .attachmentNotConfirmed:
            return AnalyticsPurchaseErrorCode(source: .app, code: "attachmentNotConfirmed")
        case .entitlementNotConfirmed:
            return AnalyticsPurchaseErrorCode(source: .app, code: "entitlementNotConfirmed")
        case .premiumAlreadyAvailable:
            return AnalyticsPurchaseErrorCode(source: .app, code: "premiumAlreadyAvailable")
        case .stylesAlreadyAvailable:
            return AnalyticsPurchaseErrorCode(source: .app, code: "stylesAlreadyAvailable")
        case .unexpectedPurchaseResult:
            return AnalyticsPurchaseErrorCode(source: .app, code: "unexpectedPurchaseResult")
        case .subscriptionManagementOpenFailed:
            return AnalyticsPurchaseErrorCode(source: .app, code: "subscriptionManagementOpenFailed")
        }
    default:
        return nsErrorPurchaseErrorCode(error: error)
    }
}

private func nsErrorPurchaseErrorCode(error: any Error) -> AnalyticsPurchaseErrorCode {
    let nsError = error as NSError
    return AnalyticsPurchaseErrorCode(source: .nserror, code: "\(nsError.domain).\(nsError.code)")
}

private struct CachedPremiumAIAllowance {
    let identity: AppleSubscriptionIdentity
    let allowance: PremiumAIUsageStatusResponse
}

private enum AppleReconciliationTrigger {
    case foreground
    case manual
}

private struct AppleStoreTransactions {
    private(set) var purchases: [AppleStoreTransaction] = []
    private(set) var verificationError: (any Error)?

    mutating func collect(_ verification: VerificationResult<StoreKit.Transaction>) {
        do {
            guard let purchase = try AppleStoreTransaction(verification),
                  !self.purchases.contains(where: { $0.transaction.id == purchase.transaction.id }) else { return }
            self.purchases.append(purchase)
        } catch {
            // A bad receipt must not prevent delivery of another verified product.
            self.verificationError = self.verificationError ?? error
        }
    }
}

@MainActor
@Observable
final class AppleSubscriptionService {
    private let store: FlashcardsStore
    private let transport: CloudSyncTransport
    @ObservationIgnored private var processing: [UInt64: (id: UUID, identity: AppleSubscriptionIdentity, intent: AppleBillingTransactionIntent, task: Task<Void, Error>)] = [:]

    @ObservationIgnored private var runtimeIdentity: AppleSubscriptionIdentity?
    @ObservationIgnored private var isRuntimeActive: Bool = false
    @ObservationIgnored private var updatesTask: Task<Void, Never>?
    @ObservationIgnored private var reconciliationTask: Task<Void, Never>?
    @ObservationIgnored private var pendingEntitlementRefresh: (id: UUID, identity: AppleSubscriptionIdentity)?
    @ObservationIgnored private var paywallPrefetchIdentity: AppleSubscriptionIdentity?

    private(set) var confirmationRevision: Int = 0
    private(set) var lastReconciledProducts: Set<AppleStoreProduct> = []
    var runtimeErrorMessage: String?
    private var detailsIdentity: AppleSubscriptionIdentity?
    private var verifiedPurchases: [StoreKit.Transaction] = []
    private(set) var offers: AppleStoreOffers?
    var offer: AppleSubscriptionOffer? { self.offers?.premium }
    private var cachedPremiumAIAllowance: CachedPremiumAIAllowance?

    var currentStorePurchases: [StoreKit.Transaction] {
        self.detailsIdentity == (try? self.store.appleSubscriptionIdentity()) ? self.verifiedPurchases : []
    }

    // Account deletion warns about recurring charges only.
    var currentPurchases: [StoreKit.Transaction] {
        self.currentStorePurchases.filter { $0.productType == .autoRenewable }
    }

    init(store: FlashcardsStore, session: URLSession) {
        self.store = store
        self.transport = CloudSyncTransport(session: session)
    }

    func updateRuntime(identity: AppleSubscriptionIdentity?, isActive: Bool) {
        let identity = identity?.configurationMode == .official ? identity : nil
        guard self.runtimeIdentity != identity || self.isRuntimeActive != isActive else { return }
        if self.runtimeIdentity != identity {
            let previousUpdates = self.updatesTask
            previousUpdates?.cancel()
            self.runtimeIdentity = identity
            self.runtimeErrorMessage = nil
            self.lastReconciledProducts = []
            self.updatesTask = Task { @MainActor in
                await previousUpdates?.value
                guard let identity else { return }
                do {
                    try self.store.requireAppleSubscriptionIdentity(identity)
                    try await self.consumeTransactionUpdates { error in
                        self.publishRuntimeError(error, identity: identity)
                    }
                } catch {
                    self.publishRuntimeError(error, identity: identity)
                }
            }
        }
        self.isRuntimeActive = isActive
        self.reconciliationTask?.cancel()
        guard isActive, let identity else { return }
        self.reconciliationTask = Task { @MainActor in
            do {
                try self.store.requireAppleSubscriptionIdentity(identity)
                try await self.reconcileCurrentEntitlements(trigger: .foreground)
            } catch {
                self.publishRuntimeError(error, identity: identity)
            }
        }
        self.prefetchPaywall(identity: identity)
    }

    private func prefetchPaywall(identity: AppleSubscriptionIdentity) {
        guard self.paywallPrefetchIdentity != identity else { return }
        self.paywallPrefetchIdentity = identity
        Task { @MainActor in
            do {
                _ = try await self.loadOffers()
            } catch {
                appleSubscriptionLogger.warning(
                    "event=apple_paywall_prefetch_failed resource=offer error=\(String(describing: error), privacy: .public)"
                )
            }
        }
        Task { @MainActor in
            do {
                _ = try await self.loadPremiumAIAllowance(identity: identity)
            } catch {
                appleSubscriptionLogger.warning(
                    "event=apple_paywall_prefetch_failed resource=premium_ai_allowance error=\(String(describing: error), privacy: .public)"
                )
            }
        }
    }

    private func publishRuntimeError(_ error: Error, identity: AppleSubscriptionIdentity) {
        guard Task.isCancelled == false, (try? self.store.appleSubscriptionIdentity()) == identity else { return }
        self.runtimeErrorMessage = error.localizedDescription
    }

    func loadOffers() async throws -> AppleStoreOffers {
        let offers = try await AppleStoreOffers.load()
        try Task.checkCancellation()
        self.offers = offers
        return offers
    }

    func loadOffer() async throws -> AppleSubscriptionOffer {
        guard let offer = try await self.loadOffers().premium else {
            throw AppleSubscriptionError.productUnavailable
        }
        return offer
    }

    func premiumAIAllowance(identity: AppleSubscriptionIdentity) -> PremiumAIUsageStatusResponse? {
        guard let cached = self.cachedPremiumAIAllowance, cached.identity == identity else { return nil }
        return cached.allowance
    }

    func loadPremiumAIAllowance(identity: AppleSubscriptionIdentity) async throws -> PremiumAIUsageStatusResponse {
        let allowance = try await self.store.loadPremiumAIAllowance(identity: identity)
        self.cachedPremiumAIAllowance = CachedPremiumAIAllowance(identity: identity, allowance: allowance)
        return allowance
    }

    func purchasePremium(
        offer: AppleSubscriptionOffer,
        presentation: AnalyticsPaywallPresentation?
    ) async throws -> AppleSubscriptionPurchaseResult {
        try await self.purchase(
            product: offer.product,
            selection: .premium,
            offerType: offer.includesFreeTrial ? .freeTrial : .standard,
            presentation: presentation
        )
    }

    func purchaseStyles(
        offer: AppleStylesOffer,
        presentation: AnalyticsPaywallPresentation?
    ) async throws -> AppleSubscriptionPurchaseResult {
        try await self.purchase(product: offer.product, selection: .styles, offerType: nil, presentation: presentation)
    }

    private func purchase(
        product: Product,
        selection: AppleStoreProduct,
        offerType: AnalyticsPurchaseOfferType?,
        presentation: AnalyticsPaywallPresentation?
    ) async throws -> AppleSubscriptionPurchaseResult {
        guard selection.matches(product) else { throw AppleSubscriptionError.unexpectedPurchaseResult }
        let identity = try self.store.appleBillingIdentity()
        let token = try await self.store.appleSubscriptionAccountToken(identity: identity, transport: self.transport)
        try await self.store.refreshAppleSubscriptionEntitlement(identity: identity)
        let entitlement = try self.store.currentAppleSubscriptionEntitlement(identity: identity)
        try selection.requireAvailablePurchase(entitlement: entitlement)
        self.trackForCurrentIdentity(
            .purchaseStarted(offerType: offerType, presentation: presentation, kind: selection.analyticsKind),
            identity: identity
        )
        let purchase: AppleStorePurchase
        do {
            let result = try await product.purchase(options: [.appAccountToken(token)])
            purchase = try self.storePurchase(result, product: product, token: token)
        } catch StoreKitError.userCancelled {
            purchase = .cancelled
        } catch {
            self.trackForCurrentIdentity(
                .purchaseFinished(
                    outcome: .failed(errorCode: analyticsPurchaseErrorCode(error: error)),
                    presentation: presentation,
                    kind: selection.analyticsKind
                ),
                identity: identity
            )
            throw error
        }
        self.trackForCurrentIdentity(
            .purchaseFinished(outcome: purchase.analyticsOutcome, presentation: presentation, kind: selection.analyticsKind),
            identity: identity
        )
        try self.store.requireAppleSubscriptionIdentity(identity)
        switch purchase {
        case .pending:
            return .pending
        case .cancelled:
            return .cancelled
        case .verified(let purchase):
            try await self.deliver(purchase, identity: identity, intent: .explicit)
            return .attached
        }
    }

    private func storePurchase(_ result: Product.PurchaseResult, product: Product, token: UUID) throws -> AppleStorePurchase {
        switch result {
        case .pending:
            return .pending
        case .userCancelled:
            return .cancelled
        case .success(let verification):
            guard let purchase = try AppleStoreTransaction(verification),
                  purchase.transaction.productID == product.id else {
                appleSubscriptionLogger.error("event=apple_store_purchase_rejected reason=product_mismatch")
                throw AppleSubscriptionError.unexpectedPurchaseResult
            }
            // Apple can retain the original account token after an explicit transfer.
            if purchase.transaction.appAccountToken != token {
                appleSubscriptionLogger.warning(
                    "event=apple_store_purchase_account_token_mismatch token_present=\(purchase.transaction.appAccountToken != nil, privacy: .public)"
                )
            }
            return .verified(purchase)
        @unknown default:
            appleSubscriptionLogger.error("event=apple_store_purchase_rejected reason=unknown_result")
            throw AppleSubscriptionError.unexpectedPurchaseResult
        }
    }

    func restorePurchases() async throws -> AppleSubscriptionRestoreResult {
        let identity = try self.store.appleBillingIdentity()
        let restored: AppleStoreTransactions
        do {
            try await AppStore.sync()
            try self.store.requireAppleSubscriptionIdentity(identity)
            restored = try await self.currentTransactions(identity: identity)
        } catch {
            self.trackForCurrentIdentity(.purchaseRestoreFinished(outcome: .failed), identity: identity)
            throw error
        }
        let outcome: AnalyticsPurchaseRestoreOutcome = restored.verificationError != nil
            ? .failed
            : restored.purchases.isEmpty ? .nothingToRestore : .restored
        self.trackForCurrentIdentity(.purchaseRestoreFinished(outcome: outcome), identity: identity)
        let delivery = try await self.deliver(restored.purchases, identity: identity, intent: .explicit)
        if let error = restored.verificationError ?? delivery.verificationError { throw error }
        self.runtimeErrorMessage = nil
        return AppleSubscriptionRestoreResult(
            confirmed: delivery.confirmed,
            unconfirmed: Set(restored.purchases.map(\.product)).subtracting(delivery.confirmed)
        )
    }

    /// An account that changed while the store sheet was open may already have rotated the analytics
    /// identity, so its outcome is dropped rather than risk filing it under the account that replaced it.
    private func trackForCurrentIdentity(_ event: AnalyticsEvent, identity: AppleSubscriptionIdentity) {
        guard (try? self.store.appleSubscriptionIdentity()) == identity else { return }
        Analytics.track(event, screen: self.store.currentVisibleAnalyticsSurface)
    }

    func reconcileCurrentEntitlements() async throws {
        try await self.reconcileCurrentEntitlements(trigger: .manual)
    }

    private func reconcileCurrentEntitlements(trigger: AppleReconciliationTrigger) async throws {
        let identity = try self.store.appleBillingIdentity()
        var transactions = try await self.currentTransactions(identity: identity)
        // Revoked/expired unfinished transactions may be absent from currentEntitlements.
        for await verification in StoreKit.Transaction.unfinished {
            try self.store.requireAppleSubscriptionIdentity(identity)
            transactions.collect(verification)
        }
        try self.store.requireAppleSubscriptionIdentity(identity)
        let needsRefresh = trigger == .manual || self.pendingEntitlementRefresh?.identity == identity
        var verificationError = transactions.verificationError
        if needsRefresh || !transactions.purchases.isEmpty {
            let delivery = try await self.deliver(transactions.purchases, identity: identity, intent: .passive)
            verificationError = verificationError ?? delivery.verificationError
        }
        if let verificationError { throw verificationError }
        self.runtimeErrorMessage = nil
    }

    func consumeTransactionUpdates(onError: @MainActor (Error) -> Void) async throws {
        let identity = try self.store.appleBillingIdentity()
        for await verification in StoreKit.Transaction.updates {
            try self.store.requireAppleSubscriptionIdentity(identity)
            do {
                guard let purchase = try AppleStoreTransaction(verification) else { continue }
                try await self.deliver(purchase, identity: identity, intent: .passive)
            } catch {
                try self.store.requireAppleSubscriptionIdentity(identity)
                onError(error)
            }
        }
        try self.store.requireAppleSubscriptionIdentity(identity)
    }

    func manageSubscriptions(in scene: UIWindowScene) async throws {
        Analytics.track(
            .subscriptionManagementOpened(destination: .appStore),
            screen: self.store.currentVisibleAnalyticsSurface
        )
        #if targetEnvironment(macCatalyst)
        guard let managementURL = URL(string: "https://apps.apple.com/account/subscriptions") else {
            throw AppleSubscriptionError.subscriptionManagementOpenFailed
        }
        guard await UIApplication.shared.open(managementURL, options: [:]) else {
            throw AppleSubscriptionError.subscriptionManagementOpenFailed
        }
        #else
        try await AppStore.showManageSubscriptions(in: scene)
        #endif
    }

    private func currentTransactions(identity: AppleSubscriptionIdentity) async throws -> AppleStoreTransactions {
        var transactions = AppleStoreTransactions()
        for await verification in StoreKit.Transaction.currentEntitlements {
            try self.store.requireAppleSubscriptionIdentity(identity)
            transactions.collect(verification)
        }
        try self.store.requireAppleSubscriptionIdentity(identity)
        if transactions.purchases.isEmpty, transactions.verificationError == nil, !self.currentStorePurchases.isEmpty {
            self.pendingEntitlementRefresh = (UUID(), identity)
        }
        self.verifiedPurchases = transactions.purchases.map(\.transaction)
        self.detailsIdentity = identity
        return transactions
    }

    private func deliver(
        _ purchase: AppleStoreTransaction,
        identity: AppleSubscriptionIdentity,
        intent: AppleBillingTransactionIntent
    ) async throws {
        let delivery = try await self.deliver([purchase], identity: identity, intent: intent)
        if let error = delivery.verificationError {
            self.publishRuntimeError(error, identity: identity)
        }
    }

    private func deliver(
        _ purchases: [AppleStoreTransaction],
        identity: AppleSubscriptionIdentity,
        intent: AppleBillingTransactionIntent
    ) async throws -> (confirmed: Set<AppleStoreProduct>, verificationError: (any Error)?) {
        var accepted: [AppleStoreTransaction] = []
        var deliveryError: (any Error)?
        for purchase in purchases {
            do {
                try await self.attach(purchase, identity: identity, intent: intent)
                accepted.append(purchase)
            } catch {
                try self.store.requireAppleSubscriptionIdentity(identity)
                deliveryError = deliveryError ?? error
            }
        }
        if accepted.isEmpty, let deliveryError { throw deliveryError }

        let current = try await self.currentTransactions(identity: identity)
        let pending = self.pendingEntitlementRefresh
        // Processing a receipt acknowledges delivery, not ownership. Only sync supplies account access.
        try await self.store.refreshAppleSubscriptionEntitlement(identity: identity)
        let entitlement = try self.store.currentAppleSubscriptionEntitlement(identity: identity)
        if let pending, pending.identity == identity, self.pendingEntitlementRefresh?.id == pending.id {
            self.pendingEntitlementRefresh = nil
        }
        let currentPurchases = self.currentStorePurchases
        let confirmed = Set(accepted.compactMap { purchase -> AppleStoreProduct? in
            guard currentPurchases.contains(where: purchase.matchesCurrentPurchase),
                  purchase.product.isConfirmed(by: entitlement, intent: intent) else { return nil }
            return purchase.product
        })
        if !confirmed.isEmpty {
            self.lastReconciledProducts = confirmed
            self.confirmationRevision += 1
        }
        if let deliveryError { throw deliveryError }
        return (confirmed, current.verificationError)
    }

    private func attach(
        _ purchase: AppleStoreTransaction,
        identity: AppleSubscriptionIdentity,
        intent: AppleBillingTransactionIntent
    ) async throws {
        let transaction = purchase.transaction
        while let active = self.processing[transaction.id] {
            if active.identity == identity, active.intent == intent {
                try await active.task.value
                try self.store.requireAppleSubscriptionIdentity(identity)
                return
            }
            // Different identities or intents must send separately, in order.
            _ = await active.task.result
            try self.store.requireAppleSubscriptionIdentity(identity)
            if self.processing[transaction.id]?.id == active.id {
                self.processing[transaction.id] = nil
            }
        }
        try self.store.requireAppleSubscriptionIdentity(identity)
        let operationId = UUID()
        let task = Task { @MainActor in
            try await self.store.attachApplePurchase(
                signedTransaction: purchase.signedTransaction,
                intent: intent,
                identity: identity,
                transport: self.transport
            )
            try self.store.requireAppleSubscriptionIdentity(identity)
            // A finished revocation can disappear from both StoreKit sequences before sync succeeds.
            self.pendingEntitlementRefresh = (operationId, identity)
            await transaction.finish()
        }
        self.processing[transaction.id] = (operationId, identity, intent, task)
        defer {
            if self.processing[transaction.id]?.id == operationId {
                self.processing[transaction.id] = nil
            }
        }
        try await withTaskCancellationHandler {
            try await task.value
        } onCancel: {
            task.cancel()
        }
        try self.store.requireAppleSubscriptionIdentity(identity)
    }
}
