package com.flashcardsopensourceapp.data.local.database.cards

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Transaction
import androidx.room.Update
import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.database.entities.CardWithRelations
import com.flashcardsopensourceapp.data.local.database.entities.CatalogReviewCard
import com.flashcardsopensourceapp.data.local.model.cards.decodeCardMetadataJson
import kotlinx.coroutines.flow.Flow

data class LocalSyncDiagnosticsCardCounts(
    val localActiveCards: Int,
    val localDeletedCards: Int
)

data class LocalSyncDiagnosticsCardMarkdownRow(
    val cardId: String,
    val frontText: String,
    val backText: String
)

@Dao
abstract class CardDao {
    @Transaction
    @Query("SELECT * FROM cards ORDER BY updatedAtMillis DESC, createdAtMillis DESC")
    abstract fun observeCardsWithRelations(): Flow<List<CardWithRelations>>

    @Transaction
    @Query("SELECT * FROM cards WHERE cardId = :cardId LIMIT 1")
    abstract fun observeCardWithRelations(cardId: String): Flow<CardWithRelations?>

    @Transaction
    @Query("SELECT * FROM cards WHERE cardId = :cardId AND workspaceId = :workspaceId LIMIT 1")
    abstract fun observeCardWithRelationsByWorkspace(cardId: String, workspaceId: String): Flow<CardWithRelations?>

    @Transaction
    @Query("SELECT * FROM cards ORDER BY createdAtMillis ASC")
    abstract fun observeReviewCards(): Flow<List<CardWithRelations>>

    @Transaction
    @Query("SELECT * FROM cards WHERE workspaceId = :workspaceId AND cardId IN (:cardIds)")
    abstract fun observeCardsWithRelationsByWorkspaceAndIds(
        workspaceId: String,
        cardIds: List<String>
    ): Flow<List<CardWithRelations>>

    @Insert(onConflict = OnConflictStrategy.ABORT)
    protected abstract suspend fun insertCardRow(card: CardEntity)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    protected abstract suspend fun insertCardRows(cards: List<CardEntity>)

    @Update
    protected abstract suspend fun updateCardRow(card: CardEntity)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    protected abstract suspend fun indexImports(rows: List<CatalogReviewCard>)

    @Query("DELETE FROM catalog_review_cards WHERE cardId = :cardId")
    protected abstract suspend fun removeImport(cardId: String)

    @Transaction
    open suspend fun insertCard(card: CardEntity) {
        insertCardRow(card)
        card.catalogRow()?.let { indexImports(listOf(it)) }
    }

    @Transaction
    open suspend fun insertCards(cards: List<CardEntity>) {
        insertCardRows(cards)
        val rows = cards.mapNotNull { it.catalogRow() }
        if (rows.isNotEmpty()) indexImports(rows)
    }

    @Query("SELECT metadataJson FROM cards WHERE cardId = :cardId")
    protected abstract suspend fun storedMetadata(cardId: String): String?

    @Transaction
    open suspend fun updateCard(card: CardEntity) {
        val previous = storedMetadata(card.cardId)
        updateCardRow(card)
        if (previous != null && previous != card.metadataJson) {
            val row = card.catalogRow()
            if (decodeCardMetadataJson(previous).source?.importId != row?.importId) {
                if (row == null) removeImport(card.cardId) else indexImports(listOf(row))
            }
        }
    }

    @Query("DELETE FROM cards WHERE cardId = :cardId")
    abstract suspend fun deleteCard(cardId: String)

    @Query("SELECT * FROM cards WHERE cardId = :cardId LIMIT 1")
    abstract suspend fun loadCard(cardId: String): CardEntity?

    @Query("SELECT * FROM cards WHERE workspaceId = :workspaceId ORDER BY createdAtMillis ASC, cardId ASC")
    abstract suspend fun loadCards(workspaceId: String): List<CardEntity>

    @Query(
        """
        SELECT
            COUNT(CASE WHEN deletedAtMillis IS NULL THEN 1 END) AS localActiveCards,
            COUNT(CASE WHEN deletedAtMillis IS NOT NULL THEN 1 END) AS localDeletedCards
        FROM cards
        WHERE workspaceId = :workspaceId
        """
    )
    abstract fun observeLocalSyncDiagnosticsCardCounts(workspaceId: String): Flow<LocalSyncDiagnosticsCardCounts>

    @Query(
        """
        SELECT cardId, frontText, backText
        FROM cards
        WHERE workspaceId = :workspaceId
            AND deletedAtMillis IS NULL
        ORDER BY updatedAtMillis DESC, createdAtMillis DESC, cardId ASC
        """
    )
    abstract fun observeLocalSyncDiagnosticsActiveCardMarkdownRows(
        workspaceId: String
    ): Flow<List<LocalSyncDiagnosticsCardMarkdownRow>>

    @Query("SELECT COUNT(*) FROM cards")
    abstract fun observeCardCount(): Flow<Int>

    @Query("SELECT COUNT(*) FROM cards WHERE deletedAtMillis IS NULL")
    abstract suspend fun countActiveCards(): Int

    @Query("DELETE FROM cards")
    abstract suspend fun deleteAllCards()

    @Query("UPDATE cards SET workspaceId = :newWorkspaceId WHERE workspaceId = :oldWorkspaceId")
    abstract suspend fun reassignWorkspace(oldWorkspaceId: String, newWorkspaceId: String)
}

private fun CardEntity.catalogRow(): CatalogReviewCard? =
    decodeCardMetadataJson(metadataJson).source?.importId?.let { CatalogReviewCard(cardId, it) }
