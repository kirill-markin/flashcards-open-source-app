package com.flashcardsopensourceapp.data.local.repository.cloudsync.guest

import com.flashcardsopensourceapp.data.local.ai.store.GuestAiSessionStore
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestUpgradeState
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncLocalStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.model.sync.CloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeCompletion
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeDestinationUnavailableException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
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
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext

internal suspend fun resumePendingGuestUpgradeRecoveryIfNeeded(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    remoteService: CloudRemoteGateway,
    syncLocalStore: SyncLocalStore,
    guestSessionStore: GuestAiSessionStore,
    appVersion: String,
    onGuestCompletionStarted: () -> Unit,
    onGuestCompletionFinished: () -> Unit
): CloudWorkspaceSummary? {
    val pendingGuestUpgradeState: PendingGuestUpgradeState =
        withContext(Dispatchers.IO) { preferencesStore.loadPendingGuestUpgrade() } ?: return null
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

    val refreshedCredentials: StoredCloudCredentials = remoteService.refreshIdToken(
        refreshToken = pendingGuestUpgradeState.credentials.refreshToken,
        authBaseUrl = pendingGuestUpgradeState.configuration.authBaseUrl
    )
    val refreshedAccountSnapshot: CloudAccountSnapshot = fetchCloudAccount(
        credentials = refreshedCredentials,
        configuration = pendingGuestUpgradeState.configuration,
        remoteService = remoteService
    )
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
