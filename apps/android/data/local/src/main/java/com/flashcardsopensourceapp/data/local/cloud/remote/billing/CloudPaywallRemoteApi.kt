package com.flashcardsopensourceapp.data.local.cloud.remote.billing

import com.flashcardsopensourceapp.data.local.cloud.remote.transport.CloudJsonHttpClient
import com.flashcardsopensourceapp.data.local.model.cloud.CloudPaywallClaim
import com.flashcardsopensourceapp.data.local.model.cloud.CloudPaywallImpression
import com.flashcardsopensourceapp.data.local.model.cloud.CloudPaywallTrigger
import com.flashcardsopensourceapp.data.local.model.cloud.CloudPaywallState
import com.flashcardsopensourceapp.data.local.model.cloud.parseCloudPaywallImpression
import com.flashcardsopensourceapp.data.local.model.cloud.parseCloudPaywallState
import java.net.URLEncoder
import java.time.Instant
import org.json.JSONArray
import org.json.JSONObject

internal class CloudPaywallRemoteApi(private val httpClient: CloudJsonHttpClient) {
    suspend fun load(apiBaseUrl: String, authorizationHeader: String): CloudPaywallState =
        parseCloudPaywallState(httpClient.getJson(apiBaseUrl, "/me/paywall-state", authorizationHeader))

    suspend fun claim(
        apiBaseUrl: String,
        authorizationHeader: String,
        userId: String,
        claim: CloudPaywallClaim
    ): Instant? {
        val body = JSONObject().put("presentationId", claim.presentationId).put("hasSystemPrompt", claim.hasSystemPrompt)
        when (claim) {
            is CloudPaywallClaim.AppOpen -> body
                .put("trigger", CloudPaywallTrigger.APP_OPEN.wireValue)
                .put("timeZone", claim.timeZone)
                .put("previousReviewDays", JSONArray(claim.previousReviewDays.map { it.toString() }))
                .put("localAppOpenShownAt", claim.localAppOpenShownAt?.toString())
                .put("localLastShownAt", claim.localLastShownAt?.toString())
                .put("hasCurrentChatResult", claim.hasCurrentChatResult)
            is CloudPaywallClaim.ChatResult -> body
                .put("trigger", CloudPaywallTrigger.CHAT_RESULT.wireValue)
                .put("createdCardCount", claim.createdCardCount)
        }
        val path = "/me/paywall-claim?expectedAccountId=" + URLEncoder.encode(userId, "UTF-8")
        val response = httpClient.postJson(apiBaseUrl, path, authorizationHeader, body)
        val granted = response.get("granted")
        val expiresAt = response.get("expiresAt")
        return when {
            granted == true && expiresAt is String -> Instant.parse(expiresAt)
            granted == false && expiresAt == JSONObject.NULL -> null
            else -> error("Paywall claim requires a grant decision and matching expiry.")
        }
    }

    suspend fun release(apiBaseUrl: String, authorizationHeader: String, presentationId: String) {
        httpClient.postJson(apiBaseUrl, "/me/paywall-claim/$presentationId/release", authorizationHeader, JSONObject())
    }

    suspend fun record(apiBaseUrl: String, authorizationHeader: String, impression: CloudPaywallImpression): CloudPaywallState {
        val body = impression.toJson()
        parseCloudPaywallImpression(body)
        return parseCloudPaywallState(httpClient.postJson(apiBaseUrl, "/me/paywall-shown", authorizationHeader, body))
    }
}
