import Foundation

let aiChatHistoryStorageKey: String = "ai-chat-history"
let aiChatHistoryStorageKeyPrefix: String = "ai-chat-history::"
let aiChatDraftStorageKeyPrefix: String = "ai-chat-draft::"
let aiChatDraftRestoreSuppressionKeyPrefix: String = "ai-chat-draft-restore-suppression::"
private let aiChatDraftHistoryKeyPrefix = "ai-chat-draft-history::"
private let aiChatDraftHistoryMigrationKeyPrefix = "ai-chat-draft-history-migrated::"
private let aiChatMaxMessages: Int = 200
private let aiChatHistoryMigrationCleanupVersionKey: String = "ai-chat-history-cleanup-version"
private let aiChatHistoryMigrationCleanupVersion: Int = 2

func aiChatGuestHistoryWorkspaceId(userId: String, workspaceId: String) -> String {
    "guest::\(userId)::\(workspaceId)"
}

func makeAIChatHistoryScopedWorkspaceId(
    workspaceId: String?,
    cloudSettings: CloudSettings?
) -> String? {
    let resolvedWorkspaceId = workspaceId?.trimmingCharacters(in: .whitespacesAndNewlines)
    let normalizedWorkspaceId = resolvedWorkspaceId?.isEmpty == false ? resolvedWorkspaceId! : "default"

    switch cloudSettings?.cloudState {
    case .linked:
        let linkedUserId = cloudSettings?.linkedUserId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedUserId = linkedUserId?.isEmpty == false ? linkedUserId! : "linked-user"
        let activeWorkspaceId = cloudSettings?.activeWorkspaceId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedActiveWorkspaceId = activeWorkspaceId?.isEmpty == false ? activeWorkspaceId! : normalizedWorkspaceId
        return "linked::\(normalizedUserId)::\(normalizedActiveWorkspaceId)"
    case .guest:
        let guestUserId = cloudSettings?.linkedUserId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedUserId = guestUserId?.isEmpty == false ? guestUserId! : "guest-user"
        return aiChatGuestHistoryWorkspaceId(userId: normalizedUserId, workspaceId: normalizedWorkspaceId)
    case .disconnected, .linkingReady, .none:
        return "local::\(normalizedWorkspaceId)"
    }
}

func makeAIChatHistoryStorageKey(workspaceId: String) -> String {
    "\(aiChatHistoryStorageKeyPrefix)\(workspaceId)"
}

func clearStoredAIChatHistories(userDefaults: UserDefaults) {
    userDefaults.removeObject(forKey: aiChatHistoryStorageKey)

    for key in userDefaults.dictionaryRepresentation().keys where key.hasPrefix(aiChatHistoryStorageKeyPrefix) {
        userDefaults.removeObject(forKey: key)
    }

    for key in userDefaults.dictionaryRepresentation().keys where key.hasPrefix(aiChatDraftStorageKeyPrefix) {
        userDefaults.removeObject(forKey: key)
    }

    for key in userDefaults.dictionaryRepresentation().keys where key.hasPrefix(aiChatDraftRestoreSuppressionKeyPrefix) {
        userDefaults.removeObject(forKey: key)
    }

    for key in userDefaults.dictionaryRepresentation().keys where key.hasPrefix(aiChatDraftHistoryKeyPrefix) {
        userDefaults.removeObject(forKey: key)
    }

    for key in userDefaults.dictionaryRepresentation().keys where key.hasPrefix(aiChatDraftHistoryMigrationKeyPrefix) {
        userDefaults.removeObject(forKey: key)
    }

    aiChatRemoveAllAttachmentFiles()
}

/// A draft can drop its staged files without a send: a cancelled send, a draft that no longer decodes. Removes every
/// file no stored draft of any workspace or session names, so it runs before the chat store can stage a file.
func removeUnreferencedAIChatAttachmentFiles(userDefaults: UserDefaults, decoder: JSONDecoder) {
    runAIChatHistoryMigrationCleanupIfNeeded(userDefaults: userDefaults)
    var referencedAttachmentIds: Set<String> = []
    for (key, value) in userDefaults.dictionaryRepresentation() where key.hasPrefix(aiChatDraftStorageKeyPrefix) {
        guard let data = value as? Data else {
            continue
        }
        do {
            let draft = try decoder.decode(AIChatComposerDraft.self, from: data)
            for attachment in draft.pendingAttachments {
                referencedAttachmentIds.insert(attachment.id)
            }
        } catch {
            // `loadDraft` reports and removes an undecodable draft, so its files are not kept for it.
            continue
        }
    }

    aiChatRemoveUnreferencedAttachmentFiles(referencedAttachmentIds: referencedAttachmentIds)
}

