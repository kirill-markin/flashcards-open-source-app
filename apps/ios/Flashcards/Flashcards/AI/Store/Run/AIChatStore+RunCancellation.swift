import Foundation

extension AIChatAlert {
    static var stopUnconfirmed: AIChatAlert {
        .generalError(
            title: aiSettingsLocalized("ai.error.title", "Error"),
            message: aiSettingsLocalized("ai.error.stopUnconfirmed", "Couldn't confirm that the response stopped.")
        )
    }
}

private enum AIChatStopReason: Sendable {
    case userRequest
    case cleanup
    case workspaceChange
}

private struct AIChatStopRequestContext: Sendable {
    let attemptId: UUID
    let scope: AIChatSessionScope
    let runId: String?
    let workspaceId: String?
    let cloudState: CloudAccountState?
    let reason: AIChatStopReason
}

func shouldAttemptRemoteAIChatStop(
    initialComposerPhase: AIChatComposerPhase,
    hadActiveSendTask: Bool,
    stopRunId: String?
) -> Bool {
    if aiChatNonEmptyRunId(runId: stopRunId) != nil {
        return true
    }

    if hadActiveSendTask {
        return true
    }

    switch initialComposerPhase {
    case .startingRun, .running:
        return true
    case .idle, .preparingSend, .stopping:
        return false
    }
}

func makeAIChatStopFailureMetadata(
    error: Error,
    sessionId: String,
    runId: String?,
    workspaceId: String?,
    cloudState: CloudAccountState?,
    configurationMode: CloudServiceConfigurationMode?
) -> [String: String] {
    var metadata: [String: String] = [
        "chatSessionId": sessionId,
        "failureKind": "stop_request_failed",
        "errorSummary": Flashcards.errorMessage(error: error)
    ]

    if let runId = aiChatNonEmptyRunId(runId: runId) {
        metadata["runId"] = runId
    }
    if let workspaceId, workspaceId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false {
        metadata["workspaceId"] = workspaceId
    }
    if let cloudState {
        metadata["cloudState"] = cloudState.rawValue
    }
    if let configurationMode {
        metadata["configurationMode"] = configurationMode.rawValue
    }

    if let diagnosticError = error as? any AIChatFailureDiagnosticProviding {
        let diagnostics = diagnosticError.diagnostics
        metadata["clientRequestId"] = diagnostics.clientRequestId
        metadata["stage"] = diagnostics.stage.rawValue
        metadata["errorKind"] = diagnostics.errorKind.rawValue
        if let backendRequestId = diagnostics.backendRequestId,
           backendRequestId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false {
            metadata["backendRequestId"] = backendRequestId
        }
        if let statusCode = diagnostics.statusCode {
            metadata["statusCode"] = String(statusCode)
        }
    }

    if let serviceError = error as? AIChatServiceError,
       case .invalidResponse(let errorDetails, _, _) = serviceError {
        if let backendCode = errorDetails.code,
           backendCode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false {
            metadata["backendCode"] = backendCode
        }
        if metadata["backendRequestId"] == nil,
           let backendRequestId = errorDetails.requestId,
           backendRequestId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false {
            metadata["backendRequestId"] = backendRequestId
        }
    }

    return metadata
}

/// A stop request the backend answers with 404 means the session it was asked to stop no longer
/// exists, which is the outcome the stop wanted. This happens routinely when a stale session is
/// stopped after a workspace switch or a guest-to-linked upgrade, so it is expected cleanup
/// rather than a failure worth reporting.
private func isExpectedStaleAIChatStopFailure(error: Error) -> Bool {
    guard let diagnosticError = error as? any AIChatFailureDiagnosticProviding else {
        return false
    }

    return diagnosticError.diagnostics.statusCode == 404
}

extension AIChatStore {
    func stopResponse() {
        guard self.canStopResponse else {
            return
        }
        self.cancelStreaming(reason: .userRequest)
    }

    func cancelStreaming() {
        self.cancelStreaming(reason: .cleanup)
    }

