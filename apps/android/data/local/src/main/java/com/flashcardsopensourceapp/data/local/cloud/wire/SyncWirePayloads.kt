package com.flashcardsopensourceapp.data.local.cloud.wire

import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.database.entities.CardWithRelations
import com.flashcardsopensourceapp.data.local.database.entities.DeckEntity
import com.flashcardsopensourceapp.data.local.database.entities.MediaAssetEntity
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.database.entities.TagEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceSchedulerSettingsEntity
import com.flashcardsopensourceapp.data.local.model.cards.CardMetadata
import com.flashcardsopensourceapp.data.local.model.cards.CardSourceMetadata
import com.flashcardsopensourceapp.data.local.model.cards.CardSummary
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.sync.CardSyncPayload
import com.flashcardsopensourceapp.data.local.model.cards.DeckFilterDefinition
import com.flashcardsopensourceapp.data.local.model.sync.DeckSyncPayload
import com.flashcardsopensourceapp.data.local.model.cards.buildCardMetadataJsonObject
import com.flashcardsopensourceapp.data.local.model.cards.cardMaintenanceRevisionKey
import com.flashcardsopensourceapp.data.local.model.scheduling.FsrsCardState
import com.flashcardsopensourceapp.data.local.model.sync.MediaAssetSyncPayload
import com.flashcardsopensourceapp.data.local.cloud.sync.studyEntry
import com.flashcardsopensourceapp.data.local.model.sync.PersonalSyncEntityType
import com.flashcardsopensourceapp.data.local.model.sync.PracticeHistoryAnswer
import com.flashcardsopensourceapp.data.local.model.sync.PracticeHistoryPage
import com.flashcardsopensourceapp.data.local.model.sync.ReviewEventSyncPayload
import com.flashcardsopensourceapp.data.local.model.sync.SyncAction
import com.flashcardsopensourceapp.data.local.model.sync.SyncEntityKind
import com.flashcardsopensourceapp.data.local.model.sync.SyncEntityType
import com.flashcardsopensourceapp.data.local.model.sync.SyncOperation
import com.flashcardsopensourceapp.data.local.model.sync.SyncOperationPayload
import com.flashcardsopensourceapp.data.local.model.sync.WorkspaceSchedulerSettingsSyncPayload
import com.flashcardsopensourceapp.data.local.model.cards.buildDeckFilterDefinition
import com.flashcardsopensourceapp.data.local.model.cards.buildDeckFilterDefinitionJsonObject
import com.flashcardsopensourceapp.data.local.model.cards.decodeCardCreationKind
import com.flashcardsopensourceapp.data.local.model.cards.decodeOnboardingDemoMetadata
import com.flashcardsopensourceapp.data.local.model.cards.decodeCardMetadataJson
import com.flashcardsopensourceapp.data.local.model.cards.defaultCardType
import com.flashcardsopensourceapp.data.local.model.cards.makeDefaultCardMetadata
import com.flashcardsopensourceapp.data.local.model.cards.normalizeCardType
import com.flashcardsopensourceapp.data.local.model.cards.parseCardMaintenanceRevision
import com.flashcardsopensourceapp.data.local.model.scheduling.decodeSchedulerStepListJson
import com.flashcardsopensourceapp.data.local.model.cloud.formatIsoTimestamp
import com.flashcardsopensourceapp.data.local.model.cards.normalizeTags
import java.time.DateTimeException
import java.time.Instant
import java.time.ZoneId
import java.time.zone.ZoneRulesException
import java.time.ZoneOffset
import java.util.UUID
import com.flashcardsopensourceapp.data.local.model.review.StudyPage
import com.flashcardsopensourceapp.data.local.model.review.studyJson
import org.json.JSONArray
import org.json.JSONObject

internal const val outboxCardStatusOnlyKey: String = "statusOnly"
internal const val outboxContentOnlyKey: String = "_localContentOnly"

private const val legacyFastEffortWireValue: String = "fast"
private const val legacyMediumEffortTag: String = "medium"
private const val legacyLongEffortTag: String = "long"

internal enum class LegacyEffortLevel {
    FAST,
    MEDIUM,
    LONG
}

internal fun buildCardOutboxPayloadJson(
    card: CardEntity,
    tags: List<String>,
    status: CardStatus?,
    reviewScheduleCardDelta: Int?
): JSONObject {
    return JSONObject()
        .put("cardId", card.cardId)
        .put("status", status?.wireValue)
        .put("reviewScheduleCardDelta", reviewScheduleCardDelta)
        .put("frontText", card.frontText)
        .put("backText", card.backText)
        .put("cardType", normalizeCardType(rawValue = card.cardType))
        .put("metadata", buildCardMetadataJsonObject(metadata = decodeCardMetadataJson(metadataJson = card.metadataJson)))
        .put("tags", JSONArray(tags))
        // TODO: Remove legacy effortLevel once the backend wire contract drops it.
        .put("effortLevel", legacyFastEffortWireValue)
        .putNullableString("dueAt", card.dueAtMillis?.let(::formatIsoTimestamp))
        .put("createdAt", formatIsoTimestamp(card.createdAtMillis))
        .put("reps", card.reps)
        .put("lapses", card.lapses)
        .put("fsrsCardState", card.fsrsCardState.name.lowercase())
        .putNullableInt("fsrsStepIndex", card.fsrsStepIndex)
        .putNullableDouble("fsrsStability", card.fsrsStability)
        .putNullableDouble("fsrsDifficulty", card.fsrsDifficulty)
        .putNullableString("fsrsLastReviewedAt", card.fsrsLastReviewedAtMillis?.let(::formatIsoTimestamp))
        .putNullableInt("fsrsScheduledDays", card.fsrsScheduledDays)
        .putNullableString("deletedAt", card.deletedAtMillis?.let(::formatIsoTimestamp))
}

