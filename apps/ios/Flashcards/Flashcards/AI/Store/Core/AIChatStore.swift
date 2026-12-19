import Foundation
import Observation
import SwiftUI

fileprivate struct AIChatStatePersistKey: Hashable, Sendable {
    let workspaceId: String?
}

fileprivate enum AIChatStateWrite: Sendable {
    case replaceDefault(AIChatPersistedState)
    case refreshDefault(AIChatPersistedState)
}

fileprivate struct AIChatAcceptedHistoryTurn {
    let scope: AIChatSessionScope
    let userMessageId: String
    let timestamp: Date
}

fileprivate struct AIChatQueuedPersistedState: Sendable {
    let version: Int
    let write: AIChatStateWrite
}

fileprivate final class AIChatStatePersistCoordinator: @unchecked Sendable {
    private let lock: NSLock
    private var latestVersions: [AIChatStatePersistKey: Int]

    init() {
        self.lock = NSLock()
        self.latestVersions = [:]
    }

    func reserveNextVersion(for key: AIChatStatePersistKey) -> Int {
        self.lock.lock()
        defer {
            self.lock.unlock()
        }

        let nextVersion = (self.latestVersions[key] ?? 0) + 1
        self.latestVersions[key] = nextVersion
        return nextVersion
    }

    func saveImmediately(for key: AIChatStatePersistKey, operation: () -> Void) {
        self.lock.lock()
        let nextVersion = (self.latestVersions[key] ?? 0) + 1
        self.latestVersions[key] = nextVersion
        operation()
        self.lock.unlock()
    }

    func saveIfCurrent(
        for key: AIChatStatePersistKey,
        version: Int,
        operation: () -> Void
    ) -> Bool {
        self.lock.lock()
        defer {
            self.lock.unlock()
        }

        guard self.latestVersions[key] == version else {
            return false
        }

        operation()
        return true
    }
}

struct AIChatQuotaSignIn {
    let requestId: UUID?
    let identity: AppleSubscriptionIdentity
    let scope: AIChatSessionScope
    let draftId: UUID?
}

extension AIChatComposerDraft {
    func withSelection(_ selection: TextSelection?) -> AIChatComposerDraft {
        guard let selection else { return self }
        var draft = self
        draft.selectionUTF16 = aiChatComposerNSRange(text: self.inputText, selection: selection)
        // An index from the previous text can land inside a new grapheme cluster.
        return draft.restoredSelection == selection ? draft : self
    }

    var restoredSelection: TextSelection? {
        guard let selectionUTF16 else { return nil }
        let count = self.inputText.utf16.count
        guard selectionUTF16.location >= 0, selectionUTF16.location <= count,
              selectionUTF16.length >= 0, selectionUTF16.length <= count - selectionUTF16.location,
              let range = Range(selectionUTF16, in: self.inputText),
              String.Index(range.lowerBound, within: self.inputText) != nil,
              String.Index(range.upperBound, within: self.inputText) != nil else { return nil }
        return TextSelection(range: range)
    }
}

struct AIChatRemoteSessionProvisionRequest {
    let sessionId: String
    let task: Task<AIChatNewSessionResponse, Error>
}

struct AIChatOptimisticOutgoingTurnState {
    let userMessageId: String
    let assistantMessageId: String
}

@MainActor
@Observable
final class AIChatStore {
    var conversationState: AIChatConversationState
    var composerState: AIChatComposerState
    var surfaceState: AIChatSurfaceState
    var runLifecycle: AIChatRunLifecycle
    var activeRunSession: AIChatActiveRunSession?
    // Keep the current draft selection when its tab or companion changes hosts.
    var composerSelection: TextSelection? {
        didSet {
            self.recordComposerEditing(operation: .selection, phase: .after, beforeUTF16Count: self.inputText.utf16.count, afterUTF16Count: self.inputText.utf16.count)
            guard let selection = self.composerSelection, self.quotaSignIn == nil,
                  self.composerState.draft.quota != nil,
                  self.surfaceState.activeAccessContext == self.currentAccessContext() else { return }
            let draft = self.currentComposerDraft().withSelection(selection)
            guard draft.selectionUTF16 != self.composerState.draft.selectionUTF16 else { return }
            self.composerState.draft = draft
            self.schedulePersistCurrentDraftState()
        }
    }
    @ObservationIgnored var appliedCatalogAIDeckRequestID: UUID?
    var activeAttachmentTransfers: [UUID: Task<Void, Never>] = [:]
    var activeAttachmentTransferCount: Int { self.activeAttachmentTransfers.count }
    @ObservationIgnored var resumesAfterAttachmentTransfer = false
    var pendingLiveReconciliationScope: AIChatSessionScope?
    @ObservationIgnored var editorDiagnosticPresentation: NativeEditorPresentation?

