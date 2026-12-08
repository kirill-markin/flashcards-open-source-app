import Foundation

struct PendingAutomaticFeedbackClaim {
    let request: FeedbackPromptEventRequest
    let service: any CloudSyncServing
    let session: CloudLinkedSession
}

@MainActor
extension FlashcardsStore {
    var isAutomaticFeedbackPromptBlockedByModal: Bool {
        self.isSavedReviewPromptSurfaceAvailable == false
            || self.isPremiumPresentationActive
            || self.pendingStoreReviewRequestAttempt != nil
            || self.feedbackPresentation != nil
            || self.isGuestSignInAfterReviewPromptPresented
            || self.activeCloudSignInSheetCount > 0
            || self.accountDeletionState != .hidden
            || self.accountDeletionSuccessMessage != nil
            || self.reviewSubmissionFailure != nil
            || self.isReviewNotificationPrePromptPresented
            || self.isReviewHardReminderPresented
    }

    func presentFeedbackSheet(trigger: FeedbackTrigger) {
        self.releasePendingAutomaticFeedbackClaim()
        self.feedbackPresentation = makeFeedbackPresentation(trigger: trigger, isTestPreview: false)
    }

    func presentAutomaticFeedbackPromptTestPreview() {
        self.releasePendingAutomaticFeedbackClaim()
        self.feedbackPresentation = makeFeedbackPresentation(trigger: .automatic, isTestPreview: true)
    }

    func dismissFeedbackSheet() {
        self.feedbackPresentation = nil
        self.releasePendingAutomaticFeedbackClaim()
    }

    private func releasePendingAutomaticFeedbackClaim() {
        guard let claim = self.pendingAutomaticFeedbackClaim else { return }
        self.pendingAutomaticFeedbackClaim = nil
        self.cancelAutomaticFeedbackPromptClaim(claim: claim)
    }

    func loadFeedbackDraftMessage() -> String {
        loadFeedbackDraft(
            identityKey: self.feedbackPromptIdentityKey,
            userDefaults: self.userDefaults
        )
    }

    func saveFeedbackDraftMessage(message: String) {
        saveFeedbackDraft(
            identityKey: self.feedbackPromptIdentityKey,
            message: message,
            userDefaults: self.userDefaults
        )
    }

    func submitFeedback(
        trigger: FeedbackTrigger,
        message: String
    ) async throws {
        let trimmedMessage = trimmedFeedbackMessage(message)
        guard trimmedMessage.isEmpty == false else {
            throw LocalStoreError.validation(
                aiSettingsLocalized("feedback.sheet.emptyMessageError", "Write feedback before sending.")
            )
        }
        guard trimmedMessage.count <= feedbackMessageMaximumCharacters else {
            throw LocalStoreError.validation(
                aiSettingsLocalizedFormat(
                    "feedback.sheet.messageTooLong",
                    "Keep feedback under %d characters.",
                    feedbackMessageMaximumCharacters
                )
            )
        }

        let now = Date()
        let request = makeFeedbackSubmissionRequest(
            workspaceId: self.workspace?.workspaceId,
            installationId: self.cloudSettings?.installationId,
            trigger: trigger,
            message: trimmedMessage,
            now: now
        )
        _ = try await self.withFeedbackCloudSession { cloudSyncService, session in
            try await cloudSyncService.submitFeedback(
                apiBaseUrl: session.apiBaseUrl,
                authorizationHeader: session.authorizationHeaderValue,
                request: request
            )
        }

        clearFeedbackDraft(
            identityKey: self.feedbackPromptIdentityKey,
            userDefaults: self.userDefaults
        )
        self.dismissFeedbackSheet()
        self.enqueueTransientBanner(banner: makeFeedbackSentBanner())
    }

