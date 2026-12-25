package com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime

import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.StoredCloudCredentials
import com.flashcardsopensourceapp.data.local.model.cloud.shouldRefreshCloudIdToken
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.isTerminalBoundCloudRefreshRejection
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext

internal suspend fun CloudPreferencesStore.loadLinkedCredentials(
    configuration: CloudServiceConfiguration,
    expectedSettings: CloudSettings,
    remoteService: CloudRemoteGateway,
    operationCoordinator: CloudOperationCoordinator
): StoredCloudCredentials = operationCoordinator.runExclusive {
    loadCloudCredentialRecoveryState()?.let { throw CloudCredentialRecoveryRequiredException(it) }
    val settings = requirePersistedCloudSettings()
    check(settings == expectedSettings && settings.cloudState == CloudAccountState.LINKED &&
        !settings.linkedUserId.isNullOrBlank() && configuration == currentServerConfiguration()
    ) { "Cloud account, workspace or server changed before session refresh." }
    // Load under the same lock as the exchange so a waiter sees the preceding rotation.
    val stored = requireNotNull(withContext(Dispatchers.IO) { loadCredentials() }) {
        "Cloud account is not signed in."
    }
    if (!shouldRefreshCloudIdToken(stored.idTokenExpiresAtMillis, System.currentTimeMillis())) return@runExclusive stored

    // A canceled caller must still finish persisting a rotation that spends the old token.
    withContext(NonCancellable) {
        val refreshed = try {
            remoteService.refreshIdToken(stored.refreshToken, configuration.authBaseUrl)
        } catch (error: CloudRemoteException) {
            if (!error.isTerminalBoundCloudRefreshRejection()) throw error
            val recovery = withContext(Dispatchers.IO) {
                markRejectedLinkedCredentials(settings, configuration, stored)
            } ?: throw error
            throw CloudCredentialRecoveryRequiredException(recovery)
        }
        withContext(Dispatchers.IO) {
            check(currentCloudSettings() == settings && currentServerConfiguration() == configuration) {
                "Cloud account, workspace or server changed during session refresh."
            }
            saveRefreshedLinkedCredentials(stored, refreshed)
        }
        refreshed
    }
}
