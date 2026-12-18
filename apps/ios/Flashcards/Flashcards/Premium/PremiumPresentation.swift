import Foundation
import Observation

let premiumTierRank: Int = 20
let premiumOfferContentVersion = "premium-styles-v1"

func hasPremiumAccess(entitlement: CloudEntitlement?) -> Bool {
    entitlement?.hasPremiumAi == true
}

struct AIChatQuotaRefusal: Equatable {
    let id: UUID
    let userId: String?
    let cloudState: CloudAccountState?
}

struct PremiumPresentationRequest: Identifiable, Equatable {
    let id: UUID
    let reason: PremiumPresentationReason
    let analyticsEntryPoint: AnalyticsPaywallEntryPoint?
    let identity: AppleSubscriptionIdentity?
    let contentVersion = premiumOfferContentVersion

    var isAIEntry: Bool {
        self.reason == .aiLimit || self.analyticsEntryPoint == .aiLowBalance
    }

    var keepsStyles: Bool {
        guard case .premiumFeature = self.reason else { return false }
        switch self.analyticsEntryPoint {
        case .theme, .accentColor, .reviewAnimations, .aiChatSuggestions, .appIcon: return true
        default: return false
        }
    }

    var reviewTrigger: ReviewPaywallTrigger? {
        if case .review(let trigger, _) = self.reason { return trigger }
        return nil
    }

    var reviewPromptConfigVersion: String? {
        if case .review(_, let reviewPromptConfigVersion) = self.reason { return reviewPromptConfigVersion }
        return nil
    }

    var analyticsPresentation: AnalyticsPaywallPresentation? {
        self.analyticsEntryPoint.map {
            AnalyticsPaywallPresentation(
                id: self.id, entryPoint: $0, reviewTrigger: self.reviewTrigger, contentVersion: self.contentVersion
            )
        }
    }
}

enum PremiumPresentationOutcome: Equatable {
    case dismissed
    case continuedFree
    case accessGranted
    case identityChanged
    case superseded
}

struct PremiumPresentationResult: Equatable {
    let requestId: UUID
    let outcome: PremiumPresentationOutcome
}

@MainActor
@Observable
final class PremiumPresenter {
    private(set) var request: PremiumPresentationRequest?
    private(set) var result: PremiumPresentationResult?
    @ObservationIgnored private var eligibleProducts: Set<AppleStoreProduct> = []
    @ObservationIgnored private var awaitingApple: (product: AppleStoreProduct, revision: Int, service: AppleSubscriptionService)?
    @ObservationIgnored private var restoreProgress: AppleSubscriptionRestoreProgress?
    @ObservationIgnored private var shownScreen: AnalyticsSurface?
    @ObservationIgnored private var displayedOfferType: AnalyticsPurchaseOfferType?
    @ObservationIgnored private var chatSignIn: (() -> Void)?

    @discardableResult
    func present(
        reason: PremiumPresentationReason,
        analyticsEntryPoint: AnalyticsPaywallEntryPoint?,
        entitlement: CloudEntitlement?,
        identity: AppleSubscriptionIdentity?
    ) -> UUID {
        self.present(
            request: PremiumPresentationRequest(
                id: UUID(), reason: reason, analyticsEntryPoint: analyticsEntryPoint, identity: identity
            ),
            entitlement: entitlement
        )
    }

    @discardableResult
    func present(request: PremiumPresentationRequest, entitlement: CloudEntitlement?) -> UUID {
        if case .review = request.reason { return request.id }
        self.finish(outcome: .superseded)
        self.result = nil
        self.request = request
        self.reconcileAccess(entitlement: entitlement, identity: request.identity)
        return request.id
    }

    @discardableResult
    func presentChatLimit(
        entitlement: CloudEntitlement?, identity: AppleSubscriptionIdentity?, onSignIn: @escaping () -> Void
    ) -> UUID {
        let id = self.present(reason: .aiLimit, analyticsEntryPoint: .aiLimit, entitlement: entitlement, identity: identity)
        self.chatSignIn = onSignIn
        return id
    }

    func signIn(requestId: UUID, openAccount: () -> Void) {
        guard self.request?.id == requestId else { return }
        let signIn = self.chatSignIn
        self.finish(outcome: .dismissed)
        if let signIn { signIn() } else { openAccount() }
    }

