package com.flashcardsopensourceapp.data.local.repository.cloudsync.guest

import com.flashcardsopensourceapp.data.local.ai.store.GuestAiSessionStore
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.CloudSocialGuestBinding
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestMergeLink
import com.flashcardsopensourceapp.data.local.cloud.PendingBoundCloudLink
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestUpgradeState
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncLocalStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.model.sync.CloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudSignInReauthenticationRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudSourceRecoveryRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeCompletion
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeDestinationUnavailableException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkContext
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspacePostAuthRoute
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkSelection
import com.flashcardsopensourceapp.data.local.model.cloud.StoredCloudCredentials
import com.flashcardsopensourceapp.data.local.model.cloud.shouldRefreshCloudIdToken
import com.flashcardsopensourceapp.data.local.repository.SyncBlockedException
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.isCloudIdentityConflictError
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.CloudSyncSession
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.CloudWorkspaceForkRecoveryMode
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.runCloudSyncCore
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.syncBlockedExceptionFor
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.requireCurrentWorkspace
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.toGuestUpgradeSelection
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudAccountDeletedException
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudSourceRecovery
import com.flashcardsopensourceapp.data.local.repository.cloudsync.account.CloudIdentityResetCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.isRemoteAccountDeletedError
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext

internal suspend fun resumePendingGuestUpgradeRecoveryIfNeeded(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    remoteService: CloudRemoteGateway,
    syncLocalStore: SyncLocalStore,
    guestSessionStore: GuestAiSessionStore,
    resetCoordinator: CloudIdentityResetCoordinator,
    appVersion: String,
    onGuestCompletionStarted: () -> Unit,
    onGuestCompletionFinished: () -> Unit
): CloudWorkspaceSummary? {
    val pendingGuestUpgradeState: PendingGuestUpgradeState =
        withContext(Dispatchers.IO) { preferencesStore.loadPendingGuestUpgrade() } ?: return null
    if (pendingGuestUpgradeState.requiresReauthentication || pendingGuestUpgradeState.mergeLink != null) {
        requireSelectedGuestUpgradeSource(database, preferencesStore, guestSessionStore, pendingGuestUpgradeState)
        if (pendingGuestUpgradeState.requiresReauthentication) {
            throw BoundCloudSignInReauthenticationRequiredException(null)
        }
    }
    pendingGuestUpgradeState.boundCloudLink?.let { boundLink ->
        return finalizePendingBoundCloudLink(
            database, preferencesStore, remoteService, syncLocalStore, guestSessionStore,
            resetCoordinator, pendingGuestUpgradeState, boundLink
        )
    }
    val refreshedGuestUpgradeState: PendingGuestUpgradeState = refreshPendingGuestUpgradeCredentialsIfNeeded(
        pendingGuestUpgradeState = pendingGuestUpgradeState,
        preferencesStore = preferencesStore,
        remoteService = remoteService
    )
    return finalizePendingGuestUpgradeRecovery(
        database = database,
        preferencesStore = preferencesStore,
        syncLocalStore = syncLocalStore,
        guestSessionStore = guestSessionStore,
        remoteService = remoteService,
        pendingGuestUpgradeState = refreshedGuestUpgradeState,
        appVersion = appVersion,
        onGuestCompletionStarted = onGuestCompletionStarted,
        onGuestCompletionFinished = onGuestCompletionFinished
    )
}

private suspend fun finalizePendingBoundCloudLink(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    remoteService: CloudRemoteGateway,
    syncLocalStore: SyncLocalStore,
    guestSessionStore: GuestAiSessionStore,
    resetCoordinator: CloudIdentityResetCoordinator,
    pending: PendingGuestUpgradeState,
    boundLink: PendingBoundCloudLink
): CloudWorkspaceSummary? {
    val settings = requireBoundCloudLinkInstallation(preferencesStore, pending, boundLink)
    val sourceId = boundLink.sourceWorkspaceId
    val isLinked = boundLink.sourceConfirmed && settings.cloudState == CloudAccountState.LINKED &&
        settings.linkedUserId == pending.accountSnapshot.userId &&
        settings.activeWorkspaceId == sourceId && settings.linkedWorkspaceId == sourceId
    if (!isLinked) requirePendingBoundCloudLinkSource(database, preferencesStore, guestSessionStore, pending)
    if (boundLink.selectionReleased) return null

    val confirmed = if (boundLink.sourceConfirmed) pending else confirmPendingBoundSourceSelection(
        preferencesStore, remoteService, resetCoordinator, pending
    )
    val workspace = requireNotNull(confirmed.completion).workspace
    val snapshot = confirmed.accountSnapshot
    currentCoroutineContext().ensureActive()
    val linkedWorkspace = syncLocalStore.bindGuestUpgradeToLinkedWorkspace(workspace)
    finalizeGuestUpgradeLinkedWorkspaceMigration(
        database, preferencesStore, snapshot, workspace, linkedWorkspace,
        "Linked workspace is missing locally after bound sign-in."
    )
    val guideAccount = preferencesStore.firstCardAdditionAccount(confirmed.configuration.apiBaseUrl, snapshot.userId)
    preferencesStore.seedNewlyBoundCardAdditionGuide(guideAccount, snapshot)
    preferencesStore.saveAccountPreferences(snapshot.preferences)
    withContext(Dispatchers.IO) {
        if (preferencesStore.loadCredentials() == null) preferencesStore.saveCredentials(confirmed.credentials)
        preferencesStore.clearCloudCredentialRecoveryState()
        preferencesStore.socialAuthStore.retainCompletedGuestUpgrade(boundLink.installationId, confirmed, workspace)
        guestSessionStore.clearMatchingSession(confirmed.guestSession)
        preferencesStore.clearPendingGuestUpgrade()
    }
    return workspace
}

