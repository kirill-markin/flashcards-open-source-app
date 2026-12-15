package com.flashcardsopensourceapp.data.local.review

import android.util.Log
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.withTransaction
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.database.entities.CardTagEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewDeferralEntity
import com.flashcardsopensourceapp.data.local.database.entities.reviewModeOwnerKey
import com.flashcardsopensourceapp.data.local.database.entities.TagEntity
import com.flashcardsopensourceapp.data.local.database.review.currentReviewOwnerKey
import com.flashcardsopensourceapp.data.local.database.review.futureReviewKeysSql
import com.flashcardsopensourceapp.data.local.database.review.loadTopActiveReviewCard
import com.flashcardsopensourceapp.data.local.database.review.newReviewKeysSql
import com.flashcardsopensourceapp.data.local.database.review.otherReviewKeysSql
import com.flashcardsopensourceapp.data.local.database.review.recentReviewKeysSql
import com.flashcardsopensourceapp.data.local.database.review.reviewCardsSql
import com.flashcardsopensourceapp.data.local.database.review.reviewDeferralCandidatesSql
import com.flashcardsopensourceapp.data.local.database.review.reviewHeldTagsSql
import com.flashcardsopensourceapp.data.local.database.review.reviewTagBatchSize
import com.flashcardsopensourceapp.data.local.database.review.timelineTagNamesSql
import com.flashcardsopensourceapp.data.local.database.sync.PracticeHistoryCheckpoint
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.cards.DeckDraft
import com.flashcardsopensourceapp.data.local.model.cards.buildDeckFilterDefinition
import com.flashcardsopensourceapp.data.local.model.cards.decodeCardMetadataJson
import com.flashcardsopensourceapp.data.local.model.cards.encodeCardMetadataJson
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.review.PendingReviewedCard
import com.flashcardsopensourceapp.data.local.model.review.ReviewCardQueueStatus
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.data.local.model.review.ReviewSessionQueryInputs
import com.flashcardsopensourceapp.data.local.model.review.makeReviewTagFilter
import com.flashcardsopensourceapp.data.local.repository.ReviewTimelinePins
import com.flashcardsopensourceapp.data.local.repository.decks.encodeDeckFilterDefinition
import com.flashcardsopensourceapp.data.local.repository.review.ReviewQueuePredicate
import com.flashcardsopensourceapp.data.local.repository.review.ReviewScope
import com.flashcardsopensourceapp.data.local.repository.review.ReviewTagPredicate
import com.flashcardsopensourceapp.data.local.repository.review.observeActiveReviewQueue
import com.flashcardsopensourceapp.data.local.repository.review.observeReviewDueCountRow
import com.flashcardsopensourceapp.data.local.repository.review.readReview
import com.flashcardsopensourceapp.data.local.repository.shared.SystemTimeProvider
import com.flashcardsopensourceapp.data.local.repository.shared.TimeProvider
import com.flashcardsopensourceapp.data.local.support.LocalDatabaseTestRuntime
import com.flashcardsopensourceapp.data.local.support.bootstrapTestWorkspace
import com.flashcardsopensourceapp.data.local.support.closeLocalDatabaseTestRuntime
import com.flashcardsopensourceapp.data.local.support.createLocalDatabaseTestRuntime
import com.flashcardsopensourceapp.data.local.support.createTestDecksRepository
import com.flashcardsopensourceapp.data.local.support.createTestReviewRepository
import com.flashcardsopensourceapp.data.local.support.makeDueReviewOrderingCardEntity
import com.flashcardsopensourceapp.data.local.support.makeNewReviewOrderingCardEntity
import java.util.concurrent.Executor
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.produceIn
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class CardDaoReviewQueueContractTest {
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
    fun topReviewCardQueriesUseRecentReviewBoundariesAndFilters(): Unit = runBlocking {
        val nowMillis = 12 * 60 * 60 * 1_000L
        val oneHourMillis = 60 * 60 * 1_000L
        val workspaceId = bootstrapTestWorkspace(runtime = runtime, currentTimeMillis = nowMillis)
        val priorityTag = TagEntity(
            tagId = "tag-priority",
            workspaceId = workspaceId,
            name = "Priority"
        )
        val futureTag = TagEntity(
            tagId = "tag-future-only",
            workspaceId = workspaceId,
            name = "Future Only"
        )

        database.cardDao().insertCards(
            listOf(
                makeDueReviewOrderingCardEntity(
                    cardId = "recent-cutoff-a",
                    workspaceId = workspaceId,
                    dueAtMillis = nowMillis - oneHourMillis,
                    createdAtMillis = 300L,
                    updatedAtMillis = 300L
                ).copy(fsrsLastReviewedAtMillis = nowMillis - oneHourMillis),
                makeDueReviewOrderingCardEntity(
                    cardId = "recent-cutoff-b",
                    workspaceId = workspaceId,
                    dueAtMillis = nowMillis - oneHourMillis,
                    createdAtMillis = 300L,
                    updatedAtMillis = 300L
                ).copy(fsrsLastReviewedAtMillis = nowMillis - oneHourMillis),
                makeDueReviewOrderingCardEntity(
                    cardId = "recent-cutoff-older-created",
                    workspaceId = workspaceId,
                    dueAtMillis = nowMillis - oneHourMillis,
                    createdAtMillis = 200L,
                    updatedAtMillis = 200L
                ).copy(fsrsLastReviewedAtMillis = nowMillis - oneHourMillis),
                makeDueReviewOrderingCardEntity(
                    cardId = "old-boundary-card",
                    workspaceId = workspaceId,
                    dueAtMillis = nowMillis - oneHourMillis - 1L,
                    createdAtMillis = 400L,
                    updatedAtMillis = 400L
                ),
                makeDueReviewOrderingCardEntity(
                    cardId = "due-now-card",
                    workspaceId = workspaceId,
                    dueAtMillis = nowMillis,
                    createdAtMillis = 500L,
                    updatedAtMillis = 500L
                ),
                makeNewReviewOrderingCardEntity(
                    cardId = "new-medium-card",
                    workspaceId = workspaceId,
                    createdAtMillis = 600L,
                    updatedAtMillis = 600L
                ),
                makeDueReviewOrderingCardEntity(
                    cardId = "future-card",
                    workspaceId = workspaceId,
                    dueAtMillis = nowMillis + 1L,
                    createdAtMillis = 700L,
                    updatedAtMillis = 700L
                ).copy(fsrsLastReviewedAtMillis = nowMillis)
            )
        )
        database.tagDao().insertTags(tags = listOf(priorityTag, futureTag))
        database.tagDao().insertCardTags(
            cardTags = listOf(
                CardTagEntity(cardId = "recent-cutoff-a", tagId = priorityTag.tagId),
                CardTagEntity(cardId = "recent-cutoff-b", tagId = priorityTag.tagId),
                CardTagEntity(cardId = "recent-cutoff-older-created", tagId = priorityTag.tagId),
                CardTagEntity(cardId = "old-boundary-card", tagId = priorityTag.tagId),
                CardTagEntity(cardId = "due-now-card", tagId = priorityTag.tagId),
                CardTagEntity(cardId = "new-medium-card", tagId = priorityTag.tagId),
                CardTagEntity(cardId = "future-card", tagId = futureTag.tagId)
            )
        )

        val allCardsTop = loadTopActiveReviewCard(
            reviewCardSelectionDao = database.reviewCardSelectionDao(),
            workspaceId = workspaceId,
            nowMillis = nowMillis,
            tagNames = emptyList()
        )
        val tagTop = loadTopActiveReviewCard(
            reviewCardSelectionDao = database.reviewCardSelectionDao(),
            workspaceId = workspaceId,
            nowMillis = nowMillis,
            tagNames = listOf("Priority")
        )
        val futureOnlyTagTop = loadTopActiveReviewCard(
            reviewCardSelectionDao = database.reviewCardSelectionDao(),
            workspaceId = workspaceId,
            nowMillis = nowMillis,
            tagNames = listOf("Future Only")
        )
        val cutoffMillis = nowMillis - oneHourMillis
        val boundedQueue = database.reviewQueueDao().observeBucketedActiveReviewQueue(
            workspaceId = workspaceId,
            cutoffMillis = cutoffMillis,
            nowMillis = nowMillis,
            limit = 4
        ).first().map { card ->
            card.card.cardId
        }
        val priorityQueue = database.reviewQueueDao().observeBucketedActiveReviewQueueByAnyTags(
            workspaceId = workspaceId,
            cutoffMillis = cutoffMillis,
            nowMillis = nowMillis,
            tagNames = listOf("Priority"),
            limit = 4
        ).first().map { card ->
            card.card.cardId
        }
        val priorityDueCount = database.reviewCountDao().observeReviewDueCountByAnyTags(
            workspaceId = workspaceId,
            nowMillis = nowMillis,
            tagNames = listOf("Priority")
        ).first()
        val priorityTotalCount = database.reviewCountDao().observeReviewTotalCountByAnyTags(
            workspaceId = workspaceId,
            tagNames = listOf("Priority")
        ).first()
        val futureOnlyDueCount = database.reviewCountDao().observeReviewDueCountByAnyTags(
            workspaceId = workspaceId,
            nowMillis = nowMillis,
            tagNames = listOf("Future Only")
        ).first()
        val futureOnlyTotalCount = database.reviewCountDao().observeReviewTotalCountByAnyTags(
            workspaceId = workspaceId,
            tagNames = listOf("Future Only")
        ).first()

        assertEquals("recent-cutoff-older-created", allCardsTop?.cardId)
        assertEquals("recent-cutoff-older-created", tagTop?.cardId)
        assertNull(futureOnlyTagTop)
        assertEquals(
            listOf("recent-cutoff-older-created", "recent-cutoff-a", "recent-cutoff-b", "old-boundary-card"),
            boundedQueue
        )
        assertEquals(boundedQueue, priorityQueue)
        assertEquals(6, priorityDueCount)
        assertEquals(6, priorityTotalCount)
        assertEquals(0, futureOnlyDueCount)
        assertEquals(1, futureOnlyTotalCount)
    }

    @Test
    fun newReviewCardQueriesUseOlderCreatedBeforeNewerAndCardIdAscending(): Unit = runBlocking {
        val nowMillis = 12 * 60 * 60 * 1_000L
        val workspaceId = bootstrapTestWorkspace(runtime = runtime, currentTimeMillis = nowMillis)
        val reviewTag = TagEntity(
            tagId = "tag-review",
            workspaceId = workspaceId,
            name = "Review"
        )

        database.cardDao().insertCards(
            listOf(
                makeNewReviewOrderingCardEntity(
                    cardId = "new-equal-a",
                    workspaceId = workspaceId,
                    createdAtMillis = 100L,
                    updatedAtMillis = 100L
                ),
                makeNewReviewOrderingCardEntity(
                    cardId = "new-equal-b",
                    workspaceId = workspaceId,
                    createdAtMillis = 100L,
                    updatedAtMillis = 100L
                ),
                makeNewReviewOrderingCardEntity(
                    cardId = "new-newer-card",
                    workspaceId = workspaceId,
                    createdAtMillis = 200L,
                    updatedAtMillis = 200L
                )
            )
        )
        database.tagDao().insertTags(tags = listOf(reviewTag))
        database.tagDao().insertCardTags(
            cardTags = listOf(
                CardTagEntity(cardId = "new-equal-a", tagId = reviewTag.tagId),
                CardTagEntity(cardId = "new-equal-b", tagId = reviewTag.tagId),
                CardTagEntity(cardId = "new-newer-card", tagId = reviewTag.tagId)
            )
        )

        val allCardsQueue = database.reviewQueueDao().observeNewReviewQueue(
            workspaceId = workspaceId,
            limit = 3
        ).first().map { card ->
            card.card.cardId
        }
        val tagQueue = database.reviewQueueDao().observeNewReviewQueueByAnyTags(
            workspaceId = workspaceId,
            tagNames = listOf("Review"),
            limit = 3
        ).first().map { card ->
            card.card.cardId
        }
        val allCardsTop = loadTopActiveReviewCard(
            reviewCardSelectionDao = database.reviewCardSelectionDao(),
            workspaceId = workspaceId,
            nowMillis = nowMillis,
            tagNames = emptyList()
        )
        val tagTop = loadTopActiveReviewCard(
            reviewCardSelectionDao = database.reviewCardSelectionDao(),
            workspaceId = workspaceId,
            nowMillis = nowMillis,
            tagNames = listOf("Review")
        )

        assertEquals(listOf("new-equal-a", "new-equal-b", "new-newer-card"), allCardsQueue)
        assertEquals(allCardsQueue, tagQueue)
        assertEquals("new-equal-a", allCardsTop?.cardId)
        assertEquals("new-equal-a", tagTop?.cardId)
    }

    private fun hold(card: CardEntity, deadline: Long): ReviewDeferralEntity =
        hold(card, deadline, runtime.preferencesStore.currentReviewOwnerKey())

    private fun hold(card: CardEntity, deadline: Long, ownerKey: String): ReviewDeferralEntity = ReviewDeferralEntity(
        ownerKey = ownerKey, workspaceId = card.workspaceId,
        cardId = card.cardId, deferralId = null, deferredUntilMillis = deadline,
        clientUpdatedAtMillis = card.updatedAtMillis, lastModifiedByReplicaId = "remote",
        lastOperationId = "later-${card.cardId}", fsrsLastReviewedAtMillis = card.fsrsLastReviewedAtMillis,
        maintenanceRevision = 0L, deletedAtMillis = null
    )

    @Test
    fun heldCardsAgreeAcrossFilteredSessionPinsCountsAndNextAvailability(): Unit = runBlocking {
        val now = System.currentTimeMillis()
        val workspace = bootstrapTestWorkspace(runtime, now)
        val repository = createTestReviewRepository(runtime)
        val deadline = now + 60_000
        val due = makeDueReviewOrderingCardEntity("due", workspace, now, now - 1_000, now)
        val fresh = makeNewReviewOrderingCardEntity("new", workspace, now, now)
        val future = due.copy(cardId = "future", dueAtMillis = now + 10_000)
        val later = due.copy(cardId = "later", dueAtMillis = now + 90_000)
        val other = fresh.copy(cardId = "other")
        val held = listOf(due, fresh, future, later)
        database.cardDao().insertCards(held + other + listOf(
            due.copy(cardId = "suspended", status = CardStatus.SUSPENDED),
            due.copy(cardId = "deleted", deletedAtMillis = now)
        ))
        val tags = listOf("Grammar", "Verbs", "Other").map { TagEntity(it, workspace, it) }
        database.tagDao().insertTags(tags)
        database.tagDao().insertCardTags(held.flatMap { card ->
            tags.take(2).map { CardTagEntity(card.cardId, it.tagId) }
        } + CardTagEntity(other.cardId, "Other"))
        val filter = makeReviewTagFilter(listOf("grammar", "Verbs"))
        val deck = createTestDecksRepository(runtime).createDeck(
            DeckDraft("Language", buildDeckFilterDefinition(filter.tags))
        )
        val dao = database.reviewModeDao()
        dao.upsertDeferral(hold(due, deadline))
        dao.upsertDeferral(hold(fresh, deadline))
        dao.upsertDeferral(hold(future, deadline + 10_000))
        dao.upsertDeferral(hold(later, now + 20_000))
        dao.upsertDeferral(hold(due.copy(cardId = "suspended"), now + 1_000))
        dao.upsertDeferral(hold(due.copy(cardId = "deleted"), now + 1_000))
        val inputs = ReviewSessionQueryInputs(
            setOf(PendingReviewedCard(due.cardId, now)), due.cardId, fresh.cardId, now
        )
        for (selection in listOf(filter, ReviewFilter.Deck(deck))) {
            val result = repository.observeReviewSessionWithInputs(selection, flowOf(inputs)).first()
            assertEquals(0, result.snapshot.dueCount)
            assertEquals(0, result.snapshot.remainingCount)
            assertEquals(4, result.snapshot.totalCount)
            assertNull(result.snapshot.presentedCard)
            assertNull(result.snapshot.preparedNextCard)
            assertTrue(result.countedCardVersions.isEmpty())
            assertEquals(1, result.recoveryDueCount)
            assertEquals(deadline, result.nextRefreshAtMillis)
            assertTrue(repository.loadReviewTimelinePage(selection, emptySet(), 0, 3).cards.isEmpty())
            val atExpiry = repository.observeReviewSession(selection, flowOf(
                inputs.copy(nowMillis = deadline, pendingReviewedCards = emptySet())
            )).first()
            assertEquals(listOf("due", "new"), atExpiry.cards.map { it.cardId })
            assertEquals(2, atExpiry.dueCount)
            assertEquals(deadline + 10_000, atExpiry.nextDueAtMillis)
        }
        assertNull(repository.loadActiveReviewCard(filter, fresh.cardId))
        val options = repository.observeReviewFilterOptions().first()
        assertEquals(0, options.deckFilters.single().totalCount)
        assertEquals(mapOf("Grammar" to 0, "Verbs" to 0, "Other" to 1),
            options.tagFilters.associate { it.tag to it.totalCount })
        val head = requireNotNull(repository.observeReviewQueueHead().first())
        assertEquals(1, head.dueCount)
        assertEquals(1, head.newCount)
        assertEquals(deadline, head.nextDueAtMillis)
        assertEquals("other", head.topCard?.cardId)
        assertEquals(5, database.reviewQueueDao().loadPracticeCardKeys(workspace, true, emptyList(), null, null, 10).size)
        assertEquals(due, database.cardDao().loadCard(due.cardId))
        val futureOnly = now + 150_000
        dao.upsertDeferral(hold(due, futureOnly))
        dao.upsertDeferral(hold(fresh, futureOnly))
        dao.upsertDeferral(hold(future, futureOnly))
        val delayed = repository.observeReviewSession(filter, flowOf(inputs)).first()
        assertEquals(later.dueAtMillis, delayed.nextDueAtMillis)
        dao.upsertDeferral(hold(future, futureOnly).copy(deletedAtMillis = now, deferredUntilMillis = null))
        assertEquals(future.dueAtMillis, repository.observeReviewSession(filter, flowOf(inputs)).first().nextDueAtMillis)
    }

    @Test
    fun previewAndBadgeInvalidateForThisOwnerOnRemoteChangeAndExpiry(): Unit = runBlocking {
        val now = System.currentTimeMillis()
        val workspace = bootstrapTestWorkspace(runtime, now)
        val card = makeNewReviewOrderingCardEntity("card", workspace, now, now)
        database.cardDao().insertCard(card)
        val store = runtime.preferencesStore
        val linkedOwner = reviewModeOwnerKey(
            store.currentCloudSettings().copy(cloudState = CloudAccountState.LINKED, linkedUserId = "linked"),
            store.currentServerConfiguration().apiBaseUrl
        )
        val repository = createTestReviewRepository(runtime)
        val preview = repository.observeReviewTimelineInvalidations().produceIn(this)
        val badge = repository.observeWorkspaceReviewDueCount().produceIn(this)
        val dao = database.reviewModeDao()
        try {
            withTimeout(10_000L) {
                preview.receive()
                assertEquals(1, badge.receive()?.dueCount)
                dao.upsertDeferral(hold(card, now + 60_000).copy(ownerKey = linkedOwner))
                database.syncStateDao().savePracticeHistoryCheckpoint(
                    PracticeHistoryCheckpoint(store.currentReviewOwnerKey(), workspace, 1, true)
                )
                assertNull(withTimeoutOrNull(200L) { preview.receive() })
                assertEquals(0, database.readReview(ReviewScope(linkedOwner, workspace), now).dueCount().dueCount)
                val remote = hold(card, System.currentTimeMillis() + 1_500)
                dao.upsertDeferral(remote)
                preview.receive()
                assertEquals(0, badge.receive()?.dueCount)
                assertTrue(repository.loadReviewTimelinePage(ReviewFilter.AllCards, emptySet(), 0, 1).cards.isEmpty())
                preview.receive()
                assertEquals(1, badge.receive()?.dueCount)
                assertEquals(card.cardId, repository.loadReviewTimelinePage(ReviewFilter.AllCards, emptySet(), 0, 1)
                    .cards.single().cardId)
            }
        } finally {
            preview.cancel()
            badge.cancel()
        }
        val renewed = hold(card, now + 60_000)
        dao.upsertDeferral(renewed.copy(fsrsLastReviewedAtMillis = now))
        assertEquals(1, repository.observeWorkspaceReviewDueCount().first()?.dueCount)
        dao.upsertDeferral(renewed.copy(deletedAtMillis = now, deferredUntilMillis = null))
        assertEquals(1, repository.observeWorkspaceReviewDueCount().first()?.dueCount)
        database.tagDao().insertTags(listOf(TagEntity("tag", workspace, "Tag")))
        suspend fun removeTagWhileHeld(revision: Long) {
            database.tagDao().insertCardTags(listOf(CardTagEntity(card.cardId, "tag")))
            val edited = decodeCardMetadataJson(card.metadataJson).copy(maintenanceRevision = revision)
            database.withTransaction {
                database.tagDao().deleteCardTags(card.cardId)
                database.cardDao().updateCard(card.copy(metadataJson = encodeCardMetadataJson(edited)))
            }
            assertEquals(0, repository.observeWorkspaceReviewDueCount().first()?.dueCount)
            assertNull(repository.loadActiveReviewCard(ReviewFilter.AllCards, card.cardId))
            assertNull(loadTopActiveReviewCard(database, store, workspace, now, emptyList()))
            assertTrue(repository.loadReviewTimelinePage(ReviewFilter.AllCards, emptySet(), 0, 1).cards.isEmpty())
        }
        val pending = renewed.copy(lastModifiedByReplicaId = "local", lastOperationId = "pending")
        dao.upsertDeferral(pending)
        assertNull(dao.loadDeferral(pending.ownerKey, workspace, card.cardId)?.deferralId)
        removeTagWhileHeld(1L)
        dao.upsertDeferral(pending.copy(deferralId = "opaque", maintenanceRevision = 1L))
        removeTagWhileHeld(2L)
        val replacement = pending.copy(lastOperationId = "next", maintenanceRevision = 2L)
        dao.upsertDeferral(replacement)
        assertEquals("opaque", dao.loadDeferral(replacement.ownerKey, workspace, card.cardId)?.deferralId)
        removeTagWhileHeld(3L)
        dao.upsertDeferral(replacement.copy(deferredUntilMillis = null, deletedAtMillis = now + 1))
        assertEquals(1, repository.observeWorkspaceReviewDueCount().first()?.dueCount)
        assertEquals(card.cardId, repository.loadActiveReviewCard(ReviewFilter.AllCards, card.cardId)?.cardId)
    }

    @Test
    fun previewKeepsTheEligibleSessionPairAheadOfNewlyDueCardsAcrossPages(): Unit = runBlocking {
        val now = System.currentTimeMillis()
        val workspace = bootstrapTestWorkspace(runtime, now)
        val repository = createTestReviewRepository(runtime)
        val filter = ReviewFilter.AllCards
        val first = makeNewReviewOrderingCardEntity("a", workspace, now - 3_000, now)
        val second = makeNewReviewOrderingCardEntity("b", workspace, now - 2_000, now)
        val due = makeDueReviewOrderingCardEntity("c", workspace, now, now - 5_000, now)
        val future = due.copy(cardId = "future", dueAtMillis = now + 60_000)
        database.cardDao().insertCards(listOf(first, second, due, future))

        val initial = ReviewSessionQueryInputs(emptySet(), null, null, now - 1_000)
        val before = repository.observeReviewSession(filter, flowOf(initial)).first()
        val retained = repository.observeReviewSession(filter, flowOf(initial.copy(
            presentedCardId = before.presentedCard?.cardId,
            preparedNextCardId = before.preparedNextCard?.cardId,
            nowMillis = now
        ))).first()
        val scope = requireNotNull(repository.observeReviewActionScope(flowOf(workspace)).first().getOrThrow())
        val pins = ReviewTimelinePins(scope, retained.presentedCard?.cardId, retained.preparedNextCard?.cardId)
        assertEquals("a", pins.presentedCardId)
        assertEquals("b", pins.preparedNextCardId)
        val preview = repository.observeReviewTimelineInvalidations(filter).produceIn(this)
        suspend fun page(offset: Int, limit: Int) = repository.loadReviewTimelinePage(filter, emptySet(), offset, limit, pins)
        try {
            withTimeout(5_000L) { preview.receive() }
            val unpinned = repository.loadReviewTimelinePage(filter, emptySet(), 0, 4)
            assertEquals(listOf("c", "a", "b", "future"), unpinned.cards.map { it.cardId })
            val head = page(0, 1)
            val next = page(1, 1)
            val tail = page(2, 2)
            assertTrue(head.hasMoreCards && next.hasMoreCards)
            assertFalse(tail.hasMoreCards)
            assertEquals(listOf("a", "b", "c", "future"), (head.cards + next.cards + tail.cards).map { it.cardId })
            assertEquals(ReviewCardQueueStatus.FUTURE, tail.cards.last().queueStatus)
            assertEquals(listOf("a", "b"), page(0, 2).cards.map { it.cardId })
            assertEquals("b", repository.loadReviewTimelinePage(filter, emptySet(), 2, 1).cards.single().cardId)

            val pending = setOf(PendingReviewedCard(second.cardId, second.updatedAtMillis))
            val rated = repository.loadReviewTimelinePage(filter, pending, 0, 4, pins)
            assertEquals(listOf("a", "c", "future", "b"), rated.cards.map { it.cardId })
            assertEquals(ReviewCardQueueStatus.RATED, rated.cards.last().queueStatus)
            database.reviewModeDao().upsertDeferral(hold(first, now + 60_000))
            assertEquals(listOf("b", "c", "future"), page(0, 4).cards.map { it.cardId })
            database.cardDao().updateCard(second.copy(status = CardStatus.SUSPENDED))
            assertEquals(listOf("c", "future"), page(0, 4).cards.map { it.cardId })
        } finally {
            preview.cancel()
        }
    }

    @Test
    fun filteredPreviewIgnoresOtherDeadlinesAndRechecksAResetBeforeInvalidation(): Unit = runBlocking {
        val now = System.currentTimeMillis()
        val workspace = bootstrapTestWorkspace(runtime, now)
        val held = makeDueReviewOrderingCardEntity("held", workspace, now, now - 2_000, now)
        val first = makeNewReviewOrderingCardEntity("first", workspace, now - 1_000, now)
        val second = first.copy(cardId = "second", createdAtMillis = now)
        val unrelated = first.copy(cardId = "outside")
        val upcoming = held.copy(cardId = "upcoming", dueAtMillis = now + 900)
        database.cardDao().insertCards(listOf(held, first, second, unrelated, upcoming))
        database.tagDao().insertTags(listOf(TagEntity("tag", workspace, "Language"), TagEntity("other", workspace, "Other")))
        database.tagDao().insertCardTags(listOf(held, first, second).map { CardTagEntity(it.cardId, "tag") } +
            listOf(unrelated, upcoming).map { CardTagEntity(it.cardId, "other") })
        val deck = createTestDecksRepository(runtime).createDeck(
            DeckDraft("Language", buildDeckFilterDefinition(listOf("language")))
        )
        val filter = ReviewFilter.Deck(deck)
        val repository = createTestReviewRepository(runtime)
        database.reviewModeDao().upsertDeferral(hold(held, now + 60_000))
        val preview = repository.observeReviewTimelineInvalidations(filter).produceIn(this)
        suspend fun page(offset: Int) = repository.loadReviewTimelinePage(filter, emptySet(), offset, 1)
            .cards.single().cardId
        try {
            withTimeout(5_000L) { preview.receive() }
            assertEquals(first.cardId, page(0))
            database.reviewModeDao().upsertDeferral(hold(unrelated, System.currentTimeMillis() + 600))
            assertNull(withTimeoutOrNull(1_100L) { preview.receive() })
            assertEquals(second.cardId, page(1))
            assertEquals(first.cardId, page(0))
            database.withTransaction {
                database.tagDao().insertCardTags(listOf(CardTagEntity(upcoming.cardId, "tag")))
                assertEquals(first.cardId, page(1))
                val due = repository.loadReviewTimelinePage(filter, emptySet(), 0, 1).cards.single()
                assertEquals(upcoming.cardId, due.cardId)
                assertEquals(ReviewCardQueueStatus.ACTIVE, due.queueStatus)
            }
            withTimeout(5_000L) { preview.receive() }
            val pending = setOf(PendingReviewedCard(upcoming.cardId, upcoming.updatedAtMillis))
            val head = repository.loadReviewTimelinePage(filter, pending, 0, 2)
            assertEquals(listOf(first.cardId, second.cardId), head.cards.map { it.cardId })
            assertTrue(head.hasMoreCards)
            database.withTransaction {
                database.tagDao().deleteCardTags(upcoming.cardId)
                database.tagDao().insertCardTags(listOf(CardTagEntity(upcoming.cardId, "other")))
                val tail = repository.loadReviewTimelinePage(filter, pending, 2, 1)
                assertTrue(tail.cards.isEmpty())
                assertFalse(tail.hasMoreCards)
            }
            withTimeout(5_000L) { preview.receive() }
            val earlier = System.currentTimeMillis() + 800
            database.reviewModeDao().upsertDeferral(hold(held, earlier))
            withTimeout(5_000L) { preview.receive() }
            assertTrue(System.currentTimeMillis() >= earlier)
            assertEquals(held.cardId, page(0))
            database.reviewModeDao().upsertDeferral(hold(held, now + 60_000))
            withTimeout(5_000L) { preview.receive() }
            assertEquals(first.cardId, page(0))
            database.withTransaction {
                val reset = makeNewReviewOrderingCardEntity(held.cardId, workspace, held.createdAtMillis, now)
                database.cardDao().updateCard(reset)
                assertEquals(held.cardId, page(0))
            }
            assertEquals(held.cardId, page(0))
            withTimeout(5_000L) { preview.receive() }
            assertEquals(held.cardId, page(0))
            val fresh = requireNotNull(database.cardDao().loadCard(held.cardId))
            database.withTransaction {
                database.cardDao().updateCard(held)
                database.reviewModeDao().upsertDeferral(hold(held, now + 60_000))
            }
            withTimeout(5_000L) { preview.receive() }
            assertEquals(first.cardId, page(0))
            database.withTransaction {
                database.cardDao().updateCard(fresh)
                database.reviewModeDao().upsertDeferral(hold(fresh, now + 60_000).copy(lastOperationId = "after-reset"))
                assertEquals(first.cardId, page(0))
                assertEquals(second.cardId, page(1))
            }
            withTimeout(5_000L) { preview.receive() }
            assertEquals(first.cardId, page(0))
            val original = requireNotNull(database.deckDao().loadDeck(deck))
            database.withTransaction {
                database.deckDao().updateDeck(original.copy(
                    filterDefinitionJson = encodeDeckFilterDefinition(buildDeckFilterDefinition(listOf("other")))
                ))
                database.reviewModeDao().upsertDeferral(
                    hold(fresh, now).copy(deferredUntilMillis = null, deletedAtMillis = now)
                )
                assertEquals(upcoming.cardId, page(0))
            }
            withTimeout(5_000L) { preview.receive() }
            assertEquals(upcoming.cardId, page(0))
            database.withTransaction {
                database.tagDao().deleteCardTags(upcoming.cardId)
                database.tagDao().insertTags(listOf(TagEntity("variant", workspace, "OTHER")))
                database.tagDao().insertCardTags(listOf(CardTagEntity(upcoming.cardId, "variant")))
                assertEquals(upcoming.cardId, page(0))
                database.deckDao().updateDeck(original)
                assertEquals(first.cardId, page(1))
            }
        } finally {
            preview.cancel()
        }
    }

    @Test
    fun boundedKeysStopAtEarlyMatchesAndReadOneClusteredRecentWindow(): Unit = runBlocking {
        val limits = mutableListOf<Int>()
        val traced = Room.inMemoryDatabaseBuilder(runtime.context, AppDatabase::class.java)
            .setQueryCallback(
                RoomDatabase.QueryCallback { sql, args ->
                    if ("INDEXED BY" in sql && sql.trimEnd().endsWith("LIMIT ?")) {
                        limits.add((args.last() as Number).toInt())
                    }
                },
                Executor { it.run() }
            ).build()
        try {
            val now = System.currentTimeMillis()
            val tracedRuntime = runtime.copy(
                database = traced,
                preferencesStore = CloudPreferencesStore(runtime.context, traced)
            )
            val workspace = bootstrapTestWorkspace(tracedRuntime, now)
            val scope = ReviewScope(tracedRuntime.preferencesStore.currentReviewOwnerKey(), workspace)
            val fresh = List(12_000) { makeNewReviewOrderingCardEntity("new-$it", workspace, it.toLong(), now) }
            val recent = List(600) {
                makeDueReviewOrderingCardEntity("recent-$it", workspace, now, it.toLong(), now)
                    .copy(fsrsLastReviewedAtMillis = now - it)
            }
            traced.cardDao().insertCards(fresh + recent)
            val early = fresh.subList(1, 10)
            val cluster = fresh.subList(200, 500)
            val split = List(reviewTagBatchSize + 1) { "Batch-$it" }
            traced.tagDao().insertTags((listOf("Early", "Distant", "Recent") + split).map { TagEntity(it, workspace, it) })
            traced.tagDao().insertCardTags(
                fresh.take(10).map { CardTagEntity(it.cardId, "Early") } +
                    (early + fresh.last()).map { CardTagEntity(it.cardId, "Distant") } +
                    recent.map { CardTagEntity(it.cardId, "Recent") } +
                    cluster.filterIndexed { i, _ -> i % 2 == 0 }.map { CardTagEntity(it.cardId, split.first()) } +
                    cluster.filterIndexed { i, _ -> i % 2 == 1 || i % 3 == 0 }.map { CardTagEntity(it.cardId, split.last()) }
            )
            traced.withTransaction {
                for (card in recent.take(257) + cluster.take(257) + fresh.first() + fresh.last()) {
                    traced.reviewModeDao().upsertDeferral(hold(card, now + 60_000, scope.ownerKey))
                }
                val read = traced.readReview(scope, now)
                suspend fun keys(tags: List<String>, limit: Int): List<String> {
                    limits.clear()
                    val filtered = read.filtered(ReviewQueuePredicate(ReviewTagPredicate.ExactTagNames(tags)))
                    val start = System.nanoTime()
                    val ids = filtered.activeCards(limit).map { it.card.cardId }
                    val elapsed = (System.nanoTime() - start) / 1_000
                    Log.i("ReviewRoom", "${tags.first()} demand=$limit limits=$limits elapsedUs=$elapsed")
                    return ids
                }
                assertEquals(early.map { it.cardId }, keys(listOf("Distant"), 9))
                assertEquals(listOf(9, 9, 9), limits)
                assertEquals(early.map { it.cardId }, keys(listOf("Early"), 9))
                assertEquals(listOf(9, 9, 9, 1), limits)
                assertEquals(listOf(fresh[1].cardId), keys(listOf("Early"), 1))
                assertEquals(listOf(1, 1, 1, 1), limits)
                assertEquals(recent.drop(257).take(9).map { it.cardId }, keys(listOf("Recent"), 9))
                assertEquals(listOf(266), limits)
                assertEquals(cluster.drop(257).take(9).map { it.cardId }, keys(split, 9))
                assertEquals(List(10) { 9 }, limits)
            }

            val cutoff = System.currentTimeMillis()
            val pageClock = object : TimeProvider by SystemTimeProvider {
                var nowMillis = cutoff
                override fun currentTimeMillis(): Long = nowMillis
            }
            val older = List(39) {
                makeDueReviewOrderingCardEntity("old-$it", workspace, cutoff - 7_200_000 + it, it.toLong(), now)
            }
            val priority = older.first().copy(
                cardId = "priority", dueAtMillis = cutoff - 5_000, fsrsLastReviewedAtMillis = cutoff - 3_600_000
            )
            // The invalidation observer uses wall time. Only page reads should reach these deadlines.
            val laterAt = cutoff + 7_200_000
            val future = older.first().copy(cardId = "future", dueAtMillis = laterAt)
            val soonerAt = cutoff + 3_600_000
            val sooner = future.copy(cardId = "sooner", dueAtMillis = soonerAt)
            val ordered = listOf(priority) + older
            val filter = makeReviewTagFilter(listOf("Timeline"))
            traced.cardDao().insertCards(ordered + future + sooner)
            traced.tagDao().insertTags(listOf(TagEntity("timeline", workspace, "Timeline")))
            traced.tagDao().insertCardTags((ordered + fresh[20] + future).map { CardTagEntity(it.cardId, "timeline") })
            val repository = createTestReviewRepository(tracedRuntime, pageClock)
            suspend fun page(offset: Int, limit: Int) = repository.loadReviewTimelinePage(filter, emptySet(), offset, limit)
            coroutineScope {
                val preview = repository.observeReviewTimelineInvalidations(filter).produceIn(this)
                try {
                    withTimeout(5_000L) { preview.receive() }
                    val first = page(0, 20)
                    assertEquals(ordered.take(20).map { it.cardId }, first.cards.map { it.cardId })
                    traced.reviewModeDao().upsertDeferral(hold(fresh[21], laterAt, scope.ownerKey))
                    assertNull(withTimeoutOrNull(200L) { preview.receive() })
                    traced.withTransaction {
                        pageClock.nowMillis = cutoff + 1
                        limits.clear()
                        val start = System.nanoTime()
                        val second = page(20, 20)
                        val elapsed = (System.nanoTime() - start) / 1_000
                        Log.i("ReviewRoom", "cutoff offset=20 demand=20 limits=$limits elapsedUs=$elapsed")
                        assertEquals(ordered.map { it.cardId }, (first.cards + second.cards).map { it.cardId })
                        assertEquals(listOf(21, 1), limits)
                        traced.tagDao().insertCardTags(listOf(CardTagEntity(sooner.cardId, "timeline")))
                        val replacement = page(0, 20)
                        limits.clear()
                        val rest = page(20, 20)
                        assertEquals(
                            (older + priority).map { it.cardId },
                            (replacement.cards + rest.cards).map { it.cardId }
                        )
                        assertEquals(listOf(21, 1), limits)
                        pageClock.nowMillis = soonerAt
                        val tail = page(40, 3)
                        assertEquals(listOf(sooner.cardId, fresh[20].cardId, future.cardId), tail.cards.map { it.cardId })
                        assertEquals(ReviewCardQueueStatus.ACTIVE, tail.cards.first().queueStatus)
                        assertFalse(tail.hasMoreCards)
                    }
                } finally {
                    preview.cancel()
                }
            }
            traced.withTransaction {
                traced.openHelper.writableDatabase.query(
                    "SELECT name FROM sqlite_temp_master WHERE name LIKE 'review_timeline%'"
                ).use { assertFalse(it.moveToFirst()) }
            }
        } finally {
            traced.close()
        }
    }

    @Test
    fun indexedPagesCrossHeldPrefixesAndKeepFutureAndRatedCardsSeparate(): Unit = runBlocking {
        val now = System.currentTimeMillis()
        val workspace = bootstrapTestWorkspace(runtime, now)
        val scope = ReviewScope(runtime.preferencesStore.currentReviewOwnerKey(), workspace)
        val tags = listOf("Grammar", "Verbs", "Rare")
        val cards = (0 until 12_000).map { index ->
            val id = "card-${index.toString().padStart(5, '0')}"
            val created = now - 86_400_000 + index / 4
            if (index in 6_000..9_999) makeNewReviewOrderingCardEntity(id, workspace, created, now)
            else makeDueReviewOrderingCardEntity(
                id, workspace, if (index < 6_000) now - 10_000 else now + 120_000, created, now
            ).let { if (index < 600) it.copy(fsrsLastReviewedAtMillis = now - 30_000) else it }
        }
        database.cardDao().insertCards(cards)
        database.tagDao().insertTags(tags.map { TagEntity(it, workspace, it) })
        database.tagDao().insertCardTags(cards.flatMapIndexed { index, card ->
            buildList {
                if (index % 2 == 0) add(CardTagEntity(card.cardId, tags[0]))
                if (index % 3 == 0) add(CardTagEntity(card.cardId, tags[1]))
                if (index % 373 == 0) add(CardTagEntity(card.cardId, tags[2]))
            }
        })
        val selected = cards.filterIndexed { index, _ -> index % 2 == 0 || index % 3 == 0 }
        val predicate = ReviewQueuePredicate(ReviewTagPredicate.ExactTagNames(tags.take(2)))
        val sparse = listOf(selected[0], selected[1_000], selected[4_100], selected.last())
        val cluster = selected.take(257) + sparse.drop(1)
        for (held in listOf(emptyList(), sparse, cluster)) {
            database.withTransaction {
                held.forEach { database.reviewModeDao().upsertDeferral(hold(it, now + 60_000)) }
            }
            val remaining = selected - held.toSet()
            val expected = remaining.count { (it.dueAtMillis ?: now) <= now } to remaining.take(9).map { it.cardId }
            val original = selected.count { (it.dueAtMillis ?: now) <= now } to selected.take(9).map { it.cardId }
            val baselineTimes = mutableListOf<Long>()
            val currentTimes = mutableListOf<Long>()
            repeat(6) {
                val start = System.nanoTime()
                val baseline = database.withTransaction {
                    val count = observeReviewDueCountRow(database, workspace, now, predicate).first()
                    val rows = observeActiveReviewQueue(database, workspace, now, predicate, 9).first()
                    count.dueCount to rows.map { it.card.cardId }
                }
                val split = System.nanoTime()
                val current = database.withTransaction {
                    val read = database.readReview(scope, now).filtered(predicate)
                    read.dueCount().dueCount to read.activeCards(9).map { it.card.cardId }
                }
                val end = System.nanoTime()
                if (it > 0) {
                    baselineTimes.add(split - start)
                    currentTimes.add(end - split)
                }
                assertEquals(original, baseline)
                assertEquals(expected, current)
            }
            Log.i("ReviewRoom", "holds=${held.size} baselineUs=${baselineTimes.sorted()[2] / 1_000} " +
                "currentUs=${currentTimes.sorted()[2] / 1_000} count=${expected.first} first=${expected.second.first()}")
        }
        for (sql in listOf(reviewDeferralCandidatesSql, reviewHeldTagsSql, recentReviewKeysSql, otherReviewKeysSql,
            newReviewKeysSql, futureReviewKeysSql, reviewCardsSql, timelineTagNamesSql)) {
            val query = sql.replace(":tagNames", "'Grammar','Verbs'")
                .replace(":heldIds", List(128) { "?" }.joinToString(","))
                .replace(":excludedIds", List(128) { "?" }.joinToString(","))
                .replace(":cardIds", List(20) { "?" }.joinToString(","))
            database.openHelper.readableDatabase.query("EXPLAIN QUERY PLAN $query").use { cursor ->
                while (cursor.moveToNext()) Log.i("ReviewRoom", cursor.getString(3))
            }
        }
        val remaining = selected - cluster.toSet()
        assertEquals(remaining.first().cardId,
            loadTopActiveReviewCard(database, runtime.preferencesStore, workspace, now, tags.take(2))?.cardId)
        val repository = createTestReviewRepository(runtime)
        val filter = makeReviewTagFilter(tags.take(2))
        val preview = repository.observeReviewTimelineInvalidations(filter).produceIn(this)
        try {
            withTimeout(5_000L) { preview.receive() }
            val pending = setOf(PendingReviewedCard(remaining.first().cardId, now))
            val first = repository.loadReviewTimelinePage(filter, pending, 0, 20)
            val second = repository.loadReviewTimelinePage(filter, pending, 20, 20)
            assertEquals(remaining.drop(1).take(40).map { it.cardId }, (first.cards + second.cards).map { it.cardId })
            assertTrue(second.hasMoreCards)
            val end = repository.loadReviewTimelinePage(filter, pending, remaining.size - 2, 2)
            assertEquals(listOf(ReviewCardQueueStatus.FUTURE, ReviewCardQueueStatus.RATED), end.cards.map { it.queueStatus })
            assertEquals(listOf(remaining.last().cardId, remaining.first().cardId), end.cards.map { it.cardId })
            assertFalse(end.hasMoreCards)
            val rare = repository.loadReviewTimelinePage(makeReviewTagFilter(listOf("Rare")), emptySet(), 0, 50)
            assertEquals(cards.filterIndexed { index, _ -> index % 373 == 0 }.minus(cluster.toSet()).map { it.cardId },
                rare.cards.map { it.cardId })
        } finally {
            preview.cancel()
        }
    }
}
