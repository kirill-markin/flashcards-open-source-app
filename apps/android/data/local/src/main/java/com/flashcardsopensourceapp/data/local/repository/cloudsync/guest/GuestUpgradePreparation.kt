package com.flashcardsopensourceapp.data.local.repository.cloudsync.guest

import com.flashcardsopensourceapp.data.local.ai.store.GuestAiSessionStore
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestUpgradePreparation
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudSignInReauthenticationRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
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
    val settings = preferencesStore.currentCloudSettings()
    val guest = preparation.guestSession
    check((settings.cloudState == CloudAccountState.GUEST || settings.cloudState == CloudAccountState.DISCONNECTED) &&
        settings.installationId == preparation.installationId &&
        preferencesStore.loadCloudCredentialRecoveryState() == null &&
        preferencesStore.currentServerConfiguration() == preparation.configuration &&
        preparation.sourceWorkspaceId == guest.workspaceId &&
        (settings.activeWorkspaceId ?: settings.linkedWorkspaceId) == preparation.sourceWorkspaceId &&
        (settings.linkedUserId == null || settings.linkedUserId == guest.userId) &&
        (settings.linkedWorkspaceId == null || settings.linkedWorkspaceId == guest.workspaceId) &&
        database.workspaceDao().loadWorkspaceById(preparation.sourceWorkspaceId) != null) {
        "The installation, server or local workspace changed during guest sign-in."
    }
    withContext(Dispatchers.IO) {
        val stored = guestSessionStore.loadSession(guest.workspaceId, preparation.configuration)
            ?: guestSessionStore.loadSession(null, preparation.configuration)
        check(stored == guest && !stored.isAnalyticsOnly && preferencesStore.loadCredentials() == null) {
            "The original guest or stored account changed during guest sign-in."
        }
    }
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
