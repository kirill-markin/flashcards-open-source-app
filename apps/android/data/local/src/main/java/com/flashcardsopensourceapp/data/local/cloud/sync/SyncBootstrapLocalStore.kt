package com.flashcardsopensourceapp.data.local.cloud.sync

import android.util.Log
import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.cloud.wire.outboxContentOnlyKey
import com.flashcardsopensourceapp.data.local.model.cloud.formatIsoTimestamp
import com.flashcardsopensourceapp.data.local.model.cloud.parseIsoTimestamp
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.scheduling.makeDefaultWorkspaceSchedulerSettings
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.buildClientWorkspaceReplicaId
import com.flashcardsopensourceapp.data.local.repository.workspace.toWorkspaceSchedulerSettingsEntity
import com.flashcardsopensourceapp.data.local.model.review.StudyAction
import com.flashcardsopensourceapp.data.local.model.review.withSchedule
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.reviewModeOwnerForWorkspace
import com.flashcardsopensourceapp.data.local.cloud.BootstrapUpload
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
import com.flashcardsopensourceapp.data.local.model.media.managedAttachmentReferences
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

internal data class BootstrapPushBatch(
    val entries: JSONArray,
    val createOperationIds: List<String>,
    val attempt: String,
    val hasCardsOrDecks: Boolean,
    val isDefaultSettingsOnly: Boolean
)

// A single saved nonce can identify any surviving row from this atomic bootstrap, even on a later page.
internal fun bootstrapOperationId(attempt: String, type: SyncEntityType, id: String): String =
    UUID.nameUUIDFromBytes("$attempt:${type.name}:$id".toByteArray()).toString()