internal fun buildDeckOutboxPayloadJson(deck: DeckEntity): JSONObject {
    return JSONObject()
        .put("deckId", deck.deckId)
        .put("name", deck.name)
        .put(
            "filterDefinition",
            buildLegacySyncDeckFilterDefinitionJsonObject(
                filterDefinition = com.flashcardsopensourceapp.data.local.model.cards.decodeDeckFilterDefinitionJson(
                    filterDefinitionJson = deck.filterDefinitionJson
                )
            )
        )
        .put("createdAt", formatIsoTimestamp(deck.createdAtMillis))
        .putNullableString("deletedAt", deck.deletedAtMillis?.let(::formatIsoTimestamp))
}

internal fun buildWorkspaceSchedulerSettingsOutboxPayloadJson(
    settings: WorkspaceSchedulerSettingsEntity
): JSONObject {
    return JSONObject()
        .put("algorithm", settings.algorithm)
        .put("desiredRetention", settings.desiredRetention)
        .put("learningStepsMinutes", JSONArray(decodeSchedulerStepListJson(settings.learningStepsMinutesJson)))
        .put("relearningStepsMinutes", JSONArray(decodeSchedulerStepListJson(settings.relearningStepsMinutesJson)))
        .put("maximumIntervalDays", settings.maximumIntervalDays)
        .put("enableFuzz", settings.enableFuzz)
}

internal fun buildReviewEventOutboxPayloadJson(reviewLog: ReviewLogEntity): JSONObject {
    return JSONObject()
        .put("reviewEventId", reviewLog.reviewLogId)
        .put("cardId", reviewLog.cardId)
        .put("clientEventId", reviewLog.clientEventId)
        .put("rating", reviewLog.rating.ordinal)
        .put("reviewedAtClient", formatIsoTimestamp(reviewLog.reviewedAtMillis))
        .putNullableString("reviewedTimeZone", reviewLog.reviewedTimeZone)
}

internal fun SyncOperationPayload.ReviewDeferral.toPayloadJson(): JSONObject = JSONObject()
    .put("cardId", cardId)
    .put("deferredUntil", deferredUntil)
    .putNullableString("fsrsLastReviewedAt", fsrsLastReviewedAt)
    .put("maintenanceRevision", maintenanceRevision)

internal fun SyncOperationPayload.PracticeAnswer.toPayloadJson(): JSONObject = JSONObject()
    .put("attemptId", attemptId)
    .put("cardId", cardId)
    .put("sessionId", sessionId)
    .put("rating", rating)
    .put("answeredAtClient", answeredAtClient)
    .put("timeZone", timeZone)
    .put("delaySeconds", delaySeconds)
    .put("shownEarly", shownEarly)

internal fun buildMediaAssetOutboxPayloadJson(mediaAsset: MediaAssetEntity): JSONObject {
    return JSONObject()
        .put("mediaAssetId", mediaAsset.mediaAssetId)
        .put("workspaceId", mediaAsset.workspaceId)
        .put("mimeType", mediaAsset.mimeType)
        .put("sizeBytes", mediaAsset.sizeBytes)
        .put("sha256", mediaAsset.sha256)
        .putNullableString("sourceUrl", mediaAsset.sourceUrl)
        .put("createdAt", formatIsoTimestamp(mediaAsset.createdAtMillis))
        .putNullableString("deletedAt", mediaAsset.deletedAtMillis?.let(::formatIsoTimestamp))
}

internal fun buildCardBootstrapEntryJson(
    card: CardSummary,
    lastOperationId: String
): JSONObject {
    return JSONObject()
        .put("entityType", "card")
        .put("entityId", card.cardId)
        .put("action", "upsert")
        .put(
            "payload",
            JSONObject()
                .put("cardId", card.cardId)
                .put("frontText", card.frontText)
                .put("backText", card.backText)
                .put("cardType", card.cardType)
                .put("status", card.status.wireValue)
                .put("metadata", buildCardMetadataJsonObject(metadata = card.metadata))
                .put("tags", JSONArray(card.tags))
                // TODO: Remove legacy effortLevel once the backend wire contract drops it.
                .put("effortLevel", legacyFastEffortWireValue)
                .putNullableString("dueAt", card.dueAtMillis?.let(::formatIsoTimestamp))
                .put("createdAt", formatIsoTimestamp(card.createdAtMillis))
                .put("reps", card.reps)
                .put("lapses", card.lapses)
                .put("fsrsCardState", card.fsrsCardState.name.lowercase())
                .putNullableInt("fsrsStepIndex", card.fsrsStepIndex)
                .putNullableDouble("fsrsStability", card.fsrsStability)
                .putNullableDouble("fsrsDifficulty", card.fsrsDifficulty)
                .putNullableString("fsrsLastReviewedAt", card.fsrsLastReviewedAtMillis?.let(::formatIsoTimestamp))
                .putNullableInt("fsrsScheduledDays", card.fsrsScheduledDays)
                .put("clientUpdatedAt", formatIsoTimestamp(card.updatedAtMillis))
                .put("lastOperationId", lastOperationId)
                .put("updatedAt", formatIsoTimestamp(card.updatedAtMillis))
                .putNullableString("deletedAt", card.deletedAtMillis?.let(::formatIsoTimestamp))
        )
}

