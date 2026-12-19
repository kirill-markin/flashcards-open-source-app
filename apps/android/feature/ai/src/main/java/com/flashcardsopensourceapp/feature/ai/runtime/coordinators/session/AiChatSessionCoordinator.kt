package com.flashcardsopensourceapp.feature.ai.runtime.coordinators.session

import androidx.compose.ui.text.TextRange
import com.flashcardsopensourceapp.data.local.ai.diagnostics.AiChatDiagnosticsLogger
import com.flashcardsopensourceapp.data.local.ai.store.AiGuestDraftTransfer
import com.flashcardsopensourceapp.data.local.ai.store.AiGuestDraftTransfers
import com.flashcardsopensourceapp.data.local.ai.remote.AiChatRemoteException
import com.flashcardsopensourceapp.data.local.model.ai.AiChatImportRequest
import com.flashcardsopensourceapp.data.local.model.ai.AiImportTarget
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment
import com.flashcardsopensourceapp.data.local.model.ai.AiChatComposerSuggestion
import com.flashcardsopensourceapp.data.local.model.ai.AiChatDraftState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatDictationState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatPersistedState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatSessionProvisioningResult
import com.flashcardsopensourceapp.data.local.model.ai.AiChatSessionSnapshot
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.repository.AiChatPreparedRemoteSession
import com.flashcardsopensourceapp.feature.ai.AiComposerSelection
import com.flashcardsopensourceapp.feature.ai.emptyAiBootstrapErrorPresentation
import com.flashcardsopensourceapp.feature.ai.runtime.AiChatRuntimeContext
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiChatRuntimeState
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiComposerPhase
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiConversationBootstrapState
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.makeAiChatSessionId
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.makeAiDraftState
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.canLeaveAiChat
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.canReplaceAiDraft
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.runtimeKey
import com.flashcardsopensourceapp.feature.ai.runtime.coordinators.bootstrap.isRetryableBootstrapFailure
import com.flashcardsopensourceapp.feature.ai.runtime.observability.AiChatBreadcrumb
import com.flashcardsopensourceapp.feature.ai.runtime.observability.AiChatExceptionEvent
import com.flashcardsopensourceapp.feature.ai.runtime.observability.AiChatFailureIssueDisposition
import com.flashcardsopensourceapp.feature.ai.runtime.observability.AiChatWarning
import com.flashcardsopensourceapp.feature.ai.runtime.observability.aiChatFailureIssueDisposition
import com.flashcardsopensourceapp.feature.ai.runtime.observability.aiChatFailureWarningMessage
import com.flashcardsopensourceapp.feature.ai.runtime.observability.aiChatRemoteErrorDetails
import com.flashcardsopensourceapp.feature.ai.runtime.observability.makeAiBootstrapErrorPresentation
import com.flashcardsopensourceapp.feature.ai.runtime.observability.recordAiChatBreadcrumb
import com.flashcardsopensourceapp.feature.ai.runtime.observability.recordAiChatException
import com.flashcardsopensourceapp.feature.ai.runtime.observability.recordAiChatWarning
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNot
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.util.UUID