internal fun boundSourceLinkContext(
    credentials: StoredCloudCredentials,
    snapshot: CloudAccountSnapshot,
    sourceWorkspaceId: String,
    preferredWorkspaceId: String?
): CloudWorkspaceLinkContext {
    val workspaces = snapshot.workspaces.filter { it.workspaceId == sourceWorkspaceId && it.isVisible }
    return CloudWorkspaceLinkContext(
        userId = snapshot.userId,
        email = snapshot.email,
        credentials = credentials,
        workspaces = workspaces,
        postAuthRoute = CloudWorkspacePostAuthRoute.NONE,
        guestUpgradeMode = CloudGuestUpgradeMode.BOUND,
        preferredWorkspaceId = preferredWorkspaceId?.takeIf { workspaces.isNotEmpty() },
        boundSourceRecovery = BoundCloudSourceRecovery.KEEP_LOCAL_WORKSPACE.takeIf { workspaces.isEmpty() }
    )
}

internal fun PendingGuestUpgradeState.boundRecoveryLinkContext(): CloudWorkspaceLinkContext =
    boundSourceLinkContext(credentials, accountSnapshot, requireNotNull(boundCloudLink).sourceWorkspaceId, null)

internal suspend fun requirePendingBoundCloudLinkSource(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    guestSessionStore: GuestAiSessionStore,
    pending: PendingGuestUpgradeState
) {
    val link = requireNotNull(pending.boundCloudLink)
    check(requireBoundCloudLinkInstallation(preferencesStore, pending, link).isBoundSourceGuest(pending, link) &&
        database.workspaceDao().loadWorkspaces().singleOrNull()?.workspaceId == link.sourceWorkspaceId) {
        "The local guest workspace changed during bound sign-in."
    }
    requirePendingGuestUpgradeGuestSession(preferencesStore, guestSessionStore, pending)
}

private fun requireBoundCloudLinkInstallation(
    preferencesStore: CloudPreferencesStore,
    pending: PendingGuestUpgradeState,
    link: PendingBoundCloudLink
): CloudSettings {
    val settings = preferencesStore.currentCloudSettings()
    check(settings.installationId == link.installationId &&
        preferencesStore.currentServerConfiguration() == pending.configuration) {
        "The installation or server changed during bound sign-in."
    }
    return settings
}

private fun CloudSettings.isBoundSourceGuest(pending: PendingGuestUpgradeState, link: PendingBoundCloudLink): Boolean {
    val guest = pending.guestSession
    return cloudState == CloudAccountState.GUEST && activeWorkspaceId == link.sourceWorkspaceId &&
        (linkedUserId == null || linkedUserId == guest.userId) &&
        (linkedWorkspaceId == null || linkedWorkspaceId == guest.workspaceId)
}

private suspend fun requirePendingGuestUpgradeGuestSession(
    preferencesStore: CloudPreferencesStore,
    guestSessionStore: GuestAiSessionStore,
    pending: PendingGuestUpgradeState
) {
    val currentGuest = loadActiveGuestSessionOrNull(preferencesStore, guestSessionStore, pending.configuration)
    check(currentGuest == pending.guestSession && !currentGuest.isAnalyticsOnly) {
        "The verified guest session changed during guest sign-in."
    }
    check(withContext(Dispatchers.IO) { preferencesStore.loadCredentials() } == null) {
        "Another cloud credential is already stored for this installation."
    }
}

