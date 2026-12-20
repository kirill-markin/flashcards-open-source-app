package com.flashcardsopensourceapp.data.local.repository.progress.inputs

import com.flashcardsopensourceapp.data.local.cloud.wire.buildReviewEventOutboxPayloadJson
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.database.progress.CancelledAnswer
import com.flashcardsopensourceapp.data.local.database.progress.PersonalReview
import com.flashcardsopensourceapp.data.local.database.progress.PersonalReviewDay
import com.flashcardsopensourceapp.data.local.database.review.PracticeProgressAnswer
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticeIdentity
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.repository.progress.cache.reviewLocalDate
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.logProgressRepositoryWarning
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.ProgressCancellationCache
import com.flashcardsopensourceapp.data.local.repository.review.matchesReviewIdentity
import java.time.DateTimeException
import java.time.Instant
import java.time.ZoneId
import org.json.JSONObject

internal data class PracticeProgressVersion(
    val workspaceId: String,
    val practiceRevision: Long,
    val lastPracticeSequenceId: Long,
    val hasHydratedPracticeHistory: Boolean,
    val lastLocalRowId: Long,
    val cancellationCursor: Long,
    val reconciliationError: String?
)

internal data class ProgressStudyWorkspace(
    val cancellationsById: Map<String, CancelledAnswer>,
    val reviewDays: Map<String, PersonalReviewDay>,
    val pendingReviews: Map<String, PersonalReview>,
    val pendingPractice: Map<String, PracticeProgressAnswer>,
    val pendingReviewGradeCount: Long
) {
    val cancelled: Collection<CancelledAnswer> get() = cancellationsById.values
    val hasPendingReviewGrade: Boolean get() = pendingReviewGradeCount > 0L
    val unsequencedReviews: Collection<PersonalReview> get() = pendingReviews.values

    fun practiceDatesAfter(mark: Long): Set<String> = pendingPractice.values.mapNotNullTo(mutableSetOf()) { answer ->
        answer.localDate.takeIf { answer.afterSequence != null && answer.afterSequence >= mark }
    }
}

internal data class ProgressPracticeInputs(
    val identity: ProgressPracticeIdentity?,
    val versions: List<PracticeProgressVersion>,
    val firstSequencesByDate: Map<String, Map<String, Long?>>,
    val study: Map<String, ProgressStudyWorkspace>,
    val cancellationCache: ProgressCancellationCache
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

// A legacy append has no owner marker. Require the exact local submission and installation
// while both the pending write and its original log are still present.
internal suspend fun AppDatabase.rememberPendingReviews(owner: String, workspace: String, settings: CloudSettings) {
    if (appLocalSettingsDao().loadSettings()?.matchesReviewIdentity(settings) != true) return
    val entries = outboxDao().loadPendingReviewEventOutboxEntries(workspace)
        .filter { it.installationId == settings.installationId }
    if (entries.isEmpty()) return
    val logs = entries.map { it.entityId }.chunked(500).flatMap { ids ->
        val attributed = progressLocalCacheDao().attributedReviews(workspace, ids).toSet()
        reviewLogDao().loadReviewLogs(ids.filterNot(attributed::contains))
    }
        .associateBy { it.reviewLogId }
    for (row in entries) {
        val log = logs[row.entityId] ?: continue
        val zone = log.reviewedTimeZone ?: continue
        if (log.workspaceId != workspace || log.replicaId != settings.installationId ||
            log.reviewedAtServerIso != row.clientUpdatedAtIso || log.reviewLogId == log.clientEventId
        ) continue
        val payload = JSONObject(row.payloadJson)
        val expected = buildReviewEventOutboxPayloadJson(log)
        if (row.clientUpdatedAtIso != expected.getString("reviewedAtClient") ||
            !expected.keys().asSequence().all { payload.opt(it) == expected.opt(it) }
        ) continue
        studyDao().ensureScope(owner, workspace)
        progressLocalCacheDao().rememberReview(PersonalReview(
            owner, workspace, log.reviewLogId, log.reviewedAtMillis,
            reviewLocalDate(log.reviewLogId, log.reviewedAtMillis, zone), log.rating,
            afterSequence = 0L, throughSequence = null, dispatched = true
        ))
    }
}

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
