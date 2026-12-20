package com.flashcardsopensourceapp.data.local.repository.cloudsync.sync

import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestUpgradePreparation
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestUpgradeState
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.reviewModeOwnerKey
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryReason
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryState
import com.flashcardsopensourceapp.data.local.model.cloud.isSameCloudService
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.loadCurrentWorkspaceOrNull

internal suspend fun CloudPreferencesStore.reviewModeOwnerForWorkspace(database: AppDatabase, workspaceId: String): String {
    val settings = requirePersistedCloudSettings()
    val configuration = currentServerConfiguration()
    val activeId = settings.activeWorkspaceId ?: loadCurrentWorkspaceOrNull(database, this)?.workspaceId
    check(activeId == workspaceId) {
        "The review workspace changed before saving the action."
    }
    if (settings.cloudState != CloudAccountState.GUEST || settings.linkedUserId != null) {
        return reviewModeOwnerKey(settings, configuration.apiBaseUrl)
    }
    return reviewModeOwnerKey(settings.copy(linkedUserId = verifiedUpgradeGuestId(workspaceId)), configuration.apiBaseUrl)
}

// Guest sign-in clears the linked fields while the source workspace is still writable.
internal suspend fun CloudPreferencesStore.verifiedUpgradeGuestId(workspaceId: String): String =
    checkNotNull(verifiedUpgradeGuestIdOrNull(workspaceId)) { "Cannot verify the guest who owns this review action." }

internal suspend fun CloudPreferencesStore.verifiedUpgradeGuestIdOrNull(workspaceId: String): String? {
    val settings = currentCloudSettings()
    if (settings.cloudState != CloudAccountState.GUEST) return null
    val configuration = currentServerConfiguration()
    val guest = when (val checkpoint = loadGuestUpgradeCheckpoint()) {
        is PendingGuestUpgradePreparation -> checkpoint.takeIf {
            it.configuration == configuration && it.installationId == settings.installationId &&
                it.sourceWorkspaceId == workspaceId
        }?.guestSession
        is PendingGuestUpgradeState -> checkpoint.takeIf {
            it.configuration == configuration &&
                (it.boundCloudLink?.installationId ?: it.mergeLink?.installationId) == settings.installationId &&
                (it.boundCloudLink?.sourceWorkspaceId ?: it.mergeLink?.sourceWorkspaceId) == workspaceId
        }?.guestSession
        null -> null
    }
    return guest?.takeIf {
        !it.isAnalyticsOnly && it.userId.isNotBlank() && it.workspaceId == workspaceId &&
            isSameCloudService(it.configurationMode, it.apiBaseUrl, configuration.mode, configuration.apiBaseUrl) &&
            (settings.activeWorkspaceId ?: settings.linkedWorkspaceId) == workspaceId &&
            (settings.linkedWorkspaceId == null || settings.linkedWorkspaceId == workspaceId) &&
            (settings.linkedUserId == null || settings.linkedUserId == it.userId)
    }?.userId
}

internal suspend fun CloudPreferencesStore.requireMissingGuestSource(
    recovery: CloudCredentialRecoveryState,
    workspaceId: String
) {
    val settings = requirePersistedCloudSettings()
    val configuration = currentServerConfiguration()
    val saved = loadCloudCredentialRecoveryState()
    check((recovery == saved || saved == null && settings.cloudState == CloudAccountState.GUEST) &&
        recovery.reason == CloudCredentialRecoveryReason.GUEST_SESSION_MISSING &&
        recovery.previousCloudState == CloudAccountState.GUEST && recovery.installationId == settings.installationId &&
        isSameCloudService(recovery.configurationMode, recovery.apiBaseUrl, configuration.mode, configuration.apiBaseUrl) &&
        !recovery.linkedUserId.isNullOrBlank() && (recovery.activeWorkspaceId ?: recovery.linkedWorkspaceId) == workspaceId &&
        (recovery.linkedWorkspaceId == null || recovery.linkedWorkspaceId == workspaceId) &&
        (settings.activeWorkspaceId ?: settings.linkedWorkspaceId) == workspaceId
    ) { "Cannot verify the original guest, server and workspace for pending review actions." }
}

internal suspend fun CloudPreferencesStore.missingGuestReviewOwners(
    recovery: CloudCredentialRecoveryState,
    workspaceId: String
): Set<String> {
    requireMissingGuestSource(recovery, workspaceId)
    val settings = currentCloudSettings()
    val configuration = currentServerConfiguration()
    val disconnecting = settings.cloudState == CloudAccountState.GUEST &&
        (settings.linkedUserId == null || settings.linkedUserId == recovery.linkedUserId) &&
        settings.linkedWorkspaceId == recovery.linkedWorkspaceId && settings.activeWorkspaceId == recovery.activeWorkspaceId
    check(disconnecting || settings.cloudState == CloudAccountState.DISCONNECTED && settings.linkedUserId == null &&
        settings.linkedWorkspaceId == null && settings.activeWorkspaceId == workspaceId
    ) { "Guest recovery requires the original guest or disconnected workspace." }
    val guest = settings.copy(linkedUserId = recovery.linkedUserId)
    return buildSet {
        for (host in setOf(recovery.apiBaseUrl, configuration.apiBaseUrl)) {
            add(reviewModeOwnerKey(guest, host))
            if (!disconnecting) add(reviewModeOwnerKey(settings, host))
        }
    }
}

internal suspend fun <Result> runLocalOutboxMutationTransaction(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    block: suspend () -> Result
): Result {
    return preferencesStore.runWithLocalOutboxMutationAllowed {
        database.withTransaction {
            block()
        }
    }
}
