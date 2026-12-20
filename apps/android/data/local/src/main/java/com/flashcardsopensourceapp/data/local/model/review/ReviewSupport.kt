package com.flashcardsopensourceapp.data.local.model.review

import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.cards.CardSummary
import com.flashcardsopensourceapp.data.local.model.cards.DeckSummary
import com.flashcardsopensourceapp.data.local.model.cards.isCardDue
import com.flashcardsopensourceapp.data.local.model.cards.matchesDeckFilterDefinition
import com.flashcardsopensourceapp.data.local.model.cards.normalizeTagKey
import com.flashcardsopensourceapp.data.local.model.scheduling.WorkspaceSchedulerSettings
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspaceTagsSummary

// Android review queue ordering.
// Cross-client maintenance: when this product contract changes, review related client implementations too:
// - apps/ios/Flashcards/Flashcards/Review/Queue/Query/ReviewQuerySupport.swift::compareCardsForReviewOrder
// - apps/ios/Flashcards/Flashcards/Database/CardStore/CardStore+ReadSQL.swift review queue ORDER BY
// - apps/web/src/appData/domain/index.ts::compareCardsForReviewOrder
// Android active queue contract: recently reviewed due cards within the inclusive one-hour
// fsrsLastReviewedAtMillis window first, then other due cards, then null due/new cards.
// Future cards are excluded from the active queue and can appear later in timeline ordering;
// malformed dueAt values are excluded in string-date clients and are not representable by Android dueAtMillis.
// Within each bucket, earlier dueAt comes first, then older createdAt, then cardId ascending.
private const val recentReviewPriorityWindowMillis: Long = 60L * 60L * 1_000L

private fun reviewOrderRank(card: CardSummary, nowMillis: Long): Int {
    val dueAtMillis = card.dueAtMillis
    val fsrsLastReviewedAtMillis = card.fsrsLastReviewedAtMillis
    val recentReviewCutoffMillis = nowMillis - recentReviewPriorityWindowMillis
    return when {
        dueAtMillis != null &&
            dueAtMillis <= nowMillis &&
            fsrsLastReviewedAtMillis != null &&
            fsrsLastReviewedAtMillis >= recentReviewCutoffMillis &&
            fsrsLastReviewedAtMillis <= nowMillis -> 0
        dueAtMillis != null && dueAtMillis <= nowMillis -> 1
        dueAtMillis == null -> 2
        else -> 3
    }
}

private fun sortCardsForReviewQueue(cards: List<CardSummary>, nowMillis: Long): List<CardSummary> {
    return cards.sortedWith(
        compareBy<CardSummary> { card ->
            reviewOrderRank(card = card, nowMillis = nowMillis)
        }.thenBy { card ->
            card.dueAtMillis ?: Long.MIN_VALUE
        }.thenBy { card ->
            card.createdAtMillis
        }.thenBy { card ->
            card.cardId
        }
    )
}

fun matchesReviewFilter(filter: ReviewFilter, decks: List<DeckSummary>, card: CardSummary): Boolean {
    return when (filter) {
        ReviewFilter.AllCards -> true
        is ReviewFilter.CatalogImport -> card.metadata.source?.importId == filter.importId
        is ReviewFilter.Deck -> {
            val matchingDeck = decks.firstOrNull { deck ->
                deck.deckId == filter.deckId
            } ?: return false

            matchesDeckFilterDefinition(
                filterDefinition = matchingDeck.filterDefinition,
                card = card
            )
        }

        is ReviewFilter.Tags -> {
            val requestedTagKeys: Set<String> = filter.tags.map { tag ->
                normalizeTagKey(tag = tag)
            }.toSet()
            card.tags.any { tag ->
                requestedTagKeys.contains(normalizeTagKey(tag = tag))
            }
        }
    }
}

fun resolveReviewFilter(
    selectedFilter: ReviewFilter,
    decks: List<DeckSummary>,
    tagsSummary: WorkspaceTagsSummary
): ReviewFilter {
    return resolveReviewFilterFromTagNames(
        selectedFilter = selectedFilter,
        decks = decks,
        tagNames = tagsSummary.tags.map { tagSummary ->
            tagSummary.tag
        }
    )
}

fun resolveReviewFilterFromTagNames(
    selectedFilter: ReviewFilter,
    decks: List<DeckSummary>,
    tagNames: List<String>
): ReviewFilter {
    return when (selectedFilter) {
        ReviewFilter.AllCards -> ReviewFilter.AllCards
        is ReviewFilter.CatalogImport -> selectedFilter
        is ReviewFilter.Deck -> {
            val matchingDeck = decks.firstOrNull { deck ->
                deck.deckId == selectedFilter.deckId
            }

            if (matchingDeck == null) {
                ReviewFilter.AllCards
            } else {
                ReviewFilter.Deck(deckId = matchingDeck.deckId)
            }
        }

        is ReviewFilter.Tags -> if (selectedFilter.preserveSelection) selectedFilter else resolveReviewTagFilter(
            selectedTagNames = selectedFilter.tags,
            availableTagNames = tagNames
        )
    }
}

