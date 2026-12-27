package com.flashcardsopensourceapp.data.local.repository.cloudsync.account.credentialRecovery

import androidx.test.ext.junit.runners.AndroidJUnit4
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.PendingCloudEmailSignIn
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryReason
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEmailSession
import com.flashcardsopensourceapp.data.local.model.cloud.CloudOtpChallenge
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSignInMethod
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSuccessfulSignInHint
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkSelection
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspacePostAuthRoute
import com.flashcardsopensourceapp.data.local.model.cloud.StoredCloudCredentials
import com.flashcardsopensourceapp.data.local.model.cloud.makeCustomCloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.CloudIdentityTestEnvironment
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.FakeCloudRemoteGateway
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createCloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createCloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createOtpChallenge
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createStoredCloudCredentials
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createSyncCardOutboxEntry
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.syncStateEntityWithEmptyProgress
import com.flashcardsopensourceapp.data.local.watch.WatchHandoffReply
import com.flashcardsopensourceapp.data.local.watch.WatchHandoffReplyBuilder
import com.flashcardsopensourceapp.data.local.watch.WatchHandoffReplyReason
import java.io.File
import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class LocalCloudLinkedRefreshRecoveryTest {
    private lateinit var environment: CloudIdentityTestEnvironment
    private lateinit var workspaceId: String
    private val expired = createStoredCloudCredentials(idTokenExpiresAtMillis = 1L)
    private val fresh = StoredCloudCredentials("replacement-refresh", "replacement-id", Long.MAX_VALUE)

    @Before
    fun setUp() = runBlocking {
        environment = CloudIdentityTestEnvironment.create()
        workspaceId = environment.requireLocalWorkspaceId()
        environment.prepareLinkedCloudIdentity(workspaceId)
        environment.cloudPreferencesStore.saveCredentials(expired)
    }

    @After
    fun tearDown() {
        environment.close()
    }

    @Test
    fun rejectedRefreshPreservesHydratedWorkspaceWithStaleSelectionThroughSameAccountRecovery() = runBlocking {
        val preferences = environment.cloudPreferencesStore
        preferences.updateActiveWorkspaceId("missing-workspace")
        val settings = preferences.currentCloudSettings()
        val configuration = preferences.currentServerConfiguration()
        val cardId = environment.seedWorkspaceData(workspaceId)
        environment.database.syncStateDao().insertSyncState(
            syncStateEntityWithEmptyProgress(workspaceId).copy(
                hasHydratedHotState = true,
                hasHydratedReviewHistory = true
            )
        )
        val card = environment.database.cardDao().loadCards(workspaceId).single()
        val outbox = environment.database.outboxDao()
        val pendingWrite = createSyncCardOutboxEntry("offline-card", workspaceId, settings.installationId, card, 100L)
        outbox.insertOutboxEntry(pendingWrite)
        val email = "user@example.com"
        val hint = CloudSuccessfulSignInHint(CloudSignInMethod.EMAIL, email, null, null)
        preferences.socialAuthStore.stageEmailSession(PendingCloudEmailSignIn(configuration, "user-1", hint))
        val base = linkedGateway()
        var refreshCalls = 0
        val gateway = object : CloudRemoteGateway by base {
            override suspend fun refreshIdToken(refreshToken: String, authBaseUrl: String): StoredCloudCredentials {
                assertEquals(expired.refreshToken, refreshToken)
                assertEquals(configuration.authBaseUrl, authBaseUrl)
                refreshCalls++
                throw refreshError(401, "REFRESH_TOKEN_FAILED")
            }

            override suspend fun verifyCodeSession(
                challenge: CloudOtpChallenge, code: String, authBaseUrl: String
            ): CloudEmailSession {
                assertEquals(email, challenge.email)
                return CloudEmailSession(fresh, null)
            }
        }
        val sync = environment.createSyncRepository(gateway)
        val account = environment.createCloudAccountRepository(gateway)
        val firstFailure = runCatching { sync.syncNow() }.exceptionOrNull() as CloudCredentialRecoveryRequiredException
        val recovery = firstFailure.recoveryState
        assertEquals(CloudCredentialRecoveryReason.LINKED_CREDENTIALS_MISSING, recovery.reason)
        assertEquals(settings.cloudState, recovery.previousCloudState)
        assertEquals(settings.installationId, recovery.installationId)
        assertEquals(settings.linkedUserId, recovery.linkedUserId)
        assertEquals(workspaceId, recovery.activeWorkspaceId)
        assertEquals(workspaceId, recovery.linkedWorkspaceId)
        assertEquals(configuration.mode, recovery.configurationMode)
        assertEquals(configuration.apiBaseUrl, recovery.apiBaseUrl)
        assertEquals(recovery, preferences.observeCloudCredentialRecoveryState().first())
        assertEquals(settings, preferences.currentCloudSettings())
        assertNull(preferences.loadCredentials())
        assertEquals(listOf(pendingWrite), outbox.loadAllOutboxEntries(workspaceId))
        val reopened = CloudPreferencesStore(environment.context, environment.database)
        assertEquals(recovery, reopened.loadCloudCredentialRecoveryState())
        assertNull(reopened.loadCredentials())

        val repeatFailure = runCatching { sync.syncNow() }.exceptionOrNull() as CloudCredentialRecoveryRequiredException
        assertEquals(recovery, repeatFailure.recoveryState)
        assertEquals(1, refreshCalls)
        assertEquals(0, base.fetchCloudAccountCalls)
        val handoff = handoffReplyBuilder(gateway)
        val handoffFailure = runCatching { handoff.buildReply() }.exceptionOrNull() as CloudCredentialRecoveryRequiredException
        assertEquals(recovery, handoffFailure.recoveryState)

        val context = account.verifyCode(createOtpChallenge(email), "123456") {}
        assertEquals(CloudWorkspacePostAuthRoute.LINKED_CREDENTIAL_RESTORE, context.postAuthRoute)
        assertEquals(workspaceId, context.preferredWorkspaceId)
        val selected = account.completeCloudLink(context, CloudWorkspaceLinkSelection.Existing(workspaceId))
        assertEquals(workspaceId, selected.workspaceId)
        assertEquals(settings.linkedUserId, preferences.currentCloudSettings().linkedUserId)
        assertEquals(workspaceId, preferences.currentCloudSettings().activeWorkspaceId)
        assertEquals(fresh, preferences.loadCredentials())
        assertNull(preferences.loadCloudCredentialRecoveryState())
        preferences.socialAuthStore.completeEmailSession(configuration, "user-1")
        assertEquals(hint, preferences.socialAuthStore.loadHint(configuration))
        assertEquals(cardId, environment.database.cardDao().loadCards(workspaceId).single().cardId)
        assertEquals(1, environment.database.reviewLogDao().countReviewLogs())
        val push = base.pushBodies.single()
        assertEquals(settings.installationId, push.getString("installationId"))
        val pushedOperation = push.getJSONArray("operations").getJSONObject(0)
        assertEquals(pendingWrite.outboxEntryId, pushedOperation.getString("operationId"))
        assertEquals(0, outbox.countOutboxEntries())
        assertEquals(1, refreshCalls)
        val reply = handoff.buildReply().reply as WatchHandoffReply.SignedIn
        assertEquals(fresh, reply.account.credentials)
        assertEquals(settings.linkedUserId, reply.account.linkedUserId)
        assertEquals(workspaceId, reply.account.workspaceId)
    }

    @Test
    fun explicitLogoutStillSendsSignedOutHandoff() = runBlocking {
        val gateway = linkedGateway()
        environment.createCloudAccountRepository(gateway).logout()

        val result = handoffReplyBuilder(gateway).buildReply()
        assertSame(WatchHandoffReply.SignedOut, result.reply)
        assertEquals(WatchHandoffReplyReason.SIGNED_OUT, result.reason)
    }

    @Test
    fun handoffWaitsForServerSwitchBeforeReadingLinkedCredentials() = runBlocking {
        val preferences = environment.cloudPreferencesStore
        val custom = makeCustomCloudServiceConfiguration(customOrigin = "https://selfhost.example.com")
        preferences.applyCustomServer(custom)
        preferences.saveCredentials(fresh)
        val gateway = linkedGateway()
        val builder = handoffReplyBuilder(gateway)
        val officialConfigurationPublished = CompletableDeferred<Unit>()
        val finishIdentityReset = CompletableDeferred<Unit>()
        withTimeout(5_000) {
            val serverSwitch = async {
                environment.operationCoordinator.runExclusive {
                    preferences.resetToOfficialServer()
                    officialConfigurationPublished.complete(Unit)
                    finishIdentityReset.await()
                    environment.createCloudAccountRepository(gateway).logout()
                }
            }
            officialConfigurationPublished.await()
            val handoff = async(start = CoroutineStart.UNDISPATCHED) { builder.buildReply() }
            finishIdentityReset.complete(Unit)
            serverSwitch.await()
            val result = handoff.await()
            assertSame(WatchHandoffReply.SignedOut, result.reply)
            assertEquals(WatchHandoffReplyReason.SIGNED_OUT, result.reason)
        }
    }

    @Test
    fun failedCredentialClearKeepsCustomServerAndItsCredentials() = runBlocking {
        val preferences = environment.cloudPreferencesStore
        val custom = makeCustomCloudServiceConfiguration(customOrigin = "https://selfhost.example.com")
        preferences.applyCustomServer(custom)
        preferences.saveCredentials(fresh)
        val settings = preferences.currentCloudSettings()
        val gateway = linkedGateway()
        val repository = environment.createCloudAccountRepository(gateway)
        val blockedCredentialWrite = File(environment.context.filesDir, "flashcards-cloud-secrets-encrypted.bin.new")
        check(blockedCredentialWrite.mkdir())
        try {
            val failure = runCatching { repository.resetToOfficialServer() }.exceptionOrNull()
            assertTrue(failure is IOException)
            assertEquals(custom, preferences.currentServerConfiguration())
            assertEquals(settings, preferences.currentCloudSettings())
        } finally {
            check(blockedCredentialWrite.delete())
        }

        assertEquals(fresh, preferences.loadCredentials())
        val result = handoffReplyBuilder(gateway).buildReply()
        assertSame(WatchHandoffReply.SignedOut, result.reply)
        assertEquals(WatchHandoffReplyReason.CUSTOM_SERVER, result.reason)
    }

    @Test
    fun transientAndUnrelatedUnauthorizedFailuresPreserveCredentials() = runBlocking {
        val errors = listOf(refreshError(503, "REFRESH_TOKEN_FAILED"), refreshError(401, "OTHER_ERROR"))
        val remaining = errors.iterator()
        val gateway = object : CloudRemoteGateway by linkedGateway() {
            override suspend fun refreshIdToken(refreshToken: String, authBaseUrl: String): StoredCloudCredentials {
                assertEquals(expired.refreshToken, refreshToken)
                throw remaining.next()
            }
        }
        val ai = environment.createAiChatRepository(gateway)
        for (error in errors) {
            assertSame(error, runCatching { ai.warmUpLinkedSession() }.exceptionOrNull())
            assertEquals(expired, environment.cloudPreferencesStore.loadCredentials())
            assertNull(environment.cloudPreferencesStore.loadCloudCredentialRecoveryState())
        }
    }

    @Test
    fun auxiliaryCallerWaitsForSyncRotationAndUsesItsReplacement() = runBlocking {
        val refreshEntered = CompletableDeferred<Unit>()
        val releaseRefresh = CompletableDeferred<Unit>()
        var refreshCalls = 0
        val gateway = object : CloudRemoteGateway by linkedGateway() {
            override suspend fun refreshIdToken(refreshToken: String, authBaseUrl: String): StoredCloudCredentials {
                if (++refreshCalls > 1) throw refreshError(401, "REFRESH_TOKEN_FAILED")
                assertEquals(expired.refreshToken, refreshToken)
                refreshEntered.complete(Unit)
                withTimeout(5_000) { releaseRefresh.await() }
                return fresh
            }
        }
        withTimeout(10_000) {
            val sync = async { environment.createSyncRepository(gateway).syncNow() }
            refreshEntered.await()
            val warmUp = async(start = CoroutineStart.UNDISPATCHED) {
                environment.createAiChatRepository(gateway).warmUpLinkedSession()
            }
            releaseRefresh.complete(Unit)
            sync.await()
            warmUp.await()
        }
        assertEquals(1, refreshCalls)
        assertEquals(fresh, environment.cloudPreferencesStore.loadCredentials())
        assertNull(environment.cloudPreferencesStore.loadCloudCredentialRecoveryState())
    }

    @Test
    fun rejectedRefreshCannotInvalidateNewerStoredCredentials() = runBlocking {
        val preferences = environment.cloudPreferencesStore
        val failure = refreshError(401, "REFRESH_TOKEN_MISSING")
        val gateway = object : CloudRemoteGateway by linkedGateway() {
            override suspend fun refreshIdToken(refreshToken: String, authBaseUrl: String): StoredCloudCredentials {
                assertEquals(expired.refreshToken, refreshToken)
                preferences.saveCredentials(fresh)
                throw failure
            }
        }
        val ai = environment.createAiChatRepository(gateway)
        assertSame(failure, runCatching { ai.warmUpLinkedSession() }.exceptionOrNull())
        assertEquals(fresh, preferences.loadCredentials())
        assertNull(preferences.loadCloudCredentialRecoveryState())
        ai.warmUpLinkedSession()
    }

    private fun handoffReplyBuilder(gateway: CloudRemoteGateway): WatchHandoffReplyBuilder = WatchHandoffReplyBuilder(
        preferencesStore = environment.cloudPreferencesStore,
        reviewPreferencesStore = environment.reviewPreferencesStore,
        remoteService = gateway,
        operationCoordinator = environment.operationCoordinator
    )

    private fun linkedGateway(): FakeCloudRemoteGateway = FakeCloudRemoteGateway.forAccountSnapshot(
        createCloudAccountSnapshot(
            userId = "user-1",
            email = "user@example.com",
            workspaces = listOf(createCloudWorkspaceSummary(workspaceId, "Linked", 100L, true))
        )
    )

    private fun refreshError(status: Int, code: String): CloudRemoteException = CloudRemoteException(
        message = "Cloud request failed with status $status for /api/refresh-token",
        statusCode = status,
        responseBody = null,
        errorCode = code,
        requestId = null,
        syncConflict = null,
        androidObservationAlreadyCaptured = false
    )
}
