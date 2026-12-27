import Foundation
import SwiftUI

extension AIChatStore {
    var composerEndSelection: TextSelection {
        let end = self.inputText.endIndex
        return TextSelection(range: end..<end)
    }

    func hasAppliedPresentationRequest(request: AIChatPresentationRequest) -> Bool {
        switch request {
        case .createCard:
            return self.inputText == aiChatCreateCardDraftPrompt
                && self.composerSelection == self.composerEndSelection
        case .createCatalogDeck(let request):
            return self.appliedCatalogAIDeckRequestID == request.id && self.inputText == request.prompt
        case .attachCard(let card):
            return aiChatPendingAttachmentsContainMatchingCard(
                pendingAttachments: self.pendingAttachments,
                card: card
            )
        }
    }

    func clearHistory() {
        guard self.canStartNewChat else {
            return
        }

        self.startFreshLocalSession(
            inputText: "",
            pendingAttachments: []
        )
    }

    func selectHistorySession(_ selection: AIChatHistorySelection) {
        let draft = self.historyStore.loadDraft(workspaceId: self.historyWorkspaceId(), sessionId: selection.sessionId)
        self.openHistorySession(sessionId: selection.sessionId, selection: selection, draft: draft)
        self.requiresRemoteSessionProvisioning = false
        self.startLinkedBootstrap(forceReloadState: false, resumeAttemptDiagnostics: nil)
    }

    func selectHistoryDraft(_ entry: AIChatDraftHistoryEntry, workspaceId: String) {
        let selection = AIChatHistorySelection(workspaceId: workspaceId, sessionId: entry.id)
        if entry.requiresRemoteSessionProvisioning == false {
            self.selectHistorySession(selection)
            return
        }

        let cloudState = self.currentAccessContext().cloudState
        let hasCloudWorkspace = cloudState == .guest || cloudState == .linked
        self.openHistorySession(sessionId: entry.id, selection: hasCloudWorkspace ? selection : nil, draft: entry.draft)
        self.requiresRemoteSessionProvisioning = true
        self.bootstrapPhase = .ready
        self.persistStateSynchronously(state: self.currentPersistedState())
    }

    private func openHistorySession(sessionId: String, selection: AIChatHistorySelection?, draft: AIChatComposerDraft) {
        self.persistDraftBeforeChangingChat()
        self.persistStateSynchronously(state: self.currentPersistedState())
        self.invalidatePendingNewSessionRequest()
        self.selectedHistorySession = selection
        self.resetConversation(sessionId: sessionId, draft: draft)
        self.restoreDetachedToolRunPostSync()
    }

    func finishArchivingHistorySession(scope: AIChatSessionScope) -> Bool {
        guard self.historyWorkspaceId() == scope.workspaceId else { return false }
        let exitsCurrentChat = self.currentSessionScope() == scope
        if exitsCurrentChat {
            self.startFreshLocalSession(inputText: "", pendingAttachments: [])
        }
        self.historyStore.setDraftHistoryProvisioning(
            workspaceId: scope.workspaceId,
            sessionId: scope.sessionId,
            requiresProvisioning: nil
        )
        return exitsCurrentChat
    }

    func prepareCardHandoff(card: AIChatCardReference) -> Bool {
        guard self.canAttachCardToDraft else {
            return false
        }

        let beforeCount = self.inputText.utf16.count
        self.recordComposerEditing(operation: .attachCard, phase: .before, beforeUTF16Count: beforeCount, afterUTF16Count: nil)
        defer {
            self.recordComposerEditing(operation: .attachCard, phase: .after, beforeUTF16Count: beforeCount, afterUTF16Count: self.inputText.utf16.count)
        }
        let attachment = AIChatAttachment(
            id: UUID().uuidString.lowercased(),
            payload: .card(card)
        )
        if aiChatPendingAttachmentsContainMatchingCard(
            pendingAttachments: self.pendingAttachments,
            card: card
        ) {
            self.schedulePersistCurrentDraftState()
            self.activeAlert = nil
            self.repairStatus = nil
            return true
        }
        if self.composerPhase == .running {
            self.pendingAttachments = aiChatPendingAttachmentsReplacingCard(
                pendingAttachments: self.pendingAttachments,
                attachment: attachment,
                cardId: card.cardId
            )
            self.schedulePersistCurrentDraftState()
            self.activeAlert = nil
            self.repairStatus = nil
            return true
        }

        let draft = AIChatComposerDraft(
            inputText: self.inputText,
            pendingAttachments: self.pendingAttachments
        )
        if self.chatSessionId.isEmpty && self.messages.isEmpty && draft.isEmpty && self.activeRunId == nil {
            self.startFreshLocalDraftSession(
                draft: AIChatComposerDraft(inputText: "", pendingAttachments: [attachment])
            )
            return true
        }
        if self.shouldAutoStartFreshLocalSession(persistedState: self.currentPersistedState()) {
            self.startFreshLocalDraftSession(
                draft: AIChatComposerDraft(inputText: "", pendingAttachments: [attachment])
            )
            return true
        }
        if aiChatShouldReuseCurrentSessionForHandoff(
            messages: self.messages,
            composerDraft: draft,
            composerPhase: self.composerPhase,
            activeRunId: self.activeRunId,
            currentSessionId: self.chatSessionId
        ) == false {
            self.startFreshLocalDraftSession(
                draft: AIChatComposerDraft(inputText: "", pendingAttachments: [attachment])
            )
            return true
        }

        self.applyComposerDraft(inputText: "", pendingAttachments: [attachment], operation: .attachCard)
        self.schedulePersistCurrentDraftState()
        self.activeAlert = nil
        self.repairStatus = nil
        return true
    }

    var hasUnsettledRun: Bool {
        self.composerPhase != .idle || self.activeRunId != nil || self.isLiveReconciliationPending
            || self.pendingToolRunPostSync || self.activeToolRunPostSyncTask != nil
    }

    var catalogDraftBlocker: AIChatCatalogDraftBlocker? {
        guard self.hasExternalProviderConsent else { return .consent }
        switch self.bootstrapPhase {
        case .loading: return .loadingChat
        case .failed: return .chatUnavailable
        case .ready: break
        }
        if self.activeBootstrapTask != nil { return .loadingChat }
        if self.isLiveReconciliationPending { return .retryLiveReconciliation }
        if self.composerPhase != .idle || self.activeRunId != nil { return .run }
        if self.activeToolRunPostSyncTask != nil { return .syncingRun }
        if self.pendingToolRunPostSync { return .retryRunSync }
        if self.activeAttachmentTransferCount > 0 { return .attachmentTransfer }
        if self.dictationState != .idle { return .dictation }
        if self.currentComposerDraft().isEmpty == false || self.completedDictationTranscript != nil {
            return .draft
        }
        return nil
    }