    var inputText: String {
        get { self.composerState.draft.inputText }
        set {
            let beforeCount = self.inputText.utf16.count
            self.recordComposerEditing(operation: .input, phase: .before, beforeUTF16Count: beforeCount, afterUTF16Count: newValue.utf16.count)
            var updatedState = self.composerState
            updatedState.draft.inputText = newValue
            updatedState.draft.clearOriginIfEmpty()
            // UIKit can deliver the selection change before the corresponding text change.
            if updatedState.draft.quota != nil {
                updatedState.draft = updatedState.draft.withSelection(self.composerSelection)
            }
            self.composerState = updatedState
            self.recordComposerEditing(operation: .input, phase: .after, beforeUTF16Count: beforeCount, afterUTF16Count: newValue.utf16.count)
            self.schedulePersistCurrentDraftState()
        }
    }

    var messages: [AIChatMessage] {
        get { self.conversationState.messages }
        set {
            var updatedState = self.conversationState
            updatedState.messages = newValue
            self.conversationState = updatedState
        }
    }

    var pendingAttachments: [AIChatAttachment] {
        get { self.composerState.draft.pendingAttachments }
        set {
            var updatedState = self.composerState
            updatedState.draft.pendingAttachments = newValue
            updatedState.draft.clearOriginIfEmpty()
            self.composerState = updatedState
            self.schedulePersistCurrentDraftState()
        }
    }

    var composerSuggestions: [AIChatComposerSuggestion] {
        get { self.composerState.serverSuggestions }
        set {
            var updatedState = self.composerState
            updatedState.serverSuggestions = newValue
            self.composerState = updatedState
        }
    }

    var serverChatConfig: AIChatServerConfig
    var hasExternalProviderConsent: Bool { self.flashcardsStore.hasAIDataSharingConsent }
    var areComposerSuggestionsEnabled: Bool {
        self.flashcardsStore.effectiveAIChatComposerSuggestionsEnabled
    }

    var composerPhase: AIChatComposerPhase {
        self.runLifecycle.composerPhase
    }

    var dictationState: AIChatDictationState {
        get { self.composerState.dictationState }
        set {
            var updatedState = self.composerState
            updatedState.dictationState = newValue
            self.composerState = updatedState
        }
    }

    var quotaRefusal: AIChatQuotaRefusal? = nil
    var quotaSignIn: AIChatQuotaSignIn?
    /// The reader's expanded or collapsed work, tool and reasoning blocks per message, shared by every chat view so a
    /// section switch shows the same transcript; a missing choice follows the block's automatic state.
    var transcriptDisclosures: [String: [String: Bool]] = [:]
    var customInstructionsReading: AIChatCustomInstructionsReading? = nil
    var activeAlert: AIChatAlert?
    var repairStatus: AIChatRepairAttemptStatus?

    var completedDictationTranscript: AIChatCompletedDictationTranscript? {
        get { self.composerState.completedDictationTranscript }
        set {
            var updatedState = self.composerState
            updatedState.completedDictationTranscript = newValue
            self.composerState = updatedState
        }
    }

    var bootstrapPhase: AIChatBootstrapPhase {
        get { self.surfaceState.bootstrapPhase }
        set {
            var updatedState = self.surfaceState
            updatedState.bootstrapPhase = newValue
            self.surfaceState = updatedState
        }
    }