    func presentAutomaticFeedbackPromptIfDue(
        settings: ReviewPromptSettings,
        counters: ReviewPromptCounters,
        now: Date,
        canPresent: () -> Bool
    ) async -> Bool {
        guard self.isAutomaticFeedbackPromptBlockedByModal == false,
              reviewPromptConfigAllows(
                settings: settings,
                counters: counters,
                lastShownAt: self.feedbackPromptState.lastAutomaticPromptShownAt,
                now: now
              ) else {
            return false
        }

        let presentation = makeFeedbackPresentation(trigger: .automatic, isTestPreview: false)
        guard self.cloudSettings?.cloudState == .linked else {
            self.feedbackPresentation = presentation
            return true
        }

        let identityKey = self.feedbackPromptIdentityKey
        let request = makeFeedbackPromptEventRequest(
            feedbackPromptEventId: presentation.id,
            workspaceId: self.workspace?.workspaceId,
            installationId: self.cloudSettings?.installationId,
            eventType: .automaticPromptClaimed,
            now: now
        )
        do {
            return try await self.withFeedbackCloudSession { service, session in
                guard self.feedbackPromptIdentityKey == identityKey, canPresent(), !Task.isCancelled else {
                    return false
                }
                let claim = PendingAutomaticFeedbackClaim(request: request, service: service, session: session)
                do {
                    let state = try await service.recordFeedbackPromptEvent(
                        apiBaseUrl: session.apiBaseUrl,
                        authorizationHeader: session.authorizationHeaderValue,
                        request: request
                    )
                    guard let granted = state.automaticPromptClaimGranted else {
                        throw LocalStoreError.validation("Feedback prompt claim response is missing its decision.")
                    }
                    guard granted else {
                        if self.feedbackPromptIdentityKey == identityKey, let timestamp = state.lastAutomaticPromptShownAt {
                            guard let shownAt = parseIsoTimestamp(value: timestamp) else {
                                throw LocalStoreError.validation("Feedback prompt claim returned an invalid showing date.")
                            }
                            self.updateFeedbackPromptState(
                                state: PersistedFeedbackPromptState(lastAutomaticPromptShownAt: shownAt)
                            )
                        }
                        return false
                    }
                    guard self.feedbackPromptIdentityKey == identityKey, canPresent(), !Task.isCancelled,
                          !self.isAutomaticFeedbackPromptBlockedByModal else {
                        self.cancelAutomaticFeedbackPromptClaim(claim: claim)
                        return false
                    }
                    self.pendingAutomaticFeedbackClaim = claim
                    self.feedbackPresentation = presentation
                    return true
                } catch {
                    self.cancelAutomaticFeedbackPromptClaim(claim: claim)
                    throw error
                }
            }
        } catch is CancellationError {
            return false
        } catch {
            self.captureFeedbackSilentFailure(
                error: error, action: "automatic_feedback_prompt_check", stage: "claim_prompt"
            )
            return false
        }
    }

    private func cancelAutomaticFeedbackPromptClaim(claim: PendingAutomaticFeedbackClaim) {
        let cancellation = makeFeedbackPromptEventRequest(
            feedbackPromptEventId: claim.request.feedbackPromptEventId,
            workspaceId: claim.request.workspaceId,
            installationId: claim.request.installationId,
            eventType: .automaticPromptClaimCancelled,
            now: Date()
        )
        Task { @MainActor [weak self] in
            do {
                _ = try await claim.service.recordFeedbackPromptEvent(
                    apiBaseUrl: claim.session.apiBaseUrl,
                    authorizationHeader: claim.session.authorizationHeaderValue,
                    request: cancellation
                )
            } catch {
                self?.captureFeedbackSilentFailure(
                    error: error, action: "automatic_feedback_prompt_check", stage: "cancel_prompt_claim"
                )
            }
        }
    }

    func clearFeedbackPromptState() {
        self.dismissFeedbackSheet()
        self.feedbackPromptState = makeDefaultFeedbackPromptState()
        clearFeedbackPromptPersistence(
            identityKey: self.feedbackPromptIdentityKey,
            userDefaults: self.userDefaults
        )
    }

    func clearAutomaticFeedbackPromptStateForTests() {
        self.updateFeedbackPromptState(state: makeDefaultFeedbackPromptState())
    }

    func reloadFeedbackPromptStateForCurrentIdentity() {
        self.feedbackPromptState = loadFeedbackPromptState(
            identityKey: self.feedbackPromptIdentityKey,
            userDefaults: self.userDefaults,
            decoder: self.decoder
        )
    }

