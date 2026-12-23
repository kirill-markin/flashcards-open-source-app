package com.flashcardsopensourceapp.data.local.cloud.sync

import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.cloud.wire.outboxContentOnlyKey
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.database.entities.CardTagEntity
import com.flashcardsopensourceapp.data.local.database.entities.DeckEntity
import com.flashcardsopensourceapp.data.local.database.entities.MediaAssetEntity
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewDeferralEntity
import com.flashcardsopensourceapp.data.local.database.entities.TagEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceSchedulerSettingsEntity
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapEntry
import com.flashcardsopensourceapp.data.local.cloud.wire.CloudContractMismatchException
import com.flashcardsopensourceapp.data.local.cloud.wire.isStatusOnlyCardOutboxPayload
import com.flashcardsopensourceapp.data.local.cloud.wire.legacyEffortTag
import com.flashcardsopensourceapp.data.local.cloud.wire.optCloudDoubleOrNull
import com.flashcardsopensourceapp.data.local.cloud.wire.optCloudIntOrNull
import com.flashcardsopensourceapp.data.local.cloud.wire.optCloudStringOrNull
import com.flashcardsopensourceapp.data.local.cloud.wire.parseCardPayloadCardType
import com.flashcardsopensourceapp.data.local.cloud.wire.parseCardPayloadMetadata
import com.flashcardsopensourceapp.data.local.cloud.wire.parseOptionalCardStatus
import com.flashcardsopensourceapp.data.local.cloud.wire.parseCloudIsoTimestamp
import com.flashcardsopensourceapp.data.local.cloud.wire.parseLegacyEffortLevel
import com.flashcardsopensourceapp.data.local.cloud.wire.parseDeckFilterDefinition
import com.flashcardsopensourceapp.data.local.cloud.wire.parseFsrsCardState
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudArray
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudBoolean
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudDouble
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudInt
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudIsoTimestampMillis
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudLong
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudNullableIsoTimestampMillis
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudNullableString
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudObject
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudString
import com.flashcardsopensourceapp.data.local.cloud.wire.toRemoteValue
import com.flashcardsopensourceapp.data.local.cloud.wire.toCloudIntList
import com.flashcardsopensourceapp.data.local.cloud.wire.toCloudStringList
import com.flashcardsopensourceapp.data.local.model.cards.CardDraft
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.cards.cardMetadataAfterAuthoredEdit
import com.flashcardsopensourceapp.data.local.model.sync.SyncAction
import com.flashcardsopensourceapp.data.local.model.sync.PersonalSyncEntityType
import com.flashcardsopensourceapp.data.local.model.sync.SyncEntityType
import com.flashcardsopensourceapp.data.local.model.scheduling.encodeSchedulerStepListJson
import com.flashcardsopensourceapp.data.local.model.cards.encodeCardMetadataJson
import com.flashcardsopensourceapp.data.local.model.cards.encodeDeckFilterDefinitionJson
import com.flashcardsopensourceapp.data.local.model.cards.normalizeTags
import org.json.JSONObject
import java.util.UUID

