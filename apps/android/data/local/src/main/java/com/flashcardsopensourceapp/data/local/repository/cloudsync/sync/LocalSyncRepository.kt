package com.flashcardsopensourceapp.data.local.repository.cloudsync.sync

import com.flashcardsopensourceapp.data.local.model.sync.preservingLocalAccountIdentity

import com.flashcardsopensourceapp.data.local.ai.store.GuestAiSessionStore
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncHistoryPageStore
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncLocalStore
import com.flashcardsopensourceapp.data.local.cloud.sync.ReviewSyncScope
import com.flashcardsopensourceapp.data.local.cloud.sync.reviewScopeMarker
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.SyncStateEntity
import com.flashcardsopensourceapp.data.local.database.entities.reviewModeOwnerKey
import com.flashcardsopensourceapp.data.local.model.cloud.AccountDeletionState
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudAccountDeletedException
import com.flashcardsopensourceapp.data.local.model.sync.CloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.model.sync.CloudAuthenticatedAccountIdentity
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.GuestSignInPendingException
import com.flashcardsopensourceapp.data.local.model.media.ReviewMediaAssetFile
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.model.sync.ReviewSyncWarning
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatus
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatusSnapshot
import com.flashcardsopensourceapp.data.local.model.cloud.cloudCredentialRecoveryRequiredMessage
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncCompletion
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncEvent
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncEventRepository
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncOutcome
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncRequest
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncSource
import com.flashcardsopensourceapp.data.local.repository.CompletedWorkspaceSync
import com.flashcardsopensourceapp.data.local.repository.GuestCardChangesPendingException
import com.flashcardsopensourceapp.data.local.repository.SyncBlockedException
import com.flashcardsopensourceapp.data.local.repository.SyncRepository
import com.flashcardsopensourceapp.data.local.repository.cloudsync.account.CloudIdentityResetCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.CloudGuestSessionCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.AuthenticatedCloudSession
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudOperationCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.loadLinkedCredentials
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.isCloudIdentityConflictError
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.isRemoteAccountDeletedError
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.CloudLinkedWorkspaceTransitionCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.resolvePreferredPostAuthWorkspaceId
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withContext