    func recordAutomaticFeedbackPromptShownAfterPresentation(presentation: FeedbackPresentation) {
        guard presentation.trigger == .automatic, presentation.isTestPreview == false,
              self.feedbackPresentation?.id == presentation.id else { return }
        let claim = self.pendingAutomaticFeedbackClaim
        self.pendingAutomaticFeedbackClaim = nil
        let shownAt = Date()
        let identityKey = self.feedbackPromptIdentityKey
        self.updateFeedbackPromptState(state: PersistedFeedbackPromptState(lastAutomaticPromptShownAt: shownAt))
        let request = makeFeedbackPromptEventRequest(
            feedbackPromptEventId: presentation.id,
            workspaceId: claim == nil ? self.workspace?.workspaceId : claim?.request.workspaceId,
            installationId: claim == nil ? self.cloudSettings?.installationId : claim?.request.installationId,
            eventType: .automaticPromptShown,
            now: shownAt
        )
        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                if let claim {
                    _ = try await claim.service.recordFeedbackPromptEvent(
                        apiBaseUrl: claim.session.apiBaseUrl,
                        authorizationHeader: claim.session.authorizationHeaderValue,
                        request: request
                    )
                    return
                }
                guard self.feedbackPromptIdentityKey == identityKey else { return }
                _ = try await self.withFeedbackCloudSession { cloudSyncService, session in
                    guard self.feedbackPromptIdentityKey == identityKey else { throw CancellationError() }
                    return try await cloudSyncService.recordFeedbackPromptEvent(
                        apiBaseUrl: session.apiBaseUrl,
                        authorizationHeader: session.authorizationHeaderValue,
                        request: request
                    )
                }
            } catch is CancellationError {
                return
            } catch {
                self.captureFeedbackSilentFailure(
                    error: error,
                    action: "automatic_feedback_prompt_check",
                    stage: "record_prompt_shown"
                )
            }
        }
    }

    private func withFeedbackCloudSession<Result>(
        operation: @MainActor (any CloudSyncServing, CloudLinkedSession) async throws -> Result
    ) async throws -> Result {
        let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
        let session = try await self.cloudSessionForFeedback()
        return try await self.withCloudSessionPreservingStableContext(linkedSession: session) { refreshedSession in
            try await operation(cloudSyncService, refreshedSession)
        }
    }

    private func cloudSessionForFeedback() async throws -> CloudLinkedSession {
        try self.throwIfCloudCredentialRecoveryRequired()
        if case .blocked(let message) = self.syncStatus {
            throw LocalStoreError.validation(message)
        }
        if self.cloudSettings?.cloudState == .linked {
            if self.cloudRuntime.activeCloudSession() == nil {
                try await self.restoreCloudLinkFromStoredCredentials(trigger: self.manualCloudSyncTrigger(now: Date()))
            }

            return try await self.withAuthenticatedCloudSession { session in
                session
            }
        }

        let restoredGuestSession = try await self.restoreGuestCloudSessionIfNeeded(
            trigger: self.manualCloudSyncTrigger(now: Date())
        )
        return restoredGuestSession.session
    }

    private func updateFeedbackPromptState(state: PersistedFeedbackPromptState) {
        self.feedbackPromptState = state
        saveFeedbackPromptState(
            identityKey: self.feedbackPromptIdentityKey,
            state: state,
            userDefaults: self.userDefaults,
            encoder: self.encoder
        )
    }

    private var feedbackPromptIdentityKey: FeedbackPromptIdentityKey {
        makeFeedbackPromptIdentityKey(cloudSettings: self.cloudSettings)
    }

    private func captureFeedbackSilentFailure(
        error: Error,
        action: String,
        stage: String
    ) {
        let diagnostics = feedbackFailureDiagnostics(error: error)
        FlashcardsObservability.captureSilentFailure(
            error: error,
            scope: IOSObservationScope(
                feature: .feedback,
                userId: self.cloudSettings?.linkedUserId,
                workspaceId: self.workspace?.workspaceId,
                requestId: diagnostics.requestId,
                clientRequestId: nil,
                sessionId: nil,
                runId: nil,
                cloudState: self.cloudSettings?.cloudState,
                configurationMode: try? self.currentCloudServiceConfiguration().mode
            ),
            action: action,
            stage: stage,
            statusCode: diagnostics.statusCode,
            backendCode: diagnostics.backendCode,
            requestId: diagnostics.requestId
        )
    }
}

private struct FeedbackFailureDiagnostics {
    let statusCode: Int?
    let backendCode: String?
    let requestId: String?
}

private func feedbackFailureDiagnostics(error: Error) -> FeedbackFailureDiagnostics {
    if let syncError = error as? CloudSyncError {
        switch syncError {
        case .invalidResponse(let details, let statusCode):
            return FeedbackFailureDiagnostics(
                statusCode: statusCode,
                backendCode: details.code,
                requestId: details.requestId
            )
        case .invalidBaseUrl:
            return FeedbackFailureDiagnostics(statusCode: nil, backendCode: nil, requestId: nil)
        }
    }

    if let authError = error as? CloudAuthError {
        switch authError {
        case .invalidResponse(let details, let statusCode):
            return FeedbackFailureDiagnostics(
                statusCode: statusCode,
                backendCode: details.code,
                requestId: details.requestId
            )
        case .invalidBaseUrl, .invalidResponseBody:
            return FeedbackFailureDiagnostics(statusCode: nil, backendCode: nil, requestId: nil)
        }
    }

    if let guestAuthError = error as? GuestCloudAuthError {
        switch guestAuthError {
        case .invalidResponse(let details, let statusCode):
            return FeedbackFailureDiagnostics(
                statusCode: statusCode,
                backendCode: details.code,
                requestId: details.requestId
            )
        case .invalidBaseUrl, .invalidResponseBody:
            return FeedbackFailureDiagnostics(statusCode: nil, backendCode: nil, requestId: nil)
        }
    }

    return FeedbackFailureDiagnostics(statusCode: nil, backendCode: nil, requestId: nil)
}