internal data class ReviewHistoryImportBatch(
    val events: JSONArray,
    val deferredHistoryCardIds: Set<String>,
    val replayOperationIds: Set<String>,
    val ownershipCardId: String?
) {
    val deferredCardIds: Set<String>
        get() = ownershipCardId?.let { setOf(it) } ?: deferredHistoryCardIds
}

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
    private suspend fun pendingStudy(workspaceId: String): List<OutboxEntryEntity> {
        val dao = database.studyDao()
        val count = dao.pendingCount(workspaceId)
        if (count == 0) return emptyList()
        val owner = preferencesStore.reviewModeOwnerForWorkspace(database, workspaceId)
        val rows = dao.writes(owner, workspaceId)
        check(rows.size == count) { "Cannot bootstrap '$workspaceId' with study writes from another owner." }
        return rows
    }

    suspend fun buildBootstrapPushBatch(
        workspaceId: String, deferredGuideOwners: Set<String>, remoteEntries: List<RemoteBootstrapEntry>, retryNonce: String?
    ): BootstrapPushBatch = database.withTransaction {
        database.studyDao().confirmedReviewCancellation(workspaceId)?.let { id ->
            error("Cannot bootstrap an empty workspace '$workspaceId' without the cancellation of Review '$id'.")
        }
        val attempt = retryNonce ?: UUID.randomUUID().toString()
        val entries = JSONArray()
        val cards = database.cardDao().observeCardsWithRelations().first()
        val rows = database.outboxDao().loadAllOutboxEntries(workspaceId)
        val deferredCards = rows.guideCreateRows(deferredGuideOwners).mapTo(mutableSetOf(), OutboxEntryEntity::entityId)
        val additions = findCardAdditions(rows, dispatchedCreateIds = null)
        val liveCreateOperationIds = mutableListOf<String>()
        markBootstrapReplay(additions.replayTombstones)
        val replayCardIds = additions.replayTombstones.mapTo(mutableSetOf(), OutboxEntryEntity::entityId)
        val study = pendingStudy(workspaceId)
        val studyCards = study.mapTo(mutableSetOf()) { it.studyEntry().payload.cardId }
        // Keep the original creation before all edits, holds, grades and deletions in the ordinary outbox.
        val queuedCreates = rows.filter { row ->
            row.entityType == "card" && row.operationType == "upsert" && row.entityId in studyCards &&
                JSONObject(row.payloadJson).let {
                    !it.optBoolean(outboxContentOnlyKey) && !isStatusOnlyCardOutboxPayload(it) &&
                        it.optString("createdAt") == row.clientUpdatedAtIso && it.isNull("deletedAt")
                }
        }.mapTo(mutableSetOf(), OutboxEntryEntity::entityId)
        val bases = study.mapNotNull { row ->
            val grade = row.studyEntry().payload as? StudyAction.ReviewRating ?: return@mapNotNull null
            grade.cardId to row.gradeBasis()
        }.asReversed().toMap()
        val inactiveEdits = rows.filter { row ->
            row.entityType == "card" && row.entityId in studyCards && JSONObject(row.payloadJson).let {
                !it.isNull("deletedAt") || it.optString("status") == CardStatus.SUSPENDED.wireValue
            }
        }.groupBy(OutboxEntryEntity::entityId)
        cards.map { row ->
            val basis = bases[row.card.cardId]
            val original = if (basis == null) row.card else row.card.withSchedule(basis)
            // A bootstrap snapshot must not suspend or delete a card ahead of its queued study actions.
            val card = if (original.cardId in studyCards && original.cardId !in queuedCreates &&
                (original.status == CardStatus.SUSPENDED || original.deletedAtMillis != null)
            ) {
                val edits = inactiveEdits[original.cardId].orEmpty()
                check(edits.isNotEmpty() && (original.deletedAtMillis == null ||
                    edits.any { !JSONObject(it.payloadJson).isNull("deletedAt") })
                ) { "Cannot verify the queued suspension or deletion of study card '${original.cardId}'." }
                original.copy(
                    status = CardStatus.ACTIVE, deletedAtMillis = null,
                    updatedAtMillis = parseIsoTimestamp(edits.first().clientUpdatedAtIso) - 1
                )
            } else original
            toCardSummary(row.copy(card = card))
        }
            .filter { card -> card.workspaceId == workspaceId }
            .forEach { card ->
                // Inserting a tombstone here would prevent the queued live insert from earning completion.
                if (card.cardId in deferredCards || card.cardId in queuedCreates ||
                    (card.deletedAtMillis != null && card.cardId in replayCardIds)
                ) return@forEach
                entries.put(
                    buildCardBootstrapEntryJson(
                        card = card,
                        lastOperationId = bootstrapOperationId(attempt, SyncEntityType.CARD, card.cardId)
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
                        lastOperationId = bootstrapOperationId(attempt, SyncEntityType.DECK, deck.deckId)
                    )
                )
            }

        // Settings alone leave the destination empty and cannot establish ownership.
        val hasCardsOrDecks = entries.length() > 0
        val settings = database.workspaceSchedulerSettingsDao().loadWorkspaceSchedulerSettings(workspaceId = workspaceId)
        if (study.any { it.entityType == "study_action" && it.studyEntry().payload is StudyAction.ReviewRating }) {
            val owner = preferencesStore.reviewModeOwnerForWorkspace(database, workspaceId)
            val dao = database.outboxDao()
            val replay = prepareGradeSettings(workspaceId, remoteEntries, dao.schedulerReplay(workspaceId, owner))
            if (replay.rebased.isNotEmpty()) dao.updateOutboxEntries(replay.rebased)
            replay.initial?.let { entries.put(it) }
        } else if (settings != null) {
            entries.put(
                buildWorkspaceSchedulerSettingsBootstrapEntryJson(
                    workspaceId = workspaceId,
                    settings = settings,
                    lastOperationId = UUID.randomUUID().toString()
                )
            )
        }

        val isDefaultSettingsOnly = !hasCardsOrDecks && settings != null && study.isEmpty() &&
            database.outboxDao().countOutboxEntriesForWorkspace(workspaceId) == 0 &&
            database.reviewLogDao().countReviewLogs(workspaceId) == 0 &&
            settings.updatedAtMillis == database.workspaceDao().loadWorkspaceById(workspaceId)?.createdAtMillis &&
            settings == toWorkspaceSchedulerSettingsEntity(
                makeDefaultWorkspaceSchedulerSettings(workspaceId, settings.updatedAtMillis)
            )
        BootstrapPushBatch(entries, liveCreateOperationIds, attempt, hasCardsOrDecks, isDefaultSettingsOnly)
    }

    suspend fun hasPendingCardReplay(workspaceId: String): Boolean =
        database.outboxDao().hasBootstrapCardReplay(workspaceId, "\"$bootstrapCardReplayKey\":true")

    suspend fun hasDispatchedCardReplay(workspaceId: String): Boolean =
        database.outboxDao().hasBootstrapCardReplay(workspaceId, "\"$dispatchedCardReplayKey\":true")

    suspend fun hasReferencedFailedUpload(workspaceId: String): Boolean {
        val uploads = database.mediaTransferDao().loadMediaTransfersForWorkspace(workspaceId)
            .filter { it.kind == MediaTransferKind.UPLOAD.wireKey }
        val failures = uploads.filter { it.status == MediaTransferStatus.FAILED.wireKey }.groupBy { it.mediaAssetId }
        if (failures.isEmpty()) return false

        val successes = uploads.filter { it.status == MediaTransferStatus.SUCCEEDED.wireKey }
            .groupBy { it.mediaAssetId to it.sha256 }
        val assets = database.mediaAssetDao()
        for (card in assets.loadAttachmentCards(workspaceId)) {
            val references = managedAttachmentReferences(card.frontText) + managedAttachmentReferences(card.backText)
            for (reference in references) {
                val id = reference.mediaAssetId
                val failed = failures[id] ?: continue
                val asset = assets.loadMediaAsset(id) ?: return true
                if (asset.workspaceId != workspaceId) return true
                if (asset.deletedAtMillis != null) continue

                val succeededAt = successes[id to asset.sha256]?.maxOfOrNull { it.updatedAtMillis } ?: return true
                if (failed.any { it.sha256 != asset.sha256 || it.updatedAtMillis >= succeededAt }) return true
            }
        }
        return false
    }

    suspend fun hasPendingMediaUploads(workspaceId: String): Boolean =
        pendingUploadMediaTransferStatuses.any { status ->
            database.mediaTransferDao().loadNextMediaTransferAttemptAtMillis(
                workspaceId, MediaTransferKind.UPLOAD.wireKey, status
            ) != null
        }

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

    private suspend fun markBootstrapReplay(rows: List<OutboxEntryEntity>) {
        for (row in rows) {
            val payload = JSONObject(row.payloadJson)
            if (!payload.optBoolean(bootstrapCardReplayKey)) {
                database.outboxDao().updateOutboxPayload(
                    row.outboxEntryId, payload.put(bootstrapCardReplayKey, true).toString()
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
        scope: ReviewSyncScope,
        confirmedCardIds: Set<String>,
        deferredGuideOwners: Set<String>,
        retryCardIds: Set<String>?
    ): ReviewHistoryImportBatch = database.withTransaction {
        val workspaceId = scope.workspaceId
        val rows = database.outboxDao().loadAllOutboxEntries(workspaceId)
        val heldCards = rows.guideCreateRows(deferredGuideOwners).mapTo(mutableSetOf(), OutboxEntryEntity::entityId)
        val studyIds = pendingStudy(workspaceId).filter { it.entityType == "study_action" }
            .mapTo(mutableSetOf(), OutboxEntryEntity::entityId)
        val logs = database.reviewLogDao().loadReviewLogs(workspaceId).filterNot { it.reviewLogId in studyIds }
        val batch = selectReviewHistoryImportBatch(
            rows, logs, confirmedCardIds, heldCards, retryCardIds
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
        // Pending grades are absent from history. Keep the first create ahead of them until its
        // receipt proves ownership, without marking a held, unsent create as dispatched.
        if (retryCardIds == null && batch.deferredCardIds.isEmpty() &&
            preferencesStore.bootstrapUpload(scope.bootstrapScope()) != BootstrapUpload.Acknowledged
        ) {
            val first = rows.firstOrNull { row ->
                row.entityType == "card" && row.operationType == "upsert" && JSONObject(row.payloadJson).let {
                    !it.optBoolean(outboxContentOnlyKey) && !isStatusOnlyCardOutboxPayload(it) && it.isNull("deletedAt")
                }
            }
            if (first != null) {
                if (studyIds.isNotEmpty()) markBootstrapReplay(listOf(first))
                return@withTransaction batch.copy(ownershipCardId = first.entityId)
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
            // Before migration 22→23 a null time zone was omitted. Push accepts both wire forms.
            if (reviewLog.reviewedTimeZone == null && !append.has("reviewedTimeZone")) expected.remove("reviewedTimeZone")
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
    return ReviewHistoryImportBatch(events, deferredCardIds, replayOperationIds, ownershipCardId = null)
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

private data class GradeSettingsReplay(val initial: JSONObject?, val rebased: List<OutboxEntryEntity>)

// An empty destination cannot have accepted grades. Nonempty retries must replay the
// original operations even when the server already reflects a later settings edit.
private fun prepareGradeSettings(
    workspace: String, remoteEntries: List<RemoteBootstrapEntry>, replay: List<OutboxEntryEntity>
): GradeSettingsReplay {
    val remote = checkNotNull(remoteEntries.singleOrNull {
        it.entityType == SyncEntityType.WORKSPACE_SCHEDULER_SETTINGS && it.entityId == workspace && it.action == "upsert"
    }) { "Cannot verify scheduler settings before uploading offline grades to '$workspace'." }.payload
    var effective = parseSchedulerSettings(workspace, remote, "bootstrap.settings")
    // The system replica uses the same hash with the actor kind and key in place of installation ID.
    val seed = remote.optString("lastOperationId") == "bootstrap-workspace-$workspace" &&
        remote.optString("lastModifiedByReplicaId") == buildClientWorkspaceReplicaId(workspace, "workspace_seed:workspace-seed") &&
        effective == toWorkspaceSchedulerSettingsEntity(makeDefaultWorkspaceSchedulerSettings(workspace, effective.updatedAtMillis))
    check(replay.any { it.entityType == "study_action" }) { "Missing pending grades for '$workspace'." }
    var bootstrap: JSONObject? = null
    val changed = mutableListOf<OutboxEntryEntity>()
    for ((index, row) in replay.withIndex()) {
        val payload = JSONObject(row.payloadJson)
        if (row.entityType == "workspace_scheduler_settings") {
            val original = parseIsoTimestamp(row.clientUpdatedAtIso)
            val version = if (seed) maxOf(original, effective.updatedAtMillis + 1) else original
            if (version != original) {
                changed.add(row.copy(clientUpdatedAtIso = formatIsoTimestamp(version)))
            }
            if (version >= effective.updatedAtMillis) {
                val next = parseSchedulerSettings(
                    workspace, payload.put("clientUpdatedAt", formatIsoTimestamp(version)), "outbox.settings"
                )
                check(version > effective.updatedAtMillis || next == effective) {
                    "Ambiguous scheduler settings version for '${row.outboxEntryId}' in '$workspace'. Pending work retained."
                }
                effective = next
            }
            continue
        }
        val settings = checkNotNull(payload.optJSONObject(gradeSettingsKey)) {
            "Missing scheduler settings for offline grade '${row.outboxEntryId}' in '$workspace'. Pending work retained."
        }
        val basis = parseSchedulerSettings(workspace, settings, "grade.settings")
        if (basis.copy(updatedAtMillis = effective.updatedAtMillis) == effective) continue
        check(index == 0 && (seed || basis.updatedAtMillis > effective.updatedAtMillis)) {
            "Scheduler settings in '$workspace' conflict with offline grade '${row.outboxEntryId}'. Pending work retained."
        }
        effective = basis.copy(updatedAtMillis = maxOf(basis.updatedAtMillis, effective.updatedAtMillis + 1))
        bootstrap = buildWorkspaceSchedulerSettingsBootstrapEntryJson(
            workspace, effective, UUID.nameUUIDFromBytes("settings:${row.outboxEntryId}".toByteArray()).toString()
        )
    }
    return GradeSettingsReplay(bootstrap, changed)
}