internal class SyncHotStateLocalStore(
    private val database: AppDatabase,
    private val outboxLocalStore: SyncOutboxLocalStore
) {
    suspend fun applyRemoteHotEntries(
        workspaceId: String,
        entries: List<RemoteBootstrapEntry>,
        reviewOwner: String?,
        acknowledgedStatusOperations: Map<String, Set<String>>,
        preservePendingRows: Boolean,
        fieldPath: String,
        hasMoreHotChanges: Boolean = false
    ): Set<String> {
        return database.withTransaction {
            val pendingRows = if (preservePendingRows) {
                outboxLocalStore.loadPendingLocalHotEntityKeysInTransaction(workspaceId = workspaceId)
            } else {
                emptySet()
            }
            val cardIds = entries.filter { entry -> entry.entityType == SyncEntityType.CARD }
                .map(RemoteBootstrapEntry::entityId).distinct()
            val pendingCardOperations = loadPendingCardOperations(workspaceId = workspaceId, cardIds = cardIds)
            val observedStatusCardIds = mutableSetOf<String>()
            val deferrals = mutableListOf<ReviewDeferralEntity>()
            entries.forEachIndexed { index, entry ->
                val payloadPath = "$fieldPath[$index].payload"
                val acknowledgements = acknowledgedStatusOperations[entry.entityId].orEmpty()
                val cardOperations = pendingCardOperations[entry.entityId].orEmpty()
                val reconcilesStatus = entry.entityType == SyncEntityType.CARD &&
                    (entry.entityId in acknowledgedStatusOperations || cardOperations.isNotEmpty())
                if (reconcilesStatus) {
                    // A replayed create can precede its deletion on the next page. Keep the receipt
                    // until the tombstone arrives or the final canonical lookup settles a lost delete.
                    if (hasMoreHotChanges && entry.payload.isNull("deletedAt") &&
                        cardOperations.any { it.deleted && it.operationId in acknowledgements }
                    ) return@forEachIndexed
                    reconcileCardStatusInTransaction(
                        workspaceId = workspaceId,
                        cardId = entry.entityId,
                        payload = entry.payload,
                        fieldPath = payloadPath,
                        reviewOwner = reviewOwner,
                        acknowledgedOperationIds = acknowledgements,
                        cardOperations = cardOperations
                    )
                    if (entry.entityId in acknowledgedStatusOperations) observedStatusCardIds.add(entry.entityId)
                } else if (entry.toPendingLocalHotEntityKey() !in pendingRows) {
                    applyHotPayloadInTransaction(
                        workspaceId = workspaceId,
                        entry = entry,
                        reviewOwner = reviewOwner,
                        fieldPath = payloadPath
                    )?.let(deferrals::add)
                }
            }
            outboxLocalStore.reconcileDeferralReplays(deferrals)
            observedStatusCardIds
        }
    }

    suspend fun reconcileMissingStatusCards(
        workspaceId: String,
        acknowledgedStatusOperations: Map<String, Set<String>>
    ) {
        for ((cardId, acknowledgements) in acknowledgedStatusOperations) {
            database.withTransaction {
                reconcileCardStatusInTransaction(
                    workspaceId = workspaceId,
                    cardId = cardId,
                    payload = null,
                    fieldPath = "bootstrap",
                    reviewOwner = null,
                    acknowledgedOperationIds = acknowledgements,
                    cardOperations = loadPendingCardOperations(workspaceId = workspaceId, cardIds = listOf(cardId))[cardId].orEmpty()
                )
            }
        }
    }

    private suspend fun loadPendingCardOperations(
        workspaceId: String,
        cardIds: List<String>
    ): Map<String, List<PendingCardOperation>> {
        if (cardIds.isEmpty()) return emptyMap()
        return database.outboxDao()
            .loadCardOutboxEntries(workspaceId = workspaceId, cardIds = cardIds)
            .filter { entry -> entry.operationType == SyncAction.UPSERT.toRemoteValue() }
            .groupBy(OutboxEntryEntity::entityId) { entry ->
                val payload = JSONObject(entry.payloadJson)
                val statusOnly = isStatusOnlyCardOutboxPayload(payload)
                PendingCardOperation(
                    operationId = entry.outboxEntryId,
                    statusOnly = statusOnly,
                    contentOnly = payload.optBoolean(outboxContentOnlyKey),
                    deleted = !payload.isNull("deletedAt"),
                    status = parseOptionalCardStatus(payload, "outbox.card")
                )
            }
    }

    private suspend fun reconcileCardStatusInTransaction(
        workspaceId: String,
        cardId: String,
        payload: JSONObject?,
        fieldPath: String,
        reviewOwner: String?,
        acknowledgedOperationIds: Set<String>,
        cardOperations: List<PendingCardOperation>
    ) {
        val pendingOperations = cardOperations.filterNot { it.operationId in acknowledgedOperationIds }
        // A later snapshot owns the local row until it is pushed. Retain the acknowledgement
        // in the outbox so a retry still reconciles the card if the later snapshot loses.
        if (pendingOperations.any { !it.statusOnly && !it.contentOnly }) return

        if (payload == null) {
            val card = database.cardDao().loadCard(cardId = cardId)
            if (card != null && card.workspaceId == workspaceId && card.deletedAtMillis == null) {
                // A local tombstone keeps the card's append-only review history.
                database.cardDao().updateCard(card = card.copy(deletedAtMillis = card.updatedAtMillis))
            }
        } else {
            applyRemoteCard(
                workspaceId = workspaceId,
                payload = payload,
                fieldPath = fieldPath,
                reviewOwner = reviewOwner,
                pendingOperations = pendingOperations,
                reconciledCardId = cardId
            )
        }
        outboxLocalStore.deleteOutboxEntries(operationIds = acknowledgedOperationIds.toList())
    }

    suspend fun applyHotPayloadInTransaction(
        workspaceId: String,
        entry: RemoteBootstrapEntry,
        reviewOwner: String?,
        fieldPath: String
    ): ReviewDeferralEntity? {
        val entityType = entry.entityType
        val payload = entry.payload
        if (entityType !is SyncEntityType) {
            if (entityType != PersonalSyncEntityType.REVIEW_DEFERRAL || entry.action != "upsert" || reviewOwner == null) {
                throw CloudContractMismatchException("Unexpected personal change at $fieldPath.")
            }
            val deferral = parseReviewDeferral(reviewOwner, workspaceId, entry, fieldPath)
            applyReviewDeferralInTransaction(deferral)
            // A newer pending tap can mask this winner locally, but its operation ID still proves the server outcome.
            return deferral
        }
        when (entityType) {
            SyncEntityType.CARD -> applyRemoteCard(
                workspaceId = workspaceId,
                payload = payload,
                fieldPath = fieldPath,
                reviewOwner = reviewOwner,
                pendingOperations = emptyList(),
                reconciledCardId = null
            )
            SyncEntityType.DECK -> applyRemoteDeck(workspaceId = workspaceId, payload = payload, fieldPath = fieldPath)
            SyncEntityType.WORKSPACE_SCHEDULER_SETTINGS -> applyRemoteSettings(
                workspaceId = workspaceId,
                payload = payload,
                fieldPath = fieldPath
            )

            SyncEntityType.MEDIA_ASSET -> applyRemoteMediaAsset(
                workspaceId = workspaceId,
                payload = payload,
                fieldPath = fieldPath
            )
            SyncEntityType.REVIEW_EVENT -> error("Hot-state payload unexpectedly contained review event.")
        }
        return null
    }

    internal suspend fun applyReviewDeferralInTransaction(incoming: ReviewDeferralEntity) {
        val dao = database.reviewModeDao()
        val stored = dao.loadDeferral(incoming.ownerKey, incoming.workspaceId, incoming.cardId)
        if (database.studyDao().hold(incoming.ownerKey, incoming.workspaceId, incoming.cardId) != null) return
        if (stored != null && stored.lastModifiedByReplicaId != localStudyReplica) {
            val sameOperation = stored.lastOperationId == incoming.lastOperationId &&
                stored.lastModifiedByReplicaId == incoming.lastModifiedByReplicaId
            if (!sameOperation && outboxLocalStore.pendingDeferralTime(stored) != null) return
            val comparison = compareDeferralVersions(incoming, stored)
            // A union can select a winner published earlier than the provisional local version.
            if ((comparison < 0 || (comparison == 0 && stored.deletedAtMillis != null)) &&
                outboxLocalStore.matchingDeferralReplays(listOf(stored)).isEmpty()
            ) return
        }
        dao.upsertDeferral(incoming)
    }

    private suspend fun applyRemoteCard(
        workspaceId: String,
        payload: JSONObject,
        fieldPath: String,
        reviewOwner: String?,
        pendingOperations: List<PendingCardOperation>,
        reconciledCardId: String?
    ) {
        val pendingStatus = pendingOperations.lastOrNull { it.status != null }?.status
        val createdAt: String = payload.requireCloudString("createdAt", "$fieldPath.createdAt")
        val cardId = payload.requireCloudString("cardId", "$fieldPath.cardId")
        check(reconciledCardId == null || reconciledCardId == cardId) {
            "Expected canonical card '$reconciledCardId', received '$cardId' at $fieldPath."
        }
        val existingCard = database.cardDao().loadCard(cardId = cardId)
        val metadata = parseCardPayloadMetadata(payloadJson = payload, createdAt = createdAt, fieldPath = fieldPath)
        val tags = decodeRemoteCardTags(payload = payload, fieldPath = fieldPath)
        val remoteCard = CardEntity(
            cardId = cardId,
            workspaceId = workspaceId,
            frontText = payload.requireCloudString("frontText", "$fieldPath.frontText"),
            backText = payload.requireCloudString("backText", "$fieldPath.backText"),
            cardType = parseCardPayloadCardType(payloadJson = payload, fieldPath = fieldPath),
            metadataJson = encodeCardMetadataJson(metadata = metadata),
            dueAtMillis = payload.requireCloudNullableIsoTimestampMillis("dueAt", "$fieldPath.dueAt"),
            createdAtMillis = parseCloudIsoTimestamp(value = createdAt, fieldPath = "$fieldPath.createdAt"),
            updatedAtMillis = payload.requireCloudIsoTimestampMillis("clientUpdatedAt", "$fieldPath.clientUpdatedAt"),
            reps = payload.requireCloudInt("reps", "$fieldPath.reps"),
            lapses = payload.requireCloudInt("lapses", "$fieldPath.lapses"),
            fsrsCardState = parseFsrsCardState(
                rawValue = payload.requireCloudString("fsrsCardState", "$fieldPath.fsrsCardState"),
                fieldPath = "$fieldPath.fsrsCardState"
            ),
            fsrsStepIndex = payload.optCloudIntOrNull("fsrsStepIndex", "$fieldPath.fsrsStepIndex"),
            fsrsStability = payload.optCloudDoubleOrNull("fsrsStability", "$fieldPath.fsrsStability"),
            fsrsDifficulty = payload.optCloudDoubleOrNull("fsrsDifficulty", "$fieldPath.fsrsDifficulty"),
            fsrsLastReviewedAtMillis = payload.requireCloudNullableIsoTimestampMillis(
                "fsrsLastReviewedAt",
                "$fieldPath.fsrsLastReviewedAt"
            ),
            fsrsScheduledDays = payload.optCloudIntOrNull("fsrsScheduledDays", "$fieldPath.fsrsScheduledDays"),
            deletedAtMillis = payload.requireCloudNullableIsoTimestampMillis("deletedAt", "$fieldPath.deletedAt"),
            status = parseOptionalCardStatus(payloadJson = payload, fieldPath = fieldPath)
                ?: existingCard?.status ?: CardStatus.ACTIVE,
            lastSyncedOperationId = payload.optCloudStringOrNull("lastOperationId", "$fieldPath.lastOperationId")
        )
        val grade = reviewOwner?.let { owner ->
            database.studyDao().retireScheduleReceipt(
                owner, workspaceId, outboxLocalStore.installationId, cardId, metadata.maintenanceRevision ?: 0L
            )
            database.studyDao().schedule(owner, workspaceId, cardId)
        }
        val canonicalCard = if (grade == null) remoteCard else remoteCard.overlayStudySchedule(grade).copy(
            updatedAtMillis = existingCard?.updatedAtMillis ?: remoteCard.updatedAtMillis
        )
        if (pendingOperations.any { it.contentOnly } && existingCard != null && canonicalCard.deletedAtMillis == null) {
            database.cardDao().updateCard(canonicalCard.copy(
                frontText = existingCard.frontText, backText = existingCard.backText, cardType = existingCard.cardType,
                updatedAtMillis = existingCard.updatedAtMillis, deletedAtMillis = existingCard.deletedAtMillis,
                status = pendingStatus ?: canonicalCard.status
            ))
            return
        }
        // Pull can still contain the earlier live snapshot after the tombstone was acknowledged.
        if (existingCard?.workspaceId == workspaceId && existingCard.deletedAtMillis != null &&
            reconciledCardId == null &&
            canonicalCard.deletedAtMillis == null && existingCard.updatedAtMillis > canonicalCard.updatedAtMillis
        ) return

        val card = if (pendingStatus != null && canonicalCard.deletedAtMillis == null) {
            canonicalCard.copy(
                status = pendingStatus,
                metadataJson = encodeCardMetadataJson(metadata = cardMetadataAfterAuthoredEdit(
                    metadata = metadata,
                    frontText = canonicalCard.frontText,
                    backText = canonicalCard.backText,
                    tags = tags,
                    cardType = canonicalCard.cardType,
                    status = canonicalCard.status,
                    input = CardDraft(canonicalCard.frontText, canonicalCard.backText, tags, pendingStatus)
                ))
            )
        } else {
            canonicalCard
        }
        if (existingCard == null) {
            database.cardDao().insertCard(card = card)
        } else {
            database.cardDao().updateCard(card = card)
        }

        replaceCardTags(workspaceId = workspaceId, cardId = card.cardId, tags = tags)
    }

    private suspend fun applyRemoteDeck(workspaceId: String, payload: JSONObject, fieldPath: String) {
        val deck = DeckEntity(
            deckId = payload.requireCloudString("deckId", "$fieldPath.deckId"),
            workspaceId = workspaceId,
            name = payload.requireCloudString("name", "$fieldPath.name"),
            filterDefinitionJson = encodeDeckFilterDefinitionJson(
                filterDefinition = parseDeckFilterDefinition(
                    jsonObject = payload.requireCloudObject("filterDefinition", "$fieldPath.filterDefinition"),
                    fieldPath = "$fieldPath.filterDefinition"
                )
            ),
            createdAtMillis = payload.requireCloudIsoTimestampMillis("createdAt", "$fieldPath.createdAt"),
            updatedAtMillis = payload.requireCloudIsoTimestampMillis("clientUpdatedAt", "$fieldPath.clientUpdatedAt"),
            deletedAtMillis = payload.requireCloudNullableIsoTimestampMillis("deletedAt", "$fieldPath.deletedAt")
        )
        val existingDeck = database.deckDao().loadDeck(deckId = deck.deckId)
        if (existingDeck == null) {
            database.deckDao().insertDeck(deck = deck)
        } else {
            database.deckDao().updateDeck(deck = deck)
        }
    }

    private suspend fun applyRemoteSettings(workspaceId: String, payload: JSONObject, fieldPath: String) {
        if (database.outboxDao().pendingSettingsVersion(workspaceId) != null) return
        database.workspaceSchedulerSettingsDao().insertWorkspaceSchedulerSettings(
            parseSchedulerSettings(workspaceId, payload, fieldPath)
        )
    }

    private suspend fun applyRemoteMediaAsset(workspaceId: String, payload: JSONObject, fieldPath: String) {
        val payloadWorkspaceId = payload.requireCloudString("workspaceId", "$fieldPath.workspaceId")
        if (payloadWorkspaceId != workspaceId) {
            throw CloudContractMismatchException(
                "Cloud contract mismatch for $fieldPath.workspaceId: expected \"$workspaceId\", got \"$payloadWorkspaceId\""
            )
        }

        database.mediaAssetDao().insertMediaAsset(
            mediaAsset = MediaAssetEntity(
                mediaAssetId = payload.requireCloudString("mediaAssetId", "$fieldPath.mediaAssetId"),
                workspaceId = payloadWorkspaceId,
                mimeType = payload.requireCloudString("mimeType", "$fieldPath.mimeType"),
                sizeBytes = payload.requireCloudLong("sizeBytes", "$fieldPath.sizeBytes"),
                sha256 = payload.requireCloudString("sha256", "$fieldPath.sha256"),
                sourceUrl = payload.requireCloudNullableString("sourceUrl", "$fieldPath.sourceUrl"),
                createdAtMillis = payload.requireCloudIsoTimestampMillis("createdAt", "$fieldPath.createdAt"),
                clientUpdatedAtMillis = payload.requireCloudIsoTimestampMillis(
                    "clientUpdatedAt",
                    "$fieldPath.clientUpdatedAt"
                ),
                lastModifiedByReplicaId = payload.requireCloudString(
                    "lastModifiedByReplicaId",
                    "$fieldPath.lastModifiedByReplicaId"
                ),
                lastOperationId = payload.requireCloudString("lastOperationId", "$fieldPath.lastOperationId"),
                updatedAtMillis = payload.requireCloudIsoTimestampMillis("updatedAt", "$fieldPath.updatedAt"),
                deletedAtMillis = payload.requireCloudNullableIsoTimestampMillis("deletedAt", "$fieldPath.deletedAt")
            )
        )
    }

    private suspend fun replaceCardTags(workspaceId: String, cardId: String, tags: List<String>) {
        val workspaceTags = database.tagDao().loadTagsForWorkspace(workspaceId = workspaceId)
        val normalizedTags = normalizeTags(tags, workspaceTags.map(TagEntity::name))
        database.tagDao().deleteCardTags(cardId = cardId)
        if (normalizedTags.isEmpty()) {
            database.tagDao().deleteUnusedTags(workspaceId = workspaceId)
            return
        }

        val existingTags = database.tagDao().loadTagsByNames(workspaceId = workspaceId, names = normalizedTags)
        val missingTags = normalizedTags.filter { normalizedTag ->
            existingTags.none { tag -> tag.name == normalizedTag }
        }
        if (missingTags.isNotEmpty()) {
            database.tagDao().insertTags(
                tags = missingTags.map { tag ->
                    TagEntity(
                        tagId = UUID.randomUUID().toString(),
                        workspaceId = workspaceId,
                        name = tag
                    )
                }
            )
        }
        val resolvedTags = database.tagDao().loadTagsByNames(workspaceId = workspaceId, names = normalizedTags)
        database.tagDao().insertCardTags(
            cardTags = resolvedTags.map { tag ->
                CardTagEntity(cardId = cardId, tagId = tag.tagId)
            }
        )
        database.tagDao().deleteUnusedTags(workspaceId = workspaceId)
    }

    private fun decodeRemoteCardTags(payload: JSONObject, fieldPath: String): List<String> {
        val tags = payload.requireCloudArray("tags", "$fieldPath.tags").toCloudStringList("$fieldPath.tags")
        val legacyEffortTag = payload.optCloudStringOrNull("effortLevel", "$fieldPath.effortLevel")?.let { value ->
            // TODO: Remove legacy effortLevel decode once the backend wire contract drops it.
            legacyEffortTag(
                effortLevel = parseLegacyEffortLevel(
                    rawValue = value,
                    fieldPath = "$fieldPath.effortLevel"
                )
            )
        }

        return if (legacyEffortTag == null) {
            tags
        } else {
            tags + legacyEffortTag
        }
    }
}