fun resolveReviewTagFilter(
    selectedTagNames: List<String>,
    availableTagNames: List<String>
): ReviewFilter {
    val normalizedSelectedTagNames: List<String> = normalizeReviewTagNames(tagNames = selectedTagNames)
    // An empty selection, including one stored by an older build, means All cards.
    if (normalizedSelectedTagNames.isEmpty()) {
        return ReviewFilter.AllCards
    }
    val selectedTagKeys: Set<String> = normalizedSelectedTagNames.map { tagName ->
        normalizeTagKey(tag = tagName)
    }.toSet()
    val resolvedTagNames: List<String> = normalizeReviewTagNames(
        tagNames = availableTagNames.filter { availableTagName ->
            selectedTagKeys.contains(normalizeTagKey(tag = availableTagName))
        }
    )
    val normalizedAvailableTagNames: List<String> = normalizeReviewTagNames(tagNames = availableTagNames)
    val resolvedTagKeys: Set<String> = resolvedTagNames.map(::normalizeTagKey).toSet()
    val availableTagKeys: Set<String> = normalizedAvailableTagNames.map(::normalizeTagKey).toSet()

    return if (
        normalizedAvailableTagNames.isNotEmpty() &&
        resolvedTagKeys == selectedTagKeys &&
        resolvedTagKeys == availableTagKeys
    ) {
        ReviewFilter.AllCards
    } else {
        makeReviewTagFilter(tagNames = resolvedTagNames)
    }
}

fun reviewFilterTitle(
    selectedFilter: ReviewFilter,
    decks: List<DeckSummary>
): String {
    return when (selectedFilter) {
        ReviewFilter.AllCards -> "All cards"
        is ReviewFilter.CatalogImport -> selectedFilter.title
        is ReviewFilter.Deck -> decks.firstOrNull { deck ->
            deck.deckId == selectedFilter.deckId
        }?.name ?: "All cards"

        is ReviewFilter.Tags -> when (selectedFilter.tags.size) {
            0 -> "No tags"
            1 -> selectedFilter.tags.single()
            else -> "${selectedFilter.tags.size} tags"
        }
    }
}

private fun cardsMatchingReviewFilter(
    selectedFilter: ReviewFilter,
    decks: List<DeckSummary>,
    cards: List<CardSummary>
): List<CardSummary> {
    return cards.filter { card ->
        card.deletedAtMillis == null && card.status == CardStatus.ACTIVE && matchesReviewFilter(
            filter = selectedFilter,
            decks = decks,
            card = card
        )
    }
}

private fun buildReviewAnswerOptionsByCardId(
    cards: List<CardSummary>,
    settings: WorkspaceSchedulerSettings,
    reviewedAtMillis: Long
): Map<String, List<ReviewAnswerOption>> {
    return cards.associate { card ->
        card.cardId to makeReviewAnswerOptions(
            card = card,
            settings = settings,
            reviewedAtMillis = reviewedAtMillis
        )
    }
}

fun buildReviewDeckFilterOptions(decks: List<DeckSummary>): List<ReviewDeckFilterOption> {
    return decks.map { deck ->
        ReviewDeckFilterOption(
            deckId = deck.deckId,
            title = deck.name,
            totalCount = deck.dueCards,
            tags = normalizeReviewTagNames(tagNames = deck.filterDefinition.tags)
        )
    }.sortedWith(
        compareBy<ReviewDeckFilterOption> { option ->
            option.title.lowercase()
        }.thenBy { option ->
            option.deckId
        }
    )
}

