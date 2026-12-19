package com.flashcardsopensourceapp.data.local.model.ai

import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfigurationMode
import java.util.UUID
import kotlinx.serialization.Serializable

@Serializable
data class AiImportTarget(
    val workspaceId: String,
    val cloudState: CloudAccountState,
    val linkedUserId: String?,
    val installationId: String,
    val configuration: CloudServiceConfiguration
)

@Serializable
data class AiChatImportRequest(
    val target: AiImportTarget,
    val sessionId: String,
    val clientRequestId: String,
    val draftMessage: String,
    val attachmentIds: List<String>
) {
    fun matchesDraft(message: String, attachments: List<AiChatAttachment>): Boolean {
        return message == draftMessage &&
            attachments.all { attachment -> attachment is AiChatAttachment.Binary } &&
            attachments.map { attachment -> attachment.id } == attachmentIds
    }
}

class AiImportTargetChangedException :
    IllegalStateException("The authorized workspace, account, or server changed before the import started.")

class AiImportPersistenceException(message: String) : IllegalStateException(message)

const val aiChatOptimisticAssistantStatusToken: String = "__ai_optimistic_assistant_status__"
// Upload limits of one chat turn, the ones apps/backend/src/chatFiles/uploads.ts enforces.
const val aiChatMaximumFileAttachmentBytes: Long = 100L * 1024 * 1024
const val aiChatMaximumImageAttachmentBytes: Long = 10L * 1024 * 1024
const val aiChatMaximumImageAttachmentBytesPerMessage: Long = 15L * 1024 * 1024
const val aiChatMaximumUploadedAttachmentsPerMessage: Int = 10
const val aiChatMaximumStartRunRequestBytes: Int = 5 * 1024 * 1024
const val aiChatAttachmentUnsupportedTypeCode: String = "CHAT_ATTACHMENT_UNSUPPORTED_TYPE"
const val aiChatRequestTooLargeCode: String = "CHAT_REQUEST_TOO_LARGE"
const val aiChatFileUploadTooLargeCode: String = "CHAT_FILE_UPLOAD_TOO_LARGE"
const val aiChatFileUploadNotFoundCode: String = "CHAT_FILE_UPLOAD_NOT_FOUND"
const val aiChatFileUploadsTooManyCode: String = "CHAT_FILE_UPLOADS_TOO_MANY"
const val aiChatFileUploadImagesTooLargeCode: String = "CHAT_FILE_UPLOAD_IMAGES_TOO_LARGE"
// The code the backend raises when a turn targets a chat that is no longer the latest one.
const val aiChatSessionNotCurrentCode: String = "CHAT_SESSION_NOT_CURRENT"
// The code the backend raises when a signed-in account reaches its AI allowance.
const val aiLimitReachedCode: String = "AI_LIMIT_REACHED"

// The code the backend raises when a guest reaches its AI allowance.
const val guestAiLimitReachedCode: String = "GUEST_AI_LIMIT_REACHED"
const val openAiApiKeyInvalidCode: String = "OPENAI_API_KEY_INVALID"
const val ownOpenAiKeyProviderErrorCode: String = "OWN_OPENAI_KEY_PROVIDER_ERROR"
const val aiChatSessionArchiveActiveRunCode: String = "CHAT_SESSION_ARCHIVE_ACTIVE_RUN"
const val aiChatSessionsPageLimit: Int = 20
// Server limits for the history search text and a chat title, both counted after trimming.
const val aiChatSessionsSearchMaximumLength: Int = 200
const val aiChatSessionTitleMaximumLength: Int = 200

/**
 * The person's own OpenAI key on this device. Turning it off keeps [apiKey], so turning it on again
 * reuses the same key.
 */
