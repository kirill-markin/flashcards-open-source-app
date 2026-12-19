import Foundation

extension AIChatStore {
    func loadConversationSnapshot(
        session: CloudLinkedSession,
        sessionId: String?,
        resumeAttemptDiagnostics: AIChatResumeAttemptDiagnostics?
    ) async throws -> AIChatBootstrapResponse {
        if let selection = self.selectedHistorySession {
            try self.validateSelectedHistoryWorkspace(session: session)
            guard sessionId == selection.sessionId else {
                throw LocalStoreError.validation("AI chat snapshot requested a different session than \(selection.sessionId).")
            }
            return try await self.chatService.loadSnapshot(session: session, sessionId: selection.sessionId)
        }

        return try await self.chatService.loadBootstrap(
            session: session,
            sessionId: sessionId,
            limit: aiChatBootstrapPageLimit,
            resumeAttemptDiagnostics: resumeAttemptDiagnostics
        )
    }

    func startLinkedBootstrap(
        forceReloadState: Bool,
        resumeAttemptDiagnostics: AIChatResumeAttemptDiagnostics?
    ) {
        let requestSequence = self.beginBootstrapRequestSequence()
        if forceReloadState && self.selectedHistorySession == nil {
            self.historyStore.activateWorkspace(workspaceId: self.historyWorkspaceId())
            self.restorePersistedState(self.historyStore.loadState())
        }
        let resolvedSessionId = aiChatResolvedSessionId(
            workspaceId: self.historyWorkspaceId(),
            sessionId: self.chatSessionId
        )
        self.chatSessionId = resolvedSessionId
        self.conversationScopeId = resolvedSessionId
        self.bootstrapPhase = .loading
        self.lastBootstrapFailureWasRetryable = false

        let bootstrapContext = self.surfaceState.activeAccessContext ?? self.currentAccessContext()
        self.activeBootstrapTask = Task {
            defer {
                if self.isCurrentBootstrapRequest(sequence: requestSequence) {
                    self.activeBootstrapTask = nil
                }
            }

            do {
                let bootstrapResult = try await self.loadBootstrapWithBoundedRetry(
                    forceReloadState: forceReloadState,
                    resumeAttemptDiagnostics: resumeAttemptDiagnostics
                )
                guard self.isCurrentLinkedBootstrapRequest(
                    sequence: requestSequence,
                    accessContext: bootstrapContext
                ) else {
                    return
                }
                if bootstrapResult.requestedSessionId == nil
                    && bootstrapResult.response.sessionId != self.chatSessionId {
                    logAIChatStoreEvent(
                        action: "ai_bootstrap_switched_to_current_chat",
                        metadata: [
                            "previousSessionId": self.chatSessionId,
                            "sessionId": bootstrapResult.response.sessionId,
                        ]
                    )
                    guard try self.showCurrentChatMovingDraft(
                        staleSessionId: self.chatSessionId,
                        draft: self.currentComposerDraft(),
                        response: bootstrapResult.response
                    ) else { return }
                } else {
                    self.applyBootstrap(bootstrapResult.response)
                }
                self.bootstrapPhase = .ready
                self.lastBootstrapFailureWasRetryable = false
                self.attachBootstrapLiveIfNeeded(
                    response: bootstrapResult.response,
                    session: bootstrapResult.session,
                    resumeAttemptDiagnostics: resumeAttemptDiagnostics
                )
            } catch is CancellationError {
            } catch {
                if isAIChatRequestCancellationError(error: error) {
                    return
                }
                guard self.isCurrentLinkedBootstrapRequest(
                    sequence: requestSequence,
                    accessContext: bootstrapContext
                ) else {
                    return
                }
                if self.shouldPreservePendingLocalSessionDraftOnBootstrapFailure() == false {
                    self.messages = []
                    self.clearOptimisticOutgoingTurnState()
                    let resolvedSessionId = aiChatResolvedSessionId(
                        workspaceId: self.historyWorkspaceId(),
                        sessionId: self.chatSessionId
                    )
                    self.chatSessionId = resolvedSessionId
                    self.conversationScopeId = resolvedSessionId
                    self.applyComposerDraft(inputText: "", pendingAttachments: [], operation: .bootstrapReset)
                    self.schedulePersistCurrentDraftState()
                }
                self.transitionToIdle()
                self.activeAlert = nil
                self.repairStatus = nil
                self.lastBootstrapFailureWasRetryable = aiChatBootstrapShouldRetry(error: error)
                self.bootstrapPhase = .failed(
                    makeAIChatBootstrapErrorPresentation(
                        error: error,
                        showsLocalValidationMessage: self.flashcardsStore.isCloudSyncBlocked
                    )
                )
            }
        }
    }