fun buildBoundedReviewSessionSnapshot(
    selectedFilter: ReviewFilter,
    decks: List<DeckSummary>,
    canonicalCards: List<CardSummary>,
    presentedCard: CardSummary?,
    preparedNextCard: CardSummary?,
    dueCount: Int,
    remainingCount: Int,
    totalCount: Int,
    hasMoreCards: Boolean,
    reviewTagNames: List<String>,
    nextDueAtMillis: Long?,
    settings: WorkspaceSchedulerSettings,
    reviewedAtMillis: Long
): ReviewSessionSnapshot {
    val currentCard = canonicalCards.firstOrNull()
    val nextCard = canonicalCards.getOrNull(index = 1)
    // Every window card, so the card a rating prepares next already has answer buttons.
    val answerOptionCards = (canonicalCards + listOfNotNull(presentedCard, preparedNextCard)).distinctBy { card ->
        card.cardId
    }
    val answerOptionsByCardId = buildReviewAnswerOptionsByCardId(
        cards = answerOptionCards,
        settings = settings,
        reviewedAtMillis = reviewedAtMillis
    )

    return ReviewSessionSnapshot(
        selectedFilter = selectedFilter,
        selectedFilterTitle = reviewFilterTitle(
            selectedFilter = selectedFilter,
            decks = decks
        ),
        cards = canonicalCards.map(::toReviewCard),
        presentedCard = (presentedCard ?: currentCard)?.let(::toReviewCard),
        preparedNextCard = preparedNextCard?.let(::toReviewCard),
        answerOptions = currentCard?.let { card ->
            answerOptionsByCardId[card.cardId]
        } ?: emptyList(),
        nextAnswerOptions = nextCard?.let { card ->
            answerOptionsByCardId[card.cardId]
        } ?: emptyList(),
        answerOptionsByCardId = answerOptionsByCardId,
        dueCount = dueCount,
        remainingCount = remainingCount,
        totalCount = totalCount,
        hasMoreCards = hasMoreCards,
        reviewTagNames = reviewTagNames,
        nextDueAtMillis = nextDueAtMillis,
        isLoading = false
    )
}

fun buildReviewTimelinePage(
    selectedFilter: ReviewFilter,
    pendingReviewedCards: Set<PendingReviewedCard>,
    decks: List<DeckSummary>,
    cards: List<CardSummary>,
    tagsSummary: WorkspaceTagsSummary,
    reviewedAtMillis: Long,
    offset: Int,
    limit: Int
): ReviewTimelinePage {
    require(offset >= 0) {
        "Review timeline offset must be non-negative."
    }
    require(limit > 0) {
        "Review timeline limit must be positive."
    }

    val resolvedFilter = resolveReviewFilter(
        selectedFilter = selectedFilter,
        decks = decks,
        tagsSummary = tagsSummary
    )
    val matchingCards = cardsMatchingReviewFilter(
        selectedFilter = resolvedFilter,
        decks = decks,
        cards = cards
    )
    val dueCards = sortCardsForReviewQueue(
        nowMillis = reviewedAtMillis,
        cards = matchingCards.filter { card ->
            isCardDue(card = card, nowMillis = reviewedAtMillis)
        }
    )
    val futureCards = sortCardsForReviewQueue(
        nowMillis = reviewedAtMillis,
        cards = matchingCards.filter { card ->
            isCardDue(card = card, nowMillis = reviewedAtMillis).not()
        }
    )
    val remainingCards = dueCards.filter { card ->
        matchesPendingReviewedCard(
            pendingReviewedCards = pendingReviewedCards,
            card = card
        ).not()
    }
    val alreadyReviewedCards = dueCards.filter { card ->
        matchesPendingReviewedCard(
            pendingReviewedCards = pendingReviewedCards,
            card = card
        )
    }
    val orderedCards = buildList {
        addAll(remainingCards.map { card ->
            toReviewCard(
                card = card,
                queueStatus = ReviewCardQueueStatus.ACTIVE
            )
        })
        addAll(futureCards.map { card ->
            toReviewCard(
                card = card,
                queueStatus = ReviewCardQueueStatus.FUTURE
            )
        })
        addAll(alreadyReviewedCards.map { card ->
            toReviewCard(
                card = card,
                queueStatus = ReviewCardQueueStatus.RATED
            )
        })
    }
    val pageCards = orderedCards.drop(offset).take(limit)

    return ReviewTimelinePage(
        cards = pageCards,
        hasMoreCards = offset + pageCards.size < orderedCards.size
    )
}

fun toReviewCard(
    card: CardSummary,
    queueStatus: ReviewCardQueueStatus = ReviewCardQueueStatus.ACTIVE
): ReviewCard {
    return ReviewCard(
        cardId = card.cardId,
        frontText = card.frontText,
        backText = card.backText,
        tags = card.tags,
        dueAtMillis = card.dueAtMillis,
        updatedAtMillis = card.updatedAtMillis,
        createdAtMillis = card.createdAtMillis,
        reps = card.reps,
        lapses = card.lapses,
        queueStatus = queueStatus
    )
}

private fun matchesPendingReviewedCard(
    pendingReviewedCards: Set<PendingReviewedCard>,
    card: CardSummary
): Boolean {
    return pendingReviewedCards.contains(
        PendingReviewedCard(
            cardId = card.cardId,
            updatedAtMillis = card.updatedAtMillis
        )
    )
}