    func prepareCatalogAIDeckDraft(id: UUID, prompt: String) -> Bool {
        guard self.catalogDraftBlocker == nil, self.canEditDraft else {
            return false
        }

        let composerDraft = self.currentComposerDraft()
        let catalogDraft = AIChatComposerDraft(inputText: prompt, pendingAttachments: [])
        if self.hasOlderMessages == false,
           aiChatShouldReuseCurrentSessionForHandoff(
               messages: self.messages,
               composerDraft: composerDraft,
               composerPhase: self.composerPhase,
               activeRunId: self.activeRunId,
               currentSessionId: self.chatSessionId
           ) {
            self.applyComposerDraft(catalogDraft, operation: .draftReplacement)
            self.schedulePersistCurrentDraftState()
        } else {
            self.startFreshLocalDraftSession(draft: catalogDraft)
        }
        self.appliedCatalogAIDeckRequestID = id
        return true
    }

    func startFreshLocalDraftSession(draft: AIChatComposerDraft) {
        self.bootstrapPhase = .ready
        self.invalidatePendingNewSessionRequest()
        self.resetConversationForNewSession(
            sessionId: makeAIChatSessionId(),
            draft: draft
        )
        self.persistStateSynchronously(state: self.currentPersistedState())
    }

    func startFreshLocalSession(
        inputText: String,
        pendingAttachments: [AIChatAttachment]
    ) {
        self.startFreshLocalSession(
            draft: AIChatComposerDraft(inputText: inputText, pendingAttachments: pendingAttachments)
        )
    }

    func startFreshLocalSession(draft: AIChatComposerDraft) {
        self.bootstrapPhase = .ready
        self.startNewSession(
            sessionId: makeAIChatSessionId(),
            draft: draft
        )
        self.persistStateSynchronously(state: self.currentPersistedState())
    }

    func clearLocalHistory() {
        self.invalidatePendingNewSessionRequest()
        self.cancelPendingDraftPersistence()
        self.resetLocalHistoryState()
        let clearedState = AIChatPersistedState(
            messages: [],
            chatSessionId: self.chatSessionId,
            lastKnownChatFeatures: self.serverChatConfig.features,
            composerSuggestions: [],
            pendingToolRunPostSync: false
        )
        self.conversationScopeId = self.chatSessionId
        self.schedulePersistState(state: clearedState)
    }

    func prepareForWorkspaceChange() async {
        self.recentTagBadgeRun = nil
        self.pendingTagBadgeRuns.removeAll()
        self.invalidatePendingNewSessionRequest()
        self.prepareLocalHistoryStateReset()
        await self.stopStreamingForWorkspaceChange()
        self.resetLocalHistoryStateAfterStreamingStopped()
        self.bootstrapPhase = .loading
    }

    func refreshAccessContextIfNeeded() {
        self.activateAccessContext(
            force: false,
            nextAccessContext: self.currentAccessContext()
        )
    }

    func acceptExternalProviderConsent() {
        self.flashcardsStore.allowAIDataSharing(disclosure: .current())
    }

    func refreshExternalProviderConsentState() {
        if !self.hasExternalProviderConsent {
            self.cancelDictation()
        }
    }

    func updateSurface(activity: AIChatSurfaceActivity) {
        let previousActivity = self.surfaceState.activity
        let didAccessContextChange = previousActivity.accessContext != activity.accessContext
        let didVisibilityChange = previousActivity.isVisible != activity.isVisible
        let didBecomeVisible = previousActivity.isVisible == false && activity.isVisible
        let didBecomeHidden = previousActivity.isVisible && activity.isVisible == false
        self.surfaceState.activity = activity

        if didBecomeHidden || aiChatSurfaceShouldCancelDictation(activity: activity) {
            self.cancelDictation()
        }

        if didAccessContextChange {
            self.activateAccessContext(
                force: true,
                nextAccessContext: activity.accessContext
            )
        }

        if didBecomeVisible {
            let footprint = makeAIChatRenderFootprint(
                messages: self.messages,
                hasOlderMessages: self.hasOlderMessages
            )
            var metadata: [String: String] = [
                "messageCount": String(footprint.messageCount),
                "contentPartCount": String(footprint.contentPartCount),
                "renderedTextCharacterCount": String(footprint.renderedTextCharacterCount),
                "renderedTextUTF8ByteCount": String(footprint.renderedTextUTF8ByteCount),
                "largestRenderedTextPartCharacterCount": String(
                    footprint.largestRenderedTextPartCharacterCount
                ),
                "largestRenderedTextPartUTF8ByteCount": String(
                    footprint.largestRenderedTextPartUTF8ByteCount
                ),
                "hasOlderMessages": String(footprint.hasOlderMessages)
            ]
            if self.chatSessionId.isEmpty == false {
                metadata["chatSessionId"] = self.chatSessionId
            }
            if self.conversationScopeId.isEmpty == false {
                metadata["conversationScopeId"] = self.conversationScopeId
            }
            if let workspaceId = activity.workspaceId {
                metadata["workspaceId"] = workspaceId
            }
            if let cloudState = activity.cloudState {
                metadata["cloudState"] = cloudState.rawValue
            }
            logAIChatStoreEvent(
                action: AIChatLifecycleAction.aiChatRenderFootprint.rawValue,
                metadata: metadata
            )
        }

        if activity.isVisible && self.flashcardsStore.deferChatRequestDuringGuestUpgrade(.bootstrap) { return }

        if didVisibilityChange {
            self.setChatVisibility(isVisible: activity.isVisible)
        }

        if aiChatSurfaceShouldWarmUp(
            activity: activity,
            bootstrapPhase: self.bootstrapPhase,
            composerPhase: self.composerPhase
        ) && (didBecomeVisible || didAccessContextChange) {
            self.warmUpSessionIfNeeded()
        }

        if self.shouldRestartFailedBootstrapOnVisibleSurface(activity: activity) {
            self.retryLinkedBootstrap()
        }
    }

