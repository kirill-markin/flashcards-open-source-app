package com.flashcardsopensourceapp.data.local.repository.cards

import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncLocalStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.database.entities.CardTagEntity
import com.flashcardsopensourceapp.data.local.database.entities.TagEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.model.cards.defaultCardType
import com.flashcardsopensourceapp.data.local.model.cards.CardCreationKind
import com.flashcardsopensourceapp.data.local.model.cards.CardDraft
import com.flashcardsopensourceapp.data.local.model.cards.CardEdits
import com.flashcardsopensourceapp.data.local.model.cards.CardImportText
import com.flashcardsopensourceapp.data.local.model.cards.CardFilter
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.cards.CardSummary
import com.flashcardsopensourceapp.data.local.model.cards.applyTagSelectionChanges
import com.flashcardsopensourceapp.data.local.model.cards.cardMetadataAfterAuthoredEdit
import com.flashcardsopensourceapp.data.local.model.cards.decodeCardMetadataJson
import com.flashcardsopensourceapp.data.local.model.cards.encodeCardMetadataJson
import com.flashcardsopensourceapp.data.local.model.cards.makeDefaultCardMetadata
import com.flashcardsopensourceapp.data.local.model.cards.normalizeTagKey
import com.flashcardsopensourceapp.data.local.model.cards.normalizeTags
import com.flashcardsopensourceapp.data.local.model.cloud.formatIsoTimestamp
import com.flashcardsopensourceapp.data.local.model.media.mergeManagedImageStates
import com.flashcardsopensourceapp.data.local.model.scheduling.FsrsCardState
import com.flashcardsopensourceapp.data.local.model.cards.queryCards
import com.flashcardsopensourceapp.data.local.repository.CardImportWorkspaceChangedException
import com.flashcardsopensourceapp.data.local.repository.CardUnavailableException
import com.flashcardsopensourceapp.data.local.repository.CardsRepository
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.loadCurrentWorkspaceOrNull
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.requireCurrentWorkspace
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.runLocalOutboxMutationTransaction
import com.flashcardsopensourceapp.data.local.review.RecentTagAdditions
import com.flashcardsopensourceapp.data.local.review.RecentTagCardAddition
import com.flashcardsopensourceapp.data.local.review.RecentTagBadgeStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import java.util.UUID

