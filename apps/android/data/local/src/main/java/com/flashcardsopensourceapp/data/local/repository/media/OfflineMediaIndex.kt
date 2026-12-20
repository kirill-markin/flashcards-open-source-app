package com.flashcardsopensourceapp.data.local.repository.media

import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.MediaAssetEntity
import com.flashcardsopensourceapp.data.local.model.media.ManagedMediaReference
import com.flashcardsopensourceapp.data.local.model.media.managedAttachmentReferences
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flow

internal data class OfflineMediaIndex(
    val workspaceId: String,
    val references: Map<String, Set<ManagedMediaReference>>,
    val assets: Map<String, MediaAssetEntity>,
    val unsent: Set<String>
)

internal fun AppDatabase.observeOfflineMediaIndex(workspaceId: String): Flow<OfflineMediaIndex> = combine(
    observeAttachmentCards(workspaceId),
    mediaAssetDao().observeMediaAssets(workspaceId).distinctUntilChanged(),
    mediaAssetDao().observeUnsentDigests().distinctUntilChanged()
) { cards, assets, unsent ->
    val ids = cards.values.flatten().mapTo(mutableSetOf()) { it.mediaAssetId }
    val referenced = assets.filter { it.mediaAssetId in ids }.associateBy { it.mediaAssetId }
    OfflineMediaIndex(workspaceId, cards, referenced, unsent.intersect(referenced.values.map { it.sha256 }.toSet()))
}.distinctUntilChanged()

// One collector per app database. Room invalidates the entire cards table on every rating.
// Track only changed IDs on the writer connection and rebuild from Room after process death.
private fun AppDatabase.observeAttachmentCards(workspaceId: String): Flow<Map<String, Set<ManagedMediaReference>>> = flow {
    val index = mutableMapOf<String, Set<ManagedMediaReference>>()
    var initial = true
    invalidationTracker.createFlow("cards").collect {
        val changed = drainChangedCards(initial)
        if (!initial && changed.isEmpty()) return@collect
        val rows = if (initial) {
            mediaAssetDao().loadAttachmentCards(workspaceId)
        } else {
            changed.forEach(index::remove)
            changed.chunked(500).flatMap { mediaAssetDao().loadChangedAttachmentCards(workspaceId, it) }
        }
        for (row in rows) {
            val references = managedAttachmentReferences(row.frontText) + managedAttachmentReferences(row.backText)
            if (references.isNotEmpty()) index[row.cardId] = references
        }
        emit(index.toMap())
        initial = false
    }
}.distinctUntilChanged()

private suspend fun AppDatabase.drainChangedCards(initial: Boolean): List<String> = withTransaction {
    val writer = openHelper.writableDatabase
    if (initial) {
        writer.execSQL("CREATE TEMP TABLE IF NOT EXISTS media_changed_cards (id TEXT PRIMARY KEY)")
        for ((event, row) in listOf("INSERT" to "NEW", "DELETE" to "OLD", "UPDATE" to "NEW")) {
            val condition = if (event == "UPDATE") {
                """WHEN OLD.frontText IS NOT NEW.frontText OR OLD.backText IS NOT NEW.backText
                    OR OLD.workspaceId IS NOT NEW.workspaceId OR OLD.deletedAtMillis IS NOT NEW.deletedAtMillis"""
            } else ""
            writer.execSQL(
                """CREATE TEMP TRIGGER IF NOT EXISTS media_cards_$event AFTER $event ON main.cards $condition
                    BEGIN INSERT INTO media_changed_cards(id) SELECT $row.cardId
                    WHERE NOT EXISTS (SELECT 1 FROM media_changed_cards WHERE id = $row.cardId); END"""
            )
        }
    }
    val ids = writer.query("SELECT id FROM temp.media_changed_cards").use { cursor ->
        buildList { while (cursor.moveToNext()) add(cursor.getString(0)) }
    }
    if (ids.isNotEmpty()) writer.execSQL("DELETE FROM temp.media_changed_cards")
    ids
}