    @ObservationIgnored let flashcardsStore: FlashcardsStore
    @ObservationIgnored let historyStore: any AIChatHistoryStoring
    @ObservationIgnored let chatService: any AIChatSessionServicing
    @ObservationIgnored let voiceRecorder: any AIChatVoiceRecording
    @ObservationIgnored let audioTranscriber: any AIChatAudioTranscribing
    @ObservationIgnored let runtime: AIChatSessionRuntime
    var selectedHistorySession: AIChatHistorySelection? {
        didSet {
            self.acceptedHistoryTurn = nil
            self.selectedHistoryCacheKey = self.selectedHistorySession.map { _ in
                AIChatStatePersistKey(workspaceId: self.historyWorkspaceId())
            }
        }
    }
    @ObservationIgnored private var selectedHistoryCacheKey: AIChatStatePersistKey?
    @ObservationIgnored private var acceptedHistoryTurn: AIChatAcceptedHistoryTurn?
    @ObservationIgnored private var restoredHistoryActivity: (scope: AIChatSessionScope, timestamp: Date)?
    @ObservationIgnored var detachedToolRunPostSync: [AIChatSessionScope: AIChatToolRunPostSyncWork] = [:]
    @ObservationIgnored var chatSessionId: String
    @ObservationIgnored var conversationScopeId: String
    @ObservationIgnored var activeSendTask: Task<Void, Never>?
    @ObservationIgnored var activeDictationTask: Task<Void, Never>?
    @ObservationIgnored var activeWarmUpTask: Task<Void, Never>?
    var activeBootstrapTask: Task<Void, Never>?
    @ObservationIgnored var activePassiveSnapshotRefreshTask: Task<Void, Never>?
    @ObservationIgnored var activeNewSessionTask: Task<Void, Never>?
    @ObservationIgnored var activeRemoteSessionProvisionRequest: AIChatRemoteSessionProvisionRequest?
    @ObservationIgnored var activePersistTask: Task<Void, Never>?
    @ObservationIgnored fileprivate let statePersistCoordinator: AIChatStatePersistCoordinator
    @ObservationIgnored fileprivate var activeStatePersistKey: AIChatStatePersistKey?
    @ObservationIgnored fileprivate var pendingPersistStates: [AIChatStatePersistKey: AIChatQueuedPersistedState]
    @ObservationIgnored var activeDraftPersistTask: Task<Void, Never>?
    @ObservationIgnored var activeConversationId: String?
    @ObservationIgnored var storedPreSendSnapshotConversationId: String?
    @ObservationIgnored var storedPreSendSnapshot: AIChatPreSendSnapshot?
    @ObservationIgnored var activeStreamingMessageId: String?
    @ObservationIgnored var activeStreamingItemId: String?
    @ObservationIgnored var runHadToolCalls: Bool
    var pendingToolRunPostSync: Bool
    var activeToolRunPostSyncTask: Task<Void, Never>?
    @ObservationIgnored var pendingToolRunPostSyncIdentity: AIChatToolRunPostSyncIdentity?
    @ObservationIgnored var activeToolRunPostSyncWork: AIChatToolRunPostSyncWork?
    @ObservationIgnored var queuedToolRunPostSync: [AIChatToolRunPostSyncWork] = []
    @ObservationIgnored var pendingTagBadgeRuns: [AIChatToolRunPostSyncWork: AIChatTagBadgeRun] = [:]
    @ObservationIgnored var recentTagBadgeRun: AIChatTagBadgeRun?
    @ObservationIgnored var originalCardRun: AIChatOriginalCardRun?
    var cardBatch: AIChatCardBatch?
    @ObservationIgnored var nextResumeAttemptSequence: Int
    @ObservationIgnored var nextBootstrapRequestSequence: Int
    @ObservationIgnored var nextPassiveSnapshotRefreshSequence: Int
    @ObservationIgnored var nextNewSessionRequestSequence: Int
    @ObservationIgnored var activeResumeErrorAttemptSequence: Int?
    @ObservationIgnored var activeLiveResumeAttemptSequence: Int?
    @ObservationIgnored var liveAttachmentGeneration = 0
    @ObservationIgnored var requiresRemoteSessionProvisioning: Bool
    @ObservationIgnored var lastBootstrapFailureWasRetryable: Bool
    @ObservationIgnored var suppressDraftRestore: Bool
    @ObservationIgnored var optimisticOutgoingTurnState: AIChatOptimisticOutgoingTurnState?
    @ObservationIgnored let companionPresentation: AIChatCompanionPresentation = AIChatCompanionPresentation()
    /// The chat whose composer holds the keyboard, per window scene. The side chat and the AI tab act as one chat
    /// across sections: the chat that comes on screen next in that window takes the keyboard, until a deliberate
    /// dismissal or a hidden chat clears it.
    @ObservationIgnored var focusedComposerHosts: [String: AIChatComposerHost] = [:]
    @ObservationIgnored var lastViewAppearRefreshAt: Date? = nil
    @ObservationIgnored var activeAIUsageRefreshTask: Task<Void, Never>? = nil
    @ObservationIgnored var refreshesAIUsageAgain: Bool = false

