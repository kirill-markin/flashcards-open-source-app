package com.flashcardsopensourceapp.data.local.cloud.sync

import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.repository.progress.cache.progressBeforeDispatch
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.progressPracticeOwner
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.rememberPendingReviews
import com.flashcardsopensourceapp.data.local.cloud.wire.outboxContentOnlyKey
import com.flashcardsopensourceapp.data.local.model.review.StudyAction
import com.flashcardsopensourceapp.data.local.model.review.withSchedule
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.outboxCardAdditionOwnerKey
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemotePushAcknowledgement
import com.flashcardsopensourceapp.data.local.cloud.wire.buildCardOutboxPayloadJson
import com.flashcardsopensourceapp.data.local.cloud.wire.buildDeckOutboxPayloadJson
import com.flashcardsopensourceapp.data.local.cloud.wire.buildGuestDemoCleanupPayloadJson
import com.flashcardsopensourceapp.data.local.cloud.wire.buildReviewEventOutboxPayloadJson
import com.flashcardsopensourceapp.data.local.cloud.wire.buildWorkspaceSchedulerSettingsOutboxPayloadJson
import com.flashcardsopensourceapp.data.local.cloud.wire.decodeOutboxOperation
import com.flashcardsopensourceapp.data.local.cloud.wire.outboxCardStatusOnlyKey
import com.flashcardsopensourceapp.data.local.cloud.wire.parseSyncEntityType
import com.flashcardsopensourceapp.data.local.cloud.wire.parseOptionalReviewTimeZone
import com.flashcardsopensourceapp.data.local.cloud.wire.toPayloadJson
import com.flashcardsopensourceapp.data.local.cloud.wire.toRemoteValue
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.database.entities.DeckEntity
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.entities.PracticeAnswerEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewDeferralEntity
import com.flashcardsopensourceapp.data.local.database.entities.reviewModeOwnerKey
import com.flashcardsopensourceapp.data.local.database.review.StudyInvalidation
import com.flashcardsopensourceapp.data.local.database.sync.archivedDeferralWorkspaceKey
import com.flashcardsopensourceapp.data.local.database.sync.archivedPracticeWorkspaceKey
import com.flashcardsopensourceapp.data.local.database.sync.deferralRejectedKey
import com.flashcardsopensourceapp.data.local.database.sync.deferralReplayKey
import com.flashcardsopensourceapp.data.local.database.sync.practiceRejectedKey
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceSchedulerSettingsEntity
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.cards.decodeCardMetadataJson
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.sync.PersistedOutboxEntry
import com.flashcardsopensourceapp.data.local.model.sync.PersonalSyncEntityType
import com.flashcardsopensourceapp.data.local.model.sync.ReviewEventSyncPayload
import com.flashcardsopensourceapp.data.local.model.sync.SyncAction
import com.flashcardsopensourceapp.data.local.model.sync.SyncEntityKind
import com.flashcardsopensourceapp.data.local.model.sync.SyncEntityType
import com.flashcardsopensourceapp.data.local.model.sync.SyncOperationPayload
import com.flashcardsopensourceapp.data.local.model.cloud.formatIsoTimestamp
import com.flashcardsopensourceapp.data.local.model.cloud.parseIsoTimestamp
import com.flashcardsopensourceapp.data.local.repository.shared.TimeProvider
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.reviewModeOwnerForWorkspace
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.buildClientWorkspaceReplicaId
import com.flashcardsopensourceapp.data.local.repository.media.sha256Hex
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.util.UUID

internal enum class OutboxPushScope { REGULAR, CARD_REPLAY, DISPATCHED_CARD_REPLAY }

internal const val outboxBatchLimit: Int = 200

// Stored with the outbox row and excluded from its wire payload.
private const val guestDemoCleanupDispatchKey = "_localGuestDemoCleanupDispatch"
private const val guestDemoCleanupReady = "ready"
private const val guestDemoCleanupFirstDispatch = "first_dispatch"
private const val guestDemoCleanupReplay = "replay"
private const val reviewScopeKey = "_localReviewScope"
private const val archivedPracticeDateKey = "_localPracticeDate"
private const val archivedPracticeProgressKey = "_localPracticeProgressAfterSequence"

internal fun reviewScopeMarker(ownerKey: String): String =
    "\"$reviewScopeKey\":\"${sha256Hex(ownerKey.toByteArray())}\""

internal fun JSONObject.forReviewOwner(ownerKey: String): JSONObject =
    put(reviewScopeKey, sha256Hex(ownerKey.toByteArray()))

internal data class ClaimedOutboxBatch(
    val entries: List<PersistedOutboxEntry>,
    val firstGuestDemoCleanupOperationIds: Set<String>,
    val hasDeferredGuideWrites: Boolean
)

internal data class DeferralReceipt(
    val operationId: String,
    val cardId: String,
    val acknowledgement: RemotePushAcknowledgement?,
    val rejection: String?
) {
    init {
        require((acknowledgement == null) != (rejection == null)) {
            "Later operation '$operationId' needs either an acknowledgement or a rejection."
        }
    }
}

internal data class PendingReviewWrites(
    val owner: String,
    val installationOwned: Boolean,
    val workspaceId: String,
    val entries: List<OutboxEntryEntity>,
    val answers: Map<String, PracticeAnswerEntity>,
    val deferrals: Map<String, ReviewDeferralEntity>,
    val cards: Map<String, CardEntity>
)

