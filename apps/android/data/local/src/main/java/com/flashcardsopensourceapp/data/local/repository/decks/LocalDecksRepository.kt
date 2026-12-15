package com.flashcardsopensourceapp.data.local.repository.decks

import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncLocalStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.DeckEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.model.cards.CardSummary
import com.flashcardsopensourceapp.data.local.model.cards.DeckDraft
import com.flashcardsopensourceapp.data.local.model.cards.DeckFilterConflictException
import com.flashcardsopensourceapp.data.local.model.cards.DeckFilterDefinition
import com.flashcardsopensourceapp.data.local.model.cards.DeckSummary
import com.flashcardsopensourceapp.data.local.model.cards.applyTagSelectionChanges
import com.flashcardsopensourceapp.data.local.model.cards.matchesDeckFilterDefinition
import com.flashcardsopensourceapp.data.local.repository.DecksRepository
import com.flashcardsopensourceapp.data.local.repository.cards.toCardSummary
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.requireCurrentWorkspace
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.runLocalOutboxMutationTransaction
import com.flashcardsopensourceapp.data.local.repository.review.ReviewScope
import com.flashcardsopensourceapp.data.local.repository.review.observeAtReviewDueClock
import com.flashcardsopensourceapp.data.local.repository.review.observeDeferralChanges
import com.flashcardsopensourceapp.data.local.repository.review.observeLocalReviewScope
import com.flashcardsopensourceapp.data.local.repository.review.readReview
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import java.util.UUID

@OptIn(ExperimentalCoroutinesApi::class)
class LocalDecksRepository(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val syncLocalStore: SyncLocalStore
) : DecksRepository {
    override fun observeDecks(): Flow<List<DeckSummary>> {
        return observeLocalReviewScope(database, preferencesStore).flatMapLatest { scope ->
            if (scope == null) flowOf(emptyList<DeckSummary>()) else observeDeckSummaries(scope)
        }.distinctUntilChanged().flowOn(Dispatchers.Default)
    }

    private fun observeDeckSummaries(scope: ReviewScope): Flow<List<DeckSummary>> {
        val cards = database.cardDao().observeCardsWithRelations().map { rows ->
            rows.filter { it.card.workspaceId == scope.workspaceId && it.card.deletedAtMillis == null }
                .map(::toCardSummary)
        }
        return combine(database.deckDao().observeDecks(), cards) { decks, summaries ->
            prepareDeckContents(
                decks = decks.filter { it.workspaceId == scope.workspaceId && it.deletedAtMillis == null },
                cards = summaries
            )
        }.flatMapLatest { decks ->
            if (decks.isEmpty()) return@flatMapLatest flowOf(emptyList<DeckSummary>())
            database.observeDeferralChanges(scope).observeAtReviewDueClock(
                read = { now ->
                    database.withTransaction {
                        val review = database.readReview(scope, now)
                        review to review.dueCount().nextDueAtMillis
                    }
                },
                nextDueAtMillis = { it.second }
            ).map { (review, _) ->
                decks.map { it.summaryAt(review) }
            }
        }
    }

    override fun observeDeck(deckId: String): Flow<DeckSummary?> {
        return observeDecks().map { decks ->
            decks.firstOrNull { deck ->
                deck.deckId == deckId
            }
        }
    }

    override fun observeDeckCards(deckId: String): Flow<List<CardSummary>> {
        return combine(
            database.deckDao().observeDeck(deckId = deckId),
            database.cardDao().observeCardsWithRelations()
        ) { deck, cards ->
            if (deck == null) {
                return@combine emptyList()
            }

            val filterDefinition: DeckFilterDefinition = decodeDeckFilterDefinition(
                filterDefinitionJson = deck.filterDefinitionJson
            )
            cards.map(::toCardSummary).filter { card ->
                card.deletedAtMillis == null &&
                    matchesDeckFilterDefinition(
                        filterDefinition = filterDefinition,
                        card = card
                    )
            }
        }.flowOn(Dispatchers.Default)
    }

    override suspend fun createDeck(deckDraft: DeckDraft): String {
        val workspace: WorkspaceEntity = requireCurrentWorkspace(
            database = database,
            preferencesStore = preferencesStore,
            missingWorkspaceMessage = "Workspace is required before creating decks."
        )
        val normalizedDeckDraft: DeckDraft = normalizeDeckDraft(deckDraft = deckDraft)
        val currentTimeMillis: Long = System.currentTimeMillis()
        val deck: DeckEntity = DeckEntity(
            deckId = UUID.randomUUID().toString(),
            workspaceId = workspace.workspaceId,
            name = normalizedDeckDraft.name,
            filterDefinitionJson = encodeDeckFilterDefinition(
                filterDefinition = normalizedDeckDraft.filterDefinition
            ),
            createdAtMillis = currentTimeMillis,
            updatedAtMillis = currentTimeMillis,
            deletedAtMillis = null
        )

        runLocalOutboxMutationTransaction(
            database = database,
            preferencesStore = preferencesStore
        ) {
            database.deckDao().insertDeck(deck = deck)
            syncLocalStore.enqueueDeckUpsert(deck)
        }

        return deck.deckId
    }

    override suspend fun updateDeck(deckId: String, deckDraft: DeckDraft, savedDraft: DeckDraft) {
        val normalizedDraft = normalizeDeckDraft(deckDraft = deckDraft)
        runLocalOutboxMutationTransaction(
            database = database,
            preferencesStore = preferencesStore
        ) {
            val currentDeck = requireNotNull(database.deckDao().loadDeck(deckId = deckId)) {
                "Cannot update missing deck: $deckId"
            }
            check(currentDeck.deletedAtMillis == null) {
                "Cannot update deleted deck: $deckId"
            }
            val currentFilter = decodeDeckFilterDefinition(filterDefinitionJson = currentDeck.filterDefinitionJson)
            val updatedFilter = currentFilter.copy(
                tags = applyTagSelectionChanges(
                    savedTags = savedDraft.filterDefinition.tags,
                    selectedTags = normalizedDraft.filterDefinition.tags,
                    currentTags = currentFilter.tags
                )
            )
            if (normalizedDraft.filterDefinition.tags.isNotEmpty() && updatedFilter.tags.isEmpty()) {
                throw DeckFilterConflictException()
            }
            val updatedDeck = currentDeck.copy(
                name = if (normalizedDraft.name == savedDraft.name) currentDeck.name else normalizedDraft.name,
                filterDefinitionJson = encodeDeckFilterDefinition(filterDefinition = updatedFilter),
                updatedAtMillis = System.currentTimeMillis()
            )
            database.deckDao().updateDeck(deck = updatedDeck)
            syncLocalStore.enqueueDeckUpsert(updatedDeck)
        }
    }

    override suspend fun deleteDeck(deckId: String) {
        runLocalOutboxMutationTransaction(
            database = database,
            preferencesStore = preferencesStore
        ) {
            val currentDeck = requireNotNull(database.deckDao().loadDeck(deckId = deckId)) {
                "Cannot delete missing deck: $deckId"
            }
            if (currentDeck.deletedAtMillis != null) return@runLocalOutboxMutationTransaction
            val deletionTimestamp = System.currentTimeMillis()
            val deletedDeck = currentDeck.copy(
                updatedAtMillis = deletionTimestamp,
                deletedAtMillis = deletionTimestamp
            )
            database.deckDao().updateDeck(deck = deletedDeck)
            syncLocalStore.enqueueDeckUpsert(deletedDeck)
        }
    }
}
