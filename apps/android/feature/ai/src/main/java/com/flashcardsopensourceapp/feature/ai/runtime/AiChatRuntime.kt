package com.flashcardsopensourceapp.feature.ai.runtime

import androidx.compose.ui.text.TextRange
import com.flashcardsopensourceapp.core.observability.AppObservability
import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsChatFileUploadOutcome
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsFileOrigin
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.feature.ai.input.AiAttachmentImport
import com.flashcardsopensourceapp.feature.ai.input.AiAttachmentTooLargeUserException
import com.flashcardsopensourceapp.feature.ai.input.AiChatDocumentSelectionException
import com.flashcardsopensourceapp.data.local.ai.remote.AiChatRemoteException
import com.flashcardsopensourceapp.data.local.ai.remote.isAiChatSessionUnavailableRemoteError
import com.flashcardsopensourceapp.data.local.ai.store.AiGuestDraftTransfers
import com.flashcardsopensourceapp.data.local.model.ai.AiImportTarget
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachmentLimitViolation
import com.flashcardsopensourceapp.data.local.model.ai.aiChatMaximumUploadedAttachmentsPerMessage
import com.flashcardsopensourceapp.data.local.model.ai.findAiChatAttachmentLimitViolation
import com.flashcardsopensourceapp.data.local.model.ai.AiChatComposerSuggestion
import com.flashcardsopensourceapp.data.local.model.ai.AiChatDictationState
import com.flashcardsopensourceapp.data.local.model.ai.AiUsageStatus
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatus
import com.flashcardsopensourceapp.data.local.model.ai.effectiveAiChatServerConfig
import com.flashcardsopensourceapp.data.local.model.ai.makeAiChatCardAttachment
import com.flashcardsopensourceapp.data.local.repository.AiChatRepository
import com.flashcardsopensourceapp.data.local.review.RecentTagBadgeStore
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncEventRepository
import com.flashcardsopensourceapp.feature.ai.AiCardHandoffResult
import com.flashcardsopensourceapp.feature.ai.AiComposerSelection
import com.flashcardsopensourceapp.feature.ai.AiEntryPrefill
import com.flashcardsopensourceapp.feature.ai.aiEntryPrefillPrompt
import com.flashcardsopensourceapp.feature.ai.AiImport
import com.flashcardsopensourceapp.feature.ai.input.aiAttachmentImportAlert
import com.flashcardsopensourceapp.feature.ai.input.deleteAiChatAttachmentStagedFiles
import com.flashcardsopensourceapp.feature.ai.input.isAiChatAttachmentStaged
import com.flashcardsopensourceapp.feature.ai.input.trackAiFileAttached
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiAccessContext
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiChatRuntimeState
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiComposerPhase
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiConversationBootstrapState
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.attachmentDraftKey
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.canApplyAiComposerSuggestion
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.canEditAiDraft
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.canEditAiDraftText
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.canLeaveAiChat
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.canManageAiDraftAttachments
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.canOpenFreshAiCatalogDeckDraft
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.canPrepareAiDraftInComposerPhase
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.isPausedForGuestSignIn
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.runtimeKey
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.shouldBootstrapConversation
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.shouldPrepareGuestAccess
import com.flashcardsopensourceapp.feature.ai.runtime.coordinators.bootstrap.AiChatBootstrapCoordinator
import com.flashcardsopensourceapp.feature.ai.runtime.coordinators.dictation.AiChatDictationCoordinator
import com.flashcardsopensourceapp.feature.ai.runtime.coordinators.lifecycle.AiChatRuntimeLifecycleCoordinator
import com.flashcardsopensourceapp.feature.ai.runtime.coordinators.live.AiChatLiveStreamCoordinator
import com.flashcardsopensourceapp.feature.ai.runtime.coordinators.send.AiChatSendCoordinator
import com.flashcardsopensourceapp.feature.ai.runtime.coordinators.session.AiChatSessionCoordinator
import com.flashcardsopensourceapp.feature.ai.runtime.errors.AiAlertState
import com.flashcardsopensourceapp.feature.ai.runtime.observability.AiChatBreadcrumb
import com.flashcardsopensourceapp.feature.ai.runtime.observability.AiChatWarning
import com.flashcardsopensourceapp.feature.ai.runtime.observability.recordAiChatBreadcrumb
import com.flashcardsopensourceapp.feature.ai.runtime.observability.recordAiChatWarning
import com.flashcardsopensourceapp.feature.ai.strings.AiTextProvider
import com.flashcardsopensourceapp.feature.settings.access.AccessCapability
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.async

