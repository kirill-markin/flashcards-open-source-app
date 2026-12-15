package com.flashcardsopensourceapp.data.local.repository.cloudsync.guest

import com.flashcardsopensourceapp.data.local.ai.store.GuestAiSessionStore
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestUpgradePreparation
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudSignInReauthenticationRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeMode
import com.flashcardsopensourceapp.data.local.model.ai.StoredGuestAiSession
import com.flashcardsopensourceapp.data.local.model.cloud.isSameCloudService
import com.flashcardsopensourceapp.data.local.model.cloud.shouldRefreshCloudIdToken
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext

internal suspend fun requireGuestUpgradePreparationSource(
    preparation: PendingGuestUpgradePreparation,
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    guestSessionStore: GuestAiSessionStore
) {
    val settings = preferencesStore.requirePersistedCloudSettings()
    val guest = preparation.guestSession
    check((settings.cloudState == CloudAccountState.GUEST || settings.cloudState == CloudAccountState.DISCONNECTED) &&
        settings.installationId == preparation.installationId &&
        preferencesStore.loadCloudCredentialRecoveryState() == null &&
        preferencesStore.currentServerConfiguration() == preparation.configuration &&
        preparation.sourceWorkspaceId == guest.workspaceId &&
        (settings.activeWorkspaceId ?: settings.linkedWorkspaceId) == preparation.sourceWorkspaceId &&
        (settings.linkedUserId == null || settings.linkedUserId == guest.userId) &&
        (settings.linkedWorkspaceId == null || settings.linkedWorkspaceId == guest.workspaceId) &&
        database.workspaceDao().loadWorkspaces().singleOrNull()?.workspaceId == preparation.sourceWorkspaceId) {
        "The installation, server or local workspace changed during guest sign-in."
    }
    withContext(Dispatchers.IO) {
        val stored = guestSessionStore.loadSession(guest.workspaceId, preparation.configuration)
            ?: guestSessionStore.loadSession(null, preparation.configuration)
        check(stored == guest && !stored.isAnalyticsOnly && preferencesStore.loadCredentials() == null &&
            isSameCloudService(guest.configurationMode, guest.apiBaseUrl, preparation.configuration.mode, preparation.configuration.apiBaseUrl)
        ) {
            "The original guest or stored account changed during guest sign-in."
        }
    }
}

internal suspend fun releaseGuestPreparation(
    preparation: PendingGuestUpgradePreparation,
    confirmedMode: CloudGuestUpgradeMode?,
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    guestSessionStore: GuestAiSessionStore
) = withContext(NonCancellable + Dispatchers.IO) {
    check(!preparation.readyToPrepare ||
        (confirmedMode == CloudGuestUpgradeMode.MERGE_REQUIRED && preparation.account?.mode != CloudGuestUpgradeMode.BOUND)
    ) {
        "A possibly bound guest must resume the saved sign-in."
    }
    check(preferencesStore.loadGuestUpgradePreparation() == preparation)
    requireGuestUpgradePreparationSource(preparation, database, preferencesStore, guestSessionStore)
    restoreGuestIdentity(database, preferencesStore, preparation.guestSession)
    preferencesStore.clearPendingGuestUpgrade()
}

internal suspend fun restoreGuestIdentity(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    guest: StoredGuestAiSession
) {
    val settings = preferencesStore.requirePersistedCloudSettings()
    val configuration = preferencesStore.currentServerConfiguration()
    check((settings.cloudState == CloudAccountState.GUEST || settings.cloudState == CloudAccountState.DISCONNECTED) &&
        (settings.linkedUserId == null || settings.linkedUserId == guest.userId) &&
        (settings.linkedWorkspaceId == null || settings.linkedWorkspaceId == guest.workspaceId) &&
        guest.userId.isNotBlank() && !guest.isAnalyticsOnly &&
        isSameCloudService(guest.configurationMode, guest.apiBaseUrl, configuration.mode, configuration.apiBaseUrl) &&
        (settings.activeWorkspaceId ?: settings.linkedWorkspaceId) == guest.workspaceId &&
        database.workspaceDao().loadWorkspaces().singleOrNull()?.workspaceId == guest.workspaceId
    ) { "The original guest workspace is no longer available." }
    val blocked = database.syncStateDao().loadSyncState(guest.workspaceId)?.blockedInstallationId == settings.installationId
    preferencesStore.updateCloudSettings(
        cloudState = CloudAccountState.GUEST,
        linkedUserId = guest.userId,
        linkedWorkspaceId = guest.workspaceId.takeUnless { blocked },
        linkedEmail = null,
        activeWorkspaceId = guest.workspaceId
    )
}

internal suspend fun refreshGuestUpgradePreparation(
    preparation: PendingGuestUpgradePreparation,
    preferencesStore: CloudPreferencesStore,
    remoteService: CloudRemoteGateway
): PendingGuestUpgradePreparation {
    if (preparation.requiresReauthentication) throw BoundCloudSignInReauthenticationRequiredException(null)
    if (!shouldRefreshCloudIdToken(preparation.credentials.idTokenExpiresAtMillis, System.currentTimeMillis())) {
        return preparation
    }
    return withContext(NonCancellable) {
        val credentials = try {
            remoteService.refreshIdToken(preparation.credentials.refreshToken, preparation.configuration.authBaseUrl)
        } catch (error: CloudRemoteException) {
            if (!error.isTerminalBoundCloudRefreshRejection() && !error.isGuestUpgradeSessionRevoked()) throw error
            requireGuestUpgradePreparationSignInAgain(preparation, preferencesStore, error)
        }
        preparation.copy(credentials = credentials).also { refreshed ->
            withContext(Dispatchers.IO) { preferencesStore.saveGuestUpgradePreparation(refreshed) }
        }
    }
}


internal fun CloudRemoteException.isGuestUpgradeSessionRevoked(): Boolean =
    statusCode == 401 && errorCode == "SESSION_REVOKED"

internal suspend fun requireGuestUpgradePreparationSignInAgain(
    preparation: PendingGuestUpgradePreparation,
    preferencesStore: CloudPreferencesStore,
    error: CloudRemoteException
): Nothing {
    withContext(NonCancellable + Dispatchers.IO) {
        preferencesStore.saveGuestUpgradePreparation(preparation.copy(requiresReauthentication = true))
    }
    throw BoundCloudSignInReauthenticationRequiredException(error)
}
