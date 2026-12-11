package com.flashcardsopensourceapp.feature.ai.runtime

import com.flashcardsopensourceapp.core.observability.AndroidBreadcrumbEvent
import com.flashcardsopensourceapp.core.observability.AndroidExceptionIssueEvent
import com.flashcardsopensourceapp.core.observability.AndroidWarningIssueEvent
import com.flashcardsopensourceapp.core.observability.AppObservability
import com.flashcardsopensourceapp.core.observability.CloudObservationIdentity
import com.flashcardsopensourceapp.core.observability.analytics.NoOpAnalytics
import com.flashcardsopensourceapp.data.local.ai.remote.AiChatRemoteException
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAcceptedConversationEnvelope
import com.flashcardsopensourceapp.data.local.model.ai.AiChatActiveRun
import com.flashcardsopensourceapp.data.local.model.ai.AiChatActiveRunLive
import com.flashcardsopensourceapp.data.local.model.ai.AiChatBootstrapResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiChatComposerSuggestion
import com.flashcardsopensourceapp.data.local.model.ai.AiChatImportRequest
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment
import com.flashcardsopensourceapp.data.local.model.ai.AiChatConversation
import com.flashcardsopensourceapp.data.local.model.ai.AiChatCustomInstructions
import com.flashcardsopensourceapp.data.local.model.ai.AiChatCustomInstructionsScope
import com.flashcardsopensourceapp.data.local.model.ai.AiChatDraftState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatLiveEvent
import com.flashcardsopensourceapp.data.local.model.ai.AiChatLiveEventMetadata
import com.flashcardsopensourceapp.data.local.model.ai.AiChatLiveStreamEnvelope
import com.flashcardsopensourceapp.data.local.model.ai.AiChatMessage
import com.flashcardsopensourceapp.data.local.model.ai.AiChatOlderMessagesResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiChatPersistedState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatResumeDiagnostics
import com.flashcardsopensourceapp.data.local.model.ai.AiChatRunTerminalOutcome
import com.flashcardsopensourceapp.data.local.model.ai.AiChatSessionHistoryPage
import com.flashcardsopensourceapp.data.local.model.ai.AiChatSessionHistorySummary
import com.flashcardsopensourceapp.data.local.model.ai.AiChatSessionProvisioningResult
import com.flashcardsopensourceapp.data.local.model.ai.AiChatSessionSnapshot
import com.flashcardsopensourceapp.data.local.model.ai.AiChatStartRunResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiChatStopRunResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiChatTranscriptionResult
import com.flashcardsopensourceapp.data.local.model.ai.AiUsageStatus
import com.flashcardsopensourceapp.data.local.model.ai.OwnOpenAiKeySettings
import com.flashcardsopensourceapp.data.local.model.ai.OwnOpenAiKeyStorageStatus
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatus
import com.flashcardsopensourceapp.data.local.model.ai.defaultAiChatServerConfig
import com.flashcardsopensourceapp.data.local.model.ai.makeDefaultAiChatPersistedState
import com.flashcardsopensourceapp.data.local.model.cloud.makeOfficialCloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.repository.AiChatRepository
import com.flashcardsopensourceapp.data.local.repository.AiChatPreparedImport
import com.flashcardsopensourceapp.data.local.repository.AiChatPreparedRemoteSession
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncEvent
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncEventRepository
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncRequest
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiAccessContext
import com.flashcardsopensourceapp.feature.ai.strings.testAiTextProvider
import java.util.ArrayDeque
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.withContext

internal const val defaultTestWorkspaceId: String = "workspace-1"
internal const val secondaryTestWorkspaceId: String = "workspace-2"

// Frozen test input — intentionally not the real app version; do not bump on release (see docs/release-current-version.md).
private const val testAppVersion: String = "1.0.0"
private const val testVersionCode: Int = 10300
internal const val testUiLocaleTag: String = "en-US"

internal fun makeRuntime(scope: TestScope, repository: FakeAiChatRepository): AiChatRuntime {
    return makeRuntimeWithAutoSync(
        scope = scope,
        repository = repository,
        autoSyncEventRepository = FakeAutoSyncEventRepository()
    )
}

