import Foundation

struct AIChatToolRunPostSyncWork: Equatable, Sendable {
    let scope: AIChatSessionScope
    let identity: AIChatToolRunPostSyncIdentity?
}

extension AIChatStore {
    func resetRunToolCallTracking() {
        self.runHadToolCalls = false
        self.pendingToolRunPostSync = false
        self.pendingToolRunPostSyncIdentity = nil
    }

    func markRunHadToolCalls() {
        self.markRunHadToolCalls(identity: self.activeRunId.map(AIChatToolRunPostSyncIdentity.run))
    }

    private func markRunHadToolCalls(identity: AIChatToolRunPostSyncIdentity?) {
        self.runHadToolCalls = true
        let nextIdentity = identity ?? self.pendingToolRunPostSyncIdentity
        let shouldPersist = self.pendingToolRunPostSync == false || self.pendingToolRunPostSyncIdentity != nextIdentity
        self.pendingToolRunPostSync = true
        self.pendingToolRunPostSyncIdentity = nextIdentity
        if shouldPersist {
            self.schedulePersistCurrentState()
        }
    }

    func markRunHadToolCallsFromMessages(messages: [AIChatMessage]) {
        if aiChatCurrentRunHasAssistantToolCalls(messages: messages) {
            self.markRunHadToolCalls()
        }
    }

    func markRunHadToolCallsFromSnapshot(
        activeRun: AIChatActiveRun?,
        messages: [AIChatMessage]
    ) {
        if let activeRun {
            if aiChatSnapshotRunHasToolCalls(activeRun: activeRun, messages: messages) {
                self.markRunHadToolCalls(identity: .run(activeRun.runId))
            }
        } else if let assistant = aiChatTerminalRunAssistantToolCallMessage(messages: messages) {
            let identity = assistant.itemId.map(AIChatToolRunPostSyncIdentity.assistantItem)
                ?? assistant.cursor.map(AIChatToolRunPostSyncIdentity.assistantCursor)
                ?? .assistantMessage(id: assistant.id, timestamp: assistant.timestamp)
            self.markRunHadToolCalls(identity: identity)
        }
    }

    func hasPendingToolRunPostSync() -> Bool {
        self.pendingToolRunPostSync
    }

    private func currentToolRunPostSyncWork() -> AIChatToolRunPostSyncWork? {
        guard self.hasPendingToolRunPostSync() else { return nil }
        return AIChatToolRunPostSyncWork(
            scope: self.currentSessionScope(),
            identity: self.pendingToolRunPostSyncIdentity
        )
    }

    func rememberDetachedToolRunPostSync() {
        if let work = self.currentToolRunPostSyncWork() {
            self.detachedToolRunPostSync[work.scope] = work
        }
    }

    func restoreDetachedToolRunPostSync() {
        guard let work = self.detachedToolRunPostSync.removeValue(forKey: self.currentSessionScope()) else { return }
        self.pendingToolRunPostSync = true
        self.pendingToolRunPostSyncIdentity = work.identity
        self.runHadToolCalls = true
    }

    func completeToolRunPostSyncAfterSuccess() {
        self.resetRunToolCallTracking()
    }