class LocalCardsRepository(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val syncLocalStore: SyncLocalStore,
    private val recentTagBadges: RecentTagBadgeStore?
) : CardsRepository {
    constructor(
        database: AppDatabase,
        preferencesStore: CloudPreferencesStore,
        syncLocalStore: SyncLocalStore
    ) : this(database, preferencesStore, syncLocalStore, null)

    override fun observeCards(searchQuery: String, filter: CardFilter): Flow<List<CardSummary>> {
        return database.cardDao().observeCardsWithRelations().map { cards ->
            queryCards(
                cards = cards.map(::toCardSummary).filter { card -> card.deletedAtMillis == null },
                searchText = searchQuery,
                filter = filter
            )
        }
    }

    override fun observeCard(cardId: String): Flow<CardSummary?> {
        return database.cardDao().observeCardWithRelations(cardId = cardId).map { card ->
            card?.let(::toCardSummary)
        }
    }

    override suspend fun createCard(cardDraft: CardDraft) {
        val tagAdditions = runLocalOutboxMutationTransaction(database = database, preferencesStore = preferencesStore) {
            val workspace: WorkspaceEntity = requireCurrentWorkspace(
                database = database,
                preferencesStore = preferencesStore,
                missingWorkspaceMessage = "Workspace is required before creating cards."
            )
            val savedAtMillis = System.currentTimeMillis()
            val card = makeNewCard(
                workspaceId = workspace.workspaceId,
                cardDraft = cardDraft,
                currentTimeMillis = savedAtMillis
            )
            database.cardDao().insertCard(card = card)
            replaceCardTags(
                database = database,
                workspaceId = workspace.workspaceId,
                cardId = card.cardId,
                tags = cardDraft.tags
            )
            syncLocalStore.enqueueCardUpsert(
                card = card,
                tags = cardDraft.tags,
                affectsReviewSchedule = true,
                status = card.status,
                statusOnly = false,
                contentOnly = false,
                reviewScheduleCardDelta = if (card.status == CardStatus.ACTIVE) 1 else 0,
                cardAdditionOwner = preferencesStore.firstCardAdditionOwner().takeIf {
                    cardDraft.onboardingDemo == null && cardDraft.frontText.isNotBlank() && cardDraft.backText.isNotBlank()
                }
            )
            if (cardDraft.onboardingDemo == null) {
                recentTagAdditions(
                    card = card,
                    tagKeys = cardDraft.tags.map(::normalizeTagKey).filter(String::isNotEmpty).toSet(),
                    savedAtMillis = savedAtMillis
                )
            } else {
                null
            }
        }
        tagAdditions?.let { recentTagBadges?.submitConfirmedAdditions(it) }
    }

    override suspend fun importSpreadsheetCards(workspaceId: String, rows: List<CardImportText>, tags: List<String>) {
        require(rows.isNotEmpty() && rows.all { row -> row.frontText.isNotBlank() && row.backText.isNotBlank() }) {
            "Spreadsheet import requires cards with both sides filled in."
        }
        runLocalOutboxMutationTransaction(database = database, preferencesStore = preferencesStore) {
            val workspace = loadCurrentWorkspaceOrNull(database = database, preferencesStore = preferencesStore)
            if (workspace?.workspaceId != workspaceId) throw CardImportWorkspaceChangedException()

            val existingTags = database.tagDao().loadTagsForWorkspace(workspaceId = workspaceId).map(TagEntity::name)
            val currentTimeMillis = System.currentTimeMillis()
            val tagNames = normalizeTags(values = tags, referenceTags = existingTags).ifEmpty {
                listOf(makeSpreadsheetImportTag(currentTimeMillis = currentTimeMillis))
            }
            val resolvedTags = resolveOrCreateCardTags(database = database, workspaceId = workspaceId, names = tagNames)
            for (row in rows) {
                val card = makeNewCard(
                    workspaceId = workspaceId,
                    cardDraft = CardDraft(frontText = row.frontText.trim(), backText = row.backText.trim(), tags = tagNames),
                    currentTimeMillis = currentTimeMillis
                )
                database.cardDao().insertCard(card = card)
                database.tagDao().insertCardTags(cardTags = resolvedTags.map { tag ->
                    CardTagEntity(cardId = card.cardId, tagId = tag.tagId)
                })
                syncLocalStore.enqueueCardUpsert(
                    card = card,
                    tags = tagNames,
                    affectsReviewSchedule = true,
                    status = null,
                    statusOnly = false,
                    contentOnly = false,
                    reviewScheduleCardDelta = null,
                    cardAdditionOwner = preferencesStore.firstCardAdditionOwner()
                )
            }
        }
    }

    override suspend fun updateCard(cardId: String, cardDraft: CardDraft, savedTags: List<String>): CardDraft {
        return applyCardEdits(
            cardId = cardId,
            edits = CardEdits(
                frontText = cardDraft.frontText,
                backText = cardDraft.backText,
                savedFrontText = null,
                savedBackText = null,
                savedTags = savedTags,
                selectedTags = cardDraft.tags,
                status = cardDraft.status
            )
        )
    }

    override suspend fun applyCardEdits(cardId: String, edits: CardEdits): CardDraft {
        val (draft, tagAdditions) = runLocalOutboxMutationTransaction(
            database = database,
            preferencesStore = preferencesStore
        ) {
            val currentCard = database.cardDao().loadCard(cardId = cardId)
            if (currentCard == null || currentCard.deletedAtMillis != null) {
                throw CardUnavailableException(cardId = cardId)
            }
            val currentTags = requireNotNull(database.cardDao().observeCardWithRelations(cardId = cardId).first()) {
                "Cannot load relations for card being updated: $cardId"
            }.tags.map(TagEntity::name)
            val updatedStatus = edits.status ?: currentCard.status
            val statusChanged = updatedStatus != currentCard.status
            val updatedDraft = CardDraft(
                frontText = edits.frontText?.let { text ->
                    mergeManagedImageStates(savedText = edits.savedFrontText, draftText = text, currentText = currentCard.frontText)
                } ?: currentCard.frontText,
                backText = edits.backText?.let { text ->
                    mergeManagedImageStates(savedText = edits.savedBackText, draftText = text, currentText = currentCard.backText)
                } ?: currentCard.backText,
                tags = applyTagSelectionChanges(
                    savedTags = edits.savedTags,
                    selectedTags = edits.selectedTags,
                    currentTags = currentTags
                ),
                status = updatedStatus
            )
            val textChanged = updatedDraft.frontText != currentCard.frontText || updatedDraft.backText != currentCard.backText
            val currentTagKeys = currentTags.map(::normalizeTagKey).toSet()
            val updatedTagKeys = updatedDraft.tags.map(::normalizeTagKey).toSet()
            val tagsChanged = updatedTagKeys != currentTagKeys
            if (!statusChanged && !textChanged && !tagsChanged) {
                return@runLocalOutboxMutationTransaction updatedDraft to null
            }
            val statusOnly = statusChanged && !textChanged && !tagsChanged
            val savedAtMillis = System.currentTimeMillis()
            val updatedCard: CardEntity = currentCard.copy(
                frontText = updatedDraft.frontText,
                backText = updatedDraft.backText,
                status = updatedStatus,
                metadataJson = encodeCardMetadataJson(metadata = cardMetadataAfterAuthoredEdit(
                    metadata = decodeCardMetadataJson(metadataJson = currentCard.metadataJson),
                    frontText = currentCard.frontText, backText = currentCard.backText,
                    tags = currentTags, cardType = currentCard.cardType, status = currentCard.status, input = updatedDraft
                )),
                updatedAtMillis = syncLocalStore.nextCardMutationTime(currentCard, savedAtMillis)
            )

            database.cardDao().updateCard(card = updatedCard)
            if (!statusOnly) {
                replaceCardTags(
                    database = database,
                    workspaceId = currentCard.workspaceId,
                    cardId = cardId,
                    tags = updatedDraft.tags
                )
            }
            syncLocalStore.enqueueCardUpsert(
                card = updatedCard,
                tags = updatedDraft.tags,
                affectsReviewSchedule = statusChanged,
                status = edits.status.takeIf { statusChanged },
                statusOnly = statusOnly,
                contentOnly = !statusOnly,
                reviewScheduleCardDelta = if (!statusChanged) null else if (updatedStatus == CardStatus.ACTIVE) 1 else -1,
                cardAdditionOwner = null
            )
            updatedDraft to recentTagAdditions(
                card = updatedCard,
                tagKeys = updatedTagKeys - currentTagKeys,
                savedAtMillis = savedAtMillis
            )
        }
        tagAdditions?.let { recentTagBadges?.submitConfirmedAdditions(it) }
        return draft
    }

    private fun recentTagAdditions(card: CardEntity, tagKeys: Set<String>, savedAtMillis: Long): RecentTagAdditions? {
        if (tagKeys.isEmpty()) return null
        val scope = recentTagBadges?.currentScope()?.takeIf { it.workspaceId == card.workspaceId } ?: return null
        return RecentTagAdditions(
            scope = scope,
            additionsByCardId = mapOf(card.cardId to RecentTagCardAddition(tagKeys, savedAtMillis))
        )
    }

    override suspend fun deleteCard(cardId: String) {
        runLocalOutboxMutationTransaction(
            database = database,
            preferencesStore = preferencesStore
        ) {
            val card: CardEntity = database.cardDao().loadCard(cardId = cardId)
                ?: return@runLocalOutboxMutationTransaction
            if (card.deletedAtMillis != null) {
                return@runLocalOutboxMutationTransaction
            }

            val deletionTimestampMillis = syncLocalStore.nextCardMutationTime(card, System.currentTimeMillis())
            val deletedCard: CardEntity = card.copy(
                updatedAtMillis = deletionTimestampMillis,
                deletedAtMillis = deletionTimestampMillis
            )
            val cardTags: List<String> = requireNotNull(
                database.cardDao().observeCardWithRelations(cardId = cardId).first()
            ) {
                "Cannot load relations for card being deleted: $cardId"
            }.tags.map(TagEntity::name)
            database.cardDao().updateCard(card = deletedCard)
            syncLocalStore.enqueueCardUpsert(
                card = deletedCard,
                tags = cardTags,
                affectsReviewSchedule = true,
                status = null,
                statusOnly = false,
                contentOnly = true,
                reviewScheduleCardDelta = if (card.status == CardStatus.ACTIVE) -1 else 0,
                cardAdditionOwner = null
            )
        }
    }
}

