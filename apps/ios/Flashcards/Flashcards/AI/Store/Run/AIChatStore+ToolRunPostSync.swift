import Foundation

struct AIChatToolRunPostSyncWork: Hashable, Sendable {
    let scope: AIChatSessionScope
    let identity: AIChatToolRunPostSyncIdentity?
}

struct AIChatOriginalCardRun: Equatable {
    let runId: String
    let scope: AIChatSessionScope
    let identity: AppleSubscriptionIdentity
}

struct AIChatCardBatch: Equatable {
    let result: AIChatCardResult
    let work: AIChatToolRunPostSyncWork
    let identity: AppleSubscriptionIdentity
    var isReady = false
    var attemptedHint = false
}

struct AIChatTagBadgeRun: Sendable {
    let runId: String
    let sessionId: String
    let context: RecentTagBadgeContext
    var outputs: [String: (json: String, confirmedAt: Date)]

    func hasUnexpiredOutputs(now: Date) -> Bool {
        self.outputs.values.contains {
            dateByAddingMinutes(date: $0.confirmedAt, minutes: recentTagBadgeLifetimeMinutes) > now
        }
    }
}

private struct AIChatTagBadgeInsertResult: Decodable {
    struct Payload: Decodable {
        struct Row: Decodable {
            let cardId: String?

            enum CodingKeys: String, CodingKey {
                case cardId = "card_id"
            }
        }

        let workspaceId: String?
        let rowsOmitted: Bool?
        let statementType: String?
        let resource: String?
        let rows: [Row]?
        let statements: [Payload]?
    }

    let ok: Bool
    let tool: String?
    let data: Payload?
}

extension AIChatStore {
    private var lastTurnMessage: AIChatMessage? {
        // A guest quota refusal appends a local sign-in prompt after restoring the last accepted turn.
        self.messages.last { message in
            if message.role == .assistant, message.itemId == nil, message.content.count == 1,
               case .accountUpgradePrompt = message.content[0] { return false }
            return true
        }
    }

    var currentCardBatch: AIChatCardBatch? {
        guard let batch = self.cardBatch, batch.isReady, self.activeRunId == nil,
              batch.work.scope == self.currentSessionScope(),
              batch.identity == (try? self.flashcardsStore.appleSubscriptionIdentity()),
              batch.result.workspaceId == self.flashcardsStore.workspace?.workspaceId,
              let message = self.lastTurnMessage, message.role == .assistant, !message.isError, !message.isStopped,
              let itemId = message.itemId, batch.work.identity == .assistantItem(itemId) else { return nil }
        return batch
    }

    func prepareCardBatch(result: AIChatCardResult?, itemId: String?) {
        guard let result, let itemId, let run = self.originalCardRun, run.runId == result.runId,
              self.activeRunId == nil || self.activeRunId == result.runId, run.scope == self.currentSessionScope(),
              run.identity == (try? self.flashcardsStore.appleSubscriptionIdentity()),
              result.workspaceId == self.flashcardsStore.workspace?.workspaceId,
              let message = self.messages.last, message.role == .assistant, message.itemId == itemId,
              !message.isError, !message.isStopped else { return }
        self.originalCardRun = nil
        guard result.createdCardCount > 0 else { return }
        // Imports can confirm writes without rendering a tool call in the transcript.
        let work = AIChatToolRunPostSyncWork(scope: run.scope, identity: .assistantItem(itemId))
        self.markRunHadToolCalls(identity: work.identity)
        guard result.createdCardCount >= 5 else { return }
        self.cardBatch = AIChatCardBatch(result: result, work: work, identity: run.identity)
    }

