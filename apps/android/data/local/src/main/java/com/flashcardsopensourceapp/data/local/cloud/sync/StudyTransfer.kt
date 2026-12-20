package com.flashcardsopensourceapp.data.local.cloud.sync

import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudNullableString
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.sync.deferralRejectedKey
import com.flashcardsopensourceapp.data.local.database.sync.practiceRejectedKey
import com.flashcardsopensourceapp.data.local.database.review.StudyCancellationRow
import com.flashcardsopensourceapp.data.local.model.cards.decodeCardMetadataJson
import com.flashcardsopensourceapp.data.local.model.review.StudyAction
import com.flashcardsopensourceapp.data.local.model.review.StudyFilter
import com.flashcardsopensourceapp.data.local.model.review.kind
import com.flashcardsopensourceapp.data.local.model.review.studyJson
import kotlinx.serialization.encodeToString
import org.json.JSONObject

private fun PendingReviewWrites.requireForkRevision(cardId: String, operationId: String, revision: Long) {
    val card = requireNotNull(cards[cardId]) { "Missing study card '$cardId' in '$workspaceId'." }
    check((decodeCardMetadataJson(card.metadataJson).maintenanceRevision ?: 0L) == revision) {
        "Cannot remap study operation '$operationId' after maintenance on '$cardId'."
    }
}

internal const val studyDispatchKey = "_localStudyDispatched"

internal suspend fun AppDatabase.verifyIndependentStudyFork(workspace: String) {
    val dao = studyDao()
    check(!dao.hasRejectedReviewDiagnostics(workspace)) {
        "Cannot copy rejected Practice or Later records from '$workspace'. Review them on the original account."
    }
    val unsupported = dao.confirmedReviewCancellation(workspace) ?: dao.unverifiedGrade(workspace)
        ?: dao.untransferablePractice(workspace) ?: dao.dispatchedStudy(workspace, "\"$studyDispatchKey\":true")
    check(unsupported == null) {
        "Cannot copy study history '$unsupported' from '$workspace' without access to the original workspace."
    }
}

internal fun PendingReviewWrites.verifyStudyFork(remapCards: Boolean = true) {
    val actions = mutableSetOf<String>()
    val operations = mutableSetOf<String>()
    for (row in entries) {
        val payload = JSONObject(row.payloadJson)
        if (row.entityType == "practice_answer") {
            if (!payload.optBoolean(practiceRejectedKey)) {
                val answer = answers.getValue(row.entityId)
                // An older client could die after server acceptance, before incrementing attemptCount.
                val undispatched = payload.opt(studyDispatchKey) == false ||
                    (installationOwned && !payload.has(studyDispatchKey))
                check(row.attemptCount == 0 && undispatched &&
                    answer.practiceSequenceId == null && answer.answeredAtServerIso == null
                ) { "Practice attempt '${row.entityId}' may already have reached '$workspaceId'. Sync the original workspace first." }
            }
            continue
        }
        if (row.entityType == "review_deferral") {
            if (remapCards && !payload.optBoolean(deferralRejectedKey)) {
                requireForkRevision(row.entityId, row.outboxEntryId, payload.getLong("maintenanceRevision"))
            }
            continue
        }
        val dependency = payload.requireCloudNullableString(
            "dependsOnOperationId", "study.${row.outboxEntryId}.dependsOnOperationId"
        )
        check(dependency == null || dependency in operations) {
            "Cannot fork study operation '${row.outboxEntryId}' without predecessor '$dependency' in '$workspaceId'."
        }
        val action = row.studyEntry().payload
        if (row.entityType == "study_action") actions.add(row.entityId)
        else check(row.entityId in actions) {
            "Cannot fork Undo '${row.outboxEntryId}' without its original action '${row.entityId}' in '$workspaceId'."
        }
        val revision = when (action) {
            is StudyAction.ReviewRating -> action.maintenanceRevision
            is StudyAction.ReviewLater -> action.maintenanceRevision
            else -> null
        }
        if (revision != null) requireForkRevision(action.cardId, row.outboxEntryId, revision)
        deferrals[action.cardId]?.takeIf { it.lastOperationId == row.outboxEntryId }?.let {
            requireForkRevision(action.cardId, row.outboxEntryId, it.maintenanceRevision ?: 0L)
        }
        operations.add(row.outboxEntryId)
    }
}

