package com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace

import android.content.Context
import android.database.sqlite.SQLiteConstraintException
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.withTransaction
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapPullResponse
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceDeletePreview
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceDeleteResult
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkSelection
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.CloudIdentityTestEnvironment
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.FakeCloudRemoteGateway
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.clearCloudAndAiPreferences
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createCloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.support.makeNewReviewOrderingCardEntity
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

private const val replacementId = "selected-replacement"
private const val otherId = "other-workspace"
private const val cardId = "local-card"
private val replacement = CloudWorkspaceSummary(replacementId, "Replacement", 300L, true)

@RunWith(AndroidJUnit4::class)
class DeletedWorkspaceReplacementContractTest {
    private lateinit var context: Context
    private lateinit var environment: CloudIdentityTestEnvironment
    private lateinit var deletedWorkspaceId: String
    private val databaseName = "workspace-replacement-${UUID.randomUUID()}"
    private val beforeSettingsWrite = CompletableDeferred<Unit>()
    private val releaseSettingsWrite = CountDownLatch(1)
    @Volatile private var pauseReplacementSettingsWrite = false

    @Before
    fun setUp() = runBlocking {
        context = ApplicationProvider.getApplicationContext()
        clearCloudAndAiPreferences(context)
        val database = Room.databaseBuilder(context, AppDatabase::class.java, databaseName)
            .setJournalMode(RoomDatabase.JournalMode.WRITE_AHEAD_LOGGING)
            .setQueryCallback(
                RoomDatabase.QueryCallback { sql, args ->
                    if (pauseReplacementSettingsWrite &&
                        sql.startsWith("INSERT OR REPLACE INTO `app_local_settings`") &&
                        replacementId in args
                    ) {
                        beforeSettingsWrite.complete(Unit)
                        check(releaseSettingsWrite.await(5, TimeUnit.SECONDS)) { "Timed out waiting for the strict reader." }
                    }
                },
                Executor { command -> command.run() }
            )
            .build()
        environment = CloudIdentityTestEnvironment.open(context, database)
        deletedWorkspaceId = environment.requireLocalWorkspaceId()
        environment.prepareLinkedCloudIdentity(deletedWorkspaceId)
    }

    @After
    fun tearDown() {
        try {
            environment.close()
        } finally {
            context.deleteDatabase(databaseName)
        }
    }

    @Test
    fun replacementCommitsBeforeReadersAndBootstrapSeeIt(): Unit = runBlocking {
        withTimeout(10_000) {
            seedReviewedCard()
            val database = environment.database
            val stalePreferences = environment.cloudPreferencesStore
            val bootstrapEntered = CompletableDeferred<String>()
            val finishBootstrap = CompletableDeferred<Unit>()
            val base = linkedWorkspaceGateway()
            val remote = object : CloudRemoteGateway by deleteGateway(base) {
                override suspend fun bootstrapPull(
                    apiBaseUrl: String,
                    authorizationHeader: String,
                    workspaceId: String,
                    body: JSONObject
                ): RemoteBootstrapPullResponse {
                    bootstrapEntered.complete(workspaceId)
                    finishBootstrap.await()
                    return base.bootstrapPull(apiBaseUrl, authorizationHeader, workspaceId, body)
                }
            }
            val runtime = environment.createRestartedCloudAccountRuntime(remote)
            val observed = Channel<String?>(Channel.UNLIMITED)
            launch {
                observeCurrentWorkspace(database, stalePreferences).take(2).collect { workspace ->
                    observed.send(workspace?.workspaceId)
                }
            }
            assertEquals(deletedWorkspaceId, observed.receive())
            val published = async(Dispatchers.Unconfined, start = CoroutineStart.UNDISPATCHED) {
                runtime.syncLocalStore.observeReviewHistoryChangedEvents().map { event ->
                    event.workspaceIds to runtime.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId
                }.first()
            }
            pauseReplacementSettingsWrite = true
            val deletion = async {
                runtime.repository.deleteCurrentWorkspace(expectedWorkspaceId = deletedWorkspaceId, confirmationText = "Personal")
            }
            try {
                withTimeout(3_000) {
                    beforeSettingsWrite.await()
                    assertEquals(deletedWorkspaceId, loadCurrentWorkspaceOrNull(database, stalePreferences)?.workspaceId)
                    assertPersistedSelection(deletedWorkspaceId)
                    assertFalse(bootstrapEntered.isCompleted)
                }
            } finally {
                releaseSettingsWrite.countDown()
            }

            assertEquals(replacementId, bootstrapEntered.await())
            assertEquals(replacementId, observed.receive())
            assertEquals(deletedWorkspaceId, stalePreferences.currentCloudSettings().activeWorkspaceId)
            assertEquals(replacementId, loadCurrentWorkspaceOrNull(database, stalePreferences)?.workspaceId)
            assertEquals(setOf(deletedWorkspaceId) to replacementId, published.await())
            assertPersistedSelection(replacementId)
            assertNull(database.cardDao().loadCard(cardId))
            finishBootstrap.complete(Unit)
            assertEquals(replacementId, deletion.await().workspace.workspaceId)
            assertTrue(database.syncStateDao().loadSyncState(replacementId)?.hasHydratedHotState == true)
        }
    }