data class OwnOpenAiKeySettings(
    val isEnabled: Boolean,
    /** Empty until [storageStatus] leaves [OwnOpenAiKeyStorageStatus.NOT_LOADED]. */
    val apiKey: String,
    val storageStatus: OwnOpenAiKeyStorageStatus,
    /** Changes when the stored key is cleared or becomes unreadable. */
    val storageGeneration: Long = 0L
) {
    override fun toString(): String {
        return "OwnOpenAiKeySettings(isEnabled=$isEnabled, apiKey=${redactedOwnOpenAiKey(apiKey = apiKey)}, " +
            "storageStatus=$storageStatus)"
    }
}

enum class OwnOpenAiKeyStorageStatus {
    /** The encrypted key has not been read yet; it is read only while the switch is on. */
    NOT_LOADED,
    LOADED,
    /** The encrypted key could not be read or written, so it was deleted and counts as absent. */
    UNREADABLE
}

/** True while AI requests carry the key: the switch is on and the field is not empty. */
fun hasActiveOwnOpenAiKey(settings: OwnOpenAiKeySettings): Boolean {
    return settings.isEnabled && settings.apiKey.isNotEmpty()
}

/** Keeps the key out of logs and crash reports that print a state object. */
fun redactedOwnOpenAiKey(apiKey: String): String {
    return if (apiKey.isEmpty()) "<empty>" else "<redacted>"
}

/** The part of `GET /me/ai-usage` the app shows. */
data class AiUsageStatus(
    /** When this month's allowance renews. */
    val monthEndsAtMillis: Long,
    /** Null when no monthly AI cap is enforced, never a limit of zero. */
    val remainingMessages: Long?,
    val ownKeyMessages: Int,
    val premiumAiMonthlyMessages: Int?,
    val usedMessages: Long?,
    val entitlement: CloudEntitlement?,
    val canContinueWithFreeAccount: Boolean?
) {
    constructor(monthEndsAtMillis: Long, remainingMessages: Long?, ownKeyMessages: Int, premiumAiMonthlyMessages: Int?) :
        this(monthEndsAtMillis, remainingMessages, ownKeyMessages, premiumAiMonthlyMessages, null)

    constructor(
        monthEndsAtMillis: Long,
        remainingMessages: Long?,
        ownKeyMessages: Int,
        premiumAiMonthlyMessages: Int?,
        usedMessages: Long?
    ) : this(monthEndsAtMillis, remainingMessages, ownKeyMessages, premiumAiMonthlyMessages, usedMessages, null, null)
}

val aiChatSupportedFileExtensions: Set<String> = setOf(
    "pdf",
    "txt",
    "csv",
    "json",
    "xml",
    "xlsx",
    "xls",
    "md",
    "html",
    "py",
    "js",
    "ts",
    "yaml",
    "yml",
    "sql",
    "log",
    "docx",
    "zip",
    "apkg",
    "colpkg",
    "mochi",
    "ofc"
)

private val aiChatCanonicalFileMediaTypesByExtension: Map<String, String> = mapOf(
    "apkg" to "application/apkg",
    "colpkg" to "application/apkg",
    "csv" to "text/csv",
    "docx" to "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "html" to "text/html",
    "js" to "text/javascript",
    "json" to "application/json",
    "log" to "text/plain",
    "md" to "text/markdown",
    "mochi" to "application/zip",
    "ofc" to "application/zip",
    "pdf" to "application/pdf",
    "py" to "text/x-python",
    "sql" to "text/plain",
    "ts" to "application/typescript",
    "txt" to "text/plain",
    "xls" to "application/vnd.ms-excel",
    "xlsx" to "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "xml" to "text/xml",
    "yaml" to "application/x-yaml",
    "yml" to "application/x-yaml",
    "zip" to "application/zip"
)

data class AiChatFeatures(
    val dictationEnabled: Boolean,
    val attachmentsEnabled: Boolean
)

data class AiChatServerConfig(
    val features: AiChatFeatures
)

data class AiChatLiveStreamEnvelope(
    val url: String,
    val authorization: String,
    val expiresAt: Long
)

data class AiChatConversation(
    val messages: List<AiChatMessage>,
    val updatedAtMillis: Long,
    val mainContentInvalidationVersion: Long,
    val hasOlder: Boolean,
    val oldestCursor: String?
)

