package com.flashcardsopensourceapp.data.local.review

import androidx.test.ext.junit.runners.AndroidJUnit4
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.review.loadTopActiveReviewCard
import com.flashcardsopensourceapp.data.local.model.cards.CardDraft
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.cards.DeckDraft
import com.flashcardsopensourceapp.data.local.model.review.PendingReviewedCard
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.data.local.model.review.ReviewIntervalDescription
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.model.review.ReviewSessionQueryInputs
import com.flashcardsopensourceapp.data.local.model.cards.buildDeckFilterDefinition
import com.flashcardsopensourceapp.data.local.repository.CardUnavailableException
import com.flashcardsopensourceapp.data.local.support.LocalDatabaseTestRuntime
import com.flashcardsopensourceapp.data.local.support.bootstrapTestWorkspace
import com.flashcardsopensourceapp.data.local.support.closeLocalDatabaseTestRuntime
import com.flashcardsopensourceapp.data.local.support.createLocalDatabaseTestRuntime
import com.flashcardsopensourceapp.data.local.support.createTestCardsRepository
import com.flashcardsopensourceapp.data.local.support.createTestDecksRepository
import com.flashcardsopensourceapp.data.local.support.createTestReviewRepository
import com.flashcardsopensourceapp.data.local.support.makeDueReviewOrderingCardEntity
import com.flashcardsopensourceapp.data.local.support.makeNewReviewOrderingCardEntity
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class LocalReviewQueueContractTest {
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
    fun suspendingAnExistingCardRemovesItFromReviewAndWidgetUntilResumed(): Unit = runBlocking {
        val workspaceId = bootstrapTestWorkspace(runtime = runtime, currentTimeMillis = 100L)
        val cardsRepository = createTestCardsRepository(runtime = runtime)
        val reviewRepository = createTestReviewRepository(runtime = runtime)
        val original = makeDueReviewOrderingCardEntity(
            cardId = "reviewed-card",
            workspaceId = workspaceId,
            dueAtMillis = 300L,
            createdAtMillis = 100L,
            updatedAtMillis = 200L
        )
        database.cardDao().insertCard(original)
        val reviewed = requireNotNull(cardsRepository.observeCard(original.cardId).first())
        assertEquals(original.cardId, reviewRepository.observeReviewQueueHead().first()?.topCard?.cardId)

        suspend fun saveStatus(status: CardStatus) {
            cardsRepository.updateCard(
                cardId = original.cardId,
                cardDraft = CardDraft(reviewed.frontText, reviewed.backText, reviewed.tags, status),
                savedTags = reviewed.tags
            )
        }

        saveStatus(CardStatus.SUSPENDED)

        val suspended = requireNotNull(cardsRepository.observeCard(original.cardId).first())
        assertEquals(CardStatus.SUSPENDED, suspended.status)
        assertEquals(reviewed, suspended.copy(status = reviewed.status, updatedAtMillis = reviewed.updatedAtMillis))
        assertNull(reviewRepository.loadActiveReviewCard(selectedFilter = ReviewFilter.AllCards, cardId = original.cardId))
        val widget = requireNotNull(reviewRepository.observeReviewQueueHead().first())
        assertEquals(0, widget.dueCount)
        assertNull(widget.nextDueAtMillis)
        assertTrue(widget.nextCards.isEmpty())
        val rejection = runCatching {
            reviewRepository.recordReview(
                cardId = original.cardId,
                rating = ReviewRating.GOOD,
                reviewedAtMillis = System.currentTimeMillis()
            )
        }
        assertTrue(rejection.exceptionOrNull() is CardUnavailableException)
        assertEquals(0, database.reviewLogDao().countReviewLogs())

        saveStatus(CardStatus.ACTIVE)

        val resumed = requireNotNull(cardsRepository.observeCard(original.cardId).first())
        assertEquals(reviewed, resumed.copy(updatedAtMillis = reviewed.updatedAtMillis))
        assertEquals(original.cardId, reviewRepository.observeReviewQueueHead().first()?.topCard?.cardId)
    }

    @Test
    fun previewInvalidationRestartsPagingAfterASuspension(): Unit = runBlocking {
        val workspaceId = bootstrapTestWorkspace(runtime = runtime, currentTimeMillis = 100L)
        val reviewRepository = createTestReviewRepository(runtime = runtime)
        val cards = (1..3).map { index ->
            makeNewReviewOrderingCardEntity(
                cardId = "preview-card-$index",
                workspaceId = workspaceId,
                createdAtMillis = index.toLong(),
                updatedAtMillis = index.toLong()
            )
        }
        cards.forEach { card -> database.cardDao().insertCard(card) }

        suspend fun loadPageIds(offset: Int): List<String> {
            return reviewRepository.loadReviewTimelinePage(
                selectedFilter = ReviewFilter.AllCards,
                pendingReviewedCards = emptySet(),
                offset = offset,
                limit = 1
            ).cards.map { card -> card.cardId }
        }

        val initialInvalidation = CompletableDeferred<Unit>()
        val nextInvalidation = async(start = CoroutineStart.UNDISPATCHED) {
            reviewRepository.observeReviewTimelineInvalidations().onEach {
                initialInvalidation.complete(Unit)
            }.drop(1).first()
        }
        withTimeout(5_000L) { initialInvalidation.await() }
        assertEquals(listOf(cards[0].cardId), loadPageIds(offset = 0))
        assertEquals(listOf(cards[1].cardId), loadPageIds(offset = 1))

        database.cardDao().updateCard(cards[0].copy(status = CardStatus.SUSPENDED))
        withTimeout(5_000L) { nextInvalidation.await() }

        assertEquals(listOf(cards[1].cardId), loadPageIds(offset = 0))
        assertEquals(listOf(cards[2].cardId), loadPageIds(offset = 1))
        assertEquals(emptyList<String>(), loadPageIds(offset = 2))
    }

    @Test
    fun reviewRepositoryResolvesMissingFiltersAndCountsPendingCards(): Unit = runBlocking {
        bootstrapTestWorkspace(runtime = runtime, currentTimeMillis = 100L)
        val cardsRepository = createTestCardsRepository(runtime = runtime)
        val decksRepository = createTestDecksRepository(runtime = runtime)
        val reviewRepository = createTestReviewRepository(runtime = runtime)

        cardsRepository.createCard(
            cardDraft = CardDraft(
                frontText = "UI basics",
                backText = "Compose UI",
                tags = listOf("ui"),
            )
        )
        cardsRepository.createCard(
            cardDraft = CardDraft(
                frontText = "Material components",
                backText = "Material 3",
                tags = listOf("ui"),
            )
        )
        cardsRepository.createCard(
            cardDraft = CardDraft(
                frontText = "Offline sync",
                backText = "Queue writes locally first.",
                tags = listOf("sync"),
            )
        )
        decksRepository.createDeck(
            deckDraft = DeckDraft(
                name = "UI cards",
                filterDefinition = buildDeckFilterDefinition(
                    tags = listOf("ui")
                )
            )
        )

        val orderedCards = database.cardDao().observeCardsWithRelations().first().map { card ->
            card.card
        }

        val allCardsSnapshot = reviewRepository.observeReviewSession(
            selectedFilter = ReviewFilter.Deck(deckId = "missing-deck"),
            queryInputs = flowOf(
                ReviewSessionQueryInputs(
                    pendingReviewedCards = emptySet(),
                    presentedCardId = null,
                    preparedNextCardId = null,
                    nowMillis = System.currentTimeMillis()
                )
            )
        ).first()
        val pendingSnapshot = reviewRepository.observeReviewSession(
            selectedFilter = ReviewFilter.AllCards,
            queryInputs = flowOf(
                ReviewSessionQueryInputs(
                    pendingReviewedCards = setOf(
                        PendingReviewedCard(
                            cardId = orderedCards.first().cardId,
                            updatedAtMillis = orderedCards.first().updatedAtMillis
                        )
                    ),
                    presentedCardId = null,
                    preparedNextCardId = null,
                    nowMillis = System.currentTimeMillis()
                )
            )
        ).first()
        val tagSnapshot = reviewRepository.observeReviewSession(
            selectedFilter = ReviewFilter.Tags(tags = listOf("ui")),
            queryInputs = flowOf(
                ReviewSessionQueryInputs(
                    pendingReviewedCards = emptySet(),
                    presentedCardId = null,
                    preparedNextCardId = null,
                    nowMillis = System.currentTimeMillis()
                )
            )
        ).first()
        assertEquals(ReviewFilter.AllCards, allCardsSnapshot.selectedFilter)
        assertEquals(3, allCardsSnapshot.dueCount)
        assertEquals(3, allCardsSnapshot.totalCount)
        assertEquals(2, pendingSnapshot.remainingCount)
        assertEquals(3, pendingSnapshot.dueCount)
        assertEquals(3, pendingSnapshot.totalCount)
        assertEquals(2, tagSnapshot.dueCount)
        assertEquals(2, tagSnapshot.totalCount)
        assertEquals(
            ReviewIntervalDescription.Minutes(count = 10),
            tagSnapshot.answerOptions.first { option ->
                option.rating == ReviewRating.GOOD
            }.intervalDescription
        )
    }

    @Test
    fun reviewTimelinePageMovesAlreadyRatedCardsToTail(): Unit = runBlocking {
        bootstrapTestWorkspace(runtime = runtime, currentTimeMillis = 100L)
        val cardsRepository = createTestCardsRepository(runtime = runtime)
        val reviewRepository = createTestReviewRepository(runtime = runtime)

        cardsRepository.createCard(
            cardDraft = CardDraft(
                frontText = "First",
                backText = "One",
                tags = listOf("alpha"),
            )
        )
        cardsRepository.createCard(
            cardDraft = CardDraft(
                frontText = "Second",
                backText = "Two",
                tags = listOf("beta"),
            )
        )
        cardsRepository.createCard(
            cardDraft = CardDraft(
                frontText = "Third",
                backText = "Three",
                tags = listOf("gamma"),
            )
        )

        val orderedCards = database.cardDao().observeCardsWithRelations().first().map { card ->
            card.card
        }
        val pendingCards = orderedCards.take(2).map { card ->
            PendingReviewedCard(
                cardId = card.cardId,
                updatedAtMillis = card.updatedAtMillis
            )
        }.toSet()

        val page = reviewRepository.loadReviewTimelinePage(
            selectedFilter = ReviewFilter.AllCards,
            pendingReviewedCards = pendingCards,
            offset = 0,
            limit = 10
        )

        assertEquals(3, page.cards.size)
        assertEquals(pendingCards.map { card -> card.cardId }.toSet(), page.cards.takeLast(2).map { card -> card.cardId }.toSet())
        assertFalse(page.cards.first().cardId in pendingCards.map { card -> card.cardId }.toSet())
        assertTrue(page.hasMoreCards.not())
    }

    @Test
    fun reviewQueuePrioritizesRecentlyReviewedDueCardsBeforeOtherDueNewCardsAndFutureCards(): Unit = runBlocking {
        val nowMillis = System.currentTimeMillis()
        val fiveMinutesMillis = 5 * 60 * 1_000L
        val fortyFiveMinutesMillis = 45 * 60 * 1_000L
        val oneDayMillis = 86_400_000L
        val workspaceId = bootstrapTestWorkspace(runtime = runtime, currentTimeMillis = nowMillis)
        val reviewRepository = createTestReviewRepository(runtime = runtime)

        database.cardDao().insertCards(
            listOf(
                makeDueReviewOrderingCardEntity(
                    cardId = "old-due-card",
                    workspaceId = workspaceId,
                    dueAtMillis = nowMillis - oneDayMillis,
                    createdAtMillis = nowMillis - (2 * oneDayMillis),
                    updatedAtMillis = nowMillis - (2 * oneDayMillis)
                ),
                makeNewReviewOrderingCardEntity(
                    cardId = "new-card",
                    workspaceId = workspaceId,
                    createdAtMillis = nowMillis - oneDayMillis,
                    updatedAtMillis = nowMillis - oneDayMillis
                ),
                makeDueReviewOrderingCardEntity(
                    cardId = "future-card",
                    workspaceId = workspaceId,
                    dueAtMillis = nowMillis + oneDayMillis,
                    createdAtMillis = nowMillis - oneDayMillis,
                    updatedAtMillis = nowMillis - oneDayMillis
                ).copy(fsrsLastReviewedAtMillis = nowMillis),
                makeDueReviewOrderingCardEntity(
                    cardId = "due-last-hour-old-review-card",
                    workspaceId = workspaceId,
                    dueAtMillis = nowMillis - fiveMinutesMillis,
                    createdAtMillis = nowMillis - fiveMinutesMillis,
                    updatedAtMillis = nowMillis - fiveMinutesMillis
                ).copy(fsrsLastReviewedAtMillis = nowMillis - oneDayMillis),
                makeDueReviewOrderingCardEntity(
                    cardId = "recent-due-1115-card",
                    workspaceId = workspaceId,
                    dueAtMillis = nowMillis - fortyFiveMinutesMillis,
                    createdAtMillis = nowMillis - fortyFiveMinutesMillis,
                    updatedAtMillis = nowMillis - fortyFiveMinutesMillis
                ),
                makeDueReviewOrderingCardEntity(
                    cardId = "recent-due-1155-card",
                    workspaceId = workspaceId,
                    dueAtMillis = nowMillis - fiveMinutesMillis,
                    createdAtMillis = nowMillis - fiveMinutesMillis,
                    updatedAtMillis = nowMillis - fiveMinutesMillis
                )
            )
        )

        val sessionSnapshot = reviewRepository.observeReviewSession(
            selectedFilter = ReviewFilter.AllCards,
            queryInputs = flowOf(
                ReviewSessionQueryInputs(
                    pendingReviewedCards = emptySet(),
                    presentedCardId = null,
                    preparedNextCardId = null,
                    nowMillis = System.currentTimeMillis()
                )
            )
        ).first()
        val timelinePage = reviewRepository.loadReviewTimelinePage(
            selectedFilter = ReviewFilter.AllCards,
            pendingReviewedCards = emptySet(),
            offset = 0,
            limit = 10
        )
        val topReviewCard = loadTopActiveReviewCard(
            reviewCardSelectionDao = database.reviewCardSelectionDao(),
            workspaceId = workspaceId,
            nowMillis = nowMillis,
            tagNames = emptyList()
        )

        assertEquals(
            listOf("recent-due-1115-card", "recent-due-1155-card", "old-due-card", "due-last-hour-old-review-card", "new-card"),
            sessionSnapshot.cards.map { card -> card.cardId }
        )
        assertEquals(5, sessionSnapshot.dueCount)
        assertEquals(6, sessionSnapshot.totalCount)
        assertEquals(
            listOf("recent-due-1115-card", "recent-due-1155-card", "old-due-card", "due-last-hour-old-review-card", "new-card", "future-card"),
            timelinePage.cards.map { card -> card.cardId }
        )
        assertEquals("recent-due-1115-card", topReviewCard?.cardId)
    }

    @Test
    fun reviewRepositoryLoadsBoundedReviewQueueWindowAndSqlCounts(): Unit = runBlocking {
        val nowMillis = 12 * 60 * 60 * 1_000L
        val workspaceId = bootstrapTestWorkspace(runtime = runtime, currentTimeMillis = nowMillis)
        val reviewRepository = createTestReviewRepository(runtime = runtime)

        database.cardDao().insertCards(
            (0 until 10).map { index ->
                makeNewReviewOrderingCardEntity(
                    cardId = "new-card-${index.toString().padStart(length = 2, padChar = '0')}",
                    workspaceId = workspaceId,
                    createdAtMillis = 1_000L + index,
                    updatedAtMillis = 1_000L + index
                )
            }
        )

        val sessionSnapshot = reviewRepository.observeReviewSession(
            selectedFilter = ReviewFilter.AllCards,
            queryInputs = flowOf(
                ReviewSessionQueryInputs(
                    pendingReviewedCards = emptySet(),
                    presentedCardId = null,
                    preparedNextCardId = null,
                    nowMillis = System.currentTimeMillis()
                )
            )
        ).first()

        assertEquals(8, sessionSnapshot.cards.size)
        assertEquals("new-card-00", sessionSnapshot.presentedCard?.cardId)
        assertEquals(
            listOf(
                "new-card-00",
                "new-card-01",
                "new-card-02",
                "new-card-03",
                "new-card-04",
                "new-card-05",
                "new-card-06",
                "new-card-07"
            ),
            sessionSnapshot.cards.map { card -> card.cardId }
        )
        assertEquals(10, sessionSnapshot.dueCount)
        assertEquals(10, sessionSnapshot.remainingCount)
        assertEquals(10, sessionSnapshot.totalCount)
        assertTrue(sessionSnapshot.hasMoreCards)
    }

    @Test
    fun reviewRepositoryPreservesPresentedCardOutsideBoundedWindowOnlyWhenActive(): Unit = runBlocking {
        val nowMillis = System.currentTimeMillis()
        val fiveMinutesMillis = 5 * 60 * 1_000L
        val oneDayMillis = 86_400_000L
        val oldDueAtMillis = nowMillis - oneDayMillis
        val recentReviewedDueAtMillis = nowMillis - fiveMinutesMillis
        val futureDueAtMillis = nowMillis + oneDayMillis
        val workspaceId = bootstrapTestWorkspace(runtime = runtime, currentTimeMillis = nowMillis)
        val reviewRepository = createTestReviewRepository(runtime = runtime)

        database.cardDao().insertCards(
            listOf(
                makeDueReviewOrderingCardEntity(
                    cardId = "old-presented-card",
                    workspaceId = workspaceId,
                    dueAtMillis = oldDueAtMillis,
                    createdAtMillis = nowMillis - (2 * oneDayMillis),
                    updatedAtMillis = nowMillis - (2 * oneDayMillis)
                ),
                makeDueReviewOrderingCardEntity(
                    cardId = "future-presented-card",
                    workspaceId = workspaceId,
                    dueAtMillis = futureDueAtMillis,
                    createdAtMillis = nowMillis - oneDayMillis,
                    updatedAtMillis = nowMillis - oneDayMillis
                )
            ) + (0 until 8).map { index ->
                makeDueReviewOrderingCardEntity(
                    cardId = "recent-card-${index.toString().padStart(length = 2, padChar = '0')}",
                    workspaceId = workspaceId,
                    dueAtMillis = recentReviewedDueAtMillis,
                    createdAtMillis = nowMillis - 1_000L + index,
                    updatedAtMillis = nowMillis - 1_000L + index
                )
            }
        )

        val preservedSnapshot = reviewRepository.observeReviewSession(
            selectedFilter = ReviewFilter.AllCards,
            queryInputs = flowOf(
                ReviewSessionQueryInputs(
                    pendingReviewedCards = emptySet(),
                    presentedCardId = "old-presented-card",
                    preparedNextCardId = null,
                    nowMillis = System.currentTimeMillis()
                )
            )
        ).first()
        val futurePresentedSnapshot = reviewRepository.observeReviewSession(
            selectedFilter = ReviewFilter.AllCards,
            queryInputs = flowOf(
                ReviewSessionQueryInputs(
                    pendingReviewedCards = emptySet(),
                    presentedCardId = "future-presented-card",
                    preparedNextCardId = null,
                    nowMillis = System.currentTimeMillis()
                )
            )
        ).first()

        assertEquals(
            listOf(
                "recent-card-00",
                "recent-card-01",
                "recent-card-02",
                "recent-card-03",
                "recent-card-04",
                "recent-card-05",
                "recent-card-06",
                "recent-card-07"
            ),
            preservedSnapshot.cards.map { card -> card.cardId }
        )
        assertEquals("old-presented-card", preservedSnapshot.presentedCard?.cardId)
        assertTrue(preservedSnapshot.answerOptionsByCardId.containsKey("old-presented-card"))
        assertEquals(9, preservedSnapshot.dueCount)
        assertEquals(10, preservedSnapshot.totalCount)
        assertEquals("recent-card-00", futurePresentedSnapshot.presentedCard?.cardId)
        assertFalse(futurePresentedSnapshot.answerOptionsByCardId.containsKey("future-presented-card"))
    }
}