internal fun makeRuntimeContext(
    scope: TestScope,
    repository: FakeAiChatRepository,
    autoSyncEventRepository: FakeAutoSyncEventRepository
): AiChatRuntimeContext {
    return makeRuntimeContextWithObservability(
        scope = scope,
        repository = repository,
        autoSyncEventRepository = autoSyncEventRepository,
        observability = TestAppObservability
    )
}

internal fun makeRuntimeContextWithObservability(
    scope: TestScope,
    repository: FakeAiChatRepository,
    autoSyncEventRepository: FakeAutoSyncEventRepository,
    observability: AppObservability
): AiChatRuntimeContext {
    return AiChatRuntimeContext(
        scope = scope,
        recentTagBadges = null,
        aiChatRepository = repository,
        autoSyncEventRepository = autoSyncEventRepository,
        appVersion = testAppVersion,
        versionCode = testVersionCode,
        textProvider = testAiTextProvider(),
        hasConsent = { repository.consent.value },
        currentCloudState = { CloudAccountState.GUEST },
        currentServerConfiguration = { makeOfficialCloudServiceConfiguration() },
        currentSyncStatus = { SyncStatus.Idle },
        currentUiLocaleTag = { testUiLocaleTag },
        observability = observability,
        analytics = NoOpAnalytics
    )
}

internal fun makeRuntimeWithAutoSync(
    scope: TestScope,
    repository: FakeAiChatRepository,
    autoSyncEventRepository: FakeAutoSyncEventRepository
): AiChatRuntime {
    return makeRuntimeWithCloudState(
        scope = scope,
        repository = repository,
        autoSyncEventRepository = autoSyncEventRepository,
        cloudState = CloudAccountState.GUEST
    )
}

internal fun makeRuntimeWithCloudState(
    scope: TestScope,
    repository: FakeAiChatRepository,
    autoSyncEventRepository: FakeAutoSyncEventRepository,
    cloudState: CloudAccountState
): AiChatRuntime {
    return AiChatRuntime(
        scope = scope,
        recentTagBadges = null,
        aiChatRepository = repository,
        autoSyncEventRepository = autoSyncEventRepository,
        appVersion = testAppVersion,
        versionCode = testVersionCode,
        textProvider = testAiTextProvider(),
        hasConsent = { repository.consent.value },
        currentCloudState = { cloudState },
        currentServerConfiguration = { makeOfficialCloudServiceConfiguration() },
        currentSyncStatus = { SyncStatus.Idle },
        currentUiLocaleTag = { testUiLocaleTag },
        observability = TestAppObservability,
        analytics = NoOpAnalytics
    )
}

internal fun makeRuntimeWithObservability(
    scope: TestScope,
    repository: FakeAiChatRepository,
    observability: AppObservability
): AiChatRuntime {
    return AiChatRuntime(
        scope = scope,
        recentTagBadges = null,
        aiChatRepository = repository,
        autoSyncEventRepository = FakeAutoSyncEventRepository(),
        appVersion = testAppVersion,
        versionCode = testVersionCode,
        textProvider = testAiTextProvider(),
        hasConsent = { repository.consent.value },
        currentCloudState = { CloudAccountState.GUEST },
        currentServerConfiguration = { makeOfficialCloudServiceConfiguration() },
        currentSyncStatus = { SyncStatus.Idle },
        currentUiLocaleTag = { testUiLocaleTag },
        observability = observability,
        analytics = NoOpAnalytics
    )
}

private object TestAppObservability : AppObservability {
    override fun setCloudIdentity(identity: CloudObservationIdentity) {
    }

    override fun clearCloudIdentity() {
    }

    override fun addBreadcrumb(event: AndroidBreadcrumbEvent) {
    }

    override fun captureWarning(event: AndroidWarningIssueEvent) {
    }

    override fun captureException(event: AndroidExceptionIssueEvent) {
    }
}

internal class RecordingAppObservability : AppObservability {
    val exceptionEvents: MutableList<AndroidExceptionIssueEvent> = mutableListOf()
    val warningEvents: MutableList<AndroidWarningIssueEvent> = mutableListOf()

    override fun setCloudIdentity(identity: CloudObservationIdentity) {
    }

    override fun clearCloudIdentity() {
    }

