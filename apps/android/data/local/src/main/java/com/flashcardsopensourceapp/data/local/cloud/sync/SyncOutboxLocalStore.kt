package com.flashcardsopensourceapp.data.local.cloud.sync

import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.outboxCardAdditionOwnerKey
import com.flashcardsopensourceapp.data.local.cloud.wire.buildCardOutboxPayloadJson
import com.flashcardsopensourceapp.data.local.cloud.wire.buildDeckOutboxPayloadJson
import com.flashcardsopensourceapp.data.local.cloud.wire.buildGuestDemoCleanupPayloadJson
import com.flashcardsopensourceapp.data.local.cloud.wire.buildReviewEventOutboxPayloadJson
import com.flashcardsopensourceapp.data.local.cloud.wire.buildWorkspaceSchedulerSettingsOutboxPayloadJson
import com.flashcardsopensourceapp.data.local.cloud.wire.decodeOutboxOperation
import com.flashcardsopensourceapp.data.local.cloud.wire.outboxCardStatusOnlyKey
import com.flashcardsopensourceapp.data.local.cloud.wire.parseSyncEntityType
import com.flashcardsopensourceapp.data.local.cloud.wire.toRemoteValue
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.database.entities.DeckEntity
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceSchedulerSettingsEntity
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.cards.decodeCardMetadataJson
import com.flashcardsopensourceapp.data.local.model.sync.PersistedOutboxEntry
import com.flashcardsopensourceapp.data.local.model.sync.ReviewEventSyncPayload
import com.flashcardsopensourceapp.data.local.model.sync.SyncAction
import com.flashcardsopensourceapp.data.local.model.sync.SyncEntityType
import com.flashcardsopensourceapp.data.local.model.sync.SyncOperationPayload
import com.flashcardsopensourceapp.data.local.model.cloud.formatIsoTimestamp
import com.flashcardsopensourceapp.data.local.model.cloud.parseIsoTimestamp
import com.flashcardsopensourceapp.data.local.repository.shared.TimeProvider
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

internal data class ClaimedOutboxBatch(
    val entries: List<PersistedOutboxEntry>,
    val firstGuestDemoCleanupOperationIds: Set<String>,
    val hasDeferredGuideWrites: Boolean
)

internal class SyncOutboxLocalStore(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val timeProvider: TimeProvider
) {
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
        reviewScheduleCardDelta: Int?,
        cardAdditionOwner: String?
    ) {
        insertOutboxEntry(
            workspaceId = card.workspaceId,
            entityType = SyncEntityType.CARD,
            entityId = card.cardId,
            action = SyncAction.UPSERT,
            clientUpdatedAtIso = formatIsoTimestamp(card.updatedAtMillis),
            payloadJson = buildCardOutboxPayloadJson(
                card = card,
                tags = tags,
                status = status,
                reviewScheduleCardDelta = reviewScheduleCardDelta
            ).apply {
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
        insertOutboxEntry(
            workspaceId = settings.workspaceId,
            entityType = SyncEntityType.WORKSPACE_SCHEDULER_SETTINGS,
            entityId = settings.workspaceId,
            action = SyncAction.UPSERT,
            clientUpdatedAtIso = formatIsoTimestamp(settings.updatedAtMillis),
            payloadJson = buildWorkspaceSchedulerSettingsOutboxPayloadJson(settings = settings).toString(),
            affectsReviewSchedule = false
        )
    }

    suspend fun enqueueReviewEventAppend(reviewLog: ReviewLogEntity) {
        insertOutboxEntry(
            workspaceId = reviewLog.workspaceId,
            entityType = SyncEntityType.REVIEW_EVENT,
            entityId = reviewLog.reviewLogId,
            action = SyncAction.APPEND,
            clientUpdatedAtIso = formatIsoTimestamp(reviewLog.reviewedAtMillis),
            payloadJson = buildReviewEventOutboxPayloadJson(reviewLog = reviewLog).toString(),
            affectsReviewSchedule = false
        )
    }

    suspend fun loadOutboxEntries(workspaceId: String): List<PersistedOutboxEntry> {
        return database.outboxDao().loadOutboxEntries(workspaceId, outboxBatchLimit).map(OutboxEntryEntity::toPersistedEntry)
    }

    suspend fun claimOutboxPushBatch(
        workspaceId: String,
        retainedAcknowledgements: Set<String>,
        scope: OutboxPushScope,
        deferredGuideOwners: Set<String>
    ): ClaimedOutboxBatch {
        return database.withTransaction {
            val outboxDao = database.outboxDao()
            val entries = mutableListOf<PersistedOutboxEntry>()
            val firstCleanupIds = mutableSetOf<String>()
            val excludedIds = retainedAcknowledgements.toMutableSet()
            val rows = if (deferredGuideOwners.isEmpty()) null else outboxDao.loadAllOutboxEntries(workspaceId)
            val deferredCards = rows.orEmpty().guideCreateRows(deferredGuideOwners)
                .mapTo(mutableSetOf(), OutboxEntryEntity::entityId)
            val eligibleRows = rows?.filterNot { row -> row.referencedCardId() in deferredCards }
            while (entries.size < outboxBatchLimit) {
                val limit = outboxBatchLimit - entries.size + excludedIds.size
                val candidates = (eligibleRows?.take(limit) ?: when (scope) {
                    OutboxPushScope.REGULAR -> outboxDao.loadOutboxEntries(workspaceId, limit)
                    OutboxPushScope.CARD_REPLAY -> outboxDao.loadOutboxReplayPrefix(
                        workspaceId, limit, "\"$bootstrapCardReplayKey\":true"
                    )
                    OutboxPushScope.DISPATCHED_CARD_REPLAY -> outboxDao.loadOutboxReplayPrefix(
                        workspaceId, limit, "\"$dispatchedCardReplayKey\":true"
                    )
                }).filterNot { row -> row.outboxEntryId in excludedIds }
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
                    entries.add(entry)
                    excludedIds.add(entry.operationId)
                }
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

        return database.outboxDao().loadCardOutboxEntries(entry.workspaceId, listOf(card.cardId))
            .none { operation -> operation.operationType == SyncAction.UPSERT.toRemoteValue() }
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
        return database.outboxDao().countOutboxEntriesForWorkspace(workspaceId = workspaceId)
    }

    suspend fun loadPendingLocalHotEntityKeysInTransaction(workspaceId: String): Set<PendingLocalHotEntityKey> {
        return database.outboxDao()
            .loadAllOutboxEntries(workspaceId = workspaceId)
            .mapNotNull(::pendingLocalHotEntityKey)
            .toSet()
    }

    private suspend fun insertOutboxEntry(
        workspaceId: String,
        entityType: SyncEntityType,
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
                    outboxEntryId = UUID.randomUUID().toString(),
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

private fun OutboxEntryEntity.referencedCardId(): String? = when (entityType) {
    "card" -> entityId
    "review_event" -> JSONObject(payloadJson).getString("cardId")
    else -> null
}
