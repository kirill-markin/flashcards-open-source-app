package com.flashcardsopensourceapp.data.local.database.review

import androidx.room.withTransaction
import androidx.sqlite.db.SupportSQLiteDatabase
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.review.prompts.ReviewPromptConfig
import com.flashcardsopensourceapp.data.local.review.prompts.ReviewPromptCounters
import com.flashcardsopensourceapp.data.local.review.prompts.reviewPromptDayOf
import com.flashcardsopensourceapp.data.local.review.prompts.reviewPromptDayStartMillis
import java.time.ZoneId

// A LIMIT on raw history still walks an arbitrarily long run of cancelled grades.
// Keep a disposable index on Room's writer so changes and rollbacks are atomic with the logs.
internal fun SupportSQLiteDatabase.ensurePromptIndex() {
    val exists = compileStatement("SELECT EXISTS(SELECT 1 FROM sqlite_temp_master WHERE name = 'prompt_reviews')").use {
        it.simpleQueryForLong() != 0L
    }
    if (exists) return
    execSQL("CREATE TEMP TABLE prompt_reviews (id TEXT PRIMARY KEY, workspaceId TEXT NOT NULL, reviewedAtMillis INTEGER NOT NULL)")
    val effectiveTimes = "SELECT reviewLogId, workspaceId, reviewedAtMillis FROM review_logs WHERE $effectiveReview"
    execSQL("INSERT INTO prompt_reviews $effectiveTimes")
    execSQL("CREATE INDEX temp.prompt_review_time ON prompt_reviews(reviewedAtMillis)")
    execSQL("CREATE INDEX temp.prompt_workspace_time ON prompt_reviews(workspaceId, reviewedAtMillis)")
    for ((table, key) in listOf("review_logs" to "reviewLogId", "study_cancellations" to "actionId")) {
        for ((event, row) in listOf("INSERT" to "NEW", "DELETE" to "OLD", "UPDATE" to "NEW", "UPDATE" to "OLD")) {
            val condition = if (table == "study_cancellations") "WHEN $row.kind = 'review_rating'" else ""
            execSQL("""
                CREATE TEMP TRIGGER prompt_${table}_${event}_$row AFTER $event ON main.$table $condition
                BEGIN
                    DELETE FROM prompt_reviews WHERE id = $row.$key;
                    INSERT INTO prompt_reviews $effectiveTimes AND reviewLogId = $row.$key;
                END
            """)
        }
    }
}

suspend fun AppDatabase.hasWorkspaceReviewLogsBetween(
    workspaceId: String, startMillis: Long, endMillis: Long
): Boolean = withTransaction {
    val writer = openHelper.writableDatabase
    writer.ensurePromptIndex()
    writer.compileStatement("""
        SELECT EXISTS(SELECT 1 FROM temp.prompt_reviews
            WHERE workspaceId = ? AND reviewedAtMillis >= ? AND reviewedAtMillis < ?)
    """).use {
        it.bindString(1, workspaceId)
        it.bindLong(2, startMillis)
        it.bindLong(3, endMillis)
        it.simpleQueryForLong() != 0L
    }
}

private fun SupportSQLiteDatabase.countPromptDays(zone: ZoneId, limit: Int): Int {
    var start = Long.MIN_VALUE
    var count = 0
    while (count < limit) {
        val first = query(
            "SELECT reviewedAtMillis FROM temp.prompt_reviews WHERE reviewedAtMillis >= ? ORDER BY reviewedAtMillis LIMIT 1",
            arrayOf(start)
        ).use { cursor -> if (cursor.moveToFirst()) cursor.getLong(0) else break }
        val day = reviewPromptDayOf(first, zone)
        start = reviewPromptDayStartMillis(day.plusDays(1), zone)
        check(start > first) { "Prompt day did not advance after $first in $zone." }
        count++
    }
    return count
}

internal suspend fun AppDatabase.promptCounters(
    nowMillis: Long, zone: ZoneId, config: ReviewPromptConfig
): ReviewPromptCounters = withTransaction {
    val writer = openHelper.writableDatabase
    writer.ensurePromptIndex()
    val enabled = config.prompts.values.filter { it.enabled }
    val totalLimit = enabled.maxOfOrNull { it.minTotalReviews ?: 0 } ?: 0
    val todayLimit = enabled.maxOfOrNull { it.minReviewsToday ?: 0 } ?: 0
    val dayLimit = enabled.maxOfOrNull { it.minReviewDays ?: 0 } ?: 0
    val today = reviewPromptDayOf(nowMillis, zone)
    val total = writer.compileStatement("SELECT COUNT(*) FROM (SELECT 1 FROM temp.prompt_reviews LIMIT ?)").use {
        it.bindLong(1, totalLimit.toLong())
        it.simpleQueryForLong().toInt()
    }
    val todayCount = writer.compileStatement("""
        SELECT COUNT(*) FROM (SELECT 1 FROM temp.prompt_reviews
            WHERE reviewedAtMillis >= ? AND reviewedAtMillis < ? LIMIT ?)
    """).use {
        it.bindLong(1, reviewPromptDayStartMillis(today, zone))
        it.bindLong(2, reviewPromptDayStartMillis(today.plusDays(1), zone))
        it.bindLong(3, todayLimit.toLong())
        it.simpleQueryForLong().toInt()
    }
    ReviewPromptCounters(total, todayCount, writer.countPromptDays(zone, dayLimit))
}
