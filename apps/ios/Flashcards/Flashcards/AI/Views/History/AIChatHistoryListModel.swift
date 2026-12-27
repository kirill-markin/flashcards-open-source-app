import Foundation
import Observation

/// Carries its page's model: every section's side chat pushes the same path, so the list loads once for all of them.
struct AIChatHistoryListRoute: Hashable {
    let model: AIChatHistoryListModel

    static func == (lhs: AIChatHistoryListRoute, rhs: AIChatHistoryListRoute) -> Bool {
        lhs.model === rhs.model
    }

    func hash(into hasher: inout Hasher) {
        hasher.combine(ObjectIdentifier(self.model))
    }
}

enum AIChatHistoryListPhase: Equatable {
    case loading
    case failed(message: String)
    case loaded
}

enum AIChatHistoryLoadMorePhase: Equatable {
    case idle
    case loading
    case failed(message: String)
}

enum AIChatHistoryRowAction: Equatable {
    case renaming
    case archiving
}

private let aiChatHistorySearchDebounce: Duration = .milliseconds(300)

func aiChatHistorySearchText(query: String) -> String? {
    let trimmedQuery = query.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmedQuery.isEmpty ? nil : trimmedQuery
}

/// Keeps typed text within a server limit counted in code points, dropping whole characters from the end.
func aiChatHistoryLimitedText(text: String, maximumLength: Int) -> String {
    var limitedText = text
    while limitedText.unicodeScalars.count > maximumLength {
        limitedText.removeLast()
    }
    return limitedText
}

func aiChatHistoryCurrentChatFirst(
    sessions: [AIChatSessionHistorySummary],
    currentSessionId: String
) -> [AIChatSessionHistorySummary] {
    sessions.filter { session in session.sessionId == currentSessionId }
        + sessions.filter { session in session.sessionId != currentSessionId }
}

private func aiChatHistoryAppendingNewSessions(
    sessions: [AIChatSessionHistorySummary],
    nextSessions: [AIChatSessionHistorySummary]
) -> [AIChatSessionHistorySummary] {
    let knownSessionIds = Set(sessions.map(\.sessionId))
    return sessions + nextSessions.filter { session in knownSessionIds.contains(session.sessionId) == false }
}

/// Reports an unexpected history failure; cancellations, offline transport failures, 404s, and an archive blocked by a running response are expected.
@MainActor
func captureAIChatHistoryFailure(
    error: Error,
    flashcardsStore: FlashcardsStore,
    action: String,
    sessionId: String?
) {
    if isRequestCancellationError(error: error)
        || isSilentlyIgnorableNetworkTransportFailure(error: error)
        || isAIChatSessionUnavailableError(error: error)
        || isAIChatSessionArchiveActiveRunError(error: error) {
        return
    }

    let diagnostics = (error as? any AIChatFailureDiagnosticProviding)?.diagnostics
    let backendCode: String?
    if case .invalidResponse(let errorDetails, _, _)? = error as? AIChatServiceError {
        backendCode = errorDetails.code
    } else {
        backendCode = nil
    }
    FlashcardsObservability.captureSilentFailure(
        error: error,
        scope: IOSObservationScope(
            feature: .aiChat,
            userId: nil,
            workspaceId: flashcardsStore.workspace?.workspaceId,
            requestId: diagnostics?.backendRequestId,
            clientRequestId: diagnostics?.clientRequestId,
            sessionId: sessionId,
            runId: nil,
            cloudState: flashcardsStore.cloudSettings?.cloudState,
            configurationMode: nil
        ),
        action: action,
        stage: diagnostics?.stage.rawValue,
        statusCode: diagnostics?.statusCode,
        backendCode: backendCode,
        requestId: diagnostics?.backendRequestId
    )
}

/// Keeps the request id and stage from the error under the localized row message, so the user can quote them.
private func aiChatHistoryRowErrorMessage(localizedMessage: String, error: Error) -> String {
    "\(localizedMessage)\n\(errorMessage(error: error))"
}

@MainActor
@Observable
final class AIChatHistoryListModel {
    var searchQuery: String
    private(set) var phase: AIChatHistoryListPhase
    private(set) var sessions: [AIChatSessionHistorySummary]
    private(set) var nextCursor: String?
    private(set) var loadMorePhase: AIChatHistoryLoadMorePhase
    private(set) var rowActions: [String: AIChatHistoryRowAction]
    private(set) var rowErrors: [String: String]
    private(set) var notice: String?
    private(set) var appliedSearchText: String?