    var hasOlderMessages: Bool {
        get { self.conversationState.hasOlderMessages }
        set {
            var updatedState = self.conversationState
            updatedState.hasOlderMessages = newValue
            self.conversationState = updatedState
        }
    }

    var oldestCursor: String? {
        get { self.conversationState.oldestCursor }
        set {
            var updatedState = self.conversationState
            updatedState.oldestCursor = newValue
            self.conversationState = updatedState
        }
    }

    var activeRunId: String? {
        self.activeRunSession?.runId
    }

    var activeLiveStream: AIChatLiveStreamEnvelope? {
        self.activeRunSession?.liveStream
    }

    var liveCursor: String? {
        self.activeRunSession?.liveCursor
    }

    var activeStreamEpoch: String? {
        self.activeRunSession?.streamEpoch
    }

    var shouldKeepLiveAttached: Bool {
        self.surfaceState.activity.isVisible
    }

    func transitionToIdle() {
        self.runLifecycle = .idle
        self.activeRunSession = nil
    }

    func transitionToPreparingSend() {
        self.runLifecycle = .preparingSend
        self.activeRunSession = nil
    }

    func transitionToStartingRun() {
        self.runLifecycle = .starting
        self.activeRunSession = nil
    }

    func transitionToStreaming(activeRun: AIChatActiveRunSession) {
        self.activeRunSession = activeRun
        self.runLifecycle = .streaming(activeRun)
    }

    @discardableResult
    func transitionToStopping(runId: String?) -> UUID {
        let attemptId = UUID()
        self.runLifecycle = .stopping(previousRunId: runId, attemptId: attemptId)
        return attemptId
    }

    func updateActiveRunSession(
        _ transform: (AIChatActiveRunSession) -> AIChatActiveRunSession
    ) {
        guard let activeRunSession = self.activeRunSession else {
            return
        }

        let updatedSession = transform(activeRunSession)
        self.activeRunSession = updatedSession
        if case .streaming = self.runLifecycle {
            self.runLifecycle = .streaming(updatedSession)
        }
    }

    func setActiveRunCursor(cursor: String?) {
        self.updateActiveRunSession { activeRunSession in
            var updatedSession = activeRunSession
            updatedSession.liveCursor = cursor
            return updatedSession
        }
    }

    func setActiveRunStreamEpoch(streamEpoch: String?) {
        self.updateActiveRunSession { activeRunSession in
            var updatedSession = activeRunSession
            updatedSession.streamEpoch = streamEpoch
            return updatedSession
        }
    }

    func clearActiveRunSession() {
        self.activeRunSession = nil
    }

    func waitForPendingStatePersistence() async {
        while true {
            let persistTask = self.activePersistTask
            let hasPendingState = self.hasPendingStatePersistence()

            if let persistTask {
                await persistTask.value
                continue
            }

            if hasPendingState {
                await Task.yield()
                continue
            }

            return
        }
    }

