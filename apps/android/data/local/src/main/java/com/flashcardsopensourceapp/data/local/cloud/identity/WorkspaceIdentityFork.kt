package com.flashcardsopensourceapp.data.local.cloud.identity

import com.flashcardsopensourceapp.data.local.cloud.sync.bootstrapCardReplayKey
import com.flashcardsopensourceapp.data.local.cloud.sync.dispatchedCardCreateKey
import com.flashcardsopensourceapp.data.local.cloud.sync.dispatchedCardReplayKey

import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.database.entities.DeckEntity
import com.flashcardsopensourceapp.data.local.database.entities.MediaAssetEntity
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.cloud.wire.parseSyncEntityType
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudString
import com.flashcardsopensourceapp.data.local.cloud.wire.toRemoteValue
import com.flashcardsopensourceapp.data.local.model.cards.cardMaintenanceRevisionKey
import com.flashcardsopensourceapp.data.local.model.media.rewriteManagedMediaAssetReferences
import com.flashcardsopensourceapp.data.local.model.sync.SyncAction
import com.flashcardsopensourceapp.data.local.model.sync.SyncEntityType
import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.UUID

private val cardIdentityForkNamespace: UUID = UUID.fromString("5b0c7f2e-6f2a-4b7e-9e1b-2b5f0a4a91b1")
private val deckIdentityForkNamespace: UUID = UUID.fromString("98e66f2c-d3c7-4e3f-a7df-55d8e19ad2b4")
private val reviewEventIdentityForkNamespace: UUID = UUID.fromString("3a214a3e-9c89-426d-a21f-11a5f5c1d6e8")
private val mediaAssetIdentityForkNamespace: UUID = UUID.fromString("b6f4d0a1-9c3e-4d58-8f21-7a6c5e0b3d94")

internal const val syncWorkspaceForkRequiredErrorCode: String = "SYNC_WORKSPACE_FORK_REQUIRED"

internal data class WorkspaceForkIdMappings(
    val cardIdsBySourceId: Map<String, String>,
    val deckIdsBySourceId: Map<String, String>,
    val reviewEventIdsBySourceId: Map<String, String>,
    val mediaAssetIdsBySourceId: Map<String, String>
)

internal fun forkedCardId(
    sourceWorkspaceId: String,
    destinationWorkspaceId: String,
    sourceCardId: String
): String {
    return forkedWorkspaceEntityId(
        namespace = cardIdentityForkNamespace,
        sourceWorkspaceId = sourceWorkspaceId,
        destinationWorkspaceId = destinationWorkspaceId,
        sourceEntityId = sourceCardId
    )
}

internal fun forkedDeckId(
    sourceWorkspaceId: String,
    destinationWorkspaceId: String,
    sourceDeckId: String
): String {
    return forkedWorkspaceEntityId(
        namespace = deckIdentityForkNamespace,
        sourceWorkspaceId = sourceWorkspaceId,
        destinationWorkspaceId = destinationWorkspaceId,
        sourceEntityId = sourceDeckId
    )
}

internal fun forkedReviewEventId(
    sourceWorkspaceId: String,
    destinationWorkspaceId: String,
    sourceReviewEventId: String
): String {
    return forkedWorkspaceEntityId(
        namespace = reviewEventIdentityForkNamespace,
        sourceWorkspaceId = sourceWorkspaceId,
        destinationWorkspaceId = destinationWorkspaceId,
        sourceEntityId = sourceReviewEventId
    )
}

/**
 * A forked media asset cannot keep its id because the backend registry keys
 * `content.media_assets` by a bare media asset id, so the same id cannot exist
 * in two workspaces. The blob itself is shared, because storage is keyed by
 * `sha256`, so forking is a registry-row copy under a derived id.
 */
internal fun forkedMediaAssetId(
    sourceWorkspaceId: String,
    destinationWorkspaceId: String,
    sourceMediaAssetId: String
): String {
    return forkedWorkspaceEntityId(
        namespace = mediaAssetIdentityForkNamespace,
        sourceWorkspaceId = sourceWorkspaceId,
        destinationWorkspaceId = destinationWorkspaceId,
        sourceEntityId = sourceMediaAssetId
    )
}

private fun forkedWorkspaceEntityId(
    namespace: UUID,
    sourceWorkspaceId: String,
    destinationWorkspaceId: String,
    sourceEntityId: String
): String {
    if (sourceWorkspaceId == destinationWorkspaceId) {
        return sourceEntityId
    }

    return uuidV5(
        namespace = namespace,
        name = "$sourceWorkspaceId:$destinationWorkspaceId:$sourceEntityId"
    ).toString()
}

private fun uuidV5(namespace: UUID, name: String): UUID {
    val hash = MessageDigest.getInstance("SHA-1").digest(
        namespace.toByteArray() + name.toByteArray(StandardCharsets.UTF_8)
    )
    hash[6] = ((hash[6].toInt() and 0x0f) or 0x50).toByte()
    hash[8] = ((hash[8].toInt() and 0x3f) or 0x80).toByte()
    val buffer = ByteBuffer.wrap(hash, 0, 16)
    return UUID(buffer.long, buffer.long)
}

