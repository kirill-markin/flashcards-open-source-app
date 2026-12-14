package com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime

import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestUpgradePreparation
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkContext
import com.flashcardsopensourceapp.data.local.model.cloud.StoredCloudCredentials
import com.flashcardsopensourceapp.data.local.model.cloud.shouldRefreshCloudIdToken
import com.flashcardsopensourceapp.data.local.model.sync.CloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.model.sync.preservingLocalAccountIdentity
import com.flashcardsopensourceapp.data.local.repository.cloudsync.account.CloudIdentityResetCoordinator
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

private data class RefreshedLinkCredentials(
    val linkContextCredentials: StoredCloudCredentials,
    val refreshedCredentials: StoredCloudCredentials
)

internal class CloudSessionProvider(
    private val preferencesStore: CloudPreferencesStore,
    private val remoteService: CloudRemoteGateway,
    private val operationCoordinator: CloudOperationCoordinator,
    private val resetCoordinator: CloudIdentityResetCoordinator
) {
    /**
     * The newest credential refreshed from a link context's credential. The context is immutable
     * and a retry after a failed link resends it, while a rotated refresh token has already spent
     * the one it holds. Social sign-in instead persists its accepted session before fetching workspaces.
     * Accessed only under the cloud operation lock.
     */
    private var refreshedLinkCredentials: RefreshedLinkCredentials? = null

    suspend fun authenticatedSession(): AuthenticatedCloudSession = operationCoordinator.runExclusive {
        try {
            loadAuthenticatedSession()
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            if (isRemoteAccountDeletedError(error = error)) {
                resetLocalStateForDeletedAccount()
                throw IllegalStateException("Your account has already been deleted.")
            }
            throw error
        }
    }

    suspend fun authenticatedSessionForCardMaintenance(): AuthenticatedCloudSession {
        operationCoordinator.requireExclusiveOperation(operationName = "Card maintenance session")
        return loadAuthenticatedSession()
    }

    private suspend fun loadAuthenticatedSession(): AuthenticatedCloudSession {
        val configuration: CloudServiceConfiguration = preferencesStore.currentServerConfiguration()
        val storedCredentials: StoredCloudCredentials = requireNotNull(
            withContext(Dispatchers.IO) { preferencesStore.loadCredentials() }
        ) {
            "Cloud account is not signed in."
        }

        val refreshedCredentials: StoredCloudCredentials = if (
            shouldRefreshCloudIdToken(
                idTokenExpiresAtMillis = storedCredentials.idTokenExpiresAtMillis,
                nowMillis = System.currentTimeMillis()
            )
        ) {
            // Once the refresh spends the stored token, a cancelled caller must not drop the rotated one.
            withContext(NonCancellable) {
                remoteService.refreshIdToken(
                    refreshToken = storedCredentials.refreshToken,
                    authBaseUrl = configuration.authBaseUrl
                ).also { credentials ->
                    withContext(Dispatchers.IO) {
                        preferencesStore.saveCredentials(credentials)
                    }
                }
            }
        } else {
            storedCredentials
        }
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
        try {
            val configuration: CloudServiceConfiguration = preferencesStore.currentServerConfiguration()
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
                ?: refreshedLinkCredentials
                ?.takeIf { carried -> carried.linkContextCredentials == linkContext.credentials }
                ?.refreshedCredentials
                ?: linkContext.credentials
            val refreshedCredentials: StoredCloudCredentials = if (guestPreparation != null) {
                refreshGuestUpgradePreparation(guestPreparation, preferencesStore, remoteService).credentials
            } else if (
                shouldRefreshCloudIdToken(
                    idTokenExpiresAtMillis = linkCredentials.idTokenExpiresAtMillis,
                    nowMillis = System.currentTimeMillis()
                )
            ) {
                // Once the refresh spends the carried token, a cancelled caller must not drop the rotated one.
                withContext(NonCancellable) {
                    remoteService.refreshIdToken(
                        refreshToken = linkCredentials.refreshToken,
                        authBaseUrl = configuration.authBaseUrl
                    ).also { credentials ->
                        if (pending == null) {
                            refreshedLinkCredentials = RefreshedLinkCredentials(
                                linkContextCredentials = linkContext.credentials,
                                refreshedCredentials = credentials
                            )
                        } else {
                            withContext(Dispatchers.IO) {
                                preferencesStore.socialAuthStore.savePending(pending.copy(
                                    acceptedSession = requireNotNull(pending.acceptedSession).copy(credentials = credentials),
                                    preparedContext = requireNotNull(pending.preparedContext).copy(credentials = credentials)
                                ))
                            }
                        }
                    }
                }
            } else {
                linkCredentials
            }
            if (guestPreparation != null && pending != null && pending.acceptedSession?.credentials != refreshedCredentials) {
                withContext(Dispatchers.IO) {
                    preferencesStore.socialAuthStore.savePending(pending.copy(
                        acceptedSession = requireNotNull(pending.acceptedSession).copy(credentials = refreshedCredentials),
                        preparedContext = requireNotNull(pending.preparedContext).copy(credentials = refreshedCredentials)
                    ))
                }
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
            if (guestPreparation == null && isRemoteAccountDeletedError(error = error)) {
                resetLocalStateForDeletedAccount()
                throw IllegalStateException("Your account has already been deleted.")
            }
            throw error
        }
    }

    suspend fun fetchCloudAccount(
        credentials: StoredCloudCredentials,
        configuration: CloudServiceConfiguration
    ): CloudAccountSnapshot {
        return remoteService.fetchCloudAccount(
            apiBaseUrl = configuration.apiBaseUrl,
            authorizationHeader = "Bearer ${credentials.idToken}"
        ).preservingLocalAccountIdentity(
            settings = preferencesStore.currentCloudSettings()
        )
    }

    private suspend fun resetLocalStateForDeletedAccount() {
        operationCoordinator.runExclusive {
            resetCoordinator.resetLocalStateForCloudIdentityChange()
        }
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
