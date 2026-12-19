import Foundation

extension AIChatStore {
    func handleRuntimeEvent(
        _ event: AIChatRuntimeEvent,
        conversationId: String,
        tagBadgeContext: RecentTagBadgeContext?
    ) async {
        guard self.activeConversationId == conversationId else {
            return
        }

        switch event {
        case .accepted(let response):
            if response.accepted { self.resetRunToolCallTracking() }
            if response.accepted, response.deduplicated != true,
               self.preSendSnapshot(conversationId: conversationId)?.persistedState.chatSessionId == response.sessionId,
               let user = self.currentOptimisticOutgoingTurn()?.userMessage {
                self.rememberAcceptedHistoryTurn(sessionId: response.sessionId, user: user)
            }
            self.suppressDraftRestore = false
            self.persistDraftRestoreSuppressionSynchronously(
                workspaceId: self.historyWorkspaceId(),
                sessionId: response.envelope.sessionId.isEmpty ? nil : response.envelope.sessionId,
                isSuppressed: false
            )
            let reconciliation = self.acceptedEnvelopeReconciliation(
                for: response.envelope,
                conversationId: conversationId
            )

            if reconciliation == .preserveOptimisticMessages {
                self.applyAcceptedEnvelopeMetadata(response.envelope)
            } else if reconciliation == .reloadCanonicalConversation {
                self.reconcileStaleAcceptedTerminalEnvelope(response.envelope)
            } else {
                self.applyEnvelope(response.envelope)
            }
            self.recentTagBadgeRun = nil
            if response.accepted, response.deduplicated != true,
               let runId = response.acceptedRunId, UUID(uuidString: runId) != nil,
               response.activeRun == nil || response.activeRun?.runId == runId,
               let tagBadgeContext, tagBadgeContext == self.flashcardsStore.recentTagBadgeContext {
                if let identity = try? self.flashcardsStore.appleSubscriptionIdentity() {
                    self.originalCardRun = AIChatOriginalCardRun(
                        runId: runId, scope: self.currentSessionScope(), identity: identity
                    )
                }
                if response.activeRun != nil {
                    self.recentTagBadgeRun = AIChatTagBadgeRun(
                        runId: runId, sessionId: response.sessionId, context: tagBadgeContext, outputs: [:]
                    )
                }
            }
            if reconciliation != .reloadCanonicalConversation {
                self.markRunHadToolCallsFromSnapshot(
                    activeRun: response.activeRun,
                    messages: response.envelope.conversation.messages
                )
            }
            self.applyComposerDraft(inputText: "", pendingAttachments: [], operation: .sendAccepted)
            self.schedulePersistCurrentDraftState()
            self.persistStateSynchronously(state: self.currentPersistedState())
            self.repairStatus = nil
            if response.activeRun != nil {
                self.attachActiveLiveStreamIfPossible()
            } else if reconciliation == .reloadCanonicalConversation {
                self.clearPreSendSnapshot(conversationId: conversationId)
            } else {
                self.transitionToIdle()
                self.syncLinkedDataAfterTerminalRunIfNeeded()
                self.clearPreSendSnapshot(conversationId: conversationId)
            }
        case .liveEvent(let liveEvent):
            self.handleLiveEvent(liveEvent)
        case .appendAssistantAccountUpgradePrompt(let message, let buttonTitle):
            self.appendAssistantAccountUpgradePrompt(message: message, buttonTitle: buttonTitle)
        case .finish:
            self.repairStatus = nil
            self.clearOptimisticOutgoingTurnState()
            if self.activeConversationId == conversationId {
                self.transitionToIdle()
            }
        case .fail(let message):
            self.repairStatus = nil
            self.clearOptimisticOutgoingTurnState()
            self.showGeneralError(message: message)
            if self.activeConversationId == conversationId {
                self.transitionToIdle()
            }
        }
    }
}