data class AiChatActiveRunLive(
    val cursor: String?,
    val stream: AiChatLiveStreamEnvelope
)

data class AiChatActiveRun(
    val runId: String,
    val status: String,
    val live: AiChatActiveRunLive,
    val lastHeartbeatAtMillis: Long?
)

data class AiChatConversationEnvelope(
    val sessionId: String,
    val conversationScopeId: String,
    val conversation: AiChatConversation,
    val composerSuggestions: List<AiChatComposerSuggestion>,
    val chatConfig: AiChatServerConfig,
    val activeRun: AiChatActiveRun?,
    val customInstructions: String?
)

typealias AiChatSessionSnapshot = AiChatConversationEnvelope

/** The workspace's saved custom chat instructions; [maxLength] is the server's limit in code points. */
data class AiChatCustomInstructions(
    val customInstructions: String?,
    val maxLength: Int,
    val canEdit: Boolean
)

data class AiChatCustomInstructionsScope(
    val workspaceId: String,
    val scopeId: String,
    val userId: String,
    val cloudState: CloudAccountState,
    val configuration: CloudServiceConfiguration
)

class AiChatGuestSignInPendingException :
    IllegalStateException("Open account status to finish signing in before using AI chat.")

class AiChatCustomInstructionsScopeChangedException : IllegalStateException(
    "The active account, workspace, or server changed while accessing chat instructions."
)

val defaultAiChatServerConfig: AiChatServerConfig = AiChatServerConfig(
    features = AiChatFeatures(
        dictationEnabled = true,
        attachmentsEnabled = true
    )
)

enum class AiChatRole {
    USER,
    ASSISTANT
}

enum class AiChatToolCallStatus {
    STARTED,
    COMPLETED
}

enum class AiChatDictationState {
    IDLE,
    REQUESTING_PERMISSION,
    RECORDING,
    TRANSCRIBING
}

sealed interface AiChatAttachment {
    val id: String

    /** The picked bytes wait in [localFilePath] until the turn that uploads them is accepted. */
    data class Binary(
        override val id: String,
        val fileName: String,
        val mediaType: String,
        val localFilePath: String,
        val sizeBytes: Long
    ) : AiChatAttachment {
        val isImage: Boolean
            get() = mediaType.startsWith(prefix = "image/")
    }

    data class Card(
        override val id: String,
        val cardId: String,
        val frontText: String,
        val backText: String,
        val tags: List<String>
    ) : AiChatAttachment

    data class Unknown(
        override val id: String,
        val originalType: String,
        val summaryText: String,
        val rawPayloadJson: String?
    ) : AiChatAttachment
}

data class AiChatComposerSuggestion(
    val id: String,
    val text: String,
    val source: String,
    val assistantItemId: String?
)

data class AiChatToolCall(
    val toolCallId: String,
    val name: String,
    val status: AiChatToolCallStatus,
    val input: String?,
    val output: String?
)

data class AiChatReasoningSummary(
    val reasoningId: String,
    val summary: String,
    val status: AiChatToolCallStatus
)

sealed interface AiChatContentPart {
    data class Text(
        val text: String
    ) : AiChatContentPart

    data class ReasoningSummary(
        val reasoningSummary: AiChatReasoningSummary
    ) : AiChatContentPart

    data class Image(
        val fileName: String?,
        val mediaType: String
    ) : AiChatContentPart

    data class File(
        val fileName: String,
        val mediaType: String
    ) : AiChatContentPart

    data class Card(
        val cardId: String,
        val frontText: String,
        val backText: String,
        val tags: List<String>
    ) : AiChatContentPart

    data class ToolCall(
        val toolCall: AiChatToolCall
    ) : AiChatContentPart

    data class AccountUpgradePrompt(
        val message: String,
        val buttonTitle: String
    ) : AiChatContentPart

    data class Unknown(
        val originalType: String,
        val summaryText: String,
        val rawPayloadJson: String?
    ) : AiChatContentPart
}

data class AiChatRunResult(
    val runId: String,
    val workspaceId: String,
    val createdCardCount: Int
)

