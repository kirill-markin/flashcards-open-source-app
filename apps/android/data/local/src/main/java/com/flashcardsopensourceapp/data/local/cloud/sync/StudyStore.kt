package com.flashcardsopensourceapp.data.local.cloud.sync

import com.flashcardsopensourceapp.data.local.cloud.wire.buildWorkspaceSchedulerSettingsOutboxPayloadJson
import com.flashcardsopensourceapp.data.local.cloud.wire.putNullableString
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceSchedulerSettingsEntity
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewDeferralEntity
import com.flashcardsopensourceapp.data.local.database.review.PendingStudyRow
import com.flashcardsopensourceapp.data.local.database.review.StudyCancellationRow
import com.flashcardsopensourceapp.data.local.database.review.StudyState
import com.flashcardsopensourceapp.data.local.database.review.StudyScheduleReceipt
import com.flashcardsopensourceapp.data.local.database.review.matchesReviewMaintenanceBasis
import com.flashcardsopensourceapp.data.local.model.cards.decodeCardMetadataJson
import com.flashcardsopensourceapp.data.local.model.cloud.formatIsoTimestamp
import com.flashcardsopensourceapp.data.local.model.review.StudyAction
import com.flashcardsopensourceapp.data.local.model.review.StudyEntry
import com.flashcardsopensourceapp.data.local.model.review.StudyReconciliationPendingException
import com.flashcardsopensourceapp.data.local.model.review.StudyRestore
import com.flashcardsopensourceapp.data.local.model.review.StudySchedule
import com.flashcardsopensourceapp.data.local.model.review.kind
import com.flashcardsopensourceapp.data.local.model.review.studyJson
import com.flashcardsopensourceapp.data.local.model.review.studyMillis
import com.flashcardsopensourceapp.data.local.model.review.withSchedule
import com.flashcardsopensourceapp.data.local.model.sync.PersonalSyncEntityType
import com.flashcardsopensourceapp.data.local.model.sync.SyncAction
import com.flashcardsopensourceapp.data.local.repository.progress.cache.changeReviewVisibility
import kotlinx.serialization.encodeToString
import org.json.JSONObject

internal fun OutboxEntryEntity.studyEntry(): StudyEntry =
    studyJson.decodeFromString(JSONObject(payloadJson).getString("entry"))

internal fun StudyState?.entries(): List<StudyEntry> =
    if (this == null) emptyList() else studyJson.decodeFromString(stackJson)

private fun StudyState.refreshIncludes(cardId: String): Boolean =
    cardId in studyJson.decodeFromString<Set<String>>(requireNotNull(refreshCardsJson))

internal const val studyLifetimeMillis = 86_400_000L

internal data class StudyTop(val entry: StudyEntry?, val expiresAtMillis: Long)

internal suspend fun AppDatabase.studyTop(owner: String, workspace: String, now: Long): StudyTop? {
    val dao = studyDao()
    val state = dao.state(owner, workspace)
    val reconciling = state?.takeIf { it.reconciliationError?.studyRejection()?.reason != null }
    val pending = dao.latest(owner, workspace, reconciling = reconciling != null).map { it.studyEntry() }
    val confirmed = state.entries()
    val known = confirmed.mapTo(mutableSetOf()) { it.actionId }
    val extra = pending.filterNot { it.actionId in known }
    val candidates = if (reconciling != null) {
        extra
    } else {
        extra + confirmed.filter { it.position + extra.size <= 20 }
    }
    if (candidates.isEmpty()) return null
    val ids = candidates.map { it.actionId }
    val cancelled = dao.cancelled(owner, workspace, ids)
    for (entry in candidates) {
        // An in-flight pull can introduce older actions that were unknown when the card was suspended.
        if (entry.actionId in cancelled || dao.invalidated(workspace, entry.payload.cardId, entry.actionId)) continue
        val localDeadline = entry.occurredAtMillis + studyLifetimeMillis
        val deadline = if (entry.actionId in known) localDeadline + (state?.deviceAheadMillis ?: 0L) else localDeadline
        if (now >= deadline) continue
        if (reconciling?.refreshIncludes(entry.payload.cardId) == true) return null
        // The stack can arrive before the corresponding hot card. Only a proven invalidation permits skipping it.
        return StudyTop(entry.takeIf { dao.activeCard(workspace, it.payload.cardId) }, deadline)
    }
    return null
}

internal suspend fun AppDatabase.previousDeadline(owner: String, card: CardEntity, at: Long): String? {
    val hold = reviewModeDao().loadDeferral(owner, card.workspaceId, card.cardId) ?: return null
    return hold.deferredUntilMillis?.takeIf {
        it > at && hold.deletedAtMillis == null && hold.fsrsLastReviewedAtMillis == card.fsrsLastReviewedAtMillis &&
            matchesReviewMaintenanceBasis(hold.maintenanceRevision, decodeCardMetadataJson(card.metadataJson).maintenanceRevision)
    }?.let(::formatIsoTimestamp)
}

internal const val localStudyReplica = "pending-study"

