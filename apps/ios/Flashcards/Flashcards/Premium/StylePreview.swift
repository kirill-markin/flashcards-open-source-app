import Foundation

extension AccountThemeSelection: Codable {}

/// Only deviations from the free look belong to a preview. Unchanged settings may
/// already have saved values from an earlier subscription.
struct StylePreview: Codable, Equatable, Identifiable, Sendable {
    private static let duration: TimeInterval = 300

    let id: UUID
    let expiresAt: Date
    var theme: AccountThemeSelection?
    var accentColor: AccountAccentColor?
    var accentTextColor: AccountAccentTextColor?
    var reviewReactionAnimationsEnabled: Bool?
    var aiChatComposerSuggestionsEnabled: Bool?
    var appIcon: AppIconOption?

    init(now: Date) {
        self.id = UUID()
        self.expiresAt = now.addingTimeInterval(Self.duration)
    }

    var changedSettings: [AnalyticsStyleEntryPoint] {
        var settings: [AnalyticsStyleEntryPoint] = []
        if self.theme != nil { settings.append(.theme) }
        if self.accentColor != nil { settings.append(.accentColor) }
        if self.accentTextColor != nil { settings.append(.accentTextColor) }
        if self.reviewReactionAnimationsEnabled != nil { settings.append(.reviewAnimations) }
        if self.aiChatComposerSuggestionsEnabled != nil { settings.append(.aiChatSuggestions) }
        if self.appIcon != nil { settings.append(.appIcon) }
        return settings
    }

    func hasSameSettings(as other: StylePreview) -> Bool {
        self.theme == other.theme && self.accentColor == other.accentColor
            && self.accentTextColor == other.accentTextColor
            && self.reviewReactionAnimationsEnabled == other.reviewReactionAnimationsEnabled
            && self.aiChatComposerSuggestionsEnabled == other.aiChatComposerSuggestionsEnabled
            && self.appIcon == other.appIcon
    }

    func remainingSeconds(at now: Date) -> Int {
        Int(min(Self.duration, max(0, self.expiresAt.timeIntervalSince(now))).rounded(.up))
    }

    var accountPatch: AccountPreferencesPatchRequest? {
        guard self.theme != nil || self.accentColor != nil || self.accentTextColor != nil
            || self.reviewReactionAnimationsEnabled != nil || self.aiChatComposerSuggestionsEnabled != nil else {
            return nil
        }
        var patch = AccountPreferencesPatchRequest(
            accentColor: self.accentColor,
            accentTextColor: self.accentTextColor,
            reviewReactionAnimationsEnabled: self.reviewReactionAnimationsEnabled,
            aiChatSuggestionsEnabled: self.aiChatComposerSuggestionsEnabled
        )
        switch self.theme {
        case .light: patch.theme = .light
        case .dark: patch.theme = .dark
        case .automatic: patch.followSystemAppearance = true
        case nil: break
        }
        return patch
    }
}

struct StylePreviewWriteAttempt: Codable, Equatable, Sendable {
    let theme: AccountThemeSelection
    let accentColor: AccountAccentColor
    private let savedAccentTextColor: AccountAccentTextColor?
    var accentTextColor: AccountAccentTextColor { self.savedAccentTextColor ?? .automatic }
    let reviewReactionAnimationsEnabled: Bool
    var rejected = false

    init(_ preferences: AccountPreferences) {
        self.theme = AccountThemeSelection(theme: preferences.theme, followSystemAppearance: preferences.followSystemAppearance)
        self.accentColor = preferences.accentColor
        self.savedAccentTextColor = preferences.accentTextColor
        self.reviewReactionAnimationsEnabled = preferences.reviewReactionAnimationsEnabled
    }
}

struct StylePreviewPurchaseIntent {
    let id: UUID
    let ownerKey: String
    let isNew: Bool
}

struct StylePreviewPurchase: Codable, Equatable, Sendable {
    let id: UUID
    // A retry can explicitly keep the current look while an earlier checkout awaits approval.
    var selection: StylePreview?
    var confirmed: Bool
    var expectedSuggestionsRevision: String?
    var directlyVerified: Bool?
    var attempt: StylePreviewWriteAttempt?