    func retryLinkedBootstrap() {
        if self.isLiveReconciliationPending {
            self.retryLiveConversationReconciliation()
            return
        }
        self.startLinkedBootstrap(forceReloadState: false, resumeAttemptDiagnostics: nil)
    }

    func shouldRestartFailedBootstrapOnVisibleSurface(activity: AIChatSurfaceActivity) -> Bool {
        guard activity.isVisible else {
            return false
        }
        guard case .failed = self.bootstrapPhase else {
            return false
        }
        guard self.lastBootstrapFailureWasRetryable else {
            return false
        }
        guard self.activeBootstrapTask == nil && self.activeNewSessionTask == nil else {
            return false
        }

        return true
    }

    func currentAccessContext() -> AIChatAccessContext {
        AIChatAccessContext(
            workspaceId: self.flashcardsStore.workspace?.workspaceId,
            cloudState: self.flashcardsStore.cloudSettings?.cloudState,
            linkedUserId: self.flashcardsStore.cloudSettings?.linkedUserId,
            activeWorkspaceId: self.flashcardsStore.cloudSettings?.activeWorkspaceId
        )
    }

    func currentCatalogDeckAccessContext() -> AICatalogDeckAccessContext {
        AICatalogDeckAccessContext(
            chatAccess: self.currentAccessContext(),
            cloudServerIdentityRevision: self.flashcardsStore.cloudServerIdentityRevision
        )
    }

    func currentSessionScope() -> AIChatSessionScope {
        AIChatSessionScope(workspaceId: self.historyWorkspaceId(), sessionId: self.chatSessionId)
    }

    func historyWorkspaceId() -> String? {
        makeAIChatHistoryScopedWorkspaceId(
            workspaceId: self.flashcardsStore.workspace?.workspaceId,
            cloudSettings: self.flashcardsStore.cloudSettings
        )
    }

    func activateAccessContext(force: Bool, nextAccessContext: AIChatAccessContext) {
        if self.surfaceState.activeAccessContext == nextAccessContext,
           force == false || self.selectedHistorySession != nil {
            return
        }

        if self.surfaceState.activeAccessContext != nextAccessContext {
            self.quotaRefusal = nil
            let context = self.flashcardsStore.recentTagBadgeContext
            if self.recentTagBadgeRun?.context != context {
                self.recentTagBadgeRun = nil
            }
            self.pendingTagBadgeRuns = self.pendingTagBadgeRuns.filter { $0.value.context == context }
        }
        let preservesActiveGuestSend = self.shouldPreserveActiveGuestSendDuringAccessContextChange(
            nextAccessContext: nextAccessContext
        )
        self.preserveDraftsForFirstGuestLink(
            nextAccessContext: nextAccessContext,
            activeSendSessionId: preservesActiveGuestSend ? self.chatSessionId : nil
        )
        if preservesActiveGuestSend {
            self.surfaceState.activeAccessContext = nextAccessContext
            self.invalidateActivePassiveSnapshotRefreshTask()
            self.historyStore.activateWorkspace(workspaceId: self.historyWorkspaceId())
            self.schedulePersistCurrentState()
            return
        }

        self.surfaceState.activeAccessContext = nextAccessContext
        self.invalidatePendingNewSessionRequest()
        self.invalidateActivePassiveSnapshotRefreshTask()
        self.invalidatePendingRemoteSessionProvisionRequest()
        self.invalidateActiveBootstrapTask()
        self.cancelStreaming()
        self.cancelDictation()
        self.historyStore.activateWorkspace(workspaceId: self.historyWorkspaceId())
        let persistedState = self.historyStore.loadState()
        self.selectedHistorySession = nil
        self.detachedToolRunPostSync.removeAll()
        self.restorePersistedState(persistedState)

        guard self.hasExternalProviderConsent, !self.flashcardsStore.deferChatRequestDuringGuestUpgrade(.bootstrap) else {
            self.bootstrapPhase = .ready
            return
        }

        self.startSessionForAccessContext(nextAccessContext, persistedState: persistedState)
    }

    private func startSessionForAccessContext(_ context: AIChatAccessContext, persistedState: AIChatPersistedState) {
        if self.shouldAutoStartFreshLocalSession(persistedState: persistedState) {
            self.startFreshLocalSession(
                inputText: "",
                pendingAttachments: []
            )
            return
        }

        if context.cloudState == .linked {
            self.startLinkedBootstrap(forceReloadState: false, resumeAttemptDiagnostics: nil)
            return
        }

        self.bootstrapPhase = .ready
        self.startPassiveSnapshotRefreshIfPossible()
    }

    func beginQuotaSignIn(requestId: UUID?, identity: AppleSubscriptionIdentity) {
        var draft = self.currentComposerDraft().withSelection(self.composerSelection)
        if !draft.isEmpty {
            if self.chatSessionId.isEmpty {
                self.prepareExplicitRemoteSessionProvisioning(sessionId: makeAIChatSessionId())
            }
            if draft.quota == nil {
                draft.quota = AIChatDraftQuota(id: UUID(), wasRefused: false, resumesHistory: false)
            }
            self.composerState.draft = draft
            self.schedulePersistCurrentDraftState()
        }
        self.quotaSignIn = AIChatQuotaSignIn(
            requestId: requestId, identity: identity, scope: self.currentSessionScope(), draftId: draft.quota?.id
        )
    }

    func finishQuotaSignIn() {
        defer { self.quotaSignIn = nil }
        guard let signIn = self.quotaSignIn, let id = signIn.draftId,
              signIn.identity == (try? self.flashcardsStore.appleSubscriptionIdentity()),
              signIn.scope == self.currentSessionScope(), self.currentComposerDraft().quota?.id == id else { return }
        self.composerSelection = self.currentComposerDraft().restoredSelection
    }

