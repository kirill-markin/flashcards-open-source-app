package com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime

import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestUpgradePreparation
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudAccountDeletedException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryReason
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkContext
import com.flashcardsopensourceapp.data.local.model.cloud.StoredCloudCredentials
import com.flashcardsopensourceapp.data.local.model.cloud.shouldRefreshCloudIdToken
import com.flashcardsopensourceapp.data.local.model.sync.CloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.model.sync.preservingLocalAccountIdentity
import com.flashcardsopensourceapp.data.local.repository.cloudsync.account.CloudIdentityResetCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.account.linkedCredentialRecoveryConfigurationMatches
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.refreshGuestUpgradePreparation
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.isGuestUpgradeSessionRevoked
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.requireGuestUpgradePreparationSignInAgain
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext

internal data class AuthenticatedCloudSession(
    val configuration: CloudServiceConfiguration,
    val credentials: StoredCloudCredentials,
    val accountSnapshot: CloudAccountSnapshot
)

// Called under the cloud operation lock. Once a refresh spends a token, save its replacement even on cancellation.
internal suspend fun CloudPreferencesStore.loadLinkedCredentials(
    configuration: CloudServiceConfiguration,
    remoteService: CloudRemoteGateway
): StoredCloudCredentials {
    val settings = requirePersistedCloudSettings()
    check(settings.cloudState == CloudAccountState.LINKED && !settings.linkedUserId.isNullOrBlank() &&
        configuration == currentServerConfiguration()
    ) { "Cloud account or server changed before session refresh." }
    val stored = requireNotNull(withContext(Dispatchers.IO) { loadCredentials() }) { "Cloud account is not signed in." }
    if (!shouldRefreshCloudIdToken(stored.idTokenExpiresAtMillis, System.currentTimeMillis())) return stored
    return withContext(NonCancellable) {
        val refreshed = remoteService.refreshIdToken(stored.refreshToken, configuration.authBaseUrl)
        withContext(Dispatchers.IO) { saveCredentials(refreshed) }
        refreshed
    }
}

