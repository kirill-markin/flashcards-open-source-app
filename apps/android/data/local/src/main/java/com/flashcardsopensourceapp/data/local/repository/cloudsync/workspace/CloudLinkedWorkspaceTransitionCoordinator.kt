package com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace

import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapPullResponse
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapPushResponse
import com.flashcardsopensourceapp.data.local.cloud.sync.ReviewHistoryChangedEvent
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncLocalStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.model.sync.CloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudAccountDeletedException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.media.ReviewMediaAssetFile
import com.flashcardsopensourceapp.data.local.model.media.managedMediaAssetIdsReferencedByCardText
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceDeleteResult
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkSelection
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.repository.SyncBlockedException
import com.flashcardsopensourceapp.data.local.repository.cloudsync.account.CloudIdentityResetCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.isRemoteAccountDeletedError
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.AuthenticatedCloudSession
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudOperationCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.isCloudIdentityConflictError
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.CloudSyncSession
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.CloudWorkspaceForkRecoveryMode
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.androidClientPlatform
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.drainSourceCardReplay
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.refreshWorkspaceForkSource
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.runCloudSyncCore
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.syncBlockedExceptionFor
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import org.json.JSONObject

internal class MissingReplacementWorkspaceException(workspaceId: String, cause: CloudRemoteException) :
    IllegalStateException("Deletion succeeded, but replacement workspace '$workspaceId' was not found during bootstrap. ${cause.message}", cause)

private class ReplacementSyncGateway(private val remote: CloudRemoteGateway) : CloudRemoteGateway by remote {
    override suspend fun bootstrapPull(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        body: JSONObject
    ): RemoteBootstrapPullResponse = try {
        remote.bootstrapPull(apiBaseUrl, authorizationHeader, workspaceId, body)
    } catch (error: CloudRemoteException) {
        throw error.asMissingReplacement(workspaceId)
    }

    override suspend fun bootstrapPush(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        body: JSONObject
    ): RemoteBootstrapPushResponse = try {
        remote.bootstrapPush(apiBaseUrl, authorizationHeader, workspaceId, body)
    } catch (error: CloudRemoteException) {
        val missing = error.asMissingReplacement(workspaceId)
        val entries = body.getJSONArray("entries")
        if (entries.length() != 1 || entries.getJSONObject(0).getString("entityType") != "workspace_scheduler_settings") {
            throw error
        }
        throw missing
    }

    private fun CloudRemoteException.asMissingReplacement(workspaceId: String): MissingReplacementWorkspaceException {
        if (statusCode != 404 || errorCode != "WORKSPACE_NOT_FOUND") throw this
        return MissingReplacementWorkspaceException(workspaceId, this)
    }
}

