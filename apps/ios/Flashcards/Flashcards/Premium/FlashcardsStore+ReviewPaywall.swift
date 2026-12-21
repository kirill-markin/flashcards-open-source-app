import Foundation

private let paywallStateUserDefaultsKey: String = "paywall-state-v1"

private struct PersistedPaywallState: Codable {
    let userId: String
    let apiBaseUrl: String
    let state: PaywallState
    let pending: [PaywallShownRequest]
}

private func paywallConfirmationRetryDelay(error: Error) -> UInt64? {
    if let cloudError = error as? CloudSyncError, case .invalidResponse(let details, let status) = cloudError {
        guard status == 408 || status == 429 || (500...599).contains(status) else { return nil }
        return details.retryAfterDelayNanoseconds ?? cloudSyncTransportRetryDelayNanoseconds
    }
    return isRetryableNetworkTransportFailure(error: error) ? cloudSyncTransportRetryDelayNanoseconds : nil
}

enum PaywallBlock: Equatable {
    case skipped(AnalyticsPaywallSkipReason)
    case failed(AnalyticsPaywallFailureReason)

    static func access(_ entitlement: CloudEntitlement?) -> Self {
        .skipped(entitlement == nil ? .notReady : .access)
    }

    static func claimError(_ error: Error) -> Self {
        if isRequestCancellationError(error: error) { return .skipped(.interrupted) }
        switch error {
        case AppleSubscriptionError.accountUnavailable: return .skipped(.notReady)
        case AppleSubscriptionError.identityChanged: return .skipped(.interrupted)
        default: break
        }
        switch flashcardsURLErrorCode(error: error, remainingDepth: 4) {
        case .notConnectedToInternet, .dataNotAllowed, .internationalRoamingOff: return .skipped(.offline)
        default: return .failed(.claim)
        }
    }
}

@MainActor
extension FlashcardsStore {
    func trackAppOpenBlock(_ block: PaywallBlock, request: PremiumPresentationRequest) {
        guard request.analyticsEntryPoint == .appOpen, let identity = request.identity,
              (try? self.appleSubscriptionIdentity()) == identity else { return }
        switch block {
        case .skipped(let reason):
            Analytics.track(.paywallSkipped(reason: reason, presentationId: request.id))
        case .failed(let reason):
            Analytics.track(.paywallFailed(reason: reason, presentationId: request.id))
        }
    }

    var hasSystemPromptForPaywall: Bool {
        self.pendingStoreReviewRequestAttempt != nil || self.feedbackPresentation != nil
            || self.pendingAutomaticFeedbackClaim != nil || self.isGuestSignInAfterReviewPromptPresented
            || self.activeCloudSignInSheetCount > 0 || self.accountDeletionState != .hidden
            || self.accountDeletionSuccessMessage != nil || self.reviewSubmissionFailure != nil
            || self.isReviewNotificationPrePromptPresented || self.isReviewHardReminderPresented
            || self.presentedTechnicalError != nil || self.cloudCredentialRecoveryState != nil
            || self.cloudSignInAttempt.credentialRecoveryPresentation != nil
    }

    func canClaimPaywall(_ opportunity: AutomaticPaywallOpportunity, identity: AppleSubscriptionIdentity) throws -> Bool {
        try self.paywallClaimBlock(opportunity, identity: identity) == nil
    }

    private func paywallClaimBlock(
        _ opportunity: AutomaticPaywallOpportunity, identity: AppleSubscriptionIdentity
    ) throws -> PaywallBlock? {
        guard !self.hasSystemPromptForPaywall, !self.isPremiumPresentationActive else { return .skipped(.otherPrompt) }
        guard self.cloudEntitlement?.isKnownFree == true else { return .access(self.cloudEntitlement) }
        guard identity.configurationMode == .official else { return .skipped(.notReady) }
        guard try self.appleSubscriptionIdentity() == identity else { return .skipped(.interrupted) }
        switch opportunity {
        case .appOpen:
            guard self.cachedAIChatStore?.currentCardBatch == nil else { return .skipped(.otherPrompt) }
            return try self.paywallHistoryBlock(.appOpen, identity: identity, now: Date())
        case .chatResult:
            return try self.paywallHistoryBlock(.chatResult, identity: identity, now: Date())
        }
    }

    private func paywallHistoryBlock(
        _ trigger: PaywallDisplayTrigger, identity: AppleSubscriptionIdentity, now: Date
    ) throws -> PaywallBlock? {
        let persisted = try self.loadPaywallState(identity: identity)
        guard persisted.state.allowsAutomaticOffer(now: now) else { return .skipped(.cooldown) }
        guard persisted.pending.isEmpty, trigger != .chatResult || persisted.state.chatResultShownAt == nil else {
            return .skipped(.notReady)
        }
        return nil
    }

