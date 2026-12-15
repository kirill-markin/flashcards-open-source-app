package com.flashcardsopensourceapp.data.local.cloud.sync

import android.util.Log
import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.outboxCardAdditionOwnerKey
import com.flashcardsopensourceapp.data.local.model.cards.CardCreationKind
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewDeferralEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.database.entities.MediaAssetEntity
import com.flashcardsopensourceapp.data.local.database.entities.MediaBlobCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.MediaTransferQueueEntity
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapEntry
import com.flashcardsopensourceapp.data.local.cloud.wire.buildCardBootstrapEntryJson
import com.flashcardsopensourceapp.data.local.cloud.wire.buildDeckBootstrapEntryJson
import com.flashcardsopensourceapp.data.local.cloud.wire.buildReviewEventOutboxPayloadJson
import com.flashcardsopensourceapp.data.local.cloud.wire.buildReviewHistoryImportEventJson
import com.flashcardsopensourceapp.data.local.cloud.wire.buildWorkspaceSchedulerSettingsBootstrapEntryJson
import com.flashcardsopensourceapp.data.local.cloud.wire.isStatusOnlyCardOutboxPayload
import com.flashcardsopensourceapp.data.local.cloud.wire.toCardSummary
import com.flashcardsopensourceapp.data.local.model.media.MediaTransferKind
import com.flashcardsopensourceapp.data.local.model.media.MediaTransferStatus
import com.flashcardsopensourceapp.data.local.model.media.managedMediaAssetIdsReferencedByCardText
import com.flashcardsopensourceapp.data.local.model.media.normalizeMediaSha256
import com.flashcardsopensourceapp.data.local.model.sync.SyncEntityType
import com.flashcardsopensourceapp.data.local.repository.shared.TimeProvider
import kotlinx.coroutines.flow.first
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

private const val bootstrapMediaUploadLogTag: String = "FlashcardsBootstrapMedia"

/**
 * Only an upload that has not finished yet makes a new bootstrap upload
 * redundant. A `succeeded` row deliberately does not count: after a workspace
 * fork it describes an upload made under the source workspace and source media
 * asset id, so the destination workspace still has to register the asset.
 * Mirrors the iOS `.pendingOnly` policy in
 * `apps/ios/Flashcards/Flashcards/Database/MediaTransferStore/MediaTransferStore.swift`.
 */
private val pendingUploadMediaTransferStatuses: List<String> = listOf(
    MediaTransferStatus.QUEUED.wireKey,
    MediaTransferStatus.IN_PROGRESS.wireKey
)

internal data class PendingLocalHotEntityKey(
    val entityType: SyncEntityType,
    val entityId: String
)

internal data class BootstrapApplyResult(
    val skippedHotRows: Boolean,
    val appliedHotEntityKeys: Set<PendingLocalHotEntityKey>
)

internal const val bootstrapCardReplayKey = "_localBootstrapCardReplay"
internal const val dispatchedCardReplayKey = "_localDispatchedCardReplay"
internal const val dispatchedCardCreateKey = "_localDispatchedCardCreate"

internal data class BootstrapPushBatch(val entries: JSONArray, val createOperationIds: List<String>)

internal data class ReviewHistoryImportBatch(
    val events: JSONArray,
    val deferredCardIds: Set<String>,
    val replayOperationIds: Set<String>
)

private data class BootstrapCardAdditions(
    val pendingCreates: Map<String, String>,
    val replayTombstones: List<OutboxEntryEntity>
)