    func quotaDraftForGuestUpgrade(
        guestUserId: String?, guestWorkspaceId: String?, apiBaseUrl: String, configurationMode: CloudServiceConfigurationMode
    ) throws -> GuestUpgradeChatDraft? {
        guard let signIn = self.quotaSignIn, let id = signIn.draftId else { return nil }
        var draft = self.currentComposerDraft()
        guard signIn.identity.isGuest, signIn.identity == (try self.flashcardsStore.appleSubscriptionIdentity()),
              signIn.identity.userId == guestUserId, signIn.identity.apiBaseUrl == apiBaseUrl,
              signIn.identity.configurationMode == configurationMode, let guestWorkspaceId, !guestWorkspaceId.isEmpty,
              guestWorkspaceId == self.flashcardsStore.workspace?.workspaceId,
              signIn.scope == self.currentSessionScope(), !signIn.scope.sessionId.isEmpty,
              draft.quota?.id == id, !draft.isEmpty, self.composerPhase == .idle,
              self.activeAttachmentTransferCount == 0 else {
            throw LocalStoreError.validation(localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage())
        }
        draft.quota?.resumesHistory = !self.requiresRemoteSessionProvisioning
        self.composerState.draft = draft
        self.persistDraftStateImmediately(workspaceId: signIn.scope.workspaceId, sessionId: signIn.scope.sessionId, draft: draft)
        guard self.historyStore.loadDraft(workspaceId: signIn.scope.workspaceId, sessionId: signIn.scope.sessionId) == draft else {
            throw CocoaError(.fileWriteUnknown)
        }
        return GuestUpgradeChatDraft(guestWorkspaceId: guestWorkspaceId, sessionId: self.chatSessionId, draftId: id)
    }

    private func isGuestUpgradeDestination(_ link: PendingGuestUpgradeCompletedState, identity: AppleSubscriptionIdentity) -> Bool {
        !identity.isGuest && identity.userId == link.common.userId
            && identity.apiBaseUrl == link.common.apiBaseUrl && identity.configurationMode == link.common.configurationMode
            && self.flashcardsStore.workspace?.workspaceId == link.workspace.workspaceId
            && self.flashcardsStore.cloudSettings?.activeWorkspaceId == link.workspace.workspaceId
    }

    func restoreQuotaDraftAfterGuestUpgrade(_ link: PendingGuestUpgradeCompletedState) throws {
        guard let reference = link.common.chatDraft else { return }
        let identity = try self.flashcardsStore.appleSubscriptionIdentity()
        let workspaceId = link.workspace.workspaceId
        guard self.isGuestUpgradeDestination(link, identity: identity),
              let guestId = link.guestUserId, !guestId.isEmpty, !reference.guestWorkspaceId.isEmpty,
              !reference.sessionId.isEmpty else {
            throw LocalStoreError.validation(localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage())
        }
        let source = aiChatGuestHistoryWorkspaceId(userId: guestId, workspaceId: reference.guestWorkspaceId)
        var draft = self.historyStore.loadDraft(workspaceId: source, sessionId: reference.sessionId)
        // A replay after the first linked sync failed must leave an already moved or edited draft alone.
        guard draft.quota?.id == reference.draftId, !draft.isEmpty else { return }

        let destination = self.historyWorkspaceId()
        let sameConversation = guestId == identity.userId && reference.guestWorkspaceId == workspaceId
            && draft.quota?.resumesHistory == true
        let existing = self.historyStore.loadDraft(workspaceId: destination, sessionId: reference.sessionId)
        let reopen = sameConversation && (existing.isEmpty || existing == draft)
        let sessionId = reopen ? reference.sessionId : reference.draftId.uuidString.lowercased()
        draft.quota?.resumesHistory = reopen
        let saved = self.historyStore.loadDraft(workspaceId: destination, sessionId: sessionId)
        guard saved.isEmpty || saved == draft else { throw CocoaError(.fileWriteFileExists) }

        self.openHistorySession(sessionId: sessionId, selection: nil, draft: draft)
        self.requiresRemoteSessionProvisioning = !reopen
        self.persistDraftRestoreSuppressionSynchronously(workspaceId: destination, sessionId: sessionId, isSuppressed: false)
        self.historyStore.setDraftHistoryProvisioning(
            workspaceId: destination, sessionId: sessionId, requiresProvisioning: !reopen
        )
        // History selection normally preserves the default. Make this draft the linked default first.
        self.persistStateSynchronously(state: self.currentPersistedState())
        guard self.historyStore.loadDraft(workspaceId: destination, sessionId: sessionId) == draft,
              self.historyStore.loadState(workspaceId: destination).chatSessionId == sessionId else {
            throw CocoaError(.fileWriteUnknown)
        }
        self.persistDraftStateImmediately(
            workspaceId: source, sessionId: reference.sessionId, draft: AIChatComposerDraft(inputText: "", pendingAttachments: [])
        )
        self.bootstrapPhase = .ready
        if reopen {
            self.selectedHistorySession = AIChatHistorySelection(workspaceId: workspaceId, sessionId: sessionId)
        }
    }

    func refreshChatAfterGuestUpgrade(_ link: PendingGuestUpgradeCompletedState, deferred: Set<GuestUpgradeChatRequest>) {
        let context = self.currentAccessContext()
        guard !self.flashcardsStore.isCloudCredentialRecoveryRequired,
              let identity = try? self.flashcardsStore.appleSubscriptionIdentity(),
              self.isGuestUpgradeDestination(link, identity: identity),
              self.surfaceState.activeAccessContext == context else { return }

        guard let reference = link.common.chatDraft else {
            if deferred.contains(.bootstrap), self.hasExternalProviderConsent, self.composerPhase == .idle,
               self.activeBootstrapTask == nil, self.activeNewSessionTask == nil {
                self.startSessionForAccessContext(context, persistedState: self.currentPersistedState())
            }
            if deferred.contains(.usage) { self.refreshAIUsage() }
            return
        }
        guard let quota = self.currentComposerDraft().quota, quota.id == reference.draftId,
              self.chatSessionId == (quota.resumesHistory ? reference.sessionId : reference.draftId.uuidString.lowercased()) else {
            return
        }
        if quota.resumesHistory, self.hasExternalProviderConsent, !self.requiresRemoteSessionProvisioning,
           self.activeBootstrapTask == nil, self.composerPhase == .idle,
           self.selectedHistorySession == AIChatHistorySelection(
               workspaceId: link.workspace.workspaceId, sessionId: reference.sessionId
           ) {
            self.startLinkedBootstrap(forceReloadState: false, resumeAttemptDiagnostics: nil)
        }
        self.refreshAIUsage()
    }

    func shouldPreserveActiveGuestSendDuringAccessContextChange(
        nextAccessContext: AIChatAccessContext
    ) -> Bool {
        guard self.activeSendTask != nil else {
            return false
        }
        guard let activeAccessContext = self.surfaceState.activeAccessContext else {
            return false
        }
        guard activeAccessContext.cloudState != .linked else {
            return false
        }
        return nextAccessContext.cloudState == .guest
    }