    func canShowClaimedPaywall(_ claim: PaywallClaim, now: Date) -> Bool {
        self.claimedPaywallBlock(claim, now: now) == nil
    }

    func claimedPaywallBlock(_ claim: PaywallClaim, now: Date) -> PaywallBlock? {
        guard claim.expiresAt > now else { return .skipped(.expired) }
        guard let identity = claim.request.identity else { return .skipped(.notReady) }
        do {
            if claim.trigger == .appOpen, try self.appleSubscriptionIdentity() != identity { return .skipped(.interrupted) }
            return try self.paywallHistoryBlock(claim.trigger, identity: identity, now: now)
        } catch {
            self.capturePaywallStateFailure(error: error, stage: "check_claim_visibility")
            return .failed(.state)
        }
    }

    func claimPaywall(_ opportunity: AutomaticPaywallOpportunity, identity: AppleSubscriptionIdentity) async -> PaywallClaim? {
        let id = UUID()
        let entryPoint: AnalyticsPaywallEntryPoint
        switch opportunity {
        case .appOpen: entryPoint = .appOpen
        case .chatResult: entryPoint = .chatResult
        }
        let request = PremiumPresentationRequest(
            id: id, reason: .offerPreview, analyticsEntryPoint: entryPoint, identity: identity
        )
        let input: PaywallClaimRequest
        do {
            if let block = try self.paywallClaimBlock(opportunity, identity: identity) {
                self.trackAppOpenBlock(block, request: request)
                return nil
            }
            switch opportunity {
            case .appOpen:
                let state = try self.loadPaywallState(identity: identity).state
                input = PaywallClaimRequest(
                    presentationId: id, trigger: .appOpen, hasSystemPrompt: self.hasSystemPromptForPaywall,
                    hasCurrentChatResult: self.cachedAIChatStore?.currentCardBatch != nil, previousReviewDays: [],
                    localAppOpenShownAt: state.appOpenShownAt, localLastShownAt: state.lastShownAt,
                    timeZone: TimeZone.current.identifier, createdCardCount: nil
                )
            case .chatResult(let count):
                input = PaywallClaimRequest(
                    presentationId: id, trigger: .chatResult, hasSystemPrompt: self.hasSystemPromptForPaywall,
                    hasCurrentChatResult: nil, previousReviewDays: nil,
                    localAppOpenShownAt: nil, localLastShownAt: nil, timeZone: nil, createdCardCount: count
                )
            }
        } catch {
            self.capturePaywallStateFailure(error: error, stage: "check_eligibility")
            self.trackAppOpenBlock(.failed(.state), request: request)
            return nil
        }

        let expiry: Date?
        var serverDeclined = false
        do {
            expiry = try await self.withAppleSubscriptionSession(identity: identity) { session in
                let grantedUntil = try await CloudSyncTransport(session: .shared).claimPaywall(request: input, session: session)
                // The session wrapper checks cancellation again after the response.
                if grantedUntil == nil {
                    serverDeclined = true
                    self.trackAppOpenBlock(.skipped(.serverDeclined), request: request)
                } else if entryPoint == .appOpen, (try? self.appleSubscriptionIdentity()) == identity {
                    Analytics.track(.paywallEligible(presentationId: id))
                }
                return grantedUntil
            }
        } catch {
            self.releasePaywallClaim(request)
            self.capturePaywallStateFailure(error: error, stage: "claim")
            if !serverDeclined {
                self.trackAppOpenBlock(.claimError(error), request: request)
            }
            return nil
        }
        guard let expiry else { return nil }
        do {
            let block = try expiry > Date() ? self.paywallClaimBlock(opportunity, identity: identity) : .skipped(.expired)
            if let block {
                self.releasePaywallClaim(request)
                self.trackAppOpenBlock(block, request: request)
                return nil
            }
            return PaywallClaim(request: request, trigger: input.trigger, expiresAt: expiry)
        } catch {
            self.releasePaywallClaim(request)
            self.capturePaywallStateFailure(error: error, stage: "claim")
            self.trackAppOpenBlock(.failed(.state), request: request)
            return nil
        }
    }

    func releasePaywallClaim(_ request: PremiumPresentationRequest) {
        guard let identity = request.identity else { return }
        Task { @MainActor in
            do {
                try await self.withAppleSubscriptionSession(identity: identity) { session in
                    let transport = CloudSyncHTTPTransport(session: .shared, decoder: makeFlashcardsRemoteJSONDecoder())
                    try await transport.releasePaywallClaim(id: request.id, session: session)
                }
            } catch {
                self.capturePaywallStateFailure(error: error, stage: "release")
            }
        }
    }