class LocalSyncRepository(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val remoteService: CloudRemoteGateway,
    private val syncLocalStore: SyncLocalStore,
    private val operationCoordinator: CloudOperationCoordinator,
    private val resetCoordinator: CloudIdentityResetCoordinator,
    private val guestSessionStore: GuestAiSessionStore,
    private val cloudGuestSessionCoordinator: CloudGuestSessionCoordinator,
    private val loadReviewMediaAssetFile: suspend (String) -> ReviewMediaAssetFile,
    private val appVersion: String
) : SyncRepository, AutoSyncEventRepository {
    private val postAuthSync = MutableStateFlow(PostAuthSyncState(deferrals = 0, pending = null))
    private val transitionCoordinator: CloudLinkedWorkspaceTransitionCoordinator =
        CloudLinkedWorkspaceTransitionCoordinator(
            database = database,
            preferencesStore = preferencesStore,
            remoteService = remoteService,
            syncLocalStore = syncLocalStore,
            operationCoordinator = operationCoordinator,
            resetCoordinator = resetCoordinator,
            loadReviewMediaAssetFile = loadReviewMediaAssetFile,
            appVersion = appVersion
        )
    private val syncStatusState = MutableStateFlow(
        SyncStatusSnapshot(
            status = SyncStatus.Idle,
            lastSuccessfulSyncAtMillis = null,
            lastErrorMessage = ""
        )
    )
    private val lastWorkspaceSync = MutableStateFlow<CompletedWorkspaceSync?>(null)
    private val autoSyncEventsFlow = MutableSharedFlow<AutoSyncEvent>(
        replay = 0,
        extraBufferCapacity = 32
    )

    @OptIn(ExperimentalCoroutinesApi::class)
    override fun observeSyncStatus(): Flow<SyncStatusSnapshot> = combine(
        preferencesStore.observeCloudSettings(), preferencesStore.observeServerConfiguration()
    ) { settings, server -> settings to server.apiBaseUrl }.flatMapLatest { (cloudSettings, apiBaseUrl) ->
        combine(
            syncStatusState.asStateFlow(),
            preferencesStore.observeCloudCredentialRecoveryState(),
            observePersistedSyncStatus(),
            observeReviewWarning(cloudSettings, apiBaseUrl)
        ) { inMemorySnapshot, recoveryState, persistedSnapshot, reviewWarning ->
            val mergedSnapshot = mergeSyncStatusSnapshots(
                inMemorySnapshot = sanitizeInMemorySyncStatus(
                    snapshot = inMemorySnapshot,
                    cloudState = cloudSettings.cloudState
                ),
                persistedSnapshot = persistedSnapshot
            )
            if (recoveryState != null) {
                credentialRecoveryBlockedSnapshot(
                    recoveryState = recoveryState,
                    lastSuccessfulSyncAtMillis = mergedSnapshot.lastSuccessfulSyncAtMillis
                )
            } else {
                mergedSnapshot.copy(reviewSyncWarning = reviewWarning)
            }
        }
    }

    private suspend fun observeReviewWarning(settings: CloudSettings, apiBaseUrl: String): Flow<ReviewSyncWarning?> {
        val workspaceId = settings.activeWorkspaceId ?: settings.linkedWorkspaceId ?: return flowOf(null)
        val ownerSettings = when (settings.cloudState) {
            CloudAccountState.GUEST -> if (settings.linkedUserId == null) {
                settings.copy(linkedUserId = preferencesStore.verifiedUpgradeGuestIdOrNull(workspaceId))
            } else settings
            CloudAccountState.LINKED -> settings
            else -> return flowOf(null)
        }
        if (ownerSettings.linkedUserId == null) return flowOf(null)
        val marker = reviewScopeMarker(reviewModeOwnerKey(ownerSettings, apiBaseUrl))
        return combine(
            preferencesStore.observeReviewSyncWarning(),
            database.outboxDao().observeRejectedDeferrals(workspaceId, settings.installationId, marker)
        ) { report, rejected ->
            val warning = report?.forAccount(ownerSettings, apiBaseUrl)
            // A workspace switch can restore a rejected attempt before the next sync report.
            val practice = database.outboxDao().latestPracticeRejection(workspaceId, settings.installationId, marker)
            if (warning?.unsupportedServer != true && practice == null && rejected.isEmpty()) null else ReviewSyncWarning(
                unsupportedServer = warning?.unsupportedServer == true,
                rejectedPracticeAnswer = practice,
                rejectedDeferrals = rejected
            )
        }.distinctUntilChanged()
    }

    override suspend fun scheduleSync() {
        try {
            syncNow()
        } catch (_: BoundCloudAccountDeletedException) {
            // Cleanup already finished. WorkManager has no account left to retry.
            return
        }
    }

    override suspend fun syncNow() {
        performSync(
            autoSyncRequest = null,
            practiceHistorySync = PracticeHistorySync.PULL,
            loadTarget = ::resolveSyncTarget
        )
    }

    override fun deferPracticeHistoryForPostAuth(): AutoCloseable {
        postAuthSync.update { state ->
            if (state.deferrals == 0) PostAuthSyncState(deferrals = 1, pending = null)
            else state.copy(deferrals = state.deferrals + 1)
        }
        return AutoCloseable {
            postAuthSync.update { state ->
                if (state.deferrals > 1) {
                    state.copy(deferrals = state.deferrals - 1)
                } else {
                    // Credential recovery can run its initial sync inside the link operation.
                    val pending = state.pending ?: currentPracticeHistoryOwner()?.let(::PendingPostAuthSync)
                    PostAuthSyncState(deferrals = 0, pending = pending)
                }
            }
        }
    }

    override fun observePendingPostAuthSyncId(): Flow<String?> = combine(
        postAuthSync,
        preferencesStore.observeCloudSettings(),
        preferencesStore.observeServerConfiguration()
    ) { state, settings, server ->
        state.pending?.takeIf { pending ->
            state.deferrals == 0 && pending.owner == practiceHistoryOwner(settings, server.apiBaseUrl)
        }?.requestId
    }

    override suspend fun resumePostAuthSync(request: AutoSyncRequest): Boolean = operationCoordinator.runExclusive {
        val state = postAuthSync.value
        val pending = state.pending ?: return@runExclusive false
        if (state.deferrals > 0 || pending.requestId != request.requestId || pending.owner != currentPracticeHistoryOwner()) {
            return@runExclusive false
        }
        runAutoSync(request)
        true
    }

    private fun currentPracticeHistoryOwner(): PracticeHistoryOwner? = practiceHistoryOwner(
        preferencesStore.currentCloudSettings(), preferencesStore.currentServerConfiguration().apiBaseUrl
    )

    private fun practiceHistoryOwner(settings: CloudSettings, apiBaseUrl: String): PracticeHistoryOwner? {
        if (settings.cloudState != CloudAccountState.LINKED) return null
        return PracticeHistoryOwner(
            apiBaseUrl = apiBaseUrl,
            installationId = settings.installationId,
            userId = settings.linkedUserId ?: return null,
            workspaceId = settings.activeWorkspaceId ?: settings.linkedWorkspaceId ?: return null
        )
    }

    override suspend fun syncForPostAuth() {
        performSync(
            autoSyncRequest = null,
            practiceHistorySync = PracticeHistorySync.DEFER,
            loadTarget = ::resolveSyncTarget
        )
    }

    override fun observeCompletedWorkspaceSyncs(): Flow<CompletedWorkspaceSync> = lastWorkspaceSync.filterNotNull()

    override fun observeAutoSyncEvents(): Flow<AutoSyncEvent> {
        return autoSyncEventsFlow
    }

    override suspend fun runAutoSync(request: AutoSyncRequest) {
        performSync(
            autoSyncRequest = request,
            practiceHistorySync = PracticeHistorySync.PULL,
            loadTarget = ::resolveSyncTarget
        )
    }

    internal suspend fun prepareCatalogInstallSyncTarget(): CloudSyncTarget {
        operationCoordinator.requireExclusiveOperation("Catalog install")
        return resolveSyncTarget(preferencesStore.currentCloudSettings())
    }

    internal suspend fun syncInstalledCatalogWorkspace(target: CloudSyncTarget) {
        operationCoordinator.requireExclusiveOperation("Catalog install")
        performSync(autoSyncRequest = null, practiceHistorySync = PracticeHistorySync.PULL) { settings ->
            check((settings.activeWorkspaceId ?: settings.linkedWorkspaceId) == target.workspaceId &&
                settings.linkedUserId == target.session.userId && settings.installationId == target.installationId &&
                preferencesStore.currentServerConfiguration().apiBaseUrl == target.session.apiBaseUrl
            ) { "Cloud workspace changed after the catalog install." }
            target
        }
    }

    private suspend fun performSync(
        autoSyncRequest: AutoSyncRequest?,
        practiceHistorySync: PracticeHistorySync,
        loadTarget: suspend (CloudSettings) -> CloudSyncTarget
    ) {
        operationCoordinator.runExclusive {
            val initialCloudSettings = preferencesStore.currentCloudSettings()
            val apiBaseUrl = preferencesStore.currentServerConfiguration().apiBaseUrl
            val previousCloudState = initialCloudSettings.cloudState
            emitAutoSyncRequested(autoSyncRequest = autoSyncRequest)
            if (preferencesStore.currentAccountDeletionState() != AccountDeletionState.Hidden) {
                emitAutoSyncSuccess(autoSyncRequest, studyRejected = false)
                return@runExclusive
            }
            val reconciliation = try {
                if (preferencesStore.pendingDeletedAccountDisconnection() != null) {
                    resetCoordinator.resumeDeletedIdentityCleanupIfNeeded()
                    throw BoundCloudAccountDeletedException(IllegalStateException("Resumed cleanup for a deleted cloud account."))
                }
                cloudGuestSessionCoordinator.reconcilePersistedCloudStateLocked()
            } catch (error: Exception) {
                if (error !is BoundCloudAccountDeletedException && !isRemoteAccountDeletedError(error)) throw error
                finishDeletedAccountSync(
                    error, autoSyncRequest, apiBaseUrl, initialCloudSettings.linkedUserId, initialCloudSettings.installationId
                )
                return@runExclusive
            }
            val cloudSettings = reconciliation.cloudSettings
            val failureWorkspaceId = cloudSettings.activeWorkspaceId ?: cloudSettings.linkedWorkspaceId
            val recoveryState = preferencesStore.loadCloudCredentialRecoveryState()
            if (recoveryState != null) {
                val error = CloudCredentialRecoveryRequiredException(recoveryState = recoveryState)
                emitAutoSyncFailure(
                    autoSyncRequest = autoSyncRequest,
                    error = error
                )
                throw error
            }
            if (reconciliation.isGuestSignInPending ||
                cloudSettings.cloudState == CloudAccountState.GUEST && reconciliation.restoredGuestSession == null
            ) {
                val message = "Finish the pending account sign-in before syncing this workspace."
                val error = if (reconciliation.isGuestSignInPending) {
                    GuestSignInPendingException(message)
                } else {
                    IllegalStateException(message)
                }
                emitAutoSyncFailure(autoSyncRequest, error)
                throw error
            }
            val currentSnapshot = sanitizeInMemorySyncStatus(
                snapshot = syncStatusState.value,
                cloudState = cloudSettings.cloudState
            )
            if (currentSnapshot != syncStatusState.value) {
                syncStatusState.value = currentSnapshot
            }
            val currentStatus = currentSnapshot.status
            val persistedSyncStatus = loadPersistedSyncStatus(cloudSettings = cloudSettings)
            val persistedBlockedStatus = persistedSyncStatus?.status as? SyncStatus.Blocked
            if (persistedBlockedStatus != null) {
                syncStatusState.value = persistedSyncStatus
                val error = SyncBlockedException(message = persistedBlockedStatus.message, cause = null)
                emitAutoSyncFailure(
                    autoSyncRequest = autoSyncRequest,
                    error = error
                )
                throw error
            }
            if (currentStatus is SyncStatus.Blocked) {
                if (currentStatus.installationId == cloudSettings.installationId) {
                    val error = SyncBlockedException(message = currentStatus.message, cause = null)
                    emitAutoSyncFailure(
                        autoSyncRequest = autoSyncRequest,
                        error = error
                    )
                    throw error
                }
                syncStatusState.value = SyncStatusSnapshot(
                    status = SyncStatus.Idle,
                    lastSuccessfulSyncAtMillis = syncStatusState.value.lastSuccessfulSyncAtMillis,
                    lastErrorMessage = ""
                )
            }
            if (reconciliation.didRunSync) {
                syncStatusState.value = SyncStatusSnapshot(
                    status = SyncStatus.Idle,
                    lastSuccessfulSyncAtMillis = System.currentTimeMillis(),
                    lastErrorMessage = ""
                )
                emitAutoSyncSuccess(autoSyncRequest, studyRejected = false)
                return@runExclusive
            }
            if (
                previousCloudState != CloudAccountState.GUEST &&
                cloudSettings.cloudState == CloudAccountState.GUEST &&
                reconciliation.guestRestoreRequiresSync.not()
            ) {
                val guest = requireNotNull(reconciliation.restoredGuestSession)
                val scope = ReviewSyncScope(
                    guest.workspaceId, cloudSettings.installationId, preferencesStore.currentServerConfiguration().apiBaseUrl,
                    guest.userId, CloudAccountState.GUEST, null
                )
                syncLocalStore.prepareReviewSync(scope)
                if (!syncLocalStore.hasPendingReviewActions(scope)) {
                    syncStatusState.value = SyncStatusSnapshot(
                        status = SyncStatus.Idle,
                        lastSuccessfulSyncAtMillis = syncStatusState.value.lastSuccessfulSyncAtMillis,
                        lastErrorMessage = ""
                    )
                    emitAutoSyncSuccess(autoSyncRequest, studyRejected = false)
                    return@runExclusive
                }
            }
            syncStatusState.value = syncStatusState.value.copy(status = SyncStatus.Syncing, lastErrorMessage = "")

            var syncTarget: CloudSyncTarget? = null
            try {
                syncTarget = loadTarget(cloudSettings)
                preferencesStore.pushPendingFirstReviewOnboarding(
                    remoteService = remoteService,
                    apiBaseUrl = syncTarget.session.apiBaseUrl,
                    authorizationHeader = syncTarget.session.authorizationHeader
                )
                if (cloudSettings.cloudState == CloudAccountState.GUEST && autoSyncRequest?.source == AutoSyncSource.AI_CHAT_MUTATION) {
                    preferencesStore.firstCardAdditionAccount(syncTarget.session.apiBaseUrl, syncTarget.session.userId)
                        ?.let { preferencesStore.markFirstCardAdditionRefreshPending(it) }
                }
                // A background call can already be queued behind the guest upgrade.
                val postAuth = postAuthSync.value
                val historySync = if (postAuth.deferrals > 0) {
                    val owner = currentPracticeHistoryOwner()
                    if (owner != null && owner != postAuth.pending?.owner) {
                        postAuthSync.compareAndSet(postAuth, postAuth.copy(pending = PendingPostAuthSync(owner)))
                    }
                    PracticeHistorySync.DEFER
                } else {
                    practiceHistorySync
                }
                val startedAtNanos = System.nanoTime()
                val result = runCloudSyncCore(
                    cloudSettings = cloudSettings,
                    workspaceId = syncTarget.workspaceId,
                    syncSession = syncTarget.session,
                    appVersion = appVersion,
                    remoteService = remoteService,
                    preferencesStore = preferencesStore,
                    syncLocalStore = syncLocalStore,
                    workspaceForkRecoveryMode = CloudWorkspaceForkRecoveryMode.ENABLED,
                    historyPageStore = historyPageStore(syncTarget),
                    practiceHistorySync = historySync
                )
                lastWorkspaceSync.value = CompletedWorkspaceSync(
                    workspaceId = syncTarget.workspaceId,
                    installationId = syncTarget.installationId,
                    apiBaseUrl = syncTarget.session.apiBaseUrl,
                    userId = syncTarget.session.userId,
                    startedAtNanos = startedAtNanos
                )
                if (preferencesStore.currentCloudSettings().cloudState == CloudAccountState.LINKED) {
                    withContext(Dispatchers.IO) {
                        preferencesStore.currentCloudSettings().linkedUserId?.let { userId ->
                            preferencesStore.socialAuthStore.completeEmailSession(
                                preferencesStore.currentServerConfiguration(), userId
                            )
                        }
                    }
                }
                // Clearing the request cancels the effect that may be running this sync.
                if (historySync == PracticeHistorySync.PULL && postAuth.pending != null &&
                    postAuth.pending.owner == currentPracticeHistoryOwner()
                ) {
                    postAuthSync.compareAndSet(postAuth, postAuth.copy(pending = null))
                }
                syncStatusState.value = SyncStatusSnapshot(
                    status = SyncStatus.Idle,
                    lastSuccessfulSyncAtMillis = System.currentTimeMillis(),
                    lastErrorMessage = ""
                )
                emitAutoSyncSuccess(autoSyncRequest, result.studyRejected)
            } catch (error: CancellationException) {
                syncStatusState.value = SyncStatusSnapshot(
                    status = SyncStatus.Idle,
                    lastSuccessfulSyncAtMillis = syncStatusState.value.lastSuccessfulSyncAtMillis,
                    lastErrorMessage = ""
                )
                throw error
            } catch (error: Exception) {
                if (error is BoundCloudAccountDeletedException || isRemoteAccountDeletedError(error)) {
                    finishDeletedAccountSync(
                        error, autoSyncRequest, syncTarget?.session?.apiBaseUrl ?: apiBaseUrl,
                        syncTarget?.session?.userId ?: cloudSettings.linkedUserId, cloudSettings.installationId
                    )
                    return@runExclusive
                }
                if (isCloudIdentityConflictError(error = error) || error is SyncBlockedException) {
                    val blockedError = syncBlockedExceptionFor(error = error)
                    val message = blockedSyncMessage(error = blockedError)
                    syncStatusState.value = SyncStatusSnapshot(
                        status = SyncStatus.Blocked(
                            message = message,
                            installationId = cloudSettings.installationId
                        ),
                        lastSuccessfulSyncAtMillis = syncStatusState.value.lastSuccessfulSyncAtMillis,
                        lastErrorMessage = message
                    )
                    emitAutoSyncFailure(
                        autoSyncRequest = autoSyncRequest,
                        error = blockedError
                    )
                    throw blockedError
                }
                if (error is CloudLinkedAccountMismatchException) {
                    val message = error.message ?: "Cloud account changed during sync."
                    syncStatusState.value = SyncStatusSnapshot(
                        status = SyncStatus.Failed(message),
                        lastSuccessfulSyncAtMillis = syncStatusState.value.lastSuccessfulSyncAtMillis,
                        lastErrorMessage = message
                    )
                    emitAutoSyncFailure(
                        autoSyncRequest = autoSyncRequest,
                        error = error
                    )
                    throw error
                }
                val workspaceIdForFailure = syncTarget?.workspaceId ?: failureWorkspaceId
                if (workspaceIdForFailure != null && error !is GuestCardChangesPendingException) {
                    syncLocalStore.markSyncFailure(
                        workspaceIdForFailure,
                        error.message ?: "Cloud sync failed."
                    )
                }
                syncStatusState.value = SyncStatusSnapshot(
                    status = SyncStatus.Failed(error.message ?: "Cloud sync failed."),
                    lastSuccessfulSyncAtMillis = syncStatusState.value.lastSuccessfulSyncAtMillis,
                    lastErrorMessage = error.message ?: "Cloud sync failed."
                )
                emitAutoSyncFailure(
                    autoSyncRequest = autoSyncRequest,
                    error = error
                )
                throw error
            }
        }
    }

    private suspend fun finishDeletedAccountSync(
        error: Exception,
        autoSyncRequest: AutoSyncRequest?,
        apiBaseUrl: String,
        userId: String?,
        installationId: String
    ) {
        // Reconciliation can already have resolved a deleted destination and retained the original guest.
        val deletion = if (error is BoundCloudAccountDeletedException) error else {
            resetCoordinator.disconnectDeletedCloudIdentityPreservingLocalState(apiBaseUrl, userId ?: throw error, installationId)
            BoundCloudAccountDeletedException(error)
        }
        syncStatusState.value = syncStatusState.value.copy(status = SyncStatus.Idle, lastErrorMessage = "")
        if (autoSyncRequest == null) throw deletion
        emitAutoSyncSuccess(autoSyncRequest, studyRejected = false)
    }

    private fun historyPageStore(target: CloudSyncTarget): SyncHistoryPageStore? {
        val settings = preferencesStore.currentCloudSettings()
        // A guest being linked may temporarily have only an installation owner.
        if (settings.cloudState == CloudAccountState.GUEST && settings.linkedUserId == null) return null
        check(settings.linkedUserId == target.session.userId &&
            settings.installationId == target.installationId &&
            (settings.activeWorkspaceId ?: settings.linkedWorkspaceId) == target.workspaceId &&
            preferencesStore.currentServerConfiguration().apiBaseUrl == target.session.apiBaseUrl
        ) { "Cloud history requires the authenticated account and its active workspace." }
        return SyncHistoryPageStore(
            database = database,
            preferencesStore = preferencesStore,
            settings = settings,
            apiBaseUrl = target.session.apiBaseUrl,
            workspaceId = target.workspaceId,
            authenticatedIdentity = target.authenticatedIdentity
        )
    }

    private fun emitAutoSyncRequested(autoSyncRequest: AutoSyncRequest?) {
        if (autoSyncRequest == null) {
            return
        }

        autoSyncEventsFlow.tryEmit(
            AutoSyncEvent.Requested(request = autoSyncRequest)
        )
    }

    private fun emitAutoSyncSuccess(autoSyncRequest: AutoSyncRequest?, studyRejected: Boolean) {
        if (autoSyncRequest == null) {
            return
        }

        autoSyncEventsFlow.tryEmit(
            AutoSyncEvent.Completed(
                completion = AutoSyncCompletion(
                    request = autoSyncRequest,
                    completedAtMillis = System.currentTimeMillis(),
                    outcome = AutoSyncOutcome.Succeeded,
                    studyRejected = studyRejected
                )
            )
        )
    }

    private fun emitAutoSyncFailure(
        autoSyncRequest: AutoSyncRequest?,
        error: Exception
    ) {
        if (autoSyncRequest == null) {
            return
        }

        autoSyncEventsFlow.tryEmit(
            AutoSyncEvent.Completed(
                completion = AutoSyncCompletion(
                    request = autoSyncRequest,
                    completedAtMillis = System.currentTimeMillis(),
                    studyRejected = false,
                    outcome = AutoSyncOutcome.Failed(
                        message = error.message ?: "Cloud sync failed."
                    )
                )
            )
        )
    }

    private suspend fun resolveSyncTarget(cloudSettings: CloudSettings): CloudSyncTarget {
        return when (cloudSettings.cloudState) {
            CloudAccountState.LINKED -> {
                val authenticatedSession = authenticatedSession()
                val workspaceId = reconcileLinkedWorkspaceWithServer(
                    cloudSettings = cloudSettings,
                    authenticatedSession = authenticatedSession
                )
                CloudSyncTarget(
                    workspaceId = workspaceId,
                    installationId = cloudSettings.installationId,
                    authenticatedIdentity = authenticatedSession.accountSnapshot.authenticatedIdentity,
                    session = CloudSyncSession(
                        apiBaseUrl = authenticatedSession.configuration.apiBaseUrl,
                        authorizationHeader = "Bearer ${authenticatedSession.credentials.idToken}",
                        accountSnapshot = authenticatedSession.accountSnapshot
                    )
                )
            }

            CloudAccountState.GUEST -> {
                val configuration = preferencesStore.currentServerConfiguration()
                val workspaceId = requireNotNull(
                    cloudSettings.activeWorkspaceId ?: cloudSettings.linkedWorkspaceId
                ) {
                    "Cloud sync requires an active guest workspace."
                }
                val guestSession = withContext(Dispatchers.IO) {
                    guestSessionStore.loadSession(
                        localWorkspaceId = workspaceId,
                        configuration = configuration
                    )
                }
                val storedGuestSession = requireNotNull(guestSession) {
                    "Guest AI session is unavailable."
                }
                require(!storedGuestSession.isAnalyticsOnly) { "Cloud sync requires a cloud-owned guest session." }
                val owner = cloudSettings.linkedUserId ?: preferencesStore.verifiedUpgradeGuestId(workspaceId)
                require(storedGuestSession.userId == owner &&
                    (cloudSettings.linkedWorkspaceId == null || cloudSettings.linkedWorkspaceId == workspaceId)
                ) {
                    "Guest cloud sync requires the current guest identity."
                }
                require(storedGuestSession.workspaceId == workspaceId) {
                    "Guest cloud sync requires active workspace '$workspaceId', but the stored guest session points to '${storedGuestSession.workspaceId}'."
                }
                CloudSyncTarget(
                    workspaceId = workspaceId,
                    installationId = cloudSettings.installationId,
                    authenticatedIdentity = null,
                    session = CloudSyncSession(
                        apiBaseUrl = configuration.apiBaseUrl,
                        authorizationHeader = "Guest ${storedGuestSession.guestToken}",
                        userId = storedGuestSession.userId
                    )
                )
            }

            else -> {
                throw IllegalStateException("Cloud sync requires a linked or guest cloud account.")
            }
        }
    }

    private suspend fun reconcileLinkedWorkspaceWithServer(
        cloudSettings: CloudSettings,
        authenticatedSession: AuthenticatedCloudSession
    ): String {
        val persistedWorkspaceId: String = requireNotNull(
            cloudSettings.activeWorkspaceId ?: cloudSettings.linkedWorkspaceId
        ) {
            "Cloud sync requires an active linked workspace."
        }
        val workspaces: List<CloudWorkspaceSummary> = authenticatedSession.accountSnapshot.workspaces
        val listedWorkspaceIds = workspaces.map(CloudWorkspaceSummary::workspaceId)
        // An older startup may have moved only the active ID after a partially committed replacement.
        val deletedWorkspaceId = cloudSettings.linkedWorkspaceId?.takeUnless(listedWorkspaceIds::contains)
            ?: persistedWorkspaceId
        if (deletedWorkspaceId in listedWorkspaceIds) {
            return reconcileListedLinkedWorkspace(cloudSettings, authenticatedSession.accountSnapshot, persistedWorkspaceId)
        }
        val replacementWorkspaceId: String = checkNotNull(
            resolvePreferredPostAuthWorkspaceId(workspaces = workspaces)
        ) {
            "Linked workspace '$deletedWorkspaceId' is no longer listed for this account and " +
                "no single server-selected replacement workspace exists. " +
                "listedWorkspaceIds=$listedWorkspaceIds"
        }
        preferencesStore.runWithLocalOutboxWritesBlocked(
            reason = "Wait for workspace replacement to finish before changing cards."
        ) {
            transitionCoordinator.applyDeletedWorkspaceReplacement(
                authenticatedSession = authenticatedSession,
                deletedWorkspaceId = deletedWorkspaceId,
                replacementWorkspace = workspaces.first { workspace -> workspace.workspaceId == replacementWorkspaceId }
            )
        }
        return replacementWorkspaceId
    }

    private suspend fun reconcileListedLinkedWorkspace(
        cloudSettings: CloudSettings,
        accountSnapshot: CloudAccountSnapshot,
        persistedWorkspaceId: String
    ): String {
        val localWorkspaceIds = database.workspaceDao().loadWorkspaces().map { workspace -> workspace.workspaceId }
        val serverSelectedId = accountSnapshot.workspaces.singleOrNull(CloudWorkspaceSummary::isSelected)?.workspaceId
        val linkedWorkspaceId = cloudSettings.linkedWorkspaceId
        // An interrupted switch can leave the destination shell committed while the old workspace is still accessible.
        if (linkedWorkspaceId != null && serverSelectedId != null && serverSelectedId != linkedWorkspaceId &&
            (persistedWorkspaceId == linkedWorkspaceId || persistedWorkspaceId == serverSelectedId) &&
            localWorkspaceIds == listOf(serverSelectedId) && cloudSettings.linkedUserId == accountSnapshot.userId
        ) {
            preferencesStore.updateCloudSettings(
                cloudState = CloudAccountState.LINKED,
                linkedUserId = accountSnapshot.userId,
                linkedWorkspaceId = serverSelectedId,
                linkedEmail = accountSnapshot.email,
                activeWorkspaceId = serverSelectedId
            )
            return serverSelectedId
        }
        check(persistedWorkspaceId in localWorkspaceIds) {
            "Linked sync requires local workspace '$persistedWorkspaceId'. " +
                "Local workspaces=$localWorkspaceIds Server selection=$serverSelectedId"
        }
        return persistedWorkspaceId
    }

    private suspend fun authenticatedSession(): AuthenticatedCloudSession {
        val configuration = preferencesStore.currentServerConfiguration()
        val refreshedCredentials = preferencesStore.loadLinkedCredentials(
            configuration, preferencesStore.currentCloudSettings(), remoteService, operationCoordinator
        )
        val guideAccount = preferencesStore.firstCardAdditionAccount(
            configuration.apiBaseUrl, preferencesStore.currentCloudSettings().linkedUserId
        )
        val accountSnapshot = preferencesStore.withAccountPreferencesRead(guideAccount) { read ->
            val accountSnapshot = remoteService.fetchCloudAccount(
                apiBaseUrl = configuration.apiBaseUrl,
                authorizationHeader = "Bearer ${refreshedCredentials.idToken}"
            ).preservingLocalAccountIdentity(
                settings = preferencesStore.currentCloudSettings()
            )
            requireFetchedAccountMatchesActiveLinkedIdentity(accountSnapshot = accountSnapshot)
            preferencesStore.saveVerifiedAccountPreferences(read, accountSnapshot)
            accountSnapshot
        }

        return AuthenticatedCloudSession(
            configuration = configuration,
            credentials = refreshedCredentials,
            accountSnapshot = accountSnapshot
        )
    }

    private suspend fun requireFetchedAccountMatchesActiveLinkedIdentity(accountSnapshot: CloudAccountSnapshot) {
        val cloudSettings: CloudSettings = preferencesStore.currentCloudSettings()
        if (cloudSettings.cloudState != CloudAccountState.LINKED) {
            return
        }

        val expectedUserId: String = cloudSettings.linkedUserId?.trim()?.ifEmpty { null } ?: return
        if (expectedUserId == accountSnapshot.userId) {
            return
        }

        resetCoordinator.resetLocalStateForLinkedAccountMismatch()
        throw CloudLinkedAccountMismatchException(
            "Cloud account changed during sync. Local cloud identity was reset; sign in again."
        )
    }

    private fun observePersistedSyncStatus(): Flow<SyncStatusSnapshot?> {
        return combine(
            preferencesStore.observeCloudSettings(),
            database.syncStateDao().observeSyncStates()
        ) { cloudSettings, syncStates ->
            val workspaceId = cloudSettings.activeWorkspaceId ?: cloudSettings.linkedWorkspaceId ?: return@combine null
            syncStates.firstOrNull { syncState -> syncState.workspaceId == workspaceId }
                ?.toPersistedSyncStatusSnapshot(
                    installationId = cloudSettings.installationId,
                    restoreBlockedStatus = cloudSettings.cloudState.shouldRestoreBlockedSyncStatus()
                )
        }
    }

    private suspend fun loadPersistedSyncStatus(cloudSettings: CloudSettings): SyncStatusSnapshot? {
        val workspaceId = cloudSettings.activeWorkspaceId ?: cloudSettings.linkedWorkspaceId ?: return null
        val syncState = database.syncStateDao().loadSyncState(workspaceId = workspaceId) ?: return null
        return syncState.toPersistedSyncStatusSnapshot(
            installationId = cloudSettings.installationId,
            restoreBlockedStatus = cloudSettings.cloudState.shouldRestoreBlockedSyncStatus()
        )
    }
}

