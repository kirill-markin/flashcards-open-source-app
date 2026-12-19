package com.flashcardsopensourceapp.data.local.ai.wire

import com.flashcardsopensourceapp.data.local.cloud.wire.CloudContractMismatchException
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAcceptedConversationEnvelope
import com.flashcardsopensourceapp.data.local.model.ai.AiChatActiveRun
import com.flashcardsopensourceapp.data.local.model.ai.AiChatActiveRunLive
import com.flashcardsopensourceapp.data.local.model.ai.AiChatBootstrapResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiChatComposerSuggestion
import com.flashcardsopensourceapp.data.local.model.ai.AiChatConversation
import com.flashcardsopensourceapp.data.local.model.ai.AiChatConversationEnvelope
import com.flashcardsopensourceapp.data.local.model.ai.AiChatCustomInstructions
import com.flashcardsopensourceapp.data.local.model.ai.AiChatFeatures
import com.flashcardsopensourceapp.data.local.model.ai.AiChatFileUpload
import com.flashcardsopensourceapp.data.local.model.ai.AiChatLiveStreamEnvelope
import com.flashcardsopensourceapp.data.local.model.ai.AiChatMessage
import com.flashcardsopensourceapp.data.local.model.ai.AiChatRole
import com.flashcardsopensourceapp.data.local.model.ai.AiChatRunResult
import com.flashcardsopensourceapp.data.local.model.ai.AiChatServerConfig
import com.flashcardsopensourceapp.data.local.model.ai.AiChatSessionSnapshot
import com.flashcardsopensourceapp.data.local.model.ai.AiChatStartRunResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiChatStopRunResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiChatTranscriptionResult
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfigurationMode
import com.flashcardsopensourceapp.data.local.model.ai.StoredGuestAiSession
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull

@Serializable
private enum class AiChatRoleWire {
    @SerialName("user") USER,
    @SerialName("assistant") ASSISTANT,
}

@Serializable
private data class AiChatFeaturesWire(
    val dictationEnabled: StrictRemoteBoolean,
    val attachmentsEnabled: StrictRemoteBoolean
)

@Serializable
private data class AiChatServerConfigWire(
    val features: AiChatFeaturesWire
)

@Serializable
private data class AiChatLiveStreamEnvelopeWire(
    val url: StrictRemoteString,
    val authorization: StrictRemoteString,
    val expiresAt: StrictRemoteLong
)

@Serializable
private data class AiChatGuestSessionWire(
    val guestToken: StrictRemoteString,
    val userId: StrictRemoteString,
    val workspaceId: StrictRemoteString
)

@Serializable
private data class AiChatConversationWire(
    val messages: List<AiChatConversationMessageWire>,
    val updatedAt: StrictRemoteLong,
    val mainContentInvalidationVersion: StrictRemoteLong,
    val hasOlder: StrictRemoteBoolean? = null,
    val oldestCursor: StrictRemoteString? = null
)

@Serializable
private data class AiChatActiveRunLiveWire(
    val cursor: StrictRemoteString? = null,
    val stream: AiChatLiveStreamEnvelopeWire
)

@Serializable
private data class AiChatActiveRunWire(
    val runId: StrictRemoteString,
    val status: StrictRemoteString,
    val live: AiChatActiveRunLiveWire,
    val lastHeartbeatAt: StrictRemoteLong? = null
)

@Serializable
private data class AiChatConversationEnvelopeWire(
    val sessionId: StrictRemoteString,
    val conversationScopeId: StrictRemoteString,
    val conversation: AiChatConversationWire,
    val composerSuggestions: List<AiChatComposerSuggestionWire> = emptyList(),
    val chatConfig: AiChatServerConfigWire,
    val activeRun: AiChatActiveRunWire? = null,
    // Absent from backends that predate custom instructions, which means none are saved.
    val customInstructions: StrictRemoteString? = null
)

