package com.flashcardsopensourceapp.app.store

import com.android.billingclient.api.ProductDetails
import com.flashcardsopensourceapp.data.local.cloud.remote.billing.GooglePlayProduct

class GooglePlayStylesOffer internal constructor(
    productDetails: ProductDetails,
    offerToken: String,
    val purchaseOptionId: String,
    val formattedPrice: String,
    val priceAmountMicros: Long,
    val priceCurrencyCode: String
) : GooglePlayOffer(productDetails, offerToken, GooglePlayProduct.STYLES)

sealed interface GooglePlayStylesOfferState {
    data object NotLoaded : GooglePlayStylesOfferState
    data object Loading : GooglePlayStylesOfferState
    data object Unavailable : GooglePlayStylesOfferState
    data class Available(val offer: GooglePlayStylesOffer) : GooglePlayStylesOfferState
    data class Failed(val failure: GooglePlaySubscriptionFailure) : GooglePlayStylesOfferState
}

internal fun selectGooglePlayStylesOffer(details: ProductDetails): GooglePlayStylesOffer? {
    val buy = details.oneTimePurchaseOfferDetailsList.orEmpty().singleOrNull() ?: return null
    val optionId = buy.purchaseOptionId ?: return null
    val token = buy.offerToken ?: return null
    if (optionId != "buy" || token.isBlank() || buy.offerId != null || buy.rentalDetails != null ||
        buy.preorderDetails != null || buy.formattedPrice.isBlank() || buy.priceAmountMicros <= 0L ||
        buy.priceCurrencyCode.isBlank()
    ) return null
    return GooglePlayStylesOffer(
        productDetails = details,
        offerToken = token,
        purchaseOptionId = optionId,
        formattedPrice = buy.formattedPrice,
        priceAmountMicros = buy.priceAmountMicros,
        priceCurrencyCode = buy.priceCurrencyCode
    )
}
