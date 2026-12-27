import Foundation
import Observation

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
        case .theme, .accentColor, .accentTextColor, .reviewAnimations, .aiChatSuggestions, .appIcon: return true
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

struct PaywallClaim {
    let request: PremiumPresentationRequest
    let trigger: PaywallDisplayTrigger
    let expiresAt: Date

    func waitForExpiry() async -> Bool {
        do {
            try await Task.sleep(for: .seconds(max(0, self.expiresAt.timeIntervalSinceNow)))
            return !Task.isCancelled
        } catch {
            return false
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
    @ObservationIgnored private var unshownAppOpen: (claim: PaywallClaim, store: FlashcardsStore, expiry: Task<Void, Never>)? {
        didSet {
            oldValue?.expiry.cancel()
            self.appOpenLoadFailure = nil
        }
    }
    @ObservationIgnored private var appOpenLoadFailure: AnalyticsPaywallFailureReason?
    @ObservationIgnored private var recordedOpen = false
    @ObservationIgnored private var shownScreen: AnalyticsSurface?
    @ObservationIgnored private var selectedPrice: PremiumOfferPrice?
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

    func recordSettingsTap() -> UUID {
        let id = UUID()
        Analytics.track(.premiumSettingsTapped(presentationId: id))
        return id
    }

    func presentSettingsOffer(presentationId: UUID, entitlement: CloudEntitlement, identity: AppleSubscriptionIdentity) {
        self.present(
            request: PremiumPresentationRequest(
                id: presentationId, reason: .offerPreview, analyticsEntryPoint: .subscriptionSettings, identity: identity
            ),
            entitlement: entitlement
        )
    }

    func recordOpen(requestId: UUID, screen: AnalyticsSurface) {
        guard let request = self.request, request.id == requestId, !self.recordedOpen,
              let presentation = request.analyticsPresentation,
              presentation.entryPoint != .review, presentation.entryPoint != .aiLowBalance else { return }
        self.recordedOpen = true
        Analytics.track(.paywallOpened(presentation: presentation), screen: screen)
    }

    func presentAppOpen(_ claim: PaywallClaim, store: FlashcardsStore) {
        let block = store.cloudEntitlement?.isKnownFree == true
            ? store.claimedPaywallBlock(claim, now: Date()) : .access(store.cloudEntitlement)
        if let block {
            store.releasePaywallClaim(claim.request)
            store.trackAppOpenBlock(block, request: claim.request)
            return
        }
        self.present(request: claim.request, entitlement: store.cloudEntitlement)
        let expiry = Task { @MainActor [weak self] in
            guard await claim.waitForExpiry(), self?.unshownAppOpen?.claim.request.id == claim.request.id else { return }
            self?.cancelUnshownAppOpen(.skipped(.expired))
        }
        self.unshownAppOpen = (claim, store, expiry)
    }

    func appOpenPriceBlock(requestId: UUID, entitlement: CloudEntitlement?, now: Date) -> PaywallBlock? {
        guard self.request?.id == requestId else { return .skipped(.interrupted) }
        guard let unshownAppOpen else { return self.shownScreen == nil ? .skipped(.interrupted) : nil }
        guard entitlement?.isKnownFree == true else { return .access(entitlement) }
        return unshownAppOpen.store.claimedPaywallBlock(unshownAppOpen.claim, now: now)
    }

    // Retry or switching products can still lead to a visible price. Settle only on release.
    func updateAppOpenLoadFailure(requestId: UUID, failure: AnalyticsPaywallFailureReason?) {
        guard self.unshownAppOpen?.claim.request.id == requestId else { return }
        self.appOpenLoadFailure = failure
    }

    func cancelUnshownAppOpen(_ block: PaywallBlock) {
        guard self.unshownAppOpen != nil else { return }
        self.releaseUnshownAppOpen(block)
        self.finish(outcome: .superseded)
    }

    private func releaseUnshownAppOpen(_ block: PaywallBlock) {
        guard let unshownAppOpen else { return }
        let outcome = self.appOpenLoadFailure.map(PaywallBlock.failed) ?? block
        self.unshownAppOpen = nil
        unshownAppOpen.store.releasePaywallClaim(unshownAppOpen.claim.request)
        unshownAppOpen.store.trackAppOpenBlock(outcome, request: unshownAppOpen.claim.request)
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
        if let unshownAppOpen, entitlement?.isKnownFree != true || unshownAppOpen.claim.request.identity != identity {
            self.cancelUnshownAppOpen(.access(entitlement))
            return
        }
        guard let request = self.request, request.analyticsEntryPoint != nil, let entitlement,
              let identity, request.identity == identity else { return }
        if entitlement.canPurchasePremium { self.eligibleProducts.formUnion([.annual, .monthly]) }
        if entitlement.isKnownFree && !request.isAIEntry { self.eligibleProducts.insert(.styles) }
        if case .waiting = self.restoreProgress { return }
        if case .failed = self.restoreProgress {
            self.confirmAppleAccess(entitlement: entitlement, identity: identity)
        } else if let awaitingApple {
            self.confirmAccess(products: [awaitingApple.product], entitlement: entitlement, identity: identity)
        } else if request.keepsStyles, case .premiumFeature(let rank) = request.reason,
           entitlement.hasStyleAccess, entitlement.tierRank >= rank {
            self.finish(outcome: .accessGranted)
        } else if request.isAIEntry && self.eligibleProducts.contains(where: { $0 != .styles }) && entitlement.hasPremiumAi == true {
            self.finish(outcome: .accessGranted)
        }
    }

    func updateSelectedPrice(requestId: UUID, price: PremiumOfferPrice?) {
        guard self.request?.id == requestId else { return }
        self.selectedPrice = price
    }

    func recordShown(
        requestId: UUID, selectedPrice: PremiumOfferPrice?, quotes: AnalyticsPremiumQuotes?,
        screen: AnalyticsSurface, store: FlashcardsStore
    ) {
        guard let request = self.request, request.id == requestId, let presentation = request.analyticsPresentation,
              let identity = request.identity, identity == (try? store.appleBillingIdentity()) else { return }
        let now = Date()
        if request.analyticsEntryPoint == .appOpen,
           let block = self.appOpenPriceBlock(requestId: requestId, entitlement: store.cloudEntitlement, now: now) {
            self.cancelUnshownAppOpen(block)
            return
        }
        self.selectedPrice = selectedPrice
        guard self.shownScreen == nil else { return }
        let claim = self.unshownAppOpen?.claim
        self.unshownAppOpen = nil
        self.shownScreen = screen
        let timeZone = TimeZone.current
        store.recordActualPaywallShown(request: request, claim: claim, now: now, timeZone: timeZone)
        Analytics.track(
            .paywallShown(
                presentation: presentation,
                localDate: paywallLocalDate(now: now, timeZone: timeZone),
                timeZone: timeZone.identifier,
                accountKind: identity.isGuest ? .guest : .registered,
                offerType: selectedPrice?.offerType,
                reviewPromptConfigVersion: request.reviewPromptConfigVersion,
                period: selectedPrice?.product.period,
                quotes: quotes
            ),
            screen: screen
        )
    }

    func recordChoice(requestId: UUID, outcome: AnalyticsPaywallChoiceOutcome) {
        guard let request = self.request, request.id == requestId,
              let screen = self.shownScreen, let presentation = request.analyticsPresentation else { return }
        Analytics.track(
            .paywallChoice(
                presentation: presentation, outcome: outcome, offerType: self.selectedPrice?.offerType,
                period: self.selectedPrice?.product.period
            ),
            screen: screen
        )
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
            // A transaction update may have confirmed the checkout while Restore was waiting.
            self.confirmAppleAccess(entitlement: entitlement, identity: identity)
        }
    }

    private func confirmAccess(products: Set<AppleStoreProduct>, entitlement: CloudEntitlement?, identity: AppleSubscriptionIdentity?) {
        if case .waiting = self.restoreProgress { return }
        guard let request = self.request, let identity, request.identity == identity, let entitlement else { return }
        let expected = self.awaitingApple.map { Set([$0.product]) } ?? self.eligibleProducts
        let confirmed = products.intersection(expected)
        let premium = confirmed.contains(where: { $0 != .styles }) && entitlement.hasPremiumAi == true
        let styles = confirmed.contains(.styles) && entitlement.ownsStyles == true
        if premium || styles { self.finish(outcome: .accessGranted) }
    }

    func finish(outcome: PremiumPresentationOutcome) {
        guard let request = self.request else { return }
        if outcome == .dismissed || outcome == .continuedFree {
            self.recordChoice(requestId: request.id, outcome: outcome == .dismissed ? .dismissed : .free)
        }
        switch outcome {
        case .accessGranted: self.releaseUnshownAppOpen(.skipped(.access))
        case .superseded: self.releaseUnshownAppOpen(.skipped(.otherPrompt))
        case .dismissed, .continuedFree, .identityChanged: self.releaseUnshownAppOpen(.skipped(.interrupted))
        }
        self.request = nil
        self.eligibleProducts = []
        self.awaitingApple = nil
        self.restoreProgress = nil
        self.recordedOpen = false
        self.shownScreen = nil
        self.selectedPrice = nil
        self.chatSignIn = nil
        self.result = PremiumPresentationResult(requestId: request.id, outcome: outcome)
    }
}