internal fun buildDeckBootstrapEntryJson(
    deck: DeckEntity,
    lastOperationId: String
): JSONObject {
    return JSONObject()
        .put("entityType", "deck")
        .put("entityId", deck.deckId)
        .put("action", "upsert")
        .put(
            "payload",
            JSONObject()
                .put("deckId", deck.deckId)
                .put("workspaceId", deck.workspaceId)
                .put("name", deck.name)
                .put(
                    "filterDefinition",
                    buildLegacySyncDeckFilterDefinitionJsonObject(
                        filterDefinition = com.flashcardsopensourceapp.data.local.model.cards.decodeDeckFilterDefinitionJson(
                            filterDefinitionJson = deck.filterDefinitionJson
                        )
                    )
                )
                .put("createdAt", formatIsoTimestamp(deck.createdAtMillis))
                .put("clientUpdatedAt", formatIsoTimestamp(deck.updatedAtMillis))
                .put("lastOperationId", lastOperationId)
                .put("updatedAt", formatIsoTimestamp(deck.updatedAtMillis))
                .putNullableString("deletedAt", deck.deletedAtMillis?.let(::formatIsoTimestamp))
        )
}

internal fun buildWorkspaceSchedulerSettingsBootstrapEntryJson(
    workspaceId: String,
    settings: WorkspaceSchedulerSettingsEntity,
    lastOperationId: String
): JSONObject {
    return JSONObject()
        .put("entityType", "workspace_scheduler_settings")
        .put("entityId", workspaceId)
        .put("action", "upsert")
        .put(
            "payload",
            JSONObject()
                .put("algorithm", settings.algorithm)
                .put("desiredRetention", settings.desiredRetention)
                .put("learningStepsMinutes", JSONArray(decodeSchedulerStepListJson(settings.learningStepsMinutesJson)))
                .put("relearningStepsMinutes", JSONArray(decodeSchedulerStepListJson(settings.relearningStepsMinutesJson)))
                .put("maximumIntervalDays", settings.maximumIntervalDays)
                .put("enableFuzz", settings.enableFuzz)
                .put("clientUpdatedAt", formatIsoTimestamp(settings.updatedAtMillis))
                .put("lastOperationId", lastOperationId)
                .put("updatedAt", formatIsoTimestamp(settings.updatedAtMillis))
        )
}

internal fun buildReviewHistoryImportEventJson(reviewLog: ReviewLogEntity): JSONObject {
    return JSONObject()
        .put("reviewEventId", reviewLog.reviewLogId)
        .put("workspaceId", reviewLog.workspaceId)
        .put("cardId", reviewLog.cardId)
        .put("clientEventId", reviewLog.clientEventId)
        .put("rating", reviewLog.rating.ordinal)
        .put("reviewedAtClient", formatIsoTimestamp(reviewLog.reviewedAtMillis))
        .putNullableString("reviewedTimeZone", reviewLog.reviewedTimeZone)
        .put("reviewedAtServer", reviewLog.reviewedAtServerIso)
}

internal fun isStatusOnlyCardOutboxPayload(payload: JSONObject): Boolean {
    return payload.optCloudBooleanOrNull(outboxCardStatusOnlyKey, "outbox.card.$outboxCardStatusOnlyKey") == true
}

internal fun buildGuestDemoCleanupPayloadJson(payload: SyncOperationPayload.GuestDemoCleanup): JSONObject {
    return JSONObject()
        .put("expectedLastOperationId", payload.expectedLastOperationId)
        .put("expectedClientUpdatedAt", payload.expectedClientUpdatedAt)
}