func storeAIChatHistoryStateSynchronously(
    userDefaults: UserDefaults,
    encoder: JSONEncoder,
    workspaceId: String?,
    state: AIChatPersistedState
) throws {
    runAIChatHistoryMigrationCleanupIfNeeded(userDefaults: userDefaults)
    var trimmedState = AIChatPersistedState(
        messages: Array(state.messages.suffix(aiChatMaxMessages)),
        chatSessionId: state.chatSessionId,
        lastKnownChatFeatures: state.lastKnownChatFeatures,
        composerSuggestions: state.composerSuggestions,
        pendingToolRunPostSync: state.pendingToolRunPostSync,
        pendingToolRunPostSyncIdentity: state.pendingToolRunPostSyncIdentity,
        requiresRemoteSessionProvisioning: state.requiresRemoteSessionProvisioning,
        suppressDraftRestore: state.suppressDraftRestore
    )
    trimmedState.historyActivityAt = state.historyActivityAt
    let data = try encoder.encode(trimmedState)
    userDefaults.set(data, forKey: aiChatHistoryStorageKeyForWorkspace(workspaceId: workspaceId))
}

func storeAIChatDraftSynchronously(
    userDefaults: UserDefaults,
    encoder: JSONEncoder,
    workspaceId: String?,
    sessionId: String?,
    draft: AIChatComposerDraft
) throws {
    runAIChatHistoryMigrationCleanupIfNeeded(userDefaults: userDefaults)
    guard let normalizedSessionId = normalizedAIChatDraftSessionId(sessionId: sessionId) else {
        return
    }
    let key = aiChatDraftStorageKeyForWorkspace(workspaceId: workspaceId, sessionId: normalizedSessionId)
    if draft.isEmpty {
        userDefaults.removeObject(forKey: key)
        storeAIChatDraftHistoryProvisioning(
            userDefaults: userDefaults,
            workspaceId: workspaceId,
            sessionId: normalizedSessionId,
            requiresProvisioning: nil
        )
        return
    }

    let data = try encoder.encode(draft)
    userDefaults.set(data, forKey: key)
}

func storeAIChatDraftRestoreSuppressionSynchronously(
    userDefaults: UserDefaults,
    workspaceId: String?,
    sessionId: String?,
    isSuppressed: Bool
) {
    runAIChatHistoryMigrationCleanupIfNeeded(userDefaults: userDefaults)
    guard let normalizedSessionId = normalizedAIChatDraftSessionId(sessionId: sessionId) else {
        return
    }
    let key = aiChatDraftRestoreSuppressionKeyForWorkspace(
        workspaceId: workspaceId,
        sessionId: normalizedSessionId
    )
    if isSuppressed {
        userDefaults.set(true, forKey: key)
        return
    }

    userDefaults.removeObject(forKey: key)
}

final class AIChatHistoryStore: AIChatHistoryStoring, @unchecked Sendable {
    private let userDefaults: UserDefaults
    private let encoder: JSONEncoder
    private let decoder: JSONDecoder
    private var currentWorkspaceId: String?

    init(userDefaults: UserDefaults, encoder: JSONEncoder, decoder: JSONDecoder) {
        self.userDefaults = userDefaults
        self.encoder = encoder
        self.decoder = decoder
        self.currentWorkspaceId = nil
    }

    init(
        userDefaults: UserDefaults,
        encoder: JSONEncoder,
        decoder: JSONDecoder,
        workspaceId: String?
    ) {
        self.userDefaults = userDefaults
        self.encoder = encoder
        self.decoder = decoder
        self.currentWorkspaceId = workspaceId
    }

    func activateWorkspace(workspaceId: String?) {
        self.currentWorkspaceId = workspaceId
        self.indexLegacyDraftsIfNeeded(workspaceId: workspaceId)
    }

    func loadState() -> AIChatPersistedState {
        self.loadState(workspaceId: self.currentWorkspaceId)
    }