    func hasSameSelection(as other: StylePreview?) -> Bool {
        guard let other else { return self.selection == nil }
        return self.selection?.hasSameSettings(as: other) == true
    }

    func reconciled(with preferences: AccountPreferences) -> (pending: Self?, conflicts: [String]) {
        guard var selection = self.selection else { return (nil, []) }
        let current = StylePreviewWriteAttempt(preferences)
        var conflicts: [String] = []
        func remaining<Value: Equatable>(
            _ desired: Value?, _ field: KeyPath<StylePreviewWriteAttempt, Value>, _ name: String
        ) -> Value? {
            guard let desired, current[keyPath: field] != desired else { return nil }
            guard let attempt else { return desired }
            // After a lost reply even the old value can be a later edit back to that value.
            if attempt.rejected, current[keyPath: field] == attempt[keyPath: field] { return desired }
            conflicts.append(name)
            return nil
        }

        selection.theme = remaining(selection.theme, \.theme, "theme")
        selection.accentColor = remaining(selection.accentColor, \.accentColor, "accentColor")
        selection.accentTextColor = remaining(selection.accentTextColor, \.accentTextColor, "accentTextColor")
        selection.reviewReactionAnimationsEnabled = remaining(
            selection.reviewReactionAnimationsEnabled, \.reviewReactionAnimationsEnabled, "reviewReactionAnimationsEnabled"
        )
        // Conditional suggestions saves are safe to retry even after a lost reply.
        if preferences.aiChatSuggestionsEnabled == false { selection.aiChatComposerSuggestionsEnabled = nil }
        guard selection.accountPatch != nil else { return (nil, conflicts) }
        var pending = self
        pending.selection = selection
        pending.attempt = current
        return (pending, conflicts)
    }
}

private func styleWriteWasRejected(_ error: Error) -> Bool {
    switch technicalErrorPresentationSource(error: error) {
    case CloudSyncError.invalidResponse(_, let status):
        return (400..<500).contains(status) && status != 408
    case let error as URLError:
        return [.notConnectedToInternet, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed].contains(error.code)
    default:
        return false
    }
}

struct StylePreviewState: Codable, Equatable {
    var active: StylePreview?
    var expired: StylePreview?
    var purchase: StylePreviewPurchase?
    private var mergedPurchases: [StylePreviewPurchase]?

    // A cached entitlement cannot confirm a checkout after a relaunch or an identity change.
    var pulledAccessKey: String?

    private enum CodingKeys: String, CodingKey {
        case active, expired, purchase, mergedPurchases
    }

    var hasConflictingSuggestionsRevisions: Bool {
        let off = self.captures.filter { $0.selection?.aiChatComposerSuggestionsEnabled == false }
        return Set(off.map(\.expectedSuggestionsRevision)).count > 1
    }

    // Passive approval cannot identify the checkout. Project stale Off captures as
    // keeping the account value, preserving their other styles and original IDs.
    func mergedChoices(suggestionsRevision: String?) -> [StylePreviewPurchase] {
        let conflicting = self.hasConflictingSuggestionsRevisions
        var choices: [StylePreviewPurchase] = []
        for var choice in self.captures {
            if conflicting, choice.expectedSuggestionsRevision != suggestionsRevision {
                choice.selection?.aiChatComposerSuggestionsEnabled = nil
            }
            if choice.selection?.changedSettings.isEmpty == true { choice.selection = nil }
            if !choices.contains(where: { $0.hasSameSelection(as: choice.selection) }) {
                choices.append(choice)
            }
        }
        return choices
    }

    mutating func clearDirectVerification() {
        var purchases = self.captures
        for index in purchases.indices { purchases[index].directlyVerified = nil }
        self.captures = purchases
    }

    var captures: [StylePreviewPurchase] {
        get { self.mergedPurchases ?? self.purchase.map { [$0] } ?? [] }
        set {
            self.purchase = newValue.count == 1 ? newValue.first : nil
            self.mergedPurchases = newValue.count > 1 ? newValue : nil
        }
    }
}