internal class SyncOutboxLocalStore(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val timeProvider: TimeProvider
) {
    val installationId: String get() = preferencesStore.currentCloudSettings().installationId

    suspend fun nextCardMutationTime(card: CardEntity, eventTimeMillis: Long): Long {
        val queuedVersion = database.outboxDao().loadCardOutboxMutationTimes(card.workspaceId, card.cardId)
            .maxOfOrNull(::parseIsoTimestamp)
        val highWaterMark = maxOf(card.createdAtMillis, card.updatedAtMillis, queuedVersion ?: card.updatedAtMillis)
        return maxOf(eventTimeMillis, highWaterMark + 1)
    }

    suspend fun enqueueCardUpsert(
        card: CardEntity,
        tags: List<String>,
        affectsReviewSchedule: Boolean,
        status: CardStatus?,
        statusOnly: Boolean,
        contentOnly: Boolean,
        reviewScheduleCardDelta: Int?,
        cardAdditionOwner: String?
    ) {
        // An older host may ignore edit markers. Never embed a provisional schedule in a shared edit.
        val pending = if (contentOnly || statusOnly) database.studyDao().firstGrade(card.workspaceId, card.cardId) else null
        val snapshot = if (pending == null) card else card.withSchedule(pending.gradeBasis())
        val operationId = UUID.randomUUID().toString()
        insertOutboxEntry(
            operationId = operationId,
            workspaceId = card.workspaceId,
            entityType = SyncEntityType.CARD,
            entityId = card.cardId,
            action = SyncAction.UPSERT,
            clientUpdatedAtIso = formatIsoTimestamp(card.updatedAtMillis),
            payloadJson = buildCardOutboxPayloadJson(
                card = snapshot,
                tags = tags,
                status = status,
                reviewScheduleCardDelta = reviewScheduleCardDelta
            ).apply {
                require(!statusOnly || !contentOnly) { "Conflicting card edit markers for '${card.cardId}'." }
                if (contentOnly) put(outboxContentOnlyKey, true)
                cardAdditionOwner?.let { put(outboxCardAdditionOwnerKey, it) }
                if (card.deletedAtMillis != null && database.outboxDao()
                        .loadCardOutboxEntries(card.workspaceId, listOf(card.cardId))
                        .any { JSONObject(it.payloadJson).optBoolean(dispatchedCardCreateKey) }
                ) {
                    put(bootstrapCardReplayKey, true)
                    put(dispatchedCardReplayKey, true)
                }
                if (statusOnly) {
                    require(status != null && card.deletedAtMillis == null) {
                        "Status-only outbox operation for card '${card.cardId}' requires an explicit status and a live card."
                    }
                    put(outboxCardStatusOnlyKey, true)
                }
            }.toString(),
            affectsReviewSchedule = affectsReviewSchedule
        )
        if ((contentOnly || statusOnly) && (status == CardStatus.SUSPENDED || card.deletedAtMillis != null)) {
            database.studyDao().invalidate(StudyInvalidation(operationId, refused = false))
        }
    }

    suspend fun enqueueGuestDemoCleanup(
        card: CardEntity,
        expectedVersion: SyncOperationPayload.GuestDemoCleanup
    ) {
        val pendingCardOperations = database.outboxDao().loadCardOutboxEntries(
            workspaceId = card.workspaceId,
            cardIds = listOf(card.cardId)
        )
        if (pendingCardOperations.isNotEmpty()) return

        insertOutboxEntry(
            operationId = UUID.randomUUID().toString(),
            workspaceId = card.workspaceId,
            entityType = SyncEntityType.CARD,
            entityId = card.cardId,
            action = SyncAction.DELETE_GUEST_DEMO,
            clientUpdatedAtIso = formatIsoTimestamp(maxOf(timeProvider.currentTimeMillis(), card.updatedAtMillis + 1)),
            payloadJson = buildGuestDemoCleanupPayloadJson(expectedVersion).toString(),
            affectsReviewSchedule = false
        )
    }

    suspend fun enqueueDeckUpsert(deck: DeckEntity) {
        insertOutboxEntry(
            operationId = UUID.randomUUID().toString(),
            workspaceId = deck.workspaceId,
            entityType = SyncEntityType.DECK,
            entityId = deck.deckId,
            action = SyncAction.UPSERT,
            clientUpdatedAtIso = formatIsoTimestamp(deck.updatedAtMillis),
            payloadJson = buildDeckOutboxPayloadJson(deck = deck).toString(),
            affectsReviewSchedule = false
        )
    }

    suspend fun enqueueWorkspaceSchedulerSettingsUpsert(settings: WorkspaceSchedulerSettingsEntity) {
        val previous = database.outboxDao().pendingSettingsVersion(settings.workspaceId)?.let(::parseIsoTimestamp)
        val version = if (previous == null) settings.updatedAtMillis else maxOf(settings.updatedAtMillis, previous + 1)
        if (version != settings.updatedAtMillis) {
            database.workspaceSchedulerSettingsDao().updateWorkspaceSchedulerSettings(settings.copy(updatedAtMillis = version))
        }
        insertOutboxEntry(
            operationId = UUID.randomUUID().toString(),
            workspaceId = settings.workspaceId,
            entityType = SyncEntityType.WORKSPACE_SCHEDULER_SETTINGS,
            entityId = settings.workspaceId,
            action = SyncAction.UPSERT,
            clientUpdatedAtIso = formatIsoTimestamp(version),
            payloadJson = buildWorkspaceSchedulerSettingsOutboxPayloadJson(settings = settings).toString(),
            affectsReviewSchedule = false
        )
    }

    suspend fun enqueueReviewEventAppend(reviewLog: ReviewLogEntity) {
        insertOutboxEntry(
            operationId = UUID.randomUUID().toString(),
            workspaceId = reviewLog.workspaceId,
            entityType = SyncEntityType.REVIEW_EVENT,
            entityId = reviewLog.reviewLogId,
            action = SyncAction.APPEND,
            clientUpdatedAtIso = formatIsoTimestamp(reviewLog.reviewedAtMillis),
            payloadJson = buildReviewEventOutboxPayloadJson(reviewLog = reviewLog).toString(),
            affectsReviewSchedule = false
        )
    }

    suspend fun pendingDeferralTime(deferral: ReviewDeferralEntity): Long? =
        database.outboxDao().pendingDeferralTime(
            deferral.workspaceId, preferencesStore.currentCloudSettings().installationId,
            reviewScopeMarker(deferral.ownerKey), deferral.cardId, deferral.lastOperationId
        )?.let(::parseIsoTimestamp)

    suspend fun enqueueReviewDeferralUpsert(deferral: ReviewDeferralEntity) {
        UUID.fromString(deferral.lastOperationId)
        val payload = SyncOperationPayload.ReviewDeferral(
            cardId = deferral.cardId,
            deferredUntil = formatIsoTimestamp(requireNotNull(deferral.deferredUntilMillis)),
            fsrsLastReviewedAt = deferral.fsrsLastReviewedAtMillis?.let(::formatIsoTimestamp),
            maintenanceRevision = deferral.maintenanceRevision ?: 0L
        )
        insertOutboxEntry(
            operationId = deferral.lastOperationId,
            workspaceId = deferral.workspaceId,
            entityType = PersonalSyncEntityType.REVIEW_DEFERRAL,
            entityId = deferral.cardId,
            action = SyncAction.UPSERT,
            clientUpdatedAtIso = formatIsoTimestamp(deferral.clientUpdatedAtMillis),
            payloadJson = payload.toPayloadJson().forReviewOwner(deferral.ownerKey).toString(),
            affectsReviewSchedule = false
        )
    }

    suspend fun applyDeferralReceipts(
        scope: ReviewSyncScope,
        owner: String,
        receipts: List<DeferralReceipt>
    ): Boolean {
        if (receipts.isEmpty()) return false
        val dao = database.outboxDao()
        val marker = reviewScopeMarker(owner)
        val rows = dao.loadOutboxEntriesByIds(scope.workspaceId, receipts.map(DeferralReceipt::operationId))
            .associateBy(OutboxEntryEntity::outboxEntryId)
        val decisions = mutableListOf<String>()
        val replays = mutableListOf<OutboxEntryEntity>()
        var removed = 0
        for (receipt in receipts) {
            val row = rows[receipt.operationId]
            check(row != null && row.entityType == "review_deferral" && row.entityId == receipt.cardId &&
                row.operationType == "upsert" && row.installationId == scope.installationId && marker in row.payloadJson
            ) { "Later operation '${receipt.operationId}' changed before its receipt was saved." }
            val payload = JSONObject(row.payloadJson)
            check(!payload.optBoolean(deferralRejectedKey) && !payload.has(archivedDeferralWorkspaceKey) &&
                !payload.optBoolean(deferralReplayKey)
            ) { "Later operation '${receipt.operationId}' is no longer pending." }
            when (receipt.acknowledgement) {
                RemotePushAcknowledgement.DUPLICATE -> {
                    // A duplicate may represent an applied or an ignored tap. The owner snapshot identifies the winner.
                    replays += row.copy(payloadJson = payload.put(deferralReplayKey, true).toString(), lastError = null)
                }
                RemotePushAcknowledgement.APPLIED -> decisions.add(receipt.operationId)
                RemotePushAcknowledgement.IGNORED, null -> {
                    removed += dao.deleteDeferralVersion(owner, scope.workspaceId, receipt.cardId, receipt.operationId)
                    if (receipt.rejection != null) {
                        decisions.add(receipt.operationId)
                        dao.updateOutboxPayload(row.outboxEntryId, payload.put(deferralRejectedKey, true).toString())
                        dao.markOutboxEntriesFailed(listOf(row.outboxEntryId), receipt.rejection)
                    }
                }
            }
        }
        if (decisions.isNotEmpty()) {
            dao.deleteEarlierDeferralRejections(scope.workspaceId, scope.installationId, marker, decisions)
        }
        if (replays.isNotEmpty()) dao.updateOutboxEntries(replays)
        if (removed > 0) dao.invalidateDeferrals(owner, scope.workspaceId)
        return removed > 0
    }

    suspend fun matchingDeferralReplays(deferrals: List<ReviewDeferralEntity>): List<String> {
        val first = deferrals.firstOrNull() ?: return emptyList()
        val installationId = preferencesStore.currentCloudSettings().installationId
        val replicaId = buildClientWorkspaceReplicaId(first.workspaceId, installationId)
        val localByCard = deferrals.filter { it.lastModifiedByReplicaId == replicaId }.associateBy(ReviewDeferralEntity::cardId)
        if (localByCard.isEmpty()) return emptyList()
        val rows = database.outboxDao().loadDeferralReplays(
            first.workspaceId, installationId, reviewScopeMarker(first.ownerKey),
            localByCard.values.map(ReviewDeferralEntity::lastOperationId)
        )
        return rows.filter { localByCard[it.entityId]?.lastOperationId == it.outboxEntryId }.map(OutboxEntryEntity::outboxEntryId)
    }

    suspend fun reconcileDeferralReplays(deferrals: List<ReviewDeferralEntity>) {
        val confirmed = matchingDeferralReplays(deferrals)
        if (confirmed.isEmpty()) return
        val first = deferrals.first()
        val dao = database.outboxDao()
        dao.deleteEarlierDeferralRejections(
            first.workspaceId, preferencesStore.currentCloudSettings().installationId, reviewScopeMarker(first.ownerKey), confirmed
        )
        dao.deleteOutboxEntries(confirmed)
    }

    suspend fun finishDeferralReplays(scope: ReviewSyncScope, owner: String) {
        val dao = database.outboxDao()
        val marker = reviewScopeMarker(owner)
        // Completed pages consumed matching receipts. A different winner or a later tap has its own version.
        val replicaId = buildClientWorkspaceReplicaId(scope.workspaceId, scope.installationId)
        val removed = dao.deleteMissingDeferralVersions(owner, scope.workspaceId, scope.installationId, marker, replicaId)
        if (removed > 0) dao.invalidateDeferrals(owner, scope.workspaceId)
        dao.finishDeferralReplays(scope.workspaceId, scope.installationId, marker)
    }

    suspend fun enqueuePracticeAnswerAppend(answer: PracticeAnswerEntity) {
        UUID.fromString(answer.attemptId)
        parseOptionalReviewTimeZone(answer.timeZone, "practice_answer.timeZone")
        val payload = SyncOperationPayload.PracticeAnswer(
            attemptId = answer.attemptId,
            cardId = answer.cardId,
            sessionId = answer.sessionId,
            rating = answer.rating,
            answeredAtClient = formatIsoTimestamp(answer.answeredAtMillis),
            timeZone = answer.timeZone,
            delaySeconds = answer.delaySeconds,
            shownEarly = answer.shownEarly
        )
        insertOutboxEntry(
            operationId = UUID.randomUUID().toString(),
            workspaceId = answer.workspaceId,
            entityType = PersonalSyncEntityType.PRACTICE_ANSWER,
            entityId = answer.attemptId,
            action = SyncAction.APPEND,
            clientUpdatedAtIso = payload.answeredAtClient,
            payloadJson = payload.toPayloadJson().forReviewOwner(answer.ownerKey).put(studyDispatchKey, false).toString(),
            affectsReviewSchedule = false
        )
    }

    // Both tables cascade with the single local workspace. Keep an inactive attempt in its
    // terminal row until its owner selects that workspace again, without adding it to another history.
    suspend fun archivePracticeRejections(settings: CloudSettings, source: String): List<OutboxEntryEntity> {
        val dao = database.outboxDao()
        val owner = reviewModeOwnerKey(settings, preferencesStore.currentServerConfiguration().apiBaseUrl)
        val rows = dao.loadPersonalOutbox(source, reviewScopeMarker(owner))
        check(settings == preferencesStore.currentCloudSettings() && rows.size == dao.countPersonalOutbox(source) &&
            rows.all { it.installationId == settings.installationId } &&
            (rows.isEmpty() || dao.countOutboxEntriesForWorkspace(source) == 0)
        ) { "Sync pending Review Later and Practice actions before switching workspaces." }
        return rows.map { row ->
            val payload = JSONObject(row.payloadJson)
            if (row.entityType == "review_deferral") {
                check(payload.getBoolean(deferralRejectedKey))
                if (!payload.has(archivedDeferralWorkspaceKey)) payload.put(archivedDeferralWorkspaceKey, source)
                return@map row.copy(payloadJson = payload.toString())
            }
            check(row.entityType == "practice_answer" && payload.getBoolean(practiceRejectedKey))
            if (!payload.has(archivedPracticeWorkspaceKey)) {
                val answer = checkNotNull(database.reviewModeDao().loadPracticeAnswer(owner, source, row.entityId)) {
                    "Cannot retain missing rejected Practice answer '${row.entityId}'."
                }
                check(answer.cardId == payload.getString("cardId") && answer.attemptId == payload.getString("attemptId"))
                payload.put(archivedPracticeWorkspaceKey, source).put(archivedPracticeDateKey, answer.localDate)
                answer.progressAfterSequence?.let { payload.put(archivedPracticeProgressKey, it) }
            }
            row.copy(payloadJson = payload.toString())
        }
    }

    suspend fun restorePracticeRejections(rows: List<OutboxEntryEntity>, settings: CloudSettings, destination: String) {
        if (rows.isEmpty()) return
        val owner = reviewModeOwnerKey(settings, preferencesStore.currentServerConfiguration().apiBaseUrl)
        val answers = mutableListOf<PracticeAnswerEntity>()
        for (row in rows) {
            check(row.installationId == settings.installationId && reviewScopeMarker(owner) in row.payloadJson) {
                "Cannot restore review diagnostics for another installation or account."
            }
            val payload = JSONObject(row.payloadJson)
            if (row.entityType == "review_deferral") {
                check(payload.getBoolean(deferralRejectedKey))
                if (payload.getString(archivedDeferralWorkspaceKey) == destination) payload.remove(archivedDeferralWorkspaceKey)
            } else if (payload.getString(archivedPracticeWorkspaceKey) == destination) {
                val attempt = decodeOutboxOperation(row).payload as SyncOperationPayload.PracticeAnswer
                answers += PracticeAnswerEntity(
                    ownerKey = owner, workspaceId = destination, attemptId = attempt.attemptId,
                    cardId = attempt.cardId, sessionId = attempt.sessionId, rating = attempt.rating,
                    answeredAtMillis = parseIsoTimestamp(attempt.answeredAtClient), timeZone = attempt.timeZone,
                    localDate = payload.getString(archivedPracticeDateKey), answeredAtServerIso = null,
                    practiceSequenceId = null,
                    progressAfterSequence = if (payload.has(archivedPracticeProgressKey)) payload.getLong(archivedPracticeProgressKey) else null,
                    delaySeconds = attempt.delaySeconds, shownEarly = attempt.shownEarly
                )
                payload.remove(archivedPracticeWorkspaceKey)
                payload.remove(archivedPracticeDateKey)
                payload.remove(archivedPracticeProgressKey)
            }
            database.outboxDao().insertOutboxEntry(row.copy(workspaceId = destination, payloadJson = payload.toString()))
        }
        database.reviewModeDao().savePracticeAnswers(owner, destination, answers)
    }

    suspend fun pendingReviewWrites(owner: String, workspaceId: String): PendingReviewWrites {
        val entries = database.outboxDao().loadPersonalOutbox(workspaceId, reviewScopeMarker(owner))
        val review = database.reviewModeDao()
        val answers = mutableMapOf<String, PracticeAnswerEntity>()
        val cards = mutableMapOf<String, CardEntity>()
        val deferrals = mutableMapOf<String, ReviewDeferralEntity>()
        for (row in entries) {
            when (row.entityType) {
                "study_action", "study_undo" -> {
                    val entry = row.studyEntry()
                    val cardId = entry.payload.cardId
                    check(entry.actionId == row.entityId && cardId == JSONObject(row.payloadJson).getString("cardId")) {
                        "Invalid study identity for '${row.outboxEntryId}' in '$workspaceId'."
                    }
                    if (row.entityType == "study_action" && entry.payload is StudyAction.PracticeRating) {
                        answers[row.entityId] = checkNotNull(review.loadPracticeAnswer(owner, workspaceId, row.entityId)) {
                            "Missing provisional Practice attempt '${row.entityId}' in '$workspaceId'."
                        }
                    }
                    database.cardDao().loadCard(cardId)?.let { cards[cardId] = it }
                    review.loadDeferral(owner, workspaceId, cardId)?.let { deferrals[cardId] = it }
                }
                "practice_answer" -> {
                    val payload = JSONObject(row.payloadJson)
                    if (payload.has(archivedPracticeWorkspaceKey)) continue
                    val answer = checkNotNull(review.loadPracticeAnswer(owner, workspaceId, row.entityId)) {
                        "Missing local practice answer '${row.entityId}' for operation '${row.outboxEntryId}'."
                    }
                    check(payload.getString("attemptId") == answer.attemptId && payload.getString("cardId") == answer.cardId) {
                        "Practice operation '${row.outboxEntryId}' does not match the saved answer."
                    }
                    answers[row.entityId] = answer
                }
                "review_deferral" -> {
                    val cardId = row.entityId
                    val payload = JSONObject(row.payloadJson)
                    check(payload.getString("cardId") == cardId) {
                        "Later operation '${row.outboxEntryId}' does not match its saved card."
                    }
                    if (payload.optBoolean(deferralRejectedKey)) continue
                    review.loadDeferral(owner, workspaceId, cardId)?.let { deferrals[cardId] = it }
                    database.cardDao().loadCard(cardId)?.takeIf { it.workspaceId == workspaceId }?.let { cards[cardId] = it }
                }
            }
        }
        val offline = preferencesStore.currentCloudSettings().copy(cloudState = CloudAccountState.DISCONNECTED, linkedUserId = null)
        val installationOwned = owner == reviewModeOwnerKey(offline, preferencesStore.currentServerConfiguration().apiBaseUrl)
        return PendingReviewWrites(owner, installationOwned, workspaceId, entries, answers, deferrals, cards)
    }

    suspend fun remapReviewWrites(
        source: PendingReviewWrites,
        owner: String,
        workspaceId: String,
        destinationDeckId: (String) -> String,
        destinationCardId: (String) -> String
    ) {
        val dao = database.outboxDao()
        val review = database.reviewModeDao()
        val sameWorkspace = workspaceId == source.workspaceId
        val installationId = preferencesStore.currentCloudSettings().installationId
        val replica = buildClientWorkspaceReplicaId(workspaceId, installationId)
        val answers = mutableListOf<PracticeAnswerEntity>()
        for (row in source.entries) {
            val payload = JSONObject(row.payloadJson)
            if (payload.has(archivedPracticeWorkspaceKey) || payload.has(archivedDeferralWorkspaceKey)) {
                val terminal = when (row.entityType) {
                    "practice_answer" -> payload.optBoolean(practiceRejectedKey)
                    "review_deferral" -> payload.optBoolean(deferralRejectedKey)
                    else -> false
                }
                check(terminal && owner == source.owner && row.installationId == installationId && reviewScopeMarker(owner) in row.payloadJson) {
                    "Cannot transfer archived review diagnostics to another installation or account."
                }
                // The foreign key follows the local shell. The inactive workspace and card stay in the payload.
                if (!sameWorkspace) dao.insertOutboxEntry(row.copy(workspaceId = workspaceId))
                continue
            }
            val oldId = payload.getString("cardId")
            val newId = destinationCardId(oldId)
            if (row.entityType == "study_action" || row.entityType == "study_undo") {
                database.moveStudyWrite(source, row, owner, workspaceId, newId, destinationDeckId)
                continue
            }
            if (sameWorkspace && oldId == newId && source.owner == owner) continue
            payload.put("cardId", newId).forReviewOwner(owner)
            val entityId = if (row.entityType == "practice_answer") {
                val answer = source.answers.getValue(row.entityId)
                if (source.installationOwned && !payload.has(studyDispatchKey)) payload.put(studyDispatchKey, false)
                if (sameWorkspace && owner == source.owner) {
                    dao.removePracticeAnswerForRemap(owner, workspaceId, row.entityId)
                }
                answers += answer.copy(
                    ownerKey = owner, workspaceId = workspaceId, cardId = newId,
                    answeredAtServerIso = null, practiceSequenceId = null
                )
                row.entityId
            } else if (payload.optBoolean(deferralRejectedKey)) {
                newId
            } else {
                val current = source.deferrals[oldId]?.takeIf { it.lastOperationId == row.outboxEntryId }
                if (current != null && sameWorkspace && owner == source.owner) {
                    dao.deleteDeferralVersion(owner, workspaceId, oldId, row.outboxEntryId)
                }
                if (oldId != newId) {
                    // A fork resets the card's maintenance revision. Never turn a pre-reset hold into a new one.
                    val card = source.cards[oldId]
                    check(card != null && (decodeCardMetadataJson(card.metadataJson).maintenanceRevision ?: 0L) ==
                        payload.getLong("maintenanceRevision")
                    ) { "Cannot prove the reset version of pending Later action '${row.outboxEntryId}' on card '$oldId'." }
                    // Keep the observed review time, including a stale one, for normal server reconciliation.
                    payload.put("maintenanceRevision", 0L)
                }
                if (current != null) {
                    val moved = current.copy(
                        ownerKey = owner, workspaceId = workspaceId, cardId = newId, deferralId = null,
                        lastModifiedByReplicaId = replica, maintenanceRevision = payload.getLong("maintenanceRevision")
                    )
                    val existing = review.loadDeferral(owner, workspaceId, newId)
                    if (existing == null || compareDeferralVersions(moved, existing) > 0) review.upsertDeferral(moved)
                }
                newId
            }
            val moved = row.copy(workspaceId = workspaceId, entityId = entityId, payloadJson = payload.toString())
            if (sameWorkspace) dao.updateOutboxEntries(listOf(moved)) else dao.insertOutboxEntry(moved)
        }
        review.savePracticeAnswers(owner, workspaceId, answers)
    }

    suspend fun loadOutboxEntries(workspaceId: String): List<PersistedOutboxEntry> {
        val dao = database.outboxDao()
        val marker = if (dao.hasPersonalOutbox(workspaceId)) {
            reviewScopeMarker(preferencesStore.reviewModeOwnerForWorkspace(database, workspaceId))
        } else null
        val installationId = preferencesStore.currentCloudSettings().installationId
        return dao.loadPushCandidates(workspaceId, installationId, outboxBatchLimit, marker, serializedMarker = null)
            .map(OutboxEntryEntity::toPersistedEntry)
    }

    suspend fun claimOutboxPushBatch(
        workspaceId: String,
        retainedAcknowledgements: Set<String>,
        scope: OutboxPushScope,
        deferredGuideOwners: Set<String>,
        reviewOwner: String?
    ): ClaimedOutboxBatch {
        return database.withTransaction {
            val outboxDao = database.outboxDao()
            val entries = mutableListOf<PersistedOutboxEntry>()
            val firstCleanupIds = mutableSetOf<String>()
            val excludedIds = retainedAcknowledgements.toMutableSet()
            val installationId = preferencesStore.currentCloudSettings().installationId
            val reviewScope = reviewOwner?.let(::reviewScopeMarker)
            val replayMarker = when (scope) {
                OutboxPushScope.REGULAR -> null
                OutboxPushScope.CARD_REPLAY -> "\"$bootstrapCardReplayKey\":true"
                OutboxPushScope.DISPATCHED_CARD_REPLAY -> "\"$dispatchedCardReplayKey\":true"
            }
            val rows = if (deferredGuideOwners.isEmpty()) null else {
                outboxDao.loadPushCandidates(workspaceId, installationId, Int.MAX_VALUE, reviewScope, serializedMarker = null)
            }
            val deferredCards = rows.orEmpty().guideCreateRows(deferredGuideOwners)
                .mapTo(mutableSetOf(), OutboxEntryEntity::entityId)
            val eligibleRows = rows?.withoutDeferredGuideWrites(deferredCards)
            while (entries.size < outboxBatchLimit) {
                val limit = outboxBatchLimit - entries.size + excludedIds.size
                val candidates = (eligibleRows?.take(limit)
                    ?: outboxDao.loadPushCandidates(workspaceId, installationId, limit, reviewScope, replayMarker))
                    .filterNot { row -> row.outboxEntryId in excludedIds }
                if (candidates.isEmpty()) break

                for (row in candidates) {
                    val entry = row.toPersistedEntry()
                    val expectedVersion = entry.operation.payload
                    if (expectedVersion is SyncOperationPayload.GuestDemoCleanup) {
                        val payloadJson = JSONObject(row.payloadJson)
                        val dispatch = payloadJson.optString(guestDemoCleanupDispatchKey)
                        if (dispatch == guestDemoCleanupReady || (dispatch.isEmpty() && row.attemptCount == 0)) {
                            if (!isGuestDemoCleanupCurrent(entry, expectedVersion)) {
                                deleteOutboxEntries(listOf(entry.operationId))
                                // The deferred-guide snapshot still contains the deleted row on refill.
                                if (eligibleRows != null) excludedIds.add(entry.operationId)
                                continue
                            }
                            outboxDao.updateOutboxPayload(
                                entry.operationId, payloadJson.put(guestDemoCleanupDispatchKey, guestDemoCleanupFirstDispatch).toString()
                            )
                            firstCleanupIds.add(entry.operationId)
                        } else if (dispatch == guestDemoCleanupFirstDispatch) {
                            // A second claimant may send even if the first receives a refusal.
                            outboxDao.updateOutboxPayload(
                                entry.operationId, payloadJson.put(guestDemoCleanupDispatchKey, guestDemoCleanupReplay).toString()
                            )
                        }
                    }
                    if (expectedVersion is SyncOperationPayload.Study || expectedVersion is SyncOperationPayload.PracticeAnswer) {
                        val payload = JSONObject(row.payloadJson)
                        if (!payload.optBoolean(studyDispatchKey)) {
                            outboxDao.updateOutboxPayload(entry.operationId, payload.put(studyDispatchKey, true).toString())
                        }
                    }
                    entries.add(entry)
                    excludedIds.add(entry.operationId)
                }
            }
            val actions = entries.filter { it.operation.entityType == PersonalSyncEntityType.STUDY_ACTION }
                .map { it.operation.entityId }
            val legacyReviews = entries.filter { it.operation.entityType == SyncEntityType.REVIEW_EVENT }
                .map { it.operation.entityId }
            val legacyPractice = entries.filter {
                it.operation.entityType == PersonalSyncEntityType.PRACTICE_ANSWER
            }.map { it.operation.entityId }
            val undos = entries.filter { it.operation.entityType == PersonalSyncEntityType.STUDY_UNDO }.map { it.operationId }
            val settings = preferencesStore.currentCloudSettings()
            val owner = reviewOwner ?: if (legacyReviews.isEmpty()) null else preferencesStore.progressPracticeOwner(
                settings, preferencesStore.currentServerConfiguration().apiBaseUrl
            )
            if (owner != null && (actions.isNotEmpty() || legacyReviews.isNotEmpty() || legacyPractice.isNotEmpty() || undos.isNotEmpty())) {
                if (legacyReviews.isNotEmpty()) database.rememberPendingReviews(owner, workspaceId, settings)
                val bounds = database.progressBeforeDispatch(owner, workspaceId)
                if (actions.isNotEmpty() || legacyReviews.isNotEmpty()) {
                    database.progressLocalCacheDao().dispatchReviews(owner, workspaceId, actions + legacyReviews, bounds.reviews)
                }
                if (actions.isNotEmpty() || legacyPractice.isNotEmpty()) {
                    database.reviewModeDao().dispatchPractice(owner, workspaceId, actions + legacyPractice, bounds.practice)
                }
                if (actions.isNotEmpty() || undos.isNotEmpty()) database.studyDao().dispatch(actions + undos)
                if (undos.isNotEmpty()) database.studyDao().dispatchUndos(workspaceId, undos, bounds.cancellations)
            }
            ClaimedOutboxBatch(
                entries = entries,
                firstGuestDemoCleanupOperationIds = firstCleanupIds,
                hasDeferredGuideWrites = deferredCards.isNotEmpty()
            )
        }
    }

    suspend fun recordRefusedOutboxPush(
        workspaceId: String,
        operationIds: List<String>,
        firstCleanupIds: Set<String>,
        errorMessage: String
    ) {
        withContext(NonCancellable) {
            database.withTransaction {
                markOutboxEntriesFailed(operationIds = operationIds, errorMessage = errorMessage)
                val outboxDao = database.outboxDao()
                for (row in outboxDao.loadOutboxEntriesByIds(workspaceId, firstCleanupIds.toList())) {
                    val payloadJson = JSONObject(row.payloadJson)
                    if (payloadJson.optString(guestDemoCleanupDispatchKey) == guestDemoCleanupFirstDispatch) {
                        outboxDao.updateOutboxPayload(
                            row.outboxEntryId, payloadJson.put(guestDemoCleanupDispatchKey, guestDemoCleanupReady).toString()
                        )
                    }
                }
            }
        }
    }

    private suspend fun isGuestDemoCleanupCurrent(
        entry: PersistedOutboxEntry,
        expectedVersion: SyncOperationPayload.GuestDemoCleanup
    ): Boolean {
        val card = database.cardDao().loadCard(cardId = entry.operation.entityId) ?: return false
        if (card.workspaceId != entry.workspaceId || card.guestDemoCleanupVersion() != expectedVersion) return false

        return !database.outboxDao().hasGuestDemoCleanupConflict(entry.workspaceId, card.cardId)
    }

    suspend fun loadPendingReviewEventPayloads(workspaceId: String): List<ReviewEventSyncPayload> {
        return database.outboxDao().loadPendingReviewEventOutboxEntries(workspaceId = workspaceId).map { entry ->
            val operation = decodeOutboxOperation(entry = entry)
            val payload = operation.payload
            require(payload is SyncOperationPayload.ReviewEvent) {
                "Pending review-event outbox entry '${entry.outboxEntryId}' has unexpected payload '${payload::class.java.simpleName}'."
            }
            payload.payload
        }
    }

    suspend fun deleteOutboxEntries(operationIds: List<String>) {
        if (operationIds.isEmpty()) {
            return
        }
        database.outboxDao().deleteOutboxEntries(operationIds = operationIds)
    }

    suspend fun markOutboxEntriesFailed(operationIds: List<String>, errorMessage: String) {
        if (operationIds.isEmpty()) {
            return
        }
        database.outboxDao().markOutboxEntriesFailed(operationIds = operationIds, errorMessage = errorMessage)
    }

    suspend fun countOutboxEntries(workspaceId: String): Int {
        val dao = database.outboxDao()
        val settings = preferencesStore.currentCloudSettings()
        val report = preferencesStore.observeReviewSyncWarning().value
        // Linked maintenance waits for deliverable writes. Guest retirement must drain even unsupported work.
        if (settings.cloudState == CloudAccountState.LINKED && report?.workspaceId == workspaceId &&
            report.forAccount(settings, preferencesStore.currentServerConfiguration().apiBaseUrl)?.unsupportedServer == true
        ) return dao.countSharedOutboxEntries(workspaceId)
        return dao.countOutboxEntriesForWorkspace(workspaceId)
    }

    suspend fun loadPendingLocalHotEntityKeysInTransaction(workspaceId: String): Set<PendingLocalHotEntityKey> {
        return database.outboxDao()
            .loadAllOutboxEntries(workspaceId = workspaceId)
            .mapNotNull(::pendingLocalHotEntityKey)
            .toSet()
    }

    internal suspend fun insertOutboxEntry(
        operationId: String,
        workspaceId: String,
        entityType: SyncEntityKind,
        entityId: String,
        action: SyncAction,
        clientUpdatedAtIso: String,
        payloadJson: String,
        affectsReviewSchedule: Boolean
    ) {
        preferencesStore.runWithLocalOutboxWritesAllowed {
            preferencesStore.cardMaintenanceAttemptStore.requireRefreshComplete(workspaceId = workspaceId)
            database.outboxDao().insertOutboxEntry(
                OutboxEntryEntity(
                    outboxEntryId = operationId,
                    workspaceId = workspaceId,
                    installationId = preferencesStore.currentCloudSettings().installationId,
                    entityType = entityType.toRemoteValue(),
                    entityId = entityId,
                    operationType = action.toRemoteValue(),
                    payloadJson = payloadJson,
                    clientUpdatedAtIso = clientUpdatedAtIso,
                    createdAtMillis = timeProvider.currentTimeMillis(),
                    affectsReviewSchedule = affectsReviewSchedule,
                    attemptCount = 0,
                    lastError = null
                )
            )
        }
    }
}

