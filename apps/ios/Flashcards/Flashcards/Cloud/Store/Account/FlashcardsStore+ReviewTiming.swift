import Foundation
import Observation

enum ReviewTimingChange: Sendable {
    case reviewLaterEnabled(Bool)
    case delay(ReviewTimingDelay, seconds: Int)
}

enum ReviewTimingEditor: String, Codable, Sendable {
    case later
    case practice

    func control(for delay: ReviewTimingDelay) -> AnalyticsReviewTimingControl {
        switch delay {
        case .reviewLaterDelaySeconds: .reviewLater
        case .practiceAgainSeconds: .practiceAgain
        case .practiceHardSeconds: .practiceHard
        case .practiceGoodSeconds: .practiceGood
        case .practiceEasySeconds: .practiceEasy
        case .practiceLaterSeconds: self == .later ? .practiceLaterInLaterSettings : .practiceLaterInPracticeSettings
        }
    }
}

extension AccountPreferencesIdentity {
    var reviewTimingOwnerKey: String {
        self.configurationMode == .official ? "official|\(self.userId)" : self.storageKey
    }
}

struct PendingReviewTiming: Codable, Hashable, Sendable {
    private struct Edit<Value: Codable & Hashable & Sendable>: Codable, Hashable, Sendable {
        let id: UUID
        let order: UInt64?
        let value: Value
        let editor: ReviewTimingEditor?

        func newest(_ other: Self) -> Self {
            (self.order ?? 0) >= (other.order ?? 0) ? self : other
        }
    }

    let id: UUID
    private var enabled: Edit<Bool>?
    private var delays: [ReviewTimingDelay: Edit<Int>]

    init() {
        self.id = UUID()
        self.delays = [:]
    }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try fields.decode(UUID.self, forKey: .id)
        self.enabled = try fields.decodeIfPresent(Edit<Bool>.self, forKey: .enabled)
        self.delays = try fields.decode([ReviewTimingDelay: Edit<Int>].self, forKey: .delays)
        for (delay, edit) in self.delays {
            try delay.validate(seconds: edit.value)
        }
    }

    func staging(
        _ change: ReviewTimingChange, current: ReviewTimingPreferences, order: UInt64, editor: ReviewTimingEditor?
    ) throws -> Self? {
        var next = self
        switch change {
        case .reviewLaterEnabled(let enabled):
            guard enabled != current.reviewLaterEnabled else { return nil }
            next.enabled = Edit(id: UUID(), order: order, value: enabled, editor: editor)
        case .delay(let delay, let seconds):
            try delay.validate(seconds: seconds)
            guard seconds != current[keyPath: delay.keyPath] else { return nil }
            next.delays[delay] = Edit(id: UUID(), order: order, value: seconds, editor: editor)
        }
        return next
    }

    func applying(to preferences: ReviewTimingPreferences) -> ReviewTimingPreferences {
        var result = preferences
        if let enabled {
            result.reviewLaterEnabled = enabled.value
        }
        for (delay, edit) in self.delays {
            result[keyPath: delay.keyPath] = edit.value
        }
        return result
    }

    func acknowledging(in preferences: AccountPreferences) -> AccountPreferences {
        var confirmed = preferences
        confirmed.reviewTiming = self.applying(to: preferences.reviewTiming)
        confirmed.reviewTimingAcknowledgement = (.now, self.enabled?.value, self.delays.mapValues(\.value))
        return confirmed
    }

    func merging(_ other: Self) -> Self {
        var combined = self
        if let enabled = other.enabled {
            combined.enabled = self.enabled?.newest(enabled) ?? enabled
        }
        combined.delays.merge(other.delays) { $0.newest($1) }
        return combined
    }

    func confirmed(by preferences: ReviewTimingPreferences) -> Self {
        var confirmed = self
        if self.enabled?.value != preferences.reviewLaterEnabled {
            confirmed.enabled = nil
        }
        confirmed.delays = self.delays.filter { delay, edit in preferences[keyPath: delay.keyPath] == edit.value }
        return confirmed
    }

    // A user can edit the same field again, even back to the value in flight.
    func removing(_ sent: Self) -> Self? {
        var remaining = self
        if remaining.enabled == sent.enabled {
            remaining.enabled = nil
        }
        remaining.delays = self.delays.filter { sent.delays[$0.key] != $0.value }
        return remaining.enabled == nil && remaining.delays.isEmpty ? nil : remaining
    }

    func rolledBackActions(remaining: Self?) -> [AnalyticsReviewAction] {
        var actions: [AnalyticsReviewAction] = []
        if self.enabled?.editor != nil, remaining?.enabled == nil {
            actions.append(.toggleLater)
        }
        for (delay, edit) in self.delays where remaining?.delays[delay] == nil {
            if let editor = edit.editor {
                actions.append(.saveTiming(control: editor.control(for: delay)))
            }
        }
        return actions
    }

    var patch: AccountPreferencesPatchRequest {
        AccountPreferencesPatchRequest(
            reviewLaterEnabled: self.enabled?.value,
            reviewLaterDelaySeconds: self.delays[.reviewLaterDelaySeconds]?.value,
            practiceAgainSeconds: self.delays[.practiceAgainSeconds]?.value,
            practiceHardSeconds: self.delays[.practiceHardSeconds]?.value,
            practiceGoodSeconds: self.delays[.practiceGoodSeconds]?.value,
            practiceEasySeconds: self.delays[.practiceEasySeconds]?.value,
            practiceLaterSeconds: self.delays[.practiceLaterSeconds]?.value
        )
    }
}