private func stylePreviewKey(identity: AccountPreferencesIdentity, state: CloudAccountState) -> String {
    "style-preview-v1|\(state.rawValue)|\(identity.storageKey)"
}

extension AppleSubscriptionIdentity {
    var stylePreviewOwnerKey: String {
        let identity = AccountPreferencesIdentity(
            userId: self.userId, configurationMode: self.configurationMode, apiBaseUrl: self.apiBaseUrl
        )
        return stylePreviewKey(identity: identity, state: self.isGuest ? .guest : .linked)
    }
}

@MainActor
extension FlashcardsStore {
    var activeStylePreview: StylePreview? {
        guard self.cloudEntitlement?.isKnownFree == true, let preview = self.stylePreviewState.active,
              preview.expiresAt > Date() else { return nil }
        return preview
    }

    var expiredStylePreview: StylePreview? {
        self.cloudEntitlement?.isKnownFree == true ? self.stylePreviewState.expired : nil
    }

    var displayedStylePreview: StylePreview? {
        if self.cloudEntitlement?.hasStyleAccess == true, let purchase = self.stylePreviewState.purchase, purchase.confirmed {
            return purchase.selection
        }
        return self.activeStylePreview
    }

    func editStylePreview(_ edit: (inout StylePreview) -> Void) throws {
        guard self.cloudEntitlement?.isKnownFree == true else {
            throw LocalStoreError.validation("Style preview requires a confirmed free account")
        }
        let now = Date()
        self.expireStylePreviewIfNeeded(now: now)
        var next = self.stylePreviewState
        let previous = next.active
        var selection = previous ?? StylePreview(now: now)
        edit(&selection)
        guard selection != previous else { return }
        guard let entryPoint = selection.changedSettings.first else {
            if previous != nil { try self.resetStylePreview() }
            return
        }
        next.active = selection
        next.expired = nil
        try self.persistStylePreview(next)
        if previous == nil {
            self.refreshStylePreview()
            Analytics.track(.stylePreviewStarted(previewId: selection.id, entryPoint: entryPoint), screen: self.currentVisibleAnalyticsSurface)
        }
    }

    func resetStylePreview() throws {
        var next = self.stylePreviewState
        next.active = nil
        next.expired = nil
        try self.persistStylePreview(next)
        self.applyEffectiveAppIcon()
    }