internal fun decodeOutboxOperation(entry: OutboxEntryEntity): SyncOperation {
    val payloadJson = JSONObject(entry.payloadJson)
    val action = parseSyncAction(entry.operationType)
    val personalType = parsePersonalSyncEntityType(entry.entityType)
    if (personalType != null) {
        return decodePersonalOutboxOperation(entry, personalType, action, payloadJson)
    }
    val entityType = parseSyncEntityType(entry.entityType)
    if (payloadJson.has(outboxContentOnlyKey)) {
        require(entityType == SyncEntityType.CARD && action == SyncAction.UPSERT &&
            payloadJson.requireCloudBoolean(outboxContentOnlyKey, "outbox.card.contentOnly") && !payloadJson.has(outboxCardStatusOnlyKey)
        ) { "Invalid content-only marker on outbox operation '${entry.outboxEntryId}'." }
    }
    if (action == SyncAction.DELETE_GUEST_DEMO) {
        require(entityType == SyncEntityType.CARD) {
            "Guest demo cleanup outbox entry '${entry.outboxEntryId}' must target a card."
        }
        return SyncOperation(
            operationId = entry.outboxEntryId,
            entityType = entityType,
            entityId = entry.entityId,
            action = action,
            clientUpdatedAt = entry.clientUpdatedAtIso,
            statusOnly = false,
            payload = SyncOperationPayload.GuestDemoCleanup(
                expectedLastOperationId = payloadJson.requireCloudString(
                    "expectedLastOperationId", "outbox.guestDemoCleanup.expectedLastOperationId"
                ),
                expectedClientUpdatedAt = payloadJson.requireCloudString(
                    "expectedClientUpdatedAt", "outbox.guestDemoCleanup.expectedClientUpdatedAt"
                )
            )
        )
    }
    return SyncOperation(
        operationId = entry.outboxEntryId,
        entityType = entityType,
        entityId = entry.entityId,
        action = action,
        clientUpdatedAt = entry.clientUpdatedAtIso,
        statusOnly = entityType == SyncEntityType.CARD && isStatusOnlyCardOutboxPayload(payloadJson),
        payload = when (entityType) {
            SyncEntityType.CARD -> SyncOperationPayload.Card(
                CardSyncPayload(
                    cardId = payloadJson.requireCloudString("cardId", "outbox.card.cardId"),
                    status = parseOptionalCardStatus(payloadJson = payloadJson, fieldPath = "outbox.card"),
                    frontText = payloadJson.requireCloudString("frontText", "outbox.card.frontText"),
                    backText = payloadJson.requireCloudString("backText", "outbox.card.backText"),
                    cardType = parseCardPayloadCardType(payloadJson = payloadJson, fieldPath = "outbox.card"),
                    metadata = parseCardPayloadMetadata(
                        payloadJson = payloadJson,
                        createdAt = payloadJson.requireCloudString("createdAt", "outbox.card.createdAt"),
                        fieldPath = "outbox.card"
                    ),
                    tags = parseCardOutboxTags(payloadJson = payloadJson, fieldPath = "outbox.card"),
                    effortLevel = legacyFastEffortWireValue,
                    dueAt = payloadJson.requireCloudNullableString("dueAt", "outbox.card.dueAt"),
                    createdAt = payloadJson.requireCloudString("createdAt", "outbox.card.createdAt"),
                    reps = payloadJson.requireCloudInt("reps", "outbox.card.reps"),
                    lapses = payloadJson.requireCloudInt("lapses", "outbox.card.lapses"),
                    fsrsCardState = payloadJson.requireCloudString("fsrsCardState", "outbox.card.fsrsCardState"),
                    fsrsStepIndex = payloadJson.optCloudIntOrNull("fsrsStepIndex", "outbox.card.fsrsStepIndex"),
                    fsrsStability = payloadJson.optCloudDoubleOrNull("fsrsStability", "outbox.card.fsrsStability"),
                    fsrsDifficulty = payloadJson.optCloudDoubleOrNull("fsrsDifficulty", "outbox.card.fsrsDifficulty"),
                    fsrsLastReviewedAt = payloadJson.requireCloudNullableString(
                        "fsrsLastReviewedAt",
                        "outbox.card.fsrsLastReviewedAt"
                    ),
                    fsrsScheduledDays = payloadJson.optCloudIntOrNull("fsrsScheduledDays", "outbox.card.fsrsScheduledDays"),
                    deletedAt = payloadJson.requireCloudNullableString("deletedAt", "outbox.card.deletedAt")
                ),
                contentOnly = payloadJson.optBoolean(outboxContentOnlyKey)
            )

            SyncEntityType.DECK -> SyncOperationPayload.Deck(
                DeckSyncPayload(
                    deckId = payloadJson.requireCloudString("deckId", "outbox.deck.deckId"),
                    name = payloadJson.requireCloudString("name", "outbox.deck.name"),
                    filterDefinition = parseDeckFilterDefinition(
                        jsonObject = payloadJson.requireCloudObject("filterDefinition", "outbox.deck.filterDefinition"),
                        fieldPath = "outbox.deck.filterDefinition"
                    ),
                    createdAt = payloadJson.requireCloudString("createdAt", "outbox.deck.createdAt"),
                    deletedAt = payloadJson.requireCloudNullableString("deletedAt", "outbox.deck.deletedAt")
                )
            )

            SyncEntityType.WORKSPACE_SCHEDULER_SETTINGS -> SyncOperationPayload.WorkspaceSchedulerSettings(
                WorkspaceSchedulerSettingsSyncPayload(
                    algorithm = payloadJson.requireCloudString("algorithm", "outbox.settings.algorithm"),
                    desiredRetention = payloadJson.requireCloudDouble("desiredRetention", "outbox.settings.desiredRetention"),
                    learningStepsMinutes = payloadJson.requireCloudArray(
                        "learningStepsMinutes",
                        "outbox.settings.learningStepsMinutes"
                    ).toCloudIntList("outbox.settings.learningStepsMinutes"),
                    relearningStepsMinutes = payloadJson.requireCloudArray(
                        "relearningStepsMinutes",
                        "outbox.settings.relearningStepsMinutes"
                    ).toCloudIntList("outbox.settings.relearningStepsMinutes"),
                    maximumIntervalDays = payloadJson.requireCloudInt(
                        "maximumIntervalDays",
                        "outbox.settings.maximumIntervalDays"
                    ),
                    enableFuzz = payloadJson.requireCloudBoolean("enableFuzz", "outbox.settings.enableFuzz")
                )
            )

            SyncEntityType.MEDIA_ASSET -> SyncOperationPayload.MediaAsset(
                MediaAssetSyncPayload(
                    mediaAssetId = payloadJson.requireCloudString("mediaAssetId", "outbox.mediaAsset.mediaAssetId"),
                    workspaceId = payloadJson.requireCloudString("workspaceId", "outbox.mediaAsset.workspaceId"),
                    mimeType = payloadJson.requireCloudString("mimeType", "outbox.mediaAsset.mimeType"),
                    sizeBytes = payloadJson.requireCloudLong("sizeBytes", "outbox.mediaAsset.sizeBytes"),
                    sha256 = payloadJson.requireCloudString("sha256", "outbox.mediaAsset.sha256"),
                    sourceUrl = payloadJson.requireCloudNullableString("sourceUrl", "outbox.mediaAsset.sourceUrl"),
                    createdAt = payloadJson.requireCloudString("createdAt", "outbox.mediaAsset.createdAt"),
                    deletedAt = payloadJson.requireCloudNullableString("deletedAt", "outbox.mediaAsset.deletedAt")
                )
            )

            SyncEntityType.REVIEW_EVENT -> SyncOperationPayload.ReviewEvent(
                ReviewEventSyncPayload(
                    reviewEventId = payloadJson.requireCloudString("reviewEventId", "outbox.reviewEvent.reviewEventId"),
                    cardId = payloadJson.requireCloudString("cardId", "outbox.reviewEvent.cardId"),
                    clientEventId = payloadJson.requireCloudString("clientEventId", "outbox.reviewEvent.clientEventId"),
                    rating = payloadJson.requireCloudInt("rating", "outbox.reviewEvent.rating"),
                    reviewedAtClient = payloadJson.requireCloudString("reviewedAtClient", "outbox.reviewEvent.reviewedAtClient"),
                    reviewedTimeZone = parseOptionalReviewTimeZone(
                        rawValue = payloadJson.optCloudStringOrNull(
                            "reviewedTimeZone",
                            "outbox.reviewEvent.reviewedTimeZone"
                        ),
                        fieldPath = "outbox.reviewEvent.reviewedTimeZone"
                    )
                )
            )
        }
    )
}