internal class CloudSessionProvider(
    private val preferencesStore: CloudPreferencesStore,
    private val remoteService: CloudRemoteGateway,
    private val operationCoordinator: CloudOperationCoordinator,
    private val resetCoordinator: CloudIdentityResetCoordinator
) {
    suspend fun authenticatedSession(): AuthenticatedCloudSession = operationCoordinator.runExclusive {
        val settings = preferencesStore.currentCloudSettings()
        val apiBaseUrl = preferencesStore.currentServerConfiguration().apiBaseUrl
        try {
            loadAuthenticatedSession()
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            if (isRemoteAccountDeletedError(error) && settings.cloudState == CloudAccountState.LINKED &&
                settings.linkedUserId != null
            ) {
                resetCoordinator.disconnectDeletedCloudIdentityPreservingLocalState(
                    apiBaseUrl, settings.linkedUserId, settings.installationId
                )
                throw BoundCloudAccountDeletedException(error)
            }
            throw error
        }
    }

    // Deletion and maintenance own their 410 handling, including failures during refresh or /me.
    suspend fun authenticatedSessionForAccountOperation(): AuthenticatedCloudSession {
        operationCoordinator.requireExclusiveOperation(operationName = "Account operation")
        return loadAuthenticatedSession()
    }

    private suspend fun loadAuthenticatedSession(): AuthenticatedCloudSession {
        val configuration: CloudServiceConfiguration = preferencesStore.currentServerConfiguration()
        val refreshedCredentials = preferencesStore.loadLinkedCredentials(configuration, remoteService)
        val guideAccount = preferencesStore.firstCardAdditionAccount(
            configuration.apiBaseUrl, preferencesStore.currentCloudSettings().linkedUserId
        )
        val accountSnapshot = preferencesStore.withAccountPreferencesRead(guideAccount) { read ->
            val accountSnapshot: CloudAccountSnapshot = fetchCloudAccount(
                credentials = refreshedCredentials,
                configuration = configuration
            )
            requireFetchedAccountMatchesActiveLinkedIdentity(accountSnapshot = accountSnapshot)
            preferencesStore.saveVerifiedAccountPreferences(read, accountSnapshot)
            accountSnapshot
        }

        return AuthenticatedCloudSession(
            configuration = configuration,
            credentials = refreshedCredentials,
            accountSnapshot = accountSnapshot
        )
    }

    suspend fun authenticatedSession(linkContext: CloudWorkspaceLinkContext): AuthenticatedCloudSession {
        return authenticatedSession(linkContext, socialAttemptId = null, guestPreparation = null)
    }

    suspend fun authenticatedSession(
        linkContext: CloudWorkspaceLinkContext,
        socialAttemptId: String?,
        guestPreparation: PendingGuestUpgradePreparation?
    ): AuthenticatedCloudSession {
        operationCoordinator.requireExclusiveOperation(operationName = "Workspace link session")
        val configuration = preferencesStore.currentServerConfiguration()
        val settings = preferencesStore.currentCloudSettings()
        try {
            val pending = socialAttemptId?.let { attempt ->
                val stored = withContext(Dispatchers.IO) { preferencesStore.socialAuthStore.loadPending() }
                check(stored != null && stored.localId == attempt && stored.configuration == configuration &&
                    stored.installationId == preferencesStore.currentCloudSettings().installationId &&
                    stored.acceptedUserId == linkContext.userId && stored.acceptedSession != null &&
                    stored.preparedContext != null) {
                    "Workspace setup requires the matching accepted social sign-in."
                }
                stored
            }
            val linkCredentials: StoredCloudCredentials = pending?.acceptedSession?.credentials
                ?: preferencesStore.credentialsForEmailLink(linkContext)
            val refreshedCredentials = withContext(NonCancellable) {
                val credentials = when {
                    guestPreparation != null ->
                        refreshGuestUpgradePreparation(guestPreparation, preferencesStore, remoteService).credentials
                    shouldRefreshCloudIdToken(linkCredentials.idTokenExpiresAtMillis, System.currentTimeMillis()) ->
                        remoteService.refreshIdToken(
                            refreshToken = linkCredentials.refreshToken,
                            authBaseUrl = configuration.authBaseUrl
                        )
                    else -> linkCredentials
                }
                if (pending == null && credentials != linkContext.credentials) {
                    preferencesStore.rememberEmailLinkRefresh(
                        configuration, settings.installationId, linkContext.userId, linkContext.credentials, credentials
                    )
                } else if (pending != null && pending.acceptedSession?.credentials != credentials) {
                    withContext(Dispatchers.IO) {
                        preferencesStore.socialAuthStore.savePending(pending.copy(
                            acceptedSession = requireNotNull(pending.acceptedSession).copy(credentials = credentials),
                            preparedContext = requireNotNull(pending.preparedContext).copy(credentials = credentials)
                        ))
                    }
                }
                credentials
            }
            val account = preferencesStore.firstCardAdditionAccount(configuration.apiBaseUrl, linkContext.userId)
            val accountSnapshot = preferencesStore.withAccountPreferencesRead(account) { read ->
                val snapshot = fetchCloudAccount(credentials = refreshedCredentials, configuration = configuration)
                require(snapshot.userId == linkContext.userId) {
                    "Cloud account changed during workspace setup. Start sign-in again."
                }
                preferencesStore.acknowledgeReviewTimingRead(read, snapshot)
                snapshot
            }

            return AuthenticatedCloudSession(
                configuration = configuration,
                credentials = refreshedCredentials,
                accountSnapshot = accountSnapshot
            )
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            if (guestPreparation != null && error is CloudRemoteException && error.isGuestUpgradeSessionRevoked()) {
                val latestPreparation = withContext(Dispatchers.IO) {
                    requireNotNull(preferencesStore.loadGuestUpgradePreparation())
                }
                requireGuestUpgradePreparationSignInAgain(latestPreparation, preferencesStore, error)
            }
            if (guestPreparation == null && isRemoteAccountDeletedError(error) &&
                settings.cloudState == CloudAccountState.LINKED && settings.linkedUserId == linkContext.userId
            ) {
                resetCoordinator.disconnectDeletedCloudIdentityPreservingLocalState(
                    configuration.apiBaseUrl, linkContext.userId, settings.installationId
                )
                throw BoundCloudAccountDeletedException(error)
            }
            throw error
        }
    }

    suspend fun fetchCloudAccount(
        credentials: StoredCloudCredentials,
        configuration: CloudServiceConfiguration
    ): CloudAccountSnapshot {
        val snapshot = remoteService.fetchCloudAccount(
            apiBaseUrl = configuration.apiBaseUrl,
            authorizationHeader = "Bearer ${credentials.idToken}"
        )
        val settings = preferencesStore.currentCloudSettings()
        val recovery = if (settings.cloudState == CloudAccountState.DISCONNECTED) {
            preferencesStore.loadCloudCredentialRecoveryState()
        } else null
        val identity = if (recovery?.reason == CloudCredentialRecoveryReason.LINKED_CREDENTIALS_MISSING &&
            recovery.installationId == settings.installationId && configuration == preferencesStore.currentServerConfiguration() &&
            linkedCredentialRecoveryConfigurationMatches(recovery, configuration)
        ) settings.copy(cloudState = CloudAccountState.LINKED, linkedUserId = recovery.linkedUserId) else settings
        return snapshot.preservingLocalAccountIdentity(identity)
    }

    private suspend fun requireFetchedAccountMatchesActiveLinkedIdentity(accountSnapshot: CloudAccountSnapshot) {
        val cloudSettings: CloudSettings = preferencesStore.currentCloudSettings()
        if (cloudSettings.cloudState != CloudAccountState.LINKED) {
            return
        }

        val expectedUserId: String = cloudSettings.linkedUserId?.trim()?.ifEmpty { null } ?: return
        if (expectedUserId == accountSnapshot.userId) {
            return
        }

        operationCoordinator.runExclusive {
            resetCoordinator.resetLocalStateForLinkedAccountMismatch()
        }
        throw IllegalStateException(
            "Cloud account changed during authenticated session refresh. Local cloud identity was reset; sign in again."
        )
    }
}
