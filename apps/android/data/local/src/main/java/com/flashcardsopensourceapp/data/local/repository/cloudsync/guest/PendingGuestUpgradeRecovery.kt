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
import com.flashcardsopensourceapp.data.local.model.ai.StoredGuestAiSession
import com.flashcardsopensourceapp.data.local.model.sync.CloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.AuthenticatedCloudSession
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudSignInReauthenticationRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudSourceRecoveryRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryReason
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeCompletion
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeDestinationUnavailableException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestTransferStage
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkContext
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspacePostAuthRoute
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkSelection
import com.flashcardsopensourceapp.data.local.model.cloud.StoredCloudCredentials
import com.flashcardsopensourceapp.data.local.model.cloud.isSameCloudService
import com.flashcardsopensourceapp.data.local.model.cloud.shouldRefreshCloudIdToken
import com.flashcardsopensourceapp.data.local.repository.SyncBlockedException
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.isCloudIdentityConflictError
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.CloudSyncSession
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.CloudWorkspaceForkRecoveryMode
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.runCloudSyncCore
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.syncBlockedExceptionFor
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
    onGuestCompletionFinished: () -> Unit,
    selectedSession: AuthenticatedCloudSession? = null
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
    val settingsBefore = preferencesStore.requirePersistedCloudSettings()
    val installationId = settingsBefore.installationId
    check(pendingGuestUpgradeState.configuration == preferencesStore.currentServerConfiguration()) {
        "The server changed while recovering guest sign-in."
    }
    if (pendingGuestUpgradeState.mergeLink == null && settingsBefore.cloudState != CloudAccountState.LINKED) {
        requireMergeSource(pendingGuestUpgradeState, database, preferencesStore, guestSessionStore)
    }
    try {
        preferencesStore.activeGuestTransfer.value = if (pendingGuestUpgradeState.completion == null) {
            CloudGuestTransferStage.TRANSFERRING
        } else {
            CloudGuestTransferStage.LOADING_WORKSPACE
        }
        val refreshedGuestUpgradeState = verifyPendingGuestDestination(
            pendingGuestUpgradeState = pendingGuestUpgradeState,
            preferencesStore = preferencesStore,
            remoteService = remoteService,
            selectedSession = selectedSession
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
    } catch (error: CloudRemoteException) {
        if (!isRemoteAccountDeletedError(error)) throw error
        val source = withContext(NonCancellable + Dispatchers.IO) {
            val current = requireNotNull(preferencesStore.loadPendingGuestUpgrade())
            val settings = preferencesStore.requirePersistedCloudSettings()
            check(current.configuration == preferencesStore.currentServerConfiguration() &&
                current.configuration == pendingGuestUpgradeState.configuration &&
                current.accountSnapshot.userId == pendingGuestUpgradeState.accountSnapshot.userId &&
                current.guestSession == pendingGuestUpgradeState.guestSession && current.mergeLink == pendingGuestUpgradeState.mergeLink &&
                current.selection == pendingGuestUpgradeState.selection && settings.installationId == installationId
            ) { "Guest transfer changed while processing account deletion." }
            if (settings.cloudState == CloudAccountState.LINKED) {
                check(settings.linkedUserId == current.accountSnapshot.userId &&
                    current.completion?.workspace?.workspaceId == settings.linkedWorkspaceId &&
                    settings.activeWorkspaceId == settings.linkedWorkspaceId && settings.linkedWorkspaceId != null
                ) { "The deleted account does not own the linked workspace." }
                disconnectDeletedBoundAccount(
                    resetCoordinator, error, current.configuration.apiBaseUrl, current.accountSnapshot.userId, installationId
                )
            }
            requireMergeSource(current, database, preferencesStore, guestSessionStore)
            if (current.completion != null || current.guestUpgradeMode == CloudGuestUpgradeMode.BOUND) {
                // The server already retired or bound the source, even if Room still says GUEST.
                disconnectDeletedBoundAccount(
                    resetCoordinator, error, current.configuration.apiBaseUrl, current.guestSession.userId, installationId
                )
            }
            current
        }
        // Deletion precedes replay lookup. A missing completion cannot prove the guest survived.
        if (!verifyOriginalGuestAccount(source.guestSession, source.configuration, remoteService, resetCoordinator)) {
            resetCoordinator.preserveUnverifiedGuestTransfer(source.guestSession, source, syncLocalStore)
            throw BoundCloudAccountDeletedException(error)
        }
        withContext(NonCancellable + Dispatchers.IO) {
            restoreUnappliedMergeSource(source, database, preferencesStore, guestSessionStore)
            preferencesStore.clearCredentials()
        }
        throw BoundCloudAccountDeletedException(error)
    } finally {
        preferencesStore.activeGuestTransfer.value = null
    }
}

