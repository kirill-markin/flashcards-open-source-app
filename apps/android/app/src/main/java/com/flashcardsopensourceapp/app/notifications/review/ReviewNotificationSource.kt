package com.flashcardsopensourceapp.app.notifications.review

import android.content.Context
import com.flashcardsopensourceapp.core.ui.R as CoreUiR
import com.flashcardsopensourceapp.core.ui.content.makeMarkdownPlainText
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.review.loadTopActiveReviewCard
import com.flashcardsopensourceapp.data.local.database.review.loadTopCatalogReviewCard
import com.flashcardsopensourceapp.data.local.model.cards.DeckFilterDefinition
import com.flashcardsopensourceapp.data.local.model.cards.decodeDeckFilterDefinitionJson
import com.flashcardsopensourceapp.data.local.model.cards.normalizeTagKey
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.data.local.model.review.resolveReviewTagFilter
import com.flashcardsopensourceapp.data.local.notifications.CurrentReviewNotificationCard
import com.flashcardsopensourceapp.data.local.notifications.PersistedReviewFilter
import com.flashcardsopensourceapp.data.local.notifications.makePersistedReviewFilter

internal sealed interface ReviewNotificationSource {
    data class Ready(
        val reviewFilter: PersistedReviewFilter,
        val currentCard: CurrentReviewNotificationCard?
    ) : ReviewNotificationSource

    data object Suppressed : ReviewNotificationSource
}

internal suspend fun resolveReviewNotificationSource(
    context: Context,
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    workspaceId: String,
    selectedReviewFilter: ReviewFilter,
    evaluationTimeMillis: () -> Long
): ReviewNotificationSource {
    val selectedDeckFilterDefinition = when (selectedReviewFilter) {
        is ReviewFilter.Deck -> loadCurrentWorkspaceDeckFilterDefinitionOrNull(
            database = database,
            workspaceId = workspaceId,
            deckId = selectedReviewFilter.deckId
        )

        ReviewFilter.AllCards, is ReviewFilter.CatalogImport,
        is ReviewFilter.Tags -> null
    }
    val plannedFilter = resolveReviewNotificationFilterPlan(
        selectedReviewFilter = selectedReviewFilter,
        activeReviewTagNames = database.tagDao().loadReviewTagNames(workspaceId = workspaceId),
        selectedDeckFilterDefinition = selectedDeckFilterDefinition
    )
    val filterPlan = when (plannedFilter) {
        is ReviewNotificationFilterPlan.Schedule -> plannedFilter
        ReviewNotificationFilterPlan.SuppressScheduledPayloads -> return ReviewNotificationSource.Suppressed
    }

    val nowMillis = evaluationTimeMillis()
    val queryTagNames = loadReviewNotificationQueryTagNames(
        database = database,
        workspaceId = workspaceId,
        queryReviewFilter = filterPlan.queryReviewFilter
    )
    val catalog = filterPlan.queryReviewFilter as? ReviewFilter.CatalogImport
    val card = if (catalog != null) {
        loadTopCatalogReviewCard(database, preferencesStore, workspaceId, nowMillis, catalog)
    } else queryTagNames?.let { tagNames ->
        loadTopActiveReviewCard(
            database = database,
            preferencesStore = preferencesStore,
            workspaceId = workspaceId,
            nowMillis = nowMillis,
            tagNames = tagNames
        )
    }

    val persistedReviewFilter = makePersistedReviewFilter(reviewFilter = filterPlan.payloadReviewFilter)
    return ReviewNotificationSource.Ready(
        reviewFilter = persistedReviewFilter,
        currentCard = card?.let { cardEntity ->
            CurrentReviewNotificationCard(
                reviewFilter = persistedReviewFilter,
                cardId = cardEntity.cardId,
                frontText = makeMarkdownPlainText(
                    markdown = cardEntity.frontText,
                    emptyImageAltText = context.getString(CoreUiR.string.markdown_preview_image)
                )
            )
        }
    )
}

private suspend fun loadReviewNotificationQueryTagNames(
    database: AppDatabase,
    workspaceId: String,
    queryReviewFilter: ReviewFilter
): List<String>? {
    return when (queryReviewFilter) {
        ReviewFilter.AllCards, is ReviewFilter.CatalogImport -> emptyList()

        is ReviewFilter.Deck -> {
            // The deck may change after planning. Its second read affects only card selection.
            val filterDefinition = loadCurrentWorkspaceDeckFilterDefinitionOrNull(
                database = database,
                workspaceId = workspaceId,
                deckId = queryReviewFilter.deckId
            ) ?: return emptyList()
            val exactTagNames = loadExactStoredReviewTagNames(
                database = database,
                workspaceId = workspaceId,
                requestedTagNames = filterDefinition.tags
            )
            if (filterDefinition.tags.isNotEmpty() && exactTagNames.isEmpty()) null else exactTagNames
        }

        is ReviewFilter.Tags -> loadExactStoredReviewTagNames(
            database = database,
            workspaceId = workspaceId,
            requestedTagNames = queryReviewFilter.tags
        ).takeIf { it.isNotEmpty() }
    }
}

