package com.flashcardsopensourceapp.feature.ai

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.CreationExtras
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.flashcardsopensourceapp.core.observability.AppObservability
import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.data.local.ai.diagnostics.AiChatDiagnosticsLogger
import com.flashcardsopensourceapp.data.local.ai.store.AiGuestDraftTransfers
import com.flashcardsopensourceapp.data.local.model.ai.AiImportTarget
import com.flashcardsopensourceapp.data.local.model.ai.AiChatComposerSuggestion
import com.flashcardsopensourceapp.data.local.model.ai.AiChatDraftState
import com.flashcardsopensourceapp.data.local.model.ai.AiUsageStatus
import com.flashcardsopensourceapp.data.local.model.ai.hasActiveOwnOpenAiKey
import com.flashcardsopensourceapp.data.local.model.ai.isEmpty
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatus
import com.flashcardsopensourceapp.data.local.model.cloud.makeOfficialCloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.repository.AiChatRepository
import com.flashcardsopensourceapp.data.local.review.RecentTagBadgeStore
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncEventRepository
import com.flashcardsopensourceapp.data.local.repository.CloudAccountRepository
import com.flashcardsopensourceapp.data.local.repository.SyncRepository
import com.flashcardsopensourceapp.data.local.repository.WorkspaceRepository
import com.flashcardsopensourceapp.feature.ai.runtime.AiChatRuntime
import com.flashcardsopensourceapp.feature.ai.runtime.AiChatStudyResult
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiAccessContext
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiChatRuntimeState
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.canEditAiDraft
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.runtimeKey
import com.flashcardsopensourceapp.feature.ai.runtime.errors.AiAlertState
import com.flashcardsopensourceapp.feature.ai.runtime.initialAiAppMetadataSummary
import com.flashcardsopensourceapp.feature.ai.runtime.initialAiCloudSettings
import com.flashcardsopensourceapp.feature.ai.runtime.makeInitialAiUiState
import com.flashcardsopensourceapp.feature.ai.runtime.mapToAiUiState
import com.flashcardsopensourceapp.feature.ai.strings.AiTextProvider
import com.flashcardsopensourceapp.feature.ai.strings.aiTextProvider
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

