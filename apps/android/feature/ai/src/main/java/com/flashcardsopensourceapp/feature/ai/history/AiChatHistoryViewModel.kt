package com.flashcardsopensourceapp.feature.ai.history

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.flashcardsopensourceapp.data.local.ai.diagnostics.AiChatDiagnosticsLogger
import com.flashcardsopensourceapp.data.local.ai.remote.AiChatRemoteException
import com.flashcardsopensourceapp.data.local.ai.remote.isAiChatSessionArchiveActiveRunRemoteError
import com.flashcardsopensourceapp.data.local.ai.remote.isAiChatSessionUnavailableRemoteError
import com.flashcardsopensourceapp.data.local.model.ai.AiChatSessionHistorySummary
import com.flashcardsopensourceapp.data.local.model.ai.aiChatSessionsSearchMaximumLength
import com.flashcardsopensourceapp.data.local.repository.AiChatRepository
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

private const val aiChatHistorySearchDebounceMillis: Long = 300L

sealed interface AiChatHistoryListState {
    data object Loading : AiChatHistoryListState
    data object Failed : AiChatHistoryListState
    data class Loaded(
        val sessions: List<AiChatSessionHistorySummary>,
        val nextCursor: String?,
        /** The search the list answers; null for the unfiltered list. */
        val searchText: String?
    ) : AiChatHistoryListState
}

enum class AiChatHistoryLoadMoreState {
    IDLE,
    LOADING,
    FAILED
}

enum class AiChatHistoryRowAction {
    RENAMING,
    ARCHIVING
}

enum class AiChatHistoryRowError {
    RENAME_FAILED,
    ARCHIVE_FAILED,
    ARCHIVE_ACTIVE_RUN
}

data class AiChatHistoryUiState(
    val searchQuery: String,
    val draftSessions: Map<String, String?>,
    val listState: AiChatHistoryListState,
    val loadMoreState: AiChatHistoryLoadMoreState,
    val isRefreshing: Boolean,
    val rowActions: Map<String, AiChatHistoryRowAction>,
    val rowErrors: Map<String, AiChatHistoryRowError>,
    /** A row vanished because the server no longer has that chat. */
    val showsUnavailableNotice: Boolean,
    val archivedSessionIds: Set<String>
)

private data class AiChatHistoryFirstPageRequest(
    val searchText: String?,
    val isPullToRefresh: Boolean,
    val version: Long
)