    func loadState(workspaceId: String?) -> AIChatPersistedState {
        runAIChatHistoryMigrationCleanupIfNeeded(userDefaults: self.userDefaults)
        let storageKey = aiChatHistoryStorageKeyForWorkspace(workspaceId: workspaceId)
        guard let data = self.userDefaults.data(forKey: storageKey) else {
            return AIChatPersistedState(
                messages: [],
                chatSessionId: "",
                lastKnownChatFeatures: nil,
                composerSuggestions: [],
                pendingToolRunPostSync: false
            )
        }

        do {
            let state = try self.decoder.decode(AIChatPersistedState.self, from: data)
            let trimmedMessages = Array(state.messages.suffix(aiChatMaxMessages))
            for message in trimmedMessages {
                logAIChatUnknownContentParts(
                    content: message.content,
                    sessionId: state.chatSessionId,
                    messageId: message.id,
                    source: "local_history"
                )
            }
            var trimmedState = AIChatPersistedState(
                messages: trimmedMessages,
                chatSessionId: state.chatSessionId,
                lastKnownChatFeatures: state.lastKnownChatFeatures,
                composerSuggestions: state.composerSuggestions,
                pendingToolRunPostSync: state.pendingToolRunPostSync,
                pendingToolRunPostSyncIdentity: state.pendingToolRunPostSyncIdentity,
                requiresRemoteSessionProvisioning: state.requiresRemoteSessionProvisioning,
                suppressDraftRestore: state.suppressDraftRestore
            )
            trimmedState.historyActivityAt = state.historyActivityAt
            return trimmedState
        } catch {
            self.captureAIChatPersistenceSilentFailure(
                error: error,
                action: "ai_chat_history_state_load",
                stage: "decode",
                workspaceId: workspaceId,
                sessionId: nil
            )
            self.userDefaults.removeObject(forKey: storageKey)
            return AIChatPersistedState(
                messages: [],
                chatSessionId: "",
                lastKnownChatFeatures: nil,
                composerSuggestions: [],
                pendingToolRunPostSync: false
            )
        }
    }

    func saveState(state: AIChatPersistedState) async {
        await self.saveState(workspaceId: self.currentWorkspaceId, state: state)
    }

    func saveState(workspaceId: String?, state: AIChatPersistedState) async {
        self.saveStateSynchronously(workspaceId: workspaceId, state: state)
    }

    func saveStateSynchronously(workspaceId: String?, state: AIChatPersistedState) {
        do {
            try storeAIChatHistoryStateSynchronously(
                userDefaults: self.userDefaults,
                encoder: self.encoder,
                workspaceId: workspaceId,
                state: state
            )
        } catch {
            self.captureAIChatPersistenceSilentFailure(
                error: error,
                action: "ai_chat_history_state_save",
                stage: "encode",
                workspaceId: workspaceId,
                sessionId: state.chatSessionId
            )
            self.userDefaults.removeObject(forKey: aiChatHistoryStorageKeyForWorkspace(workspaceId: workspaceId))
        }
    }

    func clearState() async {
        self.userDefaults.removeObject(forKey: self.storageKey())
        self.userDefaults.removeObject(forKey: aiChatDraftHistoryKey(workspaceId: self.currentWorkspaceId))
        removeStoredAIChatDrafts(
            userDefaults: self.userDefaults,
            workspaceId: self.currentWorkspaceId
        )
    }

    func loadDraftHistory(workspaceId: String?) -> [AIChatDraftHistoryEntry] {
        guard let workspaceId, workspaceId.isEmpty == false else { return [] }
        self.indexLegacyDraftsIfNeeded(workspaceId: workspaceId)
        let provisioning = self.userDefaults.dictionary(forKey: aiChatDraftHistoryKey(workspaceId: workspaceId)) as? [String: Bool] ?? [:]
        return provisioning.keys.sorted().compactMap { sessionId in
            let draft = self.loadDraft(workspaceId: workspaceId, sessionId: sessionId)
            guard draft.isEmpty == false,
                  let requiresProvisioning = provisioning[sessionId] else { return nil }
            return AIChatDraftHistoryEntry(id: sessionId, draft: draft, requiresRemoteSessionProvisioning: requiresProvisioning)
        }
    }

    private func indexLegacyDraftsIfNeeded(workspaceId: String?) {
        guard let workspaceId, workspaceId.isEmpty == false else { return }
        runAIChatHistoryMigrationCleanupIfNeeded(userDefaults: self.userDefaults)
        let migrationKey = "\(aiChatDraftHistoryMigrationKeyPrefix)\(workspaceId)"
        guard self.userDefaults.bool(forKey: migrationKey) == false else { return }

        let indexKey = aiChatDraftHistoryKey(workspaceId: workspaceId)
        var provisioning = self.userDefaults.dictionary(forKey: indexKey) as? [String: Bool] ?? [:]
        let prefix = aiChatDraftStorageKeyForWorkspace(workspaceId: workspaceId, sessionId: "")
        for key in self.userDefaults.dictionaryRepresentation().keys where key.hasPrefix(prefix) {
            let sessionId = String(key.dropFirst(prefix.count))
            guard UUID(uuidString: sessionId) != nil,
                  provisioning[sessionId] == nil,
                  self.loadDraftRestoreSuppression(workspaceId: workspaceId, sessionId: sessionId) == false,
                  self.loadDraft(workspaceId: workspaceId, sessionId: sessionId).isEmpty == false else { continue }
            // The old record only proves a draft exists. Defer remote provisioning until a send.
            provisioning[sessionId] = true
        }
        if provisioning.isEmpty == false {
            self.userDefaults.set(provisioning, forKey: indexKey)
        }
        self.userDefaults.set(true, forKey: migrationKey)
    }

