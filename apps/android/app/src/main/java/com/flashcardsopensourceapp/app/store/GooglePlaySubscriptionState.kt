package com.flashcardsopensourceapp.app.store

import com.android.billingclient.api.ProductDetails
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPurchaseOfferType
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSubscriptionPeriod as Period
import com.flashcardsopensourceapp.data.local.cloud.remote.billing.GooglePlayProduct
import com.flashcardsopensourceapp.data.local.cloud.remote.billing.GooglePurchaseMode
import com.flashcardsopensourceapp.data.local.repository.billing.GoogleBillingIdentity
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement

internal val googlePlayPremiumProductId: String = GooglePlayProduct.PREMIUM.productId
internal const val annualOfferMessages = 100
private const val legacyOfferMessages = 1_000

data class PremiumQuote(
    val period: Period,
    val offerType: AnalyticsPurchaseOfferType,
    val formattedPrice: String,
    val priceAmountMicros: Long,
    val priceCurrencyCode: String
)

sealed class GooglePlayOffer(
    internal val productDetails: ProductDetails,
    internal val offerToken: String,
    val product: GooglePlayProduct
)

class GooglePlaySubscriptionOffer internal constructor(
    productDetails: ProductDetails,
    offerToken: String,
    val quote: PremiumQuote
) : GooglePlayOffer(productDetails, offerToken, GooglePlayProduct.PREMIUM)

sealed interface GooglePlaySubscriptionOfferState {
    data object NotLoaded : GooglePlaySubscriptionOfferState
    data object Loading : GooglePlaySubscriptionOfferState
    data object Unavailable : GooglePlaySubscriptionOfferState
    data class Available(val offers: List<GooglePlaySubscriptionOffer>) : GooglePlaySubscriptionOfferState
    data class Failed(val failure: GooglePlaySubscriptionFailure) : GooglePlaySubscriptionOfferState
}

enum class GooglePlaySubscriptionFailure {
    STORE_UNAVAILABLE,
    OFFER_CHANGED,
    IDENTITY_CHANGED,
    VERIFICATION_FAILED,
    LOCAL_STORAGE_FAILED,
    PURCHASE_FAILED,
    ENTITLEMENT_NOT_GRANTED
}

enum class GooglePlaySubscriptionFailurePhase {
    ENTITLEMENT,
    PURCHASE_PREPARATION,
    PURCHASE_RECOVERY
}

internal data class GooglePlayPendingProduct(
    val purchase: GooglePlayPendingPurchase,
    val failure: GooglePlaySubscriptionOperationState.Failed?,
    val retryMode: GooglePurchaseMode
) {
    val identity = purchase.identity
    val product = purchase.product
    val awaitingPayment = purchase.awaitingPayment
}

sealed interface GooglePlaySubscriptionOperationState {
    data object Idle : GooglePlaySubscriptionOperationState
    data object Loading : GooglePlaySubscriptionOperationState
    data class Purchasing(val identity: GoogleBillingIdentity, val product: GooglePlayProduct) : GooglePlaySubscriptionOperationState
    data class Pending(val identity: GoogleBillingIdentity, val product: GooglePlayProduct) : GooglePlaySubscriptionOperationState
    data class Verifying(val identity: GoogleBillingIdentity, val product: GooglePlayProduct) : GooglePlaySubscriptionOperationState
    data class Complete(
        val identity: GoogleBillingIdentity,
        val product: GooglePlayProduct,
        val entitlement: CloudEntitlement
    ) : GooglePlaySubscriptionOperationState
    data object NothingToRestore : GooglePlaySubscriptionOperationState
    data class Failed(
        val failure: GooglePlaySubscriptionFailure,
        val responseCode: Int?,
        val phase: GooglePlaySubscriptionFailurePhase,
        val product: GooglePlayProduct?,
        val identity: GoogleBillingIdentity?
    ) : GooglePlaySubscriptionOperationState
}

internal fun GooglePlaySubscriptionOfferState.offersFor(
    premiumAiMonthlyMessages: Int?
): Map<Period, GooglePlaySubscriptionOffer> {
    if (this !is GooglePlaySubscriptionOfferState.Available) return emptyMap()
    val trialPeriod = when (premiumAiMonthlyMessages) {
        annualOfferMessages -> Period.ANNUAL
        legacyOfferMessages -> Period.MONTHLY
        else -> return emptyMap()
    }
    return buildMap {
        for (period in Period.entries) {
            if (period == Period.ANNUAL && trialPeriod != period) continue
            val candidates = offers.filter { it.quote.period == period }
            val trial = candidates.singleOrNull { it.quote.offerType == AnalyticsPurchaseOfferType.FREE_TRIAL }
            val selected = trial?.takeIf { period == trialPeriod }
                ?: candidates.singleOrNull { it.quote.offerType == AnalyticsPurchaseOfferType.STANDARD }
            if (selected != null) put(period, selected)
        }
    }
}

internal fun googlePlaySubscriptionOffers(details: ProductDetails): List<GooglePlaySubscriptionOffer> =
    details.subscriptionOfferDetails.orEmpty().mapNotNull { offer ->
        val period = Period.entries.singleOrNull { it.wireValue == offer.basePlanId } ?: return@mapNotNull null
        if (offer.offerToken.isBlank() || offer.installmentPlanDetails != null || offer.transitionPlanDetails != null) {
            return@mapNotNull null
        }
        val phases = offer.pricingPhases.pricingPhaseList
        val renewal = phases.lastOrNull() ?: return@mapNotNull null
        val expectedPeriod = if (period == Period.ANNUAL) "P1Y" else "P1M"
        if (renewal.recurrenceMode != ProductDetails.RecurrenceMode.INFINITE_RECURRING ||
            renewal.billingPeriod != expectedPeriod || renewal.priceAmountMicros <= 0L ||
            renewal.formattedPrice.isBlank() || renewal.priceCurrencyCode.length != 3 ||
            renewal.priceCurrencyCode.any { it !in 'A'..'Z' }
        ) return@mapNotNull null

        val first = phases.first()
        val type = when {
            offer.offerId == null && phases.size == 1 -> AnalyticsPurchaseOfferType.STANDARD
            offer.offerId == "free-trial-7d" && phases.size == 2 &&
                first.priceAmountMicros == 0L && first.priceCurrencyCode == renewal.priceCurrencyCode &&
                first.recurrenceMode == ProductDetails.RecurrenceMode.FINITE_RECURRING &&
                first.billingCycleCount == 1 && first.billingPeriod in setOf("P7D", "P1W") ->
                AnalyticsPurchaseOfferType.FREE_TRIAL
            else -> return@mapNotNull null
        }
        GooglePlaySubscriptionOffer(
            productDetails = details,
            offerToken = offer.offerToken,
            quote = PremiumQuote(period, type, renewal.formattedPrice, renewal.priceAmountMicros, renewal.priceCurrencyCode)
        )
    }
