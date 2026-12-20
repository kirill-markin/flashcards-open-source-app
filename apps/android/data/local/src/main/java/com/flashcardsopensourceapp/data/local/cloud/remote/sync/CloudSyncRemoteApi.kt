package com.flashcardsopensourceapp.data.local.cloud.remote.sync

import android.util.Log
import com.flashcardsopensourceapp.core.observability.ClientDeviceType
import com.flashcardsopensourceapp.core.observability.androidClientOsName
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.transport.CloudJsonHttpClient
import com.flashcardsopensourceapp.data.local.cloud.remote.transport.CloudJsonHttpResponse
import com.flashcardsopensourceapp.data.local.cloud.wire.CloudContractMismatchException
import com.flashcardsopensourceapp.data.local.cloud.wire.logUnreadableCloudEntitlement
import com.flashcardsopensourceapp.data.local.cloud.wire.optCloudBooleanOrNull
import com.flashcardsopensourceapp.data.local.cloud.wire.optCloudLongOrNull
import com.flashcardsopensourceapp.data.local.cloud.wire.optCloudObjectOrNull
import com.flashcardsopensourceapp.data.local.cloud.wire.optCloudStringOrNull
import com.flashcardsopensourceapp.data.local.cloud.wire.parseCloudEntitlement
import com.flashcardsopensourceapp.data.local.cloud.wire.parseOptionalReviewTimeZone
import com.flashcardsopensourceapp.data.local.cloud.wire.parsePracticeHistoryPage
import com.flashcardsopensourceapp.data.local.cloud.wire.putNullableString
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudArray
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudBoolean
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudInt
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudLong
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudNullableString
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudObject
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudString
import com.flashcardsopensourceapp.data.local.cloud.wire.toRemoteValue
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement
import com.flashcardsopensourceapp.data.local.model.sync.PersonalSyncEntityType
import com.flashcardsopensourceapp.data.local.model.sync.PracticeHistoryPage
import com.flashcardsopensourceapp.data.local.model.sync.SyncAction
import com.flashcardsopensourceapp.data.local.model.sync.SyncEntityKind
import com.flashcardsopensourceapp.data.local.model.sync.SyncEntityType
import org.json.JSONArray
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudNullableLong
import org.json.JSONObject

/*
 Keep Android sync wire payloads aligned with:
 - apps/backend/src/sync/contracts/input.ts
 - apps/backend/src/sync/contracts/types.ts
 - apps/ios/Flashcards/Flashcards/Cloud/Sync/Contracts/CloudSyncWireContracts.swift
 */

data class RemoteSyncChange(
    val changeId: Long,
    val entityType: SyncEntityKind,
    val entityId: String,
    val action: String,
    val payload: JSONObject
)

data class RemoteBootstrapEntry(
    val entityType: SyncEntityKind,
    val entityId: String,
    val action: String,
    val payload: JSONObject
)

data class RemotePullResponse(
    val changes: List<RemoteSyncChange>,
    val nextHotChangeId: Long,
    val hasMore: Boolean,
    /** Null when the backend could not resolve it or it was unreadable, which means unknown, never free. */
    val entitlement: CloudEntitlement?,
    val reviewDeferralsIncluded: Boolean,
    val study: JSONObject?,
    val deviceAheadMillis: Long?
) {
    constructor(
        changes: List<RemoteSyncChange>, nextHotChangeId: Long, hasMore: Boolean, entitlement: CloudEntitlement?,
        reviewDeferralsIncluded: Boolean
    ) : this(changes, nextHotChangeId, hasMore, entitlement, reviewDeferralsIncluded, null, null)

    constructor(changes: List<RemoteSyncChange>, nextHotChangeId: Long, hasMore: Boolean, entitlement: CloudEntitlement?) :
        this(changes, nextHotChangeId, hasMore, entitlement, false)
}