    func reloadCanonicalConversationAfterAcceptedTerminalEnvelope() {
        let requestSequence = self.beginBootstrapRequestSequence()
        self.activeBootstrapTask = Task {
            defer {
                if self.isCurrentBootstrapRequest(sequence: requestSequence) {
                    self.activeBootstrapTask = nil
                }
            }

            do {
                let session = try await self.flashcardsStore.cloudSessionForAI()
                let requestedSessionId = try await self.ensureRemoteSessionIfNeeded(session: session)
                let response = try await self.loadConversationSnapshot(
                    session: session,
                    sessionId: requestedSessionId,
                    resumeAttemptDiagnostics: nil
                )
                guard self.isCurrentBootstrapRequest(sequence: requestSequence),
                      self.chatSessionId == requestedSessionId
                else {
                    return
                }
                try validateAIChatBootstrapSessionContract(
                    response: response,
                    requestedSessionId: requestedSessionId
                )
                self.applyBootstrap(response)
                self.attachBootstrapLiveIfNeeded(
                    response: response,
                    session: session,
                    resumeAttemptDiagnostics: nil
                )
            } catch is CancellationError {
            } catch {
                if isAIChatRequestCancellationError(error: error) {
                    return
                }
                guard self.isCurrentBootstrapRequest(sequence: requestSequence) else {
                    return
                }
                self.finalizeAcceptedTerminalEnvelopeWhilePreservingOptimisticTurn()
                self.showGeneralError(error: error)
            }
        }
    }

    func switchToCurrentChatAfterSessionNotCurrent(
        staleSessionId: String,
        draft: AIChatComposerDraft
    ) {
        let requestSequence = self.beginBootstrapRequestSequence()
        let accessContext = self.surfaceState.activeAccessContext ?? self.currentAccessContext()
        self.bootstrapPhase = .loading
        self.activeBootstrapTask = Task {
            defer {
                if self.isCurrentBootstrapRequest(sequence: requestSequence) {
                    self.activeBootstrapTask = nil
                }
            }

            do {
                let session = try await self.flashcardsStore.cloudSessionForAI()
                let response = try await self.loadConversationSnapshot(
                    session: session,
                    sessionId: nil,
                    resumeAttemptDiagnostics: nil
                )
                guard self.isCurrentLinkedBootstrapRequest(
                    sequence: requestSequence,
                    accessContext: accessContext
                ) else {
                    return
                }
                try validateAIChatBootstrapSessionContract(
                    response: response,
                    requestedSessionId: response.sessionId
                )

                guard try self.showCurrentChatMovingDraft(
                    staleSessionId: staleSessionId,
                    draft: draft,
                    response: response
                ) else { return }
                self.bootstrapPhase = .ready
                self.lastBootstrapFailureWasRetryable = false
                self.attachBootstrapLiveIfNeeded(
                    response: response,
                    session: session,
                    resumeAttemptDiagnostics: nil
                )
                self.showAlert(.generalError(title: aiChatSessionNotCurrentNotice(), message: ""))
            } catch is CancellationError {
            } catch {
                if isAIChatRequestCancellationError(error: error) {
                    return
                }
                guard self.isCurrentLinkedBootstrapRequest(
                    sequence: requestSequence,
                    accessContext: accessContext
                ) else {
                    return
                }
                self.bootstrapPhase = .ready
                self.showGeneralError(error: error)
            }
        }
    }

    private func showCurrentChatMovingDraft(
        staleSessionId: String,
        draft: AIChatComposerDraft,
        response: AIChatBootstrapResponse
    ) throws -> Bool {
        let workspaceId = self.historyWorkspaceId()
        let existing = self.historyStore.loadDraft(workspaceId: workspaceId, sessionId: response.sessionId)
        if response.sessionId != staleSessionId, !draft.isEmpty, !existing.isEmpty {
            self.historyStore.setDraftHistoryProvisioning(
                workspaceId: workspaceId, sessionId: response.sessionId, requiresProvisioning: false
            )
            self.moveToFreshDraft(staleSessionId: staleSessionId, draft: draft)
            return false
        }

        let restored = draft.isEmpty ? existing : draft
        self.persistDraftStateImmediately(workspaceId: workspaceId, sessionId: response.sessionId, draft: restored)
        guard self.historyStore.loadDraft(workspaceId: workspaceId, sessionId: response.sessionId) == restored else {
            throw CocoaError(.fileWriteUnknown)
        }
        self.chatSessionId = response.sessionId
        self.conversationScopeId = response.conversationScopeId
        self.applyBootstrap(response)
        self.applyComposerDraft(restored, operation: .restore)
        self.persistDraftRestoreSuppressionSynchronously(
            workspaceId: workspaceId,
            sessionId: response.sessionId,
            isSuppressed: false
        )
        self.persistStateSynchronously(state: self.currentPersistedState())
        if staleSessionId != response.sessionId, !draft.isEmpty {
            guard self.historyStore.loadState(workspaceId: workspaceId).chatSessionId == response.sessionId else {
                throw CocoaError(.fileWriteUnknown)
            }
            self.persistDraftStateImmediately(
                workspaceId: workspaceId, sessionId: staleSessionId,
                draft: AIChatComposerDraft(inputText: "", pendingAttachments: [])
            )
        }
        return true
    }