@Serializable
private data class AiChatAcceptedConversationEnvelopeWire(
    val accepted: StrictRemoteBoolean,
    val sessionId: StrictRemoteString,
    val conversationScopeId: StrictRemoteString,
    val conversation: AiChatConversationWire,
    val composerSuggestions: List<AiChatComposerSuggestionWire> = emptyList(),
    val chatConfig: AiChatServerConfigWire,
    val activeRun: AiChatActiveRunWire? = null,
    val deduplicated: StrictRemoteBoolean? = null,
    val acceptedRunId: JsonElement? = null,
    val customInstructions: StrictRemoteString? = null
)

@Serializable
private data class AiChatStopRunResponseWire(
    val sessionId: StrictRemoteString,
    val stopped: StrictRemoteBoolean,
    val stillRunning: StrictRemoteBoolean
)

@Serializable
private data class AiChatConversationMessageWire(
    val role: AiChatRoleWire,
    val content: List<JsonObject>,
    val timestamp: StrictRemoteLong,
    val isError: StrictRemoteBoolean,
    val errorCode: StrictRemoteString? = null,
    val isStopped: StrictRemoteBoolean,
    val cursor: StrictRemoteString? = null,
    val itemId: StrictRemoteString? = null,
    val completedAt: StrictRemoteLong? = null,
    val runId: JsonElement? = null,
    val workspaceId: JsonElement? = null,
    val createdCardCount: JsonElement? = null
)

@Serializable
private data class AiChatNewSessionWire(
    val sessionId: StrictRemoteString,
    val composerSuggestions: List<AiChatComposerSuggestionWire> = emptyList(),
    val chatConfig: AiChatServerConfigWire,
    val customInstructions: StrictRemoteString? = null
)

@Serializable
private data class AiChatCustomInstructionsWire(
    val customInstructions: StrictRemoteString?,
    val maxLength: StrictRemoteInt,
    val canEdit: StrictRemoteBoolean
)

@Serializable
internal data class AiChatComposerSuggestionWire(
    val id: StrictRemoteString,
    val text: StrictRemoteString,
    val source: StrictRemoteString,
    val assistantItemId: StrictRemoteString? = null
)

@Serializable
private data class AiChatTranscriptionWire(
    val text: StrictRemoteString,
    val sessionId: StrictRemoteString
)

@Serializable
private data class AiChatFileUploadTargetWire(
    val method: StrictRemoteString,
    val url: StrictRemoteString,
    val headers: Map<String, StrictRemoteString>
)

@Serializable
private data class AiChatFileUploadWire(
    val uploadId: StrictRemoteString,
    val upload: AiChatFileUploadTargetWire
)

internal fun decodeAiChatGuestSession(
    payload: String,
    apiBaseUrl: String,
    configurationMode: CloudServiceConfigurationMode
): StoredGuestAiSession {
    val wire = decodeAiChatWire<AiChatGuestSessionWire>(payload = payload, context = "guest-auth/session")
    return StoredGuestAiSession(
        guestToken = wire.guestToken.value,
        userId = wire.userId.value,
        workspaceId = wire.workspaceId.value,
        configurationMode = configurationMode,
        apiBaseUrl = apiBaseUrl
    )
}

internal fun decodeAiChatStartRunResponse(payload: String): AiChatStartRunResponse {
    val wire = decodeAiChatWire<AiChatAcceptedConversationEnvelopeWire>(payload = payload, context = "chat.start")
    return wire.asAcceptedConversationEnvelope()
}

internal fun decodeAiChatBootstrapResponse(payload: String): AiChatBootstrapResponse {
    val wire = decodeAiChatWire<AiChatConversationEnvelopeWire>(payload = payload, context = "chat.bootstrap")
    return wire.asConversationEnvelope()
}

