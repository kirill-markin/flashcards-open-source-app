package com.flashcardsopensourceapp.data.local.cloud

import android.content.SharedPreferences
import com.flashcardsopensourceapp.data.local.cloud.sync.LocalOutboxWritesBlockedException
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudBoolean
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudInt
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudString
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCardMaintenanceAttempt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withContext
import org.json.JSONObject

internal class CloudCardMaintenanceAttemptStore(
    private val metadataPreferences: SharedPreferences,
    private val currentApiBaseUrl: () -> String
) {
    fun requireRefreshComplete(workspaceId: String) {
        val attempt = load(workspaceId = workspaceId)
        if (attempt != null && !attempt.isRefreshComplete) {
            throw LocalOutboxWritesBlockedException(
                "Sync workspace '$workspaceId' to finish applying card maintenance before making changes."
            )
        }
    }

    fun load(workspaceId: String): CloudCardMaintenanceAttempt? {
        return readAttempt(key = attemptKey(workspaceId = workspaceId))
    }

    fun observe(workspaceId: String): Flow<CloudCardMaintenanceAttempt?> {
        val key = attemptKey(workspaceId = workspaceId)
        return callbackFlow {
            val listener = SharedPreferences.OnSharedPreferenceChangeListener { _, changedKey ->
                if (changedKey == null || changedKey == key) trySend(Unit)
            }
            metadataPreferences.registerOnSharedPreferenceChangeListener(listener)
            trySend(Unit)
            awaitClose {
                metadataPreferences.unregisterOnSharedPreferenceChangeListener(listener)
            }
        }.map { readAttempt(key = key) }
    }

    private fun readAttempt(key: String): CloudCardMaintenanceAttempt? {
        val value = metadataPreferences.getString(key, null) ?: return null
        val attempt = JSONObject(value)
        return CloudCardMaintenanceAttempt(
            attemptId = attempt.requireCloudString("attemptId", "cardMaintenanceAttempt.attemptId"),
            previewFingerprint = attempt.requireCloudString("previewFingerprint", "cardMaintenanceAttempt.previewFingerprint"),
            affectedCardsCount = if (attempt.has("affectedCardsCount")) {
                attempt.requireCloudInt("affectedCardsCount", "cardMaintenanceAttempt.affectedCardsCount")
            } else {
                null
            },
            isRefreshComplete = attempt.requireCloudBoolean("isRefreshComplete", "cardMaintenanceAttempt.isRefreshComplete")
        )
    }

    suspend fun save(workspaceId: String, attempt: CloudCardMaintenanceAttempt) {
        val key = attemptKey(workspaceId = workspaceId)
        val value = JSONObject()
            .put("attemptId", attempt.attemptId)
            .put("previewFingerprint", attempt.previewFingerprint)
            .put("affectedCardsCount", attempt.affectedCardsCount)
            .put("isRefreshComplete", attempt.isRefreshComplete)
            .toString()
        withContext(Dispatchers.IO) {
            check(metadataPreferences.edit().putString(key, value).commit()) {
                "Could not persist the card maintenance attempt for workspace '$workspaceId'."
            }
        }
    }

    suspend fun clear(workspaceId: String) {
        val key = attemptKey(workspaceId = workspaceId)
        if (metadataPreferences.contains(key)) {
            withContext(Dispatchers.IO) {
                check(metadataPreferences.edit().remove(key).commit()) {
                    "Could not clear the card maintenance attempt for workspace '$workspaceId'."
                }
            }
        }
    }

    private fun attemptKey(workspaceId: String): String {
        return "card-maintenance-attempt:${currentApiBaseUrl()}:$workspaceId"
    }
}