internal class SyncBootstrapLocalStore(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val outboxLocalStore: SyncOutboxLocalStore,
    private val hotStateLocalStore: SyncHotStateLocalStore,
    private val timeProvider: TimeProvider
) {
    /**
     * Media assets are registered remotely only through the media-assets upload
     * API, and sync replication rejects `media_asset` writes outright, so the
     * bootstrap entries here stay limited to cards, decks and workspace
     * scheduler settings. Mirrors `loadHotBootstrapEntries` in
     * `apps/ios/Flashcards/Flashcards/Database/LocalDatabase/Sync/LocalDatabase+Sync.swift`.
     */
    suspend fun buildBootstrapPushBatch(workspaceId: String, deferredGuideOwners: Set<String>): BootstrapPushBatch = database.withTransaction {
        val entries = JSONArray()
        val cards = database.cardDao().observeCardsWithRelations().first()
        val rows = database.outboxDao().loadAllOutboxEntries(workspaceId)
        val deferredCards = rows.guideCreateRows(deferredGuideOwners).mapTo(mutableSetOf(), OutboxEntryEntity::entityId)
        val additions = findCardAdditions(rows, dispatchedCreateIds = null)
        val liveCreateOperationIds = mutableListOf<String>()
        markBootstrapReplayTombstones(additions.replayTombstones)
        val replayCardIds = additions.replayTombstones.mapTo(mutableSetOf(), OutboxEntryEntity::entityId)
        cards.map(::toCardSummary)
            .filter { card -> card.workspaceId == workspaceId }
            .forEach { card ->
                // Inserting a tombstone here would prevent the queued live insert from earning completion.
                if (card.cardId in deferredCards ||
                    (card.deletedAtMillis != null && card.cardId in replayCardIds)
                ) return@forEach
                entries.put(
                    buildCardBootstrapEntryJson(
                        card = card,
                        lastOperationId = UUID.randomUUID().toString()
                    ).apply {
                        val createOperationId = additions.pendingCreates[card.cardId]
                        if (createOperationId != null && card.deletedAtMillis == null &&
                            card.metadata.creationKind == CardCreationKind.USER_ADDED && card.metadata.onboardingDemo == null
                        ) {
                            put("pendingUserAddition", true)
                            liveCreateOperationIds.add(createOperationId)
                        }
                    }
                )
            }

        database.deckDao().observeDecks().first()
            .filter { deck -> deck.workspaceId == workspaceId && deck.deletedAtMillis == null }
            .forEach { deck ->
                entries.put(
                    buildDeckBootstrapEntryJson(
                        deck = deck,
                        lastOperationId = UUID.randomUUID().toString()
                    )
                )
            }

        val settings = database.workspaceSchedulerSettingsDao().loadWorkspaceSchedulerSettings(workspaceId = workspaceId)
        if (settings != null) {
            entries.put(
                buildWorkspaceSchedulerSettingsBootstrapEntryJson(
                    workspaceId = workspaceId,
                    settings = settings,
                    lastOperationId = UUID.randomUUID().toString()
                )
            )
        }

        BootstrapPushBatch(entries, liveCreateOperationIds)
    }

    suspend fun hasPendingCardReplay(workspaceId: String): Boolean =
        database.outboxDao().hasBootstrapCardReplay(workspaceId, "\"$bootstrapCardReplayKey\":true")

    suspend fun hasDispatchedCardReplay(workspaceId: String): Boolean =
        database.outboxDao().hasBootstrapCardReplay(workspaceId, "\"$dispatchedCardReplayKey\":true")

    /**
     * Queues a media-assets upload for every asset the workspace's active cards
     * still reference, so a workspace bootstrapped into an empty remote — most
     * notably one forked from a guest workspace at sign-in — registers its
     * images through the upload API that the bootstrap entries cannot carry.
     * Mirrors `prepareReferencedMediaAssetUploadsForHotBootstrap` in
     * `apps/ios/Flashcards/Flashcards/Database/LocalDatabase/Sync/LocalDatabase+Sync.swift`.
     */
    suspend fun prepareReferencedMediaAssetUploads(workspaceId: String) {
        val referencedMediaAssetIds: List<String> = database.cardDao().loadCards(workspaceId = workspaceId)
            .filter { card -> card.deletedAtMillis == null }
            .flatMapTo(destination = mutableSetOf()) { card ->
                managedMediaAssetIdsReferencedByCardText(
                    frontText = card.frontText,
                    backText = card.backText
                )
            }
            .sorted()
        if (referencedMediaAssetIds.isEmpty()) {
            return
        }

        database.withTransaction {
            val mediaAssetsById: Map<String, MediaAssetEntity> = database.mediaAssetDao()
                .loadMediaAssets(workspaceId = workspaceId)
                .associateBy { mediaAsset -> mediaAsset.mediaAssetId }
            referencedMediaAssetIds.forEach { mediaAssetId ->
                enqueueReferencedMediaAssetUpload(
                    workspaceId = workspaceId,
                    mediaAssetId = mediaAssetId,
                    mediaAsset = mediaAssetsById[mediaAssetId]
                )
            }
        }
    }

    private suspend fun enqueueReferencedMediaAssetUpload(
        workspaceId: String,
        mediaAssetId: String,
        mediaAsset: MediaAssetEntity?
    ) {
        if (mediaAsset == null || mediaAsset.deletedAtMillis != null) {
            logSkippedReferencedMediaAssetUpload(
                workspaceId = workspaceId,
                mediaAssetId = mediaAssetId,
                reason = if (mediaAsset == null) "missingLocalMediaAsset" else "deletedMediaAsset"
            )
            return
        }

        val sha256: String = normalizeMediaSha256(rawSha256 = mediaAsset.sha256)
        val mediaBlobCache: MediaBlobCacheEntity? = database.mediaTransferDao().loadMediaBlobCache(sha256 = sha256)
        if (mediaBlobCache == null) {
            logSkippedReferencedMediaAssetUpload(
                workspaceId = workspaceId,
                mediaAssetId = mediaAssetId,
                reason = "missingLocalMediaBlob"
            )
            return
        }
        val hasPendingUpload: Boolean = database.mediaTransferDao().hasMediaTransferForMediaAsset(
            workspaceId = workspaceId,
            mediaAssetId = mediaAssetId,
            sha256 = sha256,
            kind = MediaTransferKind.UPLOAD.wireKey,
            statuses = pendingUploadMediaTransferStatuses
        )
        if (hasPendingUpload) {
            return
        }

        val nowMillis: Long = timeProvider.currentTimeMillis()
        database.mediaTransferDao().upsertMediaTransfer(
            mediaTransfer = MediaTransferQueueEntity(
                transferId = UUID.randomUUID().toString(),
                workspaceId = workspaceId,
                mediaAssetId = mediaAssetId,
                kind = MediaTransferKind.UPLOAD.wireKey,
                status = MediaTransferStatus.QUEUED.wireKey,
                sha256 = sha256,
                mimeType = mediaAsset.mimeType,
                sizeBytes = mediaAsset.sizeBytes,
                localRelativePath = mediaBlobCache.localRelativePath,
                attemptCount = 0,
                nextAttemptAtMillis = nowMillis,
                lastError = null,
                createdAtMillis = nowMillis,
                updatedAtMillis = nowMillis
            )
        )
    }

    suspend fun recordDispatchedCardCreates(workspaceId: String, createOperationIds: List<String>) {
        if (createOperationIds.isEmpty()) return
        val dao = database.outboxDao()
        val creates = dao.loadOutboxEntriesByIds(workspaceId, createOperationIds)
        for (create in creates) {
            val payload = JSONObject(create.payloadJson)
            if (!payload.optBoolean(dispatchedCardCreateKey)) {
                dao.updateOutboxPayload(create.outboxEntryId, payload.put(dispatchedCardCreateKey, true).toString())
            }
        }
        // A delete can already be queued when the create is claimed for its first dispatch.
        val cardRows = dao.loadCardOutboxEntries(workspaceId, creates.map(OutboxEntryEntity::entityId).distinct())
        val tombstones = findCardAdditions(cardRows, creates.map(OutboxEntryEntity::outboxEntryId).toSet()).replayTombstones
        for (tombstone in tombstones) {
            val payload = JSONObject(tombstone.payloadJson)
            if (!payload.optBoolean(dispatchedCardReplayKey)) {
                dao.updateOutboxPayload(
                    tombstone.outboxEntryId,
                    payload.put(bootstrapCardReplayKey, true).put(dispatchedCardReplayKey, true).toString()
                )
            }
        }
    }

    private suspend fun markBootstrapReplayTombstones(tombstones: List<OutboxEntryEntity>) {
        for (tombstone in tombstones) {
            val payload = JSONObject(tombstone.payloadJson)
            if (!payload.optBoolean(bootstrapCardReplayKey)) {
                database.outboxDao().updateOutboxPayload(
                    tombstone.outboxEntryId, payload.put(bootstrapCardReplayKey, true).toString()
                )
            }
        }
    }

    private fun findCardAdditions(
        rows: List<OutboxEntryEntity>, dispatchedCreateIds: Set<String>?
    ): BootstrapCardAdditions {
        val pendingCreates = mutableMapOf<String, String>()
        val replayTombstones = mutableListOf<OutboxEntryEntity>()
        for (entry in rows) {
            if (entry.entityType != "card" || entry.operationType != "upsert") continue
            val payload = JSONObject(entry.payloadJson)
            if (payload.isNull("deletedAt") &&
                (dispatchedCreateIds == null || entry.outboxEntryId in dispatchedCreateIds) &&
                preferencesStore.ownsPendingCardAddition(payload.optString(outboxCardAdditionOwnerKey))
            ) {
                pendingCreates.putIfAbsent(entry.entityId, entry.outboxEntryId)
            } else if (!payload.isNull("deletedAt") &&
                (entry.entityId in pendingCreates ||
                    (dispatchedCreateIds == null && payload.optBoolean(bootstrapCardReplayKey)))
            ) {
                replayTombstones.add(entry)
            }
        }
        return BootstrapCardAdditions(pendingCreates, replayTombstones)
    }

    suspend fun buildReviewHistoryImportBatch(
        workspaceId: String,
        confirmedCardIds: Set<String>,
        deferredGuideOwners: Set<String>,
        retryCardIds: Set<String>?
    ): ReviewHistoryImportBatch = database.withTransaction {
        val rows = database.outboxDao().loadAllOutboxEntries(workspaceId)
        val heldCards = rows.guideCreateRows(deferredGuideOwners).mapTo(mutableSetOf(), OutboxEntryEntity::entityId)
        val batch = selectReviewHistoryImportBatch(
            rows, database.reviewLogDao().loadReviewLogs(workspaceId), confirmedCardIds, heldCards, retryCardIds
        )
        // The workspace can be replaced as soon as its last replay marker is acknowledged.
        // Persist ownership before excluding these events from the import.
        for (row in rows) {
            if (row.outboxEntryId !in batch.replayOperationIds) continue
            val payload = JSONObject(row.payloadJson)
            if (!payload.optBoolean(dispatchedCardReplayKey)) {
                database.outboxDao().updateOutboxPayload(
                    row.outboxEntryId,
                    payload.put(bootstrapCardReplayKey, true).put(dispatchedCardReplayKey, true).toString()
                )
            }
        }
        batch
    }

    suspend fun applyBootstrapEntries(
        workspaceId: String,
        entries: List<RemoteBootstrapEntry>,
        reviewOwner: String?
    ): BootstrapApplyResult {
        return database.withTransaction {
            val pendingLocalHotEntityKeys = if (entries.any { it.entityType is SyncEntityType }) {
                outboxLocalStore.loadPendingLocalHotEntityKeysInTransaction(workspaceId)
            } else emptySet()
            val appliedHotEntityKeys: MutableSet<PendingLocalHotEntityKey> = mutableSetOf()
            var skippedHotRows = false
            val deferrals = mutableListOf<ReviewDeferralEntity>()
            entries.forEachIndexed { index, entry ->
                val entryHotEntityKey: PendingLocalHotEntityKey? = entry.toPendingLocalHotEntityKey()
                if (entryHotEntityKey != null && entryHotEntityKey in pendingLocalHotEntityKeys) {
                    // Pending outbox rows are the local source of truth until the push phase drains them.
                    skippedHotRows = true
                    return@forEachIndexed
                }
                hotStateLocalStore.applyHotPayloadInTransaction(
                    workspaceId = workspaceId,
                    entry = entry,
                    reviewOwner = reviewOwner,
                    fieldPath = "bootstrap.entries[$index].payload"
                )?.let(deferrals::add)
                if (entryHotEntityKey != null) {
                    appliedHotEntityKeys += entryHotEntityKey
                }
            }
            outboxLocalStore.reconcileDeferralReplays(deferrals)
            BootstrapApplyResult(
                skippedHotRows = skippedHotRows,
                appliedHotEntityKeys = appliedHotEntityKeys
            )
        }
    }

    suspend fun hasPendingLocalHotRowsForAppliedBootstrapKeys(
        workspaceId: String,
        appliedHotEntityKeys: Set<PendingLocalHotEntityKey>
    ): Boolean {
        if (appliedHotEntityKeys.isEmpty()) {
            return false
        }

        return database.withTransaction {
            outboxLocalStore.loadPendingLocalHotEntityKeysInTransaction(workspaceId = workspaceId)
                .any { pendingHotEntityKey -> pendingHotEntityKey in appliedHotEntityKeys }
        }
    }
}