data class AiChatMessage(
    val messageId: String,
    val role: AiChatRole,
    val content: List<AiChatContentPart>,
    val timestampMillis: Long,
    val isError: Boolean,
    /** The server's code for a run's terminal error; null for other messages and for errors stored without one. */
    val errorCode: String?,
    val isStopped: Boolean,
    val cursor: String?,
    val itemId: String?,
    /** Server-clock time the assistant item reached a terminal state; null while running, for user messages, and when the server did not send it. */
    val completedAtMillis: Long?,
    val runResult: AiChatRunResult? = null
)

data class AiChatPersistedState(
    val messages: List<AiChatMessage>,
    val composerSuggestions: List<AiChatComposerSuggestion>,
    val chatSessionId: String,
    val lastKnownChatConfig: AiChatServerConfig?,
    val pendingToolRunPostSync: Boolean,
    val requiresRemoteSessionProvisioning: Boolean,
    val isRemoteSessionProvisioningUnknown: Boolean
) {
    // A legacy cache can keep the default bootstrap behavior without proving the session exists remotely.
    val remoteSessionProvisioningStatus: Boolean?
        get() = requiresRemoteSessionProvisioning.takeUnless { isRemoteSessionProvisioningUnknown }
}

data class AiChatSessionProvisioningResult(
    val sessionId: String,
    val snapshot: AiChatSessionSnapshot?
)

data class AiChatDraftState(
    val draftMessage: String,
    val pendingAttachments: List<AiChatAttachment>,
    val importRequest: AiChatImportRequest?,
    val requiresRemoteSessionProvisioning: Boolean?
) {
    constructor(draftMessage: String, pendingAttachments: List<AiChatAttachment>, importRequest: AiChatImportRequest?) :
        this(draftMessage, pendingAttachments, importRequest, false)

    constructor(draftMessage: String, pendingAttachments: List<AiChatAttachment>) :
        this(draftMessage, pendingAttachments, null)
}

sealed interface AiChatWireContentPart {
    data class Text(
        val text: String
    ) : AiChatWireContentPart

    /** An image or a file whose bytes were staged through `POST /chat/files/uploads`. */
    data class Upload(
        val uploadId: String,
        val fileName: String,
        val mediaType: String
    ) : AiChatWireContentPart

    data class Card(
        val cardId: String,
        val frontText: String,
        val backText: String,
        val tags: List<String>
    ) : AiChatWireContentPart
}

/** A pre-signed PUT for one attachment's bytes; the signature binds [headers] and the declared size. */
data class AiChatFileUpload(
    val uploadId: String,
    val url: String,
    val headers: Map<String, String>
)

data class AiChatStartRunRequest(
    val sessionId: String,
    val workspaceId: String?,
    val clientRequestId: String,
    val content: List<AiChatWireContentPart>,
    val timezone: String,
    val uiLocale: String?,
    val allowNonCurrentSession: Boolean
)

data class AiChatNewSessionRequest(
    val sessionId: String,
    val workspaceId: String?,
    val uiLocale: String?,
)

data class AiChatStopRunRequest(
    val sessionId: String,
    val workspaceId: String?,
    // TODO: Make runId required once the minimum supported first-party AI client
    // version is greater than 1.5.0. This optional path supports older releases.
    val runId: String?,
)

data class AiToolCallRequest(
    val toolCallId: String,
    val name: String,
    val input: String
)

data class AiChatRepairAttemptStatus(
    val message: String,
    val attempt: Int,
    val maxAttempts: Int,
    val toolName: String?
)

data class AiChatAcceptedConversationEnvelope(
    val accepted: Boolean,
    val sessionId: String,
    val conversationScopeId: String,
    val conversation: AiChatConversation,
    val composerSuggestions: List<AiChatComposerSuggestion>,
    val chatConfig: AiChatServerConfig,
    val activeRun: AiChatActiveRun?,
    val deduplicated: Boolean?,
    val acceptedRunId: String?,
    val customInstructions: String?
)