    func waitForPendingStatePersistence(workspaceId: String?) async {
        while true {
            let persistTask = self.activePersistTask
            let hasPendingState = self.hasPendingStatePersistence(workspaceId: workspaceId)

            if let persistTask {
                if hasPendingState == false {
                    return
                }

                await persistTask.value
                continue
            }

            if hasPendingState {
                await Task.yield()
                continue
            }

            return
        }
    }

    func hasPendingStatePersistence() -> Bool {
        self.activeStatePersistKey != nil || self.pendingPersistStates.isEmpty == false
    }

    func hasPendingStatePersistence(workspaceId: String?) -> Bool {
        let key = AIChatStatePersistKey(workspaceId: workspaceId)
        return self.activeStatePersistKey == key || self.pendingPersistStates[key] != nil
    }

    func startPersistTaskIfNeeded() {
        guard self.activePersistTask == nil else {
            return
        }
        guard self.pendingPersistStates.isEmpty == false else {
            return
        }

        self.activePersistTask = Task { @MainActor [weak self] in
            while let self {
                await Task.yield()
                guard let nextKey = self.pendingPersistStates.keys.first,
                      let nextQueuedState = self.pendingPersistStates.removeValue(forKey: nextKey) else {
                    break
                }

                self.activeStatePersistKey = nextKey
                _ = self.statePersistCoordinator.saveIfCurrent(
                    for: nextKey,
                    version: nextQueuedState.version,
                    operation: {
                        self.savePersistedState(nextQueuedState.write, key: nextKey)
                    }
                )
                self.activeStatePersistKey = nil
            }

            self?.activePersistTask = nil
        }
    }

    func schedulePersistState(state: AIChatPersistedState) {
        let key = AIChatStatePersistKey(workspaceId: self.historyWorkspaceId())
        guard let write = self.persistedStateWrite(state: state, key: key) else { return }
        let version = self.statePersistCoordinator.reserveNextVersion(for: key)
        self.pendingPersistStates[key] = AIChatQueuedPersistedState(version: version, write: write)
        self.startPersistTaskIfNeeded()
    }

    func persistStateSynchronously(state: AIChatPersistedState) {
        let key = AIChatStatePersistKey(workspaceId: self.historyWorkspaceId())
        guard let write = self.persistedStateWrite(state: state, key: key) else { return }
        self.pendingPersistStates.removeValue(forKey: key)
        self.statePersistCoordinator.saveImmediately(
            for: key,
            operation: {
                self.savePersistedState(write, key: key)
            }
        )
    }

    func schedulePersistCurrentState() {
        self.schedulePersistState(state: self.currentPersistedState())
    }

    func rememberAcceptedHistoryTurn(sessionId: String, user: AIChatMessage) {
        let scope = self.currentSessionScope()
        guard self.selectedHistorySession?.sessionId == sessionId,
              scope.sessionId == sessionId,
              self.selectedHistoryCacheKey == AIChatStatePersistKey(workspaceId: scope.workspaceId),
              let timestamp = parseIsoTimestamp(value: user.timestamp) else { return }
        self.acceptedHistoryTurn = AIChatAcceptedHistoryTurn(scope: scope, userMessageId: user.id, timestamp: timestamp)
    }

    func restoreHistoryActivity(state: AIChatPersistedState) {
        let scope = self.currentSessionScope()
        self.restoredHistoryActivity = state.historyActivityAt.map { (scope, $0) }
    }

    private func persistedStateWrite(
        state: AIChatPersistedState,
        key: AIChatStatePersistKey
    ) -> AIChatStateWrite? {
        guard let selection = self.selectedHistorySession else { return .replaceDefault(state) }
        let scope = AIChatSessionScope(workspaceId: key.workspaceId, sessionId: state.chatSessionId)
        let accepted = self.acceptedHistoryTurn?.scope == scope ? self.acceptedHistoryTurn : nil
        guard self.selectedHistoryCacheKey == key,
              selection.sessionId == state.chatSessionId,
              let latestUser = state.messages.last(where: { $0.role == .user }),
              latestUser.itemId != nil || latestUser.cursor != nil || latestUser.id == accepted?.userMessageId,
              let timestamp = parseIsoTimestamp(value: latestUser.timestamp) else { return nil }
        // A History refresh must leave a queued default change intact.
        if case .replaceDefault = self.pendingPersistStates[key]?.write { return nil }
        var refresh = state
        refresh.historyActivityAt = max(timestamp, accepted?.timestamp ?? timestamp)
        return .refreshDefault(refresh)
    }

