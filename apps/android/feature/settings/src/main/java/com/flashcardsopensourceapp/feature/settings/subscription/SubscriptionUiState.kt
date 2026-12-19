package com.flashcardsopensourceapp.feature.settings.subscription

import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlementStatus
import com.flashcardsopensourceapp.data.local.model.cloud.hasPremiumAccess
import com.flashcardsopensourceapp.data.local.model.cloud.hasStyleAccess
import com.flashcardsopensourceapp.feature.settings.R
import com.flashcardsopensourceapp.feature.settings.SettingsStringResolver
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

data class SubscriptionUiState(
    val canOpenOffer: Boolean,
    val planName: String?,
    val statusText: String,
    val ownsStyles: Boolean,
    val supportsBilling: Boolean
) {
    constructor(canOpenOffer: Boolean, planName: String?, statusText: String) :
        this(canOpenOffer, planName, statusText, ownsStyles = false, supportsBilling = true)
}

internal fun makeSubscriptionUiState(
    entitlement: CloudEntitlement?,
    strings: SettingsStringResolver
): SubscriptionUiState {
    if (entitlement == null) {
        return SubscriptionUiState(
            canOpenOffer = true,
            planName = null,
            statusText = strings.get(R.string.settings_subscription_status_unknown)
        )
    }

    val ownsStyles = entitlement.ownsStyles == true
    val hasPremium = hasPremiumAccess(entitlement)
    val supportsBilling = !hasStyleAccess(entitlement) || ownsStyles || hasPremium
    val status = subscriptionStatusText(entitlement, strings)
    return SubscriptionUiState(
        canOpenOffer = supportsBilling && !hasPremium,
        planName = entitlement.tierDisplayName,
        statusText = buildList {
            if (ownsStyles) add(strings.get(R.string.settings_styles_purchased))
            if (!ownsStyles || hasPremium) {
                add(if (entitlement.isTrial) strings.get(R.string.settings_subscription_status_trial_format, status) else status)
            }
        }.joinToString("\n"),
        ownsStyles = ownsStyles,
        supportsBilling = supportsBilling
    )
}

private fun subscriptionStatusText(entitlement: CloudEntitlement, strings: SettingsStringResolver): String {
    val untilMillis: Long? = entitlement.untilMillis
    return when (entitlement.status) {
        CloudEntitlementStatus.NONE -> strings.get(R.string.settings_subscription_status_none)
        CloudEntitlementStatus.ACTIVE -> when {
            untilMillis == null -> strings.get(R.string.settings_subscription_status_active_without_end)
            entitlement.willRenew -> strings.get(
                R.string.settings_subscription_status_active_renews,
                formatSubscriptionDate(untilMillis = untilMillis, strings = strings)
            )

            else -> strings.get(
                R.string.settings_subscription_status_active_ends,
                formatSubscriptionDate(untilMillis = untilMillis, strings = strings)
            )
        }

        // A grace period without a known end is never shown as unlimited access.
        CloudEntitlementStatus.IN_GRACE -> if (untilMillis == null) {
            strings.get(R.string.settings_subscription_status_in_grace_end_unknown)
        } else {
            strings.get(
                R.string.settings_subscription_status_in_grace_until,
                formatSubscriptionDate(untilMillis = untilMillis, strings = strings)
            )
        }
    }
}

private fun formatSubscriptionDate(untilMillis: Long, strings: SettingsStringResolver): String {
    return DateTimeFormatter
        .ofLocalizedDate(FormatStyle.MEDIUM)
        .withLocale(strings.locale())
        .format(Instant.ofEpochMilli(untilMillis).atZone(ZoneId.systemDefault()))
}