private data class PostAuthSyncState(val deferrals: Int, val pending: PendingPostAuthSync?)

private class PendingPostAuthSync(val owner: PracticeHistoryOwner) {
    val requestId: String = UUID.randomUUID().toString()
}

private data class PracticeHistoryOwner(
    val apiBaseUrl: String,
    val installationId: String,
    val userId: String,
    val workspaceId: String
)

private class CloudLinkedAccountMismatchException(
    message: String
) : IllegalStateException(message)

internal data class CloudSyncTarget(
    val workspaceId: String,
    val installationId: String,
    val session: CloudSyncSession,
    val authenticatedIdentity: CloudAuthenticatedAccountIdentity?
)

private fun sanitizeInMemorySyncStatus(
    snapshot: SyncStatusSnapshot,
    cloudState: CloudAccountState
): SyncStatusSnapshot {
    if (cloudState.shouldRestoreBlockedSyncStatus() || snapshot.status !is SyncStatus.Blocked) {
        return snapshot
    }

    return snapshot.copy(
        status = SyncStatus.Idle,
        lastErrorMessage = ""
    )
}

private fun credentialRecoveryBlockedSnapshot(
    recoveryState: CloudCredentialRecoveryState,
    lastSuccessfulSyncAtMillis: Long?
): SyncStatusSnapshot {
    return SyncStatusSnapshot(
        status = SyncStatus.Blocked(
            message = cloudCredentialRecoveryRequiredMessage,
            installationId = recoveryState.installationId
        ),
        lastSuccessfulSyncAtMillis = lastSuccessfulSyncAtMillis,
        lastErrorMessage = cloudCredentialRecoveryRequiredMessage
    )
}

