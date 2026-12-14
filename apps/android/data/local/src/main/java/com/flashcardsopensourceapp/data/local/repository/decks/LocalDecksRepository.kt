package com.flashcardsopensourceapp.data.local.repository.decks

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
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import java.util.UUID

class LocalDecksRepository(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val syncLocalStore: SyncLocalStore
) : DecksRepository {
    override fun observeDecks(): Flow<List<DeckSummary>> {
        return combine(
            database.deckDao().observeDecks(),
            database.cardDao().observeCardsWithRelations()
        ) { decks, cards ->
            val cardSummaries: List<CardSummary> = cards.map(::toCardSummary)
            val nowMillis: Long = System.currentTimeMillis()

            decks.filter { deck -> deck.deletedAtMillis == null }.map { deck ->
                toDeckSummary(
                    deck = deck,
                    cards = cardSummaries.filter { card -> card.deletedAtMillis == null },
                    nowMillis = nowMillis
                )
            }
        }.flowOn(Dispatchers.Default)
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
