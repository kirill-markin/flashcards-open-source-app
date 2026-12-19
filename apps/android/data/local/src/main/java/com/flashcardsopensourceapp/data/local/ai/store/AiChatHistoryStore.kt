package com.flashcardsopensourceapp.data.local.ai.store

import android.content.Context
import android.content.SharedPreferences
import androidx.core.content.edit
import com.flashcardsopensourceapp.data.local.ai.diagnostics.AiChatDiagnosticsLogger
import com.flashcardsopensourceapp.data.local.model.ai.AiImportPersistenceException
import com.flashcardsopensourceapp.data.local.model.ai.AiImportTarget
import com.flashcardsopensourceapp.data.local.model.ai.AiChatImportRequest
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment
import com.flashcardsopensourceapp.data.local.model.ai.AiChatComposerSuggestion
import com.flashcardsopensourceapp.data.local.model.ai.AiChatContentPart
import com.flashcardsopensourceapp.data.local.model.ai.AiChatDraftState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatFeatures
import com.flashcardsopensourceapp.data.local.model.ai.AiChatMessage
import com.flashcardsopensourceapp.data.local.model.ai.AiChatPersistedState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatReasoningSummary
import com.flashcardsopensourceapp.data.local.model.ai.AiChatRole
import com.flashcardsopensourceapp.data.local.model.ai.AiChatServerConfig
import com.flashcardsopensourceapp.data.local.model.ai.AiChatToolCall
import com.flashcardsopensourceapp.data.local.model.ai.AiChatToolCallStatus
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.ai.defaultAiChatServerConfig
import com.flashcardsopensourceapp.data.local.model.ai.makeDefaultAiChatDraftState
import com.flashcardsopensourceapp.data.local.model.ai.makeDefaultAiChatPersistedState
import com.flashcardsopensourceapp.data.local.model.ai.isEmpty
import com.flashcardsopensourceapp.data.local.repository.media.sha256Hex
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.util.UUID

private const val aiChatHistoryPreferencesName: String = "flashcards-ai-chat-history"
private const val aiChatDefaultHistoryKey: String = "ai-chat-history"
private const val aiChatWorkspaceHistoryPrefix: String = "ai-chat-history::"
private const val aiChatDefaultDraftKey: String = "ai-chat-draft"
private const val guestDraftTransferKey = "ai-chat-guest-draft-transfer"
private const val aiChatWorkspaceDraftPrefix: String = "ai-chat-draft::"
// Drafts saved by released builds store the pending import under this name.
private const val aiChatDraftImportRequestKey: String = "ankiImportRequest"
private const val aiChatMaxMessages: Int = 200
private const val legacyMediumEffortTag: String = "medium"
private const val legacyLongEffortTag: String = "long"

fun makeAiChatHistoryScopedWorkspaceId(
    workspaceId: String?,
    cloudSettings: CloudSettings
): String {
    val normalizedWorkspaceId = workspaceId?.trim()?.takeIf { value ->
        value.isNotEmpty()
    }

    return when (cloudSettings.cloudState) {
        CloudAccountState.LINKED -> {
            val normalizedUserId = cloudSettings.linkedUserId?.trim()?.takeIf { value ->
                value.isNotEmpty()
            } ?: "linked-user"
            val scopedWorkspaceId = normalizedWorkspaceId ?: cloudSettings.activeWorkspaceId?.trim()?.takeIf { value ->
                value.isNotEmpty()
            } ?: "default"
            "linked::$normalizedUserId::$scopedWorkspaceId"
        }

        CloudAccountState.GUEST -> {
            val normalizedUserId = cloudSettings.linkedUserId?.trim()?.takeIf { value ->
                value.isNotEmpty()
            } ?: "guest-user"
            "guest::$normalizedUserId::${normalizedWorkspaceId ?: "default"}"
        }

        CloudAccountState.DISCONNECTED,
        CloudAccountState.LINKING_READY -> "local::${normalizedWorkspaceId ?: "default"}"
    }
}