internal class CloudLinkedWorkspaceTransitionCoordinator(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val remoteService: CloudRemoteGateway,
    private val syncLocalStore: SyncLocalStore,
    private val operationCoordinator: CloudOperationCoordinator,
    private val resetCoordinator: CloudIdentityResetCoordinator,
    private val loadReviewMediaAssetFile: suspend (String) -> ReviewMediaAssetFile,
    private val appVersion: String
) {
    suspend fun applyLinkedWorkspace(
        accountSnapshot: CloudAccountSnapshot,
        bearerToken: String,
        selectedWorkspace: CloudWorkspaceSummary,
        expectedEmpty: Boolean?
    ) {
        operationCoordinator.requireExclusiveOperation(operationName = "Linked workspace application")
        if (retainCurrentLinkedWorkspace(accountSnapshot = accountSnapshot, selectedWorkspace = selectedWorkspace)) {
            return
        }
        val remoteWorkspaceIsEmpty: Boolean = resolveRemoteWorkspaceEmptiness(
            userId = accountSnapshot.userId,
            bearerToken = bearerToken,
            selectedWorkspace = selectedWorkspace
        )
        check(expectedEmpty == null || remoteWorkspaceIsEmpty == expectedEmpty) {
            "Workspace '${selectedWorkspace.workspaceId}' changed during selection. Refresh the workspace list and try again."
        }
        commitWorkspaceMigration(accountSnapshot, selectedWorkspace, remoteWorkspaceIsEmpty)
    }

    suspend fun applyRecoveredGuestWorkspace(
        recovery: CloudCredentialRecoveryState,
        accountSnapshot: CloudAccountSnapshot,
        selectedWorkspace: CloudWorkspaceSummary
    ) {
        operationCoordinator.requireExclusiveOperation(operationName = "Guest workspace recovery")
        preferencesStore.runWithLocalOutboxWritesBlocked(
            reason = "Workspace recovery is finishing. Wait before changing cards."
        ) {
            val previous = preferencesStore.currentCloudSettings()
            prepareLinkedWorkspaceMigration(accountSnapshot, selectedWorkspace, remoteWorkspaceIsEmpty = true) {
                syncLocalStore.verifyMissingGuestReviewSource(recovery, selectedWorkspace.workspaceId)
            }
            syncLocalStore.recoverMissingGuestWorkspace(recovery, accountSnapshot, selectedWorkspace)
            finalizeLinkedWorkspaceMigration(accountSnapshot, selectedWorkspace, previous)
        }
    }

    suspend fun applyLinkedWorkspacePreservingLocalData(
        accountSnapshot: CloudAccountSnapshot,
        selectedWorkspace: CloudWorkspaceSummary
    ) {
        operationCoordinator.requireExclusiveOperation(operationName = "Linked workspace application")
        if (retainCurrentLinkedWorkspace(accountSnapshot = accountSnapshot, selectedWorkspace = selectedWorkspace)) {
            return
        }
        migrateLocalShellToLinkedWorkspace(
            accountSnapshot = accountSnapshot,
            selectedWorkspace = selectedWorkspace,
            remoteWorkspaceIsEmpty = true
        )
    }

    /** A replica owns no content, so it always replaces its local shell, even for an empty remote workspace. */
    suspend fun applyLinkedWorkspaceReplacingLocalShell(
        accountSnapshot: CloudAccountSnapshot,
        selectedWorkspace: CloudWorkspaceSummary
    ) {
        operationCoordinator.requireExclusiveOperation(operationName = "Linked workspace application")
        if (retainCurrentLinkedWorkspace(accountSnapshot = accountSnapshot, selectedWorkspace = selectedWorkspace)) {
            return
        }
        migrateLocalShellToLinkedWorkspace(
            accountSnapshot = accountSnapshot,
            selectedWorkspace = selectedWorkspace,
            remoteWorkspaceIsEmpty = false
        )
    }

    suspend fun syncSelectedWorkspace(
        authenticatedSession: AuthenticatedCloudSession,
        selectedWorkspace: CloudWorkspaceSummary
    ) {
        operationCoordinator.requireExclusiveOperation(operationName = "Linked workspace transition")
        requireTransitionInvariant(
            stage = "after prefs update",
            expectedWorkspaceId = selectedWorkspace.workspaceId
        )
        runInitialLinkedWorkspaceSync(
            authenticatedSession = authenticatedSession,
            workspaceId = selectedWorkspace.workspaceId
        )
        requireTransitionInvariant(
            stage = "after initial sync",
            expectedWorkspaceId = selectedWorkspace.workspaceId
        )
    }

    suspend fun applyConfirmedWorkspaceDeletion(
        authenticatedSession: AuthenticatedCloudSession,
        result: CloudWorkspaceDeleteResult
    ) {
        commitDeletedWorkspaceReplacement(
            authenticatedSession, result.deletedWorkspaceId, result.workspace, syncLocalStore::replaceDeletedWorkspaceShellInTransaction
        )
        syncLocalStore.requireBootstrapComplete(result.workspace.workspaceId)
        syncReplacement(authenticatedSession, result.workspace.workspaceId, ReplacementSyncGateway(remoteService))
    }

    suspend fun applyDeletedWorkspaceReplacement(
        authenticatedSession: AuthenticatedCloudSession,
        deletedWorkspaceId: String,
        replacementWorkspace: CloudWorkspaceSummary
    ) {
        commitDeletedWorkspaceReplacement(
            authenticatedSession, deletedWorkspaceId, replacementWorkspace, syncLocalStore::replaceMissingWorkspaceShellInTransaction
        )
        syncReplacement(authenticatedSession, replacementWorkspace.workspaceId, remoteService)
    }

    private suspend fun commitDeletedWorkspaceReplacement(
        authenticatedSession: AuthenticatedCloudSession,
        deletedWorkspaceId: String,
        replacementWorkspace: CloudWorkspaceSummary,
        replaceShell: suspend (String, CloudWorkspaceSummary) -> ReviewHistoryChangedEvent?
    ) {
        operationCoordinator.requireExclusiveOperation(operationName = "Deleted workspace replacement")
        val replacementWorkspaceId = replacementWorkspace.workspaceId
        check(replacementWorkspaceId != deletedWorkspaceId) {
            "The server returned deleted workspace '$deletedWorkspaceId' as its replacement."
        }
        withContext(NonCancellable) {
            val reviewHistoryChange = preferencesStore.commitLinkedWorkspaceSelection(
                accountSnapshot = authenticatedSession.accountSnapshot,
                workspaceId = replacementWorkspaceId
            ) { cloudSettings ->
                val localWorkspaceIds = database.workspaceDao().loadWorkspaces().map(WorkspaceEntity::workspaceId)
                val pointsToDeletedWorkspace = cloudSettings.activeWorkspaceId == null ||
                    cloudSettings.activeWorkspaceId == deletedWorkspaceId
                val canRepairSelection = localWorkspaceIds == listOf(replacementWorkspaceId) &&
                    cloudSettings.linkedWorkspaceId == deletedWorkspaceId &&
                    (pointsToDeletedWorkspace || cloudSettings.activeWorkspaceId == replacementWorkspaceId)
                if (canRepairSelection) {
                    return@commitLinkedWorkspaceSelection null
                }
                check(pointsToDeletedWorkspace &&
                    (cloudSettings.linkedWorkspaceId == null || cloudSettings.linkedWorkspaceId == deletedWorkspaceId) &&
                    (localWorkspaceIds.isEmpty() || localWorkspaceIds == listOf(deletedWorkspaceId))
                ) {
                    buildTransitionInvariantMessage(
                        stage = "before replacing deleted workspace '$deletedWorkspaceId'",
                        expectedWorkspaceId = replacementWorkspaceId,
                        localWorkspaceIds = localWorkspaceIds,
                        cloudSettings = cloudSettings
                    )
                }
                replaceShell(deletedWorkspaceId, replacementWorkspace)
            }
            reviewHistoryChange?.let(syncLocalStore::publishReviewHistoryChangedEvent)
        }
        preferencesStore.saveAccountPreferences(authenticatedSession.accountSnapshot.preferences)
        requireTransitionInvariant(
            stage = "after prefs update for delete",
            expectedWorkspaceId = replacementWorkspace.workspaceId
        )
    }

    private suspend fun syncReplacement(
        authenticatedSession: AuthenticatedCloudSession,
        workspaceId: String,
        syncGateway: CloudRemoteGateway
    ) {
        runInitialLinkedWorkspaceSync(authenticatedSession, workspaceId, syncGateway)
        requireTransitionInvariant(
            stage = "after initial sync for delete",
            expectedWorkspaceId = workspaceId
        )
    }

    suspend fun runInitialLinkedWorkspaceSync(
        authenticatedSession: AuthenticatedCloudSession,
        workspaceId: String
    ) = runInitialLinkedWorkspaceSync(authenticatedSession, workspaceId, remoteService)

    private suspend fun runInitialLinkedWorkspaceSync(
        authenticatedSession: AuthenticatedCloudSession,
        workspaceId: String,
        syncGateway: CloudRemoteGateway
    ) {
        operationCoordinator.requireExclusiveOperation(operationName = "Initial linked workspace sync")
        val cloudSettings = preferencesStore.requirePersistedCloudSettings()
        val localWorkspaceIds: List<String> = database.workspaceDao()
            .loadWorkspaces()
            .map(WorkspaceEntity::workspaceId)
        require(cloudSettings.cloudState == CloudAccountState.LINKED &&
            authenticatedSession.configuration == preferencesStore.currentServerConfiguration() &&
            authenticatedSession.accountSnapshot.userId == cloudSettings.linkedUserId &&
            cloudSettings.activeWorkspaceId == workspaceId && localWorkspaceIds == listOf(workspaceId)
        ) {
            "Initial linked workspace sync requires a linked cloud account."
        }
        require(cloudSettings.linkedWorkspaceId == workspaceId) {
            buildTransitionInvariantMessage(
                stage = "before initial sync",
                expectedWorkspaceId = workspaceId,
                localWorkspaceIds = localWorkspaceIds,
                cloudSettings = cloudSettings
            )
        }
        try {
            runCloudSyncCore(
                cloudSettings = cloudSettings,
                workspaceId = workspaceId,
                syncSession = CloudSyncSession(
                    apiBaseUrl = authenticatedSession.configuration.apiBaseUrl,
                    authorizationHeader = "Bearer ${authenticatedSession.credentials.idToken}",
                    accountSnapshot = authenticatedSession.accountSnapshot
                ),
                appVersion = appVersion,
                remoteService = syncGateway,
                preferencesStore = preferencesStore,
                syncLocalStore = syncLocalStore,
                workspaceForkRecoveryMode = CloudWorkspaceForkRecoveryMode.ENABLED
            )
        } catch (error: CancellationException) {
            throw error
        } catch (error: SyncBlockedException) {
            throw error
        } catch (error: Exception) {
            if (error is BoundCloudAccountDeletedException) throw error
            if (isRemoteAccountDeletedError(error)) {
                resetCoordinator.disconnectDeletedCloudIdentityPreservingLocalState(
                    authenticatedSession.configuration.apiBaseUrl, authenticatedSession.accountSnapshot.userId, cloudSettings.installationId
                )
                throw BoundCloudAccountDeletedException(error)
            }
            if (isCloudIdentityConflictError(error = error)) {
                throw syncBlockedExceptionFor(error = error)
            }
            syncLocalStore.markSyncFailure(
                workspaceId = workspaceId,
                errorMessage = error.message ?: "Cloud sync failed."
            )
            if (error is MissingReplacementWorkspaceException) throw error
            throw IllegalStateException(
                buildTransitionInvariantMessage(
                    stage = "initial sync failed",
                    expectedWorkspaceId = workspaceId,
                    localWorkspaceIds = database.workspaceDao().loadWorkspaces().map(WorkspaceEntity::workspaceId),
                    cloudSettings = preferencesStore.currentCloudSettings()
                ) + " Cause=${error.message ?: "Cloud sync failed."}",
                error
            )
        }
    }

    suspend fun requireTransitionInvariant(
        stage: String,
        expectedWorkspaceId: String
    ) {
        operationCoordinator.requireExclusiveOperation(operationName = "Linked workspace transition invariant")
        val cloudSettings: CloudSettings = preferencesStore.currentCloudSettings()
        val localWorkspaceIds: List<String> = database.workspaceDao()
            .loadWorkspaces()
            .map(WorkspaceEntity::workspaceId)
        require(localWorkspaceIds.size == 1) {
            buildTransitionInvariantMessage(
                stage = stage,
                expectedWorkspaceId = expectedWorkspaceId,
                localWorkspaceIds = localWorkspaceIds,
                cloudSettings = cloudSettings
            )
        }
        require(localWorkspaceIds.single() == expectedWorkspaceId) {
            buildTransitionInvariantMessage(
                stage = stage,
                expectedWorkspaceId = expectedWorkspaceId,
                localWorkspaceIds = localWorkspaceIds,
                cloudSettings = cloudSettings
            )
        }
        require(cloudSettings.linkedWorkspaceId == expectedWorkspaceId) {
            buildTransitionInvariantMessage(
                stage = stage,
                expectedWorkspaceId = expectedWorkspaceId,
                localWorkspaceIds = localWorkspaceIds,
                cloudSettings = cloudSettings
            )
        }
        require(cloudSettings.activeWorkspaceId == expectedWorkspaceId) {
            buildTransitionInvariantMessage(
                stage = stage,
                expectedWorkspaceId = expectedWorkspaceId,
                localWorkspaceIds = localWorkspaceIds,
                cloudSettings = cloudSettings
            )
        }
    }

    suspend fun retainConnectedAccount(accountSnapshot: CloudAccountSnapshot, selectedWorkspaceId: String) {
        operationCoordinator.requireExclusiveOperation(operationName = "Connected account reconciliation")
        val settings = preferencesStore.currentCloudSettings()
        check(settings.cloudState == CloudAccountState.LINKED && settings.linkedUserId == accountSnapshot.userId)
        val selected = accountSnapshot.workspaces.firstOrNull { it.workspaceId == settings.activeWorkspaceId }
            ?: throw com.flashcardsopensourceapp.data.local.model.cloud.CloudConnectionWorkspaceUnavailableException(selectedWorkspaceId)
        check(retainCurrentLinkedWorkspace(accountSnapshot, selected)) {
            "Connected account cannot replace the current offline workspace."
        }
    }

    suspend fun retainCurrentLinkedWorkspace(
        accountSnapshot: CloudAccountSnapshot,
        selectedWorkspace: CloudWorkspaceSummary
    ): Boolean {
        val settings = preferencesStore.requirePersistedCloudSettings()
        if (settings.cloudState != CloudAccountState.LINKED || settings.linkedUserId != accountSnapshot.userId ||
            settings.activeWorkspaceId != selectedWorkspace.workspaceId ||
            settings.linkedWorkspaceId != selectedWorkspace.workspaceId
        ) {
            return false
        }
        require(accountSnapshot.workspaces.any { workspace -> workspace.workspaceId == selectedWorkspace.workspaceId }) {
            "The preserved linked workspace is unavailable for this account. Start sign-in again."
        }
        requireTransitionInvariant(stage = "before linked credential replacement", expectedWorkspaceId = selectedWorkspace.workspaceId)
        preferencesStore.updateCloudSettings(
            cloudState = CloudAccountState.LINKED,
            linkedUserId = settings.linkedUserId,
            linkedWorkspaceId = settings.linkedWorkspaceId,
            linkedEmail = accountSnapshot.email,
            activeWorkspaceId = settings.activeWorkspaceId
        )
        preferencesStore.saveAccountPreferences(accountSnapshot.preferences)
        return true
    }

    private suspend fun migrateLocalShellToLinkedWorkspace(
        accountSnapshot: CloudAccountSnapshot,
        selectedWorkspace: CloudWorkspaceSummary,
        remoteWorkspaceIsEmpty: Boolean
    ): Unit = preferencesStore.runWithLocalOutboxWritesBlocked(
        reason = "Workspace linking is finishing. Wait for account linking to complete before changing cards."
    ) {
        commitWorkspaceMigration(accountSnapshot, selectedWorkspace, remoteWorkspaceIsEmpty)
    }

    private suspend fun commitWorkspaceMigration(
        accountSnapshot: CloudAccountSnapshot,
        selectedWorkspace: CloudWorkspaceSummary,
        remoteWorkspaceIsEmpty: Boolean
    ) {
        prepareLinkedWorkspaceMigration(
            accountSnapshot, selectedWorkspace, remoteWorkspaceIsEmpty, syncLocalStore::requireBootstrapComplete
        )
        val previous = preferencesStore.currentCloudSettings()
        if (previous.cloudState == CloudAccountState.LINKED && previous.linkedUserId == accountSnapshot.userId) {
            syncLocalStore.commitLinkedWorkspaceSwitch(accountSnapshot, selectedWorkspace, remoteWorkspaceIsEmpty)
        } else {
            syncLocalStore.commitInitialLinkedWorkspace(
                previous = previous,
                account = accountSnapshot,
                workspace = selectedWorkspace,
                remoteWorkspaceIsEmpty = remoteWorkspaceIsEmpty
            )
        }
        finalizeLinkedWorkspaceMigration(accountSnapshot, selectedWorkspace, previous)
    }

    private suspend fun prepareLinkedWorkspaceMigration(
        account: CloudAccountSnapshot,
        selectedWorkspace: CloudWorkspaceSummary,
        remoteWorkspaceIsEmpty: Boolean,
        verifySource: suspend (String) -> Unit
    ) {
        val sourceWorkspace = loadCurrentWorkspaceOrNull(database, preferencesStore) ?: return
        if (sourceWorkspace.workspaceId == selectedWorkspace.workspaceId) return
        verifySource(sourceWorkspace.workspaceId)
        check(!syncLocalStore.hasDispatchedCardReplay(sourceWorkspace.workspaceId) &&
            (preferencesStore.currentCloudSettings().cloudState != CloudAccountState.LINKED ||
                !syncLocalStore.hasReviewWorkspaceWritesToDrain(sourceWorkspace.workspaceId))
        ) { "Finish syncing workspace '${sourceWorkspace.workspaceId}' before moving its local data." }
        if (remoteWorkspaceIsEmpty) {
            preserveReferencedWorkspaceMediaAssets(
                database = database,
                sourceWorkspaceId = sourceWorkspace.workspaceId,
                destinationWorkspaceId = selectedWorkspace.workspaceId,
                loadReviewMediaAssetFile = loadReviewMediaAssetFile
            )
            syncLocalStore.recordLocalBootstrap(selectedWorkspace.workspaceId, account.userId)
        }
    }

    private suspend fun finalizeLinkedWorkspaceMigration(
        accountSnapshot: CloudAccountSnapshot,
        selectedWorkspace: CloudWorkspaceSummary,
        previous: CloudSettings
    ) {
        val wasSameAccount = previous.cloudState == CloudAccountState.LINKED && previous.linkedUserId == accountSnapshot.userId
        val newlyBoundGuideAccount = if (wasSameAccount) null else preferencesStore.firstCardAdditionAccount(
            preferencesStore.currentServerConfiguration().apiBaseUrl, accountSnapshot.userId
        )
        preferencesStore.seedNewlyBoundCardAdditionGuide(newlyBoundGuideAccount, accountSnapshot)
        preferencesStore.saveAccountPreferences(accountSnapshot.preferences)
        val localCurrentWorkspace: WorkspaceEntity = requireCurrentWorkspace(
            database = database,
            preferencesStore = preferencesStore,
            missingWorkspaceMessage = "Linked workspace is missing locally after cloud link."
        )
        check(localCurrentWorkspace.workspaceId == selectedWorkspace.workspaceId) {
            "Linked workspace '${selectedWorkspace.workspaceId}' did not become the current local workspace. " +
                "Local workspace='${localCurrentWorkspace.workspaceId}'."
        }
    }

    suspend fun verifyStudyForkBeforeSelection(
        session: AuthenticatedCloudSession,
        selection: CloudWorkspaceLinkSelection
    ): Boolean? {
        val settings = preferencesStore.requirePersistedCloudSettings()
        val linked = settings.cloudState == CloudAccountState.LINKED
        val source = loadCurrentWorkspaceOrNull(database, preferencesStore)?.workspaceId
        if (selection is CloudWorkspaceLinkSelection.Existing && selection.workspaceId == source) return null
        check(!linked || source != null) { "Cannot verify the linked source workspace before switching." }
        if (source == null) return true.takeIf { selection is CloudWorkspaceLinkSelection.CreateNew }
        val account = session.accountSnapshot
        check(session.configuration == preferencesStore.currentServerConfiguration() &&
            (!linked || settings.linkedUserId == account.userId)
        ) { "The server or account changed before checking workspace '$source'." }
        val replay = syncLocalStore.hasDispatchedCardReplay(source)
        if (!linked || !replay) syncLocalStore.requireBootstrapComplete(source)
        check(linked || !replay) { "Finish pending card replay in workspace '$source' before moving its local data." }
        val empty = when (selection) {
            is CloudWorkspaceLinkSelection.CreateNew -> true
            is CloudWorkspaceLinkSelection.Existing -> {
                val destination = requireNotNull(account.workspaces.singleOrNull { it.workspaceId == selection.workspaceId }) {
                    "Selected workspace '${selection.workspaceId}' is unavailable."
                }
                resolveRemoteWorkspaceEmptiness(account.userId, session.credentials.idToken, destination)
            }
        }
        if (!linked) {
            if (!empty) syncLocalStore.requireReplaceableOfflineWorkspace(source)
        } else if (empty || replay || syncLocalStore.hasReviewWorkspaceWritesToDrain(source)) {
            check(settings.activeWorkspaceId == source && settings.linkedWorkspaceId == source &&
                account.workspaces.any { it.workspaceId == source }
            ) { "Cannot verify access to source workspace '$source'. Refresh the workspace list and try again." }
            val host = session.configuration.apiBaseUrl
            val sync = CloudSyncSession(host, "Bearer ${session.credentials.idToken}", account)
            resetCoordinator.withAccountDeletionHandling(host, account.userId) {
                if (empty) {
                    refreshWorkspaceForkSource(settings, source, sync, appVersion, remoteService, preferencesStore, syncLocalStore)
                } else {
                    drainSourceCardReplay(settings, source, sync, appVersion, remoteService, preferencesStore, syncLocalStore)
                }
            }
            syncLocalStore.requireBootstrapComplete(source)
            check(!syncLocalStore.hasReviewWorkspaceWritesToDrain(source)) {
                "Finish syncing review actions in '$source' before switching workspaces."
            }
        }
        if (empty) syncLocalStore.verifyStudyFork(source, account)
        return empty
    }

    suspend fun resolveRemoteWorkspaceEmptiness(
        userId: String,
        bearerToken: String,
        selectedWorkspace: CloudWorkspaceSummary
    ): Boolean {
        val configuration: CloudServiceConfiguration = preferencesStore.currentServerConfiguration()
        return resetCoordinator.withAccountDeletionHandling(configuration.apiBaseUrl, userId) {
            remoteService.bootstrapPull(
                apiBaseUrl = configuration.apiBaseUrl,
                authorizationHeader = "Bearer $bearerToken",
                workspaceId = selectedWorkspace.workspaceId,
                body = JSONObject()
                    .put("mode", "pull")
                    .put("installationId", preferencesStore.currentCloudSettings().installationId)
                    .put("platform", androidClientPlatform)
                    .put("appVersion", appVersion)
                    .put("cursor", JSONObject.NULL)
                    .put("limit", 1)
                    .put("includeMediaAssets", true)
                    .put("includeReviewDeferrals", true)
            ).remoteIsEmpty
        }
    }
}

