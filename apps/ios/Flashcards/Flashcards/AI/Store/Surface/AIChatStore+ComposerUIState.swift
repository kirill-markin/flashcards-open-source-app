import Foundation

extension AIChatStore {
    var canSendMessage: Bool {
        self.isChatInteractive
            && self.composerPhase == .idle
            && self.dictationState == .idle
            && self.hasExternalProviderConsent
            && self.isAIImportDraftBlocked == false
            && self.isLiveReconciliationPending == false
            && self.activeAttachmentTransferCount == 0
            && self.quotaSignIn == nil
            && (self.trimmedInputText().isEmpty == false || self.pendingAttachments.isEmpty == false)
    }

    var isAIImportDraftBlocked: Bool {
        self.currentComposerDraft().origin == .aiImport
            && (self.activeRunId != nil || self.hasOlderMessages || self.messages.contains { message in
                message.role == .user && (message.itemId != nil || message.cursor != nil)
            })
    }

    var canEditDraft: Bool {
        self.canEditDraftText
            && self.dictationState == .idle
    }

    /// Text editing intentionally stays available during dictation so the keyboard and cursor remain active.
    var canEditDraftText: Bool {
        guard self.isChatInteractive, self.quotaSignIn == nil,
              self.currentComposerDraft().aiImportRequestId == nil else {
            return false
        }
        if aiChatDictationStateKeepsDraftTextEditable(self.dictationState) {
            return true
        }
        return aiChatComposerPhaseAllowsDraftPreparation(self.composerPhase)
    }

    var canModifyDraftAttachments: Bool {
        self.canEditDraft && self.hasExternalProviderConsent && !self.flashcardsStore.isDrainingGuestChatAttachments
    }

    var canAttachToDraft: Bool {
        self.canModifyDraftAttachments
            && self.serverChatConfig.features.attachmentsEnabled
    }

    var canAttachCardToDraft: Bool {
        self.canModifyDraftAttachments
    }

    var canStartDictation: Bool {
        self.isChatInteractive
            && self.hasExternalProviderConsent
            && self.serverChatConfig.features.dictationEnabled
            && (self.selectedHistorySession == nil || self.requiresRemoteSessionProvisioning == false)
            && self.dictationState == .idle
            && self.currentComposerDraft().aiImportRequestId == nil
            && aiChatComposerPhaseAllowsDraftPreparation(self.composerPhase)
    }

    var canUseDictation: Bool {
        switch self.dictationState {
        case .idle:
            return self.canStartDictation
        case .recording:
            return self.isChatInteractive
        case .requestingPermission, .transcribing:
            return false
        }
    }

    var canStopResponse: Bool {
        self.isChatInteractive
            && (self.composerPhase == .startingRun || self.composerPhase == .running)
    }

    var canSwitchChat: Bool {
        guard self.dictationState == .idle, self.activeAttachmentTransferCount == 0 else {
            return false
        }
        switch self.composerPhase {
        case .idle: return true
        case .running, .stopping: return self.activeRunId != nil
        case .preparingSend, .startingRun: return false
        }
    }

    var canStartNewChat: Bool {
        guard self.hasExternalProviderConsent, self.canSwitchChat else {
            return false
        }
        if self.selectedHistorySession != nil && self.bootstrapFailurePresentation != nil {
            return true
        }
        return self.isChatInteractive && (
            self.messages.isEmpty == false
                || self.pendingAttachments.isEmpty == false
                || self.trimmedInputText().isEmpty == false
                || self.activeRunId != nil
        )
    }

    var shouldShowComposerAccessory: Bool {
        self.isChatInteractive || self.bootstrapPhase == .loading
    }

    var isComposerBusy: Bool {
        self.bootstrapPhase == .loading || self.composerPhase != .idle
    }

    var visibleComposerSuggestions: [AIChatComposerSuggestion] {
        guard self.canShowComposerSuggestions else {
            return []
        }
        return self.composerSuggestions
    }

    var canShowComposerSuggestions: Bool {
        guard self.areComposerSuggestionsEnabled, self.hasExternalProviderConsent else {
            return false
        }
        guard self.bootstrapPhase == .ready || self.bootstrapPhase == .loading else {
            return false
        }
        guard self.composerPhase == .idle else {
            return false
        }
        guard self.dictationState == .idle else {
            return false
        }
        guard self.pendingAttachments.isEmpty else {
            return false
        }
        return self.trimmedInputText().isEmpty
    }

    var isStreaming: Bool {
        self.composerPhase == .startingRun || self.composerPhase == .running || self.composerPhase == .stopping
    }

    var usesGuestAIRestrictions: Bool {
        self.flashcardsStore.cloudSettings?.cloudState != .linked
    }

    var isChatInteractive: Bool {
        self.bootstrapPhase == .ready
    }

    var bootstrapFailurePresentation: AIChatBootstrapErrorPresentation? {
        guard case .failed(let presentation) = self.bootstrapPhase else {
            return nil
        }

        return presentation
    }

