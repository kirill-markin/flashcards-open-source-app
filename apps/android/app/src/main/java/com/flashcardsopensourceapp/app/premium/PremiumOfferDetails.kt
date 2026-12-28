package com.flashcardsopensourceapp.app.premium

import android.content.res.Resources
import com.flashcardsopensourceapp.app.R
import com.flashcardsopensourceapp.app.store.PremiumQuote
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPremiumPrices
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPurchaseOfferType
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSubscriptionPeriod as Period
import java.math.BigDecimal
import java.math.RoundingMode
import java.text.NumberFormat
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Currency

internal data class PremiumOfferDetails(
    val formattedPrice: String,
    val price: String,
    val purchaseLabel: String,
    val chargeToday: String?,
    val annualTrialCharge: String?,
    val terms: String
)

internal fun PremiumQuote.recurringPrice(resources: Resources): String =
    resources.getString(if (period == Period.ANNUAL) R.string.premium_annual_price else R.string.premium_monthly_price, formattedPrice)

internal fun premiumOfferDetails(
    quote: PremiumQuote,
    resources: Resources,
    today: LocalDate
): PremiumOfferDetails {
    val price = quote.formattedPrice
    val annual = quote.period == Period.ANNUAL
    val recurring = quote.recurringPrice(resources)
    val date = DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM).withLocale(resources.configuration.locales[0])
    if (quote.offerType == AnalyticsPurchaseOfferType.STANDARD) {
        return PremiumOfferDetails(
            formattedPrice = price,
            price = recurring,
            purchaseLabel = resources.getString(R.string.premium_subscribe, recurring),
            annualTrialCharge = null,
            chargeToday = resources.getString(R.string.premium_charge_today, price),
            terms = resources.getString(
                if (annual) R.string.premium_annual_renewal else R.string.premium_monthly_renewal,
                price, date.format(if (annual) today.plusYears(1) else today.plusMonths(1))
            )
        )
    }

    val firstCharge = date.format(today.plusDays(7))
    return PremiumOfferDetails(
        formattedPrice = price,
        price = recurring,
        purchaseLabel = resources.getString(R.string.premium_start_seven_day_trial),
        chargeToday = null,
        annualTrialCharge = if (annual) resources.getString(R.string.premium_trial_charge, price, firstCharge) else null,
        terms = if (annual) resources.getString(R.string.premium_annual_trial_terms)
        else resources.getString(
            R.string.premium_trial_renewal, price, firstCharge, resources.getQuantityString(R.plurals.premium_period_days, 7, 7)
        )
    )
}

internal data class AnnualComparison(val equivalent: String, val savings: String?)

internal fun annualComparison(annual: PremiumQuote, monthly: PremiumQuote?, resources: Resources): AnnualComparison? {
    val locale = resources.configuration.locales[0]
    val currency = Currency.getAvailableCurrencies().firstOrNull { it.currencyCode == annual.priceCurrencyCode }
        ?: return null
    val digits = currency.defaultFractionDigits
    if (digits < 0) return null
    val formatter = NumberFormat.getCurrencyInstance(locale).apply {
        this.currency = currency
        minimumFractionDigits = digits
        maximumFractionDigits = digits
    }
    val total = BigDecimal.valueOf(annual.priceAmountMicros, 6)
    val months = BigDecimal.valueOf(12L)
    val equivalent = total.divide(months, digits, RoundingMode.HALF_UP)
    if (equivalent.signum() <= 0) return null
    val savings = monthly?.takeIf {
        it.period == Period.MONTHLY && it.priceCurrencyCode == annual.priceCurrencyCode && it.priceAmountMicros > 0
    }?.let {
        val fullPrice = BigDecimal.valueOf(it.priceAmountMicros, 6) * months
        val fraction = (fullPrice - total).divide(fullPrice, 2, RoundingMode.HALF_UP)
        if (fraction.signum() > 0 && fraction < BigDecimal.ONE) {
            resources.getString(R.string.premium_save_percent, NumberFormat.getPercentInstance(locale).format(fraction))
        } else null
    }
    return AnnualComparison(resources.getString(R.string.premium_annual_equivalent, formatter.format(equivalent)), savings)
}

internal fun PremiumQuote.displayedPrices(quotes: Map<Period, PremiumQuote>): AnalyticsPremiumPrices {
    fun micros(period: Period): Long? = quotes[period]?.takeIf { it.priceCurrencyCode == priceCurrencyCode }?.priceAmountMicros
    return AnalyticsPremiumPrices(micros(Period.MONTHLY), micros(Period.ANNUAL), priceCurrencyCode)
}

internal fun stylesOfferDetails(price: String, resources: Resources): PremiumOfferDetails =
    PremiumOfferDetails(
        formattedPrice = price,
        price = resources.getString(R.string.premium_styles_price, price),
        purchaseLabel = resources.getString(R.string.premium_buy_styles_lifetime, price),
        chargeToday = null,
        annualTrialCharge = null,
        terms = resources.getString(R.string.premium_styles_one_time)
    )
