package com.flashcardsopensourceapp.data.local.cloud.sync

import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.review.StudyCancellationRow
import com.flashcardsopensourceapp.data.local.database.review.StudyInvalidationTarget
import com.flashcardsopensourceapp.data.local.database.review.StudyState
import com.flashcardsopensourceapp.data.local.database.review.StudyScheduleReceipt
import com.flashcardsopensourceapp.data.local.model.review.StudyAction
import com.flashcardsopensourceapp.data.local.model.review.StudyEntry
import com.flashcardsopensourceapp.data.local.model.review.StudyPage
import com.flashcardsopensourceapp.data.local.model.review.StudyRejectionFeedback
import com.flashcardsopensourceapp.data.local.model.review.StudyRejectionReason
import com.flashcardsopensourceapp.data.local.model.review.StudySettlement
import com.flashcardsopensourceapp.data.local.model.review.kind
import com.flashcardsopensourceapp.data.local.model.review.studyJson
import com.flashcardsopensourceapp.data.local.model.review.studySchedule
import com.flashcardsopensourceapp.data.local.model.review.withSchedule
import com.flashcardsopensourceapp.data.local.database.progress.PersonalReview
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.repository.progress.cache.changeReviewVisibility
import com.flashcardsopensourceapp.data.local.repository.progress.cache.reviewLocalDate
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import org.json.JSONObject

// Reconciliation and UI delivery finish independently, in either order, on the same scoped Room row.
@Serializable
internal data class StudyRejection(val reason: String?, val feedback: StudyRejectionFeedback?) {
    fun encode(): String? = if (reason == null && feedback == null) null else studyJson.encodeToString(this)
}

internal fun String?.studyRejection(): StudyRejection = when {
    this == null -> StudyRejection(null, null)
    // Plain-text rows predate typed feedback and cannot reliably distinguish mixed rejections.
    startsWith("Study operation '") -> StudyRejection(this, StudyRejectionFeedback(null, setOf(StudyRejectionReason.OTHER)))
    else -> studyJson.decodeFromString(this)
}

internal suspend fun AppDatabase.applyStudyPage(
    owner: String, workspace: String, after: Long, page: StudyPage, deviceAheadMillis: Long?, now: Long
) {
    val dao = studyDao()
    val state = dao.state(owner, workspace)
    check((state?.requestedCursor ?: 0L) == after) {
        "Study cursor changed in '$workspace' during pull after $after."
    }
    dao.ensureScope(owner, workspace)
    val cursor = syncStateDao().loadSyncState(workspace)?.lastReviewSequenceId
    for (entry in page.stack) {
        val rating = entry.payload as? StudyAction.ReviewRating ?: continue
        val id = entry.actionId
        val upper = cursor?.takeIf { it > 0 && reviewLogDao().loadReviewLog(id)?.workspaceId == workspace }
        progressLocalCacheDao().rememberReview(PersonalReview(
            owner, workspace, id, entry.occurredAtMillis, reviewLocalDate(id, entry.occurredAtMillis, rating.timeZone),
            ReviewRating.entries[rating.rating], 0L, upper, dispatched = true
        ))
    }
    if (page.cancellations.isNotEmpty()) {
        // The feed identifies the target, but only a push receipt proves which Undo won.
        val receipts = dao.confirmedUndos(owner, workspace, page.cancellations.map { it.actionId })
            .associateBy(StudyCancellationRow::actionId)
        val reviews = page.cancellations.filter { it.kind == "review_rating" }.map { it.actionId }
        changeReviewVisibility(workspace, reviews) {
            dao.cancel(page.cancellations.map {
                StudyCancellationRow(
                    owner, workspace, it.actionId, it.kind, null, receipts[it.actionId]?.confirmedUndoId,
                    it.sequenceId, after, dispatched = true
                )
            })
        }
        if (reviews.isNotEmpty()) dao.invalidateSchedule()
        if (page.cancellations.any { it.kind == "practice_rating" }) dao.invalidatePractice(owner, workspace)
    }
    // Every returned entry was live at the same instant. Infer skew only from that snapshot,
    // before receipts can add offline actions that were already expired on acceptance.
    val offset = state?.deviceAheadMillis
    val firstExpiry = page.stack.minOfOrNull { it.occurredAtMillis + studyLifetimeMillis }
    val clockOffset = deviceAheadMillis ?: if (firstExpiry != null && firstExpiry + (offset ?: 0L) <= now) {
        now - firstExpiry + 1_000L
    } else offset
    dao.saveState(StudyState(
        owner, workspace, studyJson.encodeToString(page.stack), page.nextCancellationSequenceId,
        state?.refreshCardsJson, state?.reconciliationError, clockOffset, now, replayCancellations = false
    ))
}

