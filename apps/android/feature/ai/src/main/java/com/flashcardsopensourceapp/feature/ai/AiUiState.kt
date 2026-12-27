package com.flashcardsopensourceapp.feature.ai

import androidx.compose.ui.text.TextRange
import com.flashcardsopensourceapp.data.local.model.ai.AiChatMessage
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment
import com.flashcardsopensourceapp.data.local.model.ai.AiChatComposerSuggestion
import com.flashcardsopensourceapp.data.local.model.ai.AiChatDictationState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatRepairAttemptStatus
import com.flashcardsopensourceapp.data.local.model.ai.AiChatServerConfig
import com.flashcardsopensourceapp.feature.ai.runtime.errors.AiAlertState

data class AiBootstrapErrorPresentation(
    val message: String,
    val technicalDetails: String?,
    val requiresAccountStatus: Boolean
)

fun emptyAiBootstrapErrorPresentation(): AiBootstrapErrorPresentation {
    return AiBootstrapErrorPresentation(
        message = "",
        technicalDetails = null,
        requiresAccountStatus = false
    )
}

class AiComposerSelection {
    private var sessionId: String? = null
    private var text: String = ""
    private var range: TextRange? = null

    internal fun save(sessionId: String?, text: String, range: TextRange) {
        this.sessionId = sessionId
        this.text = text
        this.range = range
    }

    internal fun forDraft(sessionId: String?, text: String): TextRange? =
        range?.takeIf { this.sessionId == sessionId && this.text == text }
}

data class AiUiState(
    val currentWorkspaceName: String,
    val conversationScrollStateKey: String,
    val messages: List<AiChatMessage>,
    val canLoadOlderMessages: Boolean,
    val isLoadingOlderMessages: Boolean,
    val isSelectedChatUnavailable: Boolean,
    val unlistedRunSessionIds: Set<String>,
    val unavailableSessionIds: Set<String>,
    val pendingAttachments: List<AiChatAttachment>,
    val isImportingAttachment: Boolean,
    val attachmentDraftKey: String?,
    val draftMessage: String,
    val composerSelection: AiComposerSelection,
    val createCardPrefillVersion: Long?,
    val pendingComposerFocusRequestVersion: Long?,
    val composerSuggestions: List<AiChatComposerSuggestion>,
    val chatConfig: AiChatServerConfig,
    val isConsentRequired: Boolean,
    val isLinked: Boolean,
    val isConversationReady: Boolean,
    val isConversationLoading: Boolean,
    val isCardHandoffReady: Boolean,
    val canOpenCatalogDeckDraft: Boolean,
    val conversationErrorPresentation: AiBootstrapErrorPresentation,
    val needsGuestAccessPreparation: Boolean,
    val guestAccessPreparationError: AiBootstrapErrorPresentation?,
    val canRetryConversationLoad: Boolean,
    val showOpenAccountStatusForConversationError: Boolean,
    val isComposerBusy: Boolean,
    val isStreaming: Boolean,
    val canStopStreaming: Boolean,
    val canEditDraftText: Boolean,
    val canEditDraft: Boolean,
    val canManageDraftAttachments: Boolean,
    val canAddDraftAttachment: Boolean,
    val canToggleDictation: Boolean,
    val dictationState: AiChatDictationState,
    val canSend: Boolean,
    val canStartNewChat: Boolean,
    val canOpenChatHistory: Boolean,
    /** The live chat's session, which the history marks as current; null until one is provisioned. */
    val chatSessionId: String?,
    val workspaceId: String?,
    /** The workspace's saved custom chat instructions; null while unset or not loaded yet. */
    val customInstructions: String?,
    val repairStatus: AiChatRepairAttemptStatus?,
    /** AI messages left this month, set only once few enough remain to warn about. */
    val remainingAiMessagesNotice: Int?,
    val activeAlert: AiAlertState?,
    val errorMessage: String
)