private fun UUID.toByteArray(): ByteArray {
    return ByteBuffer.allocate(16)
        .putLong(mostSignificantBits)
        .putLong(leastSignificantBits)
        .array()
}

internal fun buildWorkspaceForkIdMappings(
    sourceWorkspaceId: String,
    destinationWorkspaceId: String,
    cards: List<CardEntity>,
    decks: List<DeckEntity>,
    reviewLogs: List<ReviewLogEntity>,
    mediaAssets: List<MediaAssetEntity>
): WorkspaceForkIdMappings {
    return WorkspaceForkIdMappings(
        cardIdsBySourceId = cards.associate { card ->
            card.cardId to forkedCardId(
                sourceWorkspaceId = sourceWorkspaceId,
                destinationWorkspaceId = destinationWorkspaceId,
                sourceCardId = card.cardId
            )
        },
        deckIdsBySourceId = decks.associate { deck ->
            deck.deckId to forkedDeckId(
                sourceWorkspaceId = sourceWorkspaceId,
                destinationWorkspaceId = destinationWorkspaceId,
                sourceDeckId = deck.deckId
            )
        },
        reviewEventIdsBySourceId = reviewLogs.associate { reviewLog ->
            reviewLog.reviewLogId to forkedReviewEventId(
                sourceWorkspaceId = sourceWorkspaceId,
                destinationWorkspaceId = destinationWorkspaceId,
                sourceReviewEventId = reviewLog.reviewLogId
            )
        },
        mediaAssetIdsBySourceId = mediaAssets.associate { mediaAsset ->
            mediaAsset.mediaAssetId to forkedMediaAssetId(
                sourceWorkspaceId = sourceWorkspaceId,
                destinationWorkspaceId = destinationWorkspaceId,
                sourceMediaAssetId = mediaAsset.mediaAssetId
            )
        }
    )
}

internal fun rewriteOutboxEntryForFork(
    entry: OutboxEntryEntity,
    destinationWorkspaceId: String,
    forkMappings: WorkspaceForkIdMappings
): OutboxEntryEntity {
    val payloadJson = JSONObject(entry.payloadJson)
    val entityType = parseSyncEntityType(entry.entityType)
    val rewrittenEntityId = when (entityType) {
        SyncEntityType.CARD -> forkMappings.cardIdsBySourceId.requireMappedId(
            entityType = "card",
            sourceId = entry.entityId
        )

        SyncEntityType.DECK -> forkMappings.deckIdsBySourceId.requireMappedId(
            entityType = "deck",
            sourceId = entry.entityId
        )

        SyncEntityType.WORKSPACE_SCHEDULER_SETTINGS -> destinationWorkspaceId

        SyncEntityType.REVIEW_EVENT -> forkMappings.reviewEventIdsBySourceId.requireMappedId(
            entityType = "review_event",
            sourceId = entry.entityId
        )

        SyncEntityType.MEDIA_ASSET -> forkMappings.mediaAssetIdsBySourceId.requireMappedId(
            entityType = "media_asset",
            sourceId = entry.entityId
        )
    }
    when (entityType) {
        SyncEntityType.CARD -> {
            val payloadCardId = payloadJson.requireCloudString("cardId", "fork.outbox.card.cardId")
            val rewrittenCardId = forkMappings.cardIdsBySourceId.requireMappedId(
                entityType = "card",
                sourceId = payloadCardId
            )
            payloadJson.put("cardId", rewrittenCardId)
            if (rewrittenCardId != payloadCardId) {
                payloadJson.optJSONObject("metadata")?.remove(cardMaintenanceRevisionKey)
            }
            payloadJson.put(
                "frontText",
                rewriteManagedMediaAssetReferences(
                    markdown = payloadJson.requireCloudString("frontText", "fork.outbox.card.frontText"),
                    mediaAssetIdsBySourceId = forkMappings.mediaAssetIdsBySourceId
                )
            )
            payloadJson.put(
                "backText",
                rewriteManagedMediaAssetReferences(
                    markdown = payloadJson.requireCloudString("backText", "fork.outbox.card.backText"),
                    mediaAssetIdsBySourceId = forkMappings.mediaAssetIdsBySourceId
                )
            )
        }

        SyncEntityType.DECK -> {
            payloadJson.put(
                "deckId",
                forkMappings.deckIdsBySourceId.requireMappedId(
                    entityType = "deck",
                    sourceId = payloadJson.requireCloudString("deckId", "fork.outbox.deck.deckId")
                )
            )
        }

        SyncEntityType.WORKSPACE_SCHEDULER_SETTINGS -> Unit

        SyncEntityType.REVIEW_EVENT -> {
            payloadJson.put(
                "reviewEventId",
                forkMappings.reviewEventIdsBySourceId.requireMappedId(
                    entityType = "review_event",
                    sourceId = payloadJson.requireCloudString(
                        "reviewEventId",
                        "fork.outbox.reviewEvent.reviewEventId"
                    )
                )
            )
            payloadJson.put(
                "cardId",
                forkMappings.cardIdsBySourceId.requireMappedId(
                    entityType = "card",
                    sourceId = payloadJson.requireCloudString("cardId", "fork.outbox.reviewEvent.cardId")
                )
            )
        }

        SyncEntityType.MEDIA_ASSET -> {
            payloadJson.put(
                "mediaAssetId",
                forkMappings.mediaAssetIdsBySourceId.requireMappedId(
                    entityType = "media_asset",
                    sourceId = payloadJson.requireCloudString("mediaAssetId", "fork.outbox.mediaAsset.mediaAssetId")
                )
            )
            payloadJson.put("workspaceId", destinationWorkspaceId)
        }
    }
    if (entry.workspaceId != destinationWorkspaceId) {
        payloadJson.remove(dispatchedCardCreateKey)
        payloadJson.remove(dispatchedCardReplayKey)
        payloadJson.remove(bootstrapCardReplayKey)
    }
    return entry.copy(
        workspaceId = destinationWorkspaceId,
        entityId = rewrittenEntityId,
        payloadJson = payloadJson.toString()
    )
}