typealias AiChatStartRunResponse = AiChatAcceptedConversationEnvelope

data class AiChatTranscriptionResult(
    val text: String,
    val sessionId: String
)

data class StoredGuestAiSession(
    val guestToken: String,
    val userId: String,
    val workspaceId: String,
    val configurationMode: CloudServiceConfigurationMode,
    val apiBaseUrl: String,
    /**
     * True only while this guest exists solely to authenticate product analytics: minted by
     * `AnalyticsGuestSessionMinter`, never migrated onto a local workspace, never behind
     * `CloudAccountState.GUEST`.
     *
     * It is the single fact that separates such a guest from one that owns cloud data, and
     * `cloudState` cannot stand in for it: `finishGuestCloudLink` persists the session before
     * marking guest state, and the marking is skipped under `LINKED`/`LINKING_READY`, so a guest
     * that owns a real workspace can sit under a non-`GUEST` state.
     *
     * Only an analytics-only guest may be claimed through `/guest-auth/identity/link`; every other
     * guest converts through `/guest-auth/upgrade/complete`. The marker is therefore dropped the
     * moment a session reaches `finishGuestCloudLink`, and defaults to `false` so a session stored
     * before this field existed, or carried inside a pending guest upgrade, reads as a data-owning
     * guest.
     */
    val isAnalyticsOnly: Boolean = false
)

fun makeDefaultAiChatPersistedState(): AiChatPersistedState {
    return AiChatPersistedState(
        messages = emptyList(),
        composerSuggestions = emptyList(),
        chatSessionId = "",
        lastKnownChatConfig = null,
        pendingToolRunPostSync = false,
        requiresRemoteSessionProvisioning = false,
        isRemoteSessionProvisioningUnknown = false
    )
}

fun makeDefaultAiChatDraftState(): AiChatDraftState {
    return AiChatDraftState(
        draftMessage = "",
        pendingAttachments = emptyList()
    )
}

fun AiChatDraftState.isEmpty(): Boolean {
    return draftMessage.isBlank() && pendingAttachments.isEmpty() && importRequest == null
}

data class AiChatAttachmentReference(
    val id: String,
    val kind: String,
    val displayName: String,
    val mediaType: String
)

typealias AiChatBootstrapResponse = AiChatConversationEnvelope

data class AiChatStopRunResponse(
    val sessionId: String,
    val stopped: Boolean,
    val stillRunning: Boolean
)

data class AiChatOlderMessagesResponse(
    val messages: List<AiChatMessage>,
    val hasOlder: Boolean,
    val oldestCursor: String?
)

/** One row of `GET /chat/sessions`: a non-archived chat with at least one message. */
data class AiChatSessionHistorySummary(
    val sessionId: String,
    /** The custom title, else the first user message's text; null when neither exists. */
    val title: String?,
    val hasCustomTitle: Boolean,
    val preview: String?,
    val messageCount: Int,
    val createdAtMillis: Long,
    val lastActivityAtMillis: Long
)

data class AiChatSessionHistoryPage(
    val sessions: List<AiChatSessionHistorySummary>,
    /** Opaque server cursor for the next page; null on the last page. */
    val nextCursor: String?
)

data class AiChatArchivedSession(
    val sessionId: String,
    val archivedAtMillis: Long
)

enum class AiChatRunTerminalOutcome {
    COMPLETED,
    STOPPED,
    ERROR,
    RESET_REQUIRED
}

data class AiChatLiveEventMetadata(
    val sessionId: String,
    val conversationScopeId: String,
    val runId: String,
    val cursor: String?,
    val sequenceNumber: Int,
    val streamEpoch: String
)

sealed interface AiChatLiveEvent {
    data class AssistantDelta(
        val metadata: AiChatLiveEventMetadata,
        val text: String,
        val itemId: String
    ) : AiChatLiveEvent

    data class AssistantToolCall(
        val metadata: AiChatLiveEventMetadata,
        val toolCall: AiChatToolCall,
        val itemId: String,
        val outputIndex: Int,
        val providerStatus: String?
    ) : AiChatLiveEvent

