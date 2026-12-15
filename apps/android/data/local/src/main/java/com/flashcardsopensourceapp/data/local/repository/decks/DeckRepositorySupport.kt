package com.flashcardsopensourceapp.data.local.repository.decks

import com.flashcardsopensourceapp.data.local.database.entities.DeckEntity
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.cards.CardSummary
import com.flashcardsopensourceapp.data.local.model.cards.DeckDraft
import com.flashcardsopensourceapp.data.local.model.cards.DeckFilterDefinition
import com.flashcardsopensourceapp.data.local.model.cards.DeckSummary
import com.flashcardsopensourceapp.data.local.model.cards.buildDeckFilterDefinition
import com.flashcardsopensourceapp.data.local.model.cards.decodeDeckFilterDefinitionJson
import com.flashcardsopensourceapp.data.local.model.cards.encodeDeckFilterDefinitionJson
import com.flashcardsopensourceapp.data.local.model.cards.isCardDue
import com.flashcardsopensourceapp.data.local.model.cards.isNewCard
import com.flashcardsopensourceapp.data.local.model.cards.isReviewedCard
import com.flashcardsopensourceapp.data.local.model.cards.matchesDeckFilterDefinition
import com.flashcardsopensourceapp.data.local.repository.review.ReviewRead

internal fun normalizeDeckDraft(deckDraft: DeckDraft): DeckDraft {
    val trimmedName: String = deckDraft.name.trim()

    require(trimmedName.isNotEmpty()) {
        "Deck name must not be empty."
    }
    require(deckDraft.filterDefinition.version == 2) {
        "Deck filter version must be 2."
    }

    return DeckDraft(
        name = trimmedName,
        filterDefinition = buildDeckFilterDefinition(
            tags = deckDraft.filterDefinition.tags
        )
    )
}

internal class DeckContents(
    private val summary: DeckSummary,
    private val activeCards: List<CardSummary>
) {
    fun summaryAt(review: ReviewRead): DeckSummary {
        // The insertion point after all equal deadlines includes every card due exactly now.
        val dueCount = activeCards.binarySearch { if (isCardDue(it, review.nowMillis)) -1 else 1 }.inv()
        val heldCount = review.holds.count { (cardId, hold) ->
            activeCards.binarySearch(toIndex = dueCount) { card ->
                val byDue = compareValues(card.dueAtMillis, hold.dueAtMillis)
                if (byDue == 0) card.cardId.compareTo(cardId) else byDue
            } >= 0
        }
        return summary.copy(dueCards = dueCount - heldCount)
    }
}

internal fun prepareDeckContents(decks: List<DeckEntity>, cards: List<CardSummary>): List<DeckContents> {
    if (decks.isEmpty()) return emptyList()
    val orderedCards = cards.sortedWith(compareBy(CardSummary::dueAtMillis, CardSummary::cardId))
    return decks.map { deck ->
        val filterDefinition = decodeDeckFilterDefinition(deck.filterDefinitionJson)
        val matchingCards = orderedCards.filter { matchesDeckFilterDefinition(filterDefinition, it) }
        val summary = DeckSummary(
            deckId = deck.deckId,
            workspaceId = deck.workspaceId,
            name = deck.name,
            filterDefinition = filterDefinition,
            totalCards = matchingCards.size,
            dueCards = 0,
            newCards = matchingCards.count(::isNewCard),
            reviewedCards = matchingCards.count(::isReviewedCard),
            createdAtMillis = deck.createdAtMillis,
            updatedAtMillis = deck.updatedAtMillis
        )
        DeckContents(summary, matchingCards.filter { it.status == CardStatus.ACTIVE })
    }
}

internal fun encodeDeckFilterDefinition(filterDefinition: DeckFilterDefinition): String {
    return encodeDeckFilterDefinitionJson(filterDefinition = filterDefinition)
}

internal fun decodeDeckFilterDefinition(filterDefinitionJson: String): DeckFilterDefinition {
    return decodeDeckFilterDefinitionJson(filterDefinitionJson = filterDefinitionJson)
}