internal class AiChatRuntime(
    scope: CoroutineScope,
    aiChatRepository: AiChatRepository,
    autoSyncEventRepository: AutoSyncEventRepository,
    recentTagBadges: RecentTagBadgeStore?,
    appVersion: String,
    versionCode: Int,
    textProvider: AiTextProvider,
    hasConsent: () -> Boolean,
    currentCloudState: () -> CloudAccountState,
    currentServerConfiguration: () -> CloudServiceConfiguration,
    currentSyncStatus: () -> SyncStatus,
    currentUiLocaleTag: () -> String?,
    observability: AppObservability,
    analytics: Analytics
) {
    private val context = AiChatRuntimeContext(
        scope = scope,
        aiChatRepository = aiChatRepository,
        autoSyncEventRepository = autoSyncEventRepository,
        recentTagBadges = recentTagBadges,
        appVersion = appVersion,
        versionCode = versionCode,
        textProvider = textProvider,
        hasConsent = hasConsent,
        currentCloudState = currentCloudState,
        currentServerConfiguration = currentServerConfiguration,
        currentSyncStatus = currentSyncStatus,
        currentUiLocaleTag = currentUiLocaleTag,
        observability = observability,
        analytics = analytics
    )
    private val bootstrapCoordinator: AiChatBootstrapCoordinator
    private val liveStreamCoordinator: AiChatLiveStreamCoordinator
    private val lifecycleCoordinator: AiChatRuntimeLifecycleCoordinator
    private val sessionCoordinator: AiChatSessionCoordinator
    private val sendCoordinator: AiChatSendCoordinator
    private val dictationCoordinator: AiChatDictationCoordinator

    init {
        liveStreamCoordinator = AiChatLiveStreamCoordinator(
            context = context,
            restartConversationBootstrap = { forceReloadState, resumeDiagnostics ->
                bootstrapCoordinator.startConversationBootstrap(
                    forceReloadState = forceReloadState,
                    resumeDiagnostics = resumeDiagnostics
                )
            },
            applyActiveBootstrap = { response, expectedSessionId ->
                bootstrapCoordinator.applyActiveBootstrap(
                    response = response,
                    expectedSessionId = expectedSessionId
                )
            }
        )
        sessionCoordinator = AiChatSessionCoordinator(
            context = context,
            detachLiveStream = { reason ->
                liveStreamCoordinator.detachLiveStream(reason = reason)
            },
            cancelActiveDictation = { reason ->
                dictationCoordinator.cancelActiveTranscription(reason = reason)
            }
        )
        bootstrapCoordinator = AiChatBootstrapCoordinator(
            context = context,
            attachBootstrapLiveStream = { workspaceId, response, resumeDiagnostics ->
                liveStreamCoordinator.attachBootstrapLiveIfNeeded(
                    workspaceId = workspaceId,
                    response = response,
                    resumeDiagnostics = resumeDiagnostics
                )
            }
        )
        lifecycleCoordinator = AiChatRuntimeLifecycleCoordinator(
            context = context,
            startConversationBootstrap = { forceReloadState, resumeDiagnostics ->
                bootstrapCoordinator.startConversationBootstrap(
                    forceReloadState = forceReloadState,
                    resumeDiagnostics = resumeDiagnostics
                )
            },
            startFreshConversation = {
                sessionCoordinator.startFreshConversation(
                    draftMessage = "",
                    pendingAttachments = emptyList(),
                    shouldFocusComposer = false
                )
            },
            detachLiveStream = { reason ->
                liveStreamCoordinator.detachLiveStream(reason = reason)
            },
            cancelActiveDictation = { reason ->
                dictationCoordinator.cancelActiveTranscription(reason = reason)
            }
        )
        sendCoordinator = AiChatSendCoordinator(
            context = context,
            liveStreamCoordinator = liveStreamCoordinator,
            sessionCoordinator = sessionCoordinator,
            recoverSelectedConversation = {
                bootstrapCoordinator.startConversationBootstrap(forceReloadState = true, resumeDiagnostics = null)
            },
            applyActiveBootstrap = { response, expectedSessionId ->
                bootstrapCoordinator.applyActiveBootstrap(
                    response = response,
                    expectedSessionId = expectedSessionId
                )
            }
        )
        dictationCoordinator = AiChatDictationCoordinator(
            context = context,
            sessionCoordinator = sessionCoordinator
        )
    }

    private val runtimeStateMutable: MutableStateFlow<AiChatRuntimeState>
        get() = context.runtimeStateMutable

    val state: StateFlow<AiChatRuntimeState> = context.state
    val studyResults = context.studyResults
    val aiUsageState: StateFlow<AiUsageStatus?> = context.aiUsageStateMutable.asStateFlow()

    fun refreshAiUsage() {
        context.refreshAiUsage()
    }

    suspend fun observeGuestSignInRecovery() {
        lifecycleCoordinator.observeGuestSignInRecovery()
    }

    fun updateAccessContext(accessContext: AiAccessContext) {
        val previousAccessContext = context.activeAccessContext
        lifecycleCoordinator.updateAccessContext(accessContext = accessContext)
        if (previousAccessContext?.runtimeKey()?.matchesCurrentAccess(current = accessContext.runtimeKey()) != true) {
            refreshAiUsage()
        }
    }

    fun updateDraftMessage(draftMessage: String) {
        updateDraftMessage(
            draftMessage = draftMessage,
            createCardPrefillVersion = runtimeStateMutable.value.createCardPrefillVersion
        )
    }

    fun updateDraftMessage(draftMessage: String, createCardPrefillVersion: Long?) {
        runtimeStateMutable.update { state ->
            if (state.createCardPrefillVersion != createCardPrefillVersion || !canEditAiDraftText(state = state)) {
                return
            }
            state.copy(
                draftMessage = draftMessage,
                pendingComposerFocusRequestVersion = state.pendingComposerFocusRequestVersion?.takeUnless {
                    it == createCardPrefillVersion && state.draftMessage != draftMessage
                },
                activeAlert = null,
                errorMessage = ""
            )
        }
        persistCurrentDraft()
    }

    fun acknowledgeComposerFocusRequest(version: Long) {
        runtimeStateMutable.update { state ->
            if (state.pendingComposerFocusRequestVersion == version) {
                state.copy(pendingComposerFocusRequestVersion = null)
            } else {
                state
            }
        }
    }

    fun applyComposerSuggestion(suggestion: AiChatComposerSuggestion) {
        if (canApplyAiComposerSuggestion(state = runtimeStateMutable.value).not()) {
            return
        }
        val composerFocusRequestVersion = context.nextComposerFocusRequestVersion()
        runtimeStateMutable.update { state ->
            val separator = if (state.draftMessage.isBlank() || state.draftMessage.endsWith(" ")) {
                ""
            } else {
                " "
            }
            state.copy(
                draftMessage = state.draftMessage + separator + suggestion.text,
                pendingComposerFocusRequestVersion = composerFocusRequestVersion,
                activeAlert = null,
                errorMessage = ""
            )
        }
        persistCurrentDraft()
    }

    fun addPendingAttachment(attachment: AiChatAttachment): Boolean {
        if (canAddPendingAttachment(state = runtimeStateMutable.value).not()) {
            deleteAiChatAttachmentStagedFiles(attachments = listOf(attachment))
            showAttachmentNotAddedAlert()
            return false
        }
        runtimeStateMutable.update { state ->
            state.copy(
                pendingAttachments = state.pendingAttachments + attachment,
                activeAlert = null,
                errorMessage = ""
            )
        }
        context.analytics.trackAiFileAttached(origin = AnalyticsFileOrigin.Chat, attachment = attachment)
        persistCurrentDraft()
        return true
    }

    fun importPendingAttachment(batch: AiAttachmentImport) {
        val currentState = runtimeStateMutable.value
        if (!ownsAttachmentImport(currentState, batch)) {
            showAttachmentImportAlert(context.textProvider.generalError(context.textProvider.selectedAttachmentCouldNotBeAdded))
            return
        }
        // ON_RESUME can start the same chat's reload before the picker callback runs.
        val reloading = currentState.conversationBootstrapState == AiConversationBootstrapState.LOADING
        if (currentState.isImportingAttachment || (!reloading && !canAddPendingAttachment(state = currentState))) {
            showAttachmentImportAlert(context.textProvider.generalError(context.textProvider.selectedAttachmentNotAddedChatBusy))
            return
        }
        val uploadedCount = currentState.pendingAttachments.count { it is AiChatAttachment.Binary }
        if (uploadedCount + batch.items.size > aiChatMaximumUploadedAttachmentsPerMessage) {
            showAttachmentImportAlert(context.textProvider.attachmentLimitAlert(AiChatAttachmentLimitViolation.TOO_MANY_UPLOADS))
            context.scope.launch(Dispatchers.IO) {
                for (item in batch.items) reportSelectionFailure(sizeBytes = item.sizeBytes())
            }
            return
        }
        runtimeStateMutable.update { state ->
            state.copy(
                isImportingAttachment = true,
                attachmentImportAlert = null,
                activeAlert = null,
                errorMessage = ""
            )
        }

        lateinit var importJob: Deferred<Boolean>
        importJob = context.scope.async(start = CoroutineStart.LAZY) {
            // Keep ownership outside withContext so cancellation on return also cleans up the copies.
            val staged = mutableListOf<AiChatAttachment>()
            var didLand = false
            try {
                withContext(Dispatchers.IO) {
                    for (item in batch.items) {
                        ensureActive()
                        staged.add(item.stage())
                    }
                }
                didLand = landImportedAttachments(origin = currentState, batch = batch, attachments = staged)
                if (didLand) {
                    for (attachment in staged) {
                        context.analytics.trackAiFileAttached(origin = AnalyticsFileOrigin.Chat, attachment = attachment)
                        batch.photoEvents?.onAttached?.invoke()
                    }
                }
                didLand
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if (context.activeAttachmentImportJob !== importJob) {
                    return@async false
                }
                batch.photoEvents?.onFailure?.invoke(error)
                val selection = error as? AiChatDocumentSelectionException
                if (selection != null) reportSelectionFailure(sizeBytes = selection.sizeBytes)
                val alert = aiAttachmentImportAlert(
                    capability = if (batch.photoEvents != null) AccessCapability.PHOTOS else AccessCapability.FILES,
                    error = selection?.failure ?: error,
                    textProvider = context.textProvider
                )
                showAttachmentImportAlert(
                    if (batch.items.size > 1 && alert is AiAlertState.GeneralError) {
                        val message = if (staged.size < batch.items.size) {
                            context.textProvider.attachmentBatchItemError(
                                position = staged.size + 1,
                                total = batch.items.size,
                                reason = alert.message
                            )
                        } else {
                            alert.message
                        }
                        alert.copy(title = context.textProvider.attachmentBatchNotAdded, message = message)
                    } else {
                        alert
                    }
                )
                false
            } finally {
                if (!didLand) deleteAiChatAttachmentStagedFiles(attachments = staged)
                if (context.activeAttachmentImportJob === importJob) {
                    context.activeAttachmentImportJob = null
                    runtimeStateMutable.update { state ->
                        state.copy(isImportingAttachment = false)
                    }
                }
            }
        }
        context.activeAttachmentImportJob = importJob
        importJob.start()
    }

    /** Unlocks the chat at once; the copy stops at its next buffer and deletes what it staged. */
    fun cancelAttachmentImport() {
        val importJob = context.activeAttachmentImportJob ?: return
        context.activeAttachmentImportJob = null
        importJob.cancel(cause = CancellationException("AI attachment import cancelled by the user."))
        runtimeStateMutable.update { state ->
            state.copy(isImportingAttachment = false)
        }
    }

    fun removePendingAttachment(attachmentId: String) {
        val currentState = runtimeStateMutable.value
        if (canManageAiDraftAttachments(state = currentState).not()) {
            return
        }
        deleteAiChatAttachmentStagedFiles(
            attachments = currentState.pendingAttachments.filter { attachment ->
                attachment.id == attachmentId
            }
        )
        runtimeStateMutable.update { state ->
            state.copy(
                pendingAttachments = state.pendingAttachments.filter { attachment ->
                    attachment.id != attachmentId
                },
                activeAlert = null,
                errorMessage = ""
            )
        }
        persistCurrentDraft()
    }

    fun startDictationPermissionRequest() {
        dictationCoordinator.startDictationPermissionRequest()
    }

    fun startDictationRecording() {
        dictationCoordinator.startDictationRecording()
    }

    fun cancelDictation() {
        dictationCoordinator.cancelDictation()
    }

    fun transcribeRecordedAudio(
        fileName: String,
        mediaType: String,
        audioBytes: ByteArray
    ) {
        dictationCoordinator.transcribeRecordedAudio(
            fileName = fileName,
            mediaType = mediaType,
            audioBytes = audioBytes
        )
    }

    fun selectHistorySession(workspaceId: String, sessionId: String, isKnownRemote: Boolean): Boolean {
        val currentState = runtimeStateMutable.value
        val accessContext = context.activeAccessContext ?: return false
        if (
            currentState.workspaceId != workspaceId ||
            currentState.loadedAccessKey != accessContext.runtimeKey() ||
            sessionId.isBlank() ||
            !shouldBootstrapConversation(accessContext = accessContext, hasConsent = hasConsent()) ||
            !canLeaveAiChat(state = currentState)
        ) {
            return false
        }
        sessionCoordinator.selectHistorySession(sessionId = sessionId, isKnownRemote = isKnownRemote)
        bootstrapCoordinator.startConversationBootstrap(forceReloadState = false, resumeDiagnostics = null)
        return true
    }

    suspend fun listDraftSessions(workspaceId: String): Map<String, String?> =
        context.listDraftSessions(workspaceId = workspaceId)

    fun loadOlderMessages() {
        bootstrapCoordinator.loadOlderMessages()
    }

    fun acknowledgeListedHistorySessions(workspaceId: String, sessionIds: Set<String>) {
        val currentAccessKey = context.activeAccessContext?.runtimeKey()
        runtimeStateMutable.update { state ->
            if (state.workspaceId == workspaceId && state.loadedAccessKey == currentAccessKey) {
                state.copy(unlistedRunSessionIds = state.unlistedRunSessionIds - sessionIds)
            } else {
                state
            }
        }
    }

    suspend fun archiveHistorySession(workspaceId: String, sessionId: String) {
        val accessKey = context.activeAccessContext?.runtimeKey()
        check(accessKey != null && accessKey.workspaceId == workspaceId &&
            runtimeStateMutable.value.loadedAccessKey == accessKey
        ) { "AI chat access changed before archiving session $sessionId." }
        // The archive can finish after the History destination is popped.
        context.scope.async {
            try {
                context.aiChatRepository.archiveChatSession(workspaceId = workspaceId, sessionId = sessionId)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if (error !is AiChatRemoteException || !isAiChatSessionUnavailableRemoteError(error = error)) {
                    return@async Result.failure(error)
                }
            }
            context.recordUnavailableSession(accessKey = accessKey, sessionId = sessionId)
            Result.success(Unit)
        }.await().getOrThrow()
    }

    fun isSelectedChatUnavailable(workspaceId: String, sessionId: String): Boolean {
        val state = runtimeStateMutable.value
        return state.workspaceId == workspaceId &&
            state.loadedAccessKey == context.activeAccessContext?.runtimeKey() &&
            state.persistedState.chatSessionId == sessionId &&
            state.conversationBootstrapState == AiConversationBootstrapState.UNAVAILABLE
    }

    fun recoverUnavailableDraft() {
        sessionCoordinator.recoverUnavailableDraft()
    }

    fun clearConversation() {
        if (canLeaveAiChat(state = runtimeStateMutable.value).not()) {
            return
        }

        startFreshConversation(
            draftMessage = "",
            pendingAttachments = emptyList(),
            shouldFocusComposer = false
        )
    }

    fun dismissErrorMessage() {
        runtimeStateMutable.update { state ->
            state.copy(errorMessage = "")
        }
    }

    fun dismissAlert() {
        runtimeStateMutable.update { state ->
            if (state.attachmentImportAlert != null) state.copy(attachmentImportAlert = null)
            else state.copy(activeAlert = null)
        }
    }

    fun stopStreaming() {
        sendCoordinator.stopStreaming()
    }

    fun applyEntryPrefill(prefill: AiEntryPrefill): Boolean {
        val currentState = runtimeStateMutable.value
        if (
            currentState.workspaceId == null
            || context.hasConsent().not()
            || currentState.conversationBootstrapState != AiConversationBootstrapState.READY
        ) {
            return false
        }

        if (prefill is AiEntryPrefill.CatalogDeck) {
            val accessContext = context.activeAccessContext ?: return false
            if (
                currentState.loadedAccessKey != accessContext.runtimeKey() ||
                shouldPrepareGuestAccess(accessContext = accessContext, hasConsent = context.hasConsent()) ||
                canOpenFreshAiCatalogDeckDraft(state = currentState).not()
            ) {
                return false
            }
            startFreshConversation(
                draftMessage = aiEntryPrefillPrompt(prefill = prefill, textProvider = context.textProvider),
                pendingAttachments = emptyList(),
                shouldFocusComposer = true
            )
            return true
        }

        if (currentState.importRequest != null) {
            showErrorMessage(message = context.textProvider.entryPrefillRequiresNewChat)
            return true
        }
        if (canEditAiDraft(state = currentState).not()) {
            return false
        }

        val composerFocusRequestVersion = context.nextComposerFocusRequestVersion()
        val draftMessage = aiEntryPrefillPrompt(prefill = prefill, textProvider = context.textProvider)
        runtimeStateMutable.update { state ->
            state.copy(
                draftMessage = draftMessage,
                composerSelection = AiComposerSelection().apply {
                    save(
                        sessionId = state.persistedState.chatSessionId.trim().ifEmpty { null },
                        text = draftMessage,
                        range = TextRange(draftMessage.length)
                    )
                },
                createCardPrefillVersion = composerFocusRequestVersion,
                pendingComposerFocusRequestVersion = composerFocusRequestVersion,
                activeAlert = null,
                errorMessage = ""
            )
        }
        persistCurrentDraft()
        return true
    }

    suspend fun prepareGuestDraft(
        transfers: AiGuestDraftTransfers,
        owner: AiImportTarget,
        sessionId: String,
        accept: (String?) -> Boolean
    ) = context.prepareGuestDraft(transfers, owner, sessionId, accept)

    suspend fun observeGuestDraftTransfers(transfers: AiGuestDraftTransfers) =
        sessionCoordinator.observeGuestDraftTransfers(transfers)

    fun handoffImportToChat(aiImport: AiImport, workspace: AiImportTarget?): Boolean {
        if (workspace == null) {
            deleteAiChatAttachmentStagedFiles(attachments = aiImport.attachments)
            showErrorMessage(message = context.textProvider.importWorkspaceChanged)
            return true
        }
        val accessContext = context.activeAccessContext ?: return false
        val state = runtimeStateMutable.value
        if (
            state.loadedAccessKey != accessContext.runtimeKey() || accessContext.workspaceId != workspace.workspaceId ||
            accessContext.cloudState != workspace.cloudState || accessContext.linkedUserId != workspace.linkedUserId ||
            shouldBootstrapConversation(accessContext = accessContext, hasConsent = hasConsent()).not() ||
            state.conversationBootstrapState != AiConversationBootstrapState.READY ||
            state.composerPhase != AiComposerPhase.IDLE || state.activeRun != null || !canLeaveAiChat(state = state)
        ) {
            return false
        }

        val errorMessage = when {
            canAddPendingAttachment(state = state).not() -> context.textProvider.importAttachmentsUnavailable
            aiImport.attachments.any { attachment -> isAiChatAttachmentStaged(attachment = attachment).not() } ->
                context.textProvider.attachmentFileMissing
            else -> null
        }
        if (errorMessage != null) {
            deleteAiChatAttachmentStagedFiles(attachments = aiImport.attachments)
            showErrorMessage(message = errorMessage)
            return true
        }

        sessionCoordinator.prepareImportConversation(
            draftMessage = aiImport.message,
            pendingAttachments = aiImport.attachments,
            target = workspace
        )
        sendCoordinator.sendMessage()
        return true
    }

    fun handoffCardToChat(
        cardId: String,
        frontText: String,
        backText: String,
        tags: List<String>
    ): AiCardHandoffResult {
        val currentState = runtimeStateMutable.value
        context.observability.recordAiChatBreadcrumb(
            breadcrumb = AiChatBreadcrumb.RuntimeHandoffRequested(
                workspaceId = currentState.workspaceId,
                cardId = cardId,
                conversationBootstrapState = currentState.conversationBootstrapState.name,
                dictationState = currentState.dictationState.name,
                composerPhase = currentState.composerPhase.name,
                chatSessionIdBlank = currentState.persistedState.chatSessionId.isBlank(),
                pendingAttachmentCount = currentState.pendingAttachments.size,
                draftLength = currentState.draftMessage.length,
                messageCount = currentState.persistedState.messages.size
            )
        )
        if (
            currentState.workspaceId == null
            || currentState.conversationBootstrapState != AiConversationBootstrapState.READY
            || currentState.dictationState != AiChatDictationState.IDLE
        ) {
            context.observability.recordAiChatBreadcrumb(
                breadcrumb = AiChatBreadcrumb.RuntimeHandoffDeferredNotReady(
                    workspaceId = currentState.workspaceId,
                    cardId = cardId,
                    conversationBootstrapState = currentState.conversationBootstrapState.name,
                    dictationState = currentState.dictationState.name
                )
            )
            return AiCardHandoffResult.DEFERRED
        }
        if (canPrepareAiDraftInComposerPhase(composerPhase = currentState.composerPhase).not()) {
            context.observability.recordAiChatWarning(
                warning = AiChatWarning.RuntimeHandoffRejectedLockedPhase(
                    workspaceId = currentState.workspaceId,
                    cardId = cardId,
                    composerPhase = currentState.composerPhase.name
                )
            )
            return AiCardHandoffResult.DEFERRED
        }
        if (
            shouldPrepareGuestAccess(
                accessContext = context.activeAccessContext,
                hasConsent = context.hasConsent()
            )
        ) {
            context.observability.recordAiChatWarning(
                warning = AiChatWarning.RuntimeHandoffRejectedAccessPreparing(
                    workspaceId = currentState.workspaceId,
                    cardId = cardId,
                    cloudState = currentCloudState().name,
                    conversationBootstrapState = currentState.conversationBootstrapState.name
                )
            )
            return AiCardHandoffResult.DEFERRED
        }
        val pendingCardAttachment = makeAiChatCardAttachment(
            cardId = cardId,
            frontText = frontText,
            backText = backText,
            tags = tags
        )

        if (currentState.composerPhase == AiComposerPhase.RUNNING) {
            val composerFocusRequestVersion = context.nextComposerFocusRequestVersion()
            runtimeStateMutable.update { state ->
                state.copy(
                    pendingAttachments = state.pendingAttachments + pendingCardAttachment,
                    pendingComposerFocusRequestVersion = composerFocusRequestVersion,
                    activeAlert = null,
                    errorMessage = ""
                )
            }
            persistCurrentDraft()
            context.observability.recordAiChatBreadcrumb(
                breadcrumb = AiChatBreadcrumb.RuntimeHandoffAppliedToRunningDraft(
                    workspaceId = currentState.workspaceId,
                    cardId = cardId,
                    chatSessionId = currentState.persistedState.chatSessionId,
                    pendingAttachmentCount = currentState.pendingAttachments.size + 1
                )
            )
            return AiCardHandoffResult.APPLIED
        }

        if (
            requiresManualFreshSessionForCardHandoff(
                state = currentState
            )
        ) {
            runtimeStateMutable.update { state ->
                state.copy(
                    activeAlert = context.textProvider.generalError(
                        message = context.textProvider.cardHandoffRequiresNewChat
                    ),
                    errorMessage = ""
                )
            }
            return AiCardHandoffResult.REQUIRES_FRESH_CHAT
        }

        if (currentState.persistedState.chatSessionId.isBlank()) {
            context.observability.recordAiChatBreadcrumb(
                breadcrumb = AiChatBreadcrumb.RuntimeHandoffStartFreshConversation(
                    workspaceId = currentState.workspaceId,
                    cardId = cardId
                )
            )
            persistCurrentDraft(snapshot = currentState)
            sessionCoordinator.startFreshConversation(
                draftMessage = "",
                pendingAttachments = listOf(pendingCardAttachment),
                shouldFocusComposer = true
            )
            return AiCardHandoffResult.APPLIED
        }

        val composerFocusRequestVersion = context.nextComposerFocusRequestVersion()
        runtimeStateMutable.update { state ->
            state.copy(
                draftMessage = "",
                pendingAttachments = listOf(pendingCardAttachment),
                pendingComposerFocusRequestVersion = composerFocusRequestVersion,
                activeAlert = null,
                errorMessage = ""
            )
        }
        persistCurrentDraft()
        context.observability.recordAiChatBreadcrumb(
            breadcrumb = AiChatBreadcrumb.RuntimeHandoffAppliedToExistingSession(
                workspaceId = currentState.workspaceId,
                cardId = cardId,
                chatSessionId = currentState.persistedState.chatSessionId,
                pendingAttachmentCount = 1
            )
        )
        return AiCardHandoffResult.APPLIED
    }

    fun showAlert(alert: AiAlertState) {
        runtimeStateMutable.update { state ->
            state.copy(
                activeAlert = alert,
                errorMessage = ""
            )
        }
    }

    fun showErrorMessage(message: String) {
        runtimeStateMutable.update { state ->
            state.copy(
                activeAlert = context.textProvider.generalError(message = message),
                errorMessage = ""
            )
        }
    }

    fun retryBootstrap() {
        if (hasConsent().not()) {
            return
        }
        val currentState = runtimeStateMutable.value
        if (currentState.workspaceId == null || currentState.isPausedForGuestSignIn()) {
            return
        }

        if (
            currentState.conversationBootstrapState != AiConversationBootstrapState.FAILED
            && currentState.guestAccessPreparationError != null
            && shouldPrepareGuestAccess(accessContext = context.activeAccessContext, hasConsent = true)
        ) {
            lifecycleCoordinator.warmUpLinkedSessionIfNeeded(resumeDiagnostics = null)
            return
        }
        bootstrapCoordinator.startConversationBootstrap(
            forceReloadState = true,
            resumeDiagnostics = null
        )
    }

    fun onScreenVisible() {
        lifecycleCoordinator.onScreenVisible()
        context.refreshAiUsage()
    }

    fun onScreenHidden() {
        lifecycleCoordinator.onScreenHidden()
    }
    fun warmUpLinkedSessionIfNeeded(
        resumeDiagnostics: com.flashcardsopensourceapp.data.local.model.ai.AiChatResumeDiagnostics?
    ) {
        lifecycleCoordinator.warmUpLinkedSessionIfNeeded(resumeDiagnostics = resumeDiagnostics)
    }

    fun sendMessage() {
        sendCoordinator.sendMessage()
    }

    private fun hasConsent(): Boolean {
        return context.hasConsent()
    }

    private fun isConversationDirty(state: AiChatRuntimeState): Boolean {
        return state.persistedState.messages.isNotEmpty()
            || state.draftMessage.trim().isNotEmpty()
            || state.pendingAttachments.isNotEmpty()
    }

    private fun canAddPendingAttachment(state: AiChatRuntimeState): Boolean {
        val chatConfig = effectiveAiChatServerConfig(state.persistedState.lastKnownChatConfig)
        return canManageAiDraftAttachments(state = state) && chatConfig.features.attachmentsEnabled
    }

    private fun reportSelectionFailure(sizeBytes: Long?) {
        context.analytics.track(
            event = AnalyticsEvent.ChatFileUploadAttempted(
                outcome = AnalyticsChatFileUploadOutcome.SELECTION_FAILED,
                sizeBytes = sizeBytes,
                screen = AnalyticsSurface.AI
            )
        )
    }

    private fun ownsAttachmentImport(state: AiChatRuntimeState, batch: AiAttachmentImport): Boolean {
        return batch.draftKey != null && batch.draftKey == state.attachmentDraftKey() &&
            state.loadedAccessKey == context.activeAccessContext?.runtimeKey() && hasConsent()
    }

    // ON_RESUME can reload the draft while the picker result is staging. Append only after that reload.
    private suspend fun landImportedAttachments(
        origin: AiChatRuntimeState,
        batch: AiAttachmentImport,
        attachments: List<AiChatAttachment>
    ): Boolean {
        while (true) {
            val state = runtimeStateMutable.first {
                !ownsAttachmentImport(it, batch) || canManageAiDraftAttachments(it) ||
                    it.conversationBootstrapState == AiConversationBootstrapState.UNAVAILABLE ||
                    it.conversationBootstrapState == AiConversationBootstrapState.FAILED
            }
            if (!ownsAttachmentImport(state, batch) || !canAddPendingAttachment(state) ||
                state.importRequest != origin.importRequest || !attachments.all(::isAiChatAttachmentStaged)
            ) {
                showAttachmentImportAlert(context.textProvider.generalError(context.textProvider.selectedAttachmentCouldNotBeAdded))
                return false
            }
            val combined = state.pendingAttachments + attachments
            val violation = findAiChatAttachmentLimitViolation(combined)
            if (violation != null) {
                val alert = context.textProvider.attachmentLimitAlert(violation)
                showAttachmentImportAlert(alert)
                for (attachment in attachments) {
                    reportSelectionFailure(sizeBytes = (attachment as? AiChatAttachment.Binary)?.sizeBytes)
                }
                if (violation == AiChatAttachmentLimitViolation.IMAGES_TOO_LARGE ||
                    violation == AiChatAttachmentLimitViolation.FILE_TOO_LARGE
                ) {
                    batch.photoEvents?.onFailure?.invoke(AiAttachmentTooLargeUserException(alert.message, cause = null))
                }
                return false
            }
            val updated = state.copy(pendingAttachments = combined, isImportingAttachment = false)
            if (runtimeStateMutable.compareAndSet(state, updated)) {
                context.persistCurrentState()
                return true
            }
        }
    }

    private fun showAttachmentImportAlert(alert: AiAlertState) {
        runtimeStateMutable.update { state -> state.copy(attachmentImportAlert = alert) }
    }

    private fun showAttachmentNotAddedAlert() {
        showAlert(
            alert = context.textProvider.generalError(
                message = context.textProvider.selectedAttachmentNotAddedChatBusy
            )
        )
    }

    private fun requiresManualFreshSessionForCardHandoff(
        state: AiChatRuntimeState
    ): Boolean {
        return isConversationDirty(state = state)
            || state.activeRun != null
            || state.composerPhase != AiComposerPhase.IDLE
    }

    private fun startFreshConversation(
        draftMessage: String,
        pendingAttachments: List<AiChatAttachment>,
        shouldFocusComposer: Boolean
    ) {
        sessionCoordinator.startFreshConversation(
            draftMessage = draftMessage,
            pendingAttachments = pendingAttachments,
            shouldFocusComposer = shouldFocusComposer
        )
    }

    private fun currentCloudState(): CloudAccountState {
        return context.currentCloudState()
    }

    private fun persistCurrentDraft(snapshot: AiChatRuntimeState = runtimeStateMutable.value) {
        context.persistDraft(snapshot = snapshot)
    }
}