    func restorePersistedState(_ persistedState: AIChatPersistedState) {
        self.invalidatePendingRemoteSessionProvisionRequest()
        self.messages = persistedState.messages
        self.serverChatConfig = aiChatServerConfig(lastKnownFeatures: persistedState.lastKnownChatFeatures)
        let resolvedSessionId = aiChatResolvedSessionId(
            workspaceId: self.historyWorkspaceId(),
            sessionId: persistedState.chatSessionId
        )
        self.chatSessionId = resolvedSessionId
        self.conversationScopeId = resolvedSessionId
        self.restoreHistoryActivity(state: persistedState)
        let persistedDraft = self.historyStore.loadDraft(
            workspaceId: self.historyWorkspaceId(),
            sessionId: resolvedSessionId.isEmpty ? nil : resolvedSessionId
        )
        let shouldSuppressDraftRestore = self.isDraftRestoreSuppressed(
            workspaceId: self.historyWorkspaceId(),
            sessionId: resolvedSessionId.isEmpty ? nil : resolvedSessionId,
            persistedState: persistedState
        )
        let restoredDraft = shouldSuppressDraftRestore
            ? AIChatComposerDraft(inputText: "", pendingAttachments: [])
            : persistedDraft
        self.applyComposerDraft(restoredDraft, operation: .restore)
        if restoredDraft.quota?.resumesHistory == true, self.flashcardsStore.cloudSettings?.cloudState == .linked,
           let workspaceId = self.flashcardsStore.workspace?.workspaceId {
            self.selectedHistorySession = AIChatHistorySelection(workspaceId: workspaceId, sessionId: resolvedSessionId)
        }
        self.applyComposerSuggestions(persistedState.composerSuggestions)
        self.suppressDraftRestore = false
        if shouldSuppressDraftRestore {
            var state = AIChatPersistedState(
                messages: persistedState.messages,
                chatSessionId: resolvedSessionId,
                lastKnownChatFeatures: persistedState.lastKnownChatFeatures,
                composerSuggestions: persistedState.composerSuggestions,
                pendingToolRunPostSync: persistedState.pendingToolRunPostSync,
                pendingToolRunPostSyncIdentity: persistedState.pendingToolRunPostSyncIdentity,
                requiresRemoteSessionProvisioning: persistedState.requiresRemoteSessionProvisioning,
                suppressDraftRestore: false
            )
            state.historyActivityAt = persistedState.historyActivityAt
            self.persistStateSynchronously(state: state)
        }
        self.persistDraftRestoreSuppressionSynchronously(
            workspaceId: self.historyWorkspaceId(),
            sessionId: resolvedSessionId.isEmpty ? nil : resolvedSessionId,
            isSuppressed: false
        )
        self.persistDraftStateImmediately(
            workspaceId: self.historyWorkspaceId(),
            sessionId: resolvedSessionId.isEmpty ? nil : resolvedSessionId,
            draft: restoredDraft
        )
        self.transitionToIdle()
        self.dictationState = .idle
        self.activeAlert = nil
        self.repairStatus = nil
        self.completedDictationTranscript = nil
        self.activeConversationId = nil
        self.hasOlderMessages = false
        self.oldestCursor = nil
        self.activeStreamingMessageId = nil
        self.activeStreamingItemId = nil
        self.optimisticOutgoingTurnState = restoredAIChatOptimisticOutgoingTurnState(
            messages: persistedState.messages
        )
        self.runHadToolCalls = persistedState.pendingToolRunPostSync
        self.pendingToolRunPostSync = persistedState.pendingToolRunPostSync
        self.pendingToolRunPostSyncIdentity = persistedState.pendingToolRunPostSyncIdentity
        self.activeResumeErrorAttemptSequence = nil
        self.activeLiveResumeAttemptSequence = nil
        self.requiresRemoteSessionProvisioning = persistedState.requiresRemoteSessionProvisioning
    }

    func canAutoStartFreshLocalSession() -> Bool {
        self.isChatInteractive
            && self.hasUnsettledRun == false
            && self.dictationState == .idle
            && self.activeAttachmentTransferCount == 0
            && self.activeSendTask == nil
            && self.activeDictationTask == nil
            && self.activeWarmUpTask == nil
            && self.activeBootstrapTask == nil
            && self.activeNewSessionTask == nil
    }

    func shouldAutoStartFreshLocalSession(persistedState: AIChatPersistedState) -> Bool {
        let draft = self.currentComposerDraft()
        guard self.selectedHistorySession == nil, self.canAutoStartFreshLocalSession(),
              draft.isEmpty, draft.origin != .aiImport else {
            return false
        }

        return aiChatShouldOpenFreshLocalSession(lastUserActivityAt: persistedState.lastUserActivityAt, now: Date())
    }

    func beginNewSessionRequestSequence() -> Int {
        self.activeNewSessionTask?.cancel()
        self.activeNewSessionTask = nil
        self.nextNewSessionRequestSequence += 1
        return self.nextNewSessionRequestSequence
    }

    func beginBootstrapRequestSequence() -> Int {
        self.activeBootstrapTask?.cancel()
        self.activeBootstrapTask = nil
        self.nextBootstrapRequestSequence += 1
        return self.nextBootstrapRequestSequence
    }

    func invalidateActiveBootstrapTask() {
        self.activeBootstrapTask?.cancel()
        self.activeBootstrapTask = nil
        self.nextBootstrapRequestSequence += 1
    }

    func beginPassiveSnapshotRefreshSequence() -> Int {
        self.activePassiveSnapshotRefreshTask?.cancel()
        self.activePassiveSnapshotRefreshTask = nil
        self.nextPassiveSnapshotRefreshSequence += 1
        return self.nextPassiveSnapshotRefreshSequence
    }

    func invalidateActivePassiveSnapshotRefreshTask() {
        self.activePassiveSnapshotRefreshTask?.cancel()
        self.activePassiveSnapshotRefreshTask = nil
        self.nextPassiveSnapshotRefreshSequence += 1
    }

    func isCurrentBootstrapRequest(sequence: Int) -> Bool {
        self.nextBootstrapRequestSequence == sequence
    }

    func isCurrentPassiveSnapshotRefresh(sequence: Int) -> Bool {
        self.nextPassiveSnapshotRefreshSequence == sequence
    }