    private func savePersistedState(_ write: AIChatStateWrite, key: AIChatStatePersistKey) {
        switch write {
        case .replaceDefault(let state):
            self.historyStore.saveStateSynchronously(workspaceId: key.workspaceId, state: state)
        case .refreshDefault(let state):
            let saved = self.historyStore.loadState(workspaceId: key.workspaceId)
            guard saved.chatSessionId == state.chatSessionId, let activity = state.historyActivityAt else { return }
            var refresh = state.historyTranscriptPrecedes(saved) ? saved : state
            refresh.historyActivityAt = max(activity, saved.lastUserActivityAt ?? activity)
            guard refresh != saved else { return }
            self.historyStore.saveStateSynchronously(workspaceId: key.workspaceId, state: refresh)
        }
    }

    func schedulePersistCurrentDraftState() {
        self.schedulePersistDraftState(
            workspaceId: self.historyWorkspaceId(),
            sessionId: self.chatSessionId.isEmpty ? nil : self.chatSessionId,
            draft: self.currentComposerDraft()
        )
    }

    func cancelPendingDraftPersistence() {
        self.activeDraftPersistTask?.cancel()
        self.activeDraftPersistTask = nil
    }

    func persistDraftStateSynchronously(
        workspaceId: String?,
        sessionId: String?,
        draft: AIChatComposerDraft
    ) {
        self.historyStore.saveDraftSynchronously(
            workspaceId: workspaceId,
            sessionId: sessionId,
            draft: draft
        )
    }

    func isDraftRestoreSuppressed(
        workspaceId: String?,
        sessionId: String?,
        persistedState: AIChatPersistedState
    ) -> Bool {
        self.historyStore.loadDraftRestoreSuppression(
            workspaceId: workspaceId,
            sessionId: sessionId
        ) || persistedState.suppressDraftRestore
    }

    func persistDraftRestoreSuppressionSynchronously(
        workspaceId: String?,
        sessionId: String?,
        isSuppressed: Bool
    ) {
        self.historyStore.saveDraftRestoreSuppressionSynchronously(
            workspaceId: workspaceId,
            sessionId: sessionId,
            isSuppressed: isSuppressed
        )
    }

    func persistDraftStateImmediately(
        workspaceId: String?,
        sessionId: String?,
        draft: AIChatComposerDraft
    ) {
        self.persistDraftStateSynchronously(
            workspaceId: workspaceId,
            sessionId: sessionId,
            draft: draft
        )
    }

    func schedulePersistDraftState(
        workspaceId: String?,
        sessionId: String?,
        draft: AIChatComposerDraft
    ) {
        self.persistDraftStateSynchronously(
            workspaceId: workspaceId,
            sessionId: sessionId,
            draft: draft
        )
    }

    func currentPersistedState() -> AIChatPersistedState {
        var state = AIChatPersistedState(
            messages: self.messages,
            chatSessionId: self.chatSessionId,
            lastKnownChatFeatures: self.serverChatConfig.features,
            composerSuggestions: self.composerSuggestions,
            pendingToolRunPostSync: self.pendingToolRunPostSync,
            pendingToolRunPostSyncIdentity: self.pendingToolRunPostSyncIdentity,
            requiresRemoteSessionProvisioning: self.requiresRemoteSessionProvisioning,
            suppressDraftRestore: self.suppressDraftRestore
        )
        if self.restoredHistoryActivity?.scope == self.currentSessionScope() {
            state.historyActivityAt = self.restoredHistoryActivity?.timestamp
        }
        return state
    }

    func currentComposerDraft() -> AIChatComposerDraft {
        self.composerState.draft
    }

    func applyComposerDraft(inputText: String, pendingAttachments: [AIChatAttachment]) {
        self.applyComposerDraft(inputText: inputText, pendingAttachments: pendingAttachments, operation: .draftReplacement)
    }