private fun buildTransitionInvariantMessage(
    stage: String,
    expectedWorkspaceId: String,
    localWorkspaceIds: List<String>,
    cloudSettings: CloudSettings
): String {
    return "Linked workspace transition invariant failed at stage '$stage'. " +
        "expectedWorkspaceId='$expectedWorkspaceId' " +
        "activeWorkspaceId='${cloudSettings.activeWorkspaceId}' " +
        "linkedWorkspaceId='${cloudSettings.linkedWorkspaceId}' " +
        "localWorkspaceIds=$localWorkspaceIds"
}

internal suspend fun preserveReferencedWorkspaceMediaAssets(
    database: AppDatabase,
    sourceWorkspaceId: String,
    destinationWorkspaceId: String,
    loadReviewMediaAssetFile: suspend (String) -> ReviewMediaAssetFile
) {
    val mediaAssetIds: List<String> = database.cardDao().loadCards(workspaceId = sourceWorkspaceId)
        .filter { card -> card.deletedAtMillis == null }
        .flatMapTo(destination = mutableSetOf()) { card ->
            managedMediaAssetIdsReferencedByCardText(
                frontText = card.frontText,
                backText = card.backText
            )
        }
        .sorted()
    for (mediaAssetId in mediaAssetIds) {
        try {
            val _ = loadReviewMediaAssetFile(mediaAssetId)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            throw IllegalStateException(
                "Cannot fork workspace '$sourceWorkspaceId' into '$destinationWorkspaceId': " +
                    "cannot preserve managed media asset '$mediaAssetId'. ${error.message}",
                error
            )
        }
    }
}