private suspend fun confirmPendingBoundSourceSelection(
    preferencesStore: CloudPreferencesStore,
    remoteService: CloudRemoteGateway,
    resetCoordinator: CloudIdentityResetCoordinator,
    pending: PendingGuestUpgradeState
): PendingGuestUpgradeState {
    val verified = readPendingBoundWorkspace(preferencesStore, remoteService, resetCoordinator, pending)
    val link = requireNotNull(verified.boundCloudLink)
    val sourceId = link.sourceWorkspaceId
    val workspace = try {
        if (verified.accountSnapshot.workspaces.none { it.isVisible && it.workspaceId == sourceId }) {
            releaseUnavailableBoundSource(preferencesStore, verified, IllegalStateException(
                "Original cloud workspace '$sourceId' is unavailable."
            ))
        }
        withPendingBoundCredential(preferencesStore, resetCoordinator, verified) {
            remoteService.selectWorkspace(verified.configuration.apiBaseUrl, verified.credentials.idToken, sourceId)
        }
    } catch (error: CloudRemoteException) {
        if (error.statusCode != 404 || error.errorCode != "WORKSPACE_NOT_FOUND") throw error
        releaseUnavailableBoundSource(preferencesStore, verified, error)
    }
    check(workspace.workspaceId == sourceId && workspace.isVisible) {
        "The server returned a different workspace during bound sign-in."
    }
    val confirmed = verified.copy(
        completion = CloudGuestUpgradeCompletion(workspace, reconciliation = null),
        boundCloudLink = link.copy(sourceConfirmed = true)
    )
    withContext(Dispatchers.IO) { preferencesStore.savePendingGuestUpgrade(confirmed) }
    return confirmed
}

private suspend fun releaseUnavailableBoundSource(
    preferencesStore: CloudPreferencesStore,
    pending: PendingGuestUpgradeState,
    cause: Throwable
): Nothing {
    val sourceId = requireNotNull(pending.boundCloudLink).sourceWorkspaceId
    val released = withContext(NonCancellable + Dispatchers.IO) {
        preferencesStore.releaseBoundGuestUpgradeSelection(pending.copy(
            accountSnapshot = pending.accountSnapshot.copy(
                workspaces = pending.accountSnapshot.workspaces.filterNot { it.workspaceId == sourceId }
            )
        ))
    }
    throw BoundCloudSourceRecoveryRequiredException(released.boundRecoveryLinkContext(), cause)
}

internal suspend fun readPendingBoundWorkspace(
    preferencesStore: CloudPreferencesStore,
    remoteService: CloudRemoteGateway,
    resetCoordinator: CloudIdentityResetCoordinator,
    pending: PendingGuestUpgradeState
): PendingGuestUpgradeState {
    suspend fun fetch(upgrade: PendingGuestUpgradeState): CloudAccountSnapshot =
        withPendingBoundCredential(preferencesStore, resetCoordinator, upgrade) {
            fetchCloudAccount(upgrade.credentials, upgrade.configuration, remoteService)
        }

    var verified = if (shouldRefreshCloudIdToken(pending.credentials.idTokenExpiresAtMillis, System.currentTimeMillis())) {
        refreshPendingBoundCredentials(preferencesStore, remoteService, resetCoordinator, pending)
    } else pending
    val snapshot = try {
        fetch(verified)
    } catch (error: CloudRemoteException) {
        if (error.statusCode != 401 || verified !== pending) throw error
        verified = refreshPendingBoundCredentials(preferencesStore, remoteService, resetCoordinator, pending)
        fetch(verified)
    }
    require(snapshot.userId == verified.accountSnapshot.userId) {
        "Cloud account changed during bound sign-in. Sign in with the original account to finish linking."
    }
    return verified.copy(accountSnapshot = snapshot).also {
        withContext(Dispatchers.IO) { preferencesStore.savePendingGuestUpgrade(it) }
    }
}

private suspend fun refreshPendingBoundCredentials(
    preferencesStore: CloudPreferencesStore,
    remoteService: CloudRemoteGateway,
    resetCoordinator: CloudIdentityResetCoordinator,
    pending: PendingGuestUpgradeState
): PendingGuestUpgradeState {
    return withContext(NonCancellable) {
        val credentials = withPendingBoundCredential(preferencesStore, resetCoordinator, pending) {
            remoteService.refreshIdToken(pending.credentials.refreshToken, pending.configuration.authBaseUrl)
        }
        val refreshed = pending.copy(credentials = credentials)
        withContext(Dispatchers.IO) { preferencesStore.saveRefreshedBoundGuestUpgrade(pending, refreshed) }
        refreshed
    }
}

private suspend fun <T> withPendingBoundCredential(
    preferencesStore: CloudPreferencesStore,
    resetCoordinator: CloudIdentityResetCoordinator,
    pending: PendingGuestUpgradeState,
    request: suspend () -> T
): T {
    return try {
        request()
    } catch (error: IOException) {
        currentCoroutineContext().ensureActive()
        throw BoundWorkspaceNetworkUnavailableException(error)
    } catch (error: CloudRemoteException) {
        currentCoroutineContext().ensureActive()
        when {
            error.isGuestUpgradeSessionRevoked() || error.isTerminalBoundCloudRefreshRejection() ->
                requireBoundCloudSignInAgain(preferencesStore, pending, error)
            isRemoteAccountDeletedError(error) -> disconnectDeletedBoundAccount(resetCoordinator, error)
            error.statusCode in setOf(408, 429, 500, 502, 503, 504) -> throw BoundWorkspaceNetworkUnavailableException(error)
            else -> throw error
        }
    }
}