    func reconcileAccess(entitlement: CloudEntitlement?, identity: AppleSubscriptionIdentity?) {
        guard let request = self.request, request.analyticsEntryPoint != nil, let entitlement,
              let identity, request.identity == identity else { return }
        if entitlement.canPurchasePremium { self.eligibleProducts.insert(.premium) }
        if entitlement.isKnownFree && !request.isAIEntry { self.eligibleProducts.insert(.styles) }
        if case .waiting = self.restoreProgress { return }
        if case .failed = self.restoreProgress {
            self.confirmAppleAccess(entitlement: entitlement, identity: identity)
        } else if let awaitingApple {
            self.confirmAccess(products: [awaitingApple.product], entitlement: entitlement, identity: identity)
        } else if request.keepsStyles, case .premiumFeature(let rank) = request.reason,
           entitlement.hasStyleAccess, entitlement.tierRank >= rank {
            self.finish(outcome: .accessGranted)
        } else if request.isAIEntry && self.eligibleProducts.contains(.premium) && entitlement.hasPremiumAi == true {
            self.finish(outcome: .accessGranted)
        }
    }

    func recordShown(
        requestId: UUID, offerType: AnalyticsPurchaseOfferType?, screen: AnalyticsSurface, store: FlashcardsStore
    ) {
        guard let request = self.request, request.id == requestId, let presentation = request.analyticsPresentation,
              let identity = request.identity, identity == (try? store.appleBillingIdentity()) else { return }
        self.displayedOfferType = offerType
        guard self.shownScreen == nil else { return }
        self.shownScreen = screen
        let now = Date()
        let timeZone = TimeZone.current
        store.recordActualPaywallShown(request: request, now: now, timeZone: timeZone)
        Analytics.track(
            .paywallShown(
                presentation: presentation,
                localDate: paywallLocalDate(now: now, timeZone: timeZone),
                timeZone: timeZone.identifier,
                accountKind: identity.isGuest ? .guest : .registered,
                offerType: offerType,
                reviewPromptConfigVersion: request.reviewPromptConfigVersion
            ),
            screen: screen
        )
    }

    func recordChoice(requestId: UUID, outcome: AnalyticsPaywallChoiceOutcome) {
        guard let request = self.request, request.id == requestId,
              let screen = self.shownScreen, let presentation = request.analyticsPresentation else { return }
        Analytics.track(.paywallChoice(presentation: presentation, outcome: outcome, offerType: self.displayedOfferType), screen: screen)
    }

    func awaitAppleConfirmation(requestId: UUID, product: AppleStoreProduct, service: AppleSubscriptionService) {
        guard self.request?.id == requestId else { return }
        self.restoreProgress = nil
        self.awaitingApple = (product, service.confirmationRevision, service)
    }

    func cancelAppleConfirmation(requestId: UUID) {
        if self.request?.id == requestId { self.awaitingApple = nil }
    }

    func confirmAppleAccess(entitlement: CloudEntitlement?, identity: AppleSubscriptionIdentity?) {
        guard let awaitingApple,
              awaitingApple.service.confirmedProducts(after: awaitingApple.revision).contains(awaitingApple.product) else { return }
        self.confirmAccess(products: [awaitingApple.product], entitlement: entitlement, identity: identity)
    }

    func updateRestore(
        requestId: UUID, progress: AppleSubscriptionRestoreProgress,
        entitlement: CloudEntitlement?, identity: AppleSubscriptionIdentity?
    ) {
        guard self.request?.id == requestId else { return }
        self.restoreProgress = progress
        switch progress {
        case .waiting:
            break
        case .failed:
            // Restore can publish partial confirmations before throwing.
            if let awaitingApple {
                self.awaitingApple?.revision = awaitingApple.service.confirmationRevision
            }
        case .finished(let confirmed):
            self.confirmAccess(products: confirmed, entitlement: entitlement, identity: identity)
        }
    }

    private func confirmAccess(products: Set<AppleStoreProduct>, entitlement: CloudEntitlement?, identity: AppleSubscriptionIdentity?) {
        if case .waiting = self.restoreProgress { return }
        guard let request = self.request, let identity, request.identity == identity, let entitlement else { return }
        let expected = self.awaitingApple.map { Set([$0.product]) } ?? self.eligibleProducts
        let confirmed = products.intersection(expected)
        let premium = confirmed.contains(.premium) && entitlement.hasPremiumAi == true
        let styles = confirmed.contains(.styles) && entitlement.ownsStyles == true
        if premium || styles { self.finish(outcome: .accessGranted) }
    }

    func finish(outcome: PremiumPresentationOutcome) {
        guard let request = self.request else { return }
        if outcome == .dismissed || outcome == .continuedFree {
            self.recordChoice(requestId: request.id, outcome: outcome == .dismissed ? .dismissed : .free)
        }
        self.request = nil
        self.eligibleProducts = []
        self.awaitingApple = nil
        self.restoreProgress = nil
        self.shownScreen = nil
        self.displayedOfferType = nil
        self.chatSignIn = nil
        self.result = PremiumPresentationResult(requestId: request.id, outcome: outcome)
    }
}