    func resetRunToolCallTracking() {
        self.originalCardRun = nil
        self.cardBatch = nil
        self.completeToolRunPostSyncAfterSuccess()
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
        if activeRun == nil, let assistant = messages.last {
            self.prepareCardBatch(result: assistant.cardResult, itemId: assistant.itemId)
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
        self.runHadToolCalls = false
        self.pendingToolRunPostSync = false
        self.pendingToolRunPostSyncIdentity = nil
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
        guard self.activeRunId == nil else { return }
        self.enqueueToolRunPostSyncAfterTerminal(identity: nil, terminalRunId: nil)
    }

    /// Enqueue only after a terminal event or a snapshot with no active run.
    func enqueueToolRunPostSyncAfterTerminal(identity: AIChatToolRunPostSyncIdentity?, terminalRunId: String?) {
        guard self.isLiveReconciliationPending == false, self.hasPendingToolRunPostSync() else {
            return
        }

        let scope = self.currentSessionScope()
        let context = self.flashcardsStore.recentTagBadgeContext
        let now = Date()
        self.pendingTagBadgeRuns = self.pendingTagBadgeRuns.filter { _, run in
            run.context == context && run.hasUnexpiredOutputs(now: now)
        }
        self.pendingToolRunPostSyncIdentity = identity ?? self.pendingToolRunPostSyncIdentity
        if let run = self.recentTagBadgeRun, run.sessionId == scope.sessionId,
           run.context == context, terminalRunId == nil || terminalRunId == run.runId {
            self.recentTagBadgeRun = nil
            if run.hasUnexpiredOutputs(now: now), let work = self.currentToolRunPostSyncWork() {
                self.pendingTagBadgeRuns[work] = run
            }
        }
        guard let work = self.currentToolRunPostSyncWork(),
              work != self.activeToolRunPostSyncWork, !self.queuedToolRunPostSync.contains(work) else {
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
        let pendingBadges = self.pendingTagBadgeRuns.filter { $0.key.scope == work.scope }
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
                if self.cardBatch?.work == work, self.cardBatch?.identity.userId == linkedSession.userId,
                   self.cardBatch?.result.workspaceId == linkedSession.workspaceId {
                    self.cardBatch?.isReady = true
                }
                for (badgeWork, run) in pendingBadges where self.pendingTagBadgeRuns[badgeWork]?.runId == run.runId {
                    self.pendingTagBadgeRuns[badgeWork] = nil
                    if run.context == self.flashcardsStore.recentTagBadgeContext {
                        self.recordRecentTagBadgesAfterSync(run: run)
                    }
                }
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

    private func recordRecentTagBadgesAfterSync(run: AIChatTagBadgeRun) {
        guard run.hasUnexpiredOutputs(now: Date()) else { return }
        let store = self.flashcardsStore
        Task(priority: .utility) {
            let candidates = await Task.detached(priority: .utility) {
                var candidates: [String: ConfirmedRecentTagBadgeCandidate] = [:]
                let decoder = JSONDecoder()
                for output in run.outputs.values {
                    if output.json == "Interrupted before output was captured." { continue }
                    do {
                        let data = Data(output.json.utf8)
                        let result = try decoder.decode(AIChatTagBadgeInsertResult.self, from: data)
                        guard result.ok, result.tool == "sql_execute",
                              let payload = result.data, payload.workspaceId == run.context.scope.workspaceId,
                              payload.rowsOmitted != true else { continue }
                        let statements = payload.statementType == "batch" ? payload.statements ?? [] : [payload]
                        for statement in statements where statement.statementType == "insert"
                            && statement.resource == "cards" && statement.rowsOmitted != true {
                            for row in statement.rows ?? [] {
                                guard let cardId = row.cardId, UUID(uuidString: cardId) != nil else { continue }
                                let key = cardId.lowercased()
                                let confirmedAt = min(candidates[key]?.confirmedAt ?? output.confirmedAt, output.confirmedAt)
                                candidates[key] = ConfirmedRecentTagBadgeCandidate(candidate: .createdCard, confirmedAt: confirmedAt)
                            }
                        }
                    } catch {
                        reportRecentTagBadgeFailure(
                            error: error, workspaceId: run.context.scope.workspaceId,
                            accountId: run.context.scope.accountId, stage: "decode_chat_insert_result"
                        )
                    }
                }
                return candidates
            }.value
            store.submitRecentTagBadgeCandidates(context: run.context, candidates: candidates)
        }
    }
}