    data class AssistantReasoningStarted(
        val metadata: AiChatLiveEventMetadata,
        val reasoningId: String,
        val itemId: String,
        val outputIndex: Int
    ) : AiChatLiveEvent

    data class AssistantReasoningSummary(
        val metadata: AiChatLiveEventMetadata,
        val reasoningSummary: AiChatReasoningSummary,
        val itemId: String,
        val outputIndex: Int
    ) : AiChatLiveEvent

    data class AssistantReasoningDone(
        val metadata: AiChatLiveEventMetadata,
        val reasoningId: String,
        val itemId: String,
        val outputIndex: Int
    ) : AiChatLiveEvent

    data class AssistantMessageDone(
        val metadata: AiChatLiveEventMetadata,
        val itemId: String,
        val content: List<AiChatContentPart>,
        val isError: Boolean,
        val errorCode: String?,
        val isStopped: Boolean,
        val completedAtMillis: Long?
    ) : AiChatLiveEvent

    data class ComposerSuggestionsUpdated(
        val metadata: AiChatLiveEventMetadata,
        val suggestions: List<AiChatComposerSuggestion>
    ) : AiChatLiveEvent

    data class RepairStatus(
        val metadata: AiChatLiveEventMetadata,
        val status: AiChatRepairAttemptStatus
    ) : AiChatLiveEvent

    data class RunTerminal(
        val metadata: AiChatLiveEventMetadata,
        val outcome: AiChatRunTerminalOutcome,
        val message: String?,
        val assistantItemId: String?,
        val isError: Boolean?,
        val isStopped: Boolean?,
        val runResult: AiChatRunResult? = null
    ) : AiChatLiveEvent
}

data class AiChatMinimalPersistedState(
    val lastSessionId: String,
    val draftText: String
)

/** The turn in the order the composer shows it: attachments first, then the trimmed text. */
fun buildAiChatRequestContent(
    draftMessage: String,
    pendingAttachments: List<AiChatAttachment>,
    uploadIdsByAttachmentId: Map<String, String>
): List<AiChatWireContentPart> {
    val attachmentContent = pendingAttachments.mapNotNull { attachment ->
        when (attachment) {
            is AiChatAttachment.Binary -> AiChatWireContentPart.Upload(
                uploadId = requireNotNull(uploadIdsByAttachmentId[attachment.id]) {
                    "AI chat attachment ${attachment.id} has no upload."
                },
                fileName = attachment.fileName,
                mediaType = attachment.mediaType
            )

            is AiChatAttachment.Card -> AiChatWireContentPart.Card(
                cardId = attachment.cardId,
                frontText = attachment.frontText,
                backText = attachment.backText,
                tags = attachment.tags
            )

            is AiChatAttachment.Unknown -> null
        }
    }
    val trimmedMessage = draftMessage.trim()
    if (trimmedMessage.isEmpty()) {
        return attachmentContent
    }

    return attachmentContent + AiChatWireContentPart.Text(text = trimmedMessage)
}

fun isSendableAiChatAttachment(attachment: AiChatAttachment): Boolean {
    return when (attachment) {
        is AiChatAttachment.Binary,
        is AiChatAttachment.Card -> true
        is AiChatAttachment.Unknown -> false
    }
}

fun makeAiChatAttachment(
    fileName: String,
    mediaType: String,
    localFilePath: String,
    sizeBytes: Long
): AiChatAttachment.Binary {
    return AiChatAttachment.Binary(
        id = UUID.randomUUID().toString().lowercase(),
        fileName = fileName,
        mediaType = mediaType,
        localFilePath = localFilePath,
        sizeBytes = sizeBytes
    )
}

fun makeAiChatCardAttachment(
    cardId: String,
    frontText: String,
    backText: String,
    tags: List<String>
): AiChatAttachment.Card {
    return AiChatAttachment.Card(
        id = UUID.randomUUID().toString().lowercase(),
        cardId = cardId,
        frontText = frontText,
        backText = backText,
        tags = tags
    )
}