    func isCurrentPassiveSnapshotRefreshRequest(
        sequence: Int,
        accessContext: AIChatAccessContext
    ) -> Bool {
        self.isCurrentPassiveSnapshotRefresh(sequence: sequence)
            && self.surfaceState.activeAccessContext == accessContext
    }

    func isCurrentLinkedBootstrapRequest(
        sequence: Int,
        accessContext: AIChatAccessContext
    ) -> Bool {
        self.isCurrentBootstrapRequest(sequence: sequence)
            && self.surfaceState.activeAccessContext == accessContext
    }

    func invalidatePendingNewSessionRequest() {
        self.activeNewSessionTask?.cancel()
        self.activeNewSessionTask = nil
        self.nextNewSessionRequestSequence += 1
    }

    func preemptPendingNewSessionProvisioningForForegroundSessionProvisioning(sessionId: String) {
        guard self.activeNewSessionTask != nil else {
            return
        }
        guard self.requiresRemoteSessionProvisioning else {
            return
        }
        guard sessionId.isEmpty == false else {
            return
        }
        guard self.chatSessionId == sessionId && self.conversationScopeId == sessionId else {
            return
        }

        self.invalidatePendingNewSessionRequest()
    }

    func isCurrentNewSessionRequest(
        sequence: Int,
        accessContext: AIChatAccessContext
    ) -> Bool {
        self.nextNewSessionRequestSequence == sequence
            && self.surfaceState.activeAccessContext == accessContext
    }

    func isCurrentNewSessionProvisioningRequest(
        sequence: Int,
        accessContext: AIChatAccessContext,
        sessionId: String
    ) -> Bool {
        self.isCurrentNewSessionRequest(
            sequence: sequence,
            accessContext: accessContext
        )
            && self.chatSessionId == sessionId
            && self.conversationScopeId == sessionId
            && self.activeSendTask == nil
            && self.activeDictationTask == nil
    }

    func resetLocalHistoryState() {
        self.prepareLocalHistoryStateReset()
        self.cancelStreaming()
        self.resetLocalHistoryStateAfterStreamingStopped()
    }

    private func prepareLocalHistoryStateReset() {
        self.invalidateActiveBootstrapTask()
        self.invalidateActivePassiveSnapshotRefreshTask()
        self.activeWarmUpTask?.cancel()
        self.activeWarmUpTask = nil
        self.invalidatePendingRemoteSessionProvisionRequest()
    }

    private func resetLocalHistoryStateAfterStreamingStopped() {
        self.selectedHistorySession = nil
        self.detachedToolRunPostSync.removeAll()
        self.cancelDictation()
        let resolvedSessionId = aiChatResolvedSessionId(
            workspaceId: self.historyWorkspaceId(),
            sessionId: ""
        )
        self.chatSessionId = resolvedSessionId
        self.conversationScopeId = resolvedSessionId
        self.applyComposerDraft(inputText: "", pendingAttachments: [], operation: .reset)
        self.schedulePersistCurrentDraftState()
        self.messages = []
        self.applyComposerSuggestions([])
        self.activeAlert = nil
        self.repairStatus = nil
        self.completedDictationTranscript = nil
        self.activeConversationId = nil
        self.hasOlderMessages = false
        self.oldestCursor = nil
        self.transitionToIdle()
        self.activeStreamingMessageId = nil
        self.activeStreamingItemId = nil
        self.clearOptimisticOutgoingTurnState()
        self.resetRunToolCallTracking()
        self.activeResumeErrorAttemptSequence = nil
        self.activeLiveResumeAttemptSequence = nil
        self.requiresRemoteSessionProvisioning = false
        self.lastBootstrapFailureWasRetryable = false
    }

    func resetConversationForNewSession(
        sessionId: String,
        inputText: String,
        pendingAttachments: [AIChatAttachment]
    ) {
        self.resetConversationForNewSession(
            sessionId: sessionId,
            draft: AIChatComposerDraft(inputText: inputText, pendingAttachments: pendingAttachments)
        )
    }

    private func resetConversationForNewSession(sessionId: String, draft: AIChatComposerDraft) {
        self.persistDraftBeforeChangingChat()
        self.selectedHistorySession = nil
        self.resetConversation(sessionId: sessionId, draft: draft)
        self.requiresRemoteSessionProvisioning = true
        self.schedulePersistCurrentState()
    }

    private func resetConversation(sessionId: String, draft: AIChatComposerDraft) {
        self.invalidateActiveBootstrapTask()
        self.invalidateActivePassiveSnapshotRefreshTask()
        self.activeWarmUpTask?.cancel()
        self.activeWarmUpTask = nil
        self.activeSendTask?.cancel()
        self.activeSendTask = nil
        self.invalidatePendingRemoteSessionProvisionRequest()
        self.detachLiveStream()
        self.cancelDictation()
        self.chatSessionId = sessionId
        self.conversationScopeId = sessionId
        self.applyComposerDraft(draft, operation: .reset)
        self.schedulePersistCurrentDraftState()
        self.messages = []
        self.applyComposerSuggestions([])
        self.activeAlert = nil
        self.repairStatus = nil
        self.completedDictationTranscript = nil
        self.activeConversationId = nil
        self.hasOlderMessages = false
        self.oldestCursor = nil
        self.transitionToIdle()
        self.activeStreamingMessageId = nil
        self.activeStreamingItemId = nil
        self.clearOptimisticOutgoingTurnState()
        self.resetRunToolCallTracking()
        self.activeResumeErrorAttemptSequence = nil
        self.activeLiveResumeAttemptSequence = nil
        self.pendingLiveReconciliationScope = nil
        self.suppressDraftRestore = false
        self.lastBootstrapFailureWasRetryable = false
    }

    func isConversationDirtyForPresentation() -> Bool {
        self.messages.isEmpty == false
            || self.trimmedInputText().isEmpty == false
            || self.pendingAttachments.isEmpty == false
            || self.composerPhase != .idle
    }

    private func persistDraftBeforeChangingChat() {
        self.rememberDetachedToolRunPostSync()
        self.preserveDepartingDraft(workspaceId: self.historyWorkspaceId())
    }

