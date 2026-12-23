package com.flashcardsopensourceapp.data.local.cloud

import android.content.SharedPreferences
import androidx.core.content.edit
import com.flashcardsopensourceapp.data.local.cloud.wire.CloudContractMismatchException
import com.flashcardsopensourceapp.data.local.cloud.wire.encodeCloudEntitlement
import com.flashcardsopensourceapp.data.local.cloud.wire.logUnreadableCloudEntitlement
import com.flashcardsopensourceapp.data.local.cloud.wire.parseCloudEntitlement
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement
import com.flashcardsopensourceapp.data.local.model.cloud.canUseLocalPremiumFeatures
import com.flashcardsopensourceapp.data.local.model.cloud.hasStyleAccess
import com.flashcardsopensourceapp.data.local.watch.WatchStyleReceipt
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONException
import org.json.JSONObject

private const val entitlementKey: String = "entitlement"
private const val watchStyleOwnerKey = "watch-style-owner"
private const val watchStyleAccessKey = "watch-style-access"

internal val styleAccessReceipts = WatchStyleReceipts("entitlement-received-at", "phone-entitlement-received-at")

internal fun SharedPreferences.Editor.writeWatchStyleAccess(userId: String, allowed: Boolean) {
    putString(watchStyleOwnerKey, userId)
    putBoolean(watchStyleAccessKey, allowed)
}

private fun SharedPreferences.Editor.clearWatchStyleAccess() {
    remove(watchStyleOwnerKey)
    remove(watchStyleAccessKey)
}

/**
 * The last entitlement a sync pull delivered for the linked user. A pull without one leaves it in
 * place, because an absent entitlement means unknown and must downgrade nobody.
 */
internal class CloudEntitlementStore(
    private val metadataPreferences: SharedPreferences
) {
    private val entitlementState = MutableStateFlow(loadEntitlement())
    @Volatile
    private var receiptRevision: Long = 0

    fun observeEntitlement(): StateFlow<CloudEntitlement?> {
        return entitlementState.asStateFlow()
    }

    fun currentReceiptRevision(): Long = receiptRevision

    @Synchronized
    fun watchHandoffStyleAccess(): Pair<Boolean?, WatchStyleReceipt?> =
        entitlementState.value?.let(::hasStyleAccess) to styleAccessReceipts.current(metadataPreferences)

    private fun watchStyleAccess(userId: String): Boolean? {
        if (metadataPreferences.getString(watchStyleOwnerKey, null) != userId) return null
        return metadataPreferences.getBoolean(watchStyleAccessKey, false)
    }

    fun canUseWatchStyles(userId: String): Boolean =
        watchStyleAccess(userId) ?: canUseLocalPremiumFeatures(entitlementState.value)

    @Synchronized
    fun saveEntitlement(entitlement: CloudEntitlement) {
        metadataPreferences.edit(commit = true) {
            clearWatchStyleAccess()
            styleAccessReceipts.recordLocal(this)
            putString(entitlementKey, encodeCloudEntitlement(entitlement = entitlement).toString())
        }
        entitlementState.value = entitlement
        // Equal snapshots still count as a fresh server result; cache reads and clears do not.
        receiptRevision += 1
    }

    @Synchronized
    fun clearEntitlement() {
        metadataPreferences.edit(commit = true) {
            clearWatchStyleAccess()
            styleAccessReceipts.clear(this)
            remove(entitlementKey)
        }
        entitlementState.value = null
    }

    private fun loadEntitlement(): CloudEntitlement? {
        val rawValue = metadataPreferences.getString(entitlementKey, null) ?: return null
        return try {
            parseCloudEntitlement(json = JSONObject(rawValue), fieldPath = "storedEntitlement")
        } catch (error: JSONException) {
            discardUnreadableEntitlement(error = error)
        } catch (error: CloudContractMismatchException) {
            discardUnreadableEntitlement(error = error)
        }
    }

    private fun discardUnreadableEntitlement(error: Exception): CloudEntitlement? {
        logUnreadableCloudEntitlement(source = "storedEntitlement", error = error)
        metadataPreferences.edit(commit = true) {
            remove(entitlementKey)
        }
        return null
    }
}
