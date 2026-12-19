package com.flashcardsopensourceapp.app.store

import android.util.AtomicFile
import com.flashcardsopensourceapp.data.local.repository.billing.GoogleBillingAccount
import com.flashcardsopensourceapp.data.local.repository.billing.GoogleBillingIdentity
import com.flashcardsopensourceapp.data.local.cloud.remote.billing.GooglePlayProduct
import com.flashcardsopensourceapp.data.local.cloud.remote.billing.GooglePurchaseMode
import java.io.File
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

internal data class GooglePlayLaunch(
    val account: GoogleBillingAccount,
    val product: GooglePlayProduct,
    val stylePresentationId: String?,
    val launchId: UUID?
)

internal class GooglePlayPendingPurchase(
    val token: String,
    val identity: GoogleBillingIdentity,
    val product: GooglePlayProduct,
    val mode: GooglePurchaseMode,
    val awaitingPayment: Boolean,
    val stylePresentationId: String?,
    val candidateLaunchIds: Set<UUID>
) {
    fun afterRejection(rejectedId: UUID, matched: GooglePlayLaunch?): GooglePlayPendingPurchase =
        GooglePlayPendingPurchase(
            token = token,
            identity = identity,
            product = product,
            mode = if (matched != null) GooglePurchaseMode.EXPLICIT else mode,
            awaitingPayment = awaitingPayment,
            stylePresentationId = stylePresentationId ?: matched?.stylePresentationId,
            candidateLaunchIds = if (matched == null) candidateLaunchIds - rejectedId else emptySet()
        )
}

internal data class GooglePlayPendingState(
    val launches: List<GooglePlayLaunch>,
    val purchases: List<GooglePlayPendingPurchase>
) {
    fun retainsStyleCapture(id: String): Boolean =
        launches.any { it.stylePresentationId == id } || purchases.any { it.stylePresentationId == id }
}

internal class GooglePlaySubscriptionStorageException : IllegalStateException(
    "Google Play purchase recovery could not be saved or read. Retry or use Restore."
)

// noBackupFilesDir prevents purchase tokens and an old install identity from migrating together.
internal class GooglePlaySubscriptionPendingStore(noBackupDirectory: File) {
    private val file = AtomicFile(File(noBackupDirectory, "google-play-subscription.json"))

    fun load(): GooglePlayPendingState {
        if (!file.baseFile.exists() && !File(file.baseFile.path + ".bak").exists()) {
            return GooglePlayPendingState(launches = emptyList(), purchases = emptyList())
        }
        try {
            val json = JSONObject(file.readFully().toString(Charsets.UTF_8))
            val launches = if (json.has("launches")) {
                val values = json.getJSONArray("launches")
                List(values.length()) { index -> decodeLaunch(values.getJSONObject(index)) }
            } else if (!json.isNull("launch")) {
                listOf(decodeLaunch(json.getJSONObject("launch")))
            } else emptyList()
            val values = json.getJSONArray("purchases")
            val purchases = MutableList(values.length()) { index ->
                val value = values.getJSONObject(index)
                GooglePlayPendingPurchase(
                    token = value.getString("token"),
                    identity = decodeIdentity(value),
                    product = decodeProduct(value),
                    mode = GooglePurchaseMode.valueOf(value.getString("intent")),
                    awaitingPayment = value.has("productId") && value.getBoolean("awaitingPayment"),
                    stylePresentationId = value.stylePresentationId(),
                    candidateLaunchIds = if (value.has("candidateLaunchIds")) {
                        val ids = value.getJSONArray("candidateLaunchIds")
                        List(ids.length()) { UUID.fromString(ids.getString(it)) }.toSet()
                    } else emptySet()
                )
            }
            // Legacy pendingLaunchToken may already be queued for verification after payment.
            if (launches.isNotEmpty() && !json.isNull("pendingLaunchToken")) {
                val launch = launches.single()
                val token = json.getString("pendingLaunchToken")
                if (purchases.none { it.token == token }) {
                    purchases.add(GooglePlayPendingPurchase(
                        token, launch.account.identity, launch.product, GooglePurchaseMode.EXPLICIT,
                        awaitingPayment = true, stylePresentationId = launch.stylePresentationId, candidateLaunchIds = emptySet()
                    ))
                }
                return GooglePlayPendingState(launches = emptyList(), purchases = purchases)
            }
            return GooglePlayPendingState(launches = launches, purchases = purchases)
        } catch (error: Exception) {
            throw GooglePlaySubscriptionStorageException()
        }
    }

    fun save(state: GooglePlayPendingState) {
        val json = JSONObject()
            .put("launches", JSONArray().also { values ->
                state.launches.forEach { launch ->
                    values.put(encodeIdentity(launch.account.identity)
                        .put("accountId", launch.account.obfuscatedAccountId)
                        .put("launchId", launch.launchId?.toString())
                        .put("stylePresentationId", launch.stylePresentationId)
                        .put("productId", launch.product.productId))
                }
            })
            .put("purchases", JSONArray().also { values ->
                state.purchases.forEach { purchase ->
                    values.put(encodeIdentity(purchase.identity)
                        .put("token", purchase.token)
                        .put("stylePresentationId", purchase.stylePresentationId)
                        .put("candidateLaunchIds", JSONArray(purchase.candidateLaunchIds.map(UUID::toString)))
                        .put("productId", purchase.product.productId)
                        .put("awaitingPayment", purchase.awaitingPayment)
                        .put("intent", purchase.mode.name))
                }
            })
        try {
            val stream = file.startWrite()
            try {
                stream.write(json.toString().toByteArray(Charsets.UTF_8))
                file.finishWrite(stream)
            } catch (error: Exception) {
                file.failWrite(stream)
                throw error
            }
        } catch (error: Exception) {
            throw GooglePlaySubscriptionStorageException()
        }
    }
}

private fun decodeLaunch(value: JSONObject): GooglePlayLaunch = GooglePlayLaunch(
    account = GoogleBillingAccount(identity = decodeIdentity(value), obfuscatedAccountId = value.getString("accountId")),
    product = decodeProduct(value),
    stylePresentationId = value.stylePresentationId(),
    launchId = if (value.isNull("launchId")) null else UUID.fromString(value.getString("launchId"))
)

private fun JSONObject.stylePresentationId(): String? =
    if (isNull("stylePresentationId")) null else getString("stylePresentationId")

private fun decodeProduct(json: JSONObject): GooglePlayProduct {
    // Only subscription records can predate the product discriminator.
    if (!json.has("productId")) return GooglePlayProduct.PREMIUM
    val productId = json.getString("productId")
    return GooglePlayProduct.entries.single { product -> product.productId == productId }
}

private fun encodeIdentity(identity: GoogleBillingIdentity): JSONObject {
    return JSONObject().put("apiBaseUrl", identity.apiBaseUrl).put("userId", identity.userId)
}

private fun decodeIdentity(json: JSONObject): GoogleBillingIdentity {
    return GoogleBillingIdentity(apiBaseUrl = json.getString("apiBaseUrl"), userId = json.getString("userId"))
}