    @Test
    fun failedSettingsWriteRollsBackShellAndReviewHistory(): Unit = runBlocking {
        withTimeout(10_000) {
            seedReviewedCard()
            val remote = linkedWorkspaceGateway()
            val runtime = environment.createRestartedCloudAccountRuntime(deleteGateway(remote))
            val database = environment.database
            rejectReplacementSettingsWrite()
            val historyEvent = async(Dispatchers.Unconfined, start = CoroutineStart.UNDISPATCHED) {
                runtime.syncLocalStore.observeReviewHistoryChangedEvents().first()
            }

            val failure = runCatching {
                runtime.repository.deleteCurrentWorkspace(expectedWorkspaceId = deletedWorkspaceId, confirmationText = "Personal")
            }.exceptionOrNull()
            assertTrue(failure is SQLiteConstraintException)
            assertTrue(failure?.message?.contains("replacement settings rejected") == true)
            assertPersistedSelection(deletedWorkspaceId)
            assertEquals(deletedWorkspaceId, runtime.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId)
            assertEquals(deletedWorkspaceId, loadCurrentWorkspaceOrNull(database, runtime.cloudPreferencesStore)?.workspaceId)
            assertEquals(deletedWorkspaceId, database.cardDao().loadCard(cardId)?.workspaceId)
            assertEquals(1, database.reviewLogDao().countReviewLogs())
            assertFalse(historyEvent.isCompleted)
            historyEvent.cancel()
            assertTrue(remote.bootstrapPullWorkspaceIds.isEmpty())
        }
    }

    @Test
    fun retryWithTheOriginalDeletePreviewNeverSendsASecondDelete(): Unit = runBlocking {
        withTimeout(10_000) {
            val base = linkedWorkspaceGateway()
            val deleteRequests = mutableListOf<String>()
            val bootstrapFailure = IllegalStateException("Replacement bootstrap unavailable.")
            val remote = object : CloudRemoteGateway by base {
                override suspend fun loadWorkspaceDeletePreview(
                    apiBaseUrl: String,
                    bearerToken: String,
                    workspaceId: String
                ): CloudWorkspaceDeletePreview {
                    return CloudWorkspaceDeletePreview(workspaceId, "Personal", 0, "DELETE", false)
                }

                override suspend fun deleteWorkspace(
                    apiBaseUrl: String,
                    bearerToken: String,
                    workspaceId: String,
                    confirmationText: String
                ): CloudWorkspaceDeleteResult {
                    assertEquals("DELETE", confirmationText)
                    deleteRequests += workspaceId
                    return CloudWorkspaceDeleteResult(true, workspaceId, 0, replacement)
                }

                override suspend fun bootstrapPull(
                    apiBaseUrl: String,
                    authorizationHeader: String,
                    workspaceId: String,
                    body: JSONObject
                ): RemoteBootstrapPullResponse {
                    assertEquals(replacementId, workspaceId)
                    throw bootstrapFailure
                }
            }
            val repository = environment.createCloudAccountRepository(remote)
            val deletePreview = repository.loadCurrentWorkspaceDeletePreview()
            assertEquals(deletedWorkspaceId, deletePreview.workspaceId)
            val failure = runCatching {
                repository.deleteCurrentWorkspace(deletePreview.workspaceId, deletePreview.confirmationText)
            }.exceptionOrNull()
            assertEquals(bootstrapFailure, failure?.cause)
            assertPersistedSelection(replacementId)
            assertEquals(
                replacementId,
                loadCurrentWorkspaceOrNull(environment.database, environment.cloudPreferencesStore)?.workspaceId
            )
            val accountReadsBeforeRetry = base.fetchCloudAccountCalls

            val retryFailure = runCatching {
                repository.deleteCurrentWorkspace(deletePreview.workspaceId, deletePreview.confirmationText)
            }.exceptionOrNull()
            assertEquals(listOf(deletedWorkspaceId), deleteRequests)
            assertEquals(accountReadsBeforeRetry, base.fetchCloudAccountCalls)
            assertTrue(retryFailure?.message?.contains("Open a new delete preview.") == true)
            assertPersistedSelection(replacementId)
        }
    }

