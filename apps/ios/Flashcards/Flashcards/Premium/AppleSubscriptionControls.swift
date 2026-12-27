import StoreKit
import SwiftUI
import UIKit

enum AppleSubscriptionRestoreProgress {
    case waiting
    case finished(confirmed: Set<AppleStoreProduct>)
    case failed
}

struct AppleSubscriptionControls: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @Environment(AppleSubscriptionService.self) private var subscriptions: AppleSubscriptionService
    let summaryEndDate: Date?
    let isRestoreDisabled: Bool
    let onRestore: (AppleSubscriptionRestoreProgress) -> Void
    @Binding var isBusy: Bool

    @State private var message: String?
    @State private var isRestoring = false
    @State private var restoreError: String?
    @State private var pendingRestore: (result: AppleSubscriptionRestoreResult, revision: Int)?

    private var statusMessage: String? {
        var messages = [self.restoreError, self.message].compactMap { $0 }
        if let pendingRestore {
            let titles = pendingRestore.result.unconfirmed.map { $0 == .premium ? premiumOfferTitle() : PremiumCopy.stylesTitle }
            let pending = titles.sorted().formatted(.list(type: .and)) + "\n" + AppleSubscriptionError.entitlementNotConfirmed.localizedDescription
            messages.insert(pending, at: 0)
        }
        return messages.isEmpty ? nil : messages.joined(separator: "\n")
    }

    var body: some View {
        Section {
            ForEach(self.subscriptions.currentStorePurchases, id: \.id) { purchase in
                LabeledContent("App Store") {
                    if purchase.productType == .nonConsumable {
                        Text(PremiumCopy.stylesTitle)
                    } else {
                        Text(aiSettingsLocalizedFormat("premium.apple.monthlyProduct", "%@ · Monthly", premiumOfferTitle()))
                    }
                }
                if let expiration = purchase.expirationDate, expiration != self.summaryEndDate {
                    LabeledContent("App Store · \(aiSettingsLocalized("settings.subscription.ends", "Ends"))") {
                        Text(expiration.formatted(date: .long, time: .omitted))
                    }
                }
            }

            AppleSubscriptionButtons(
                isRestoreDisabled: self.isRestoreDisabled || self.subscriptions.isCheckoutInProgress,
                restore: self.restore, manage: self.manage
            )

            if self.isBusy { ProgressView() }
            if let statusMessage {
                Text(statusMessage).accessibilityIdentifier(UITestIdentifier.subscriptionSettingsMessage)
            }
        }
        .disabled(self.isBusy)
        .onChange(of: try? self.store.appleBillingIdentity()) { _, _ in
            self.message = nil
            self.restoreError = nil
            self.pendingRestore = nil
        }
        .onChange(of: self.subscriptions.confirmationRevision) {
            if !self.isRestoring { self.reconcilePendingRestore() }
        }
    }

    private func reconcilePendingRestore() {
        guard let pendingRestore else { return }
        let pending = pendingRestore.result
        let confirmed = pending.unconfirmed.intersection(self.subscriptions.confirmedProducts(after: pendingRestore.revision))
        guard !confirmed.isEmpty else { return }
        self.showRestored(AppleSubscriptionRestoreResult(
            confirmed: pending.confirmed.union(confirmed),
            unconfirmed: pending.unconfirmed.subtracting(confirmed)
        ))
    }

    private func showRestored(_ restored: AppleSubscriptionRestoreResult) {
        self.pendingRestore = restored.unconfirmed.isEmpty ? nil : (restored, self.subscriptions.confirmationRevision)
        // A failed retry can confirm individual products without completing Restore.
        guard self.restoreError == nil else { return }
        if !restored.unconfirmed.isEmpty {
            self.message = nil
            self.onRestore(.waiting)
        } else {
            self.message = restored.confirmed.isEmpty ? PremiumCopy.noPurchases : aiSettingsLocalized("common.done", "Done")
            self.onRestore(.finished(confirmed: restored.confirmed))
        }
    }

    private func restore() {
        guard !self.isBusy else { return }
        let identity = try? self.store.appleBillingIdentity()
        self.isRestoring = true
        self.restoreError = nil
        self.onRestore(.waiting)
        self.isBusy = true
        self.message = nil
        Task { @MainActor in
            defer {
                self.isRestoring = false
                self.isBusy = false
            }
            do {
                guard let identity else { throw AppleSubscriptionError.accountUnavailable }
                try self.store.requireAppleSubscriptionIdentity(identity)
                let restored = try await self.subscriptions.restorePurchases()
                try self.store.requireAppleSubscriptionIdentity(identity)
                self.showRestored(restored)
            } catch {
                guard identity == (try? self.store.appleSubscriptionIdentity()) else { return }
                self.restoreError = aiSettingsLocalized(
                    "premium.apple.failed",
                    "Purchase could not be confirmed. Restore purchases to retry without buying again."
                ) + "\n" + error.localizedDescription
                self.reconcilePendingRestore()
                self.onRestore(.failed)
            }
        }
    }

    private func manage() {
        guard !self.isBusy else { return }
        self.isBusy = true
        self.message = nil
        Task { @MainActor in
            defer { self.isBusy = false }
            let identity = try? self.store.appleSubscriptionIdentity()
            do {
                let scene = UIApplication.shared.connectedScenes
                    .compactMap { $0 as? UIWindowScene }
                    .first { $0.activationState == .foregroundActive }
                guard let scene else { throw AppleSubscriptionManagementError.sceneUnavailable }
                try await self.subscriptions.manageSubscriptions(in: scene)
                guard identity == (try? self.store.appleSubscriptionIdentity()) else { return }
                try await self.subscriptions.reconcileCurrentEntitlements()
            } catch {
                guard identity == (try? self.store.appleSubscriptionIdentity()) else { return }
                self.message = error.localizedDescription
            }
        }
    }
}

private enum AppleSubscriptionManagementError: LocalizedError {
    case sceneUnavailable
    var errorDescription: String? {
        aiSettingsLocalized("premium.apple.sceneUnavailable", "Open the app in the foreground to manage your subscription.")
    }
}

struct AppleSubscriptionButtons: View {
    let isRestoreDisabled: Bool
    let restore: () -> Void
    let manage: () -> Void

    var body: some View {
        Button(aiSettingsLocalized("premium.apple.restore", "Restore purchases")) {
            self.restore()
        }
        .disabled(self.isRestoreDisabled)
        .accessibilityIdentifier(UITestIdentifier.subscriptionSettingsRestoreButton)
        Button(aiSettingsLocalized("settings.subscription.manage", "Manage subscription")) {
            self.manage()
        }
        .accessibilityIdentifier(UITestIdentifier.subscriptionSettingsManageButton)
    }
}
