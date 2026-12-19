package com.flashcardsopensourceapp.feature.ai.runtime.coordinators.send

import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsChatAttachmentSendRejection
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsChatFileUploadOutcome
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.data.local.ai.remote.AiChatRemoteException
import com.flashcardsopensourceapp.data.local.ai.remote.AiChatRequestTooLargeException
import com.flashcardsopensourceapp.data.local.ai.remote.StandaloneAiChatRefusal
import com.flashcardsopensourceapp.data.local.ai.remote.isAiChatAttachmentUnsupportedTypeRemoteError
import com.flashcardsopensourceapp.data.local.ai.remote.isAiChatRequestTooLargeRemoteError
import com.flashcardsopensourceapp.data.local.ai.remote.isAiChatSessionNotCurrentRemoteError
import com.flashcardsopensourceapp.data.local.ai.remote.AiChatUnavailableSessionException
import com.flashcardsopensourceapp.data.local.ai.remote.isAiLimitReachedRemoteError
import com.flashcardsopensourceapp.data.local.ai.remote.requireAiChatStartRunRequestSize
import com.flashcardsopensourceapp.data.local.model.ai.AiChatImportRequest
import com.flashcardsopensourceapp.data.local.model.ai.AiImportPersistenceException
import com.flashcardsopensourceapp.data.local.model.ai.AiImportTargetChangedException
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment
import com.flashcardsopensourceapp.data.local.model.ai.AiChatBootstrapResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiChatComposerSuggestion
import com.flashcardsopensourceapp.data.local.model.ai.AiChatDictationState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatDraftState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatPersistedState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatStartRunRequest
import com.flashcardsopensourceapp.data.local.model.ai.AiChatStartRunResponse
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.ai.buildAiChatRequestContent
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachmentLimitViolation
import com.flashcardsopensourceapp.data.local.model.ai.exceedsChatUploadSizeLimit
import com.flashcardsopensourceapp.data.local.model.ai.findAiChatAttachmentLimitViolation
import com.flashcardsopensourceapp.data.local.model.ai.isSendableAiChatAttachment
import com.flashcardsopensourceapp.data.local.repository.AiChatPreparedRemoteSession
import com.flashcardsopensourceapp.feature.ai.input.deleteAiChatAttachmentStagedFiles
import com.flashcardsopensourceapp.feature.ai.input.isAiChatAttachmentStaged
import com.flashcardsopensourceapp.data.local.review.RecentTagBadgeScope
import com.flashcardsopensourceapp.feature.ai.runtime.AiChatRuntimeContext
import com.flashcardsopensourceapp.feature.ai.runtime.aiChatBootstrapPageLimit
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiChatRuntimeState
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiComposerPhase
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiConversationBootstrapState
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.makeAiChatSessionId
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.makeAssistantStatusMessage
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.makeUserContent
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.makeUserMessage
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.runtimeKey
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.setPendingToolRunPostSync
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.snapshotRunHasToolCalls
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.withRecentMessages
import com.flashcardsopensourceapp.feature.ai.runtime.coordinators.live.AiChatLiveStreamCoordinator
import com.flashcardsopensourceapp.feature.ai.runtime.coordinators.session.AiChatSessionCoordinator
import com.flashcardsopensourceapp.feature.ai.runtime.errors.AiAlertState
import com.flashcardsopensourceapp.feature.ai.runtime.errors.AiUserFacingErrorPresentation
import com.flashcardsopensourceapp.feature.ai.runtime.errors.AiErrorSurface
import com.flashcardsopensourceapp.feature.ai.runtime.observability.AiChatBreadcrumb
import com.flashcardsopensourceapp.feature.ai.runtime.observability.AiChatExceptionEvent
import com.flashcardsopensourceapp.feature.ai.runtime.observability.AiChatFailureIssueDisposition
import com.flashcardsopensourceapp.feature.ai.runtime.observability.AiChatWarning
import com.flashcardsopensourceapp.feature.ai.runtime.observability.aiChatFailureIssueDisposition
import com.flashcardsopensourceapp.feature.ai.runtime.observability.aiChatFailureWarningMessage
import com.flashcardsopensourceapp.feature.ai.runtime.observability.aiChatRemoteErrorDetails
import com.flashcardsopensourceapp.feature.ai.runtime.observability.countAiChatContentParts
import com.flashcardsopensourceapp.feature.ai.runtime.observability.makeAiErrorAlert
import com.flashcardsopensourceapp.feature.ai.runtime.observability.makeAiUserFacingErrorPresentation
import com.flashcardsopensourceapp.feature.ai.runtime.observability.recordAiChatBreadcrumb
import com.flashcardsopensourceapp.feature.ai.runtime.observability.recordAiChatException
import com.flashcardsopensourceapp.feature.ai.runtime.observability.recordAiChatWarning
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.util.TimeZone
import java.util.UUID