    @Test
    fun replacementUsesTheLegacySelectionRestoredAtStartup(): Unit = runBlocking {
        withTimeout(10_000) {
            val database = environment.database
            val installationId = environment.cloudPreferencesStore.currentCloudSettings().installationId
            database.appLocalSettingsDao().deleteAllSettings()
            val legacyPreferences = CloudPreferencesStore(environment.context, database)
            database.withTransaction {
                assertEquals(deletedWorkspaceId, loadCurrentWorkspaceOrNull(database, legacyPreferences)?.workspaceId)
            }
            environment.cloudPreferencesStore.hydrateCloudSettingsFromDatabase()
            assertPersistedSelection(deletedWorkspaceId)

            val remote = linkedWorkspaceGateway()
            val repository = environment.createCloudAccountRepository(deleteGateway(remote))
            repository.deleteCurrentWorkspace(expectedWorkspaceId = deletedWorkspaceId, confirmationText = "Personal")

            assertPersistedSelection(replacementId)
            assertEquals(installationId, database.appLocalSettingsDao().loadSettings()?.installationId)
            assertEquals(listOf(replacementId), remote.bootstrapPullWorkspaceIds)
        }
    }

    @Test
    fun syncRepairsAnInterruptedReplacementAndPreservesItsCard(): Unit = runBlocking {
        withTimeout(10_000) {
            installShellWithoutSelection(replacementId)
            val failure = runCatching {
                loadCurrentWorkspaceOrNull(environment.database, environment.cloudPreferencesStore)
            }.exceptionOrNull()
            assertTrue(failure?.message?.contains("activeWorkspaceId '$deletedWorkspaceId' does not exist") == true)
            syncAndAssertRepaired()
        }
    }

    @Test
    fun syncRepairsTheSelectionAfterAnOlderStartupMovedOnlyTheActiveId(): Unit = runBlocking {
        withTimeout(10_000) {
            installShellWithoutSelection(replacementId)
            environment.cloudPreferencesStore.updateActiveWorkspaceId(replacementId)
            val repository = environment.createCloudAccountRepository(replacementGateway())
            val deleteFailure = runCatching {
                repository.deleteCurrentWorkspace(expectedWorkspaceId = replacementId, confirmationText = "Replacement")
            }.exceptionOrNull()
            assertTrue(deleteFailure?.message?.contains("Sync the current linked account before deleting") == true)
            syncAndAssertRepaired()
        }
    }

    @Test
    fun syncDoesNotTreatAnUnselectedLocalShellAsAnInterruptedReplacement(): Unit = runBlocking {
        withTimeout(10_000) {
            installShellWithoutSelection(otherId)
            val remote = replacementGateway()

            val failure = runCatching { environment.createSyncRepository(remote).syncNow() }.exceptionOrNull()
            assertTrue(failure?.message?.contains("before replacing deleted workspace '$deletedWorkspaceId'") == true)
            assertPersistedSelection(deletedWorkspaceId)
            assertEquals(otherId, environment.database.cardDao().loadCard(cardId)?.workspaceId)
            assertTrue(remote.bootstrapPullWorkspaceIds.isEmpty())
        }
    }

