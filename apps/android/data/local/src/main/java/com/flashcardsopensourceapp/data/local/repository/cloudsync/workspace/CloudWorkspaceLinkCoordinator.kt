package com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace

import com.flashcardsopensourceapp.data.local.ai.store.GuestAiSessionStore
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.PendingBoundCloudLink
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestUpgradeState
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestUpgradePreparation
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestMergeLink
import com.flashcardsopensourceapp.data.local.cloud.PreparedGuestUpgradeAccount
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncLocalStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.model.cards.CardDraft
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudSignInReauthenticationRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudAccountDeletedException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryReason
import com.flashcardsopensourceapp.data.local.model.cloud.isSameCloudService
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeDestinationUnavailableException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeCompletion
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestTransferStage
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkContext
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkSelection
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspacePostAuthRoute
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.model.ai.StoredGuestAiSession
import com.flashcardsopensourceapp.data.local.repository.cloudsync.account.CloudIdentityResetCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.account.requireActiveCloudCredentialRecoveryState
import com.flashcardsopensourceapp.data.local.repository.cloudsync.account.requireCloudLinkMatchesCredentialRecoveryBeforeSideEffects
import com.flashcardsopensourceapp.data.local.repository.cloudsync.account.requireGuestLocalRecoveryAllowsCreateNewCompletion
import com.flashcardsopensourceapp.data.local.repository.cloudsync.account.requirePostAuthRouteAllowsCloudLinkCompletion
import com.flashcardsopensourceapp.data.local.repository.cloudsync.account.requireWorkspaceSelectionMatchesCredentialRecoveryBeforeSideEffects
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.GuestUpgradeDemoCardCapture
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.captureGuestUpgradeDemoCards
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.queueGuestDemoCleanupAfterMergeUpgrade
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.drainGuestWorkspaceBeforeUpgrade
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.loadActiveGuestSessionOrNull
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.requireReferencedGuestUploadsOnServer
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.requirePendingBoundCloudLinkSource
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.requireGuestUpgradePreparationSource
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.releaseGuestPreparation
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.resumePendingGuestUpgradeRecoveryIfNeeded
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.AuthenticatedCloudSession
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudOperationCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudSessionProvider
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.CloudSyncSession
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.scheduleFirstCardAdditionRefresh
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudSourceRecoveryRequiredException
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.boundSourceLinkContext
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.disconnectDeletedBoundAccount
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.readPendingBoundWorkspace
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.selectedGuestUpgradeLinkContext
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.isRemoteAccountDeletedError
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext

