package com.flashcardsopensourceapp.app.premium

import android.content.res.Resources
import com.android.billingclient.api.ProductDetails
import com.flashcardsopensourceapp.app.R
import com.flashcardsopensourceapp.app.store.GooglePlaySubscriptionOffer
import com.flashcardsopensourceapp.app.store.googlePlayPremiumTrialOfferId
import com.flashcardsopensourceapp.app.store.googlePlaySubscriptionOfferHasFreeTrial
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPurchaseOfferType
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

internal data class PremiumOfferDetails(
    val formattedPrice: String,
    val price: String,
    val purchaseLabel: String,
    val chargeToday: String?,
    val terms: String,
    val offerType: AnalyticsPurchaseOfferType?
)

internal fun premiumOfferDetails(
    offer: GooglePlaySubscriptionOffer,
    resources: Resources,
    today: LocalDate
): PremiumOfferDetails? {
    val phases = offer.pricingPhases
    val renewal = phases.lastOrNull() ?: return null
    if (renewal.recurrenceMode != ProductDetails.RecurrenceMode.INFINITE_RECURRING ||
        renewal.billingPeriod != "P1M" || renewal.priceAmountMicros <= 0L ||
        renewal.formattedPrice.isBlank() || renewal.priceCurrencyCode.isBlank()
    ) return null

    if (phases.size == 1 && offer.offerId == null) {
        return monthlyOfferDetails(renewal.formattedPrice, resources, today, AnalyticsPurchaseOfferType.STANDARD)
    }

    val trial = phases.first()
    if (phases.size != 2 || offer.offerId != googlePlayPremiumTrialOfferId ||
        !googlePlaySubscriptionOfferHasFreeTrial(offer) || trial.billingCycleCount != 1 ||
        trial.billingPeriod !in setOf("P7D", "P1W") || trial.priceCurrencyCode != renewal.priceCurrencyCode
    ) return null
    return monthlyOfferDetails(renewal.formattedPrice, resources, today, AnalyticsPurchaseOfferType.FREE_TRIAL)
}

internal fun monthlyOfferDetails(
    price: String,
    resources: Resources,
    today: LocalDate,
    offerType: AnalyticsPurchaseOfferType
): PremiumOfferDetails {
    val monthly = resources.getString(
        R.string.premium_phase_recurring, price,
        resources.getQuantityString(R.plurals.premium_period_months, 1, 1)
    )
    val date = DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM).withLocale(resources.configuration.locales[0])
    if (offerType == AnalyticsPurchaseOfferType.STANDARD) {
        return PremiumOfferDetails(
            formattedPrice = price,
            price = monthly,
            purchaseLabel = resources.getString(R.string.premium_subscribe, price),
            chargeToday = resources.getString(R.string.premium_charge_today, price),
            terms = resources.getString(
                R.string.premium_monthly_renewal, price, date.format(today.plusMonths(1))
            ),
            offerType = AnalyticsPurchaseOfferType.STANDARD
        )
    }

    return PremiumOfferDetails(
        formattedPrice = price,
        price = monthly,
        purchaseLabel = resources.getString(R.string.premium_start_seven_day_trial),
        chargeToday = null,
        terms = resources.getString(
            R.string.premium_trial_renewal, price, date.format(today.plusDays(7)),
            resources.getQuantityString(R.plurals.premium_period_days, 7, 7)
        ),
        offerType = AnalyticsPurchaseOfferType.FREE_TRIAL
    )
}

internal fun stylesOfferDetails(price: String, resources: Resources): PremiumOfferDetails =
    PremiumOfferDetails(
        formattedPrice = price,
        price = price,
        purchaseLabel = resources.getString(R.string.premium_buy_styles_lifetime, price),
        chargeToday = null,
        terms = resources.getString(R.string.premium_styles_one_time),
        offerType = null
    )
