package com.flashcardsopensourceapp.data.local.repository.progress.snapshots

import com.flashcardsopensourceapp.data.local.cloud.wire.optCloudIntOrNull
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressReviewSchedule
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressReviewScheduleBucket
import com.flashcardsopensourceapp.data.local.model.progress.ProgressReviewScheduleBucketKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressReviewScheduleScopeKey
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.logProgressRepositoryWarning
import java.time.LocalDate
import java.time.ZoneId
import org.json.JSONObject

internal fun validateProgressReviewScheduleBuckets(
    buckets: List<CloudProgressReviewScheduleBucket>,
    totalCards: Int
) {
    val expectedKeys = ProgressReviewScheduleBucketKey.orderedEntries
    val actualKeys = buckets.map(CloudProgressReviewScheduleBucket::key)
    if (actualKeys != expectedKeys) {
        throw IllegalArgumentException(
            "Review schedule buckets must use the stable key order '${expectedKeys.joinToString { key -> key.wireKey }}'."
        )
    }
    val countedCards = buckets.sumOf { bucket ->
        if (bucket.count < 0) {
            throw IllegalArgumentException("Review schedule bucket '${bucket.key.wireKey}' has a negative count.")
        }
        bucket.count
    }
    if (totalCards < 0) {
        throw IllegalArgumentException("Review schedule totalCards must not be negative.")
    }
    if (countedCards != totalCards) {
        throw IllegalArgumentException(
            "Review schedule bucket counts ($countedCards) must match totalCards ($totalCards)."
        )
    }
}

internal fun validateProgressReviewScheduleResponseTimeZone(
    schedule: CloudProgressReviewSchedule,
    scopeKey: ProgressReviewScheduleScopeKey
) {
    if (schedule.timeZone == scopeKey.timeZone) {
        return
    }

    throw IllegalArgumentException(
        "Progress review schedule response timeZone '${schedule.timeZone}' did not match requested timeZone " +
            "'${scopeKey.timeZone}' for scope '${serializeProgressReviewScheduleScopeKey(scopeKey = scopeKey)}'. " +
            "Check the progress API response before caching this schedule."
    )
}

internal fun validateProgressReviewScheduleCacheTimeZone(
    cacheTimeZone: String,
    scopeKey: ProgressReviewScheduleScopeKey
) {
    if (cacheTimeZone == scopeKey.timeZone) {
        return
    }

    throw IllegalArgumentException(
        "Cached progress review schedule timeZone '$cacheTimeZone' did not match requested timeZone " +
            "'${scopeKey.timeZone}' for scope '${serializeProgressReviewScheduleScopeKey(scopeKey = scopeKey)}'. " +
            "Refresh the progress review schedule before rendering this cache."
    )
}

// Replace the server buckets only when local hydration covers the scope and adjusting the local
// total for pending active membership changes reconciles it with the server total.
internal fun canReplaceReviewScheduleWithLocalOverlay(
    localFallback: CloudProgressReviewSchedule,
    serverBase: CloudProgressReviewSchedule,
    pendingCardUpsertOutboxEntries: List<OutboxEntryEntity>,
    isLocalReviewScheduleScopeHydrated: Boolean,
    workspaceIds: List<String>
): Boolean {
    if (isLocalReviewScheduleScopeHydrated.not()) {
        return false
    }

    val pendingCardTotalDelta = try {
        calculatePendingReviewScheduleCardTotalDelta(
            pendingCardUpsertOutboxEntries = pendingCardUpsertOutboxEntries,
            workspaceIds = workspaceIds
        )
    } catch (error: IllegalArgumentException) {
        logProgressRepositoryWarning(
            event = "progress_review_schedule_pending_total_delta_skipped",
            fields = listOf(
                "timeZone" to localFallback.timeZone,
                "workspaceIds" to workspaceIds.joinToString(separator = ",")
            ),
            error = error
        )
        return false
    }

    return localFallback.totalCards - pendingCardTotalDelta == serverBase.totalCards
}

internal fun calculatePendingReviewScheduleCardTotalDelta(
    pendingCardUpsertOutboxEntries: List<OutboxEntryEntity>,
    workspaceIds: List<String>
): Int {
    val workspaceIdSet = workspaceIds.toSet()
    val legacyChangesByCardId = linkedMapOf<String, PendingReviewScheduleCardTotalChange>()
    var explicitCardTotalDelta = 0
    pendingCardUpsertOutboxEntries.forEach { entry ->
        if (
            workspaceIdSet.contains(entry.workspaceId).not() ||
            entry.entityType != "card" ||
            entry.operationType != "upsert" ||
            entry.affectsReviewSchedule.not()
        ) {
            return@forEach
        }

        val payload = parsePendingReviewScheduleCardPayload(entry = entry)
        val explicitDelta = payload.optCloudIntOrNull("reviewScheduleCardDelta", "outbox.card.reviewScheduleCardDelta")
        if (explicitDelta != null) {
            explicitCardTotalDelta += explicitDelta
        } else {
            val parsedChange = parsePendingReviewScheduleCardTotalChange(entry = entry, payloadJsonObject = payload)
            val existingChange = legacyChangesByCardId[entry.entityId]
            legacyChangesByCardId[entry.entityId] = PendingReviewScheduleCardTotalChange(
                hasLocalCreate = existingChange?.hasLocalCreate == true || parsedChange.hasLocalCreate,
                finalIsDeleted = parsedChange.finalIsDeleted
            )
        }
    }

    return explicitCardTotalDelta + legacyChangesByCardId.values.sumOf { change ->
        when {
            change.hasLocalCreate && change.finalIsDeleted -> 0
            change.hasLocalCreate -> 1
            change.finalIsDeleted -> -1
            else -> 0
        }
    }
}

