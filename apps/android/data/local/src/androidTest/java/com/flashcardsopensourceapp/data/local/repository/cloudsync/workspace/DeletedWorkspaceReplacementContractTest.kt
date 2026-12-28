package com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace

import android.content.Context
import android.database.sqlite.SQLiteConstraintException
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.withTransaction
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapPullResponse
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapPushResponse
import com.flashcardsopensourceapp.data.local.cloud.sync.LocalOutboxWritesBlockedException
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.MediaAssetEntity
import com.flashcardsopensourceapp.data.local.database.entities.MediaTransferQueueEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.model.cards.CardDraft
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceDeletePreview
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceDeleteResult
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkSelection
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.model.media.MediaTransferKind
import com.flashcardsopensourceapp.data.local.model.media.MediaTransferStatus
import com.flashcardsopensourceapp.data.local.model.media.managedImageMarkdownReference
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.model.sync.CloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.repository.cards.LocalCardsRepository
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.CloudIdentityTestEnvironment
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.FakeCloudRemoteGateway
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.clearCloudAndAiPreferences
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createCloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.support.makeNewReviewOrderingCardEntity
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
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
    fun missingReplacementBootstrapsTheFreshServerSelectionWithoutRepeatingDeletion() =
        verifyMissingReplacement(MissingAt.PULL)

    @Test
    fun missingReplacementDuringSettingsPushRecoversWithoutRepeatingDeletion() =
        verifyMissingReplacement(MissingAt.SETTINGS_PUSH)

    private enum class MissingAt { PULL, SETTINGS_PUSH }

    private fun verifyMissingReplacement(missingAt: MissingAt): Unit = runBlocking {
        withTimeout(10_000) {
            val base = linkedWorkspaceGateway()
            val cards = LocalCardsRepository(
                environment.database, environment.cloudPreferencesStore, environment.createSyncLocalStore()
            )
            val missing = CloudRemoteException("Workspace missing.", 404, null, "WORKSPACE_NOT_FOUND", null, null, false)
            val successor = CloudWorkspaceSummary(otherId, "Survivor", 400L, true)
            val deleteRequests = mutableListOf<String>()
            val bootstrapRequests = mutableListOf<String>()
            val pushRequests = mutableListOf<String>()
            val remote = object : CloudRemoteGateway by base {
                override suspend fun fetchCloudAccount(apiBaseUrl: String, authorizationHeader: String): CloudAccountSnapshot {
                    val snapshot = base.fetchCloudAccount(apiBaseUrl, authorizationHeader)
                    if (bootstrapRequests.isEmpty()) return snapshot
                    val edit = runCatching { cards.createCard(CardDraft("During recovery", "Answer", emptyList())) }
                    assertTrue(edit.exceptionOrNull() is LocalOutboxWritesBlockedException)
                    return snapshot.copy(workspaces = listOf(
                        CloudWorkspaceSummary("unselected", "Unselected", 200L, false),
                        successor
                    ))
                }

                override suspend fun deleteWorkspace(
                    apiBaseUrl: String,
                    bearerToken: String,
                    workspaceId: String,
                    confirmationText: String
                ): CloudWorkspaceDeleteResult {
                    deleteRequests += workspaceId
                    return CloudWorkspaceDeleteResult(true, workspaceId, 1, replacement)
                }

                override suspend fun bootstrapPull(
                    apiBaseUrl: String,
                    authorizationHeader: String,
                    workspaceId: String,
                    body: JSONObject
                ): RemoteBootstrapPullResponse {
                    bootstrapRequests += workspaceId
                    assertPersistedSelection(workspaceId)
                    if (workspaceId == replacementId && missingAt == MissingAt.PULL) throw missing
                    return base.bootstrapPull(apiBaseUrl, authorizationHeader, workspaceId, body)
                }

                override suspend fun bootstrapPush(
                    apiBaseUrl: String,
                    authorizationHeader: String,
                    workspaceId: String,
                    body: JSONObject
                ): RemoteBootstrapPushResponse {
                    pushRequests += workspaceId
                    val entries = body.getJSONArray("entries")
                    assertEquals(1, entries.length())
                    assertEquals("workspace_scheduler_settings", entries.getJSONObject(0).getString("entityType"))
                    val state = requireNotNull(environment.database.syncStateDao().loadSyncState(workspaceId))
                    assertFalse(state.pendingReviewHistoryImport)
                    if (workspaceId == replacementId) throw missing
                    return base.bootstrapPush(apiBaseUrl, authorizationHeader, workspaceId, body)
                }
            }

            val result = environment.createCloudAccountRepository(remote).deleteCurrentWorkspace(
                expectedWorkspaceId = deletedWorkspaceId, confirmationText = "Personal"
            )

            assertEquals(CloudWorkspaceDeleteResult(true, deletedWorkspaceId, 1, successor), result)
            assertEquals(listOf(deletedWorkspaceId), deleteRequests)
            assertEquals(2, base.fetchCloudAccountCalls)
            assertEquals(listOf(replacementId, otherId), bootstrapRequests)
            assertEquals(
                if (missingAt == MissingAt.PULL) listOf(otherId) else listOf(replacementId, otherId),
                pushRequests
            )
            assertPersistedSelection(otherId)
            assertEquals(otherId, environment.requireLocalWorkspaceId())
            assertTrue(environment.database.syncStateDao().loadSyncState(otherId)?.hasHydratedHotState == true)
        }
    }

    @Test
    fun syncAfterRestartRecoversFromCancelledReplacementSettingsPush(): Unit = runBlocking {
        withTimeout(10_000) {
            val cancellation = CancellationException("Interrupted settings upload.")
            val base = FakeCloudRemoteGateway.forBootstrapPushScenario(listOf(true), listOf(cancellation))
            base.registerLinkedWorkspace(deletedWorkspaceId)
            val failure = runCatching {
                environment.createCloudAccountRepository(deleteGateway(base))
                    .deleteCurrentWorkspace(deletedWorkspaceId, "Personal")
            }.exceptionOrNull()

            assertTrue(failure is CancellationException)
            assertEquals(cancellation.message, failure?.message)
            assertEquals(1, base.fetchCloudAccountCalls)
            assertEquals(listOf(replacementId), base.bootstrapPullWorkspaceIds)
            val entries = base.bootstrapPushBodies.single().getJSONArray("entries")
            assertEquals(1, entries.length())
            assertEquals("workspace_scheduler_settings", entries.getJSONObject(0).getString("entityType"))

            environment.closeRuntime()
            environment = CloudIdentityTestEnvironment.open(
                context, Room.databaseBuilder(context, AppDatabase::class.java, databaseName).build()
            )
            assertPersistedSelection(replacementId)
            val state = requireNotNull(environment.database.syncStateDao().loadSyncState(replacementId))
            assertFalse(state.pendingReviewHistoryImport)
            val remote = survivorGateway()
            environment.createSyncRepository(remote).syncNow()

            assertEquals(1, remote.fetchCloudAccountCalls)
            assertEquals(listOf(otherId), remote.bootstrapPullWorkspaceIds)
            assertEquals(1, remote.bootstrapPushBodies.size)
            assertPersistedSelection(otherId)
            assertTrue(environment.database.syncStateDao().loadSyncState(otherId)?.hasHydratedHotState == true)
        }
    }

    @Test
    fun syncKeepsAnInterruptedCardAndHistoryImportWhenTheWorkspaceDisappears(): Unit = runBlocking {
        withTimeout(10_000) {
            seedReviewedCard()
            val interrupted = FakeCloudRemoteGateway.forBootstrapPushScenario(
                listOf(true), listOf(CancellationException("Interrupted card upload."))
            )
            interrupted.registerLinkedWorkspace(deletedWorkspaceId)
            val cancellation = runCatching { environment.createSyncRepository(interrupted).syncNow() }.exceptionOrNull()
            assertTrue(cancellation is CancellationException)
            val database = environment.database
            assertTrue(requireNotNull(database.syncStateDao().loadSyncState(deletedWorkspaceId)).pendingReviewHistoryImport)

            val remote = replacementGateway()
            val failure = runCatching { environment.createSyncRepository(remote).syncNow() }.exceptionOrNull()

            assertTrue(failure?.message?.contains("pending upload") == true)
            assertPersistedSelection(deletedWorkspaceId)
            assertTrue(requireNotNull(database.syncStateDao().loadSyncState(deletedWorkspaceId)).pendingReviewHistoryImport)
            assertEquals(deletedWorkspaceId, database.cardDao().loadCard(cardId)?.workspaceId)
            assertEquals(1, database.reviewLogDao().countReviewLogs(deletedWorkspaceId))
            assertTrue(remote.bootstrapPullWorkspaceIds.isEmpty())
        }
    }

    @Test
    fun syncKeepsFailedUploadReferencedByALiveCardAfterTheOutboxDrains(): Unit = runBlocking {
        withTimeout(10_000) {
            environment.createCloudAccountRepository(deleteGateway(linkedWorkspaceGateway()))
                .deleteCurrentWorkspace(deletedWorkspaceId, "Personal")
            val database = environment.database
            val asset = MediaAssetEntity(
                mediaAssetId = "photo", workspaceId = replacementId, mimeType = "image/png", sizeBytes = 32L,
                sha256 = "a".repeat(64), sourceUrl = null, createdAtMillis = 400L, clientUpdatedAtMillis = 400L,
                lastModifiedByReplicaId = "replica", lastOperationId = "photo-upload", updatedAtMillis = 400L,
                deletedAtMillis = null
            )
            val transfer = MediaTransferQueueEntity(
                transferId = "failed-upload", workspaceId = replacementId, mediaAssetId = asset.mediaAssetId,
                kind = MediaTransferKind.UPLOAD.wireKey, status = MediaTransferStatus.FAILED.wireKey,
                sha256 = asset.sha256, mimeType = asset.mimeType, sizeBytes = asset.sizeBytes,
                localRelativePath = "photo.png", attemptCount = 1, nextAttemptAtMillis = 400L,
                lastError = "WORKSPACE_NOT_FOUND", createdAtMillis = 400L, updatedAtMillis = 500L
            )
            val card = makeNewReviewOrderingCardEntity(cardId, replacementId, 400L, 400L)
            val retry = transfer.copy(
                transferId = "successful-retry", status = MediaTransferStatus.SUCCEEDED.wireKey,
                lastError = null, createdAtMillis = 600L, updatedAtMillis = 700L
            )
            database.mediaAssetDao().insertMediaAsset(asset)
            database.mediaTransferDao().upsertMediaTransfers(listOf(
                transfer,
                retry.copy(transferId = "other-digest", sha256 = "b".repeat(64)),
                retry.copy(transferId = "other-asset", mediaAssetId = "other-photo"),
                retry.copy(transferId = "download", kind = MediaTransferKind.DOWNLOAD.wireKey),
                retry.copy(transferId = "earlier-upload", createdAtMillis = 400L, updatedAtMillis = 450L)
            ))
            val remote = survivorGateway()
            for (referencedCard in listOf(
                card.copy(backText = managedImageMarkdownReference(asset.mediaAssetId, "Photo")),
                card.copy(frontText = "![Photo](<fcasset:photo>)"),
                card.copy(backText = "![Photo](FCASSET:photo)")
            )) {
                database.cardDao().insertCards(listOf(referencedCard))
                assertEquals(0, database.outboxDao().countOutboxEntriesForWorkspace(replacementId))
                val failure = runCatching { environment.createSyncRepository(remote).syncNow() }.exceptionOrNull()

                assertTrue(failure?.message?.contains("unsynced changes") == true)
                assertPersistedSelection(replacementId)
                assertEquals(referencedCard, database.cardDao().loadCard(cardId))
                assertEquals(asset, database.mediaAssetDao().loadMediaAsset(asset.mediaAssetId))
                assertEquals(transfer, database.mediaTransferDao().loadMediaTransfer(transfer.transferId))
                assertTrue(remote.bootstrapPullWorkspaceIds.isEmpty())
            }

            database.mediaTransferDao().upsertMediaTransfer(retry)
            environment.createSyncRepository(remote).syncNow()

            assertPersistedSelection(otherId)
            assertEquals(listOf(otherId), remote.bootstrapPullWorkspaceIds)
            assertTrue(database.syncStateDao().loadSyncState(otherId)?.hasHydratedHotState == true)
        }
    }

    @Test
    fun syncKeepsPendingCardsWhenTheReplacementDisappears(): Unit = runBlocking {
        withTimeout(10_000) {
            val database = environment.database
            environment.createCloudAccountRepository(deleteGateway(linkedWorkspaceGateway()))
                .deleteCurrentWorkspace(deletedWorkspaceId, "Personal")
            val cards = LocalCardsRepository(database, environment.cloudPreferencesStore, environment.createSyncLocalStore())
            cards.createCard(CardDraft("After deletion", "Answer", emptyList()))
            val pending = database.outboxDao().loadAllOutboxEntries(replacementId)
            val card = database.cardDao().loadCards(replacementId).single()
            assertTrue(pending.any { it.entityId == card.cardId })
            val remote = survivorGateway()

            val failure = runCatching { environment.createSyncRepository(remote).syncNow() }.exceptionOrNull()

            assertTrue(failure?.message?.contains("unsynced changes") == true)
            assertPersistedSelection(replacementId)
            assertEquals(card, database.cardDao().loadCard(card.cardId))
            assertEquals(pending, database.outboxDao().loadAllOutboxEntries(replacementId))
            assertTrue(remote.bootstrapPullWorkspaceIds.isEmpty())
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

    private fun survivorGateway(): FakeCloudRemoteGateway =
        FakeCloudRemoteGateway.forAccountSnapshot(
            createCloudAccountSnapshot(
                userId = "user-1",
                email = "user@example.com",
                workspaces = listOf(CloudWorkspaceSummary(otherId, "Survivor", 400L, true))
            )
        )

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