internal class BoundWorkspaceNetworkUnavailableException(cause: Throwable) : IOException(cause.message, cause)

internal suspend fun disconnectDeletedBoundAccount(
    resetCoordinator: CloudIdentityResetCoordinator,
    error: CloudRemoteException
): Nothing {
    withContext(NonCancellable) { resetCoordinator.disconnectDeletedCloudIdentityPreservingLocalState() }
    throw BoundCloudAccountDeletedException(error)
}

private suspend fun refreshPendingGuestUpgradeCredentialsIfNeeded(
    pendingGuestUpgradeState: PendingGuestUpgradeState,
    preferencesStore: CloudPreferencesStore,
    remoteService: CloudRemoteGateway
): PendingGuestUpgradeState {
    if (
        shouldRefreshCloudIdToken(
            idTokenExpiresAtMillis = pendingGuestUpgradeState.credentials.idTokenExpiresAtMillis,
            nowMillis = System.currentTimeMillis()
        ).not()
    ) {
        return pendingGuestUpgradeState
    }
    return refreshPendingGuestUpgradeCredentials(pendingGuestUpgradeState, preferencesStore, remoteService)
}

private suspend fun refreshPendingGuestUpgradeCredentials(
    pendingGuestUpgradeState: PendingGuestUpgradeState,
    preferencesStore: CloudPreferencesStore,
    remoteService: CloudRemoteGateway
): PendingGuestUpgradeState {
    val refreshedCredentials: StoredCloudCredentials = try {
        remoteService.refreshIdToken(
            refreshToken = pendingGuestUpgradeState.credentials.refreshToken,
            authBaseUrl = pendingGuestUpgradeState.configuration.authBaseUrl
        )
    } catch (error: CloudRemoteException) {
        if (!error.isTerminalBoundCloudRefreshRejection() && !error.isGuestUpgradeSessionRevoked()) throw error
        requireSelectedGuestUpgradeSignInAgain(preferencesStore, pendingGuestUpgradeState, error)
    }
    val refreshedAccountSnapshot: CloudAccountSnapshot = try {
        fetchCloudAccount(
            credentials = refreshedCredentials,
            configuration = pendingGuestUpgradeState.configuration,
            remoteService = remoteService
        )
    } catch (error: CloudRemoteException) {
        if (!error.isGuestUpgradeSessionRevoked()) throw error
        requireSelectedGuestUpgradeSignInAgain(preferencesStore, pendingGuestUpgradeState, error)
    }
    require(refreshedAccountSnapshot.userId == pendingGuestUpgradeState.accountSnapshot.userId) {
        "Cloud account changed during pending guest upgrade recovery. Start sign-in again."
    }
    val refreshedGuestUpgradeState: PendingGuestUpgradeState = pendingGuestUpgradeState.copy(
        credentials = refreshedCredentials,
        accountSnapshot = refreshedAccountSnapshot
    )
    withContext(Dispatchers.IO) {
        preferencesStore.savePendingGuestUpgrade(pendingGuestUpgradeState = refreshedGuestUpgradeState)
    }
    return refreshedGuestUpgradeState
}

internal fun CloudRemoteException.isTerminalBoundCloudRefreshRejection(): Boolean =
    statusCode == 401 && (errorCode == "REFRESH_TOKEN_FAILED" || errorCode == "REFRESH_TOKEN_MISSING")

internal suspend fun requireBoundCloudSignInAgain(
    preferencesStore: CloudPreferencesStore,
    pending: PendingGuestUpgradeState,
    error: CloudRemoteException
): Nothing {
    withContext(NonCancellable + Dispatchers.IO) {
        val boundLink = requireNotNull(pending.boundCloudLink)
        preferencesStore.savePendingGuestUpgrade(pending.copy(boundCloudLink = boundLink.copy(requiresReauthentication = true)))
    }
    throw BoundCloudSignInReauthenticationRequiredException(error)
}

private suspend fun requireSelectedGuestUpgradeSignInAgain(
    preferencesStore: CloudPreferencesStore,
    pending: PendingGuestUpgradeState,
    error: CloudRemoteException
): Nothing {
    if (pending.boundCloudLink != null) requireBoundCloudSignInAgain(preferencesStore, pending, error)
    if (pending.guestUpgradeMode != CloudGuestUpgradeMode.MERGE_REQUIRED) throw error
    withContext(NonCancellable + Dispatchers.IO) {
        val settings = preferencesStore.currentCloudSettings()
        val link = pending.mergeLink ?: PendingGuestMergeLink(
            installationId = settings.installationId,
            sourceWorkspaceId = settings.activeWorkspaceId ?: pending.guestSession.workspaceId,
            socialAttemptId = preferencesStore.socialAuthStore.loadPending()?.takeIf {
                it.configuration == pending.configuration && it.installationId == settings.installationId &&
                    it.acceptedUserId == pending.accountSnapshot.userId && it.workspaceSelection == pending.selection &&
                    it.guestBinding == CloudSocialGuestBinding(pending.guestSession.userId, pending.guestSession.workspaceId)
            }?.localId,
            requiresReauthentication = false
        )
        preferencesStore.savePendingGuestUpgrade(pending.copy(mergeLink = link.copy(requiresReauthentication = true)))
    }
    throw BoundCloudSignInReauthenticationRequiredException(error)
}

