package com.flashcardsopensourceapp.data.local.repository.cloudsync.sync

import android.content.Context
import androidx.room.Room
import androidx.room.withTransaction
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapEntry
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapPullResponse
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemotePullResponse
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemotePushOperationResult
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemotePushResponse
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteSyncChange
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.parseRemotePushResponse
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.database.entities.SyncStateEntity
import com.flashcardsopensourceapp.data.local.database.migrations.createAppDatabaseMigrations
import com.flashcardsopensourceapp.data.local.migrations.deleteMigrationDatabaseFixture
import com.flashcardsopensourceapp.data.local.migrations.dropReviewModeTablesForMigration
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.cards.CardDraft
import com.flashcardsopensourceapp.data.local.model.cards.CardEdits
import com.flashcardsopensourceapp.data.local.model.cards.buildCardMetadataJsonObject
import com.flashcardsopensourceapp.data.local.model.cards.decodeCardMetadataJson
import com.flashcardsopensourceapp.data.local.model.cards.defaultCardType
import com.flashcardsopensourceapp.data.local.model.cards.encodeDefaultCardMetadataJson
import com.flashcardsopensourceapp.data.local.model.cards.makeDefaultCardMetadata
import com.flashcardsopensourceapp.data.local.model.cloud.formatIsoTimestamp
import com.flashcardsopensourceapp.data.local.model.scheduling.FsrsCardState
import com.flashcardsopensourceapp.data.local.model.sync.SyncEntityType
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatus
import com.flashcardsopensourceapp.data.local.repository.cards.LocalCardsRepository
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.CloudIdentityTestEnvironment
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.FakeCloudRemoteGateway
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.clearCloudAndAiPreferences
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createSyncCardOutboxEntry
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

private const val hotRowReplayDatabaseName = "hot-row-replay-test.db"

@RunWith(AndroidJUnit4::class)
class LocalSyncRepositoryHotRowReplayTest {
    private val context: Context = ApplicationProvider.getApplicationContext()
    private lateinit var environment: CloudIdentityTestEnvironment

    @Before
    fun setUp() = runBlocking {
        deleteMigrationDatabaseFixture(context = context, databaseName = hotRowReplayDatabaseName)
        clearCloudAndAiPreferences(context = context)
        environment = openEnvironment()
    }

    @After
    fun tearDown() {
        try {
            if (::environment.isInitialized) environment.close()
        } finally {
            deleteMigrationDatabaseFixture(context = context, databaseName = hotRowReplayDatabaseName)
        }
    }

    private suspend fun openEnvironment(): CloudIdentityTestEnvironment {
        val database = Room.databaseBuilder(context, AppDatabase::class.java, hotRowReplayDatabaseName)
            .addMigrations(*createAppDatabaseMigrations())
            .build()
        return CloudIdentityTestEnvironment.open(context = context, database = database)
    }