    private func cancelStreaming(reason: AIChatStopReason) {
        guard let context = self.prepareStreamingCancellationForRemoteStop(reason: reason) else {
            return
        }

        if let session = try? self.currentAIChatStopSession(context: context) {
            Task {
                await self.performRemoteAIChatStop(session: session, context: context)
            }
            return
        }

        Task {
            do {
                let session = try await self.flashcardsStore.cloudSessionForAI()
                try self.validateAIChatStopWorkspace(session: session, context: context)
                await self.performRemoteAIChatStop(session: session, context: context)
            } catch {
                self.handleFailedAIChatStop(error: error, context: context, session: nil)
                self.settleAIChatStopAttempt(context: context)
            }
        }
    }

    func stopStreamingForWorkspaceChange() async {
        guard let context = self.prepareStreamingCancellationForRemoteStop(reason: .workspaceChange) else {
            return
        }

        let session: CloudLinkedSession
        do {
            session = try self.currentAIChatStopSession(context: context)
        } catch {
            self.handleFailedAIChatStop(error: error, context: context, session: nil)
            self.settleAIChatStopAttempt(context: context)
            return
        }

        await self.performRemoteAIChatStop(session: session, context: context)
    }

    private func prepareStreamingCancellationForRemoteStop(
        reason: AIChatStopReason
    ) -> AIChatStopRequestContext? {
        let stopRunId = aiChatNonEmptyRunId(runId: self.activeRunId)
        let shouldAttemptRemoteStop = shouldAttemptRemoteAIChatStop(
            initialComposerPhase: self.composerPhase,
            hadActiveSendTask: self.activeSendTask != nil,
            stopRunId: stopRunId
        )
        self.activeSendTask?.cancel()
        self.activeSendTask = nil
        self.detachLiveStream()
        self.repairStatus = nil
        self.clearOptimisticAssistantStatusIfNeeded()

        let sessionId = aiChatResolvedSessionId(
            workspaceId: self.historyWorkspaceId(),
            sessionId: self.chatSessionId
        )
        self.chatSessionId = sessionId
        self.conversationScopeId = sessionId
        guard shouldAttemptRemoteStop else {
            self.transitionToIdle()
            return nil
        }
        guard sessionId.isEmpty == false else {
            self.transitionToIdle()
            self.schedulePersistCurrentState()
            return nil
        }

        let isKnownRunUserStop = reason == .userRequest && stopRunId != nil
        if isKnownRunUserStop || self.isLiveReconciliationPending {
            self.invalidateActiveBootstrapTask()
        }
        if isKnownRunUserStop {
            self.invalidateActivePassiveSnapshotRefreshTask()
        }

        return AIChatStopRequestContext(
            attemptId: self.transitionToStopping(runId: stopRunId),
            scope: self.currentSessionScope(),
            runId: stopRunId,
            workspaceId: self.currentAIChatStopWorkspaceId(),
            cloudState: self.flashcardsStore.cloudSettings?.cloudState,
            reason: reason
        )
    }

    private func currentAIChatStopWorkspaceId() -> String? {
        self.flashcardsStore.workspace?.workspaceId
            ?? self.flashcardsStore.cloudSettings?.activeWorkspaceId
            ?? self.flashcardsStore.cloudSettings?.linkedWorkspaceId
    }

    private func currentAIChatStopSession(context: AIChatStopRequestContext) throws -> CloudLinkedSession {
        let session = try self.flashcardsStore.currentActiveCloudSessionForAI()
        try self.validateAIChatStopWorkspace(session: session, context: context)
        return session
    }

    private func validateAIChatStopWorkspace(
        session: CloudLinkedSession,
        context: AIChatStopRequestContext
    ) throws {
        guard let workspaceId = context.workspaceId,
              workspaceId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        else {
            return
        }

        guard session.workspaceId == workspaceId else {
            throw LocalStoreError.validation(
                """
                AI chat stop workspace changed before the stop request could be prepared. \
                expectedWorkspaceId=\(workspaceId) \
                actualWorkspaceId=\(session.workspaceId)
                """
            )
        }
    }

