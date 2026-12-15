package com.flashcardsopensourceapp.data.local.repository.ai

import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsChatFileUploadOutcome
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.data.local.ai.store.AiChatHistoryStore
import com.flashcardsopensourceapp.data.local.ai.diagnostics.AiChatDiagnosticsLogger
import com.flashcardsopensourceapp.data.local.ai.store.AiChatPreferencesStore
import com.flashcardsopensourceapp.data.local.ai.store.OwnOpenAiKeyStore
import com.flashcardsopensourceapp.data.local.ai.remote.AiChatAttachmentFileMissingException
import com.flashcardsopensourceapp.data.local.ai.remote.AiChatAttachmentUploadException
import com.flashcardsopensourceapp.data.local.ai.remote.AiChatRemoteException
import com.flashcardsopensourceapp.data.local.ai.remote.AiChatUnavailableSessionException
import com.flashcardsopensourceapp.data.local.ai.remote.isAiChatSessionUnavailableRemoteError
import com.flashcardsopensourceapp.data.local.ai.remote.AiChatRemoteService
import com.flashcardsopensourceapp.data.local.ai.store.makeAiChatHistoryScopedWorkspaceId
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.model.ai.AiChatImportRequest
import com.flashcardsopensourceapp.data.local.model.ai.AiImportTarget
import com.flashcardsopensourceapp.data.local.model.ai.AiImportTargetChangedException
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment
import com.flashcardsopensourceapp.data.local.model.ai.AiChatBootstrapResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiChatCustomInstructions
import com.flashcardsopensourceapp.data.local.model.ai.AiChatCustomInstructionsScope
import com.flashcardsopensourceapp.data.local.model.ai.AiChatDraftState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatGuestSignInPendingException
import com.flashcardsopensourceapp.data.local.model.ai.AiChatOlderMessagesResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiChatPersistedState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatLiveEvent
import com.flashcardsopensourceapp.data.local.model.ai.AiChatLiveStreamEnvelope
import com.flashcardsopensourceapp.data.local.model.ai.AiChatNewSessionRequest
import com.flashcardsopensourceapp.data.local.model.ai.AiChatResumeDiagnostics
import com.flashcardsopensourceapp.data.local.model.ai.AiChatSessionHistoryPage
import com.flashcardsopensourceapp.data.local.model.ai.AiChatSessionHistorySummary
import com.flashcardsopensourceapp.data.local.model.ai.AiChatSessionProvisioningResult
import com.flashcardsopensourceapp.data.local.model.ai.AiChatSessionSnapshot
import com.flashcardsopensourceapp.data.local.model.ai.AiChatStopRunRequest
import com.flashcardsopensourceapp.data.local.model.ai.AiChatStopRunResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiChatStartRunRequest
import com.flashcardsopensourceapp.data.local.model.ai.AiChatStartRunResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiChatTranscriptionResult
import com.flashcardsopensourceapp.data.local.model.ai.AiUsageStatus
import com.flashcardsopensourceapp.data.local.model.ai.OwnOpenAiKeySettings
import com.flashcardsopensourceapp.data.local.model.ai.aiChatSessionsPageLimit
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudSignInReauthenticationRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.StoredCloudCredentials
import com.flashcardsopensourceapp.data.local.model.cloud.isSameCloudService
import com.flashcardsopensourceapp.data.local.model.sync.preservingLocalAccountIdentity
import com.flashcardsopensourceapp.data.local.model.ai.buildAiChatRequestContent
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.network.SignedPutUploader
import com.flashcardsopensourceapp.data.local.repository.AiChatPreparedImport
import com.flashcardsopensourceapp.data.local.repository.AiChatPreparedRemoteSession
import com.flashcardsopensourceapp.data.local.repository.AiChatRepository
import com.flashcardsopensourceapp.data.local.repository.SyncRepository
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.CloudGuestSessionCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.GuestCloudSessionRestoreResult
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudOperationCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.refreshExpiredStoredCloudCredentials
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.withContext
import okhttp3.RequestBody.Companion.asRequestBody
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.net.SocketTimeoutException
import java.util.TimeZone
import java.util.UUID

private const val aiChatStartRunMaximumAttemptCount: Int = 2
private const val aiChatGatewayTimeoutStatusCode: Int = 504

internal data class AuthorizedAiChatSession(
    val apiBaseUrl: String,
    val authorizationHeader: String
)

