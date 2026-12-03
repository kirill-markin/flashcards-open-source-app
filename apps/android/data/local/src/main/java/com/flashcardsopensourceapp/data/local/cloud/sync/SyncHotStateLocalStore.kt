package com.flashcardsopensourceapp.data.local.cloud.sync

import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.database.entities.CardTagEntity
import com.flashcardsopensourceapp.data.local.database.entities.DeckEntity
import com.flashcardsopensourceapp.data.local.database.entities.MediaAssetEntity
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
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
        acknowledgedStatusOperations: Map<String, Set<String>>,
        preservePendingRows: Boolean,
        fieldPath: String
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
            entries.forEachIndexed { index, entry ->
                val payloadPath = "$fieldPath[$index].payload"
                val acknowledgements = acknowledgedStatusOperations[entry.entityId].orEmpty()
                val cardOperations = pendingCardOperations[entry.entityId].orEmpty()
                val reconcilesStatus = entry.entityType == SyncEntityType.CARD &&
                    (acknowledgements.isNotEmpty() || cardOperations.any { it.status != null })
                if (reconcilesStatus) {
                    reconcileCardStatusInTransaction(
                        workspaceId = workspaceId,
                        cardId = entry.entityId,
                        payload = entry.payload,
                        fieldPath = payloadPath,
                        acknowledgedOperationIds = acknowledgements,
                        cardOperations = cardOperations
                    )
                    if (acknowledgements.isNotEmpty()) observedStatusCardIds.add(entry.entityId)
                } else if (entry.entityType.toPendingLocalHotEntityKey(entry.entityId) !in pendingRows) {
                    applyHotPayloadInTransaction(
                        workspaceId = workspaceId,
                        entityType = entry.entityType,
                        payload = entry.payload,
                        fieldPath = payloadPath
                    )
                }
            }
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
                    status = parseOptionalCardStatus(payload, "outbox.card")
                )
            }
    }

    private suspend fun reconcileCardStatusInTransaction(
        workspaceId: String,
        cardId: String,
        payload: JSONObject?,
        fieldPath: String,
        acknowledgedOperationIds: Set<String>,
        cardOperations: List<PendingCardOperation>
    ) {
        val pendingOperations = cardOperations.filterNot { it.operationId in acknowledgedOperationIds }
        // A later snapshot owns the local row until it is pushed. Retain the acknowledgement
        // in the outbox so a retry still reconciles the card if the later snapshot loses.
        if (pendingOperations.any { it.statusOnly.not() }) return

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
                pendingStatus = pendingOperations.lastOrNull()?.status
            )
        }
        outboxLocalStore.deleteOutboxEntries(operationIds = acknowledgedOperationIds.toList())
    }

    suspend fun applyHotPayloadInTransaction(
        workspaceId: String,
        entityType: SyncEntityType,
        payload: JSONObject,
        fieldPath: String
    ) {
        when (entityType) {
            SyncEntityType.CARD -> applyRemoteCard(
                workspaceId = workspaceId,
                payload = payload,
                fieldPath = fieldPath,
                pendingStatus = null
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
    }

    private suspend fun applyRemoteCard(
        workspaceId: String,
        payload: JSONObject,
        fieldPath: String,
        pendingStatus: CardStatus?
    ) {
        val createdAt: String = payload.requireCloudString("createdAt", "$fieldPath.createdAt")
        val cardId = payload.requireCloudString("cardId", "$fieldPath.cardId")
        val existingCard = database.cardDao().loadCard(cardId = cardId)
        val metadata = parseCardPayloadMetadata(payloadJson = payload, createdAt = createdAt, fieldPath = fieldPath)
        val tags = decodeRemoteCardTags(payload = payload, fieldPath = fieldPath)
        val canonicalCard = CardEntity(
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
        // Pull can still contain the earlier live snapshot after the tombstone was acknowledged.
        if (existingCard?.workspaceId == workspaceId && existingCard.deletedAtMillis != null &&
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
        database.workspaceSchedulerSettingsDao().insertWorkspaceSchedulerSettings(
            settings = WorkspaceSchedulerSettingsEntity(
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

private data class PendingCardOperation(
    val operationId: String,
    val statusOnly: Boolean,
    val status: CardStatus?
)