fun formatAiChatCardAttachmentLabel(frontText: String): String {
    val trimmedFrontText = frontText.trim()
    if (trimmedFrontText.isEmpty()) {
        return "Card"
    }

    return "Card · " + trimmedFrontText.take(n = 72)
}

fun buildAiChatCardContextXml(
    cardId: String,
    frontText: String,
    backText: String,
    tags: List<String>
): String {
    val escapedTags = tags.joinToString(separator = "") { tag ->
        "<tag>${escapeAiChatCardXmlValue(value = tag)}</tag>"
    }

    // Keep this byte-for-byte aligned with apps/backend/src/chat/cardContext.ts::buildCardContextXml.
    return buildString {
        append("<attached_card>\n")
        append("<card_id>")
        append(escapeAiChatCardXmlValue(value = cardId))
        append("</card_id>\n")
        append("<front_text>\n")
        append(escapeAiChatCardXmlValue(value = frontText))
        append("\n</front_text>\n")
        append("<back_text>\n")
        append(escapeAiChatCardXmlValue(value = backText))
        append("\n</back_text>\n")
        append("<tags>")
        append(escapedTags)
        append("</tags>\n")
        append("</attached_card>")
    }
}

private fun escapeAiChatCardXmlValue(value: String): String {
    return value
        .replace(oldValue = "&", newValue = "&amp;")
        .replace(oldValue = "<", newValue = "&lt;")
        .replace(oldValue = ">", newValue = "&gt;")
        .replace(oldValue = "\"", newValue = "&quot;")
        .replace(oldValue = "'", newValue = "&apos;")
}

enum class AiChatAttachmentLimitViolation {
    FILE_TOO_LARGE,
    TOO_MANY_UPLOADS,
    IMAGES_TOO_LARGE
}

fun AiChatAttachment.Binary.exceedsChatUploadSizeLimit(): Boolean {
    val maximumBytes = if (isImage) aiChatMaximumImageAttachmentBytes else aiChatMaximumFileAttachmentBytes
    return sizeBytes > maximumBytes
}

/** The first upload limit a turn with [pendingAttachments] breaks, or null when it fits all of them. */
fun findAiChatAttachmentLimitViolation(
    pendingAttachments: List<AiChatAttachment>
): AiChatAttachmentLimitViolation? {
    val uploadedAttachments = pendingAttachments.filterIsInstance<AiChatAttachment.Binary>()
    if (uploadedAttachments.any { attachment -> attachment.exceedsChatUploadSizeLimit() }) {
        return AiChatAttachmentLimitViolation.FILE_TOO_LARGE
    }
    if (uploadedAttachments.size > aiChatMaximumUploadedAttachmentsPerMessage) {
        return AiChatAttachmentLimitViolation.TOO_MANY_UPLOADS
    }
    val imageBytes = uploadedAttachments.filter { attachment -> attachment.isImage }.sumOf { attachment ->
        attachment.sizeBytes
    }
    if (imageBytes > aiChatMaximumImageAttachmentBytesPerMessage) {
        return AiChatAttachmentLimitViolation.IMAGES_TOO_LARGE
    }

    return null
}

fun requireSupportedAiChatAttachmentExtension(fileExtension: String) {
    val normalizedExtension = fileExtension.trim().lowercase()
    require(aiChatSupportedFileExtensions.contains(normalizedExtension)) {
        "Unsupported file type: .$normalizedExtension"
    }
}

fun canonicalAiChatAttachmentMediaTypeForExtension(fileExtension: String): String {
    val normalizedExtension = fileExtension.trim().lowercase()
    return requireNotNull(aiChatCanonicalFileMediaTypesByExtension[normalizedExtension]) {
        "Unsupported file type: .$normalizedExtension"
    }
}

fun effectiveAiChatServerConfig(
    persistedConfig: AiChatServerConfig?
): AiChatServerConfig {
    return persistedConfig ?: defaultAiChatServerConfig
}