internal fun decodeAiChatNewSession(payload: String): AiChatSessionSnapshot {
    val wire = decodeAiChatWire<AiChatNewSessionWire>(payload = payload, context = "chat.new")
    return AiChatConversationEnvelope(
        sessionId = wire.sessionId.value,
        conversationScopeId = wire.sessionId.value,
        conversation = AiChatConversation(
            messages = emptyList(),
            updatedAtMillis = 0L,
            mainContentInvalidationVersion = 0L,
            hasOlder = false,
            oldestCursor = null
        ),
        composerSuggestions = wire.composerSuggestions.map(AiChatComposerSuggestionWire::asDomain),
        chatConfig = wire.chatConfig.asDomain(),
        activeRun = null,
        customInstructions = wire.customInstructions?.value
    )
}

internal fun decodeAiChatCustomInstructions(payload: String): AiChatCustomInstructions {
    val wire = decodeAiChatWire<AiChatCustomInstructionsWire>(payload = payload, context = "workspaces.chat-instructions")
    return AiChatCustomInstructions(
        customInstructions = wire.customInstructions?.value,
        maxLength = wire.maxLength.value,
        canEdit = wire.canEdit.value
    )
}

internal fun decodeAiChatTranscription(payload: String): AiChatTranscriptionResult {
    val wire = decodeAiChatWire<AiChatTranscriptionWire>(payload = payload, context = "chat.transcription")
    return AiChatTranscriptionResult(
        text = wire.text.value,
        sessionId = wire.sessionId.value
    )
}

internal fun decodeAiChatFileUpload(payload: String): AiChatFileUpload {
    val wire = decodeAiChatWire<AiChatFileUploadWire>(payload = payload, context = "chat.files.uploads")
    if (wire.upload.method.value != "PUT") {
        throw CloudContractMismatchException(
            "Cloud contract mismatch for chat.files.uploads.upload.method: expected PUT but received " +
                wire.upload.method.value
        )
    }
    return AiChatFileUpload(
        uploadId = wire.uploadId.value,
        url = wire.upload.url.value,
        headers = wire.upload.headers.mapValues { (_, value) -> value.value }
    )
}

internal fun decodeAiChatStopRunResponse(payload: String): AiChatStopRunResponse {
    val wire = decodeAiChatWire<AiChatStopRunResponseWire>(payload = payload, context = "chat.stop")
    return AiChatStopRunResponse(
        sessionId = wire.sessionId.value,
        stopped = wire.stopped.value,
        stillRunning = wire.stillRunning.value
    )
}

private fun AiChatRoleWire.asDomain(): AiChatRole {
    return when (this) {
        AiChatRoleWire.USER -> AiChatRole.USER
        AiChatRoleWire.ASSISTANT -> AiChatRole.ASSISTANT
    }
}

private fun AiChatServerConfigWire.asDomain(): AiChatServerConfig {
    return AiChatServerConfig(
        features = AiChatFeatures(
            dictationEnabled = this.features.dictationEnabled.value,
            attachmentsEnabled = this.features.attachmentsEnabled.value
        )
    )
}

private fun AiChatLiveStreamEnvelopeWire.asDomain(): AiChatLiveStreamEnvelope {
    return AiChatLiveStreamEnvelope(
        url = this.url.value,
        authorization = this.authorization.value,
        expiresAt = this.expiresAt.value
    )
}

internal fun decodeAiChatRunResult(
    runId: String?,
    workspaceId: JsonElement?,
    createdCardCount: JsonElement?
): AiChatRunResult? {
    if (runId.isNullOrBlank()) return null
    val workspace = (workspaceId as? JsonPrimitive)?.takeIf { it.isString && it.content.isNotBlank() } ?: return null
    val count = (createdCardCount as? JsonPrimitive)?.takeUnless { it.isString }?.intOrNull ?: return null
    return if (count < 0) null else AiChatRunResult(runId, workspace.content, count)
}

