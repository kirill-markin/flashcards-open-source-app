import SwiftUI

struct CloudEntitlementEndPresentation: Equatable {
    let title: String
    let value: String
}

private func makeCloudEntitlementEndPresentation(entitlement: CloudEntitlement) -> CloudEntitlementEndPresentation? {
    switch entitlement.status {
    case .noEntitlement:
        return nil
    case .active:
        guard let until = entitlement.until else {
            return CloudEntitlementEndPresentation(
                title: aiSettingsLocalized("settings.subscription.ends", "Ends"),
                value: aiSettingsLocalized("settings.subscription.noEndDate", "No end date")
            )
        }

        return CloudEntitlementEndPresentation(
            title: entitlement.willRenew
                ? aiSettingsLocalized("settings.subscription.renews", "Renews")
                : aiSettingsLocalized("settings.subscription.ends", "Ends"),
            value: until.formatted(date: .long, time: .omitted)
        )
    case .inGrace:
        return CloudEntitlementEndPresentation(
            title: aiSettingsLocalized("settings.subscription.graceEnds", "Grace period ends"),
            value: entitlement.until?.formatted(date: .long, time: .omitted)
                ?? aiSettingsLocalized("settings.subscription.endUnknown", "Unknown")
        )
    }
}

private func localizedCloudEntitlementStatusTitle(entitlement: CloudEntitlement) -> String {
    switch entitlement.status {
    case .noEntitlement:
        return aiSettingsLocalized("settings.subscription.status.none", "No subscription")
    case .active:
        return entitlement.isTrial
            ? aiSettingsLocalized("settings.subscription.status.trial", "Free trial")
            : aiSettingsLocalized("settings.subscription.status.active", "Active")
    case .inGrace:
        return aiSettingsLocalized("settings.subscription.status.inGrace", "Grace period")
    }
}

struct PremiumAccountStatus: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    let entitlement: CloudEntitlement

    var body: some View {
        if self.entitlement.ownsStyles == true {
            Label(PremiumCopy.stylesPurchased, systemImage: "checkmark.circle")
        }
        if self.entitlement.tier != "styles" {
            PremiumPlanDetails(
                plan: self.entitlement.tierDisplayName,
                status: localizedCloudEntitlementStatusTitle(entitlement: self.entitlement),
                end: makeCloudEntitlementEndPresentation(entitlement: self.entitlement)
            )
        }
        if let usage = self.store.currentAIMonthlyUsage, usage.monthEndsAt > Date() {
            PremiumMessageUsage(remaining: usage.remainingMessages, monthEndsAt: usage.monthEndsAt)
        }
    }
}

struct PremiumPlanDetails: View {
    let plan: String
    let status: String
    let end: CloudEntitlementEndPresentation?

    var body: some View {
        LabeledContent(aiSettingsLocalized("settings.subscription.plan", "Plan"), value: self.plan)
        LabeledContent(
            aiSettingsLocalized("settings.subscription.status", "Status"),
            value: self.status
        )
        if let end {
            LabeledContent(end.title, value: end.value)
        }
    }
}

struct SubscriptionSettingsView: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @Environment(AppleSubscriptionService.self) private var subscriptions: AppleSubscriptionService
    @Environment(PremiumPresenter.self) private var premiumPresenter: PremiumPresenter

    @State private var isBusy = false
    @State private var isPreparingAccount: Bool = true
    @State private var accountPreparationError: String?
    @State private var accountPreparationAttempt: Int = 0

    var body: some View {
        List {
            Section {
                if let entitlement = store.cloudEntitlement {
                    PremiumAccountStatus(entitlement: entitlement)
                } else {
                    Text(
                        aiSettingsLocalized(
                            "settings.subscription.planUnknown",
                            "Your plan appears here after the app syncs with your account."
                        )
                    )
                    .foregroundStyle(.secondary)
                }

                if let entitlement = self.store.cloudEntitlement, entitlement.canPurchasePremium,
                   let identity = try? self.store.appleBillingIdentity() {
                    Button(entitlement.ownsStyles == true ? PremiumCopy.moreAI : premiumOfferTitle()) {
                        let presentationId = self.premiumPresenter.recordSettingsTap()
                        self.premiumPresenter.presentSettingsOffer(
                            presentationId: presentationId, entitlement: entitlement, identity: identity
                        )
                    }
                    .disabled(self.isPreparingAccount || self.isBusy)
                    .accessibilityIdentifier(UITestIdentifier.subscriptionSettingsPremiumButton)
                }
            }

            MergedStyleChoices()

            if self.isPreparingAccount {
                Section {
                    ProgressView(aiSettingsLocalized("common.loading", "Loading..."))
                }
            }
            if let accountPreparationError {
                Section {
                    Text(accountPreparationError).foregroundStyle(.red)
                    Button(aiSettingsLocalized("common.retry", "Retry")) {
                        self.accountPreparationAttempt += 1
                    }
                    .disabled(self.isPreparingAccount)
                }
            }

            if let errorMessage = self.subscriptions.runtimeErrorMessage {
                Section {
                    Text(aiSettingsLocalized("premium.apple.failed", "Purchase could not be confirmed. Restore purchases to retry without buying again.") + "\n" + errorMessage)
                        .foregroundStyle(.red)
                        .accessibilityIdentifier(UITestIdentifier.subscriptionSettingsMessage)
                }
            }

            if (try? self.store.appleBillingIdentity()) != nil {
                AppleSubscriptionControls(
                    summaryEndDate: self.store.cloudEntitlement?.status == .active ? self.store.cloudEntitlement?.until : nil,
                    isRestoreDisabled: self.isPreparingAccount,
                    onRestore: { _ in },
                    isBusy: self.$isBusy
                )
            }
        }
        .listStyle(.insetGrouped)
        .tint(Color.primary)
        .accessibilityIdentifier(UITestIdentifier.subscriptionSettingsScreen)
        .nativeNavigationTitle(premiumOfferTitle())
        .onChange(of: self.store.cloudEntitlement) {
            if !self.isPreparingAccount { self.store.aiChatStore.refreshAIUsage() }
        }
        .task(id: self.accountPreparationAttempt) {
            self.isPreparingAccount = true
            self.accountPreparationError = nil
            defer { self.isPreparingAccount = false }
            do {
                let identity = try await self.store.prepareAppleSubscriptionIdentity()
                if self.store.cloudEntitlement?.hasPremiumAi == nil {
                    try await self.store.refreshAppleSubscriptionEntitlement(identity: identity)
                }
                self.store.aiChatStore.refreshAIUsage()
            } catch {
                guard Task.isCancelled == false, isRequestCancellationError(error: error) == false else { return }
                self.accountPreparationError = aiSettingsLocalized("premium.apple.loadFailed", "Could not load the App Store offer. Check your connection and retry.") + "\n" + error.localizedDescription
            }
        }
    }

}

#Preview {
    let store = FlashcardsStore()
    NavigationStack {
        SubscriptionSettingsView()
            .environment(store)
            .environment(AppleSubscriptionService(store: store, session: .shared))
            .environment(PremiumPresenter())
    }
}