    @ObservationIgnored let readingPosition = AICompanionReadingPosition()
    @ObservationIgnored private let chatStore: AIChatStore
    private var workspaceId: String?
    private var scopedWorkspaceId: String?
    @ObservationIgnored private var hasStartedLoading: Bool
    // A first-page load bumps it, so responses for a replaced query or an older refresh are dropped.
    @ObservationIgnored private var listGeneration: Int
    @ObservationIgnored private var activeFirstPageTask: Task<Void, Never>?
    @ObservationIgnored private var activeNextPageTask: Task<Void, Never>?

    init(chatStore: AIChatStore) {
        self.searchQuery = ""
        self.phase = .loading
        self.sessions = []
        self.nextCursor = nil
        self.loadMorePhase = .idle
        self.rowActions = [:]
        self.rowErrors = [:]
        self.notice = nil
        self.appliedSearchText = nil
        self.chatStore = chatStore
        self.hasStartedLoading = false
        self.listGeneration = 0
        self.activeFirstPageTask = nil
        self.activeNextPageTask = nil
    }

    /// Runs from `.task(id: searchQuery)`, so SwiftUI cancels the debounce whenever the query changes again.
    func handleSearchQueryChange() async {
        let searchText = aiChatHistorySearchText(query: self.searchQuery)
        guard self.hasStartedLoading else {
            self.reload(searchText: searchText)
            return
        }
        guard searchText != self.appliedSearchText else {
            return
        }

        do {
            try await Task.sleep(for: aiChatHistorySearchDebounce)
        } catch {
            return
        }
        self.reload(searchText: searchText)
    }

    func retry() {
        self.phase = .loading
        self.startFirstPageLoad()
    }

    func reloadAfterPreservedGuestLink() {
        guard self.hasStartedLoading, self.scopedWorkspaceId != self.chatStore.historyWorkspaceId() else { return }
        self.rowActions = [:]
        self.rowErrors = [:]
        self.reload(searchText: aiChatHistorySearchText(query: self.searchQuery))
    }

    var draftEntries: [AIChatDraftHistoryEntry] {
        let visibleSessionIds = Set(self.sessions.map(\.sessionId))
        let search = aiChatHistorySearchText(query: self.searchQuery)
        return self.chatStore.historyStore.loadDraftHistory(workspaceId: self.chatStore.historyWorkspaceId())
            .filter { entry in
                entry.id != self.chatStore.chatSessionId
                    && visibleSessionIds.contains(entry.id) == false
                    && self.rowActions[entry.id] != .archiving
                    && (search.map { aiChatHistoryDraftTitle(draft: entry.draft).localizedStandardContains($0) } ?? true)
            }
            .sorted {
                aiChatHistoryDraftTitle(draft: $0.draft).localizedStandardCompare(aiChatHistoryDraftTitle(draft: $1.draft)) == .orderedAscending
            }
    }

    func selectDraft(sessionId: String) -> Bool {
        let context = self.chatStore.currentAccessContext()
        guard self.chatStore.canSwitchChat, let workspaceId = context.activeWorkspaceId ?? context.workspaceId,
              let entry = self.draftEntries.first(where: { $0.id == sessionId }) else { return false }
        self.chatStore.selectHistoryDraft(entry, workspaceId: workspaceId)
        Analytics.track(.chatSwitched, screen: .ai)
        return true
    }

    /// Keeps the visible rows until the fresh first page arrives.
    func refresh() async {
        self.startFirstPageLoad()
        await self.activeFirstPageTask?.value
    }

