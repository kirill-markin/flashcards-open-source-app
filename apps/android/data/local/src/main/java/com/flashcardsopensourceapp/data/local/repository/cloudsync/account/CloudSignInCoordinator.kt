package com.flashcardsopensourceapp.data.local.repository.cloudsync.account

import com.flashcardsopensourceapp.data.local.ai.store.GuestAiSessionStore
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.PendingCloudEmailSignIn
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestUpgradePreparation
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestUpgradeState
import com.flashcardsopensourceapp.data.local.cloud.PreparedGuestUpgradeAccount
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncLocalStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.model.sync.CloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudAccountDeletedException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudSignInReauthenticationRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryReason
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestTransferStage
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradePreparation
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEmailSession
import com.flashcardsopensourceapp.data.local.model.cloud.CloudOtpChallenge
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSendCodeResult
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSuccessfulSignInHint
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkContext
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspacePostAuthRoute
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.model.cloud.StoredCloudCredentials
import com.flashcardsopensourceapp.data.local.model.ai.StoredGuestAiSession
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.CloudGuestSessionCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.boundSourceLinkContext
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.disconnectDeletedBoundAccount
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.isRemoteAccountDeletedError
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.drainGuestWorkspaceBeforeUpgrade
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.requireSelectedGuestUpgradeSource
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.requireDestinationAccount
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.selectedGuestUpgradeLinkContext
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.refreshGuestUpgradePreparation
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.releaseGuestPreparation
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.restoreGuestIdentity
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.verifyOriginalGuestAccount
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.requireGuestUpgradePreparationSignInAgain
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.isGuestUpgradeSessionRevoked
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.requireGuestUpgradePreparationSource
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.loadActiveGuestSessionOrNull
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.resumePendingGuestUpgradeRecoveryIfNeeded
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudOperationCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudSessionProvider
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.resolvePreferredPostAuthWorkspaceId
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import java.util.Base64
import org.json.JSONObject

