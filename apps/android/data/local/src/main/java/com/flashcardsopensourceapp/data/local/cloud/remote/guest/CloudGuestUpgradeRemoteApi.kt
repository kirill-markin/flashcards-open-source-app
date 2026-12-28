package com.flashcardsopensourceapp.data.local.cloud.remote.guest

import com.flashcardsopensourceapp.data.local.cloud.CardAdditionGuidePreference
import com.flashcardsopensourceapp.data.local.cloud.OfflineCardAdditionGuideIntent
import com.flashcardsopensourceapp.data.local.cloud.wire.parseFirstCardAdditionReset
import com.flashcardsopensourceapp.data.local.cloud.wire.optCloudBooleanOrNull
import com.flashcardsopensourceapp.data.local.cloud.wire.putNullableString
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.transport.CloudJsonHttpClient
import com.flashcardsopensourceapp.data.local.cloud.remote.workspace.parseCloudWorkspace
import com.flashcardsopensourceapp.data.local.cloud.wire.CloudContractMismatchException
import com.flashcardsopensourceapp.data.local.cloud.wire.optCloudArrayOrNull
import com.flashcardsopensourceapp.data.local.cloud.wire.optCloudObjectOrNull
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudBoolean
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudInt
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudObject
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudString
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeCompletion
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeDestinationUnavailableException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeDroppedEntity
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeDroppedEntityType
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradePreparation
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeReconciliation
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeSelection
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

