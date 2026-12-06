package com.flashcardsopensourceapp.data.local.repository.cloudsync.sync

import androidx.room.withTransaction
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapPullResponse
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapPushResponse
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapEntry
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemotePullResponse
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemotePushResponse
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteSyncChange
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteReviewHistoryImportResponse
import com.flashcardsopensourceapp.data.local.cloud.sync.dispatchedCardCreateKey
import com.flashcardsopensourceapp.data.local.cloud.sync.dispatchedCardReplayKey
import com.flashcardsopensourceapp.data.local.cloud.sync.outboxBatchLimit
import com.flashcardsopensourceapp.data.local.database.entities.DeckEntity
import com.flashcardsopensourceapp.data.local.model.cards.CardDraft
import com.flashcardsopensourceapp.data.local.model.cards.DeckFilterDefinition
import com.flashcardsopensourceapp.data.local.model.cards.encodeDeckFilterDefinitionJson
import com.flashcardsopensourceapp.data.local.model.cards.CardImportText
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkSelection
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.model.cloud.formatIsoTimestamp
import com.flashcardsopensourceapp.data.local.model.media.managedImageMarkdownReference
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.model.sync.SyncEntityType
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatus
import com.flashcardsopensourceapp.data.local.repository.cards.LocalCardsRepository
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.CloudIdentityTestEnvironment
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.FakeCloudRemoteGateway
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createSyncWorkspaceForkRequiredError
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createCloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.support.LocalDatabaseTestRuntime
import com.flashcardsopensourceapp.data.local.support.createTestReviewRepository
import java.io.IOException
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

private enum class CardReplayScenario { COLD_RETRY, HYDRATED_SYNC, HYDRATED_SWITCH }

private enum class ColdReplayEntryPoint { SYNC, SOURCE_DRAIN }

@RunWith(AndroidJUnit4::class)
class LocalSyncRepositoryReviewHistoryImportRecoveryTest {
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
    fun omittedTombstoneReplaysAcrossBoundedBatchesAndSurvivesCancellation() = runBlocking {
        verifyCardReplay(CardReplayScenario.COLD_RETRY)
    }

    @Test
    fun hydratedSpreadsheetCreateAtBatchBoundaryReplaysBeforePull() = runBlocking {
        verifyCardReplay(CardReplayScenario.HYDRATED_SYNC)
    }

    @Test
    fun switchingAfterCreateAckDrainsSourceBeforeForkAndImportsTargetHistory() = runBlocking {
        verifyCardReplay(CardReplayScenario.HYDRATED_SWITCH)
    }