internal fun rewriteOutboxEntryForWorkspaceForkEntityReId(
    entry: OutboxEntryEntity,
    entityType: SyncEntityType,
    oldEntityId: String,
    newEntityId: String
): OutboxEntryEntity {
    if (entry.operationType == SyncAction.DELETE_GUEST_DEMO.toRemoteValue()) return entry

    val entryEntityType = parseSyncEntityType(entry.entityType)
    val payloadJson = JSONObject(entry.payloadJson)
    var rewrittenEntityId = entry.entityId
    var changed = false

    when (entityType) {
        SyncEntityType.CARD -> {
            if (entryEntityType == SyncEntityType.CARD) {
                val payloadCardId = payloadJson.requireCloudString(
                    key = "cardId",
                    fieldPath = "reid.outbox.card.cardId"
                )
                if (entry.entityId == oldEntityId || payloadCardId == oldEntityId) {
                    rewrittenEntityId = newEntityId
                    payloadJson.put("cardId", newEntityId)
                    payloadJson.optJSONObject("metadata")?.remove(cardMaintenanceRevisionKey)
                    changed = entry.entityId != newEntityId || payloadCardId != newEntityId
                }
            } else if (entryEntityType == SyncEntityType.REVIEW_EVENT) {
                changed = replaceJsonStringReferenceIfMatches(
                    payloadJson = payloadJson,
                    key = "cardId",
                    oldValue = oldEntityId,
                    newValue = newEntityId,
                    fieldPath = "reid.outbox.reviewEvent.cardId"
                ) || changed
            }
        }

        SyncEntityType.DECK -> {
            if (entryEntityType == SyncEntityType.DECK) {
                val payloadDeckId = payloadJson.requireCloudString(
                    key = "deckId",
                    fieldPath = "reid.outbox.deck.deckId"
                )
                if (entry.entityId == oldEntityId || payloadDeckId == oldEntityId) {
                    rewrittenEntityId = newEntityId
                    payloadJson.put("deckId", newEntityId)
                    changed = entry.entityId != newEntityId || payloadDeckId != newEntityId
                }
            }
        }

        SyncEntityType.REVIEW_EVENT -> {
            if (entryEntityType == SyncEntityType.REVIEW_EVENT) {
                val payloadReviewEventId = payloadJson.requireCloudString(
                    key = "reviewEventId",
                    fieldPath = "reid.outbox.reviewEvent.reviewEventId"
                )
                if (entry.entityId == oldEntityId || payloadReviewEventId == oldEntityId) {
                    rewrittenEntityId = newEntityId
                    payloadJson.put("reviewEventId", newEntityId)
                    changed = entry.entityId != newEntityId || payloadReviewEventId != newEntityId
                }
            }
        }

        SyncEntityType.WORKSPACE_SCHEDULER_SETTINGS -> Unit
        SyncEntityType.MEDIA_ASSET -> Unit
    }

    return if (changed) {
        entry.copy(
            entityId = rewrittenEntityId,
            payloadJson = payloadJson.toString()
        )
    } else {
        entry
    }
}

private fun replaceJsonStringReferenceIfMatches(
    payloadJson: JSONObject,
    key: String,
    oldValue: String,
    newValue: String,
    fieldPath: String
): Boolean {
    val currentValue = payloadJson.requireCloudString(key = key, fieldPath = fieldPath)
    if (currentValue != oldValue) {
        return false
    }
    payloadJson.put(key, newValue)
    return true
}

internal fun Map<String, String>.requireMappedId(entityType: String, sourceId: String): String {
    return requireNotNull(this[sourceId]) {
        "Workspace identity fork is missing mapped $entityType id for source id '$sourceId'."
    }
}