class AiViewModel(
    private val aiChatRepository: AiChatRepository,
    private val guestDrafts: AiGuestDraftTransfers,
    private val syncRepository: SyncRepository,
    private val autoSyncEventRepository: AutoSyncEventRepository,
    recentTagBadges: RecentTagBadgeStore,
    workspaceRepository: WorkspaceRepository,
    cloudAccountRepository: CloudAccountRepository,
    composerSuggestionsEnabled: Flow<Boolean>,
    appVersion: String,
    versionCode: Int,
    observability: AppObservability,
    analytics: Analytics,
    private val textProvider: AiTextProvider,
    currentUiLocaleTag: () -> String?
) : ViewModel() {
    private val workspaceState = workspaceRepository.observeWorkspace().stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        initialValue = null
    )
    private val metadataState = workspaceRepository.observeAppMetadata().stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        initialValue = initialAiAppMetadataSummary(textProvider = textProvider)
    )
    private val cloudSettingsState = cloudAccountRepository.observeCloudSettings().stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        initialValue = initialAiCloudSettings()
    )
    private val serverConfigurationState = cloudAccountRepository.observeServerConfiguration().stateIn(
        scope = viewModelScope,
        started = SharingStarted.Eagerly,
        initialValue = makeOfficialCloudServiceConfiguration()
    )
    private val syncStatusState = syncRepository.observeSyncStatus().stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        initialValue = com.flashcardsopensourceapp.data.local.model.sync.SyncStatusSnapshot(
            status = SyncStatus.Idle,
            lastSuccessfulSyncAtMillis = null,
            lastErrorMessage = ""
        )
    )
    private val consentState = aiChatRepository.observeConsent().stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        initialValue = aiChatRepository.hasConsent()
    )
    private val composerSuggestionsEnabledState = composerSuggestionsEnabled.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        initialValue = false
    )
    private val accessContextFlow = combine(
        workspaceState.map { workspace ->
            workspace?.workspaceId
        },
        cloudSettingsState
    ) { workspaceId, cloudSettings ->
        AiAccessContext(
            workspaceId = workspaceId,
            cloudState = cloudSettings.cloudState,
            linkedUserId = cloudSettings.linkedUserId,
            activeWorkspaceId = cloudSettings.activeWorkspaceId
        )
    }.distinctUntilChanged { previous, next ->
        previous.runtimeKey() == next.runtimeKey()
    }
    @OptIn(ExperimentalCoroutinesApi::class)
    private val customInstructionsFlow = accessContextFlow.flatMapLatest { accessContext ->
        val workspaceId = accessContext.workspaceId ?: return@flatMapLatest flowOf(value = null)
        aiChatRepository.observeCustomInstructions(workspaceId = workspaceId)
    }
    private val chatRuntime = AiChatRuntime(
        scope = viewModelScope,
        aiChatRepository = aiChatRepository,
        autoSyncEventRepository = autoSyncEventRepository,
        recentTagBadges = recentTagBadges,
        appVersion = appVersion,
        versionCode = versionCode,
        textProvider = textProvider,
        hasConsent = { consentState.value },
        currentCloudState = { cloudSettingsState.value.cloudState },
        currentServerConfiguration = { serverConfigurationState.value },
        currentSyncStatus = { syncStatusState.value.status },
        currentUiLocaleTag = currentUiLocaleTag,
        observability = observability,
        analytics = analytics
    )

    val studyResult = chatRuntime.studyResults.current

    fun studyUsage(result: AiChatStudyResult) = chatRuntime.studyResults.usageFor(result)

    fun isCurrentStudyResult(result: AiChatStudyResult): Boolean = chatRuntime.studyResults.isCurrent(result)

    fun clearStudyResult() = chatRuntime.studyResults.clear()

    val aiUsageState = chatRuntime.aiUsageState
    private val limitRefusalMutable = MutableStateFlow<AiAlertState.AiLimitReached?>(null)
    val limitRefusal = limitRefusalMutable.asStateFlow()
    private var refusedDraft: ScopedAiDraft? = null
    private var guestSignInPreparation: Job? = null

    val uiState: StateFlow<AiUiState> = combine(
        metadataState,
        cloudSettingsState,
        syncStatusState,
        combine(
            consentState,
            composerSuggestionsEnabledState
        ) { hasConsent, areComposerSuggestionsEnabled ->
            AiChatPreferenceState(
                hasConsent = hasConsent,
                areComposerSuggestionsEnabled = areComposerSuggestionsEnabled
            )
        },
        combine(
            chatRuntime.state,
            chatRuntime.aiUsageState,
            aiChatRepository.observeOwnOpenAiKeySettings(),
            customInstructionsFlow
        ) { runtimeState, aiUsage, ownOpenAiKeySettings, customInstructions ->
            AiChatRuntimeSnapshot(
                runtimeState = runtimeState,
                aiUsage = aiUsage,
                isOwnOpenAiKeyActive = hasActiveOwnOpenAiKey(settings = ownOpenAiKeySettings),
                customInstructions = customInstructions
            )
        }
    ) { metadata, cloudSettings, syncStatus, preferences, runtimeSnapshot ->
        mapToAiUiState(
            metadata = metadata,
            cloudState = cloudSettings.cloudState,
            isCloudIdentityBlocked = syncStatus.status is SyncStatus.Blocked,
            hasConsent = preferences.hasConsent,
            areComposerSuggestionsEnabled = preferences.areComposerSuggestionsEnabled,
            runtimeState = runtimeSnapshot.runtimeState,
            aiUsage = runtimeSnapshot.aiUsage,
            isOwnOpenAiKeyActive = runtimeSnapshot.isOwnOpenAiKeyActive,
            customInstructions = runtimeSnapshot.customInstructions,
            textProvider = textProvider
        )
    }.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        initialValue = makeInitialAiUiState(
            hasConsent = aiChatRepository.hasConsent(),
            textProvider = textProvider
        )
    )

    init {
        viewModelScope.launch {
            chatRuntime.observeGuestSignInRecovery()
        }
        viewModelScope.launch {
            combine(cloudSettingsState, serverConfigurationState) { _, _ -> recentTagBadges.currentScope() }
                .distinctUntilChanged().collect { owner -> chatRuntime.studyResults.ownerChanged(owner) }
        }
        viewModelScope.launch {
            syncRepository.observeCompletedWorkspaceSyncs().collect { sync ->
                chatRuntime.studyResults.synced(sync)
            }
        }
        viewModelScope.launch {
            chatRuntime.observeGuestDraftTransfers(guestDrafts)
        }
        viewModelScope.launch {
            accessContextFlow.collect { accessContext ->
                guestSignInPreparation?.cancel()
                clearLimitRefusal()
                chatRuntime.updateAccessContext(accessContext = accessContext)
            }
        }
        viewModelScope.launch {
            combine(
                cloudAccountRepository.observeEntitlement(),
                aiChatRepository.observeOwnOpenAiKeySettings().map(::hasActiveOwnOpenAiKey),
                serverConfigurationState
            ) { entitlement, ownKey, server -> Triple(entitlement, ownKey, server) }
                .distinctUntilChanged().drop(1).collect { (_, ownKey, _) ->
                    if (ownKey) clearLimitRefusal()
                    chatRuntime.refreshAiUsage()
                }
        }
        viewModelScope.launch {
            aiUsageState.collectLatest { usage ->
                if (usage == null) return@collectLatest
                if (usage.remainingMessages != 0L) clearLimitRefusal()
                val untilReset = usage.monthEndsAtMillis - System.currentTimeMillis()
                if (untilReset > 0 && (usage.remainingMessages == 0L || usage.remainingMessages == 1L)) {
                    delay(untilReset)
                    clearLimitRefusal()
                    chatRuntime.refreshAiUsage()
                }
            }
        }
    }

    private fun clearLimitRefusal() {
        refusedDraft = null
        limitRefusalMutable.value = null
    }

    private fun currentDraft(): ScopedAiDraft? {
        val state = chatRuntime.state.value
        val settings = cloudSettingsState.value
        val owner = settings.aiTarget(serverConfigurationState.value) ?: return null
        val key = state.loadedAccessKey ?: return null
        if (key.workspaceId != owner.workspaceId || key.cloudState != owner.cloudState ||
            key.linkedUserId != owner.linkedUserId || state.persistedState.chatSessionId.isBlank()
        ) return null
        val draft = AiChatDraftState(state.draftMessage, state.pendingAttachments, state.importRequest)
        if (draft.isEmpty()) return null
        return ScopedAiDraft(owner, state.persistedState.chatSessionId, draft)
    }

    fun consumeLimitRefusal(alert: AiAlertState.AiLimitReached): Boolean {
        if (chatRuntime.state.value.activeAlert != alert) return false
        val draft = currentDraft()
        val repeated = draft != null && draft == refusedDraft
        refusedDraft = draft
        limitRefusalMutable.value = alert
        chatRuntime.dismissAlert()
        return !repeated
    }

    fun prepareGuestSignIn(scope: CoroutineScope, onReady: (String?) -> Boolean) {
        guestSignInPreparation?.cancel()
        val owner = cloudSettingsState.value.aiTarget(serverConfigurationState.value)
        val sessionId = chatRuntime.state.value.persistedState.chatSessionId
        if (owner == null || owner.cloudState != CloudAccountState.GUEST ||
            !guestDrafts.isCurrent(owner) || sessionId.isBlank()
        ) {
            chatRuntime.showErrorMessage(textProvider.draftRecoveryFailed)
            return
        }
        guestSignInPreparation = scope.launch {
            try {
                chatRuntime.prepareGuestDraft(guestDrafts, owner, sessionId, onReady)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                AiChatDiagnosticsLogger.error(
                    event = "ai_chat_draft_recovery_failed",
                    fields = listOf("sessionId" to sessionId),
                    throwable = error
                )
                if (guestDrafts.isCurrent(owner) && chatRuntime.state.value.persistedState.chatSessionId == sessionId) {
                    chatRuntime.showErrorMessage(textProvider.draftRecoveryFailed)
                }
            }
        }
    }

    fun updateDraftMessage(draftMessage: String, createCardPrefillVersion: Long?) {
        chatRuntime.updateDraftMessage(draftMessage = draftMessage, createCardPrefillVersion = createCardPrefillVersion)
    }

    fun acknowledgeComposerFocusRequest(version: Long) {
        chatRuntime.acknowledgeComposerFocusRequest(version = version)
    }

    fun applyComposerSuggestion(suggestion: AiChatComposerSuggestion) {
        if (composerSuggestionsEnabledState.value.not()) {
            return
        }
        if (uiState.value.composerSuggestions.contains(suggestion).not()) {
            return
        }
        chatRuntime.applyComposerSuggestion(suggestion = suggestion)
    }

    fun sendMessage() {
        chatRuntime.sendMessage()
    }

    fun acceptConsent() {
        aiChatRepository.updateConsent(hasConsent = true)
        chatRuntime.warmUpLinkedSessionIfNeeded(resumeDiagnostics = null)
    }

    fun addPendingAttachment(attachment: com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment): Boolean {
        return chatRuntime.addPendingAttachment(attachment = attachment)
    }

    fun importPendingAttachment(
        stageAttachment: suspend () -> com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment
    ) {
        guestSignInPreparation?.cancel()
        chatRuntime.importPendingAttachment(stageAttachment = stageAttachment)
    }

    fun cancelAttachmentImport() {
        chatRuntime.cancelAttachmentImport()
    }

    fun removePendingAttachment(attachmentId: String) {
        chatRuntime.removePendingAttachment(attachmentId = attachmentId)
    }

    fun startDictationPermissionRequest() {
        chatRuntime.startDictationPermissionRequest()
    }

    fun startDictationRecording() {
        chatRuntime.startDictationRecording()
    }

    fun cancelDictation() {
        chatRuntime.cancelDictation()
    }

    fun transcribeRecordedAudio(
        fileName: String,
        mediaType: String,
        audioBytes: ByteArray
    ) {
        chatRuntime.transcribeRecordedAudio(
            fileName = fileName,
            mediaType = mediaType,
            audioBytes = audioBytes
        )
    }

    fun selectHistorySession(workspaceId: String, sessionId: String, isKnownRemote: Boolean): Boolean =
        chatRuntime.selectHistorySession(workspaceId = workspaceId, sessionId = sessionId, isKnownRemote = isKnownRemote)

    suspend fun listDraftSessions(workspaceId: String): Map<String, String?> =
        chatRuntime.listDraftSessions(workspaceId = workspaceId)

    fun loadOlderMessages() {
        chatRuntime.loadOlderMessages()
    }

    fun acknowledgeListedHistorySessions(workspaceId: String, sessionIds: Set<String>) {
        chatRuntime.acknowledgeListedHistorySessions(workspaceId = workspaceId, sessionIds = sessionIds)
    }

    suspend fun archiveHistorySession(workspaceId: String, sessionId: String) =
        chatRuntime.archiveHistorySession(workspaceId = workspaceId, sessionId = sessionId)

    fun isSelectedChatUnavailable(workspaceId: String, sessionId: String): Boolean =
        chatRuntime.isSelectedChatUnavailable(workspaceId = workspaceId, sessionId = sessionId)

    fun recoverUnavailableDraft() {
        chatRuntime.recoverUnavailableDraft()
    }

    fun clearConversation() {
        chatRuntime.clearConversation()
    }

    fun dismissErrorMessage() {
        chatRuntime.dismissErrorMessage()
    }

    fun dismissAlert() {
        chatRuntime.dismissAlert()
    }

    fun cancelStreaming() {
        chatRuntime.stopStreaming()
    }

    fun applyCatalogDeckPrefill(prefill: AiEntryPrefill.CatalogDeck): Boolean {
        return chatRuntime.applyEntryPrefill(prefill = prefill)
    }

    suspend fun applyCreateCardPrefillWhenReady(
        prefill: AiEntryPrefill.CreateCard,
        scope: CloudSettings,
        isCurrent: () -> Boolean
    ): Boolean {
        val workspaceId = requireNotNull(scope.activeWorkspaceId)
        fun canApply(state: AiChatRuntimeState, cloudSettings: CloudSettings, hasConsent: Boolean): Boolean {
            val loadedAccess = state.loadedAccessKey ?: return false
            val sessionId = state.persistedState.chatSessionId
            // A cold restore can report READY before opening the chat. Restored imports still report their conflict.
            return hasConsent &&
                cloudSettings == scope &&
                state.workspaceId == workspaceId &&
                loadedAccess.workspaceId == workspaceId &&
                loadedAccess.cloudState == scope.cloudState &&
                loadedAccess.linkedUserId == scope.linkedUserId &&
                sessionId.isNotBlank() &&
                (state.conversationScopeId == sessionId || state.importRequest != null) &&
                canEditAiDraft(state = state)
        }

        val readiness = combine(chatRuntime.state, cloudSettingsState, consentState, ::canApply)
        while (true) {
            readiness.first { it }
            if (!isCurrent()) return false
            if (canApply(chatRuntime.state.value, cloudSettingsState.value, consentState.value) &&
                chatRuntime.applyEntryPrefill(prefill = prefill)
            ) {
                return true
            }
            // Recollect the current state if readiness changed before delivery.
        }
    }

    fun handoffImportToChat(aiImport: AiImport, workspace: AiImportTarget?): Boolean {
        return chatRuntime.handoffImportToChat(aiImport = aiImport, workspace = workspace)
    }

    fun handoffCardToChat(
        cardId: String,
        frontText: String,
        backText: String,
        tags: List<String>
    ): AiCardHandoffResult {
        return chatRuntime.handoffCardToChat(
            cardId = cardId,
            frontText = frontText,
            backText = backText,
            tags = tags
        )
    }

    fun showAlert(alert: AiAlertState) {
        chatRuntime.showAlert(alert = alert)
    }

    fun showErrorMessage(message: String) {
        chatRuntime.showErrorMessage(message = message)
    }

    fun retryConversationBootstrap() {
        chatRuntime.retryBootstrap()
    }

    fun onScreenVisible() {
        chatRuntime.onScreenVisible()
    }

    fun onScreenHidden() {
        guestSignInPreparation?.cancel()
        chatRuntime.onScreenHidden()
    }

    fun warmUpLinkedSessionIfNeeded() {
        chatRuntime.warmUpLinkedSessionIfNeeded(resumeDiagnostics = null)
    }
}