    private suspend fun verifyCardReplay(scenario: CardReplayScenario) {
        val workspaceId = environment.requireLocalWorkspaceId()
        environment.prepareLinkedCloudIdentity(workspaceId)
        val oldCardId = environment.seedWorkspaceData(workspaceId)
        val syncLocalStore = environment.createSyncLocalStore()
        if (scenario != CardReplayScenario.COLD_RETRY) {
            environment.database.syncStateDao().insertSyncState(syncLocalStore.ensureSyncState(workspaceId).copy(
                hasHydratedHotState = true, hasHydratedReviewHistory = true
            ))
        }
        val cards = LocalCardsRepository(environment.database, environment.cloudPreferencesStore, syncLocalStore)
        cards.deleteCard(oldCardId)
        val image = managedImageMarkdownReference("00000000-0000-0000-0000-000000000001", "Diagram")
        cards.importSpreadsheetCards(
            workspaceId,
            List(outboxBatchLimit - 2) { CardImportText("Filler $it", "Answer") } + CardImportText("Discarded card", image),
            emptyList()
        )
        val discarded = environment.database.cardDao().loadCards(workspaceId).single { it.frontText == "Discarded card" }
        val oldReview = environment.database.reviewLogDao().loadReviewLogs().single()
        val queuedReview = oldReview.copy(
            reviewLogId = "queued-review", clientEventId = "queued-event",
            cardId = discarded.cardId, reviewedAtMillis = discarded.createdAtMillis - 60_000
        )
        environment.database.withTransaction {
            environment.database.reviewLogDao().insertReviewLog(queuedReview)
            syncLocalStore.enqueueReviewEventAppend(queuedReview)
        }
        cards.deleteCard(discarded.cardId)
        val live = if (scenario == CardReplayScenario.HYDRATED_SYNC) {
            val filler = environment.database.cardDao().loadCards(workspaceId).single { it.frontText == "Filler 0" }
            cards.updateCard(filler.cardId, CardDraft("Queued edit", "Answer", emptyList()), emptyList())
            filler
        } else {
            cards.createCard(CardDraft("Live card", "Answer", emptyList()))
            environment.database.cardDao().loadCards(workspaceId).single { it.frontText == "Live card" }
        }
        val dao = environment.database.outboxDao()
        // Simulate enqueue wall time moving backward after the create, without rewriting wire timestamps.
        environment.database.openHelper.writableDatabase.execSQL(
            "UPDATE outbox_entries SET createdAtMillis = 1 WHERE entityId = ? OR " +
                "(entityId = ? AND json_extract(payloadJson, '$.deletedAt') IS NOT NULL)",
            arrayOf(queuedReview.reviewLogId, discarded.cardId)
        )
        val outbox = dao.loadAllOutboxEntries(workspaceId)
        assertEquals(outboxBatchLimit + 3, outbox.size)
        assertEquals(discarded.cardId, outbox[outboxBatchLimit - 1].entityId)
        assertEquals(queuedReview.reviewLogId, outbox[outboxBatchLimit].entityId)
        assertEquals(discarded.cardId, outbox[outboxBatchLimit + 1].entityId)

        val target = createCloudWorkspaceSummary("workspace-new", "Fork", 200L, true)
        val base = if (scenario == CardReplayScenario.HYDRATED_SWITCH) {
            FakeCloudRemoteGateway.forCreatedWorkspace(target, bootstrapRemoteIsEmpty = true)
        } else FakeCloudRemoteGateway.forBootstrapPushScenario(listOf(true, false), emptyList())
        base.registerLinkedWorkspace(workspaceId)
        val serverHistory = mutableListOf<RemoteSyncChange>()
        val replay = mutableListOf<JSONObject>()
        val serverReviews = mutableSetOf<String>()
        val sent = mutableListOf<String>()
        var attempts = 0
        var pulls = 0
        val gateway = object : CloudRemoteGateway by base {
            override suspend fun createWorkspace(
                apiBaseUrl: String, bearerToken: String, name: String
            ): CloudWorkspaceSummary {
                assertEquals(CardReplayScenario.HYDRATED_SWITCH, scenario)
                assertFalse(serverHistory.last { it.entityId == discarded.cardId }.payload.isNull("deletedAt"))
                assertEquals(setOf(queuedReview.reviewLogId), serverReviews)
                assertEquals(listOf(outbox.last().outboxEntryId), dao.loadAllOutboxEntries(workspaceId).map { it.outboxEntryId })
                return base.createWorkspace(apiBaseUrl, bearerToken, name)
            }

            override suspend fun bootstrapPull(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteBootstrapPullResponse {
                val response = base.bootstrapPull(apiBaseUrl, authorizationHeader, workspaceId, body)
                if (workspaceId == target.workspaceId) return response.copy(remoteIsEmpty = true)
                val staleLive = serverHistory.singleOrNull { it.entityId == discarded.cardId } ?: return response
                return response.copy(entries = listOf(RemoteBootstrapEntry(
                    staleLive.entityType, staleLive.entityId, staleLive.action, staleLive.payload
                )))
            }

            override suspend fun push(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemotePushResponse {
                val operations = body.getJSONArray("operations")
                if (workspaceId == target.workspaceId) {
                    assertEquals(1, operations.length())
                    assertEquals("Live card", operations.getJSONObject(0).getJSONObject("payload").getString("frontText"))
                    return base.push(apiBaseUrl, authorizationHeader, workspaceId, body)
                }
                attempts++
                if (attempts == 2 && scenario != CardReplayScenario.HYDRATED_SYNC) {
                    throw CancellationException("Interrupted before the second push.")
                }
                val expectedSize = when (attempts) {
                    1 -> outboxBatchLimit
                    4 -> 1
                    else -> 2
                }
                assertEquals(expectedSize, operations.length())
                for (index in 0 until operations.length()) {
                    val operation = operations.getJSONObject(index)
                    sent.add(operation.getString("operationId"))
                    val payload = operation.getJSONObject("payload")
                    if (payload.optString("cardId") == discarded.cardId) replay.add(operation)
                    if (operation.getString("entityType") == "review_event") {
                        assertTrue(serverHistory.last { it.entityId == discarded.cardId }.payload.isNull("deletedAt"))
                        assertTrue(serverReviews.add(payload.getString("reviewEventId")))
                    } else if (operation.getString("entityType") == "card") {
                        payload.put("clientUpdatedAt", operation.getString("clientUpdatedAt"))
                        payload.put("lastOperationId", operation.getString("operationId"))
                        serverHistory.add(RemoteSyncChange(
                            100L + serverHistory.size, SyncEntityType.CARD, operation.getString("entityId"), "upsert", payload
                        ))
                    }
                }
                return base.push(apiBaseUrl, authorizationHeader, workspaceId, body)
            }

            override suspend fun pull(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemotePullResponse {
                if (workspaceId == target.workspaceId) return RemotePullResponse(emptyList(), 500, false, null)
                pulls++
                val expectedOperations = if (scenario == CardReplayScenario.COLD_RETRY) outbox else outbox.dropLast(1)
                assertEquals(expectedOperations.map { it.outboxEntryId }, sent)
                assertFalse(syncLocalStore.hasPendingBootstrapCardReplay(workspaceId))
                assertNotNull(environment.database.cardDao().loadCard(discarded.cardId)?.deletedAtMillis)
                val discardedHistory = serverHistory.filter { it.entityId == discarded.cardId }
                return if (pulls == 1) {
                    RemotePullResponse(listOf(discardedHistory.first()), discardedHistory.first().changeId, true, null)
                } else {
                    val remainder = serverHistory.filter { it.changeId > discardedHistory.first().changeId }
                    if (scenario == CardReplayScenario.HYDRATED_SYNC) {
                        val unrelated = serverHistory.single { it.payload.optString("frontText") == "Filler 1" }
                        val staleEdit = serverHistory.single { it.entityId == live.cardId }
                            .copy(changeId = serverHistory.last().changeId + 1)
                        assertEquals("Filler 0", staleEdit.payload.getString("frontText"))
                        val corrected = unrelated.copy(
                            changeId = staleEdit.changeId + 1,
                            payload = JSONObject(unrelated.payload.toString()).put("frontText", "Remote edit")
                        )
                        RemotePullResponse(remainder + staleEdit + corrected, corrected.changeId, false, null)
                    } else RemotePullResponse(remainder, serverHistory.last().changeId, false, null)
                }
            }
        }

        if (scenario == CardReplayScenario.HYDRATED_SYNC) {
            environment.createSyncRepository(gateway).syncNow()
            assertTrue(base.bootstrapPushBodies.isEmpty())
        } else {
            try {
                environment.createSyncRepository(gateway).syncNow()
                throw AssertionError("Expected the second push to be interrupted.")
            } catch (error: CancellationException) {
                assertEquals("Interrupted before the second push.", error.message)
            }
            assertEquals(0, pulls)
            assertTrue(syncLocalStore.hasPendingBootstrapCardReplay(workspaceId))
            assertEquals(outbox.drop(outboxBatchLimit).map { it.outboxEntryId }, dao.loadAllOutboxEntries(workspaceId).map { it.outboxEntryId })
            assertEquals(scenario == CardReplayScenario.HYDRATED_SWITCH,
                requireNotNull(environment.database.syncStateDao().loadSyncState(workspaceId)).hasHydratedHotState)
            assertNotNull(environment.database.cardDao().loadCard(discarded.cardId)?.deletedAtMillis)
            assertTrue(serverHistory.single { it.entityId == discarded.cardId }.payload.isNull("deletedAt"))

            if (scenario == CardReplayScenario.HYDRATED_SWITCH) {
                environment.createCloudAccountRepository(gateway).completeLinkedWorkspaceTransition(
                    CloudWorkspaceLinkSelection.CreateNew("Fork")
                )
            } else {
                environment.createSyncRepository(gateway).syncNow()
            }

            val entries = base.bootstrapPushBodies.single().getJSONArray("entries")
            val snapshotCards = List(entries.length()) { entries.getJSONObject(it) }
                .filter { it.getString("entityType") == "card" }
                .associateBy { it.getJSONObject("payload").getString("frontText") }
            val oldFront = requireNotNull(outbox.firstOrNull { it.entityId == oldCardId })
                .let { JSONObject(it.payloadJson).getString("frontText") }
            assertFalse(requireNotNull(snapshotCards[oldFront]).getJSONObject("payload").isNull("deletedAt"))
            assertTrue(requireNotNull(snapshotCards[live.frontText]).getBoolean("pendingUserAddition"))
            val imported = base.importReviewHistoryBodies.single().getJSONArray("reviewEvents")
            if (scenario == CardReplayScenario.COLD_RETRY) {
                assertNull(snapshotCards[discarded.frontText])
                assertEquals(1, imported.length())
                assertEquals(oldReview.reviewLogId, imported.getJSONObject(0).getString("reviewEventId"))
            } else {
                val forkedDiscard = requireNotNull(snapshotCards[discarded.frontText])
                assertFalse(forkedDiscard.getJSONObject("payload").isNull("deletedAt"))
                assertEquals(2, imported.length())
                val targetCardIds = snapshotCards.values.map { it.getString("entityId") }.toSet()
                val importedCardIds = List(imported.length()) { imported.getJSONObject(it).getString("cardId") }.toSet()
                assertTrue(targetCardIds.containsAll(importedCardIds))
                assertTrue(forkedDiscard.getString("entityId") in importedCardIds)
            }
        }
        assertEquals(listOf("card", "review_event", "card"), replay.map { it.getString("entityType") })
        val create = replay.first().getJSONObject("payload")
        val delete = replay.last().getJSONObject("payload")
        assertEquals(image, create.getString("backText"))
        assertEquals(image, delete.getString("backText"))
        assertEquals("user_added", create.getJSONObject("metadata").getString("creationKind"))
        assertEquals(formatIsoTimestamp(discarded.createdAtMillis), create.getString("createdAt"))
        assertEquals(create.getString("createdAt"), delete.getString("createdAt"))
        assertEquals(formatIsoTimestamp(queuedReview.reviewedAtMillis), replay[1].getJSONObject("payload").getString("reviewedAtClient"))
        if (scenario == CardReplayScenario.HYDRATED_SYNC) {
            assertEquals("Queued edit", environment.database.cardDao().loadCard(live.cardId)?.frontText)
            assertTrue(environment.database.cardDao().loadCards(workspaceId).any { it.frontText == "Remote edit" })
        }
        assertTrue(replay.first().getString("clientUpdatedAt") < replay.last().getString("clientUpdatedAt"))
        assertFalse(delete.has("_localBootstrapCardReplay"))
        assertFalse(serverHistory.last { it.entityId == discarded.cardId }.payload.isNull("deletedAt"))
        assertEquals(setOf(queuedReview.reviewLogId), serverReviews)
        val finalWorkspace = if (scenario == CardReplayScenario.HYDRATED_SWITCH) target.workspaceId else workspaceId
        assertEquals(if (scenario == CardReplayScenario.HYDRATED_SWITCH) 0 else 2, pulls)
        assertEquals(if (scenario == CardReplayScenario.HYDRATED_SYNC) 1 else 0, dao.countOutboxEntriesForWorkspace(finalWorkspace))
        val finalCard = environment.database.cardDao().loadCards(finalWorkspace).single { it.frontText == discarded.frontText }
        assertNotNull(finalCard.deletedAtMillis)
        assertEquals(image, finalCard.backText)
        val finalReview = environment.database.reviewLogDao().loadReviewLogs().single { it.cardId == finalCard.cardId }
        assertEquals(queuedReview.reviewedAtMillis, finalReview.reviewedAtMillis)
    }

    @Test
    fun bootstrapDroppedBeforeDeliveryUploadsForkOnlyDataBeforeReplay() = runBlocking {
        verifyColdBootstrapReplay(delivered = false)
    }

    @Test
    fun bootstrapResponseLostAfterCommitReplaysWithoutReforkingOrResendingSnapshot() = runBlocking {
        verifyColdBootstrapReplay(delivered = true)
    }

    private suspend fun verifyColdBootstrapReplay(delivered: Boolean) {
        val workspaceId = environment.requireLocalWorkspaceId()
        environment.prepareLinkedCloudIdentity(workspaceId)
        val database = environment.database
        val independentCardId = environment.seedWorkspaceData(workspaceId)
        val independentReviewId = database.reviewLogDao().loadReviewLogs().single().reviewLogId
        val deck = DeckEntity(
            "fork-only-deck", workspaceId, "Fork-only deck",
            encodeDeckFilterDefinitionJson(DeckFilterDefinition(1, listOf("fork"))),
            100L, 100L, null
        )
        database.deckDao().insertDeck(deck)
        val cards = LocalCardsRepository(database, environment.cloudPreferencesStore, environment.createSyncLocalStore())
        cards.createCard(CardDraft("Discarded card", "Answer", emptyList()))
        val card = database.cardDao().loadCards(workspaceId).single { it.frontText == "Discarded card" }
        val outbox = database.outboxDao()
        val create = outbox.loadAllOutboxEntries(workspaceId).single()
        val serverCards = mutableMapOf<String, JSONObject>()
        val serverDeckIds = mutableSetOf<String>()
        val importedReviewIds = mutableSetOf<String>()
        val pushedReviewIds = mutableSetOf<String>()
        val bootstrapEmpty = mutableListOf<Boolean>()
        val operations = mutableListOf<List<JSONObject>>()
        var bootstrapAttempts = 0

        val base = FakeCloudRemoteGateway.standard().also { it.registerLinkedWorkspace(workspaceId) }
        val gateway = object : CloudRemoteGateway by base {
            override suspend fun bootstrapPull(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteBootstrapPullResponse {
                val response = base.bootstrapPull(apiBaseUrl, authorizationHeader, workspaceId, body)
                val remoteIsEmpty = serverCards.isEmpty() && serverDeckIds.isEmpty() && importedReviewIds.isEmpty()
                bootstrapEmpty += remoteIsEmpty
                return response.copy(
                    remoteIsEmpty = remoteIsEmpty,
                    entries = serverCards.map { (id, payload) -> RemoteBootstrapEntry(SyncEntityType.CARD, id, "upsert", payload) }
                )
            }

            override suspend fun bootstrapPush(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteBootstrapPushResponse {
                bootstrapAttempts++
                assertTrue(JSONObject(outbox.loadAllOutboxEntries(workspaceId).first().payloadJson).getBoolean(dispatchedCardCreateKey))
                if (bootstrapAttempts == 1 && !delivered) throw IOException("Bootstrap request dropped")
                val entries = body.getJSONArray("entries")
                for (index in 0 until entries.length()) {
                    val entry = entries.getJSONObject(index)
                    val id = entry.getString("entityId")
                    when (entry.getString("entityType")) {
                        "card" -> serverCards[id] = entry.getJSONObject("payload")
                        "deck" -> serverDeckIds += id
                    }
                }
                assertEquals(bootstrapAttempts == 1, card.cardId in serverCards)
                if (bootstrapAttempts == 1) throw IOException("Bootstrap response dropped")
                return base.bootstrapPush(apiBaseUrl, authorizationHeader, workspaceId, body)
            }

            override suspend fun importReviewHistory(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteReviewHistoryImportResponse {
                val reviews = body.getJSONArray("reviewEvents")
                for (index in 0 until reviews.length()) {
                    val review = reviews.getJSONObject(index)
                    assertTrue(review.getString("cardId") in serverCards)
                    assertTrue(importedReviewIds.add(review.getString("reviewEventId")))
                }
                return base.importReviewHistory(apiBaseUrl, authorizationHeader, workspaceId, body)
            }

            override suspend fun push(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemotePushResponse {
                assertEquals(listOf(true, !delivered), bootstrapEmpty)
                assertTrue(independentCardId in serverCards && deck.deckId in serverDeckIds)
                assertEquals(setOf(independentReviewId), importedReviewIds)
                assertNotNull(database.cardDao().loadCard(card.cardId)?.deletedAtMillis)
                val entries = body.getJSONArray("operations")
                operations += List(entries.length(), entries::getJSONObject)
                for (operation in operations.last()) {
                    val payload = operation.getJSONObject("payload")
                    val id = operation.getString("entityId")
                    if (operation.getString("entityType") == "review_event") {
                        assertTrue(requireNotNull(serverCards[payload.getString("cardId")]).isNull("deletedAt"))
                        pushedReviewIds += id
                    } else {
                        val stamp = operation.getString("clientUpdatedAt")
                        val operationId = operation.getString("operationId")
                        val existing = serverCards[id]
                        val canonical = payload.put("clientUpdatedAt", stamp).put("lastOperationId", operationId)
                        val newer = existing == null || compareValuesBy(
                            canonical, existing,
                            { Instant.parse(it.getString("clientUpdatedAt")) }, { it.getString("lastOperationId") }
                        ) > 0
                        if (newer) serverCards[id] = canonical
                    }
                }
                return base.push(apiBaseUrl, authorizationHeader, workspaceId, body)
            }

            override suspend fun pull(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemotePullResponse {
                val canonical = requireNotNull(serverCards[card.cardId])
                val change = RemoteSyncChange(10L, SyncEntityType.CARD, card.cardId, "upsert", canonical)
                return RemotePullResponse(listOf(change), 10L, false, null)
            }
        }
        try {
            environment.createSyncRepository(gateway).syncNow()
            throw AssertionError("Expected the first bootstrap request or response to be dropped.")
        } catch (error: IOException) {
            assertEquals(if (delivered) "Bootstrap response dropped" else "Bootstrap request dropped", error.message)
        }

        cards.importSpreadsheetCards(workspaceId, List(outboxBatchLimit - 2) { CardImportText("Filler $it", "Answer") }, emptyList())
        cards.updateCard(card.cardId, CardDraft("Edited before clock correction", "Answer", emptyList()), emptyList())
        val edit = outbox.loadAllOutboxEntries(workspaceId).last()
        val editTime = card.createdAtMillis + 60_000
        val reviewTime = card.createdAtMillis - 60_000
        // Model a pending edit written by a build that could regress the card row's version.
        outbox.updateOutboxEntries(listOf(edit.copy(clientUpdatedAtIso = formatIsoTimestamp(editTime))))
        database.cardDao().updateCard(requireNotNull(database.cardDao().loadCard(card.cardId)).copy(updatedAtMillis = reviewTime))

        val restarted = environment.createRestartedCloudAccountRuntime(gateway)
        val sync = environment.createSyncRepository(gateway)
        val reviewRepo = createTestReviewRepository(LocalDatabaseTestRuntime(
            environment.context, database, restarted.cloudPreferencesStore, restarted.syncLocalStore, sync
        ))
        reviewRepo.recordReview(card.cardId, ReviewRating.GOOD, reviewTime)
        val secondRestart = environment.createRestartedCloudAccountRuntime(gateway)
        LocalCardsRepository(database, secondRestart.cloudPreferencesStore, secondRestart.syncLocalStore).deleteCard(card.cardId)
        sync.syncNow()

        assertEquals(if (delivered) 1 else 2, bootstrapAttempts)
        assertEquals(listOf(true, !delivered), bootstrapEmpty)
        assertEquals(listOf(outboxBatchLimit, 3), operations.map { it.size })
        assertEquals(create.outboxEntryId, operations[0].first().getString("operationId"))
        assertEquals(edit.outboxEntryId, operations[0].last().getString("operationId"))
        assertEquals(formatIsoTimestamp(editTime), operations[0].last().getString("clientUpdatedAt"))
        val (reviewEvent, reviewSnapshot, tombstone) = operations[1]
        assertEquals(formatIsoTimestamp(reviewTime), reviewEvent.getString("clientUpdatedAt"))
        assertEquals(reviewEvent.getString("clientUpdatedAt"), reviewEvent.getJSONObject("payload").getString("reviewedAtClient"))
        assertEquals(setOf(reviewEvent.getString("entityId")), pushedReviewIds)
        assertEquals(formatIsoTimestamp(editTime + 1), reviewSnapshot.getString("clientUpdatedAt"))
        assertEquals(formatIsoTimestamp(editTime + 2), tombstone.getString("clientUpdatedAt"))
        val remoteTombstone = requireNotNull(serverCards[card.cardId])
        assertEquals(tombstone.getString("operationId"), remoteTombstone.getString("lastOperationId"))
        assertFalse(remoteTombstone.isNull("deletedAt"))
        assertEquals(formatIsoTimestamp(card.createdAtMillis), remoteTombstone.getString("createdAt"))
        assertEquals(0, outbox.countOutboxEntriesForWorkspace(workspaceId))
    }

    @Test
    fun syncReplaysPostSnapshotCardBeforeImportingItsHistory() = runBlocking {
        verifyPostSnapshotReviewColdReplay(ColdReplayEntryPoint.SYNC)
    }

    @Test
    fun sourceDrainReplaysPostSnapshotCardBeforeImportingItsHistory() = runBlocking {
        verifyPostSnapshotReviewColdReplay(ColdReplayEntryPoint.SOURCE_DRAIN)
    }

    @Test
    fun syncKeepsConfirmedCardReviewOnOrdinaryPushAfterDroppedBootstrap() = runBlocking {
        verifyPostSnapshotReviewColdReplay(ColdReplayEntryPoint.SYNC, firstSnapshotDelivered = false)
    }

    @Test
    fun sourceDrainKeepsConfirmedCardReviewOnOrdinaryPushAfterDroppedBootstrap() = runBlocking {
        verifyPostSnapshotReviewColdReplay(
            ColdReplayEntryPoint.SOURCE_DRAIN, firstSnapshotDelivered = false, appendAfterTombstone = true
        )
    }

    @Test
    fun sourceDrainFinishesDeferredHistoryBeyondTheTombstoneAfterLostResponse() = runBlocking {
        verifyPostSnapshotReviewColdReplay(ColdReplayEntryPoint.SOURCE_DRAIN, appendAfterTombstone = true)
    }

    @Test
    fun coldSyncPushesDeckQueuedAfterSnapshotAndReviewReplay() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        environment.prepareLinkedCloudIdentity(workspaceId)
        val database = environment.database
        val store = environment.createSyncLocalStore()
        val cardId = environment.seedWorkspaceData(workspaceId)
        val base = FakeCloudRemoteGateway.standard().also { it.registerLinkedWorkspace(workspaceId) }
        val gateway = object : CloudRemoteGateway by base {
            override suspend fun bootstrapPush(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteBootstrapPushResponse {
                assertFalse(store.hasDispatchedCardReplay(workspaceId))
                val response = base.bootstrapPush(apiBaseUrl, authorizationHeader, workspaceId, body)
                val deck = DeckEntity(
                    "late-deck", workspaceId, "Added after snapshot",
                    encodeDeckFilterDefinitionJson(DeckFilterDefinition(1, listOf("after"))),
                    300L, 300L, null
                )
                database.withTransaction {
                    database.deckDao().insertDeck(deck)
                    store.enqueueDeckUpsert(deck)
                }
                return response
            }
        }
        val sync = environment.createSyncRepository(gateway)
        val review = createTestReviewRepository(LocalDatabaseTestRuntime(
            environment.context, database, environment.cloudPreferencesStore, store, sync
        ))
        review.recordReview(cardId, ReviewRating.GOOD, 5_000L)
        sync.syncNow()

        assertTrue(base.pushBodies.any { body ->
            val operations = body.getJSONArray("operations")
            (0 until operations.length()).any { operations.getJSONObject(it).getString("entityId") == "late-deck" }
        })
        assertEquals(0, database.outboxDao().countOutboxEntriesForWorkspace(workspaceId))
    }

    private suspend fun verifyPostSnapshotReviewColdReplay(
        entryPoint: ColdReplayEntryPoint,
        firstSnapshotDelivered: Boolean = true,
        appendAfterTombstone: Boolean = false
    ) {
        val workspaceId = environment.requireLocalWorkspaceId()
        environment.prepareLinkedCloudIdentity(workspaceId)
        val database = environment.database
        environment.seedWorkspaceData(workspaceId)
        val forkOnlyReview = database.reviewLogDao().loadReviewLogs(workspaceId).single()
        val cards = LocalCardsRepository(database, environment.cloudPreferencesStore, environment.createSyncLocalStore())
        cards.createCard(CardDraft("In the snapshot", "Answer", emptyList()))
        val firstCard = database.cardDao().loadCards(workspaceId).single { it.frontText == "In the snapshot" }
        val serverCards = mutableMapOf<String, JSONObject>()
        val appendedReviews = mutableMapOf<String, JSONObject>()
        val importedReviews = mutableMapOf<String, JSONObject>()
        val events = mutableListOf<String>()
        var snapshotAttempts = 0
        val lostResponseMessage = if (firstSnapshotDelivered) {
            "Bootstrap committed before the response was lost"
        } else {
            "Bootstrap request did not reach the server"
        }
        val base = FakeCloudRemoteGateway.standard().also { it.registerLinkedWorkspace(workspaceId) }
        val gateway = object : CloudRemoteGateway by base {
            override suspend fun bootstrapPull(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteBootstrapPullResponse = base.bootstrapPull(apiBaseUrl, authorizationHeader, workspaceId, body).copy(
                remoteIsEmpty = serverCards.isEmpty(),
                entries = serverCards.map { (id, payload) -> RemoteBootstrapEntry(SyncEntityType.CARD, id, "upsert", payload) }
            )

            override suspend fun bootstrapPush(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteBootstrapPushResponse {
                assertTrue(serverCards.isEmpty())
                snapshotAttempts++
                if (snapshotAttempts == 1 && !firstSnapshotDelivered) throw IOException(lostResponseMessage)
                val entries = body.getJSONArray("entries")
                for (index in 0 until entries.length()) {
                    val entry = entries.getJSONObject(index)
                    if (entry.getString("entityType") == "card") {
                        serverCards[entry.getString("entityId")] = entry.getJSONObject("payload")
                    }
                }
                if (snapshotAttempts == 1) {
                    check(firstCard.cardId in serverCards)
                    throw IOException(lostResponseMessage)
                }
                assertFalse(firstCard.cardId in serverCards)
                return base.bootstrapPush(apiBaseUrl, authorizationHeader, workspaceId, body)
            }

            override suspend fun push(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemotePushResponse {
                events += "push"
                val operations = body.getJSONArray("operations")
                for (index in 0 until operations.length()) {
                    val operation = operations.getJSONObject(index)
                    val id = operation.getString("entityId")
                    val payload = operation.getJSONObject("payload")
                    if (operation.getString("entityType") == "review_event") {
                        check(payload.getString("cardId") in serverCards)
                        appendedReviews[id] = payload
                    } else {
                        val existing = serverCards[id]
                        val stamp = operation.getString("clientUpdatedAt")
                        val operationId = operation.getString("operationId")
                        payload.put("clientUpdatedAt", stamp).put("lastOperationId", operationId)
                        if (existing == null || compareValuesBy(
                                payload, existing, { Instant.parse(it.getString("clientUpdatedAt")) },
                                { it.getString("lastOperationId") }
                            ) > 0
                        ) {
                            serverCards[id] = payload
                        }
                    }
                }
                return base.push(apiBaseUrl, authorizationHeader, workspaceId, body)
            }

            override suspend fun importReviewHistory(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteReviewHistoryImportResponse {
                val items = body.getJSONArray("reviewEvents")
                val reviews = List(items.length(), items::getJSONObject)
                // The backend would reject the entire transaction for a missing parent row.
                check(reviews.all { it.getString("cardId") in serverCards })
                for (review in reviews) {
                    val id = review.getString("reviewEventId")
                    if (review.getString("cardId") != forkOnlyReview.cardId) {
                        assertTrue(requireNotNull(database.syncStateDao().loadSyncState(workspaceId)).pendingReviewHistoryImport)
                        assertTrue(environment.createSyncLocalStore().hasDispatchedCardReplay(workspaceId))
                    }
                    events += id
                    importedReviews[id] = review
                }
                return base.importReviewHistory(apiBaseUrl, authorizationHeader, workspaceId, body)
            }
        }

        try {
            environment.createSyncRepository(gateway).syncNow()
            throw AssertionError("Expected the first bootstrap response to be lost.")
        } catch (error: IOException) {
            assertEquals(lostResponseMessage, error.message)
        }
        assertTrue(requireNotNull(database.syncStateDao().loadSyncState(workspaceId)).pendingReviewHistoryImport)

        if (appendAfterTombstone) cards.deleteCard(firstCard.cardId)
        cards.createCard(CardDraft("After the snapshot", "Answer", emptyList()))
        val secondCard = database.cardDao().loadCards(workspaceId).single { it.frontText == "After the snapshot" }
        assertFalse(secondCard.cardId in serverCards)
        val reviewTime = secondCard.createdAtMillis + 1_000
        val reviewRepo = createTestReviewRepository(LocalDatabaseTestRuntime(
            environment.context, database, environment.cloudPreferencesStore,
            environment.createSyncLocalStore(), environment.createSyncRepository(gateway)
        ))
        reviewRepo.recordReview(secondCard.cardId, ReviewRating.GOOD, reviewTime)
        val expectedSchedule = database.cardDao().loadCards(workspaceId).single { it.cardId == secondCard.cardId }
        val appendedReview = database.reviewLogDao().loadReviewLogs(workspaceId).single { it.cardId == secondCard.cardId }
        val historicalReview = forkOnlyReview.copy(
            reviewLogId = "post-snapshot-history",
            clientEventId = "post-snapshot-client-event",
            cardId = secondCard.cardId,
            reviewedAtMillis = reviewTime - 500
        )
        database.reviewLogDao().insertReviewLog(historicalReview)
        if (!appendAfterTombstone) cards.deleteCard(firstCard.cardId)

        val runtime = environment.createRestartedCloudAccountRuntime(gateway)
        val prefs = runtime.cloudPreferencesStore
        val settings = prefs.currentCloudSettings()
        assertTrue(runtime.syncLocalStore.hasDispatchedCardReplay(workspaceId))
        when (entryPoint) {
            ColdReplayEntryPoint.SYNC -> environment.createSyncRepository(gateway).syncNow()
            ColdReplayEntryPoint.SOURCE_DRAIN -> drainSourceCardReplay(
                settings, workspaceId, CloudSyncSession(prefs.currentServerConfiguration().apiBaseUrl, "Bearer token", "user-1"),
                "1.0.0", gateway, prefs, runtime.syncLocalStore
            )
        }

        if (firstSnapshotDelivered) {
            assertEquals(listOf(forkOnlyReview.reviewLogId, "push", historicalReview.reviewLogId), events)
        } else {
            assertEquals(3, events.size)
            assertEquals("push", events.last())
            assertEquals(setOf(forkOnlyReview.reviewLogId, historicalReview.reviewLogId), events.dropLast(1).toSet())
        }
        assertFalse(requireNotNull(serverCards[firstCard.cardId]).isNull("deletedAt"))
        val serverCard = requireNotNull(serverCards[secondCard.cardId])
        assertTrue(serverCard.isNull("deletedAt"))
        assertEquals(formatIsoTimestamp(requireNotNull(expectedSchedule.dueAtMillis)), serverCard.getString("dueAt"))
        assertEquals(expectedSchedule.reps, serverCard.getInt("reps"))
        assertEquals(setOf(appendedReview.reviewLogId), appendedReviews.keys)
        assertEquals(setOf(forkOnlyReview.reviewLogId, historicalReview.reviewLogId), importedReviews.keys)
        assertEquals(formatIsoTimestamp(reviewTime), appendedReviews[appendedReview.reviewLogId]?.getString("reviewedAtClient"))
        val importedHistory = requireNotNull(importedReviews[historicalReview.reviewLogId])
        assertEquals(formatIsoTimestamp(historicalReview.reviewedAtMillis), importedHistory.getString("reviewedAtClient"))
        assertEquals(historicalReview.reviewedAtServerIso, importedHistory.getString("reviewedAtServer"))
        val remaining = database.outboxDao().loadAllOutboxEntries(workspaceId)
        // The source-only path leaves acknowledged status writes for normal pull reconciliation.
        assertTrue(remaining.all {
            entryPoint == ColdReplayEntryPoint.SOURCE_DRAIN &&
                it.entityType == "card" && !JSONObject(it.payloadJson).isNull("status")
        })
        assertFalse(runtime.syncLocalStore.hasDispatchedCardReplay(workspaceId))
        assertFalse(requireNotNull(database.syncStateDao().loadSyncState(workspaceId)).pendingReviewHistoryImport)
    }

    @Test
    fun lostOrdinaryCreateResponseBindsItsLaterDeleteToTheSourceBeforeSwitching() = runBlocking {
        verifyLateDeleteAfterLostCreate(bootstrap = false, coldForkConflict = false)
    }

    @Test
    fun lostLiveBootstrapResponseBindsItsLaterDeleteToTheSourceBeforeSwitching() = runBlocking {
        verifyLateDeleteAfterLostCreate(bootstrap = true, coldForkConflict = false)
    }

    @Test
    fun coldRestartRecoversAForkConflictWhileDrainingTheDispatchedCreate() = runBlocking {
        verifyLateDeleteAfterLostCreate(bootstrap = true, coldForkConflict = true)
    }

    private suspend fun verifyLateDeleteAfterLostCreate(bootstrap: Boolean, coldForkConflict: Boolean) {
        val workspaceId = environment.requireLocalWorkspaceId()
        environment.prepareLinkedCloudIdentity(workspaceId)
        val syncLocalStore = environment.createSyncLocalStore()
        if (!bootstrap) {
            environment.database.syncStateDao().insertSyncState(syncLocalStore.ensureSyncState(workspaceId).copy(
                hasHydratedHotState = true, hasHydratedReviewHistory = true
            ))
        }
        val oldCardId = environment.seedWorkspaceData(workspaceId)
        val cards = LocalCardsRepository(environment.database, environment.cloudPreferencesStore, syncLocalStore)
        cards.createCard(CardDraft("Created in source", "Answer", emptyList()))
        val created = environment.database.cardDao().loadCards(workspaceId).single { it.frontText == "Created in source" }
        val create = environment.database.outboxDao().loadAllOutboxEntries(workspaceId).single()
        val target = createCloudWorkspaceSummary("workspace-new", "Remote", 200L, true)
        val base = FakeCloudRemoteGateway.forCreatedWorkspace(target, bootstrapRemoteIsEmpty = bootstrap)
        base.registerLinkedWorkspace(workspaceId)
        var lostResponse = false
        var sawConflict = false
        var cleanedSource = false
        var committedSourceCards = emptyList<RemoteBootstrapEntry>()
        val oldReview = environment.database.reviewLogDao().loadReviewLogs().single()
        val review = oldReview.copy(reviewLogId = "late-review", clientEventId = "late-event", cardId = created.cardId)
        val gateway = object : CloudRemoteGateway by base {
            private suspend fun loseCreateResponse(): Nothing {
                val rows = environment.database.outboxDao().loadAllOutboxEntries(workspaceId)
                assertEquals(create.outboxEntryId, rows.single().outboxEntryId)
                assertTrue(JSONObject(rows.single().payloadJson).getBoolean(dispatchedCardCreateKey))
                assertFalse(syncLocalStore.hasDispatchedCardReplay(workspaceId))
                environment.database.withTransaction {
                    environment.database.reviewLogDao().insertReviewLog(review)
                    syncLocalStore.enqueueReviewEventAppend(review)
                }
                cards.deleteCard(created.cardId)
                cards.updateCard(oldCardId, CardDraft("Ordinary suffix", "Answer", emptyList()), emptyList())
                lostResponse = true
                throw IOException("Create committed before losing the response")
            }

            override suspend fun bootstrapPush(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteBootstrapPushResponse {
                val response = base.bootstrapPush(apiBaseUrl, authorizationHeader, workspaceId, body)
                if (workspaceId != created.workspaceId || lostResponse) return response
                val entries = body.getJSONArray("entries")
                val sourceCards = (0 until entries.length()).map(entries::getJSONObject)
                    .filter { it.getString("entityType") == "card" }
                val entry = sourceCards.single { it.getString("entityId") == created.cardId }
                assertTrue(entry.getBoolean("pendingUserAddition"))
                committedSourceCards = sourceCards.map { card ->
                    RemoteBootstrapEntry(SyncEntityType.CARD, card.getString("entityId"), "upsert", card.getJSONObject("payload"))
                }
                loseCreateResponse()
            }

            override suspend fun bootstrapPull(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteBootstrapPullResponse = base.bootstrapPull(apiBaseUrl, authorizationHeader, workspaceId, body)
                .let {
                    if (lostResponse && workspaceId == created.workspaceId) {
                        it.copy(remoteIsEmpty = false, entries = committedSourceCards)
                    } else it
                }

            override suspend fun push(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemotePushResponse {
                if (workspaceId != created.workspaceId || cleanedSource) return base.push(apiBaseUrl, authorizationHeader, workspaceId, body)
                val entries = body.getJSONArray("operations")
                assertEquals(create.outboxEntryId, entries.getJSONObject(0).getString("operationId"))
                if (!lostResponse) {
                    assertEquals(1, entries.length())
                    base.push(apiBaseUrl, authorizationHeader, workspaceId, body)
                    loseCreateResponse()
                }
                if (coldForkConflict && !sawConflict) {
                    sawConflict = true
                    throw createSyncWorkspaceForkRequiredError("/sync/push", "fork", SyncEntityType.CARD, created.cardId)
                }
                assertEquals(3, entries.length())
                val replayedCreate = entries.getJSONObject(0).getJSONObject("payload")
                val replayedReview = entries.getJSONObject(1).getJSONObject("payload")
                val replayedDelete = entries.getJSONObject(2).getJSONObject("payload")
                val cardId = replayedCreate.getString("cardId")
                assertEquals(!coldForkConflict, cardId == created.cardId)
                assertEquals(cardId, replayedReview.getString("cardId"))
                assertEquals(cardId, replayedDelete.getString("cardId"))
                assertTrue(replayedCreate.isNull("deletedAt"))
                assertFalse(replayedDelete.isNull("deletedAt"))
                assertEquals(formatIsoTimestamp(created.createdAtMillis), replayedCreate.getString("createdAt"))
                assertFalse(replayedCreate.has(dispatchedCardCreateKey))
                assertFalse(replayedDelete.has(dispatchedCardReplayKey))
                cleanedSource = true
                return base.push(apiBaseUrl, authorizationHeader, workspaceId, body)
            }

            override suspend fun createWorkspace(
                apiBaseUrl: String, bearerToken: String, name: String
            ): CloudWorkspaceSummary {
                assertTrue(cleanedSource)
                return base.createWorkspace(apiBaseUrl, bearerToken, name)
            }
        }
        try {
            environment.createSyncRepository(gateway).syncNow()
            throw AssertionError("Expected the create response to be lost.")
        } catch (error: IOException) {
            assertEquals("Create committed before losing the response", error.message)
        }
        val outbox = environment.database.outboxDao().loadAllOutboxEntries(workspaceId)
        assertTrue(JSONObject(outbox[2].payloadJson).getBoolean(dispatchedCardReplayKey))
        assertFalse(JSONObject(outbox[3].payloadJson).has(dispatchedCardCreateKey))
        val restarted = environment.createRestartedCloudAccountRuntime(gateway)
        if (coldForkConflict) {
            val preferences = restarted.cloudPreferencesStore
            val settings = preferences.currentCloudSettings()
            runCloudSyncCore(
                settings, workspaceId,
                CloudSyncSession(preferences.currentServerConfiguration().apiBaseUrl, "Bearer token", "user-1"),
                "1.0.0", gateway, preferences, restarted.syncLocalStore, CloudWorkspaceForkRecoveryMode.ENABLED
            )
            assertTrue(sawConflict)
            assertNull(restarted.syncLocalStore.loadBlockedSyncMessage(workspaceId, settings.installationId))
        } else {
            assertEquals(target.workspaceId, restarted.repository.completeLinkedWorkspaceTransition(
                CloudWorkspaceLinkSelection.CreateNew("Remote")
            ).workspaceId)
        }
        assertTrue(cleanedSource)
        assertFalse(restarted.syncLocalStore.hasDispatchedCardReplay(workspaceId))
    }

    @Test
    fun syncKeepsReviewHistoryImportMarkerWhenBootstrapPushCrashesAfterRemoteCommit() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        environment.seedWorkspaceData(workspaceId = workspaceId)
        val baseGateway = FakeCloudRemoteGateway.forBootstrapPushScenario(
            bootstrapRemoteIsEmptyResponses = listOf(true),
            bootstrapPushErrors = emptyList()
        )
        val interruptedGateway = object : CloudRemoteGateway by baseGateway {
            override suspend fun bootstrapPush(
                apiBaseUrl: String,
                authorizationHeader: String,
                workspaceId: String,
                body: JSONObject
            ): RemoteBootstrapPushResponse {
                val preCommitSyncState = requireNotNull(environment.database.syncStateDao().loadSyncState(workspaceId)) {
                    "Expected pending review-history import marker before bootstrap push."
                }
                assertTrue(preCommitSyncState.pendingReviewHistoryImport)
                assertFalse(preCommitSyncState.hasHydratedReviewHistory)

                baseGateway.bootstrapPush(
                    apiBaseUrl = apiBaseUrl,
                    authorizationHeader = authorizationHeader,
                    workspaceId = workspaceId,
                    body = body
                )

                val postCommitSyncState = requireNotNull(environment.database.syncStateDao().loadSyncState(workspaceId)) {
                    "Expected pending review-history import marker after bootstrap push commit."
                }
                assertTrue(postCommitSyncState.pendingReviewHistoryImport)
                assertFalse(postCommitSyncState.hasHydratedReviewHistory)
                throw IllegalStateException("Simulated process death after bootstrap hot state commit.")
            }
        }
        val interruptedRepository = environment.createSyncRepository(remoteGateway = interruptedGateway)

        environment.prepareLinkedCloudIdentity(localWorkspaceId = workspaceId)
        baseGateway.registerLinkedWorkspace(workspaceId = workspaceId)

        try {
            interruptedRepository.syncNow()
            throw AssertionError("Expected interrupted bootstrap push.")
        } catch (error: IllegalStateException) {
            assertEquals("Simulated process death after bootstrap hot state commit.", error.message)
        }

        val interruptedSyncState = requireNotNull(environment.database.syncStateDao().loadSyncState(workspaceId)) {
            "Expected sync state for workspace '$workspaceId' after interrupted bootstrap push."
        }
        assertTrue(interruptedSyncState.pendingReviewHistoryImport)
        assertFalse(interruptedSyncState.hasHydratedReviewHistory)
        assertEquals(1, baseGateway.bootstrapPushBodies.size)
        assertTrue(baseGateway.importReviewHistoryBodies.isEmpty())

        val resumedGateway = FakeCloudRemoteGateway.forReviewHistoryImportScenario(
            bootstrapRemoteIsEmptyResponses = listOf(false),
            importReviewHistoryErrors = emptyList()
        )
        resumedGateway.registerLinkedWorkspace(workspaceId = workspaceId)
        val resumedRepository = environment.createSyncRepository(remoteGateway = resumedGateway)

        resumedRepository.syncNow()

        val importedReviewEvent = resumedGateway.importReviewHistoryBodies.single()
            .getJSONArray("reviewEvents")
            .getJSONObject(0)
        val completedSyncState = requireNotNull(environment.database.syncStateDao().loadSyncState(workspaceId)) {
            "Expected sync state for workspace '$workspaceId' after resumed review-history import."
        }

        assertEquals("review-$workspaceId", importedReviewEvent.getString("reviewEventId"))
        assertEquals("card-$workspaceId", importedReviewEvent.getString("cardId"))
        assertFalse(completedSyncState.pendingReviewHistoryImport)
        assertTrue(completedSyncState.hasHydratedReviewHistory)
        assertEquals(listOf(workspaceId), resumedGateway.bootstrapPullWorkspaceIds)
        assertTrue(resumedGateway.bootstrapPushBodies.isEmpty())
        assertEquals(
            listOf(
                "bootstrap_pull",
                "import_review_history",
                "pull",
                "pull_review_history"
            ),
            resumedGateway.syncRequestEvents
        )
    }

    @Test
    fun syncRetriesBootstrapPushWhenPendingReviewHistoryMarkerSurvivesFailedPush() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        environment.seedWorkspaceData(workspaceId = workspaceId)
        val remoteGateway = FakeCloudRemoteGateway.forBootstrapPushScenario(
            bootstrapRemoteIsEmptyResponses = listOf(true, true),
            bootstrapPushErrors = listOf(IllegalStateException("Simulated bootstrap push failure before commit."))
        )
        val syncRepository = environment.createSyncRepository(remoteGateway = remoteGateway)

        environment.prepareLinkedCloudIdentity(localWorkspaceId = workspaceId)
        remoteGateway.registerLinkedWorkspace(workspaceId = workspaceId)

        try {
            syncRepository.syncNow()
            throw AssertionError("Expected failed bootstrap push.")
        } catch (error: IllegalStateException) {
            assertEquals("Simulated bootstrap push failure before commit.", error.message)
        }

        val failedSyncState = requireNotNull(environment.database.syncStateDao().loadSyncState(workspaceId)) {
            "Expected sync state for workspace '$workspaceId' after failed bootstrap push."
        }
        assertTrue(failedSyncState.pendingReviewHistoryImport)
        assertFalse(failedSyncState.hasHydratedReviewHistory)
        assertEquals(1, remoteGateway.bootstrapPushBodies.size)
        assertTrue(remoteGateway.importReviewHistoryBodies.isEmpty())

        syncRepository.syncNow()

        val importedReviewEvent = remoteGateway.importReviewHistoryBodies.single()
            .getJSONArray("reviewEvents")
            .getJSONObject(0)
        val completedSyncState = requireNotNull(environment.database.syncStateDao().loadSyncState(workspaceId)) {
            "Expected sync state for workspace '$workspaceId' after retrying bootstrap push."
        }

        assertEquals("review-$workspaceId", importedReviewEvent.getString("reviewEventId"))
        assertEquals("card-$workspaceId", importedReviewEvent.getString("cardId"))
        assertEquals(2, remoteGateway.bootstrapPushBodies.size)
        assertFalse(completedSyncState.pendingReviewHistoryImport)
        assertTrue(completedSyncState.hasHydratedReviewHistory)
        assertEquals(
            listOf(
                "bootstrap_pull",
                "bootstrap_push",
                "bootstrap_pull",
                "bootstrap_push",
                "import_review_history",
                "pull",
                "pull_review_history"
            ),
            remoteGateway.syncRequestEvents
        )
    }

    @Test
    fun syncResumesHistoryImportAfterBootstrapPushCrashWithNonemptyRemote() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        environment.seedWorkspaceData(workspaceId = workspaceId)
        val baseGateway = FakeCloudRemoteGateway.forBootstrapPushScenario(
            bootstrapRemoteIsEmptyResponses = listOf(true),
            bootstrapPushErrors = emptyList()
        )
        val interruptedGateway = object : CloudRemoteGateway by baseGateway {
            override suspend fun importReviewHistory(
                apiBaseUrl: String,
                authorizationHeader: String,
                workspaceId: String,
                body: JSONObject
            ): RemoteReviewHistoryImportResponse {
                throw IllegalStateException("Simulated process death before review history import.")
            }
        }
        val interruptedRepository = environment.createSyncRepository(remoteGateway = interruptedGateway)

        environment.prepareLinkedCloudIdentity(localWorkspaceId = workspaceId)
        baseGateway.registerLinkedWorkspace(workspaceId = workspaceId)

        try {
            interruptedRepository.syncNow()
            throw AssertionError("Expected interrupted review-history import.")
        } catch (error: IllegalStateException) {
            assertEquals("Simulated process death before review history import.", error.message)
        }

        val interruptedSyncState = requireNotNull(environment.database.syncStateDao().loadSyncState(workspaceId)) {
            "Expected sync state for workspace '$workspaceId' after interrupted bootstrap push."
        }
        assertTrue(interruptedSyncState.pendingReviewHistoryImport)
        assertFalse(interruptedSyncState.hasHydratedReviewHistory)
        assertEquals(1, baseGateway.bootstrapPushBodies.size)
        assertTrue(baseGateway.importReviewHistoryBodies.isEmpty())

        val resumedGateway = FakeCloudRemoteGateway.forReviewHistoryImportScenario(
            bootstrapRemoteIsEmptyResponses = listOf(false),
            importReviewHistoryErrors = emptyList()
        )
        resumedGateway.registerLinkedWorkspace(workspaceId = workspaceId)
        val resumedRepository = environment.createSyncRepository(remoteGateway = resumedGateway)

        resumedRepository.syncNow()

        val importedReviewEvent = resumedGateway.importReviewHistoryBodies.single()
            .getJSONArray("reviewEvents")
            .getJSONObject(0)
        val completedSyncState = requireNotNull(environment.database.syncStateDao().loadSyncState(workspaceId)) {
            "Expected sync state for workspace '$workspaceId' after resumed review-history import."
        }

        assertEquals("review-$workspaceId", importedReviewEvent.getString("reviewEventId"))
        assertEquals("card-$workspaceId", importedReviewEvent.getString("cardId"))
        assertFalse(completedSyncState.pendingReviewHistoryImport)
        assertTrue(completedSyncState.hasHydratedReviewHistory)
        assertEquals(listOf(workspaceId), resumedGateway.bootstrapPullWorkspaceIds)
        assertTrue(resumedGateway.bootstrapPushBodies.isEmpty())
        assertEquals(
            listOf(
                "bootstrap_pull",
                "import_review_history",
                "pull",
                "pull_review_history"
            ),
            resumedGateway.syncRequestEvents
        )
    }

    @Test
    fun syncRetriesReviewHistoryImportAfterReIdWithoutRestartingBootstrap() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        val seededCardId = environment.seedWorkspaceData(workspaceId = workspaceId)
        val originalReviewEventId = "review-$workspaceId"
        val remoteGateway = FakeCloudRemoteGateway.forReviewHistoryImportScenario(
            bootstrapRemoteIsEmptyResponses = listOf(true, false),
            importReviewHistoryErrors = listOf(
                createSyncWorkspaceForkRequiredError(
                    path = "/sync/review-history/import",
                    requestId = "request-review-history-1",
                    entityType = SyncEntityType.REVIEW_EVENT,
                    entityId = originalReviewEventId
                )
            )
        )
        val syncRepository = environment.createSyncRepository(remoteGateway = remoteGateway)

        environment.prepareLinkedCloudIdentity(localWorkspaceId = workspaceId)
        remoteGateway.registerLinkedWorkspace(workspaceId = workspaceId)

        syncRepository.syncNow()

        val recoveredReviewLog = environment.database.reviewLogDao().loadReviewLogs(workspaceId = workspaceId).single()
        val firstImportedReviewEvent = remoteGateway.importReviewHistoryBodies.first()
            .getJSONArray("reviewEvents")
            .getJSONObject(0)
        val secondImportedReviewEvent = remoteGateway.importReviewHistoryBodies.last()
            .getJSONArray("reviewEvents")
            .getJSONObject(0)
        val persistedSyncState = requireNotNull(environment.database.syncStateDao().loadSyncState(workspaceId)) {
            "Expected sync state for workspace '$workspaceId' after review-history import recovery."
        }

        assertEquals(SyncStatus.Idle, syncRepository.observeSyncStatus().first().status)
        assertNotNull(environment.database.cardDao().loadCard(seededCardId))
        assertEquals(seededCardId, recoveredReviewLog.cardId)
        assertTrue(recoveredReviewLog.reviewLogId != originalReviewEventId)
        assertEquals(originalReviewEventId, firstImportedReviewEvent.getString("reviewEventId"))
        assertEquals(recoveredReviewLog.reviewLogId, secondImportedReviewEvent.getString("reviewEventId"))
        assertEquals(1, remoteGateway.bootstrapPullWorkspaceIds.size)
        assertEquals(1, remoteGateway.bootstrapPushBodies.size)
        assertEquals(2, remoteGateway.importReviewHistoryBodies.size)
        assertTrue(persistedSyncState.hasHydratedReviewHistory)
        assertEquals(
            listOf(
                "bootstrap_pull",
                "bootstrap_push",
                "import_review_history",
                "import_review_history",
                "pull",
                "pull_review_history"
            ),
            remoteGateway.syncRequestEvents
        )
    }

    @Test
    fun syncBlocksRepeatedReviewHistoryImportForkConflictAfterAutomaticRecovery() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        environment.seedWorkspaceData(workspaceId = workspaceId)
        val originalReviewEventId = "review-$workspaceId"
        val remoteGateway = FakeCloudRemoteGateway.forReviewHistoryImportScenario(
            bootstrapRemoteIsEmptyResponses = listOf(true, false),
            importReviewHistoryErrors = listOf(
                createSyncWorkspaceForkRequiredError(
                    path = "/sync/review-history/import",
                    requestId = "request-review-history-1",
                    entityType = SyncEntityType.REVIEW_EVENT,
                    entityId = originalReviewEventId
                ),
                createSyncWorkspaceForkRequiredError(
                    path = "/sync/review-history/import",
                    requestId = "request-review-history-2",
                    entityType = SyncEntityType.REVIEW_EVENT,
                    entityId = originalReviewEventId
                )
            )
        )
        val syncRepository = environment.createSyncRepository(remoteGateway = remoteGateway)

        environment.prepareLinkedCloudIdentity(localWorkspaceId = workspaceId)
        remoteGateway.registerLinkedWorkspace(workspaceId = workspaceId)

        try {
            syncRepository.syncNow()
        } catch (_: Exception) {
        }

        val syncStatus = syncRepository.observeSyncStatus().first().status

        assertTrue(syncStatus is SyncStatus.Blocked)
        assertEquals(
            "Cloud sync review history import is blocked for workspace '$workspaceId': automatic local id recovery already repaired review_event '$originalReviewEventId' in this sync attempt and the backend still reports the same conflict. Reference: request-review-history-2",
            (syncStatus as SyncStatus.Blocked).message
        )
        assertEquals(1, remoteGateway.bootstrapPullWorkspaceIds.size)
        assertEquals(1, remoteGateway.bootstrapPushBodies.size)
        assertEquals(2, remoteGateway.importReviewHistoryBodies.size)
        assertEquals(
            listOf(
                "bootstrap_pull",
                "bootstrap_push",
                "import_review_history",
                "import_review_history"
            ),
            remoteGateway.syncRequestEvents
        )
    }
}