internal fun selectReviewHistoryImportBatch(
    rows: List<OutboxEntryEntity>,
    reviewLogs: List<ReviewLogEntity>,
    confirmedCardIds: Set<String>,
    heldCards: Set<String>,
    retryCardIds: Set<String>?
): ReviewHistoryImportBatch {
    val pendingCards = mutableMapOf<String, String>()
    val orderedAppends = mutableMapOf<String, Pair<String, JSONObject>>()
    val reviewScheduleOperations = mutableMapOf<String, String>()
    for ((index, row) in rows.withIndex()) {
        when {
            row.entityType == "card" && row.operationType == "upsert" -> {
                if (!isStatusOnlyCardOutboxPayload(JSONObject(row.payloadJson))) {
                    pendingCards.putIfAbsent(row.entityId, row.outboxEntryId)
                }
            }
            row.entityType == "review_event" && row.operationType == "append" -> {
                val payload = JSONObject(row.payloadJson)
                val cardId = payload.getString("cardId")
                if ((cardId in pendingCards || cardId in confirmedCardIds) &&
                    row.clientUpdatedAtIso == payload.getString("reviewedAtClient")
                ) {
                    orderedAppends[row.entityId] = row.outboxEntryId to payload
                    // A local rating enqueues its append and updated card consecutively in one transaction.
                    val schedule = rows.getOrNull(index + 1)
                    if (schedule != null && schedule.entityType == "card" && schedule.operationType == "upsert" &&
                        schedule.entityId == cardId && schedule.affectsReviewSchedule &&
                        JSONObject(schedule.payloadJson).optString("fsrsLastReviewedAt") == row.clientUpdatedAtIso
                    ) {
                        reviewScheduleOperations[row.entityId] = schedule.outboxEntryId
                    }
                }
            }
        }
    }

    val events = JSONArray()
    val deferredCardIds = mutableSetOf<String>()
    val replayOperationIds = mutableSetOf<String>()
    for (reviewLog in reviewLogs) {
        val cardId = reviewLog.cardId
        if (retryCardIds != null && cardId !in retryCardIds) continue
        val queuedAppend = orderedAppends[reviewLog.reviewLogId]
        if (queuedAppend != null) {
            val (operationId, append) = queuedAppend
            val expected = buildReviewEventOutboxPayloadJson(reviewLog)
            // Ordinary push owns exact appends and stamps their server receipt time.
            if (expected.keys().asSequence().all { append.opt(it) == expected.opt(it) }) {
                replayOperationIds.add(operationId)
                reviewScheduleOperations[reviewLog.reviewLogId]?.let(replayOperationIds::add)
                continue
            }
        }
        val needsParent = cardId in heldCards || (cardId in pendingCards && cardId !in confirmedCardIds)
        if (needsParent) {
            deferredCardIds.add(cardId)
            pendingCards[cardId]?.let(replayOperationIds::add)
        } else {
            events.put(buildReviewHistoryImportEventJson(reviewLog))
        }
    }
    return ReviewHistoryImportBatch(events, deferredCardIds, replayOperationIds)
}

private fun logSkippedReferencedMediaAssetUpload(
    workspaceId: String,
    mediaAssetId: String,
    reason: String
) {
    Log.w(
        bootstrapMediaUploadLogTag,
        "outcome=skippedReferencedMediaAssetUpload workspaceId=$workspaceId " +
            "mediaAssetId=$mediaAssetId reason=$reason"
    )
}

internal fun RemoteBootstrapEntry.toPendingLocalHotEntityKey(): PendingLocalHotEntityKey? {
    // A personal hot key is opaque. Its pending version is checked by payload.cardId and owner.
    return (entityType as? SyncEntityType)?.toPendingLocalHotEntityKey(entityId)
}

internal fun SyncEntityType.toPendingLocalHotEntityKey(entityId: String): PendingLocalHotEntityKey? {
    return when (this) {
        SyncEntityType.CARD,
        SyncEntityType.DECK,
        SyncEntityType.WORKSPACE_SCHEDULER_SETTINGS,
        SyncEntityType.MEDIA_ASSET -> PendingLocalHotEntityKey(
            entityType = this,
            entityId = entityId
        )

        SyncEntityType.REVIEW_EVENT -> null
    }
}