internal class CloudGuestUpgradeRemoteApi(
    private val httpClient: CloudJsonHttpClient
) {
    suspend fun deleteGuestSession(apiBaseUrl: String, guestToken: String) {
        val response = httpClient.postJson(
            baseUrl = apiBaseUrl,
            path = "/guest-auth/session/delete",
            authorizationHeader = "Guest $guestToken",
            body = null
        )
        require(response.requireCloudBoolean("ok", "deleteGuestSession.ok")) {
            "Cloud delete-guest-session did not return ok=true."
        }
    }

    /**
     * Links a guest identity to the signed-in account for analytics and revokes the guest session.
     * No workspace is merged, created, selected or deleted. An unknown or already-revoked token is
     * a successful no-op.
     */
    suspend fun linkGuestIdentity(
        apiBaseUrl: String,
        bearerToken: String,
        guestToken: String
    ) {
        val response = httpClient.postJson(
            baseUrl = apiBaseUrl,
            path = "/guest-auth/identity/link",
            authorizationHeader = "Bearer $bearerToken",
            body = JSONObject().put("guestToken", guestToken)
        )
        require(response.requireCloudBoolean("ok", "linkGuestIdentity.ok")) {
            "Cloud link-guest-identity did not return ok=true."
        }
    }

    suspend fun initializeCardAdditionGuide(
        apiBaseUrl: String, guestToken: String, intent: OfflineCardAdditionGuideIntent
    ): CardAdditionGuidePreference? {
        val response = try {
            httpClient.postJsonOnce(
                baseUrl = apiBaseUrl,
                path = "/guest-auth/first-card-addition-onboarding",
                authorizationHeader = "Guest $guestToken",
                body = JSONObject().put("completed", intent.completed).putNullableString("resetAt", intent.resetAt?.toString())
            )
        } catch (error: CloudRemoteException) {
            if (error.statusCode == 404 && (error.errorCode == null || error.errorCode == "NOT_FOUND")) return null
            throw error
        }
        return CardAdditionGuidePreference(
            completed = response.optCloudBooleanOrNull("firstCardAdditionOnboardingCompleted", "guestGuide.firstCardAdditionOnboardingCompleted"),
            reset = parseFirstCardAdditionReset(response, "guestGuide")
        )
    }

    suspend fun prepareGuestUpgrade(
        apiBaseUrl: String,
        bearerToken: String,
        guestToken: String
    ): CloudGuestUpgradePreparation {
        val response = httpClient.postJson(
            baseUrl = apiBaseUrl,
            path = "/guest-auth/upgrade/prepare",
            authorizationHeader = "Bearer $bearerToken",
            body = JSONObject().put("guestToken", guestToken)
        )
        val mode = parseGuestUpgradeMode(
            rawMode = response.requireCloudString("mode", "guestUpgradePrepare.mode"),
            fieldPath = "guestUpgradePrepare.mode"
        )
        val destinationWorkspaceId = if (response.has("demoOnlyDestinationWorkspaceId")) {
            response.requireCloudString("demoOnlyDestinationWorkspaceId", "guestUpgradePrepare.demoOnlyDestinationWorkspaceId")
        } else {
            null
        }
        if (destinationWorkspaceId != null &&
            (mode != CloudGuestUpgradeMode.MERGE_REQUIRED || destinationWorkspaceId.isBlank())) {
            throw CloudContractMismatchException(
                "Cloud contract mismatch for guestUpgradePrepare.demoOnlyDestinationWorkspaceId: " +
                    "expected a nonblank destination with merge_required mode."
            )
        }
        return CloudGuestUpgradePreparation(mode = mode, demoOnlyDestinationWorkspaceId = destinationWorkspaceId)
    }

    suspend fun completeGuestUpgrade(
        apiBaseUrl: String,
        bearerToken: String,
        guestToken: String,
        selection: CloudGuestUpgradeSelection,
        guestWorkspaceSyncedAndOutboxDrained: Boolean,
        supportsDroppedEntities: Boolean
    ): CloudGuestUpgradeCompletion {
        val request = buildGuestUpgradeCompleteRequest(
            guestToken = guestToken,
            selection = selection,
            guestWorkspaceSyncedAndOutboxDrained = guestWorkspaceSyncedAndOutboxDrained,
            supportsDroppedEntities = supportsDroppedEntities
        )
        while (true) {
            currentCoroutineContext().ensureActive()
            val response = try {
                httpClient.postJsonResponse(
                    baseUrl = apiBaseUrl,
                    path = "/guest-auth/upgrade/complete",
                    authorizationHeader = "Bearer $bearerToken",
                    body = request
                )
            } catch (error: CloudRemoteException) {
                if (selection is CloudGuestUpgradeSelection.Existing && error.isRejectedGuestUpgradeDestination()) {
                    throw CloudGuestUpgradeDestinationUnavailableException(selection.workspaceId, error)
                }
                throw error
            }
            when (response.statusCode) {
                200 -> return parseGuestUpgradeCompletion(response.body)
                202 -> delay(parseGuestUpgradeRetryDelay(response.body))
                else -> throw CloudContractMismatchException(
                    "Cloud guest upgrade expected HTTP 200 or 202, received ${response.statusCode}."
                )
            }
        }
    }

    private fun parseGuestUpgradeRetryDelay(response: JSONObject): Long {
        val status = response.requireCloudString("status", "guestUpgradeComplete.status")
        val retryAfterMs = response.requireCloudInt("retryAfterMs", "guestUpgradeComplete.retryAfterMs")
        if (status != "pending" || retryAfterMs !in 500..10_000 || response.has("workspace")) {
            throw CloudContractMismatchException(
                "Cloud guest upgrade HTTP 202 expected pending status and retryAfterMs from 500 to 10000 without a workspace."
            )
        }
        return retryAfterMs.toLong()
    }

    private fun parseGuestUpgradeCompletion(response: JSONObject): CloudGuestUpgradeCompletion {
        if (response.opt("status") == "pending") {
            throw CloudContractMismatchException("Cloud guest upgrade pending status requires HTTP 202.")
        }
        return CloudGuestUpgradeCompletion(
            workspace = parseCloudWorkspace(
                workspace = response.requireCloudObject("workspace", "guestUpgradeComplete.workspace"),
                isSelected = true,
                fieldPath = "guestUpgradeComplete.workspace"
            ),
            reconciliation = parseGuestUpgradeReconciliation(
                response = response
            )
        )
    }
}

private fun CloudRemoteException.isRejectedGuestUpgradeDestination(): Boolean {
    if (statusCode != 404 || errorCode != "WORKSPACE_NOT_FOUND") {
        return false
    }
    val body = responseBody ?: return false
    return try {
        JSONObject(body).optJSONObject("details")?.opt("guestUpgradeDestinationUnavailable") == true
    } catch (_: JSONException) {
        false
    }
}