    func setDraftHistoryProvisioning(workspaceId: String?, sessionId: String, requiresProvisioning: Bool?) {
        self.indexLegacyDraftsIfNeeded(workspaceId: workspaceId)
        storeAIChatDraftHistoryProvisioning(
            userDefaults: self.userDefaults,
            workspaceId: workspaceId,
            sessionId: sessionId,
            requiresProvisioning: requiresProvisioning
        )
    }

    func loadDraft(workspaceId: String?, sessionId: String?) -> AIChatComposerDraft {
        runAIChatHistoryMigrationCleanupIfNeeded(userDefaults: self.userDefaults)
        guard let normalizedSessionId = normalizedAIChatDraftSessionId(sessionId: sessionId) else {
            return AIChatComposerDraft(inputText: "", pendingAttachments: [])
        }
        let resolvedKey = aiChatDraftStorageKeyForWorkspace(
            workspaceId: workspaceId,
            sessionId: normalizedSessionId
        )

        if let data = self.userDefaults.data(forKey: resolvedKey) {
            do {
                return try self.decoder.decode(AIChatComposerDraft.self, from: data)
            } catch {
                self.captureAIChatPersistenceSilentFailure(
                    error: error,
                    action: "ai_chat_draft_load",
                    stage: "decode",
                    workspaceId: workspaceId,
                    sessionId: normalizedSessionId
                )
                self.userDefaults.removeObject(forKey: resolvedKey)
                return AIChatComposerDraft(inputText: "", pendingAttachments: [])
            }
        }

        return AIChatComposerDraft(inputText: "", pendingAttachments: [])
    }

    func loadDraftRestoreSuppression(workspaceId: String?, sessionId: String?) -> Bool {
        runAIChatHistoryMigrationCleanupIfNeeded(userDefaults: self.userDefaults)
        guard let normalizedSessionId = normalizedAIChatDraftSessionId(sessionId: sessionId) else {
            return false
        }
        return self.userDefaults.bool(
            forKey: aiChatDraftRestoreSuppressionKeyForWorkspace(
                workspaceId: workspaceId,
                sessionId: normalizedSessionId
            )
        )
    }

    func saveDraft(workspaceId: String?, sessionId: String?, draft: AIChatComposerDraft) async {
        self.saveDraftSynchronously(
            workspaceId: workspaceId,
            sessionId: sessionId,
            draft: draft
        )
    }

    func saveDraftSynchronously(workspaceId: String?, sessionId: String?, draft: AIChatComposerDraft) {
        do {
            try storeAIChatDraftSynchronously(
                userDefaults: self.userDefaults,
                encoder: self.encoder,
                workspaceId: workspaceId,
                sessionId: sessionId,
                draft: draft
            )
        } catch {
            guard let normalizedSessionId = normalizedAIChatDraftSessionId(sessionId: sessionId) else {
                return
            }
            self.captureAIChatPersistenceSilentFailure(
                error: error,
                action: "ai_chat_draft_save",
                stage: "encode",
                workspaceId: workspaceId,
                sessionId: normalizedSessionId
            )
            self.userDefaults.removeObject(
                forKey: aiChatDraftStorageKeyForWorkspace(
                    workspaceId: workspaceId,
                    sessionId: normalizedSessionId
                )
            )
        }
    }

    func saveDraftRestoreSuppressionSynchronously(
        workspaceId: String?,
        sessionId: String?,
        isSuppressed: Bool
    ) {
        storeAIChatDraftRestoreSuppressionSynchronously(
            userDefaults: self.userDefaults,
            workspaceId: workspaceId,
            sessionId: sessionId,
            isSuppressed: isSuppressed
        )
    }

    private func storageKey() -> String {
        aiChatHistoryStorageKeyForWorkspace(workspaceId: self.currentWorkspaceId)
    }

    private func captureAIChatPersistenceSilentFailure(
        error: Error,
        action: String,
        stage: String,
        workspaceId: String?,
        sessionId: String?
    ) {
        FlashcardsObservability.captureSilentFailure(
            error: error,
            scope: IOSObservationScope(
                feature: .aiChat,
                userId: nil,
                workspaceId: workspaceId,
                requestId: nil,
                clientRequestId: nil,
                sessionId: sessionId,
                runId: nil,
                cloudState: nil,
                configurationMode: nil
            ),
            action: action,
            stage: stage,
            statusCode: nil,
            backendCode: nil,
            requestId: nil
        )
    }
}

