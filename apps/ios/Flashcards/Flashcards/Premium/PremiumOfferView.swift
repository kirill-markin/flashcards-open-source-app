import StoreKit
import SwiftUI

private enum PremiumNavigationDestination: Hashable {
    case ownOpenAIKey
}

private struct PremiumTermsChanged: Error {
    let offer: AppleCheckoutOffer
    let price: PremiumOfferPrice
}

struct PremiumOfferView: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @Environment(PremiumPresenter.self) private var presenter: PremiumPresenter
    @Environment(AppleSubscriptionService.self) private var subscriptions: AppleSubscriptionService
    @Environment(AppNavigationModel.self) private var navigation: AppNavigationModel
    @Environment(\.scenePhase) private var scenePhase

    let request: PremiumPresentationRequest
    @State private var selection: StylePreview?
    @State private var selectedProduct: AppleStoreProduct?
    @State private var offers: AppleStoreOffers?
    @State private var premiumPrice: PremiumOfferPrice?
    @State private var allowance: PremiumAIUsageStatusResponse?
    @State private var report: PremiumUsageReport?
    @State private var isLoading = true
    @State private var isBusy = false
    @State private var isPurchasing = false
    @State private var purchasePreparation: Task<Void, Never>?
    @State private var awaitingConfirmation = false
    @State private var deliveryError: String?
    @State private var purchaseError: String?
    @State private var isOfferPageVisible = false
    @State private var visiblePrice: PremiumOfferPrice?
    @State private var message: String?
    @State private var errorMessage: String?
    @State private var allowanceError: String?
    @State private var loadAttempt = 0
    @State private var reloadAfterCheckout = false
    @State private var purchaseNotice: String?

    private var isPreview: Bool { self.request.analyticsEntryPoint == nil }
    private var isAILimit: Bool { self.request.reason == .aiLimit }
    private var entitlement: CloudEntitlement? { self.store.cloudEntitlement }
    private var isOfficial: Bool { self.request.identity?.configurationMode == .official }
    private var currentReport: PremiumUsageReport? {
        guard let report, report.usage.monthEndsAt > Date(),
              let identity = self.request.identity, identity == (try? self.store.appleSubscriptionIdentity()) else { return nil }
        return report
    }
    private var navigationTitle: String {
        guard self.isAILimit else { return premiumOfferTitle() }
        return self.currentReport?.usage.remainingMessages == 0 ? premiumAILimitTitle() : aiSettingsLocalized("ai.title", "AI")
    }
    private var purchaseOfferBlock: PaywallBlock? {
        guard self.isOfficial else { return .skipped(.notReady) }
        if self.request.analyticsEntryPoint == .appOpen,
           let block = self.presenter.appOpenPriceBlock(requestId: self.request.id, entitlement: self.entitlement, now: Date()) {
            return block
        }
        guard self.entitlement?.canPurchasePremium == true else { return .access(self.entitlement) }
        guard self.request.identity == (try? self.store.appleBillingIdentity()) else { return .skipped(.interrupted) }
        return nil
    }
    private var canShowOffer: Bool {
        if self.isPreview { return self.request.reason == .offerPreview }
        guard self.isAILimit else { return self.purchaseOfferBlock == nil }
        guard self.isOfficial, let report = self.currentReport, report.entitlement.canPurchasePremium,
              report.usage.remainingMessages == 0 else { return false }
        return report.allowance.premiumAiMonthlyMessages.map { report.usedMessages < $0 } ?? true
    }
    private var showsPurchaseSection: Bool {
        self.canShowOffer && !self.leadsWithSignIn
    }
    private var visibleOfferId: UUID? {
        guard self.isOfferPageVisible, self.scenePhase == .active, !self.isPreview,
              self.showsPurchaseSection else { return nil }
        return self.request.id
    }
    private var offersStyles: Bool {
        !self.request.isAIEntry && (self.isPreview || self.entitlement?.isKnownFree == true)
    }
    private var leadsWithSignIn: Bool {
        guard self.isAILimit, !self.isPreview, self.request.identity?.isGuest == true,
              let report = self.currentReport else { return false }
        if !self.isOfficial { return report.standaloneGuestChatCanSignIn == true }
        return report.usage.remainingMessages == 0 && report.canContinueWithFreeAccount == true && self.selectedProduct == nil
    }
    private var product: AppleStoreProduct {
        guard self.offersStyles else { return .premium }
        return self.selectedProduct ?? (self.request.keepsStyles ? .styles : .premium)
    }
    private var price: PremiumOfferPrice? {
        switch self.product {
        case .premium: return self.premiumPrice
        case .styles: return self.offers?.styles.map(PremiumOfferPrice.init(styles:))
        }
    }
    private var checkoutBlocked: Bool {
        self.isBusy || self.subscriptions.isCheckoutInProgress || self.subscriptions.needsPurchaseRestore || self.awaitingConfirmation
    }
    private var title: String {
        if self.isAILimit { return PremiumCopy.resumeChat }
        if self.request.keepsStyles { return PremiumCopy.keepStyles }
        if self.product == .styles { return PremiumCopy.stylesTitle }
        if self.entitlement?.ownsStyles == true { return PremiumCopy.moreAI }
        return self.request.analyticsEntryPoint == .chatResult ? PremiumCopy.lectureTitle : PremiumCopy.notesTitle
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if self.isAILimit || self.isPreview || self.entitlement?.hasPremiumAi != true {
                        Button(self.isAILimit ? PremiumCopy.backToDraft : PremiumCopy.continueFree) {
                            self.close(self.isAILimit ? .dismissed : .continuedFree)
                        }
                        .frame(minHeight: appMinimumTouchTarget)
                        .accessibilityIdentifier(UITestIdentifier.premiumContinueFreeButton)
                    }

                    if self.isAILimit || self.canShowOffer {
                        Text(self.title)
                            .font(.largeTitle.bold())
                            .accessibilityAddTraits(.isHeader)
                    }
                    if self.isAILimit {
                        self.limitDetails
                    } else if self.canShowOffer {
                        PremiumCardExample(selection: self.selection)
                        if let selection {
                            Text(PremiumCopy.styleSelection).font(.headline)
                            PremiumStyleChoices(selection: selection)
                        }
                        if !self.isPreview, self.entitlement?.ownsStyles == true {
                            Label(PremiumCopy.stylesPurchased, systemImage: "checkmark.circle")
                        }
                    } else if let entitlement {
                        PremiumAccountStatus(entitlement: entitlement)
                    }
                    if !self.isAILimit { MergedStyleChoices() }

                    if self.showsPurchaseSection {
                        self.purchaseSection
                    }
                    if self.isLoading, self.price == nil || (self.product == .premium && self.allowance == nil) {
                        ProgressView(aiSettingsLocalized("common.loading", "Loading..."))
                            .accessibilityIdentifier(UITestIdentifier.premiumPurchaseLoadingButton)
                    }
                    if let message {
                        Text(message).accessibilityIdentifier(UITestIdentifier.premiumPurchaseMessage)
                    } else if self.subscriptions.needsPurchaseRestore && self.canShowOffer && !self.isPurchasing {
                        Text(AppleSubscriptionError.entitlementNotConfirmed.localizedDescription)
                    }
                    self.problems
                    if self.isAILimit { self.alternatives }
                    if self.isOfficial {
                        Divider()
                        AppleSubscriptionControls(
                            summaryEndDate: self.entitlement?.until,
                            isRestoreDisabled: self.isPreview,
                            onRestore: self.didRestore,
                            isBusy: self.$isBusy
                        )
                        .disabled(self.isPreview)
                        self.legalLinks
                    }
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
            .onAppear { self.isOfferPageVisible = true }
            .onDisappear { self.isOfferPageVisible = false }
            .onChange(of: self.visibleOfferId, initial: true) { _, id in
                if let id { self.presenter.recordOpen(requestId: id, screen: self.store.currentVisibleAnalyticsSurface) }
            }
            .navigationDestination(for: PremiumNavigationDestination.self) { destination in
                switch destination {
                case .ownOpenAIKey:
                    OwnOpenAIKeySettingsView()
                        .toolbar { self.closeToolbar }
                }
            }
            .toolbar { self.closeToolbar }
        }
        .tint(Color.primary)
        .macModalSheetNavigation()
        .alert(
            self.isPreview ? aiSettingsLocalized("settings.test.title", "Test") : premiumOfferTitle(),
            isPresented: Binding(
                get: { self.purchaseNotice != nil },
                set: { if !$0 { self.purchaseNotice = nil } }
            ),
            presenting: self.purchaseNotice
        ) { _ in
            Button(aiSettingsLocalized("common.ok", "OK"), role: .cancel) {}
        } message: { notice in
            Text(notice)
        }
        .task(id: self.loadAttempt) { await self.load() }
        .task(id: self.report?.usage.monthEndsAt) { await self.refreshAtMonthEnd() }
        .onDisappear { self.purchasePreparation?.cancel() }
        .onChange(of: self.request.analyticsEntryPoint == .appOpen ? self.purchaseOfferBlock : nil, initial: true) { _, block in
            if let block, self.presenter.request?.id == self.request.id {
                self.presenter.cancelUnshownAppOpen(block)
            }
        }
        .onChange(of: self.entitlement) { self.refreshOffer() }
        .onChange(of: self.isBusy) { _, busy in
            if !busy && self.reloadAfterCheckout {
                self.reloadAfterCheckout = false
                self.loadAttempt += 1
            }
        }
        .onChange(of: self.scenePhase) { old, phase in
            if self.isAILimit {
                if phase == .active { self.refreshOffer() }
            } else if old == .background {
                self.refreshOffer()
            } else if phase == .active, let visiblePrice {
                self.showPrice(visiblePrice)
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .NSCalendarDayChanged)) { _ in
            self.refreshOffer()
        }
    }

    private func refreshAtMonthEnd() async {
        guard let deadline = self.report?.usage.monthEndsAt else { return }
        let delay = deadline.timeIntervalSinceNow
        if delay > 0 {
            do {
                try await Task.sleep(for: .seconds(delay))
            } catch {
                return
            }
        }
        guard !Task.isCancelled, self.report?.usage.monthEndsAt == deadline,
              self.presenter.request?.id == self.request.id else { return }
        self.report = nil
        self.refreshOffer()
    }

    private func refreshOffer() {
        if self.isBusy {
            self.reloadAfterCheckout = true
        } else {
            self.loadAttempt += 1
        }
    }

    @ToolbarContentBuilder
    private var closeToolbar: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button { self.close(.dismissed) } label: {
                Label(aiSettingsLocalized("common.close", "Close"), systemImage: "xmark")
                    .labelStyle(.iconOnly)
            }
            .keyboardShortcut(.cancelAction)
            .accessibilityIdentifier(UITestIdentifier.premiumCloseButton)
        }
    }

    private func close(_ outcome: PremiumPresentationOutcome) {
        guard self.presenter.request?.id == self.request.id else { return }
        self.purchasePreparation?.cancel()
        self.presenter.finish(outcome: outcome)
    }

    @ViewBuilder
    private var limitDetails: some View {
        if let report = self.currentReport {
            LabeledContent(PremiumCopy.messagesUsed, value: report.usedMessages.formatted())
                .accessibilityIdentifier(UITestIdentifier.premiumLimitMessage)
            PremiumMessageUsage(usage: report.usage)
        } else if !self.isLoading {
            LabeledContent(PremiumCopy.messagesUsed, value: aiSettingsLocalized("common.unavailable", "Unavailable"))
                .accessibilityIdentifier(UITestIdentifier.premiumLimitMessage)
        }
        if self.leadsWithSignIn {
            Button {
                self.presenter.signIn(requestId: self.request.id) {
                    self.navigation.openSettings(destination: .accountStatus)
                }
            } label: {
                Text(PremiumCopy.signIn)
                    .foregroundStyle(Color(uiColor: .systemBackground))
                    .frame(maxWidth: .infinity)
            }
            .nativeProminentActionButtonStyle()
            .controlSize(.large)
            .accessibilityIdentifier("premium.signIn")
            if self.canShowOffer {
                Button(aiSettingsLocalized("premium.offer.view", "View Premium")) { self.selectedProduct = .premium }
            }
        }
    }

    private var alternatives: some View {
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

    private var legalLinks: some View {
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

    @ViewBuilder
    private var purchaseSection: some View {
        if self.product == .premium {
            if let allowance {
                Label(
                    allowance.premiumAiMonthlyMessages.map(PremiumCopy.messageLimit)
                        ?? aiSettingsLocalized("premium.offer.unlimitedAI", "AI messages with no monthly cap"),
                    systemImage: "message"
                )
            }
            if self.offersStyles {
                Label(PremiumCopy.stylesIncluded, systemImage: "paintpalette")
            }
        } else {
            Label(PremiumCopy.allStyles, systemImage: "paintpalette")
            if self.selection == nil {
                Text(styleSettingNames()).font(.subheadline)
            }
        }

        if let price {
            Text(price.price)
                .font(.title2.bold())
                .accessibilityIdentifier(UITestIdentifier.premiumPrice)
                .onScrollVisibilityChange(threshold: 0.5) { visible in
                    if visible {
                        self.visiblePrice = price
                        self.showPrice(price)
                    } else if self.visiblePrice == price {
                        self.visiblePrice = nil
                    }
                }
                .id(price.product)
            VStack(alignment: .leading, spacing: 6) {
                Text(price.terms)
                if self.product == .premium {
                    Text(aiSettingsLocalized("premium.apple.renewal", "Auto-renews. Manage or cancel in App Store subscriptions."))
                }
            }
            .font(.subheadline)
            Button { self.purchase(price: price) } label: {
                HStack {
                    Text(price.action).frame(maxWidth: .infinity)
                    if self.isPurchasing { ProgressView().tint(Color(uiColor: .systemBackground)) }
                }
                .foregroundStyle(Color(uiColor: .systemBackground))
            }
            .nativeProminentActionButtonStyle()
            .controlSize(.large)
            .disabled(self.checkoutBlocked || (price.product == .premium && self.allowance == nil))
            .accessibilityIdentifier(UITestIdentifier.premiumPurchaseButton)
        }
        if self.offersStyles {
            if self.product == .premium, self.offers?.styles != nil {
                Button(PremiumCopy.stylesOnly) { self.selectedProduct = .styles }
                    .disabled(self.isBusy)
                    .accessibilityIdentifier("premium.showStyles")
            } else if self.product == .styles, self.premiumPrice != nil {
                Button(PremiumCopy.stylesIncluded) { self.selectedProduct = .premium }
                    .disabled(self.isBusy)
                    .accessibilityIdentifier("premium.showSubscription")
            }
        }
    }

    private func showPrice(_ price: PremiumOfferPrice) {
        guard self.scenePhase == .active, self.canShowOffer, price == self.price, !self.leadsWithSignIn else { return }
        self.presenter.recordShown(
            requestId: self.request.id, offerType: price.offerType,
            screen: self.store.currentVisibleAnalyticsSurface, store: self.store
        )
    }

    @ViewBuilder
    private var problems: some View {
        let missingPremium = self.canShowOffer && self.offers != nil && self.offers?.premium == nil
        let missingStyles = self.canShowOffer && self.offersStyles && self.offers != nil && self.offers?.styles == nil
        let error = self.deliveryError ?? self.purchaseError ?? self.errorMessage ?? self.subscriptions.runtimeErrorMessage
        if let error {
            Text(error).foregroundStyle(.red)
                .accessibilityIdentifier(UITestIdentifier.premiumPurchaseError)
        }
        if let allowanceError { Text(allowanceError).foregroundStyle(.red) }
        if missingPremium { Text(PremiumCopy.subscriptionUnavailable) }
        if missingStyles { Text(PremiumCopy.stylesUnavailable) }
        let missingUsage = self.isAILimit && !self.isLoading && self.currentReport == nil
        if error != nil || self.allowanceError != nil || missingPremium || missingStyles || missingUsage {
            Button(aiSettingsLocalized("common.retry", "Retry")) {
                self.purchaseError = nil
                self.loadAttempt += 1
            }
            .disabled(self.isBusy || self.isLoading)
            .accessibilityIdentifier(UITestIdentifier.premiumRetryButton)
        }
    }

    private func load() async {
        guard self.presenter.request?.id == self.request.id else { return }
        self.isLoading = true
        self.errorMessage = nil
        self.allowanceError = nil
        self.offers = nil
        self.visiblePrice = nil
        self.premiumPrice = nil
        self.allowance = nil
        self.report = nil
        defer { if !Task.isCancelled { self.isLoading = false } }
        var failure: AnalyticsPaywallFailureReason = .state
        do {
            guard let identity = self.request.identity else { throw AppleSubscriptionError.accountUnavailable }
            try self.store.requireAppleSubscriptionIdentity(identity)
            if !self.isPreview {
                if self.loadAttempt > 0 && self.isOfficial && (self.deliveryError != nil || self.subscriptions.runtimeErrorMessage != nil) {
                    do {
                        try await self.subscriptions.reconcileCurrentEntitlements()
                        try self.store.requireAppleSubscriptionIdentity(identity)
                        self.deliveryError = nil
                        if self.awaitingConfirmation {
                            self.message = AppleSubscriptionError.entitlementNotConfirmed.localizedDescription
                        }
                    } catch {
                        try self.store.requireAppleSubscriptionIdentity(identity)
                        self.deliveryError = error.localizedDescription
                    }
                }
                if !self.isAILimit, self.entitlement?.hasPremiumAi == nil || self.entitlement?.ownsStyles == nil {
                    try await self.store.refreshAppleSubscriptionEntitlement(identity: identity)
                }
                try self.store.requireAppleSubscriptionIdentity(identity)
                if self.offersStyles {
                    self.store.refreshStylePreview()
                    self.selection = self.store.activeStylePreview ?? (self.request.keepsStyles ? self.store.expiredStylePreview : nil)
                } else {
                    self.selection = nil
                }
            }
            if self.isAILimit {
                let report = try await PremiumUsageReport.load(store: self.store, identity: identity)
                try self.store.requireAppleSubscriptionIdentity(identity)
                guard self.presenter.request?.id == self.request.id, report.usage.monthEndsAt > Date() else { return }
                self.report = report
                self.allowance = report.allowance
                if self.canShowOffer {
                    self.presenter.reconcileAccess(entitlement: report.entitlement, identity: identity)
                }
            }
            guard self.presenter.request?.id == self.request.id else { return }
            if !self.canShowOffer {
                if !self.isAILimit { self.store.aiChatStore.refreshAIUsage() }
                return
            }
            async let allowanceLoad: Void = self.loadAllowanceIfNeeded(identity: identity)
            failure = .price
            let offers = try await self.subscriptions.loadOffers()
            try self.store.requireAppleSubscriptionIdentity(identity)
            self.offers = offers
            if let premium = offers.premium {
                self.premiumPrice = try PremiumOfferPrice(premium: premium, now: Date())
            }
            self.presenter.updateAppOpenLoadFailure(requestId: self.request.id, failure: self.price == nil ? .price : nil)
            await allowanceLoad
        } catch {
            guard !Task.isCancelled, self.presenter.request?.id == self.request.id else { return }
            if self.request.analyticsEntryPoint == .appOpen, !isRequestCancellationError(error: error) {
                switch error {
                case StoreKitError.userCancelled, AppleSubscriptionError.identityChanged:
                    break
                case StoreKitError.invalidPresentationContext:
                    self.presenter.updateAppOpenLoadFailure(requestId: self.request.id, failure: .presentation)
                default:
                    self.presenter.updateAppOpenLoadFailure(requestId: self.request.id, failure: failure)
                }
            }
            self.errorMessage = aiSettingsLocalized("premium.apple.loadFailed", "Could not load the App Store offer. Check your connection and retry.") + "\n" + error.localizedDescription
        }
    }

    private func loadAllowanceIfNeeded(identity: AppleSubscriptionIdentity) async {
        guard !self.isAILimit else { return }
        do {
            let allowance = try await self.subscriptions.loadPremiumAIAllowance(identity: identity)
            try self.store.requireAppleSubscriptionIdentity(identity)
            self.allowance = allowance
        } catch {
            if !Task.isCancelled { self.allowanceError = error.localizedDescription }
        }
    }

    private func purchase(price: PremiumOfferPrice) {
        guard self.presenter.request?.id == self.request.id, self.canShowOffer, !self.checkoutBlocked,
              price == self.price, price.product == .styles || self.allowance != nil,
              let offers, let identity = self.request.identity else { return }
        if self.isPreview {
            self.purchaseNotice = aiSettingsLocalized("premium.offer.previewPurchaseMessage", "This is a test preview. No purchase will be made.")
            return
        }
        let product = price.product
        let selection = self.selection ?? self.store.activeStylePreview
        self.showPrice(price)
        self.presenter.recordChoice(requestId: self.request.id, outcome: product == .styles ? .styles : .premium)
        self.isBusy = true
        self.isPurchasing = true
        self.message = nil
        self.errorMessage = nil
        self.purchaseError = nil
        self.purchasePreparation = Task { @MainActor in
            var capture: StylePreviewPurchaseIntent?
            defer {
                self.purchasePreparation = nil
                self.isPurchasing = false
                self.isBusy = false
            }
            do {
                guard self.presenter.request?.id == self.request.id, self.canShowOffer, price == self.price else { return }
                try self.store.requireAppleSubscriptionIdentity(identity)
                let suggestionsRevision = selection?.aiChatComposerSuggestionsEnabled == false
                    ? try await self.store.checkoutSuggestionsRevision(identity: identity) : nil
                let beforePurchase: @MainActor (AppleCheckoutOffer) throws -> StylePreviewPurchaseIntent? = { offer in
                    try self.store.requireAppleSubscriptionIdentity(identity)
                    guard self.presenter.request?.id == self.request.id else { throw CancellationError() }
                    guard self.canShowOffer, price == self.price,
                          selection != nil || self.store.activeStylePreview == nil else {
                        throw AppleSubscriptionError.entitlementNotConfirmed
                    }
                    let current: PremiumOfferPrice
                    switch offer {
                    case .premium(let premium):
                        current = try PremiumOfferPrice(premium: premium, now: Date())
                    case .styles(let styles):
                        current = PremiumOfferPrice(styles: styles)
                    }
                    guard current == price else { throw PremiumTermsChanged(offer: offer, price: current) }
                    capture = try self.store.captureStylePreviewForPurchase(
                        selection, expectedSuggestionsRevision: suggestionsRevision
                    )
                    self.presenter.awaitAppleConfirmation(requestId: self.request.id, product: product, service: self.subscriptions)
                    self.awaitingConfirmation = true
                    self.purchasePreparation = nil
                    return capture
                }
                let result: AppleSubscriptionPurchaseResult
                switch product {
                case .premium:
                    guard let offer = offers.premium else { throw AppleSubscriptionError.productUnavailable }
                    result = try await self.subscriptions.purchasePremium(
                        offer: offer, presentation: self.request.analyticsPresentation, beforePurchase: beforePurchase
                    )
                case .styles:
                    guard let offer = offers.styles else { throw AppleSubscriptionError.productUnavailable }
                    result = try await self.subscriptions.purchaseStyles(
                        offer: offer, presentation: self.request.analyticsPresentation, beforePurchase: beforePurchase
                    )
                }
                switch result {
                case .attached, .pending:
                    try self.store.requireAppleSubscriptionIdentity(identity)
                    if self.presenter.request?.id == self.request.id {
                        self.presenter.confirmAppleAccess(entitlement: self.entitlement, identity: identity)
                        self.message = AppleSubscriptionError.entitlementNotConfirmed.localizedDescription
                    }
                case .cancelled:
                    try self.releasePurchase(capture: capture)
                    guard self.presenter.request?.id == self.request.id, identity == (try? self.store.appleBillingIdentity()) else { return }
                    self.message = aiSettingsLocalized("premium.apple.cancelled", "Purchase cancelled. You have not been charged.")
                }
            } catch let change as PremiumTermsChanged {
                switch change.offer {
                case .premium(let premium):
                    self.offers = AppleStoreOffers(premium: premium, styles: offers.styles)
                    self.premiumPrice = change.price
                case .styles(let styles):
                    self.offers = AppleStoreOffers(premium: offers.premium, styles: styles)
                }
                self.purchaseNotice = change.price.price + "\n" + change.price.terms
            } catch AppleSubscriptionError.productUnavailable where !self.awaitingConfirmation {
                guard !Task.isCancelled, self.presenter.request?.id == self.request.id,
                      identity == (try? self.store.appleBillingIdentity()) else { return }
                switch product {
                case .premium:
                    self.offers = AppleStoreOffers(premium: nil, styles: offers.styles)
                    self.premiumPrice = nil
                case .styles:
                    self.offers = AppleStoreOffers(premium: offers.premium, styles: nil)
                }
            } catch let refusal as ApplePurchaseRefusal {
                var detail = refusal.localizedDescription
                do {
                    try self.releasePurchase(capture: capture)
                } catch {
                    detail += "\n" + error.localizedDescription
                }
                guard self.presenter.request?.id == self.request.id, identity == (try? self.store.appleBillingIdentity()) else { return }
                self.purchaseError = detail
            } catch {
                guard !Task.isCancelled, self.presenter.request?.id == self.request.id else { return }
                if self.awaitingConfirmation {
                    self.deliveryError = aiSettingsLocalized("premium.apple.failed", "Purchase could not be confirmed. Restore purchases to retry without buying again.") + "\n" + error.localizedDescription
                } else {
                    self.errorMessage = error.localizedDescription
                }
            }
        }
    }

    private func releasePurchase(capture: StylePreviewPurchaseIntent?) throws {
        self.presenter.cancelAppleConfirmation(requestId: self.request.id)
        self.awaitingConfirmation = false
        guard let capture else { return }
        do {
            try self.store.cancelStylePreviewPurchase(capture)
        } catch {
            self.store.captureAccountPreferencesSilentFailure(error: error, action: "style_preview", stage: "cancel_purchase")
            throw error
        }
    }

    private func didRestore(_ progress: AppleSubscriptionRestoreProgress) {
        self.presenter.updateRestore(
            requestId: self.request.id, progress: progress,
            entitlement: self.entitlement, identity: try? self.store.appleBillingIdentity()
        )
        if case .finished(let confirmed) = progress, confirmed.isEmpty, self.subscriptions.currentStorePurchases.isEmpty,
           self.request.identity == (try? self.store.appleBillingIdentity()), !self.subscriptions.needsPurchaseRestore {
            self.presenter.cancelAppleConfirmation(requestId: self.request.id)
            self.awaitingConfirmation = false
            self.message = nil
            self.deliveryError = nil
        }
    }
}