internal suspend fun requireSelectedGuestUpgradeSource(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    guestSessionStore: GuestAiSessionStore,
    pending: PendingGuestUpgradeState
) {
    if (pending.boundCloudLink != null) {
        requirePendingBoundCloudLinkSource(database, preferencesStore, guestSessionStore, pending)
        return
    }
    val link = requireNotNull(pending.mergeLink)
    val settings = preferencesStore.currentCloudSettings()
    check(settings.installationId == link.installationId &&
        preferencesStore.currentServerConfiguration() == pending.configuration) {
        "The installation or server changed during guest merge."
    }
    val localWorkspaceId = database.workspaceDao().loadWorkspaces().singleOrNull()?.workspaceId
    val completionWorkspaceId = pending.completion?.workspace?.workspaceId
    if (settings.cloudState == CloudAccountState.LINKED) {
        check(completionWorkspaceId != null && settings.linkedUserId == pending.accountSnapshot.userId &&
            settings.activeWorkspaceId == completionWorkspaceId && settings.linkedWorkspaceId == completionWorkspaceId &&
            localWorkspaceId == completionWorkspaceId) {
            "The linked workspace changed during guest merge."
        }
        return
    }
    check(settings.cloudState == CloudAccountState.GUEST && settings.activeWorkspaceId == link.sourceWorkspaceId &&
        (settings.linkedUserId == null || settings.linkedUserId == pending.guestSession.userId) &&
        (settings.linkedWorkspaceId == null || settings.linkedWorkspaceId == pending.guestSession.workspaceId) &&
        (localWorkspaceId == link.sourceWorkspaceId || localWorkspaceId != null && localWorkspaceId == completionWorkspaceId)) {
        "The local guest workspace changed during guest merge."
    }
    requirePendingGuestUpgradeGuestSession(preferencesStore, guestSessionStore, pending)
}

internal fun PendingGuestUpgradeState.selectedGuestUpgradeLinkContext(): CloudWorkspaceLinkContext {
    val bound = boundCloudLink
    if (bound != null) {
        val context = boundRecoveryLinkContext()
        return if (bound.selectionReleased) context else context.copy(
            workspaces = listOf(requireNotNull(completion).workspace),
            boundSourceRecovery = null,
            retainedGuestUpgradeSelection = selection
        )
    }
    return CloudWorkspaceLinkContext(
        userId = accountSnapshot.userId,
        email = accountSnapshot.email,
        credentials = credentials,
        workspaces = accountSnapshot.workspaces,
        postAuthRoute = CloudWorkspacePostAuthRoute.NONE,
        guestUpgradeMode = guestUpgradeMode,
        preferredWorkspaceId = null,
        retainedGuestUpgradeSelection = selection
    )
}

private suspend fun fetchCloudAccount(
    credentials: StoredCloudCredentials,
    configuration: CloudServiceConfiguration,
    remoteService: CloudRemoteGateway
): CloudAccountSnapshot {
    return remoteService.fetchCloudAccount(
        apiBaseUrl = configuration.apiBaseUrl,
        authorizationHeader = "Bearer ${credentials.idToken}"
    )
}

/**
 * Pending guest upgrade state is written after guest sync has drained but
 * before backend completion. Recovery can replay backend completion and never
 * carries guest outbox rows into the linked workspace.
 */