    @Test
    fun migratedSyncReplaysPreviouslyAcknowledgedSuspensionAfterLegacyPushIsIgnored() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        val installationId = environment.cloudPreferencesStore.currentCloudSettings().installationId
        val dirtyCard = CardEntity(
            cardId = "card-dirty-bootstrap",
            workspaceId = workspaceId,
            frontText = "Local pending front",
            backText = "Local pending back",
            cardType = defaultCardType,
            metadataJson = encodeDefaultCardMetadataJson(createdAt = formatIsoTimestamp(100L)),
            dueAtMillis = null,
            createdAtMillis = 100L,
            updatedAtMillis = 200L,
            reps = 0,
            lapses = 0,
            fsrsCardState = FsrsCardState.NEW,
            fsrsStepIndex = null,
            fsrsStability = null,
            fsrsDifficulty = null,
            fsrsLastReviewedAtMillis = null,
            fsrsScheduledDays = null,
            deletedAtMillis = null,
            status = CardStatus.ACTIVE,
            lastSyncedOperationId = null
        )
        val maintenanceRevision = 9_007_199_254_740_991L
        val remoteCardPayload = createRemoteCardHotPayload(
            cardId = dirtyCard.cardId,
            frontText = "Remote winning front",
            backText = "Remote winning back",
            tags = listOf("remote"),
            clientUpdatedAt = "2026-04-02T15:55:57.000Z"
        )
        remoteCardPayload.put("status", "suspended")
        remoteCardPayload.getJSONObject("metadata").put("maintenanceRevision", maintenanceRevision)
        val pushedCardOperations = mutableListOf<JSONObject>()
        val hotPullCursors = mutableListOf<Long>()
        val baseGateway = FakeCloudRemoteGateway.standard()
        val remoteGateway = object : CloudRemoteGateway by baseGateway {
            override suspend fun bootstrapPull(
                apiBaseUrl: String,
                authorizationHeader: String,
                workspaceId: String,
                body: JSONObject
            ): RemoteBootstrapPullResponse {
                return RemoteBootstrapPullResponse(
                    entries = listOf(
                        RemoteBootstrapEntry(
                            entityType = SyncEntityType.CARD,
                            entityId = dirtyCard.cardId,
                            action = "upsert",
                            payload = JSONObject(remoteCardPayload.toString())
                        )
                    ),
                    nextCursor = null,
                    hasMore = false,
                    bootstrapHotChangeId = 25L,
                    remoteIsEmpty = false
                )
            }

            override suspend fun push(
                apiBaseUrl: String,
                authorizationHeader: String,
                workspaceId: String,
                body: JSONObject
            ): RemotePushResponse {
                val operations = body.getJSONArray("operations")
                repeat(operations.length()) { index ->
                    val operation = operations.getJSONObject(index)
                    if (operation.getString("entityType") == "card") {
                        pushedCardOperations.add(operation)
                        if (operation.optBoolean("contentOnly")) {
                            remoteCardPayload.put("frontText", operation.getJSONObject("payload").getString("frontText"))
                        }
                    }
                }
                return RemotePushResponse(
                    operations = List(operations.length()) { index ->
                        val operation = operations.getJSONObject(index)
                        RemotePushOperationResult(
                            operationId = operation.getString("operationId"),
                            resultingHotChangeId = if (operation.optBoolean("statusOnly")) 26L else null
                        )
                    }
                )
            }

            override suspend fun pull(
                apiBaseUrl: String,
                authorizationHeader: String,
                workspaceId: String,
                body: JSONObject
            ): RemotePullResponse {
                val afterHotChangeId = body.getLong("afterHotChangeId")
                hotPullCursors += afterHotChangeId
                if (pushedCardOperations.lastOrNull()?.optBoolean("statusOnly") == true) {
                    val canonical = JSONObject(remoteCardPayload.toString())
                        .put("status", "active")
                        .put("frontText", "Remote edit after local form opened")
                        .put("tags", JSONArray(listOf("remote-new")))
                        .put("reps", 1)
                        .put("dueAt", "2026-04-03T15:55:57.000Z")
                        .put("fsrsCardState", "review")
                        .put("fsrsStability", 2.0)
                        .put("fsrsDifficulty", 4.0)
                        .put("fsrsLastReviewedAt", "2026-04-02T15:55:57.000Z")
                        .put("fsrsScheduledDays", 1)
                    return RemotePullResponse(
                        changes = listOf(RemoteSyncChange(26L, SyncEntityType.CARD, dirtyCard.cardId, "upsert", canonical)),
                        nextHotChangeId = 26L,
                        hasMore = false,
                        entitlement = null
                    )
                }
                if (afterHotChangeId != 0L) {
                    return RemotePullResponse(
                        changes = emptyList(),
                        nextHotChangeId = afterHotChangeId,
                        hasMore = false,
                        entitlement = null
                    )
                }
                return RemotePullResponse(
                    changes = listOf(
                        RemoteSyncChange(
                            changeId = 25L,
                            entityType = SyncEntityType.CARD,
                            entityId = dirtyCard.cardId,
                            action = "upsert",
                            payload = JSONObject(remoteCardPayload.toString())
                        )
                    ),
                    nextHotChangeId = 25L,
                    hasMore = false,
                    entitlement = null
                )
            }
        }
        environment.database.cardDao().insertCard(dirtyCard)
        environment.database.outboxDao().insertOutboxEntry(
            createSyncCardOutboxEntry(
                outboxEntryId = "outbox-dirty-bootstrap",
                workspaceId = workspaceId,
                installationId = installationId,
                card = dirtyCard,
                createdAtMillis = 300L
            )
        )
        environment.prepareLinkedCloudIdentity(localWorkspaceId = workspaceId)
        baseGateway.registerLinkedWorkspace(workspaceId = workspaceId)

        val database = environment.database
        val v32State = requireNotNull(database.syncStateDao().loadSyncState(workspaceId)).copy(
            lastSyncCursor = "25",
            hasHydratedHotState = true,
            hasHydratedReviewHistory = true,
            lastReviewSequenceId = 9L
        )
        val legacyOutbox = database.outboxDao().loadAllOutboxEntries(workspaceId)
        database.withTransaction {
            database.syncStateDao().insertSyncState(v32State)
            val sqlite = database.openHelper.writableDatabase
            sqlite.execSQL("ALTER TABLE cards DROP COLUMN status")
            sqlite.execSQL("ALTER TABLE cards DROP COLUMN lastSyncedOperationId")
            sqlite.execSQL("DROP TABLE card_addition_guide_refresh")
            dropReviewModeTablesForMigration(sqlite)
            sqlite.version = 32
        }
        database.close()

        environment = openEnvironment()
        assertEquals(38, environment.database.openHelper.writableDatabase.version)
        assertEquals(installationId, environment.cloudPreferencesStore.currentCloudSettings().installationId)
        assertEquals(dirtyCard, environment.database.cardDao().loadCard(dirtyCard.cardId))
        assertEquals(legacyOutbox, environment.database.outboxDao().loadAllOutboxEntries(workspaceId))
        assertEquals(
            v32State.copy(lastSyncCursor = null, hasHydratedHotState = false),
            environment.database.syncStateDao().loadSyncState(workspaceId)
        )