class LocalAiChatRepository(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val cloudRemoteService: CloudRemoteGateway,
    private val cloudGuestSessionCoordinator: CloudGuestSessionCoordinator,
    private val operationCoordinator: CloudOperationCoordinator,
    private val syncRepository: SyncRepository,
    private val aiChatRemoteService: AiChatRemoteService,
    private val signedPutUploader: SignedPutUploader,
    private val historyStore: AiChatHistoryStore,
    private val aiChatPreferencesStore: AiChatPreferencesStore,
    private val ownOpenAiKeyStore: OwnOpenAiKeyStore,
    private val analytics: Analytics
) : AiChatRepository {
    private val customInstructions = AiChatCustomInstructionsCoordinator(
        workspaceDao = database.workspaceDao(),
        preferencesStore = preferencesStore,
        cloudRemoteService = cloudRemoteService,
        cloudGuestSessionCoordinator = cloudGuestSessionCoordinator,
        operationCoordinator = operationCoordinator,
        aiChatRemoteService = aiChatRemoteService,
        loadLinkedSession = ::loadLinkedAiChatSession
    )

    override suspend fun awaitPendingGuestUpgradeClear() {
        preferencesStore.observeGuestUpgradeChanges().first {
            !preferencesStore.hasPendingGuestUpgrade() || customInstructions.currentScopeOrNull() != null
        }
    }

    override fun observeConsent(): Flow<Boolean> {
        return aiChatPreferencesStore.observeConsent()
    }

    override fun hasConsent(): Boolean {
        return aiChatPreferencesStore.hasConsent()
    }

    override fun updateConsent(hasConsent: Boolean) {
        aiChatPreferencesStore.updateConsent(hasConsent = hasConsent)
    }

    override fun observeComposerSuggestionsEnabled(): Flow<Boolean> {
        return aiChatPreferencesStore.observeComposerSuggestionsEnabled()
    }

    override fun areComposerSuggestionsEnabled(): Boolean {
        return aiChatPreferencesStore.areComposerSuggestionsEnabled()
    }

    override fun updateComposerSuggestionsEnabled(isEnabled: Boolean) {
        aiChatPreferencesStore.updateComposerSuggestionsEnabled(isEnabled = isEnabled)
    }

    override fun observeOwnOpenAiKeySettings(): Flow<OwnOpenAiKeySettings> {
        return ownOpenAiKeyStore.observeSettings()
    }

    override fun currentOwnOpenAiKeySettings(): OwnOpenAiKeySettings {
        return ownOpenAiKeyStore.observeSettings().value
    }

    override fun isOwnOpenAiKeyActive(): Boolean {
        return ownOpenAiKeyStore.isActive()
    }

    override fun updateOwnOpenAiKeyEnabled(isEnabled: Boolean) {
        ownOpenAiKeyStore.updateEnabled(isEnabled = isEnabled)
    }

    override fun updateOwnOpenAiKey(apiKey: String, storageGeneration: Long) {
        ownOpenAiKeyStore.updateApiKey(apiKey = apiKey, storageGeneration = storageGeneration)
    }

    override suspend fun loadAiUsage(workspaceId: String?): AiUsageStatus {
        val session = authorizedSession(workspaceId = workspaceId)
        return aiChatRemoteService.loadAiUsage(
            apiBaseUrl = session.apiBaseUrl,
            authorizationHeader = session.authorizationHeader
        )
    }

    override fun makeExplicitSessionId(): String {
        return UUID.randomUUID().toString().lowercase()
    }

    override suspend fun prepareSessionForAi(workspaceId: String?): AiChatPreparedRemoteSession =
        operationCoordinator.runExclusive {
            val requestedWorkspaceId = requireRemoteWorkspaceId(workspaceId = workspaceId)
            val previousScope = customInstructions.captureScopeForWorkspace(workspaceId = requestedWorkspaceId)
            val session = authorizedSession(workspaceId = requestedWorkspaceId)
            val scope = customInstructions.confirmPreparedScope(previousScope = previousScope, session = session)
            AiChatPreparedRemoteSession(
                workspaceId = scope.workspaceId,
                apiBaseUrl = session.apiBaseUrl,
                authorizationHeader = session.authorizationHeader,
                instructionsScope = scope
            )
        }

    override suspend fun prepareImportSession(request: AiChatImportRequest): AiChatPreparedImport {
        val target = request.target
        val session = authorizedSession(workspaceId = target.workspaceId, importTarget = target)
        verifyImportAuthorization(target = target, session = session)
        return operationCoordinator.runExclusive {
            requireCurrentImportTarget(target = target)
            val scope = customInstructions.currentScopeOrNull() ?: throw AiImportTargetChangedException()
            AiChatPreparedImport(
                request = request,
                remoteSession = AiChatPreparedRemoteSession(
                    workspaceId = target.workspaceId,
                    apiBaseUrl = session.apiBaseUrl,
                    authorizationHeader = session.authorizationHeader,
                    instructionsScope = scope
                )
            )
        }
    }

    override suspend fun ensureReadyForSend(workspaceId: String?) {
        syncRepository.syncNow()
        require(database.outboxDao().countSharedOutboxEntries(workspaceId) == 0) {
            "AI chat could not start because local changes are still waiting to sync. Try again after sync finishes."
        }
    }

    override suspend fun loadPersistedState(workspaceId: String?): AiChatPersistedState {
        return historyStore.loadState(workspaceId = historyScopeId(workspaceId = workspaceId))
    }

    override suspend fun savePersistedState(
        workspaceId: String?,
        state: AiChatPersistedState,
        importRequest: AiChatImportRequest?
    ) {
        historyStore.saveState(
            workspaceId = historyScopeId(workspaceId = workspaceId, importTarget = importRequest?.target),
            state = state,
            importRequest = importRequest
        )
    }

    override suspend fun refreshDefaultChatCache(
        workspaceId: String?,
        state: AiChatPersistedState,
        importRequest: AiChatImportRequest?
    ) {
        historyStore.refreshDefaultChatCache(
            workspaceId = historyScopeId(workspaceId = workspaceId, importTarget = importRequest?.target),
            state = state,
            importRequest = importRequest
        )
    }

    override suspend fun moveDraft(
        workspaceId: String,
        sourceSessionId: String,
        sourceDraft: AiChatDraftState,
        targetState: AiChatPersistedState,
        targetDraft: AiChatDraftState
    ) {
        historyStore.moveDraft(
            workspaceId = historyScopeId(workspaceId = workspaceId),
            sourceSessionId = sourceSessionId,
            sourceDraft = sourceDraft,
            targetState = targetState,
            targetDraft = targetDraft
        )
    }

    override suspend fun listDraftSessions(workspaceId: String): Map<String, String?> {
        return historyStore.listDraftSessions(workspaceId = historyScopeId(workspaceId = workspaceId))
    }

    override suspend fun clearPersistedState(workspaceId: String?) {
        historyStore.clearState(workspaceId = historyScopeId(workspaceId = workspaceId))
    }

    override suspend fun loadDraftState(workspaceId: String?, sessionId: String?): AiChatDraftState {
        return historyStore.loadDraftState(
            workspaceId = historyScopeId(workspaceId = workspaceId),
            sessionId = sessionId
        )
    }

    override suspend fun saveDraftState(
        workspaceId: String?,
        sessionId: String?,
        state: AiChatDraftState
    ): Boolean {
        return historyStore.saveDraftState(
            workspaceId = historyScopeId(workspaceId = workspaceId, importTarget = state.importRequest?.target),
            sessionId = sessionId,
            state = state
        )
    }

    override suspend fun clearDraftState(workspaceId: String?, sessionId: String?) {
        historyStore.clearDraftState(
            workspaceId = historyScopeId(workspaceId = workspaceId),
            sessionId = sessionId
        )
    }

    override suspend fun saveImportState(state: AiChatPersistedState, draftState: AiChatDraftState) {
        val target = requireNotNull(draftState.importRequest).target
        historyStore.saveImportState(
            workspaceId = historyScopeId(workspaceId = target.workspaceId, importTarget = target),
            state = state,
            draftState = draftState
        )
    }

    override suspend fun finishImport(request: AiChatImportRequest, state: AiChatPersistedState?): Boolean {
        val target = request.target
        return historyStore.finishImport(
            workspaceId = historyScopeId(workspaceId = target.workspaceId, importTarget = target),
            request = request,
            state = state
        )
    }

    override suspend fun ensureSessionId(
        workspaceId: String?,
        persistedState: AiChatPersistedState,
        provisionalSessionId: String?,
        uiLocale: String?
    ): AiChatSessionProvisioningResult {
        val normalizedSessionId = resolveAiChatSessionIdOrNull(
            persistedState = persistedState
        )
        if (normalizedSessionId != null) {
            return AiChatSessionProvisioningResult(
                sessionId = normalizedSessionId,
                snapshot = null
            )
        }

        val explicitSessionId = provisionalSessionId ?: makeExplicitSessionId()
        val snapshot = createNewSession(
            workspaceId = workspaceId,
            sessionId = explicitSessionId,
            uiLocale = uiLocale
        )
        require(snapshot.sessionId == explicitSessionId) {
            "AI chat session provisioning returned mismatched sessionId. requestedSessionId=$explicitSessionId responseSessionId=${snapshot.sessionId}"
        }
        return AiChatSessionProvisioningResult(
            sessionId = explicitSessionId,
            snapshot = snapshot
        )
    }

    override suspend fun loadBootstrap(
        workspaceId: String?,
        sessionId: String,
        limit: Int,
        resumeDiagnostics: AiChatResumeDiagnostics?
    ): AiChatBootstrapResponse {
        val preparedSession = prepareSessionForAi(workspaceId = workspaceId)
        return loadBootstrapFromPreparedSession(
            preparedSession = preparedSession,
            sessionId = sessionId,
            limit = limit,
            resumeDiagnostics = resumeDiagnostics
        )
    }

    override suspend fun loadBootstrapFromPreparedSession(
        preparedSession: AiChatPreparedRemoteSession,
        sessionId: String?,
        limit: Int,
        resumeDiagnostics: AiChatResumeDiagnostics?
    ): AiChatBootstrapResponse {
        return customInstructions.recordScopedRead(
            scope = preparedSession.instructionsScope,
            request = { session ->
                aiChatRemoteService.loadBootstrap(
                    apiBaseUrl = session.apiBaseUrl,
                    authorizationHeader = session.authorizationHeader,
                    sessionId = sessionId,
                    limit = limit,
                    workspaceId = preparedSession.workspaceId,
                    resumeDiagnostics = resumeDiagnostics
                )
            },
            customInstructions = AiChatBootstrapResponse::customInstructions
        )
    }

    override suspend fun loadCurrentBootstrap(workspaceId: String?, limit: Int): AiChatBootstrapResponse {
        val preparedSession = prepareSessionForAi(workspaceId = workspaceId)
        return loadBootstrapFromPreparedSession(
            preparedSession = preparedSession,
            sessionId = null,
            limit = limit,
            resumeDiagnostics = null
        )
    }

    override suspend fun loadOlderMessages(
        workspaceId: String,
        sessionId: String,
        beforeCursor: String,
        limit: Int
    ): AiChatOlderMessagesResponse {
        val session = authorizedSession(workspaceId = workspaceId)
        return aiChatRemoteService.loadOlderMessages(
            apiBaseUrl = session.apiBaseUrl,
            authorizationHeader = session.authorizationHeader,
            sessionId = sessionId,
            beforeCursor = beforeCursor,
            limit = limit,
            workspaceId = workspaceId
        )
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
        return customInstructions.recordScopedRead(
            scope = preparedSession.instructionsScope,
            request = { session ->
                aiChatRemoteService.createNewSession(
                    apiBaseUrl = session.apiBaseUrl,
                    authorizationHeader = session.authorizationHeader,
                    request = AiChatNewSessionRequest(
                        sessionId = sessionId,
                        workspaceId = preparedSession.workspaceId,
                        uiLocale = uiLocale
                    )
                )
            },
            customInstructions = AiChatSessionSnapshot::customInstructions
        )
    }

    override suspend fun transcribeAudio(
        workspaceId: String?,
        sessionId: String,
        fileName: String,
        mediaType: String,
        audioBytes: ByteArray
    ): AiChatTranscriptionResult {
        val remoteWorkspaceId = requireRemoteWorkspaceId(workspaceId = workspaceId)
        val session = authorizedSession(workspaceId = remoteWorkspaceId)
        return aiChatRemoteService.transcribeAudio(
            apiBaseUrl = session.apiBaseUrl,
            authorizationHeader = session.authorizationHeader,
            ownOpenAiKey = ownOpenAiKeyStore.activeApiKeyOrNull(),
            sessionId = sessionId,
            workspaceId = remoteWorkspaceId,
            fileName = fileName,
            mediaType = mediaType,
            audioBytes = audioBytes
        )
    }

    override suspend fun warmUpLinkedSession() {
        val cloudSettings = preferencesStore.currentCloudSettings()
        require(cloudSettings.cloudState == CloudAccountState.LINKED) {
            "AI warm-up requires a linked cloud account."
        }
        val configuration = preferencesStore.currentServerConfiguration()
        val storedCredentials = requireNotNull(preferencesStore.loadCredentials()) {
            "Cloud account is not signed in."
        }

        refreshedCredentials(
            storedCredentials = storedCredentials,
            authBaseUrl = configuration.authBaseUrl
        )
    }

    override suspend fun startRun(
        workspaceId: String?,
        state: AiChatPersistedState,
        draftMessage: String,
        pendingAttachments: List<AiChatAttachment>,
        uiLocale: String?,
        preparedImport: AiChatPreparedImport?,
        allowNonCurrentSession: Boolean
    ): AiChatStartRunResponse {
        val importRequest = preparedImport?.request
        val importTarget = importRequest?.target
        val remoteWorkspaceId = requireRemoteWorkspaceId(workspaceId = workspaceId)
        val resolvedSessionId = requireExplicitAiChatSessionIdForRun(state = state)
        if (
            importRequest != null &&
            (importRequest.sessionId != resolvedSessionId ||
                importRequest.target.workspaceId != remoteWorkspaceId ||
                importRequest.matchesDraft(message = draftMessage, attachments = pendingAttachments).not())
        ) {
            throw AiImportTargetChangedException()
        }
        val preparedSession = preparedImport?.remoteSession ?: prepareSessionForAi(workspaceId = remoteWorkspaceId)
        val scope = preparedSession.instructionsScope
        customInstructions.requireWorkspace(scope = scope, workspaceId = remoteWorkspaceId)
        val uploadSession = AuthorizedAiChatSession(
            apiBaseUrl = preparedSession.apiBaseUrl,
            authorizationHeader = preparedSession.authorizationHeader
        )
        val uploadIdsByAttachmentId = uploadAttachments(
            session = uploadSession,
            pendingAttachments = pendingAttachments,
            importTarget = importTarget
        )
        val request = AiChatStartRunRequest(
            sessionId = resolvedSessionId,
            workspaceId = remoteWorkspaceId,
            clientRequestId = importRequest?.clientRequestId ?: UUID.randomUUID().toString().lowercase(),
            content = buildAiChatRequestContent(
                draftMessage = draftMessage,
                pendingAttachments = pendingAttachments,
                uploadIdsByAttachmentId = uploadIdsByAttachmentId
            ),
            timezone = TimeZone.getDefault().id,
            uiLocale = uiLocale,
            allowNonCurrentSession = allowNonCurrentSession
        )

        AiChatDiagnosticsLogger.info(
            event = "start_run_requested",
            fields = listOf(
                "workspaceId" to workspaceId,
                "chatSessionId" to request.sessionId,
                "apiBaseUrl" to preparedSession.apiBaseUrl,
                "messageCount" to state.messages.size.toString(),
                "contentSummary" to AiChatDiagnosticsLogger.summarizeOutgoingContent(content = request.content)
            )
        )

        return try {
            val response = customInstructions.recordRead(
                scope = scope,
                request = {
                    startRunRetryingTimeout(
                        uploadSession = uploadSession,
                        request = request,
                        importTarget = importTarget,
                        scope = scope
                    )
                },
                customInstructions = AiChatStartRunResponse::customInstructions
            )
            if (importRequest != null && response.sessionId != importRequest.sessionId) {
                throw AiImportTargetChangedException()
            }
            if (allowNonCurrentSession) {
                check(response.sessionId == resolvedSessionId && response.conversationScopeId == resolvedSessionId) {
                    "AI start returned a mismatched history session. workspaceId=$remoteWorkspaceId requestedSessionId=$resolvedSessionId responseSessionId=${response.sessionId} conversationScopeId=${response.conversationScopeId}"
                }
            }
            response
        } catch (error: AiChatRemoteException) {
            AiChatDiagnosticsLogger.error(
                event = "start_run_failed",
                fields = listOf(
                    "workspaceId" to workspaceId,
                    "chatSessionId" to request.sessionId,
                    "apiBaseUrl" to preparedSession.apiBaseUrl,
                    "messageCount" to state.messages.size.toString(),
                    "contentSummary" to AiChatDiagnosticsLogger.summarizeOutgoingContent(content = request.content),
                    "requestId" to error.requestId,
                    "statusCode" to error.statusCode?.toString(),
                    "code" to error.code,
                    "stage" to error.stage
                ),
                throwable = error
            )
            if (allowNonCurrentSession && isAiChatSessionUnavailableRemoteError(error = error)) {
                throw AiChatUnavailableSessionException(cause = error)
            }
            throw error
        }
    }

    /**
     * A timed-out `POST /chat` may still have been accepted, so the retry repeats its clientRequestId
     * and the backend replays that turn instead of starting a second one. The gateway answers 504 at
     * its integration timeout, well before the client's own read timeout, while the Lambda keeps running.
     */
    private suspend fun startRunRetryingTimeout(
        uploadSession: AuthorizedAiChatSession,
        request: AiChatStartRunRequest,
        importTarget: AiImportTarget?,
        scope: AiChatCustomInstructionsScope
    ): AiChatStartRunResponse {
        suspend fun startRunAttempt(): AiChatStartRunResponse {
            val ownOpenAiKey = ownOpenAiKeyStore.activeApiKeyOrNull()
            val session = operationCoordinator.runExclusive {
                if (importTarget != null) {
                    requireCurrentImportTarget(target = importTarget)
                }
                customInstructions.authorizedScopedSession(scope = scope)
            }
            if (importTarget != null && session != uploadSession) {
                verifyImportAuthorization(target = importTarget, session = session)
            }
            return aiChatRemoteService.startRun(
                apiBaseUrl = session.apiBaseUrl,
                authorizationHeader = session.authorizationHeader,
                ownOpenAiKey = ownOpenAiKey,
                request = request
            )
        }

        for (attemptNumber in 1 until aiChatStartRunMaximumAttemptCount) {
            try {
                return startRunAttempt()
            } catch (error: SocketTimeoutException) {
                warnStartRunTimeoutRetry(
                    request = request,
                    attemptNumber = attemptNumber,
                    statusCode = null,
                    error = error
                )
            } catch (error: AiChatRemoteException) {
                if (error.statusCode != aiChatGatewayTimeoutStatusCode) {
                    throw error
                }
                warnStartRunTimeoutRetry(
                    request = request,
                    attemptNumber = attemptNumber,
                    statusCode = error.statusCode,
                    error = error
                )
            }
        }

        return startRunAttempt()
    }

    private fun warnStartRunTimeoutRetry(
        request: AiChatStartRunRequest,
        attemptNumber: Int,
        statusCode: Int?,
        error: Exception
    ) {
        AiChatDiagnosticsLogger.warn(
            event = "start_run_timeout_retry",
            fields = listOf(
                "chatSessionId" to request.sessionId,
                "clientRequestId" to request.clientRequestId,
                "attemptNumber" to attemptNumber.toString(),
                "statusCode" to statusCode?.toString(),
                "message" to error.message
            )
        )
    }

    /** Uploads the files of one turn in order and returns each upload id by attachment id. */
    private suspend fun uploadAttachments(
        session: AuthorizedAiChatSession,
        pendingAttachments: List<AiChatAttachment>,
        importTarget: AiImportTarget?
    ): Map<String, String> {
        return pendingAttachments.filterIsInstance<AiChatAttachment.Binary>().associate { attachment ->
            if (importTarget != null) {
                operationCoordinator.runExclusive {
                    requireCurrentImportTarget(target = importTarget)
                }
            }
            attachment.id to uploadAttachment(session = session, attachment = attachment)
        }
    }

    private suspend fun uploadAttachment(
        session: AuthorizedAiChatSession,
        attachment: AiChatAttachment.Binary
    ): String {
        var sizeBytes = attachment.sizeBytes
        val uploadId = try {
            val file = File(attachment.localFilePath)
            sizeBytes = withContext(Dispatchers.IO) {
                if (file.isFile.not()) {
                    throw AiChatAttachmentFileMissingException(
                        fileName = attachment.fileName,
                        cause = FileNotFoundException(file.path)
                    )
                }
                file.length()
            }
            val upload = aiChatRemoteService.createFileUpload(
                apiBaseUrl = session.apiBaseUrl,
                authorizationHeader = session.authorizationHeader,
                fileName = attachment.fileName,
                mediaType = attachment.mediaType,
                sizeBytes = sizeBytes
            )
            try {
                signedPutUploader.uploadSignedPut(
                    url = upload.url,
                    headers = upload.headers,
                    body = file.asRequestBody(contentType = null)
                )
            } catch (error: IOException) {
                throw AiChatAttachmentUploadException(
                    fileName = attachment.fileName,
                    uploadFailure = error
                )
            }
            upload.uploadId
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            analytics.track(
                event = AnalyticsEvent.ChatFileUploadAttempted(
                    outcome = AnalyticsChatFileUploadOutcome.UPLOAD_FAILED,
                    sizeBytes = sizeBytes,
                    screen = AnalyticsSurface.AI
                )
            )
            throw error
        }
        analytics.track(
            event = AnalyticsEvent.ChatFileUploadAttempted(
                outcome = AnalyticsChatFileUploadOutcome.UPLOADED,
                sizeBytes = sizeBytes,
                screen = AnalyticsSurface.AI
            )
        )
        return uploadId
    }

    override fun attachLiveRun(
        workspaceId: String?,
        sessionId: String,
        runId: String,
        liveStream: AiChatLiveStreamEnvelope,
        afterCursor: String?,
        resumeDiagnostics: AiChatResumeDiagnostics?
    ): Flow<AiChatLiveEvent> {
        return flow {
            val session = authorizedSession(workspaceId = workspaceId)
            emitAll(
                aiChatRemoteService.attachLiveRun(
                    apiBaseUrl = session.apiBaseUrl,
                    authorizationHeader = session.authorizationHeader,
                    sessionId = sessionId,
                    runId = runId,
                    liveStream = liveStream,
                    workspaceId = workspaceId,
                    afterCursor = afterCursor,
                    resumeDiagnostics = resumeDiagnostics
                )
            )
        }
    }

    override suspend fun stopRun(workspaceId: String?, sessionId: String, runId: String?): AiChatStopRunResponse {
        val remoteWorkspaceId = requireRemoteWorkspaceId(workspaceId = workspaceId)
        val session = authorizedSession(workspaceId = remoteWorkspaceId)
        return aiChatRemoteService.stopRun(
            apiBaseUrl = session.apiBaseUrl,
            authorizationHeader = session.authorizationHeader,
            request = AiChatStopRunRequest(
                sessionId = sessionId,
                workspaceId = remoteWorkspaceId,
                runId = runId
            )
        )
    }

    override suspend fun listChatSessions(
        workspaceId: String,
        cursor: String?,
        searchText: String?
    ): AiChatSessionHistoryPage {
        val session = authorizedSession(workspaceId = workspaceId)
        return aiChatRemoteService.listSessions(
            apiBaseUrl = session.apiBaseUrl,
            authorizationHeader = session.authorizationHeader,
            workspaceId = workspaceId,
            cursor = cursor,
            searchText = searchText,
            limit = aiChatSessionsPageLimit
        )
    }

    override suspend fun renameChatSession(
        workspaceId: String,
        sessionId: String,
        title: String
    ): AiChatSessionHistorySummary {
        val session = authorizedSession(workspaceId = workspaceId)
        return aiChatRemoteService.renameSession(
            apiBaseUrl = session.apiBaseUrl,
            authorizationHeader = session.authorizationHeader,
            workspaceId = workspaceId,
            sessionId = sessionId,
            title = title
        )
    }

    override suspend fun archiveChatSession(workspaceId: String, sessionId: String) {
        val session = authorizedSession(workspaceId = workspaceId)
        val archivedSession = aiChatRemoteService.archiveSession(
            apiBaseUrl = session.apiBaseUrl,
            authorizationHeader = session.authorizationHeader,
            workspaceId = workspaceId,
            sessionId = sessionId
        )
        require(archivedSession.sessionId == sessionId) {
            "AI chat archive returned mismatched sessionId. requestedSessionId=$sessionId responseSessionId=${archivedSession.sessionId}"
        }
    }

    override fun observeCustomInstructions(workspaceId: String): Flow<String?> {
        return customInstructions.observe(workspaceId = workspaceId)
    }

    override fun observeCustomInstructionsScope(): Flow<AiChatCustomInstructionsScope?> {
        return customInstructions.observeScope()
    }

    override suspend fun loadCustomInstructions(scope: AiChatCustomInstructionsScope): AiChatCustomInstructions {
        return customInstructions.load(scope = scope)
    }

    override suspend fun saveCustomInstructions(
        scope: AiChatCustomInstructionsScope,
        customInstructions: String
    ): AiChatCustomInstructions {
        return this.customInstructions.save(scope = scope, customInstructions = customInstructions)
    }

    private suspend fun authorizedSession(workspaceId: String?): AuthorizedAiChatSession {
        return authorizedSession(workspaceId = workspaceId, importTarget = null)
    }

    private suspend fun authorizedSession(
        workspaceId: String?,
        importTarget: AiImportTarget?
    ): AuthorizedAiChatSession = operationCoordinator.runExclusive {
        if (importTarget != null) {
            requireCurrentImportTarget(target = importTarget)
        }
        preferencesStore.loadGuestUpgradeCheckpoint()?.let { checkpoint ->
            if (checkpoint.requiresReauthentication) {
                throw BoundCloudSignInReauthenticationRequiredException(null)
            }
            val guest = preferencesStore.guestAwaitingMergeSelection(checkpoint)
            if (guest == null || workspaceId != null && workspaceId != guest.workspaceId) {
                throw AiChatGuestSignInPendingException()
            }
        }
        val reconciliation = cloudGuestSessionCoordinator.reconcilePersistedCloudState()
        if (importTarget != null) {
            requireCurrentImportTarget(target = importTarget)
        }
        if (reconciliation.cloudSettings.cloudState == CloudAccountState.LINKED) {
            return@runExclusive loadLinkedAiChatSession()
        }

        val guestSession = if (reconciliation.cloudSettings.cloudState == CloudAccountState.GUEST) {
            GuestCloudSessionRestoreResult(
                session = requireNotNull(reconciliation.restoredGuestSession) {
                    "Guest cloud state is missing a stored guest session."
                },
                shouldSync = reconciliation.guestRestoreRequiresSync
            )
        } else {
            cloudGuestSessionCoordinator.restoreGuestCloudSessionIfNeeded(
                workspaceId = workspaceId,
                createSessionIfMissing = true
            )
        }
        if (
            importTarget != null &&
            (guestSession.session.userId != importTarget.linkedUserId ||
                guestSession.session.workspaceId != importTarget.workspaceId ||
                isSameCloudService(
                    leftMode = guestSession.session.configurationMode,
                    leftApiBaseUrl = guestSession.session.apiBaseUrl,
                    rightMode = importTarget.configuration.mode,
                    rightApiBaseUrl = importTarget.configuration.apiBaseUrl
                ).not())
        ) {
            throw AiImportTargetChangedException()
        }
        if (guestSession.shouldSync) {
            syncRepository.syncNow()
        }
        AuthorizedAiChatSession(
            apiBaseUrl = guestSession.session.apiBaseUrl,
            authorizationHeader = "Guest ${guestSession.session.guestToken}"
        )
    }

    private suspend fun loadLinkedAiChatSession(): AuthorizedAiChatSession {
        val configuration = preferencesStore.currentServerConfiguration()
        val credentials = refreshedCredentials(
            storedCredentials = requireNotNull(
                withContext(Dispatchers.IO) { preferencesStore.loadCredentials() }
            ) {
                "Cloud account is not signed in."
            },
            authBaseUrl = configuration.authBaseUrl
        )
        return AuthorizedAiChatSession(
            apiBaseUrl = configuration.apiBaseUrl,
            authorizationHeader = "Bearer ${credentials.idToken}"
        )
    }

    private suspend fun verifyImportAuthorization(
        target: AiImportTarget,
        session: AuthorizedAiChatSession
    ) {
        if (target.cloudState == CloudAccountState.LINKED) {
            val settings = preferencesStore.currentCloudSettings()
            val account = cloudRemoteService.fetchCloudAccount(
                apiBaseUrl = session.apiBaseUrl,
                authorizationHeader = session.authorizationHeader
            ).preservingLocalAccountIdentity(settings = settings)
            if (account.userId != target.linkedUserId) {
                throw AiImportTargetChangedException()
            }
        }
        operationCoordinator.runExclusive {
            requireCurrentImportTarget(target = target)
        }
    }

    private suspend fun requireCurrentImportTarget(target: AiImportTarget) {
        val current = preferencesStore.currentCloudSettings()
        if (
            target.linkedUserId == null ||
            (target.cloudState != CloudAccountState.LINKED && target.cloudState != CloudAccountState.GUEST) ||
            current.cloudState != target.cloudState || current.linkedUserId != target.linkedUserId ||
            current.installationId != target.installationId || current.activeWorkspaceId != target.workspaceId ||
            preferencesStore.currentServerConfiguration() != target.configuration ||
            database.workspaceDao().loadWorkspaceById(workspaceId = target.workspaceId) == null
        ) {
            throw AiImportTargetChangedException()
        }
    }

    private suspend fun historyScopeId(workspaceId: String?): String {
        return historyScopeId(workspaceId = workspaceId, importTarget = null)
    }

    private suspend fun historyScopeId(workspaceId: String?, importTarget: AiImportTarget?): String {
        val currentSettings = preferencesStore.currentCloudSettings()
        val owner = when {
            importTarget != null -> {
                require(workspaceId == importTarget.workspaceId) { "Import draft does not match the requested workspace." }
                currentSettings.copy(
                    cloudState = importTarget.cloudState,
                    linkedUserId = importTarget.linkedUserId,
                    activeWorkspaceId = importTarget.workspaceId
                )
            }
            currentSettings.cloudState == CloudAccountState.GUEST && currentSettings.linkedUserId == null &&
                currentSettings.activeWorkspaceId == workspaceId -> {
                val scope = customInstructions.currentScopeOrNull()?.takeIf {
                    it.cloudState == CloudAccountState.GUEST && it.workspaceId == workspaceId &&
                        preferencesStore.currentCloudSettings() == currentSettings
                }
                currentSettings.copy(linkedUserId = scope?.userId)
            }
            else -> currentSettings
        }
        return makeAiChatHistoryScopedWorkspaceId(workspaceId = workspaceId, cloudSettings = owner)
    }

    private fun requireRemoteWorkspaceId(workspaceId: String?): String {
        return requireNotNull(workspaceId?.trim()?.ifEmpty { null }) {
            "AI remote request requires an active workspace. Reopen AI from a workspace and try again."
        }
    }

    private suspend fun refreshedCredentials(
        storedCredentials: StoredCloudCredentials,
        authBaseUrl: String
    ): StoredCloudCredentials {
        return refreshExpiredStoredCloudCredentials(
            storedCredentials = storedCredentials,
            authBaseUrl = authBaseUrl,
            preferencesStore = preferencesStore,
            remoteService = cloudRemoteService,
            operationCoordinator = operationCoordinator
        )
    }
}

internal fun resolveAiChatSessionIdOrNull(
    persistedState: AiChatPersistedState
): String? {
    return persistedState.chatSessionId.trim().ifEmpty { null }
}

internal fun requireExplicitAiChatSessionIdForRun(
    state: AiChatPersistedState
): String {
    return requireNotNull(resolveAiChatSessionIdOrNull(persistedState = state)) {
        "AI chat session must be provisioned before starting a run."
    }
}