/** Server-backed chat history of one workspace; nothing here is cached on the device. */
@OptIn(FlowPreview::class)
class AiChatHistoryViewModel(
    private val aiChatRepository: AiChatRepository,
    private val archiveHistorySession: suspend (String, String) -> Unit,
    private val listDraftSessions: suspend (String) -> Map<String, String?>,
    private val workspaceId: String
) : ViewModel() {
    private val uiStateMutable = MutableStateFlow(
        value = AiChatHistoryUiState(
            searchQuery = "",
            draftSessions = emptyMap(),
            listState = AiChatHistoryListState.Loading,
            loadMoreState = AiChatHistoryLoadMoreState.IDLE,
            isRefreshing = false,
            rowActions = emptyMap(),
            rowErrors = emptyMap(),
            showsUnavailableNotice = false,
            archivedSessionIds = emptySet()
        )
    )
    val uiState: StateFlow<AiChatHistoryUiState> = uiStateMutable.asStateFlow()

    private val searchQuery = MutableStateFlow(value = "")
    private val firstPageRequests = MutableStateFlow(
        value = AiChatHistoryFirstPageRequest(
            searchText = null,
            isPullToRefresh = false,
            version = 0L
        )
    )
    private var loadMoreJob: Job? = null

    init {
        // collectLatest cancels the request a newer search or reload replaces, so a stale page never lands.
        viewModelScope.launch {
            firstPageRequests.collectLatest { request ->
                loadFirstPage(request = request)
            }
        }
        viewModelScope.launch {
            searchQuery
                .debounce { query ->
                    if (query.isBlank()) 0L else aiChatHistorySearchDebounceMillis
                }
                .map(::normalizeAiChatHistorySearchText)
                .distinctUntilChanged()
                .collect { searchText ->
                    if (searchText != firstPageRequests.value.searchText) {
                        firstPageRequests.update { request ->
                            AiChatHistoryFirstPageRequest(
                                searchText = searchText,
                                isPullToRefresh = false,
                                version = request.version + 1L
                            )
                        }
                    }
                }
        }
    }

    fun updateSearchQuery(query: String) {
        val limitedQuery = query.take(n = aiChatSessionsSearchMaximumLength)
        uiStateMutable.update { state ->
            state.copy(searchQuery = limitedQuery)
        }
        searchQuery.value = limitedQuery
    }

    fun refresh() {
        firstPageRequests.update { request ->
            request.copy(isPullToRefresh = true, version = request.version + 1L)
        }
    }

    fun retry() {
        firstPageRequests.update { request ->
            request.copy(isPullToRefresh = false, version = request.version + 1L)
        }
    }

    fun loadMore() {
        val state = uiStateMutable.value
        val listState = state.listState as? AiChatHistoryListState.Loaded ?: return
        val cursor = listState.nextCursor ?: return
        if (state.loadMoreState == AiChatHistoryLoadMoreState.LOADING) {
            return
        }

        uiStateMutable.update { currentState ->
            currentState.copy(loadMoreState = AiChatHistoryLoadMoreState.LOADING)
        }
        loadMoreJob = viewModelScope.launch {
            try {
                val page = aiChatRepository.listChatSessions(
                    workspaceId = workspaceId,
                    cursor = cursor,
                    searchText = listState.searchText
                )
                uiStateMutable.update { currentState ->
                    val currentListState = currentState.listState as? AiChatHistoryListState.Loaded
                        ?: return@update currentState
                    currentState.copy(
                        listState = currentListState.copy(
                            sessions = appendNewAiChatSessions(
                                sessions = currentListState.sessions,
                                nextSessions = page.sessions
                            ),
                            nextCursor = page.nextCursor
                        ),
                        loadMoreState = AiChatHistoryLoadMoreState.IDLE
                    )
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                logAiChatHistoryFailure(event = "ai_chat_history_load_more_failed", sessionId = null, error = error)
                uiStateMutable.update { currentState ->
                    currentState.copy(loadMoreState = AiChatHistoryLoadMoreState.FAILED)
                }
            }
        }
    }

    fun renameSession(summary: AiChatSessionHistorySummary, title: String) {
        val trimmedTitle = title.trim()
        require(trimmedTitle.isNotEmpty()) {
            "AI chat history rename requires a non-empty title. sessionId=${summary.sessionId}"
        }
        uiStateMutable.update { state ->
            replaceAiChatSession(
                state = state.copy(
                    rowActions = state.rowActions + (summary.sessionId to AiChatHistoryRowAction.RENAMING),
                    rowErrors = state.rowErrors - summary.sessionId
                ),
                summary = summary.copy(title = trimmedTitle, hasCustomTitle = true)
            )
        }
        viewModelScope.launch {
            try {
                val renamedSummary = aiChatRepository.renameChatSession(
                    workspaceId = workspaceId,
                    sessionId = summary.sessionId,
                    title = trimmedTitle
                )
                uiStateMutable.update { state ->
                    replaceAiChatSession(
                        state = state.copy(rowActions = state.rowActions - summary.sessionId),
                        summary = renamedSummary
                    )
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if (error is AiChatRemoteException && isAiChatSessionUnavailableRemoteError(error = error)) {
                    uiStateMutable.update { state ->
                        removeUnavailableAiChatSession(
                            state = state.copy(rowActions = state.rowActions - summary.sessionId),
                            sessionId = summary.sessionId
                        )
                    }
                    return@launch
                }

                logAiChatHistoryFailure(event = "ai_chat_history_rename_failed", sessionId = summary.sessionId, error = error)
                uiStateMutable.update { state ->
                    replaceAiChatSession(
                        state = state.copy(
                            rowActions = state.rowActions - summary.sessionId,
                            rowErrors = state.rowErrors + (summary.sessionId to AiChatHistoryRowError.RENAME_FAILED)
                        ),
                        summary = summary
                    )
                }
            }
        }
    }

    fun archiveSession(summary: AiChatSessionHistorySummary) {
        uiStateMutable.update { state ->
            state.copy(
                rowActions = state.rowActions + (summary.sessionId to AiChatHistoryRowAction.ARCHIVING),
                rowErrors = state.rowErrors - summary.sessionId
            )
        }
        viewModelScope.launch {
            try {
                archiveHistorySession(workspaceId, summary.sessionId)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                val rowError = if (
                    error is AiChatRemoteException && isAiChatSessionArchiveActiveRunRemoteError(error = error)
                ) {
                    AiChatHistoryRowError.ARCHIVE_ACTIVE_RUN
                } else {
                    logAiChatHistoryFailure(
                        event = "ai_chat_history_archive_failed",
                        sessionId = summary.sessionId,
                        error = error
                    )
                    AiChatHistoryRowError.ARCHIVE_FAILED
                }
                uiStateMutable.update { state ->
                    state.copy(
                        rowActions = state.rowActions - summary.sessionId,
                        rowErrors = state.rowErrors + (summary.sessionId to rowError)
                    )
                }
                return@launch
            }

            uiStateMutable.update { state ->
                removeAiChatSession(
                    state = state.copy(
                        rowActions = state.rowActions - summary.sessionId,
                        archivedSessionIds = state.archivedSessionIds + summary.sessionId
                    ),
                    sessionId = summary.sessionId
                )
            }
        }
    }

    fun consumeArchivedChats(sessionIds: Set<String>) {
        uiStateMutable.update { state -> state.copy(archivedSessionIds = state.archivedSessionIds - sessionIds) }
    }

    private suspend fun loadFirstPage(request: AiChatHistoryFirstPageRequest) {
        loadMoreJob?.cancel()
        uiStateMutable.update { state ->
            val keepsVisibleList = request.isPullToRefresh && state.listState is AiChatHistoryListState.Loaded
            state.copy(
                listState = if (keepsVisibleList) state.listState else AiChatHistoryListState.Loading,
                loadMoreState = AiChatHistoryLoadMoreState.IDLE,
                isRefreshing = request.isPullToRefresh,
                showsUnavailableNotice = false
            )
        }
        try {
            val drafts = listDraftSessions(workspaceId)
            uiStateMutable.update { state -> state.copy(draftSessions = drafts) }
            val page = aiChatRepository.listChatSessions(
                workspaceId = workspaceId,
                cursor = null,
                searchText = request.searchText
            )
            uiStateMutable.update { state ->
                state.copy(
                    listState = AiChatHistoryListState.Loaded(
                        sessions = page.sessions,
                        nextCursor = page.nextCursor,
                        searchText = request.searchText
                    ),
                    isRefreshing = false
                )
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            logAiChatHistoryFailure(event = "ai_chat_history_list_failed", sessionId = null, error = error)
            uiStateMutable.update { state ->
                state.copy(
                    listState = AiChatHistoryListState.Failed,
                    isRefreshing = false
                )
            }
        }
    }

    private fun logAiChatHistoryFailure(event: String, sessionId: String?, error: Exception) {
        val remoteError = error as? AiChatRemoteException
        AiChatDiagnosticsLogger.error(
            event = event,
            fields = listOf(
                "workspaceId" to workspaceId,
                "sessionId" to sessionId,
                "requestId" to remoteError?.requestId,
                "statusCode" to remoteError?.statusCode?.toString(),
                "code" to remoteError?.code
            ),
            throwable = error
        )
    }
}

fun createAiChatHistoryViewModelFactory(
    aiChatRepository: AiChatRepository,
    archiveHistorySession: suspend (String, String) -> Unit,
    listDraftSessions: suspend (String) -> Map<String, String?>,
    workspaceId: String
): ViewModelProvider.Factory {
    return viewModelFactory {
        initializer {
            AiChatHistoryViewModel(
                aiChatRepository = aiChatRepository,
                archiveHistorySession = archiveHistorySession,
                listDraftSessions = listDraftSessions,
                workspaceId = workspaceId
            )
        }
    }
}

private fun normalizeAiChatHistorySearchText(query: String): String? {
    return query.trim().ifEmpty { null }
}

private fun appendNewAiChatSessions(
    sessions: List<AiChatSessionHistorySummary>,
    nextSessions: List<AiChatSessionHistorySummary>
): List<AiChatSessionHistorySummary> {
    val knownSessionIds = sessions.map { session -> session.sessionId }.toSet()
    return sessions + nextSessions.filter { session -> knownSessionIds.contains(session.sessionId).not() }
}

private fun updateLoadedAiChatSessions(
    state: AiChatHistoryUiState,
    transform: (List<AiChatSessionHistorySummary>) -> List<AiChatSessionHistorySummary>
): AiChatHistoryUiState {
    val listState = state.listState as? AiChatHistoryListState.Loaded ?: return state
    return state.copy(listState = listState.copy(sessions = transform(listState.sessions)))
}

private fun replaceAiChatSession(
    state: AiChatHistoryUiState,
    summary: AiChatSessionHistorySummary
): AiChatHistoryUiState {
    return updateLoadedAiChatSessions(state = state) { sessions ->
        sessions.map { session ->
            if (session.sessionId == summary.sessionId) summary else session
        }
    }
}

private fun removeAiChatSession(
    state: AiChatHistoryUiState,
    sessionId: String
): AiChatHistoryUiState {
    return updateLoadedAiChatSessions(state = state) { sessions ->
        sessions.filter { session -> session.sessionId != sessionId }
    }
}

private fun removeUnavailableAiChatSession(
    state: AiChatHistoryUiState,
    sessionId: String
): AiChatHistoryUiState {
    return removeAiChatSession(
        state = state.copy(showsUnavailableNotice = true),
        sessionId = sessionId
    )
}