    func recordActualPaywallShown(
        request: PremiumPresentationRequest, claim: PaywallClaim?, now: Date, timeZone: TimeZone
    ) {
        self.recordPaywallDisplay(request: request, claim: claim, now: now, timeZone: timeZone)
    }

    func recordChatHintShown(claim: PaywallClaim, createdCardCount: Int, now: Date) {
        let request = claim.request
        self.recordPaywallDisplay(request: request, claim: claim, now: now, timeZone: .current)
        Analytics.track(
            .paywallHintShown(
                presentationId: request.id, contentVersion: request.contentVersion, createdCardCount: createdCardCount
            ),
            screen: .ai
        )
    }

    private func recordPaywallDisplay(
        request: PremiumPresentationRequest, claim: PaywallClaim?, now: Date, timeZone: TimeZone
    ) {
        guard request.analyticsEntryPoint != nil, let identity = request.identity,
              (try? self.appleSubscriptionIdentity()) == identity else { return }
        do {
            let persisted = try self.loadPaywallState(identity: identity)
            let impression = PaywallShownRequest(
                presentationId: request.id,
                shownAt: formatIsoTimestamp(date: now),
                localDate: paywallLocalDate(now: now, timeZone: timeZone),
                timeZone: timeZone.identifier,
                reviewTrigger: claim?.trigger
            )
            try self.savePaywallState(PersistedPaywallState(
                userId: identity.userId,
                apiBaseUrl: identity.apiBaseUrl,
                state: persisted.state.recording(impression),
                pending: claim == nil ? persisted.pending + [impression] : persisted.pending
            ))
            if let claim {
                self.confirmPaywallClaim(impression, identity: identity, expiresAt: claim.expiresAt)
            } else {
                self.syncPaywallStateIfNeeded()
            }
        } catch {
            self.capturePaywallStateFailure(error: error, stage: "record_actual_display")
        }
    }

    // A manual price can reuse a hint's ID. Only the reserved display has a confirmation deadline.
    private func confirmPaywallClaim(_ impression: PaywallShownRequest, identity: AppleSubscriptionIdentity, expiresAt: Date) {
        Task { @MainActor in
            let transport = CloudSyncTransport(session: .shared)
            do {
                for attempt in 1...cloudSyncTransportMaxAttempts {
                    guard Date() < expiresAt else { return }
                    let state: PaywallState
                    do {
                        state = try await self.withAppleSubscriptionSession(identity: identity) { session in
                            guard Date() < expiresAt else { throw CancellationError() }
                            return try await transport.recordPaywallShown(request: impression, session: session)
                        }
                    } catch CloudSyncError.invalidResponse(let details, 409) where details.code == "PAYWALL_CLAIM_INVALID" {
                        return
                    } catch {
                        guard attempt < cloudSyncTransportMaxAttempts, !isRequestCancellationError(error: error),
                              let delay = paywallConfirmationRetryDelay(error: error),
                              Double(delay) / 1_000_000_000 < expiresAt.timeIntervalSinceNow else { throw error }
                        FlashcardsObservability.addBreadcrumb(.cloudRetry(CloudRetryObservation(
                            action: "paywall_claim_confirm_retry", scope: self.paywallObservationScope,
                            attempt: attempt, maxAttempts: cloudSyncTransportMaxAttempts, apiBaseUrl: identity.apiBaseUrl,
                            messageSummary: Flashcards.errorMessage(error: error), transportDiagnostics: nil
                        )))
                        try await Task.sleep(nanoseconds: delay)
                        continue
                    }
                    try self.mergePaywallServerState(state, acknowledgedId: nil, identity: identity)
                    return
                }
            } catch {
                self.capturePaywallStateFailure(error: error, stage: "confirm")
            }
        }
    }

