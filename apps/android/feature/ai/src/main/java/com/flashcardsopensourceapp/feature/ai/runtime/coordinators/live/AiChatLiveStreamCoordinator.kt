package com.flashcardsopensourceapp.feature.ai.runtime.coordinators.live

import com.flashcardsopensourceapp.core.observability.AndroidExceptionIssueEvent
import com.flashcardsopensourceapp.data.local.ai.diagnostics.AiChatDiagnosticsLogger
import com.flashcardsopensourceapp.data.local.ai.remote.AiChatLiveAttachThrottledException
import com.flashcardsopensourceapp.data.local.ai.remote.AiChatLiveStreamException
import com.flashcardsopensourceapp.data.local.ai.remote.AiChatRemoteException
import com.flashcardsopensourceapp.data.local.ai.remote.aiChatLiveStreamEndedBeforeTerminalCode
import com.flashcardsopensourceapp.data.local.ai.remote.aiChatLiveStreamReadFailedCode
import com.flashcardsopensourceapp.data.local.model.ai.AiChatActiveRun
import com.flashcardsopensourceapp.data.local.model.ai.AiChatBootstrapResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiChatLiveEvent
import com.flashcardsopensourceapp.data.local.model.ai.AiChatLiveStreamEnvelope
import com.flashcardsopensourceapp.data.local.model.ai.AiChatReasoningSummary
import com.flashcardsopensourceapp.data.local.model.ai.AiChatResumeDiagnostics
import com.flashcardsopensourceapp.data.local.model.ai.AiChatRunTerminalOutcome
import com.flashcardsopensourceapp.data.local.model.ai.AiChatStartRunResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiChatToolCallStatus
import com.flashcardsopensourceapp.feature.ai.runtime.AiChatRuntimeContext
import com.flashcardsopensourceapp.feature.ai.runtime.aiChatBootstrapPageLimit
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiComposerPhase
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiConversationBootstrapState
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.clearOptimisticAssistantStatusIfNeeded
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.completeAssistantReasoningSummary
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.finalizeAssistantMessage
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.latestAssistantError
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.runTerminalErrorCode
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.setPendingToolRunPostSync
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.upsertAssistantReasoningSummary
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.upsertAssistantText
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.upsertAssistantToolCall
import com.flashcardsopensourceapp.feature.ai.runtime.errors.AiErrorSurface
import com.flashcardsopensourceapp.feature.ai.runtime.observability.AiChatFailureIssueDisposition
import com.flashcardsopensourceapp.feature.ai.runtime.observability.aiChatFailureIssueDisposition
import com.flashcardsopensourceapp.feature.ai.runtime.observability.makeAiErrorAlert
import com.flashcardsopensourceapp.feature.ai.runtime.observability.makeAiUserFacingErrorPresentation
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

private enum class AiLiveAttachDisposition {
    PENDING,
    TERMINAL_EVENT_SEEN
}

private val liveAttachThrottleRecoveryDelaysMs: List<Long> = listOf(500L, 1_000L, 2_000L, 4_000L)

private const val maximumLiveAttachThrottleRecoveryDelayMs: Long = 4_000L

/**
 * Backoff before retrying a live attach the backend throttled, or null when the failure must surface.
 */
private fun liveAttachThrottleRecoveryDelayMs(
    throttledError: AiChatLiveAttachThrottledException,
    attemptCount: Int
): Long? {
    val fallbackDelayMs = liveAttachThrottleRecoveryDelaysMs.getOrNull(index = attemptCount) ?: return null
    val requestedDelayMs = throttledError.retryAfterMs ?: fallbackDelayMs
    return minOf(maxOf(fallbackDelayMs, requestedDelayMs), maximumLiveAttachThrottleRecoveryDelayMs)
}

/**
 * Whether the composer still owns a live run, so this coordinator must keep its attach alive.
 */
private fun isLiveAiComposerPhase(composerPhase: AiComposerPhase): Boolean {
    return composerPhase == AiComposerPhase.RUNNING || composerPhase == AiComposerPhase.STOPPING
}

