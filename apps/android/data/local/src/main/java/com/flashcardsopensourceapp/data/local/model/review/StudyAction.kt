package com.flashcardsopensourceapp.data.local.model.review

import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.model.cloud.formatIsoTimestamp
import com.flashcardsopensourceapp.data.local.model.cloud.parseIsoTimestamp
import com.flashcardsopensourceapp.data.local.model.scheduling.FsrsCardState
import java.math.RoundingMode
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

internal val studyJson = Json {
    classDiscriminator = "kind"
    ignoreUnknownKeys = true
}
internal const val maxStudySequence = 9007199254740991L
private val guid = Regex("[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}")
private val uuid = Regex("[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}")

internal fun studyMillis(value: String): Long = parseIsoTimestamp(value).also {
    require(value.length == 24 && !value.startsWith("0000") && formatIsoTimestamp(it) == value) {
        "Expected UTC milliseconds for study time '$value'."
    }
}

private fun validText(text: String): Boolean = text.isNotBlank() && '\u0000' !in text

@Serializable
sealed interface StudyFilter {
    @Serializable @SerialName("allCards")
    data object AllCards : StudyFilter

    @Serializable @SerialName("tags")
    data class Tags(val tags: List<String>) : StudyFilter {
        init { require(tags.all(::validText)) { "Invalid study tags." } }
    }

    @Serializable @SerialName("deck")
    data class Deck(val deckId: String) : StudyFilter {
        init { require(guid.matches(deckId)) { "Invalid study deck ID '$deckId'." } }
    }

    @Serializable @SerialName("catalogImport")
    data class CatalogImport(val importId: String, val title: String) : StudyFilter {
        init { require(validText(importId) && validText(title)) { "Invalid study catalog filter." } }
    }
}

fun ReviewFilter.studyFilter(): StudyFilter = when (this) {
    ReviewFilter.AllCards -> StudyFilter.AllCards
    is ReviewFilter.CatalogImport -> StudyFilter.CatalogImport(importId, title)
    is ReviewFilter.Deck -> StudyFilter.Deck(deckId)
    is ReviewFilter.Tags -> StudyFilter.Tags(tags)
}

fun StudyFilter.reviewFilter(): ReviewFilter = when (this) {
    StudyFilter.AllCards -> ReviewFilter.AllCards
    is StudyFilter.CatalogImport -> ReviewFilter.CatalogImport(importId, title)
    is StudyFilter.Deck -> ReviewFilter.Deck(deckId)
    is StudyFilter.Tags -> ReviewFilter.Tags(normalizeReviewTagNames(tags), preserveSelection = true)
}

@Serializable
data class StudySchedule(
    val dueAt: String?,
    val reps: Int,
    val lapses: Int,
    val fsrsCardState: String,
    val fsrsStepIndex: Int?,
    val fsrsStability: Double?,
    val fsrsDifficulty: Double?,
    val fsrsLastReviewedAt: String?,
    val fsrsScheduledDays: Int?
) {
    init {
        dueAt?.let(::studyMillis)
        fsrsLastReviewedAt?.let(::studyMillis)
        require(reps >= 0 && lapses >= 0 && when (fsrsCardState) {
            "new" -> dueAt == null && fsrsStepIndex == null && fsrsStability == null && fsrsDifficulty == null &&
                fsrsLastReviewedAt == null && fsrsScheduledDays == null
            "learning", "review", "relearning" -> fsrsLastReviewedAt != null && fsrsStability != null &&
                fsrsStability.isFinite() && fsrsStability > 0 && fsrsDifficulty != null && fsrsDifficulty in 1.0..10.0 &&
                fsrsScheduledDays != null && fsrsScheduledDays >= 0 &&
                if (fsrsCardState == "review") fsrsStepIndex == null else fsrsStepIndex != null && fsrsStepIndex >= 0
            else -> false
        }) { "Invalid study schedule $this." }
    }

    internal fun matches(other: StudySchedule): Boolean =
        fsrsCardState == other.fsrsCardState &&
            copy(fsrsDifficulty = other.fsrsDifficulty, fsrsStability = other.fsrsStability) == other &&
            fsrsDifficulty.rounded() == other.fsrsDifficulty.rounded() && fsrsStability.rounded() == other.fsrsStability.rounded()

    private fun Double?.rounded() = this?.toBigDecimal()?.setScale(8, RoundingMode.HALF_UP)
}

