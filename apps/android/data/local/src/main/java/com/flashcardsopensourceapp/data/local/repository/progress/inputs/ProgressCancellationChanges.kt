package com.flashcardsopensourceapp.data.local.repository.progress.inputs

import com.flashcardsopensourceapp.data.local.database.core.AppDatabase

internal class AnswerChanges {
    val ids = mutableSetOf<String>()
    var pendingReviewDelta = 0L
    var scopeDeleted = false
}

// Only the progress input collector drains this queue. A new writer has no triggers
// and must take a fresh snapshot even if the collector retained its previous inputs.
internal fun AppDatabase.ensureAnswerTracking(): Boolean {
    val writer = openHelper.writableDatabase
    val exists = writer.compileStatement(
        "SELECT EXISTS(SELECT 1 FROM sqlite_temp_master WHERE name = 'progress_changed_answers')"
    ).use { it.simpleQueryForLong() != 0L }
    if (exists) return false
    writer.execSQL("""
        CREATE TEMP TABLE progress_changed_answers (
            ownerKey TEXT NOT NULL, workspaceId TEXT NOT NULL, actionId TEXT, pendingReviewDelta INTEGER NOT NULL
        )
    """)
    val sources = mapOf(
        "study_cancellations" to "actionId",
        "progress_personal_reviews" to "actionId",
        "practice_answers" to "attemptId",
        "study_pending" to "operationId"
    )
    for ((table, key) in sources) {
        for ((event, row) in listOf("INSERT" to "NEW", "UPDATE" to "NEW", "DELETE" to "OLD", "UPDATE" to "OLD")) {
            val delta = if (table == "study_pending") {
                val sign = if (row == "NEW") 1 else -1
                "CASE WHEN $row.kind = 'review_rating' THEN $sign ELSE 0 END"
            } else "0"
            writer.execSQL("""
                CREATE TEMP TRIGGER progress_${table}_${event}_$row AFTER $event ON main.$table
                BEGIN
                    INSERT INTO progress_changed_answers VALUES ($row.ownerKey, $row.workspaceId, $row.$key, $delta);
                END
            """)
        }
    }
    writer.execSQL("""
        CREATE TEMP TRIGGER progress_scope_deleted AFTER DELETE ON main.review_mode_sync_state
        BEGIN INSERT INTO progress_changed_answers VALUES (OLD.ownerKey, OLD.workspaceId, NULL, 0); END
    """)
    return true
}

internal fun AppDatabase.drainAnswerChanges(owner: String): Map<String, AnswerChanges> {
    val writer = openHelper.writableDatabase
    val changes = mutableMapOf<String, AnswerChanges>()
    writer.query(
        "SELECT workspaceId, actionId, pendingReviewDelta FROM temp.progress_changed_answers WHERE ownerKey = ?", arrayOf(owner)
    ).use { cursor ->
        while (cursor.moveToNext()) {
            val workspace = changes.getOrPut(cursor.getString(0)) { AnswerChanges() }
            if (cursor.isNull(1)) workspace.scopeDeleted = true else workspace.ids.add(cursor.getString(1))
            workspace.pendingReviewDelta += cursor.getLong(2)
        }
    }
    writer.execSQL("DELETE FROM temp.progress_changed_answers")
    return changes
}

internal fun <T : Any> Map<String, T>.withChanges(changed: Set<String>, updates: Map<String, T>): Map<String, T> {
    if (changed.all { this[it] == updates[it] }) return this
    return toMutableMap().apply {
        changed.forEach { remove(it) }
        putAll(updates)
    }
}
