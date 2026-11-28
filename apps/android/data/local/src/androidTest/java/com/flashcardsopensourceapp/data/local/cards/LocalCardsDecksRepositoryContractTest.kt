package com.flashcardsopensourceapp.data.local.cards

import androidx.test.ext.junit.runners.AndroidJUnit4
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.cards.CardDraft
import com.flashcardsopensourceapp.data.local.model.cards.CardEdits
import com.flashcardsopensourceapp.data.local.model.cards.CardFilter
import com.flashcardsopensourceapp.data.local.model.cards.DeckDraft
import com.flashcardsopensourceapp.data.local.model.cards.defaultCardType
import com.flashcardsopensourceapp.data.local.model.cards.encodeDefaultCardMetadataJson
import com.flashcardsopensourceapp.data.local.model.cloud.formatIsoTimestamp
import com.flashcardsopensourceapp.data.local.model.scheduling.FsrsCardState
import com.flashcardsopensourceapp.data.local.model.cards.buildDeckFilterDefinition
import com.flashcardsopensourceapp.data.local.support.LocalDatabaseTestRuntime
import com.flashcardsopensourceapp.data.local.support.bootstrapTestWorkspace
import com.flashcardsopensourceapp.data.local.support.closeLocalDatabaseTestRuntime
import com.flashcardsopensourceapp.data.local.support.createLocalDatabaseTestRuntime
import com.flashcardsopensourceapp.data.local.support.createTestCardsRepository
import com.flashcardsopensourceapp.data.local.support.createTestDecksRepository
import com.flashcardsopensourceapp.data.local.support.createTestWorkspaceRepository
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class LocalCardsDecksRepositoryContractTest {
    private lateinit var runtime: LocalDatabaseTestRuntime
    private val database: AppDatabase
        get() = runtime.database

    @Before
    fun setUp() = runBlocking {
        runtime = createLocalDatabaseTestRuntime()
    }

    @After
    fun tearDown() {
        if (::runtime.isInitialized) {
            closeLocalDatabaseTestRuntime(runtime = runtime)
        }
    }

    @Test
    fun cardsDecksAndWorkspaceSummariesFollowAlignedContract(): Unit = runBlocking {
        bootstrapTestWorkspace(runtime = runtime, currentTimeMillis = 100L)
        val cardsRepository = createTestCardsRepository(runtime = runtime)
        val decksRepository = createTestDecksRepository(runtime = runtime)
        val workspaceRepository = createTestWorkspaceRepository(runtime = runtime)

        cardsRepository.createCard(
            cardDraft = CardDraft(
                frontText = "What is a ViewModel?",
                backText = "A lifecycle-aware state holder for a screen.",
                tags = listOf("android", "state"),
            )
        )
        cardsRepository.createCard(
            cardDraft = CardDraft(
                frontText = "What is SQLite used for?",
                backText = "Persistent local storage.",
                tags = listOf("storage"),
            )
        )
        decksRepository.createDeck(
            deckDraft = DeckDraft(
                name = "Storage Cards",
                filterDefinition = buildDeckFilterDefinition(
                    tags = listOf("storage")
                )
            )
        )

        val cards = cardsRepository.observeCards(
            searchQuery = "",
            filter = CardFilter(
                tags = emptyList(),
            )
        ).first()
        val decks = decksRepository.observeDecks().first()
        val tagsSummary = workspaceRepository.observeWorkspaceTagsSummary().first()
        val overview = workspaceRepository.observeWorkspaceOverview().first()

        assertEquals(2, cards.size)
        assertTrue(decks.any { deck -> deck.name == "Storage Cards" && deck.totalCards == 1 })
        assertTrue(tagsSummary.tags.any { tag -> tag.tag == "android" && tag.cardsCount == 1 })
        assertTrue(tagsSummary.tags.any { tag -> tag.tag == "storage" && tag.cardsCount == 1 })
        assertEquals(2, overview?.totalCards)
        assertEquals(1, overview?.deckCount)
        assertEquals(2, overview?.dueCount)
        assertEquals(2, overview?.newCount)
    }

    @Test
    fun editorSaveReconcilesManagedImageStateAgainstLatestRoomRow(): Unit = runBlocking {
        val workspaceId = bootstrapTestWorkspace(runtime = runtime, currentTimeMillis = 100L)
        val cardsRepository = createTestCardsRepository(runtime = runtime)
        val savedFront = "Original question ![Chart](fcasset:chart?state=pending \"image title\")"
        val savedBack = "Original answer ![Example](fcasset:example?state=pending)"
        cardsRepository.createCard(CardDraft(savedFront, savedBack, emptyList()))
        val card = database.cardDao().loadCards(workspaceId).single()

        database.cardDao().updateCard(card.copy(
            frontText = "Synced question ![Chart](fcasset:chart \"image title\")",
            backText = "Synced answer ![Example](fcasset:example?state=failed)"
        ))

        val saved = cardsRepository.applyCardEdits(
            cardId = card.cardId,
            edits = CardEdits(
                frontText = "Edited question ![Edited caption](fcasset:chart?state=pending \"image title\")",
                backText = "Edited answer ![Replacement](fcasset:replacement)",
                savedFrontText = savedFront,
                savedBackText = savedBack,
                savedTags = emptyList(),
                selectedTags = emptyList(),
                status = CardStatus.SUSPENDED
            )
        )

        val current = requireNotNull(database.cardDao().loadCard(card.cardId))
        val expectedFront = "Edited question ![Edited caption](fcasset:chart \"image title\")"
        val expectedBack = "Edited answer ![Replacement](fcasset:replacement)"
        assertEquals(expectedFront, current.frontText)
        assertEquals(expectedBack, current.backText)
        assertEquals(CardDraft(expectedFront, expectedBack, emptyList(), CardStatus.SUSPENDED), saved)
        val payload = JSONObject(database.outboxDao().loadAllOutboxEntries(workspaceId).last().payloadJson)
        assertEquals(expectedFront, payload.getString("frontText"))
        assertEquals(expectedBack, payload.getString("backText"))
        assertEquals("suspended", payload.getString("status"))
        assertTrue(!payload.has("statusOnly"))
    }

    @Test
    fun observeCardsWithRelationsOrdersCardsByUpdatedAtDescending(): Unit = runBlocking {
        val workspaceId = bootstrapTestWorkspace(runtime = runtime, currentTimeMillis = 100L)
        val olderCard = CardEntity(
            cardId = "card-older",
            workspaceId = workspaceId,
            frontText = "Older",
            backText = "Back",
            cardType = defaultCardType,
            metadataJson = encodeDefaultCardMetadataJson(createdAt = formatIsoTimestamp(100L)),
            dueAtMillis = null,
            createdAtMillis = 100L,
            updatedAtMillis = 100L,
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
        val newerCard = CardEntity(
            cardId = "card-newer",
            workspaceId = workspaceId,
            frontText = "Newer",
            backText = "Back",
            cardType = defaultCardType,
            metadataJson = encodeDefaultCardMetadataJson(createdAt = formatIsoTimestamp(200L)),
            dueAtMillis = null,
            createdAtMillis = 200L,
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

        database.cardDao().insertCard(card = olderCard)
        database.cardDao().insertCard(card = newerCard)
        database.cardDao().updateCard(
            card = olderCard.copy(
                frontText = "Older updated",
                updatedAtMillis = 300L
            )
        )

        val orderedCardIds = database.cardDao().observeCardsWithRelations().first().map { card ->
            card.card.cardId
        }

        assertEquals(listOf("card-older", "card-newer"), orderedCardIds)
    }
}
