package com.flashcardsopensourceapp.data.local.repository.cloudsync.account

import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.ai.store.AiChatHistoryStore
import com.flashcardsopensourceapp.data.local.ai.store.AiChatPreferencesStore
import com.flashcardsopensourceapp.data.local.ai.store.AiChatStagedAttachmentStore
import com.flashcardsopensourceapp.data.local.ai.store.GuestAiSessionStore
import com.flashcardsopensourceapp.data.local.ai.store.OwnOpenAiKeyStore
import com.flashcardsopensourceapp.data.local.bootstrap.ensureLocalWorkspaceShell
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.DeletedAccountDisconnection
import com.flashcardsopensourceapp.data.local.cloud.GuestUpgradeCheckpoint
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestUpgradePreparation
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestUpgradeState
import com.flashcardsopensourceapp.data.local.cloud.sync.retireReviewOwner
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncLocalStore
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.isRemoteAccountDeletedError
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.reviewModeOwnerKey
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.verifiedUpgradeGuestIdOrNull
import com.flashcardsopensourceapp.data.local.model.ai.StoredGuestAiSession
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.AccountDeletionState
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudAccountDeletedException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryReason
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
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

    internal suspend fun finishConfirmedAccountDeletion() = withContext(NonCancellable + Dispatchers.IO) {
        cloudPreferencesStore.markAccountDeletionConfirmed()
        resetLocalStateForCloudIdentityChange()
    }

    internal suspend fun resumeDeletedIdentityCleanupIfNeeded() {
        if (cloudPreferencesStore.hasConfirmedAccountDeletion()) {
            finishConfirmedAccountDeletion()
            return
        }
        val deleted = cloudPreferencesStore.pendingDeletedAccountDisconnection() ?: return
        disconnectDeletedCloudIdentityPreservingLocalState(deleted.apiBaseUrl, deleted.userId, deleted.installationId)
    }

    /** The credential authenticates an account other than the linked one: an owner change, so a completed onboarding carries. */
    suspend fun resetLocalStateForLinkedAccountMismatch() = withContext(NonCancellable + Dispatchers.IO) {
        cloudPreferencesStore.clearCredentials()
        resetLocalIdentity({
            val blocker = identityReplacementBlocker() ?: if (database.outboxDao().countOutboxEntries() > 0) {
                "Sync the remaining offline changes before replacing this account."
            } else null
            if (blocker != null) {
                val settings = cloudPreferencesStore.requirePersistedCloudSettings()
                if (settings.cloudState == CloudAccountState.LINKED) {
                    val configuration = cloudPreferencesStore.currentServerConfiguration()
                    cloudPreferencesStore.saveCloudCredentialRecoveryState(
                        CloudCredentialRecoveryState(
                            reason = CloudCredentialRecoveryReason.LINKED_CREDENTIALS_MISSING,
                            previousCloudState = settings.cloudState,
                            installationId = settings.installationId,
                            linkedUserId = settings.linkedUserId,
                            linkedWorkspaceId = settings.linkedWorkspaceId,
                            activeWorkspaceId = settings.activeWorkspaceId,
                            linkedEmail = settings.linkedEmail,
                            configurationMode = configuration.mode,
                            apiBaseUrl = configuration.apiBaseUrl,
                            detectedAtMillis = System.currentTimeMillis()
                        )
                    )
                    disconnectCloudIdentityPreservingLocalStateLocked()
                }
                error("Account mismatch. Sign in with the original account. $blocker")
            }
        }, carriesCompletedOnboarding = true)
    }

    suspend fun resetLocalStateForSignOut() {
        resetLocalIdentity(cloudPreferencesStore::clearCredentialsRetainingSignInHint, carriesCompletedOnboarding = false)
    }

    private suspend fun identityReplacementBlocker(): String? {
        for (workspace in database.workspaceDao().loadWorkspaces()) {
            val id = workspace.workspaceId
            if (database.syncStateDao().loadSyncState(id)?.pendingReviewHistoryImport == true ||
                database.outboxDao().hasPersonalOutbox(id)
            ) return "Finish syncing workspace '$id' before replacing this account or server."
            if (database.outboxDao().countPersonalOutbox(id) > 0) {
                return "Rejected Practice or Later records in '$id' cannot transfer. Review them on the original account."
            }
        }
        return null
    }

    internal suspend fun changeServer(change: () -> Unit) {
        resetLocalIdentity({
            identityReplacementBlocker()?.let { error(it) }
            // A failed credential write must leave the credentials bound to their original server.
            cloudPreferencesStore.clearCredentials()
            change()
        }, carriesCompletedOnboarding = false)
    }

    private suspend fun resetLocalIdentity(
        clearSession: suspend () -> Unit, carriesCompletedOnboarding: Boolean
    ) {
        withContext(Dispatchers.IO) {
            resetMutex.withLock {
                cloudPreferencesStore.withDeletedIdentityWritesBlocked {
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
                }
                onLocalWorkspaceRecreated(requireNotNull(cloudPreferencesStore.currentCloudSettings().activeWorkspaceId))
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

    internal suspend fun preserveUnverifiedGuestTransfer(
        guest: StoredGuestAiSession, pending: GuestUpgradeCheckpoint?, syncLocalStore: SyncLocalStore
    ) {
        withContext(NonCancellable + Dispatchers.IO) {
            val settings = cloudPreferencesStore.requirePersistedCloudSettings()
            val configuration = cloudPreferencesStore.currentServerConfiguration()
            check(settings.cloudState == CloudAccountState.GUEST && !guest.isAnalyticsOnly && guest.userId.isNotBlank() &&
                (settings.activeWorkspaceId ?: settings.linkedWorkspaceId) == guest.workspaceId &&
                pending == cloudPreferencesStore.loadGuestUpgradeCheckpoint() &&
                guestForDisconnection(settings, guest.workspaceId, pending) == guest &&
                cloudPreferencesStore.loadCredentials() == null && cloudPreferencesStore.loadCloudCredentialRecoveryState() == null
            ) { "The original guest transfer changed during account recovery." }
            val recovery = CloudCredentialRecoveryState(
                reason = CloudCredentialRecoveryReason.GUEST_SESSION_MISSING,
                previousCloudState = settings.cloudState,
                installationId = settings.installationId,
                linkedUserId = guest.userId,
                linkedWorkspaceId = settings.linkedWorkspaceId,
                activeWorkspaceId = settings.activeWorkspaceId,
                linkedEmail = settings.linkedEmail,
                configurationMode = configuration.mode,
                apiBaseUrl = configuration.apiBaseUrl,
                detectedAtMillis = System.currentTimeMillis()
            )
            resumeMissingGuestDisconnection(recovery, syncLocalStore, expectedGuest = guest)
        }
    }

    private suspend fun guestForDisconnection(
        settings: CloudSettings,
        source: String,
        checkpoint: GuestUpgradeCheckpoint?
    ): StoredGuestAiSession? {
        val configuration = cloudPreferencesStore.currentServerConfiguration()
        return when (checkpoint) {
            is PendingGuestUpgradeState -> {
                val owner = if (checkpoint.mergeLink == null) settings.linkedUserId
                    else cloudPreferencesStore.verifiedUpgradeGuestIdOrNull(source)
                check(checkpoint.completion == null && checkpoint.guestUpgradeMode == CloudGuestUpgradeMode.MERGE_REQUIRED &&
                    checkpoint.configuration == configuration && owner == checkpoint.guestSession.userId
                ) { "A different sign-in is pending during guest recovery." }
                checkpoint.guestSession
            }
            is PendingGuestUpgradePreparation -> {
                check(checkpoint.readyToPrepare && checkpoint.account == null &&
                    cloudPreferencesStore.verifiedUpgradeGuestIdOrNull(source) == checkpoint.guestSession.userId
                ) { "A different guest preparation is pending during recovery." }
                checkpoint.guestSession
            }
            null -> if (settings.linkedUserId == null && settings.linkedWorkspaceId == null) {
                guestAiSessionStore.loadSession(source, configuration) ?: guestAiSessionStore.loadSession(null, configuration)
            } else null
        }
    }

    internal suspend fun resumeMissingGuestDisconnection(
        recovery: CloudCredentialRecoveryState,
        syncLocalStore: SyncLocalStore,
        expectedGuest: StoredGuestAiSession? = null
    ) {
        withContext(NonCancellable + Dispatchers.IO) {
            resetMutex.withLock {
                cloudPreferencesStore.withDeletedIdentityWritesBlocked {
                    val settings = cloudPreferencesStore.requirePersistedCloudSettings()
                    if (expectedGuest == null && settings.cloudState != CloudAccountState.GUEST) return@withDeletedIdentityWritesBlocked
                    check(settings.cloudState == CloudAccountState.GUEST) { "Guest identity changed before recovery." }
                    val source = requireNotNull(database.workspaceDao().loadWorkspaces().singleOrNull()).workspaceId
                    syncLocalStore.verifyMissingGuestReviewSource(recovery, retainedId = null)
                    // On resume the recovery marker can outlive either credential store.
                    val guest = guestForDisconnection(settings, source, cloudPreferencesStore.loadGuestUpgradeCheckpoint())
                    val saved = cloudPreferencesStore.loadCloudCredentialRecoveryState()
                    val matches = if (expectedGuest == null) saved == recovery else saved == null && guest == expectedGuest
                    check(matches && cloudPreferencesStore.loadCredentials() == null &&
                        (guest == null || !guest.isAnalyticsOnly && guest.workspaceId == source && guest.userId == recovery.linkedUserId)
                    ) { "The original guest session changed during local recovery." }
                    if (expectedGuest != null) cloudPreferencesStore.saveCloudCredentialRecoveryState(recovery)
                    if (guest != null) guestAiSessionStore.clearMatchingSession(guest)
                    check(guestAiSessionStore.loadAnySession(cloudPreferencesStore.currentServerConfiguration()) == null) {
                        "The stored guest changed during local recovery."
                    }
                    disconnectCloudIdentityPreservingLocalStateLocked()
                }
            }
        }
    }

    private suspend fun localOwner(settings: CloudSettings): String? = when (settings.cloudState) {
        CloudAccountState.LINKED -> settings.linkedUserId
        CloudAccountState.GUEST -> settings.linkedUserId ?: settings.activeWorkspaceId?.let {
            cloudPreferencesStore.verifiedUpgradeGuestIdOrNull(it)
        }
        else -> null
    }

    internal suspend fun <Result> withAccountDeletionHandling(
        apiBaseUrl: String,
        userId: String,
        request: suspend () -> Result
    ): Result {
        val settings = cloudPreferencesStore.currentCloudSettings()
        try {
            return request()
        } catch (error: CloudRemoteException) {
            if (isRemoteAccountDeletedError(error) && withContext(NonCancellable) { localOwner(settings) } == userId) {
                disconnectDeletedCloudIdentityPreservingLocalState(apiBaseUrl, userId, settings.installationId)
                throw BoundCloudAccountDeletedException(error)
            }
            throw error
        }
    }

    // Retire the verified credential, private learning data and analytics identity together.
    // The local workspace, shared cards and installation survive a remote deletion.
    internal suspend fun disconnectDeletedCloudIdentityPreservingLocalState(
        apiBaseUrl: String,
        userId: String,
        installationId: String
    ) {
        withContext(NonCancellable + Dispatchers.IO) {
            val original = cloudPreferencesStore.requirePersistedCloudSettings()
            if (original.cloudState == CloudAccountState.LINKED &&
                cloudPreferencesStore.currentAccountDeletionState() != AccountDeletionState.Hidden
            ) {
                check(original.installationId == installationId && original.linkedUserId == userId &&
                    cloudPreferencesStore.currentServerConfiguration().apiBaseUrl == apiBaseUrl
                ) { "Account, installation or server changed during deletion." }
                finishConfirmedAccountDeletion()
                return@withContext
            }
            resetMutex.withLock {
                cloudPreferencesStore.withDeletedIdentityWritesBlocked {
                    val pending = cloudPreferencesStore.pendingDeletedAccountDisconnection()
                    val confirmed = DeletedAccountDisconnection(
                        apiBaseUrl, installationId, userId, original.activeWorkspaceId ?: original.linkedWorkspaceId
                    )
                    check(original.installationId == installationId &&
                        cloudPreferencesStore.currentServerConfiguration().apiBaseUrl == apiBaseUrl &&
                        (if (pending == null) localOwner(original) == userId else pending == confirmed &&
                            (localOwner(original) ?: userId) == userId)
                    ) { "The deleted account no longer owns this local workspace." }
                    if (pending == null) cloudPreferencesStore.markDeletedAccountDisconnection(confirmed)
                    val workspaces = database.withTransaction {
                        val settings = cloudPreferencesStore.requirePersistedCloudSettings()
                        check(settings == original && cloudPreferencesStore.pendingDeletedAccountDisconnection() == confirmed &&
                            cloudPreferencesStore.currentServerConfiguration().apiBaseUrl == apiBaseUrl
                        ) { "Account, installation or server changed before processing account deletion." }
                        val owner = reviewModeOwnerKey(settings.copy(linkedUserId = userId), apiBaseUrl)
                        val local = reviewModeOwnerKey(
                            settings.copy(cloudState = CloudAccountState.DISCONNECTED, linkedUserId = null), apiBaseUrl
                        )
                        val workspaces = database.workspaceDao().loadWorkspaces()
                        for (workspace in workspaces) {
                            database.retireReviewOwner(owner, local, workspace.workspaceId)
                        }
                        workspaces
                    }
                    for (workspace in workspaces) {
                        cloudPreferencesStore.cardMaintenanceAttemptStore.clear(workspace.workspaceId)
                    }
                    guestAiSessionStore.clearAllSessions()
                    disconnectCloudIdentityPreservingLocalStateLocked(clearDeletionState = false)
                    cloudPreferencesStore.clearCloudCredentialRecoveryState()
                    cloudPreferencesStore.clearAccountPreferences()
                    ownOpenAiKeyStore.clear()
                    onCloudIdentityReset()
                    cloudPreferencesStore.clearAccountDeletionState()
                }
            }
        }
    }

    private suspend fun disconnectCloudIdentityPreservingLocalStateLocked(clearDeletionState: Boolean = true) {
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
        if (clearDeletionState) cloudPreferencesStore.clearAccountDeletionState()
    }
}