internal fun parsePracticeHistoryPage(
    response: JSONObject,
    workspaceId: String,
    afterPracticeSequenceId: Long,
    limit: Int
): PracticeHistoryPage? {
    if (!response.has("practiceAnswers") && !response.has("nextPracticeSequenceId") && !response.has("practiceHasMore")) {
        return null
    }

    val rows = response.requireCloudArray("practiceAnswers", "reviewHistoryPull.practiceAnswers")
    val next = response.requireCloudLong("nextPracticeSequenceId", "reviewHistoryPull.nextPracticeSequenceId")
    val hasMore = response.requireCloudBoolean("practiceHasMore", "reviewHistoryPull.practiceHasMore")
    if (rows.length() > limit || (rows.length() == 0 && hasMore)) {
        throw CloudContractMismatchException("Invalid practice history page size ${rows.length()} for limit $limit and practiceHasMore=$hasMore.")
    }

    var sequence = afterPracticeSequenceId
    val answers = List(rows.length()) { index ->
        val path = "reviewHistoryPull.practiceAnswers[$index]"
        val row = rows.requireCloudObject(index, path)
        val rowWorkspaceId = row.requireCloudString("workspaceId", "$path.workspaceId")
        val rowSequence = row.requireCloudLong("practiceSequenceId", "$path.practiceSequenceId")
        if (rowWorkspaceId != workspaceId || rowSequence <= sequence || rowSequence > 9_007_199_254_740_991L) {
            throw CloudContractMismatchException("$path must belong to workspace '$workspaceId' and have a safe sequence after $sequence.")
        }
        sequence = rowSequence
        val timeZone = row.requireCloudString("timeZone", "$path.timeZone")
        val localDate = row.requireCloudString("localDate", "$path.localDate")
        val answeredAtServer = row.requireCloudString("answeredAtServer", "$path.answeredAtServer")
        if (timeZone.isBlank()) throw CloudContractMismatchException("$path.timeZone must be non-empty.")
        val answeredAtMillis = row.requireCloudIsoTimestampMillis("answeredAtClient", "$path.answeredAtClient")
        val instant = Instant.ofEpochMilli(answeredAtMillis)
        val day = parseCloudLocalDate(localDate, "$path.localDate")
        // The server may have newer zone rules. Reject impossible dates without recomputing its local day.
        if (day !in instant.atOffset(ZoneOffset.MIN).toLocalDate()..instant.atOffset(ZoneOffset.MAX).toLocalDate()) {
            throw CloudContractMismatchException("$path.localDate is outside the possible dates for $path.answeredAtClient.")
        }
        parseCloudIsoTimestamp(answeredAtServer, "$path.answeredAtServer")
        PracticeHistoryAnswer(
            attemptId = row.requireHistoryUuid("attemptId", path),
            workspaceId = rowWorkspaceId,
            cardId = row.requireHistoryUuid("cardId", path),
            sessionId = row.requireHistoryUuid("sessionId", path),
            rating = row.requireCloudInt("rating", "$path.rating"),
            answeredAtMillis = answeredAtMillis,
            timeZone = timeZone,
            localDate = localDate,
            delaySeconds = row.requireCloudInt("delaySeconds", "$path.delaySeconds"),
            shownEarly = row.requireCloudBoolean("shownEarly", "$path.shownEarly"),
            answeredAtServer = answeredAtServer,
            practiceSequenceId = rowSequence
        )
    }
    if (next != sequence) {
        throw CloudContractMismatchException("Expected reviewHistoryPull.nextPracticeSequenceId=$sequence, got $next.")
    }
    return PracticeHistoryPage(answers, next, hasMore)
}

private fun JSONObject.requireHistoryUuid(key: String, path: String): String {
    val value = requireCloudString(key, "$path.$key")
    val uuid = try {
        UUID.fromString(value).toString()
    } catch (error: IllegalArgumentException) {
        throw CloudContractMismatchException("$path.$key must be a UUID.", error)
    }
    if (!uuid.equals(value, ignoreCase = true)) throw CloudContractMismatchException("$path.$key must be a UUID.")
    return uuid
}