private fun List<StudyEntry>.accept(entry: StudyEntry): List<StudyEntry> {
    if (any { it.actionId == entry.actionId }) return this
    return listOf(entry) + filter { it.position < 20 }.map { it.copy(position = it.position + 1) }
}

// Study v1 sends prose instead of a reason code. Only classify known refusals of this exact Undo.
private fun OutboxEntryEntity.isUndoConflict(cardId: String, reason: String): Boolean {
    if (entityType != "study_undo") return false
    return reason == "Target $entityId is already cancelled" ||
        reason == "Target $entityId is not the latest eligible action" ||
        reason == "Target $entityId is expired" ||
        reason == "Target $entityId is unavailable for this user and workspace" ||
        reason.startsWith("Target $entityId is invalidated by ") ||
        reason == "Card $cardId is missing, suspended or deleted" ||
        reason == "Card $cardId has a different Review hold" ||
        reason == "Card $cardId is missing the Review hold" ||
        reason == "Card $cardId is missing the previous Review hold" ||
        reason.startsWith("Card $cardId afterSchedule mismatch: ")
}

internal suspend fun AppDatabase.settleStudy(
    owner: String, workspace: String, installation: String, acceptedIds: List<String>, failures: Map<String, String>,
    refresh: Boolean, invalidations: List<StudyInvalidationTarget>
): StudySettlement {
    val dao = studyDao()
    val receipts = dao.accepted(owner, workspace, installation, acceptedIds)
    check(receipts.size == acceptedIds.size) { "Study outbox changed in '$workspace' before acknowledgement of $acceptedIds." }
    val state = dao.state(owner, workspace)
    var stack = state.entries()
    val refreshCards = state?.refreshCardsJson?.let { studyJson.decodeFromString<Set<String>>(it) }.orEmpty().toMutableSet()
    val rejected = failures.toMutableMap()
    val reasons = mutableSetOf<StudyRejectionReason>()
    if (failures.isNotEmpty()) {
        dao.markBeforeRejection(owner, workspace)
        val affected = dao.writes(owner, workspace).filter { row ->
            if (row.installationId != installation) return@filter false
            val dependency = JSONObject(row.payloadJson).optString("dependsOnOperationId")
            if (dependency in rejected) {
                rejected.putIfAbsent(row.outboxEntryId, "Depends on rejected operation '$dependency'.")
            }
            row.outboxEntryId in rejected
        }
        check(affected.size == rejected.size && acceptedIds.none { it in rejected }) {
            "Inconsistent study receipts in '$workspace' for ${rejected.keys}."
        }
        for (row in affected.asReversed()) {
            val cardId = row.studyEntry().payload.cardId
            val error = rejected.getValue(row.outboxEntryId)
            reasons += when {
                error == "Study tap exceeds server time by more than five minutes" -> StudyRejectionReason.CLOCK_AHEAD
                row.entityId !in rejected && row.isUndoConflict(cardId, error) -> StudyRejectionReason.UNDO_CONFLICT
                else -> StudyRejectionReason.OTHER
            }
            refreshCards.add(cardId)
            rollbackStudy(owner, row)
        }
        rejected.keys.chunked(500).forEach { outboxDao().deleteOutboxEntries(it) }
        dao.invalidatePractice(owner, workspace)
        dao.invalidateSchedule()
    }
    for (receipt in receipts) {
        val target = receipt.studyEntry()
        // Only a grade or its Undo advances the schedule. Practice and Later carry that basis forward.
        if (target.payload is StudyAction.ReviewRating) {
            dao.saveScheduleReceipt(StudyScheduleReceipt(
                owner, workspace, installation, target.payload.cardId, receipt.outboxEntryId,
                JSONObject(receipt.payloadJson).getLong(expectedRevisionKey)
            ))
        }
        if (refresh) refreshCards.add(target.payload.cardId)
        if (receipt.entityType == "study_undo") {
            check(dao.confirmUndo(owner, workspace, target.actionId, receipt.outboxEntryId) == 1) {
                "Missing cancellation for '${target.actionId}' in '$workspace'."
            }
            stack = stack.filterNot { it.actionId == target.actionId }
        } else {
            stack = stack.accept(target)
        }
    }
    if (invalidations.isNotEmpty()) {
        // Preserve gaps until a fresh stack replaces them. A later Practice action in this batch
        // still has its outbox position here, even if its device clock moved backwards.
        val ids = invalidations.map { it.operationId } + stack.map { it.actionId }
        val order = dao.writeOrder(ids).associate { it.operationId to it.enqueueOrder }
        val cutoff = invalidations.groupBy { it.cardId }.mapValues { (_, rows) ->
            rows.maxOf { order.getValue(it.operationId) }
        }
        stack = stack.filterNot { entry ->
            val lastInactive = cutoff[entry.payload.cardId] ?: return@filterNot false
            (order[entry.actionId] ?: 0L) < lastInactive
        }
    }
    if (acceptedIds.isNotEmpty()) outboxDao().deleteOutboxEntries(acceptedIds)
    val settlement = StudySettlement(owner, workspace, acceptedIds, rejected)
    if (state == null && acceptedIds.isEmpty() && rejected.isEmpty()) return settlement
    val rejection = if (rejected.isEmpty()) state?.reconciliationError else {
        val previous = state?.reconciliationError.studyRejection()
        val reason = rejected.entries.joinToString(" ") { (id, error) -> "Study operation '$id' rejected. $error" }
        StudyRejection(
            listOfNotNull(previous.reason, reason).joinToString(" "),
            StudyRejectionFeedback(rejected.keys.first(), previous.feedback?.reasons.orEmpty() + reasons)
        ).encode()
    }
    dao.saveState(StudyState(
        owner, workspace, studyJson.encodeToString(stack), state?.cancellationCursor ?: 0L,
        refreshCards.takeIf { it.isNotEmpty() }?.let { studyJson.encodeToString(it) },
        rejection,
        state?.deviceAheadMillis, state?.stackReceivedAtMillis, state?.replayCancellations == true
    ))
    return settlement
}