private fun AiChatConversationMessageWire.asDomain(sessionId: String, index: Int): AiChatMessage {
    val cursor = this.cursor?.value?.ifBlank { null }
    val messageId = cursor?.let { "$sessionId-$index-$it" } ?: "snapshot-$index"
    val resolvedItemId = this.itemId?.value?.ifBlank { null }
        ?: this.content.firstNotNullOfOrNull(::extractAiChatItemId)
    return AiChatMessage(
        messageId = messageId,
        role = this.role.asDomain(),
        content = this.content.map { part ->
            mapAiChatContentPart(
                part = part,
                sessionId = sessionId,
                messageId = messageId,
                source = "snapshot"
            )
        },
        timestampMillis = this.timestamp.value,
        isError = this.isError.value,
        errorCode = this.errorCode?.value?.ifBlank { null },
        isStopped = this.isStopped.value,
        cursor = cursor,
        itemId = resolvedItemId,
        completedAtMillis = this.completedAt?.value,
        runResult = decodeAiChatRunResult(
            (runId as? JsonPrimitive)?.takeIf { it.isString }?.content, workspaceId, createdCardCount
        )
    )
}

private fun AiChatConversationWire.asDomain(sessionId: String): AiChatConversation {
    return AiChatConversation(
        messages = this.messages.mapIndexed { index, message ->
            message.asDomain(sessionId = sessionId, index = index)
        },
        updatedAtMillis = this.updatedAt.value,
        mainContentInvalidationVersion = this.mainContentInvalidationVersion.value,
        hasOlder = this.hasOlder?.value ?: false,
        oldestCursor = this.oldestCursor?.value?.ifBlank { null }
    )
}

private fun AiChatActiveRunLiveWire.asDomain(): AiChatActiveRunLive {
    return AiChatActiveRunLive(
        cursor = this.cursor?.value?.ifBlank { null },
        stream = this.stream.asDomain()
    )
}

private fun AiChatActiveRunWire.asDomain(): AiChatActiveRun {
    val status = this.status.value
    if (status != "running") {
        throw CloudContractMismatchException(
            "Cloud contract mismatch for activeRun.status: unsupported AI chat active run status \"$status\""
        )
    }
    return AiChatActiveRun(
        runId = this.runId.value,
        status = status,
        live = this.live.asDomain(),
        lastHeartbeatAtMillis = this.lastHeartbeatAt?.value
    )
}

private fun AiChatConversationEnvelopeWire.asConversationEnvelope(): AiChatConversationEnvelope {
    return AiChatConversationEnvelope(
        sessionId = this.sessionId.value,
        conversationScopeId = this.conversationScopeId.value,
        conversation = this.conversation.asDomain(sessionId = this.sessionId.value),
        composerSuggestions = this.composerSuggestions.map(AiChatComposerSuggestionWire::asDomain),
        chatConfig = this.chatConfig.asDomain(),
        activeRun = this.activeRun?.asDomain(),
        customInstructions = this.customInstructions?.value
    )
}

private fun AiChatAcceptedConversationEnvelopeWire.asAcceptedConversationEnvelope(): AiChatAcceptedConversationEnvelope {
    return AiChatAcceptedConversationEnvelope(
        accepted = this.accepted.value,
        sessionId = this.sessionId.value,
        conversationScopeId = this.conversationScopeId.value,
        conversation = this.conversation.asDomain(sessionId = this.sessionId.value),
        composerSuggestions = this.composerSuggestions.map(AiChatComposerSuggestionWire::asDomain),
        chatConfig = this.chatConfig.asDomain(),
        activeRun = this.activeRun?.asDomain(),
        deduplicated = this.deduplicated?.value,
        acceptedRunId = (this.acceptedRunId as? JsonPrimitive)?.takeIf { it.isString }?.content,
        customInstructions = this.customInstructions?.value
    )
}

internal fun AiChatComposerSuggestionWire.asDomain(): AiChatComposerSuggestion {
    return AiChatComposerSuggestion(
        id = this.id.value,
        text = this.text.value,
        source = this.source.value,
        assistantItemId = this.assistantItemId?.value?.ifBlank { null }
    )
}