    func loadNextPage() {
        guard self.phase == .loaded, let cursor = self.nextCursor, self.loadMorePhase != .loading else {
            return
        }

        let generation = self.listGeneration
        let searchText = self.appliedSearchText
        self.loadMorePhase = .loading
        self.activeNextPageTask = Task {
            do {
                let (workspaceId, scopedWorkspaceId, page) = try await self.loadPage(cursor: cursor, searchText: searchText)
                guard generation == self.listGeneration, workspaceId == self.workspaceId,
                      scopedWorkspaceId == self.scopedWorkspaceId else {
                    return
                }
                self.sessions = aiChatHistoryAppendingNewSessions(sessions: self.sessions, nextSessions: page.sessions)
                self.nextCursor = page.nextCursor
                self.loadMorePhase = .idle
            } catch {
                guard generation == self.listGeneration, isRequestCancellationError(error: error) == false else {
                    return
                }
                captureAIChatHistoryFailure(
                    error: error,
                    flashcardsStore: self.chatStore.flashcardsStore,
                    action: "chat_history_list",
                    sessionId: nil
                )
                self.loadMorePhase = .failed(message: errorMessage(error: error))
            }
        }
    }

    func rename(summary: AIChatSessionHistorySummary, title: String) async {
        let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmedTitle.isEmpty == false else {
            return
        }

        let sessionId = summary.sessionId
        self.rowErrors[sessionId] = nil
        self.rowActions[sessionId] = .renaming
        self.replaceSession(
            summary: AIChatSessionHistorySummary(
                sessionId: summary.sessionId,
                title: trimmedTitle,
                hasCustomTitle: true,
                preview: summary.preview,
                messageCount: summary.messageCount,
                createdAt: summary.createdAt,
                lastActivityAt: summary.lastActivityAt
            )
        )
        do {
            let session = try await self.chatStore.flashcardsStore.cloudSessionForAI()
            let renamedSummary = try await self.chatStore.chatService.renameChatSession(
                session: session,
                sessionId: sessionId,
                title: trimmedTitle
            )
            self.replaceSession(summary: renamedSummary)
        } catch {
            if isAIChatSessionUnavailableError(error: error) {
                self.removeUnavailableSession(sessionId: sessionId)
            } else {
                self.replaceSession(summary: summary)
                captureAIChatHistoryFailure(
                    error: error,
                    flashcardsStore: self.chatStore.flashcardsStore,
                    action: "chat_history_rename",
                    sessionId: sessionId
                )
                self.rowErrors[sessionId] = aiChatHistoryRowErrorMessage(
                    localizedMessage: aiSettingsLocalized(
                        "ai.history.renameError",
                        "Couldn't rename this chat. Try again."
                    ),
                    error: error
                )
            }
        }
        self.rowActions[sessionId] = nil
    }

    /// Returns whether archiving ended the current composer session.
    func archive(summary: AIChatSessionHistorySummary) async -> Bool {
        let sessionId = summary.sessionId
        let scope = AIChatSessionScope(workspaceId: self.scopedWorkspaceId, sessionId: sessionId)
        let store = self.chatStore.flashcardsStore
        guard let workspaceId = self.workspaceId, scope.workspaceId == self.chatStore.historyWorkspaceId() else {
            return false
        }
        self.rowErrors[sessionId] = nil
        self.rowActions[sessionId] = .archiving
        defer { self.rowActions[sessionId] = nil }
        do {
            let session = try await store.cloudSessionForAI()
            guard session.workspaceId == workspaceId, scope.workspaceId == self.chatStore.historyWorkspaceId() else {
                return false
            }
            try store.cloudRuntime.checkCurrentLinkedSyncSession(linkedSession: session)
            let generation = store.cloudRuntime.syncGeneration
            do {
                _ = try await self.chatStore.chatService.archiveChatSession(session: session, sessionId: sessionId)
            } catch where isAIChatSessionUnavailableError(error: error) {
                // The server already removed the chat from History.
            }
            try store.cloudRuntime.checkSyncGeneration(generation)
        } catch {
            if isRequestCancellationError(error: error) == false,
               scope.workspaceId == self.chatStore.historyWorkspaceId() {
                captureAIChatHistoryFailure(
                    error: error,
                    flashcardsStore: self.chatStore.flashcardsStore,
                    action: "chat_history_archive",
                    sessionId: sessionId
                )
                self.rowErrors[sessionId] = isAIChatSessionArchiveActiveRunError(error: error)
                    ? aiSettingsLocalized(
                        "ai.history.archiveActiveRunError",
                        "Stop the current response before archiving this chat."
                    )
                    : aiChatHistoryRowErrorMessage(
                        localizedMessage: aiSettingsLocalized(
                            "ai.history.archiveError",
                            "Couldn't archive this chat. Try again."
                        ),
                        error: error
                    )
            }
            return false
        }

        self.removeSession(sessionId: sessionId)
        return self.chatStore.finishArchivingHistorySession(scope: scope)
    }