        val syncRepository = environment.createSyncRepository(remoteGateway = remoteGateway)
        syncRepository.syncNow()

        val syncedCard = requireNotNull(environment.database.cardDao().loadCard(dirtyCard.cardId)) {
            "Expected dirty bootstrap card '${dirtyCard.cardId}' after sync."
        }
        val persistedSyncState = requireNotNull(environment.database.syncStateDao().loadSyncState(workspaceId)) {
            "Expected sync state for workspace '$workspaceId' after dirty bootstrap replay."
        }

        assertEquals(SyncStatus.Idle, syncRepository.observeSyncStatus().first().status)
        assertEquals("Remote winning front", syncedCard.frontText)
        assertEquals("Remote winning back", syncedCard.backText)
        assertEquals(CardStatus.SUSPENDED, syncedCard.status)
        assertEquals(9L, baseGateway.pullReviewHistoryBodies.single().getLong("afterReviewSequenceId"))
        assertEquals(0, environment.database.outboxDao().countOutboxEntries())
        assertEquals("25", persistedSyncState.lastSyncCursor)
        assertTrue(persistedSyncState.hasHydratedHotState)
        assertTrue(hotPullCursors.contains(0L))
        assertEquals(
            maintenanceRevision,
            decodeCardMetadataJson(metadataJson = syncedCard.metadataJson).maintenanceRevision
        )
        assertTrue(!pushedCardOperations.single().has("statusOnly"))
        val legacyPush = pushedCardOperations.single().getJSONObject("payload")
        assertEquals("Local pending front", legacyPush.getString("frontText"))
        assertTrue(!legacyPush.getJSONObject("metadata").has("maintenanceRevision"))
        assertTrue(!legacyPush.has("status"))

        val cardsRepository = LocalCardsRepository(
            database = environment.database,
            preferencesStore = environment.cloudPreferencesStore,
            syncLocalStore = environment.createSyncLocalStore()
        )
        cardsRepository.updateCard(
            cardId = dirtyCard.cardId,
            cardDraft = CardDraft(
                frontText = "Edited after pull",
                backText = syncedCard.backText,
                tags = listOf("remote")
            ),
            savedTags = listOf("remote")
        )
        syncRepository.syncNow()

        val editedOperation = pushedCardOperations.last()
        val editedPush = editedOperation.getJSONObject("payload")
        assertEquals(2, pushedCardOperations.size)
        assertTrue(!editedOperation.has("statusOnly"))
        assertEquals("Edited after pull", editedPush.getString("frontText"))
        assertEquals(maintenanceRevision, editedPush.getJSONObject("metadata").getLong("maintenanceRevision"))
        assertTrue(!editedPush.has("status"))
        assertEquals(CardStatus.SUSPENDED, cardsRepository.observeCard(dirtyCard.cardId).first()?.status)

        val statusOnlyDraft = cardsRepository.applyCardEdits(
            cardId = dirtyCard.cardId,
            edits = CardEdits(
                frontText = null,
                backText = null,
                savedFrontText = null,
                savedBackText = null,
                savedTags = listOf("before sync"),
                selectedTags = listOf("before sync"),
                status = CardStatus.ACTIVE
            )
        )
        assertEquals(
            CardDraft("Edited after pull", "Remote winning back", listOf("remote"), CardStatus.ACTIVE),
            statusOnlyDraft
        )
        syncRepository.syncNow()

        val statusOperation = pushedCardOperations.last()
        val statusPush = statusOperation.getJSONObject("payload")
        assertEquals(true, statusOperation.getBoolean("statusOnly"))
        assertTrue(!statusPush.has("statusOnly"))
        assertEquals("active", statusPush.getString("status"))
        assertEquals("Edited after pull", statusPush.getString("frontText"))
        assertEquals("Remote winning back", statusPush.getString("backText"))
        assertEquals("remote", statusPush.getJSONArray("tags").getString(0))
        assertEquals(listOf(0L, 25L, 25L), hotPullCursors)
        val reconciled = requireNotNull(cardsRepository.observeCard(dirtyCard.cardId).first())
        assertEquals(CardStatus.ACTIVE, reconciled.status)
        assertEquals("Remote edit after local form opened", reconciled.frontText)
        assertEquals(listOf("remote-new"), reconciled.tags)
        assertEquals(1, reconciled.reps)
        assertEquals(FsrsCardState.REVIEW, reconciled.fsrsCardState)
        assertEquals("2026-04-03T15:55:57.000Z", reconciled.dueAtMillis?.let(::formatIsoTimestamp))
        assertEquals(0, environment.database.outboxDao().countOutboxEntries())