    func applyComposerDraft(
        inputText: String,
        pendingAttachments: [AIChatAttachment],
        operation: NativeEditorOperation
    ) {
        self.applyComposerDraft(
            AIChatComposerDraft(inputText: inputText, pendingAttachments: pendingAttachments),
            operation: operation
        )
    }

    func applyComposerDraft(_ draft: AIChatComposerDraft, operation: NativeEditorOperation) {
        let beforeCount = self.inputText.utf16.count
        self.recordComposerEditing(operation: operation, phase: .before, beforeUTF16Count: beforeCount, afterUTF16Count: draft.inputText.utf16.count)
        let restoresSelection = draft.selectionUTF16 != nil || self.currentComposerDraft().quota?.id != draft.quota?.id
            || !self.inputText.utf8.elementsEqual(draft.inputText.utf8)
        var updatedState = self.composerState
        updatedState.draft = draft
        self.composerState = updatedState
        if restoresSelection {
            self.composerSelection = draft.restoredSelection
        }
        self.recordComposerEditing(operation: operation, phase: .after, beforeUTF16Count: beforeCount, afterUTF16Count: draft.inputText.utf16.count)
    }

    func recordComposerEditing(
        operation: NativeEditorOperation,
        phase: NativeEditorPhase,
        beforeUTF16Count: Int,
        afterUTF16Count: Int?
    ) {
        FlashcardsObservability.addBreadcrumb(.nativeEditor(NativeEditorObservation(
            editor: .aiComposer, operation: operation, phase: phase,
            beforeUTF16Count: beforeUTF16Count, afterUTF16Count: afterUTF16Count,
            selectionKind: NativeEditorSelectionKind(self.composerSelection),
            presentation: self.editorDiagnosticPresentation
        )))
    }

    convenience init(
        flashcardsStore: FlashcardsStore,
        historyStore: any AIChatHistoryStoring,
        chatService: any AIChatSessionServicing,
        contextLoader: any AIChatContextLoading
    ) {
        self.init(
            flashcardsStore: flashcardsStore,
            historyStore: historyStore,
            chatService: chatService,
            contextLoader: contextLoader,
            voiceRecorder: AIChatDisabledVoiceRecorder(),
            audioTranscriber: AIChatDisabledAudioTranscriber()
        )
    }

