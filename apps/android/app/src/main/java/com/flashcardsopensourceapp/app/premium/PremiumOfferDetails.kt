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
    val terms: String
)

internal fun PremiumQuote.recurringPrice(resources: Resources): String =
    if (period == Period.ANNUAL) resources.getString(R.string.premium_annual_price, formattedPrice)
    else resources.getString(
        R.string.premium_phase_recurring, formattedPrice,
        resources.getQuantityString(R.plurals.premium_period_months, 1, 1)
    )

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
            chargeToday = resources.getString(R.string.premium_charge_today, price),
            terms = resources.getString(
                if (annual) R.string.premium_annual_renewal else R.string.premium_monthly_renewal,
                price, date.format(if (annual) today.plusYears(1) else today.plusMonths(1))
            )
        )
    }

    return PremiumOfferDetails(
        formattedPrice = price,
        price = recurring,
        purchaseLabel = resources.getString(R.string.premium_start_seven_day_trial),
        chargeToday = null,
        terms = resources.getString(
            if (annual) R.string.premium_annual_trial_renewal else R.string.premium_trial_renewal,
            price, date.format(today.plusDays(7)), resources.getQuantityString(R.plurals.premium_period_days, 7, 7)
        )
    )
}

internal fun annualComparison(annual: PremiumQuote, monthly: PremiumQuote?, resources: Resources): String? {
    val currency = Currency.getAvailableCurrencies().firstOrNull { it.currencyCode == annual.priceCurrencyCode }
        ?: return null
    val digits = currency.defaultFractionDigits
    if (digits < 0) return null
    val formatter = NumberFormat.getCurrencyInstance(resources.configuration.locales[0]).apply {
        this.currency = currency
        minimumFractionDigits = digits
        maximumFractionDigits = digits
    }
    val total = BigDecimal.valueOf(annual.priceAmountMicros, 6)
    val months = BigDecimal.valueOf(12L)
    val equivalent = total.divide(months, digits, RoundingMode.HALF_UP)
    if (equivalent.signum() <= 0) return null
    val savings = monthly?.takeIf { it.priceCurrencyCode == annual.priceCurrencyCode }?.let {
        (BigDecimal.valueOf(it.priceAmountMicros, 6) * months - total).setScale(digits, RoundingMode.DOWN)
    }
    return if (savings != null && savings.signum() > 0) {
        resources.getString(R.string.premium_annual_savings, formatter.format(equivalent), formatter.format(savings))
    } else {
        resources.getString(R.string.premium_annual_equivalent, formatter.format(equivalent))
    }
}

internal fun PremiumQuote.displayedPrices(quotes: Map<Period, PremiumQuote>): AnalyticsPremiumPrices {
    fun micros(period: Period): Long? = quotes[period]?.takeIf { it.priceCurrencyCode == priceCurrencyCode }?.priceAmountMicros
    return AnalyticsPremiumPrices(micros(Period.MONTHLY), micros(Period.ANNUAL), priceCurrencyCode)
}

internal fun stylesOfferDetails(price: String, resources: Resources): PremiumOfferDetails =
    PremiumOfferDetails(
        formattedPrice = price,
        price = price,
        purchaseLabel = resources.getString(R.string.premium_buy_styles_lifetime, price),
        chargeToday = null,
        terms = resources.getString(R.string.premium_styles_one_time)
    )