private fun makeNewCard(workspaceId: String, cardDraft: CardDraft, currentTimeMillis: Long): CardEntity {
    return CardEntity(
        cardId = UUID.randomUUID().toString(),
        workspaceId = workspaceId,
        frontText = cardDraft.frontText,
        backText = cardDraft.backText,
        cardType = defaultCardType,
        metadataJson = encodeCardMetadataJson(metadata = makeDefaultCardMetadata(
            createdAt = formatIsoTimestamp(currentTimeMillis)
        ).copy(
            onboardingDemo = cardDraft.onboardingDemo,
            creationKind = if (cardDraft.onboardingDemo == null) CardCreationKind.USER_ADDED else null
        )),
        dueAtMillis = null,
        createdAtMillis = currentTimeMillis,
        updatedAtMillis = currentTimeMillis,
        reps = 0,
        lapses = 0,
        fsrsCardState = FsrsCardState.NEW,
        fsrsStepIndex = null,
        fsrsStability = null,
        fsrsDifficulty = null,
        fsrsLastReviewedAtMillis = null,
        fsrsScheduledDays = null,
        deletedAtMillis = null,
        status = cardDraft.status ?: CardStatus.ACTIVE,
        lastSyncedOperationId = null
    )
}

private fun makeSpreadsheetImportTag(currentTimeMillis: Long): String {
    val date = formatIsoTimestamp(currentTimeMillis).take(10)
    return "import:$date-${UUID.randomUUID()}"
}