private data class PendingReviewScheduleCardTotalChange(
    val hasLocalCreate: Boolean,
    val finalIsDeleted: Boolean
)

private fun parsePendingReviewScheduleCardPayload(entry: OutboxEntryEntity): JSONObject {
    val payloadJsonObject = try {
        JSONObject(entry.payloadJson)
    } catch (error: Exception) {
        throw IllegalArgumentException(
            "Invalid pending card upsert payload JSON for outbox entry '${entry.outboxEntryId}'.",
            error
        )
    }
    val payloadCardId = payloadJsonObject.optString("cardId", entry.entityId)
    if (payloadCardId != entry.entityId) {
        throw IllegalArgumentException(
            "Pending card upsert outbox entry '${entry.outboxEntryId}' entityId '${entry.entityId}' " +
                "does not match payload cardId '$payloadCardId'."
        )
    }

    return payloadJsonObject
}

private fun parsePendingReviewScheduleCardTotalChange(
    entry: OutboxEntryEntity,
    payloadJsonObject: JSONObject
): PendingReviewScheduleCardTotalChange {
    val createdAt = if (payloadJsonObject.has("createdAt") && payloadJsonObject.isNull("createdAt").not()) {
        try {
            payloadJsonObject.getString("createdAt")
        } catch (error: Exception) {
            throw IllegalArgumentException(
                "Invalid createdAt in pending card upsert payload for outbox entry '${entry.outboxEntryId}'.",
                error
            )
        }
    } else {
        null
    }

    return PendingReviewScheduleCardTotalChange(
        hasLocalCreate = createdAt == entry.clientUpdatedAtIso,
        finalIsDeleted = payloadJsonObject.has("deletedAt") && payloadJsonObject.isNull("deletedAt").not()
    )
}

internal data class ProgressReviewScheduleBucketStarts(
    val startOfTomorrowMillis: Long,
    val startOfDay8Millis: Long,
    val startOfDay31Millis: Long,
    val startOfDay91Millis: Long,
    val startOfDay361Millis: Long,
    val startOfDay721Millis: Long
)

internal fun createProgressReviewScheduleBucketStarts(
    today: LocalDate,
    zoneId: ZoneId
): ProgressReviewScheduleBucketStarts {
    return ProgressReviewScheduleBucketStarts(
        startOfTomorrowMillis = startOfLocalDateMillis(
            date = today.plusDays(1L),
            zoneId = zoneId
        ),
        startOfDay8Millis = startOfLocalDateMillis(
            date = today.plusDays(8L),
            zoneId = zoneId
        ),
        startOfDay31Millis = startOfLocalDateMillis(
            date = today.plusDays(31L),
            zoneId = zoneId
        ),
        startOfDay91Millis = startOfLocalDateMillis(
            date = today.plusDays(91L),
            zoneId = zoneId
        ),
        startOfDay361Millis = startOfLocalDateMillis(
            date = today.plusDays(361L),
            zoneId = zoneId
        ),
        startOfDay721Millis = startOfLocalDateMillis(
            date = today.plusDays(721L),
            zoneId = zoneId
        )
    )
}

private fun startOfLocalDateMillis(
    date: LocalDate,
    zoneId: ZoneId
): Long {
    return date.atStartOfDay(zoneId).toInstant().toEpochMilli()
}

internal fun bucketReviewDueAtMillis(
    dueAtMillis: Long?,
    bucketStarts: ProgressReviewScheduleBucketStarts
): ProgressReviewScheduleBucketKey {
    if (dueAtMillis == null) {
        return ProgressReviewScheduleBucketKey.NEW
    }

    return when {
        dueAtMillis < bucketStarts.startOfTomorrowMillis -> ProgressReviewScheduleBucketKey.TODAY
        dueAtMillis < bucketStarts.startOfDay8Millis -> ProgressReviewScheduleBucketKey.DAYS_1_TO_7
        dueAtMillis < bucketStarts.startOfDay31Millis -> ProgressReviewScheduleBucketKey.DAYS_8_TO_30
        dueAtMillis < bucketStarts.startOfDay91Millis -> ProgressReviewScheduleBucketKey.DAYS_31_TO_90
        dueAtMillis < bucketStarts.startOfDay361Millis -> ProgressReviewScheduleBucketKey.DAYS_91_TO_360
        dueAtMillis < bucketStarts.startOfDay721Millis -> ProgressReviewScheduleBucketKey.YEARS_1_TO_2
        else -> ProgressReviewScheduleBucketKey.LATER
    }
}