    override fun addBreadcrumb(event: AndroidBreadcrumbEvent) {
    }

    override fun captureWarning(event: AndroidWarningIssueEvent) {
        warningEvents += event
    }

    override fun captureException(event: AndroidExceptionIssueEvent) {
        exceptionEvents += event
    }
}

internal fun makeAccessContext(workspaceId: String): AiAccessContext {
    return AiAccessContext(
        workspaceId = workspaceId,
        cloudState = CloudAccountState.GUEST,
        linkedUserId = null,
        activeWorkspaceId = null
    )
}

internal fun makeMetadata(runId: String, cursor: String): AiChatLiveEventMetadata {
    return makeMetadataForSession(
        sessionId = "session-1",
        runId = runId,
        cursor = cursor
    )
}

internal fun makeMetadataForSession(
    sessionId: String,
    runId: String,
    cursor: String
): AiChatLiveEventMetadata {
    return AiChatLiveEventMetadata(
        sessionId = sessionId,
        conversationScopeId = sessionId,
        runId = runId,
        cursor = cursor,
        sequenceNumber = 1,
        streamEpoch = runId
    )
}

internal fun makeActiveRun(runId: String, cursor: String): AiChatActiveRun {
    return AiChatActiveRun(
        runId = runId,
        status = "running",
        live = AiChatActiveRunLive(
            cursor = cursor,
            stream = AiChatLiveStreamEnvelope(
                url = "https://example.com/live",
                authorization = "Live token",
                expiresAt = 123L
            )
        ),
        lastHeartbeatAtMillis = 456L
    )
}

internal fun makeBootstrapResponse(
    sessionId: String,
    activeRun: AiChatActiveRun?
): AiChatBootstrapResponse {
    return AiChatBootstrapResponse(
        sessionId = sessionId,
        conversationScopeId = sessionId,
        conversation = AiChatConversation(
            messages = emptyList(),
            updatedAtMillis = 100L,
            mainContentInvalidationVersion = 0L,
            hasOlder = false,
            oldestCursor = null
        ),
        composerSuggestions = emptyList(),
        chatConfig = defaultAiChatServerConfig,
        activeRun = activeRun,
        customInstructions = null
    )
}

internal fun makeAcceptedStartRunResponse(
    sessionId: String,
    activeRun: AiChatActiveRun?,
    messages: List<AiChatMessage>,
    composerSuggestions: List<AiChatComposerSuggestion>
): AiChatStartRunResponse {
    return AiChatAcceptedConversationEnvelope(
        accepted = true,
        sessionId = sessionId,
        conversationScopeId = sessionId,
        conversation = AiChatConversation(
            messages = messages,
            updatedAtMillis = 100L,
            mainContentInvalidationVersion = 0L,
            hasOlder = false,
            oldestCursor = null
        ),
        composerSuggestions = composerSuggestions,
        chatConfig = defaultAiChatServerConfig,
        activeRun = activeRun,
        deduplicated = false,
        acceptedRunId = null,
        customInstructions = null
    )
}

internal fun makeSessionSnapshot(
    sessionId: String,
    composerSuggestions: List<AiChatComposerSuggestion>
): AiChatSessionSnapshot {
    return com.flashcardsopensourceapp.data.local.model.ai.AiChatConversationEnvelope(
        sessionId = sessionId,
        conversationScopeId = sessionId,
        conversation = AiChatConversation(
            messages = emptyList(),
            updatedAtMillis = 100L,
            mainContentInvalidationVersion = 0L,
            hasOlder = false,
            oldestCursor = null
        ),
        composerSuggestions = composerSuggestions,
        chatConfig = defaultAiChatServerConfig,
        activeRun = null,
        customInstructions = null
    )
}