internal suspend fun AppDatabase.moveStudyWrite(
    source: PendingReviewWrites, row: OutboxEntryEntity, owner: String, workspace: String, cardId: String,
    destinationDeckId: (String) -> String
) {
    val target = row.studyEntry()
    val action = target.payload
    val original = action.cardId
    val oldWorkspace = source.workspaceId
    val filter = when (val filter = action.filter) {
        is StudyFilter.Deck -> filter.copy(deckId = destinationDeckId(filter.deckId))
        else -> filter
    }
    val sameIdentity = oldWorkspace == workspace && owner == source.owner && original == cardId
    if (sameIdentity && filter == action.filter) return
    check(!JSONObject(row.payloadJson).optBoolean(studyDispatchKey) && row.attemptCount == 0) {
        "Study operation '${row.outboxEntryId}' may already have reached '$oldWorkspace'. Sync the original workspace first."
    }
    fun revision(previous: Long): Long {
        if (original == cardId) return previous
        source.requireForkRevision(original, row.outboxEntryId, previous)
        return 0L
    }
    val moved = when (action) {
        is StudyAction.ReviewRating -> action.copy(cardId = cardId, filter = filter, maintenanceRevision = revision(action.maintenanceRevision))
        is StudyAction.ReviewLater -> action.copy(cardId = cardId, filter = filter, maintenanceRevision = revision(action.maintenanceRevision))
        is StudyAction.PracticeRating -> action.copy(cardId = cardId, filter = filter)
        is StudyAction.PracticeLater -> action.copy(cardId = cardId, filter = filter)
    }
    val data = JSONObject(row.payloadJson).put("cardId", cardId).forReviewOwner(owner)
        .put("entry", studyJson.encodeToString(target.copy(payload = moved)))
    if (original != cardId) {
        val basis = decodeCardMetadataJson(source.cards.getValue(original).metadataJson).maintenanceRevision ?: 0L
        val expected = data.getLong(expectedRevisionKey)
        check(expected >= basis) { "Invalid predicted revision for '${row.outboxEntryId}' in '$oldWorkspace'." }
        data.put(expectedRevisionKey, expected - basis)
    }
    val dao = studyDao()
    dao.ensureScope(owner, workspace)
    outboxDao().updateOutboxEntries(listOf(row.copy(workspaceId = workspace, payloadJson = data.toString())))
    check(dao.movePending(row.outboxEntryId, source.owner, oldWorkspace, owner, workspace, cardId) == 1) {
        "Missing or dispatched study operation '${row.outboxEntryId}' in '$oldWorkspace'."
    }
    if (sameIdentity) return
    if (row.entityType == "study_undo") {
        check(source.entries.any { it.outboxEntryId == row.entityId }) { "Cannot transfer Undo '${row.outboxEntryId}' without its original action '${row.entityId}'." }
        if (oldWorkspace != workspace || owner != source.owner) {
            dao.cancel(listOf(StudyCancellationRow(
                owner, workspace, target.actionId, action.kind, row.outboxEntryId, null,
                sequenceId = null, afterCancellation = dao.state(owner, workspace)?.cancellationCursor ?: 0L, dispatched = false
            )))
        }
    } else if (action is StudyAction.PracticeRating) {
        val answer = source.answers.getValue(row.entityId)
        if (oldWorkspace == workspace && owner == source.owner) {
            outboxDao().removePracticeAnswerForRemap(owner, workspace, answer.attemptId)
        }
        reviewModeDao().savePracticeAnswers(owner, workspace, listOf(answer.copy(
            ownerKey = owner, workspaceId = workspace, cardId = cardId, answeredAtServerIso = null, practiceSequenceId = null
        )))
    }
    source.deferrals[original]?.takeIf { it.lastOperationId == row.outboxEntryId }?.let { hold ->
        if (oldWorkspace == workspace && owner == source.owner) {
            outboxDao().deleteDeferralVersion(owner, workspace, original, row.outboxEntryId)
        }
        reviewModeDao().upsertDeferral(hold.copy(
            ownerKey = owner, workspaceId = workspace, cardId = cardId, deferralId = null,
            maintenanceRevision = revision(hold.maintenanceRevision ?: 0L)
        ))
    }
}