    @Test
    fun failedSwitchSettingsWriteRollsBackTheWorkspaceFork(): Unit = runBlocking {
        withTimeout(10_000) {
            seedReviewedCard()
            val remote = switchGateway(setOf(replacementId), remoteIsEmpty = true)
            remote.registerStudyForkSource(deletedWorkspaceId)
            val database = environment.database
            rejectReplacementSettingsWrite()
            val repository = environment.createCloudAccountRepository(remote)

            val failure = runCatching {
                repository.switchLinkedWorkspace(CloudWorkspaceLinkSelection.Existing(replacementId, discardDemoOnly = false))
            }.exceptionOrNull()
            assertTrue(failure is SQLiteConstraintException)
            assertTrue(failure?.message?.contains("replacement settings rejected") == true)
            assertEquals(1, remote.selectWorkspaceCalls)
            assertPersistedSelection(deletedWorkspaceId)
            assertEquals(deletedWorkspaceId, environment.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId)
            assertEquals(deletedWorkspaceId, loadCurrentWorkspaceOrNull(database, environment.cloudPreferencesStore)?.workspaceId)
            assertEquals(listOf(deletedWorkspaceId), database.workspaceDao().loadWorkspaces().map { it.workspaceId })
            assertEquals(deletedWorkspaceId, database.cardDao().loadCard(cardId)?.workspaceId)
            assertEquals(1, database.reviewLogDao().countReviewLogs())
            assertEquals(listOf(replacementId, replacementId), remote.bootstrapPullWorkspaceIds)
        }
    }

    @Test
    fun syncRepairsALegacyInterruptedSwitchWhileTheOldWorkspaceIsStillListed(): Unit = runBlocking {
        withTimeout(10_000) {
            installShellWithoutSelection(replacementId)
            val remote = switchGateway(setOf(replacementId), remoteIsEmpty = true)

            environment.createCloudGuestSessionCoordinator(remote).reconcilePersistedCloudStateForStartup()
            assertPersistedSelection(deletedWorkspaceId)
            environment.createSyncRepository(remote).syncNow()

            assertPersistedSelection(replacementId)
            assertEquals(replacementId, loadCurrentWorkspaceOrNull(environment.database, environment.cloudPreferencesStore)?.workspaceId)
            assertEquals(replacementId, environment.database.cardDao().loadCard(cardId)?.workspaceId)
            assertEquals(listOf(replacementId), remote.bootstrapPullWorkspaceIds)
        }
    }

    @Test
    fun syncLeavesAnInterruptedSwitchUntouchedWithoutAnExactServerSelection(): Unit = runBlocking {
        withTimeout(10_000) {
            installShellWithoutSelection(replacementId)
            val selectionCases = listOf(
                setOf(deletedWorkspaceId),
                setOf(otherId),
                emptySet(),
                setOf(deletedWorkspaceId, replacementId)
            )
            for (selectedIds in selectionCases) {
                val remote = switchGateway(selectedIds, remoteIsEmpty = true)

                val failure = runCatching { environment.createSyncRepository(remote).syncNow() }.exceptionOrNull()

                assertTrue(failure?.message?.contains("Linked sync requires local workspace '$deletedWorkspaceId'") == true)
                assertPersistedSelection(deletedWorkspaceId)
                assertEquals(replacementId, environment.database.cardDao().loadCard(cardId)?.workspaceId)
                assertTrue(remote.syncRequestEvents.isEmpty())
            }
        }
    }

    @Test
    fun syncKeepsTheCompletedSwitchWhenTheServerSelectsAnotherWorkspace(): Unit = runBlocking {
        withTimeout(10_000) {
            seedReviewedCard()
            val remote = switchGateway(setOf(replacementId), remoteIsEmpty = false)
            val runtime = environment.createRestartedCloudAccountRuntime(remote)
            val historyEvent = async(Dispatchers.Unconfined, start = CoroutineStart.UNDISPATCHED) {
                runtime.syncLocalStore.observeReviewHistoryChangedEvents().map { event ->
                    event.workspaceIds to runtime.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId
                }.first()
            }

            val workspace = runtime.repository.switchLinkedWorkspace(
                CloudWorkspaceLinkSelection.Existing(replacementId, discardDemoOnly = false)
            )
            assertEquals(replacementId, workspace.workspaceId)
            assertPersistedSelection(replacementId)
            assertEquals(setOf(deletedWorkspaceId) to replacementId, historyEvent.await())
            assertEquals(listOf(replacementId, replacementId, replacementId), remote.bootstrapPullWorkspaceIds)

            val changedServerSelection = switchGateway(setOf(otherId), remoteIsEmpty = false)
            environment.cloudPreferencesStore.hydrateCloudSettingsFromDatabase()
            environment.createSyncRepository(changedServerSelection).syncNow()

            assertPersistedSelection(replacementId)
            assertEquals(replacementId, loadCurrentWorkspaceOrNull(environment.database, environment.cloudPreferencesStore)?.workspaceId)
            assertTrue("pull" in changedServerSelection.syncRequestEvents)
        }
    }