data class RemoteBootstrapPullResponse(
    val entries: List<RemoteBootstrapEntry>,
    val nextCursor: String?,
    val hasMore: Boolean,
    val bootstrapHotChangeId: Long,
    val remoteIsEmpty: Boolean,
    val reviewDeferralsIncluded: Boolean
) {
    init {
        if (!reviewDeferralsIncluded && entries.any { it.entityType is PersonalSyncEntityType }) {
            throw CloudContractMismatchException("Bootstrap returned personal changes without confirming the requested scope.")
        }
    }

    constructor(
        entries: List<RemoteBootstrapEntry>, nextCursor: String?, hasMore: Boolean,
        bootstrapHotChangeId: Long, remoteIsEmpty: Boolean
    ) : this(entries, nextCursor, hasMore, bootstrapHotChangeId, remoteIsEmpty, false)
}

data class RemoteBootstrapPushResponse(
    val appliedEntriesCount: Int,
    val bootstrapHotChangeId: Long?
)

data class RemoteReviewHistoryEvent(
    val reviewEventId: String,
    val workspaceId: String,
    val cardId: String,
    val replicaId: String,
    val clientEventId: String,
    val rating: Int,
    val reviewedAtClient: String,
    val reviewedAtServer: String,
    val reviewedTimeZone: String?
)

data class RemoteReviewHistoryPullResponse(
    val reviewEvents: List<RemoteReviewHistoryEvent>,
    val nextReviewSequenceId: Long,
    val hasMore: Boolean,
    val practiceHistory: PracticeHistoryPage?
) {
    constructor(reviewEvents: List<RemoteReviewHistoryEvent>, nextReviewSequenceId: Long, hasMore: Boolean) :
        this(reviewEvents, nextReviewSequenceId, hasMore, null)
}

data class RemoteReviewHistoryImportResponse(
    val importedCount: Int,
    val duplicateCount: Int,
    val nextReviewSequenceId: Long?
)

enum class RemotePushAcknowledgement { APPLIED, IGNORED, DUPLICATE }

data class RemotePushOperationResult(
    val operationId: String,
    val resultingHotChangeId: Long?,
    val entityType: String?,
    val entityId: String?,
    val status: RemotePushAcknowledgement
) {
    constructor(operationId: String, resultingHotChangeId: Long?, entityType: String?, entityId: String?) :
        this(operationId, resultingHotChangeId, entityType, entityId, RemotePushAcknowledgement.APPLIED)

    constructor(operationId: String, resultingHotChangeId: Long?) : this(operationId, resultingHotChangeId, null, null)
}

data class RejectedPushOperation(val entityType: String, val entityId: String, val error: String)

data class RemotePushResponse(
    val operations: List<RemotePushOperationResult>,
    val operationFailures: Map<String, String>,
    val supersededDeferrals: Map<String, String>,
    val rejectedPracticeAnswers: Map<String, String>,
    val rejections: Map<String, RejectedPushOperation>
) {
    constructor(
        operations: List<RemotePushOperationResult>, operationFailures: Map<String, String>,
        supersededDeferrals: Map<String, String>, rejectedPracticeAnswers: Map<String, String>
    ) : this(operations, operationFailures, supersededDeferrals, rejectedPracticeAnswers, emptyMap())

    constructor(operations: List<RemotePushOperationResult>, operationFailures: Map<String, String>) :
        this(operations, operationFailures, emptyMap(), emptyMap())

    constructor(operations: List<RemotePushOperationResult>) : this(operations, emptyMap())
}

