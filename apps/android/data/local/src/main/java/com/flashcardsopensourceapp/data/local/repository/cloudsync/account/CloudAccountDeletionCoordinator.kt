package com.flashcardsopensourceapp.data.local.repository.cloudsync.account

import com.flashcardsopensourceapp.data.local.ai.store.GuestAiSessionStore
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncLocalStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.model.cloud.AccountDeletionState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudSignInReauthenticationRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudAccountDeletedException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeDestinationUnavailableException
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.resumePendingGuestUpgradeRecoveryIfNeeded
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudOperationCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudSessionProvider
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.isRemoteAccountDeletedError
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext

private const val accountDeletionConfirmationTextForCloudApi: String = "delete my account"

internal class CloudAccountDeletionCoordinator(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val remoteService: CloudRemoteGateway,
    private val syncLocalStore: SyncLocalStore,
    private val operationCoordinator: CloudOperationCoordinator,
    private val resetCoordinator: CloudIdentityResetCoordinator,
    private val guestSessionStore: GuestAiSessionStore,
    private val sessionProvider: CloudSessionProvider,
    private val appVersion: String
) {
    private var isAccountDeletionRunning: Boolean = false

    suspend fun beginAccountDeletion() {
        operationCoordinator.runExclusive { runAccountDeletion() }
    }

    suspend fun resumePendingAccountDeletionIfNeeded() {
        operationCoordinator.runExclusive {
            if (preferencesStore.hasConfirmedAccountDeletion() || preferencesStore.pendingDeletedAccountDisconnection() != null) {
                resetCoordinator.resumeDeletedIdentityCleanupIfNeeded()
                return@runExclusive
            }
            if (preferencesStore.currentAccountDeletionState() == AccountDeletionState.Hidden) return@runExclusive
            if (withContext(Dispatchers.IO) { preferencesStore.loadPendingGuestUpgrade()?.boundCloudLink != null }) {
                return@runExclusive
            }
            try {
                resumePendingGuestUpgradeIfNeeded()
            } catch (_: BoundCloudAccountDeletedException) {
                return@runExclusive
            } catch (_: CloudGuestUpgradeDestinationUnavailableException) {
                return@runExclusive
            } catch (_: BoundCloudSignInReauthenticationRequiredException) {
                return@runExclusive
            }
            if (preferencesStore.currentAccountDeletionState() == AccountDeletionState.Hidden) {
                return@runExclusive
            }
            runAccountDeletion()
        }
    }

    suspend fun retryPendingAccountDeletion() {
        operationCoordinator.runExclusive {
            if (preferencesStore.currentAccountDeletionState() != AccountDeletionState.Hidden) runAccountDeletion()
        }
    }

    suspend fun deleteAccount(confirmationText: String) {
        require(confirmationText == accountDeletionConfirmationTextForCloudApi) {
            "Type \"$accountDeletionConfirmationTextForCloudApi\" exactly to confirm account deletion."
        }
        operationCoordinator.runExclusive { runAccountDeletion(confirmationText) }
    }

    private suspend fun deleteLinkedAccount(confirmationText: String) {
        if (preferencesStore.hasConfirmedAccountDeletion() || preferencesStore.pendingDeletedAccountDisconnection() != null) {
            resetCoordinator.resumeDeletedIdentityCleanupIfNeeded()
            return
        }
        val settings = preferencesStore.requirePersistedCloudSettings()
        val configuration = preferencesStore.currentServerConfiguration()
        check(settings.cloudState == CloudAccountState.LINKED && !settings.linkedUserId.isNullOrBlank()) {
            "Sign in to the linked account before deleting it."
        }
        preferencesStore.markAccountDeletionInProgress()
        try {
            val session = sessionProvider.authenticatedSessionForAccountOperation()
            check(session.configuration == configuration && session.accountSnapshot.userId == settings.linkedUserId) {
                "The signed-in account changed before deletion."
            }
            remoteService.deleteAccount(configuration.apiBaseUrl, session.credentials.idToken, confirmationText)
        } catch (error: CloudRemoteException) {
            // A lost DELETE response can make the next refresh or /me the first confirmation.
            if (!isRemoteAccountDeletedError(error)) throw error
        }
        withContext(NonCancellable) {
            check(preferencesStore.requirePersistedCloudSettings() == settings &&
                preferencesStore.currentServerConfiguration() == configuration
            ) { "Account, installation or server changed during deletion." }
            resetCoordinator.finishConfirmedAccountDeletion()
        }
    }

    private suspend fun runAccountDeletion(confirmationText: String? = null) {
        if (isAccountDeletionRunning) {
            return
        }

        isAccountDeletionRunning = true
        try {
            deleteLinkedAccount(confirmationText ?: accountDeletionConfirmationTextForCloudApi)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            if (preferencesStore.hasConfirmedAccountDeletion() ||
                preferencesStore.currentAccountDeletionState() == AccountDeletionState.Hidden
            ) throw error
            preferencesStore.markAccountDeletionFailed(
                message = error.message ?: "Account deletion failed."
            )
            if (confirmationText != null) throw error
        } finally {
            isAccountDeletionRunning = false
        }
    }

    private suspend fun resumePendingGuestUpgradeIfNeeded() {
        resumePendingGuestUpgradeRecoveryIfNeeded(
            database = database,
            preferencesStore = preferencesStore,
            remoteService = remoteService,
            syncLocalStore = syncLocalStore,
            guestSessionStore = guestSessionStore,
            resetCoordinator = resetCoordinator,
            appVersion = appVersion,
            onGuestCompletionStarted = {},
            onGuestCompletionFinished = {}
        )
    }
}