private func aiChatDraftHistoryKey(workspaceId: String?) -> String {
    "\(aiChatDraftHistoryKeyPrefix)\(workspaceId ?? "")"
}

private func storeAIChatDraftHistoryProvisioning(
    userDefaults: UserDefaults,
    workspaceId: String?,
    sessionId: String,
    requiresProvisioning: Bool?
) {
    let key = aiChatDraftHistoryKey(workspaceId: workspaceId)
    var provisioning = userDefaults.dictionary(forKey: key) as? [String: Bool] ?? [:]
    guard provisioning[sessionId] != requiresProvisioning else { return }
    provisioning[sessionId] = requiresProvisioning
    if provisioning.isEmpty {
        userDefaults.removeObject(forKey: key)
    } else {
        userDefaults.set(provisioning, forKey: key)
    }
}

private func aiChatHistoryStorageKeyForWorkspace(workspaceId: String?) -> String {
    guard let workspaceId, workspaceId.isEmpty == false else {
        return aiChatHistoryStorageKey
    }

    return makeAIChatHistoryStorageKey(workspaceId: workspaceId)
}

private func aiChatDraftStorageKeyForWorkspace(
    workspaceId: String?,
    sessionId: String
) -> String {
    guard let workspaceId, workspaceId.isEmpty == false else {
        return "\(aiChatDraftStorageKeyPrefix)\(sessionId)"
    }

    return "\(aiChatDraftStorageKeyPrefix)\(workspaceId)::\(sessionId)"
}

private func aiChatDraftRestoreSuppressionKeyForWorkspace(
    workspaceId: String?,
    sessionId: String
) -> String {
    guard let workspaceId, workspaceId.isEmpty == false else {
        return "\(aiChatDraftRestoreSuppressionKeyPrefix)\(sessionId)"
    }

    return "\(aiChatDraftRestoreSuppressionKeyPrefix)\(workspaceId)::\(sessionId)"
}

private func normalizedAIChatDraftSessionId(sessionId: String?) -> String? {
    let normalizedSessionId = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines)
    return normalizedSessionId?.isEmpty == false ? normalizedSessionId! : nil
}

private func removeStoredAIChatDrafts(
    userDefaults: UserDefaults,
    workspaceId: String?
) {
    for key in userDefaults.dictionaryRepresentation().keys
        where aiChatDraftStorageKeyMatchesWorkspace(key: key, workspaceId: workspaceId) {
        userDefaults.removeObject(forKey: key)
    }

    for key in userDefaults.dictionaryRepresentation().keys
        where aiChatDraftRestoreSuppressionKeyMatchesWorkspace(key: key, workspaceId: workspaceId) {
        userDefaults.removeObject(forKey: key)
    }
}

private func aiChatDraftStorageKeyMatchesWorkspace(
    key: String,
    workspaceId: String?
) -> Bool {
    if let workspaceId, workspaceId.isEmpty == false {
        return key.hasPrefix("\(aiChatDraftStorageKeyPrefix)\(workspaceId)::")
    }

    guard key.hasPrefix(aiChatDraftStorageKeyPrefix) else {
        return false
    }

    let suffix = key.dropFirst(aiChatDraftStorageKeyPrefix.count)
    return suffix.contains("::") == false
}

private func aiChatDraftRestoreSuppressionKeyMatchesWorkspace(
    key: String,
    workspaceId: String?
) -> Bool {
    if let workspaceId, workspaceId.isEmpty == false {
        return key.hasPrefix("\(aiChatDraftRestoreSuppressionKeyPrefix)\(workspaceId)::")
    }

    guard key.hasPrefix(aiChatDraftRestoreSuppressionKeyPrefix) else {
        return false
    }

    let suffix = key.dropFirst(aiChatDraftRestoreSuppressionKeyPrefix.count)
    return suffix.contains("::") == false
}

private func runAIChatHistoryMigrationCleanupIfNeeded(userDefaults: UserDefaults) {
    let storedVersion = userDefaults.integer(forKey: aiChatHistoryMigrationCleanupVersionKey)
    if storedVersion >= aiChatHistoryMigrationCleanupVersion {
        return
    }

    clearStoredAIChatHistories(userDefaults: userDefaults)
    userDefaults.set(
        aiChatHistoryMigrationCleanupVersion,
        forKey: aiChatHistoryMigrationCleanupVersionKey
    )
}