internal class CloudSyncRemoteApi(
    private val httpClient: CloudJsonHttpClient,
    private val isAutomation: Boolean,
    private val clientDeviceTypeProvider: () -> ClientDeviceType?
) {
    suspend fun push(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        body: JSONObject
    ): RemotePushResponse {
        val path = "/workspaces/$workspaceId/sync/push"
        val declaredBody = withInstallationDeclarations(body = body)
        val operations = body.getJSONArray("operations")
        val hasGuardedCleanup = (0 until operations.length()).any { index ->
            operations.getJSONObject(index).optString("action") == SyncAction.DELETE_GUEST_DEMO.toRemoteValue()
        }
        // A refusal can release a first cleanup claim only if this call sent the body once.
        val response = if (hasGuardedCleanup) {
            httpClient.postJsonOnce(apiBaseUrl, path, authorizationHeader, declaredBody)
        } else {
            httpClient.postJson(apiBaseUrl, path, authorizationHeader, declaredBody)
        }
        return parseRemotePushResponse(response = response)
    }

    suspend fun pull(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        body: JSONObject
    ): RemotePullResponse {
        val page = postHotPage(apiBaseUrl, "/workspaces/$workspaceId/sync/pull", authorizationHeader, body)
        val response = page.body
        return RemotePullResponse(
            deviceAheadMillis = page.deviceAheadMillis,
            changes = parseHotChanges(response.requireCloudArray("changes", "pull.changes")),
            nextHotChangeId = response.requireCloudLong("nextHotChangeId", "pull.nextHotChangeId"),
            hasMore = response.requireCloudBoolean("hasMore", "pull.hasMore"),
            entitlement = parsePullEntitlementOrNull(response = response),
            study = if (response.has("study")) response.requireCloudObject("study", "pull.study") else null,
            reviewDeferralsIncluded = response.optCloudBooleanOrNull(
                "reviewDeferralsIncluded", "pull.reviewDeferralsIncluded"
            ) == true
        )
    }

    /** Decoded apart from the hot-change contract, so a bad entitlement keeps the last one and never stops sync. */
    private fun parsePullEntitlementOrNull(response: JSONObject): CloudEntitlement? {
        return try {
            response.optCloudObjectOrNull("entitlement", "pull.entitlement")?.let { entitlement ->
                parseCloudEntitlement(json = entitlement, fieldPath = "pull.entitlement")
            }
        } catch (error: CloudContractMismatchException) {
            logUnreadableCloudEntitlement(source = "pull", error = error)
            null
        }
    }

    suspend fun bootstrapPull(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        body: JSONObject
    ): RemoteBootstrapPullResponse {
        val response = postHotPage(apiBaseUrl, "/workspaces/$workspaceId/sync/bootstrap", authorizationHeader, body).body

        return RemoteBootstrapPullResponse(
            entries = parseBootstrapEntries(response.requireCloudArray("entries", "bootstrap.entries")),
            nextCursor = response.requireCloudNullableString("nextCursor", "bootstrap.nextCursor"),
            hasMore = response.requireCloudBoolean("hasMore", "bootstrap.hasMore"),
            bootstrapHotChangeId = response.requireCloudLong("bootstrapHotChangeId", "bootstrap.bootstrapHotChangeId"),
            remoteIsEmpty = response.requireCloudBoolean("remoteIsEmpty", "bootstrap.remoteIsEmpty"),
            reviewDeferralsIncluded = response.optCloudBooleanOrNull(
                "reviewDeferralsIncluded", "bootstrap.reviewDeferralsIncluded"
            ) == true
        )
    }

    private suspend fun postHotPage(
        apiBaseUrl: String,
        path: String,
        authorizationHeader: String,
        body: JSONObject
    ): CloudJsonHttpResponse {
        val request = withInstallationDeclarations(body)
        return try {
            httpClient.postJsonResponse(apiBaseUrl, path, authorizationHeader, request)
        } catch (error: CloudRemoteException) {
            if (error.statusCode != 400 || error.errorCode != "SYNC_INVALID_INPUT" ||
                !request.optBoolean("includeReviewDeferrals")
            ) throw error
            // Strict legacy hosts reject unknown keys. A legacy page cannot complete the private snapshot.
            Log.w("ReviewSync", "event=retry_legacy_hot_page path=$path", error)
            request.remove("study")
            request.remove("includeReviewDeferrals")
            request.remove("reviewDeferralsOnly")
            httpClient.postJsonResponse(apiBaseUrl, path, authorizationHeader, request)
        }
    }

    suspend fun bootstrapPush(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        body: JSONObject
    ): RemoteBootstrapPushResponse {
        val response = httpClient.postJson(
            baseUrl = apiBaseUrl,
            path = "/workspaces/$workspaceId/sync/bootstrap",
            authorizationHeader = authorizationHeader,
            body = withInstallationDeclarations(body = body)
        )

        return RemoteBootstrapPushResponse(
            appliedEntriesCount = response.requireCloudInt("appliedEntriesCount", "bootstrapPush.appliedEntriesCount"),
            bootstrapHotChangeId = response.optCloudLongOrNull("bootstrapHotChangeId", "bootstrapPush.bootstrapHotChangeId")
        )
    }

    suspend fun pullReviewHistory(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        body: JSONObject
    ): RemoteReviewHistoryPullResponse {
        val response = httpClient.postJson(
            baseUrl = apiBaseUrl,
            path = "/workspaces/$workspaceId/sync/review-history/pull",
            authorizationHeader = authorizationHeader,
            body = withInstallationDeclarations(body = body)
        )

        val limit = body.getInt("limit")
        val previous = body.getLong("afterReviewSequenceId")
        val rows = response.requireCloudArray("reviewEvents", "reviewHistoryPull.reviewEvents")
        val next = response.requireCloudLong("nextReviewSequenceId", "reviewHistoryPull.nextReviewSequenceId")
        val hasMore = response.requireCloudBoolean("hasMore", "reviewHistoryPull.hasMore")
        if (rows.length() > limit || next !in previous..9_007_199_254_740_991L ||
            (rows.length() == 0 && (hasMore || next != previous)) || next - previous < rows.length()
        ) {
            throw CloudContractMismatchException("Invalid review history page after $previous for workspace '$workspaceId'.")
        }
        return RemoteReviewHistoryPullResponse(
            reviewEvents = parseReviewHistoryEvents(rows),
            nextReviewSequenceId = next,
            hasMore = hasMore,
            practiceHistory = if (body.has("afterPracticeSequenceId")) {
                parsePracticeHistoryPage(
                    response = response,
                    workspaceId = workspaceId,
                    afterPracticeSequenceId = body.getLong("afterPracticeSequenceId"),
                    limit = limit
                )
            } else null
        )
    }

    suspend fun importReviewHistory(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        body: JSONObject
    ): RemoteReviewHistoryImportResponse {
        val response = httpClient.postJson(
            baseUrl = apiBaseUrl,
            path = "/workspaces/$workspaceId/sync/review-history/import",
            authorizationHeader = authorizationHeader,
            body = withInstallationDeclarations(body = body)
        )

        return RemoteReviewHistoryImportResponse(
            importedCount = response.requireCloudInt("importedCount", "reviewHistoryImport.importedCount"),
            duplicateCount = response.requireCloudInt("duplicateCount", "reviewHistoryImport.duplicateCount"),
            nextReviewSequenceId = response.optCloudLongOrNull("nextReviewSequenceId", "reviewHistoryImport.nextReviewSequenceId")
        )
    }

    /**
     * Adds the automation declaration and the client device facts the backend stores on the
     * installation. They ride on every sync body rather than on one chosen call, because the request
     * that first registers the installation is not fixed. Returns a copy; the caller's body is left
     * alone.
     */
    private fun withInstallationDeclarations(body: JSONObject): JSONObject {
        val declaredBody = JSONObject()
        body.keys().forEach { key -> declaredBody.put(key, body.get(key)) }
        declaredBody.put("osName", androidClientOsName)
        declaredBody.putNullableString(key = "deviceType", value = clientDeviceTypeProvider()?.wireValue)
        if (isAutomation) {
            declaredBody.put("isAutomation", true)
        }
        return declaredBody
    }
}

