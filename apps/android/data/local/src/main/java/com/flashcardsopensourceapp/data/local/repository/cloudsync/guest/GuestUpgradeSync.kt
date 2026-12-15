package com.flashcardsopensourceapp.data.local.repository.cloudsync.guest

import com.flashcardsopensourceapp.data.local.cloud.CardAdditionGuidePreference
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.FirstCardAdditionAccount
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncLocalStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.model.ai.StoredGuestAiSession
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudAccountDeletedException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.media.MediaTransferKind
import com.flashcardsopensourceapp.data.local.model.media.MediaTransferStatus
import com.flashcardsopensourceapp.data.local.model.media.managedMediaAssetIdsReferencedByCardText
import com.flashcardsopensourceapp.data.local.repository.SyncBlockedException
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.isCloudIdentityConflictError
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.isRemoteAccountDeletedError
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.CloudSyncSession
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.CloudWorkspaceForkRecoveryMode
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.runCloudSyncCore
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.syncBlockedExceptionFor
import kotlinx.coroutines.CancellationException

internal suspend fun drainGuestWorkspaceBeforeUpgrade(
    preferencesStore: CloudPreferencesStore,
    remoteService: CloudRemoteGateway,
    syncLocalStore: SyncLocalStore,
    appVersion: String,
    configuration: CloudServiceConfiguration,
    guestSession: StoredGuestAiSession
) {
    require(!guestSession.isAnalyticsOnly) { "Guest upgrade requires a cloud-owned guest session." }
    val cloudSettings: CloudSettings = preferencesStore.currentCloudSettings()
    val guestWorkspaceId: String = requireNotNull(cloudSettings.activeWorkspaceId ?: cloudSettings.linkedWorkspaceId) {
        "Guest upgrade requires an active guest workspace."
    }
    require(cloudSettings.cloudState == CloudAccountState.GUEST) {
        "Guest upgrade requires guest cloud state before completion."
    }
    require(cloudSettings.linkedUserId == null || cloudSettings.linkedUserId == guestSession.userId) {
        "Guest upgrade requires the current guest identity."
    }
    require(guestWorkspaceId == guestSession.workspaceId) {
        "Guest upgrade requires current guest workspace '$guestWorkspaceId' to match stored guest session " +
            "'${guestSession.workspaceId}'. Restart the app and try signing in again."
    }

    try {
        preferencesStore.firstCardAdditionAccount(configuration.apiBaseUrl, guestSession.userId)?.let { account ->
            initializeBoundGuestCardAdditionGuide(preferencesStore, remoteService, account, guestSession.guestToken)
        }
        runCloudSyncCore(
            cloudSettings = cloudSettings,
            workspaceId = guestWorkspaceId,
            syncSession = CloudSyncSession(
                apiBaseUrl = configuration.apiBaseUrl,
                authorizationHeader = "Guest ${guestSession.guestToken}",
                userId = guestSession.userId
            ),
            appVersion = appVersion,
            remoteService = remoteService,
            preferencesStore = preferencesStore,
            syncLocalStore = syncLocalStore,
            workspaceForkRecoveryMode = CloudWorkspaceForkRecoveryMode.DISABLED
        )
    } catch (error: CancellationException) {
        throw error
    } catch (error: SyncBlockedException) {
        throw error
    } catch (error: Exception) {
        if (error is BoundCloudAccountDeletedException || isRemoteAccountDeletedError(error)) throw error
        if (isCloudIdentityConflictError(error = error)) {
            throw syncBlockedExceptionFor(error = error)
        }
        syncLocalStore.markSyncFailure(
            workspaceId = guestWorkspaceId,
            errorMessage = error.message ?: "Cloud sync failed."
        )
        throw IllegalStateException(
            "Guest upgrade is paused because guest sync did not finish for workspace '$guestWorkspaceId'. " +
                "Check your connection and try signing in again. Cause=${error.message ?: "Cloud sync failed."}",
            error
        )
    }

    val remainingOutboxCount: Int = syncLocalStore.countOutboxEntries(workspaceId = guestWorkspaceId)
    if (remainingOutboxCount > 0) {
        val warning = preferencesStore.observeReviewSyncWarning().value?.forAccount(
            cloudSettings.copy(linkedUserId = guestSession.userId), configuration.apiBaseUrl
        )
        val reason = when {
            warning?.unsupportedServer == true ->
                "This server cannot sync Later or Practice. Pending actions are saved on this device."
            else -> "Sync again before signing in."
        }
        val message: String = "Guest upgrade is paused because guest workspace '$guestWorkspaceId' still has " +
            "$remainingOutboxCount pending local sync operation(s). $reason"
        syncLocalStore.markSyncFailure(
            workspaceId = guestWorkspaceId,
            errorMessage = message
        )
        throw IllegalStateException(message)
    }
    syncLocalStore.verifyDrainedGuestWorkspace(guestSession)
}