internal suspend fun verifyOriginalGuestAccount(
    guest: StoredGuestAiSession,
    configuration: CloudServiceConfiguration,
    remoteService: CloudRemoteGateway,
    resetCoordinator: CloudIdentityResetCoordinator
): Boolean {
    val account = try {
        resetCoordinator.withAccountDeletionHandling(configuration.apiBaseUrl, guest.userId) {
            remoteService.fetchCloudAccount(configuration.apiBaseUrl, "Guest ${guest.guestToken}")
        }
    } catch (failure: IOException) {
        throw BoundWorkspaceNetworkUnavailableException(failure)
    } catch (failure: CloudRemoteException) {
        // A 410 without a verified local owner cannot authorize a purge.
        if (isRemoteAccountDeletedError(failure) ||
            failure.statusCode == 401 && failure.errorCode == "GUEST_AUTH_INVALID"
        ) return false
        throw BoundWorkspaceNetworkUnavailableException(failure)
    }
    check(account.userId == guest.userId && account.workspaces.any { it.workspaceId == guest.workspaceId } &&
        (account.authenticatedIdentity == null || account.authenticatedIdentity.canonicalAccountId == guest.userId)
    ) { "The original guest account or workspace could not be verified." }
    return true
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
    syncLocalStore.commitGuestUpgrade(confirmed)
    requireGuestUpgradeTransitionInvariant(database, preferencesStore, workspace.workspaceId)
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

private suspend fun requireBoundCloudLinkInstallation(
    preferencesStore: CloudPreferencesStore,
    pending: PendingGuestUpgradeState,
    link: PendingBoundCloudLink
): CloudSettings {
    val settings = preferencesStore.requirePersistedCloudSettings()
    val guest = pending.guestSession
    check(settings.installationId == link.installationId && !guest.isAnalyticsOnly &&
        guest.workspaceId == link.sourceWorkspaceId && guest.userId == pending.accountSnapshot.userId &&
        isSameCloudService(guest.configurationMode, guest.apiBaseUrl, pending.configuration.mode, pending.configuration.apiBaseUrl) &&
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
    val guest = pending.guestSession
    // A legacy recovery blocks use of the guest for network requests. Its local credential
    // can still establish which guest owns an already selected transfer.
    preferencesStore.loadCloudCredentialRecoveryState()?.let { recovery ->
        check(recovery.reason == CloudCredentialRecoveryReason.LINKED_CREDENTIALS_MISSING &&
            recovery.previousCloudState == CloudAccountState.GUEST &&
            recovery.installationId == preferencesStore.currentCloudSettings().installationId &&
            recovery.linkedUserId == guest.userId && (recovery.activeWorkspaceId ?: recovery.linkedWorkspaceId) == guest.workspaceId &&
            isSameCloudService(recovery.configurationMode, recovery.apiBaseUrl, guest.configurationMode, guest.apiBaseUrl)
        ) { "A different account recovery is pending during guest sign-in." }
    }
    withContext(Dispatchers.IO) {
        val currentGuest = guestSessionStore.loadSession(guest.workspaceId, pending.configuration)
            ?: guestSessionStore.loadSession(null, pending.configuration)
        check(currentGuest == guest && !guest.isAnalyticsOnly) {
            "The verified guest session changed during guest sign-in."
        }
        check(preferencesStore.loadCredentials() == null) {
            "Another cloud credential is already stored for this installation."
        }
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
    return verified.copy(accountSnapshot = verified.requireDestinationAccount(snapshot)).also {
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
        when {
            error.isGuestUpgradeSessionRevoked() || error.isTerminalBoundCloudRefreshRejection() ->
                requireBoundCloudSignInAgain(preferencesStore, pending, error)
            isRemoteAccountDeletedError(error) -> disconnectDeletedBoundAccount(
                resetCoordinator, error, pending.configuration.apiBaseUrl, pending.accountSnapshot.userId,
                requireNotNull(pending.boundCloudLink).installationId
            )
            error.statusCode in setOf(408, 429, 500, 502, 503, 504) -> throw BoundWorkspaceNetworkUnavailableException(error)
            else -> throw error
        }
    }
}

internal class BoundWorkspaceNetworkUnavailableException(cause: Throwable) : IOException(cause.message, cause)

internal suspend fun disconnectDeletedBoundAccount(
    resetCoordinator: CloudIdentityResetCoordinator,
    error: CloudRemoteException,
    apiBaseUrl: String,
    userId: String,
    installationId: String
): Nothing {
    resetCoordinator.disconnectDeletedCloudIdentityPreservingLocalState(apiBaseUrl, userId, installationId)
    throw BoundCloudAccountDeletedException(error)
}

internal fun PendingGuestUpgradeState.requireDestinationAccount(snapshot: CloudAccountSnapshot): CloudAccountSnapshot {
    val expected = accountSnapshot.userId
    require(snapshot.userId == expected || snapshot.authenticatedIdentity?.linkedAccountIds?.contains(expected) == true) {
        "Sign in with the same account to finish linking this workspace."
    }
    return snapshot.copy(userId = expected)
}

private suspend fun verifyPendingGuestDestination(
    pendingGuestUpgradeState: PendingGuestUpgradeState,
    preferencesStore: CloudPreferencesStore,
    remoteService: CloudRemoteGateway,
    selectedSession: AuthenticatedCloudSession?
): PendingGuestUpgradeState {
    // Keep membership from the verified selection. A replay with its original bearer is already
    // authorized by the staged selection, and /complete itself verifies the destination.
    if (selectedSession != null) {
        check(selectedSession.configuration == pendingGuestUpgradeState.configuration &&
            selectedSession.credentials == pendingGuestUpgradeState.credentials)
        return pendingGuestUpgradeState.copy(
            accountSnapshot = pendingGuestUpgradeState.requireDestinationAccount(selectedSession.accountSnapshot)
        )
    }
    val refresh = shouldRefreshCloudIdToken(pendingGuestUpgradeState.credentials.idTokenExpiresAtMillis, System.currentTimeMillis())
    val replayingSelection = pendingGuestUpgradeState.mergeLink != null && pendingGuestUpgradeState.completion == null
    val applyingLegacyCompletion = pendingGuestUpgradeState.mergeLink == null && pendingGuestUpgradeState.completion != null
    if (!refresh && (replayingSelection || applyingLegacyCompletion)) {
        return pendingGuestUpgradeState
    }
    val refreshed = if (!refresh) pendingGuestUpgradeState else withContext(NonCancellable) {
        val credentials = try {
            remoteService.refreshIdToken(
                refreshToken = pendingGuestUpgradeState.credentials.refreshToken,
                authBaseUrl = pendingGuestUpgradeState.configuration.authBaseUrl
            )
        } catch (error: CloudRemoteException) {
            if (!error.isTerminalBoundCloudRefreshRejection() && !error.isGuestUpgradeSessionRevoked()) throw error
            requireSelectedGuestUpgradeSignInAgain(preferencesStore, pendingGuestUpgradeState, error)
        }
        // Rotation spends the refresh token. Keep the expired bearer until /me has verified its replacement.
        withContext(Dispatchers.IO) {
            check(preferencesStore.loadPendingGuestUpgrade() == pendingGuestUpgradeState)
            preferencesStore.savePendingGuestUpgrade(pendingGuestUpgradeState.copy(
                credentials = pendingGuestUpgradeState.credentials.copy(refreshToken = credentials.refreshToken)
            ))
        }
        pendingGuestUpgradeState.copy(credentials = credentials)
    }
    val refreshedAccountSnapshot: CloudAccountSnapshot = try {
        fetchCloudAccount(
            credentials = refreshed.credentials,
            configuration = pendingGuestUpgradeState.configuration,
            remoteService = remoteService
        )
    } catch (error: IOException) {
        throw BoundWorkspaceNetworkUnavailableException(error)
    } catch (error: CloudRemoteException) {
        if (error.statusCode in setOf(408, 429, 500, 502, 503, 504)) throw BoundWorkspaceNetworkUnavailableException(error)
        if (!error.isGuestUpgradeSessionRevoked()) throw error
        requireSelectedGuestUpgradeSignInAgain(preferencesStore, refreshed, error)
    }
    val verified = refreshed.copy(accountSnapshot = refreshed.requireDestinationAccount(refreshedAccountSnapshot))
    if (refresh) withContext(NonCancellable + Dispatchers.IO) {
        val saved = requireNotNull(preferencesStore.loadPendingGuestUpgrade())
        check(saved.copy(credentials = pendingGuestUpgradeState.credentials) == pendingGuestUpgradeState &&
            saved.credentials.refreshToken == verified.credentials.refreshToken)
        preferencesStore.savePendingGuestUpgrade(verified)
        val selection = verified.selection
        if (selection is CloudWorkspaceLinkSelection.Existing && selection.discardDemoOnly && verified.selectedSocialAttemptId == null) {
            preferencesStore.rememberEmailLinkRefresh(
                verified.configuration, preferencesStore.currentCloudSettings().installationId, verified.accountSnapshot.userId,
                pendingGuestUpgradeState.credentials, verified.credentials
            )
        }
    }
    return verified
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
    val settings = preferencesStore.requirePersistedCloudSettings()
    val guest = pending.guestSession
    check(settings.installationId == link.installationId && guest.workspaceId == link.sourceWorkspaceId &&
        !guest.isAnalyticsOnly && guest.userId.isNotBlank() && guest.userId != pending.accountSnapshot.userId &&
        isSameCloudService(guest.configurationMode, guest.apiBaseUrl, pending.configuration.mode, pending.configuration.apiBaseUrl) &&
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
    if (pendingGuestUpgradeState.completion == null) {
        syncLocalStore.verifyDrainedGuestWorkspace(pendingGuestUpgradeState.guestSession)
    }
    val completion: CloudGuestUpgradeCompletion = completePendingGuestUpgradeIfNeeded(
        database = database,
        guestSessionStore = guestSessionStore,
        preferencesStore = preferencesStore,
        remoteService = remoteService,
        pendingGuestUpgradeState = pendingGuestUpgradeState,
        onGuestCompletionStarted = onGuestCompletionStarted,
        onGuestCompletionFinished = onGuestCompletionFinished
    )
    preferencesStore.activeGuestTransfer.value = CloudGuestTransferStage.LOADING_WORKSPACE
    currentCoroutineContext().ensureActive()
    syncLocalStore.commitGuestUpgrade(pendingGuestUpgradeState.copy(completion = completion))
    requireGuestUpgradeTransitionInvariant(database, preferencesStore, completion.workspace.workspaceId)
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

private suspend fun restoreUnappliedMergeSource(
    pending: PendingGuestUpgradeState,
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    guestSessionStore: GuestAiSessionStore
) {
    val current = requireNotNull(preferencesStore.loadPendingGuestUpgrade())
    val settings = preferencesStore.requirePersistedCloudSettings()
    check(settings.cloudState == CloudAccountState.GUEST && current.completion == null &&
        current.guestUpgradeMode == CloudGuestUpgradeMode.MERGE_REQUIRED &&
        current.guestSession.userId != current.accountSnapshot.userId &&
        current.accountSnapshot.userId == pending.accountSnapshot.userId &&
        current.copy(accountSnapshot = pending.accountSnapshot) == pending
    ) { "Cannot release a different guest transfer or an already linked workspace." }
    requireMergeSource(current, database, preferencesStore, guestSessionStore)
    restoreGuestIdentity(database, preferencesStore, current.guestSession)
}

private suspend fun requireMergeSource(
    current: PendingGuestUpgradeState,
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    guestSessionStore: GuestAiSessionStore
) {
    if (current.mergeLink != null) {
        requireSelectedGuestUpgradeSource(database, preferencesStore, guestSessionStore, current)
    } else {
        // A legacy selection has no installation proof of its own. It cannot supply a missing owner.
        val settings = preferencesStore.requirePersistedCloudSettings()
        val guest = current.guestSession
        val local = requireNotNull(database.workspaceDao().loadWorkspaces().singleOrNull()).workspaceId
        check(settings.cloudState == CloudAccountState.GUEST && settings.linkedUserId == guest.userId &&
            (settings.activeWorkspaceId ?: settings.linkedWorkspaceId) == guest.workspaceId &&
            (settings.linkedWorkspaceId == null || settings.linkedWorkspaceId == guest.workspaceId) &&
            (local == guest.workspaceId || local == current.completion?.workspace?.workspaceId) &&
            (current.guestUpgradeMode == CloudGuestUpgradeMode.BOUND) == (guest.userId == current.accountSnapshot.userId) &&
            isSameCloudService(guest.configurationMode, guest.apiBaseUrl, current.configuration.mode, current.configuration.apiBaseUrl) &&
            current.configuration == preferencesStore.currentServerConfiguration()
        ) { "Cannot verify the original local guest for this selection." }
        requirePendingGuestUpgradeGuestSession(preferencesStore, guestSessionStore, current)
    }
}

private suspend fun completePendingGuestUpgradeIfNeeded(
    database: AppDatabase,
    guestSessionStore: GuestAiSessionStore,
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
            restoreUnappliedMergeSource(pendingGuestUpgradeState, database, preferencesStore, guestSessionStore)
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
                restoreUnappliedMergeSource(pendingGuestUpgradeState, database, preferencesStore, guestSessionStore)
                preferencesStore.socialAuthStore.clearRejectedDemoOnlyUpgrade(pendingGuestUpgradeState)
                preferencesStore.clearPendingGuestUpgrade()
            }
        }
        throw error
    }
    withContext(NonCancellable + Dispatchers.IO) {
        val current = requireNotNull(preferencesStore.loadPendingGuestUpgrade())
        check(current.accountSnapshot.userId == pendingGuestUpgradeState.accountSnapshot.userId &&
            current.copy(accountSnapshot = pendingGuestUpgradeState.accountSnapshot) == pendingGuestUpgradeState
        ) { "The saved guest transfer changed before recording completion." }
        preferencesStore.savePendingGuestUpgrade(
            pendingGuestUpgradeState = pendingGuestUpgradeState.copy(completion = completion)
        )
    }
    onGuestCompletionFinished()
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
                accountSnapshot = pendingGuestUpgradeState.accountSnapshot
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
        if (error is BoundCloudAccountDeletedException || isRemoteAccountDeletedError(error)) throw error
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