internal fun parseRemotePushResponse(response: JSONObject): RemotePushResponse {
    val operations = response.requireCloudArray("operations", "push.operations")
    val acknowledgements = mutableListOf<RemotePushOperationResult>()
    val failures = mutableMapOf<String, String>()
    val supersededDeferrals = mutableMapOf<String, String>()
    val rejectedPracticeAnswers = mutableMapOf<String, String>()
    val rejections = mutableMapOf<String, RejectedPushOperation>()
    val seen = mutableSetOf<String>()
    for (index in 0 until operations.length()) {
        val fieldPath = "push.operations[$index]"
        val entry = operations.requireCloudObject(index, fieldPath)
        val operationId = entry.requireCloudString("operationId", "$fieldPath.operationId")
        val status = entry.requireCloudString("status", "$fieldPath.status")
        require(seen.add(operationId)) { "Duplicate receipt for '$operationId'." }
        val type = entry.optString("entityType")
        val study = type == "study_action" || type == "study_undo"
        if (study && status != "rejected") {
            entry.requireCloudString("entityId", "$fieldPath.entityId")
            val error = entry.requireCloudNullableString("error", "$fieldPath.error")
            val hotId = entry.requireCloudNullableLong("resultingHotChangeId", "$fieldPath.resultingHotChangeId")
            require(status in setOf("applied", "duplicate") && error == null &&
                (hotId == null || hotId in 1..9007199254740991L)
            ) { "Invalid study receipt for '$operationId', status '$status'." }
        }
        val acknowledgement = when (status) {
            "applied" -> RemotePushAcknowledgement.APPLIED
            "ignored" -> RemotePushAcknowledgement.IGNORED
            "duplicate" -> RemotePushAcknowledgement.DUPLICATE
            else -> null
        }
        if (entry.optString("entityType") == PersonalSyncEntityType.REVIEW_DEFERRAL.wireValue &&
            (status == "rejected" || acknowledgement == RemotePushAcknowledgement.IGNORED)
        ) {
            supersededDeferrals[operationId] = entry.requireCloudString("entityId", "$fieldPath.entityId")
        }
        if (status == "rejected" && entry.optString("entityType") == PersonalSyncEntityType.PRACTICE_ANSWER.wireValue) {
            rejectedPracticeAnswers[operationId] = entry.requireCloudString("entityId", "$fieldPath.entityId")
        }
        if (acknowledgement != null) {
            acknowledgements.add(
                RemotePushOperationResult(
                    operationId = operationId,
                    resultingHotChangeId = entry.optCloudLongOrNull("resultingHotChangeId", "$fieldPath.resultingHotChangeId"),
                    entityType = entry.optCloudStringOrNull("entityType", "$fieldPath.entityType"),
                    entityId = entry.optCloudStringOrNull("entityId", "$fieldPath.entityId"),
                    status = acknowledgement
                )
            )
        } else {
            val reason = entry.optCloudStringOrNull("error", "$fieldPath.error")?.takeIf(String::isNotBlank)
            failures[operationId] = reason ?: "Cloud returned status '$status'."
            // Keep incomplete refusals retryable without discarding other verified rejections in the batch.
            if (status == "rejected" && (study || type == "card") && reason != null &&
                entry.opt("resultingHotChangeId") === JSONObject.NULL
            ) {
                val entityId = entry.opt("entityId") as? String
                if (!entityId.isNullOrBlank()) rejections[operationId] = RejectedPushOperation(type, entityId, reason)
            }
        }
    }
    return RemotePushResponse(acknowledgements, failures, supersededDeferrals, rejectedPracticeAnswers, rejections)
}