    func appendAttachment(_ attachment: AIChatAttachment) {
        guard self.canAttachToDraft else {
            aiChatRemoveAttachmentFiles(attachments: [attachment])
            return
        }
        guard self.hasExternalProviderConsent else {
            aiChatRemoveAttachmentFiles(attachments: [attachment])
            self.showGeneralError(message: aiChatExternalProviderConsentRequiredMessage)
            return
        }

        self.pendingAttachments.append(attachment)
        self.trackAttachedFile(attachment)
    }

    @discardableResult
    func appendTransferredAttachments(_ attachments: [AIChatAttachment], scope: AIChatSessionScope) -> Bool {
        guard self.hasExternalProviderConsent else {
            aiChatRemoveAttachmentFiles(attachments: attachments)
            if scope == self.currentSessionScope() {
                self.showGeneralError(message: aiChatExternalProviderConsentRequiredMessage)
            }
            return false
        }

        if scope == self.currentSessionScope() {
            self.pendingAttachments.append(contentsOf: attachments)
        } else {
            var draft = self.historyStore.loadDraft(workspaceId: scope.workspaceId, sessionId: scope.sessionId)
            draft.pendingAttachments.append(contentsOf: attachments)
            self.persistDraftStateImmediately(workspaceId: scope.workspaceId, sessionId: scope.sessionId, draft: draft)
        }
        for attachment in attachments {
            self.trackAttachedFile(attachment)
        }
        return true
    }

    private func trackAttachedFile(_ attachment: AIChatAttachment) {
        guard case .localFile(let fileName, _, let sizeBytes) = attachment.payload else { return }
        let format: AnalyticsAttachmentFormat = attachment.isImage
            ? .image
            : AnalyticsAttachmentFormat(fileExtension: (fileName as NSString).pathExtension)
        Analytics.track(.fileAttached(origin: .chat, format: format, sizeBytes: sizeBytes), screen: .ai)
    }

    func applyComposerSuggestions(_ suggestions: [AIChatComposerSuggestion]) {
        self.composerSuggestions = suggestions
    }

    func applyComposerSuggestion(_ suggestion: AIChatComposerSuggestion) {
        guard self.areComposerSuggestionsEnabled else {
            return
        }
        guard self.canApplyComposerSuggestion else {
            return
        }

        let beforeCount = self.inputText.utf16.count
        let trimmedInputText = self.inputText.trimmingCharacters(in: .whitespacesAndNewlines)
        let afterCount = trimmedInputText.isEmpty
            ? suggestion.text.utf16.count
            : beforeCount + (self.inputText.hasSuffix(" ") ? 0 : 1) + suggestion.text.utf16.count
        self.recordComposerEditing(operation: .suggestion, phase: .before, beforeUTF16Count: beforeCount, afterUTF16Count: afterCount)
        defer {
            self.recordComposerEditing(operation: .suggestion, phase: .after, beforeUTF16Count: beforeCount, afterUTF16Count: self.inputText.utf16.count)
        }
        self.composerSelection = nil
        if trimmedInputText.isEmpty {
            self.inputText = suggestion.text
            return
        }

        let separator = self.inputText.hasSuffix(" ") ? "" : " "
        self.inputText += separator + suggestion.text
    }

    private var canApplyComposerSuggestion: Bool {
        if self.canEditDraft {
            return true
        }

        return self.canShowComposerSuggestions
    }

    func removeAttachment(id: String) {
        guard self.canModifyDraftAttachments else {
            return
        }
        let removedAttachments = self.pendingAttachments.filter { attachment in
            attachment.id == id
        }
        self.pendingAttachments.removeAll { attachment in
            attachment.id == id
        }
        aiChatRemoveAttachmentFiles(attachments: removedAttachments)
    }

    @discardableResult
    func consumeCompletedDictationTranscript(id: String) -> Bool {
        guard self.completedDictationTranscript?.id == id else {
            return false
        }

        self.completedDictationTranscript = nil
        return true
    }

    func applyPresentationRequest(request: AIChatPresentationRequest) -> Bool {
        switch request {
        case .createCard:
            guard self.canEditDraft else {
                return false
            }
            let beforeCount = self.inputText.utf16.count
            self.recordComposerEditing(operation: .createCard, phase: .before, beforeUTF16Count: beforeCount, afterUTF16Count: aiChatCreateCardDraftPrompt.utf16.count)
            self.composerSelection = nil
            self.inputText = aiChatCreateCardDraftPrompt
            self.composerSelection = self.composerEndSelection
            self.recordComposerEditing(operation: .createCard, phase: .after, beforeUTF16Count: beforeCount, afterUTF16Count: aiChatCreateCardDraftPrompt.utf16.count)
            return true
        case .createCatalogDeck(let request):
            return self.prepareCatalogAIDeckDraft(id: request.id, prompt: request.prompt)
        case .attachCard(let card):
            return self.prepareCardHandoff(card: card)
        }
    }

    func trimmedInputText() -> String {
        self.inputText.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

func aiChatComposerPhaseAllowsDraftPreparation(_ phase: AIChatComposerPhase) -> Bool {
    switch phase {
    case .idle, .running:
        return true
    case .preparingSend, .startingRun, .stopping:
        return false
    }
}

func aiChatDictationStateKeepsDraftTextEditable(_ state: AIChatDictationState) -> Bool {
    switch state {
    case .idle:
        return false
    case .requestingPermission, .recording, .transcribing:
        return true
    }
}