    /// The server's current chat is its newest unarchived one, so asking for it can return an older chat than the
    /// shown one only while the shown one is not yet provisioned there. A local run resumes its own session's stream,
    /// and a forced reload, such as after a rejected Stop, reloads the chat it was started for.
    private func shouldBootstrapCurrentChat(forceReloadState: Bool) -> Bool {
        let draft = self.currentComposerDraft()
        return self.selectedHistorySession == nil
            && forceReloadState == false
            && self.chatSessionId.isEmpty == false
            && self.requiresRemoteSessionProvisioning == false
            && self.composerPhase == .idle
            && self.activeRunId == nil
            && self.isLiveReconciliationPending == false
            && self.pendingToolRunPostSync == false
            && self.activeAttachmentTransferCount == 0
            && draft.isEmpty
            && draft.origin != .aiImport
    }

    private func shouldPreservePendingLocalSessionDraftOnBootstrapFailure() -> Bool {
        let draft = self.currentComposerDraft()
        if self.selectedHistorySession != nil || draft.origin == .aiImport {
            return true
        }
        return self.chatSessionId.isEmpty == false
            && self.conversationScopeId == self.chatSessionId
            && draft.isEmpty == false
    }

    // Recovery can begin after activation, while a task is queued or waiting to retry.
    func sessionForChatBootstrap() async throws -> CloudLinkedSession {
        try Task.checkCancellation()
        guard !self.flashcardsStore.deferChatRequestDuringGuestUpgrade(.bootstrap) else {
            self.bootstrapPhase = .ready
            throw CancellationError()
        }
        return try await self.flashcardsStore.cloudSessionForAI()
    }

    private func loadBootstrapWithBoundedRetry(
        forceReloadState: Bool,
        resumeAttemptDiagnostics: AIChatResumeAttemptDiagnostics?
    ) async throws -> AIChatBootstrapLoadResult {
        let loadsCurrentChat = self.shouldBootstrapCurrentChat(forceReloadState: forceReloadState)
        var attemptNumber = 0
        while true {
            do {
                let session = try await self.sessionForChatBootstrap()
                try Task.checkCancellation()
                let requestedSessionId: String?
                if loadsCurrentChat {
                    requestedSessionId = nil
                } else {
                    requestedSessionId = try await self.ensureRemoteSessionIfNeeded(session: session)
                }
                let bootstrap = try await self.loadConversationSnapshot(
                    session: session,
                    sessionId: requestedSessionId,
                    resumeAttemptDiagnostics: resumeAttemptDiagnostics
                )
                try validateAIChatBootstrapSessionContract(
                    response: bootstrap,
                    requestedSessionId: requestedSessionId ?? bootstrap.sessionId
                )
                return AIChatBootstrapLoadResult(
                    session: session,
                    response: bootstrap,
                    requestedSessionId: requestedSessionId
                )
            } catch {
                let nextAttemptNumber = attemptNumber + 1
                guard aiChatBootstrapAllowsRetry(nextAttemptNumber: nextAttemptNumber, error: error) else {
                    throw error
                }

                let delayNanoseconds = aiChatBootstrapRetryDelay(attemptIndex: attemptNumber)
                var metadata: [String: String] = [
                    "nextAttempt": String(nextAttemptNumber),
                    "delayNanoseconds": String(delayNanoseconds),
                    "error": Flashcards.errorMessage(error: error),
                    "errorType": String(reflecting: type(of: error)),
                ]
                if let resumeAttemptDiagnostics {
                    metadata["resumeAttempt"] = resumeAttemptDiagnostics.headerValue
                }
                for (key, value) in aiChatErrorLogMetadata(error: error) {
                    metadata[key] = value
                }
                logAIChatStoreEvent(action: "ai_bootstrap_retry_scheduled", metadata: metadata)
                attemptNumber = nextAttemptNumber
                try await Task.sleep(nanoseconds: delayNanoseconds)
            }
        }
    }
}