internal class FakeAiChatRepository : AiChatRepository {
    val consent: MutableStateFlow<Boolean> = MutableStateFlow(value = true)
    val composerSuggestionsEnabled: MutableStateFlow<Boolean> = MutableStateFlow(value = true)
    val ownOpenAiKeySettings: MutableStateFlow<OwnOpenAiKeySettings> = MutableStateFlow(
        value = OwnOpenAiKeySettings(
            isEnabled = false,
            apiKey = "",
            storageStatus = OwnOpenAiKeyStorageStatus.LOADED
        )
    )
    var aiUsageStatus: AiUsageStatus = AiUsageStatus(
        monthEndsAtMillis = 0L,
        remainingMessages = null,
        ownKeyMessages = 0,
        premiumAiMonthlyMessages = 1000
    )
    val bootstrapResponses: ArrayDeque<AiChatBootstrapResponse> = ArrayDeque()
    val loadBootstrapGates: ArrayDeque<CompletableDeferred<Unit>> = ArrayDeque()
    val loadBootstrapNonCancellableGates: ArrayDeque<CompletableDeferred<Unit>> = ArrayDeque()
    val liveFlows: MutableMap<String, Flow<AiChatLiveEvent>> = mutableMapOf()
    val attachRunIds: MutableList<String> = mutableListOf()
    val attachedCursors: MutableList<String?> = mutableListOf()
    val remoteCallEvents: MutableList<String> = mutableListOf()
    val loadBootstrapSessionIds: MutableList<String?> = mutableListOf()
    val createNewSessionRequests: MutableList<String> = mutableListOf()
    val createNewSessionUiLocales: MutableList<String?> = mutableListOf()
    val prepareSessionRequests: MutableList<String?> = mutableListOf()
    val prepareSessionGates: ArrayDeque<CompletableDeferred<Unit>> = ArrayDeque()
    val prepareSessionErrors: ArrayDeque<Exception> = ArrayDeque()
    val createNewSessionGates: ArrayDeque<CompletableDeferred<Unit>> = ArrayDeque()
    val createNewSessionErrors: ArrayDeque<Exception> = ArrayDeque()
    val loadBootstrapErrors: ArrayDeque<Exception> = ArrayDeque()
    val loadDraftStateErrors: ArrayDeque<Exception> = ArrayDeque()
    val savePersistedStateErrors: ArrayDeque<Exception> = ArrayDeque()
    val transcribeAudioGates: ArrayDeque<CompletableDeferred<Unit>> = ArrayDeque()
    val createNewSessionResponses: ArrayDeque<AiChatSessionSnapshot> = ArrayDeque()
    val savePersistedStateGates: ArrayDeque<CompletableDeferred<Unit>> = ArrayDeque()
    val persistedStates: MutableMap<String?, AiChatPersistedState> = mutableMapOf()
    val draftStates: MutableMap<Pair<String?, String?>, AiChatDraftState> = mutableMapOf()
    val startRunGates: ArrayDeque<CompletableDeferred<Unit>> = ArrayDeque()
    val ensureSessionRequests: MutableList<String> = mutableListOf()
    val transcribeAudioWorkspaceIds: MutableList<String?> = mutableListOf()
    val transcribeAudioSessionIds: MutableList<String> = mutableListOf()
    val stopRunWorkspaceIds: MutableList<String?> = mutableListOf()
    val stopRunSessionIds: MutableList<String> = mutableListOf()
    val stopRunIds: MutableList<String?> = mutableListOf()
    var nextEnsureSessionId: String = "ensured-session-1"
    var transcribeAudioResponse: AiChatTranscriptionResult = AiChatTranscriptionResult(
        text = "transcribed speech",
        sessionId = nextEnsureSessionId
    )
    var transcribeAudioError: Exception? = null
    var ensureReadyForSendError: Exception? = null
    var startRunError: Exception? = null
    var ensureReadyForSendCalls: Int = 0
    var loadBootstrapCalls: Int = 0
    var startRunCalls: Int = 0
    var lastStartRunState: AiChatPersistedState? = null
    var lastStartRunUiLocale: String? = null
    var stopRunResponse: AiChatStopRunResponse? = null
    var startRunResponse: AiChatStartRunResponse = AiChatAcceptedConversationEnvelope(
        accepted = true,
        sessionId = "session-1",
        conversationScopeId = "session-1",
        conversation = AiChatConversation(
            messages = emptyList(),
            updatedAtMillis = 100L,
            mainContentInvalidationVersion = 0L,
            hasOlder = false,
            oldestCursor = null
        ),
        composerSuggestions = emptyList(),
        chatConfig = defaultAiChatServerConfig,
        activeRun = null,
        deduplicated = false,
        acceptedRunId = null,
        customInstructions = null
    )