@MainActor
extension FlashcardsStore {
    var reviewTiming: ReviewTimingPreferences {
        self.accountPreferences.reviewTiming
    }

    func updateReviewTiming(_ change: ReviewTimingChange, editor: ReviewTimingEditor) throws {
        try self.assertLocalOutboxMutationAllowedDuringPendingGuestUpgrade()
        let identity = self.currentAccountPreferencesIdentity()
        guard identity?.storageKey == self.accountPreferencesIdentityKey,
              let owner = identity?.reviewTimingOwnerKey ?? self.unlinkedReviewTimingOwner else {
            throw LocalStoreError.uninitialized("Review timing preferences are unavailable for this account")
        }

        var cache = self.loadPersistedAccountPreferencesCache()
        let previous = cache.pendingReviewTimingByOwner[owner]
        cache.reviewTimingEditOrder += 1
        guard let pending = try (previous ?? PendingReviewTiming()).staging(
            change, current: self.reviewTiming, order: cache.reviewTimingEditOrder,
            editor: self.isProductAnalyticsEnabled ? editor : nil
        ) else {
            return
        }
        cache.pendingReviewTimingByOwner[owner] = pending
        try self.savePersistedAccountPreferencesCache(cache)
        self.accountPreferences.reviewTiming = pending.applying(to: self.reviewTiming)
        if let identity {
            if previous == nil {
                self.retryReviewTimingOnSync(identity: identity, pendingId: pending.id)
            }
            Task { @MainActor in
                await self.pushPendingReviewTimingIfNeeded(identity: identity)
            }
        }
    }

    private var unlinkedReviewTimingOwner: String? {
        guard let settings = self.cloudSettings, settings.linkedUserId == nil,
              settings.cloudState == .disconnected || settings.cloudState == .linkingReady else { return nil }
        return self.installationReviewTimingKey
    }

    private var installationReviewTimingKey: String? {
        guard let installationId = self.cloudSettings?.installationId,
              let configuration = try? self.currentCloudServiceConfiguration() else { return nil }
        let server = configuration.mode == .official ? "official" : configuration.apiBaseUrl
        return "local|\(server)|\(installationId)"
    }

    private func pendingReviewTiming(
        cache: PersistedAccountPreferencesCache, identity: AccountPreferencesIdentity
    ) -> PendingReviewTiming? {
        let pending = cache.pendingReviewTimingByOwner[identity.reviewTimingOwnerKey]
        guard let localKey = self.installationReviewTimingKey,
              let local = cache.pendingReviewTimingByOwner[localKey] else { return pending }
        return pending?.merging(local) ?? local
    }

    func bindUnlinkedReviewTiming(to session: CloudLinkedSession) throws {
        guard let localKey = self.unlinkedReviewTimingOwner else { return }
        var cache = self.loadPersistedAccountPreferencesCache()
        guard let local = cache.pendingReviewTimingByOwner.removeValue(forKey: localKey) else { return }
        let configuration = try self.currentCloudServiceConfiguration()
        guard session.configurationMode == configuration.mode, session.apiBaseUrl == configuration.apiBaseUrl,
              session.userId.isEmpty == false else { throw CancellationError() }
        let identity = AccountPreferencesIdentity(
            userId: session.userId, configurationMode: session.configurationMode, apiBaseUrl: session.apiBaseUrl
        )
        let owner = identity.reviewTimingOwnerKey
        cache.pendingReviewTimingByOwner[owner] = cache.pendingReviewTimingByOwner[owner]?.merging(local) ?? local
        try self.savePersistedAccountPreferencesCache(cache)
    }

