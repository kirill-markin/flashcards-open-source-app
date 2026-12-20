package com.flashcardsopensourceapp.data.local.repository.cloudsync.guest

import com.flashcardsopensourceapp.data.local.ai.store.GuestAiSessionStore
import com.flashcardsopensourceapp.data.local.ai.store.PendingOfflineGuestActivation
import com.flashcardsopensourceapp.data.local.bootstrap.ensureLocalWorkspaceShell
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapPullResponse
import com.flashcardsopensourceapp.data.local.cloud.sync.ReviewSyncScope
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncLocalStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.model.ai.StoredGuestAiSession
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudSignInReauthenticationRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryReason
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryState
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudAccountDeletedException
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudSourceRecoveryRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeDestinationUnavailableException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.media.ReviewMediaAssetFile
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.model.cloud.isSameCloudService
import com.flashcardsopensourceapp.data.local.network.isLikelyTransientNetworkIoException
import com.flashcardsopensourceapp.data.local.network.isRetryableHttpStatusCode
import com.flashcardsopensourceapp.data.local.repository.cloudsync.account.CloudIdentityResetCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudOperationCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.androidClientPlatform
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.loadCurrentWorkspaceOrNull
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.preserveReferencedWorkspaceMediaAssets
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext

internal data class CloudIdentityReconciliationResult(
    val cloudSettings: CloudSettings,
    val restoredGuestSession: StoredGuestAiSession?,
    val isGuestSignInPending: Boolean,
    val guestRestoreRequiresSync: Boolean,
    val didRunSync: Boolean
)

internal data class GuestCloudSessionRestoreResult(
    val session: StoredGuestAiSession,
    val shouldSync: Boolean
)

data class EnsuredGuestCloudSession(
    val workspaceId: String
)

data class LocalGuestWorkspaceMigration(
    val sourceWorkspaceId: String,
    val guestWorkspaceId: String,
    val guestUserId: String
)

private typealias GuestCloudLinkFinisher = suspend (StoredGuestAiSession, String?) -> Boolean
private typealias GuestBootstrapProbeLoader = suspend (StoredGuestAiSession, String) -> RemoteBootstrapPullResponse