private suspend fun finalizePendingGuestUpgradeRecovery(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    syncLocalStore: SyncLocalStore,
    guestSessionStore: GuestAiSessionStore,
    remoteService: CloudRemoteGateway,
    pendingGuestUpgradeState: PendingGuestUpgradeState,
    appVersion: String,
    onGuestCompletionStarted: () -> Unit,
    onGuestCompletionFinished: () -> Unit
): CloudWorkspaceSummary {
    val completion: CloudGuestUpgradeCompletion = completePendingGuestUpgradeIfNeeded(
        preferencesStore = preferencesStore,
        remoteService = remoteService,
        pendingGuestUpgradeState = pendingGuestUpgradeState,
        onGuestCompletionStarted = onGuestCompletionStarted,
        onGuestCompletionFinished = onGuestCompletionFinished
    )
    applyPendingGuestUpgradeLinkedWorkspace(
        database = database,
        preferencesStore = preferencesStore,
        syncLocalStore = syncLocalStore,
        pendingGuestUpgradeState = pendingGuestUpgradeState,
        completion = completion
    )
    preferencesStore.saveAccountPreferences(
        preferences = pendingGuestUpgradeState.accountSnapshot.preferences
    )
    withContext(Dispatchers.IO) {
        preferencesStore.saveCredentials(pendingGuestUpgradeState.credentials)
    }
    preferencesStore.clearCloudCredentialRecoveryState()
    preferencesStore.firstCardAdditionAccount(
        pendingGuestUpgradeState.configuration.apiBaseUrl, pendingGuestUpgradeState.accountSnapshot.userId
    )?.let { preferencesStore.markFirstCardAdditionRefreshPending(it) }
    requireNoPendingGuestUpgradeOutbox(
        syncLocalStore = syncLocalStore,
        workspaceId = completion.workspace.workspaceId
    )
    hydratePendingGuestUpgradeLinkedWorkspace(
        preferencesStore = preferencesStore,
        remoteService = remoteService,
        syncLocalStore = syncLocalStore,
        pendingGuestUpgradeState = pendingGuestUpgradeState,
        completion = completion,
        appVersion = appVersion
    )
    withContext(Dispatchers.IO) {
        preferencesStore.socialAuthStore.completeEmailSession(
            pendingGuestUpgradeState.configuration, pendingGuestUpgradeState.accountSnapshot.userId
        )
        // Retain the social result before startup recovery can discard its guest completion route.
        preferencesStore.socialAuthStore.retainCompletedGuestUpgrade(
            installationId = preferencesStore.currentCloudSettings().installationId,
            upgrade = pendingGuestUpgradeState,
            workspace = completion.workspace
        )
        guestSessionStore.clearAllSessions()
        preferencesStore.clearPendingGuestUpgrade()
    }
    return completion.workspace
}

private suspend fun completePendingGuestUpgradeIfNeeded(
    preferencesStore: CloudPreferencesStore,
    remoteService: CloudRemoteGateway,
    pendingGuestUpgradeState: PendingGuestUpgradeState,
    onGuestCompletionStarted: () -> Unit,
    onGuestCompletionFinished: () -> Unit
): CloudGuestUpgradeCompletion {
    val savedCompletion: CloudGuestUpgradeCompletion? = pendingGuestUpgradeState.completion
    if (savedCompletion != null) {
        return savedCompletion
    }

    onGuestCompletionStarted()
    val completion: CloudGuestUpgradeCompletion = try {
        remoteService.completeGuestUpgrade(
            apiBaseUrl = pendingGuestUpgradeState.configuration.apiBaseUrl,
            bearerToken = pendingGuestUpgradeState.credentials.idToken,
            guestToken = pendingGuestUpgradeState.guestSession.guestToken,
            selection = pendingGuestUpgradeState.selection.toGuestUpgradeSelection(),
            guestWorkspaceSyncedAndOutboxDrained = true,
            supportsDroppedEntities = pendingGuestUpgradeState.guestUpgradeMode == CloudGuestUpgradeMode.MERGE_REQUIRED
        )
    } catch (error: CloudGuestUpgradeDestinationUnavailableException) {
        withContext(NonCancellable + Dispatchers.IO) {
            preferencesStore.rejectGuestUpgradeDestination(pendingGuestUpgradeState, error.workspaceId)
        }
        if (pendingGuestUpgradeState.configuration != preferencesStore.currentServerConfiguration()) {
            throw error
        }
        throw error.withRecoveryCredentials(
            pendingGuestUpgradeState.accountSnapshot.userId,
            pendingGuestUpgradeState.credentials
        )
    } catch (error: CloudRemoteException) {
        if (error.isGuestUpgradeSessionRevoked()) {
            requireSelectedGuestUpgradeSignInAgain(preferencesStore, pendingGuestUpgradeState, error)
        }
        val selection = pendingGuestUpgradeState.selection
        if (selection is CloudWorkspaceLinkSelection.Existing && selection.discardDemoOnly &&
            error.statusCode == 409 && error.errorCode == "GUEST_UPGRADE_DEMO_ONLY_NOT_ELIGIBLE") {
            withContext(NonCancellable + Dispatchers.IO) {
                preferencesStore.socialAuthStore.clearRejectedDemoOnlyUpgrade(pendingGuestUpgradeState)
                preferencesStore.clearPendingGuestUpgrade()
            }
        }
        throw error
    }
    onGuestCompletionFinished()
    withContext(Dispatchers.IO) {
        preferencesStore.savePendingGuestUpgrade(
            pendingGuestUpgradeState = pendingGuestUpgradeState.copy(completion = completion)
        )
    }
    return completion
}

private suspend fun requireNoPendingGuestUpgradeOutbox(
    syncLocalStore: SyncLocalStore,
    workspaceId: String
) {
    val pendingOutboxCount: Int = syncLocalStore.countOutboxEntries(workspaceId = workspaceId)
    require(pendingOutboxCount == 0) {
        "Pending guest upgrade recovery cannot continue because linked workspace '$workspaceId' has " +
            "$pendingOutboxCount local outbox operation(s). Restart the app before making more local changes."
    }
}