internal fun CardEntity.studySchedule(): StudySchedule = StudySchedule(
    dueAtMillis?.let(::formatIsoTimestamp), reps, lapses, fsrsCardState.name.lowercase(), fsrsStepIndex,
    fsrsStability, fsrsDifficulty, fsrsLastReviewedAtMillis?.let(::formatIsoTimestamp), fsrsScheduledDays
)

internal fun CardEntity.withSchedule(value: StudySchedule): CardEntity = copy(
    dueAtMillis = value.dueAt?.let(::studyMillis), reps = value.reps, lapses = value.lapses,
    fsrsCardState = FsrsCardState.valueOf(value.fsrsCardState.uppercase()), fsrsStepIndex = value.fsrsStepIndex,
    fsrsStability = value.fsrsStability, fsrsDifficulty = value.fsrsDifficulty,
    fsrsLastReviewedAtMillis = value.fsrsLastReviewedAt?.let(::studyMillis), fsrsScheduledDays = value.fsrsScheduledDays
)

@Serializable
sealed interface StudyAction {
    val version: Int
    val cardId: String
    val filter: StudyFilter

    @Serializable @SerialName("review_rating")
    data class ReviewRating(
        override val version: Int, override val cardId: String, override val filter: StudyFilter,
        val maintenanceRevision: Long, val rating: Int, val timeZone: String,
        val beforeSchedule: StudySchedule, val afterSchedule: StudySchedule
    ) : StudyAction

    @Serializable @SerialName("review_later")
    data class ReviewLater(
        override val version: Int, override val cardId: String, override val filter: StudyFilter,
        val maintenanceRevision: Long, val fsrsLastReviewedAt: String?, val deferredUntil: String
    ) : StudyAction

    @Serializable @SerialName("practice_rating")
    data class PracticeRating(
        override val version: Int, override val cardId: String, override val filter: StudyFilter,
        val sessionId: String, val delaySeconds: Int, val rating: Int, val timeZone: String, val shownEarly: Boolean
    ) : StudyAction

    @Serializable @SerialName("practice_later")
    data class PracticeLater(
        override val version: Int, override val cardId: String, override val filter: StudyFilter,
        val sessionId: String, val delaySeconds: Int
    ) : StudyAction
}

internal val StudyAction.kind: String get() = when (this) {
    is StudyAction.ReviewRating -> "review_rating"
    is StudyAction.ReviewLater -> "review_later"
    is StudyAction.PracticeRating -> "practice_rating"
    is StudyAction.PracticeLater -> "practice_later"
}

// The server may know IANA regions newer than this device's time-zone database.
private val regionId = Regex("[A-Za-z][A-Za-z0-9._+-]*(/[A-Za-z0-9_+-][A-Za-z0-9._+-]*)*")

private fun validRating(rating: Int, zone: String): Boolean =
    rating in 0..3 && zone.length > 1 && regionId.matches(zone)