private fun decodePersonalOutboxOperation(
    entry: OutboxEntryEntity,
    entityType: PersonalSyncEntityType,
    action: SyncAction,
    json: JSONObject
): SyncOperation {
    val path = "outbox.${entry.entityType}"
    val cardId = json.requireCloudString("cardId", "$path.cardId")
    val updatedAt = Instant.parse(entry.clientUpdatedAtIso)
    val payload = when (entityType) {
        PersonalSyncEntityType.STUDY_ACTION, PersonalSyncEntityType.STUDY_UNDO -> {
            val target = entry.studyEntry()
            val undo = entityType == PersonalSyncEntityType.STUDY_UNDO
            require(action == SyncAction.APPEND && cardId == target.payload.cardId && target.actionId == entry.entityId &&
                undo == (entry.outboxEntryId != target.actionId) && (undo || target.occurredAt == entry.clientUpdatedAtIso)
            ) { "Invalid study outbox operation '${entry.outboxEntryId}'." }
            SyncOperationPayload.Study(
                target, json.requireCloudNullableString("dependsOnOperationId", "$path.dependsOnOperationId")
            )
        }
        PersonalSyncEntityType.REVIEW_DEFERRAL -> {
            val deadline = json.requireCloudString("deferredUntil", "$path.deferredUntil")
            val reviewedAt = json.requireCloudNullableString("fsrsLastReviewedAt", "$path.fsrsLastReviewedAt")
            require(action == SyncAction.UPSERT && cardId == entry.entityId && Instant.parse(deadline) > updatedAt) {
                "Invalid review deferral outbox entry '${entry.outboxEntryId}'."
            }
            reviewedAt?.let(Instant::parse)
            SyncOperationPayload.ReviewDeferral(
                cardId, deadline, reviewedAt, json.requireCloudLong("maintenanceRevision", "$path.maintenanceRevision")
            )
        }
        PersonalSyncEntityType.PRACTICE_ANSWER -> {
            val attemptId = json.requireCloudString("attemptId", "$path.attemptId")
            val answeredAt = json.requireCloudString("answeredAtClient", "$path.answeredAtClient")
            require(action == SyncAction.APPEND && attemptId == entry.entityId && Instant.parse(answeredAt) == updatedAt) {
                "Invalid practice answer outbox entry '${entry.outboxEntryId}'."
            }
            val timeZone = json.requireCloudString("timeZone", "$path.timeZone")
            parseOptionalReviewTimeZone(timeZone, "$path.timeZone")
            SyncOperationPayload.PracticeAnswer(
                attemptId = attemptId,
                cardId = cardId,
                sessionId = json.requireCloudString("sessionId", "$path.sessionId"),
                rating = json.requireCloudInt("rating", "$path.rating"),
                answeredAtClient = answeredAt,
                timeZone = timeZone,
                delaySeconds = json.requireCloudInt("delaySeconds", "$path.delaySeconds"),
                shownEarly = json.requireCloudBoolean("shownEarly", "$path.shownEarly")
            )
        }
    }
    return SyncOperation(entry.outboxEntryId, entityType, entry.entityId, action, entry.clientUpdatedAtIso, false, payload)
}

private val historyRegion = Regex(
    "(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific)(?:/[A-Za-z][A-Za-z_-]*)+"
)

internal fun parseOptionalReviewTimeZone(rawValue: String?, fieldPath: String): String? {
    if (rawValue == null) {
        return null
    }
    try {
        ZoneId.of(rawValue)
    } catch (error: ZoneRulesException) {
        // The server can have a newer IANA database. Keep region names, never substitute a device zone.
        if (!historyRegion.matches(rawValue)) {
            throw CloudContractMismatchException("Invalid time zone '$rawValue' for $fieldPath.", error)
        }
    } catch (error: DateTimeException) {
        throw CloudContractMismatchException(
            "Cloud contract mismatch for $fieldPath: expected a valid time zone id, got invalid string \"$rawValue\"",
            error
        )
    }
    return rawValue
}

private fun parsePersonalSyncEntityType(rawValue: String): PersonalSyncEntityType? =
    PersonalSyncEntityType.entries.firstOrNull { it.wireValue == rawValue }

internal fun parseSyncEntityType(rawValue: String): SyncEntityType {
    return when (rawValue) {
        "card" -> SyncEntityType.CARD
        "deck" -> SyncEntityType.DECK
        "workspace_scheduler_settings" -> SyncEntityType.WORKSPACE_SCHEDULER_SETTINGS
        "media_asset" -> SyncEntityType.MEDIA_ASSET
        "review_event" -> SyncEntityType.REVIEW_EVENT
        else -> throw IllegalArgumentException("Unsupported sync entity type: $rawValue")
    }
}

internal fun parseSyncAction(rawValue: String): SyncAction {
    return when (rawValue) {
        "upsert" -> SyncAction.UPSERT
        "append" -> SyncAction.APPEND
        "delete_guest_demo" -> SyncAction.DELETE_GUEST_DEMO
        else -> throw IllegalArgumentException("Unsupported sync action: $rawValue")
    }
}

internal fun parseCardPayloadCardType(payloadJson: JSONObject, fieldPath: String): String {
    if (payloadJson.has("cardType").not()) {
        return defaultCardType
    }
    return normalizeCardType(rawValue = payloadJson.requireCloudString("cardType", "$fieldPath.cardType"))
}

