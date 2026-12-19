package com.flashcardsopensourceapp.feature.ai.runtime

import com.flashcardsopensourceapp.core.observability.AppObservability
import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.data.local.ai.diagnostics.AiChatDiagnosticsLogger
import com.flashcardsopensourceapp.data.local.ai.store.AiGuestDraftTransfer
import com.flashcardsopensourceapp.data.local.ai.store.AiGuestDraftTransfers
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.model.ai.AiImportPersistenceException
import com.flashcardsopensourceapp.data.local.model.ai.AiImportTarget
import com.flashcardsopensourceapp.data.local.model.ai.AiImportTargetChangedException
import com.flashcardsopensourceapp.data.local.model.ai.AiChatImportRequest
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment
import com.flashcardsopensourceapp.data.local.model.ai.AiChatDraftState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatPersistedState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatResumeDiagnostics
import com.flashcardsopensourceapp.data.local.model.ai.AiChatLiveEvent
import com.flashcardsopensourceapp.data.local.model.ai.AiChatStartRunResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiChatToolCallStatus
import com.flashcardsopensourceapp.data.local.model.ai.AiUsageStatus
import com.flashcardsopensourceapp.data.local.model.ai.isEmpty
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatus
import com.flashcardsopensourceapp.data.local.network.isLikelyTransientNetworkIoException
import com.flashcardsopensourceapp.data.local.network.isRetryableHttpStatusCode
import com.flashcardsopensourceapp.data.local.repository.AiChatRepository
import com.flashcardsopensourceapp.data.local.review.RecentTagBadgeScope
import com.flashcardsopensourceapp.data.local.review.RecentTagBadgeStore
import com.flashcardsopensourceapp.data.local.review.RecentTagBadgeToolResult
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncEventRepository
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncRequest
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncSource
import com.flashcardsopensourceapp.feature.ai.input.deleteAiChatAttachmentStagedFiles
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiAccessContext
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiAccessContextRuntimeKey
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiChatRuntimeState
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiComposerPhase
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiConversationBootstrapState
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.canLeaveAiChat
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.clearPendingToolRunPostSync
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.makeDefaultAiDraftState
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.runtimeKey
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.shouldBootstrapConversation
import com.flashcardsopensourceapp.feature.ai.runtime.observability.AiChatWarning
import com.flashcardsopensourceapp.feature.ai.runtime.observability.createAiChatRuntimeObservability
import com.flashcardsopensourceapp.feature.ai.runtime.observability.recordAiChatWarning
import com.flashcardsopensourceapp.feature.ai.strings.AiTextProvider
import java.io.IOException
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

internal const val aiChatBootstrapPageLimit: Int = 20
internal const val aiChatClientPlatform: String = "android"

