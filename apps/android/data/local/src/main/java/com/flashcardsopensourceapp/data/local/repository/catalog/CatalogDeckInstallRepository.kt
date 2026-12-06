package com.flashcardsopensourceapp.data.local.repository.catalog

import android.util.Log
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteService
import com.flashcardsopensourceapp.data.local.cloud.remote.catalog.CatalogPackageInstallRequest
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.model.catalog.CatalogBrowseIndexDeck
import com.flashcardsopensourceapp.data.local.model.catalog.CatalogDeckUnavailableException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.formatIsoTimestamp
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.CloudGuestSessionCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.GuestCloudSessionRestoreResult
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudOperationCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.CloudSyncTarget
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.LocalSyncRepository
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.buildClientWorkspaceReplicaId
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.requireCurrentWorkspace
import java.util.UUID

private const val catalogDeckInstallLogTag: String = "CatalogDeckInstall"

interface CatalogDeckInstallRepository {
    /**
     * Installs the deck's package version into the current workspace unless that workspace already
     * holds an install of the package, then waits for a sync so its cards are local. A device with
     * no cloud session gets a guest one. Throws [CatalogDeckUnavailableException] when the server no
     * longer publishes the version.
     */
    suspend fun installDeckIntoCurrentWorkspace(deck: CatalogBrowseIndexDeck)
}

class CloudCatalogDeckInstallRepository(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val remoteService: CloudRemoteService,
    private val cloudGuestSessionCoordinator: CloudGuestSessionCoordinator,
    private val operationCoordinator: CloudOperationCoordinator,
    private val syncRepository: LocalSyncRepository
) : CatalogDeckInstallRepository {
    override suspend fun installDeckIntoCurrentWorkspace(deck: CatalogBrowseIndexDeck): Unit = operationCoordinator.runExclusive {
        val target = prepareSyncTarget()
        val session = target.session
        val guideAccount = preferencesStore.firstCardAdditionAccount(session.apiBaseUrl, session.userId)
        try {
            val workspaces = remoteService.loadCatalogPackageInstallContext(
                apiBaseUrl = session.apiBaseUrl,
                authorizationHeader = session.authorizationHeader,
                packageVersionId = deck.packageVersionId
            )
            val workspace = requireNotNull(workspaces.firstOrNull { candidate -> candidate.workspaceId == target.workspaceId }) {
                "Catalog install context does not list the current workspace: workspaceId=${target.workspaceId} " +
                    "packageVersionId=${deck.packageVersionId} listedWorkspaceIds=${workspaces.map { candidate -> candidate.workspaceId }}"
            }
            if (workspace.previousInstallId == null) {
                val installId = UUID.randomUUID().toString().lowercase()
                val now = formatIsoTimestamp(timestampMillis = System.currentTimeMillis())
                remoteService.installCatalogPackageVersion(
                    apiBaseUrl = session.apiBaseUrl,
                    authorizationHeader = session.authorizationHeader,
                    workspaceId = target.workspaceId,
                    packageVersionId = deck.packageVersionId,
                    request = CatalogPackageInstallRequest(
                        installId = installId,
                        installedAt = now,
                        clientUpdatedAt = now,
                        lastModifiedByReplicaId = buildClientWorkspaceReplicaId(
                            workspaceId = target.workspaceId,
                            installationId = target.installationId
                        )
                    )
                )
                Log.i(
                    catalogDeckInstallLogTag,
                    "event=catalog_deck_installed packageVersionId=${deck.packageVersionId} " +
                        "workspaceId=${target.workspaceId} installId=$installId"
                )
            } else {
                Log.i(
                    catalogDeckInstallLogTag,
                    "event=catalog_deck_install_skipped packageVersionId=${deck.packageVersionId} " +
                        "workspaceId=${target.workspaceId} previousInstallId=${workspace.previousInstallId}"
                )
            }
        } catch (error: CloudRemoteException) {
            throw catalogDeckUnavailableOrSelf(error = error, deck = deck)
        }
        if (guideAccount != null) {
            preferencesStore.markFirstCardAdditionRefreshPending(guideAccount)
        }
        syncRepository.syncInstalledCatalogWorkspace(target)
    }

    private suspend fun prepareSyncTarget(): CloudSyncTarget {
        val reconciliation = cloudGuestSessionCoordinator.reconcilePersistedCloudState()
        if (reconciliation.cloudSettings.cloudState == CloudAccountState.LINKED) {
            return syncRepository.prepareCatalogInstallSyncTarget()
        }

        val guestSession = when (val cloudState = reconciliation.cloudSettings.cloudState) {
            CloudAccountState.GUEST -> GuestCloudSessionRestoreResult(
                session = requireNotNull(reconciliation.restoredGuestSession) {
                    "Guest cloud state is missing a stored guest session."
                },
                shouldSync = reconciliation.guestRestoreRequiresSync
            )

            CloudAccountState.DISCONNECTED -> cloudGuestSessionCoordinator.restoreGuestCloudSessionIfNeeded(
                workspaceId = requireCurrentWorkspace(
                    database = database,
                    preferencesStore = preferencesStore,
                    missingWorkspaceMessage = "Catalog deck install requires a current local workspace."
                ).workspaceId,
                createSessionIfMissing = true
            )

            CloudAccountState.LINKED,
            CloudAccountState.LINKING_READY -> throw IllegalStateException(
                "Catalog deck install cannot prepare a guest session in cloud state $cloudState."
            )
        }
        // Linking the guest already registered this installation's replica through the bootstrap
        // probe; this sync only pulls an existing guest workspace's content before the install.
        if (guestSession.shouldSync) {
            syncRepository.syncNow()
        }
        return syncRepository.prepareCatalogInstallSyncTarget()
    }
}