    func syncPaywallStateIfNeeded() {
        guard self.activePaywallStateSyncTask == nil,
              let identity = try? self.appleSubscriptionIdentity() else { return }
        let syncId = UUID()
        self.paywallStateSyncId = syncId
        self.activePaywallStateSyncTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if self.paywallStateSyncId == syncId {
                    self.activePaywallStateSyncTask = nil
                    self.paywallStateSyncId = nil
                }
            }
            do {
                let transport = CloudSyncTransport(session: .shared, decoder: makeFlashcardsRemoteJSONDecoder())
                let remoteState = try await self.withAppleSubscriptionSession(identity: identity) { session in
                    try await transport.loadPaywallState(session: session)
                }
                try self.requireAppleSubscriptionIdentity(identity)
                try self.mergePaywallServerState(remoteState, acknowledgedId: nil, identity: identity)
                while let impression = try self.loadPaywallState(identity: identity).pending.first {
                    let response = try await self.withAppleSubscriptionSession(identity: identity) { session in
                        try await transport.recordPaywallShown(request: impression, session: session)
                    }
                    try self.requireAppleSubscriptionIdentity(identity)
                    try self.mergePaywallServerState(response, acknowledgedId: impression.presentationId, identity: identity)
                }
            } catch is CancellationError {
                return
            } catch {
                self.capturePaywallStateFailure(error: error, stage: "sync")
            }
        }
    }

    func transferGuestPaywallState(to session: CloudLinkedSession) {
        do {
            guard let data = self.paywallStateData else { return }
            let persisted = try self.decoder.decode(PersistedPaywallState.self, from: data)
            guard let guest = try self.loadGuestSessionForCurrentConfiguration(),
                  persisted.userId == guest.userId, persisted.apiBaseUrl == session.apiBaseUrl else { return }
            self.paywallStateSyncId = nil
            self.activePaywallStateSyncTask?.cancel()
            self.activePaywallStateSyncTask = nil
            try self.savePaywallState(PersistedPaywallState(
                userId: session.userId, apiBaseUrl: session.apiBaseUrl,
                state: persisted.state, pending: persisted.pending
            ))
        } catch {
            self.capturePaywallStateFailure(error: error, stage: "guest_upgrade")
        }
    }

    func clearPaywallStateForCloudIdentityReset() {
        self.paywallStateSyncId = nil
        self.activePaywallStateSyncTask?.cancel()
        self.activePaywallStateSyncTask = nil
        self.savedReviewPromptOpportunity = nil
        self.pendingStoreReviewRequestAttempt = nil
        self.paywallStateData = nil
    }

    private var paywallStateData: Data? {
        get {
            self.access(keyPath: \.paywallStateData)
            return self.userDefaults.data(forKey: paywallStateUserDefaultsKey)
        }
        set {
            self.withMutation(keyPath: \.paywallStateData) {
                self.userDefaults.set(newValue, forKey: paywallStateUserDefaultsKey)
            }
        }
    }

    private func loadPaywallState(identity: AppleSubscriptionIdentity) throws -> PersistedPaywallState {
        guard let data = self.paywallStateData else {
            return PersistedPaywallState(
                userId: identity.userId, apiBaseUrl: identity.apiBaseUrl,
                state: .empty, pending: []
            )
        }
        let persisted = try self.decoder.decode(PersistedPaywallState.self, from: data)
        guard persisted.userId == identity.userId, persisted.apiBaseUrl == identity.apiBaseUrl else {
            return PersistedPaywallState(
                userId: identity.userId, apiBaseUrl: identity.apiBaseUrl,
                state: .empty, pending: []
            )
        }
        _ = try persisted.state.validated()
        return persisted
    }

    private func savePaywallState(_ persisted: PersistedPaywallState) throws {
        self.paywallStateData = try self.encoder.encode(persisted)
    }

    private func mergePaywallServerState(
        _ state: PaywallState,
        acknowledgedId: UUID?,
        identity: AppleSubscriptionIdentity
    ) throws {
        let persisted = try self.loadPaywallState(identity: identity)
        try self.savePaywallState(PersistedPaywallState(
            userId: identity.userId,
            apiBaseUrl: identity.apiBaseUrl,
            state: persisted.state.merging(state),
            pending: persisted.pending.filter { $0.presentationId != acknowledgedId }
        ))
    }

    private var paywallObservationScope: IOSObservationScope {
        IOSObservationScope(
            feature: .subscription, userId: self.cloudSettings?.linkedUserId, workspaceId: self.workspace?.workspaceId,
            requestId: nil, clientRequestId: nil, sessionId: nil, runId: nil,
            cloudState: self.cloudSettings?.cloudState, configurationMode: try? self.currentCloudServiceConfiguration().mode
        )
    }

    func capturePaywallStateFailure(error: Error, stage: String) {
        if isRequestCancellationError(error: error) || isSilentlyIgnorableNetworkTransportFailure(error: error) {
            return
        }
        FlashcardsObservability.captureSilentFailure(
            error: error, scope: self.paywallObservationScope,
            action: "paywall_state", stage: stage,
            statusCode: nil, backendCode: nil, requestId: nil
        )
    }
}