private fun parseReviewDeferral(
    ownerKey: String,
    workspaceId: String,
    entry: RemoteBootstrapEntry,
    path: String
): ReviewDeferralEntity {
    val json = entry.payload
    val deferralId = json.requireCloudString("deferralId", "$path.deferralId")
    val cardId = json.requireCloudString("cardId", "$path.cardId")
    val deadline = json.requireCloudNullableIsoTimestampMillis("deferredUntil", "$path.deferredUntil")
    val deletedAt = json.requireCloudNullableIsoTimestampMillis("deletedAt", "$path.deletedAt")
    val revision = json.requireCloudLong("maintenanceRevision", "$path.maintenanceRevision")
    val replicaId = json.requireCloudString("lastModifiedByReplicaId", "$path.lastModifiedByReplicaId")
    val operationId = json.requireCloudString("lastOperationId", "$path.lastOperationId")
    json.requireCloudIsoTimestampMillis("updatedAt", "$path.updatedAt")
    if (deferralId.isBlank() || entry.entityId != deferralId || cardId.isBlank() ||
        json.requireCloudString("workspaceId", "$path.workspaceId") != workspaceId ||
        (deadline == null) != (deletedAt != null) || revision !in 0L..9007199254740991L ||
        replicaId.isBlank() || operationId.isBlank()
    ) {
        throw CloudContractMismatchException("Invalid review deferral '${entry.entityId}' at $path in workspace '$workspaceId'.")
    }
    return ReviewDeferralEntity(
        ownerKey = ownerKey,
        workspaceId = workspaceId,
        cardId = cardId,
        deferralId = deferralId,
        deferredUntilMillis = deadline,
        clientUpdatedAtMillis = json.requireCloudIsoTimestampMillis("clientUpdatedAt", "$path.clientUpdatedAt"),
        lastModifiedByReplicaId = replicaId,
        lastOperationId = operationId,
        fsrsLastReviewedAtMillis = json.requireCloudNullableIsoTimestampMillis("fsrsLastReviewedAt", "$path.fsrsLastReviewedAt"),
        maintenanceRevision = revision,
        deletedAtMillis = deletedAt
    )
}