    override suspend fun awaitPendingGuestUpgradeClear() = Unit

    override fun observeConsent(): Flow<Boolean> {
        return consent
    }

    override fun hasConsent(): Boolean {
        return consent.value
    }

    override fun updateConsent(hasConsent: Boolean) {
        consent.value = hasConsent
    }

    override fun observeComposerSuggestionsEnabled(): Flow<Boolean> {
        return composerSuggestionsEnabled
    }

    override fun areComposerSuggestionsEnabled(): Boolean {
        return composerSuggestionsEnabled.value
    }

    override fun updateComposerSuggestionsEnabled(isEnabled: Boolean) {
        composerSuggestionsEnabled.value = isEnabled
    }

    override fun observeOwnOpenAiKeySettings(): Flow<OwnOpenAiKeySettings> {
        return ownOpenAiKeySettings
    }

    override fun currentOwnOpenAiKeySettings(): OwnOpenAiKeySettings {
        return ownOpenAiKeySettings.value
    }

    override fun isOwnOpenAiKeyActive(): Boolean {
        return ownOpenAiKeySettings.value.isEnabled && ownOpenAiKeySettings.value.apiKey.isNotEmpty()
    }

    override fun updateOwnOpenAiKeyEnabled(isEnabled: Boolean) {
        ownOpenAiKeySettings.value = ownOpenAiKeySettings.value.copy(isEnabled = isEnabled)
    }

    override fun updateOwnOpenAiKey(apiKey: String, storageGeneration: Long) {
        val settings = ownOpenAiKeySettings.value
        if (settings.storageGeneration == storageGeneration) {
            ownOpenAiKeySettings.value = settings.copy(apiKey = apiKey)
        }
    }

    override suspend fun loadAiUsage(workspaceId: String?): AiUsageStatus {
        return aiUsageStatus
    }

    override fun makeExplicitSessionId(): String {
        return nextEnsureSessionId
    }

    override suspend fun prepareSessionForAi(workspaceId: String?): AiChatPreparedRemoteSession {
        prepareSessionRequests += workspaceId
        if (prepareSessionGates.isNotEmpty()) {
            prepareSessionGates.removeFirst().await()
        }
        if (prepareSessionErrors.isNotEmpty()) {
            throw prepareSessionErrors.removeFirst()
        }
        return AiChatPreparedRemoteSession(
            workspaceId = workspaceId ?: "",
            apiBaseUrl = "https://api.example.test",
            authorizationHeader = "Guest test-token",
            instructionsScope = AiChatCustomInstructionsScope(
                workspaceId = workspaceId ?: "",
                scopeId = "guest::test-user::${workspaceId.orEmpty()}",
                userId = "test-user",
                cloudState = CloudAccountState.GUEST,
                configuration = makeOfficialCloudServiceConfiguration()
            )
        )
    }

    override suspend fun ensureReadyForSend(workspaceId: String?) {
        ensureReadyForSendCalls += 1
        val error: Exception? = ensureReadyForSendError
        if (error != null) {
            throw error
        }
    }

    override suspend fun loadPersistedState(workspaceId: String?): AiChatPersistedState {
        return persistedStates[workspaceId] ?: makeDefaultAiChatPersistedState()
    }

    override suspend fun savePersistedState(
        workspaceId: String?,
        state: AiChatPersistedState,
        importRequest: AiChatImportRequest?
    ) {
        val sessionId = state.chatSessionId
        if (draftStates[workspaceId to sessionId]?.importRequest?.clientRequestId != importRequest?.clientRequestId) {
            return
        }
        if (importRequest != null && (sessionId != importRequest.sessionId || persistedStates[workspaceId]?.chatSessionId != sessionId)) {
            return
        }
        recordPersistedState(workspaceId = workspaceId, state = state)
    }

    private suspend fun recordPersistedState(workspaceId: String?, state: AiChatPersistedState) {
        if (savePersistedStateGates.isNotEmpty()) {
            savePersistedStateGates.removeFirst().await()
        }
        if (savePersistedStateErrors.isNotEmpty()) {
            throw savePersistedStateErrors.removeFirst()
        }
        persistedStates[workspaceId] = state
    }