    private func ownsAIChatStopAttempt(context: AIChatStopRequestContext) -> Bool {
        guard case .stopping(let runId, let attemptId) = self.runLifecycle else {
            return false
        }
        return attemptId == context.attemptId && runId == context.runId
    }

    private func matchesAIChatStopConversation(context: AIChatStopRequestContext) -> Bool {
        self.currentSessionScope() == context.scope
            && self.conversationScopeId == context.scope.sessionId
            && self.currentAIChatStopWorkspaceId() == context.workspaceId
    }

    private func settleAIChatStopAttempt(context: AIChatStopRequestContext) {
        if self.ownsAIChatStopAttempt(context: context) {
            self.transitionToIdle()
        }
        if self.matchesAIChatStopConversation(context: context) {
            self.schedulePersistCurrentState()
        }
    }

    private func handleFailedAIChatStop(
        error: Error,
        context: AIChatStopRequestContext,
        session: CloudLinkedSession?
    ) {
        logAIChatStoreEvent(
            action: "ai_stop_failed",
            metadata: makeAIChatStopFailureMetadata(
                error: error,
                sessionId: context.scope.sessionId,
                runId: context.runId,
                workspaceId: session?.workspaceId ?? context.workspaceId,
                cloudState: context.cloudState,
                configurationMode: session?.configurationMode
            )
        )

        guard context.reason == .userRequest,
              self.ownsAIChatStopAttempt(context: context),
              self.matchesAIChatStopConversation(context: context),
              self.hasExternalProviderConsent,
              let runId = context.runId,
              let activeRun = self.activeRunSession,
              activeRun.runId == runId,
              activeRun.sessionId == context.scope.sessionId,
              activeRun.conversationScopeId == self.conversationScopeId else {
            return
        }

        self.transitionToStreaming(activeRun: activeRun)
        self.activeResumeErrorAttemptSequence = nil
        self.showAlert(.stopUnconfirmed)
        if self.isLiveReconciliationPending {
            self.retryLiveConversationReconciliation()
        } else {
            self.attachActiveLiveStreamIfPossible()
        }
    }

    private func performRemoteAIChatStop(session: CloudLinkedSession, context: AIChatStopRequestContext) async {
        let shouldRefreshVisibleConversation = context.reason != .workspaceChange
        var receivedStopResponse = false
        defer {
            self.settleAIChatStopAttempt(context: context)
            if receivedStopResponse, shouldRefreshVisibleConversation,
               self.matchesAIChatStopConversation(context: context), self.isLiveReconciliationPending {
                self.retryLiveConversationReconciliation()
            }
        }

        do {
            let stopResponse = try await self.flashcardsStore.withCloudSessionPreservingStableContext(
                linkedSession: session
            ) { refreshedSession in
                try await self.chatService.stopRun(
                    session: refreshedSession,
                    sessionId: context.scope.sessionId,
                    runId: context.runId
                )
            }
            guard self.ownsAIChatStopAttempt(context: context),
                  self.matchesAIChatStopConversation(context: context) else {
                return
            }
            receivedStopResponse = true
            if stopResponse.stopped == false {
                self.transitionToIdle()
                if stopResponse.stillRunning == false {
                    self.enqueueToolRunPostSyncAfterTerminal(identity: nil, terminalRunId: context.runId)
                }
                if shouldRefreshVisibleConversation, self.isLiveReconciliationPending == false {
                    self.startLinkedBootstrap(forceReloadState: true, resumeAttemptDiagnostics: nil)
                }
                return
            }
            if stopResponse.stillRunning == false {
                self.finalizeStoppedAssistantMessageIfNeeded()
                self.activeStreamingMessageId = nil
                self.activeStreamingItemId = nil
                self.transitionToIdle()
                self.repairStatus = nil
                self.enqueueToolRunPostSyncAfterTerminal(identity: nil, terminalRunId: context.runId)
            }
        } catch {
            if isExpectedStaleAIChatStopFailure(error: error) == false {
                self.handleFailedAIChatStop(error: error, context: context, session: session)
            }
        }
    }
}

func isAIChatRequestCancellationError(error: Error) -> Bool {
    isRequestCancellationError(error: error)
}
