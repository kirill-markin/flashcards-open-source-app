package com.flashcardsopensourceapp.data.local.repository.cloudsync.guest

import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncLocalStore
import com.flashcardsopensourceapp.data.local.cloud.sync.guestDemoCleanupVersion
import com.flashcardsopensourceapp.data.local.cloud.sync.isActiveUneditedGuestDemoCandidate
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.database.entities.TagEntity
import com.flashcardsopensourceapp.data.local.model.cards.CardDraft
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.runLocalOutboxMutationTransaction
import kotlinx.coroutines.flow.first

/**
 * Taken from the guest workspace before a merge guest upgrade discards it. Guest upgrade keeps
 * card ids, so a linked-workspace card whose id is not in [guestCardIds] belongs to the account.
 */
internal data class GuestUpgradeDemoCardCapture(
    val guestCardIds: Set<String>,
    val untouchedDemoCardIds: Set<String>,
    val demoCardDraft: CardDraft
)

internal suspend fun captureGuestUpgradeDemoCards(
    database: AppDatabase,
    guestWorkspaceId: String,
    demoCardDraft: CardDraft
): GuestUpgradeDemoCardCapture {
    return database.withTransaction {
        val guestCards = database.cardDao().loadCards(workspaceId = guestWorkspaceId)
        GuestUpgradeDemoCardCapture(
            guestCardIds = guestCards.map(CardEntity::cardId).toSet(),
            untouchedDemoCardIds = guestCards.filter { card ->
                isUntouchedDemo(database, card, demoCardDraft)
            }.map(CardEntity::cardId).toSet(),
            demoCardDraft = demoCardDraft
        )
    }
}

internal suspend fun queueGuestDemoCleanupAfterMergeUpgrade(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    syncLocalStore: SyncLocalStore,
    linkedWorkspaceId: String,
    capture: GuestUpgradeDemoCardCapture
) {
    if (capture.untouchedDemoCardIds.isEmpty()) return

    runLocalOutboxMutationTransaction(database = database, preferencesStore = preferencesStore) {
        val linkedCards = database.cardDao().loadCards(workspaceId = linkedWorkspaceId)
        if (linkedCards.all { card -> card.cardId in capture.guestCardIds }) return@runLocalOutboxMutationTransaction

        for (card in linkedCards) {
            if (card.cardId !in capture.untouchedDemoCardIds || !isUntouchedDemo(database, card, capture.demoCardDraft)) continue
            val version = card.guestDemoCleanupVersion() ?: continue
            syncLocalStore.enqueueGuestDemoCleanup(card = card, expectedVersion = version)
        }
    }
}

private suspend fun isUntouchedDemo(
    database: AppDatabase,
    card: CardEntity,
    demoCardDraft: CardDraft
): Boolean {
    return card.frontText == demoCardDraft.frontText && card.backText == demoCardDraft.backText &&
        card.isActiveUneditedGuestDemoCandidate() && loadCardTagNames(database, card) == demoCardDraft.tags.toSet()
}

private suspend fun loadCardTagNames(database: AppDatabase, card: CardEntity): Set<String> {
    return requireNotNull(database.cardDao().observeCardWithRelationsByWorkspace(card.cardId, card.workspaceId).first()) {
        "Cannot load relations for guest card: ${card.cardId}"
    }.tags.map(TagEntity::name).toSet()
}
