package com.flashcardsopensourceapp.data.local.ai.wire

import com.flashcardsopensourceapp.data.local.cloud.wire.CloudContractMismatchException
import com.flashcardsopensourceapp.data.local.cloud.wire.logUnreadableCloudEntitlement
import com.flashcardsopensourceapp.data.local.cloud.wire.optCloudBooleanOrNull
import com.flashcardsopensourceapp.data.local.cloud.wire.optCloudLongOrNull
import com.flashcardsopensourceapp.data.local.cloud.wire.optCloudObjectOrNull
import com.flashcardsopensourceapp.data.local.cloud.wire.parseCloudEntitlement
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudInt
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudIsoTimestampMillis
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudNullableInt
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudNullableLong
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudObject
import com.flashcardsopensourceapp.data.local.model.ai.AiUsageStatus
import org.json.JSONObject

internal fun decodeAiUsageStatus(payload: String): AiUsageStatus {
    val root = JSONObject(payload)
    val usage = root.requireCloudObject(key = "usage", fieldPath = "aiUsage.usage")
    val entitlement = try {
        root.optCloudObjectOrNull("entitlement", "aiUsage.entitlement")?.let {
            parseCloudEntitlement(it, "aiUsage.entitlement")
        }
    } catch (error: CloudContractMismatchException) {
        logUnreadableCloudEntitlement("aiUsage", error)
        null
    }
    return AiUsageStatus(
        entitlement = entitlement,
        canContinueWithFreeAccount = root.optCloudBooleanOrNull(
            "canContinueWithFreeAccount", "aiUsage.canContinueWithFreeAccount"
        ),
        monthEndsAtMillis = usage.requireCloudIsoTimestampMillis(
            key = "monthEndsAt",
            fieldPath = "aiUsage.usage.monthEndsAt"
        ),
        usedMessages = usage.optCloudLongOrNull("usedMessages", "aiUsage.usage.usedMessages").also { value ->
            require(value == null || value >= 0L) { "aiUsage.usage.usedMessages must be nonnegative." }
        },
        remainingMessages = usage.requireCloudNullableLong(
            key = "remainingMessages",
            fieldPath = "aiUsage.usage.remainingMessages"
        ).also { value ->
            require(value == null || value >= 0L) { "aiUsage.usage.remainingMessages must be nonnegative or null." }
        },
        ownKeyMessages = usage.requireCloudInt(
            key = "ownKeyMessages",
            fieldPath = "aiUsage.usage.ownKeyMessages"
        ),
        premiumAiMonthlyMessages = root.requireCloudNullableInt(
            key = "premiumAiMonthlyMessages",
            fieldPath = "aiUsage.premiumAiMonthlyMessages"
        ).also { value ->
            require(value == null || value >= 0) { "aiUsage.premiumAiMonthlyMessages must be nonnegative or null." }
        }
    )
}
