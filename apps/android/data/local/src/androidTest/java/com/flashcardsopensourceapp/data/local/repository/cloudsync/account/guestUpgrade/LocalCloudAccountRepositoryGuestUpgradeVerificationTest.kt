package com.flashcardsopensourceapp.data.local.repository.cloudsync.account.guestUpgrade

import androidx.test.ext.junit.runners.AndroidJUnit4
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapPullResponse
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradePreparation
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfigurationMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkSelection
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspacePostAuthRoute
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.model.cloud.makeOfficialCloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.sync.CloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.CloudIdentityTestEnvironment
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.FakeCloudRemoteGateway
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createCloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createCloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createOtpChallenge
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createStoredGuestAiSession
import kotlinx.coroutines.runBlocking
import java.io.IOException
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class LocalCloudAccountRepositoryGuestUpgradeVerificationTest {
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
    fun interruptedGuestActivationFinishesAndDrainsBeforeBindingTheAccount() = runBlocking {
        val localWorkspaceId: String = environment.requireLocalWorkspaceId()
        val guestWorkspaceId = "workspace-guest"
        environment.seedWorkspaceData(localWorkspaceId)
        val guestWorkspace: CloudWorkspaceSummary = createCloudWorkspaceSummary(
            workspaceId = guestWorkspaceId,
            name = "Guest Workspace",
            createdAtMillis = 100L,
            isSelected = true
        )
        val secondaryWorkspace: CloudWorkspaceSummary = createCloudWorkspaceSummary(
            workspaceId = "workspace-secondary",
            name = "Secondary",
            createdAtMillis = 200L,
            isSelected = false
        )
        val postBindAccountSnapshot: CloudAccountSnapshot = createCloudAccountSnapshot(
            userId = "guest-user",
            email = "user@example.com",
            workspaces = listOf(guestWorkspace, secondaryWorkspace)
        )
        val preBindAccountSnapshot: CloudAccountSnapshot = createCloudAccountSnapshot(
            userId = "cognito-user",
            email = "user@example.com",
            workspaces = listOf(
                createCloudWorkspaceSummary(
                    workspaceId = "workspace-cognito",
                    name = "Cognito Workspace",
                    createdAtMillis = 300L,
                    isSelected = true
                )
            )
        )
        val baseGateway: FakeCloudRemoteGateway = FakeCloudRemoteGateway.forGuestUpgrade(
            guestUpgradeMode = CloudGuestUpgradeMode.BOUND,
            accountSnapshot = postBindAccountSnapshot,
            bootstrapRemoteIsEmpty = true,
            guestUpgradeReconciliation = null
        )
        val accountEvents: MutableList<String> = mutableListOf()
        val probeFailure = IOException("The first guest activation probe could not connect.")
        var failNextProbe = true
        var guestUpgradePrepared: Boolean = false
        val remoteGateway: CloudRemoteGateway = object : CloudRemoteGateway by baseGateway {
            override suspend fun bootstrapPull(
                apiBaseUrl: String,
                authorizationHeader: String,
                workspaceId: String,
                body: JSONObject
            ): RemoteBootstrapPullResponse {
                assertEquals("Guest guest-token", authorizationHeader)
                assertEquals(guestWorkspaceId, workspaceId)
                accountEvents += "guest bootstrap"
                if (failNextProbe) {
                    failNextProbe = false
                    throw probeFailure
                }
                return baseGateway.bootstrapPull(apiBaseUrl, authorizationHeader, workspaceId, body)
            }

            override suspend fun prepareGuestUpgrade(
                apiBaseUrl: String,
                bearerToken: String,
                guestToken: String
            ): CloudGuestUpgradePreparation {
                accountEvents += "prepare"
                assertEquals(guestWorkspaceId, environment.requireLocalWorkspaceId())
                assertTrue(baseGateway.syncRequestEvents.contains("bootstrap_push"))
                assertEquals(0, environment.database.outboxDao().countOutboxEntries())
                val preparation: CloudGuestUpgradePreparation = baseGateway.prepareGuestUpgrade(
                    apiBaseUrl = apiBaseUrl,
                    bearerToken = bearerToken,
                    guestToken = guestToken
                )
                guestUpgradePrepared = true
                return preparation
            }

            override suspend fun fetchCloudAccount(
                apiBaseUrl: String,
                authorizationHeader: String
            ): CloudAccountSnapshot {
                if (authorizationHeader == "Guest guest-token") {
                    accountEvents += "guest fetch"
                    return postBindAccountSnapshot
                }
                accountEvents += "fetch"
                if (!guestUpgradePrepared) {
                    return preBindAccountSnapshot
                }
                return baseGateway.fetchCloudAccount(
                    apiBaseUrl = apiBaseUrl,
                    authorizationHeader = authorizationHeader
                )
            }
        }
        val repository = environment.createCloudAccountRepository(
            remoteGateway = remoteGateway,
            onAnalyticsGuestIdentityLinkRequested = {},
            guestSessionCoordinator = environment.createCloudGuestSessionCoordinator(remoteGateway)
        )
        environment.cloudPreferencesStore.updateCloudSettings(
            cloudState = CloudAccountState.DISCONNECTED,
            linkedUserId = null,
            linkedWorkspaceId = null,
            linkedEmail = null,
            activeWorkspaceId = localWorkspaceId
        )
        environment.guestAiSessionStore.saveSession(
            localWorkspaceId = null,
            session = createStoredGuestAiSession(
                workspaceId = guestWorkspaceId,
                configurationMode = CloudServiceConfigurationMode.OFFICIAL,
                apiBaseUrl = "https://api.flashcards-open-source-app.com/v1",
                guestToken = "guest-token",
                userId = "guest-user"
            )
        )

        val firstFailure = runCatching {
            repository.verifyCode(createOtpChallenge(email = "user@example.com"), "123456", onVerified = {})
        }.exceptionOrNull()
        assertEquals(probeFailure, firstFailure)
        assertEquals(localWorkspaceId, environment.requireLocalWorkspaceId())
        assertEquals(1, environment.database.cardDao().loadCards(localWorkspaceId).size)
        assertEquals(0, baseGateway.prepareGuestUpgradeCalls)
        assertNull(environment.cloudPreferencesStore.loadGuestUpgradePreparation())

        val linkContext = repository.verifyCode(
            challenge = createOtpChallenge(email = "user@example.com"),
            code = "123456",
            onVerified = { }
        )

        assertEquals(listOf("guest fetch", "guest bootstrap"), accountEvents.take(2))
        assertEquals(listOf("prepare", "fetch"), accountEvents.takeLast(2))
        assertEquals(postBindAccountSnapshot.userId, linkContext.userId)
        assertEquals(listOf(guestWorkspace), linkContext.workspaces)
        assertEquals(guestWorkspaceId, linkContext.preferredWorkspaceId)
        assertEquals(CloudGuestUpgradeMode.BOUND, linkContext.guestUpgradeMode)
        assertEquals(CloudWorkspacePostAuthRoute.NONE, linkContext.postAuthRoute)
        assertEquals(CloudAccountState.GUEST, environment.cloudPreferencesStore.currentCloudSettings().cloudState)
        assertNull(environment.cloudPreferencesStore.currentCloudSettings().linkedUserId)
        assertNull(environment.cloudPreferencesStore.currentCloudSettings().linkedWorkspaceId)
        assertEquals(guestWorkspaceId, environment.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId)
        assertEquals(100L, environment.database.cardDao().loadCards(guestWorkspaceId).single().createdAtMillis)
        assertNull(environment.cloudPreferencesStore.loadCredentials())
        assertEquals(1, baseGateway.prepareGuestUpgradeCalls)
        assertEquals(1, baseGateway.fetchCloudAccountCalls)

        val selectedWorkspace: CloudWorkspaceSummary = repository.completeCloudLink(
            linkContext = linkContext,
            selection = CloudWorkspaceLinkSelection.Existing(workspaceId = guestWorkspaceId)
        )

        assertEquals(guestWorkspace, selectedWorkspace)
        assertEquals(CloudAccountState.LINKED, environment.cloudPreferencesStore.currentCloudSettings().cloudState)
        assertEquals(
            postBindAccountSnapshot.userId,
            environment.cloudPreferencesStore.currentCloudSettings().linkedUserId
        )
        assertEquals(guestWorkspaceId, environment.cloudPreferencesStore.currentCloudSettings().linkedWorkspaceId)
        assertEquals(guestWorkspaceId, environment.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId)
    }

    /**
     * The analytics-only marker, not `cloudState`, is what keeps an analytics guest out of the
     * upgrade flow, and sign-in must leave that credential in place for
     * `/guest-auth/identity/link` to claim afterwards.
     */
    @Test
    fun verifySkipsUpgradeForAnalyticsGuestAndSignInRequestsIdentityLink() = runBlocking {
        val localWorkspaceId: String = environment.requireLocalWorkspaceId()
        val remoteWorkspace: CloudWorkspaceSummary = createCloudWorkspaceSummary(
            workspaceId = "workspace-remote",
            name = "Personal",
            createdAtMillis = 100L,
            isSelected = true
        )
        val remoteGateway: FakeCloudRemoteGateway = FakeCloudRemoteGateway.forGuestUpgrade(
            guestUpgradeMode = CloudGuestUpgradeMode.BOUND,
            accountSnapshot = createCloudAccountSnapshot(
                userId = "user-1",
                email = "user@example.com",
                workspaces = listOf(remoteWorkspace)
            ),
            bootstrapRemoteIsEmpty = true,
            guestUpgradeReconciliation = null
        )
        val hadStoredCredentialsWhenLinkRequested: MutableList<Boolean> = mutableListOf()
        val repository = environment.createCloudAccountRepository(
            remoteGateway = remoteGateway,
            onAnalyticsGuestIdentityLinkRequested = {
                hadStoredCredentialsWhenLinkRequested += environment.cloudPreferencesStore.loadCredentials() != null
            }
        )
        environment.cloudPreferencesStore.updateCloudSettings(
            cloudState = CloudAccountState.DISCONNECTED,
            linkedUserId = null,
            linkedWorkspaceId = null,
            linkedEmail = null,
            activeWorkspaceId = localWorkspaceId
        )
        environment.guestAiSessionStore.saveSession(
            localWorkspaceId = null,
            session = createStoredGuestAiSession(
                workspaceId = "analytics-guest-workspace",
                configurationMode = CloudServiceConfigurationMode.OFFICIAL,
                apiBaseUrl = "https://api.flashcards-open-source-app.com/v1",
                guestToken = "analytics-guest-token",
                userId = "analytics-guest-user",
                isAnalyticsOnly = true
            )
        )

        val linkContext = repository.verifyCode(
            challenge = createOtpChallenge(email = "user@example.com"),
            code = "123456",
            onVerified = { }
        )

        assertNull(linkContext.guestUpgradeMode)
        assertEquals(0, remoteGateway.prepareGuestUpgradeCalls)
        assertEquals(
            CloudAccountState.DISCONNECTED,
            environment.cloudPreferencesStore.currentCloudSettings().cloudState
        )

        repository.completeCloudLink(
            linkContext = linkContext,
            selection = CloudWorkspaceLinkSelection.Existing(workspaceId = remoteWorkspace.workspaceId)
        )

        assertEquals(CloudAccountState.LINKED, environment.cloudPreferencesStore.currentCloudSettings().cloudState)
        assertEquals(listOf(true), hadStoredCredentialsWhenLinkRequested)
        val survivingGuestSession = environment.guestAiSessionStore.loadAnySession(
            configuration = makeOfficialCloudServiceConfiguration()
        )
        assertEquals("analytics-guest-token", survivingGuestSession?.guestToken)
    }

    @Test
    fun verifySkipsGuestUpgradeWhenSessionTargetsAnotherServer() = runBlocking {
        val localWorkspaceId = environment.requireLocalWorkspaceId()
        val remoteGateway = FakeCloudRemoteGateway.forGuestUpgrade(
            guestUpgradeMode = CloudGuestUpgradeMode.BOUND,
            accountSnapshot = createCloudAccountSnapshot(
                userId = "user-1",
                email = "user@example.com",
                workspaces = listOf(
                    createCloudWorkspaceSummary(
                        workspaceId = "workspace-remote",
                        name = "Personal",
                        createdAtMillis = 100L,
                        isSelected = true
                    )
                )
            ),
            bootstrapRemoteIsEmpty = true,
            guestUpgradeReconciliation = null
        )
        val repository = environment.createCloudAccountRepository(remoteGateway = remoteGateway)
        environment.guestAiSessionStore.saveSession(
            localWorkspaceId = localWorkspaceId,
            session = createStoredGuestAiSession(
                workspaceId = "guest-workspace-stale",
                configurationMode = CloudServiceConfigurationMode.CUSTOM,
                apiBaseUrl = "https://api.stale.example.com/v1",
                guestToken = "guest-token-stale",
                userId = "guest-user-stale"
            )
        )

        val linkContext = repository.verifyCode(
            challenge = createOtpChallenge(email = "user@example.com"),
            code = "123456",
            onVerified = { }
        )

        assertNull(linkContext.guestUpgradeMode)
        assertNull(
            environment.guestAiSessionStore.loadSession(
                localWorkspaceId = localWorkspaceId,
                configuration = makeOfficialCloudServiceConfiguration()
            )
        )
        assertEquals(0, remoteGateway.prepareGuestUpgradeCalls)
    }
}