internal suspend fun AppDatabase.retireReviewOwner(owner: String, successor: String, workspace: String) {
    val dao = studyDao()
    val pending = dao.writes(owner, workspace)
    if (pending.isNotEmpty()) {
        val confirmed = dao.state(owner, workspace).entries().mapTo(mutableSetOf()) { it.actionId }
        for (row in pending.asReversed()) {
            if (dao.confirmedReviewCancelled(workspace, row.entityId)) continue
            if (row.entityType == "study_action" && row.entityId in confirmed) continue
            rollbackStudy(owner, row)
        }
        dao.invalidateSchedule()
    }
    if (dao.confirmedReviewCancellation(workspace) != null) {
        dao.ensureScope(successor, workspace)
        dao.copySharedCancellations(owner, successor, workspace)
    }
    outboxDao().deletePersonalOutbox(workspace, reviewScopeMarker(owner))
    syncStateDao().deleteReviewModeScope(owner, workspace)
}

private suspend fun AppDatabase.rollbackStudy(owner: String, row: OutboxEntryEntity) {
    val target = row.studyEntry()
    val workspace = row.workspaceId
    val undo = row.entityType == "study_undo"
    val action = target.payload
    if (undo) {
        val reviews = if (action is StudyAction.ReviewRating) listOf(target.actionId) else emptyList()
        changeReviewVisibility(workspace, reviews) { studyDao().revoke(owner, workspace, row.outboxEntryId) }
    }
    if (!undo && action is StudyAction.PracticeRating) {
        val attempt = reviewModeDao().loadPracticeAnswer(owner, workspace, target.actionId)
        if (attempt != null && attempt.practiceSequenceId == null) {
            outboxDao().removePracticeAnswerForRemap(owner, workspace, target.actionId)
        }
    }
    if (!undo && action is StudyAction.ReviewRating) {
        val log = reviewLogDao().loadReviewLog(target.actionId)
        if (log != null && log.workspaceId == workspace && log.clientEventId == target.actionId &&
            log.reviewedAtServerIso == target.occurredAt && log.replicaId == row.installationId
        ) {
            progressLocalCacheDao().forgetReview(owner, workspace, target.actionId)
            changeReviewVisibility(workspace, listOf(target.actionId)) {
                reviewLogDao().deleteReviewLogs(listOf(target.actionId))
            }
        }
    }
    if (action !is StudyAction.ReviewRating && action !is StudyAction.ReviewLater) return
    val card = cardDao().loadCard(action.cardId)?.takeIf { it.workspaceId == workspace } ?: return
    val restored = if (action is StudyAction.ReviewRating) {
        val provisional = if (undo) action.beforeSchedule else action.afterSchedule
        if (!card.studySchedule().matches(provisional)) return
        card.withSchedule(if (undo) action.afterSchedule else action.beforeSchedule).also { cardDao().updateCard(it) }
    } else card
    val deadline = if (undo) (action as? StudyAction.ReviewLater)?.deferredUntil else target.previousDeferredUntil
    writeStudyHold(owner, restored, deadline, row.outboxEntryId, target.occurredAtMillis)
}