private fun OutboxEntryEntity.toPersistedEntry(): PersistedOutboxEntry {
    return PersistedOutboxEntry(
        operationId = outboxEntryId,
        workspaceId = workspaceId,
        createdAtMillis = createdAtMillis,
        attemptCount = attemptCount,
        lastError = lastError.orEmpty(),
        operation = decodeOutboxOperation(entry = this),
        cardAdditionOwner = JSONObject(payloadJson).optString(outboxCardAdditionOwnerKey).ifEmpty { null }
    )
}

private fun pendingLocalHotEntityKey(entry: OutboxEntryEntity): PendingLocalHotEntityKey? {
    if (entry.operationType == SyncAction.DELETE_GUEST_DEMO.toRemoteValue()) return null
    return parseSyncEntityType(entry.entityType).toPendingLocalHotEntityKey(entityId = entry.entityId)
}

internal fun CardEntity.isActiveUneditedGuestDemoCandidate(): Boolean {
    return deletedAtMillis == null && status == CardStatus.ACTIVE &&
        decodeCardMetadataJson(metadataJson = metadataJson).onboardingDemo?.wasEdited != true
}

internal fun CardEntity.guestDemoCleanupVersion(): SyncOperationPayload.GuestDemoCleanup? {
    if (!isActiveUneditedGuestDemoCandidate()) return null
    val operationId = lastSyncedOperationId?.takeIf(String::isNotEmpty) ?: return null
    return SyncOperationPayload.GuestDemoCleanup(
        expectedLastOperationId = operationId,
        expectedClientUpdatedAt = formatIsoTimestamp(updatedAtMillis)
    )
}