private suspend fun hydratePendingGuestUpgradeLinkedWorkspace(
    preferencesStore: CloudPreferencesStore,
    remoteService: CloudRemoteGateway,
    syncLocalStore: SyncLocalStore,
    pendingGuestUpgradeState: PendingGuestUpgradeState,
    completion: CloudGuestUpgradeCompletion,
    appVersion: String
) {
    try {
        runCloudSyncCore(
            cloudSettings = preferencesStore.currentCloudSettings(),
            workspaceId = completion.workspace.workspaceId,
            syncSession = CloudSyncSession(
                apiBaseUrl = pendingGuestUpgradeState.configuration.apiBaseUrl,
                authorizationHeader = "Bearer ${pendingGuestUpgradeState.credentials.idToken}",
                userId = pendingGuestUpgradeState.accountSnapshot.userId
            ),
            appVersion = appVersion,
            remoteService = remoteService,
            preferencesStore = preferencesStore,
            syncLocalStore = syncLocalStore,
            workspaceForkRecoveryMode = CloudWorkspaceForkRecoveryMode.ENABLED
        )
    } catch (error: CancellationException) {
        throw error
    } catch (error: SyncBlockedException) {
        throw error
    } catch (error: Exception) {
        if (error is CloudRemoteException && error.isGuestUpgradeSessionRevoked()) {
            requireSelectedGuestUpgradeSignInAgain(
                preferencesStore, pendingGuestUpgradeState.copy(completion = completion), error
            )
        }
        if (isCloudIdentityConflictError(error = error)) {
            throw syncBlockedExceptionFor(error = error)
        }
        syncLocalStore.markSyncFailure(
            workspaceId = completion.workspace.workspaceId,
            errorMessage = error.message ?: "Cloud sync failed."
        )
        throw IllegalStateException(
            "Guest upgrade completed on the server, but Android could not hydrate linked workspace " +
                "'${completion.workspace.workspaceId}'. Check your connection and reopen the app to retry. " +
                "Cause=${error.message ?: "Cloud sync failed."}",
            error
        )
    }
}

private suspend fun applyPendingGuestUpgradeLinkedWorkspace(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    syncLocalStore: SyncLocalStore,
    pendingGuestUpgradeState: PendingGuestUpgradeState,
    completion: CloudGuestUpgradeCompletion
) {
    when (pendingGuestUpgradeState.guestUpgradeMode) {
        CloudGuestUpgradeMode.BOUND -> applyBoundGuestUpgradeLinkedWorkspace(
            database = database,
            preferencesStore = preferencesStore,
            syncLocalStore = syncLocalStore,
            accountSnapshot = pendingGuestUpgradeState.accountSnapshot,
            selectedWorkspace = completion.workspace
        )

        CloudGuestUpgradeMode.MERGE_REQUIRED -> applyDrainedMergeGuestUpgradeLinkedWorkspace(
            database = database,
            preferencesStore = preferencesStore,
            syncLocalStore = syncLocalStore,
            accountSnapshot = pendingGuestUpgradeState.accountSnapshot,
            selectedWorkspace = completion.workspace
        )
    }
}

private suspend fun applyBoundGuestUpgradeLinkedWorkspace(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    syncLocalStore: SyncLocalStore,
    accountSnapshot: CloudAccountSnapshot,
    selectedWorkspace: CloudWorkspaceSummary
) {
    val localLinkedWorkspace: WorkspaceEntity = syncLocalStore.bindGuestUpgradeToLinkedWorkspace(
        workspace = selectedWorkspace
    )
    finalizeGuestUpgradeLinkedWorkspaceMigration(
        database = database,
        preferencesStore = preferencesStore,
        accountSnapshot = accountSnapshot,
        selectedWorkspace = selectedWorkspace,
        localLinkedWorkspace = localLinkedWorkspace,
        missingWorkspaceMessage = "Linked workspace is missing locally after bound guest upgrade."
    )
}

/**
 * Merge-required upgrade drains guest sync before backend completion, so local
 * finalization discards the guest shell/outbox and hydrates the linked
 * workspace from remote cloud state already merged by the backend.
 */
private suspend fun applyDrainedMergeGuestUpgradeLinkedWorkspace(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    syncLocalStore: SyncLocalStore,
    accountSnapshot: CloudAccountSnapshot,
    selectedWorkspace: CloudWorkspaceSummary
) {
    val localLinkedWorkspace: WorkspaceEntity = loadAlreadyAppliedLinkedWorkspaceShellOrNull(
        database = database,
        selectedWorkspace = selectedWorkspace
    ) ?: syncLocalStore.migrateLocalShellToLinkedWorkspace(
        workspace = selectedWorkspace,
        remoteWorkspaceIsEmpty = false
    )
    finalizeGuestUpgradeLinkedWorkspaceMigration(
        database = database,
        preferencesStore = preferencesStore,
        accountSnapshot = accountSnapshot,
        selectedWorkspace = selectedWorkspace,
        localLinkedWorkspace = localLinkedWorkspace,
        missingWorkspaceMessage = "Linked workspace is missing locally after guest upgrade."
    )
}

