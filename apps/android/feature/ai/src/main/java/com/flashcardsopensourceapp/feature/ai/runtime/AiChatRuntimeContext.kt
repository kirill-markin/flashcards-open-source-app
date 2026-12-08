package com.flashcardsopensourceapp.feature.ai.runtime

import com.flashcardsopensourceapp.core.observability.AppObservability
import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.data.local.ai.diagnostics.AiChatDiagnosticsLogger
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.model.ai.AiImportTargetChangedException
import com.flashcardsopensourceapp.data.local.model.ai.AiChatImportRequest
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment
import com.flashcardsopensourceapp.data.local.model.ai.AiChatDraftState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatPersistedState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatResumeDiagnostics
import com.flashcardsopensourceapp.data.local.model.ai.AiUsageStatus
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatus
import com.flashcardsopensourceapp.data.local.network.isLikelyTransientNetworkIoException
import com.flashcardsopensourceapp.data.local.network.isRetryableHttpStatusCode
import com.flashcardsopensourceapp.data.local.repository.AiChatRepository
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncEventRepository
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncRequest
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncSource
import com.flashcardsopensourceapp.feature.ai.input.deleteAiChatAttachmentStagedFiles
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiAccessContext
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiChatRuntimeState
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
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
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
        val sessionId: String
    )

    private val toolRunPostSyncMutex = Mutex()
    private val persistedStateWriteMutex = Mutex()
    private val persistedStateWriteRequestVersion = AtomicLong(0L)
    private val composerFocusRequestVersion = AtomicLong(0L)
    private var isToolRunPostSyncInFlight: Boolean = false
    private var supersededImportRequest: AiChatImportRequest? = null
    val runtimeStateMutable = MutableStateFlow(makeDefaultAiDraftState())
    var activeSendJob: Job? = null
    var activeDictationJob: Job? = null
    var activeAttachmentImportJob: Job? = null
    var activeLiveJob: Job? = null
    var activeWarmUpJob: Job? = null
    var activeBootstrapJob: Job? = null
    var activeAiUsageRefreshJob: Job? = null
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

    /**
     * Rereads this month's AI usage in the background. Only a conversation that can bootstrap has a
     * cloud session to read it with, so no other state creates one just for this.
     */
    fun refreshAiUsage() {
        activeAiUsageRefreshJob?.cancel()
        val accessContext = activeAccessContext
        if (shouldBootstrapConversation(accessContext = accessContext, hasConsent = hasConsent()).not()) {
            aiUsageStateMutable.value = null
            return
        }
        val workspaceId = accessContext?.workspaceId
        activeAiUsageRefreshJob = scope.launch {
            try {
                aiUsageStateMutable.value = aiChatRepository.loadAiUsage(workspaceId = workspaceId)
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
        val requestVersion = persistedStateWriteRequestVersion.incrementAndGet()
        scope.launch {
            persistedStateWriteMutex.withLock {
                if (
                    requestVersion != persistedStateWriteRequestVersion.get() ||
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

    fun persistDraft(snapshot: AiChatRuntimeState) {
        scope.launch {
            if (snapshot.importRequest == null) {
                persistDraftSnapshot(snapshot = snapshot)
            } else {
                persistedStateWriteMutex.withLock {
                    persistDraftSnapshot(snapshot = snapshot)
                }
            }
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

    fun isImportOriginCurrent(request: AiChatImportRequest): Boolean {
        val state = runtimeStateMutable.value
        return request != supersededImportRequest &&
            state.workspaceId == request.target.workspaceId &&
            state.persistedState.chatSessionId == request.sessionId &&
            state.importRequest == request &&
            state.loadedAccessKey == activeAccessContext?.runtimeKey()
    }

    suspend fun persistImportNow(snapshot: AiChatRuntimeState) {
        val request = requireNotNull(snapshot.importRequest)
        persistedStateWriteMutex.withLock {
            if (isImportOriginCurrent(request = request).not()) {
                throw AiImportTargetChangedException()
            }
            persistedStateWriteRequestVersion.incrementAndGet()
            aiChatRepository.saveImportState(
                state = snapshot.persistedState.copy(composerSuggestions = snapshot.serverComposerSuggestions),
                draftState = snapshot.toDraftState()
            )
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
            persistedStateWriteRequestVersion.incrementAndGet()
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
        val requestVersion = persistedStateWriteRequestVersion.incrementAndGet()
        persistedStateWriteMutex.withLock {
            if (requestVersion != persistedStateWriteRequestVersion.get()) {
                return@withLock
            }
            persistStateSnapshot(snapshot = snapshot, draftState = snapshot.toDraftState())
        }
    }

    private suspend fun persistStateSnapshot(
        snapshot: AiChatRuntimeState,
        draftState: AiChatDraftState
    ) {
        aiChatRepository.savePersistedState(
            workspaceId = snapshot.workspaceId,
            state = snapshot.persistedState.copy(
                composerSuggestions = snapshot.serverComposerSuggestions
            ),
            importRequest = snapshot.importRequest
        )
        val chatSessionId = snapshot.persistedState.chatSessionId.ifBlank { null }
        if (chatSessionId != null) {
            aiChatRepository.saveDraftState(
                workspaceId = snapshot.workspaceId,
                sessionId = chatSessionId,
                state = draftState
            )
        }
    }

    suspend fun triggerToolRunPostSyncIfNeeded(reason: String) {
        val origin = toolRunPostSyncMutex.withLock {
            val currentState = runtimeStateMutable.value
            if (currentState.persistedState.pendingToolRunPostSync.not()) {
                return@withLock null
            }
            if (isToolRunPostSyncInFlight) {
                return@withLock null
            }

            isToolRunPostSyncInFlight = true
            ToolRunPostSyncOrigin(
                workspaceId = currentState.workspaceId,
                sessionId = currentState.persistedState.chatSessionId
            )
        }
        if (origin == null) {
            return
        }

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
        }
    }

    private suspend fun clearPendingToolRunPostSyncAfterSuccessfulAutoSync(
        origin: ToolRunPostSyncOrigin,
        reason: String
    ) {
        toolRunPostSyncMutex.withLock {
            try {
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
                        runtimeStateMutable.value = nextState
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
                    aiChatRepository.savePersistedState(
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
                isToolRunPostSyncInFlight = false
            }
        }
    }

    private suspend fun releaseToolRunPostSyncInFlight() {
        toolRunPostSyncMutex.withLock {
            isToolRunPostSyncInFlight = false
        }
    }
}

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
        importRequest = importRequest
    )
}