class AiChatHistoryStore(
    context: Context
) {
    private val preferences =
        context.getSharedPreferences(aiChatHistoryPreferencesName, Context.MODE_PRIVATE)

    suspend fun loadState(workspaceId: String?): AiChatPersistedState = withContext(Dispatchers.IO) {
        val rawValue = preferences.getString(storageKey(workspaceId = workspaceId), null)
            ?: return@withContext makeDefaultAiChatPersistedState()

        return@withContext try {
            decodeState(rawValue = rawValue)
        } catch (error: Exception) {
            AiChatDiagnosticsLogger.error(
                event = "ai_chat_history_load_failed",
                fields = listOf(
                    "workspaceId" to workspaceId,
                    "storageKey" to storageKey(workspaceId = workspaceId),
                    "message" to error.message
                ),
                throwable = error
            )
            clearState(workspaceId = workspaceId)
            makeDefaultAiChatPersistedState()
        }
    }

    suspend fun saveState(
        workspaceId: String?,
        state: AiChatPersistedState,
        importRequest: AiChatImportRequest?
    ) = saveState(workspaceId = workspaceId, state = state, importRequest = importRequest, expectedSessionId = null)

    suspend fun refreshDefaultChatCache(
        workspaceId: String?,
        state: AiChatPersistedState,
        importRequest: AiChatImportRequest?
    ) = saveState(workspaceId = workspaceId, state = state, importRequest = importRequest, expectedSessionId = state.chatSessionId)

    private suspend fun saveState(
        workspaceId: String?,
        state: AiChatPersistedState,
        importRequest: AiChatImportRequest?,
        expectedSessionId: String?
    ) = withContext(Dispatchers.IO) {
        val sessionId = normalizeSessionId(sessionId = state.chatSessionId)
        synchronized(preferences) {
            val currentSessionId = currentState(workspaceId).chatSessionId
            if (expectedSessionId != null && currentSessionId != expectedSessionId) {
                return@synchronized
            }
            val storedRequestId = sessionId?.let { id ->
                importRequestId(rawDraft = preferences.getString(draftStorageKey(workspaceId, id), null))
            }
            if (storedRequestId != importRequest?.clientRequestId) {
                return@synchronized
            }
            // Only the checked write can establish or move the pointer for a pending import.
            if (
                importRequest != null &&
                (sessionId != importRequest.sessionId || currentSessionId != sessionId)
            ) {
                return@synchronized
            }
            preferences.edit(commit = true) {
                putString(storageKey(workspaceId = workspaceId), encodeStoredState(state = state))
            }
        }
    }

    suspend fun saveImportState(
        workspaceId: String,
        state: AiChatPersistedState,
        draftState: AiChatDraftState
    ) = withContext(Dispatchers.IO) {
        val request = requireNotNull(draftState.importRequest)
        require(state.chatSessionId == request.sessionId) { "Import draft does not match the requested session." }
        val draftKey = draftStorageKey(workspaceId = workspaceId, sessionId = request.sessionId)
        synchronized(preferences) {
            val storedRequestId = importRequestId(rawDraft = preferences.getString(draftKey, null))
            check(storedRequestId == null || storedRequestId == request.clientRequestId) {
                "Import session already has a different pending request."
            }
            val editor = preferences.edit()
                .putString(draftKey, encodeDraftState(draftState = draftState).toString())
            if (storedRequestId == null || currentState(workspaceId = workspaceId).chatSessionId == request.sessionId) {
                editor.putString(storageKey(workspaceId = workspaceId), encodeStoredState(state = state))
            }
            if (editor.commit().not()) {
                throw AiImportPersistenceException("Could not save the pending import for chat ${request.sessionId}.")
            }
        }
    }

    suspend fun finishImport(
        workspaceId: String,
        request: AiChatImportRequest,
        state: AiChatPersistedState?
    ): Boolean = withContext(Dispatchers.IO) {
        val draftKey = draftStorageKey(workspaceId = workspaceId, sessionId = request.sessionId)
        val historyKey = storageKey(workspaceId = workspaceId)
        synchronized(preferences) {
            val previousDraft = preferences.getString(draftKey, null)
            if (importRequestId(rawDraft = previousDraft) != request.clientRequestId) {
                return@synchronized false
            }
            val previousHistory = preferences.getString(historyKey, null)
            val editor = preferences.edit().remove(draftKey)
            if (state != null && currentState(workspaceId = workspaceId).chatSessionId == request.sessionId) {
                editor.putString(historyKey, encodeStoredState(state = state))
            }
            if (editor.commit().not()) {
                // SharedPreferences changes the in-memory values even if the disk write fails.
                preferences.edit {
                    putString(draftKey, previousDraft)
                    putString(historyKey, previousHistory)
                }
                throw AiImportPersistenceException("Could not clear the completed import for chat ${request.sessionId}.")
            }
            true
        }
    }

    suspend fun clearState(workspaceId: String?) = withContext(Dispatchers.IO) {
        synchronized(preferences) {
            preferences.edit(commit = true) {
                remove(storageKey(workspaceId = workspaceId))
            }
        }
    }

    suspend fun loadDraftState(workspaceId: String?, sessionId: String?): AiChatDraftState = withContext(Dispatchers.IO) {
        val resolvedSessionId = normalizeSessionId(sessionId = sessionId)
            ?: return@withContext makeDefaultAiChatDraftState()
        val draftKey = draftStorageKey(workspaceId = workspaceId, sessionId = resolvedSessionId)
        val rawValue = preferences.getString(draftKey, null)
        if (rawValue != null) {
            return@withContext try {
                val draftState = decodeDraftState(rawValue = rawValue)
                val cachedProvisioning = currentState(workspaceId = workspaceId)
                    .takeIf { it.chatSessionId == resolvedSessionId }?.remoteSessionProvisioningStatus
                val draftProvisioning = draftState.requiresRemoteSessionProvisioning
                draftState.copy(
                    requiresRemoteSessionProvisioning = if (cachedProvisioning == false) false else {
                        draftProvisioning ?: cachedProvisioning
                    }
                )
            } catch (error: Exception) {
                AiChatDiagnosticsLogger.error(
                    event = "ai_chat_draft_load_failed",
                    fields = listOf(
                        "workspaceId" to workspaceId,
                        "sessionId" to sessionId,
                        "storageKey" to draftKey,
                        "message" to error.message
                    ),
                    throwable = error
                )
                synchronized(preferences) {
                    if (preferences.getString(draftKey, null) == rawValue) {
                        clearDraftStorageKey(workspaceId = workspaceId, sessionId = resolvedSessionId)
                    }
                }
                makeDefaultAiChatDraftState()
            }
        }
        return@withContext makeDefaultAiChatDraftState()
    }

    suspend fun saveDraftState(workspaceId: String?, sessionId: String?, state: AiChatDraftState): Boolean = withContext(Dispatchers.IO) {
        val normalizedSessionId = normalizeSessionId(sessionId = sessionId)
            ?: throw IllegalArgumentException("AI chat draft state requires a sessionId.")
        val request = state.importRequest
        require(request == null || request.sessionId == normalizedSessionId) {
            "Import draft does not match the requested session."
        }
        val storageKey = draftStorageKey(workspaceId = workspaceId, sessionId = normalizedSessionId)
        synchronized(preferences) {
            if (importRequestId(rawDraft = preferences.getString(storageKey, null)) != request?.clientRequestId) {
                return@synchronized false
            }
            val editor = preferences.edit()
            if (state.isEmpty()) {
                editor.remove(storageKey)
            } else {
                editor.putString(storageKey, encodeDraftState(draftState = state).toString())
            }
            editor.commit()
        }
    }

    internal fun observeGuestDraftTransfer(): Flow<AiGuestDraftTransfer?> = callbackFlow<Unit> {
        val listener = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
            if (key == null || key == guestDraftTransferKey) trySend(Unit)
        }
        preferences.registerOnSharedPreferenceChangeListener(listener)
        trySend(Unit)
        awaitClose { preferences.unregisterOnSharedPreferenceChangeListener(listener) }
    }.map {
        withContext(Dispatchers.IO) { synchronized(preferences) { guestDraftTransfer() } }
    }

    private fun guestDraftTransfer(): AiGuestDraftTransfer? =
        preferences.getString(guestDraftTransferKey, null)?.let { Json.decodeFromString<AiGuestDraftTransfer>(it) }

    private fun draftDigest(rawDraft: String): String {
        // Provisioning can finish while authentication is open without changing what the person wrote.
        val content = JSONObject(rawDraft)
        content.remove("requiresRemoteSessionProvisioning")
        return sha256Hex(content.toString().toByteArray())
    }

    internal suspend fun prepareGuestDraftTransfer(
        settings: CloudSettings,
        source: AiImportTarget,
        sessionId: String,
        draft: AiChatDraftState,
        selection: Pair<Int, Int>?,
        attemptId: String
    ) = withContext(Dispatchers.IO) {
        val request = draft.importRequest
        require(sessionId.isNotBlank() && !draft.isEmpty() &&
            (request == null || request.target == source && request.sessionId == sessionId))
        val key = draftStorageKey(makeAiChatHistoryScopedWorkspaceId(source.workspaceId, settings), sessionId)
        val rawDraft = encodeDraftState(draft).toString()
        synchronized(preferences) {
            val pending = guestDraftTransfer()
            check((pending == null || pending.target == null && pending.source == source && pending.sourceSessionId == sessionId) &&
                importRequestId(preferences.getString(key, null)) == request?.clientRequestId
            ) { "A different AI draft is already pending." }
            val transfer = AiGuestDraftTransfer(
                source = source,
                sourceSessionId = sessionId,
                draftDigest = draftDigest(rawDraft),
                selection = selection,
                freshSessionId = attemptId,
                target = null
            )
            commitDraftChanges(mapOf(
                key to rawDraft,
                guestDraftTransferKey to Json.encodeToString(transfer)
            ))
        }
    }

    internal suspend fun abandonGuestDraftTransfer(attemptId: String) = withContext(Dispatchers.IO) {
        synchronized(preferences) {
            val transfer = guestDraftTransfer() ?: return@synchronized
            if (transfer.target == null && transfer.freshSessionId == attemptId) {
                commitDraftChanges(mapOf(guestDraftTransferKey to null))
            }
        }
    }

    internal suspend fun bindGuestDraftTransfer(source: AiImportTarget, target: AiImportTarget) = withContext(Dispatchers.IO) {
        synchronized(preferences) {
            val transfer = guestDraftTransfer() ?: return@synchronized
            if (transfer.source != source || transfer.target != null) return@synchronized
            commitDraftChanges(mapOf(guestDraftTransferKey to Json.encodeToString(transfer.copy(target = target))))
        }
    }

    internal suspend fun moveGuestDraft(
        transfer: AiGuestDraftTransfer,
        settings: CloudSettings,
        sessionId: String,
        accept: (AiChatDraftState) -> AiChatPersistedState?
    ): Boolean {
        val source = transfer.source
        val target = requireNotNull(transfer.target)
        val guestSettings = settings.copy(cloudState = source.cloudState, linkedUserId = source.linkedUserId)
        val guestScope = makeAiChatHistoryScopedWorkspaceId(source.workspaceId, guestSettings)
        val sourceKey = draftStorageKey(guestScope, transfer.sourceSessionId)
        val linkedScope = makeAiChatHistoryScopedWorkspaceId(target.workspaceId, settings)
        val targetKey = draftStorageKey(linkedScope, sessionId)
        fun checkedSourceDraft(): String? {
            if (guestDraftTransfer() != transfer) return null
            val rawDraft = checkNotNull(preferences.getString(sourceKey, null)) {
                "Missing guest draft for chat ${transfer.sourceSessionId}."
            }
            check(draftDigest(rawDraft) == transfer.draftDigest && !preferences.contains(targetKey)) {
                "The guest draft changed or the linked chat already has a draft."
            }
            return rawDraft
        }
        val draft = withContext(Dispatchers.IO) {
            synchronized(preferences) { checkedSourceDraft()?.let(::decodeDraftState) }
        } ?: return false
        val linkedDraft = draft.copy(
            importRequest = draft.importRequest?.copy(
                target = target,
                sessionId = sessionId,
                clientRequestId = UUID.randomUUID().toString()
            )
        )
        val destination = accept(linkedDraft) ?: return false
        check(destination.chatSessionId == sessionId) { "The linked chat changed during draft recovery." }
        val savedDraft = linkedDraft.copy(requiresRemoteSessionProvisioning = destination.remoteSessionProvisioningStatus)
        // Once the runtime has reserved the draft, it needs a definitive commit or rollback.
        withContext(NonCancellable) {
            withContext(Dispatchers.IO) {
                synchronized(preferences) {
                    checkNotNull(checkedSourceDraft()) { "The guest draft transfer was superseded." }
                    commitDraftChanges(mapOf(
                        sourceKey to null,
                        targetKey to encodeDraftState(savedDraft).toString(),
                        storageKey(linkedScope) to encodeStoredState(destination),
                        guestDraftTransferKey to null
                    ))
                }
            }
        }
        return true
    }

    private fun commitDraftChanges(changes: Map<String, String?>) {
        val previous = changes.keys.associateWith { key -> preferences.getString(key, null) }
        val editor = preferences.edit()
        changes.forEach { (key, value) -> editor.putString(key, value) }
        if (!editor.commit()) {
            // A failed commit still changed the in-memory preferences.
            preferences.edit { previous.forEach { (key, value) -> putString(key, value) } }
            throw IOException("Could not save the AI draft transfer.")
        }
    }

    suspend fun moveDraft(
        workspaceId: String,
        sourceSessionId: String,
        sourceDraft: AiChatDraftState,
        targetState: AiChatPersistedState,
        targetDraft: AiChatDraftState
    ) = withContext(Dispatchers.IO) {
        val sourceKey = draftStorageKey(workspaceId = workspaceId, sessionId = sourceSessionId)
        val targetKey = draftStorageKey(workspaceId = workspaceId, sessionId = targetState.chatSessionId)
        val historyKey = storageKey(workspaceId = workspaceId)
        require(targetDraft.importRequest?.sessionId?.let { it == targetState.chatSessionId } != false)
        synchronized(preferences) {
            val previous = preferences.getString(sourceKey, null)
            check(previous != null && !preferences.contains(targetKey)) {
                "AI draft recovery requires an existing draft and an unused chat id. sessionId=$sourceSessionId"
            }
            val stored = decodeDraftState(rawValue = previous)
            check(stored.copy(requiresRemoteSessionProvisioning = sourceDraft.requiresRemoteSessionProvisioning) == sourceDraft) {
                "AI draft changed before recovery. sessionId=$sourceSessionId"
            }
            val previousHistory = preferences.getString(historyKey, null)
            val committed = preferences.edit()
                .remove(sourceKey)
                .putString(targetKey, encodeDraftState(targetDraft).toString())
                .putString(historyKey, encodeStoredState(targetState))
                .commit()
            if (!committed) {
                preferences.edit {
                    putString(sourceKey, previous)
                    remove(targetKey)
                    putString(historyKey, previousHistory)
                }
                throw IOException("Could not move the saved AI draft for chat $sourceSessionId.")
            }
        }
    }

    suspend fun listDraftSessions(workspaceId: String): Map<String, String?> = withContext(Dispatchers.IO) {
        val prefix = draftStorageKey(workspaceId = workspaceId, sessionId = "")
        preferences.all.keys.mapNotNull { key ->
            val sessionId = key.removePrefix(prefix)
            sessionId.takeIf { key.startsWith(prefix) && it.isNotBlank() && "::" !in it }
        }.mapNotNull { sessionId ->
            val draft = loadDraftState(workspaceId = workspaceId, sessionId = sessionId)
            if (draft.isEmpty()) {
                null
            } else {
                val preview = draft.draftMessage.trim().ifBlank {
                    draft.pendingAttachments.filterIsInstance<AiChatAttachment.Binary>()
                        .joinToString(separator = ", ") { attachment -> attachment.fileName }
                }
                sessionId to preview.take(120).ifBlank { null }
            }
        }.toMap()
    }

    suspend fun clearDraftState(workspaceId: String?, sessionId: String?) = withContext(Dispatchers.IO) {
        val normalizedSessionId = normalizeSessionId(sessionId = sessionId) ?: return@withContext
        val draftKey = draftStorageKey(workspaceId = workspaceId, sessionId = normalizedSessionId)
        synchronized(preferences) {
            if (importRequestId(rawDraft = preferences.getString(draftKey, null)) == null) {
                clearDraftStorageKey(workspaceId = workspaceId, sessionId = normalizedSessionId)
            }
        }
    }

    suspend fun clearAllState() = withContext(Dispatchers.IO) {
        synchronized(preferences) {
            preferences.edit(commit = true) {
                clear()
            }
        }
    }

    fun observeState(workspaceId: String?): Flow<AiChatPersistedState> {
        val key = storageKey(workspaceId = workspaceId)
        return callbackFlow {
            val listener = SharedPreferences.OnSharedPreferenceChangeListener { _, changedKey ->
                if (changedKey == null || changedKey == key) {
                    trySend(currentState(workspaceId = workspaceId))
                }
            }
            trySend(currentState(workspaceId = workspaceId))
            preferences.registerOnSharedPreferenceChangeListener(listener)
            awaitClose {
                preferences.unregisterOnSharedPreferenceChangeListener(listener)
            }
        }
    }

    private fun storageKey(workspaceId: String?): String {
        if (workspaceId.isNullOrBlank()) {
            return aiChatDefaultHistoryKey
        }

        return aiChatWorkspaceHistoryPrefix + workspaceId
    }

    private fun draftStorageKey(workspaceId: String?, sessionId: String): String {
        if (workspaceId.isNullOrBlank()) {
            return aiChatDefaultDraftKey + "::" + sessionId
        }

        return aiChatWorkspaceDraftPrefix + workspaceId + "::" + sessionId
    }

    private fun normalizeSessionId(sessionId: String?): String? {
        return sessionId?.trim()?.takeIf { value -> value.isNotEmpty() }
    }

    private fun importRequestId(rawDraft: String?): String? {
        if (rawDraft == null) {
            return null
        }
        return try {
            JSONObject(rawDraft).optJSONObject(aiChatDraftImportRequestKey)?.optString("clientRequestId")
        } catch (_: JSONException) {
            null
        }
    }

    private fun encodeStoredState(state: AiChatPersistedState): String {
        return encodeState(state = state.copy(messages = state.messages.takeLast(aiChatMaxMessages))).toString()
    }

    private fun encodeState(state: AiChatPersistedState): JSONObject {
        return JSONObject()
            .put("messages", JSONArray(state.messages.map(::encodeMessage)))
            .put(
                "composerSuggestions",
                JSONArray(state.composerSuggestions.map(::encodeComposerSuggestion))
            )
            .put("chatSessionId", state.chatSessionId)
            .put("lastKnownChatConfig", state.lastKnownChatConfig?.let(::encodeChatConfig))
            .put("pendingToolRunPostSync", state.pendingToolRunPostSync)
            .put("requiresRemoteSessionProvisioning", state.remoteSessionProvisioningStatus)
    }

    private fun decodeState(rawValue: String): AiChatPersistedState {
        val jsonObject = JSONObject(rawValue)
        val chatSessionId = jsonObject.optString("chatSessionId", "")
        val messages = jsonObject.optJSONArray("messages")
            ?.let { jsonArray ->
                decodeMessages(
                    jsonArray = jsonArray,
                    sessionId = chatSessionId
                )
            }
            ?.takeLast(aiChatMaxMessages)
            ?: emptyList()
        val composerSuggestions = jsonObject.optJSONArray("composerSuggestions")
            ?.let(::decodeComposerSuggestions)
            ?: emptyList()
        val lastKnownChatConfig = jsonObject.optJSONObject("lastKnownChatConfig")
            ?.let(::decodeChatConfig)

        return AiChatPersistedState(
            messages = messages,
            composerSuggestions = composerSuggestions,
            chatSessionId = chatSessionId,
            lastKnownChatConfig = lastKnownChatConfig,
            pendingToolRunPostSync = jsonObject.optBoolean("pendingToolRunPostSync", false),
            requiresRemoteSessionProvisioning = jsonObject.optBoolean("requiresRemoteSessionProvisioning", false),
            isRemoteSessionProvisioningUnknown = jsonObject.isNull("requiresRemoteSessionProvisioning")
        )
    }

    private fun encodeChatConfig(config: AiChatServerConfig): JSONObject {
        return JSONObject()
            .put(
                "features",
                JSONObject()
                    .put("dictationEnabled", config.features.dictationEnabled)
                    .put("attachmentsEnabled", config.features.attachmentsEnabled)
            )
    }

    private fun decodeChatConfig(jsonObject: JSONObject): AiChatServerConfig {
        val features = jsonObject.optJSONObject("features")
        if (features == null) {
            return defaultAiChatServerConfig
        }

        return AiChatServerConfig(
            features = AiChatFeatures(
                dictationEnabled = features.optBoolean("dictationEnabled", true),
                attachmentsEnabled = features.optBoolean("attachmentsEnabled", true)
            )
        )
    }

    private fun encodeComposerSuggestion(suggestion: AiChatComposerSuggestion): JSONObject {
        return JSONObject()
            .put("id", suggestion.id)
            .put("text", suggestion.text)
            .put("source", suggestion.source)
            .put("assistantItemId", suggestion.assistantItemId ?: JSONObject.NULL)
    }

    private fun decodeComposerSuggestions(jsonArray: JSONArray): List<AiChatComposerSuggestion> {
        return buildList {
            for (index in 0 until jsonArray.length()) {
                add(decodeComposerSuggestion(jsonObject = jsonArray.getJSONObject(index)))
            }
        }
    }

    private fun decodeComposerSuggestion(jsonObject: JSONObject): AiChatComposerSuggestion {
        return AiChatComposerSuggestion(
            id = jsonObject.getString("id"),
            text = jsonObject.getString("text"),
            source = jsonObject.getString("source"),
            assistantItemId = jsonObject.optString("assistantItemId", "").ifBlank { null }
        )
    }

    private fun encodeMessage(message: AiChatMessage): JSONObject {
        return JSONObject()
            .put("messageId", message.messageId)
            .put("role", message.role.name)
            .put("content", JSONArray(message.content.map(::encodeContentPart)))
            .put("timestampMillis", message.timestampMillis)
            .put("isError", message.isError)
            .put("errorCode", message.errorCode ?: JSONObject.NULL)
            .put("isStopped", message.isStopped)
            .put("cursor", message.cursor ?: JSONObject.NULL)
            .put("itemId", message.itemId ?: JSONObject.NULL)
            .put("completedAtMillis", message.completedAtMillis ?: JSONObject.NULL)
    }

    private fun decodeMessages(jsonArray: JSONArray, sessionId: String): List<AiChatMessage> {
        return buildList {
            for (index in 0 until jsonArray.length()) {
                add(
                    decodeMessage(
                        jsonObject = jsonArray.getJSONObject(index),
                        sessionId = sessionId
                    )
                )
            }
        }
    }

    private fun decodeMessage(jsonObject: JSONObject, sessionId: String): AiChatMessage {
        val messageId = jsonObject.getString("messageId")
        return AiChatMessage(
            messageId = messageId,
            role = AiChatRole.valueOf(jsonObject.getString("role")),
            content = decodeContentParts(
                jsonArray = jsonObject.getJSONArray("content"),
                sessionId = sessionId,
                messageId = messageId
            ),
            timestampMillis = jsonObject.getLong("timestampMillis"),
            isError = jsonObject.getBoolean("isError"),
            errorCode = if (jsonObject.isNull("errorCode")) null else jsonObject.getString("errorCode"),
            isStopped = jsonObject.optBoolean("isStopped", false),
            cursor = jsonObject.optString("cursor", "").ifBlank { null },
            itemId = jsonObject.optString("itemId", "").ifBlank { null },
            completedAtMillis = if (jsonObject.isNull("completedAtMillis")) null else jsonObject.getLong("completedAtMillis")
        )
    }

    private fun encodeContentPart(contentPart: AiChatContentPart): JSONObject {
        return when (contentPart) {
            is AiChatContentPart.Text -> JSONObject()
                .put("type", "text")
                .put("text", contentPart.text)

            is AiChatContentPart.ReasoningSummary -> JSONObject()
                .put("type", "reasoning_summary")
                .put("id", contentPart.reasoningSummary.reasoningId)
                .put("summary", contentPart.reasoningSummary.summary)
                .put("status", contentPart.reasoningSummary.status.name)

            is AiChatContentPart.Image -> JSONObject()
                .put("type", "image")
                .put("fileName", contentPart.fileName)
                .put("mediaType", contentPart.mediaType)

            is AiChatContentPart.File -> JSONObject()
                .put("type", "file")
                .put("fileName", contentPart.fileName)
                .put("mediaType", contentPart.mediaType)

            is AiChatContentPart.Card -> JSONObject()
                .put("type", "card")
                .put("cardId", contentPart.cardId)
                .put("frontText", contentPart.frontText)
                .put("backText", contentPart.backText)
                .put("tags", JSONArray(contentPart.tags))

            is AiChatContentPart.ToolCall -> JSONObject()
                .put("type", "tool_call")
                .put("id", contentPart.toolCall.toolCallId)
                .put("name", contentPart.toolCall.name)
                .put("status", contentPart.toolCall.status.name)
                .put("input", contentPart.toolCall.input)
                .put("output", contentPart.toolCall.output)

            is AiChatContentPart.AccountUpgradePrompt -> JSONObject()
                .put("type", "account_upgrade_prompt")
                .put("message", contentPart.message)
                .put("buttonTitle", contentPart.buttonTitle)

            is AiChatContentPart.Unknown -> JSONObject()
                .put("type", "unknown")
                .put("originalType", contentPart.originalType)
                .put("summaryText", contentPart.summaryText)
                .put("rawPayloadJson", contentPart.rawPayloadJson ?: JSONObject.NULL)
        }
    }

    private fun decodeContentParts(
        jsonArray: JSONArray,
        sessionId: String,
        messageId: String
    ): List<AiChatContentPart> {
        return buildList {
            for (index in 0 until jsonArray.length()) {
                add(
                    decodeContentPart(
                        jsonObject = jsonArray.getJSONObject(index),
                        sessionId = sessionId,
                        messageId = messageId
                    )
                )
            }
        }
    }

    private fun decodeContentPart(
        jsonObject: JSONObject,
        sessionId: String,
        messageId: String
    ): AiChatContentPart {
        val storedType = jsonObject.getString("type")
        return when (storedType) {
            "text" -> AiChatContentPart.Text(
                text = jsonObject.getString("text")
            )

            "reasoning_summary" -> AiChatContentPart.ReasoningSummary(
                reasoningSummary = AiChatReasoningSummary(
                    reasoningId = jsonObject.optString("id", "").ifBlank {
                        jsonObject.getString("summary")
                    },
                    summary = jsonObject.getString("summary"),
                    status = jsonObject.optString("status", AiChatToolCallStatus.COMPLETED.name)
                        .takeIf { it == AiChatToolCallStatus.STARTED.name || it == AiChatToolCallStatus.COMPLETED.name }
                        ?.let(AiChatToolCallStatus::valueOf)
                        ?: AiChatToolCallStatus.COMPLETED
                )
            )

            "image" -> AiChatContentPart.Image(
                fileName = jsonObject.optString("fileName", "").ifBlank { null },
                mediaType = jsonObject.getString("mediaType")
            )

            "file" -> AiChatContentPart.File(
                fileName = jsonObject.getString("fileName"),
                mediaType = jsonObject.getString("mediaType")
            )

            "card" -> AiChatContentPart.Card(
                cardId = jsonObject.getString("cardId"),
                frontText = jsonObject.getString("frontText"),
                backText = jsonObject.getString("backText"),
                tags = decodeCardTags(jsonObject = jsonObject)
            )

            "tool_call" -> AiChatContentPart.ToolCall(
                toolCall = AiChatToolCall(
                    toolCallId = jsonObject.getString("id"),
                    name = jsonObject.getString("name"),
                    status = AiChatToolCallStatus.valueOf(jsonObject.getString("status")),
                    input = jsonObject.optString("input", "").ifBlank { null },
                    output = jsonObject.optString("output", "").ifBlank { null }
                )
            )

            "account_upgrade_prompt" -> AiChatContentPart.AccountUpgradePrompt(
                message = jsonObject.getString("message"),
                buttonTitle = jsonObject.getString("buttonTitle")
            )

            "unknown" -> decodeUnknownContentPart(
                jsonObject = jsonObject,
                fallbackType = storedType,
                sessionId = sessionId,
                messageId = messageId
            )

            else -> decodeUnknownContentPart(
                jsonObject = jsonObject,
                fallbackType = storedType,
                sessionId = sessionId,
                messageId = messageId
            )
        }
    }

    private fun encodeDraftState(draftState: AiChatDraftState): JSONObject {
        return JSONObject()
            .put("draftMessage", draftState.draftMessage)
            .put("requiresRemoteSessionProvisioning", draftState.requiresRemoteSessionProvisioning)
            .put("pendingAttachments", JSONArray(draftState.pendingAttachments.map(::encodeAttachment)))
            .put(aiChatDraftImportRequestKey, draftState.importRequest?.let { request ->
                JSONObject(Json.encodeToString(request))
            })
    }

    private fun decodeDraftState(rawValue: String): AiChatDraftState {
        val jsonObject = JSONObject(rawValue)
        val draftMessage = jsonObject.optString("draftMessage", "")
        val pendingAttachments = jsonObject.optJSONArray("pendingAttachments")
            ?.let(::decodeAttachments)
            ?: emptyList()

        return AiChatDraftState(
            draftMessage = draftMessage,
            pendingAttachments = pendingAttachments,
            importRequest = if (jsonObject.has(aiChatDraftImportRequestKey)) {
                Json.decodeFromString<AiChatImportRequest>(jsonObject.getJSONObject(aiChatDraftImportRequestKey).toString())
            } else {
                null
            },
            requiresRemoteSessionProvisioning = if (jsonObject.has("requiresRemoteSessionProvisioning")) {
                jsonObject.getBoolean("requiresRemoteSessionProvisioning")
            } else {
                null
            }
        )
    }

    private fun encodeAttachment(attachment: AiChatAttachment): JSONObject {
        return when (attachment) {
            is AiChatAttachment.Binary -> JSONObject()
                .put("type", "binary")
                .put("id", attachment.id)
                .put("fileName", attachment.fileName)
                .put("mediaType", attachment.mediaType)
                .put("localFilePath", attachment.localFilePath)
                .put("sizeBytes", attachment.sizeBytes)

            is AiChatAttachment.Card -> JSONObject()
                .put("type", "card")
                .put("id", attachment.id)
                .put("cardId", attachment.cardId)
                .put("frontText", attachment.frontText)
                .put("backText", attachment.backText)
                .put("tags", JSONArray(attachment.tags))

            is AiChatAttachment.Unknown -> JSONObject()
                .put("type", "unknown")
                .put("id", attachment.id)
                .put("originalType", attachment.originalType)
                .put("summaryText", attachment.summaryText)
                .put("rawPayloadJson", attachment.rawPayloadJson ?: JSONObject.NULL)
        }
    }

    private fun decodeAttachments(jsonArray: JSONArray): List<AiChatAttachment> {
        return buildList {
            for (index in 0 until jsonArray.length()) {
                add(decodeAttachment(jsonObject = jsonArray.getJSONObject(index)))
            }
        }
    }

    private fun decodeAttachment(jsonObject: JSONObject): AiChatAttachment {
        val storedType = jsonObject.getString("type")
        return when (storedType) {
            "binary" -> decodeBinaryAttachment(jsonObject = jsonObject)

            "card" -> AiChatAttachment.Card(
                id = jsonObject.getString("id"),
                cardId = jsonObject.getString("cardId"),
                frontText = jsonObject.getString("frontText"),
                backText = jsonObject.getString("backText"),
                tags = decodeCardTags(jsonObject = jsonObject)
            )

            "unknown" -> AiChatAttachment.Unknown(
                id = jsonObject.optString("id", "").ifBlank {
                    UUID.randomUUID().toString().lowercase()
                },
                originalType = jsonObject.optString("originalType", storedType).ifBlank { storedType },
                summaryText = jsonObject.optString("summaryText", "Unsupported attachment"),
                rawPayloadJson = jsonObject.optString("rawPayloadJson", "").ifBlank { null }
            )

            else -> AiChatAttachment.Unknown(
                id = jsonObject.optString("id", "").ifBlank {
                    UUID.randomUUID().toString().lowercase()
                },
                originalType = storedType,
                summaryText = "Unsupported attachment",
                rawPayloadJson = jsonObject.toString()
            )
        }
    }

    /**
     * A draft saved before attachments were staged as files holds its bytes inline. It can no longer be
     * sent, so it comes back as an unsendable chip the person removes and attaches again.
     */
    private fun decodeBinaryAttachment(jsonObject: JSONObject): AiChatAttachment {
        val id = jsonObject.getString("id")
        val fileName = jsonObject.getString("fileName")
        if (jsonObject.has("localFilePath").not()) {
            return AiChatAttachment.Unknown(
                id = id,
                originalType = "binary",
                summaryText = fileName,
                rawPayloadJson = null
            )
        }

        return AiChatAttachment.Binary(
            id = id,
            fileName = fileName,
            mediaType = jsonObject.getString("mediaType"),
            localFilePath = jsonObject.getString("localFilePath"),
            sizeBytes = jsonObject.getLong("sizeBytes")
        )
    }

    private fun decodeUnknownContentPart(
        jsonObject: JSONObject,
        fallbackType: String,
        sessionId: String,
        messageId: String
    ): AiChatContentPart.Unknown {
        val originalType = jsonObject.optString("originalType", fallbackType).ifBlank { fallbackType }
        AiChatDiagnosticsLogger.logUnknownContentReceived(
            originalType = originalType,
            sessionId = sessionId,
            messageId = messageId,
            source = "local_history"
        )
        return AiChatContentPart.Unknown(
            originalType = originalType,
            summaryText = jsonObject.optString("summaryText", "Unsupported content"),
            rawPayloadJson = jsonObject.optString("rawPayloadJson", "").ifBlank {
                jsonObject.toString()
            }
        )
    }

    private fun currentState(workspaceId: String?): AiChatPersistedState {
        val rawValue = preferences.getString(storageKey(workspaceId = workspaceId), null)
            ?: return makeDefaultAiChatPersistedState()

        return try {
            decodeState(rawValue = rawValue)
        } catch (_: Exception) {
            makeDefaultAiChatPersistedState()
        }
    }

    private fun clearDraftStorageKey(workspaceId: String?, sessionId: String) {
        preferences.edit(commit = true) {
            remove(draftStorageKey(workspaceId = workspaceId, sessionId = sessionId))
        }
    }

    private fun decodeStringArray(jsonArray: JSONArray): List<String> {
        return buildList {
            for (index in 0 until jsonArray.length()) {
                add(jsonArray.getString(index))
            }
        }
    }

    private fun decodeCardTags(jsonObject: JSONObject): List<String> {
        val tags = jsonObject.optJSONArray("tags")?.let(::decodeStringArray) ?: emptyList()
        val effortTag = decodeLegacyCardEffortTag(jsonObject = jsonObject) ?: return tags
        if (tags.any { tag -> tag.equals(effortTag, ignoreCase = true) }) {
            return tags
        }
        return tags + effortTag
    }

    private fun decodeLegacyCardEffortTag(jsonObject: JSONObject): String? {
        if (!jsonObject.has("effortLevel") || jsonObject.isNull("effortLevel")) {
            return null
        }
        return when (jsonObject.getString("effortLevel").trim().uppercase()) {
            "FAST" -> null
            "MEDIUM" -> legacyMediumEffortTag
            "LONG" -> legacyLongEffortTag
            else -> null
        }
    }
}