internal fun parseCardPayloadMetadata(
    payloadJson: JSONObject,
    createdAt: String,
    fieldPath: String
): CardMetadata {
    if (payloadJson.has("metadata").not()) {
        return makeDefaultCardMetadata(createdAt = createdAt)
    }
    val metadataObject = payloadJson.requireCloudObject("metadata", "$fieldPath.metadata")
    val version: Int = metadataObject.requireCloudInt("version", "$fieldPath.metadata.version")
    if (version != 1) {
        throw CloudContractMismatchException(
            "Cloud contract mismatch for $fieldPath.metadata.version: expected 1, got $version"
        )
    }
    if (metadataObject.has("source").not()) {
        throw CloudContractMismatchException(
            "Cloud contract mismatch for $fieldPath.metadata.source: expected present value, got missing"
        )
    }

    return CardMetadata(
        version = version,
        source = metadataObject.optCloudObjectOrNull("source", "$fieldPath.metadata.source")?.let { sourceObject ->
            parseCardSourceMetadata(
                metadataObject = sourceObject,
                fieldPath = "$fieldPath.metadata.source"
            )
        },
        onboardingDemo = decodeOnboardingDemoMetadata(value = metadataObject.opt("onboardingDemo")),
        maintenanceRevision = if (metadataObject.has(cardMaintenanceRevisionKey)) {
            val value = metadataObject.get(cardMaintenanceRevisionKey)
            parseCardMaintenanceRevision(value = value) ?: throw CloudContractMismatchException(
                "Cloud contract mismatch for $fieldPath.metadata.$cardMaintenanceRevisionKey: " +
                    "expected a positive safe integer, got $value"
            )
        } else {
            null
        },
        creationKind = decodeCardCreationKind(metadataObject = metadataObject)
    )
}

private fun parseCardSourceMetadata(metadataObject: JSONObject, fieldPath: String): CardSourceMetadata {
    return CardSourceMetadata(
        label = metadataObject.requireCloudNullableString("label", "$fieldPath.label"),
        author = metadataObject.requireCloudNullableString("author", "$fieldPath.author"),
        comment = metadataObject.requireCloudNullableString("comment", "$fieldPath.comment"),
        createdAt = metadataObject.requireCloudNullableString("createdAt", "$fieldPath.createdAt"),
        importedAt = metadataObject.requireCloudNullableString("importedAt", "$fieldPath.importedAt"),
        importId = metadataObject.requireCloudNullableString("importId", "$fieldPath.importId")
    )
}

internal fun SyncEntityKind.toRemoteValue(): String = when (this) {
    is SyncEntityType -> toRemoteValue()
    is PersonalSyncEntityType -> wireValue
}

internal fun SyncEntityType.toRemoteValue(): String {
    return when (this) {
        SyncEntityType.CARD -> "card"
        SyncEntityType.DECK -> "deck"
        SyncEntityType.WORKSPACE_SCHEDULER_SETTINGS -> "workspace_scheduler_settings"
        SyncEntityType.MEDIA_ASSET -> "media_asset"
        SyncEntityType.REVIEW_EVENT -> "review_event"
    }
}

internal fun SyncAction.toRemoteValue(): String {
    return when (this) {
        SyncAction.UPSERT -> "upsert"
        SyncAction.APPEND -> "append"
        SyncAction.DELETE_GUEST_DEMO -> "delete_guest_demo"
    }
}

internal fun parseLegacyEffortLevel(rawValue: String, fieldPath: String): LegacyEffortLevel {
    return when (rawValue) {
        "fast" -> LegacyEffortLevel.FAST
        "medium" -> LegacyEffortLevel.MEDIUM
        "long" -> LegacyEffortLevel.LONG
        else -> throw CloudContractMismatchException(
            "Cloud contract mismatch for $fieldPath: expected one of [fast, medium, long], got invalid string \"$rawValue\""
        )
    }
}

internal fun legacyEffortTag(effortLevel: LegacyEffortLevel): String? {
    return when (effortLevel) {
        LegacyEffortLevel.FAST -> null
        LegacyEffortLevel.MEDIUM -> legacyMediumEffortTag
        LegacyEffortLevel.LONG -> legacyLongEffortTag
    }
}

private fun parseCardOutboxTags(payloadJson: JSONObject, fieldPath: String): List<String> {
    val tags = payloadJson.requireCloudArray("tags", "$fieldPath.tags").toCloudStringList("$fieldPath.tags")
    // TODO: Remove legacy effortLevel decode once the backend wire contract drops it.
    val effortTag = payloadJson.optCloudStringOrNull("effortLevel", "$fieldPath.effortLevel")
        ?.let { rawValue ->
            legacyEffortTag(
                effortLevel = parseLegacyEffortLevel(
                    rawValue = rawValue,
                    fieldPath = "$fieldPath.effortLevel"
                )
            )
        }
    return normalizeTags(
        values = tags + listOfNotNull(effortTag),
        referenceTags = emptyList()
    )
}

internal fun parseFsrsCardState(rawValue: String, fieldPath: String): FsrsCardState {
    return when (rawValue) {
        "new" -> FsrsCardState.NEW
        "learning" -> FsrsCardState.LEARNING
        "review" -> FsrsCardState.REVIEW
        "relearning" -> FsrsCardState.RELEARNING
        else -> throw CloudContractMismatchException(
            "Cloud contract mismatch for $fieldPath: expected one of [new, learning, review, relearning], got invalid string \"$rawValue\""
        )
    }
}