private fun parseHotChanges(changes: JSONArray): List<RemoteSyncChange> {
    return buildList {
        for (index in 0 until changes.length()) {
            val change = changes.requireCloudObject(index, "pull.changes[$index]")
            add(
                RemoteSyncChange(
                    changeId = change.requireCloudLong("changeId", "pull.changes[$index].changeId"),
                    entityType = parseRemoteSyncEntityType(
                        rawValue = change.requireCloudString("entityType", "pull.changes[$index].entityType"),
                        fieldPath = "pull.changes[$index].entityType"
                    ),
                    entityId = change.requireCloudString("entityId", "pull.changes[$index].entityId"),
                    action = change.requireCloudString("action", "pull.changes[$index].action"),
                    payload = change.requireCloudObject("payload", "pull.changes[$index].payload")
                )
            )
        }
    }
}

private fun parseBootstrapEntries(entries: JSONArray): List<RemoteBootstrapEntry> {
    return buildList {
        for (index in 0 until entries.length()) {
            val entry = entries.requireCloudObject(index, "bootstrap.entries[$index]")
            add(
                RemoteBootstrapEntry(
                    entityType = parseRemoteSyncEntityType(
                        rawValue = entry.requireCloudString("entityType", "bootstrap.entries[$index].entityType"),
                        fieldPath = "bootstrap.entries[$index].entityType"
                    ),
                    entityId = entry.requireCloudString("entityId", "bootstrap.entries[$index].entityId"),
                    action = entry.requireCloudString("action", "bootstrap.entries[$index].action"),
                    payload = entry.requireCloudObject("payload", "bootstrap.entries[$index].payload")
                )
            )
        }
    }
}