internal class AiChatRuntimeContext(
    val scope: CoroutineScope,
    val aiChatRepository: AiChatRepository,
    val autoSyncEventRepository: AutoSyncEventRepository,
    val recentTagBadges: RecentTagBadgeStore?,
    appVersion: String,
    versionCode: Int,
    val textProvider: AiTextProvider,
    val hasConsent: () -> Boolean,
    val currentCloudState: () -> CloudAccountState,
    val currentServerConfiguration: () -> CloudServiceConfiguration,
    val currentSyncStatus: () -> SyncStatus,
    val currentUiLocaleTag: () -> String?,
    observability: AppObservability,
    val analytics: Analytics
) {
    val appVersion: String = appVersion
    val observability: AppObservability = createAiChatRuntimeObservability(
        observability = observability,
        appVersion = appVersion,
        versionCode = versionCode
    )

    private data class ToolRunPostSyncOrigin(
        val workspaceId: String?,
        val sessionId: String,
        val studyResult: AiChatStudyResult?
    )

    val studyResults = AiChatStudyResults(this)
    private val unavailableSessionsByAccess = mutableMapOf<AiAccessContextRuntimeKey, Set<String>>()
    private data class TagBadgeRun(
        val sessionId: String,
        val runId: String,
        val scope: RecentTagBadgeScope,
        val results: MutableMap<String, RecentTagBadgeToolResult>
    )

    private data class GuestDraftWrite(val sessionId: String, val version: Long)

    private var recentTagBadgeRun: TagBadgeRun? = null
    private val pendingTagBadgeRuns = mutableMapOf<String, TagBadgeRun>()
    private val toolRunPostSyncMutex = Mutex()
    private val persistedStateWriteMutex = Mutex()
    private val persistedStateWriteRequestVersion = AtomicLong(0L)
    private var lastGuestDraftWrite: GuestDraftWrite? = null
    private val composerFocusRequestVersion = AtomicLong(0L)
    private val toolRunPostSyncInFlight = MutableStateFlow(false)
    private var supersededImportRequest: AiChatImportRequest? = null
    val runtimeStateMutable = MutableStateFlow(makeDefaultAiDraftState())
    var activeSendJob: Job? = null
    var activeStopJob: Job? = null
    var activeDictationJob: Job? = null
    var activeAttachmentImportJob: Deferred<Boolean>? = null
    var activeLiveJob: Job? = null
    var activeWarmUpJob: Job? = null
    var activeBootstrapJob: Job? = null
    var activeOlderMessagesJob: Job? = null
    private var activeAiUsageRefreshJob: Job? = null
    private var pendingRunUsage = false
    var activeFreshSessionJob: Job? = null
    var activeFreshSessionTargetSessionId: String? = null
    var pendingWarmUpAfterWorkspaceSwitch: Boolean = false
    var lastBootstrapFailureRetryable: Boolean = false
    var activeAccessContext: AiAccessContext? = null
    val screenVisibility = MutableStateFlow(false)
    val isScreenVisible: Boolean get() = screenVisibility.value
    var nextResumeAttemptId: Long = 0L
    val state: StateFlow<AiChatRuntimeState> = runtimeStateMutable.asStateFlow()
    val aiUsageStateMutable = MutableStateFlow<AiUsageStatus?>(value = null)

    fun nextComposerFocusRequestVersion(): Long {
        return composerFocusRequestVersion.incrementAndGet()
    }

    fun nextResumeDiagnostics(): AiChatResumeDiagnostics {
        nextResumeAttemptId += 1L
        return AiChatResumeDiagnostics(
            resumeAttemptId = nextResumeAttemptId,
            clientPlatform = aiChatClientPlatform,
            clientVersion = appVersion
        )
    }

    private fun clearAiUsage() {
        activeAiUsageRefreshJob?.cancel()
        aiUsageStateMutable.value = null
    }

    // A forced bootstrap may discard the run before the server can report its final state.
    fun invalidateRunUsage() {
        if (aiChatRepository.isOwnOpenAiKeyActive()) return
        pendingRunUsage = true
        clearAiUsage()
    }

    fun refreshPendingRunUsage() {
        if (!pendingRunUsage) return
        pendingRunUsage = false
        refreshAiUsage()
    }

    fun refreshAiUsage() {
        clearAiUsage()
        val accessContext = activeAccessContext
        val state = runtimeStateMutable.value
        if (pendingRunUsage && state.loadedAccessKey == accessContext?.runtimeKey() &&
            (state.activeRun != null || state.composerPhase == AiComposerPhase.STARTING_RUN ||
                state.conversationBootstrapState != AiConversationBootstrapState.READY)
        ) return
        pendingRunUsage = false
        if (shouldBootstrapConversation(accessContext = accessContext, hasConsent = hasConsent()).not()) {
            return
        }
        val workspaceId = accessContext?.workspaceId
        val owner = recentTagBadges?.currentScope()
        activeAiUsageRefreshJob = scope.launch {
            try {
                val usage = aiChatRepository.loadAiUsage(workspaceId = workspaceId)
                ensureActive()
                aiUsageStateMutable.value = usage
                studyResults.receivedUsage(owner, usage)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                AiChatDiagnosticsLogger.warn(
                    event = "ai_usage_refresh_failed",
                    fields = listOf(
                        "workspaceId" to workspaceId,
                        "cloudState" to currentCloudState().name,
                        "errorType" to error::class.java.name
                    )
                )
            }
        }
    }

    /**
     * The refusal copy for a signed-in account, shown at once from the usage this chat already holds.
     * It names the renewal day only when that usage is known; the background refresh it starts only
     * updates the held usage.
     */
    fun accountAiLimitReachedMessage(): String {
        val usage = aiUsageStateMutable.value
        refreshAiUsage()
        if (usage == null) {
            return textProvider.aiLimitReachedAccountMessageWithoutDate
        }
        return textProvider.aiLimitReachedAccountMessage(monthEndsAtMillis = usage.monthEndsAtMillis)
    }

    /**
     * A failed run's text, under the own-key prefix while the person's own OpenAI key is on and the
     * error has no code: a coded error is a platform outcome or the invalid-key text, not OpenAI's.
     */
    fun runErrorMessage(errorCode: String?, storedText: String): String {
        val message = textProvider.chatErrorText(errorCode = errorCode, storedText = storedText)
        if (aiChatRepository.isOwnOpenAiKeyActive().not() || errorCode != null) {
            return message
        }
        return textProvider.ownOpenAiKeyErrorMessage(providerMessage = message)
    }

    fun persistCurrentState() {
        persistState(snapshot = runtimeStateMutable.value)
    }

    fun persistCurrentStatePreservingDraft(draftState: AiChatDraftState) {
        persistStatePreservingDraft(
            snapshot = runtimeStateMutable.value,
            draftState = draftState
        )
    }

    fun persistCurrentDraft() {
        persistDraft(snapshot = runtimeStateMutable.value)
    }

    fun persistState(snapshot: AiChatRuntimeState) {
        persistStateWithDraft(
            snapshot = snapshot,
            draftState = snapshot.toDraftState()
        )
    }

    fun persistStatePreservingDraft(
        snapshot: AiChatRuntimeState,
        draftState: AiChatDraftState
    ) {
        persistStateWithDraft(
            snapshot = snapshot,
            draftState = draftState
        )
    }

    private fun persistStateWithDraft(
        snapshot: AiChatRuntimeState,
        draftState: AiChatDraftState
    ) {
        val requestVersion = nextDefaultStateWriteVersion(snapshot = snapshot)
        scope.launch {
            persistedStateWriteMutex.withLock {
                if (
                    isStateWriteSuperseded(snapshot, requestVersion) ||
                    snapshot.importRequest?.let(::isImportOriginCurrent) == false
                ) {
                    return@withLock
                }
                persistStateSnapshot(
                    snapshot = snapshot,
                    draftState = draftState
                )
            }
        }
    }

    private fun isStateWriteSuperseded(snapshot: AiChatRuntimeState, version: Long): Boolean {
        return if (snapshot.isHistorySelection) supersededByGuestDraft(snapshot, version)
        else version != persistedStateWriteRequestVersion.get()
    }

    private fun supersededByGuestDraft(snapshot: AiChatRuntimeState, version: Long): Boolean {
        val installed = lastGuestDraftWrite ?: return false
        return version < installed.version && snapshot.persistedState.chatSessionId == installed.sessionId
    }

    fun persistDraft(snapshot: AiChatRuntimeState) {
        val version = persistedStateWriteRequestVersion.get()
        scope.launch {
            persistedStateWriteMutex.withLock {
                if (supersededByGuestDraft(snapshot, version)) return@withLock
                persistDraftSnapshot(snapshot = snapshot)
            }
        }
    }

    suspend fun loadDraftState(workspaceId: String?, sessionId: String): AiChatDraftState {
        return persistedStateWriteMutex.withLock {
            aiChatRepository.loadDraftState(workspaceId = workspaceId, sessionId = sessionId)
        }
    }

    suspend fun listDraftSessions(workspaceId: String): Map<String, String?> {
        return persistedStateWriteMutex.withLock {
            val state = runtimeStateMutable.value
            if (state.workspaceId != workspaceId || state.loadedAccessKey != activeAccessContext?.runtimeKey()) {
                return@withLock emptyMap()
            }
            aiChatRepository.listDraftSessions(workspaceId = workspaceId)
        }
    }

    private suspend fun persistDraftSnapshot(snapshot: AiChatRuntimeState) {
        val chatSessionId = snapshot.persistedState.chatSessionId.ifBlank { null } ?: return
        if (supersededImportRequest != null && snapshot.importRequest == supersededImportRequest) {
            return
        }
        aiChatRepository.saveDraftState(
            workspaceId = snapshot.workspaceId,
            sessionId = chatSessionId,
            state = snapshot.toDraftState()
        )
    }

    suspend fun moveUnavailableDraft(
        origin: AiChatRuntimeState,
        workspaceId: String,
        targetState: AiChatPersistedState,
        targetDraft: AiChatDraftState
    ) {
        persistedStateWriteMutex.withLock {
            if (isRecoveringDraft(origin = origin).not()) {
                throw CancellationException("AI draft recovery was superseded.")
            }
            persistedStateWriteRequestVersion.incrementAndGet()
            aiChatRepository.moveDraft(
                workspaceId = workspaceId,
                sourceSessionId = origin.persistedState.chatSessionId,
                sourceDraft = origin.toDraftState(),
                targetState = targetState,
                targetDraft = targetDraft
            )
        }
    }

    fun isRecoveringDraft(origin: AiChatRuntimeState): Boolean {
        val state = runtimeStateMutable.value
        return state.loadedAccessKey == origin.loadedAccessKey &&
            state.loadedAccessKey == activeAccessContext?.runtimeKey() &&
            state.persistedState.chatSessionId == origin.persistedState.chatSessionId &&
            state.conversationBootstrapState == AiConversationBootstrapState.UNAVAILABLE &&
            state.isRecoveringDraft
    }

    fun isImportOriginCurrent(request: AiChatImportRequest): Boolean {
        val state = runtimeStateMutable.value
        return request != supersededImportRequest &&
            state.workspaceId == request.target.workspaceId &&
            state.persistedState.chatSessionId == request.sessionId &&
            state.importRequest == request &&
            state.loadedAccessKey == activeAccessContext?.runtimeKey()
    }

    suspend fun prepareGuestDraft(
        transfers: AiGuestDraftTransfers,
        owner: AiImportTarget,
        sessionId: String,
        accept: (String?) -> Boolean
    ) {
        // Both the attachment import and post-run sync can acquire the draft write lock.
        if (activeAttachmentImportJob?.await() == false) return
        val origin = runtimeStateMutable.value
        val draft = origin.toDraftState()
        val key = AiAccessContextRuntimeKey(owner.workspaceId, owner.cloudState, owner.linkedUserId)
        val preparation = currentCoroutineContext()
        fun isCurrentDraft(): Boolean {
            preparation.ensureActive()
            val current = runtimeStateMutable.value
            return isScreenVisible && owner.cloudState == CloudAccountState.GUEST && transfers.isCurrent(owner) &&
                key == activeAccessContext?.runtimeKey() && current.loadedAccessKey == key &&
                current.workspaceId == owner.workspaceId && sessionId.isNotBlank() &&
                current.persistedState.chatSessionId == sessionId && current.isHistorySelection == origin.isHistorySelection &&
                current.conversationScopeId == origin.conversationScopeId && current.toDraftState() == draft &&
                current.importRequest?.let { it.target == owner && isImportOriginCurrent(it) } != false &&
                current.conversationBootstrapState == AiConversationBootstrapState.READY &&
                activeBootstrapJob == null && activeFreshSessionJob == null && activeAttachmentImportJob == null &&
                canLeaveAiChat(current) && current.activeRun == null
        }
        fun requireSyncedDraft() {
            check(isCurrentDraft()) { "Guest chat or draft changed or is not ready for sign-in." }
            check(!runtimeStateMutable.value.persistedState.pendingToolRunPostSync) {
                "Guest chat changes have not synced before sign-in."
            }
        }
        if (origin.conversationBootstrapState == AiConversationBootstrapState.READY) activeBootstrapJob?.join()
        if (origin.persistedState.pendingToolRunPostSync && isCurrentDraft()) {
            toolRunPostSyncInFlight.first { !it }
            triggerToolRunPostSyncIfNeeded(reason = "guest_sign_in", terminalRunId = null) {
                if (!isCurrentDraft()) throw CancellationException("AI sign-in was superseded.")
            }
        }
        persistedStateWriteMutex.withLock {
            requireSyncedDraft()
            if (draft.isEmpty()) {
                if (!accept(null)) throw CancellationException("AI sign-in was superseded.")
                return
            }
            fun currentSelection() = runtimeStateMutable.value.composerSelection.forDraft(sessionId, draft.draftMessage)
            val range = currentSelection()
            transfers.prepare(owner, sessionId, draft, range?.let { it.start to it.end }) { attemptId ->
                requireSyncedDraft()
                currentSelection() == range && accept(attemptId)
            }
        }
    }

    suspend fun saveLinkedGuestDraft(
        transfers: AiGuestDraftTransfers,
        transfer: AiGuestDraftTransfer,
        sessionId: String,
        install: (AiChatDraftState) -> AiChatRuntimeState?
    ): Boolean = persistedStateWriteMutex.withLock {
        var previous: AiChatRuntimeState? = null
        var committed = false
        try {
            committed = transfers.deliver(transfer, sessionId) { draft ->
                val origin = runtimeStateMutable.value
                val installed = install(draft) ?: return@deliver null
                val reserved = installed.copy(
                    isRecoveringDraft = true,
                    conversationBootstrapState = AiConversationBootstrapState.RESETTING
                )
                if (!runtimeStateMutable.compareAndSet(origin, reserved)) return@deliver null
                previous = origin
                reserved.persistedState
            }
            if (committed) {
                lastGuestDraftWrite = GuestDraftWrite(sessionId, persistedStateWriteRequestVersion.incrementAndGet())
            }
            committed
        } finally {
            previous?.let { origin ->
                runtimeStateMutable.update { state ->
                    when {
                        !state.isRecoveringDraft || state.loadedAccessKey != origin.loadedAccessKey ||
                            state.persistedState.chatSessionId != sessionId -> state
                        !committed -> origin
                        else -> state.copy(
                            isRecoveringDraft = false,
                            conversationBootstrapState = AiConversationBootstrapState.READY
                        )
                    }
                }
            }
        }
    }

    suspend fun persistImportNow(snapshot: AiChatRuntimeState) {
        val request = requireNotNull(snapshot.importRequest)
        persistedStateWriteMutex.withLock {
            if (isImportOriginCurrent(request = request).not()) {
                throw AiImportTargetChangedException()
            }
            if (snapshot.isHistorySelection) {
                val saved = aiChatRepository.saveDraftState(
                    workspaceId = snapshot.workspaceId,
                    sessionId = request.sessionId,
                    state = snapshot.toDraftState()
                )
                if (!saved) {
                    throw AiImportPersistenceException("Could not save the pending import for chat ${request.sessionId}.")
                }
            } else {
                persistedStateWriteRequestVersion.incrementAndGet()
                aiChatRepository.saveImportState(
                    state = snapshot.persistedState.copy(composerSuggestions = snapshot.serverComposerSuggestions),
                    draftState = snapshot.toDraftState()
                )
            }
        }
    }

    suspend fun finishImport(
        request: AiChatImportRequest,
        attachments: List<AiChatAttachment>,
        rollbackPersistedState: AiChatPersistedState,
        applyResult: (AiChatRuntimeState) -> AiChatRuntimeState
    ): Boolean = withContext(NonCancellable) {
        persistedStateWriteMutex.withLock {
            val nextState = runtimeStateMutable.value.takeIf { isImportOriginCurrent(request = request) }
                ?.let(applyResult)
            val cleared = aiChatRepository.finishImport(
                request = request,
                state = nextState?.let { state ->
                    state.persistedState.copy(composerSuggestions = state.serverComposerSuggestions)
                }
            )
            if (cleared) {
                deleteAiChatAttachmentStagedFiles(attachments = attachments)
            }
            if (isImportOriginCurrent(request = request).not()) {
                return@withLock false
            }
            nextDefaultStateWriteVersion(snapshot = runtimeStateMutable.value)
            if (cleared.not()) {
                supersededImportRequest = request
                runtimeStateMutable.update { state ->
                    state.copy(
                        persistedState = rollbackPersistedState,
                        activeAlert = textProvider.generalError(message = textProvider.importDraftChanged)
                    )
                }
                return@withLock false
            }
            runtimeStateMutable.value = applyResult(runtimeStateMutable.value)
            true
        }
    }

    private suspend fun persistStateNow(snapshot: AiChatRuntimeState) {
        val requestVersion = nextDefaultStateWriteVersion(snapshot = snapshot)
        persistedStateWriteMutex.withLock {
            if (isStateWriteSuperseded(snapshot, requestVersion)) {
                return@withLock
            }
            persistStateSnapshot(snapshot = snapshot, draftState = snapshot.toDraftState())
        }
    }

    private fun nextDefaultStateWriteVersion(snapshot: AiChatRuntimeState): Long {
        return if (snapshot.isHistorySelection) persistedStateWriteRequestVersion.get()
        else persistedStateWriteRequestVersion.incrementAndGet()
    }

    fun unavailableSessions(accessKey: AiAccessContextRuntimeKey?): Set<String> =
        unavailableSessionsByAccess[accessKey].orEmpty()

    fun markSelectedSessionUnavailable() {
        val state = runtimeStateMutable.value
        val accessKey = state.loadedAccessKey ?: return
        recordUnavailableSession(accessKey = accessKey, sessionId = state.persistedState.chatSessionId)
    }

    fun recordUnavailableSession(accessKey: AiAccessContextRuntimeKey, sessionId: String) {
        val unavailable = unavailableSessions(accessKey = accessKey) + sessionId
        unavailableSessionsByAccess[accessKey] = unavailable
        val state = runtimeStateMutable.value
        if (state.loadedAccessKey != accessKey || activeAccessContext?.runtimeKey() != accessKey) {
            return
        }
        val isSelected = state.persistedState.chatSessionId == sessionId
        val updatedState = state.copy(
            unavailableSessionIds = unavailable,
            unlistedRunSessionIds = state.unlistedRunSessionIds - sessionId
        )
        runtimeStateMutable.value = if (isSelected) {
            studyResults.clear()
            activeStopJob?.cancel()
            activeStopJob = null
            activeOlderMessagesJob?.cancel()
            activeOlderMessagesJob = null
            activeLiveJob?.cancel()
            activeLiveJob = null
            updatedState.copy(
                conversationBootstrapState = AiConversationBootstrapState.UNAVAILABLE,
                activeRun = null,
                isLiveAttached = false,
                isLoadingOlderMessages = false,
                composerPhase = if (state.composerPhase == AiComposerPhase.PREPARING_SEND ||
                    state.composerPhase == AiComposerPhase.STARTING_RUN
                ) state.composerPhase else AiComposerPhase.IDLE
            )
        } else {
            updatedState
        }
    }

    private suspend fun persistStateSnapshot(
        snapshot: AiChatRuntimeState,
        draftState: AiChatDraftState
    ) {
        val persistedState = snapshot.persistedState.copy(composerSuggestions = snapshot.serverComposerSuggestions)
        if (snapshot.isHistorySelection) {
            aiChatRepository.refreshDefaultChatCache(
                workspaceId = snapshot.workspaceId,
                state = persistedState,
                importRequest = snapshot.importRequest
            )
        } else {
            aiChatRepository.savePersistedState(
                workspaceId = snapshot.workspaceId,
                state = persistedState,
                importRequest = snapshot.importRequest
            )
        }
        val chatSessionId = snapshot.persistedState.chatSessionId.ifBlank { null }
        if (chatSessionId != null) {
            aiChatRepository.saveDraftState(
                workspaceId = snapshot.workspaceId,
                sessionId = chatSessionId,
                state = draftState.copy(
                    requiresRemoteSessionProvisioning = snapshot.persistedState.remoteSessionProvisioningStatus
                )
            )
        }
    }

    fun clearTagBadgeRuns() {
        recentTagBadgeRun = null
        pendingTagBadgeRuns.clear()
    }

    fun rememberAcceptedTagBadgeRun(response: AiChatStartRunResponse, scope: RecentTagBadgeScope?) {
        recentTagBadgeRun = null
        val runId = response.acceptedRunId ?: return
        if (!response.accepted || response.deduplicated == true || response.activeRun?.runId != runId ||
            !chatRunIdPattern.matches(runId) || scope == null || scope != recentTagBadges?.currentScope()
        ) return
        recentTagBadgeRun = TagBadgeRun(response.sessionId, runId, scope, mutableMapOf())
    }

    fun observeTagBadgeToolResult(event: AiChatLiveEvent.AssistantToolCall) {
        val run = recentTagBadgeRun ?: return
        if (run.runId != event.metadata.runId || run.sessionId != event.metadata.sessionId ||
            run.scope != recentTagBadges?.currentScope()
        ) return
        val toolCall = event.toolCall
        val output = toolCall.output ?: return
        if (toolCall.name == "sql_execute" && toolCall.status == AiChatToolCallStatus.COMPLETED) {
            run.results.putIfAbsent(toolCall.toolCallId, RecentTagBadgeToolResult(output, System.currentTimeMillis()))
        }
    }

    suspend fun triggerTerminalToolRunPostSyncIfNeeded(reason: String, sessionId: String, runId: String) {
        val current = runtimeStateMutable.value
        if (current.persistedState.chatSessionId != sessionId) return
        triggerToolRunPostSyncIfNeeded(reason = reason, terminalRunId = runId, requireOrigin = null)
    }

    suspend fun triggerToolRunPostSyncIfNeeded(reason: String) {
        triggerToolRunPostSyncIfNeeded(reason = reason, terminalRunId = null, requireOrigin = null)
    }

    private suspend fun triggerToolRunPostSyncIfNeeded(
        reason: String,
        terminalRunId: String?,
        requireOrigin: (() -> Unit)?
    ) {
        val pendingSync = toolRunPostSyncMutex.withLock {
            requireOrigin?.invoke()
            val currentState = runtimeStateMutable.value
            if (currentState.persistedState.pendingToolRunPostSync.not()) {
                return@withLock null
            }
            val sessionId = currentState.persistedState.chatSessionId
            val badgeScope = recentTagBadges?.currentScope()
            val now = System.currentTimeMillis()
            pendingTagBadgeRuns.values.removeAll { run ->
                run.scope != badgeScope || run.results.values.none { it.isUnexpired(now) }
            }
            val run = recentTagBadgeRun
            if (run != null && run.sessionId == sessionId &&
                (run.runId == terminalRunId || (terminalRunId == null && currentState.activeRun == null))
            ) {
                recentTagBadgeRun = null
                if (run.scope == badgeScope && run.results.values.any { it.isUnexpired(now) }) {
                    pendingTagBadgeRuns[run.runId] = run
                }
            }

            if (toolRunPostSyncInFlight.value) {
                return@withLock null
            }

            toolRunPostSyncInFlight.value = true
            val origin = ToolRunPostSyncOrigin(currentState.workspaceId, sessionId, studyResults.pending)
            val badges = pendingTagBadgeRuns.values.filter {
                it.scope.workspaceId == origin.workspaceId && it.sessionId == origin.sessionId
            }
            origin to badges
        } ?: return
        val (origin, badgeRuns) = pendingSync

        val request = AutoSyncRequest(
            requestId = UUID.randomUUID().toString(),
            source = AutoSyncSource.AI_CHAT_MUTATION,
            triggeredAtMillis = System.currentTimeMillis(),
            shouldExtendPolling = true,
            allowsVisibleChangeMessage = true
        )

        try {
            // AI tool-backed post-run sync goes through the normal auto-sync event pipeline so
            // review and other surfaces reconcile from the same completion signal.
            autoSyncEventRepository.runAutoSync(request = request)
            toolRunPostSyncMutex.withLock {
                requireOrigin?.invoke()
                for (run in badgeRuns) {
                    if (pendingTagBadgeRuns.remove(run.runId, run)) {
                        recentTagBadges?.submitConfirmedChatInserts(scope = run.scope, results = run.results.values.toList())
                    }
                }
            }
            clearPendingToolRunPostSyncAfterSuccessfulAutoSync(
                origin = origin,
                reason = reason
            )
        } catch (error: CancellationException) {
            releaseToolRunPostSyncInFlight()
            throw error
        } catch (error: Exception) {
            releaseToolRunPostSyncInFlight()
            if (isExpectedTransientToolRunPostSyncFailure(error = error)) {
                return
            }
            observability.recordAiChatWarning(
                warning = AiChatWarning.PostRunSyncFailed(
                    workspaceId = origin.workspaceId,
                    reason = reason,
                    error = error
                )
            )
        } finally {
            // An earlier pull cannot cover a result that arrived while it was running.
            if (studyResults.pending != null && studyResults.pending !== origin.studyResult) {
                scope.launch { triggerToolRunPostSyncIfNeeded(reason = "study_result_pending") }
            }
        }
    }

    suspend fun finishStudySync(result: AiChatStudyResult) {
        if (toolRunPostSyncInFlight.value || studyResults.pending !== result) return
        val origin = ToolRunPostSyncOrigin(result.scope.workspaceId, state.value.persistedState.chatSessionId, result)
        clearPendingToolRunPostSyncAfterSuccessfulAutoSync(origin, "study_result_foreground")
    }

    private suspend fun clearPendingToolRunPostSyncAfterSuccessfulAutoSync(
        origin: ToolRunPostSyncOrigin,
        reason: String
    ) {
        toolRunPostSyncMutex.withLock {
            try {
                if (studyResults.pending != null && studyResults.pending !== origin.studyResult) return@withLock
                val now = System.currentTimeMillis()
                if (pendingTagBadgeRuns.values.any { run ->
                    run.sessionId == origin.sessionId && run.scope.workspaceId == origin.workspaceId &&
                        run.results.values.any { it.isUnexpired(now) }
                }) return@withLock
                val currentState = runtimeStateMutable.value
                if (
                    currentState.workspaceId == origin.workspaceId
                    && currentState.persistedState.chatSessionId == origin.sessionId
                ) {
                    if (currentState.persistedState.pendingToolRunPostSync.not()) {
                        return@withLock
                    }

                    val nextState = currentState.copy(
                        persistedState = clearPendingToolRunPostSync(state = currentState.persistedState),
                        runHadToolCalls = false
                    )

                    try {
                        persistStateNow(snapshot = nextState)
                        runtimeStateMutable.update { state ->
                            if (state.workspaceId == origin.workspaceId && state.persistedState == currentState.persistedState) {
                                state.copy(persistedState = nextState.persistedState, runHadToolCalls = false)
                            } else {
                                state
                            }
                        }
                    } catch (error: CancellationException) {
                        throw error
                    } catch (error: Exception) {
                        observability.recordAiChatWarning(
                            warning = AiChatWarning.PostRunSyncFlagPersistFailed(
                                workspaceId = currentState.workspaceId,
                                reason = reason,
                                error = error
                            )
                        )
                    }
                    return@withLock
                }

                val persistedState = aiChatRepository.loadPersistedState(workspaceId = origin.workspaceId)
                if (
                    persistedState.pendingToolRunPostSync.not()
                    || persistedState.chatSessionId != origin.sessionId
                ) {
                    return@withLock
                }

                try {
                    aiChatRepository.refreshDefaultChatCache(
                        workspaceId = origin.workspaceId,
                        state = clearPendingToolRunPostSync(state = persistedState),
                        importRequest = null
                    )
                } catch (error: CancellationException) {
                    throw error
                } catch (error: Exception) {
                    observability.recordAiChatWarning(
                        warning = AiChatWarning.PostRunSyncFlagPersistFailed(
                            workspaceId = origin.workspaceId,
                            reason = reason,
                            error = error
                        )
                    )
                }
            } finally {
                toolRunPostSyncInFlight.value = false
            }
        }
    }

    private suspend fun releaseToolRunPostSyncInFlight() = withContext(NonCancellable) {
        toolRunPostSyncMutex.withLock {
            toolRunPostSyncInFlight.value = false
        }
    }
}

private val chatRunIdPattern = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", RegexOption.IGNORE_CASE)

private fun isExpectedTransientToolRunPostSyncFailure(error: Throwable): Boolean {
    var currentError: Throwable? = error
    while (currentError != null) {
        if (
            currentError is CloudRemoteException &&
            isRetryableHttpStatusCode(statusCode = currentError.statusCode)
        ) {
            return true
        }
        if (
            currentError is IOException &&
            isLikelyTransientNetworkIoException(error = currentError)
        ) {
            return true
        }
        currentError = currentError.cause
    }
    return false
}

private fun AiChatRuntimeState.toDraftState(): AiChatDraftState {
    return AiChatDraftState(
        draftMessage = draftMessage,
        pendingAttachments = pendingAttachments,
        importRequest = importRequest,
        requiresRemoteSessionProvisioning = persistedState.remoteSessionProvisioningStatus
    )
}