internal fun compareDeferralVersions(left: ReviewDeferralEntity, right: ReviewDeferralEntity): Int {
    val instant = left.clientUpdatedAtMillis.compareTo(right.clientUpdatedAtMillis)
    if (instant != 0) return instant
    val replica = compareUtf8(left.lastModifiedByReplicaId, right.lastModifiedByReplicaId)
    return if (replica != 0) replica else compareUtf8(left.lastOperationId, right.lastOperationId)
}

private fun compareUtf8(left: String, right: String): Int {
    val a = left.toByteArray()
    val b = right.toByteArray()
    for (index in 0 until minOf(a.size, b.size)) {
        val difference = (a[index].toInt() and 255) - (b[index].toInt() and 255)
        if (difference != 0) return difference
    }
    return a.size.compareTo(b.size)
}

private data class PendingCardOperation(
    val operationId: String,
    val statusOnly: Boolean,
    val contentOnly: Boolean,
    val deleted: Boolean,
    val status: CardStatus?
)

internal fun parseSchedulerSettings(
    workspaceId: String, payload: JSONObject, fieldPath: String
): WorkspaceSchedulerSettingsEntity = WorkspaceSchedulerSettingsEntity(
    workspaceId = workspaceId,
    algorithm = payload.requireCloudString("algorithm", "$fieldPath.algorithm"),
    desiredRetention = payload.requireCloudDouble("desiredRetention", "$fieldPath.desiredRetention"),
    learningStepsMinutesJson = encodeSchedulerStepListJson(
        payload.requireCloudArray("learningStepsMinutes", "$fieldPath.learningStepsMinutes")
            .toCloudIntList("$fieldPath.learningStepsMinutes")
    ),
    relearningStepsMinutesJson = encodeSchedulerStepListJson(
        payload.requireCloudArray("relearningStepsMinutes", "$fieldPath.relearningStepsMinutes")
            .toCloudIntList("$fieldPath.relearningStepsMinutes")
    ),
    maximumIntervalDays = payload.requireCloudInt("maximumIntervalDays", "$fieldPath.maximumIntervalDays"),
    enableFuzz = payload.requireCloudBoolean("enableFuzz", "$fieldPath.enableFuzz"),
    updatedAtMillis = payload.requireCloudIsoTimestampMillis("clientUpdatedAt", "$fieldPath.clientUpdatedAt")
)