private suspend fun loadAlreadyAppliedLinkedWorkspaceShellOrNull(
    database: AppDatabase,
    selectedWorkspace: CloudWorkspaceSummary
): WorkspaceEntity? {
    val localWorkspaces: List<WorkspaceEntity> = database.workspaceDao().loadWorkspaces()
    if (localWorkspaces.size != 1) {
        return null
    }

    val localWorkspace: WorkspaceEntity = localWorkspaces.single()
    if (localWorkspace.workspaceId != selectedWorkspace.workspaceId) {
        return null
    }

    val refreshedWorkspace: WorkspaceEntity = localWorkspace.copy(
        name = selectedWorkspace.name,
        createdAtMillis = selectedWorkspace.createdAtMillis
    )
    database.workspaceDao().updateWorkspace(workspace = refreshedWorkspace)
    return refreshedWorkspace
}

private suspend fun finalizeGuestUpgradeLinkedWorkspaceMigration(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    accountSnapshot: CloudAccountSnapshot,
    selectedWorkspace: CloudWorkspaceSummary,
    localLinkedWorkspace: WorkspaceEntity,
    missingWorkspaceMessage: String
) {
    check(localLinkedWorkspace.workspaceId == selectedWorkspace.workspaceId) {
        "Linked workspace migration produced an unexpected local workspace. " +
            "Expected='${selectedWorkspace.workspaceId}' Actual='${localLinkedWorkspace.workspaceId}'."
    }

    preferencesStore.updateCloudSettings(
        cloudState = CloudAccountState.LINKED,
        linkedUserId = accountSnapshot.userId,
        linkedWorkspaceId = selectedWorkspace.workspaceId,
        linkedEmail = accountSnapshot.email,
        activeWorkspaceId = selectedWorkspace.workspaceId
    )
    val localCurrentWorkspace: WorkspaceEntity = requireCurrentWorkspace(
        database = database,
        preferencesStore = preferencesStore,
        missingWorkspaceMessage = missingWorkspaceMessage
    )
    check(localCurrentWorkspace.workspaceId == selectedWorkspace.workspaceId) {
        "Linked workspace '${selectedWorkspace.workspaceId}' did not become the current local workspace. " +
            "Local workspace='${localCurrentWorkspace.workspaceId}'."
    }
    requireGuestUpgradeTransitionInvariant(
        database = database,
        preferencesStore = preferencesStore,
        expectedWorkspaceId = selectedWorkspace.workspaceId
    )
}

private suspend fun requireGuestUpgradeTransitionInvariant(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    expectedWorkspaceId: String
) {
    val cloudSettings: CloudSettings = preferencesStore.currentCloudSettings()
    val localWorkspaceIds: List<String> = database.workspaceDao()
        .loadWorkspaces()
        .map(WorkspaceEntity::workspaceId)
    require(localWorkspaceIds.size == 1) {
        buildGuestUpgradeTransitionInvariantMessage(
            expectedWorkspaceId = expectedWorkspaceId,
            localWorkspaceIds = localWorkspaceIds,
            cloudSettings = cloudSettings
        )
    }
    require(localWorkspaceIds.single() == expectedWorkspaceId) {
        buildGuestUpgradeTransitionInvariantMessage(
            expectedWorkspaceId = expectedWorkspaceId,
            localWorkspaceIds = localWorkspaceIds,
            cloudSettings = cloudSettings
        )
    }
    require(cloudSettings.linkedWorkspaceId == expectedWorkspaceId) {
        buildGuestUpgradeTransitionInvariantMessage(
            expectedWorkspaceId = expectedWorkspaceId,
            localWorkspaceIds = localWorkspaceIds,
            cloudSettings = cloudSettings
        )
    }
    require(cloudSettings.activeWorkspaceId == expectedWorkspaceId) {
        buildGuestUpgradeTransitionInvariantMessage(
            expectedWorkspaceId = expectedWorkspaceId,
            localWorkspaceIds = localWorkspaceIds,
            cloudSettings = cloudSettings
        )
    }
}

private fun buildGuestUpgradeTransitionInvariantMessage(
    expectedWorkspaceId: String,
    localWorkspaceIds: List<String>,
    cloudSettings: CloudSettings
): String {
    return "Pending guest upgrade recovery invariant failed. " +
        "expectedWorkspaceId='$expectedWorkspaceId' " +
        "activeWorkspaceId='${cloudSettings.activeWorkspaceId}' " +
        "linkedWorkspaceId='${cloudSettings.linkedWorkspaceId}' " +
        "localWorkspaceIds=$localWorkspaceIds"
}