    func refreshStylePreview() {
        self.stylePreviewExpiryTask?.cancel()
        self.stylePreviewExpiryTask = nil
        let now = Date()
        self.expireStylePreviewIfNeeded(now: now)
        guard let active = self.stylePreviewState.active else { return }
        self.stylePreviewExpiryTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(for: .seconds(max(0, active.expiresAt.timeIntervalSinceNow)))
            } catch {
                return
            }
            self?.refreshStylePreview()
        }
    }

    private func expireStylePreviewIfNeeded(now: Date) {
        guard let active = self.stylePreviewState.active, active.expiresAt <= now else { return }
        var next = self.stylePreviewState
        next.active = nil
        next.expired = active
        do {
            try self.persistStylePreview(next)
            Analytics.track(.stylePreviewExpired(previewId: active.id))
        } catch {
            self.stylePreviewState = next
            self.captureAccountPreferencesSilentFailure(error: error, action: "style_preview", stage: "expire")
        }
        if active.appIcon != nil { self.applyEffectiveAppIcon() }
    }

    var stylePreviewPurchaseCaptures: [StylePreviewPurchase] {
        self.stylePreviewState.captures
    }

    func checkoutSuggestionsRevision(identity: AppleSubscriptionIdentity) async throws -> String? {
        try await self.withAppleSubscriptionSession(identity: identity) { session in
            let service = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
            let account = try await service.fetchCloudAccountContext(
                apiBaseUrl: session.apiBaseUrl, authorizationHeader: session.authorizationHeaderValue
            )
            guard account.userId == identity.userId else { throw AppleSubscriptionError.identityChanged }
            return account.aiChatSuggestionsRevision
        }
    }

    func captureStylePreviewForPurchase(
        _ selection: StylePreview?, expectedSuggestionsRevision: String?
    ) throws -> StylePreviewPurchaseIntent? {
        if selection == nil {
            guard self.cloudEntitlement?.isKnownFree == true,
                  self.stylePreviewPurchaseCaptures.contains(where: { !$0.confirmed }) else { return nil }
        }
        self.expireStylePreviewIfNeeded(now: Date())
        let ownerKey = try self.appleBillingIdentity().stylePreviewOwnerKey
        guard self.stylePreviewStorageKey == ownerKey, self.cloudEntitlement?.isKnownFree == true,
              selection == self.stylePreviewState.active || selection == self.stylePreviewState.expired else {
            throw LocalStoreError.validation("The selected style preview no longer belongs to this account")
        }
        if let existing = self.stylePreviewPurchaseCaptures.first(where: { purchase in
            !purchase.confirmed && purchase.expectedSuggestionsRevision == expectedSuggestionsRevision
                && purchase.hasSameSelection(as: selection)
        }) {
            return StylePreviewPurchaseIntent(id: existing.id, ownerKey: ownerKey, isNew: false)
        }
        let purchase = StylePreviewPurchase(
            id: UUID(), selection: selection, confirmed: false, expectedSuggestionsRevision: expectedSuggestionsRevision
        )
        var next = self.stylePreviewState
        next.captures.append(purchase)
        next.pulledAccessKey = nil
        try self.persistStylePreview(next)
        self.stylePreviewSaveId = nil
        return StylePreviewPurchaseIntent(id: purchase.id, ownerKey: ownerKey, isNew: true)
    }

    func cancelStylePreviewPurchase(_ intent: StylePreviewPurchaseIntent) throws {
        guard intent.isNew else { return }
        try self.updateStylePreviewPurchase(intent) { captures in
            captures.removeAll { $0.id == intent.id }
        }
    }

    func clearStylePreviewVerificationAfterEmptyRestore(identity: AppleSubscriptionIdentity) throws {
        try self.requireAppleSubscriptionIdentity(identity)
        guard self.stylePreviewPurchaseCaptures.contains(where: { $0.directlyVerified == true }) else { return }
        guard self.stylePreviewStorageKey == identity.stylePreviewOwnerKey else {
            throw AppleSubscriptionError.identityChanged
        }
        var next = self.stylePreviewState
        next.clearDirectVerification()
        try self.persistStylePreview(next)
    }

    func pinVerifiedStylePreviewPurchase(_ intent: StylePreviewPurchaseIntent) throws {
        try self.updateStylePreviewPurchase(intent) { captures in
            for index in captures.indices {
                captures[index].directlyVerified = captures[index].id == intent.id ? true : nil
            }
        }
    }

    private func updateStylePreviewPurchase(
        _ intent: StylePreviewPurchaseIntent, update: (inout [StylePreviewPurchase]) -> Void
    ) throws {
        // A confirmed guest merge can move the capture while the Apple sheet is open.
        var next = self.stylePreviewState
        if next.captures.contains(where: { $0.id == intent.id && !$0.confirmed }) {
            update(&next.captures)
            try self.reconcileStylePreviewPurchases(next)
            return
        }
        guard self.stylePreviewStorageKey != intent.ownerKey,
              let data = self.userDefaults.data(forKey: intent.ownerKey) else { return }
        var stored = try self.decoder.decode(StylePreviewState.self, from: data)
        guard stored.captures.contains(where: { $0.id == intent.id && !$0.confirmed }) else { return }
        update(&stored.captures)
        try self.writeStylePreview(stored, forKey: intent.ownerKey)
    }

    func selectMergedStylePreviewPurchase(
        _ selected: StylePreviewPurchase, ownerKey: String, suggestionsRevision: String?
    ) throws {
        var next = self.stylePreviewState
        guard self.cloudEntitlement?.hasStyleAccess == true, next.captures.count > 1,
              self.stylePreviewStorageKey == ownerKey, next.pulledAccessKey == ownerKey,
              next.mergedChoices(suggestionsRevision: suggestionsRevision).contains(selected) else {
            throw LocalStoreError.validation("The merged style selection is unavailable for this account")
        }
        next.captures = [selected]
        try self.reconcileStylePreviewPurchases(next)
    }

    func acknowledgePaidStyleEdit<Value>(_ field: WritableKeyPath<StylePreview, Value?>) throws {
        var next = self.stylePreviewState
        guard next.captures.contains(where: { $0.selection?[keyPath: field] != nil }) else { return }
        next.captures = next.captures.compactMap { purchase in
            var remaining = purchase
            remaining.selection?[keyPath: field] = nil
            return remaining.confirmed && remaining.selection?.accountPatch == nil ? nil : remaining
        }
        try self.reconcileStylePreviewPurchases(next)
    }

    func reconcileStylePreviewAfterPull(entitlement: CloudEntitlement) {
        self.expireStylePreviewIfNeeded(now: Date())
        guard self.stylePreviewState != StylePreviewState() else { return }
        var next = self.stylePreviewState
        next.pulledAccessKey = entitlement.hasStyleAccess ? self.stylePreviewStorageKey : nil
        if entitlement.hasStyleAccess {
            next.active = nil
            next.expired = nil
        }
        do {
            try self.reconcileStylePreviewPurchases(next)
        } catch {
            self.captureAccountPreferencesSilentFailure(error: error, action: "style_preview", stage: "confirm")
        }
    }

    private func reconcileStylePreviewPurchases(_ state: StylePreviewState) throws {
        guard let identity = self.currentAccountPreferencesIdentity(), let cloudState = self.cloudSettings?.cloudState,
              let key = self.stylePreviewStorageKey, key == stylePreviewKey(identity: identity, state: cloudState) else {
            throw LocalStoreError.validation("The account changed before the style purchase could be saved")
        }
        var next = state
        let hasPulledAccess = next.pulledAccessKey == key && self.cloudEntitlement?.hasStyleAccess == true
        if hasPulledAccess, next.captures.count > 1 {
            let verified = next.captures.filter { $0.directlyVerified == true }
            if verified.count == 1 {
                next.captures = verified
            } else if next.captures.allSatisfy({ $0.selection?.changedSettings.isEmpty ?? true }) {
                next.captures = []
            }
        }
        if hasPulledAccess, let purchase = next.purchase, !purchase.confirmed {
            if let icon = purchase.selection?.appIcon {
                self.storeAppIconSelection(option: icon)
            }
            next.purchase?.directlyVerified = nil
            next.purchase?.confirmed = true
            if purchase.selection?.accountPatch == nil { next.purchase = nil }
        }
        if next.captures.count <= 1 { next.pulledAccessKey = nil }
        try self.persistStylePreview(next)
        self.resumeConfirmedStyleSaveIfNeeded()
    }

    func resumeConfirmedStyleSaveIfNeeded() {
        guard let purchase = self.stylePreviewState.purchase, purchase.confirmed, self.stylePreviewSaveId == nil,
              self.cloudEntitlement?.hasStyleAccess == true, !self.isGuestUpgradeBlockingLocalOutboxMutations,
              let identity = self.currentAccountPreferencesIdentity() else { return }
        let saveId = UUID()
        self.stylePreviewSaveId = saveId
        Task { @MainActor in
            defer {
                if self.stylePreviewSaveId == saveId { self.stylePreviewSaveId = nil }
            }
            await self.serializedAccountPreferencesUpdate {
                await self.savePurchasedStyles(purchaseId: purchase.id, identity: identity, saveId: saveId)
            }
        }
    }

    private func savePurchasedStyles(
        purchaseId: UUID, identity: AccountPreferencesIdentity, saveId: UUID
    ) async {
        let updateGeneration = self.accountPreferencesRefreshGeneration
        @MainActor func isCurrent() -> Bool {
            self.stylePreviewSaveId == saveId
                && self.accountPreferencesRefreshGeneration == updateGeneration
                && self.accountPreferencesIdentityKey == identity.storageKey
                && self.currentAccountPreferencesIdentity() == identity
                && self.cloudEntitlement?.hasStyleAccess == true
                && !self.isGuestUpgradeBlockingLocalOutboxMutations
                && self.stylePreviewState.purchase?.id == purchaseId
                && self.stylePreviewState.purchase?.confirmed == true
        }
        guard isCurrent() else { return }
        do {
            try await self.withAccountPreferencesSession { session in
                guard isCurrent(), session.userId == identity.userId, session.apiBaseUrl == identity.apiBaseUrl,
                      session.configurationMode == identity.configurationMode,
                      session.authorization.isGuest == (self.cloudSettings?.cloudState == .guest) else {
                    throw CancellationError()
                }
                let service = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
                let account = try await service.fetchCloudAccountContext(
                    apiBaseUrl: session.apiBaseUrl, authorizationHeader: session.authorizationHeaderValue
                )
                guard isCurrent(), self.cloudRuntime.activeCloudSession()?.authorization == session.authorization else {
                    throw CancellationError()
                }
                guard account.userId == identity.userId else {
                    throw LocalStoreError.validation("Style preview credentials belong to a different account")
                }
                guard let patch = try self.reconcilePurchasedStyles(account.preferences, identity: identity) else { return }
                let preferences: AccountPreferences
                do {
                    preferences = try await service.updateAccountPreferences(
                        apiBaseUrl: session.apiBaseUrl, authorizationHeader: session.authorizationHeaderValue, patch: patch
                    )
                } catch {
                    if isCurrent(), styleWriteWasRejected(error) {
                        var next = self.stylePreviewState
                        next.purchase?.attempt?.rejected = true
                        try self.persistStylePreview(next)
                    }
                    throw error
                }
                guard isCurrent() else { return }
                if patch.legacySuggestionsSource != nil {
                    var next = self.stylePreviewState
                    next.purchase?.selection?.aiChatComposerSuggestionsEnabled = nil
                    try self.persistStylePreview(next)
                }
                _ = try self.reconcilePurchasedStyles(preferences, identity: identity)
            }
        } catch {
            guard isCurrent(), !isRequestCancellationError(error: error) else { return }
            self.captureAccountPreferencesSilentFailure(error: error, action: "style_preview", stage: "save_preferences")
        }
    }

    private func reconcilePurchasedStyles(
        _ preferences: AccountPreferences, identity: AccountPreferencesIdentity
    ) throws -> AccountPreferencesPatchRequest? {
        guard let purchase = self.stylePreviewState.purchase else { throw CancellationError() }
        let cache = self.loadPersistedAccountPreferencesCache()
        let confirmed = self.mergingLatestReviewTiming(preferences: preferences, identity: identity, cache: cache)
        try self.storeCloudAccountPreferences(preferences: confirmed, identity: identity, cache: cache)
        let result = purchase.reconciled(with: self.accountPreferences)
        var next = self.stylePreviewState
        next.purchase = result.pending
        try self.persistStylePreview(next)
        if !result.conflicts.isEmpty {
            self.presentTechnicalError(LocalStoreError.validation(
                "Could not verify the purchased styles. Kept the account values for \(result.conflicts.joined(separator: ", ")). Review them in Settings."
            ))
        }
        var patch = result.pending?.selection?.accountPatch
        if patch?.aiChatSuggestionsEnabled == false {
            patch?.expectedSuggestionsRevision = purchase.expectedSuggestionsRevision
            patch?.legacySuggestionsSource = "checkout"
        }
        return patch
    }

    private func persistStylePreview(_ next: StylePreviewState) throws {
        guard let key = self.stylePreviewStorageKey else {
            throw LocalStoreError.uninitialized("Style preview account is unavailable")
        }
        guard next != self.stylePreviewState else { return }
        try self.writeStylePreview(next, forKey: key)
        self.stylePreviewState = next
        if next.active == nil {
            self.stylePreviewExpiryTask?.cancel()
            self.stylePreviewExpiryTask = nil
        }
    }

    private func writeStylePreview(_ state: StylePreviewState, forKey key: String) throws {
        if state == StylePreviewState() {
            self.userDefaults.removeObject(forKey: key)
        } else {
            self.userDefaults.set(try self.encoder.encode(state), forKey: key)
        }
    }

    func reloadStylePreview(identity: AccountPreferencesIdentity?) {
        guard let identity, let state = self.cloudSettings?.cloudState else {
            if self.stylePreviewStorageKey != nil { self.clearLoadedStylePreview() }
            return
        }
        let key = stylePreviewKey(identity: identity, state: state)
        guard self.stylePreviewStorageKey != key else { return }
        self.clearLoadedStylePreview()
        do {
            if let data = self.userDefaults.data(forKey: key) {
                self.stylePreviewState = try self.decoder.decode(StylePreviewState.self, from: data)
            }
            self.stylePreviewStorageKey = key
            if state == .linked {
                try self.transferMergedGuestStylePreview(to: identity)
            }
        } catch {
            self.captureAccountPreferencesSilentFailure(error: error, action: "style_preview", stage: "load")
        }
        self.refreshStylePreview()
    }

    private func transferMergedGuestStylePreview(to identity: AccountPreferencesIdentity) throws {
        guard case let .completed(completion)? = try self.loadPendingGuestUpgradeState(),
              completion.common.userId == identity.userId, completion.common.configurationMode == identity.configurationMode,
              completion.common.apiBaseUrl == identity.apiBaseUrl,
              let guestUserId = completion.guestUserId, !guestUserId.isEmpty else { return }
        let guestIdentity = AccountPreferencesIdentity(
            userId: guestUserId, configurationMode: identity.configurationMode, apiBaseUrl: identity.apiBaseUrl
        )
        let guestKey = stylePreviewKey(identity: guestIdentity, state: .guest)
        ApplePurchaseApprovals.shared.transfer(from: guestKey, to: stylePreviewKey(identity: identity, state: .linked))
        guard let data = self.userDefaults.data(forKey: guestKey) else { return }
        var merged = try self.decoder.decode(StylePreviewState.self, from: data)
        let linked = self.stylePreviewPurchaseCaptures
        let incoming = merged.captures.filter { guest in !linked.contains { $0.id == guest.id } }
        merged.captures = linked + incoming
        if !linked.isEmpty, !incoming.isEmpty { merged.clearDirectVerification() }
        try self.persistStylePreview(merged)
        self.userDefaults.removeObject(forKey: guestKey)
    }

    func eraseStylePreviewForCurrentIdentity() {
        if let identity = self.currentAccountPreferencesIdentity(), let state = self.cloudSettings?.cloudState {
            self.userDefaults.removeObject(forKey: stylePreviewKey(identity: identity, state: state))
        } else if let key = self.stylePreviewStorageKey {
            self.userDefaults.removeObject(forKey: key)
        }
        self.clearLoadedStylePreview()
    }

    func resetStylePreviewForCloudIdentityReset() {
        guard self.stylePreviewStorageKey != nil else { return }
        guard self.cloudSettings?.cloudState == .linked, !self.stylePreviewPurchaseCaptures.isEmpty else {
            self.eraseStylePreviewForCurrentIdentity()
            return
        }
        // StoreKit can finish before the entitlement pull. Only the checkout survives logout.
        do {
            var retained = StylePreviewState()
            retained.captures = self.stylePreviewPurchaseCaptures
            try self.persistStylePreview(retained)
        } catch {
            self.captureAccountPreferencesSilentFailure(error: error, action: "style_preview", stage: "logout")
        }
        self.clearLoadedStylePreview()
    }

    private func clearLoadedStylePreview() {
        self.stylePreviewExpiryTask?.cancel()
        self.stylePreviewExpiryTask = nil
        self.stylePreviewSaveId = nil
        self.stylePreviewStorageKey = nil
        self.stylePreviewState = StylePreviewState()
    }
}