private data class ScopedAiDraft(val owner: AiImportTarget, val sessionId: String, val draft: AiChatDraftState)

private fun CloudSettings.aiTarget(configuration: CloudServiceConfiguration): AiImportTarget? {
    if (cloudState == CloudAccountState.LINKED && linkedUserId == null) return null
    return AiImportTarget(
        workspaceId = activeWorkspaceId ?: return null,
        cloudState = cloudState,
        linkedUserId = linkedUserId,
        installationId = installationId,
        configuration = configuration
    )
}

private data class AiChatPreferenceState(
    val hasConsent: Boolean,
    val areComposerSuggestionsEnabled: Boolean
)

private data class AiChatRuntimeSnapshot(
    val runtimeState: AiChatRuntimeState,
    val aiUsage: AiUsageStatus?,
    val isOwnOpenAiKeyActive: Boolean,
    val customInstructions: String?
)

fun createAiViewModelFactory(
    aiChatRepository: AiChatRepository,
    guestDrafts: AiGuestDraftTransfers,
    syncRepository: SyncRepository,
    autoSyncEventRepository: AutoSyncEventRepository,
    recentTagBadges: RecentTagBadgeStore,
    workspaceRepository: WorkspaceRepository,
    cloudAccountRepository: CloudAccountRepository,
    composerSuggestionsEnabled: Flow<Boolean>,
    appVersion: String,
    versionCode: Int,
    observability: AppObservability,
    analytics: Analytics
): ViewModelProvider.Factory {
    return viewModelFactory {
        initializer {
            val application = this.requireApplication()
            AiViewModel(
                aiChatRepository = aiChatRepository,
                guestDrafts = guestDrafts,
                syncRepository = syncRepository,
                autoSyncEventRepository = autoSyncEventRepository,
                recentTagBadges = recentTagBadges,
                workspaceRepository = workspaceRepository,
                cloudAccountRepository = cloudAccountRepository,
                composerSuggestionsEnabled = composerSuggestionsEnabled,
                appVersion = appVersion,
                versionCode = versionCode,
                observability = observability,
                analytics = analytics,
                textProvider = aiTextProvider(context = application),
                currentUiLocaleTag = {
                    currentAiUiLocaleTag(context = application)
                }
            )
        }
    }
}

private fun CreationExtras.requireApplication(): android.app.Application {
    return checkNotNull(this[ViewModelProvider.AndroidViewModelFactory.APPLICATION_KEY]) {
        "AiViewModel requires an Application instance."
    }
}