@Serializable
data class StudyEntry(
    val position: Int,
    val actionId: String,
    val occurredAt: String,
    val payload: StudyAction,
    val previousDeferredUntil: String?
) {
    val occurredAtMillis: Long get() = studyMillis(occurredAt)

    init {
        val time = studyMillis(occurredAt)
        previousDeferredUntil?.let(::studyMillis)
        if (payload is StudyAction.ReviewLater) payload.fsrsLastReviewedAt?.let(::studyMillis)
        require(position in 1..20 && uuid.matches(actionId) && payload.version == 1 && guid.matches(payload.cardId) &&
            when (payload) {
                is StudyAction.ReviewRating -> payload.maintenanceRevision in 0..maxStudySequence &&
                    validRating(payload.rating, payload.timeZone) && payload.afterSchedule.dueAt != null &&
                    payload.afterSchedule.fsrsLastReviewedAt == occurredAt
                is StudyAction.ReviewLater -> payload.maintenanceRevision in 0..maxStudySequence &&
                    studyMillis(payload.deferredUntil) > time
                is StudyAction.PracticeRating -> previousDeferredUntil == null && payload.delaySeconds > 0 &&
                    uuid.matches(payload.sessionId) && validRating(payload.rating, payload.timeZone)
                is StudyAction.PracticeLater -> previousDeferredUntil == null && payload.delaySeconds > 0 &&
                    uuid.matches(payload.sessionId)
            }
        ) { "Invalid study entry '$actionId' at position $position for card '${payload.cardId}'." }
    }
}

class StudyUndoConflictException internal constructor(message: String) : IllegalStateException(message)
class StudyFilterUnavailableException internal constructor(message: String) : IllegalStateException(message)
class StudyReconciliationPendingException internal constructor(message: String) : IllegalStateException(message)

@Serializable
enum class StudyRejectionReason { UNDO_CONFLICT, CLOCK_AHEAD, OTHER }

@Serializable
@ConsistentCopyVisibility
data class StudyRejectionFeedback private constructor(
    internal val operationId: String?,
    // Older rows stored only this flag. A false value cannot identify individual causes.
    private val onlyUndoConflicts: Boolean,
    val reasons: Set<StudyRejectionReason> = setOf(
        if (onlyUndoConflicts) StudyRejectionReason.UNDO_CONFLICT else StudyRejectionReason.OTHER
    )
) {
    internal constructor(operationId: String?, reasons: Set<StudyRejectionReason>) : this(
        operationId, reasons == setOf(StudyRejectionReason.UNDO_CONFLICT), reasons
    )
}

class StudySettlement internal constructor(
    internal val owner: String,
    internal val workspace: String,
    val accepted: List<String>,
    val rejected: Map<String, String>
)

class StudyRestore internal constructor(
    val entry: StudyEntry,
    val card: ReviewCard,
    internal val ownerKey: String,
    internal val replicaId: String,
    val undoOperationId: String,
    val answerOptions: List<ReviewAnswerOption>,
    val deckName: String,
    val inSelection: Boolean,
    internal val schedule: StudySchedule,
    internal val observedRevision: Long,
    internal val expectedRevision: Long
)

@Serializable
internal data class StudyCancellation(val sequenceId: Long, val actionId: String, val kind: String)

@Serializable
internal data class StudyPage(
    val version: Int,
    val stack: List<StudyEntry>,
    val cancellations: List<StudyCancellation>,
    val nextCancellationSequenceId: Long,
    val cancellationsHaveMore: Boolean
) {
    fun validate(after: Long, limit: Int) {
        val ids = mutableSetOf<String>()
        require(version == 1 && stack.size <= 20 && cancellations.size <= minOf(500, limit) &&
            (cancellations.isNotEmpty() || !cancellationsHaveMore)
        ) { "Invalid study page after $after, version $version." }
        var position = 0
        for (entry in stack) {
            require(entry.position > position && ids.add(entry.actionId)) { "Invalid study position for ${entry.actionId}." }
            position = entry.position
        }
        var sequence = after
        for (item in cancellations) {
            require(item.sequenceId > sequence && item.sequenceId <= maxStudySequence &&
                uuid.matches(item.actionId) && ids.add(item.actionId) &&
                item.kind in setOf("review_rating", "review_later", "practice_rating", "practice_later")
            ) { "Invalid cancellation $item after $sequence." }
            sequence = item.sequenceId
        }
        require(sequence == nextCancellationSequenceId) { "Expected study cursor $sequence, got $nextCancellationSequenceId." }
    }
}
