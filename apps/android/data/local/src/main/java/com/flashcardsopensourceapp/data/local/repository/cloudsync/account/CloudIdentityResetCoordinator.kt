package com.flashcardsopensourceapp.data.local.repository.cloudsync.account

import com.flashcardsopensourceapp.data.local.ai.store.AiChatHistoryStore
import com.flashcardsopensourceapp.data.local.ai.store.AiChatPreferencesStore
import com.flashcardsopensourceapp.data.local.ai.store.AiChatStagedAttachmentStore
import com.flashcardsopensourceapp.data.local.ai.store.GuestAiSessionStore
import com.flashcardsopensourceapp.data.local.ai.store.OwnOpenAiKeyStore
import com.flashcardsopensourceapp.data.local.bootstrap.ensureLocalWorkspaceShell
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

class CloudIdentityResetCoordinator(
    private val database: AppDatabase,
    private val cloudPreferencesStore: CloudPreferencesStore,
    private val aiChatPreferencesStore: AiChatPreferencesStore,
    private val aiChatHistoryStore: AiChatHistoryStore,
    private val aiChatStagedAttachmentStore: AiChatStagedAttachmentStore,
    private val guestAiSessionStore: GuestAiSessionStore,
    private val ownOpenAiKeyStore: OwnOpenAiKeyStore,
    /**
     * Runs last in [resetLocalStateForCloudIdentityChange] and
     * [eraseLocalDataForCredentialRecovery], with the id of the workspace they recreated, once
     * cloud state allows local card writes again. `:app` seeds the onboarding demo card here.
     */
    private val onLocalWorkspaceRecreated: suspend (workspaceId: String) -> Unit,
    /** Reports a failed onboarding carry; the reset continues, so a failed carry costs only the carry. */
    private val onFirstReviewOnboardingPersistenceFailed: (Exception) -> Unit,
    private val onCloudIdentityReset: suspend () -> Unit = {}
) {
    private val resetMutex = Mutex()

    suspend fun resetLocalStateForCloudIdentityChange() {
        resetLocalIdentity(cloudPreferencesStore::clearCredentials, carriesCompletedOnboarding = false)
    }

    /** The credential authenticates an account other than the linked one: an owner change, so a completed onboarding carries. */
    suspend fun resetLocalStateForLinkedAccountMismatch() {
        resetLocalIdentity(cloudPreferencesStore::clearCredentials, carriesCompletedOnboarding = true)
    }

    suspend fun resetLocalStateForSignOut() {
        resetLocalIdentity(cloudPreferencesStore::clearCredentialsRetainingSignInHint, carriesCompletedOnboarding = false)
    }

    private suspend fun resetLocalIdentity(clearSession: () -> Unit, carriesCompletedOnboarding: Boolean) {
        withContext(Dispatchers.IO) {
            resetMutex.withLock {
                val carriedOnboarding = carriesCompletedOnboarding &&
                    cloudPreferencesStore.currentAccountPreferences().firstReviewOnboardingCompleted == true
                clearSession()
                cloudPreferencesStore.clearCloudCredentialRecoveryState()
                cloudPreferencesStore.clearAccountPreferences()
                aiChatPreferencesStore.clearConsent()
                aiChatStagedAttachmentStore.deleteAll()
                aiChatHistoryStore.clearAllState()
                guestAiSessionStore.clearAllSessions()
                ownOpenAiKeyStore.clear()
                onCloudIdentityReset()
                database.clearAllTables()
                val activeWorkspaceId = ensureLocalWorkspaceShell(
                    database = database,
                    currentTimeMillis = System.currentTimeMillis()
                ).workspaceId
                cloudPreferencesStore.regenerateInstallationId()
                cloudPreferencesStore.updateCloudSettings(
                    cloudState = CloudAccountState.DISCONNECTED,
                    linkedUserId = null,
                    linkedWorkspaceId = null,
                    linkedEmail = null,
                    activeWorkspaceId = activeWorkspaceId
                )
                if (carriedOnboarding) {
                    // Pending, so the next owner's changeOwner carries it and the push writes true; no analytics event.
                    try {
                        cloudPreferencesStore.saveFirstReviewOnboardingCompletedForOwner(
                            completed = true,
                            owner = cloudPreferencesStore.firstReviewOnboardingOwner()
                        )
                    } catch (error: Exception) {
                        onFirstReviewOnboardingPersistenceFailed(error)
                    }
                }
                cloudPreferencesStore.clearAccountDeletionState()
                onLocalWorkspaceRecreated(activeWorkspaceId)
            }
        }
    }

    /**
     * Explicit user-confirmed recovery escape hatch. This destroys local data
     * only after a blocking credential recovery state is active, and it does
     * not contact cloud services.
     */
    suspend fun eraseLocalDataForCredentialRecovery() {
        withContext(Dispatchers.IO) {
            resetMutex.withLock {
                require(cloudPreferencesStore.loadCloudCredentialRecoveryState() != null) {
                    "Local credential recovery erase requires an active recovery state."
                }
                database.clearAllTables()
                val activeWorkspaceId = ensureLocalWorkspaceShell(
                    database = database,
                    currentTimeMillis = System.currentTimeMillis()
                ).workspaceId
                cloudPreferencesStore.regenerateInstallationId()
                cloudPreferencesStore.updateCloudSettings(
                    cloudState = CloudAccountState.DISCONNECTED,
                    linkedUserId = null,
                    linkedWorkspaceId = null,
                    linkedEmail = null,
                    activeWorkspaceId = activeWorkspaceId
                )
                cloudPreferencesStore.clearAccountDeletionState()
                cloudPreferencesStore.clearCredentials()
                cloudPreferencesStore.clearPendingGuestUpgrade()
                cloudPreferencesStore.clearAccountPreferences()
                aiChatPreferencesStore.clearConsent()
                aiChatStagedAttachmentStore.deleteAll()
                aiChatHistoryStore.clearAllState()
                guestAiSessionStore.clearAllSessions()
                ownOpenAiKeyStore.clear()
                onCloudIdentityReset()
                cloudPreferencesStore.clearCloudCredentialRecoveryState()
                onLocalWorkspaceRecreated(activeWorkspaceId)
            }
        }
    }

    /**
     * Drops cloud identity without destroying the local shell or regenerating
     * the installation identity. Use this for recoverable reconciliation
     * failures where we want an explicit disconnected state instead of a full
     * local reset.
     *
     * This is deliberately **not** an identity boundary and does not run
     * [onCloudIdentityReset]: in every caller the same person stays on this
     * install. Either they are recovering from a locally inconsistent state and
     * signing back into the same account, or their guest session was invalidated
     * server-side (`GUEST_AUTH_INVALID`, from
     * `CloudGuestSessionCoordinator.clearStoredGuestCloudSessionLocalState`) —
     * losing a session, not handing the device to somebody else. When the remote
     * account itself is gone, use
     * [disconnectDeletedCloudIdentityPreservingLocalState] instead.
     */
    suspend fun disconnectCloudIdentityPreservingLocalState() {
        withContext(Dispatchers.IO) {
            resetMutex.withLock {
                disconnectCloudIdentityPreservingLocalStateLocked()
            }
        }
    }

    /**
     * The same local disconnect, for the one case where the server account is
     * gone rather than the local state being inconsistent: a `410
     * ACCOUNT_DELETED` answer, produced when the account is deleted from
     * another device or the web while this install syncs.
     *
     * Local data is still preserved, but the person who owned the cleared
     * credential is not coming back, so this **is** an identity boundary and
     * has to run [onCloudIdentityReset] like every other one. Without it,
     * anything an account-scoped listener still holds — queued analytics events
     * above all — would survive into the next credential this install obtains,
     * and the server derives identity from the credential that carries a
     * request, not from what the payload claims.
     *
     * The stored guest session is retired for exactly the same reason, and it is
     * the credential rather than the queue: an analytics guest can now be stored
     * while `LINKED` and is read back independently of cloud state, so leaving it
     * would authenticate the next person's pre-sign-in events with the departed
     * person's guest token, and their sign-in would then link it. The
     * `analytics.identity_links` write is first-link-wins with no repair path, so
     * that misattribution would be permanent.
     */
    suspend fun disconnectDeletedCloudIdentityPreservingLocalState() {
        withContext(Dispatchers.IO) {
            resetMutex.withLock {
                database.workspaceDao().loadWorkspaces().forEach { workspace ->
                    cloudPreferencesStore.cardMaintenanceAttemptStore.clear(workspaceId = workspace.workspaceId)
                }
                disconnectCloudIdentityPreservingLocalStateLocked()
                cloudPreferencesStore.clearAccountPreferences()
                guestAiSessionStore.clearAllSessions()
                ownOpenAiKeyStore.clear()
                onCloudIdentityReset()
            }
        }
    }

    private suspend fun disconnectCloudIdentityPreservingLocalStateLocked() {
        cloudPreferencesStore.clearCredentials()
        cloudPreferencesStore.clearAccountPreferencesForCredentialLoss()
        database.syncStateDao().clearBlockedSyncState()
        val activeWorkspaceId = ensureLocalWorkspaceShell(
            database = database,
            currentTimeMillis = System.currentTimeMillis()
        ).workspaceId
        cloudPreferencesStore.updateCloudSettings(
            cloudState = CloudAccountState.DISCONNECTED,
            linkedUserId = null,
            linkedWorkspaceId = null,
            linkedEmail = null,
            activeWorkspaceId = activeWorkspaceId
        )
        cloudPreferencesStore.clearAccountDeletionState()
    }
}
