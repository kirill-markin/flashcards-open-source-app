package com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace

import com.flashcardsopensourceapp.core.observability.analytics.NoOpAnalytics
import com.flashcardsopensourceapp.data.local.cloud.CardAdditionGuidePreference
import com.flashcardsopensourceapp.data.local.cloud.recordCardAdditionGuideRefresh
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteService
import com.flashcardsopensourceapp.data.local.model.catalog.CatalogBrowseIndexDeck
import com.flashcardsopensourceapp.data.local.repository.catalog.CloudCatalogDeckInstallRepository
import com.flashcardsopensourceapp.data.local.cloud.wire.parseFirstCardAdditionReset
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferences
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferencesUpdate
import com.flashcardsopensourceapp.data.local.model.sync.FirstCardAdditionReset
import java.time.Instant
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapPullResponse
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemotePullResponse
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteReviewHistoryEvent
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteReviewHistoryPullResponse
import com.flashcardsopensourceapp.data.local.cloud.identity.syncWorkspaceForkRequiredErrorCode
import com.flashcardsopensourceapp.data.local.model.cards.CardImportText
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkSelection
import com.flashcardsopensourceapp.data.local.model.sync.CloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatus
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspacePackageImportConfirmOptions
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspacePackageImportConfirmResult
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspacePackageImportConfirmSummary
import com.flashcardsopensourceapp.data.local.repository.cards.LocalCardsRepository
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.CloudIdentityTestEnvironment
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.FakeCloudRemoteGateway
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createCloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createCloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createOtpChallenge
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.json.JSONArray
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.io.IOException
import kotlin.coroutines.CoroutineContext
import java.util.concurrent.atomic.AtomicInteger
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class LocalCloudAccountRepositoryLinkedWorkspaceTransitionTest {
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
    fun committedZipImportSurvivesFailedRoomDebtInsertAndRetainsRetryThroughThePull() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        environment.prepareLinkedCloudIdentity(workspaceId)
        val base = FakeCloudRemoteGateway.standard().also { it.registerLinkedWorkspace(workspaceId) }
        val preferences = environment.cloudPreferencesStore
        val apiBaseUrl = preferences.currentServerConfiguration().apiBaseUrl
        val account = requireNotNull(preferences.firstCardAdditionAccount(apiBaseUrl, "user-1"))
        var confirmationCalls = 0
        val accountReadsAfterConfirmation = AtomicInteger()
        val guideReadEntered = CompletableDeferred<Unit>()
        val failGuideRead = CompletableDeferred<Unit>()
        val confirmation = WorkspacePackageImportConfirmResult(
            WorkspacePackageImportConfirmSummary(1, 1, 0, 0, 0, 0, 0, null)
        )
        val gateway = object : CloudRemoteGateway by base {
            override suspend fun fetchCloudAccount(apiBaseUrl: String, authorizationHeader: String): CloudAccountSnapshot {
                val snapshot = base.fetchCloudAccount(apiBaseUrl, authorizationHeader)
                if (confirmationCalls == 0) {
                    return snapshot.copy(preferences = snapshot.preferences.copy(firstCardAdditionOnboardingCompleted = false))
                }
                if (accountReadsAfterConfirmation.incrementAndGet() == 1) {
                    guideReadEntered.complete(Unit)
                    failGuideRead.await()
                    throw IOException("Lost guide response after ZIP commit")
                }
                return snapshot.copy(preferences = snapshot.preferences.copy(firstCardAdditionOnboardingCompleted = true))
            }

            override suspend fun confirmWorkspacePackageImport(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, fileName: String,
                packageBytes: ByteArray, lastModifiedByReplicaId: String, options: WorkspacePackageImportConfirmOptions
            ): WorkspacePackageImportConfirmResult {
                // Complete pre-import refresh jobs before the test starts tracking post-import retries.
                environment.awaitGuideRefreshes()
                confirmationCalls++
                rejectGuideDebtInsert()
                return confirmation
            }

            override suspend fun pull(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemotePullResponse {
                if (confirmationCalls > 0) assertTrue(preferences.hasPendingFirstCardAdditionRefresh(account))
                if (accountReadsAfterConfirmation.get() == 2) {
                    assertEquals(true, preferences.observeAccountPreferences().first().firstCardAdditionOnboardingCompleted)
                }
                return RemotePullResponse(emptyList(), if (confirmationCalls > 0) 10L else 0L, false, null)
            }
        }

        val result = withTimeout(5_000) {
            environment.createCloudAccountRepository(gateway).confirmCurrentWorkspacePackageImport(
                fileName = "cards.zip",
                packageBytes = byteArrayOf(1),
                options = WorkspacePackageImportConfirmOptions(false, "", emptyList(), 100L, "import", 100L, "op")
            )
        }

        assertEquals(confirmation, result)
        assertNull(environment.database.outboxDao().loadCardAdditionGuideRefresh(account.refreshKey))
        assertEquals(1, confirmationCalls)
        assertEquals("10", environment.database.syncStateDao().loadSyncState(workspaceId)?.lastSyncCursor)
        withTimeout(5_000) { guideReadEntered.await() }
        assertTrue(preferences.hasPendingFirstCardAdditionRefresh(account))
        failGuideRead.complete(Unit)
        environment.awaitGuideRefreshes()

        val restored = CloudPreferencesStore(environment.context, environment.database)
        restored.hydrateCloudSettingsFromDatabase()
        val restoredAccount = requireNotNull(restored.firstCardAdditionAccount(apiBaseUrl, "user-1"))
        assertTrue(restored.hasPendingFirstCardAdditionRefresh(restoredAccount))

        environment.createSyncRepository(gateway).syncNow()
        environment.awaitGuideRefreshes()

        assertEquals(1, confirmationCalls)
        assertEquals(3, accountReadsAfterConfirmation.get())
        assertFalse(preferences.hasPendingFirstCardAdditionRefresh(account))
        assertEquals(true, preferences.observeAccountPreferences().first().firstCardAdditionOnboardingCompleted)
    }

    @Test
    fun catalogContentSyncDeduplicatesRefreshAndSerializesVerifiedRead() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        environment.prepareLinkedCloudIdentity(workspaceId)
        val base = FakeCloudRemoteGateway.standard().also { it.registerLinkedWorkspace(workspaceId) }
        val accountReads = AtomicInteger()
        val refreshEntered = CompletableDeferred<Unit>()
        val releaseRefresh = CompletableDeferred<Unit>()
        val gateway = object : CloudRemoteGateway by base {
            override suspend fun fetchCloudAccount(apiBaseUrl: String, authorizationHeader: String): CloudAccountSnapshot {
                val snapshot = base.fetchCloudAccount(apiBaseUrl, authorizationHeader)
                val request = accountReads.incrementAndGet()
                if (request == 2) {
                    refreshEntered.complete(Unit)
                    releaseRefresh.await()
                    return snapshot.copy(preferences = snapshot.preferences.copy(firstCardAdditionOnboardingCompleted = false))
                }
                return snapshot.copy(preferences = snapshot.preferences.copy(firstCardAdditionOnboardingCompleted = request > 2))
            }
        }
        val preferences = environment.cloudPreferencesStore
        val sync = environment.createSyncRepository(gateway)
        val account = requireNotNull(preferences.firstCardAdditionAccount(preferences.currentServerConfiguration().apiBaseUrl, "user-1"))

        withTimeout(5_000) {
            environment.operationCoordinator.runExclusive {
                val target = sync.prepareCatalogInstallSyncTarget()
                assertEquals(1, accountReads.get())
                preferences.markFirstCardAdditionRefreshPending(account)
                sync.syncInstalledCatalogWorkspace(target)
                refreshEntered.await()
                sync.syncInstalledCatalogWorkspace(target)
            }
        }

        assertEquals(2, accountReads.get())
        assertTrue(base.syncRequestEvents.contains("pull"))
        assertEquals(SyncStatus.Idle, sync.observeSyncStatus().first().status)
        val foreground = launch { environment.createCloudAccountRepository(gateway).refreshAccountContext() }
        releaseRefresh.complete(Unit)
        withTimeout(5_000) { foreground.join() }
        environment.awaitGuideRefreshes()
        assertFalse(preferences.hasPendingFirstCardAdditionRefresh(account))
        assertEquals(3, accountReads.get())
        assertEquals(true, preferences.observeAccountPreferences().first().firstCardAdditionOnboardingCompleted)
    }

    @Test
    fun catalogInstallSurvivesFailedRoomDebtInsertAndRefreshesTheGuide() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        environment.prepareLinkedCloudIdentity(workspaceId)
        val base = FakeCloudRemoteGateway.standard().also { it.registerLinkedWorkspace(workspaceId) }
        val preferences = environment.cloudPreferencesStore
        val refreshEntered = CompletableDeferred<Unit>()
        val releaseRefresh = CompletableDeferred<Unit>()
        val installCount = AtomicInteger()
        val catalogService = CloudRemoteService(OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            val response = when (request.url.encodedPath.substringAfterLast('/')) {
                "install-context" -> JSONObject().put("workspaces", JSONArray().put(
                    JSONObject().put("workspaceId", workspaceId).put("previousInstall", JSONObject.NULL)
                ))
                "install" -> {
                    installCount.incrementAndGet()
                    val buffer = Buffer()
                    requireNotNull(request.body).writeTo(buffer)
                    val installId = JSONObject(buffer.readUtf8()).getString("installId")
                    JSONObject().put("packageVersion", JSONObject().put("packageVersionId", "version"))
                        .put("summary", JSONObject().put("installId", installId))
                }
                else -> error("Unexpected catalog endpoint '${request.url.encodedPath}'.")
            }
            guideTestResponse(request, 200, response)
        }.build())
        val gateway = object : CloudRemoteGateway by base {
            override suspend fun fetchCloudAccount(apiBaseUrl: String, authorizationHeader: String): CloudAccountSnapshot {
                val snapshot = base.fetchCloudAccount(apiBaseUrl, authorizationHeader)
                if (installCount.get() > 0) {
                    refreshEntered.complete(Unit)
                    releaseRefresh.await()
                }
                return snapshot.copy(preferences = snapshot.preferences.copy(firstCardAdditionOnboardingCompleted = installCount.get() > 0))
            }
        }
        rejectGuideDebtInsert()
        val repository = CloudCatalogDeckInstallRepository(
            NoOpAnalytics, environment.database, preferences, catalogService,
            environment.createCloudGuestSessionCoordinator(gateway),
            environment.operationCoordinator, environment.createSyncRepository(gateway)
        )
        withTimeout(5_000) {
            repository.installDeckIntoCurrentWorkspace(CatalogBrowseIndexDeck(
                "package", "version", "deck", "Deck", "", emptyList(), null, "", 1, 100L, "Author", null, "deck"
            ))
            refreshEntered.await()
        }
        val account = requireNotNull(preferences.firstCardAdditionAccount(preferences.currentServerConfiguration().apiBaseUrl, "user-1"))
        assertEquals(1, installCount.get())
        assertTrue("pull" in base.syncRequestEvents)
        assertNull(environment.database.outboxDao().loadCardAdditionGuideRefresh(account.refreshKey))
        assertTrue(preferences.hasPendingFirstCardAdditionRefresh(account))
        releaseRefresh.complete(Unit)
        environment.awaitGuideRefreshes()
        assertTrue(preferences.observeAccountPreferences().first().firstCardAdditionOnboardingCompleted == true)
        assertFalse(preferences.hasPendingFirstCardAdditionRefresh(account))
    }

    @Test
    fun guideReadSerializesARealMeRetryAndDelayedWorkspacePage() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        environment.prepareLinkedCloudIdentity(workspaceId)
        val preferences = environment.cloudPreferencesStore
        val apiBaseUrl = preferences.currentServerConfiguration().apiBaseUrl
        val account = requireNotNull(preferences.firstCardAdditionAccount(apiBaseUrl, "user-1"))
        val meAttempts = AtomicInteger()
        val retryEntered = CompletableDeferred<Unit>()
        val secondPageEntered = CompletableDeferred<Unit>()
        val overlappingMe = CompletableDeferred<Unit>()
        val releaseRetry = CountDownLatch(1)
        val releasePage = CountDownLatch(1)
        val transport = CloudRemoteService(OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            when (request.url.encodedPath.substringAfterLast('/')) {
                "me" -> when (meAttempts.incrementAndGet()) {
                    1 -> guideTestResponse(request, 503, JSONObject())
                    2 -> {
                        retryEntered.complete(Unit)
                        check(releaseRetry.await(5, TimeUnit.SECONDS))
                        guideTestResponse(request, 200, guideTestMeResponse(workspaceId, completed = true))
                    }
                    else -> {
                        val pageSettled = releasePage.count == 0L
                        if (!pageSettled) overlappingMe.complete(Unit)
                        guideTestResponse(request, 200, guideTestMeResponse(workspaceId, completed = pageSettled))
                    }
                }
                "workspaces" -> {
                    val isNextPage = request.url.queryParameter("cursor") != null
                    if (isNextPage) {
                        secondPageEntered.complete(Unit)
                        check(releasePage.await(5, TimeUnit.SECONDS))
                    }
                    guideTestResponse(request, 200, JSONObject()
                        .put("nextCursor", if (isNextPage) JSONObject.NULL else "next")
                        .put("workspaces", JSONArray()))
                }
                else -> error("Unexpected account endpoint '${request.url.encodedPath}'.")
            }
        }.build())
        val base = FakeCloudRemoteGateway.standard().also { it.registerLinkedWorkspace(workspaceId) }
        val gateway = object : CloudRemoteGateway by base {
            override suspend fun fetchCloudAccount(apiBaseUrl: String, authorizationHeader: String): CloudAccountSnapshot =
                transport.fetchCloudAccount(apiBaseUrl, authorizationHeader)
        }
        preferences.markFirstCardAdditionRefreshPending(account)
        preferences.scheduleFirstCardAdditionRefresh(account) { gateway.fetchCloudAccount(apiBaseUrl, "Bearer token") }
        try {
            withTimeout(5_000) { retryEntered.await() }
            val foreground = launch { environment.createCloudAccountRepository(gateway).refreshAccountContext() }
            releaseRetry.countDown()
            withTimeout(5_000) { secondPageEntered.await() }
            assertNull(withTimeoutOrNull(250) { overlappingMe.await() })
            releasePage.countDown()
            withTimeout(5_000) { foreground.join() }
            environment.awaitGuideRefreshes()
            assertEquals(3, meAttempts.get())
            assertFalse(preferences.hasPendingFirstCardAdditionRefresh(account))
            assertEquals(true, preferences.observeAccountPreferences().first().firstCardAdditionOnboardingCompleted)
        } finally {
            releaseRetry.countDown()
            releasePage.countDown()
        }
    }

    private fun rejectGuideDebtInsert() {
        environment.database.openHelper.writableDatabase.execSQL(
            "CREATE TRIGGER reject_guide_refresh BEFORE INSERT ON card_addition_guide_refresh " +
                "BEGIN SELECT RAISE(ABORT, 'guide debt storage unavailable'); END"
        )
    }

    @Test
    fun lostResetResponseRetiresOlderAcknowledgmentAfterAnEarlierAuthoritativeCutoff() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        environment.prepareLinkedCloudIdentity(workspaceId)
        val preferences = environment.cloudPreferencesStore
        val base = FakeCloudRemoteGateway.standard().also { it.registerLinkedWorkspace(workspaceId) }
        val account = requireNotNull(preferences.firstCardAdditionAccount(preferences.currentServerConfiguration().apiBaseUrl, "user-1"))
        val cutoff = "2026-11-28T09:30:00.123456Z"
        val reset = requireNotNull(parseFirstCardAdditionReset(
            JSONObject().put("firstCardAdditionOnboardingResetAt", cutoff), "preferences"
        ))
        assertEquals(Instant.parse(cutoff), reset.at)
        assertNull(parseFirstCardAdditionReset(JSONObject(), "legacyPreferences"))
        assertEquals(FirstCardAdditionReset(null), parseFirstCardAdditionReset(
            JSONObject().put("firstCardAdditionOnboardingResetAt", JSONObject.NULL), "preferences"
        ))
        val cards = LocalCardsRepository(environment.database, preferences, environment.createSyncLocalStore())
        val outbox = environment.database.outboxDao()
        cards.importSpreadsheetCards(workspaceId, listOf(CardImportText("Old card", "Answer")), emptyList())
        val oldCard = outbox.loadAllOutboxEntries(workspaceId).single()
        outbox.updateOutboxPayload(oldCard.outboxEntryId,
            JSONObject(oldCard.payloadJson).put("createdAt", "2026-11-28T09:30:00.123455Z").toString())
        val futureCutoff = FirstCardAdditionReset(Instant.parse("2026-11-29T12:00:00Z"))
        val oldAcknowledgedAddition = Instant.parse("2026-11-28T15:00:00Z")
        preferences.reconcileFirstCardAddition(
            preferences.beginFirstCardAdditionRead(account), "user-1", CardAdditionGuidePreference(true, futureCutoff)
        )
        environment.database.recordCardAdditionGuideRefresh(account.refreshKey, oldAcknowledgedAddition, settingsAttempt = null)
        val staleRead = requireNotNull(preferences.beginFirstCardAdditionRead(account))
        val readStarted = CompletableDeferred<Unit>()
        val releaseRead = CompletableDeferred<Unit>()
        var resetDispatched = false
        var resetCommitted = false
        val gateway = object : CloudRemoteGateway by base {
            override suspend fun updateAccountPreferences(
                apiBaseUrl: String, authorizationHeader: String, update: AccountPreferencesUpdate
            ): AccountPreferences {
                assertEquals(false, update.firstCardAdditionOnboardingCompleted)
                assertFalse(preferences.reconcileFirstCardAddition(staleRead, "user-1", CardAdditionGuidePreference(true, null)))
                resetDispatched = true
                throw IOException("Reset committed before the response was lost")
            }

            override suspend fun fetchCloudAccount(apiBaseUrl: String, authorizationHeader: String): CloudAccountSnapshot {
                assertTrue(resetDispatched)
                val response = base.fetchCloudAccount(apiBaseUrl, authorizationHeader)
                val captured = response.copy(preferences = response.preferences.copy(
                    firstCardAdditionOnboardingCompleted = !resetCommitted,
                    firstCardAdditionOnboardingReset = if (resetCommitted) reset else futureCutoff
                ))
                readStarted.complete(Unit)
                releaseRead.await()
                return captured
            }
        }
        try {
            environment.createCloudAccountRepository(gateway).updateFirstCardAdditionOnboardingCompleted(false)
            throw AssertionError("Expected the reset response to be lost")
        } catch (error: IOException) {
            assertEquals("Reset committed before the response was lost", error.message)
        }
        withTimeout(5_000) { readStarted.await() }
        assertTrue(preferences.hasPendingFirstCardAdditionRefresh(account))
        assertFalse(preferences.reconcileFirstCardAddition(staleRead, "user-1", CardAdditionGuidePreference(true, null)))
        releaseRead.complete(Unit)
        environment.awaitGuideRefreshes()
        assertTrue(preferences.hasPendingFirstCardAdditionRefresh(account))

        resetCommitted = true
        preferences.scheduleFirstCardAdditionRefresh(account) {
            gateway.fetchCloudAccount(account.apiBaseUrl, "Bearer token")
        }
        environment.awaitGuideRefreshes()
        val restored = CloudPreferencesStore(environment.context, environment.database)
        restored.hydrateCloudSettingsFromDatabase()
        assertFalse(preferences.hasPendingFirstCardAdditionRefresh(account))
        assertEquals(false, restored.observeAccountPreferences().first().firstCardAdditionOnboardingCompleted)
        cards.importSpreadsheetCards(workspaceId, listOf(CardImportText("New card", "Answer")), emptyList())
        val newCard = outbox.loadAllOutboxEntries(workspaceId).single { it.outboxEntryId != oldCard.outboxEntryId }
        outbox.updateOutboxPayload(newCard.outboxEntryId,
            JSONObject(newCard.payloadJson).put("createdAt", "2026-11-28T09:30:00.123457Z").toString())
        assertEquals(true, restored.observeAccountPreferences().first().firstCardAdditionOnboardingCompleted)
    }

    @Test
    fun guideRefreshRequestedAfterAnEmptyReadClearsTheNewDebt() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        environment.prepareLinkedCloudIdentity(workspaceId)
        val continuations = Channel<Runnable>(Channel.UNLIMITED)
        val dispatcher = object : CoroutineDispatcher() {
            override fun dispatch(context: CoroutineContext, block: Runnable) {
                check(continuations.trySend(block).isSuccess)
            }
        }
        val refreshJobs = SupervisorJob()
        val scope = CoroutineScope(refreshJobs + dispatcher)
        try {
            val preferences = CloudPreferencesStore(environment.context, environment.database, scope)
            preferences.hydrateCloudSettingsFromDatabase()
            val account = requireNotNull(preferences.firstCardAdditionAccount(
                preferences.currentServerConfiguration().apiBaseUrl, "user-1"
            ))
            val snapshot = createCloudAccountSnapshot("user-1", "user@example.com", emptyList())
            var oldCredentialReads = 0
            var renewedCredentialReads = 0
            assertFalse(preferences.hasPendingFirstCardAdditionRefresh(account))
            preferences.scheduleFirstCardAdditionRefresh(account) {
                oldCredentialReads++
                error("The retiring refresh's credentials are no longer valid.")
            }
            withTimeout(5_000) {
                continuations.receive().run()
                // Resume the refresh only after Room returned its empty result and a new debt was queued.
                val emptyRead = continuations.receive()
                preferences.markFirstCardAdditionRefreshPending(account)
                preferences.scheduleFirstCardAdditionRefresh(account) {
                    renewedCredentialReads++
                    snapshot.copy(preferences = snapshot.preferences.copy(firstCardAdditionOnboardingCompleted = true))
                }
                emptyRead.run()
                while (refreshJobs.children.any()) continuations.receive().run()
            }

            assertEquals(0, oldCredentialReads)
            assertEquals(1, renewedCredentialReads)
            assertFalse(preferences.hasPendingFirstCardAdditionRefresh(account))
            assertEquals(true, preferences.observeAccountPreferences().first().firstCardAdditionOnboardingCompleted)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun exactAckAndCursorSurviveCancelledGuideReadAndAnUnsupportedRetrySettlesDebt() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        environment.prepareLinkedCloudIdentity(workspaceId)
        val preferences = environment.cloudPreferencesStore
        val account = requireNotNull(preferences.firstCardAdditionAccount(preferences.currentServerConfiguration().apiBaseUrl, "user-1"))
        LocalCardsRepository(environment.database, preferences, environment.createSyncLocalStore())
            .importSpreadsheetCards(workspaceId, listOf(CardImportText("Question", "Answer")), emptyList())
        val operationId = environment.database.outboxDao().loadAllOutboxEntries(workspaceId).single().outboxEntryId
        val base = FakeCloudRemoteGateway.standard().also { it.registerLinkedWorkspace(workspaceId) }
        val accountReads = AtomicInteger()
        val refreshEntered = CompletableDeferred<Unit>()
        val releaseRefresh = CompletableDeferred<Unit>()
        val gateway = object : CloudRemoteGateway by base {
            override suspend fun fetchCloudAccount(apiBaseUrl: String, authorizationHeader: String): CloudAccountSnapshot {
                val snapshot = base.fetchCloudAccount(apiBaseUrl, authorizationHeader)
                val completed = when (accountReads.incrementAndGet()) {
                    1, 3 -> false
                    2 -> {
                        refreshEntered.complete(Unit)
                        releaseRefresh.await()
                        throw CancellationException("Guide read interrupted after content sync.")
                    }
                    else -> null
                }
                return snapshot.copy(preferences = snapshot.preferences.copy(firstCardAdditionOnboardingCompleted = completed))
            }

            override suspend fun pull(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemotePullResponse = RemotePullResponse(emptyList(), 42L, false, null)
        }

        withTimeout(5_000) { environment.createSyncRepository(gateway).syncNow() }
        withTimeout(5_000) { refreshEntered.await() }
        assertEquals(operationId, base.pushBodies.single().getJSONArray("operations").getJSONObject(0).getString("operationId"))
        assertEquals(0, environment.database.outboxDao().countOutboxEntriesForWorkspace(workspaceId))
        assertEquals("42", environment.database.syncStateDao().loadSyncState(workspaceId)?.lastSyncCursor)
        assertEquals(true, preferences.observeAccountPreferences().first().firstCardAdditionOnboardingCompleted)
        assertTrue(preferences.hasPendingFirstCardAdditionRefresh(account))
        preferences.scheduleFirstCardAdditionRefresh(account) { gateway.fetchCloudAccount(account.apiBaseUrl, "Bearer token") }
        releaseRefresh.complete(Unit)
        environment.awaitGuideRefreshes()
        assertEquals(2, accountReads.get())
        assertTrue(preferences.hasPendingFirstCardAdditionRefresh(account))

        withTimeout(5_000) { environment.createSyncRepository(gateway).syncNow() }
        environment.awaitGuideRefreshes()
        assertEquals(4, accountReads.get())
        assertEquals(1, base.pushBodies.size)
        assertFalse(preferences.hasPendingFirstCardAdditionRefresh(account))
        assertEquals(false, preferences.observeAccountPreferences().first().firstCardAdditionOnboardingCompleted)
    }

    @Test
    fun guideReadCannotCrossServerChangesOrUseAnotherUsersReply() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        environment.prepareLinkedCloudIdentity(workspaceId)
        val preferences = environment.cloudPreferencesStore
        val configuration = preferences.currentServerConfiguration()
        val account = requireNotNull(preferences.firstCardAdditionAccount(configuration.apiBaseUrl, "user-1"))
        preferences.reconcileFirstCardAddition(
            preferences.beginFirstCardAdditionRead(account), account.userId, CardAdditionGuidePreference(false, null)
        )
        preferences.markFirstCardAdditionRefreshPending(account)
        val readAccount = requireNotNull(preferences.firstCardAdditionAccount(configuration.apiBaseUrl, "user-1"))
        val entered = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val snapshot = createCloudAccountSnapshot("user-1", "user@example.com", emptyList())
        preferences.scheduleFirstCardAdditionRefresh(readAccount) {
            entered.complete(Unit)
            release.await()
            snapshot.copy(preferences = snapshot.preferences.copy(firstCardAdditionOnboardingCompleted = true))
        }
        withTimeout(5_000) { entered.await() }

        preferences.applyCustomServer(
            com.flashcardsopensourceapp.data.local.model.cloud.makeCustomCloudServiceConfiguration("https://custom.example")
        )
        assertNull(preferences.firstCardAdditionAccount(configuration.apiBaseUrl, "user-1"))
        preferences.resetToOfficialServer()
        release.complete(Unit)
        environment.awaitGuideRefreshes()
        val current = requireNotNull(preferences.firstCardAdditionAccount(configuration.apiBaseUrl, "user-1"))
        preferences.scheduleFirstCardAdditionRefresh(current) { snapshot.copy(userId = "another-user") }
        environment.awaitGuideRefreshes()
        assertEquals(false, preferences.observeAccountPreferences().first().firstCardAdditionOnboardingCompleted)
        assertTrue(preferences.hasPendingFirstCardAdditionRefresh(current))
    }

    @Test
    fun switchToCreateNewReplacesLocalWorkspaceWhenRemoteIsEmpty() = runBlocking {
        val initialLocalWorkspaceId = environment.requireLocalWorkspaceId()
        val createdWorkspace = createCloudWorkspaceSummary(
            workspaceId = "workspace-new",
            name = "Personal",
            createdAtMillis = 300L,
            isSelected = true
        )
        val remoteGateway = FakeCloudRemoteGateway.forCreatedWorkspace(
            createdWorkspace = createdWorkspace,
            bootstrapRemoteIsEmpty = true
        )
        environment.prepareLinkedCloudIdentity(localWorkspaceId = initialLocalWorkspaceId)
        remoteGateway.registerStudyForkSource(initialLocalWorkspaceId)
        val cardId = environment.seedWorkspaceData(initialLocalWorkspaceId)
        val active = "c18585bf-dee5-436a-bfcf-8c76c89c3435"
        val cancelled = "3a77c30f-63f7-4389-b44a-10b99d3b49bd"
        val state = environment.createSyncLocalStore().ensureSyncState(initialLocalWorkspaceId)
        environment.database.syncStateDao().insertSyncState(state.copy(lastReviewSequenceId = 2L))
        var historyReceived = false
        val repository = environment.createCloudAccountRepository(remoteGateway = object : CloudRemoteGateway by remoteGateway {
            override suspend fun pullReviewHistory(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteReviewHistoryPullResponse {
                if (workspaceId != initialLocalWorkspaceId) {
                    return remoteGateway.pullReviewHistory(apiBaseUrl, authorizationHeader, workspaceId, body)
                }
                assertEquals(0L, body.getLong("afterReviewSequenceId"))
                historyReceived = true
                val date = "2026-04-02T15:50:57.000Z"
                val events = listOf(active, cancelled).map {
                    RemoteReviewHistoryEvent(it, workspaceId, cardId, "another-device", it, 3, date, date, "UTC")
                }
                return RemoteReviewHistoryPullResponse(events, 2L, false)
            }

            override suspend fun pull(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemotePullResponse {
                val response = remoteGateway.pull(apiBaseUrl, authorizationHeader, workspaceId, body)
                if (workspaceId == initialLocalWorkspaceId && historyReceived &&
                    body.getJSONObject("study").getLong("afterCancellationSequenceId") == 0L
                ) {
                    val cancellation = JSONObject().put("actionId", cancelled).put("kind", "review_rating").put("sequenceId", 1)
                    requireNotNull(response.study).put("cancellations", JSONArray().put(cancellation))
                        .put("nextCancellationSequenceId", 1)
                }
                return response
            }
        })

        val linkedWorkspace = repository.completeLinkedWorkspaceTransition(CloudWorkspaceLinkSelection.CreateNew(name = "Spanish"))

        val events = remoteGateway.importReviewHistoryBodies.single().getJSONArray("reviewEvents")
        assertEquals(
            setOf("event-$initialLocalWorkspaceId", active),
            List(events.length()) { events.getJSONObject(it).getString("clientEventId") }.toSet()
        )
        assertEquals(createdWorkspace.workspaceId, linkedWorkspace.workspaceId)
        assertEquals("Spanish", linkedWorkspace.name)
        assertEquals(createdWorkspace.workspaceId, environment.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId)
        assertEquals(createdWorkspace.workspaceId, environment.cloudPreferencesStore.currentCloudSettings().linkedWorkspaceId)
        assertEquals(createdWorkspace.workspaceId, environment.database.workspaceDao().loadAnyWorkspace()?.workspaceId)
    }

    @Test
    fun renameTargetsCreatedLinkedWorkspaceAfterCreateNewTransition() = runBlocking {
        val initialLocalWorkspaceId = environment.requireLocalWorkspaceId()
        val createdWorkspace = createCloudWorkspaceSummary(
            workspaceId = "workspace-new",
            name = "Personal",
            createdAtMillis = 300L,
            isSelected = true
        )
        val remoteGateway = FakeCloudRemoteGateway.forCreatedWorkspace(
            createdWorkspace = createdWorkspace,
            bootstrapRemoteIsEmpty = true
        )
        var probes = 0
        var interruptedSync = false
        val repository = environment.createCloudAccountRepository(object : CloudRemoteGateway by remoteGateway {
            override suspend fun bootstrapPull(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteBootstrapPullResponse {
                if (workspaceId == createdWorkspace.workspaceId) {
                    if (++probes == 1) throw IOException("Probe interrupted")
                    if (!interruptedSync && body.getInt("limit") > 1) {
                        interruptedSync = true
                        throw IOException("Upload interrupted")
                    }
                }
                return remoteGateway.bootstrapPull(apiBaseUrl, authorizationHeader, workspaceId, body)
            }
        })

        environment.prepareLinkedCloudIdentity(localWorkspaceId = initialLocalWorkspaceId)
        remoteGateway.registerStudyForkSource(initialLocalWorkspaceId)
        environment.seedWorkspaceData(initialLocalWorkspaceId)
        val request = CloudWorkspaceLinkSelection.CreateNew(name = "Spanish")
        val failure = runCatching { repository.completeLinkedWorkspaceTransition(request) }.exceptionOrNull()
        assertEquals("Probe interrupted", failure?.message)
        val interrupted = runCatching { repository.completeLinkedWorkspaceTransition(request) }.exceptionOrNull()
        assertEquals("Upload interrupted", interrupted?.cause?.message)
        val selections = remoteGateway.selectWorkspaceCalls
        val blocked = runCatching {
            repository.completeLinkedWorkspaceTransition(CloudWorkspaceLinkSelection.Existing(initialLocalWorkspaceId))
        }.exceptionOrNull()
        assertTrue(blocked?.message.orEmpty().contains("pending upload"))
        assertEquals(selections, remoteGateway.selectWorkspaceCalls)
        assertEquals(1, environment.database.cardDao().loadCards(createdWorkspace.workspaceId).size)
        repository.completeLinkedWorkspaceTransition(request)
        assertEquals(1, remoteGateway.createWorkspaceCalls)

        val renamedWorkspace = repository.renameCurrentWorkspace(name = "Renamed Workspace")

        assertEquals(createdWorkspace.workspaceId, remoteGateway.renameWorkspaceIds.single())
        assertEquals("Renamed Workspace", renamedWorkspace.name)
        assertEquals("Renamed Workspace", environment.database.workspaceDao().loadAnyWorkspace()?.name)
    }

    @Test
    fun retainedCreateNewRejectsOccupiedWorkspaceBeforeSelectionAndKeepsOfflineEdits() = runBlocking {
        val source = environment.requireLocalWorkspaceId()
        val cardId = environment.seedWorkspaceData(source)
        val card = requireNotNull(environment.database.cardDao().loadCard(cardId))
        environment.createSyncLocalStore().enqueueCardUpsert(card, tags = emptyList(), affectsReviewSchedule = true)
        val edits = environment.database.outboxDao().loadAllOutboxEntries(source)
        assertTrue(edits.isNotEmpty())
        val gateway = FakeCloudRemoteGateway.forBootstrapPushScenario(listOf(false), emptyList())
        val repository = environment.createCloudAccountRepository(gateway)
        val context = repository.verifyCode(createOtpChallenge(email = "user@example.com"), "123456", onVerified = {})
        val destination = context.workspaces.single()
        val failure = runCatching {
            repository.completeSocialCloudLink(
                context, CloudWorkspaceLinkSelection.CreateNew(name = null), "saved-attempt", destination
            ) { throw AssertionError("Occupied workspace selected during sign-in retry.") }
        }.exceptionOrNull()
        assertTrue(failure is IllegalStateException && failure.message.orEmpty().contains("no longer empty"))
        assertEquals(0, gateway.selectWorkspaceCalls)
        assertEquals(0, gateway.createWorkspaceCalls)
        assertEquals(source, environment.requireLocalWorkspaceId())
        assertEquals(card, environment.database.cardDao().loadCard(cardId))
        assertEquals(1, environment.database.reviewLogDao().countReviewLogs(source))
        assertEquals(edits, environment.database.outboxDao().loadAllOutboxEntries(source))
        assertNull(environment.cloudPreferencesStore.loadCredentials())
    }

    @Test
    fun cloudLinkReplacesLocalShellAndKeepsRenameTargetAligned() = runBlocking {
        val linkedWorkspace = createCloudWorkspaceSummary(
            workspaceId = "workspace-linked",
            name = "Linked Workspace",
            createdAtMillis = 200L,
            isSelected = true
        )
        val remoteGateway = FakeCloudRemoteGateway.forAccountSnapshot(
            accountSnapshot = createCloudAccountSnapshot(
                userId = "user-1",
                email = "user@example.com",
                workspaces = listOf(linkedWorkspace)
            )
        )
        val repository = environment.createCloudAccountRepository(remoteGateway = remoteGateway)

        val linkContext = repository.verifyCode(
            challenge = createOtpChallenge(email = "user@example.com"),
            code = "123456",
            onVerified = { }
        )
        repository.completeCloudLink(
            linkContext = linkContext,
            selection = CloudWorkspaceLinkSelection.Existing(workspaceId = linkedWorkspace.workspaceId)
        )

        val renamedWorkspace = repository.renameCurrentWorkspace(name = "Renamed Linked Workspace")

        assertEquals(linkedWorkspace.workspaceId, environment.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId)
        assertEquals(linkedWorkspace.workspaceId, environment.cloudPreferencesStore.currentCloudSettings().linkedWorkspaceId)
        assertEquals(linkedWorkspace.workspaceId, environment.database.workspaceDao().loadAnyWorkspace()?.workspaceId)
        assertNotNull(environment.cloudPreferencesStore.loadCredentials())
        assertEquals(linkedWorkspace.workspaceId, remoteGateway.renameWorkspaceIds.single())
        assertEquals(listOf(linkedWorkspace.workspaceId, linkedWorkspace.workspaceId), remoteGateway.bootstrapPullWorkspaceIds)
        assertTrue(remoteGateway.bootstrapPullBodies.all { it.getBoolean("includeMediaAssets") })
        assertEquals("Renamed Linked Workspace", renamedWorkspace.name)
    }

    @Test
    fun transitionKeepsBlockedStateWhenInitialSyncBlocks() = runBlocking {
        val initialLocalWorkspaceId = environment.requireLocalWorkspaceId()
        val installationId = environment.cloudPreferencesStore.currentCloudSettings().installationId
        val remoteGateway = FakeCloudRemoteGateway.forBootstrapPushScenario(
            bootstrapRemoteIsEmptyResponses = listOf(true, true, true, true),
            bootstrapPushErrors = listOf(
                createWorkspaceForkRequiredErrorWithoutPublicConflictDetails(
                    path = "/sync/bootstrap",
                    requestId = "request-transition-bootstrap-1"
                )
            )
        )
        val repository = environment.createCloudAccountRepository(remoteGateway = remoteGateway)
        val expectedMessage =
            "Cloud sync bootstrap push is blocked for workspace 'workspace-remote': backend did not provide public sync conflict details for automatic local id recovery. Reference: request-transition-bootstrap-1"

        environment.prepareLinkedCloudIdentity(localWorkspaceId = initialLocalWorkspaceId)
        remoteGateway.registerStudyForkSource(initialLocalWorkspaceId)

        try {
            repository.completeLinkedWorkspaceTransition(
                selection = CloudWorkspaceLinkSelection.Existing(workspaceId = "workspace-remote")
            )
            throw AssertionError("Expected linked workspace transition to fail when initial sync becomes blocked.")
        } catch (error: IllegalStateException) {
            assertTrue(error.message?.contains(expectedMessage) == true)
        }

        val persistedSyncState = requireNotNull(
            environment.database.syncStateDao().loadSyncState(workspaceId = "workspace-remote")
        ) {
            "Expected persisted sync state for workspace 'workspace-remote'."
        }
        val recreatedRepository = environment.createSyncRepository(remoteGateway = FakeCloudRemoteGateway.standard())
        val recreatedStatus = recreatedRepository.observeSyncStatus().first().status

        assertEquals(CloudAccountState.LINKED, environment.cloudPreferencesStore.currentCloudSettings().cloudState)
        assertEquals("workspace-remote", environment.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId)
        assertEquals("workspace-remote", environment.cloudPreferencesStore.currentCloudSettings().linkedWorkspaceId)
        assertEquals(installationId, persistedSyncState.blockedInstallationId)
        assertEquals(expectedMessage, persistedSyncState.lastSyncError)
        assertNotNull(environment.cloudPreferencesStore.loadCredentials())
        assertTrue(recreatedStatus is SyncStatus.Blocked)
        assertEquals(expectedMessage, (recreatedStatus as SyncStatus.Blocked).message)
    }

    @Test
    fun switchLinkedWorkspaceWaitsForForegroundSyncToFinish() = runBlocking {
        val initialLocalWorkspaceId = environment.requireLocalWorkspaceId()
        val fetchEntered = CompletableDeferred<Unit>()
        val releaseFetch = CompletableDeferred<Unit>()
        val remoteGateway = FakeCloudRemoteGateway.forBlockingFetch(
            onFetchCloudAccountEntered = fetchEntered,
            blockFetchCloudAccount = releaseFetch
        )
        val cloudRepository = environment.createCloudAccountRepository(remoteGateway = remoteGateway)
        val syncRepository = environment.createSyncRepository(remoteGateway = remoteGateway)

        environment.prepareLinkedCloudIdentity(localWorkspaceId = initialLocalWorkspaceId)
        remoteGateway.registerStudyForkSource(initialLocalWorkspaceId)

        val syncJob = launch {
            syncRepository.syncNow()
        }
        fetchEntered.await()

        val switchJob = launch {
            cloudRepository.switchLinkedWorkspace(CloudWorkspaceLinkSelection.CreateNew(name = "Spanish"))
        }

        assertEquals(0, remoteGateway.createWorkspaceCalls)

        releaseFetch.complete(Unit)
        switchJob.join()
        syncJob.join()

        assertEquals(1, remoteGateway.createWorkspaceCalls)
        assertEquals(
            remoteGateway.createdWorkspaceId,
            environment.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId
        )
    }
}

private fun createWorkspaceForkRequiredErrorWithoutPublicConflictDetails(
    path: String,
    requestId: String
): CloudRemoteException {
    return CloudRemoteException(
        message = "Cloud request failed with status 409 for $path",
        statusCode = 409,
        responseBody = JSONObject()
            .put("code", syncWorkspaceForkRequiredErrorCode)
            .put("requestId", requestId)
            .toString(),
        errorCode = syncWorkspaceForkRequiredErrorCode,
        requestId = requestId,
        syncConflict = null,
        androidObservationAlreadyCaptured = false
    )
}


private fun guideTestResponse(request: Request, status: Int, json: JSONObject): Response =
    Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(status)
        .message("Guide contract fixture").body(json.toString().toResponseBody()).build()

private fun guideTestMeResponse(workspaceId: String, completed: Boolean): JSONObject =
    JSONObject().put("userId", "user-1").put("selectedWorkspaceId", workspaceId)
        .put("profile", JSONObject().put("email", "user@example.com"))
        .put("preferences", JSONObject()
            .put("accentColor", "#FF8000").put("theme", "dark").put("followSystemAppearance", false)
            .put("reviewReactionAnimationsEnabled", true).put("aiChatSuggestionsEnabled", true)
            .put("aiChatSuggestionsRevision", JSONObject.NULL)
            .put("firstReviewOnboardingCompleted", false)
            .put("firstCardAdditionOnboardingCompleted", completed).put("firstCardAdditionOnboardingResetAt", JSONObject.NULL))