private fun parseReviewHistoryEvents(events: JSONArray): List<RemoteReviewHistoryEvent> {
    return buildList {
        for (index in 0 until events.length()) {
            val event = events.requireCloudObject(index, "reviewHistoryPull.reviewEvents[$index]")
            add(
                RemoteReviewHistoryEvent(
                    reviewEventId = event.requireCloudString(
                        "reviewEventId",
                        "reviewHistoryPull.reviewEvents[$index].reviewEventId"
                    ),
                    workspaceId = event.requireCloudString(
                        "workspaceId",
                        "reviewHistoryPull.reviewEvents[$index].workspaceId"
                    ),
                    cardId = event.requireCloudString("cardId", "reviewHistoryPull.reviewEvents[$index].cardId"),
                    replicaId = event.requireCloudString("replicaId", "reviewHistoryPull.reviewEvents[$index].replicaId"),
                    clientEventId = event.requireCloudString(
                        "clientEventId",
                        "reviewHistoryPull.reviewEvents[$index].clientEventId"
                    ),
                    rating = event.requireCloudInt("rating", "reviewHistoryPull.reviewEvents[$index].rating"),
                    reviewedAtClient = event.requireCloudString(
                        "reviewedAtClient",
                        "reviewHistoryPull.reviewEvents[$index].reviewedAtClient"
                    ),
                    reviewedAtServer = event.requireCloudString(
                        "reviewedAtServer",
                        "reviewHistoryPull.reviewEvents[$index].reviewedAtServer"
                    ),
                    reviewedTimeZone = parseOptionalReviewTimeZone(
                        rawValue = event.optCloudStringOrNull(
                            "reviewedTimeZone",
                            "reviewHistoryPull.reviewEvents[$index].reviewedTimeZone"
                        ),
                        fieldPath = "reviewHistoryPull.reviewEvents[$index].reviewedTimeZone"
                    )
                )
            )
        }
    }
}

private fun parseRemoteSyncEntityType(rawValue: String, fieldPath: String): SyncEntityKind {
    return when (rawValue) {
        "card" -> SyncEntityType.CARD
        "deck" -> SyncEntityType.DECK
        "workspace_scheduler_settings" -> SyncEntityType.WORKSPACE_SCHEDULER_SETTINGS
        "media_asset" -> SyncEntityType.MEDIA_ASSET
        PersonalSyncEntityType.REVIEW_DEFERRAL.wireValue -> PersonalSyncEntityType.REVIEW_DEFERRAL
        "review_event" -> SyncEntityType.REVIEW_EVENT
        else -> throw CloudContractMismatchException(
            "Cloud contract mismatch for $fieldPath: unsupported hot entity \"$rawValue\""
        )
    }
}