internal fun parseDeckFilterDefinition(jsonObject: JSONObject, fieldPath: String): DeckFilterDefinition {
    // TODO: Remove legacy effortLevels decode once the backend wire contract drops it.
    val effortTags = jsonObject.optJSONArray("effortLevels")
        ?.toCloudStringList("$fieldPath.effortLevels")
        ?.mapIndexedNotNull { index, value ->
            legacyEffortTag(
                effortLevel = parseLegacyEffortLevel(value, "$fieldPath.effortLevels[$index]")
            )
        }
        ?: emptyList()
    val tags = jsonObject.optJSONArray("tags")?.toCloudStringList("$fieldPath.tags") ?: emptyList()
    return buildDeckFilterDefinition(
        tags = tags + effortTags
    ).copy(version = jsonObject.optCloudIntOrNull("version", "$fieldPath.version") ?: 2)
}

internal fun buildLegacySyncDeckFilterDefinitionJsonObject(filterDefinition: DeckFilterDefinition): JSONObject {
    return buildDeckFilterDefinitionJsonObject(filterDefinition = filterDefinition)
        // TODO: Remove legacy effortLevels once the backend wire contract drops it.
        .put("effortLevels", JSONArray())
}

internal fun parseOptionalCardStatus(payloadJson: JSONObject, fieldPath: String): CardStatus? {
    if (!payloadJson.has("status")) return null
    val value = payloadJson.requireCloudString("status", "$fieldPath.status")
    return CardStatus.entries.firstOrNull { status -> status.wireValue == value }
        ?: throw CloudContractMismatchException("Cloud contract mismatch at $fieldPath.status: unexpected card status '$value'.")
}

internal fun toCardSummary(card: CardWithRelations): CardSummary {
    return CardSummary(
        cardId = card.card.cardId,
        workspaceId = card.card.workspaceId,
        frontText = card.card.frontText,
        backText = card.card.backText,
        cardType = normalizeCardType(rawValue = card.card.cardType),
        metadata = decodeCardMetadataJson(metadataJson = card.card.metadataJson),
        tags = normalizeTags(card.tags.map(TagEntity::name), emptyList()),
        dueAtMillis = card.card.dueAtMillis,
        createdAtMillis = card.card.createdAtMillis,
        updatedAtMillis = card.card.updatedAtMillis,
        reps = card.card.reps,
        lapses = card.card.lapses,
        fsrsCardState = card.card.fsrsCardState,
        fsrsStepIndex = card.card.fsrsStepIndex,
        fsrsStability = card.card.fsrsStability,
        fsrsDifficulty = card.card.fsrsDifficulty,
        fsrsLastReviewedAtMillis = card.card.fsrsLastReviewedAtMillis,
        fsrsScheduledDays = card.card.fsrsScheduledDays,
        deletedAtMillis = card.card.deletedAtMillis,
        status = card.card.status
    )
}

private fun validateStudyStackTypes(stack: JSONArray) {
    require(stack.length() <= 20) { "Study stack exceeds 20 entries." }
    for (index in 0 until stack.length()) {
        val path = "study.stack[$index]"
        val entry = stack.requireCloudObject(index, path)
        entry.requireCloudInt("position", "$path.position")
        val payload = entry.requireCloudObject("payload", "$path.payload")
        payload.requireCloudInt("version", "$path.payload.version")
        val kind = payload.requireCloudString("kind", "$path.payload.kind")
        when (kind) {
            "review_rating", "review_later" -> payload.requireCloudLong("maintenanceRevision", "$path.payload.maintenanceRevision")
            "practice_rating", "practice_later" -> payload.requireCloudInt("delaySeconds", "$path.payload.delaySeconds")
        }
        if (kind == "review_rating" || kind == "practice_rating") payload.requireCloudInt("rating", "$path.payload.rating")
        if (kind == "practice_rating") payload.requireCloudBoolean("shownEarly", "$path.payload.shownEarly")
        if (kind != "review_rating") continue
        for (key in listOf("beforeSchedule", "afterSchedule")) {
            val prefix = "$path.payload.$key"
            val schedule = payload.requireCloudObject(key, prefix)
            schedule.requireCloudInt("reps", "$prefix.reps")
            schedule.requireCloudInt("lapses", "$prefix.lapses")
            schedule.requireCloudNullableInt("fsrsStepIndex", "$prefix.fsrsStepIndex")
            schedule.requireCloudNullableInt("fsrsScheduledDays", "$prefix.fsrsScheduledDays")
            for (field in listOf("fsrsStability", "fsrsDifficulty")) {
                if (!schedule.isNull(field)) schedule.requireCloudDouble(field, "$prefix.$field")
            }
        }
    }
}

internal fun parseStudyPage(json: JSONObject, after: Long, limit: Int): StudyPage {
    // Kotlin serialization accepts quoted numbers and booleans.
    validateStudyStackTypes(json.requireCloudArray("stack", "study.stack"))
    json.requireCloudInt("version", "study.version")
    json.requireCloudLong("nextCancellationSequenceId", "study.nextCancellationSequenceId")
    json.requireCloudBoolean("cancellationsHaveMore", "study.cancellationsHaveMore")
    val cancellations = json.requireCloudArray("cancellations", "study.cancellations")
    require(cancellations.length() <= minOf(500, limit)) { "Study page exceeds $limit cancellations after $after." }
    for (index in 0 until cancellations.length()) {
        val path = "study.cancellations[$index]"
        cancellations.requireCloudObject(index, path).requireCloudLong("sequenceId", "$path.sequenceId")
    }
    return studyJson.decodeFromString<StudyPage>(json.toString()).also { it.validate(after, limit) }
}