internal suspend fun AppDatabase.writeStudyHold(
    owner: String, card: CardEntity, deadline: String?, operationId: String, time: Long
) {
    reviewModeDao().upsertDeferral(ReviewDeferralEntity(
        owner, card.workspaceId, card.cardId, null, deadline?.let(::studyMillis), time,
        localStudyReplica, operationId, card.fsrsLastReviewedAtMillis,
        decodeCardMetadataJson(card.metadataJson).maintenanceRevision ?: 0L, time.takeIf { deadline == null }
    ))
}

internal const val expectedRevisionKey = "_localExpectedRevision"
internal const val gradeSettingsKey = "_localGradeSettings"

private fun studyOutboxPayload(
    card: CardEntity, entry: StudyEntry, operationId: String, owner: String, pending: OutboxEntryEntity?,
    restore: StudyRestore?, receipt: StudyScheduleReceipt?
): JSONObject {
    val predecessor = pending?.outboxEntryId ?: restore?.undoOperationId ?: receipt?.operationId
    // Predict the exact echo across an offline chain. Never send this prediction as an observed basis.
    val observed = decodeCardMetadataJson(card.metadataJson).maintenanceRevision ?: 0L
    val previous = maxOf(
        observed, restore?.expectedRevision ?: 0L, receipt?.expectedRevision ?: 0L,
        pending?.let { JSONObject(it.payloadJson).getLong(expectedRevisionKey) } ?: 0L
    )
    val grade = entry.payload as? StudyAction.ReviewRating
    val expected = when {
        grade == null -> previous
        operationId != entry.actionId -> maxOf(previous, grade.maintenanceRevision + 1) + 1
        else -> previous + 1
    }
    return JSONObject().put("cardId", card.cardId).put("entry", studyJson.encodeToString(entry))
        .put(expectedRevisionKey, expected)
        .putNullableString("dependsOnOperationId", predecessor).forReviewOwner(owner)
}

internal suspend fun SyncOutboxLocalStore.enqueueStudy(
    database: AppDatabase, owner: String, card: CardEntity, entry: StudyEntry, operationId: String, time: Long,
    settings: WorkspaceSchedulerSettingsEntity?, restore: StudyRestore?
): Long {
    val workspace = card.workspaceId
    val dao = database.studyDao()
    dao.ensureScope(owner, workspace)
    val state = dao.state(owner, workspace)
    state?.reconciliationError?.studyRejection()?.reason?.let { reason ->
        if (state.refreshIncludes(card.cardId)) {
            throw StudyReconciliationPendingException("Finish reconciling card '${card.cardId}' in '$workspace'. $reason")
        }
    }
    val undo = operationId != entry.actionId
    val pending = dao.predecessor(owner, workspace, installationId, card.cardId)
    val receipt = if (pending == null) dao.scheduleReceipt(owner, workspace, installationId, card.cardId) else null
    val data = studyOutboxPayload(card, entry, operationId, owner, pending, restore, receipt)
    check((settings != null) == (!undo && entry.payload is StudyAction.ReviewRating))
    if (settings != null) {
        data.put(gradeSettingsKey, buildWorkspaceSchedulerSettingsOutboxPayloadJson(settings)
            .put("clientUpdatedAt", formatIsoTimestamp(settings.updatedAtMillis)))
    }
    insertOutboxEntry(
        operationId, workspace, if (undo) PersonalSyncEntityType.STUDY_UNDO else PersonalSyncEntityType.STUDY_ACTION,
        entry.actionId, SyncAction.APPEND, formatIsoTimestamp(time), data.toString(), entry.payload is StudyAction.ReviewRating
    )
    dao.index(PendingStudyRow(operationId, owner, workspace, card.cardId, entry.payload.kind, predatesRejection = false, dispatched = false))
    if (undo) {
        val reviewIds = if (entry.payload is StudyAction.ReviewRating) listOf(entry.actionId) else emptyList()
        database.changeReviewVisibility(workspace, reviewIds) {
            dao.cancel(listOf(StudyCancellationRow(
                owner, workspace, entry.actionId, entry.payload.kind, operationId, null,
                sequenceId = null, afterCancellation = state?.cancellationCursor ?: 0L, dispatched = false
            )))
        }
        if (entry.payload is StudyAction.PracticeRating) dao.invalidatePractice(owner, workspace)
        if (reviewIds.isNotEmpty()) dao.invalidateSchedule()
    }
    when (val payload = entry.payload) {
        is StudyAction.ReviewRating, is StudyAction.ReviewLater -> {
            val deadline = if (undo) entry.previousDeferredUntil else (payload as? StudyAction.ReviewLater)?.deferredUntil
            database.writeStudyHold(owner, card, deadline, operationId, time)
        }
        else -> Unit
    }
    return data.getLong(expectedRevisionKey)
}

internal fun OutboxEntryEntity.gradeBasis(): StudySchedule {
    val grade = studyEntry().payload as StudyAction.ReviewRating
    return if (entityType == "study_action") grade.beforeSchedule else grade.afterSchedule
}

internal fun CardEntity.overlayStudySchedule(row: OutboxEntryEntity): CardEntity {
    val grade = row.studyEntry().payload as StudyAction.ReviewRating
    return withSchedule(if (row.entityType == "study_action") grade.afterSchedule else grade.beforeSchedule)
}