internal class CloudSignInCoordinator(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val remoteService: CloudRemoteGateway,
    private val syncLocalStore: SyncLocalStore,
    private val operationCoordinator: CloudOperationCoordinator,
    private val guestSessionStore: GuestAiSessionStore,
    private val guestSessionCoordinator: CloudGuestSessionCoordinator?,
    private val sessionProvider: CloudSessionProvider,
    private val resetCoordinator: CloudIdentityResetCoordinator,
    private val appVersion: String
) {
    suspend fun sendCode(email: String): CloudSendCodeResult {
        val configuration: CloudServiceConfiguration = preferencesStore.currentServerConfiguration()
        return remoteService.sendCode(
            email = email,
            authBaseUrl = configuration.authBaseUrl
        )
    }

    suspend fun prepareVerifiedSignIn(
        credentials: StoredCloudCredentials
    ): CloudWorkspaceLinkContext = prepareSignIn(credentials, null, null, {})

    suspend fun prepareSocialSignIn(
        credentials: StoredCloudCredentials,
        socialAttemptId: String,
        beforeOfflineGuestActivation: suspend (StoredGuestAiSession) -> Unit
    ): CloudWorkspaceLinkContext = prepareSignIn(
        credentials, socialAttemptId, VerifiedGuestUpgradeProof.Social, beforeOfflineGuestActivation
    )

    suspend fun resumeEmailGuestUpgrade(): CloudWorkspaceLinkContext? = operationCoordinator.runExclusive {
        resetCoordinator.resumeDeletedIdentityCleanupIfNeeded()
        val preparation = withContext(Dispatchers.IO) { preferencesStore.loadGuestUpgradePreparation() }
        if (preparation != null) {
            if (preparation.socialAttemptId != null) return@runExclusive null
            if (preparation.requiresReauthentication) {
                requireGuestUpgradePreparationSource(preparation, database, preferencesStore, guestSessionStore)
                throw BoundCloudSignInReauthenticationRequiredException(null)
            }
            return@runExclusive continueGuestUpgradePreparation(preparation)
        }
        val pending = withContext(Dispatchers.IO) { preferencesStore.loadPendingGuestUpgrade() }
            ?: return@runExclusive null
        if (pending.selectedSocialAttemptId != null) return@runExclusive null
        if (pending.requiresReauthentication) {
            requireSelectedGuestUpgradeSource(database, preferencesStore, guestSessionStore, pending)
            throw BoundCloudSignInReauthenticationRequiredException(null)
        }
        if (pending.boundCloudLink != null || pending.mergeLink != null) {
            requireSelectedGuestUpgradeSource(database, preferencesStore, guestSessionStore, pending)
            return@runExclusive pending.selectedGuestUpgradeLinkContext()
        }
        null
    }

    private suspend fun prepareSignIn(
        credentials: StoredCloudCredentials,
        socialAttemptId: String?,
        proof: VerifiedGuestUpgradeProof?,
        beforeOfflineGuestActivation: suspend (StoredGuestAiSession) -> Unit
    ): CloudWorkspaceLinkContext {
        return operationCoordinator.runExclusive {
            resetCoordinator.resumeDeletedIdentityCleanupIfNeeded()
            if (preferencesStore.loadCloudCredentialRecoveryState() == null) {
                resumePendingGuestUpgradeIfNeeded()
            }
            val configuration: CloudServiceConfiguration = preferencesStore.currentServerConfiguration()
            buildCloudWorkspaceLinkContext(
                credentials = credentials,
                configuration = configuration,
                socialAttemptId = socialAttemptId,
                proof = proof,
                beforeOfflineGuestActivation = beforeOfflineGuestActivation
            )
        }
    }

    /**
     * [onVerified] runs the moment the remote call returns credentials: before the link context is
     * built, and not at all on the short circuit below, which returns blocked credentials without
     * verifying anything. A caller that reports the sign-in therefore never claims one where
     * nothing was verified, and never loses one whose workspace context failed to build afterwards.
     */
    suspend fun verifyCode(
        challenge: CloudOtpChallenge,
        code: String,
        onVerified: () -> Unit
    ): CloudWorkspaceLinkContext = verifyCodeSession(challenge, code, {}) { onVerified() }

    suspend fun verifyCodeSession(
        challenge: CloudOtpChallenge,
        code: String,
        onVerificationStarted: () -> Unit,
        onVerified: suspend (CloudEmailSession) -> Unit
    ): CloudWorkspaceLinkContext {
        return operationCoordinator.runExclusive {
            resetCoordinator.resumeDeletedIdentityCleanupIfNeeded()
            val recoveryState: CloudCredentialRecoveryState? = preferencesStore.loadCloudCredentialRecoveryState()
            if (recoveryState?.reason == CloudCredentialRecoveryReason.INVALID_STORED_STATE) {
                requirePendingGuestUpgradeStateIsDecodable()
                return@runExclusive invalidStoredRecoveryLinkContext(
                    credentials = blockedPostAuthRecoveryCredentials()
                )
            }
            if (recoveryState == null) {
                resumePendingGuestUpgradeIfNeeded()
            }
            val configuration: CloudServiceConfiguration = preferencesStore.currentServerConfiguration()
            onVerificationStarted()
            val session: CloudEmailSession = remoteService.verifyCodeSession(
                challenge = challenge,
                code = code,
                authBaseUrl = configuration.authBaseUrl
            )
            onVerified(session)
            buildCloudWorkspaceLinkContext(
                credentials = session.credentials,
                configuration = configuration,
                socialAttemptId = null,
                proof = VerifiedGuestUpgradeProof.Email(session.signInHint),
                beforeOfflineGuestActivation = {}
            )
        }
    }

    private suspend fun buildCloudWorkspaceLinkContext(
        credentials: StoredCloudCredentials,
        configuration: CloudServiceConfiguration,
        socialAttemptId: String?,
        proof: VerifiedGuestUpgradeProof?,
        beforeOfflineGuestActivation: suspend (StoredGuestAiSession) -> Unit
    ): CloudWorkspaceLinkContext {
        val preparation = withContext(Dispatchers.IO) { preferencesStore.loadGuestUpgradePreparation() }
        if (preparation != null) {
            // A resumed social attempt may still carry the token saved before a refresh rotated it.
            if (preparation.socialAttemptId == socialAttemptId &&
                (socialAttemptId != null || preparation.credentials == credentials)) {
                return continueGuestUpgradePreparation(preparation)
            }
            requireGuestUpgradePreparationSource(preparation, database, preferencesStore, guestSessionStore)
            check(proof != null && verifiedCognitoPrincipal(preparation.credentials) == verifiedCognitoPrincipal(credentials)) {
                "Sign in with the same account to finish linking this workspace."
            }
            val replacement = preparation.copy(
                credentials = credentials,
                socialAttemptId = socialAttemptId,
                emailHint = (proof as? VerifiedGuestUpgradeProof.Email)?.hint,
                requiresReauthentication = false
            )
            saveVerifiedGuestPreparation(preparation, replacement)
            return continueGuestUpgradePreparation(replacement)
        }

        guestSessionCoordinator?.recoverLegacyGuestIfNeeded()
        val recoveryState: CloudCredentialRecoveryState? = preferencesStore.loadCloudCredentialRecoveryState()
        if (recoveryState != null) {
            requirePendingGuestUpgradeStateIsDecodable()
            return buildCloudWorkspaceRecoveryLinkContext(
                credentials = credentials,
                configuration = configuration,
                recoveryState = recoveryState
            )
        }

        val pending = withContext(Dispatchers.IO) { preferencesStore.loadPendingGuestUpgrade() }
        if (pending?.requiresReauthentication == true) {
            return reauthenticateSelectedGuestUpgrade(pending, credentials, socialAttemptId, proof)
        }
        if (pending?.boundCloudLink != null) {
            requireSelectedGuestUpgradeSource(database, preferencesStore, guestSessionStore, pending)
            if (pending.selectedSocialAttemptId == socialAttemptId && pending.credentials == credentials) {
                return pending.selectedGuestUpgradeLinkContext()
            }
            return reauthenticateSelectedGuestUpgrade(pending, credentials, socialAttemptId, proof)
        }

        guestSessionCoordinator?.resumeOfflineGuestActivation()
        // A cloud-owned guest can survive under a non-GUEST cloud state. Analytics-only credentials
        // use the identity link route unless the local workspace has guide evidence to transfer.
        val storedCloudGuest = loadActiveGuestSessionOrNull(
            preferencesStore = preferencesStore,
            guestSessionStore = guestSessionStore,
            configuration = configuration
        )?.takeUnless { it.isAnalyticsOnly }
        val settingsBeforeActivation = preferencesStore.currentCloudSettings()
        val activeWorkspaceId = settingsBeforeActivation.activeWorkspaceId ?: settingsBeforeActivation.linkedWorkspaceId
        val guestSession = if (storedCloudGuest != null && storedCloudGuest.workspaceId == activeWorkspaceId &&
            (settingsBeforeActivation.cloudState != CloudAccountState.DISCONNECTED || guestSessionCoordinator == null)
        ) {
            storedCloudGuest
        } else {
            guestSessionCoordinator?.activateOfflineGuestForSignIn(
                configuration = configuration,
                interruptedCloudGuest = storedCloudGuest,
                beforeActivation = beforeOfflineGuestActivation
            )
        }
        check(storedCloudGuest == null || guestSession != null) {
            "The original guest workspace could not be activated. Local cards are still on this device."
        }
        if (guestSession != null) {
            val settings = preferencesStore.currentCloudSettings()
            val sourceWorkspaceId = requireNotNull(settings.activeWorkspaceId ?: settings.linkedWorkspaceId) {
                "Guest sign-in requires a local workspace."
            }
            val intent = PendingGuestUpgradePreparation(
                configuration = configuration,
                installationId = settings.installationId,
                sourceWorkspaceId = sourceWorkspaceId,
                guestSession = guestSession,
                credentials = credentials,
                socialAttemptId = socialAttemptId,
                emailHint = (proof as? VerifiedGuestUpgradeProof.Email)?.hint,
                readyToPrepare = false,
                account = null,
                requiresReauthentication = false
            )
            requireGuestUpgradePreparationSource(intent, database, preferencesStore, guestSessionStore)
            withContext(Dispatchers.IO) { preferencesStore.saveGuestUpgradePreparation(intent) }
            return continueGuestUpgradePreparation(intent)
        }
        return workspaceLinkContext(credentials, sessionProvider.fetchCloudAccount(credentials, configuration), null)
    }

    private suspend fun reauthenticateSelectedGuestUpgrade(
        pending: PendingGuestUpgradeState,
        credentials: StoredCloudCredentials,
        socialAttemptId: String?,
        proof: VerifiedGuestUpgradeProof?
    ): CloudWorkspaceLinkContext {
        requireSelectedGuestUpgradeSource(database, preferencesStore, guestSessionStore, pending)
        if (proof == null || credentials.refreshToken == pending.credentials.refreshToken ||
            (socialAttemptId != null && socialAttemptId == pending.selectedSocialAttemptId)
        ) throw BoundCloudSignInReauthenticationRequiredException(null)
        val snapshot = pending.requireDestinationAccount(sessionProvider.fetchCloudAccount(credentials, pending.configuration))
        val updated = pending.copy(
            credentials = credentials,
            accountSnapshot = snapshot,
            boundCloudLink = pending.boundCloudLink?.let { link ->
                val released = link.selectionReleased ||
                    snapshot.workspaces.none { it.isVisible && it.workspaceId == link.sourceWorkspaceId }
                link.copy(
                    socialAttemptId = socialAttemptId,
                    sourceConfirmed = !released && link.sourceConfirmed,
                    selectionReleased = released,
                    requiresReauthentication = false
                )
            },
            mergeLink = pending.mergeLink?.copy(socialAttemptId = socialAttemptId, requiresReauthentication = false)
        )
        val context = updated.selectedGuestUpgradeLinkContext()
        val emailSession = (proof as? VerifiedGuestUpgradeProof.Email)?.let {
            PendingCloudEmailSignIn(pending.configuration, snapshot.userId, it.hint)
        }
        withContext(Dispatchers.IO) {
            preferencesStore.reauthenticateSelectedGuestUpgrade(pending, updated, context, emailSession)
        }
        return context
    }

    private suspend fun continueGuestUpgradePreparation(pending: PendingGuestUpgradePreparation): CloudWorkspaceLinkContext {
        requireGuestUpgradePreparationSource(pending, database, preferencesStore, guestSessionStore)
        try {
            if (!pending.readyToPrepare) preferencesStore.activeGuestTransfer.value = CloudGuestTransferStage.SYNCING_GUEST
            return prepareGuestUpgrade(pending)
        } catch (error: Exception) {
            // The durable ready flag is set before prepare can leave the device.
            val unconfirmed = withContext(NonCancellable + Dispatchers.IO) {
                val current = preferencesStore.loadGuestUpgradePreparation() ?: throw error
                if (!current.readyToPrepare) {
                    releaseGuestPreparation(current, null, database, preferencesStore, guestSessionStore)
                    if (isRemoteAccountDeletedError(error)) throw BoundCloudAccountDeletedException(error)
                    throw error
                }
                if (error !is CloudRemoteException || !isRemoteAccountDeletedError(error)) throw error
                when (current.account?.mode) {
                    CloudGuestUpgradeMode.BOUND -> disconnectDeletedBoundAccount(
                        resetCoordinator, error, current.configuration.apiBaseUrl, current.guestSession.userId, current.installationId
                    )
                    CloudGuestUpgradeMode.MERGE_REQUIRED -> {
                        releaseGuestPreparation(current, CloudGuestUpgradeMode.MERGE_REQUIRED, database, preferencesStore, guestSessionStore)
                        throw BoundCloudAccountDeletedException(error)
                    }
                    null -> current
                }
            }
            // Only the original guest can prove it survived a lost prepare followed by a deleted subject.
            requireGuestUpgradePreparationSource(unconfirmed, database, preferencesStore, guestSessionStore)
            val guest = unconfirmed.guestSession
            if (verifyOriginalGuestAccount(guest, unconfirmed.configuration, remoteService, resetCoordinator)) {
                withContext(NonCancellable + Dispatchers.IO) {
                    check(preferencesStore.loadGuestUpgradePreparation() == unconfirmed)
                    requireGuestUpgradePreparationSource(unconfirmed, database, preferencesStore, guestSessionStore)
                    restoreGuestIdentity(database, preferencesStore, guest)
                    preferencesStore.clearCredentials()
                }
            } else {
                resetCoordinator.preserveUnverifiedGuestTransfer(guest, unconfirmed, syncLocalStore)
            }
            throw BoundCloudAccountDeletedException(error)
        } finally {
            preferencesStore.activeGuestTransfer.value = null
        }
    }

    private suspend fun prepareGuestUpgrade(pending: PendingGuestUpgradePreparation): CloudWorkspaceLinkContext {
        val refreshed = refreshGuestUpgradePreparation(pending, preferencesStore, remoteService)
        val (ready, result) = preferencesStore.runWithLocalOutboxWritesBlocked(
            reason = "Guest sign-in is preparing. Wait for account linking before changing cards."
        ) {
            if (!refreshed.readyToPrepare) {
                markGuestUpgradePreparationState()
                resetCoordinator.withAccountDeletionHandling(refreshed.configuration.apiBaseUrl, refreshed.guestSession.userId) {
                    drainGuestWorkspaceBeforeUpgrade(
                        preferencesStore, remoteService, syncLocalStore, appVersion, refreshed.configuration, refreshed.guestSession
                    )
                }
            }
            requireGuestUpgradePreparationSource(refreshed, database, preferencesStore, guestSessionStore)
            val ready = refreshed.copy(readyToPrepare = true)
            if (!refreshed.readyToPrepare) {
                withContext(Dispatchers.IO) { preferencesStore.saveGuestUpgradePreparation(ready) }
            }
            // Even without a response, prepare may already have bound the guest.
            val result = try {
                remoteService.prepareGuestUpgrade(
                    apiBaseUrl = ready.configuration.apiBaseUrl,
                    bearerToken = ready.credentials.idToken,
                    guestToken = ready.guestSession.guestToken
                )
            } catch (error: CloudRemoteException) {
                if (!refreshed.readyToPrepare && isRemoteAccountDeletedError(error)) {
                    // The server checks deletion before binding. Only this first dispatch rules out an earlier bind.
                    withContext(NonCancellable + Dispatchers.IO) {
                        check(preferencesStore.loadGuestUpgradePreparation() == ready)
                        preferencesStore.saveGuestUpgradePreparation(refreshed)
                    }
                    throw error
                }
                if (!error.isGuestUpgradeSessionRevoked()) throw error
                requireGuestUpgradePreparationSignInAgain(ready, preferencesStore, error)
            }
            check(ready.account == null || ready.account.mode == result.mode) {
                "The server changed the outcome of the pending guest sign-in."
            }
            val prepared = if (result.mode == CloudGuestUpgradeMode.BOUND && ready.account == null) {
                ready.copy(account = PreparedGuestUpgradeAccount(ready.guestSession.userId, result.mode)).also {
                    withContext(NonCancellable + Dispatchers.IO) { preferencesStore.saveGuestUpgradePreparation(it) }
                }
            } else ready
            prepared to result
        }
        val snapshot = try {
            sessionProvider.fetchCloudAccount(ready.credentials, ready.configuration)
        } catch (error: CloudRemoteException) {
            if (isRemoteAccountDeletedError(error)) {
                if (result.mode == CloudGuestUpgradeMode.BOUND) {
                    disconnectDeletedBoundAccount(
                        resetCoordinator, error, ready.configuration.apiBaseUrl, ready.guestSession.userId, ready.installationId
                    )
                }
                releaseGuestPreparation(ready, result.mode, database, preferencesStore, guestSessionStore)
                throw BoundCloudAccountDeletedException(error)
            }
            if (!error.isGuestUpgradeSessionRevoked()) throw error
            requireGuestUpgradePreparationSignInAgain(ready, preferencesStore, error)
        }
        val account = PreparedGuestUpgradeAccount(snapshot.userId, result.mode)
        check((result.mode == CloudGuestUpgradeMode.BOUND) == (snapshot.userId == ready.guestSession.userId) &&
            (ready.account == null || ready.account == account)) {
            "The server returned a different account for the pending guest sign-in."
        }
        saveVerifiedGuestPreparation(ready, ready.copy(account = account))
        if (result.mode == CloudGuestUpgradeMode.BOUND) {
            return boundSourceLinkContext(ready.credentials, snapshot, ready.sourceWorkspaceId, ready.sourceWorkspaceId)
        }
        return workspaceLinkContext(ready.credentials, snapshot, result)
    }

    private suspend fun saveVerifiedGuestPreparation(
        previous: PendingGuestUpgradePreparation,
        updated: PendingGuestUpgradePreparation
    ) = withContext(NonCancellable + Dispatchers.IO) {
        val wasPaused = preferencesStore.guestAwaitingMergeSelection(previous) == null
        preferencesStore.saveGuestUpgradePreparation(updated)
        // A paused worker exits without a retry, and preparation alone does not change cloud settings.
        if (wasPaused && preferencesStore.guestAwaitingMergeSelection(updated) != null) {
            syncLocalStore.resumeBootstrapMediaUploads(updated.sourceWorkspaceId)
        }
    }

    private fun workspaceLinkContext(
        credentials: StoredCloudCredentials,
        accountSnapshot: CloudAccountSnapshot,
        guestUpgradePreparation: CloudGuestUpgradePreparation?
    ): CloudWorkspaceLinkContext {
        val currentSettings: CloudSettings = preferencesStore.currentCloudSettings()
        val retainedWorkspaceId: String? = currentSettings.activeWorkspaceId?.takeIf { workspaceId ->
            currentSettings.cloudState == CloudAccountState.LINKED &&
                currentSettings.linkedUserId == accountSnapshot.userId &&
                currentSettings.linkedWorkspaceId == workspaceId &&
                accountSnapshot.workspaces.any { workspace -> workspace.workspaceId == workspaceId }
        }
        val demoDestination = guestUpgradePreparation?.demoOnlyDestinationWorkspaceId
        val unavailableDestination = demoDestination?.takeIf { destination ->
            accountSnapshot.workspaces.none { it.workspaceId == destination }
        }
        return CloudWorkspaceLinkContext(
            userId = accountSnapshot.userId,
            email = accountSnapshot.email,
            credentials = credentials,
            workspaces = accountSnapshot.workspaces,
            postAuthRoute = CloudWorkspacePostAuthRoute.NONE,
            guestUpgradeMode = guestUpgradePreparation?.mode,
            demoOnlyDestinationWorkspaceId = demoDestination?.takeUnless { it == unavailableDestination },
            unavailableGuestUpgradeWorkspaceId = unavailableDestination,
            preferredWorkspaceId = retainedWorkspaceId
                ?: resolvePreferredPostAuthWorkspaceId(workspaces = accountSnapshot.workspaces.filter(CloudWorkspaceSummary::isVisible))
        )
    }

    private suspend fun buildCloudWorkspaceRecoveryLinkContext(
        credentials: StoredCloudCredentials,
        configuration: CloudServiceConfiguration,
        recoveryState: CloudCredentialRecoveryState
    ): CloudWorkspaceLinkContext {
        if (recoveryState.reason == CloudCredentialRecoveryReason.INVALID_STORED_STATE) {
            return invalidStoredRecoveryLinkContext(credentials = credentials)
        }

        val accountSnapshot: CloudAccountSnapshot = sessionProvider.fetchCloudAccount(
            credentials = credentials,
            configuration = configuration
        )
        return when (recoveryState.reason) {
            CloudCredentialRecoveryReason.LINKED_CREDENTIALS_MISSING -> {
                val route: CloudWorkspacePostAuthRoute = if (recoveryState.previousCloudState == CloudAccountState.GUEST) {
                    CloudWorkspacePostAuthRoute.PENDING_GUEST_UPGRADE_RECOVERY
                } else {
                    CloudWorkspacePostAuthRoute.LINKED_CREDENTIAL_RESTORE
                }
                CloudWorkspaceLinkContext(
                    userId = accountSnapshot.userId,
                    email = accountSnapshot.email,
                    credentials = credentials,
                    workspaces = accountSnapshot.workspaces,
                    postAuthRoute = route,
                    guestUpgradeMode = null,
                    preferredWorkspaceId = resolveLinkedCredentialRecoveryPreferredWorkspaceIdOrNull(
                        recoveryState = recoveryState,
                        configuration = configuration,
                        accountSnapshot = accountSnapshot
                    )
                )
            }

            CloudCredentialRecoveryReason.GUEST_SESSION_MISSING -> CloudWorkspaceLinkContext(
                userId = accountSnapshot.userId,
                email = accountSnapshot.email,
                credentials = credentials,
                workspaces = accountSnapshot.workspaces,
                postAuthRoute = CloudWorkspacePostAuthRoute.GUEST_LOCAL_RECOVERY,
                guestUpgradeMode = null,
                preferredWorkspaceId = resolvePreferredPostAuthWorkspaceId(workspaces = accountSnapshot.workspaces.filter(CloudWorkspaceSummary::isVisible))
            )

            CloudCredentialRecoveryReason.INVALID_STORED_STATE -> error(
                "Invalid recovery state must be handled before fetching a cloud account."
            )
        }
    }

    private suspend fun requirePendingGuestUpgradeStateIsDecodable() {
        withContext(Dispatchers.IO) {
            preferencesStore.loadPendingGuestUpgrade()
        }
    }

    private suspend fun resumePendingGuestUpgradeIfNeeded() {
        if (preferencesStore.currentCloudSettings().cloudState != CloudAccountState.LINKED &&
            withContext(Dispatchers.IO) { preferencesStore.loadPendingGuestUpgrade()?.boundCloudLink } != null
        ) return
        try {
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
        } catch (_: BoundCloudSignInReauthenticationRequiredException) {
            // Continue with the new proof against the retained bound account.
        }
    }

    private suspend fun markGuestUpgradePreparationState() {
        val cloudSettings: CloudSettings = preferencesStore.currentCloudSettings()
        preferencesStore.updateCloudSettings(
            cloudState = CloudAccountState.GUEST,
            linkedUserId = null,
            linkedWorkspaceId = null,
            linkedEmail = null,
            activeWorkspaceId = cloudSettings.activeWorkspaceId ?: cloudSettings.linkedWorkspaceId
        )
    }
}


private sealed interface VerifiedGuestUpgradeProof {
    data class Email(val hint: CloudSuccessfulSignInHint?) : VerifiedGuestUpgradeProof
    data object Social : VerifiedGuestUpgradeProof
}

// Only tokens already returned by verified native login are compared here. The server verifies the
// bearer again on prepare. The Cognito principal is available before /me can provision an account.
private fun verifiedCognitoPrincipal(credentials: StoredCloudCredentials): Pair<String, String> {
    val parts = credentials.idToken.split('.')
    check(parts.size == 3) { "The verified sign-in did not return a Cognito ID token." }
    val claims = JSONObject(String(Base64.getUrlDecoder().decode(parts[1]), Charsets.UTF_8))
    val issuer = claims.getString("iss")
    val subject = claims.getString("sub")
    check(issuer.isNotBlank() && subject.isNotBlank()) { "The verified sign-in did not identify a Cognito account." }
    return issuer to subject
}