class CloudGuestSessionCoordinator(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val remoteService: CloudRemoteGateway,
    private val syncLocalStore: SyncLocalStore,
    private val operationCoordinator: CloudOperationCoordinator,
    private val resetCoordinator: CloudIdentityResetCoordinator,
    private val guestSessionStore: GuestAiSessionStore,
    private val creationCoordinator: GuestCloudSessionCreationCoordinator,
    private val loadReviewMediaAssetFile: suspend (String) -> ReviewMediaAssetFile,
    private val appVersion: String
) {
    @Volatile
    var lastLocalGuestWorkspaceMigration: LocalGuestWorkspaceMigration? = null
        private set

    private val analyticsGuestIdentityLinkCoordinator = AnalyticsGuestIdentityLinkCoordinator(
        preferencesStore = preferencesStore,
        remoteService = remoteService,
        operationCoordinator = operationCoordinator,
        resetCoordinator = resetCoordinator,
        guestSessionStore = guestSessionStore
    )
    suspend fun reconcilePersistedCloudStateForStartup() {
        operationCoordinator.runExclusive {
            try {
                reconcilePersistedCloudStateLocked(
                    finishGuestCloudLink = ::finishGuestCloudLinkForStartupNonCancellableLocked
                )
            } catch (_: BoundCloudAccountDeletedException) {
                // Recovery has settled the local identity. Interactive callers still need the deletion error.
            } catch (error: BoundWorkspaceNetworkUnavailableException) {
                markStartupCloudReconciliationFailure(error)
            }
        }
    }

    suspend fun ensureGuestCloudSession(workspaceId: String): EnsuredGuestCloudSession {
        val restoredSession = restoreGuestCloudSessionIfNeeded(
            workspaceId = workspaceId,
            createSessionIfMissing = true
        )
        return EnsuredGuestCloudSession(
            workspaceId = restoredSession.session.workspaceId
        )
    }

    internal suspend fun activateOfflineGuestForSignIn(
        configuration: CloudServiceConfiguration,
        interruptedCloudGuest: StoredGuestAiSession? = null,
        beforeActivation: suspend (StoredGuestAiSession) -> Unit
    ): StoredGuestAiSession? {
        operationCoordinator.requireExclusiveOperation("Offline guest sign-in")
        val settings = preferencesStore.currentCloudSettings()
        val workspaceId = settings.activeWorkspaceId ?: return null
        if (settings.cloudState != CloudAccountState.DISCONNECTED || settings.linkedUserId != null ||
            settings.linkedWorkspaceId != null || preferencesStore.loadCloudCredentialRecoveryState() != null ||
            database.workspaceDao().loadWorkspaceById(workspaceId) == null ||
            withContext(Dispatchers.IO) { preferencesStore.loadCredentials() != null }
        ) return null
        val hasReviewActions = syncLocalStore.hasPendingOfflineReviewActions(workspaceId)
        if (interruptedCloudGuest == null && !hasReviewActions &&
            !preferencesStore.hasOfflineCardAdditionGuideEvidence(workspaceId)
        ) return null

        if (hasReviewActions && interruptedCloudGuest?.workspaceId != workspaceId) {
            syncLocalStore.verifyOfflineStudyFork(workspaceId)
        }

        fun requireCurrentInstallation() {
            check(preferencesStore.currentCloudSettings() == settings &&
                preferencesStore.currentServerConfiguration() == configuration &&
                preferencesStore.loadCloudCredentialRecoveryState() == null
            ) { "Local guest or server changed while preparing sign-in." }
        }
        requireCurrentInstallation()
        // Guest /me can advertise support before the verified bearer can provision a new account.
        val guest = interruptedCloudGuest ?: creationCoordinator.loadOrCreateGuestCloudSession(
            configuration = configuration,
            isAnalyticsOnly = true
        )
        check(guest.isAnalyticsOnly == (interruptedCloudGuest == null) && isSameCloudService(
            guest.configurationMode, guest.apiBaseUrl, configuration.mode, configuration.apiBaseUrl
        )) { "Offline sign-in requires the original guest session for this server." }
        val account = remoteService.fetchCloudAccount(
            apiBaseUrl = configuration.apiBaseUrl,
            authorizationHeader = "Guest ${guest.guestToken}"
        )
        requireCurrentInstallation()
        check(account.userId == guest.userId && account.workspaces.any { it.workspaceId == guest.workspaceId }) {
            "Guest account or workspace did not match the stored session while preparing sign-in."
        }
        if (guest.isAnalyticsOnly && !hasReviewActions && account.preferences.firstCardAdditionOnboardingReset == null) return null

        val probe = loadRequiredGuestBootstrapProbe(guest, settings.installationId)
        requireCurrentInstallation()
        check(!hasReviewActions || probe.reviewDeferralsIncluded) {
            "This server cannot sync the pending Review Later and Practice actions required for guest sign-in."
        }
        check(probe.remoteIsEmpty || workspaceId == guest.workspaceId) {
            "The guest workspace already contains cloud data. Local cards could not be moved for sign-in."
        }
        val source = checkNotNull(database.workspaceDao().loadWorkspaces().singleOrNull()?.takeIf {
            it.workspaceId == workspaceId
        }) { "Offline sign-in requires exactly one local workspace." }
        val activation = PendingOfflineGuestActivation(
            installationId = settings.installationId,
            configuration = configuration,
            sourceWorkspaceId = workspaceId,
            guestUserId = guest.userId,
            guestWorkspaceId = guest.workspaceId
        )
        val cloudOwnedSession = guest.copy(isAnalyticsOnly = false)
        return withContext(NonCancellable) {
            migrateAndPersistGuestCloudLink(cloudOwnedSession, settings, source, probe.remoteIsEmpty) {
                requireCurrentInstallation()
                beforeActivation(guest)
                withContext(Dispatchers.IO) { guestSessionStore.savePendingOfflineActivation(activation) }
            }
            withContext(Dispatchers.IO) { guestSessionStore.clearPendingOfflineActivation() }
            cloudOwnedSession
        }
    }

    internal suspend fun resumeOfflineGuestActivation() {
        operationCoordinator.requireExclusiveOperation("Offline guest sign-in recovery")
        val settings = preferencesStore.currentCloudSettings()
        val configuration = preferencesStore.currentServerConfiguration()
        if (preferencesStore.loadCloudCredentialRecoveryState() != null ||
            (settings.cloudState != CloudAccountState.DISCONNECTED && settings.cloudState != CloudAccountState.GUEST)
        ) return

        val activation = withContext(Dispatchers.IO) { guestSessionStore.loadPendingOfflineActivation() } ?: return
        if (activation.installationId != settings.installationId || activation.configuration != configuration) return
        val guestWorkspaceId = activation.guestWorkspaceId
        val isDisconnectedSource = settings.cloudState == CloudAccountState.DISCONNECTED &&
            settings.linkedUserId == null && settings.linkedWorkspaceId == null &&
            (settings.activeWorkspaceId == activation.sourceWorkspaceId || settings.activeWorkspaceId == guestWorkspaceId)
        val isCommittedGuest = settings.cloudState == CloudAccountState.GUEST &&
            settings.linkedUserId == activation.guestUserId && settings.linkedWorkspaceId == guestWorkspaceId &&
            settings.activeWorkspaceId == guestWorkspaceId
        if (!isDisconnectedSource && !isCommittedGuest) return

        val guest = withContext(Dispatchers.IO) {
            check(preferencesStore.loadCredentials() == null) {
                "A registered credential cannot resume an offline guest activation."
            }
            guestSessionStore.loadSession(guestWorkspaceId, configuration)
                ?: guestSessionStore.loadSession(null, configuration)
        }
        check(guest?.userId == activation.guestUserId && guest.workspaceId == guestWorkspaceId) {
            "The verified guest credential for offline sign-in is unavailable."
        }
        withContext(NonCancellable) {
            val workspace = database.workspaceDao().loadWorkspaces().singleOrNull()
            val cloudOwnedSession = guest.copy(isAnalyticsOnly = false)
            when {
                workspace?.workspaceId == guestWorkspaceId -> {
                    if (isCommittedGuest) {
                        // Room may have committed GUEST before the separate guide-owner write.
                        preferencesStore.hydrateCloudSettingsFromDatabase()
                    } else preferencesStore.runWithLocalOutboxWritesBlocked(
                        reason = "Guest workspace linking is finishing. Wait for cloud linking to complete before changing cards."
                    ) {
                        // The fork can be durable while activeWorkspaceId still names the source.
                        saveGuestSession(cloudOwnedSession)
                        syncLocalStore.commitGuestActivation(settings, cloudOwnedSession)
                    }
                }
                workspace?.workspaceId == activation.sourceWorkspaceId &&
                    settings.activeWorkspaceId == activation.sourceWorkspaceId && isDisconnectedSource -> {
                    // A different target could only be recorded after the empty-workspace probe.
                    migrateAndPersistGuestCloudLink(cloudOwnedSession, settings, workspace, remoteWorkspaceIsEmpty = true) {}
                }
                else -> error("The local workspace changed during offline guest sign-in.")
            }
            withContext(Dispatchers.IO) { guestSessionStore.clearPendingOfflineActivation() }
        }
    }

    /**
     * Claims the analytics-only guest identity this install still holds for the account that signed
     * in, then drops the credential the server revoked with it.
     *
     * Only a session carrying `isAnalyticsOnly` is offered to this route, never `cloudState` as a
     * stand-in for it: a guest that owns cloud data converts through `/guest-auth/upgrade/complete`,
     * which writes the same identity link, and this route would revoke the session that flow still
     * needs. That guest can sit under any cloud state, so the marker is the only safe test.
     *
     * Every failure except `GUEST_IDENTITY_LINK_OTHER_ACCOUNT`,
     * `GUEST_IDENTITY_LINK_UPGRADE_REQUIRED` and `410 ACCOUNT_DELETED` keeps the guest token and
     * rethrows, because a success here is what says the link landed, and the upgrade flow above —
     * another producer of the same link — is not this guest's path: dropping the token loses that
     * tail permanently, and giving up leaves it unclaimed. The next sign-in or app start retries.
     *
     * The process-wide analytics opt-out lives in `:app` and is enforced by the only caller,
     * `AppGraph.requestAnalyticsGuestIdentityLink`, which never reaches this function while it is
     * set: the `analytics.identity_links` write this makes is append-only and first-link-wins, so an
     * opted-out process must stop before the identity is requested, not merely hold its events back.
     * A second caller has to carry that gate too.
     */
    suspend fun linkAnalyticsGuestIdentityToSignedInAccount() {
        analyticsGuestIdentityLinkCoordinator.linkAnalyticsGuestIdentityToSignedInAccount()
    }

    suspend fun deleteStoredGuestCloudSessionIfPresent() {
        operationCoordinator.runExclusive {
            deleteStoredGuestCloudSessionIfPresentLocked()
        }
    }

    internal suspend fun loadWorkspaceGuestSession(workspaceId: String): StoredGuestAiSession? = withContext(Dispatchers.IO) {
        if (preferencesStore.loadCloudCredentialRecoveryState() != null ||
            preferencesStore.shouldPauseGuestNetwork()
        ) {
            return@withContext null
        }
        guestSessionStore.loadSession(
            localWorkspaceId = workspaceId,
            configuration = preferencesStore.currentServerConfiguration()
        )
    }

    internal suspend fun reconcilePersistedCloudState(): CloudIdentityReconciliationResult {
        return operationCoordinator.runExclusive {
            reconcilePersistedCloudStateLocked()
        }
    }

    internal suspend fun restoreGuestCloudSessionIfNeeded(
        workspaceId: String?,
        createSessionIfMissing: Boolean
    ): GuestCloudSessionRestoreResult {
        return operationCoordinator.runExclusive {
            restoreGuestCloudSessionIfNeededLocked(
                workspaceId = workspaceId,
                createSessionIfMissing = createSessionIfMissing
            )
        }
    }

    internal suspend fun reconcilePersistedCloudStateLocked(): CloudIdentityReconciliationResult {
        return reconcilePersistedCloudStateLocked(
            finishGuestCloudLink = ::finishGuestCloudLinkNonCancellableLocked
        )
    }

    private suspend fun reconcilePersistedCloudStateLocked(
        finishGuestCloudLink: GuestCloudLinkFinisher
    ): CloudIdentityReconciliationResult {
        resetCoordinator.resumeDeletedIdentityCleanupIfNeeded()
        val activeRecoveryState = preferencesStore.loadCloudCredentialRecoveryState()
        if (activeRecoveryState?.reason == CloudCredentialRecoveryReason.GUEST_SESSION_MISSING) {
            return requireNotNull(activeCredentialRecoveryReconciliationResultOrNull(activeRecoveryState))
        }
        val preparation = withContext(Dispatchers.IO) { preferencesStore.loadGuestUpgradePreparation() }
        if (preparation != null && !preparation.readyToPrepare) {
            releaseGuestPreparation(preparation, null, database, preferencesStore, guestSessionStore)
        } else if (preparation != null) {
            val availableGuest = preferencesStore.guestAwaitingMergeSelection(preparation)
            if (availableGuest != null) {
                requireGuestUpgradePreparationSource(preparation, database, preferencesStore, guestSessionStore)
            }
            return CloudIdentityReconciliationResult(
                cloudSettings = preferencesStore.currentCloudSettings(),
                restoredGuestSession = availableGuest,
                isGuestSignInPending = availableGuest == null,
                guestRestoreRequiresSync = false,
                didRunSync = false
            )
        }
        if (activeRecoveryState == null || activeRecoveryState.isPendingGuestUpgradeRecovery()) {
            val recoveredGuestUpgrade: CloudWorkspaceSummary? = try {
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
            } catch (_: CloudGuestUpgradeDestinationUnavailableException) {
                null
            } catch (_: BoundCloudSourceRecoveryRequiredException) {
                null
            } catch (_: BoundCloudSignInReauthenticationRequiredException) {
                null
            } catch (_: BoundWorkspaceNetworkUnavailableException) {
                null
            }
            val awaitingSignIn = withContext(Dispatchers.IO) {
                preferencesStore.loadPendingGuestUpgrade() != null
            }
            if (recoveredGuestUpgrade != null || awaitingSignIn) {
                return CloudIdentityReconciliationResult(
                    cloudSettings = preferencesStore.currentCloudSettings(),
                    restoredGuestSession = null,
                    isGuestSignInPending = awaitingSignIn,
                    guestRestoreRequiresSync = false,
                    didRunSync = false
                )
            }
        }

        activeCredentialRecoveryReconciliationResultOrNull(recoveryState = activeRecoveryState)?.let { result ->
            return result
        }

        resumeOfflineGuestActivation()
        recoverLegacyGuestIfNeeded()
        var currentCloudSettings = preferencesStore.currentCloudSettings()
        // Linked sync verifies the server selection before repairing an interrupted workspace transition.
        if (currentCloudSettings.cloudState != CloudAccountState.LINKED &&
            hasInvalidActiveWorkspaceId(cloudSettings = currentCloudSettings)
        ) {
            normalizeActiveWorkspaceIdToLocalShell()
            currentCloudSettings = preferencesStore.currentCloudSettings()
        }

        if (currentCloudSettings.cloudState == CloudAccountState.LINKING_READY) {
            normalizeLegacyLinkingReadyStateLocked(cloudSettings = currentCloudSettings)
        }

        val configuration = preferencesStore.currentServerConfiguration()
        val storedCredentials = withContext(Dispatchers.IO) {
            preferencesStore.loadCredentials()
        }
        val storedGuestSession = withContext(Dispatchers.IO) {
            guestSessionStore.loadAnySession(configuration = configuration)
        }
        val reconciledCloudSettings = preferencesStore.currentCloudSettings()
        // A linked account holding a guest session is the analytics guest waiting for its identity
        // link, not an inconsistency: it is minted without cloud state and dropped once
        // `linkAnalyticsGuestIdentityToSignedInAccount` succeeds. Resetting here would sign the
        // person out for the duration of a retryable link failure.
        if (
            storedCredentials != null &&
            storedGuestSession != null &&
            reconciledCloudSettings.cloudState != CloudAccountState.LINKED
        ) {
            withContext(Dispatchers.IO) { guestSessionStore.clearAllSessions() }
            resetCoordinator.disconnectCloudIdentityPreservingLocalState()
            return CloudIdentityReconciliationResult(
                cloudSettings = preferencesStore.currentCloudSettings(),
                restoredGuestSession = null,
                isGuestSignInPending = false,
                guestRestoreRequiresSync = false,
                didRunSync = false
            )
        }

        return when (reconciledCloudSettings.cloudState) {
            CloudAccountState.LINKED -> {
                if (storedCredentials == null) {
                    // A missing local selection cannot be verified without a credential.
                    val recoverySettings = if (hasInvalidActiveWorkspaceId(reconciledCloudSettings)) {
                        reconciledCloudSettings.copy(activeWorkspaceId = reconciledCloudSettings.linkedWorkspaceId)
                    } else {
                        reconciledCloudSettings
                    }
                    markCloudCredentialRecoveryRequired(
                        reason = CloudCredentialRecoveryReason.LINKED_CREDENTIALS_MISSING,
                        cloudSettings = recoverySettings
                    )
                    resetCoordinator.disconnectCloudIdentityPreservingLocalState()
                    CloudIdentityReconciliationResult(
                        cloudSettings = preferencesStore.currentCloudSettings(),
                        restoredGuestSession = null,
                        isGuestSignInPending = false,
                        guestRestoreRequiresSync = false,
                        didRunSync = false
                    )
                } else {
                    preferencesStore.clearCloudCredentialRecoveryState()
                    CloudIdentityReconciliationResult(
                        cloudSettings = reconciledCloudSettings,
                        restoredGuestSession = null,
                        isGuestSignInPending = false,
                        guestRestoreRequiresSync = false,
                        didRunSync = false
                    )
                }
            }

            CloudAccountState.GUEST -> {
                if (storedGuestSession == null) {
                    markCloudCredentialRecoveryRequired(
                        reason = CloudCredentialRecoveryReason.GUEST_SESSION_MISSING,
                        cloudSettings = reconciledCloudSettings
                    )
                    resetCoordinator.disconnectCloudIdentityPreservingLocalState()
                    CloudIdentityReconciliationResult(
                        cloudSettings = preferencesStore.currentCloudSettings(),
                        restoredGuestSession = null,
                        isGuestSignInPending = false,
                        guestRestoreRequiresSync = false,
                        didRunSync = false
                    )
                } else {
                    val shouldSync = finishGuestCloudLink(storedGuestSession, storedGuestSession.workspaceId)
                    preferencesStore.clearCloudCredentialRecoveryState()
                    CloudIdentityReconciliationResult(
                        cloudSettings = preferencesStore.currentCloudSettings(),
                        restoredGuestSession = storedGuestSession,
                        isGuestSignInPending = false,
                        guestRestoreRequiresSync = shouldSync,
                        didRunSync = false
                    )
                }
            }

            CloudAccountState.DISCONNECTED -> {
                CloudIdentityReconciliationResult(
                    cloudSettings = reconciledCloudSettings,
                    restoredGuestSession = null,
                    isGuestSignInPending = false,
                    guestRestoreRequiresSync = false,
                    didRunSync = false
                )
            }

            CloudAccountState.LINKING_READY -> {
                error("Legacy linking-ready cloud state must be normalized before reconciliation.")
            }
        }
    }

    // A rejected selection on older installations could leave only the guest credential and local shell.
    internal suspend fun recoverLegacyGuestIfNeeded() {
        val settings = preferencesStore.currentCloudSettings()
        if (settings.cloudState != CloudAccountState.GUEST || settings.linkedUserId != null ||
            settings.linkedWorkspaceId != null || preferencesStore.loadCloudCredentialRecoveryState() != null ||
            preferencesStore.loadGuestUpgradeCheckpoint() != null
        ) return
        val configuration = preferencesStore.currentServerConfiguration()
        val guest = withContext(Dispatchers.IO) {
            if (preferencesStore.loadCredentials() != null) return@withContext null
            guestSessionStore.loadSession(settings.activeWorkspaceId, configuration)
                ?: guestSessionStore.loadSession(null, configuration)
        } ?: return
        check(!guest.isAnalyticsOnly && guest.userId.isNotBlank() && guest.workspaceId == settings.activeWorkspaceId &&
            settings == preferencesStore.requirePersistedCloudSettings() &&
            database.workspaceDao().loadWorkspaces().singleOrNull()?.workspaceId == guest.workspaceId
        ) { "Cannot verify the original guest workspace for this installation." }
        val verified = verifyOriginalGuestAccount(guest, configuration, remoteService, resetCoordinator)
        withContext(NonCancellable + Dispatchers.IO) {
            check(settings == preferencesStore.requirePersistedCloudSettings() &&
                configuration == preferencesStore.currentServerConfiguration() &&
                preferencesStore.loadGuestUpgradeCheckpoint() == null && preferencesStore.loadCredentials() == null
            ) { "The installation or guest changed while verifying the original workspace." }
            requireStoredGuestSession(guest)
            if (verified) {
                if (guestSessionStore.loadSession(guest.workspaceId, configuration) == null) saveGuestSession(guest)
                restoreGuestIdentity(database, preferencesStore, guest)
            } else {
                resetCoordinator.preserveUnverifiedGuestTransfer(guest, null, syncLocalStore)
            }
        }
    }

    private suspend fun restoreGuestCloudSessionIfNeededLocked(
        workspaceId: String?,
        createSessionIfMissing: Boolean
    ): GuestCloudSessionRestoreResult {
        val reconciliation = reconcilePersistedCloudStateLocked()
        val activeRecoveryState = preferencesStore.loadCloudCredentialRecoveryState()
        if (activeRecoveryState != null) {
            throw CloudCredentialRecoveryRequiredException(recoveryState = activeRecoveryState)
        }

        withContext(Dispatchers.IO) { preferencesStore.loadGuestUpgradePreparation() }?.let { preparation ->
            check(preferencesStore.guestAwaitingMergeSelection(preparation) != null &&
                (workspaceId == null || workspaceId == preparation.sourceWorkspaceId)) {
                "Finish the pending account sign-in before using cloud features."
            }
            requireGuestUpgradePreparationSource(preparation, database, preferencesStore, guestSessionStore)
            return GuestCloudSessionRestoreResult(session = preparation.guestSession, shouldSync = false)
        }

        if (reconciliation.cloudSettings.cloudState == CloudAccountState.GUEST) {
            val session = requireNotNull(reconciliation.restoredGuestSession) {
                "Guest cloud state is missing a stored guest session."
            }
            return GuestCloudSessionRestoreResult(
                session = session,
                shouldSync = reconciliation.guestRestoreRequiresSync
            )
        }

        // A signed-in account must never fall through to the guest restore: the analytics guest an
        // install now commonly holds while `LINKED` would be found below, and
        // `migrateLocalShellToLinkedWorkspace` would replace the account's local workspace with the
        // guest's. Reconciliation no longer repairs `LINKED` plus a stored guest session, which is
        // what used to make this unreachable incidentally, and every production caller — AI chat,
        // feedback and sync — resolves a bearer session before reaching here. `AppGraph
        // .ensureGuestCloudSession` is callable from anywhere, so the invariant is stated rather
        // than assumed.
        //
        // Stated as a bail rather than a `require`, because reaching it is not a programming error.
        // AI chat and feedback read `cloudState` in one `runExclusive` and re-enter the lock for
        // this call, so a sign-in completing between the two lands here through no fault of theirs
        // and must not crash a user-facing action. It fails the way the bearer path fails when it
        // cannot build a session; the retry reads `LINKED` and takes that path.
        if (reconciliation.cloudSettings.cloudState == CloudAccountState.LINKED) {
            throw IllegalStateException(
                "Cloud account signed in while preparing a guest session. Try again."
            )
        }

        val configuration = preferencesStore.currentServerConfiguration()
        val existingSession = loadGuestSessionForCurrentConfiguration(
            workspaceId = workspaceId,
            configurationApiBaseUrl = configuration.apiBaseUrl
        )
        val resolvedSession = if (existingSession != null) {
            existingSession
        } else {
            require(createSessionIfMissing) {
                "Guest AI session is unavailable."
            }
            // A missing stored session here means we already crossed a full
            // local identity reset boundary such as logout or account deletion,
            // which clears the pending creation idempotency key along with the
            // sessions. The recreated guest session is therefore a brand new
            // guest identity, not a continuation of any older guest account
            // that may have been linked previously.
            creationCoordinator.loadOrCreateGuestCloudSession(
                configuration = configuration,
                isAnalyticsOnly = false
            )
        }
        val shouldSync = finishGuestCloudLinkNonCancellableLocked(
            session = resolvedSession,
            workspaceId = workspaceId
        )
        preferencesStore.clearCloudCredentialRecoveryState()
        return GuestCloudSessionRestoreResult(
            // Matches what was just persisted: adopting the analytics mint's session makes it this
            // install's cloud guest, and the marker no longer applies to it.
            session = resolvedSession.copy(isAnalyticsOnly = false),
            shouldSync = shouldSync
        )
    }

    private suspend fun activeCredentialRecoveryReconciliationResultOrNull(
        recoveryState: CloudCredentialRecoveryState?
    ): CloudIdentityReconciliationResult? {
        if (recoveryState == null) {
            return null
        }
        if (recoveryState.reason == CloudCredentialRecoveryReason.GUEST_SESSION_MISSING) {
            resetCoordinator.resumeMissingGuestDisconnection(recoveryState, syncLocalStore)
        }
        withContext(Dispatchers.IO) {
            preferencesStore.loadPendingGuestUpgrade()
        }
        return CloudIdentityReconciliationResult(
            cloudSettings = preferencesStore.currentCloudSettings(),
            restoredGuestSession = null,
            isGuestSignInPending = false,
            guestRestoreRequiresSync = false,
            didRunSync = false
        )
    }

    private fun CloudCredentialRecoveryState.isPendingGuestUpgradeRecovery(): Boolean {
        return reason == CloudCredentialRecoveryReason.LINKED_CREDENTIALS_MISSING &&
            previousCloudState == CloudAccountState.GUEST
    }

    private fun markCloudCredentialRecoveryRequired(
        reason: CloudCredentialRecoveryReason,
        cloudSettings: CloudSettings
    ) {
        val configuration = preferencesStore.currentServerConfiguration()
        preferencesStore.saveCloudCredentialRecoveryState(
            recoveryState = CloudCredentialRecoveryState(
                reason = reason,
                previousCloudState = cloudSettings.cloudState,
                installationId = cloudSettings.installationId,
                linkedUserId = cloudSettings.linkedUserId,
                linkedWorkspaceId = cloudSettings.linkedWorkspaceId,
                activeWorkspaceId = cloudSettings.activeWorkspaceId,
                linkedEmail = cloudSettings.linkedEmail,
                configurationMode = configuration.mode,
                apiBaseUrl = configuration.apiBaseUrl,
                detectedAtMillis = System.currentTimeMillis()
            )
        )
    }

    private suspend fun deleteStoredGuestCloudSessionIfPresentLocked() {
        val configuration = preferencesStore.currentServerConfiguration()
        val storedGuestSession = withContext(Dispatchers.IO) {
            guestSessionStore.loadAnySession(configuration = configuration)
        }
            ?: return

        try {
            remoteService.deleteGuestSession(
                apiBaseUrl = storedGuestSession.apiBaseUrl,
                guestToken = storedGuestSession.guestToken
            )
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            if (isGuestSessionInvalidError(error = error).not()) {
                throw error
            }
        }

        clearStoredGuestCloudSessionLocalState(session = storedGuestSession)
    }

    private suspend fun finishGuestCloudLinkNonCancellableLocked(
        session: StoredGuestAiSession,
        workspaceId: String?
    ): Boolean {
        return withContext(NonCancellable) {
            finishGuestCloudLinkIfNeededLocked(
                session = session,
                workspaceId = workspaceId,
                bootstrapProbeLoader = ::loadRequiredGuestBootstrapProbe
            )
        }
    }

    private suspend fun finishGuestCloudLinkForStartupNonCancellableLocked(
        session: StoredGuestAiSession,
        workspaceId: String?
    ): Boolean {
        return withContext(NonCancellable) {
            finishGuestCloudLinkIfNeededLocked(
                session = session,
                workspaceId = workspaceId,
                bootstrapProbeLoader = ::loadStartupGuestBootstrapProbe
            )
        }
    }

    private suspend fun loadGuestSessionForCurrentConfiguration(
        workspaceId: String?,
        configurationApiBaseUrl: String
    ): StoredGuestAiSession? = withContext(Dispatchers.IO) {
        val configuration = preferencesStore.currentServerConfiguration()
        require(configuration.apiBaseUrl == configurationApiBaseUrl) {
            "Guest session configuration mismatch. expected='${configuration.apiBaseUrl}' actual='$configurationApiBaseUrl'"
        }
        if (workspaceId.isNullOrBlank()) {
            return@withContext guestSessionStore.loadAnySession(configuration = configuration)
        }

        // The analytics mint stores its session unbound to a local workspace, so a workspace-scoped
        // miss still has to find it. Creating a second one instead would be a second permanent
        // guest identity, and `analytics.identity_links` is first-link-wins with no repair path.
        guestSessionStore.loadSession(
            localWorkspaceId = workspaceId,
            configuration = configuration
        ) ?: guestSessionStore.loadAnySession(configuration = configuration)
    }

    /**
     * Takes a guest session over as this install's cloud guest: the local shell is migrated onto its
     * workspace and cloud state becomes `GUEST`.
     *
     * Everything it stores drops `isAnalyticsOnly`, including a session the analytics mint created:
     * from here on that guest owns cloud data, so it must convert through
     * `/guest-auth/upgrade/complete` and must never be offered to `/guest-auth/identity/link`, which
     * would revoke it.
     */
    private suspend fun finishGuestCloudLinkIfNeededLocked(
        session: StoredGuestAiSession,
        workspaceId: String?,
        bootstrapProbeLoader: GuestBootstrapProbeLoader
    ): Boolean {
        val cloudOwnedSession: StoredGuestAiSession = session.copy(isAnalyticsOnly = false)
        val currentCloudSettings = preferencesStore.requirePersistedCloudSettings()
        val configuration = preferencesStore.currentServerConfiguration()
        check(isSameCloudService(session.configurationMode, session.apiBaseUrl, configuration.mode, configuration.apiBaseUrl) &&
            (currentCloudSettings.cloudState == CloudAccountState.DISCONNECTED &&
                currentCloudSettings.linkedUserId == null && currentCloudSettings.linkedWorkspaceId == null ||
                currentCloudSettings.cloudState == CloudAccountState.GUEST &&
                currentCloudSettings.linkedUserId == session.userId &&
                (currentCloudSettings.linkedWorkspaceId == null || currentCloudSettings.linkedWorkspaceId == session.workspaceId))
        ) { "The stored guest does not own this installation's cloud workspace." }
        val currentWorkspace = loadCurrentWorkspaceForRestoreOrNull(workspaceId = workspaceId)
        val isAlreadyGuestLinked = currentCloudSettings.cloudState == CloudAccountState.GUEST &&
            currentWorkspace?.workspaceId == session.workspaceId &&
            currentCloudSettings.linkedUserId == session.userId &&
            currentCloudSettings.linkedWorkspaceId == session.workspaceId &&
            currentCloudSettings.activeWorkspaceId == session.workspaceId
        if (isAlreadyGuestLinked) {
            if (session.isAnalyticsOnly) saveGuestSession(cloudOwnedSession)
            return false
        }

        val bootstrapProbe: RemoteBootstrapPullResponse = bootstrapProbeLoader(
            session,
            currentCloudSettings.installationId
        )
        val shouldSync = migrateAndPersistGuestCloudLink(
            session = cloudOwnedSession,
            currentCloudSettings = currentCloudSettings,
            currentWorkspace = currentWorkspace,
            remoteWorkspaceIsEmpty = bootstrapProbe.remoteIsEmpty,
            beforeWorkspaceMigration = {}
        )
        // An empty guest restore can skip the regular sync runner entirely.
        if (!shouldSync && !bootstrapProbe.reviewDeferralsIncluded &&
            preferencesStore.currentCloudSettings().cloudState == CloudAccountState.GUEST
        ) {
            val scope = ReviewSyncScope(
                session.workspaceId, currentCloudSettings.installationId, preferencesStore.currentServerConfiguration().apiBaseUrl,
                session.userId, CloudAccountState.GUEST, null
            )
            syncLocalStore.reportReviewSyncWarning(scope, unsupportedServer = true)
        }
        return shouldSync
    }

    private suspend fun migrateAndPersistGuestCloudLink(
        session: StoredGuestAiSession,
        currentCloudSettings: CloudSettings,
        currentWorkspace: WorkspaceEntity?,
        remoteWorkspaceIsEmpty: Boolean,
        beforeWorkspaceMigration: suspend () -> Unit
    ): Boolean {
        val workspaceSummary = guestWorkspaceSummary(
            currentWorkspaceId = currentWorkspace?.workspaceId,
            currentWorkspaceName = currentWorkspace?.name,
            currentWorkspaceCreatedAtMillis = currentWorkspace?.createdAtMillis,
            session = session
        )
        return preferencesStore.runWithLocalOutboxWritesBlocked(
            reason = "Guest workspace linking is finishing. Wait for cloud linking to complete before changing cards."
        ) {
            val sourceWorkspace: WorkspaceEntity? = loadCurrentWorkspaceOrNull(
                database = database,
                preferencesStore = preferencesStore
            )
            if (remoteWorkspaceIsEmpty && sourceWorkspace != null &&
                sourceWorkspace.workspaceId != session.workspaceId
            ) {
                syncLocalStore.verifyOfflineStudyFork(sourceWorkspace.workspaceId)
                preserveReferencedWorkspaceMediaAssets(
                    database = database,
                    sourceWorkspaceId = sourceWorkspace.workspaceId,
                    destinationWorkspaceId = session.workspaceId,
                    loadReviewMediaAssetFile = loadReviewMediaAssetFile
                )
            }
            beforeWorkspaceMigration()
            check(currentCloudSettings == preferencesStore.requirePersistedCloudSettings() &&
                sourceWorkspace?.workspaceId == currentWorkspace?.workspaceId &&
                preferencesStore.loadCloudCredentialRecoveryState() == null && preferencesStore.loadGuestUpgradeCheckpoint() == null
            ) { "The original workspace changed before activating the guest." }
            requireStoredGuestSession(session)
            if (remoteWorkspaceIsEmpty && sourceWorkspace?.workspaceId != session.workspaceId) {
                syncLocalStore.recordLocalBootstrap(session.workspaceId, session.userId)
            }
            val resultingWorkspace = syncLocalStore.migrateLocalShellToLinkedWorkspace(
                workspace = workspaceSummary,
                remoteWorkspaceIsEmpty = remoteWorkspaceIsEmpty
            )
            require(resultingWorkspace.workspaceId == session.workspaceId) {
                "Guest workspace restore produced an unexpected local workspace. " +
                    "Expected='${session.workspaceId}' Actual='${resultingWorkspace.workspaceId}'."
            }
            if (
                currentCloudSettings.cloudState == CloudAccountState.DISCONNECTED &&
                currentCloudSettings.linkedUserId == null &&
                remoteWorkspaceIsEmpty && sourceWorkspace != null &&
                sourceWorkspace.workspaceId != resultingWorkspace.workspaceId
            ) {
                lastLocalGuestWorkspaceMigration = LocalGuestWorkspaceMigration(
                    sourceWorkspaceId = sourceWorkspace.workspaceId,
                    guestWorkspaceId = resultingWorkspace.workspaceId,
                    guestUserId = session.userId
                )
            }
            saveGuestSession(session)
            syncLocalStore.commitGuestActivation(currentCloudSettings, session)
            !remoteWorkspaceIsEmpty
        }
    }

    private suspend fun requireStoredGuestSession(session: StoredGuestAiSession) {
        withContext(Dispatchers.IO) {
            val configuration = preferencesStore.currentServerConfiguration()
            val stored = guestSessionStore.loadSession(session.workspaceId, configuration)
                ?: guestSessionStore.loadSession(null, configuration)
            check(stored?.copy(isAnalyticsOnly = false) == session &&
                isSameCloudService(session.configurationMode, session.apiBaseUrl, configuration.mode, configuration.apiBaseUrl)
            ) { "The original guest credential changed before linking this workspace." }
        }
    }

    private suspend fun saveGuestSession(session: StoredGuestAiSession) {
        requireStoredGuestSession(session)
        withContext(Dispatchers.IO) {
            guestSessionStore.saveSession(localWorkspaceId = session.workspaceId, session = session)
        }
    }

    private fun isGuestSessionInvalidError(error: Exception): Boolean {
        return error is CloudRemoteException &&
            error.statusCode == 401 &&
            error.errorCode == "GUEST_AUTH_INVALID"
    }

    private suspend fun clearStoredGuestCloudSessionLocalState(session: StoredGuestAiSession) {
        // The session was found through `loadAnySession`, so the two keys it usually sits under are
        // not necessarily the only ones holding it or another guest; the server-side guest this
        // install had is gone, and nothing stored may outlive it as an analytics credential.
        withContext(Dispatchers.IO) { guestSessionStore.clearStoredSessions() }

        val currentCloudSettings = preferencesStore.currentCloudSettings()
        val shouldDisconnectDeletedGuestState = currentCloudSettings.cloudState == CloudAccountState.GUEST &&
            (
                currentCloudSettings.linkedUserId == session.userId ||
                    currentCloudSettings.linkedWorkspaceId == session.workspaceId ||
                    currentCloudSettings.activeWorkspaceId == session.workspaceId
                )
        if (shouldDisconnectDeletedGuestState) {
            resetCoordinator.disconnectCloudIdentityPreservingLocalState()
        }
    }

    private suspend fun loadCurrentWorkspaceForRestoreOrNull(workspaceId: String?): WorkspaceEntity? {
        if (workspaceId.isNullOrBlank()) {
            return loadCurrentWorkspaceOrNull(
                database = database,
                preferencesStore = preferencesStore
            )
        }

        val workspaces = database.workspaceDao().loadWorkspaces()
        if (workspaces.isEmpty()) {
            return null
        }
        return workspaces.firstOrNull { workspace ->
            workspace.workspaceId == workspaceId
        }
    }

    private suspend fun runGuestBootstrapPull(
        session: StoredGuestAiSession,
        installationId: String
    ): RemoteBootstrapPullResponse {
        val configuration = preferencesStore.currentServerConfiguration()
        return resetCoordinator.withAccountDeletionHandling(configuration.apiBaseUrl, session.userId) {
            remoteService.bootstrapPull(
                apiBaseUrl = configuration.apiBaseUrl,
                authorizationHeader = "Guest ${session.guestToken}",
                workspaceId = session.workspaceId,
                body = org.json.JSONObject()
                    .put("mode", "pull")
                    .put("installationId", installationId)
                    .put("platform", androidClientPlatform)
                    .put("appVersion", appVersion)
                    .put("cursor", org.json.JSONObject.NULL)
                    .put("limit", 1)
                    .put("includeMediaAssets", true)
                    .put("includeReviewDeferrals", true)
            )
        }
    }

    private suspend fun loadRequiredGuestBootstrapProbe(
        session: StoredGuestAiSession,
        installationId: String
    ): RemoteBootstrapPullResponse {
        return runGuestBootstrapPull(
            session = session,
            installationId = installationId
        )
    }

    private suspend fun loadStartupGuestBootstrapProbe(
        session: StoredGuestAiSession,
        installationId: String
    ): RemoteBootstrapPullResponse {
        return try {
            loadRequiredGuestBootstrapProbe(
                session = session,
                installationId = installationId
            )
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            if (isRetryableStartupCloudReconciliationFailure(error = error).not()) {
                throw error
            }
            markStartupCloudReconciliationFailure(error = error)
            throw IllegalStateException(
                startupCloudReconciliationFailureMessage(error = error),
                error
            )
        }
    }

    private fun guestWorkspaceSummary(
        currentWorkspaceId: String?,
        currentWorkspaceName: String?,
        currentWorkspaceCreatedAtMillis: Long?,
        session: StoredGuestAiSession
    ): CloudWorkspaceSummary {
        val workspaceName = if (currentWorkspaceId == session.workspaceId) {
            currentWorkspaceName ?: "Personal"
        } else {
            currentWorkspaceName ?: "Personal"
        }
        val createdAtMillis = if (currentWorkspaceId == session.workspaceId) {
            currentWorkspaceCreatedAtMillis ?: System.currentTimeMillis()
        } else {
            currentWorkspaceCreatedAtMillis ?: System.currentTimeMillis()
        }
        return CloudWorkspaceSummary(
            workspaceId = session.workspaceId,
            name = workspaceName,
            createdAtMillis = createdAtMillis,
            isSelected = true
        )
    }

    private suspend fun hasInvalidActiveWorkspaceId(cloudSettings: CloudSettings): Boolean {
        val activeWorkspaceId = cloudSettings.activeWorkspaceId ?: return false
        return database.workspaceDao().loadWorkspaceById(activeWorkspaceId) == null
    }

    private suspend fun normalizeActiveWorkspaceIdToLocalShell() {
        val fallbackWorkspaceId = database.workspaceDao().loadAnyWorkspace()?.workspaceId
        val resolvedWorkspaceId = if (fallbackWorkspaceId != null) {
            fallbackWorkspaceId
        } else {
            ensureLocalWorkspaceShell(
                database = database,
                currentTimeMillis = System.currentTimeMillis()
            ).workspaceId
        }
        preferencesStore.updateActiveWorkspaceId(activeWorkspaceId = resolvedWorkspaceId)
    }

    private suspend fun normalizeLegacyLinkingReadyStateLocked(cloudSettings: CloudSettings) {
        withContext(Dispatchers.IO) {
            preferencesStore.clearCredentials()
        }
        preferencesStore.updateCloudSettings(
            cloudState = CloudAccountState.DISCONNECTED,
            linkedUserId = null,
            linkedWorkspaceId = null,
            linkedEmail = null,
            activeWorkspaceId = cloudSettings.activeWorkspaceId
        )
    }

    private fun isRetryableStartupCloudReconciliationFailure(error: Exception): Boolean {
        val cloudRemoteError: CloudRemoteException? = error as? CloudRemoteException
            ?: findCloudRemoteCause(error = error)
        if (cloudRemoteError != null) {
            return isRetryableHttpStatusCode(statusCode = cloudRemoteError.statusCode)
        }
        val ioError: IOException? = error as? IOException ?: findIoCause(error = error)
        return ioError != null && isLikelyTransientNetworkIoException(error = ioError)
    }

    private fun findCloudRemoteCause(error: Throwable): CloudRemoteException? {
        var currentCause: Throwable? = error.cause
        while (currentCause != null) {
            if (currentCause is CloudRemoteException) {
                return currentCause
            }
            currentCause = currentCause.cause
        }
        return null
    }

    private fun findIoCause(error: Throwable): IOException? {
        var currentCause: Throwable? = error.cause
        while (currentCause != null) {
            if (currentCause is IOException) {
                return currentCause
            }
            currentCause = currentCause.cause
        }
        return null
    }

    private suspend fun markStartupCloudReconciliationFailure(error: Exception) {
        val cloudSettings: CloudSettings = preferencesStore.currentCloudSettings()
        val workspaceId: String = localWorkspaceIdForSyncFailure(cloudSettings = cloudSettings) ?: return
        syncLocalStore.markSyncFailure(
            workspaceId = workspaceId,
            errorMessage = startupCloudReconciliationFailureMessage(error = error)
        )
    }

    private suspend fun localWorkspaceIdForSyncFailure(cloudSettings: CloudSettings): String? {
        val candidateWorkspaceIds: List<String> = listOfNotNull(
            cloudSettings.activeWorkspaceId,
            cloudSettings.linkedWorkspaceId
        ).distinct()
        return candidateWorkspaceIds.firstOrNull { workspaceId ->
            database.workspaceDao().loadWorkspaceById(workspaceId = workspaceId) != null
        }
    }

    private fun startupCloudReconciliationFailureMessage(error: Exception): String {
        val retryableCause: Throwable = findIoCause(error = error)
            ?: findCloudRemoteCause(error = error)
            ?: error
        val causeMessage: String = retryableCause.message?.trim()?.takeIf { message -> message.isNotEmpty() }
            ?: retryableCause::class.java.simpleName
        return "Startup cloud reconciliation could not finish because cloud sync is temporarily unavailable. " +
            "Check your connection and reopen the app. Cause=$causeMessage"
    }
}