    private func preserveDepartingDraft(workspaceId: String?) {
        let previousDraft = self.currentComposerDraft()
        let isUnassigned = self.chatSessionId.isEmpty
        let sessionId = isUnassigned && previousDraft.isEmpty == false ? makeAIChatSessionId() : self.chatSessionId
        // An unconfirmed AI import send can have an empty composer while its retry draft remains on disk.
        if previousDraft.isEmpty == false || self.historyStore.loadDraft(
            workspaceId: workspaceId,
            sessionId: sessionId
        ).aiImportRequestId == nil {
            self.schedulePersistDraftState(
                workspaceId: workspaceId,
                sessionId: sessionId,
                draft: previousDraft
            )
        }
        let hasServerMessages = self.hasOlderMessages || self.messages.contains { message in
            message.itemId != nil || message.cursor != nil
        }
        if previousDraft.isEmpty == false && hasServerMessages == false {
            self.historyStore.setDraftHistoryProvisioning(
                workspaceId: workspaceId,
                sessionId: sessionId,
                requiresProvisioning: isUnassigned || self.requiresRemoteSessionProvisioning
            )
        }
    }

    private func preserveDraftsForFirstGuestLink(
        nextAccessContext: AIChatAccessContext,
        activeSendSessionId: String?
    ) {
        guard let link = self.flashcardsStore.preservedGuestWorkspaceLink,
              let previous = self.surfaceState.activeAccessContext,
              previous.workspaceId == link.sourceWorkspaceId,
              previous.linkedUserId == nil,
              nextAccessContext.cloudState == .guest,
              nextAccessContext.workspaceId == link.targetWorkspaceId,
              nextAccessContext.linkedUserId == link.userId else { return }
        let source = makeAIChatHistoryScopedWorkspaceId(workspaceId: link.sourceWorkspaceId, cloudSettings: nil)
        let destination = self.historyWorkspaceId()
        if activeSendSessionId == nil {
            self.preserveDepartingDraft(workspaceId: source)
        }
        for entry in self.historyStore.loadDraftHistory(workspaceId: source) where entry.id != activeSendSessionId {
            let destinationDraft = self.historyStore.loadDraft(workspaceId: destination, sessionId: entry.id)
            if destinationDraft.isEmpty {
                self.persistDraftStateImmediately(workspaceId: destination, sessionId: entry.id, draft: entry.draft)
                guard self.historyStore.loadDraft(workspaceId: destination, sessionId: entry.id) == entry.draft else {
                    continue
                }
                self.historyStore.setDraftHistoryProvisioning(
                    workspaceId: destination,
                    sessionId: entry.id,
                    requiresProvisioning: true
                )
            } else if destinationDraft != entry.draft {
                continue
            }
            self.persistDraftStateImmediately(
                workspaceId: source,
                sessionId: entry.id,
                draft: AIChatComposerDraft(inputText: "", pendingAttachments: [])
            )
        }
    }

