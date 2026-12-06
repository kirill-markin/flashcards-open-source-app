package com.flashcardsopensourceapp.data.local.repository.cloudsync.guest

import android.content.Context
import com.flashcardsopensourceapp.data.local.ai.store.GuestAiSessionStore
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.flashcardsopensourceapp.data.local.ai.remote.GuestCloudSessionCreator
import com.flashcardsopensourceapp.data.local.cloud.CloudCredentialStore
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestUpgradeState
import com.flashcardsopensourceapp.data.local.database.entities.SyncStateEntity
import com.flashcardsopensourceapp.data.local.model.ai.StoredGuestAiSession
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryReason
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeCompletion
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfigurationMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkSelection
import com.flashcardsopensourceapp.data.local.model.cloud.makeCustomCloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.makeOfficialCloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.CloudIdentityTestEnvironment
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.FakeCloudRemoteGateway
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.RestartedCloudGuestSessionRuntime
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createCloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createCloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createStoredCloudCredentials
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createStoredGuestAiSession
import java.io.File
import java.net.SocketTimeoutException
import java.security.KeyStore
import org.json.JSONObject
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class CloudGuestSessionCoordinatorTest {
    private lateinit var environment: CloudIdentityTestEnvironment

    @Before
    fun setUp() = runBlocking {
        environment = CloudIdentityTestEnvironment.create()
    }

    @After
    fun tearDown() {
        environment.close()
    }

    @Test
    fun reconcilePersistedCloudStateNormalizesLegacyLinkingReadyWithoutResettingWorkspace() = runBlocking {
        val localWorkspaceId = environment.requireLocalWorkspaceId()
        val coordinator = environment.createCloudGuestSessionCoordinator(
            remoteGateway = FakeCloudRemoteGateway.standard()
        )
        environment.cloudPreferencesStore.saveCredentials(
            credentials = createStoredCloudCredentials(idTokenExpiresAtMillis = Long.MAX_VALUE)
        )
        environment.cloudPreferencesStore.updateCloudSettings(
            cloudState = CloudAccountState.LINKING_READY,
            linkedUserId = "user-1",
            linkedWorkspaceId = null,
            linkedEmail = "user@example.com",
            activeWorkspaceId = localWorkspaceId
        )

        coordinator.reconcilePersistedCloudState()

        assertEquals(CloudAccountState.DISCONNECTED, environment.cloudPreferencesStore.currentCloudSettings().cloudState)
        assertEquals(localWorkspaceId, environment.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId)
        assertNull(environment.cloudPreferencesStore.currentCloudSettings().linkedUserId)
        assertNull(environment.cloudPreferencesStore.currentCloudSettings().linkedWorkspaceId)
        assertNull(environment.cloudPreferencesStore.currentCloudSettings().linkedEmail)
        assertNull(environment.cloudPreferencesStore.loadCredentials())
        assertEquals(localWorkspaceId, environment.database.workspaceDao().loadAnyWorkspace()?.workspaceId)
    }

    @Test
    fun linkedStateWithMissingCredentialsMarksRecoveryAndPreservesLocalData() = runBlocking {
        val preservationState = seedCredentialRecoveryLocalData(environment = environment)
        val coordinator = environment.createCloudGuestSessionCoordinator(
            remoteGateway = FakeCloudRemoteGateway.standard()
        )
        environment.cloudPreferencesStore.updateCloudSettings(
            cloudState = CloudAccountState.LINKED,
            linkedUserId = "user-1",
            linkedWorkspaceId = preservationState.workspaceId,
            linkedEmail = "user@example.com",
            activeWorkspaceId = preservationState.workspaceId
        )

        coordinator.reconcilePersistedCloudState()

        val recoveryState = requireNotNull(environment.cloudPreferencesStore.loadCloudCredentialRecoveryState()) {
            "Expected missing linked credentials to create recovery state."
        }
        assertEquals(CloudCredentialRecoveryReason.LINKED_CREDENTIALS_MISSING, recoveryState.reason)
        assertEquals(CloudAccountState.LINKED, recoveryState.previousCloudState)
        assertEquals(preservationState.installationId, recoveryState.installationId)
        assertEquals("user-1", recoveryState.linkedUserId)
        assertEquals(preservationState.workspaceId, recoveryState.linkedWorkspaceId)
        assertEquals(preservationState.workspaceId, recoveryState.activeWorkspaceId)
        assertEquals("user@example.com", recoveryState.linkedEmail)
        assertEquals(CloudServiceConfigurationMode.OFFICIAL, recoveryState.configurationMode)
        assertEquals("https://api.nibomo.com/v1", recoveryState.apiBaseUrl)
        assertCredentialRecoveryPreservedLocalData(
            environment = environment,
            preservationState = preservationState
        )
        assertEquals(CloudAccountState.DISCONNECTED, environment.cloudPreferencesStore.currentCloudSettings().cloudState)
        assertEquals(preservationState.installationId, environment.cloudPreferencesStore.currentCloudSettings().installationId)
        assertEquals(preservationState.workspaceId, environment.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId)
    }

    @Test
    fun linkedStateWithInvalidActiveWorkspaceAndMissingCredentialsMarksRecovery() = runBlocking {
        val preservationState = seedCredentialRecoveryLocalData(environment = environment)
        val coordinator = environment.createCloudGuestSessionCoordinator(
            remoteGateway = FakeCloudRemoteGateway.standard()
        )
        environment.cloudPreferencesStore.updateCloudSettings(
            cloudState = CloudAccountState.LINKED,
            linkedUserId = "user-1",
            linkedWorkspaceId = preservationState.workspaceId,
            linkedEmail = "user@example.com",
            activeWorkspaceId = "missing-workspace"
        )

        coordinator.reconcilePersistedCloudState()

        val recoveryState = requireNotNull(environment.cloudPreferencesStore.loadCloudCredentialRecoveryState()) {
            "Expected missing linked credentials to create recovery state after active workspace normalization."
        }
        assertEquals(CloudCredentialRecoveryReason.LINKED_CREDENTIALS_MISSING, recoveryState.reason)
        assertEquals(preservationState.workspaceId, recoveryState.linkedWorkspaceId)
        assertEquals(preservationState.workspaceId, recoveryState.activeWorkspaceId)
        assertCredentialRecoveryPreservedLocalData(
            environment = environment,
            preservationState = preservationState
        )
        assertEquals(CloudAccountState.DISCONNECTED, environment.cloudPreferencesStore.currentCloudSettings().cloudState)
        assertEquals(preservationState.workspaceId, environment.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId)
    }

    @Test
    fun guestStateWithMissingSessionMarksRecoveryAndPreservesLocalData() = runBlocking {
        val preservationState = seedCredentialRecoveryLocalData(environment = environment)
        val coordinator = environment.createCloudGuestSessionCoordinator(
            remoteGateway = FakeCloudRemoteGateway.standard()
        )
        environment.cloudPreferencesStore.updateCloudSettings(
            cloudState = CloudAccountState.GUEST,
            linkedUserId = "guest-user",
            linkedWorkspaceId = preservationState.workspaceId,
            linkedEmail = null,
            activeWorkspaceId = preservationState.workspaceId
        )

        coordinator.reconcilePersistedCloudState()

        val recoveryState = requireNotNull(environment.cloudPreferencesStore.loadCloudCredentialRecoveryState()) {
            "Expected missing guest session to create recovery state."
        }
        assertEquals(CloudCredentialRecoveryReason.GUEST_SESSION_MISSING, recoveryState.reason)
        assertEquals(CloudAccountState.GUEST, recoveryState.previousCloudState)
        assertEquals(preservationState.installationId, recoveryState.installationId)
        assertEquals("guest-user", recoveryState.linkedUserId)
        assertEquals(preservationState.workspaceId, recoveryState.linkedWorkspaceId)
        assertEquals(preservationState.workspaceId, recoveryState.activeWorkspaceId)
        assertNull(recoveryState.linkedEmail)
        assertCredentialRecoveryPreservedLocalData(
            environment = environment,
            preservationState = preservationState
        )
        assertEquals(CloudAccountState.DISCONNECTED, environment.cloudPreferencesStore.currentCloudSettings().cloudState)
        assertEquals(preservationState.installationId, environment.cloudPreferencesStore.currentCloudSettings().installationId)
        assertEquals(preservationState.workspaceId, environment.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId)
    }

    @Test
    fun guestStateWithInvalidActiveWorkspaceAndMissingSessionMarksRecovery() = runBlocking {
        val preservationState = seedCredentialRecoveryLocalData(environment = environment)
        val coordinator = environment.createCloudGuestSessionCoordinator(
            remoteGateway = FakeCloudRemoteGateway.standard()
        )
        environment.cloudPreferencesStore.updateCloudSettings(
            cloudState = CloudAccountState.GUEST,
            linkedUserId = "guest-user",
            linkedWorkspaceId = preservationState.workspaceId,
            linkedEmail = null,
            activeWorkspaceId = "missing-workspace"
        )

        coordinator.reconcilePersistedCloudState()

        val recoveryState = requireNotNull(environment.cloudPreferencesStore.loadCloudCredentialRecoveryState()) {
            "Expected missing guest session to create recovery state after active workspace normalization."
        }
        assertEquals(CloudCredentialRecoveryReason.GUEST_SESSION_MISSING, recoveryState.reason)
        assertEquals(preservationState.workspaceId, recoveryState.linkedWorkspaceId)
        assertEquals(preservationState.workspaceId, recoveryState.activeWorkspaceId)
        assertCredentialRecoveryPreservedLocalData(
            environment = environment,
            preservationState = preservationState
        )
        assertEquals(CloudAccountState.DISCONNECTED, environment.cloudPreferencesStore.currentCloudSettings().cloudState)
        assertEquals(preservationState.workspaceId, environment.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId)
    }

    @Test
    fun activeRecoveryBlocksGuestSessionAutoCreation() = runBlocking {
        val localWorkspaceId = environment.requireLocalWorkspaceId()
        val recoveryState = CloudCredentialRecoveryState(
            reason = CloudCredentialRecoveryReason.GUEST_SESSION_MISSING,
            previousCloudState = CloudAccountState.GUEST,
            installationId = environment.cloudPreferencesStore.currentCloudSettings().installationId,
            linkedUserId = "guest-user",
            linkedWorkspaceId = localWorkspaceId,
            activeWorkspaceId = localWorkspaceId,
            linkedEmail = null,
            configurationMode = CloudServiceConfigurationMode.OFFICIAL,
            apiBaseUrl = "https://api.flashcards-open-source-app.com/v1",
            detectedAtMillis = 500L
        )
        val guestSessionCreator = RecordingGuestSessionCreator(
            session = createStoredGuestAiSession(
                workspaceId = "new-guest-workspace",
                configurationMode = CloudServiceConfigurationMode.OFFICIAL,
                apiBaseUrl = "https://api.flashcards-open-source-app.com/v1",
                guestToken = "new-guest-token",
                userId = "new-guest-user"
            )
        )
        val coordinator = environment.createCloudGuestSessionCoordinatorWithGuestSessionCreator(
            remoteGateway = FakeCloudRemoteGateway.standard(),
            guestSessionCreator = guestSessionCreator
        )
        environment.cloudPreferencesStore.saveCloudCredentialRecoveryState(recoveryState = recoveryState)

        try {
            coordinator.ensureGuestCloudSession(workspaceId = localWorkspaceId)
            throw AssertionError("Expected active recovery to block guest session creation.")
        } catch (error: CloudCredentialRecoveryRequiredException) {
            assertEquals(recoveryState, error.recoveryState)
        }

        assertEquals(0, guestSessionCreator.createGuestSessionCalls)
        assertNull(
            environment.guestAiSessionStore.loadAnySession(
                configuration = makeOfficialCloudServiceConfiguration()
            )
        )
    }

    @Test
    fun credentialRecoveryStatePersistsAcrossStoreRestart() = runBlocking {
        val localWorkspaceId = environment.requireLocalWorkspaceId()
        val recoveryState = CloudCredentialRecoveryState(
            reason = CloudCredentialRecoveryReason.LINKED_CREDENTIALS_MISSING,
            previousCloudState = CloudAccountState.LINKED,
            installationId = environment.cloudPreferencesStore.currentCloudSettings().installationId,
            linkedUserId = "user-1",
            linkedWorkspaceId = localWorkspaceId,
            activeWorkspaceId = localWorkspaceId,
            linkedEmail = "user@example.com",
            configurationMode = CloudServiceConfigurationMode.OFFICIAL,
            apiBaseUrl = "https://api.flashcards-open-source-app.com/v1",
            detectedAtMillis = 500L
        )
        environment.cloudPreferencesStore.saveCloudCredentialRecoveryState(recoveryState = recoveryState)

        val restartedRuntime = environment.createRestartedCloudGuestSessionRuntime(
            remoteGateway = FakeCloudRemoteGateway.standard()
        )

        assertEquals(recoveryState, restartedRuntime.cloudPreferencesStore.loadCloudCredentialRecoveryState())
    }

    @Test
    fun startupReconciliationFailsTransientGuestBootstrapFailureBeforeUnsafeGuestWorkspaceMigration() = runBlocking {
        val localWorkspaceId: String = environment.requireLocalWorkspaceId()
        val guestSession: StoredGuestAiSession = createStoredGuestAiSession(
            workspaceId = "remote-guest-workspace",
            configurationMode = CloudServiceConfigurationMode.OFFICIAL,
            apiBaseUrl = "https://api.flashcards-open-source-app.com/v1",
            guestToken = "guest-token",
            userId = "guest-user"
        )
        environment.cloudPreferencesStore.updateCloudSettings(
            cloudState = CloudAccountState.GUEST,
            linkedUserId = guestSession.userId,
            linkedWorkspaceId = guestSession.workspaceId,
            linkedEmail = null,
            activeWorkspaceId = guestSession.workspaceId
        )
        environment.guestAiSessionStore.saveSession(
            localWorkspaceId = guestSession.workspaceId,
            session = guestSession
        )
        val restartedRuntime: RestartedCloudGuestSessionRuntime =
            environment.createRestartedCloudGuestSessionRuntime(
                remoteGateway = FakeCloudRemoteGateway.forBootstrapPullError(
                    bootstrapPullError = SocketTimeoutException("startup bootstrap timed out")
                )
            )

        try {
            restartedRuntime.cloudGuestSessionCoordinator.reconcilePersistedCloudStateForStartup()
            throw AssertionError("Expected transient guest bootstrap failure to fail startup before unsafe migration.")
        } catch (error: IllegalStateException) {
            assertTrue(
                error.message?.contains("Startup cloud reconciliation could not finish") == true
            )
            assertTrue(
                error.message?.contains("startup bootstrap timed out") == true
            )
        }

        val syncState: SyncStateEntity = requireNotNull(
            environment.database.syncStateDao().loadSyncState(localWorkspaceId)
        )
        assertEquals(CloudAccountState.GUEST, restartedRuntime.cloudPreferencesStore.currentCloudSettings().cloudState)
        assertEquals(localWorkspaceId, restartedRuntime.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId)
        assertEquals(
            guestSession.workspaceId,
            restartedRuntime.cloudPreferencesStore.currentCloudSettings().linkedWorkspaceId
        )
        assertEquals(localWorkspaceId, environment.database.workspaceDao().loadAnyWorkspace()?.workspaceId)
        assertNotNull(
            restartedRuntime.guestAiSessionStore.loadAnySession(
                configuration = makeOfficialCloudServiceConfiguration()
            )
        )
        assertTrue(
            syncState.lastSyncError?.contains("Startup cloud reconciliation could not finish") == true
        )
        assertTrue(
            syncState.lastSyncError?.contains("startup bootstrap timed out") == true
        )
    }

    @Test
    fun corruptCredentialRecoveryStateDoesNotPreventStoreRestartAndLoadsInvalidRecovery() = runBlocking {
        val localWorkspaceId = environment.requireLocalWorkspaceId()
        val metadataPreferences = environment.context.getSharedPreferences(
            "flashcards-cloud-metadata",
            Context.MODE_PRIVATE
        )
        assertTrue(
            metadataPreferences.edit()
                .putString("cloud-credential-recovery-state", "{")
                .commit()
        )

        val restartedRuntime = environment.createRestartedCloudGuestSessionRuntime(
            remoteGateway = FakeCloudRemoteGateway.standard()
        )

        val loadedRecoveryState = requireNotNull(restartedRuntime.cloudPreferencesStore.loadCloudCredentialRecoveryState())
        val observedRecoveryState = requireNotNull(
            restartedRuntime.cloudPreferencesStore.observeCloudCredentialRecoveryState().first()
        )
        restartedRuntime.cloudPreferencesStore.saveCredentials(
            credentials = createStoredCloudCredentials(idTokenExpiresAtMillis = Long.MAX_VALUE)
        )
        restartedRuntime.cloudPreferencesStore.updateCloudSettings(
            cloudState = CloudAccountState.LINKED,
            linkedUserId = "user-1",
            linkedWorkspaceId = localWorkspaceId,
            linkedEmail = "user@example.com",
            activeWorkspaceId = localWorkspaceId
        )

        restartedRuntime.cloudGuestSessionCoordinator.reconcilePersistedCloudState()

        assertEquals(CloudCredentialRecoveryReason.INVALID_STORED_STATE, loadedRecoveryState.reason)
        assertEquals(CloudCredentialRecoveryReason.INVALID_STORED_STATE, observedRecoveryState.reason)
        assertEquals(
            CloudCredentialRecoveryReason.INVALID_STORED_STATE,
            restartedRuntime.cloudPreferencesStore.loadCloudCredentialRecoveryState()?.reason
        )
        assertEquals("{", metadataPreferences.getString("cloud-credential-recovery-state", null))
    }

    @Test
    fun startupReconciliationResumesPendingGuestUpgradeAfterBackendCompleteBeforeLocalSwitch() = runBlocking {
        val localWorkspaceId = environment.requireLocalWorkspaceId()
        val linkedWorkspace = createCloudWorkspaceSummary(
            workspaceId = "workspace-linked",
            name = "Linked Workspace",
            createdAtMillis = 200L,
            isSelected = true
        )
        val accountSnapshot = createCloudAccountSnapshot(
            userId = "user-1",
            email = "user@example.com",
            workspaces = listOf(linkedWorkspace)
        )
        val credentials = createStoredCloudCredentials(idTokenExpiresAtMillis = Long.MAX_VALUE)
        val guestSession = createStoredGuestAiSession(
            workspaceId = localWorkspaceId,
            configurationMode = CloudServiceConfigurationMode.OFFICIAL,
            apiBaseUrl = "https://api.flashcards-open-source-app.com/v1",
            guestToken = "guest-token",
            userId = "guest-user"
        )
        environment.cloudPreferencesStore.updateCloudSettings(
            cloudState = CloudAccountState.GUEST,
            linkedUserId = guestSession.userId,
            linkedWorkspaceId = localWorkspaceId,
            linkedEmail = null,
            activeWorkspaceId = localWorkspaceId
        )
        environment.guestAiSessionStore.saveSession(
            localWorkspaceId = localWorkspaceId,
            session = guestSession
        )
        environment.cloudPreferencesStore.savePendingGuestUpgrade(
            pendingGuestUpgradeState = PendingGuestUpgradeState(
                configuration = makeOfficialCloudServiceConfiguration(),
                credentials = credentials,
                accountSnapshot = accountSnapshot,
                guestSession = guestSession,
                guestUpgradeMode = CloudGuestUpgradeMode.MERGE_REQUIRED,
                selection = CloudWorkspaceLinkSelection.Existing(workspaceId = linkedWorkspace.workspaceId),
                completion = CloudGuestUpgradeCompletion(
                    workspace = linkedWorkspace,
                    reconciliation = null
                ),
                boundCloudLink = null
            )
        )
        environment.cloudPreferencesStore.saveCloudCredentialRecoveryState(
            recoveryState = CloudCredentialRecoveryState(
                reason = CloudCredentialRecoveryReason.LINKED_CREDENTIALS_MISSING,
                previousCloudState = CloudAccountState.GUEST,
                installationId = environment.cloudPreferencesStore.currentCloudSettings().installationId,
                linkedUserId = guestSession.userId,
                linkedWorkspaceId = localWorkspaceId,
                activeWorkspaceId = localWorkspaceId,
                linkedEmail = null,
                configurationMode = CloudServiceConfigurationMode.OFFICIAL,
                apiBaseUrl = "https://api.flashcards-open-source-app.com/v1",
                detectedAtMillis = 500L
            )
        )
        assertEquals(CloudAccountState.GUEST, environment.cloudPreferencesStore.currentCloudSettings().cloudState)
        assertEquals(localWorkspaceId, environment.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId)
        assertNotNull(environment.database.workspaceDao().loadWorkspaceById(localWorkspaceId))
        assertNull(environment.database.workspaceDao().loadWorkspaceById(linkedWorkspace.workspaceId))
        assertNull(environment.cloudPreferencesStore.loadCredentials())
        assertNotNull(environment.cloudPreferencesStore.loadPendingGuestUpgrade())
        assertNotNull(environment.cloudPreferencesStore.loadCloudCredentialRecoveryState())

        val restartedRuntime = environment.createRestartedCloudGuestSessionRuntime(
            remoteGateway = FakeCloudRemoteGateway.forGuestUpgrade(
                guestUpgradeMode = CloudGuestUpgradeMode.MERGE_REQUIRED,
                accountSnapshot = accountSnapshot,
                bootstrapRemoteIsEmpty = false,
                guestUpgradeReconciliation = null
            )
        )

        restartedRuntime.cloudGuestSessionCoordinator.reconcilePersistedCloudStateForStartup()

        assertEquals(
            CloudAccountState.LINKED,
            restartedRuntime.cloudPreferencesStore.currentCloudSettings().cloudState
        )
        assertEquals(
            linkedWorkspace.workspaceId,
            restartedRuntime.cloudPreferencesStore.currentCloudSettings().linkedWorkspaceId
        )
        assertEquals(
            linkedWorkspace.workspaceId,
            restartedRuntime.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId
        )
        assertEquals(linkedWorkspace.workspaceId, environment.database.workspaceDao().loadAnyWorkspace()?.workspaceId)
        assertNotNull(restartedRuntime.cloudPreferencesStore.loadCredentials())
        assertNull(restartedRuntime.cloudPreferencesStore.loadPendingGuestUpgrade())
        assertNull(restartedRuntime.cloudPreferencesStore.loadCloudCredentialRecoveryState())
        assertNull(
            restartedRuntime.guestAiSessionStore.loadAnySession(
                configuration = makeOfficialCloudServiceConfiguration()
            )
        )
    }

    @Test
    fun startupResumesGuestUpgradeAfterShellReplacementBeforeCloudSettingsUpdate() = runBlocking {
        val guestWorkspaceId = environment.requireLocalWorkspaceId()
        val linkedWorkspace = createCloudWorkspaceSummary(
            workspaceId = "workspace-linked",
            name = "Linked Workspace",
            createdAtMillis = 200L,
            isSelected = true
        )
        val accountSnapshot = createCloudAccountSnapshot(
            userId = "user-1",
            email = "user@example.com",
            workspaces = listOf(linkedWorkspace)
        )
        val credentials = createStoredCloudCredentials(idTokenExpiresAtMillis = Long.MAX_VALUE)
        val guestSession = createStoredGuestAiSession(
            workspaceId = guestWorkspaceId,
            configurationMode = CloudServiceConfigurationMode.OFFICIAL,
            apiBaseUrl = "https://api.flashcards-open-source-app.com/v1",
            guestToken = "guest-token",
            userId = "guest-user"
        )
        environment.cloudPreferencesStore.updateCloudSettings(
            cloudState = CloudAccountState.GUEST,
            linkedUserId = guestSession.userId,
            linkedWorkspaceId = guestWorkspaceId,
            linkedEmail = null,
            activeWorkspaceId = guestWorkspaceId
        )
        environment.guestAiSessionStore.saveSession(
            localWorkspaceId = guestWorkspaceId,
            session = guestSession
        )
        environment.cloudPreferencesStore.savePendingGuestUpgrade(
            pendingGuestUpgradeState = PendingGuestUpgradeState(
                configuration = makeOfficialCloudServiceConfiguration(),
                credentials = credentials,
                accountSnapshot = accountSnapshot,
                guestSession = guestSession,
                guestUpgradeMode = CloudGuestUpgradeMode.MERGE_REQUIRED,
                selection = CloudWorkspaceLinkSelection.Existing(workspaceId = linkedWorkspace.workspaceId),
                completion = CloudGuestUpgradeCompletion(
                    workspace = linkedWorkspace,
                    reconciliation = null
                ),
                boundCloudLink = null
            )
        )
        val switchedWorkspace = environment.createSyncLocalStore().migrateLocalShellToLinkedWorkspace(
            workspace = linkedWorkspace,
            remoteWorkspaceIsEmpty = false
        )
        val remoteGateway = FakeCloudRemoteGateway.forGuestUpgrade(
            guestUpgradeMode = CloudGuestUpgradeMode.MERGE_REQUIRED,
            accountSnapshot = accountSnapshot,
            bootstrapRemoteIsEmpty = false,
            guestUpgradeReconciliation = null
        )

        assertEquals(linkedWorkspace.workspaceId, switchedWorkspace.workspaceId)
        assertEquals(CloudAccountState.GUEST, environment.cloudPreferencesStore.currentCloudSettings().cloudState)
        assertEquals(guestWorkspaceId, environment.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId)
        assertNull(environment.database.workspaceDao().loadWorkspaceById(guestWorkspaceId))
        assertNotNull(environment.database.workspaceDao().loadWorkspaceById(linkedWorkspace.workspaceId))
        assertNull(environment.cloudPreferencesStore.loadCredentials())
        assertNotNull(environment.cloudPreferencesStore.loadPendingGuestUpgrade())

        val restartedRuntime = environment.createRestartedCloudGuestSessionRuntime(
            remoteGateway = remoteGateway
        )

        restartedRuntime.cloudGuestSessionCoordinator.reconcilePersistedCloudStateForStartup()

        assertEquals(0, remoteGateway.completeGuestUpgradeCalls)
        assertEquals(listOf(linkedWorkspace.workspaceId), remoteGateway.bootstrapPullWorkspaceIds)
        assertEquals(true, remoteGateway.bootstrapPullBodies.single().getBoolean("includeMediaAssets"))
        assertEquals(
            CloudAccountState.LINKED,
            restartedRuntime.cloudPreferencesStore.currentCloudSettings().cloudState
        )
        assertEquals(
            linkedWorkspace.workspaceId,
            restartedRuntime.cloudPreferencesStore.currentCloudSettings().linkedWorkspaceId
        )
        assertEquals(
            linkedWorkspace.workspaceId,
            restartedRuntime.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId
        )
        assertEquals(linkedWorkspace.workspaceId, environment.database.workspaceDao().loadAnyWorkspace()?.workspaceId)
        assertNotNull(restartedRuntime.cloudPreferencesStore.loadCredentials())
        assertNull(restartedRuntime.cloudPreferencesStore.loadPendingGuestUpgrade())
        assertNull(
            restartedRuntime.guestAiSessionStore.loadAnySession(
                configuration = makeOfficialCloudServiceConfiguration()
            )
        )
    }

    @Test
    fun startupReconciliationFailsPendingGuestUpgradeHydrationTransientFailure() = runBlocking {
        val localWorkspaceId: String = environment.requireLocalWorkspaceId()
        val linkedWorkspace = createCloudWorkspaceSummary(
            workspaceId = "workspace-linked",
            name = "Linked Workspace",
            createdAtMillis = 200L,
            isSelected = true
        )
        val accountSnapshot = createCloudAccountSnapshot(
            userId = "user-1",
            email = "user@example.com",
            workspaces = listOf(linkedWorkspace)
        )
        val credentials = createStoredCloudCredentials(idTokenExpiresAtMillis = Long.MAX_VALUE)
        val guestSession: StoredGuestAiSession = createStoredGuestAiSession(
            workspaceId = localWorkspaceId,
            configurationMode = CloudServiceConfigurationMode.OFFICIAL,
            apiBaseUrl = "https://api.flashcards-open-source-app.com/v1",
            guestToken = "guest-token",
            userId = "guest-user"
        )
        environment.cloudPreferencesStore.updateCloudSettings(
            cloudState = CloudAccountState.GUEST,
            linkedUserId = guestSession.userId,
            linkedWorkspaceId = localWorkspaceId,
            linkedEmail = null,
            activeWorkspaceId = localWorkspaceId
        )
        environment.guestAiSessionStore.saveSession(
            localWorkspaceId = localWorkspaceId,
            session = guestSession
        )
        environment.cloudPreferencesStore.savePendingGuestUpgrade(
            pendingGuestUpgradeState = PendingGuestUpgradeState(
                configuration = makeOfficialCloudServiceConfiguration(),
                credentials = credentials,
                accountSnapshot = accountSnapshot,
                guestSession = guestSession,
                guestUpgradeMode = CloudGuestUpgradeMode.MERGE_REQUIRED,
                selection = CloudWorkspaceLinkSelection.Existing(workspaceId = linkedWorkspace.workspaceId),
                completion = CloudGuestUpgradeCompletion(
                    workspace = linkedWorkspace,
                    reconciliation = null
                ),
                boundCloudLink = null
            )
        )
        environment.cloudPreferencesStore.saveCloudCredentialRecoveryState(
            recoveryState = CloudCredentialRecoveryState(
                reason = CloudCredentialRecoveryReason.LINKED_CREDENTIALS_MISSING,
                previousCloudState = CloudAccountState.GUEST,
                installationId = environment.cloudPreferencesStore.currentCloudSettings().installationId,
                linkedUserId = guestSession.userId,
                linkedWorkspaceId = localWorkspaceId,
                activeWorkspaceId = localWorkspaceId,
                linkedEmail = null,
                configurationMode = CloudServiceConfigurationMode.OFFICIAL,
                apiBaseUrl = "https://api.flashcards-open-source-app.com/v1",
                detectedAtMillis = 500L
            )
        )
        val restartedRuntime: RestartedCloudGuestSessionRuntime =
            environment.createRestartedCloudGuestSessionRuntime(
                remoteGateway = FakeCloudRemoteGateway.forBootstrapPullError(
                    bootstrapPullError = SocketTimeoutException("pending guest upgrade hydration timed out")
                )
            )

        try {
            restartedRuntime.cloudGuestSessionCoordinator.reconcilePersistedCloudStateForStartup()
            throw AssertionError("Expected pending guest upgrade hydration failure to fail startup explicitly.")
        } catch (error: IllegalStateException) {
            assertTrue(
                error.message?.contains("Guest upgrade completed on the server") == true
            )
            assertTrue(
                error.message?.contains("pending guest upgrade hydration timed out") == true
            )
        }

        assertEquals(CloudAccountState.LINKED, restartedRuntime.cloudPreferencesStore.currentCloudSettings().cloudState)
        assertEquals(
            linkedWorkspace.workspaceId,
            restartedRuntime.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId
        )
        assertNotNull(restartedRuntime.cloudPreferencesStore.loadPendingGuestUpgrade())
        assertNotNull(restartedRuntime.cloudPreferencesStore.loadCredentials())
    }

    @Test
    fun startupReconciliationFailsExplicitlyWhenPendingGuestUpgradeStateIsCorrupt() = runBlocking {
        CloudCredentialStore(context = environment.context).update { secrets ->
            secrets.copy(pendingGuestUpgrade = "{")
        }
        val coordinator = environment.createCloudGuestSessionCoordinator(
            remoteGateway = FakeCloudRemoteGateway.standard()
        )

        try {
            coordinator.reconcilePersistedCloudStateForStartup()
            throw AssertionError("Expected corrupt pending guest upgrade state to fail explicitly.")
        } catch (error: IllegalStateException) {
            assertTrue(
                error.message?.contains("Pending guest upgrade recovery state is corrupt and cannot be resumed.") == true
            )
        }
    }

    @Test
    fun legacyGuestSessionsAndCreationKeyMigrateTogetherWithoutChangingLocalIdentity() = runBlocking {
        val preservationState = seedCredentialRecoveryLocalData(environment = environment)
        val legacyPreferences = environment.context.getSharedPreferences(
            "flashcards-ai-chat-guest-session", Context.MODE_PRIVATE
        )
        val cloudSession = createStoredGuestAiSession(
            workspaceId = "cloud-workspace",
            configurationMode = CloudServiceConfigurationMode.OFFICIAL,
            apiBaseUrl = "https://api.nibomo.com/v1",
            guestToken = "legacy-cloud-secret",
            userId = "legacy-cloud-user"
        )
        val analyticsSession = cloudSession.copy(
            workspaceId = "analytics-workspace",
            guestToken = "legacy-analytics-secret",
            userId = "legacy-analytics-user",
            isAnalyticsOnly = true
        )
        assertTrue(
            legacyPreferences.edit()
                .putString("guest-ai-session", legacyGuestSessionJson(session = cloudSession))
                .putString("guest-ai-session::analytics-workspace", legacyGuestSessionJson(session = analyticsSession))
                .putString("guest-ai-session::malformed", "{")
                .putString("guest-session-creation-idempotency-key", "legacy-pending-creation-secret")
                .commit()
        )

        val restartedStore = GuestAiSessionStore(context = environment.context)
        val configuration = makeOfficialCloudServiceConfiguration()
        assertEquals(analyticsSession, restartedStore.loadAnySession(configuration = configuration))
        assertEquals(cloudSession, restartedStore.loadSession(localWorkspaceId = null, configuration = configuration))
        assertEquals("legacy-pending-creation-secret", restartedStore.loadPendingCreationIdempotencyKey())
        assertTrue(legacyPreferences.all.isEmpty())
        val payload = File(environment.context.filesDir, "flashcards-ai-chat-guest-session-encrypted.bin")
            .readBytes().toString(Charsets.ISO_8859_1)
        listOf(cloudSession.guestToken, analyticsSession.guestToken, "legacy-pending-creation-secret")
            .forEach { secret -> assertTrue(payload.contains(secret).not()) }

        restartedStore.clearCloudOwnedSessions()
        val afterCleanup = GuestAiSessionStore(context = environment.context)
        assertNull(afterCleanup.loadSession(localWorkspaceId = null, configuration = configuration))
        assertEquals(analyticsSession, afterCleanup.loadAnySession(configuration = configuration))
        assertEquals("legacy-pending-creation-secret", afterCleanup.loadPendingCreationIdempotencyKey())
        afterCleanup.clearStoredSessions()
        assertNull(afterCleanup.loadAnySession(configuration = configuration))
        assertEquals("legacy-pending-creation-secret", afterCleanup.loadPendingCreationIdempotencyKey())
        afterCleanup.clearAllSessions()
        assertNull(GuestAiSessionStore(context = environment.context).loadPendingCreationIdempotencyKey())
        assertCredentialRecoveryPreservedLocalData(environment = environment, preservationState = preservationState)
    }

    @Test
    fun guestMigrationReadFailureRetainsLegacyCredentialsAndLocalData() = runBlocking {
        val preservationState = seedCredentialRecoveryLocalData(environment = environment)
        val legacyPreferences = environment.context.getSharedPreferences(
            "flashcards-ai-chat-guest-session", Context.MODE_PRIVATE
        )
        assertTrue(legacyPreferences.edit().putString("guest-session-creation-idempotency-key", "pending-key").commit())
        val file = File(environment.context.filesDir, "flashcards-ai-chat-guest-session-encrypted.bin")
        assertTrue(file.mkdir())
        try {
            try {
                environment.guestAiSessionStore.loadPendingCreationIdempotencyKey()
                throw AssertionError("Expected unreadable protected guest storage to fail.")
            } catch (error: IllegalStateException) {
                assertTrue(error.message?.contains("Stored data was retained") == true)
            }
            assertEquals("pending-key", legacyPreferences.getString("guest-session-creation-idempotency-key", null))
            assertCredentialRecoveryPreservedLocalData(environment = environment, preservationState = preservationState)
        } finally {
            assertTrue(file.delete())
        }
    }

    @Test
    fun tamperedGuestCiphertextFailsWithoutLegacyFallbackAndExplicitClearPreservesLocalData() = runBlocking {
        val preservationState = seedCredentialRecoveryLocalData(environment = environment)
        environment.guestAiSessionStore.savePendingCreationIdempotencyKey(idempotencyKey = "protected-key")
        val file = File(environment.context.filesDir, "flashcards-ai-chat-guest-session-encrypted.bin")
        val tampered = file.readBytes()
        tampered[tampered.lastIndex] = (tampered.last().toInt() xor 1).toByte()
        file.writeBytes(tampered)
        val legacyPreferences = environment.context.getSharedPreferences(
            "flashcards-ai-chat-guest-session", Context.MODE_PRIVATE
        )
        assertTrue(legacyPreferences.edit().putString("guest-session-creation-idempotency-key", "stale-key").commit())

        try {
            environment.createCloudGuestSessionCoordinator(remoteGateway = FakeCloudRemoteGateway.standard())
                .reconcilePersistedCloudState()
            throw AssertionError("Expected authenticated guest storage to reject tampered data.")
        } catch (error: IllegalStateException) {
            assertTrue(error.message?.contains("could not be decrypted") == true)
        }
        assertTrue(file.readBytes().contentEquals(tampered))
        assertEquals("stale-key", legacyPreferences.getString("guest-session-creation-idempotency-key", null))
        assertCredentialRecoveryPreservedLocalData(environment = environment, preservationState = preservationState)

        environment.guestAiSessionStore.clearAllSessions()
        assertNull(GuestAiSessionStore(context = environment.context).loadPendingCreationIdempotencyKey())
        assertTrue(legacyPreferences.all.isEmpty())
        assertCredentialRecoveryPreservedLocalData(environment = environment, preservationState = preservationState)
    }

    @Test
    fun missingGuestKeystoreKeyFailsUntilExplicitClearWithoutDeletingLocalData() = runBlocking {
        val preservationState = seedCredentialRecoveryLocalData(environment = environment)
        environment.guestAiSessionStore.savePendingCreationIdempotencyKey(idempotencyKey = "protected-key")
        val file = File(environment.context.filesDir, "flashcards-ai-chat-guest-session-encrypted.bin")
        val payload = file.readBytes()
        KeyStore.getInstance("AndroidKeyStore").apply {
            load(null)
            deleteEntry("flashcards-ai-chat-guest-session-aes-gcm-v1")
        }

        try {
            GuestAiSessionStore(context = environment.context).loadPendingCreationIdempotencyKey()
            throw AssertionError("Expected a missing guest Keystore key to fail.")
        } catch (error: IllegalStateException) {
            assertTrue(error.message?.contains("key for stored guest sessions is missing") == true)
        }
        assertTrue(file.readBytes().contentEquals(payload))
        assertCredentialRecoveryPreservedLocalData(environment = environment, preservationState = preservationState)
        environment.guestAiSessionStore.clearAllSessions()
        assertNull(GuestAiSessionStore(context = environment.context).loadPendingCreationIdempotencyKey())
        assertCredentialRecoveryPreservedLocalData(environment = environment, preservationState = preservationState)
    }

    @Test
    fun analyticsMintCapturesConfigurationAfterExclusiveIdentityBoundary() = runBlocking {
        val boundaryEntered = CompletableDeferred<Unit>()
        val releaseBoundary = CompletableDeferred<Unit>()
        val customConfiguration = makeCustomCloudServiceConfiguration(customOrigin = "https://guest.example.com")
        val customSession = createStoredGuestAiSession(
            workspaceId = "custom-workspace",
            configurationMode = customConfiguration.mode,
            apiBaseUrl = customConfiguration.apiBaseUrl,
            guestToken = "custom-guest-token",
            userId = "custom-guest-user"
        )
        val presentedApiBaseUrl = CompletableDeferred<String>()
        val creator = object : GuestCloudSessionCreator {
            override suspend fun createGuestSession(
                apiBaseUrl: String,
                configurationMode: CloudServiceConfigurationMode,
                idempotencyKey: String
            ): StoredGuestAiSession {
                presentedApiBaseUrl.complete(apiBaseUrl)
                return customSession
            }
        }
        val minter = AnalyticsGuestSessionMinter(
            preferencesStore = environment.cloudPreferencesStore,
            creationCoordinator = GuestCloudSessionCreationCoordinator(
                guestSessionStore = environment.guestAiSessionStore,
                guestSessionCreator = creator
            ),
            operationCoordinator = environment.operationCoordinator
        )
        val boundary = launch {
            environment.operationCoordinator.runExclusive {
                boundaryEntered.complete(Unit)
                releaseBoundary.await()
                environment.cloudPreferencesStore.applyCustomServer(configuration = customConfiguration)
                environment.guestAiSessionStore.clearAllSessions()
            }
        }
        boundaryEntered.await()
        val mint = async(start = CoroutineStart.UNDISPATCHED) { minter.mintAnalyticsGuestSession() }
        try {
            assertTrue(presentedApiBaseUrl.isCompleted.not())
        } finally {
            releaseBoundary.complete(Unit)
        }
        boundary.join()
        assertEquals(customSession.copy(isAnalyticsOnly = true), mint.await())
        assertEquals(customConfiguration.apiBaseUrl, presentedApiBaseUrl.await())
        assertEquals(
            customSession.copy(isAnalyticsOnly = true),
            GuestAiSessionStore(context = environment.context).loadAnySession(configuration = customConfiguration)
        )
    }

    @Test
    fun guestSessionStoreClearsWorkspaceScopedSessionWhenStoredWorkspaceIdDoesNotMatchKey() {
        environment.guestAiSessionStore.saveSession(
            localWorkspaceId = "local-workspace",
            session = createStoredGuestAiSession(
                workspaceId = "remote-workspace",
                configurationMode = CloudServiceConfigurationMode.OFFICIAL,
                apiBaseUrl = "https://api.flashcards-open-source-app.com/v1",
                guestToken = "guest-token",
                userId = "guest-user"
            )
        )

        assertNull(
            environment.guestAiSessionStore.loadSession(
                localWorkspaceId = "local-workspace",
                configuration = makeOfficialCloudServiceConfiguration()
            )
        )
        assertNull(
            environment.guestAiSessionStore.loadAnySession(
                configuration = makeOfficialCloudServiceConfiguration()
            )
        )
    }

    @Test
    fun guestSessionStoreRebindsGuestSessionToRemoteWorkspaceKeyOnly() {
        val session = createStoredGuestAiSession(
            workspaceId = "remote-workspace",
            configurationMode = CloudServiceConfigurationMode.OFFICIAL,
            apiBaseUrl = "https://api.flashcards-open-source-app.com/v1",
            guestToken = "guest-token",
            userId = "guest-user"
        )
        environment.guestAiSessionStore.saveSession(
            localWorkspaceId = "local-workspace",
            session = session
        )

        environment.guestAiSessionStore.saveSession(
            localWorkspaceId = session.workspaceId,
            session = session
        )

        assertNull(
            environment.guestAiSessionStore.loadSession(
                localWorkspaceId = "local-workspace",
                configuration = makeOfficialCloudServiceConfiguration()
            )
        )
        assertEquals(
            session.workspaceId,
            environment.guestAiSessionStore.loadSession(
                localWorkspaceId = session.workspaceId,
                configuration = makeOfficialCloudServiceConfiguration()
            )?.workspaceId
        )
    }


        @Test
    fun guestCloudSessionCreationRetryReusesPersistedIdempotencyKeyUntilSessionIsCommitted() = runBlocking {
        val guestSessionCreator = RecordingGuestSessionCreator(
            session = createStoredGuestAiSession(
                workspaceId = "new-guest-workspace",
                configurationMode = CloudServiceConfigurationMode.OFFICIAL,
                apiBaseUrl = "https://api.flashcards-open-source-app.com/v1",
                guestToken = "new-guest-token",
                userId = "new-guest-user"
            ),
            initialFailureCount = 1
        )
        val creationCoordinator = GuestCloudSessionCreationCoordinator(
            guestSessionStore = environment.guestAiSessionStore,
            guestSessionCreator = guestSessionCreator
        )
        val configuration = makeOfficialCloudServiceConfiguration()

        try {
            creationCoordinator.loadOrCreateGuestCloudSession(
                configuration = configuration,
                isAnalyticsOnly = true
            )
            throw AssertionError("Expected the first guest session creation to fail.")
        } catch (error: SocketTimeoutException) {
            assertEquals("Guest session creation failed.", error.message)
        }

        // Nothing is durably stored yet, so the key stays: dropping it would leave a server-side
        // guest that no later attempt can name.
        assertNotNull(environment.guestAiSessionStore.loadPendingCreationIdempotencyKey())

        val createdSession = creationCoordinator.loadOrCreateGuestCloudSession(
            configuration = configuration,
            isAnalyticsOnly = true
        )

        assertEquals(2, guestSessionCreator.createGuestSessionCalls)
        val presentedKeys = guestSessionCreator.createGuestSessionIdempotencyKeys
        assertEquals(presentedKeys.first(), presentedKeys.last())
        assertTrue(presentedKeys.first().matches(Regex("[0-9a-f]{32,200}")))
        assertTrue(createdSession.isAnalyticsOnly)
        assertEquals(
            "new-guest-token",
            environment.guestAiSessionStore.loadAnySession(configuration = configuration)?.guestToken
        )
        // Dropped only now, because rotation hands whoever presents the key a fresh valid token for
        // that guest's user and workspace.
        assertNull(environment.guestAiSessionStore.loadPendingCreationIdempotencyKey())
    }

}

private class RecordingGuestSessionCreator(
    private val session: StoredGuestAiSession,
    private val initialFailureCount: Int = 0
) : GuestCloudSessionCreator {
    var createGuestSessionCalls: Int = 0
    val createGuestSessionIdempotencyKeys = mutableListOf<String>()

    override suspend fun createGuestSession(
        apiBaseUrl: String,
        configurationMode: CloudServiceConfigurationMode,
        idempotencyKey: String
    ): StoredGuestAiSession {
        createGuestSessionCalls += 1
        createGuestSessionIdempotencyKeys += idempotencyKey
        if (createGuestSessionCalls <= initialFailureCount) {
            throw SocketTimeoutException("Guest session creation failed.")
        }
        return session
    }
}

private fun legacyGuestSessionJson(session: StoredGuestAiSession): String {
    return JSONObject()
        .put("guestToken", session.guestToken)
        .put("userId", session.userId)
        .put("workspaceId", session.workspaceId)
        .put("configurationMode", session.configurationMode.name)
        .put("apiBaseUrl", session.apiBaseUrl)
        .put("isAnalyticsOnly", session.isAnalyticsOnly)
        .toString()
}
