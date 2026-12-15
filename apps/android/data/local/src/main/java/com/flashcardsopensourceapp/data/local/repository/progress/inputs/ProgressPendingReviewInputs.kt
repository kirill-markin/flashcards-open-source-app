package com.flashcardsopensourceapp.data.local.repository.progress.inputs

import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticeIdentity
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.logProgressRepositoryWarning
import java.time.DateTimeException
import java.time.Instant
import java.time.ZoneId
import org.json.JSONObject

internal data class PracticeProgressVersion(
    val workspaceId: String,
    val practiceRevision: Long,
    val lastPracticeSequenceId: Long,
    val hasHydratedPracticeHistory: Boolean,
    val lastLocalRowId: Long
)

internal data class ProgressPracticeInputs(
    val identity: ProgressPracticeIdentity?,
    val versions: List<PracticeProgressVersion>,
    val firstSequencesByDate: Map<String, Map<String, Long?>>
) {
    val activeDates: Set<String> = firstSequencesByDate.values.flatMapTo(mutableSetOf()) { it.keys }

    fun coveredDates(watermarks: Map<String, Long>?): Set<String> = buildSet {
        for ((workspace, dates) in firstSequencesByDate) {
            val watermark = watermarks?.get(workspace) ?: continue
            for ((date, sequence) in dates) {
                if (sequence != null && sequence <= watermark) add(date)
            }
        }
    }
}

internal data class ProgressPendingReviewLocalDate(
    val workspaceId: String,
    val localDate: String,
    val rating: ReviewRating
)

internal data class ProgressPendingReviewFingerprintEntry(
    val workspaceId: String,
    val outboxEntryId: String
)

internal fun createProgressPendingReviewFingerprintEntries(
    pendingReviewOutboxEntries: List<OutboxEntryEntity>,
    workspaceIds: List<String>
): List<ProgressPendingReviewFingerprintEntry> {
    val workspaceIdSet = workspaceIds.toSet()
    return pendingReviewOutboxEntries.filter { entry ->
        entry.entityType == "review_event" && entry.operationType == "append" && entry.workspaceId in workspaceIdSet
    }.map { entry ->
        ProgressPendingReviewFingerprintEntry(
            workspaceId = entry.workspaceId,
            outboxEntryId = entry.outboxEntryId
        )
    }
}

internal fun createProgressPendingReviewLocalDates(
    pendingReviewOutboxEntries: List<OutboxEntryEntity>,
    workspaceIds: List<String>,
    timeZone: String
): List<ProgressPendingReviewLocalDate> {
    val workspaceIdSet = workspaceIds.toSet()
    return buildList {
        pendingReviewOutboxEntries.forEach { entry ->
            if (entry.entityType != "review_event" || entry.operationType != "append" || entry.workspaceId !in workspaceIdSet) {
                return@forEach
            }

            val pendingReviewInput = try {
                entry.toPendingReviewInput(fallbackTimeZone = timeZone)
            } catch (error: IllegalArgumentException) {
                logProgressRepositoryWarning(
                    event = "progress_pending_overlay_entry_skipped",
                    fields = listOf(
                        "outboxEntryId" to entry.outboxEntryId,
                        "workspaceId" to entry.workspaceId,
                        "timeZone" to timeZone
                    ),
                    error = error
                )
                return@forEach
            }
            add(
                ProgressPendingReviewLocalDate(
                    workspaceId = entry.workspaceId,
                    localDate = pendingReviewInput.localDate,
                    rating = pendingReviewInput.rating
                )
            )
        }
    }
}

// Same local date a pending review-event outbox entry for this review log resolves to.
internal fun createProgressPendingReviewLocalDate(
    reviewLog: ReviewLogEntity,
    fallbackTimeZone: String
): ProgressPendingReviewLocalDate {
    return ProgressPendingReviewLocalDate(
        workspaceId = reviewLog.workspaceId,
        localDate = Instant.ofEpochMilli(reviewLog.reviewedAtMillis)
            .atZone(ZoneId.of(reviewLog.reviewedTimeZone ?: fallbackTimeZone))
            .toLocalDate()
            .toString(),
        rating = reviewLog.rating
    )
}