internal fun List<OutboxEntryEntity>.guideCreateRows(owners: Set<String>): List<OutboxEntryEntity> = if (owners.isEmpty()) emptyList() else filter { row ->
    row.entityType == "card" && row.operationType == "upsert" && JSONObject(row.payloadJson).let { payload ->
        payload.isNull("deletedAt") && payload.optString(outboxCardAdditionOwnerKey) in owners
    }
}

private fun List<OutboxEntryEntity>.withoutDeferredGuideWrites(guideCards: Set<String>): List<OutboxEntryEntity> {
    if (guideCards.isEmpty()) return this
    val deferredCards = guideCards.toMutableSet()
    var studyBlocked = false
    var settingsBlocked = false
    return filterNot { row ->
        val cardId = row.referencedCardId()
        val study = row.entityType == "study_action" || row.entityType == "study_undo"
        if (study && (studyBlocked || cardId in deferredCards)) {
            studyBlocked = true
            deferredCards.add(requireNotNull(cardId))
            if (row.entityType == "study_action" && row.studyEntry().payload is StudyAction.ReviewRating) {
                settingsBlocked = true
            }
        }
        cardId in deferredCards || (settingsBlocked && row.entityType == "workspace_scheduler_settings")
    }
}

private fun OutboxEntryEntity.referencedCardId(): String? = when (entityType) {
    "card", "review_deferral" -> entityId
    "review_event", "practice_answer", "study_action", "study_undo" -> JSONObject(payloadJson).getString("cardId")
    else -> null
}
