package com.flashcardsopensourceapp.data.local.cloud.remote.billing

enum class GooglePlayProduct(val productId: String) {
    PREMIUM("premium"),
    STYLES("styles_lifetime")
}

enum class GooglePurchaseMode(val wireValue: String) {
    EXPLICIT("explicit"),
    PASSIVE("passive")
}

data class GooglePurchaseIntent(val product: GooglePlayProduct, val mode: GooglePurchaseMode)

interface CloudGoogleBillingGateway {
    suspend fun loadGoogleBillingAccount(apiBaseUrl: String, authorizationHeader: String): String

    suspend fun verifyGooglePurchase(
        apiBaseUrl: String,
        authorizationHeader: String,
        purchaseToken: String,
        intent: GooglePurchaseIntent
    )
}
