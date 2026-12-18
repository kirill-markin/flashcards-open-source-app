package com.flashcardsopensourceapp.app.store

import android.util.AtomicFile
import com.flashcardsopensourceapp.data.local.repository.billing.GoogleBillingAccount
import com.flashcardsopensourceapp.data.local.repository.billing.GoogleBillingIdentity
import com.flashcardsopensourceapp.data.local.cloud.remote.billing.GooglePlayProduct
import com.flashcardsopensourceapp.data.local.cloud.remote.billing.GooglePurchaseMode
import java.io.File
import org.json.JSONArray
import org.json.JSONObject

internal data class GooglePlayLaunch(val account: GoogleBillingAccount, val product: GooglePlayProduct)

internal class GooglePlayPendingPurchase(
    val token: String,
    val identity: GoogleBillingIdentity,
    val product: GooglePlayProduct,
    val mode: GooglePurchaseMode,
    val awaitingPayment: Boolean
)

internal data class GooglePlayPendingState(
    val launch: GooglePlayLaunch?,
    val purchases: List<GooglePlayPendingPurchase>
)

internal class GooglePlaySubscriptionStorageException : IllegalStateException(
    "Google Play purchase recovery could not be saved or read. Retry or use Restore."
)

// noBackupFilesDir prevents purchase tokens and an old install identity from migrating together.
internal class GooglePlaySubscriptionPendingStore(noBackupDirectory: File) {
    private val file = AtomicFile(File(noBackupDirectory, "google-play-subscription.json"))

    fun load(): GooglePlayPendingState {
        if (!file.baseFile.exists() && !File(file.baseFile.path + ".bak").exists()) {
            return GooglePlayPendingState(launch = null, purchases = emptyList())
        }
        try {
            val json = JSONObject(file.readFully().toString(Charsets.UTF_8))
            val launch = if (json.isNull("launch")) null else json.getJSONObject("launch").let { value ->
                GooglePlayLaunch(
                    account = GoogleBillingAccount(identity = decodeIdentity(value), obfuscatedAccountId = value.getString("accountId")),
                    product = decodeProduct(value)
                )
            }
            val values = json.getJSONArray("purchases")
            val purchases = MutableList(values.length()) { index ->
                val value = values.getJSONObject(index)
                GooglePlayPendingPurchase(
                    token = value.getString("token"),
                    identity = decodeIdentity(value),
                    product = decodeProduct(value),
                    mode = GooglePurchaseMode.valueOf(value.getString("intent")),
                    awaitingPayment = value.has("productId") && value.getBoolean("awaitingPayment")
                )
            }
            // Legacy pendingLaunchToken may already be queued for verification after payment.
            if (launch != null && !json.isNull("pendingLaunchToken")) {
                val token = json.getString("pendingLaunchToken")
                if (purchases.none { it.token == token }) {
                    purchases.add(GooglePlayPendingPurchase(
                        token, launch.account.identity, launch.product, GooglePurchaseMode.EXPLICIT, awaitingPayment = true
                    ))
                }
                return GooglePlayPendingState(launch = null, purchases = purchases)
            }
            return GooglePlayPendingState(launch = launch, purchases = purchases)
        } catch (error: Exception) {
            throw GooglePlaySubscriptionStorageException()
        }
    }

    fun save(state: GooglePlayPendingState) {
        val json = JSONObject()
            .put("launch", state.launch?.let { launch ->
                encodeIdentity(launch.account.identity)
                    .put("accountId", launch.account.obfuscatedAccountId)
                    .put("productId", launch.product.productId)
            } ?: JSONObject.NULL)
            .put("purchases", JSONArray().also { values ->
                state.purchases.forEach { purchase ->
                    values.put(encodeIdentity(purchase.identity)
                        .put("token", purchase.token)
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