    override suspend fun refreshDefaultChatCache(
        workspaceId: String?,
        state: AiChatPersistedState,
        importRequest: AiChatImportRequest?
    ) {
        if (persistedStates[workspaceId]?.chatSessionId == state.chatSessionId) {
            savePersistedState(workspaceId = workspaceId, state = state, importRequest = importRequest)
        }
    }

    override suspend fun moveDraft(
        workspaceId: String,
        sourceSessionId: String,
        sourceDraft: AiChatDraftState,
        targetState: AiChatPersistedState,
        targetDraft: AiChatDraftState
    ) {
        check(draftStates[workspaceId to sourceSessionId]?.importRequest == sourceDraft.importRequest)
        check(!draftStates.containsKey(workspaceId to targetState.chatSessionId))
        draftStates.remove(workspaceId to sourceSessionId)
        draftStates[workspaceId to targetState.chatSessionId] = targetDraft
        persistedStates[workspaceId] = targetState
    }

    override suspend fun listDraftSessions(workspaceId: String): Map<String, String?> =
        draftStates.entries.mapNotNull { (key, draft) ->
            key.second?.takeIf { key.first == workspaceId }?.let { it to draft.draftMessage }
        }.toMap()

    override suspend fun loadOlderMessages(
        workspaceId: String,
        sessionId: String,
        beforeCursor: String,
        limit: Int
    ): AiChatOlderMessagesResponse = error("No older page configured for chat $sessionId.")

    override suspend fun clearPersistedState(workspaceId: String?) {
        persistedStates[workspaceId] = makeDefaultAiChatPersistedState()
    }

    override suspend fun loadDraftState(workspaceId: String?, sessionId: String?): AiChatDraftState {
        if (loadDraftStateErrors.isNotEmpty()) {
            throw loadDraftStateErrors.removeFirst()
        }
        return draftStates[workspaceId to sessionId] ?: AiChatDraftState(
            draftMessage = "",
            pendingAttachments = emptyList()
        )
    }

    override suspend fun saveDraftState(
        workspaceId: String?,
        sessionId: String?,
        state: AiChatDraftState
    ): Boolean {
        val key: Pair<String?, String?> = workspaceId to sessionId
        if (draftStates[key]?.importRequest?.clientRequestId != state.importRequest?.clientRequestId) {
            return false
        }
        if (state.draftMessage.isBlank() && state.pendingAttachments.isEmpty() && state.importRequest == null) {
            draftStates.remove(key)
        } else {
            draftStates[key] = state
        }
        return true
    }

    override suspend fun clearDraftState(workspaceId: String?, sessionId: String?) {
        val key = workspaceId to sessionId
        if (draftStates[key]?.importRequest == null) {
            draftStates.remove(key)
        }
    }

    override suspend fun saveImportState(state: AiChatPersistedState, draftState: AiChatDraftState) {
        val request = requireNotNull(draftState.importRequest)
        val key = request.target.workspaceId to request.sessionId
        if (draftStates[key]?.importRequest == null || persistedStates[key.first]?.chatSessionId == request.sessionId) {
            recordPersistedState(workspaceId = key.first, state = state)
        }
        draftStates[key] = draftState
    }

    override suspend fun finishImport(request: AiChatImportRequest, state: AiChatPersistedState?): Boolean {
        val workspaceId = request.target.workspaceId
        val key = workspaceId to request.sessionId
        if (draftStates[key]?.importRequest?.clientRequestId != request.clientRequestId) {
            return false
        }
        if (state != null && persistedStates[workspaceId]?.chatSessionId == request.sessionId) {
            recordPersistedState(workspaceId = workspaceId, state = state)
        }
        draftStates.remove(key)
        return true
    }

    override suspend fun ensureSessionId(
        workspaceId: String?,
        persistedState: AiChatPersistedState,
        provisionalSessionId: String?,
        uiLocale: String?
    ): AiChatSessionProvisioningResult {
        val normalizedSessionId = persistedState.chatSessionId.trim()
        ensureSessionRequests += normalizedSessionId
        if (normalizedSessionId.isNotEmpty()) {
            return AiChatSessionProvisioningResult(
                sessionId = normalizedSessionId,
                snapshot = null
            )
        }

        val sessionId = provisionalSessionId ?: nextEnsureSessionId
        val snapshot = createNewSession(
            workspaceId = workspaceId,
            sessionId = sessionId,
            uiLocale = uiLocale
        )
        return AiChatSessionProvisioningResult(
            sessionId = sessionId,
            snapshot = snapshot
        )
    }