    func removeUnavailableSession(sessionId: String) {
        self.removeSession(sessionId: sessionId)
        self.notice = aiSettingsLocalized("ai.history.unavailable", "This chat is no longer available.")
    }

    func select(summary: AIChatSessionHistorySummary) -> Bool {
        guard let workspaceId = self.workspaceId, self.scopedWorkspaceId == self.chatStore.historyWorkspaceId(),
              self.chatStore.canSwitchChat,
              self.sessions.contains(where: { $0.sessionId == summary.sessionId }) else {
            return false
        }
        if self.chatStore.chatSessionId != summary.sessionId {
            Analytics.track(.chatSwitched, screen: .ai)
        }
        self.chatStore.selectHistorySession(
            AIChatHistorySelection(workspaceId: workspaceId, sessionId: summary.sessionId)
        )
        return true
    }

    private func reload(searchText: String?) {
        self.hasStartedLoading = true
        self.appliedSearchText = searchText
        self.readingPosition.anchor = nil
        self.phase = .loading
        self.sessions = []
        self.nextCursor = nil
        self.startFirstPageLoad()
    }

    private func startFirstPageLoad() {
        self.listGeneration += 1
        let generation = self.listGeneration
        let searchText = self.appliedSearchText
        self.activeFirstPageTask?.cancel()
        self.activeNextPageTask?.cancel()
        self.loadMorePhase = .idle
        self.notice = nil
        self.activeFirstPageTask = Task {
            do {
                let (workspaceId, scopedWorkspaceId, page) = try await self.loadPage(cursor: nil, searchText: searchText)
                guard generation == self.listGeneration else {
                    return
                }
                self.workspaceId = workspaceId
                self.scopedWorkspaceId = scopedWorkspaceId
                self.sessions = page.sessions
                self.nextCursor = page.nextCursor
                self.phase = .loaded
            } catch {
                guard generation == self.listGeneration, isRequestCancellationError(error: error) == false else {
                    return
                }
                captureAIChatHistoryFailure(
                    error: error,
                    flashcardsStore: self.chatStore.flashcardsStore,
                    action: "chat_history_list",
                    sessionId: nil
                )
                self.phase = .failed(message: errorMessage(error: error))
            }
        }
    }

    private func loadPage(
        cursor: String?,
        searchText: String?
    ) async throws -> (workspaceId: String, scopedWorkspaceId: String?, page: AIChatSessionHistoryPage) {
        let store = self.chatStore.flashcardsStore
        let session = try await store.cloudSessionForAI()
        try store.cloudRuntime.checkCurrentLinkedSyncSession(linkedSession: session)
        let scopedWorkspaceId = self.chatStore.historyWorkspaceId()
        let page = try await self.chatStore.chatService.listChatSessions(
            session: session,
            cursor: cursor,
            searchText: searchText
        )
        try store.cloudRuntime.checkCurrentLinkedSyncSession(linkedSession: session)
        guard scopedWorkspaceId == self.chatStore.historyWorkspaceId() else { throw CancellationError() }
        return (session.workspaceId, scopedWorkspaceId, page)
    }

    private func replaceSession(summary: AIChatSessionHistorySummary) {
        self.sessions = self.sessions.map { session in
            session.sessionId == summary.sessionId ? summary : session
        }
    }

    private func removeSession(sessionId: String) {
        if self.readingPosition.anchor?.target.id == sessionId {
            let sessions = aiChatHistoryCurrentChatFirst(
                sessions: self.sessions,
                currentSessionId: self.chatStore.chatSessionId
            )
            let neighbor = sessions.firstIndex(where: { $0.sessionId == sessionId }).flatMap { index in
                sessions.dropFirst(index + 1).first ?? sessions.prefix(index).last
            }
            self.readingPosition.anchor = neighbor.map {
                AICompanionReadingAnchor(
                    target: AICompanionScrollTarget(id: $0.sessionId, source: nil),
                    topOffset: 0,
                    sourceOffset: nil
                )
            }
        }
        self.sessions.removeAll { session in session.sessionId == sessionId }
    }
}