internal suspend fun initializeBoundGuestCardAdditionGuide(
    preferencesStore: CloudPreferencesStore,
    remoteService: CloudRemoteGateway,
    account: FirstCardAdditionAccount,
    guestToken: String
) {
    check(account.cloudState == CloudAccountState.GUEST)
    val intent = preferencesStore.offlineCardAdditionGuideIntent(account) ?: return
    val preference = remoteService.initializeGuestCardAdditionGuide(account.apiBaseUrl, guestToken, intent)
        ?: CardAdditionGuidePreference(null, null)
    preferencesStore.finishGuestCardAdditionGuideInitialization(account, intent, preference)
}

internal suspend fun requireReferencedGuestUploadsOnServer(
    database: AppDatabase,
    remoteService: CloudRemoteGateway,
    guestSession: StoredGuestAiSession
) {
    val workspaceId = guestSession.workspaceId
    val unresolvedStatuses = setOf(
        MediaTransferStatus.QUEUED.wireKey,
        MediaTransferStatus.IN_PROGRESS.wireKey,
        MediaTransferStatus.FAILED.wireKey
    )
    val unresolvedUploads = database.mediaTransferDao().loadMediaTransfersForWorkspace(workspaceId)
        .filter { it.kind == MediaTransferKind.UPLOAD.wireKey && it.status in unresolvedStatuses }
        .groupBy { it.mediaAssetId }
    if (unresolvedUploads.isEmpty()) return

    val referencedIds = database.cardDao().loadCards(workspaceId)
        .filter { it.deletedAtMillis == null }
        .flatMapTo(mutableSetOf()) { managedMediaAssetIdsReferencedByCardText(it.frontText, it.backText) }
    val localAssets = database.mediaAssetDao().loadMediaAssets(workspaceId).associateBy { it.mediaAssetId }
    for (assetId in referencedIds.intersect(unresolvedUploads.keys)) {
        val local = localAssets[assetId]
        if (local?.deletedAtMillis != null) continue
        val expectedHashes = local?.let { setOf(it.sha256) }
            ?: unresolvedUploads.getValue(assetId).mapTo(mutableSetOf()) { it.sha256 }
        val remote = try {
            remoteService.loadMediaAssetDownloadUrl(
                apiBaseUrl = guestSession.apiBaseUrl,
                authorizationHeader = "Guest ${guestSession.guestToken}",
                workspaceId = workspaceId,
                mediaAssetId = assetId
            ).mediaAsset
        } catch (error: CloudRemoteException) {
            if (error.statusCode != 404 || error.errorCode != "MEDIA_ASSET_NOT_FOUND") throw error
            throw IllegalStateException(
                "Wait for card images to upload, then retry the guest merge. " +
                    "Remove or reattach an image if its upload has failed. Pending image: '$assetId'.",
                error
            )
        }
        check(remote.workspaceId == workspaceId && remote.mediaAssetId == assetId &&
            remote.deletedAtMillis == null && remote.sha256 in expectedHashes) {
            "Guest merge requires the uploaded image '$assetId' to match the local attachment. Reattach the image and retry."
        }
    }
}