private suspend fun loadCurrentWorkspaceDeckFilterDefinitionOrNull(
    database: AppDatabase,
    workspaceId: String,
    deckId: String
): DeckFilterDefinition? {
    val deck = database.deckDao().loadDeck(deckId = deckId) ?: return null
    if (deck.workspaceId != workspaceId || deck.deletedAtMillis != null) {
        return null
    }

    return decodeDeckFilterDefinitionJson(filterDefinitionJson = deck.filterDefinitionJson)
}

private suspend fun loadExactStoredReviewTagNames(
    database: AppDatabase,
    workspaceId: String,
    requestedTagNames: List<String>
): List<String> {
    return resolveExactStoredReviewTagNames(
        requestedTagNames = requestedTagNames,
        storedTagNames = database.tagDao().loadReviewTagNames(workspaceId = workspaceId)
    )
}

internal sealed interface ReviewNotificationFilterPlan {
    data class Schedule(
        val queryReviewFilter: ReviewFilter,
        val payloadReviewFilter: ReviewFilter
    ) : ReviewNotificationFilterPlan

    data object SuppressScheduledPayloads : ReviewNotificationFilterPlan
}

internal fun resolveReviewNotificationFilterPlan(
    selectedReviewFilter: ReviewFilter,
    activeReviewTagNames: List<String>,
    selectedDeckFilterDefinition: DeckFilterDefinition?
): ReviewNotificationFilterPlan {
    return when (selectedReviewFilter) {
        ReviewFilter.AllCards -> ReviewNotificationFilterPlan.Schedule(
            queryReviewFilter = ReviewFilter.AllCards,
            payloadReviewFilter = ReviewFilter.AllCards
        )
        is ReviewFilter.CatalogImport -> ReviewNotificationFilterPlan.Schedule(selectedReviewFilter, selectedReviewFilter)
        is ReviewFilter.Tags -> {
            if (selectedReviewFilter.preserveSelection) {
                return if (selectedReviewFilter.tags.isEmpty()) ReviewNotificationFilterPlan.SuppressScheduledPayloads
                else ReviewNotificationFilterPlan.Schedule(selectedReviewFilter, selectedReviewFilter)
            }
            when (
                val resolvedReviewFilter = resolveReviewTagFilter(
                    selectedTagNames = selectedReviewFilter.tags,
                    availableTagNames = activeReviewTagNames
                )
            ) {
                is ReviewFilter.Tags -> if (resolvedReviewFilter.tags.isEmpty()) {
                    ReviewNotificationFilterPlan.SuppressScheduledPayloads
                } else {
                    ReviewNotificationFilterPlan.Schedule(
                        queryReviewFilter = resolvedReviewFilter,
                        payloadReviewFilter = selectedReviewFilter
                    )
                }

                ReviewFilter.AllCards -> ReviewNotificationFilterPlan.Schedule(
                    queryReviewFilter = ReviewFilter.AllCards,
                    payloadReviewFilter = ReviewFilter.AllCards
                )
                is ReviewFilter.CatalogImport, is ReviewFilter.Deck -> error("Tag filter resolution cannot produce a deck filter.")
            }
        }

        is ReviewFilter.Deck -> {
            if (selectedDeckFilterDefinition == null) {
                return ReviewNotificationFilterPlan.Schedule(
                    queryReviewFilter = ReviewFilter.AllCards,
                    payloadReviewFilter = ReviewFilter.AllCards
                )
            }

            if (hasImpossibleStoredTagDeckPredicate(
                    filterDefinition = selectedDeckFilterDefinition,
                    storedTagNames = activeReviewTagNames
                )
            ) {
                ReviewNotificationFilterPlan.SuppressScheduledPayloads
            } else {
                ReviewNotificationFilterPlan.Schedule(
                    queryReviewFilter = selectedReviewFilter,
                    payloadReviewFilter = selectedReviewFilter
                )
            }
        }
    }
}

internal fun hasImpossibleStoredTagDeckPredicate(
    filterDefinition: DeckFilterDefinition,
    storedTagNames: List<String>
): Boolean {
    return filterDefinition.tags.isNotEmpty() && resolveExactStoredReviewTagNames(
        requestedTagNames = filterDefinition.tags,
        storedTagNames = storedTagNames
    ).isEmpty()
}

internal fun resolveExactStoredReviewTagNames(
    requestedTagNames: List<String>,
    storedTagNames: List<String>
): List<String> {
    val requestedTagKeys: List<String> = requestedTagNames.map { tagName ->
        normalizeTagKey(tag = tagName)
    }.filter { tagKey ->
        tagKey.isNotEmpty()
    }.distinct()
    if (requestedTagKeys.isEmpty()) {
        return emptyList()
    }

    val requestedTagKeySet: Set<String> = requestedTagKeys.toSet()
    return storedTagNames.filter { storedTagName ->
        requestedTagKeySet.contains(normalizeTagKey(tag = storedTagName))
    }.distinct()
}
