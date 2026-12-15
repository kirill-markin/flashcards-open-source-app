package com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace

import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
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
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.runCloudSyncCore
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.syncBlockedExceptionFor
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import org.json.JSONObject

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
        selectedWorkspace: CloudWorkspaceSummary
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
        migrateLocalShellToLinkedWorkspace(
            accountSnapshot = accountSnapshot,
            selectedWorkspace = selectedWorkspace,
            remoteWorkspaceIsEmpty = remoteWorkspaceIsEmpty,
            bearerToken = bearerToken
        )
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
            prepareLinkedWorkspaceMigration(accountSnapshot, selectedWorkspace, remoteWorkspaceIsEmpty = true, bearerToken = null)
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
            remoteWorkspaceIsEmpty = true,
            bearerToken = null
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
            remoteWorkspaceIsEmpty = false,
            bearerToken = null
        )
    }

    suspend fun applyLinkedWorkspaceAndSync(
        authenticatedSession: AuthenticatedCloudSession,
        selectedWorkspace: CloudWorkspaceSummary
    ) {
        operationCoordinator.requireExclusiveOperation(operationName = "Linked workspace transition")
        val accountSnapshot = authenticatedSession.accountSnapshot
        if (!retainCurrentLinkedWorkspace(accountSnapshot, selectedWorkspace)) {
            val bearerToken = authenticatedSession.credentials.idToken
            val remoteWorkspaceIsEmpty = resolveRemoteWorkspaceEmptiness(accountSnapshot.userId, bearerToken, selectedWorkspace)
            preferencesStore.runWithLocalOutboxWritesBlocked(
                reason = "Workspace switching is finishing. Wait before changing cards."
            ) {
                prepareLinkedWorkspaceMigration(accountSnapshot, selectedWorkspace, remoteWorkspaceIsEmpty, bearerToken)
                syncLocalStore.commitLinkedWorkspaceSwitch(accountSnapshot, selectedWorkspace, remoteWorkspaceIsEmpty)
                preferencesStore.saveAccountPreferences(accountSnapshot.preferences)
            }
        }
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

    suspend fun applyDeletedWorkspaceReplacement(
        authenticatedSession: AuthenticatedCloudSession,
        deletedWorkspaceId: String,
        replacementWorkspace: CloudWorkspaceSummary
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
                syncLocalStore.replaceDeletedWorkspaceShellInTransaction(deletedWorkspaceId, replacementWorkspace)
            }
            reviewHistoryChange?.let(syncLocalStore::publishReviewHistoryChangedEvent)
        }
        preferencesStore.saveAccountPreferences(authenticatedSession.accountSnapshot.preferences)
        requireTransitionInvariant(
            stage = "after prefs update for delete",
            expectedWorkspaceId = replacementWorkspace.workspaceId
        )
        runInitialLinkedWorkspaceSync(
            authenticatedSession = authenticatedSession,
            workspaceId = replacementWorkspace.workspaceId
        )
        requireTransitionInvariant(
            stage = "after initial sync for delete",
            expectedWorkspaceId = replacementWorkspace.workspaceId
        )
    }

    suspend fun runInitialLinkedWorkspaceSync(
        authenticatedSession: AuthenticatedCloudSession,
        workspaceId: String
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

    private suspend fun retainCurrentLinkedWorkspace(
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
        remoteWorkspaceIsEmpty: Boolean,
        bearerToken: String?
    ): Unit = preferencesStore.runWithLocalOutboxWritesBlocked(
        reason = "Workspace linking is finishing. Wait for account linking to complete before changing cards."
    ) {
        prepareLinkedWorkspaceMigration(accountSnapshot, selectedWorkspace, remoteWorkspaceIsEmpty, bearerToken)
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
        accountSnapshot: CloudAccountSnapshot,
        selectedWorkspace: CloudWorkspaceSummary,
        remoteWorkspaceIsEmpty: Boolean,
        bearerToken: String?
    ) {
        val sourceWorkspace: WorkspaceEntity? = loadCurrentWorkspaceOrNull(
            database = database,
            preferencesStore = preferencesStore
        )
        val settings = preferencesStore.currentCloudSettings()
        if (sourceWorkspace != null && sourceWorkspace.workspaceId != selectedWorkspace.workspaceId &&
            (syncLocalStore.hasDispatchedCardReplay(sourceWorkspace.workspaceId) ||
                (settings.cloudState == CloudAccountState.LINKED && syncLocalStore.hasReviewWorkspaceWritesToDrain(sourceWorkspace.workspaceId)))
        ) {
            check(bearerToken != null && settings.cloudState == CloudAccountState.LINKED &&
                settings.linkedUserId == accountSnapshot.userId
            ) { "Finish pending card replay in workspace '${sourceWorkspace.workspaceId}' before moving its local data." }
            val apiBaseUrl = preferencesStore.currentServerConfiguration().apiBaseUrl
            resetCoordinator.withAccountDeletionHandling(apiBaseUrl, accountSnapshot.userId) {
                drainSourceCardReplay(
                    settings, sourceWorkspace.workspaceId, CloudSyncSession(apiBaseUrl, "Bearer $bearerToken", accountSnapshot),
                    appVersion, remoteService, preferencesStore, syncLocalStore
                )
            }
        }
        if (remoteWorkspaceIsEmpty && sourceWorkspace != null &&
            sourceWorkspace.workspaceId != selectedWorkspace.workspaceId
        ) {
            preserveReferencedWorkspaceMediaAssets(
                database = database,
                sourceWorkspaceId = sourceWorkspace.workspaceId,
                destinationWorkspaceId = selectedWorkspace.workspaceId,
                loadReviewMediaAssetFile = loadReviewMediaAssetFile
            )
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

    private suspend fun resolveRemoteWorkspaceEmptiness(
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