        // The editor has no status intent once a toggle is reverted.
        val currentRow = requireNotNull(environment.database.cardDao().loadCard(dirtyCard.cardId))
        val unchangedDraft = cardsRepository.applyCardEdits(
            cardId = dirtyCard.cardId,
            edits = CardEdits(null, null, "Stale front", "Stale back", listOf("old"), listOf("old"), null)
        )
        assertEquals(CardDraft(reconciled.frontText, reconciled.backText, reconciled.tags, CardStatus.ACTIVE), unchangedDraft)
        assertEquals(currentRow, environment.database.cardDao().loadCard(dirtyCard.cardId))
        assertEquals(0, environment.database.outboxDao().countOutboxEntries())
    }

    @Test
    fun ignoredStatusPushReconcilesFromBootstrapAfterNewerPendingEdit() = runBlocking {
        verifyIgnoredStatusPushWithPendingEdit(includeTextInStatusEdit = false)
    }

    @Test
    fun ignoredCombinedEditReconcilesStatusAndTextFromBootstrap() = runBlocking {
        verifyIgnoredStatusPushWithPendingEdit(includeTextInStatusEdit = true)
    }

    private suspend fun verifyIgnoredStatusPushWithPendingEdit(includeTextInStatusEdit: Boolean) {
        val workspaceId = environment.requireLocalWorkspaceId()
        val cardId = environment.seedWorkspaceData(workspaceId = workspaceId)
        val missingCardId = "missing-$workspaceId"
        val original = requireNotNull(environment.database.cardDao().loadCard(cardId))
        environment.database.cardDao().insertCard(original.copy(cardId = missingCardId))
        val review = environment.database.reviewLogDao().loadReviewLogs().single { it.cardId == cardId }
        environment.database.reviewLogDao().insertReviewLog(
            review.copy(cardId = missingCardId, reviewLogId = "review-$missingCardId", clientEventId = "event-$missingCardId")
        )
        val localStore = environment.createSyncLocalStore()
        val cardsRepository = LocalCardsRepository(environment.database, environment.cloudPreferencesStore, localStore)
        val canonical = createRemoteCardHotPayload(
            cardId = cardId,
            frontText = "Canonical front",
            backText = "",
            tags = listOf("remote"),
            clientUpdatedAt = "2099-04-02T15:55:57.000Z"
        ).put("status", "active")
        val baseGateway = FakeCloudRemoteGateway.standard()
        val pushedBatches = mutableListOf<List<JSONObject>>()
        var bootstrapCalls = 0
        val remoteGateway = object : CloudRemoteGateway by baseGateway {
            override suspend fun push(
                apiBaseUrl: String,
                authorizationHeader: String,
                workspaceId: String,
                body: JSONObject
            ): RemotePushResponse {
                val operations = body.getJSONArray("operations")
                val batch = List(operations.length(), operations::getJSONObject)
                pushedBatches.add(batch)
                val results = batch.map { operation ->
                    JSONObject()
                        .put("operationId", operation.getString("operationId"))
                        .put("status", if (pushedBatches.size == 2 && operation.getJSONObject("payload").has("status")) "duplicate" else "ignored")
                        .put(
                            "resultingHotChangeId",
                            if (operation.getString("entityId") == missingCardId) JSONObject.NULL else 5L
                        )
                }
                return parseRemotePushResponse(JSONObject().put("operations", JSONArray(results)))
            }

            override suspend fun pull(
                apiBaseUrl: String,
                authorizationHeader: String,
                workspaceId: String,
                body: JSONObject
            ): RemotePullResponse {
                val after = body.getLong("afterHotChangeId")
                if (pushedBatches.size == 1 && after == 10L) {
                    cardsRepository.applyCardEdits(
                        cardId = cardId,
                        edits = CardEdits(
                            frontText = "Newer local question",
                            backText = null,
                            savedFrontText = null,
                            savedBackText = null,
                            savedTags = emptyList(),
                            selectedTags = emptyList(),
                            status = null
                        )
                    )
                }
                if (includeTextInStatusEdit && pushedBatches.size == 1) {
                    val hasMore = after == 10L
                    assertEquals(if (hasMore) 10L else 11L, after)
                    val changeId = after + 1L
                    val peer = JSONObject(canonical.toString())
                    if (hasMore) peer.put("frontText", "Earlier peer question")
                    return RemotePullResponse(
                        listOf(RemoteSyncChange(changeId, SyncEntityType.CARD, cardId, "upsert", peer)),
                        changeId,
                        hasMore,
                        null
                    )
                }
                val expectedCursor = if (includeTextInStatusEdit) 12L else 10L
                assertEquals(expectedCursor, after)
                return RemotePullResponse(emptyList(), expectedCursor, false, null)
            }

            override suspend fun bootstrapPull(
                apiBaseUrl: String,
                authorizationHeader: String,
                workspaceId: String,
                body: JSONObject
            ): RemoteBootstrapPullResponse {
                bootstrapCalls += 1
                assertTrue(body.isNull("cursor"))
                return RemoteBootstrapPullResponse(
                    entries = listOf(RemoteBootstrapEntry(SyncEntityType.CARD, cardId, "upsert", canonical)),
                    nextCursor = null,
                    hasMore = false,
                    bootstrapHotChangeId = if (includeTextInStatusEdit) 12L else 10L,
                    remoteIsEmpty = false
                )
            }
        }
        environment.prepareLinkedCloudIdentity(localWorkspaceId = workspaceId)
        baseGateway.registerLinkedWorkspace(workspaceId = workspaceId)
        val state = requireNotNull(environment.database.syncStateDao().loadSyncState(workspaceId))
        environment.database.syncStateDao().insertSyncState(
            state.copy(lastSyncCursor = "10", hasHydratedHotState = true, hasHydratedReviewHistory = true)
        )
        val suspendCard = CardEdits(
            frontText = null,
            backText = null,
            savedFrontText = null,
            savedBackText = null,
            savedTags = emptyList(),
            selectedTags = emptyList(),
            status = CardStatus.SUSPENDED
        )
        val cardEdit = if (includeTextInStatusEdit) suspendCard.copy(frontText = "Offline question") else suspendCard
        cardsRepository.applyCardEdits(cardId = cardId, edits = cardEdit)
        cardsRepository.applyCardEdits(cardId = missingCardId, edits = suspendCard)
        val syncRepository = environment.createSyncRepository(remoteGateway = remoteGateway)

        syncRepository.syncNow()

        val stillPending = requireNotNull(cardsRepository.observeCard(cardId).first())
        assertEquals("Newer local question", stillPending.frontText)
        // The ignored suspension has a canonical winner. Only the newer text edit is pending.
        assertEquals(CardStatus.ACTIVE, stillPending.status)
        assertEquals(1, localStore.countOutboxEntries(workspaceId))
        val firstBatchStatus = pushedBatches.single().single { it.getString("entityId") == cardId }
        assertEquals(!includeTextInStatusEdit, firstBatchStatus.optBoolean("statusOnly"))
        assertEquals("suspended", firstBatchStatus.getJSONObject("payload").getString("status"))
        val missingCard = requireNotNull(environment.database.cardDao().loadCard(missingCardId))
        assertTrue(missingCard.deletedAtMillis != null)
        assertTrue(environment.database.reviewLogDao().loadReviewLogs().any { it.cardId == missingCardId })

        syncRepository.syncNow()

        val secondBatch = pushedBatches.last()
        val edit = secondBatch.single()
        assertTrue(edit.getBoolean("contentOnly"))
        assertTrue(!edit.has("statusOnly"))
        assertTrue(!edit.getJSONObject("payload").has("status"))
        assertEquals("Newer local question", edit.getJSONObject("payload").getString("frontText"))
        val reconciled = requireNotNull(cardsRepository.observeCard(cardId).first())
        assertEquals("Canonical front", reconciled.frontText)
        assertEquals("", reconciled.backText)
        assertEquals(CardStatus.ACTIVE, reconciled.status)
        assertEquals(listOf("remote"), reconciled.tags)
        assertEquals(2, bootstrapCalls)
        assertEquals(0, localStore.countOutboxEntries(workspaceId))
    }

    @Test
    fun mixedPushReconcilesStatusAndLeavesRejectedOrMissingOperationsPending() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        val cardId = environment.seedWorkspaceData(workspaceId)
        val database = environment.database
        val pendingCardId = "card-edited-during-mixed-push"
        val seededCard = requireNotNull(database.cardDao().loadCard(cardId))
        database.cardDao().insertCard(seededCard.copy(cardId = pendingCardId))
        val localStore = environment.createSyncLocalStore()
        val cardsRepository = LocalCardsRepository(database, environment.cloudPreferencesStore, localStore)
        val baseGateway = FakeCloudRemoteGateway.standard()
        val rejection = "review_event payload.cardId must reference an existing card"
        val remoteGateway = object : CloudRemoteGateway by baseGateway {
            override suspend fun push(
                apiBaseUrl: String,
                authorizationHeader: String,
                workspaceId: String,
                body: JSONObject
            ): RemotePushResponse {
                val operations = body.getJSONArray("operations")
                val batch = List(operations.length(), operations::getJSONObject)
                val statusId = batch.single { it.optBoolean("statusOnly") }.getString("operationId")
                val reviewId = batch.single { it.getString("entityType") == "review_event" }.getString("operationId")
                val settingsId = batch.single { it.getString("entityType") == "workspace_scheduler_settings" }.getString("operationId")
                cardsRepository.applyCardEdits(
                    cardId = pendingCardId,
                    edits = CardEdits(
                        frontText = "Edited during push",
                        backText = null,
                        savedFrontText = seededCard.frontText,
                        savedBackText = null,
                        savedTags = emptyList(),
                        selectedTags = emptyList(),
                        status = null
                    )
                )
                return parseRemotePushResponse(JSONObject().put("operations", JSONArray(listOf(
                    JSONObject().put("operationId", reviewId).put("status", "rejected").put("error", rejection),
                    JSONObject().put("operationId", "unsent-operation").put("status", "applied"),
                    JSONObject().put("operationId", settingsId).put("status", "applied")
                        .put("entityType", "workspace_scheduler_settings").put("entityId", "another-workspace"),
                    JSONObject().put("operationId", statusId).put("status", "duplicate")
                        .put("entityType", "card").put("entityId", cardId)
                ))))
            }

            override suspend fun pull(
                apiBaseUrl: String,
                authorizationHeader: String,
                workspaceId: String,
                body: JSONObject
            ): RemotePullResponse {
                val canonical = createRemoteCardHotPayload(
                    cardId, "Canonical front", "Canonical back", listOf("remote"), "2099-04-02T15:55:57.000Z"
                ).put("status", "active")
                val pendingCardSnapshot = createRemoteCardHotPayload(
                    pendingCardId, "Remote front", "Remote back", emptyList(), "2099-04-02T15:55:57.000Z"
                )
                return RemotePullResponse(
                    changes = listOf(
                        RemoteSyncChange(11L, SyncEntityType.CARD, cardId, "upsert", canonical),
                        RemoteSyncChange(12L, SyncEntityType.CARD, pendingCardId, "upsert", pendingCardSnapshot)
                    ),
                    nextHotChangeId = 12L,
                    hasMore = false,
                    entitlement = null
                )
            }
        }
        environment.prepareLinkedCloudIdentity(localWorkspaceId = workspaceId)
        baseGateway.registerLinkedWorkspace(workspaceId = workspaceId)
        val state = requireNotNull(database.syncStateDao().loadSyncState(workspaceId))
        database.syncStateDao().insertSyncState(
            state.copy(lastSyncCursor = "10", hasHydratedHotState = true, hasHydratedReviewHistory = true)
        )
        val review = database.reviewLogDao().loadReviewLogs().single()
        localStore.enqueueReviewEventAppend(review.copy(cardId = "missing-card"))
        cardsRepository.applyCardEdits(cardId, CardEdits(null, null, null, null, emptyList(), emptyList(), CardStatus.SUSPENDED))
        localStore.enqueueWorkspaceSchedulerSettingsUpsert(
            requireNotNull(database.workspaceSchedulerSettingsDao().loadWorkspaceSchedulerSettings(workspaceId))
        )

        val syncRepository = environment.createSyncRepository(remoteGateway = remoteGateway)
        try {
            syncRepository.syncNow()
            throw AssertionError("Expected the incomplete push to fail sync.")
        } catch (error: CloudRemoteException) {
            assertTrue(error.message.orEmpty().contains(rejection))
            assertTrue(error.message.orEmpty().contains("No matching acknowledgment."))
        }
        val reconciled = requireNotNull(database.cardDao().loadCard(cardId))
        assertEquals("Canonical front", reconciled.frontText)
        assertEquals(CardStatus.ACTIVE, reconciled.status)
        assertEquals("Edited during push", database.cardDao().loadCard(pendingCardId)?.frontText)
        val pending = localStore.loadOutboxEntries(workspaceId)
        val pendingEdit = pending.single { it.operation.entityType == SyncEntityType.CARD }
        assertEquals(pendingCardId, pendingEdit.operation.entityId)
        assertEquals(0, pendingEdit.attemptCount)
        val rejected = pending - pendingEdit
        assertEquals(setOf(SyncEntityType.REVIEW_EVENT, SyncEntityType.WORKSPACE_SCHEDULER_SETTINGS),
            rejected.map { it.operation.entityType }.toSet())
        assertTrue(rejected.all { it.attemptCount == 1 })
        assertEquals("10", database.syncStateDao().loadSyncState(workspaceId)?.lastSyncCursor)
    }

    @Test
    fun syncReplaysBootstrapHotRowsDirtiedAfterBootstrapApplyBeforeFinalization() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        val installationId = environment.cloudPreferencesStore.currentCloudSettings().installationId
        val dirtyCardId = "card-final-dirty-bootstrap"
        val remoteCardPayload = createRemoteCardHotPayload(
            cardId = dirtyCardId,
            frontText = "Remote winning final front",
            backText = "Remote winning final back",
            tags = listOf("remote"),
            clientUpdatedAt = "2026-04-02T15:55:57.000Z"
        )
        val hotPullCursors: MutableList<Long> = mutableListOf()
        var dirtiedAfterFirstBootstrapPage: Boolean = false
        val baseGateway = FakeCloudRemoteGateway.standard()
        val remoteGateway = object : CloudRemoteGateway by baseGateway {
            override suspend fun bootstrapPull(
                apiBaseUrl: String,
                authorizationHeader: String,
                workspaceId: String,
                body: JSONObject
            ): RemoteBootstrapPullResponse {
                if (body.isNull("cursor")) {
                    return RemoteBootstrapPullResponse(
                        entries = listOf(
                            RemoteBootstrapEntry(
                                entityType = SyncEntityType.CARD,
                                entityId = dirtyCardId,
                                action = "upsert",
                                payload = JSONObject(remoteCardPayload.toString())
                            )
                        ),
                        nextCursor = "page-2",
                        hasMore = true,
                        bootstrapHotChangeId = 10L,
                        remoteIsEmpty = false
                    )
                }

                if (dirtiedAfterFirstBootstrapPage.not()) {
                    val appliedCard = requireNotNull(environment.database.cardDao().loadCard(dirtyCardId)) {
                        "Expected first bootstrap page to apply card '$dirtyCardId'."
                    }
                    val localEditedCard = appliedCard.copy(
                        frontText = "Local pending final front",
                        backText = "Local pending final back",
                        updatedAtMillis = 300L
                    )
                    environment.database.cardDao().updateCard(localEditedCard)
                    environment.database.outboxDao().insertOutboxEntry(
                        createSyncCardOutboxEntry(
                            outboxEntryId = "outbox-final-dirty-bootstrap",
                            workspaceId = workspaceId,
                            installationId = installationId,
                            card = localEditedCard,
                            createdAtMillis = 301L
                        )
                    )
                    dirtiedAfterFirstBootstrapPage = true
                }

                return RemoteBootstrapPullResponse(
                    entries = emptyList(),
                    nextCursor = null,
                    hasMore = false,
                    bootstrapHotChangeId = 25L,
                    remoteIsEmpty = false
                )
            }

            override suspend fun push(
                apiBaseUrl: String,
                authorizationHeader: String,
                workspaceId: String,
                body: JSONObject
            ): RemotePushResponse {
                val operations = body.getJSONArray("operations")
                return RemotePushResponse(
                    operations = List(operations.length()) { index ->
                        RemotePushOperationResult(
                            operationId = operations.getJSONObject(index).getString("operationId"),
                            resultingHotChangeId = null
                        )
                    }
                )
            }

            override suspend fun pull(
                apiBaseUrl: String,
                authorizationHeader: String,
                workspaceId: String,
                body: JSONObject
            ): RemotePullResponse {
                val afterHotChangeId = body.getLong("afterHotChangeId")
                hotPullCursors += afterHotChangeId
                if (afterHotChangeId != 0L) {
                    return RemotePullResponse(
                        changes = emptyList(),
                        nextHotChangeId = afterHotChangeId,
                        hasMore = false,
                        entitlement = null
                    )
                }
                return RemotePullResponse(
                    changes = listOf(
                        RemoteSyncChange(
                            changeId = 25L,
                            entityType = SyncEntityType.CARD,
                            entityId = dirtyCardId,
                            action = "upsert",
                            payload = JSONObject(remoteCardPayload.toString())
                        )
                    ),
                    nextHotChangeId = 25L,
                    hasMore = false,
                    entitlement = null
                )
            }
        }
        val syncRepository = environment.createSyncRepository(remoteGateway = remoteGateway)

        environment.prepareLinkedCloudIdentity(localWorkspaceId = workspaceId)
        baseGateway.registerLinkedWorkspace(workspaceId = workspaceId)

        syncRepository.syncNow()

        val syncedCard = requireNotNull(environment.database.cardDao().loadCard(dirtyCardId)) {
            "Expected dirty bootstrap card '$dirtyCardId' after final dirty-key replay."
        }
        val persistedSyncState = requireNotNull(environment.database.syncStateDao().loadSyncState(workspaceId)) {
            "Expected sync state for workspace '$workspaceId' after final dirty bootstrap replay."
        }

        assertEquals(SyncStatus.Idle, syncRepository.observeSyncStatus().first().status)
        assertTrue(dirtiedAfterFirstBootstrapPage)
        assertEquals("Remote winning final front", syncedCard.frontText)
        assertEquals("Remote winning final back", syncedCard.backText)
        assertEquals(0, environment.database.outboxDao().countOutboxEntries())
        assertEquals("25", persistedSyncState.lastSyncCursor)
        assertTrue(persistedSyncState.hasHydratedHotState)
        assertEquals(listOf(0L), hotPullCursors)
    }

    @Test
    fun syncPullsFromDurableHotCursorAfterOrdinaryPushResultingHotChangeId() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        val installationId = environment.cloudPreferencesStore.currentCloudSettings().installationId
        val localCardId = environment.seedWorkspaceData(workspaceId = workspaceId)
        val localCard = requireNotNull(environment.database.cardDao().loadCard(localCardId)) {
            "Expected seeded card '$localCardId' for workspace '$workspaceId'."
        }
        val remoteCardId = "card-remote-between-push"
        val remoteCardPayload = createRemoteCardHotPayload(
            cardId = remoteCardId,
            frontText = "Remote unseen front",
            backText = "Remote unseen back",
            tags = listOf("remote"),
            clientUpdatedAt = "2026-04-02T15:56:57.000Z"
        )
        val hotPullCursors = mutableListOf<Long>()
        val baseGateway = FakeCloudRemoteGateway.standard()
        val remoteGateway = object : CloudRemoteGateway by baseGateway {
            override suspend fun push(
                apiBaseUrl: String,
                authorizationHeader: String,
                workspaceId: String,
                body: JSONObject
            ): RemotePushResponse {
                val operations = body.getJSONArray("operations")
                return RemotePushResponse(
                    operations = List(operations.length()) { index ->
                        RemotePushOperationResult(
                            operationId = operations.getJSONObject(index).getString("operationId"),
                            resultingHotChangeId = 100L + index
                        )
                    }
                )
            }

            override suspend fun pull(
                apiBaseUrl: String,
                authorizationHeader: String,
                workspaceId: String,
                body: JSONObject
            ): RemotePullResponse {
                val afterHotChangeId = body.getLong("afterHotChangeId")
                hotPullCursors += afterHotChangeId
                if (afterHotChangeId != 5L) {
                    return RemotePullResponse(
                        changes = emptyList(),
                        nextHotChangeId = afterHotChangeId,
                        hasMore = false,
                        entitlement = null
                    )
                }
                return RemotePullResponse(
                    changes = listOf(
                        RemoteSyncChange(
                            changeId = 6L,
                            entityType = SyncEntityType.CARD,
                            entityId = remoteCardId,
                            action = "upsert",
                            payload = JSONObject(remoteCardPayload.toString())
                        )
                    ),
                    nextHotChangeId = 100L,
                    hasMore = false,
                    entitlement = null
                )
            }
        }
        environment.database.syncStateDao().insertSyncState(
            SyncStateEntity(
                workspaceId = workspaceId,
                lastSyncCursor = "5",
                lastReviewSequenceId = 0L,
                hasHydratedHotState = true,
                hasHydratedReviewHistory = true,
                pendingReviewHistoryImport = false,
                lastSyncAttemptAtMillis = null,
                lastSuccessfulSyncAtMillis = 400L,
                lastSyncError = null,
                blockedInstallationId = null
            )
        )
        environment.database.outboxDao().insertOutboxEntry(
            createSyncCardOutboxEntry(
                outboxEntryId = "outbox-local-card",
                workspaceId = workspaceId,
                installationId = installationId,
                card = localCard,
                createdAtMillis = 500L
            )
        )
        val syncRepository = environment.createSyncRepository(remoteGateway = remoteGateway)

        environment.prepareLinkedCloudIdentity(localWorkspaceId = workspaceId)
        baseGateway.registerLinkedWorkspace(workspaceId = workspaceId)

        syncRepository.syncNow()

        val remoteCard = requireNotNull(environment.database.cardDao().loadCard(remoteCardId)) {
            "Expected pull to apply remote card '$remoteCardId'."
        }
        val persistedSyncState = requireNotNull(environment.database.syncStateDao().loadSyncState(workspaceId)) {
            "Expected sync state for workspace '$workspaceId' after ordinary push sync."
        }

        assertEquals(SyncStatus.Idle, syncRepository.observeSyncStatus().first().status)
        assertEquals(listOf(5L), hotPullCursors)
        assertEquals("Remote unseen front", remoteCard.frontText)
        assertEquals("Remote unseen back", remoteCard.backText)
        assertEquals(defaultCardType, remoteCard.cardType)
        assertEquals(
            "2026-04-02T15:50:57.000Z",
            decodeCardMetadataJson(metadataJson = remoteCard.metadataJson).source?.createdAt
        )
        assertEquals(0, environment.database.outboxDao().countOutboxEntries())
        assertEquals("100", persistedSyncState.lastSyncCursor)
        assertTrue(baseGateway.bootstrapPullWorkspaceIds.isEmpty())
    }
}

private fun createRemoteCardHotPayload(
    cardId: String,
    frontText: String,
    backText: String,
    tags: List<String>,
    clientUpdatedAt: String
): JSONObject {
    return JSONObject()
        .put("cardId", cardId)
        .put("frontText", frontText)
        .put("backText", backText)
        .put("cardType", defaultCardType)
        .put(
            "metadata",
            buildCardMetadataJsonObject(
                metadata = makeDefaultCardMetadata(createdAt = "2026-04-02T15:50:57.000Z")
            )
        )
        .put("tags", JSONArray(tags))
        .put("effortLevel", "fast")
        .put("dueAt", JSONObject.NULL)
        .put("createdAt", "2026-04-02T15:50:57.000Z")
        .put("clientUpdatedAt", clientUpdatedAt)
        .put("reps", 0)
        .put("lapses", 0)
        .put("fsrsCardState", "new")
        .put("fsrsStepIndex", JSONObject.NULL)
        .put("fsrsStability", JSONObject.NULL)
        .put("fsrsDifficulty", JSONObject.NULL)
        .put("fsrsLastReviewedAt", JSONObject.NULL)
        .put("fsrsScheduledDays", JSONObject.NULL)
        .put("deletedAt", JSONObject.NULL)
}