internal class CloudWorkspaceLinkCoordinator(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val remoteService: CloudRemoteGateway,
    private val syncLocalStore: SyncLocalStore,
    private val operationCoordinator: CloudOperationCoordinator,
    private val resetCoordinator: CloudIdentityResetCoordinator,
    private val guestSessionStore: GuestAiSessionStore,
    private val sessionProvider: CloudSessionProvider,
    private val transitionCoordinator: CloudLinkedWorkspaceTransitionCoordinator,
    private val appVersion: String,
    private val demoCardDraftProvider: () -> CardDraft,
    private val onGuestUpgradeDemoCardCleanupFailed: (workspaceId: String, error: Exception) -> Unit,
    /**
     * Fired once a sign-in has stored its credentials — a plain one, or the linked-credential
     * recovery — so the analytics guest identity link can run against a fully signed-in install. It
     * must not block: the sign-in still holds the cloud operation lock here, and nothing about the
     * link may delay a user action.
     */
    private val onAnalyticsGuestIdentityLinkRequested: () -> Unit = {}
) {
    suspend fun completeCloudLink(
        linkContext: CloudWorkspaceLinkContext,
        selection: CloudWorkspaceLinkSelection,
        retainedWorkspace: CloudWorkspaceSummary?,
        socialAttemptId: String?,
        onWorkspaceSelected: suspend (CloudWorkspaceSummary) -> Unit
    ): CloudWorkspaceSummary {
        return operationCoordinator.runExclusive {
            val preparation = requireMatchingGuestUpgradePreparation(linkContext, socialAttemptId)
            require(preparation == null || preparation.account?.mode == CloudGuestUpgradeMode.BOUND) {
                "Confirm the pending guest merge before linking a workspace."
            }
            val recoveryState: CloudCredentialRecoveryState? = preferencesStore.loadCloudCredentialRecoveryState()
            requirePostAuthRouteAllowsCloudLinkCompletion(
                linkContext = linkContext,
                recoveryState = recoveryState,
                selection = selection
            )
            if (linkContext.postAuthRoute == CloudWorkspacePostAuthRoute.GUEST_LOCAL_RECOVERY) {
                return@runExclusive completeGuestLocalRecoveryCloudLink(
                    linkContext = linkContext,
                    recoveryState = requireActiveCloudCredentialRecoveryState(recoveryState = recoveryState),
                    selection = selection,
                    retainedWorkspace = retainedWorkspace,
                    onWorkspaceSelected = onWorkspaceSelected
                )
            }
            val pending = if (recoveryState == null) {
                withContext(Dispatchers.IO) { preferencesStore.loadPendingGuestUpgrade() }
            } else {
                null
            }
            if (pending?.requiresReauthentication == true) {
                throw BoundCloudSignInReauthenticationRequiredException(null)
            }
            if (pending != null && pending.boundCloudLink?.selectionReleased != true) {
                requirePendingGuestUpgradeMatches(pending, linkContext, selection, socialAttemptId)
                val resumed = requireNotNull(resumePendingGuestUpgradeIfNeeded({}, {}))
                if (pending.boundCloudLink != null) onAnalyticsGuestIdentityLinkRequested()
                return@runExclusive resumed
            }
            if (linkContext.guestUpgradeMode == CloudGuestUpgradeMode.BOUND) {
                val linked = completeBoundCloudLink(linkContext, selection, retainedWorkspace, pending, preparation, socialAttemptId)
                onAnalyticsGuestIdentityLinkRequested()
                return@runExclusive linked
            }
            check(pending == null) { "Finish the bound guest sign-in before linking another workspace." }
            val authenticatedSession = workspaceLinkSession(linkContext, null, preparation)
            requireCloudLinkMatchesCredentialRecoveryBeforeSideEffects(
                recoveryState = recoveryState,
                authenticatedSession = authenticatedSession
            )
            requireWorkspaceSelectionMatchesCredentialRecoveryBeforeSideEffects(
                recoveryState = recoveryState,
                selection = selection
            )
            val validatedSelection = validateWorkspaceSelection(linkContext, selection)
            if (retainedWorkspace != null && selection is CloudWorkspaceLinkSelection.Existing) {
                require(retainedWorkspace.workspaceId == selection.workspaceId) {
                    "The saved workspace differs from the original selection. Start sign-in again."
                }
            }
            if (linkContext.postAuthRoute == CloudWorkspacePostAuthRoute.LINKED_CREDENTIAL_RESTORE) {
                val selectedWorkspace = selectWorkspace(authenticatedSession, validatedSelection)
                onWorkspaceSelected(selectedWorkspace)
                return@runExclusive completeLinkedCredentialRecoveryCloudLink(
                    authenticatedSession = authenticatedSession,
                    selectedWorkspace = selectedWorkspace
                )
            }
            val selectedWorkspace = selectAndApplyWorkspace(authenticatedSession, validatedSelection, retainedWorkspace) { workspace ->
                onWorkspaceSelected(workspace)
            }
            if (linkContext.guestUpgradeMode != null) clearGuestSessionsIfNeeded()
            withContext(Dispatchers.IO) {
                preferencesStore.saveCredentials(authenticatedSession.credentials)
            }
            preferencesStore.clearCloudCredentialRecoveryState()
            // Requested here rather than off a `LINKED` cloud-settings emission, and deliberately
            // after `saveCredentials`: `applyLinkedWorkspace` writes `LINKED` one statement earlier,
            // so an observer woken by that write would run the link before this account's
            // credentials are stored. At best it bails on the missing credentials and this install
            // never claims its analytics guest; with a previous account's credentials still present
            // it would claim that guest for the wrong account, which `analytics.identity_links`
            // cannot repair.
            onAnalyticsGuestIdentityLinkRequested()
            selectedWorkspace
        }
    }

    private suspend fun requireBoundRecoveryAccount(
        pending: PendingGuestUpgradeState,
        context: CloudWorkspaceLinkContext,
        socialAttemptId: String?
    ) {
        requirePendingBoundCloudLinkSource(database, preferencesStore, guestSessionStore, pending)
        require(context.guestUpgradeMode == CloudGuestUpgradeMode.BOUND && context.userId == pending.accountSnapshot.userId &&
            pending.selectedSocialAttemptId == socialAttemptId) {
            "Finish linking with the original verified account and sign-in attempt."
        }
    }

    private suspend fun workspaceLinkSession(
        context: CloudWorkspaceLinkContext,
        socialAttemptId: String?,
        preparation: PendingGuestUpgradePreparation?
    ): AuthenticatedCloudSession {
        return try {
            sessionProvider.authenticatedSession(context, socialAttemptId, preparation)
        } catch (error: CloudRemoteException) {
            if (preparation != null && isRemoteAccountDeletedError(error)) {
                if (preparation.account?.mode == CloudGuestUpgradeMode.BOUND) {
                    disconnectDeletedBoundAccount(
                        resetCoordinator, error, preparation.configuration.apiBaseUrl, preparation.guestSession.userId, preparation.installationId
                    )
                }
                val current = withContext(NonCancellable + Dispatchers.IO) {
                    requireNotNull(preferencesStore.loadGuestUpgradePreparation())
                }
                releaseGuestPreparation(current, preparation.account?.mode, database, preferencesStore, guestSessionStore)
                throw BoundCloudAccountDeletedException(error)
            }
            if (context.guestUpgradeMode == CloudGuestUpgradeMode.MERGE_REQUIRED && isRemoteAccountDeletedError(error)) {
                // A failed selection can have released its preparation before this retry.
                throw BoundCloudAccountDeletedException(error)
            }
            throw error
        }
    }

    private suspend fun requireMatchingGuestUpgradePreparation(
        context: CloudWorkspaceLinkContext,
        socialAttemptId: String?
    ): PendingGuestUpgradePreparation? {
        val preparation = withContext(Dispatchers.IO) { preferencesStore.loadGuestUpgradePreparation() }
            ?: return null
        requireGuestUpgradePreparationSource(preparation, database, preferencesStore, guestSessionStore)
        val mode = context.guestUpgradeMode
        check(mode != null && preparation.socialAttemptId == socialAttemptId &&
            preparation.account == PreparedGuestUpgradeAccount(context.userId, mode)) {
            "Continue the original verified guest sign-in before selecting a workspace."
        }
        return preparation
    }

    private fun requirePendingGuestUpgradeMatches(
        pending: PendingGuestUpgradeState?,
        linkContext: CloudWorkspaceLinkContext,
        selection: CloudWorkspaceLinkSelection,
        socialAttemptId: String?
    ) {
        if (pending == null) return
        if (pending.requiresReauthentication) throw BoundCloudSignInReauthenticationRequiredException(null)
        require(linkContext.guestUpgradeMode == pending.guestUpgradeMode &&
            pending.accountSnapshot.userId == linkContext.userId && pending.selection == selection &&
            (pending.boundCloudLink == null && pending.mergeLink == null || pending.selectedSocialAttemptId == socialAttemptId)) {
            "Complete the pending guest sign-in with its original account, attempt and workspace selection."
        }
    }

    private suspend fun completeBoundCloudLink(
        context: CloudWorkspaceLinkContext,
        selection: CloudWorkspaceLinkSelection,
        retainedWorkspace: CloudWorkspaceSummary?,
        pending: PendingGuestUpgradeState?,
        preparation: PendingGuestUpgradePreparation?,
        socialAttemptId: String?
    ): CloudWorkspaceSummary {
        val settings = preferencesStore.currentCloudSettings()
        val sourceId = requireNotNull(pending?.boundCloudLink?.sourceWorkspaceId ?: preparation?.sourceWorkspaceId
            ?: settings.activeWorkspaceId) { "Bound sign-in requires the original guest workspace." }
        require(selection == CloudWorkspaceLinkSelection.Existing(sourceId) &&
            (retainedWorkspace == null || retainedWorkspace.workspaceId == sourceId)) {
            "Finish sign-in with the original guest workspace."
        }
        if (settings.cloudState == CloudAccountState.LINKED && settings.linkedUserId == context.userId &&
            settings.activeWorkspaceId == sourceId && settings.linkedWorkspaceId == sourceId && pending == null
        ) {
            check(withContext(Dispatchers.IO) { preferencesStore.loadCredentials() } != null) {
                "The linked account credential is unavailable. Restart the app before retrying."
            }
            return context.workspaces.single { it.workspaceId == sourceId }
        }

        val guest = requireNotNull(pending?.guestSession ?: preparation?.guestSession) {
            "Bound sign-in requires the verified guest session."
        }
        check(settings.cloudState == CloudAccountState.GUEST && settings.activeWorkspaceId == sourceId &&
            guest.workspaceId == sourceId && !guest.isAnalyticsOnly && guest.userId == context.userId) {
            "The original guest workspace or verified account changed before bound sign-in completion."
        }
        val session = if (pending == null) {
            workspaceLinkSession(context, socialAttemptId, preparation)
        } else {
            requireBoundRecoveryAccount(pending, context, socialAttemptId)
            val verified = readPendingBoundWorkspace(preferencesStore, remoteService, resetCoordinator, pending)
            AuthenticatedCloudSession(verified.configuration, verified.credentials, verified.accountSnapshot)
        }
        val sourceContext = boundSourceLinkContext(session.credentials, session.accountSnapshot, sourceId, null)
        val selected = sourceContext.workspaces.singleOrNull() ?: throw BoundCloudSourceRecoveryRequiredException(
            sourceContext, IllegalStateException("Original cloud workspace '$sourceId' is unavailable.")
        )
        val staged = PendingGuestUpgradeState(
            configuration = session.configuration,
            credentials = session.credentials,
            accountSnapshot = session.accountSnapshot,
            guestSession = guest,
            guestUpgradeMode = CloudGuestUpgradeMode.BOUND,
            selection = selection,
            completion = CloudGuestUpgradeCompletion(selected, reconciliation = null),
            boundCloudLink = PendingBoundCloudLink(
                installationId = settings.installationId,
                sourceWorkspaceId = sourceId,
                socialAttemptId = socialAttemptId,
                sourceConfirmed = false,
                selectionReleased = false,
                requiresReauthentication = false
            )
        )
        withContext(Dispatchers.IO) { preferencesStore.stagePendingGuestUpgrade(staged, socialAttemptId) }
        return requireNotNull(resumePendingGuestUpgradeIfNeeded({}, {})) {
            "Bound sign-in could not find its saved workspace handoff."
        }
    }

    /**
     * Links a replica that owns no content, the Wear OS watch, to [workspaceId]. Unlike [completeCloudLink]
     * it never forks local data into the workspace: the local shell, outbox and review history are always
     * replaced, so the workspace bootstraps from the server, and any recovery state is moot.
     */
    suspend fun completeReplicaCloudLink(
        linkContext: CloudWorkspaceLinkContext,
        workspaceId: String
    ): CloudWorkspaceSummary {
        return operationCoordinator.runExclusive {
            require(linkContext.guestUpgradeMode == null) {
                "A replica link never upgrades a guest session."
            }
            val authenticatedSession: AuthenticatedCloudSession = sessionProvider.authenticatedSession(
                linkContext = linkContext
            )
            val selectedWorkspace = selectWorkspace(authenticatedSession, CloudWorkspaceLinkSelection.Existing(workspaceId))
            transitionCoordinator.applyLinkedWorkspaceReplacingLocalShell(
                accountSnapshot = authenticatedSession.accountSnapshot,
                selectedWorkspace = selectedWorkspace
            )
            withContext(Dispatchers.IO) {
                preferencesStore.saveCredentials(authenticatedSession.credentials)
            }
            preferencesStore.clearCloudCredentialRecoveryState()
            selectedWorkspace
        }
    }

    suspend fun refreshGuestUpgradeWorkspaces(
        linkContext: CloudWorkspaceLinkContext,
        socialAttemptId: String?
    ): CloudWorkspaceLinkContext {
        return operationCoordinator.runExclusive {
            val pending = withContext(Dispatchers.IO) { preferencesStore.loadPendingGuestUpgrade() }
            if (pending?.requiresReauthentication == true) {
                throw BoundCloudSignInReauthenticationRequiredException(null)
            }
            if (pending?.boundCloudLink != null) {
                requireBoundRecoveryAccount(pending, linkContext, socialAttemptId)
                val verified = readPendingBoundWorkspace(preferencesStore, remoteService, resetCoordinator, pending)
                return@runExclusive verified.selectedGuestUpgradeLinkContext()
            }
            val preparation = requireMatchingGuestUpgradePreparation(linkContext, socialAttemptId)
            check(linkContext.guestUpgradeMode != CloudGuestUpgradeMode.BOUND || preparation?.account?.mode == CloudGuestUpgradeMode.BOUND) {
                "This bound sign-in is no longer active. Start sign-in again."
            }
            val session = workspaceLinkSession(linkContext, socialAttemptId, preparation)
            if (preparation?.account?.mode == CloudGuestUpgradeMode.BOUND) {
                return@runExclusive boundSourceLinkContext(
                    session.credentials, session.accountSnapshot, preparation.sourceWorkspaceId, null
                )
            }
            val workspaces = session.accountSnapshot.workspaces.filterNot {
                it.workspaceId == linkContext.unavailableGuestUpgradeWorkspaceId
            }
            linkContext.copy(
                credentials = session.credentials,
                workspaces = workspaces,
                preferredWorkspaceId = resolvePreferredPostAuthWorkspaceId(workspaces.filter(CloudWorkspaceSummary::isVisible)),
                demoOnlyDestinationWorkspaceId = null
            )
        }
    }

    suspend fun completeGuestUpgrade(
        linkContext: CloudWorkspaceLinkContext,
        selection: CloudWorkspaceLinkSelection,
        socialAttemptId: String?,
        onGuestCompletionStarted: () -> Unit,
        onGuestCompletionFinished: () -> Unit
    ): CloudWorkspaceSummary {
        return operationCoordinator.runExclusive {
            require(linkContext.postAuthRoute == CloudWorkspacePostAuthRoute.NONE) {
                "Guest upgrade cannot run while post-auth recovery is active."
            }
            val recoveryState: CloudCredentialRecoveryState? = preferencesStore.loadCloudCredentialRecoveryState()
            if (recoveryState != null) {
                throw CloudCredentialRecoveryRequiredException(recoveryState = recoveryState)
            }
            val pending = withContext(Dispatchers.IO) { preferencesStore.loadPendingGuestUpgrade() }
            requirePendingGuestUpgradeMatches(pending, linkContext, selection, socialAttemptId)
            require(pending?.boundCloudLink?.selectionReleased != true) {
                "Finish the pending bound sign-in through workspace selection."
            }
            val resumedGuestUpgrade: CloudWorkspaceSummary? = resumePendingGuestUpgradeIfNeeded(onGuestCompletionStarted, onGuestCompletionFinished)
            if (resumedGuestUpgrade != null) {
                return@runExclusive resumedGuestUpgrade
            }
            val preparation = requireMatchingGuestUpgradePreparation(linkContext, socialAttemptId)
            require(linkContext.guestUpgradeMode == CloudGuestUpgradeMode.MERGE_REQUIRED) {
                "Guest merge requires an existing registered account and explicit merge confirmation."
            }
            return@runExclusive try {
                preferencesStore.activeGuestTransfer.value = CloudGuestTransferStage.SYNCING_GUEST
                completeNewGuestMerge(
                    linkContext, selection, socialAttemptId, preparation, onGuestCompletionStarted, onGuestCompletionFinished
                )
            } catch (error: Exception) {
                withContext(NonCancellable + Dispatchers.IO) {
                    // Once staged, completion can only be released by a definite server refusal.
                    val current = preferencesStore.loadGuestUpgradePreparation()
                    if (current?.account?.mode == CloudGuestUpgradeMode.MERGE_REQUIRED && !current.requiresReauthentication) {
                        releaseGuestPreparation(current, CloudGuestUpgradeMode.MERGE_REQUIRED, database, preferencesStore, guestSessionStore)
                    }
                }
                throw error
            } finally {
                preferencesStore.activeGuestTransfer.value = null
            }
        }
    }

    private suspend fun completeNewGuestMerge(
        linkContext: CloudWorkspaceLinkContext,
        selection: CloudWorkspaceLinkSelection,
        socialAttemptId: String?,
        preparation: PendingGuestUpgradePreparation?,
        onGuestCompletionStarted: () -> Unit,
        onGuestCompletionFinished: () -> Unit
    ): CloudWorkspaceSummary {
        val authenticatedSession = workspaceLinkSession(linkContext, socialAttemptId, preparation)
        val configuration: CloudServiceConfiguration = preferencesStore.currentServerConfiguration()
        val guestSession: StoredGuestAiSession = requireNotNull(
            preparation?.guestSession ?: loadActiveGuestSessionOrNull(
                preferencesStore = preferencesStore,
                guestSessionStore = guestSessionStore,
                configuration = configuration
            )
        ) {
            "Guest AI session is unavailable."
        }
        val guestUpgradeMode = CloudGuestUpgradeMode.MERGE_REQUIRED
        if (selection is CloudWorkspaceLinkSelection.Existing) {
            if (authenticatedSession.accountSnapshot.workspaces.none { it.workspaceId == selection.workspaceId }) {
                throw CloudGuestUpgradeDestinationUnavailableException(selection.workspaceId, null).withRecoveryCredentials(
                    authenticatedSession.accountSnapshot.userId, authenticatedSession.credentials
                )
            }
            require(!selection.discardDemoOnly || selection.workspaceId == linkContext.demoOnlyDestinationWorkspaceId) {
                "Discarding the guest demo requires the server-prepared demo-only destination."
            }
        }
        var guestDemoCardCapture: GuestUpgradeDemoCardCapture? = null
        val linkedWorkspace: CloudWorkspaceSummary = preferencesStore.runWithLocalOutboxWritesBlocked(
            reason = "Guest upgrade is finishing. Wait for account linking to complete before changing cards."
        ) {
            resetCoordinator.withAccountDeletionHandling(configuration.apiBaseUrl, guestSession.userId) {
                drainGuestWorkspaceBeforeUpgrade(
                    preferencesStore = preferencesStore,
                    remoteService = remoteService,
                    syncLocalStore = syncLocalStore,
                    appVersion = appVersion,
                    configuration = configuration,
                    guestSession = guestSession
                )
                if (selection !is CloudWorkspaceLinkSelection.Existing || !selection.discardDemoOnly) {
                    requireReferencedGuestUploadsOnServer(database, remoteService, guestSession)
                    guestDemoCardCapture = captureGuestUpgradeDemoCardsReportingFailure(
                        guestWorkspaceId = guestSession.workspaceId
                    )
                }
            }
            val settings = preferencesStore.currentCloudSettings()
            val pendingGuestUpgradeState = PendingGuestUpgradeState(
                configuration = configuration,
                credentials = authenticatedSession.credentials,
                accountSnapshot = authenticatedSession.accountSnapshot,
                guestSession = guestSession,
                guestUpgradeMode = guestUpgradeMode,
                selection = selection,
                completion = null,
                boundCloudLink = null,
                mergeLink = PendingGuestMergeLink(
                    installationId = settings.installationId,
                    sourceWorkspaceId = requireNotNull(settings.activeWorkspaceId ?: settings.linkedWorkspaceId),
                    socialAttemptId = socialAttemptId,
                    requiresReauthentication = false
                )
            )
            withContext(Dispatchers.IO) {
                preferencesStore.stagePendingGuestUpgrade(pendingGuestUpgradeState, socialAttemptId)
            }
            requireNotNull(resumePendingGuestUpgradeIfNeeded(onGuestCompletionStarted, onGuestCompletionFinished, authenticatedSession)) {
                "Pending guest upgrade recovery did not find the saved upgrade state."
            }
        }
        guestDemoCardCapture?.let { capture ->
            queueGuestDemoCleanupReportingFailure(
                linkedWorkspaceId = linkedWorkspace.workspaceId,
                capture = capture
            )
        }
        return linkedWorkspace
    }

    suspend fun retainConnectedAccount(session: AuthenticatedCloudSession, selectedWorkspaceId: String) {
        operationCoordinator.requireExclusiveOperation(operationName = "Connected account reconciliation")
        transitionCoordinator.retainConnectedAccount(session.accountSnapshot, selectedWorkspaceId)
    }

    private data class LinkedCreation(
        val request: CloudWorkspaceLinkSelection.CreateNew,
        val configuration: CloudServiceConfiguration,
        val installationId: String,
        val userId: String,
        val sourceId: String,
        val workspace: CloudWorkspaceSummary
    )

    private var linkedCreation: LinkedCreation? = null

    suspend fun completeLinkedWorkspaceTransition(
        selection: CloudWorkspaceLinkSelection
    ): CloudWorkspaceSummary {
        return operationCoordinator.runExclusive {
            val resumedGuestUpgrade: CloudWorkspaceSummary? = resumePendingGuestUpgradeIfNeeded({}, {})
            if (resumedGuestUpgrade != null) {
                return@runExclusive resumedGuestUpgrade
            }
            val authenticatedSession: AuthenticatedCloudSession = sessionProvider.authenticatedSession()
            val settings = preferencesStore.requirePersistedCloudSettings()
            val source = requireNotNull(settings.activeWorkspaceId)
            val userId = authenticatedSession.accountSnapshot.userId
            check(settings.cloudState == CloudAccountState.LINKED && settings.linkedUserId == userId &&
                settings.linkedWorkspaceId == source && authenticatedSession.configuration == preferencesStore.currentServerConfiguration()
            ) { "Sign in to the original account before switching workspaces." }
            // Settings keeps the exact request on Retry. A fresh request may intentionally reuse the same name.
            val creation = linkedCreation?.takeIf { it.request === selection }
            if (creation != null) {
                check(creation.configuration == authenticatedSession.configuration && creation.userId == userId &&
                    creation.installationId == settings.installationId &&
                    (source == creation.sourceId || source == creation.workspace.workspaceId)
                ) { "The account or source workspace changed. Start a new workspace request." }
            }
            val selectedWorkspace = selectAndApplyWorkspace(authenticatedSession, selection, creation?.workspace) { workspace ->
                if (selection is CloudWorkspaceLinkSelection.CreateNew && creation == null) {
                    linkedCreation = LinkedCreation(selection, authenticatedSession.configuration, settings.installationId, userId, source, workspace)
                }
            }
            transitionCoordinator.syncSelectedWorkspace(
                authenticatedSession = authenticatedSession,
                selectedWorkspace = selectedWorkspace
            )
            selectedWorkspace
        }
    }

    suspend fun resetInvalidCloudCredentialRecoveryState() {
        operationCoordinator.runExclusive {
            val recoveryState: CloudCredentialRecoveryState = preferencesStore.loadCloudCredentialRecoveryState()
                ?: return@runExclusive
            require(recoveryState.reason == CloudCredentialRecoveryReason.INVALID_STORED_STATE) {
                "Invalid cloud credential recovery reset requires an invalid stored recovery state."
            }
            resetCoordinator.disconnectCloudIdentityPreservingLocalState()
            preferencesStore.clearCloudCredentialRecoveryState()
        }
    }

    suspend fun logout() {
        operationCoordinator.runExclusive {
            resetCoordinator.resetLocalStateForSignOut()
        }
    }

    private suspend fun resumePendingGuestUpgradeIfNeeded(
        onGuestCompletionStarted: () -> Unit,
        onGuestCompletionFinished: () -> Unit,
        selectedSession: AuthenticatedCloudSession? = null
    ): CloudWorkspaceSummary? {
        return resumePendingGuestUpgradeRecoveryIfNeeded(
            database = database,
            preferencesStore = preferencesStore,
            remoteService = remoteService,
            syncLocalStore = syncLocalStore,
            guestSessionStore = guestSessionStore,
            resetCoordinator = resetCoordinator,
            appVersion = appVersion,
            onGuestCompletionStarted = onGuestCompletionStarted,
            onGuestCompletionFinished = onGuestCompletionFinished,
            selectedSession = selectedSession
        )
    }

    private suspend fun captureGuestUpgradeDemoCardsReportingFailure(
        guestWorkspaceId: String
    ): GuestUpgradeDemoCardCapture? {
        return try {
            captureGuestUpgradeDemoCards(
                database = database,
                guestWorkspaceId = guestWorkspaceId,
                demoCardDraft = demoCardDraftProvider()
            )
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            onGuestUpgradeDemoCardCleanupFailed(guestWorkspaceId, error)
            null
        }
    }

    private suspend fun queueGuestDemoCleanupReportingFailure(
        linkedWorkspaceId: String,
        capture: GuestUpgradeDemoCardCapture
    ) {
        try {
            queueGuestDemoCleanupAfterMergeUpgrade(
                database = database,
                preferencesStore = preferencesStore,
                syncLocalStore = syncLocalStore,
                linkedWorkspaceId = linkedWorkspaceId,
                capture = capture
            )
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            onGuestUpgradeDemoCardCleanupFailed(linkedWorkspaceId, error)
        }
    }

    private suspend fun selectAndApplyWorkspace(
        session: AuthenticatedCloudSession,
        selection: CloudWorkspaceLinkSelection,
        retainedWorkspace: CloudWorkspaceSummary?,
        onWorkspaceSelected: suspend (CloudWorkspaceSummary) -> Unit
    ): CloudWorkspaceSummary = preferencesStore.runWithLocalOutboxWritesBlocked(
        reason = "Workspace switching is finishing. Wait before changing cards."
    ) {
        if (retainedWorkspace != null && transitionCoordinator.retainCurrentLinkedWorkspace(
                session.accountSnapshot, retainedWorkspace
            )
        ) {
            onWorkspaceSelected(retainedWorkspace)
            return@runWithLocalOutboxWritesBlocked retainedWorkspace
        }
        val destination = if (selection is CloudWorkspaceLinkSelection.CreateNew && retainedWorkspace != null) {
            requireEmptyRetainedWorkspace(session, retainedWorkspace)
        } else selection
        val expectedEmpty = transitionCoordinator.verifyStudyForkBeforeSelection(session, selection)
        val selected = selectWorkspace(session, destination)
        onWorkspaceSelected(selected)
        transitionCoordinator.applyLinkedWorkspace(session.accountSnapshot, session.credentials.idToken, selected, expectedEmpty)
        selected
    }

    private suspend fun selectWorkspace(
        session: AuthenticatedCloudSession,
        selection: CloudWorkspaceLinkSelection
    ): CloudWorkspaceSummary {
        val settings = preferencesStore.requirePersistedCloudSettings()
        check(session.configuration == preferencesStore.currentServerConfiguration() &&
            (settings.cloudState != CloudAccountState.LINKED || settings.linkedUserId == session.accountSnapshot.userId)
        ) { "The server or signed-in account changed during workspace selection." }
        val host = session.configuration.apiBaseUrl
        return resetCoordinator.withAccountDeletionHandling(host, session.accountSnapshot.userId) {
            when (selection) {
                is CloudWorkspaceLinkSelection.Existing -> {
                    require(session.accountSnapshot.workspaces.any { it.workspaceId == selection.workspaceId }) {
                        "Selected workspace is unavailable. Refresh the workspace list and try again."
                    }
                    remoteService.selectWorkspace(host, session.credentials.idToken, selection.workspaceId).also {
                        check(it.workspaceId == selection.workspaceId) { "The server selected a different workspace." }
                    }
                }
                is CloudWorkspaceLinkSelection.CreateNew ->
                    remoteService.createWorkspace(host, session.credentials.idToken, linkedCreateWorkspaceName(selection))
            }
        }
    }

    private suspend fun requireEmptyRetainedWorkspace(
        authenticatedSession: AuthenticatedCloudSession,
        workspace: CloudWorkspaceSummary
    ): CloudWorkspaceLinkSelection.Existing {
        require(authenticatedSession.accountSnapshot.workspaces.any { candidate ->
            candidate.workspaceId == workspace.workspaceId
        }) {
            "The retained sign-in completion workspace is unavailable for this account. Start sign-in again."
        }
        check(transitionCoordinator.resolveRemoteWorkspaceEmptiness(
            authenticatedSession.accountSnapshot.userId, authenticatedSession.credentials.idToken, workspace
        )) {
            "Saved workspace '${workspace.workspaceId}' is no longer empty. Start sign-in again to use a new workspace."
        }
        return CloudWorkspaceLinkSelection.Existing(workspace.workspaceId)
    }

    private suspend fun completeGuestLocalRecoveryCloudLink(
        linkContext: CloudWorkspaceLinkContext,
        recoveryState: CloudCredentialRecoveryState,
        selection: CloudWorkspaceLinkSelection,
        retainedWorkspace: CloudWorkspaceSummary?,
        onWorkspaceSelected: suspend (CloudWorkspaceSummary) -> Unit
    ): CloudWorkspaceSummary {
        require(linkContext.postAuthRoute == CloudWorkspacePostAuthRoute.GUEST_LOCAL_RECOVERY) {
            "Guest local recovery requires the guest recovery post-auth route."
        }
        requireGuestLocalRecoveryAllowsCreateNewCompletion(
            recoveryState = recoveryState,
            selection = selection
        )
        resetCoordinator.resumeMissingGuestDisconnection(recoveryState, syncLocalStore)
        val authenticatedSession: AuthenticatedCloudSession = sessionProvider.authenticatedSession(
            linkContext = linkContext
        )
        loadResumableGuestLocalRecoveryWorkspaceOrNull(
            recovery = recoveryState,
            authenticatedSession = authenticatedSession
        )?.let { resumableWorkspace ->
            require(retainedWorkspace == null || retainedWorkspace.workspaceId == resumableWorkspace.workspaceId) {
                "Guest local recovery workspace differs from the retained sign-in completion."
            }
            onWorkspaceSelected(resumableWorkspace)
            withContext(Dispatchers.IO) {
                preferencesStore.saveCredentials(authenticatedSession.credentials)
            }
            transitionCoordinator.requireTransitionInvariant(
                stage = "before resumed guest local recovery sync",
                expectedWorkspaceId = resumableWorkspace.workspaceId
            )
            transitionCoordinator.runInitialLinkedWorkspaceSync(
                authenticatedSession = authenticatedSession,
                workspaceId = resumableWorkspace.workspaceId
            )
            transitionCoordinator.requireTransitionInvariant(
                stage = "after resumed guest local recovery sync",
                expectedWorkspaceId = resumableWorkspace.workspaceId
            )
            clearGuestSessionsIfNeeded()
            finishCredentialRecovery(authenticatedSession)
            return resumableWorkspace
        }

        check(authenticatedSession.configuration == preferencesStore.currentServerConfiguration()) {
            "The server changed during guest recovery. Start sign-in again."
        }
        syncLocalStore.verifyMissingGuestReviewSource(recoveryState, retainedWorkspace?.workspaceId)
        val selectedWorkspace: CloudWorkspaceSummary = retainedWorkspace?.let { workspace ->
            selectWorkspace(authenticatedSession, requireEmptyRetainedWorkspace(authenticatedSession, workspace))
        } ?: remoteService.createWorkspace(
            apiBaseUrl = authenticatedSession.configuration.apiBaseUrl,
            bearerToken = authenticatedSession.credentials.idToken,
            name = "Personal"
        )
        onWorkspaceSelected(selectedWorkspace)
        check(transitionCoordinator.resolveRemoteWorkspaceEmptiness(
            authenticatedSession.accountSnapshot.userId, authenticatedSession.credentials.idToken, selectedWorkspace
        )) { "Guest recovery workspace '${selectedWorkspace.workspaceId}' is no longer empty. Start sign-in again." }
        transitionCoordinator.applyRecoveredGuestWorkspace(
            recovery = recoveryState,
            accountSnapshot = authenticatedSession.accountSnapshot,
            selectedWorkspace = selectedWorkspace
        )
        withContext(Dispatchers.IO) {
            preferencesStore.saveCredentials(authenticatedSession.credentials)
        }
        transitionCoordinator.requireTransitionInvariant(
            stage = "after guest local recovery prefs update",
            expectedWorkspaceId = selectedWorkspace.workspaceId
        )
        transitionCoordinator.runInitialLinkedWorkspaceSync(
            authenticatedSession = authenticatedSession,
            workspaceId = selectedWorkspace.workspaceId
        )
        transitionCoordinator.requireTransitionInvariant(
            stage = "after guest local recovery initial sync",
            expectedWorkspaceId = selectedWorkspace.workspaceId
        )
        clearGuestSessionsIfNeeded()
        finishCredentialRecovery(authenticatedSession)
        return selectedWorkspace
    }

    /**
     * Reached from `CloudCredentialRecoveryReason.LINKED_CREDENTIALS_MISSING`, which
     * `CloudGuestSessionCoordinator` raises for a `LINKED` install with no stored credentials —
     * precisely a state in which an analytics-only guest is commonly stored. So this sign-in keeps
     * that credential and requests its identity link, exactly as a plain sign-in does; only a guest
     * that owns cloud data is retired here.
     */
    private suspend fun completeLinkedCredentialRecoveryCloudLink(
        authenticatedSession: AuthenticatedCloudSession,
        selectedWorkspace: CloudWorkspaceSummary
    ): CloudWorkspaceSummary {
        val settings = preferencesStore.requirePersistedCloudSettings()
        if (settings.cloudState == CloudAccountState.LINKED &&
            settings.linkedUserId == authenticatedSession.accountSnapshot.userId &&
            settings.linkedWorkspaceId == selectedWorkspace.workspaceId &&
            preferencesStore.hasInvalidActiveWorkspaceId(settings) &&
            database.workspaceDao().loadWorkspaceById(selectedWorkspace.workspaceId) != null
        ) {
            preferencesStore.updateActiveWorkspaceId(selectedWorkspace.workspaceId)
        }
        withContext(Dispatchers.IO) {
            preferencesStore.saveCredentials(authenticatedSession.credentials)
        }
        transitionCoordinator.applyLinkedWorkspacePreservingLocalData(
            accountSnapshot = authenticatedSession.accountSnapshot,
            selectedWorkspace = selectedWorkspace
        )
        transitionCoordinator.requireTransitionInvariant(
            stage = "after linked credential recovery prefs update",
            expectedWorkspaceId = selectedWorkspace.workspaceId
        )
        transitionCoordinator.runInitialLinkedWorkspaceSync(
            authenticatedSession = authenticatedSession,
            workspaceId = selectedWorkspace.workspaceId
        )
        transitionCoordinator.requireTransitionInvariant(
            stage = "after linked credential recovery initial sync",
            expectedWorkspaceId = selectedWorkspace.workspaceId
        )
        withContext(Dispatchers.IO) { guestSessionStore.clearCloudOwnedSessions() }
        finishCredentialRecovery(authenticatedSession)
        onAnalyticsGuestIdentityLinkRequested()
        return selectedWorkspace
    }

    private suspend fun finishCredentialRecovery(authenticatedSession: AuthenticatedCloudSession) {
        val session = CloudSyncSession(
            apiBaseUrl = authenticatedSession.configuration.apiBaseUrl,
            authorizationHeader = "Bearer ${authenticatedSession.credentials.idToken}",
            accountSnapshot = authenticatedSession.accountSnapshot
        )
        preferencesStore.clearCloudCredentialRecoveryState()
        preferencesStore.firstCardAdditionAccount(session.apiBaseUrl, session.userId)?.let {
            preferencesStore.markFirstCardAdditionRefreshPending(it)
        }
        scheduleFirstCardAdditionRefresh(preferencesStore, remoteService, session)
    }

    private suspend fun loadResumableGuestLocalRecoveryWorkspaceOrNull(
        recovery: CloudCredentialRecoveryState,
        authenticatedSession: AuthenticatedCloudSession
    ): CloudWorkspaceSummary? {
        val cloudSettings = preferencesStore.requirePersistedCloudSettings()
        if (cloudSettings.cloudState != CloudAccountState.LINKED) {
            return null
        }
        val configuration = authenticatedSession.configuration
        check(recovery == preferencesStore.loadCloudCredentialRecoveryState() &&
            recovery.installationId == cloudSettings.installationId && configuration == preferencesStore.currentServerConfiguration() &&
            isSameCloudService(recovery.configurationMode, recovery.apiBaseUrl, configuration.mode, configuration.apiBaseUrl)
        ) { "Guest recovery no longer belongs to this installation or server." }
        require(cloudSettings.linkedUserId == authenticatedSession.accountSnapshot.userId) {
            "Guest local recovery retry is signed in as '${authenticatedSession.accountSnapshot.userId}', " +
                "but the preserved linked workspace belongs to '${cloudSettings.linkedUserId}'. Start sign-in again."
        }
        val workspaceId: String = requireNotNull(cloudSettings.activeWorkspaceId ?: cloudSettings.linkedWorkspaceId) {
            "Guest local recovery retry requires a preserved linked workspace."
        }
        require(cloudSettings.linkedWorkspaceId == workspaceId &&
            authenticatedSession.accountSnapshot.workspaces.any { it.workspaceId == workspaceId }
        ) {
            "Guest local recovery retry requires active workspace '$workspaceId' to match linked workspace " +
                "'${cloudSettings.linkedWorkspaceId}'."
        }
        val localWorkspace: WorkspaceEntity = requireNotNull(
            database.workspaceDao().loadWorkspaceById(workspaceId = workspaceId)
        ) {
            "Guest local recovery retry requires local workspace '$workspaceId'."
        }
        transitionCoordinator.requireTransitionInvariant(
            stage = "before guest local recovery retry",
            expectedWorkspaceId = workspaceId
        )
        return CloudWorkspaceSummary(
            workspaceId = localWorkspace.workspaceId,
            name = localWorkspace.name,
            createdAtMillis = localWorkspace.createdAtMillis,
            isSelected = true
        )
    }

    /**
     * Guest-local recovery starts without a usable guest session and resets its credential storage.
     *
     * `completeLinkedCredentialRecoveryCloudLink` uses [GuestAiSessionStore.clearCloudOwnedSessions]
     * instead: an analytics guest is normal there and still has to be claimed.
     */
    private suspend fun clearGuestSessionsIfNeeded() {
        withContext(Dispatchers.IO) { guestSessionStore.clearAllSessions() }
    }
}