    init(
        flashcardsStore: FlashcardsStore,
        historyStore: any AIChatHistoryStoring,
        chatService: any AIChatSessionServicing,
        contextLoader: any AIChatContextLoading,
        voiceRecorder: any AIChatVoiceRecording,
        audioTranscriber: any AIChatAudioTranscribing
    ) {
        self.flashcardsStore = flashcardsStore
        self.historyStore = historyStore
        self.chatService = chatService
        self.voiceRecorder = voiceRecorder
        self.audioTranscriber = audioTranscriber
        self.runtime = AIChatSessionRuntime(
            chatService: chatService,
            contextLoader: contextLoader,
            urlSession: URLSession.shared
        )

        let initialHistoryWorkspaceId = makeAIChatHistoryScopedWorkspaceId(
            workspaceId: flashcardsStore.workspace?.workspaceId,
            cloudSettings: flashcardsStore.cloudSettings
        )
        historyStore.activateWorkspace(workspaceId: initialHistoryWorkspaceId)
        let persistedState = historyStore.loadState()
        let initialConsentState = flashcardsStore.hasAIDataSharingConsent
        self.conversationState = AIChatConversationState(
            messages: persistedState.messages,
            hasOlderMessages: false,
            oldestCursor: nil
        )
        self.composerState = AIChatComposerState(
            draft: AIChatComposerDraft(inputText: "", pendingAttachments: []),
            serverSuggestions: persistedState.composerSuggestions,
            dictationState: .idle,
            completedDictationTranscript: nil
        )
        self.surfaceState = AIChatSurfaceState(
            activity: AIChatSurfaceActivity(
                isSceneActive: false,
                isAITabSelected: false,
                hasExternalProviderConsent: initialConsentState,
                workspaceId: flashcardsStore.workspace?.workspaceId,
                cloudState: flashcardsStore.cloudSettings?.cloudState,
                linkedUserId: flashcardsStore.cloudSettings?.linkedUserId,
                activeWorkspaceId: flashcardsStore.cloudSettings?.activeWorkspaceId
            ),
            activeAccessContext: nil,
            bootstrapPhase: .ready
        )
        self.runLifecycle = .idle
        self.activeRunSession = nil
        self.serverChatConfig = aiChatServerConfig(lastKnownFeatures: persistedState.lastKnownChatFeatures)
        self.chatSessionId = aiChatResolvedSessionId(
            workspaceId: initialHistoryWorkspaceId,
            sessionId: persistedState.chatSessionId
        )
        self.conversationScopeId = self.chatSessionId
        let persistedDraft = historyStore.loadDraft(
            workspaceId: initialHistoryWorkspaceId,
            sessionId: self.chatSessionId.isEmpty ? nil : self.chatSessionId
        )
        let shouldSuppressInitialDraftRestore = historyStore.loadDraftRestoreSuppression(
            workspaceId: initialHistoryWorkspaceId,
            sessionId: self.chatSessionId.isEmpty ? nil : self.chatSessionId
        ) || persistedState.suppressDraftRestore
        let initialDraft = shouldSuppressInitialDraftRestore
            ? AIChatComposerDraft(inputText: "", pendingAttachments: [])
            : persistedDraft
        if shouldSuppressInitialDraftRestore {
            historyStore.saveDraftSynchronously(
                workspaceId: initialHistoryWorkspaceId,
                sessionId: self.chatSessionId.isEmpty ? nil : self.chatSessionId,
                draft: initialDraft
            )
            historyStore.saveDraftRestoreSuppressionSynchronously(
                workspaceId: initialHistoryWorkspaceId,
                sessionId: self.chatSessionId.isEmpty ? nil : self.chatSessionId,
                isSuppressed: false
            )
        }
        self.composerState = AIChatComposerState(
            draft: initialDraft,
            serverSuggestions: persistedState.composerSuggestions,
            dictationState: .idle,
            completedDictationTranscript: nil
        )
        self.activeAlert = nil
        self.repairStatus = nil
        self.activeDictationTask = nil
        self.activeWarmUpTask = nil
        self.activeBootstrapTask = nil
        self.activePassiveSnapshotRefreshTask = nil
        self.activeNewSessionTask = nil
        self.activeRemoteSessionProvisionRequest = nil
        self.activePersistTask = nil
        self.statePersistCoordinator = AIChatStatePersistCoordinator()
        self.activeStatePersistKey = nil
        self.pendingPersistStates = [:]
        self.activeDraftPersistTask = nil
        self.activeConversationId = nil
        self.activeStreamingMessageId = nil
        self.activeStreamingItemId = nil
        self.runHadToolCalls = persistedState.pendingToolRunPostSync
        self.pendingToolRunPostSync = persistedState.pendingToolRunPostSync
        self.pendingToolRunPostSyncIdentity = persistedState.pendingToolRunPostSyncIdentity
        self.suppressDraftRestore = shouldSuppressInitialDraftRestore
        self.activeToolRunPostSyncTask = nil
        self.nextResumeAttemptSequence = 0
        self.nextBootstrapRequestSequence = 0
        self.nextPassiveSnapshotRefreshSequence = 0
        self.nextNewSessionRequestSequence = 0
        self.activeResumeErrorAttemptSequence = nil
        self.activeLiveResumeAttemptSequence = nil
        self.requiresRemoteSessionProvisioning = persistedState.requiresRemoteSessionProvisioning
        self.lastBootstrapFailureWasRetryable = false
        self.optimisticOutgoingTurnState = restoredAIChatOptimisticOutgoingTurnState(
            messages: persistedState.messages
        )
        self.recordComposerEditing(operation: .restore, phase: .after, beforeUTF16Count: 0, afterUTF16Count: self.inputText.utf16.count)
        self.activateAccessContext(
            force: true,
            nextAccessContext: self.currentAccessContext()
        )
    }
}