    func restorePendingReviewTiming(
        cache: PersistedAccountPreferencesCache, identity: AccountPreferencesIdentity?, previousIdentityKey: String?
    ) {
        guard let owner = identity?.reviewTimingOwnerKey ?? self.unlinkedReviewTimingOwner else { return }
        if let pending = cache.pendingReviewTimingByOwner[owner] {
            self.accountPreferences.reviewTiming = pending.applying(to: self.reviewTiming)
        }
        guard let identity, previousIdentityKey != identity.storageKey,
              let pending = self.pendingReviewTiming(cache: cache, identity: identity) else { return }
        self.retryReviewTimingOnSync(identity: identity, pendingId: pending.id)
        Task { @MainActor in
            await self.pushPendingReviewTimingIfNeeded(identity: identity)
        }
    }

    // A foreground app can reconnect through normal sync without another /me refresh.
    private func retryReviewTimingOnSync(identity: AccountPreferencesIdentity, pendingId: UUID) {
        let generation = self.accentColorIdentityGeneration
        withObservationTracking {
            _ = self.lastSuccessfulCloudSyncAt
            _ = self.accountPreferencesIdentityKey
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, self.accentColorIdentityGeneration == generation,
                      self.pendingReviewTiming(cache: self.loadPersistedAccountPreferencesCache(), identity: identity)?.id == pendingId else {
                    return
                }
                self.retryReviewTimingOnSync(identity: identity, pendingId: pendingId)
                await self.pushPendingReviewTimingIfNeeded(identity: identity)
            }
        }
    }

    func pushPendingReviewTimingIfNeeded(identity: AccountPreferencesIdentity) async {
        guard self.accountPreferencesIdentityKey == identity.storageKey,
              let installationId = self.cloudSettings?.installationId,
              self.pendingReviewTiming(cache: self.loadPersistedAccountPreferencesCache(), identity: identity) != nil else { return }
        let generation = self.accentColorIdentityGeneration
        let revision = self.cloudServerIdentityRevision
        await self.serializedAccountPreferencesUpdate {
            let updateGeneration = self.accountPreferencesRefreshGeneration
            @MainActor func isCurrent() -> Bool {
                self.accentColorIdentityGeneration == generation
                    && self.cloudServerIdentityRevision == revision
                    && self.cloudSettings?.installationId == installationId
                    && self.accountPreferencesRefreshGeneration == updateGeneration
                    && self.accountPreferencesIdentityKey == identity.storageKey
                    && self.currentAccountPreferencesIdentity() == identity
                    && self.isCloudCredentialRecoveryRequired == false
                    && self.isCustomGuestWorkspacePaused == false
                    && self.isGuestUpgradeBlockingLocalOutboxMutations == false
            }
            guard isCurrent(), self.pendingReviewTiming(
                cache: self.loadPersistedAccountPreferencesCache(), identity: identity
            ) != nil else { return }
            do {
                try await self.withAccountPreferencesSession { session in
                    guard isCurrent(), let requested = self.pendingReviewTiming(
                        cache: self.loadPersistedAccountPreferencesCache(), identity: identity
                    ) else { return }
                    try await self.deliverReviewTiming(requested, session: session, identity: identity, isCurrent: isCurrent)
                }
            } catch {
                guard isCurrent(), isRequestCancellationError(error: error) == false else { return }
                if isUnreadableReviewTimingResponse(error) {
                    self.presentTechnicalError(error)
                } else if isSilentlyIgnorableNetworkTransportFailure(error: error) == false {
                    self.captureAccountPreferencesSilentFailure(
                        error: error, action: "review_timing_push", stage: "pending_retry"
                    )
                }
            }
        }
    }

    private func deliverReviewTiming(
        _ requested: PendingReviewTiming, session: CloudLinkedSession, identity: AccountPreferencesIdentity,
        isCurrent: @MainActor () -> Bool
    ) async throws {
        @MainActor func requireOwner(_ userId: String) throws {
            guard isCurrent(), self.cloudRuntime.activeCloudSession()?.authorization == session.authorization else {
                throw CancellationError()
            }
            guard userId == identity.userId, session.configurationMode == identity.configurationMode,
                  session.apiBaseUrl == identity.apiBaseUrl,
                  session.authorization.isGuest == (self.cloudSettings?.cloudState == .guest) else {
                self.cloudRuntime.clearActiveCloudSessionIfMatchingStableContext(linkedSession: session)
                throw LocalStoreError.validation("Review timing credentials belong to a different account")
            }
        }

        try requireOwner(session.userId)
        let service = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
        // The linked user ID comes from local settings. Verify the actual token on every authorization attempt.
        @MainActor func reconcile(_ edits: PendingReviewTiming) async throws -> PendingReviewTiming? {
            let account = try await service.fetchCloudAccountContext(
                apiBaseUrl: session.apiBaseUrl, authorizationHeader: session.authorizationHeaderValue
            )
            try requireOwner(account.userId)
            return try self.reconcileVerifiedReviewTiming(edits, preferences: account.preferences, identity: identity)
        }

        guard let sent = try await reconcile(requested), isCurrent(),
              self.cloudRuntime.activeCloudSession()?.authorization == session.authorization else { return }
        let preferences: AccountPreferences
        do {
            preferences = try await service.updateAccountPreferences(
                apiBaseUrl: session.apiBaseUrl, authorizationHeader: session.authorizationHeaderValue, patch: sent.patch
            )
        } catch {
            guard isCurrent() else { return }
            if self.isCloudAccountDeletedError(error) { throw error }
            if isUnreadableReviewTimingResponse(error) {
                self.presentTechnicalError(error)
                _ = try await reconcile(sent)
            } else if isPermanentReviewTimingRejection(error) {
                self.rejectReviewTiming(sent, identity: identity, error: error)
            } else {
                throw error
            }
            return
        }
        guard isCurrent() else { return }
        guard sent.applying(to: preferences.reviewTiming) == preferences.reviewTiming else {
            let error = LocalStoreError.validation("The server did not store the requested review timing preferences")
            self.rejectReviewTiming(sent, identity: identity, error: error)
            return
        }
        var cache = self.loadPersistedAccountPreferencesCache()
        let owner = identity.reviewTimingOwnerKey
        cache.pendingReviewTimingByOwner[owner] = cache.pendingReviewTimingByOwner[owner]?.removing(sent)
        let latest = self.mergingLatestReviewTiming(preferences: preferences, identity: identity, cache: cache)
        try self.storeCloudAccountPreferences(preferences: sent.acknowledging(in: latest), identity: identity, cache: cache)
    }

    private func reconcileVerifiedReviewTiming(
        _ requested: PendingReviewTiming, preferences: AccountPreferences, identity: AccountPreferencesIdentity
    ) throws -> PendingReviewTiming? {
        var cache = self.loadPersistedAccountPreferencesCache()
        let confirmed = self.mergingLatestReviewTiming(preferences: preferences, identity: identity, cache: cache)
        let pending = self.pendingReviewTiming(cache: cache, identity: identity)
        let remaining = pending?.removing(requested.confirmed(by: confirmed.reviewTiming))
        if let localKey = self.installationReviewTimingKey {
            cache.pendingReviewTimingByOwner[localKey] = nil
        }
        cache.pendingReviewTimingByOwner[identity.reviewTimingOwnerKey] = remaining
        try self.storeCloudAccountPreferences(preferences: confirmed, identity: identity, cache: cache)
        return remaining
    }

    private func rejectReviewTiming(_ sent: PendingReviewTiming, identity: AccountPreferencesIdentity, error: Error) {
        var cache = self.loadPersistedAccountPreferencesCache()
        let owner = identity.reviewTimingOwnerKey
        guard let pending = cache.pendingReviewTimingByOwner[owner] else { return }
        let remaining = pending.removing(sent)
        guard remaining != pending else { return }
        cache.pendingReviewTimingByOwner[owner] = remaining
        do {
            try self.savePersistedAccountPreferencesCache(cache)
        } catch {
            self.presentTechnicalError(error)
            return
        }
        let confirmed = self.cachedAccountPreferences(cache: cache, identityKey: identity.storageKey)?.reviewTiming
            ?? ReviewTimingPreferences()
        self.accountPreferences.reviewTiming = remaining?.applying(to: confirmed) ?? confirmed
        for action in pending.rolledBackActions(remaining: remaining) {
            Analytics.track(.reviewActionFailed(action: action, reason: .serverError))
        }
        self.presentTechnicalError(error)
    }
}

private func isUnreadableReviewTimingResponse(_ error: Error) -> Bool {
    switch technicalErrorPresentationSource(error: error) {
    case CloudSyncError.invalidResponse(_, let status):
        return (200..<300).contains(status)
    case is DecodingError:
        return true
    default:
        return false
    }
}

private func isPermanentReviewTimingRejection(_ error: Error) -> Bool {
    guard case CloudSyncError.invalidResponse(_, let status) = technicalErrorPresentationSource(error: error) else {
        return false
    }
    return (400..<500).contains(status) && [401, 408, 409, 425, 429].contains(status) == false
}