    private fun rejectReplacementSettingsWrite() {
        environment.database.openHelper.writableDatabase.execSQL(
            """
            CREATE TRIGGER reject_replacement BEFORE INSERT ON app_local_settings
            WHEN NEW.activeWorkspaceId = '$replacementId'
            BEGIN SELECT RAISE(ABORT, 'replacement settings rejected'); END
            """.trimIndent()
        )
    }

    private fun switchGateway(selectedIds: Set<String>, remoteIsEmpty: Boolean): FakeCloudRemoteGateway =
        FakeCloudRemoteGateway.forBootstrapPushScenario(
            accountSnapshot = createCloudAccountSnapshot(
                userId = "user-1",
                email = "user@example.com",
                workspaces = listOf(
                    CloudWorkspaceSummary(deletedWorkspaceId, "Personal", 100L, deletedWorkspaceId in selectedIds),
                    replacement.copy(isSelected = replacementId in selectedIds),
                    CloudWorkspaceSummary(otherId, "Other", 400L, otherId in selectedIds)
                )
            ),
            bootstrapRemoteIsEmptyResponses = listOf(remoteIsEmpty),
            bootstrapPushErrors = emptyList()
        )

    private fun linkedWorkspaceGateway(): FakeCloudRemoteGateway =
        FakeCloudRemoteGateway.standard().also { it.registerLinkedWorkspace(deletedWorkspaceId) }

    private fun deleteGateway(base: CloudRemoteGateway): CloudRemoteGateway =
        object : CloudRemoteGateway by base {
            override suspend fun deleteWorkspace(
                apiBaseUrl: String,
                bearerToken: String,
                workspaceId: String,
                confirmationText: String
            ): CloudWorkspaceDeleteResult {
                assertEquals(deletedWorkspaceId, workspaceId)
                return CloudWorkspaceDeleteResult(true, workspaceId, 1, replacement)
            }
        }

    private fun replacementGateway(): FakeCloudRemoteGateway =
        FakeCloudRemoteGateway.forAccountSnapshot(
            createCloudAccountSnapshot(
                userId = "user-1",
                email = "user@example.com",
                workspaces = listOf(replacement, CloudWorkspaceSummary(otherId, "Other", 400L, false))
            )
        )

    private suspend fun syncAndAssertRepaired() {
        val remote = replacementGateway()
        environment.createSyncRepository(remote).syncNow()
        assertPersistedSelection(replacementId)
        assertEquals(replacementId, environment.database.cardDao().loadCard(cardId)?.workspaceId)
        assertEquals(listOf(replacementId), remote.bootstrapPullWorkspaceIds)
    }

    private suspend fun assertPersistedSelection(expectedId: String) {
        val settings = requireNotNull(environment.database.appLocalSettingsDao().loadSettings())
        assertEquals(expectedId, settings.linkedWorkspaceId)
        assertEquals(expectedId, settings.activeWorkspaceId)
    }

    private suspend fun installShellWithoutSelection(workspaceId: String) {
        environment.database.withTransaction {
            environment.database.workspaceDao().deleteWorkspace(deletedWorkspaceId)
            environment.createWorkspaceShell(workspaceId = workspaceId, createdAtMillis = 300L)
            seedCard(workspaceId)
        }
    }

    private suspend fun seedCard(workspaceId: String) {
        environment.database.cardDao().insertCard(makeNewReviewOrderingCardEntity(cardId, workspaceId, 100L, 100L))
    }

    private suspend fun seedReviewedCard() {
        seedCard(deletedWorkspaceId)
        environment.database.reviewLogDao().insertReviewLog(
            ReviewLogEntity(
                reviewLogId = "review-1",
                workspaceId = deletedWorkspaceId,
                cardId = cardId,
                replicaId = "replica-1",
                clientEventId = "review-1",
                rating = ReviewRating.GOOD,
                reviewedAtMillis = 200L,
                reviewedAtServerIso = "2026-03-27T19:05:00Z",
                reviewedTimeZone = null
            )
        )
    }
}