    override suspend fun loadBootstrap(
        workspaceId: String?,
        sessionId: String,
        limit: Int,
        resumeDiagnostics: AiChatResumeDiagnostics?
    ): AiChatBootstrapResponse {
        return recordLoadBootstrap(sessionId = sessionId)
    }

    private suspend fun recordLoadBootstrap(sessionId: String?): AiChatBootstrapResponse {
        loadBootstrapCalls += 1
        loadBootstrapSessionIds += sessionId
        remoteCallEvents += "loadBootstrap:$sessionId"
        if (loadBootstrapGates.isNotEmpty()) {
            loadBootstrapGates.removeFirst().await()
        }
        if (loadBootstrapNonCancellableGates.isNotEmpty()) {
            withContext(NonCancellable) {
                loadBootstrapNonCancellableGates.removeFirst().await()
            }
        }
        if (loadBootstrapErrors.isNotEmpty()) {
            throw loadBootstrapErrors.removeFirst()
        }
        return bootstrapResponses.removeFirst()
    }

    override suspend fun loadBootstrapFromPreparedSession(
        preparedSession: AiChatPreparedRemoteSession,
        sessionId: String?,
        limit: Int,
        resumeDiagnostics: AiChatResumeDiagnostics?
    ): AiChatBootstrapResponse {
        return recordLoadBootstrap(sessionId = sessionId)
    }

    override suspend fun loadCurrentBootstrap(workspaceId: String?, limit: Int): AiChatBootstrapResponse {
        remoteCallEvents += "loadCurrentBootstrap"
        return bootstrapResponses.removeFirst()
    }

    override suspend fun createNewSession(
        workspaceId: String?,
        sessionId: String,
        uiLocale: String?
    ): AiChatSessionSnapshot {
        val preparedSession = prepareSessionForAi(workspaceId = workspaceId)
        return createNewSessionFromPreparedSession(
            preparedSession = preparedSession,
            sessionId = sessionId,
            uiLocale = uiLocale
        )
    }

    override suspend fun createNewSessionFromPreparedSession(
        preparedSession: AiChatPreparedRemoteSession,
        sessionId: String,
        uiLocale: String?
    ): AiChatSessionSnapshot {
        createNewSessionRequests += sessionId
        createNewSessionUiLocales += uiLocale
        remoteCallEvents += "createNewSession:$sessionId"
        if (createNewSessionGates.isNotEmpty()) {
            createNewSessionGates.removeFirst().await()
        }
        if (createNewSessionErrors.isNotEmpty()) {
            throw createNewSessionErrors.removeFirst()
        }
        if (createNewSessionResponses.isNotEmpty()) {
            return createNewSessionResponses.removeFirst()
        }
        return com.flashcardsopensourceapp.data.local.model.ai.AiChatConversationEnvelope(
            sessionId = sessionId,
            conversationScopeId = sessionId,
            conversation = AiChatConversation(
                messages = emptyList(),
                updatedAtMillis = 100L,
                mainContentInvalidationVersion = 0L,
                hasOlder = false,
                oldestCursor = null
            ),
            composerSuggestions = emptyList(),
            chatConfig = defaultAiChatServerConfig,
            activeRun = null,
            customInstructions = null
        )
    }

    override suspend fun transcribeAudio(
        workspaceId: String?,
        sessionId: String,
        fileName: String,
        mediaType: String,
        audioBytes: ByteArray
    ): AiChatTranscriptionResult {
        transcribeAudioWorkspaceIds += workspaceId
        transcribeAudioSessionIds += sessionId
        if (transcribeAudioGates.isNotEmpty()) {
            transcribeAudioGates.removeFirst().await()
        }
        val error = transcribeAudioError
        if (error != null) {
            throw error
        }
        return transcribeAudioResponse
    }

