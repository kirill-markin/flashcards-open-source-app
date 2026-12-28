package com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace

import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncLocalStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudAccountDeletedException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCardMaintenanceAttempt
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCardMaintenanceConfirmation
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCardMaintenancePreview
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCardMaintenanceTarget
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCardMaintenanceRefreshException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCardMaintenanceSignInRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCardMaintenanceWorkspaceChangedException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceDeletePreview
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceDeleteResult
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceResetProgressPreview
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceResetProgressResult
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspacePackageExportDownloadResponse
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspacePackageExportFormat
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspacePackageExportPreview
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspacePackageExportRequest
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspacePackageImportConfirmOptions
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspacePackageImportConfirmResult
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspacePackageImportPreview
import com.flashcardsopensourceapp.data.local.repository.cloudsync.account.CloudIdentityResetCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.AuthenticatedCloudSession
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudOperationCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudSessionProvider
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.isRemoteAccountDeletedError
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.CloudSyncSession
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.CloudWorkspaceForkRecoveryMode
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.runCloudSyncCore
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withContext

internal class CloudWorkspaceOperationsCoordinator(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val remoteService: CloudRemoteGateway,
    private val syncLocalStore: SyncLocalStore,
    private val operationCoordinator: CloudOperationCoordinator,
    private val sessionProvider: CloudSessionProvider,
    private val resetCoordinator: CloudIdentityResetCoordinator,
    private val transitionCoordinator: CloudLinkedWorkspaceTransitionCoordinator,
    private val appVersion: String
) {
    suspend fun renameCurrentWorkspace(name: String): CloudWorkspaceSummary {
        return operationCoordinator.runExclusive {
            require(preferencesStore.currentCloudSettings().cloudState == CloudAccountState.LINKED) {
                "Workspace rename is available only for linked cloud workspaces."
            }
            val authenticatedSession: AuthenticatedCloudSession = sessionProvider.authenticatedSession()
            val workspace: WorkspaceEntity = requireCurrentWorkspace(
                database = database,
                preferencesStore = preferencesStore,
                missingWorkspaceMessage = "Workspace rename requires a current local workspace."
            )
            val trimmedName: String = name.trim()
            require(trimmedName.isNotEmpty()) {
                "Workspace name is required."
            }

            val renamedWorkspace: CloudWorkspaceSummary = remoteService.renameWorkspace(
                apiBaseUrl = authenticatedSession.configuration.apiBaseUrl,
                bearerToken = authenticatedSession.credentials.idToken,
                workspaceId = workspace.workspaceId,
                name = trimmedName
            )
            database.workspaceDao().updateWorkspace(
                workspace.copy(name = renamedWorkspace.name)
            )
            renamedWorkspace
        }
    }

    suspend fun loadCurrentWorkspaceDeletePreview(): CloudWorkspaceDeletePreview {
        require(preferencesStore.currentCloudSettings().cloudState == CloudAccountState.LINKED) {
            "Workspace deletion is available only for linked cloud workspaces."
        }
        val authenticatedSession: AuthenticatedCloudSession = sessionProvider.authenticatedSession()
        val workspaceId: String = requireCurrentWorkspace(
            database = database,
            preferencesStore = preferencesStore,
            missingWorkspaceMessage = "Workspace deletion requires a current local workspace."
        ).workspaceId
        return remoteService.loadWorkspaceDeletePreview(
            apiBaseUrl = authenticatedSession.configuration.apiBaseUrl,
            bearerToken = authenticatedSession.credentials.idToken,
            workspaceId = workspaceId
        )
    }

    suspend fun deleteCurrentWorkspace(expectedWorkspaceId: String, confirmationText: String): CloudWorkspaceDeleteResult {
        return operationCoordinator.runExclusive {
            val cloudSettings = preferencesStore.currentCloudSettings()
            require(cloudSettings.cloudState == CloudAccountState.LINKED) {
                "Workspace deletion is available only for linked cloud workspaces."
            }
            val currentWorkspaceId: String = requireCurrentWorkspace(
                database = database,
                preferencesStore = preferencesStore,
                missingWorkspaceMessage = "Workspace deletion requires a current local workspace."
            ).workspaceId
            check(currentWorkspaceId == expectedWorkspaceId) {
                "Workspace changed from '$expectedWorkspaceId' to '$currentWorkspaceId'. Open a new delete preview."
            }
            val authenticatedSession: AuthenticatedCloudSession = sessionProvider.authenticatedSession()
            check(cloudSettings.linkedUserId == authenticatedSession.accountSnapshot.userId &&
                (cloudSettings.linkedWorkspaceId == null || cloudSettings.linkedWorkspaceId == currentWorkspaceId)
            ) {
                "Sync the current linked account before deleting workspace '$currentWorkspaceId'."
            }
            preferencesStore.runWithLocalOutboxWritesBlocked(
                reason = "Wait for workspace replacement to finish before changing cards."
            ) {
                val result = withLinkedWorkspace(authenticatedSession, currentWorkspaceId, cloudSettings) {
                    remoteService.deleteWorkspace(
                        apiBaseUrl = authenticatedSession.configuration.apiBaseUrl,
                        bearerToken = authenticatedSession.credentials.idToken,
                        workspaceId = currentWorkspaceId,
                        confirmationText = confirmationText
                    )
                }
                check(result.ok && result.deletedWorkspaceId == currentWorkspaceId) {
                    "The server did not confirm deletion of workspace '$currentWorkspaceId'."
                }

                try {
                    transitionCoordinator.applyConfirmedWorkspaceDeletion(authenticatedSession, result)
                    result
                } catch (error: MissingReplacementWorkspaceException) {
                    recoverDeletedWorkspaceReplacement(result, authenticatedSession, cloudSettings, error)
                }
            }
        }
    }

    private suspend fun recoverDeletedWorkspaceReplacement(
        result: CloudWorkspaceDeleteResult,
        originalSession: AuthenticatedCloudSession,
        originalSettings: CloudSettings,
        failure: MissingReplacementWorkspaceException
    ): CloudWorkspaceDeleteResult {
        currentCoroutineContext().ensureActive()
        val missingId = result.workspace.workspaceId
        val committed = preferencesStore.requirePersistedCloudSettings()
        if (committed.cloudState != CloudAccountState.LINKED ||
            committed.installationId != originalSettings.installationId ||
            committed.linkedUserId != originalSession.accountSnapshot.userId ||
            committed.activeWorkspaceId != missingId || committed.linkedWorkspaceId != missingId ||
            preferencesStore.currentServerConfiguration() != originalSession.configuration
        ) throw failure

        val fresh = sessionProvider.authenticatedSession()
        currentCoroutineContext().ensureActive()
        val workspaces = fresh.accountSnapshot.workspaces
        if (fresh.configuration != originalSession.configuration || fresh.accountSnapshot.userId != committed.linkedUserId ||
            workspaces.any { it.workspaceId == missingId || it.workspaceId == result.deletedWorkspaceId }
        ) throw failure
        val successorId = resolvePreferredPostAuthWorkspaceId(workspaces) ?: throw failure
        val successor = workspaces.singleOrNull { it.workspaceId == successorId }?.takeIf { it.isVisible } ?: throw failure

        if (preferencesStore.requirePersistedCloudSettings() != committed ||
            preferencesStore.currentServerConfiguration() != fresh.configuration
        ) throw failure
        transitionCoordinator.requireTransitionInvariant("before recovering missing replacement", missingId)
        currentCoroutineContext().ensureActive()
        transitionCoordinator.applyDeletedWorkspaceReplacement(fresh, missingId, successor)
        return result.copy(workspace = successor)
    }

    suspend fun loadCurrentWorkspaceResetProgressPreview(): CloudWorkspaceResetProgressPreview {
        val cloudSettings: CloudSettings = preferencesStore.currentCloudSettings()
        require(cloudSettings.cloudState == CloudAccountState.LINKED) {
            "Workspace progress reset is available only for linked cloud workspaces."
        }
        return operationCoordinator.runExclusive {
            val authenticatedSession: AuthenticatedCloudSession = sessionProvider.authenticatedSession()
            val workspaceId: String = requireCurrentWorkspace(
                database = database,
                preferencesStore = preferencesStore,
                missingWorkspaceMessage = "Workspace progress reset requires a current local workspace."
            ).workspaceId
            runLinkedWorkspaceSync(
                authenticatedSession = authenticatedSession,
                workspaceId = workspaceId,
                cloudSettings = cloudSettings
            )
            remoteService.loadWorkspaceResetProgressPreview(
                apiBaseUrl = authenticatedSession.configuration.apiBaseUrl,
                bearerToken = authenticatedSession.credentials.idToken,
                workspaceId = workspaceId
            )
        }
    }

    suspend fun resetCurrentWorkspaceProgress(confirmationText: String): CloudWorkspaceResetProgressResult {
        return operationCoordinator.runExclusive {
            val cloudSettings: CloudSettings = preferencesStore.currentCloudSettings()
            require(cloudSettings.cloudState == CloudAccountState.LINKED) {
                "Workspace progress reset is available only for linked cloud workspaces."
            }
            val authenticatedSession: AuthenticatedCloudSession = sessionProvider.authenticatedSession()
            val currentWorkspaceId: String = requireCurrentWorkspace(
                database = database,
                preferencesStore = preferencesStore,
                missingWorkspaceMessage = "Workspace progress reset requires a current local workspace."
            ).workspaceId
            runLinkedWorkspaceSync(
                authenticatedSession = authenticatedSession,
                workspaceId = currentWorkspaceId,
                cloudSettings = cloudSettings
            )
            val result: CloudWorkspaceResetProgressResult = remoteService.resetWorkspaceProgress(
                apiBaseUrl = authenticatedSession.configuration.apiBaseUrl,
                bearerToken = authenticatedSession.credentials.idToken,
                workspaceId = currentWorkspaceId,
                confirmationText = confirmationText
            )
            runLinkedWorkspaceSync(
                authenticatedSession = authenticatedSession,
                workspaceId = currentWorkspaceId,
                cloudSettings = cloudSettings
            )
            result
        }
    }

    suspend fun previewCardMaintenance(target: CloudCardMaintenanceTarget): CloudCardMaintenancePreview {
        return withCardMaintenanceWorkspace(workspaceId = target.workspaceId) { session, cloudSettings ->
            runLinkedWorkspaceSync(
                authenticatedSession = session,
                workspaceId = target.workspaceId,
                cloudSettings = cloudSettings
            )
            remoteService.previewCardMaintenance(
                apiBaseUrl = session.configuration.apiBaseUrl,
                bearerToken = session.credentials.idToken,
                target = target
            )
        }
    }

    suspend fun executeCardMaintenance(confirmation: CloudCardMaintenanceConfirmation): Int {
        val workspaceId = confirmation.target.workspaceId
        return withCardMaintenanceWorkspace(workspaceId = workspaceId) { session, cloudSettings ->
            preferencesStore.runWithLocalOutboxWritesBlocked(
                reason = "Wait for card maintenance to finish before changing this workspace."
            ) {
                syncUntilSharedOutboxIsEmpty(
                    session = session,
                    workspaceId = workspaceId,
                    cloudSettings = cloudSettings
                )
                withContext(NonCancellable) {
                    val attempt = CloudCardMaintenanceAttempt(
                        attemptId = confirmation.attemptId,
                        previewFingerprint = confirmation.previewFingerprint,
                        affectedCardsCount = null,
                        isRefreshComplete = false
                    )
                    preferencesStore.cardMaintenanceAttemptStore.save(workspaceId = workspaceId, attempt = attempt)
                    val affectedCardsCount = try {
                        remoteService.executeCardMaintenance(
                            apiBaseUrl = session.configuration.apiBaseUrl,
                            bearerToken = session.credentials.idToken,
                            confirmation = confirmation
                        )
                    } catch (error: CloudRemoteException) {
                        if (error.statusCode in setOf(400, 401, 403, 404, 409)) {
                            preferencesStore.cardMaintenanceAttemptStore.clear(workspaceId = workspaceId)
                        }
                        throw error
                    }
                    try {
                        preferencesStore.cardMaintenanceAttemptStore.save(
                            workspaceId = workspaceId,
                            attempt = attempt.copy(affectedCardsCount = affectedCardsCount)
                        )
                        runLinkedWorkspaceSync(
                            authenticatedSession = session,
                            workspaceId = workspaceId,
                            cloudSettings = cloudSettings
                        )
                    } catch (error: CancellationException) {
                        throw error
                    } catch (error: Exception) {
                        if (error is BoundCloudAccountDeletedException || isRemoteAccountDeletedError(error)) throw error
                        throw CloudCardMaintenanceRefreshException(affectedCardsCount = affectedCardsCount, cause = error)
                    }
                    affectedCardsCount
                }
            }
        }
    }

    fun loadCardMaintenanceAttempt(workspaceId: String, attemptId: String): CloudCardMaintenanceAttempt? {
        return preferencesStore.cardMaintenanceAttemptStore.load(workspaceId = workspaceId)
            ?.takeIf { attempt -> attempt.attemptId == attemptId }
    }

    fun observeCardMaintenanceAttempt(workspaceId: String, attemptId: String): Flow<CloudCardMaintenanceAttempt?> {
        return preferencesStore.cardMaintenanceAttemptStore.observe(workspaceId = workspaceId).map { attempt ->
            attempt?.takeIf { it.attemptId == attemptId }
        }
    }

    suspend fun refreshCardMaintenanceWorkspace(workspaceId: String, attemptId: String) {
        operationCoordinator.runExclusive {
            val attempt = loadCardMaintenanceAttempt(workspaceId = workspaceId, attemptId = attemptId)
            if (attempt?.isRefreshComplete == true) return@runExclusive

            withCardMaintenanceWorkspace(workspaceId = workspaceId) { session, cloudSettings ->
                runLinkedWorkspaceSync(
                    authenticatedSession = session,
                    workspaceId = workspaceId,
                    cloudSettings = cloudSettings
                )
            }
        }
    }

    private suspend fun syncUntilSharedOutboxIsEmpty(
        session: AuthenticatedCloudSession,
        workspaceId: String,
        cloudSettings: CloudSettings
    ) {
        var pendingCount = database.outboxDao().countSharedOutboxEntries(workspaceId)
        do {
            runLinkedWorkspaceSync(
                authenticatedSession = session,
                workspaceId = workspaceId,
                cloudSettings = cloudSettings
            )
            val remainingCount = database.outboxDao().countSharedOutboxEntries(workspaceId)
            if (remainingCount == 0) return
            check(remainingCount < pendingCount) {
                "Pending changes for workspace '$workspaceId' did not reach the server. Retry sync."
            }
            pendingCount = remainingCount
        } while (true)
    }

    private suspend fun <Result> withCardMaintenanceWorkspace(
        workspaceId: String,
        action: suspend (AuthenticatedCloudSession, CloudSettings) -> Result
    ): Result {
        return operationCoordinator.runExclusive {
            val cloudSettings = preferencesStore.currentCloudSettings()
            if (cloudSettings.cloudState != CloudAccountState.LINKED) {
                throw CloudCardMaintenanceSignInRequiredException(cause = null)
            }
            val workspace = loadCurrentWorkspaceOrNull(database = database, preferencesStore = preferencesStore)
            if (workspace?.workspaceId != workspaceId) {
                throw CloudCardMaintenanceWorkspaceChangedException()
            }

            val apiBaseUrl = preferencesStore.currentServerConfiguration().apiBaseUrl
            try {
                action(sessionProvider.authenticatedSessionForAccountOperation(), cloudSettings)
            } catch (error: BoundCloudAccountDeletedException) {
                throw CloudCardMaintenanceSignInRequiredException(cause = error)
            } catch (error: CloudRemoteException) {
                if (!isRemoteAccountDeletedError(error = error)) throw error
                if (preferencesStore.currentCloudSettings().cloudState != CloudAccountState.DISCONNECTED) {
                    resetCoordinator.disconnectDeletedCloudIdentityPreservingLocalState(
                        apiBaseUrl, requireNotNull(cloudSettings.linkedUserId), cloudSettings.installationId
                    )
                }
                throw CloudCardMaintenanceSignInRequiredException(cause = error)
            }
        }
    }

    suspend fun previewCurrentWorkspacePackageExport(
        expectedWorkspaceId: String,
        request: WorkspacePackageExportRequest
    ): WorkspacePackageExportPreview {
        return operationCoordinator.runExclusive {
            val cloudSettings: CloudSettings = preferencesStore.currentCloudSettings()
            require(cloudSettings.cloudState == CloudAccountState.LINKED) {
                "Workspace package export is available only for linked cloud workspaces."
            }
            val authenticatedSession: AuthenticatedCloudSession = sessionProvider.authenticatedSession()
            val workspaceId: String = requireCurrentWorkspacePackageExportId(
                expectedWorkspaceId = expectedWorkspaceId
            )
            runLinkedWorkspaceSync(
                authenticatedSession = authenticatedSession,
                workspaceId = workspaceId,
                cloudSettings = cloudSettings
            )
            withLinkedWorkspace(authenticatedSession, workspaceId, cloudSettings) {
                remoteService.previewWorkspacePackageExport(
                    apiBaseUrl = authenticatedSession.configuration.apiBaseUrl,
                    authorizationHeader = "Bearer ${authenticatedSession.credentials.idToken}",
                    workspaceId = workspaceId,
                    request = request
                )
            }
        }
    }

    suspend fun exportCurrentWorkspacePackage(
        expectedWorkspaceId: String,
        expectedInstallationId: String,
        expectedUserId: String,
        format: WorkspacePackageExportFormat,
        request: WorkspacePackageExportRequest,
        destination: File
    ): WorkspacePackageExportDownloadResponse {
        return operationCoordinator.runExclusive {
            val cloudSettings = preferencesStore.currentCloudSettings()
            require(cloudSettings.cloudState == CloudAccountState.LINKED) {
                "Workspace package export is available only for linked cloud workspaces."
            }
            check(cloudSettings.installationId == expectedInstallationId && cloudSettings.linkedUserId == expectedUserId) {
                "Cloud account changed after the package export preview. Preview the export again."
            }
            val authenticatedSession: AuthenticatedCloudSession = sessionProvider.authenticatedSession()
            val workspaceId: String = requireCurrentWorkspacePackageExportId(
                expectedWorkspaceId = expectedWorkspaceId
            )
            if (format == WorkspacePackageExportFormat.ANKI && request.includeStudyProgress) {
                syncUntilSharedOutboxIsEmpty(
                    session = authenticatedSession,
                    workspaceId = workspaceId,
                    cloudSettings = cloudSettings
                )
            }
            currentCoroutineContext().ensureActive()
            withLinkedWorkspace(authenticatedSession, workspaceId, cloudSettings) {
                remoteService.exportWorkspacePackage(
                    apiBaseUrl = authenticatedSession.configuration.apiBaseUrl,
                    authorizationHeader = "Bearer ${authenticatedSession.credentials.idToken}",
                    workspaceId = workspaceId,
                    format = format,
                    request = request,
                    destination = destination
                )
            }
        }
    }

    private suspend fun requireCurrentWorkspacePackageExportId(expectedWorkspaceId: String): String {
        val currentWorkspaceId = requireCurrentWorkspace(
            database = database,
            preferencesStore = preferencesStore,
            missingWorkspaceMessage = "Workspace package export requires a current local workspace."
        ).workspaceId
        check(currentWorkspaceId == expectedWorkspaceId) {
            "Workspace changed during package export preparation. Expected $expectedWorkspaceId, got $currentWorkspaceId."
        }
        return currentWorkspaceId
    }

    suspend fun previewCurrentWorkspacePackageImport(packageBytes: ByteArray): WorkspacePackageImportPreview {
        return operationCoordinator.runExclusive {
            require(preferencesStore.currentCloudSettings().cloudState == CloudAccountState.LINKED) {
                "Workspace package import is available only for linked cloud workspaces."
            }
            val authenticatedSession: AuthenticatedCloudSession = sessionProvider.authenticatedSession()
            val workspaceId: String = requireCurrentWorkspace(
                database = database,
                preferencesStore = preferencesStore,
                missingWorkspaceMessage = "Workspace package import requires a current local workspace."
            ).workspaceId
            remoteService.previewWorkspacePackageImport(
                apiBaseUrl = authenticatedSession.configuration.apiBaseUrl,
                authorizationHeader = "Bearer ${authenticatedSession.credentials.idToken}",
                workspaceId = workspaceId,
                packageBytes = packageBytes
            )
        }
    }

    suspend fun confirmCurrentWorkspacePackageImport(
        fileName: String,
        packageBytes: ByteArray,
        options: WorkspacePackageImportConfirmOptions
    ): WorkspacePackageImportConfirmResult {
        return operationCoordinator.runExclusive {
            val cloudSettings: CloudSettings = preferencesStore.currentCloudSettings()
            require(cloudSettings.cloudState == CloudAccountState.LINKED) {
                "Workspace package import is available only for linked cloud workspaces."
            }
            val trimmedFileName = fileName.trim()
            require(trimmedFileName.isNotEmpty()) {
                "Workspace package import requires a selected ZIP file name."
            }
            val authenticatedSession: AuthenticatedCloudSession = sessionProvider.authenticatedSession()
            val workspaceId: String = requireCurrentWorkspace(
                database = database,
                preferencesStore = preferencesStore,
                missingWorkspaceMessage = "Workspace package import requires a current local workspace."
            ).workspaceId
            runLinkedWorkspaceSync(
                authenticatedSession = authenticatedSession,
                workspaceId = workspaceId,
                cloudSettings = cloudSettings
            )
            val lastModifiedByReplicaId: String = buildClientWorkspaceReplicaId(
                workspaceId = workspaceId,
                installationId = cloudSettings.installationId
            )
            val guideAccount = preferencesStore.firstCardAdditionAccount(
                authenticatedSession.configuration.apiBaseUrl, authenticatedSession.accountSnapshot.userId
            )
            val result: WorkspacePackageImportConfirmResult = remoteService.confirmWorkspacePackageImport(
                apiBaseUrl = authenticatedSession.configuration.apiBaseUrl,
                authorizationHeader = "Bearer ${authenticatedSession.credentials.idToken}",
                workspaceId = workspaceId,
                fileName = trimmedFileName,
                packageBytes = packageBytes,
                lastModifiedByReplicaId = lastModifiedByReplicaId,
                options = options
            )
            if (result.summary.cardCount > 0 && guideAccount != null) {
                preferencesStore.markFirstCardAdditionRefreshPending(guideAccount)
            }
            runLinkedWorkspaceSync(
                authenticatedSession = authenticatedSession,
                workspaceId = workspaceId,
                cloudSettings = cloudSettings
            )
            result
        }
    }

    suspend fun listLinkedWorkspaces(): List<CloudWorkspaceSummary> {
        val authenticatedSession: AuthenticatedCloudSession = sessionProvider.authenticatedSession()
        return remoteService.listLinkedWorkspaces(
            apiBaseUrl = authenticatedSession.configuration.apiBaseUrl,
            bearerToken = authenticatedSession.credentials.idToken
        )
    }

    private suspend fun <Result> withLinkedWorkspace(
        session: AuthenticatedCloudSession,
        workspaceId: String,
        settings: CloudSettings,
        request: suspend () -> Result
    ): Result {
        val current = preferencesStore.requirePersistedCloudSettings()
        check(session.configuration == preferencesStore.currentServerConfiguration() &&
            current.cloudState == CloudAccountState.LINKED && current.installationId == settings.installationId &&
            current.linkedUserId == session.accountSnapshot.userId && current.linkedUserId == settings.linkedUserId &&
            (current.activeWorkspaceId ?: current.linkedWorkspaceId) == workspaceId &&
            (current.linkedWorkspaceId == null || current.linkedWorkspaceId == workspaceId) &&
            session.accountSnapshot.workspaces.any { it.workspaceId == workspaceId }
        ) { "Sync the current linked account and workspace before continuing." }
        return resetCoordinator.withAccountDeletionHandling(
            session.configuration.apiBaseUrl, session.accountSnapshot.userId, request
        )
    }

    private suspend fun runLinkedWorkspaceSync(
        authenticatedSession: AuthenticatedCloudSession,
        workspaceId: String,
        cloudSettings: CloudSettings
    ) = withLinkedWorkspace(authenticatedSession, workspaceId, cloudSettings) {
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
    }
}