internal fun hasPendingProgressReviewScheduleCardChanges(
    pendingCardUpsertOutboxEntries: List<OutboxEntryEntity>,
    workspaceIds: List<String>
): Boolean {
    val workspaceIdSet = workspaceIds.toSet()
    return pendingCardUpsertOutboxEntries.any { entry ->
        workspaceIdSet.contains(entry.workspaceId) &&
            entry.entityType == "card" &&
            entry.operationType == "upsert" &&
            entry.affectsReviewSchedule
    }
}

private data class ProgressPendingReviewInput(
    val localDate: String,
    val rating: ReviewRating
)

private fun OutboxEntryEntity.toPendingReviewInput(
    fallbackTimeZone: String
): ProgressPendingReviewInput {
    val payloadJsonObject = try {
        JSONObject(payloadJson)
    } catch (error: Exception) {
        throw IllegalArgumentException(
            "Invalid pending review-event payload JSON for outbox entry '$outboxEntryId': $payloadJson",
            error
        )
    }
    val reviewedAtClient = try {
        payloadJsonObject.getString("reviewedAtClient")
    } catch (error: Exception) {
        throw IllegalArgumentException(
            "Missing reviewedAtClient in pending review-event payload for outbox entry '$outboxEntryId': $payloadJson",
            error
        )
    }
    val ratingOrdinal = try {
        payloadJsonObject.getInt("rating")
    } catch (error: Exception) {
        throw IllegalArgumentException(
            "Missing rating in pending review-event payload for outbox entry '$outboxEntryId': $payloadJson",
            error
        )
    }
    val rating = ReviewRating.entries.getOrNull(ratingOrdinal)
        ?: throw IllegalArgumentException(
            "Invalid rating '$ratingOrdinal' in pending review-event payload for outbox entry '$outboxEntryId'."
        )
    val reviewedTimeZone = payloadJsonObject.getOptionalReviewEventPayloadString(
        key = "reviewedTimeZone",
        outboxEntryId = outboxEntryId,
        payloadJson = payloadJson
    )
    val reviewedAtInstant = try {
        Instant.parse(reviewedAtClient)
    } catch (error: Exception) {
        throw IllegalArgumentException(
            "Invalid reviewedAtClient '$reviewedAtClient' in pending review-event payload for outbox entry '$outboxEntryId'.",
            error
        )
    }
    return ProgressPendingReviewInput(
        localDate = reviewedAtInstant.atZone(
            resolvePendingReviewZoneId(
                reviewedTimeZone = reviewedTimeZone,
                fallbackTimeZone = fallbackTimeZone,
                outboxEntryId = outboxEntryId
            )
        ).toLocalDate().toString(),
        rating = rating
    )
}

private fun JSONObject.getOptionalReviewEventPayloadString(
    key: String,
    outboxEntryId: String,
    payloadJson: String
): String? {
    if (has(key).not() || isNull(key)) {
        return null
    }
    val value = get(key)
    return value as? String ?: throw IllegalArgumentException(
        "Invalid $key in pending review-event payload for outbox entry '$outboxEntryId': expected string or null. Payload: $payloadJson"
    )
}

private fun resolvePendingReviewZoneId(
    reviewedTimeZone: String?,
    fallbackTimeZone: String,
    outboxEntryId: String
): ZoneId {
    val timeZone = reviewedTimeZone ?: fallbackTimeZone
    try {
        return ZoneId.of(timeZone)
    } catch (error: DateTimeException) {
        val fieldName = if (reviewedTimeZone == null) "fallback timeZone" else "reviewedTimeZone"
        throw IllegalArgumentException(
            "Invalid $fieldName '$timeZone' in pending review-event payload for outbox entry '$outboxEntryId'.",
            error
        )
    }
}