    override suspend fun prepareImportSession(request: AiChatImportRequest): AiChatPreparedImport {
        return AiChatPreparedImport(
            request = request,
            remoteSession = prepareSessionForAi(workspaceId = request.target.workspaceId)
        )
    }

    override suspend fun warmUpLinkedSession() {}

    override suspend fun startRun(
        workspaceId: String?,
        state: AiChatPersistedState,
        draftMessage: String,
        pendingAttachments: List<AiChatAttachment>,
        uiLocale: String?,
        preparedImport: AiChatPreparedImport?,
        allowNonCurrentSession: Boolean
    ): AiChatStartRunResponse {
        startRunCalls += 1
        remoteCallEvents += "startRun:${state.chatSessionId}"
        lastStartRunState = state
        lastStartRunUiLocale = uiLocale
        if (startRunGates.isNotEmpty()) {
            startRunGates.removeFirst().await()
        }
        val error: Exception? = startRunError
        if (error != null) {
            throw error
        }
        return startRunResponse
    }

    override fun attachLiveRun(
        workspaceId: String?,
        sessionId: String,
        runId: String,
        liveStream: AiChatLiveStreamEnvelope,
        afterCursor: String?,
        resumeDiagnostics: AiChatResumeDiagnostics?
    ): Flow<AiChatLiveEvent> {
        attachRunIds += runId
        attachedCursors += afterCursor
        return liveFlows[runId] ?: emptyFlow()
    }

    override suspend fun stopRun(workspaceId: String?, sessionId: String, runId: String?): AiChatStopRunResponse {
        stopRunWorkspaceIds += workspaceId
        stopRunSessionIds += sessionId
        stopRunIds += runId
        val configuredResponse: AiChatStopRunResponse? = stopRunResponse
        if (configuredResponse != null) {
            return configuredResponse
        }
        return AiChatStopRunResponse(
            sessionId = sessionId,
            stopped = true,
            stillRunning = false
        )
    }

    override suspend fun listChatSessions(
        workspaceId: String,
        cursor: String?,
        searchText: String?
    ): AiChatSessionHistoryPage {
        throw UnsupportedOperationException("Chat history is not used by the AI chat runtime tests.")
    }

    override suspend fun renameChatSession(
        workspaceId: String,
        sessionId: String,
        title: String
    ): AiChatSessionHistorySummary {
        throw UnsupportedOperationException("Chat history is not used by the AI chat runtime tests.")
    }

    override suspend fun archiveChatSession(workspaceId: String, sessionId: String) {
        throw UnsupportedOperationException("Chat history is not used by the AI chat runtime tests.")
    }

    override fun observeCustomInstructions(workspaceId: String): Flow<String?> {
        return flowOf(value = null)
    }

    override fun observeCustomInstructionsScope(): Flow<AiChatCustomInstructionsScope?> {
        return flowOf(value = null)
    }

    override suspend fun loadCustomInstructions(scope: AiChatCustomInstructionsScope): AiChatCustomInstructions {
        throw UnsupportedOperationException("Custom instructions are not used by the AI chat runtime tests.")
    }

    override suspend fun saveCustomInstructions(
        scope: AiChatCustomInstructionsScope,
        customInstructions: String
    ): AiChatCustomInstructions {
        throw UnsupportedOperationException("Custom instructions are not used by the AI chat runtime tests.")
    }

    fun setPersistedState(
        workspaceId: String?,
        state: AiChatPersistedState
    ) {
        persistedStates[workspaceId] = state
    }
}

internal class FakeAutoSyncEventRepository : AutoSyncEventRepository {
    val requests: MutableList<AutoSyncRequest> = mutableListOf()
    val runAutoSyncErrors: ArrayDeque<Exception> = ArrayDeque()
    val runAutoSyncGates: ArrayDeque<CompletableDeferred<Unit>> = ArrayDeque()

    override fun observeAutoSyncEvents(): Flow<AutoSyncEvent> {
        return emptyFlow()
    }

    override suspend fun runAutoSync(request: AutoSyncRequest) {
        requests += request
        if (runAutoSyncGates.isNotEmpty()) {
            runAutoSyncGates.removeFirst().await()
        }
        if (runAutoSyncErrors.isNotEmpty()) {
            throw runAutoSyncErrors.removeFirst()
        }
    }
}