internal class AiChatSendCoordinator(
    private val context: AiChatRuntimeContext,
    private val liveStreamCoordinator: AiChatLiveStreamCoordinator,
    private val sessionCoordinator: AiChatSessionCoordinator,
    private val recoverSelectedConversation: () -> Unit,
    private val applyActiveBootstrap: suspend (AiChatBootstrapResponse, String) -> Unit
) {
    fun sendMessage() {
        val currentState = context.runtimeStateMutable.value
        if (canSendMessage(state = currentState).not()) {
            if (hasConsent().not()) {
                context.runtimeStateMutable.update { state ->
                    state.copy(
                        activeAlert = context.textProvider.generalError(
                            message = context.textProvider.consentRequiredMessage
                        ),
                        errorMessage = ""
                    )
                }
            }
            return
        }

        val importRequest = currentState.importRequest
        val workspaceId = importRequest?.target?.workspaceId ?: currentState.workspaceId
        if (importRequest != null && canRetryImport(state = currentState, request = importRequest).not()) {
            context.runtimeStateMutable.update { state ->
                state.copy(
                    activeAlert = context.textProvider.generalError(
                        message = context.textProvider.importRetryUnavailable
                    ),
                    errorMessage = ""
                )
            }
            return
        }

        val outgoingContent = makeUserContent(
            draftMessage = currentState.draftMessage,
            pendingAttachments = currentState.pendingAttachments
        )
        if (outgoingContent.isEmpty()) {
            return
        }

        val attachmentLimitViolation = findAiChatAttachmentLimitViolation(
            pendingAttachments = currentState.pendingAttachments
        )
        if (attachmentLimitViolation != null) {
            when (attachmentLimitViolation) {
                AiChatAttachmentLimitViolation.FILE_TOO_LARGE -> {
                    for (attachment in currentState.pendingAttachments.filterIsInstance<AiChatAttachment.Binary>()) {
                        if (attachment.exceedsChatUploadSizeLimit()) {
                            context.analytics.track(
                                event = AnalyticsEvent.ChatFileUploadAttempted(
                                    outcome = AnalyticsChatFileUploadOutcome.SELECTION_FAILED,
                                    sizeBytes = attachment.sizeBytes,
                                    screen = AnalyticsSurface.AI
                                )
                            )
                        }
                    }
                }
                AiChatAttachmentLimitViolation.TOO_MANY_UPLOADS -> context.analytics.track(
                    event = AnalyticsEvent.ChatAttachmentSendRejected(
                        reason = AnalyticsChatAttachmentSendRejection.TOO_MANY_ATTACHMENTS,
                        screen = AnalyticsSurface.AI
                    )
                )
                AiChatAttachmentLimitViolation.IMAGES_TOO_LARGE -> context.analytics.track(
                    event = AnalyticsEvent.ChatAttachmentSendRejected(
                        reason = AnalyticsChatAttachmentSendRejection.IMAGES_TOO_LARGE,
                        screen = AnalyticsSurface.AI
                    )
                )
            }
            context.runtimeStateMutable.update { state ->
                state.copy(
                    activeAlert = context.textProvider.attachmentLimitAlert(violation = attachmentLimitViolation),
                    errorMessage = ""
                )
            }
            return
        }

        if (canSendStartRunRequestWithinSizeLimit(state = currentState).not()) {
            context.runtimeStateMutable.update { state ->
                state.copy(
                    activeAlert = context.textProvider.requestTooLargeAlert(),
                    errorMessage = ""
                )
            }
            return
        }

        context.observability.recordAiChatBreadcrumb(
            breadcrumb = AiChatBreadcrumb.UiSendMessageRequested(
                workspaceId = currentState.workspaceId,
                cloudState = currentCloudState().name,
                chatSessionId = currentState.persistedState.chatSessionId,
                messageCount = currentState.persistedState.messages.size,
                pendingAttachmentCount = currentState.pendingAttachments.size,
                contentCounts = countAiChatContentParts(content = outgoingContent)
            )
        )

        val studyRequest = context.studyResults.beginRequest()
        // A zero balance is advisory. Let the server decide, but keep the editor in place while it checks.
        val keepComposer = context.aiUsageStateMutable.value?.remainingMessages == 0L &&
            !context.aiChatRepository.isOwnOpenAiKeyActive()
        val draftMessageBackup = currentState.draftMessage
        val pendingAttachmentsBackup = currentState.pendingAttachments
        val durableDraftState = AiChatDraftState(
            draftMessage = draftMessageBackup,
            pendingAttachments = pendingAttachmentsBackup,
            importRequest = importRequest
        )
        context.runtimeStateMutable.update { state ->
            state.copy(
                draftMessage = if (keepComposer || importRequest != null) draftMessageBackup else "",
                pendingAttachments = if (keepComposer || importRequest != null) pendingAttachmentsBackup else emptyList(),
                composerPhase = AiComposerPhase.PREPARING_SEND,
                dictationState = AiChatDictationState.IDLE,
                repairStatus = null,
                activeAlert = null,
                errorMessage = ""
            )
        }

        val initialPersistedState = context.runtimeStateMutable.value.persistedState

        context.activeSendJob?.cancel()
        var sendJob: Job? = null
        sendJob = context.scope.launch {
            var didAcceptRun = false
            var didRequestRun = false
            var requestSessionId = currentState.persistedState.chatSessionId
            var rollbackPersistedState = initialPersistedState
            try {
                var preparedSession: AiChatPreparedRemoteSession? = null
                if (importRequest != null) {
                    context.persistImportNow(snapshot = currentState)
                } else if (currentCloudState() == CloudAccountState.DISCONNECTED) {
                    preparedSession = context.aiChatRepository.prepareSessionForAi(
                        workspaceId = workspaceId
                    )
                }
                // AI send is blocked on a direct sync so the backend run never starts
                // from stale local writes that are still sitting in the outbox.
                context.aiChatRepository.ensureReadyForSend(
                    workspaceId = workspaceId
                )
                val preparedImport = importRequest?.let { request ->
                    context.aiChatRepository.prepareImportSession(request = request)
                }
                if (importRequest != null && context.isImportOriginCurrent(request = importRequest).not()) {
                    throw AiImportTargetChangedException()
                }
                val ensuredSession = sessionCoordinator.ensureSessionIdIfNeededPreservingDraft(
                    draftState = durableDraftState,
                    preparedSession = preparedImport?.remoteSession ?: preparedSession
                )
                requestSessionId = ensuredSession.sessionId
                if (
                    currentState.isHistorySelection &&
                    (requestSessionId != currentState.persistedState.chatSessionId ||
                        context.runtimeStateMutable.value.workspaceId != workspaceId)
                ) {
                    throw CancellationException("AI history send was superseded.")
                }
                if (importRequest != null) {
                    if (context.isImportOriginCurrent(request = importRequest).not()) {
                        throw AiImportTargetChangedException()
                    }
                    // Make the original request recoverable before uploading or dispatching it.
                    context.persistImportNow(snapshot = context.runtimeStateMutable.value)
                    if (context.isImportOriginCurrent(request = importRequest).not()) {
                        throw AiImportTargetChangedException()
                    }
                }
                rollbackPersistedState = context.runtimeStateMutable.value.persistedState
                val nextPersistedState = rollbackPersistedState.copy(
                    messages = rollbackPersistedState.messages + listOf(
                        makeUserMessage(
                            content = outgoingContent,
                            timestampMillis = System.currentTimeMillis()
                        ),
                        makeAssistantStatusMessage(
                            timestampMillis = System.currentTimeMillis()
                        )
                    )
                )
                context.runtimeStateMutable.update { state ->
                    state.copy(
                        persistedState = if (keepComposer) rollbackPersistedState else setPendingToolRunPostSync(
                            state = nextPersistedState,
                            pendingToolRunPostSync = false
                        ),
                        composerPhase = AiComposerPhase.STARTING_RUN,
                        runHadToolCalls = false
                    )
                }
                if (importRequest == null) {
                    context.persistCurrentStatePreservingDraft(draftState = durableDraftState)
                }
                didRequestRun = true
                if (!keepComposer) context.invalidateRunUsage()

                val tagBadgeScope = context.recentTagBadges?.currentScope()?.takeIf { it.workspaceId == workspaceId }
                val response = context.aiChatRepository.startRun(
                    workspaceId = workspaceId,
                    state = nextPersistedState,
                    draftMessage = draftMessageBackup,
                    pendingAttachments = pendingAttachmentsBackup,
                    uiLocale = context.currentUiLocaleTag(),
                    preparedImport = preparedImport,
                    allowNonCurrentSession = currentState.isHistorySelection
                )
                didAcceptRun = true
                if (keepComposer) context.invalidateRunUsage()
                if (importRequest == null) {
                    deleteAiChatAttachmentStagedFiles(attachments = pendingAttachmentsBackup)
                }
                applyAcceptedRunResponse(
                    response = response,
                    targetSessionId = requestSessionId,
                    tagBadgeScope = tagBadgeScope,
                    studyRequest = studyRequest,
                    rollbackPersistedState = rollbackPersistedState,
                    draftState = durableDraftState
                )
            } catch (error: CancellationException) {
                if (
                    importRequest != null && didAcceptRun.not() && didRequestRun &&
                    context.isImportOriginCurrent(request = importRequest)
                ) {
                    context.runtimeStateMutable.update { state -> state.copy(persistedState = rollbackPersistedState) }
                }
                throw error
            } catch (_: AiImportTargetChangedException) {
                if (importRequest != null && context.isImportOriginCurrent(request = importRequest)) {
                    restorePreAcceptFailureState(
                        didRequestRun = didRequestRun,
                        rollbackPersistedState = rollbackPersistedState,
                        draftMessage = draftMessageBackup,
                        pendingAttachments = pendingAttachmentsBackup
                    )
                    context.runtimeStateMutable.update { state ->
                        state.copy(
                            activeAlert = context.textProvider.generalError(
                                message = context.textProvider.importRetryUnavailable
                            )
                        )
                    }
                }
            } catch (error: Exception) {
                handleSendFailure(
                    error = error,
                    targetSessionId = requestSessionId,
                    didAcceptRun = didAcceptRun,
                    didRequestRun = didRequestRun,
                    rollbackPersistedState = rollbackPersistedState,
                    draftState = durableDraftState
                )
            } finally {
                if (context.activeSendJob !== sendJob) {
                    return@launch
                }
                context.runtimeStateMutable.update { state ->
                    state.copy(
                        composerPhase = when (state.composerPhase) {
                            AiComposerPhase.RUNNING, AiComposerPhase.STOPPING ->
                                if (state.activeRun == null) AiComposerPhase.IDLE else state.composerPhase
                            else -> AiComposerPhase.IDLE
                        },
                        isLiveAttached = if (state.composerPhase == AiComposerPhase.RUNNING || state.composerPhase == AiComposerPhase.STOPPING) {
                            state.isLiveAttached
                        } else {
                            false
                        },
                        repairStatus = null
                    )
                }
                if (importRequest == null || context.isImportOriginCurrent(request = importRequest)) {
                    context.persistCurrentState()
                }
                context.activeSendJob = null
                val state = context.runtimeStateMutable.value
                if (didRequestRun && state.activeRun == null &&
                    state.conversationBootstrapState == AiConversationBootstrapState.READY
                ) {
                    context.refreshPendingRunUsage()
                }
            }
        }
        context.activeSendJob = sendJob
    }

    fun stopStreaming() {
        val currentState: AiChatRuntimeState = context.runtimeStateMutable.value
        if (currentState.composerPhase != AiComposerPhase.RUNNING || context.activeStopJob != null) {
            return
        }

        val sessionId: String = currentState.persistedState.chatSessionId
        val workspaceId: String? = currentState.workspaceId
        val runId: String? = currentState.activeRun?.runId?.ifBlank { null }

        context.runtimeStateMutable.update { state ->
            state.copy(
                composerPhase = AiComposerPhase.STOPPING,
                repairStatus = null,
                activeAlert = null,
                errorMessage = ""
            )
        }
        context.persistCurrentState()

        lateinit var stopJob: Job
        fun ownsStopRequest(): Boolean {
            val state = context.runtimeStateMutable.value
            return context.activeStopJob === stopJob &&
                state.loadedAccessKey == currentState.loadedAccessKey &&
                state.workspaceId == workspaceId &&
                state.persistedState.chatSessionId == sessionId &&
                state.activeRun?.runId == runId
        }

        stopJob = context.scope.launch(start = CoroutineStart.LAZY) {
            try {
                if (sessionId.isNotBlank()) {
                    val response = context.aiChatRepository.stopRun(
                        workspaceId = workspaceId,
                        sessionId = sessionId,
                        runId = runId
                    )
                    if (!ownsStopRequest()) {
                        return@launch
                    }
                    context.activeStopJob = null
                    if (response.stopped.not()) {
                        liveStreamCoordinator.reconcileConversationAfterStopNoop()
                        context.refreshAiUsage()
                        return@launch
                    }
                    if (!response.stillRunning) {
                        liveStreamCoordinator.finalizeStoppedConversation()
                        context.refreshAiUsage()
                        if (runId != null) {
                            context.triggerTerminalToolRunPostSyncIfNeeded(
                                reason = "stop_response_terminal", sessionId = sessionId, runId = runId
                            )
                        } else {
                            context.triggerToolRunPostSyncIfNeeded(reason = "stop_response_terminal")
                        }
                    } else {
                        context.runtimeStateMutable.update { state ->
                            state.copy(composerPhase = AiComposerPhase.STOPPING, activeAlert = null, errorMessage = "")
                        }
                        liveStreamCoordinator.reattachAfterStopIfNeeded()
                    }
                    return@launch
                }
                liveStreamCoordinator.finalizeStoppedConversation()
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if (ownsStopRequest()) {
                    val presentation = makeAiUserFacingErrorPresentation(
                        error = error,
                        surface = AiErrorSurface.CHAT,
                        configuration = currentServerConfiguration(),
                        textProvider = context.textProvider
                    )
                    context.runtimeStateMutable.update { state ->
                        state.copy(
                            composerPhase = AiComposerPhase.RUNNING,
                            activeAlert = makeAiErrorAlert(
                                presentation = presentation,
                                technicalErrorAlreadyObserved = false,
                                textProvider = context.textProvider
                            )
                        )
                    }
                    context.persistCurrentState()
                    context.activeStopJob = null
                    liveStreamCoordinator.reattachAfterStopIfNeeded()
                }
            } finally {
                if (context.activeStopJob === stopJob) {
                    context.activeStopJob = null
                }
            }
        }
        context.activeStopJob = stopJob
        stopJob.start()
    }

    private fun canRetryImport(state: AiChatRuntimeState, request: AiChatImportRequest): Boolean {
        return context.isImportOriginCurrent(request = request)
            && request.matchesDraft(message = state.draftMessage, attachments = state.pendingAttachments)
            && state.pendingAttachments.all(::isAiChatAttachmentStaged)
    }

    private fun canSendMessage(state: AiChatRuntimeState): Boolean {
        if (!hasConsent() || state.loadedAccessKey != context.activeAccessContext?.runtimeKey() ||
            state.activeAlert is AiAlertState.AiLimitReached
        ) {
            return false
        }
        if (state.conversationBootstrapState != AiConversationBootstrapState.READY) {
            return false
        }
        if (state.composerPhase != AiComposerPhase.IDLE) {
            return false
        }
        if (state.activeRun != null) {
            return false
        }
        if (state.dictationState != AiChatDictationState.IDLE) {
            return false
        }
        if (state.isImportingAttachment) {
            return false
        }
        return state.draftMessage.trim().isNotEmpty()
            || state.pendingAttachments.any(::isSendableAiChatAttachment)
    }

    private suspend fun applyAcceptedRunResponse(
        response: AiChatStartRunResponse,
        targetSessionId: String,
        tagBadgeScope: RecentTagBadgeScope?,
        studyRequest: Long?,
        rollbackPersistedState: AiChatPersistedState,
        draftState: AiChatDraftState
    ) {
        val importRequest = draftState.importRequest
        if (importRequest == null && sessionCoordinator.canApplySessionScopedResult(targetSessionId = targetSessionId).not()) {
            return
        }
        // Accepted responses can still mirror older recovered history before the
        // current turn is fully visible. We intentionally keep the accepted-path
        // detection broad here because an occasional zero-diff post-run sync is
        // an acceptable tradeoff for simpler cross-client recovery behavior.
        val runHadToolCalls = snapshotRunHasToolCalls(
            activeRun = response.activeRun,
            messages = response.conversation.messages
        )
        val applyResponse: (AiChatRuntimeState) -> AiChatRuntimeState = { state ->
            val updatedWindow = state.withRecentMessages(sessionId = response.sessionId, conversation = response.conversation)
            updateComposerSuggestions(
                state = updatedWindow.copy(
                    persistedState = updatedWindow.persistedState.copy(
                        chatSessionId = response.sessionId,
                        lastKnownChatConfig = response.chatConfig,
                        isRemoteSessionProvisioningUnknown = false,
                        pendingToolRunPostSync = state.persistedState.pendingToolRunPostSync
                            || runHadToolCalls
                    ),
                    conversationScopeId = response.conversationScopeId,
                    unlistedRunSessionIds = if (response.activeRun != null && rollbackPersistedState.messages.isEmpty()) {
                        state.unlistedRunSessionIds + response.sessionId
                    } else {
                        state.unlistedRunSessionIds
                    },
                    activeRun = response.activeRun.takeUnless {
                        state.conversationBootstrapState == AiConversationBootstrapState.UNAVAILABLE
                    },
                    runHadToolCalls = runHadToolCalls,
                    isLiveAttached = false,
                    draftMessage = "",
                    pendingAttachments = emptyList(),
                    importRequest = null,
                    composerPhase = if (response.activeRun != null &&
                        state.conversationBootstrapState != AiConversationBootstrapState.UNAVAILABLE
                    ) {
                        AiComposerPhase.RUNNING
                    } else {
                        AiComposerPhase.IDLE
                    },
                    dictationState = AiChatDictationState.IDLE,
                    activeAlert = null,
                    errorMessage = ""
                ),
                nextSuggestions = response.composerSuggestions
            )
        }
        if (importRequest == null) {
            context.runtimeStateMutable.update(applyResponse)
        } else {
            val applied = context.finishImport(
                request = importRequest,
                attachments = draftState.pendingAttachments,
                rollbackPersistedState = rollbackPersistedState,
                applyResult = applyResponse
            )
            if (applied.not()) {
                return
            }
        }
        context.rememberAcceptedTagBadgeRun(response = response, scope = tagBadgeScope)
        context.studyResults.accepted(studyRequest, targetSessionId, tagBadgeScope, response)
        if (response.activeRun != null &&
            context.runtimeStateMutable.value.conversationBootstrapState != AiConversationBootstrapState.UNAVAILABLE
        ) {
            liveStreamCoordinator.attachAcceptedLiveStreamIfNeeded(
                workspaceId = context.runtimeStateMutable.value.workspaceId,
                response = response
            )
        } else {
            context.refreshAiUsage()
            context.triggerToolRunPostSyncIfNeeded(reason = "accepted_response_terminal")
        }
        if (importRequest == null) {
            context.persistCurrentState()
        }
    }

    private suspend fun handleSendFailure(
        error: Exception,
        targetSessionId: String,
        didAcceptRun: Boolean,
        didRequestRun: Boolean,
        rollbackPersistedState: AiChatPersistedState,
        draftState: AiChatDraftState
    ) {
        val importRequest = draftState.importRequest
        val startRunError = error as? AiChatRemoteException
        val failure = if (
            importRequest != null && didAcceptRun.not() &&
            startRunError?.let(::isAiChatSessionNotCurrentRemoteError) == true
        ) {
            try {
                finishStaleImport(
                    request = importRequest,
                    rollbackPersistedState = rollbackPersistedState,
                    attachments = draftState.pendingAttachments
                )
                return
            } catch (clearError: AiImportPersistenceException) {
                clearError
            }
        } else {
            error
        }
        if (
            sessionCoordinator.canApplySessionScopedResult(targetSessionId = targetSessionId).not() ||
            (importRequest != null && context.isImportOriginCurrent(request = importRequest).not())
        ) {
            return
        }
        val remoteError = failure as? AiChatRemoteException
        if (
            !context.runtimeStateMutable.value.isHistorySelection && !didAcceptRun &&
            remoteError?.let(::isAiChatSessionNotCurrentRemoteError) == true
        ) {
            switchToCurrentChatAfterNotCurrentRefusal(
                staleSessionId = targetSessionId,
                didRequestRun = didRequestRun,
                rollbackPersistedState = rollbackPersistedState,
                draftMessage = draftState.draftMessage,
                pendingAttachments = draftState.pendingAttachments
            )
            return
        }
        if (didAcceptRun.not() || importRequest != null) {
            restorePreAcceptFailureState(
                didRequestRun = didRequestRun,
                rollbackPersistedState = rollbackPersistedState,
                draftMessage = draftState.draftMessage,
                pendingAttachments = draftState.pendingAttachments
            )
        }
        if (!didAcceptRun && failure is AiChatUnavailableSessionException) {
            context.markSelectedSessionUnavailable()
            return
        }
        val standaloneRefusal = StandaloneAiChatRefusal.fromCode(code = remoteError?.code)
        if (didAcceptRun.not() && standaloneRefusal != null) {
            context.refreshAiUsage()
            context.runtimeStateMutable.update { state ->
                state.copy(
                    activeRun = null,
                    isLiveAttached = false,
                    composerPhase = AiComposerPhase.IDLE,
                    activeAlert = context.textProvider.standaloneChatRefusalAlert(refusal = standaloneRefusal),
                    errorMessage = ""
                )
            }
            return
        }
        if (!didAcceptRun && didRequestRun && remoteError?.let(::isAiLimitReachedRemoteError) == true) {
            val message = context.textProvider.aiLimitReachedAccountMessageWithoutDate
            context.refreshAiUsage()
            context.runtimeStateMutable.update { state ->
                state.copy(
                    activeAlert = AiAlertState.AiLimitReached(
                        requestId = UUID.randomUUID().toString(),
                        code = requireNotNull(remoteError.code),
                        title = context.textProvider.errorTitle,
                        message = message
                    ),
                    errorMessage = ""
                )
            }
            return
        }

        if (
            failure is AiChatRequestTooLargeException
            || remoteError?.let(::isAiChatRequestTooLargeRemoteError) == true
        ) {
            context.runtimeStateMutable.update { state ->
                state.copy(
                    activeRun = null,
                    isLiveAttached = false,
                    composerPhase = AiComposerPhase.IDLE,
                    activeAlert = context.textProvider.requestTooLargeAlert(),
                    errorMessage = ""
                )
            }
            return
        }

        if (remoteError?.let(::isAiChatAttachmentUnsupportedTypeRemoteError) == true) {
            context.runtimeStateMutable.update { state ->
                state.copy(
                    activeRun = null,
                    isLiveAttached = false,
                    composerPhase = AiComposerPhase.IDLE,
                    activeAlert = context.textProvider.attachmentUnsupportedAlert(),
                    errorMessage = ""
                )
            }
            return
        }

        if (didAcceptRun.not() && remoteError?.code == "CHAT_ACTIVE_RUN_IN_PROGRESS") {
            if (context.runtimeStateMutable.value.isHistorySelection) {
                recoverSelectedConversation()
                return
            }
            context.runtimeStateMutable.update { state ->
                state.copy(
                    activeRun = null,
                    isLiveAttached = false,
                    composerPhase = AiComposerPhase.IDLE,
                    activeAlert = context.textProvider.generalError(
                        message = context.textProvider.responseInProgress
                    ),
                    errorMessage = ""
                )
            }
            return
        }

        val presentation = if (failure is AiImportPersistenceException) {
            AiUserFacingErrorPresentation(message = context.textProvider.importPersistenceFailed, technicalError = failure)
        } else {
            makeAiUserFacingErrorPresentation(
                error = failure,
                surface = AiErrorSurface.CHAT,
                configuration = currentServerConfiguration(),
                textProvider = context.textProvider
            )
        }
        val currentState = context.runtimeStateMutable.value
        val issueDisposition = aiChatFailureIssueDisposition(error = failure)
        when (issueDisposition) {
            AiChatFailureIssueDisposition.NONE -> Unit
            AiChatFailureIssueDisposition.WARNING -> {
                context.observability.recordAiChatWarning(
                    warning = AiChatWarning.SendFailureHandled(
                        workspaceId = currentState.workspaceId,
                        cloudState = currentCloudState().name,
                        chatSessionId = currentState.persistedState.chatSessionId,
                        messageCount = currentState.persistedState.messages.size,
                        remoteError = aiChatRemoteErrorDetails(error = remoteError),
                        message = aiChatFailureWarningMessage(error = failure)
                    )
                )
            }
            AiChatFailureIssueDisposition.EXCEPTION -> {
                context.observability.recordAiChatException(
                    exception = AiChatExceptionEvent.SendFailureHandled(
                        workspaceId = currentState.workspaceId,
                        cloudState = currentCloudState().name,
                        chatSessionId = currentState.persistedState.chatSessionId,
                        messageCount = currentState.persistedState.messages.size,
                        userFacingMessage = presentation.message,
                        remoteError = aiChatRemoteErrorDetails(error = remoteError),
                        error = failure
                    )
                )
            }
        }
        context.runtimeStateMutable.update { state ->
            state.copy(
                activeRun = null,
                isLiveAttached = false,
                composerPhase = AiComposerPhase.IDLE,
                activeAlert = makeAiErrorAlert(
                    presentation = presentation,
                    technicalErrorAlreadyObserved = issueDisposition != AiChatFailureIssueDisposition.NONE,
                    textProvider = context.textProvider
                ),
                errorMessage = ""
            )
        }
    }

    private suspend fun finishStaleImport(
        request: AiChatImportRequest,
        rollbackPersistedState: AiChatPersistedState,
        attachments: List<AiChatAttachment>
    ) {
        context.finishImport(
            request = request,
            attachments = attachments,
            rollbackPersistedState = rollbackPersistedState
        ) { state ->
            state.copy(
                persistedState = rollbackPersistedState,
                draftMessage = "",
                pendingAttachments = emptyList(),
                importRequest = null,
                activeAlert = context.textProvider.generalError(message = context.textProvider.importChatReplaced)
            )
        }
    }

    private suspend fun switchToCurrentChatAfterNotCurrentRefusal(
        staleSessionId: String,
        didRequestRun: Boolean,
        rollbackPersistedState: AiChatPersistedState,
        draftMessage: String,
        pendingAttachments: List<AiChatAttachment>
    ) {
        // The composer stays busy so neither a resend nor a warm-up bootstrap races the switch.
        context.runtimeStateMutable.update { state ->
            state.copy(
                persistedState = if (didRequestRun) {
                    rollbackPersistedState
                } else {
                    state.persistedState
                },
                draftMessage = draftMessage,
                pendingAttachments = pendingAttachments,
                activeRun = null,
                isLiveAttached = false,
                composerPhase = AiComposerPhase.PREPARING_SEND,
                repairStatus = null,
                activeAlert = null,
                errorMessage = ""
            )
        }
        val workspaceId = context.runtimeStateMutable.value.workspaceId
        try {
            val currentChat = context.aiChatRepository.loadCurrentBootstrap(
                workspaceId = workspaceId,
                limit = aiChatBootstrapPageLimit
            )
            if (
                context.runtimeStateMutable.value.workspaceId != workspaceId
                || sessionCoordinator.canApplySessionScopedResult(targetSessionId = staleSessionId).not()
            ) {
                return
            }
            val refusedDraft = AiChatDraftState(draftMessage = draftMessage, pendingAttachments = pendingAttachments)
            val didSaveSourceDraft = context.aiChatRepository.saveDraftState(
                workspaceId = workspaceId,
                sessionId = staleSessionId,
                state = refusedDraft
            )
            val didSaveDestinationDraft = didSaveSourceDraft && (currentChat.sessionId == staleSessionId ||
                context.aiChatRepository.saveDraftState(
                    workspaceId = workspaceId,
                    sessionId = currentChat.sessionId,
                    state = refusedDraft
                ))
            if (
                context.runtimeStateMutable.value.workspaceId != workspaceId ||
                sessionCoordinator.canApplySessionScopedResult(targetSessionId = staleSessionId).not()
            ) {
                return
            }
            applyActiveBootstrap(currentChat, currentChat.sessionId)
            val currentState = context.runtimeStateMutable.value
            if (currentState.workspaceId != workspaceId || currentState.persistedState.chatSessionId != currentChat.sessionId) {
                return
            }
            val didMoveDraft = didSaveDestinationDraft &&
                currentState.importRequest == null &&
                currentState.draftMessage == draftMessage &&
                currentState.pendingAttachments == pendingAttachments
            val activeAlert = if (didMoveDraft) {
                context.textProvider.generalError(message = context.textProvider.chatNotCurrentNotice)
            } else {
                AiAlertState.UnsentMessage(
                    title = context.textProvider.errorTitle,
                    message = if (currentState.importRequest != null) {
                        context.textProvider.chatNotCurrentImportNotice
                    } else {
                        context.textProvider.chatNotCurrentUnsentMessageNotice
                    },
                    draftMessage = draftMessage
                )
            }
            context.runtimeStateMutable.update { state ->
                state.copy(activeAlert = activeAlert, errorMessage = "")
            }
            if (didMoveDraft && staleSessionId != currentChat.sessionId) {
                context.aiChatRepository.clearDraftState(workspaceId = workspaceId, sessionId = staleSessionId)
            }
            liveStreamCoordinator.attachBootstrapLiveIfNeeded(
                workspaceId = requireNotNull(workspaceId) {
                    "AI chat switched to the current chat without a workspace."
                },
                response = currentChat,
                resumeDiagnostics = null
            )
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            handleSendFailure(
                error = error,
                targetSessionId = staleSessionId,
                didAcceptRun = false,
                didRequestRun = false,
                rollbackPersistedState = rollbackPersistedState,
                draftState = AiChatDraftState(
                    draftMessage = draftMessage,
                    pendingAttachments = pendingAttachments
                )
            )
        }
    }

    private fun restorePreAcceptFailureState(
        didRequestRun: Boolean,
        rollbackPersistedState: AiChatPersistedState,
        draftMessage: String,
        pendingAttachments: List<AiChatAttachment>
    ) {
        context.runtimeStateMutable.update { state ->
            state.copy(
                persistedState = if (didRequestRun) {
                    rollbackPersistedState
                } else {
                    state.persistedState
                },
                draftMessage = draftMessage,
                pendingAttachments = pendingAttachments,
                activeRun = null,
                isLiveAttached = false,
                composerPhase = AiComposerPhase.IDLE,
                repairStatus = null,
                activeAlert = null,
                errorMessage = ""
            )
        }
    }

    private fun hasConsent(): Boolean {
        return context.hasConsent()
    }

    private fun currentCloudState(): CloudAccountState {
        return context.currentCloudState()
    }

    private fun currentServerConfiguration(): CloudServiceConfiguration {
        return context.currentServerConfiguration()
    }

    private fun canSendStartRunRequestWithinSizeLimit(state: AiChatRuntimeState): Boolean {
        val requestSessionId = state.persistedState.chatSessionId.ifBlank {
            makeAiChatSessionId()
        }
        // Upload ids are not known before the uploads; attachment ids are UUIDs of the same length.
        val standInUploadIdsByAttachmentId = state.pendingAttachments.associate { attachment ->
            attachment.id to attachment.id
        }
        val request = AiChatStartRunRequest(
            sessionId = requestSessionId,
            workspaceId = state.workspaceId,
            clientRequestId = UUID.randomUUID().toString().lowercase(),
            content = buildAiChatRequestContent(
                draftMessage = state.draftMessage,
                pendingAttachments = state.pendingAttachments,
                uploadIdsByAttachmentId = standInUploadIdsByAttachmentId
            ),
            timezone = TimeZone.getDefault().id,
            uiLocale = context.currentUiLocaleTag(),
            allowNonCurrentSession = state.isHistorySelection
        )

        return try {
            requireAiChatStartRunRequestSize(request = request)
            true
        } catch (_: AiChatRequestTooLargeException) {
            false
        }
    }

    private fun updateComposerSuggestions(
        state: AiChatRuntimeState,
        nextSuggestions: List<AiChatComposerSuggestion>
    ): AiChatRuntimeState {
        return state.copy(serverComposerSuggestions = nextSuggestions)
    }
}