internal class AiChatLiveStreamCoordinator(
    private val context: AiChatRuntimeContext,
    private val restartConversationBootstrap: (Boolean, AiChatResumeDiagnostics?) -> Unit,
    private val applyActiveBootstrap: suspend (AiChatBootstrapResponse, String) -> Unit
) {
    fun attachBootstrapLiveIfNeeded(
        workspaceId: String,
        response: AiChatBootstrapResponse,
        resumeDiagnostics: AiChatResumeDiagnostics?
    ) {
        val activeRun = response.activeRun
        if (activeRun == null) {
            detachLiveStream("AI live stream detached because the run is no longer active.")
            return
        }
        if (context.isScreenVisible.not()) {
            detachLiveStream("AI live stream detached because the screen is hidden.")
            return
        }

        attachLiveStream(
            workspaceId = workspaceId,
            sessionId = response.sessionId,
            runId = activeRun.runId,
            liveStream = activeRun.live.stream,
            afterCursor = activeRun.live.cursor,
            resumeDiagnostics = resumeDiagnostics,
            cancellationMessage = "AI live attach restarted from bootstrap."
        )
    }

    fun attachAcceptedLiveStreamIfNeeded(
        workspaceId: String?,
        response: AiChatStartRunResponse
    ) {
        val activeRun = response.activeRun ?: return
        if (activeRun.status != "running") {
            return
        }
        if (context.isScreenVisible.not()) {
            return
        }
        attachLiveStream(
            workspaceId = workspaceId,
            sessionId = response.sessionId,
            runId = activeRun.runId,
            liveStream = activeRun.live.stream,
            afterCursor = activeRun.live.cursor,
            resumeDiagnostics = null,
            cancellationMessage = "AI live attach restarted from accepted run."
        )
    }

    fun reattachAfterStopIfNeeded() {
        val state = context.runtimeStateMutable.value
        val activeRun = state.activeRun ?: return
        if (state.isLiveAttached && context.activeLiveJob?.isActive == true) {
            return
        }
        attachLiveStream(
            workspaceId = state.workspaceId,
            sessionId = state.persistedState.chatSessionId,
            runId = activeRun.runId,
            liveStream = activeRun.live.stream,
            afterCursor = activeRun.live.cursor,
            resumeDiagnostics = null,
            cancellationMessage = "AI live attach restarted after a Stop request."
        )
    }

    fun detachLiveStream(reason: String) {
        context.activeLiveJob?.cancel(
            cause = CancellationException(reason)
        )
        context.activeLiveJob = null
        context.runtimeStateMutable.update { state ->
            state.copy(isLiveAttached = false)
        }
        if (context.runtimeStateMutable.value.conversationBootstrapState == AiConversationBootstrapState.READY) {
            context.persistCurrentState()
        }
    }

    fun finalizeStoppedConversation() {
        context.studyResults.clear()
        if (!context.runtimeStateMutable.value.isLiveAttached) {
            context.activeLiveJob?.cancel()
            context.activeLiveJob = null
        }
        context.runtimeStateMutable.update { state ->
            state.copy(
                persistedState = clearOptimisticAssistantStatusIfNeeded(state = state.persistedState),
                activeRun = null,
                runHadToolCalls = state.runHadToolCalls,
                isLiveAttached = false,
                serverComposerSuggestions = emptyList(),
                composerPhase = AiComposerPhase.IDLE,
                repairStatus = null,
                activeAlert = null,
                errorMessage = ""
            )
        }
        context.persistCurrentState()
    }

    fun reconcileConversationAfterStopNoop() {
        context.activeLiveJob?.cancel(
            cause = CancellationException("AI live attach cancelled because the stop response did not stop the active run.")
        )
        context.activeLiveJob = null
        context.runtimeStateMutable.update { state ->
            state.copy(
                activeRun = null,
                isLiveAttached = false,
                composerPhase = AiComposerPhase.IDLE,
                repairStatus = null,
                errorMessage = ""
            )
        }
        context.persistCurrentState()
        restartConversationBootstrap(true, null)
    }

    private fun attachLiveStream(
        workspaceId: String?,
        sessionId: String,
        runId: String,
        liveStream: AiChatLiveStreamEnvelope,
        afterCursor: String?,
        resumeDiagnostics: AiChatResumeDiagnostics?,
        cancellationMessage: String
    ) {
        if (!context.isScreenVisible) {
            return
        }
        val previousLiveJob = context.activeLiveJob
        lateinit var liveJob: Job
        liveJob = context.scope.launch(start = CoroutineStart.LAZY) {
            var liveAttachDisposition = AiLiveAttachDisposition.PENDING
            var throttleAttemptCount = 0
            context.runtimeStateMutable.update { state ->
                state.copy(isLiveAttached = true)
            }
            context.persistCurrentState()
            try {
                while (true) {
                    try {
                        context.aiChatRepository.attachLiveRun(
                            workspaceId = workspaceId,
                            sessionId = sessionId,
                            runId = runId,
                            liveStream = liveStream,
                            afterCursor = afterCursor,
                            resumeDiagnostics = resumeDiagnostics
                        ).collect { event ->
                            if (event is AiChatLiveEvent.RunTerminal) {
                                liveAttachDisposition = AiLiveAttachDisposition.TERMINAL_EVENT_SEEN
                            }
                            throttleAttemptCount = 0
                            applyLiveEvent(event = event)
                        }
                        if (
                            liveAttachDisposition == AiLiveAttachDisposition.PENDING
                            && context.isScreenVisible
                        ) {
                            reconcileUnexpectedLiveStreamDetach(
                                workspaceId = workspaceId,
                                sessionId = sessionId,
                                runId = runId
                            )
                        }
                        break
                    } catch (error: CancellationException) {
                        throw error
                    } catch (error: Exception) {
                        val throttledError = error as? AiChatLiveAttachThrottledException
                        if (throttledError != null) {
                            val throttleRecoveryDelayMs = liveAttachThrottleRecoveryDelayMs(
                                throttledError = throttledError,
                                attemptCount = throttleAttemptCount
                            )
                            if (throttleRecoveryDelayMs != null) {
                                throttleAttemptCount += 1
                                AiChatDiagnosticsLogger.warn(
                                    event = "ai_live_attach_throttled",
                                    fields = listOf(
                                        "sessionId" to sessionId,
                                        "runId" to runId,
                                        "attempt" to throttleAttemptCount.toString(),
                                        "delayMs" to throttleRecoveryDelayMs.toString(),
                                        "requestId" to throttledError.remoteError.requestId
                                    )
                                )
                                delay(timeMillis = throttleRecoveryDelayMs)
                                // A stop finalizes the conversation without cancelling this job, so
                                // give up quietly instead of alerting over an already idle run.
                                val stateAfterBackoff = context.runtimeStateMutable.value
                                if (
                                    stateAfterBackoff.activeRun?.runId != runId
                                    || isLiveAiComposerPhase(
                                        composerPhase = stateAfterBackoff.composerPhase
                                    ).not()
                                    || context.isScreenVisible.not()
                                ) {
                                    break
                                }
                                continue
                            }
                        }
                        if (isUnexpectedLiveStreamDetach(error = error)) {
                            if (context.isScreenVisible) {
                                reconcileUnexpectedLiveStreamDetach(
                                    workspaceId = workspaceId,
                                    sessionId = sessionId,
                                    runId = runId
                                )
                            }
                            break
                        }
                        val surfacedError = throttledError?.remoteError ?: error
                        val issueDisposition = aiChatFailureIssueDisposition(error = surfacedError)
                        val technicalErrorAlreadyObserved = captureLiveStreamCrashIfNeeded(
                            error = surfacedError,
                            issueDisposition = issueDisposition,
                            workspaceId = workspaceId,
                            sessionId = sessionId,
                            runId = runId
                        )
                        val presentation = makeAiUserFacingErrorPresentation(
                            error = surfacedError,
                            surface = AiErrorSurface.CHAT,
                            configuration = context.currentServerConfiguration(),
                            textProvider = context.textProvider
                        )
                        context.runtimeStateMutable.update { state ->
                            state.copy(
                                isLiveAttached = false,
                                repairStatus = null,
                                activeAlert = makeAiErrorAlert(
                                    presentation = presentation,
                                    technicalErrorAlreadyObserved = technicalErrorAlreadyObserved,
                                    textProvider = context.textProvider
                                ),
                                errorMessage = ""
                            )
                        }
                        context.persistCurrentState()
                        break
                    }
                }
            } finally {
                if (context.activeLiveJob === liveJob) {
                    context.activeLiveJob = null
                    context.runtimeStateMutable.update { state ->
                        val stillStopping = state.workspaceId == workspaceId &&
                            state.persistedState.chatSessionId == sessionId &&
                            state.activeRun?.runId == runId &&
                            state.composerPhase == AiComposerPhase.STOPPING
                        if (stillStopping && context.activeStopJob == null) {
                            state.copy(
                                isLiveAttached = false,
                                composerPhase = AiComposerPhase.RUNNING,
                                activeAlert = state.activeAlert ?: context.textProvider.generalError(
                                    message = context.textProvider.liveStreamEndedBeforeCompletion
                                )
                            )
                        } else {
                            state.copy(isLiveAttached = false)
                        }
                    }
                    context.persistCurrentState()
                }
            }
        }
        context.activeLiveJob = liveJob
        previousLiveJob?.cancel(
            cause = CancellationException(cancellationMessage)
        )
        liveJob.start()
    }

    private fun captureLiveStreamCrashIfNeeded(
        error: Exception,
        issueDisposition: AiChatFailureIssueDisposition,
        workspaceId: String?,
        sessionId: String,
        runId: String
    ): Boolean {
        if (issueDisposition == AiChatFailureIssueDisposition.NONE || error is AiChatRemoteException) {
            return false
        }
        context.observability.captureException(
            event = AndroidExceptionIssueEvent.AiStreamCrash(
                throwable = error,
                workspaceId = workspaceId,
                chatSessionId = sessionId,
                runId = runId,
                requestId = liveStreamCrashRequestId(error = error),
                code = liveStreamCrashCode(error = error),
                appVersion = null,
                clientVersion = null,
                versionCode = null
            )
        )
        return true
    }

    private fun liveStreamCrashRequestId(error: Exception): String? {
        return when (error) {
            is AiChatLiveStreamException -> error.requestId
            else -> null
        }
    }

    private fun liveStreamCrashCode(error: Exception): String {
        return when (error) {
            is AiChatLiveStreamException -> error.code
            else -> error::class.java.simpleName.ifBlank { "exception" }
        }
    }

    private fun isUnexpectedLiveStreamDetach(error: Exception): Boolean {
        val code = (error as? AiChatLiveStreamException)?.code ?: return false
        return code == aiChatLiveStreamEndedBeforeTerminalCode || code == aiChatLiveStreamReadFailedCode
    }

    private suspend fun applyLiveEvent(event: AiChatLiveEvent) {
        if (isCurrentLiveEvent(event).not()) {
            return
        }
        when (event) {
            is AiChatLiveEvent.AssistantDelta -> {
                context.runtimeStateMutable.update { state ->
                    state.copy(
                        persistedState = upsertAssistantText(
                            state = state.persistedState,
                            text = event.text,
                            itemId = event.itemId,
                            cursor = requireNotNull(event.metadata.cursor)
                        ),
                        activeRun = updateActiveRunCursor(
                            activeRun = state.activeRun,
                            cursor = event.metadata.cursor
                        )
                    )
                }
            }

            is AiChatLiveEvent.AssistantToolCall -> {
                context.observeTagBadgeToolResult(event = event)
                context.runtimeStateMutable.update { state ->
                    state.copy(
                        persistedState = setPendingToolRunPostSync(
                            state = upsertAssistantToolCall(
                                state = state.persistedState,
                                toolCall = event.toolCall,
                                itemId = event.itemId,
                                cursor = requireNotNull(event.metadata.cursor)
                            ),
                            pendingToolRunPostSync = true
                        ),
                        activeRun = updateActiveRunCursor(
                            activeRun = state.activeRun,
                            cursor = event.metadata.cursor
                        ),
                        runHadToolCalls = true,
                        repairStatus = null
                    )
                }
            }

            is AiChatLiveEvent.AssistantReasoningStarted -> {
                context.runtimeStateMutable.update { state ->
                    state.copy(
                        persistedState = upsertAssistantReasoningSummary(
                            state = state.persistedState,
                            reasoningSummary = AiChatReasoningSummary(
                                reasoningId = event.reasoningId,
                                summary = "",
                                status = AiChatToolCallStatus.STARTED
                            ),
                            itemId = event.itemId,
                            cursor = requireNotNull(event.metadata.cursor)
                        ),
                        activeRun = updateActiveRunCursor(
                            activeRun = state.activeRun,
                            cursor = event.metadata.cursor
                        ),
                        repairStatus = null
                    )
                }
            }

            is AiChatLiveEvent.AssistantReasoningSummary -> {
                context.runtimeStateMutable.update { state ->
                    state.copy(
                        persistedState = upsertAssistantReasoningSummary(
                            state = state.persistedState,
                            reasoningSummary = event.reasoningSummary,
                            itemId = event.itemId,
                            cursor = requireNotNull(event.metadata.cursor)
                        ),
                        activeRun = updateActiveRunCursor(
                            activeRun = state.activeRun,
                            cursor = event.metadata.cursor
                        ),
                        repairStatus = null
                    )
                }
            }

            is AiChatLiveEvent.AssistantReasoningDone -> {
                context.runtimeStateMutable.update { state ->
                    state.copy(
                        persistedState = completeAssistantReasoningSummary(
                            state = state.persistedState,
                            reasoningId = event.reasoningId,
                            itemId = event.itemId,
                            cursor = requireNotNull(event.metadata.cursor)
                        ),
                        activeRun = updateActiveRunCursor(
                            activeRun = state.activeRun,
                            cursor = event.metadata.cursor
                        ),
                        repairStatus = null
                    )
                }
            }

            is AiChatLiveEvent.AssistantMessageDone -> {
                val finalizedState = finalizeAssistantMessage(
                    state = context.runtimeStateMutable.value.persistedState,
                    content = event.content,
                    itemId = event.itemId,
                    cursor = event.metadata.cursor ?: "",
                    isError = event.isError,
                    errorCode = event.errorCode,
                    isStopped = event.isStopped,
                    completedAtMillis = event.completedAtMillis
                )
                if (finalizedState == null) {
                    restartConversationBootstrap(true, null)
                    return
                }
                context.runtimeStateMutable.update { state ->
                    state.copy(
                        persistedState = finalizedState,
                        activeRun = updateActiveRunCursor(
                            activeRun = state.activeRun,
                            cursor = event.metadata.cursor
                        ),
                        repairStatus = null
                    )
                }
            }

            is AiChatLiveEvent.ComposerSuggestionsUpdated -> {
                context.runtimeStateMutable.update { state ->
                    state.copy(serverComposerSuggestions = event.suggestions)
                }
            }

            is AiChatLiveEvent.RepairStatus -> {
                context.runtimeStateMutable.update { state ->
                    state.copy(
                        activeRun = updateActiveRunCursor(
                            activeRun = state.activeRun,
                            cursor = event.metadata.cursor
                        ),
                        repairStatus = event.status
                    )
                }
            }

            is AiChatLiveEvent.RunTerminal -> when (event.outcome) {
                AiChatRunTerminalOutcome.RESET_REQUIRED -> {
                    restartConversationBootstrap(true, null)
                    return
                }

                AiChatRunTerminalOutcome.COMPLETED -> {
                    context.runtimeStateMutable.update { state ->
                        state.copy(
                            activeRun = null,
                            isLiveAttached = false,
                            composerPhase = AiComposerPhase.IDLE,
                            repairStatus = null,
                            errorMessage = ""
                        )
                    }
                    context.studyResults.completed(
                        event.runResult?.takeUnless { event.isError == true || event.isStopped == true },
                        event.assistantItemId,
                        event.metadata.conversationScopeId
                    )
                    context.refreshAiUsage()
                    context.triggerTerminalToolRunPostSyncIfNeeded(
                        reason = "run_terminal_completed", sessionId = event.metadata.sessionId, runId = event.metadata.runId
                    )
                }

                AiChatRunTerminalOutcome.STOPPED -> {
                    finalizeStoppedConversation()
                    context.refreshAiUsage()
                    context.triggerTerminalToolRunPostSyncIfNeeded(
                        reason = "run_terminal_stopped", sessionId = event.metadata.sessionId, runId = event.metadata.runId
                    )
                    return
                }

                AiChatRunTerminalOutcome.ERROR -> {
                    context.studyResults.clear()
                    context.runtimeStateMutable.update { state ->
                        val latestError = latestAssistantError(messages = state.persistedState.messages)
                        state.copy(
                            activeRun = null,
                            isLiveAttached = false,
                            serverComposerSuggestions = emptyList(),
                            composerPhase = AiComposerPhase.IDLE,
                            repairStatus = null,
                            activeAlert = context.textProvider.generalError(
                                message = context.runErrorMessage(
                                    errorCode = runTerminalErrorCode(
                                        eventMessage = event.message,
                                        latestError = latestError
                                    ),
                                    storedText = event.message
                                        ?: latestError?.text
                                        ?: context.textProvider.chatFailed
                                )
                            ),
                            errorMessage = ""
                        )
                    }
                    context.refreshAiUsage()
                    context.triggerTerminalToolRunPostSyncIfNeeded(
                        reason = "run_terminal_error", sessionId = event.metadata.sessionId, runId = event.metadata.runId
                    )
                }
            }
        }
        context.persistCurrentState()
    }

    private suspend fun reconcileUnexpectedLiveStreamDetach(
        workspaceId: String?,
        sessionId: String,
        runId: String
    ) {
        context.runtimeStateMutable.update { state -> state.copy(isLiveAttached = false) }
        if (context.activeStopJob != null || context.runtimeStateMutable.value.activeRun?.runId != runId) {
            return
        }
        try {
            val bootstrap = context.aiChatRepository.loadBootstrap(
                workspaceId = workspaceId,
                sessionId = sessionId,
                limit = aiChatBootstrapPageLimit,
                resumeDiagnostics = null
            )
            applyActiveBootstrap(bootstrap, sessionId)

            val latestError = latestAssistantError(messages = bootstrap.conversation.messages)
            val errorMessage = latestError?.text
            if (bootstrap.activeRun == null && latestError != null && errorMessage != null) {
                context.runtimeStateMutable.update { state ->
                    state.copy(
                        activeRun = null,
                        composerPhase = AiComposerPhase.IDLE,
                        activeAlert = context.textProvider.generalError(
                            message = context.runErrorMessage(
                                errorCode = latestError.errorCode,
                                storedText = errorMessage
                            )
                        ),
                        errorMessage = ""
                    )
                }
                context.persistCurrentState()
                return
            }

            if (bootstrap.activeRun != null) {
                context.runtimeStateMutable.update { state ->
                    state.copy(
                        isLiveAttached = false,
                        repairStatus = null,
                        activeAlert = context.textProvider.generalError(
                            message = context.textProvider.liveStreamEndedBeforeCompletion
                        ),
                        errorMessage = ""
                    )
                }
                context.persistCurrentState()
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            val presentation = makeAiUserFacingErrorPresentation(
                error = error,
                surface = AiErrorSurface.CHAT,
                configuration = context.currentServerConfiguration(),
                textProvider = context.textProvider
            )
            context.runtimeStateMutable.update { state ->
                state.copy(
                    isLiveAttached = false,
                    repairStatus = null,
                    activeAlert = makeAiErrorAlert(
                        presentation = presentation,
                        technicalErrorAlreadyObserved = false,
                        textProvider = context.textProvider
                    ),
                    errorMessage = ""
                )
            }
            context.persistCurrentState()
        }
    }

    private fun updateActiveRunCursor(activeRun: AiChatActiveRun?, cursor: String?): AiChatActiveRun? {
        if (activeRun == null) {
            return null
        }
        return activeRun.copy(
            live = activeRun.live.copy(cursor = cursor)
        )
    }

    private fun isCurrentLiveEvent(event: AiChatLiveEvent): Boolean {
        val activeRun = context.runtimeStateMutable.value.activeRun ?: return false
        val metadata = when (event) {
            is AiChatLiveEvent.AssistantDelta -> event.metadata
            is AiChatLiveEvent.AssistantToolCall -> event.metadata
            is AiChatLiveEvent.AssistantReasoningStarted -> event.metadata
            is AiChatLiveEvent.AssistantReasoningSummary -> event.metadata
            is AiChatLiveEvent.AssistantReasoningDone -> event.metadata
            is AiChatLiveEvent.AssistantMessageDone -> event.metadata
            is AiChatLiveEvent.ComposerSuggestionsUpdated -> event.metadata
            is AiChatLiveEvent.RepairStatus -> event.metadata
            is AiChatLiveEvent.RunTerminal -> event.metadata
        }
        return metadata.sessionId == context.runtimeStateMutable.value.persistedState.chatSessionId
            && metadata.runId == activeRun.runId
    }
}