internal class AiChatSessionCoordinator(
    private val context: AiChatRuntimeContext,
    private val detachLiveStream: (String) -> Unit,
    private val cancelActiveDictation: (String) -> Unit
) {
    fun selectHistorySession(sessionId: String, isKnownRemote: Boolean) {
        val source = context.runtimeStateMutable.value
        val hasRemoteProof = isKnownRemote || (source.persistedState.chatSessionId == sessionId &&
            source.persistedState.remoteSessionProvisioningStatus == false)
        cancelPreviousConversationJobs(reason = "a history chat was selected")
        context.runtimeStateMutable.value = makeAiDraftState(
            workspaceId = source.workspaceId,
            persistedState = source.persistedState.copy(
                chatSessionId = sessionId,
                messages = emptyList(),
                pendingToolRunPostSync = false,
                requiresRemoteSessionProvisioning = false,
                isRemoteSessionProvisioningUnknown = !hasRemoteProof,
                composerSuggestions = emptyList()
            )
        ).copy(
            loadedAccessKey = source.loadedAccessKey,
            isHistorySelection = true,
            unlistedRunSessionIds = source.unlistedRunSessionIds,
            unavailableSessionIds = source.unavailableSessionIds,
            conversationScopeId = sessionId,
            conversationBootstrapState = AiConversationBootstrapState.LOADING
        )
        context.refreshPendingRunUsage()
    }

    fun startFreshConversation(
        draftMessage: String,
        pendingAttachments: List<AiChatAttachment>,
        shouldFocusComposer: Boolean
    ) {
        val workspaceId = context.runtimeStateMutable.value.workspaceId
        val targetSessionId = makeAiChatSessionId()
        prepareFreshConversation(
            targetSessionId = targetSessionId,
            draft = AiChatDraftState(draftMessage = draftMessage, pendingAttachments = pendingAttachments),
            shouldFocusComposer = shouldFocusComposer
        )
        initializeFreshConversation(workspaceId = workspaceId, targetSessionId = targetSessionId)
    }

    fun prepareImportConversation(
        draftMessage: String,
        pendingAttachments: List<AiChatAttachment>,
        target: AiImportTarget
    ) {
        val targetSessionId = makeAiChatSessionId()
        prepareFreshConversation(
            targetSessionId = targetSessionId,
            draft = AiChatDraftState(
                draftMessage = draftMessage,
                pendingAttachments = pendingAttachments,
                importRequest = AiChatImportRequest(
                    target = target,
                    sessionId = targetSessionId,
                    clientRequestId = UUID.randomUUID().toString().lowercase(),
                    draftMessage = draftMessage,
                    attachmentIds = pendingAttachments.map { attachment -> attachment.id }
                )
            ),
            shouldFocusComposer = false
        )
    }

    fun recoverUnavailableDraft() {
        val origin = context.runtimeStateMutable.value
        val workspaceId = origin.workspaceId ?: return
        if (origin.loadedAccessKey != context.activeAccessContext?.runtimeKey() ||
            origin.conversationBootstrapState != AiConversationBootstrapState.UNAVAILABLE ||
            !canLeaveAiChat(state = origin) ||
            (origin.draftMessage.isBlank() && origin.pendingAttachments.isEmpty())
        ) {
            return
        }
        val targetSessionId = makeAiChatSessionId()
        val targetDraft = AiChatDraftState(
            draftMessage = origin.draftMessage,
            pendingAttachments = origin.pendingAttachments,
            importRequest = origin.importRequest?.copy(
                sessionId = targetSessionId,
                clientRequestId = UUID.randomUUID().toString().lowercase()
            ),
            requiresRemoteSessionProvisioning = true
        )
        context.runtimeStateMutable.value = origin.copy(isRecoveringDraft = true)
        context.scope.launch {
            try {
                context.moveUnavailableDraft(
                    origin = origin,
                    workspaceId = workspaceId,
                    targetState = origin.freshChatState(sessionId = targetSessionId),
                    targetDraft = targetDraft
                )
                if (context.isRecoveringDraft(origin = origin)) {
                    prepareFreshConversation(
                        targetSessionId = targetSessionId,
                        draft = targetDraft,
                        shouldFocusComposer = false
                    )
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                AiChatDiagnosticsLogger.error(
                    event = "ai_chat_draft_recovery_failed",
                    fields = listOf("workspaceId" to workspaceId, "sessionId" to origin.persistedState.chatSessionId),
                    throwable = error
                )
                if (context.isRecoveringDraft(origin = origin)) {
                    context.runtimeStateMutable.update { state ->
                        state.copy(activeAlert = context.textProvider.generalError(
                            message = context.textProvider.draftRecoveryFailed
                        ))
                    }
                }
            } finally {
                if (context.isRecoveringDraft(origin = origin)) {
                    context.runtimeStateMutable.update { state -> state.copy(isRecoveringDraft = false) }
                }
            }
        }
    }

    suspend fun observeGuestDraftTransfers(transfers: AiGuestDraftTransfers) {
        // A failed disk write must not trigger a retry just by releasing the composer.
        val available = context.state.filterNot { it.isRecoveringDraft }
        combine(transfers.pending, available, context.screenVisibility) { transfer, state, visible ->
            val target = transfer?.target ?: return@combine null
            if (!canRestoreGuestDraft(state, target)) return@combine null
            Triple(transfer, state.persistedState.chatSessionId, visible)
        }.distinctUntilChanged().collect { ready ->
            if (ready != null) restoreGuestDraft(transfers, ready.first)
        }
    }

    private fun canRestoreGuestDraft(state: AiChatRuntimeState, target: AiImportTarget): Boolean {
        val access = context.activeAccessContext ?: return false
        return state.loadedAccessKey == access.runtimeKey() && access.cloudState == CloudAccountState.LINKED &&
            access.linkedUserId == target.linkedUserId && state.workspaceId == target.workspaceId &&
            access.workspaceId == target.workspaceId && context.currentServerConfiguration() == target.configuration &&
            state.conversationBootstrapState == AiConversationBootstrapState.READY &&
            canReplaceAiDraft(state) && context.hasConsent()
    }

    private suspend fun restoreGuestDraft(transfers: AiGuestDraftTransfers, transfer: AiGuestDraftTransfer) {
        val origin = context.runtimeStateMutable.value
        val target = transfer.target ?: return
        val sessionId = origin.persistedState.chatSessionId
        fun canApply(): Boolean {
            val state = context.runtimeStateMutable.value
            return state.persistedState.chatSessionId == sessionId && state.isHistorySelection == origin.isHistorySelection &&
                transfers.isCurrent(target) && canRestoreGuestDraft(state, target)
        }
        if (!canApply()) return
        val reuse = !origin.isHistorySelection && transfer.source.linkedUserId == target.linkedUserId &&
            transfer.source.workspaceId == target.workspaceId && sessionId == transfer.sourceSessionId
        val destinationId = if (reuse) sessionId else transfer.freshSessionId
        try {
            val delivered = context.saveLinkedGuestDraft(transfers, transfer, destinationId) { draft ->
                if (!canApply()) return@saveLinkedGuestDraft null
                val current = context.runtimeStateMutable.value
                val selection = AiComposerSelection()
                transfer.selection?.let { (start, end) ->
                    selection.save(destinationId, draft.draftMessage, TextRange(start, end))
                }
                val reason = "a linked guest draft was accepted"
                val next = if (reuse) {
                    // The initial bootstrap read can still be pending while the composer is READY.
                    cancelBootstrap(reason)
                    current
                } else {
                    cancelPreviousConversationJobs(reason)
                    makeAiDraftState(current.workspaceId, current.freshChatState(destinationId)).copy(
                        loadedAccessKey = current.loadedAccessKey,
                        conversationScopeId = destinationId,
                        unlistedRunSessionIds = current.unlistedRunSessionIds,
                        unavailableSessionIds = current.unavailableSessionIds
                    )
                }
                next.copy(
                    draftMessage = draft.draftMessage,
                    pendingAttachments = draft.pendingAttachments,
                    importRequest = draft.importRequest,
                    composerSelection = selection
                )
            }
            if (delivered && !reuse) {
                context.lastBootstrapFailureRetryable = false
                context.refreshPendingRunUsage()
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            AiChatDiagnosticsLogger.error(
                event = "ai_chat_draft_recovery_failed",
                fields = listOf("workspaceId" to origin.workspaceId, "sessionId" to destinationId),
                throwable = error
            )
            if (canApply()) context.runtimeStateMutable.update { it.copy(errorMessage = context.textProvider.draftRecoveryFailed) }
        }
    }

    private fun prepareFreshConversation(
        targetSessionId: String,
        draft: AiChatDraftState,
        shouldFocusComposer: Boolean
    ) {
        cancelActiveDictation("AI dictation cancelled because a new chat was requested.")
        val currentState = context.runtimeStateMutable.value
        if (currentState.conversationBootstrapState == AiConversationBootstrapState.READY ||
            (!currentState.isHistorySelection && currentState.conversationBootstrapState != AiConversationBootstrapState.UNAVAILABLE)
        ) {
            context.persistDraft(snapshot = currentState)
        }
        val composerFocusRequestVersion = if (shouldFocusComposer) context.nextComposerFocusRequestVersion() else null
        context.lastBootstrapFailureRetryable = false
        context.runtimeStateMutable.update { state ->
            state.copy(
                persistedState = state.freshChatState(sessionId = targetSessionId),
                isHistorySelection = false,
                isRecoveringDraft = false,
                conversationScopeId = targetSessionId,
                hasOlder = false,
                oldestCursor = null,
                isLoadingOlderMessages = false,
                activeRun = null,
                runHadToolCalls = false,
                isLiveAttached = false,
                draftMessage = draft.draftMessage,
                pendingAttachments = draft.pendingAttachments,
                importRequest = draft.importRequest,
                pendingComposerFocusRequestVersion = composerFocusRequestVersion,
                serverComposerSuggestions = state.serverComposerSuggestions,
                composerPhase = AiComposerPhase.IDLE,
                dictationState = AiChatDictationState.IDLE,
                conversationBootstrapState = AiConversationBootstrapState.READY,
                conversationBootstrapErrorPresentation = emptyAiBootstrapErrorPresentation(),
                repairStatus = null,
                activeAlert = null,
                errorMessage = ""
            )
        }
        context.persistCurrentState()
        cancelPreviousConversationJobs(reason = "a new chat was requested")
        context.refreshPendingRunUsage()
    }

    fun canApplySessionScopedResult(targetSessionId: String): Boolean {
        val state = context.runtimeStateMutable.value
        return state.persistedState.chatSessionId == targetSessionId
    }

    suspend fun ensureSessionIdIfNeeded(): AiChatSessionProvisioningResult {
        return ensureSessionIdIfNeeded(
            preparedSession = null,
            persistEnsuredSessionState = {
                context.persistCurrentState()
            }
        )
    }

    suspend fun ensureSessionIdIfNeededPreservingDraft(
        draftState: AiChatDraftState,
        preparedSession: AiChatPreparedRemoteSession?
    ): AiChatSessionProvisioningResult {
        return ensureSessionIdIfNeeded(
            preparedSession = preparedSession,
            persistEnsuredSessionState = {
                context.persistCurrentStatePreservingDraft(draftState = draftState)
            }
        )
    }

    private suspend fun ensureSessionIdIfNeeded(
        preparedSession: AiChatPreparedRemoteSession?,
        persistEnsuredSessionState: () -> Unit
    ): AiChatSessionProvisioningResult {
        var currentState: AiChatRuntimeState = context.runtimeStateMutable.value
        var currentSessionId: String = currentState.persistedState.chatSessionId
        if (
            currentSessionId.isNotBlank()
            && currentState.persistedState.requiresRemoteSessionProvisioning
        ) {
            cancelActiveFreshSessionProvisioningIfNeeded(targetSessionId = currentSessionId)
        } else if (currentSessionId.isNotBlank()) {
            awaitActiveFreshSessionProvisioningIfNeeded(targetSessionId = currentSessionId)
        }
        currentState = context.runtimeStateMutable.value
        currentSessionId = currentState.persistedState.chatSessionId
        if (
            currentSessionId.isNotBlank()
            && currentState.persistedState.requiresRemoteSessionProvisioning
        ) {
            val snapshot = createSessionSnapshotForSend(
                preparedSession = preparedSession,
                currentState = currentState,
                targetSessionId = currentSessionId
            )
            var didApplyProvisionedSession: Boolean = false
            context.runtimeStateMutable.update { state ->
                if (
                    state.workspaceId != currentState.workspaceId
                    || state.persistedState.chatSessionId != currentSessionId
                ) {
                    return@update state
                }
                didApplyProvisionedSession = true
                updateComposerSuggestions(
                    state = state.copy(
                        persistedState = state.persistedState.copy(
                            lastKnownChatConfig = snapshot.chatConfig,
                            requiresRemoteSessionProvisioning = false,
                            isRemoteSessionProvisioningUnknown = false
                        ),
                        conversationScopeId = snapshot.conversationScopeId,
                        activeAlert = null,
                        errorMessage = ""
                    ),
                    nextSuggestions = snapshot.composerSuggestions
                )
            }
            if (didApplyProvisionedSession.not()) {
                throw CancellationException("AI pending session provisioning was superseded.")
            }
            persistEnsuredSessionState()
            context.lastBootstrapFailureRetryable = false
            return AiChatSessionProvisioningResult(
                sessionId = currentSessionId,
                snapshot = snapshot
            )
        }
        if (currentSessionId.isNotBlank()) {
            return AiChatSessionProvisioningResult(
                sessionId = currentSessionId,
                snapshot = null
            )
        }
        if (preparedSession != null) {
            return ensureNewSessionFromPreparedSession(
                preparedSession = preparedSession,
                currentState = currentState,
                persistEnsuredSessionState = persistEnsuredSessionState
            )
        }
        val ensuredSession = context.aiChatRepository.ensureSessionId(
            workspaceId = currentState.workspaceId,
            persistedState = currentState.persistedState,
            provisionalSessionId = null,
            uiLocale = context.currentUiLocaleTag()
        )
        val ensuredSnapshot = ensuredSession.snapshot
        if (ensuredSnapshot != null) {
            context.runtimeStateMutable.update { state ->
                if (state.persistedState.chatSessionId.isNotBlank()) {
                    return@update state
                }
                updateComposerSuggestions(
                    state = state.copy(
                        persistedState = state.persistedState.copy(
                            chatSessionId = ensuredSession.sessionId,
                            lastKnownChatConfig = ensuredSnapshot.chatConfig,
                            requiresRemoteSessionProvisioning = false,
                            isRemoteSessionProvisioningUnknown = false
                        ),
                        conversationScopeId = ensuredSnapshot.conversationScopeId,
                        activeAlert = null,
                        errorMessage = ""
                    ),
                    nextSuggestions = ensuredSnapshot.composerSuggestions
                )
            }
            persistEnsuredSessionState()
            context.lastBootstrapFailureRetryable = false
        }
        return ensuredSession
    }

    private suspend fun createSessionSnapshotForSend(
        preparedSession: AiChatPreparedRemoteSession?,
        currentState: AiChatRuntimeState,
        targetSessionId: String
    ): AiChatSessionSnapshot {
        if (preparedSession != null) {
            return createNewAiChatSessionFromPreparedSessionOnce(
                context = context,
                preparedSession = preparedSession,
                targetSessionId = targetSessionId
            )
        }
        return createNewAiChatSessionOnce(
            context = context,
            workspaceId = currentState.workspaceId,
            targetSessionId = targetSessionId
        )
    }

    private suspend fun ensureNewSessionFromPreparedSession(
        preparedSession: AiChatPreparedRemoteSession,
        currentState: AiChatRuntimeState,
        persistEnsuredSessionState: () -> Unit
    ): AiChatSessionProvisioningResult {
        val ensuredSessionId = context.aiChatRepository.makeExplicitSessionId()
        val snapshot = createNewAiChatSessionFromPreparedSessionOnce(
            context = context,
            preparedSession = preparedSession,
            targetSessionId = ensuredSessionId
        )
        var didApplyEnsuredSession: Boolean = false
        context.runtimeStateMutable.update { state ->
            if (
                state.workspaceId != currentState.workspaceId
                || state.persistedState.chatSessionId.isNotBlank()
            ) {
                return@update state
            }
            didApplyEnsuredSession = true
            updateComposerSuggestions(
                state = state.copy(
                    persistedState = state.persistedState.copy(
                        chatSessionId = ensuredSessionId,
                        lastKnownChatConfig = snapshot.chatConfig,
                        requiresRemoteSessionProvisioning = false,
                        isRemoteSessionProvisioningUnknown = false
                    ),
                    conversationScopeId = snapshot.conversationScopeId,
                    activeAlert = null,
                    errorMessage = ""
                ),
                nextSuggestions = snapshot.composerSuggestions
            )
        }
        if (didApplyEnsuredSession.not()) {
            throw CancellationException("AI session provisioning was superseded.")
        }
        persistEnsuredSessionState()
        context.lastBootstrapFailureRetryable = false
        return AiChatSessionProvisioningResult(
            sessionId = ensuredSessionId,
            snapshot = snapshot
        )
    }

    private suspend fun awaitActiveFreshSessionProvisioningIfNeeded(targetSessionId: String) {
        val activeFreshSessionJob = context.activeFreshSessionJob
        if (activeFreshSessionJob?.isActive != true) {
            return
        }
        if (context.activeFreshSessionTargetSessionId != targetSessionId) {
            return
        }
        activeFreshSessionJob.join()
    }

    private fun cancelActiveFreshSessionProvisioningIfNeeded(targetSessionId: String) {
        if (context.activeFreshSessionTargetSessionId != targetSessionId) {
            return
        }
        val activeFreshSessionJob = context.activeFreshSessionJob
        if (activeFreshSessionJob?.isActive == true) {
            activeFreshSessionJob.cancel(
                cause = CancellationException(
                    "AI fresh session creation cancelled because a user action is provisioning the session."
                )
            )
        }
        context.activeFreshSessionJob = null
        context.activeFreshSessionTargetSessionId = null
    }

    private fun cancelPreviousConversationJobs(reason: String) {
        context.studyResults.clear()
        context.activeStopJob?.cancel()
        context.activeStopJob = null
        context.activeOlderMessagesJob?.cancel()
        context.activeOlderMessagesJob = null
        context.activeFreshSessionJob?.cancel(
            cause = CancellationException("AI fresh session creation cancelled because $reason.")
        )
        context.activeFreshSessionJob = null
        context.activeFreshSessionTargetSessionId = null
        context.activeSendJob?.cancel(
            cause = CancellationException("AI send cancelled because $reason.")
        )
        context.activeSendJob = null
        cancelBootstrap(reason)
        context.activeWarmUpJob?.cancel(
            cause = CancellationException("AI warm-up cancelled because $reason.")
        )
        context.activeWarmUpJob = null
        detachLiveStream("AI live stream detached because $reason.")
    }

    private fun cancelBootstrap(reason: String) {
        context.activeBootstrapJob?.cancel(
            cause = CancellationException("AI bootstrap cancelled because $reason.")
        )
        context.activeBootstrapJob = null
    }

    private fun initializeFreshConversation(workspaceId: String?, targetSessionId: String) {
        context.activeFreshSessionTargetSessionId = targetSessionId
        lateinit var freshSessionJob: Job
        freshSessionJob = context.scope.launch(start = CoroutineStart.LAZY) {
            try {
                val snapshot = createNewAiChatSessionWithBootstrapRetry(
                    context = context,
                    workspaceId = workspaceId,
                    targetSessionId = targetSessionId,
                    retryEvent = "new_chat_session_retrying"
                )
                if (context.activeFreshSessionJob !== freshSessionJob) {
                    return@launch
                }
                if (
                    context.runtimeStateMutable.value.workspaceId != workspaceId
                    || canApplySessionScopedResult(targetSessionId = targetSessionId).not()
                ) {
                    return@launch
                }
                context.lastBootstrapFailureRetryable = false
                context.runtimeStateMutable.update { state ->
                    updateComposerSuggestions(
                        state = state.copy(
                            workspaceId = workspaceId,
                            persistedState = state.persistedState.copy(
                                lastKnownChatConfig = snapshot.chatConfig,
                                requiresRemoteSessionProvisioning = false,
                                isRemoteSessionProvisioningUnknown = false
                            ),
                            conversationScopeId = snapshot.conversationScopeId,
                            activeAlert = null,
                            errorMessage = ""
                        ),
                        nextSuggestions = snapshot.composerSuggestions
                    )
                }
                context.persistCurrentState()
            } catch (error: CancellationException) {
                context.observability.recordAiChatBreadcrumb(
                    breadcrumb = AiChatBreadcrumb.NewChatCancelled(
                        workspaceId = context.runtimeStateMutable.value.workspaceId,
                        cloudState = currentCloudState().name,
                        chatSessionId = context.runtimeStateMutable.value.persistedState.chatSessionId,
                        message = error.message
                    )
                )
                throw error
            } catch (error: Exception) {
                if (context.activeFreshSessionJob !== freshSessionJob) {
                    return@launch
                }
                handleNewChatFailure(
                    workspaceId = workspaceId,
                    targetSessionId = targetSessionId,
                    error = error
                )
            } finally {
                if (context.activeFreshSessionJob === freshSessionJob) {
                    context.activeFreshSessionJob = null
                    context.activeFreshSessionTargetSessionId = null
                }
            }
        }
        context.activeFreshSessionJob = freshSessionJob
        freshSessionJob.start()
    }

    private fun handleNewChatFailure(
        workspaceId: String?,
        targetSessionId: String,
        error: Exception
    ) {
        if (
            context.runtimeStateMutable.value.workspaceId != workspaceId
            || canApplySessionScopedResult(targetSessionId = targetSessionId).not()
        ) {
            return
        }
        val remoteError = error as? AiChatRemoteException
        val presentation = makeAiBootstrapErrorPresentation(
            error = error,
            configuration = currentServerConfiguration(),
            textProvider = context.textProvider
        )
        context.lastBootstrapFailureRetryable = isRetryableBootstrapFailure(error = error)

        when (aiChatFailureIssueDisposition(error = error)) {
            AiChatFailureIssueDisposition.NONE -> Unit
            AiChatFailureIssueDisposition.WARNING -> {
                context.observability.recordAiChatWarning(
                    warning = AiChatWarning.NewChatFailureHandled(
                        workspaceId = context.runtimeStateMutable.value.workspaceId,
                        cloudState = currentCloudState().name,
                        chatSessionId = context.runtimeStateMutable.value.persistedState.chatSessionId,
                        messageCount = context.runtimeStateMutable.value.persistedState.messages.size,
                        remoteError = aiChatRemoteErrorDetails(error = remoteError),
                        message = aiChatFailureWarningMessage(error = error)
                    )
                )
            }
            AiChatFailureIssueDisposition.EXCEPTION -> {
                context.observability.recordAiChatException(
                    exception = AiChatExceptionEvent.NewChatFailureHandled(
                        workspaceId = context.runtimeStateMutable.value.workspaceId,
                        cloudState = currentCloudState().name,
                        chatSessionId = context.runtimeStateMutable.value.persistedState.chatSessionId,
                        messageCount = context.runtimeStateMutable.value.persistedState.messages.size,
                        userFacingMessage = presentation.message,
                        remoteError = aiChatRemoteErrorDetails(error = remoteError),
                        error = error
                    )
                )
            }
        }

        context.runtimeStateMutable.update { state ->
            state.copy(
                conversationBootstrapState = AiConversationBootstrapState.FAILED,
                conversationBootstrapErrorPresentation = presentation,
                activeAlert = null,
                errorMessage = ""
            )
        }
    }

    private fun currentCloudState(): CloudAccountState {
        return context.currentCloudState()
    }

    private fun currentServerConfiguration(): CloudServiceConfiguration {
        return context.currentServerConfiguration()
    }

    private fun updateComposerSuggestions(
        state: AiChatRuntimeState,
        nextSuggestions: List<AiChatComposerSuggestion>
    ): AiChatRuntimeState {
        return state.copy(serverComposerSuggestions = nextSuggestions)
    }
}

private fun AiChatRuntimeState.freshChatState(sessionId: String): AiChatPersistedState =
    persistedState.copy(
        messages = emptyList(),
        chatSessionId = sessionId,
        pendingToolRunPostSync = false,
        requiresRemoteSessionProvisioning = true,
        isRemoteSessionProvisioningUnknown = false,
        composerSuggestions = serverComposerSuggestions
    )