    private func startNewSession(sessionId: String, draft: AIChatComposerDraft) {
        let requestSequence = self.beginNewSessionRequestSequence()
        let requestedAccessContext = self.surfaceState.activeAccessContext ?? self.currentAccessContext()
        self.resetConversationForNewSession(sessionId: sessionId, draft: draft)

        let task = Task {
            defer {
                if self.nextNewSessionRequestSequence == requestSequence {
                    self.activeNewSessionTask = nil
                }
            }

            do {
                let provisionedSessionId = try await self.provisionNewSessionWithBoundedBootstrapRetry(
                    sessionId: sessionId,
                    requestSequence: requestSequence,
                    accessContext: requestedAccessContext
                )
                guard self.isCurrentNewSessionProvisioningRequest(
                    sequence: requestSequence,
                    accessContext: requestedAccessContext,
                    sessionId: sessionId
                ) else {
                    return
                }
                guard provisionedSessionId == sessionId else {
                    throw LocalStoreError.validation(
                        "AI chat new session provisioning returned an unexpected session id. expected=\(sessionId) actual=\(provisionedSessionId)"
                    )
                }
            } catch is CancellationError {
            } catch {
                if isAIChatRequestCancellationError(error: error) {
                    return
                }
                guard self.isCurrentNewSessionProvisioningRequest(
                    sequence: requestSequence,
                    accessContext: requestedAccessContext,
                    sessionId: sessionId
                ) else {
                    return
                }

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

        self.activeNewSessionTask = task
    }

    private func provisionNewSessionWithBoundedBootstrapRetry(
        sessionId: String,
        requestSequence: Int,
        accessContext: AIChatAccessContext
    ) async throws -> String {
        var attemptNumber = 0
        while true {
            guard self.isCurrentNewSessionProvisioningRequest(
                sequence: requestSequence,
                accessContext: accessContext,
                sessionId: sessionId
            ) else {
                throw CancellationError()
            }

            do {
                let session = try await self.sessionForChatBootstrap()
                let provisionedSessionId = try await self.ensureRemoteSessionIfNeeded(session: session)
                guard self.isCurrentNewSessionProvisioningRequest(
                    sequence: requestSequence,
                    accessContext: accessContext,
                    sessionId: sessionId
                ) else {
                    throw CancellationError()
                }
                return provisionedSessionId
            } catch {
                if isAIChatRequestCancellationError(error: error) {
                    throw error
                }
                guard self.isCurrentNewSessionProvisioningRequest(
                    sequence: requestSequence,
                    accessContext: accessContext,
                    sessionId: sessionId
                ) else {
                    throw CancellationError()
                }

                let nextAttemptNumber = attemptNumber + 1
                guard aiChatBootstrapAllowsRetry(nextAttemptNumber: nextAttemptNumber, error: error) else {
                    throw error
                }

                let delayNanoseconds = aiChatBootstrapRetryDelay(attemptIndex: attemptNumber)
                logAIChatStoreEvent(
                    action: "ai_new_session_retry_scheduled",
                    metadata: aiChatNewSessionRetryLogMetadata(
                        sessionId: sessionId,
                        accessContext: accessContext,
                        nextAttemptNumber: nextAttemptNumber,
                        delayNanoseconds: delayNanoseconds,
                        error: error
                    )
                )
                attemptNumber = nextAttemptNumber
                try await Task.sleep(nanoseconds: delayNanoseconds)
            }
        }
    }

    func startPassiveSnapshotRefreshIfPossible() {
        guard self.hasExternalProviderConsent else {
            return
        }
        guard self.flashcardsStore.isCustomGuestWorkspacePaused == false else {
            return
        }

        let requestSequence = self.beginPassiveSnapshotRefreshSequence()
        let refreshAccessContext = self.surfaceState.activeAccessContext ?? self.currentAccessContext()
        let task = Task {
            defer {
                if self.isCurrentPassiveSnapshotRefresh(sequence: requestSequence) {
                    self.activePassiveSnapshotRefreshTask = nil
                }
            }

            var refreshedSessionId: String?
            do {
                guard self.isCurrentPassiveSnapshotRefreshRequest(
                    sequence: requestSequence,
                    accessContext: refreshAccessContext
                ) else {
                    throw CancellationError()
                }

                let session = try await self.sessionForChatBootstrap()
                guard self.isCurrentPassiveSnapshotRefreshRequest(
                    sequence: requestSequence,
                    accessContext: refreshAccessContext
                ) else {
                    throw CancellationError()
                }

                let sessionId = try await self.ensureRemoteSessionIfNeeded(session: session)
                refreshedSessionId = sessionId
                guard self.isCurrentPassiveSnapshotRefreshRequest(
                    sequence: requestSequence,
                    accessContext: refreshAccessContext
                ), self.chatSessionId == sessionId else {
                    throw CancellationError()
                }

                let refreshedBaselineState = self.currentPersistedState()
                let bootstrap = try await self.loadConversationSnapshot(
                    session: session,
                    sessionId: sessionId,
                    resumeAttemptDiagnostics: nil
                )
                guard self.isCurrentPassiveSnapshotRefreshRequest(
                    sequence: requestSequence,
                    accessContext: refreshAccessContext
                ), self.chatSessionId == sessionId,
                    self.currentPersistedState() == refreshedBaselineState else {
                    return
                }
                self.applyBootstrap(bootstrap)
                self.attachBootstrapLiveIfNeeded(
                    response: bootstrap,
                    session: session,
                    resumeAttemptDiagnostics: nil
                )
            } catch is CancellationError {
                return
            } catch {
                guard self.isCurrentPassiveSnapshotRefreshRequest(
                    sequence: requestSequence,
                    accessContext: refreshAccessContext
                ) else {
                    return
                }

                if self.shouldIgnoreAIChatPassiveSnapshotRefreshFailure(error: error) {
                    return
                }
                let diagnostics = (error as? any AIChatFailureDiagnosticProviding)?.diagnostics
                FlashcardsObservability.captureSilentFailure(
                    error: error,
                    scope: IOSObservationScope(
                        feature: .aiChat,
                        userId: nil,
                        workspaceId: self.flashcardsStore.workspace?.workspaceId,
                        requestId: diagnostics?.backendRequestId,
                        clientRequestId: diagnostics?.clientRequestId,
                        sessionId: refreshedSessionId,
                        runId: self.activeRunId,
                        cloudState: self.flashcardsStore.cloudSettings?.cloudState,
                        configurationMode: nil
                    ),
                    action: "ai_chat_passive_snapshot_refresh",
                    stage: diagnostics?.stage.rawValue ?? "refresh",
                    statusCode: diagnostics?.statusCode,
                    backendCode: nil,
                    requestId: diagnostics?.backendRequestId
                )
            }
        }
        self.activePassiveSnapshotRefreshTask = task
    }

    private func shouldIgnoreAIChatPassiveSnapshotRefreshFailure(error: Error) -> Bool {
        if isAIChatRequestCancellationError(error: error) {
            return true
        }
        if isSilentlyIgnorableNetworkTransportFailure(error: error) {
            return true
        }
        return self.isAIChatPassiveSnapshotRefreshBlockedGateFailure(error: error)
    }

    private func isAIChatPassiveSnapshotRefreshBlockedGateFailure(error: Error) -> Bool {
        guard case .blocked(let blockedMessage) = self.flashcardsStore.syncStatus else {
            return false
        }
        guard let localStoreError = error as? LocalStoreError else {
            return false
        }
        guard case .validation(let message) = localStoreError else {
            return false
        }
        return message == blockedMessage
    }
}

private func aiChatPendingAttachmentsContainMatchingCard(
    pendingAttachments: [AIChatAttachment],
    card: AIChatCardReference
) -> Bool {
    pendingAttachments.contains { attachment in
        guard case .card(let existingCard) = attachment.payload else {
            return false
        }

        return existingCard == card
    }
}

private func aiChatPendingAttachmentsReplacingCard(
    pendingAttachments: [AIChatAttachment],
    attachment: AIChatAttachment,
    cardId: String
) -> [AIChatAttachment] {
    var didReplaceCard = false
    var updatedAttachments: [AIChatAttachment] = pendingAttachments.map { pendingAttachment in
        guard case .card(let existingCard) = pendingAttachment.payload,
              existingCard.cardId == cardId
        else {
            return pendingAttachment
        }

        didReplaceCard = true
        return attachment
    }

    if didReplaceCard == false {
        updatedAttachments.append(attachment)
    }

    return updatedAttachments
}

private func aiChatNewSessionRetryLogMetadata(
    sessionId: String,
    accessContext: AIChatAccessContext,
    nextAttemptNumber: Int,
    delayNanoseconds: UInt64,
    error: Error
) -> [String: String] {
    var metadata: [String: String] = [
        "chatSessionId": sessionId,
        "nextAttempt": String(nextAttemptNumber),
        "delayNanoseconds": String(delayNanoseconds),
        "error": Flashcards.errorMessage(error: error),
        "errorType": String(reflecting: type(of: error))
    ]
    if let workspaceId = accessContext.workspaceId {
        metadata["workspaceId"] = workspaceId
    }
    if let cloudState = accessContext.cloudState {
        metadata["cloudState"] = cloudState.rawValue
    }
    for (key, value) in aiChatErrorLogMetadata(error: error) {
        metadata[key] = value
    }
    return metadata
}

private func aiChatSurfaceShouldCancelDictation(activity: AIChatSurfaceActivity) -> Bool {
    activity.isSceneActive == false || activity.isAITabSelected == false
}

private func aiChatSurfaceShouldWarmUp(
    activity: AIChatSurfaceActivity,
    bootstrapPhase: AIChatBootstrapPhase,
    composerPhase: AIChatComposerPhase
) -> Bool {
    guard activity.isVisible else {
        return false
    }
    guard activity.cloudState == .linked else {
        return false
    }
    guard bootstrapPhase == .ready else {
        return false
    }

    return composerPhase != .preparingSend && composerPhase != .startingRun
}