internal fun buildGuestUpgradeCompleteRequest(
    guestToken: String,
    selection: CloudGuestUpgradeSelection,
    guestWorkspaceSyncedAndOutboxDrained: Boolean,
    supportsDroppedEntities: Boolean
): JSONObject {
    return JSONObject()
        .put("guestToken", guestToken)
        .put("selection", encodeGuestUpgradeSelection(selection = selection))
        .put("guestWorkspaceSyncedAndOutboxDrained", guestWorkspaceSyncedAndOutboxDrained)
        .put("supportsDroppedEntities", supportsDroppedEntities)
        .put("supportsBackgroundTransfer", true)
}

private fun encodeGuestUpgradeSelection(selection: CloudGuestUpgradeSelection): JSONObject {
    return when (selection) {
        is CloudGuestUpgradeSelection.Existing -> JSONObject()
            .put("type", "existing")
            .put("workspaceId", selection.workspaceId)
            .put("discardDemoOnly", selection.discardDemoOnly)

        is CloudGuestUpgradeSelection.CreateNew -> JSONObject()
            .put("type", "create_new")
            .apply {
                if (selection.name != null) {
                    put("name", selection.name)
                }
            }
    }
}

private fun parseGuestUpgradeMode(rawMode: String, fieldPath: String): CloudGuestUpgradeMode {
    return when (rawMode) {
        "bound" -> CloudGuestUpgradeMode.BOUND
        "merge_required" -> CloudGuestUpgradeMode.MERGE_REQUIRED
        else -> {
            throw CloudContractMismatchException(
                "Cloud contract mismatch for $fieldPath: expected one of [bound, merge_required], got invalid string \"$rawMode\""
            )
        }
    }
}

private fun parseGuestUpgradeReconciliation(response: JSONObject): CloudGuestUpgradeReconciliation? {
    val droppedEntities = response.optCloudObjectOrNull(
        key = "droppedEntities",
        fieldPath = "guestUpgradeComplete.droppedEntities"
    ) ?: return null
    val droppedCardIds = droppedEntities.optCloudArrayOrNull(
        key = "cardIds",
        fieldPath = "guestUpgradeComplete.droppedEntities.cardIds"
    ) ?: JSONArray()
    val droppedDeckIds = droppedEntities.optCloudArrayOrNull(
        key = "deckIds",
        fieldPath = "guestUpgradeComplete.droppedEntities.deckIds"
    ) ?: JSONArray()
    val droppedReviewEventIds = droppedEntities.optCloudArrayOrNull(
        key = "reviewEventIds",
        fieldPath = "guestUpgradeComplete.droppedEntities.reviewEventIds"
    ) ?: JSONArray()
    return CloudGuestUpgradeReconciliation(
        droppedEntities = buildList {
            for (index in 0 until droppedCardIds.length()) {
                add(
                    CloudGuestUpgradeDroppedEntity(
                        entityType = CloudGuestUpgradeDroppedEntityType.CARD,
                        entityId = droppedCardIds.requireCloudString(
                            index = index,
                            fieldPath = "guestUpgradeComplete.droppedEntities.cardIds[$index]"
                        )
                    )
                )
            }
            for (index in 0 until droppedDeckIds.length()) {
                add(
                    CloudGuestUpgradeDroppedEntity(
                        entityType = CloudGuestUpgradeDroppedEntityType.DECK,
                        entityId = droppedDeckIds.requireCloudString(
                            index = index,
                            fieldPath = "guestUpgradeComplete.droppedEntities.deckIds[$index]"
                        )
                    )
                )
            }
            for (index in 0 until droppedReviewEventIds.length()) {
                add(
                    CloudGuestUpgradeDroppedEntity(
                        entityType = CloudGuestUpgradeDroppedEntityType.REVIEW_EVENT,
                        entityId = droppedReviewEventIds.requireCloudString(
                            index = index,
                            fieldPath = "guestUpgradeComplete.droppedEntities.reviewEventIds[$index]"
                        )
                    )
                )
            }
        }
    )
}