private fun mergeSyncStatusSnapshots(
    inMemorySnapshot: SyncStatusSnapshot,
    persistedSnapshot: SyncStatusSnapshot?
): SyncStatusSnapshot {
    if (persistedSnapshot == null) {
        return inMemorySnapshot
    }

    return when (inMemorySnapshot.status) {
        SyncStatus.Idle -> persistedSnapshot
        SyncStatus.Syncing -> inMemorySnapshot.copy(
            lastSuccessfulSyncAtMillis = inMemorySnapshot.lastSuccessfulSyncAtMillis
                ?: persistedSnapshot.lastSuccessfulSyncAtMillis
        )

        is SyncStatus.Blocked -> inMemorySnapshot.copy(
            lastSuccessfulSyncAtMillis = inMemorySnapshot.lastSuccessfulSyncAtMillis
                ?: persistedSnapshot.lastSuccessfulSyncAtMillis
        )

        is SyncStatus.Failed -> inMemorySnapshot.copy(
            lastSuccessfulSyncAtMillis = inMemorySnapshot.lastSuccessfulSyncAtMillis
                ?: persistedSnapshot.lastSuccessfulSyncAtMillis
        )
    }
}

private fun SyncStateEntity.toPersistedSyncStatusSnapshot(
    installationId: String,
    restoreBlockedStatus: Boolean
): SyncStatusSnapshot {
    val persistedBlockedStatus = toPersistedBlockedStatus(installationId = installationId)
    val blockedStatus = if (restoreBlockedStatus) persistedBlockedStatus else null
    val lastErrorMessage = if (restoreBlockedStatus.not() && persistedBlockedStatus != null) "" else lastSyncError.orEmpty()
    return SyncStatusSnapshot(
        status = blockedStatus ?: SyncStatus.Idle,
        lastSuccessfulSyncAtMillis = lastSuccessfulSyncAtMillis,
        lastErrorMessage = lastErrorMessage
    )
}

private fun SyncStateEntity.toPersistedBlockedStatus(installationId: String): SyncStatus.Blocked? {
    if (blockedInstallationId != installationId) {
        return null
    }

    return SyncStatus.Blocked(
        message = lastSyncError ?: "Cloud sync is blocked for this installation.",
        installationId = installationId
    )
}

private fun CloudAccountState.shouldRestoreBlockedSyncStatus(): Boolean {
    return this == CloudAccountState.LINKED || this == CloudAccountState.GUEST
}
