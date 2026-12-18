package com.flashcardsopensourceapp.data.local.model.cloud

enum class CloudEntitlementStatus {
    NONE,
    ACTIVE,
    IN_GRACE
}

/**
 * What the backend resolved for the person, as the sync pull delivers it. Read [status] before
 * [untilMillis]: docs/premium-entitlements.md, "What a client receives".
 */
data class CloudEntitlement(
    val tierRank: Int,
    val tierDisplayName: String,
    val status: CloudEntitlementStatus,
    val untilMillis: Long?,
    val isTrial: Boolean,
    val willRenew: Boolean,
    val ownsStyles: Boolean?,
    val hasPremiumAi: Boolean?
)

private const val stylesTierRank: Int = 20

fun hasStyleAccess(entitlement: CloudEntitlement?): Boolean {
    return entitlement != null && entitlement.tierRank >= stylesTierRank &&
        entitlement.status != CloudEntitlementStatus.NONE
}

fun hasPremiumAccess(entitlement: CloudEntitlement?): Boolean {
    // Older snapshots only had the rank. Keep their access without inferring permanent ownership.
    return hasStyleAccess(entitlement) && entitlement?.hasPremiumAi != false
}

/** Local premium features fail open while access is unknown: docs/premium-entitlements.md, "Offline behaviour". */
fun canUseLocalPremiumFeatures(entitlement: CloudEntitlement?): Boolean {
    return entitlement == null || hasStyleAccess(entitlement = entitlement)
}