    private func completeToolRunPostSyncAfterSuccess(work: AIChatToolRunPostSyncWork) async {
        if self.currentToolRunPostSyncWork() == work {
            self.completeToolRunPostSyncAfterSuccess()
            self.schedulePersistCurrentState()
        }
        if self.detachedToolRunPostSync[work.scope] == work {
            self.detachedToolRunPostSync[work.scope] = nil
        }

        await self.waitForPendingStatePersistence(workspaceId: work.scope.workspaceId)
        if let current = self.currentToolRunPostSyncWork(), current.scope == work.scope {
            return
        }
        if self.detachedToolRunPostSync[work.scope] != nil {
            return
        }
        let persistedState = self.historyStore.loadState(workspaceId: work.scope.workspaceId)
        guard persistedState.chatSessionId == work.scope.sessionId,
              persistedState.pendingToolRunPostSync,
              persistedState.pendingToolRunPostSyncIdentity == work.identity else {
            return
        }

        var synchronizedState = AIChatPersistedState(
            messages: persistedState.messages,
            chatSessionId: persistedState.chatSessionId,
            lastKnownChatFeatures: persistedState.lastKnownChatFeatures,
            composerSuggestions: persistedState.composerSuggestions,
            pendingToolRunPostSync: false,
            pendingToolRunPostSyncIdentity: nil,
            requiresRemoteSessionProvisioning: persistedState.requiresRemoteSessionProvisioning,
            suppressDraftRestore: persistedState.suppressDraftRestore
        )
        synchronizedState.historyActivityAt = persistedState.historyActivityAt
        self.historyStore.saveStateSynchronously(workspaceId: work.scope.workspaceId, state: synchronizedState)
    }

    func syncLinkedDataAfterTerminalRunIfNeeded() {
        self.enqueueToolRunPostSyncAfterTerminal(identity: nil)
    }

    /// Enqueue only after a terminal event or a snapshot with no active run.
    func enqueueToolRunPostSyncAfterTerminal(identity: AIChatToolRunPostSyncIdentity?) {
        guard self.isLiveReconciliationPending == false, self.hasPendingToolRunPostSync() else {
            return
        }

        self.pendingToolRunPostSyncIdentity = identity ?? self.pendingToolRunPostSyncIdentity
        guard let work = self.currentToolRunPostSyncWork(),
              work != self.activeToolRunPostSyncWork, self.queuedToolRunPostSync.contains(work) == false else {
            return
        }

        self.queuedToolRunPostSync.append(work)
        self.startNextToolRunPostSync()
    }

    private func startNextToolRunPostSync() {
        guard self.activeToolRunPostSyncTask == nil else { return }
        let workspaceId = self.historyWorkspaceId()
        self.queuedToolRunPostSync.removeAll { $0.scope.workspaceId != workspaceId }
        guard self.queuedToolRunPostSync.isEmpty == false else { return }

        let work = self.queuedToolRunPostSync.removeFirst()
        self.activeToolRunPostSyncWork = work
        self.activeToolRunPostSyncTask = Task { @MainActor in
            defer {
                self.activeToolRunPostSyncTask = nil
                self.activeToolRunPostSyncWork = nil
                self.startNextToolRunPostSync()
            }

            do {
                guard self.historyWorkspaceId() == work.scope.workspaceId else { return }
                let linkedSession = try self.flashcardsStore.currentActiveCloudSessionForAI()
                let syncGeneration = self.flashcardsStore.cloudRuntime.syncGeneration
                self.flashcardsStore.refreshFirstCardAdditionOnboardingAfterCloudWrite(session: linkedSession)
                let syncResult = try await self.flashcardsStore.withCurrentCloudSession(
                    linkedSession: linkedSession,
                    syncGeneration: syncGeneration
                ) { session in
                    try await self.flashcardsStore.runFreshLinkedSyncAfterActiveSyncSettles(linkedSession: session)
                }
                // The rebuild can move the history scope, so settle this run first.
                await self.completeToolRunPostSyncAfterSuccess(work: work)
                try self.flashcardsStore.cloudRuntime.checkSyncGeneration(syncGeneration)
                try self.flashcardsStore.cloudRuntime.checkCurrentLinkedSyncSession(linkedSession: linkedSession)
                self.startApplyingLinkedSyncResult(syncResult: syncResult)
            } catch {
                guard isRequestCancellationError(error: error) == false,
                      self.historyWorkspaceId() == work.scope.workspaceId else { return }
                if self.currentToolRunPostSyncWork() == work {
                    self.schedulePersistCurrentState()
                }
                self.flashcardsStore.globalErrorMessage = Flashcards.errorMessage(error: error)
            }
        }
    }
}
