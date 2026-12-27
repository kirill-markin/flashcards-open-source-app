package com.flashcardsopensourceapp.feature.ai.runtime.conversation

import com.flashcardsopensourceapp.data.local.model.ai.AiChatImportRequest
import com.flashcardsopensourceapp.data.local.model.ai.AiChatDraftState
import com.flashcardsopensourceapp.data.local.model.ai.makeDefaultAiChatDraftState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment
import com.flashcardsopensourceapp.data.local.model.ai.AiChatActiveRun
import com.flashcardsopensourceapp.data.local.model.ai.AiChatConversation
import com.flashcardsopensourceapp.data.local.model.ai.AiChatDictationState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatComposerSuggestion
import com.flashcardsopensourceapp.data.local.model.ai.AiChatPersistedState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatRepairAttemptStatus
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.ai.makeDefaultAiChatPersistedState
import com.flashcardsopensourceapp.feature.ai.AiBootstrapErrorPresentation
import com.flashcardsopensourceapp.feature.ai.AiComposerSelection
import com.flashcardsopensourceapp.feature.ai.emptyAiBootstrapErrorPresentation
import com.flashcardsopensourceapp.feature.ai.runtime.errors.AiAlertState
import java.util.UUID

internal enum class AiComposerPhase {
    IDLE,
    PREPARING_SEND,
    STARTING_RUN,
    RUNNING,
    STOPPING
}

internal enum class AiConversationBootstrapState {
    READY,
    LOADING,
    RESETTING,
    FAILED,
    UNAVAILABLE
}

internal data class AiAccessContextRuntimeKey(
    val workspaceId: String?,
    val cloudState: CloudAccountState,
    val linkedUserId: String?
) {
    fun matchesCurrentAccess(current: AiAccessContextRuntimeKey): Boolean {
        return this == current ||
            (workspaceId != null && cloudState == CloudAccountState.GUEST && linkedUserId == null &&
                this == current.copy(linkedUserId = null))
    }
}

internal data class AiAccessContext(
    val workspaceId: String?,
    val cloudState: CloudAccountState,
    val linkedUserId: String?,
    val activeWorkspaceId: String?
)

internal fun AiAccessContext.runtimeKey(): AiAccessContextRuntimeKey {
    return AiAccessContextRuntimeKey(
        workspaceId = workspaceId,
        cloudState = cloudState,
        linkedUserId = linkedUserId
    )
}

internal fun AiChatRuntimeState.attachmentDraftKey(): String? {
    val access = loadedAccessKey ?: return null
    val sessionId = persistedState.chatSessionId.trim()
    if (workspaceId == null || workspaceId != access.workspaceId || sessionId.isEmpty()) return null
    return "${access.cloudState}:${access.linkedUserId}:$workspaceId:$sessionId"
}

internal fun AiChatRuntimeState.isPausedForGuestSignIn(): Boolean {
    return (conversationBootstrapState == AiConversationBootstrapState.FAILED &&
        conversationBootstrapErrorPresentation.requiresAccountStatus) ||
        guestAccessPreparationError?.requiresAccountStatus == true
}

internal fun shouldBootstrapConversation(
    accessContext: AiAccessContext?,
    hasConsent: Boolean
): Boolean {
    val resolvedAccessContext = accessContext ?: return false
    if (resolvedAccessContext.workspaceId == null || hasConsent.not()) {
        return false
    }

    return resolvedAccessContext.cloudState == CloudAccountState.GUEST ||
        resolvedAccessContext.cloudState == CloudAccountState.LINKED
}

internal fun shouldPrepareGuestAccess(
    accessContext: AiAccessContext?,
    hasConsent: Boolean
): Boolean {
    val resolvedAccessContext = accessContext ?: return false
    return resolvedAccessContext.workspaceId != null &&
        hasConsent &&
        resolvedAccessContext.cloudState == CloudAccountState.DISCONNECTED
}

internal data class AiDraftState(
    val workspaceId: String?,
    val loadedAccessKey: AiAccessContextRuntimeKey?,
    val persistedState: AiChatPersistedState,
    val isHistorySelection: Boolean,
    val isRecoveringDraft: Boolean,
    val conversationScopeId: String?,
    val hasOlder: Boolean,
    val oldestCursor: String?,
    val isLoadingOlderMessages: Boolean,
    val unlistedRunSessionIds: Set<String>,
    val unavailableSessionIds: Set<String>,
    val activeRun: AiChatActiveRun?,
    val runHadToolCalls: Boolean,
    val isLiveAttached: Boolean,
    val draftMessage: String,
    val composerSelection: AiComposerSelection,
    val pendingAttachments: List<AiChatAttachment>,
    val importRequest: AiChatImportRequest?,
    /** A picked attachment is being copied into the app cache or waits for the draft; the send waits for it. */
    val isImportingAttachment: Boolean,
    /** Retained after focus so edits from the replaced field can still be rejected. */
    val createCardPrefillVersion: Long?,
    val pendingComposerFocusRequestVersion: Long?,
    val serverComposerSuggestions: List<AiChatComposerSuggestion>,
    val composerPhase: AiComposerPhase,
    val dictationState: AiChatDictationState,
    val conversationBootstrapState: AiConversationBootstrapState,
    val conversationBootstrapErrorPresentation: AiBootstrapErrorPresentation,
    val guestAccessPreparationError: AiBootstrapErrorPresentation?,
    val repairStatus: AiChatRepairAttemptStatus?,
    // A resume bootstrap resets conversation alerts while a picker result can still be arriving.
    val attachmentImportAlert: AiAlertState?,
    val activeAlert: AiAlertState?,
    val errorMessage: String
)

internal typealias AiChatRuntimeState = AiDraftState

/**
 * Text editing intentionally stays available during dictation so the IME and cursor remain active.
 */
internal fun canEditAiDraftText(state: AiChatRuntimeState): Boolean {
    if (state.isRecoveringDraft || state.conversationBootstrapState != AiConversationBootstrapState.READY) {
        return false
    }
    if (
        state.dictationState != AiChatDictationState.IDLE &&
        state.composerPhase == AiComposerPhase.STOPPING
    ) {
        return true
    }
    return canPrepareAiDraftInComposerPhase(composerPhase = state.composerPhase)
}

internal fun canEditAiDraft(state: AiChatRuntimeState): Boolean {
    if (canEditAiDraftText(state = state).not()) {
        return false
    }
    if (state.dictationState != AiChatDictationState.IDLE) {
        return false
    }
    return true
}

internal fun canLeaveAiChat(state: AiChatRuntimeState): Boolean {
    return !state.isRecoveringDraft && state.dictationState == AiChatDictationState.IDLE &&
        state.isImportingAttachment.not() &&
        when (state.composerPhase) {
            AiComposerPhase.IDLE -> state.activeRun == null
            AiComposerPhase.RUNNING -> state.activeRun != null
            else -> false
        }
}

internal fun canOpenFreshAiCatalogDeckDraft(state: AiChatRuntimeState): Boolean {
    return state.workspaceId != null &&
        state.conversationBootstrapState == AiConversationBootstrapState.READY &&
        canReplaceAiDraft(state = state)
}

internal fun canReplaceAiDraft(state: AiChatRuntimeState): Boolean {
    return !state.isRecoveringDraft && state.composerPhase == AiComposerPhase.IDLE &&
        state.activeRun == null &&
        state.persistedState.pendingToolRunPostSync.not() &&
        state.dictationState == AiChatDictationState.IDLE &&
        state.isImportingAttachment.not() &&
        state.importRequest == null &&
        state.draftMessage.isEmpty() &&
        state.pendingAttachments.isEmpty()
}

internal fun canManageAiDraftAttachments(state: AiChatRuntimeState): Boolean {
    return canEditAiDraft(state = state)
}

internal fun canApplyAiComposerSuggestion(state: AiChatRuntimeState): Boolean {
    val isConversationReady: Boolean =
        state.conversationBootstrapState == AiConversationBootstrapState.READY
    val isWarmConversationLoading: Boolean = (
        state.conversationBootstrapState == AiConversationBootstrapState.LOADING ||
            state.conversationBootstrapState == AiConversationBootstrapState.RESETTING
        ) && state.serverComposerSuggestions.isNotEmpty()
    if (state.isRecoveringDraft || (isConversationReady.not() && isWarmConversationLoading.not())) {
        return false
    }
    if (state.composerPhase != AiComposerPhase.IDLE) {
        return false
    }
    if (state.activeRun != null) {
        return false
    }
    if (state.dictationState != AiChatDictationState.IDLE) {
        return false
    }
    if (state.pendingAttachments.isNotEmpty()) {
        return false
    }
    return state.draftMessage.trim().isEmpty()
}

internal fun canPrepareAiDraftInComposerPhase(composerPhase: AiComposerPhase): Boolean {
    return composerPhase == AiComposerPhase.IDLE || composerPhase == AiComposerPhase.RUNNING
}

internal fun makeDefaultAiDraftState(): AiDraftState {
    return AiDraftState(
        workspaceId = null,
        loadedAccessKey = null,
        persistedState = makeDefaultAiChatPersistedState(),
        isHistorySelection = false,
        isRecoveringDraft = false,
        conversationScopeId = null,
        hasOlder = false,
        oldestCursor = null,
        isLoadingOlderMessages = false,
        unlistedRunSessionIds = emptySet(),
        unavailableSessionIds = emptySet(),
        activeRun = null,
        runHadToolCalls = false,
        isLiveAttached = false,
        draftMessage = "",
        pendingAttachments = emptyList(),
        importRequest = null,
        isImportingAttachment = false,
        createCardPrefillVersion = null,
        pendingComposerFocusRequestVersion = null,
        serverComposerSuggestions = emptyList(),
        composerSelection = AiComposerSelection(),
        composerPhase = AiComposerPhase.IDLE,
        dictationState = AiChatDictationState.IDLE,
        conversationBootstrapState = AiConversationBootstrapState.LOADING,
        conversationBootstrapErrorPresentation = emptyAiBootstrapErrorPresentation(),
        guestAccessPreparationError = null,
        repairStatus = null,
        attachmentImportAlert = null,
        activeAlert = null,
        errorMessage = ""
    )
}

internal fun makeAiDraftState(
    workspaceId: String?,
    persistedState: AiChatPersistedState
): AiDraftState {
    val normalizedPersistedState = normalizeAiChatPersistedStateForWorkspace(
        workspaceId = workspaceId,
        persistedState = persistedState
    )
    return AiDraftState(
        workspaceId = workspaceId,
        loadedAccessKey = null,
        persistedState = normalizedPersistedState,
        isHistorySelection = false,
        isRecoveringDraft = false,
        conversationScopeId = null,
        hasOlder = false,
        oldestCursor = null,
        isLoadingOlderMessages = false,
        unlistedRunSessionIds = emptySet(),
        unavailableSessionIds = emptySet(),
        activeRun = null,
        runHadToolCalls = normalizedPersistedState.pendingToolRunPostSync,
        isLiveAttached = false,
        draftMessage = "",
        pendingAttachments = emptyList(),
        importRequest = null,
        isImportingAttachment = false,
        createCardPrefillVersion = null,
        pendingComposerFocusRequestVersion = null,
        serverComposerSuggestions = normalizedPersistedState.composerSuggestions,
        composerSelection = AiComposerSelection(),
        composerPhase = AiComposerPhase.IDLE,
        dictationState = AiChatDictationState.IDLE,
        conversationBootstrapState = AiConversationBootstrapState.READY,
        conversationBootstrapErrorPresentation = emptyAiBootstrapErrorPresentation(),
        guestAccessPreparationError = null,
        repairStatus = null,
        attachmentImportAlert = null,
        activeAlert = null,
        errorMessage = ""
    )
}

internal fun resolveAiChatSessionIdForWorkspace(
    workspaceId: String?,
    sessionId: String?
): String? {
    @Suppress("UNUSED_VARIABLE")
    val ignoredWorkspaceId = workspaceId
    return sessionId?.trim()?.takeIf { value -> value.isNotEmpty() }
}

internal fun normalizeAiChatPersistedStateForWorkspace(
    workspaceId: String?,
    persistedState: AiChatPersistedState
): AiChatPersistedState {
    val normalizedSessionId = resolveAiChatSessionIdForWorkspace(
        workspaceId = workspaceId,
        sessionId = persistedState.chatSessionId
    )
    if (normalizedSessionId == persistedState.chatSessionId) {
        return persistedState
    }

    return normalizedSessionId?.let { sessionId ->
        persistedState.copy(chatSessionId = sessionId)
    } ?: persistedState.copy(requiresRemoteSessionProvisioning = false)
}

internal fun makeAiChatSessionId(): String {
    return UUID.randomUUID().toString().lowercase()
}

internal fun AiChatDraftState.forSession(workspaceId: String?, sessionId: String?): AiChatDraftState {
    val request = importRequest ?: return this
    return if (request.target.workspaceId == workspaceId && request.sessionId == sessionId) {
        this
    } else {
        makeDefaultAiChatDraftState()
    }
}

internal fun AiChatRuntimeState.withRecentMessages(
    sessionId: String,
    conversation: AiChatConversation
): AiChatRuntimeState {
    val existing = persistedState.messages
    val isSameSession = sessionId == persistedState.chatSessionId
    val firstCursor = conversation.messages.firstOrNull()?.cursor
    val overlapIndex = if (isSameSession && firstCursor != null) {
        existing.indexOfFirst { message -> message.cursor == firstCursor }
    } else {
        -1
    }
    val prefix = if (overlapIndex > 0) existing.take(overlapIndex) else emptyList()
    return copy(
        persistedState = persistedState.copy(messages = prefix + conversation.messages),
        hasOlder = if (prefix.isEmpty()) conversation.hasOlder else hasOlder,
        oldestCursor = if (prefix.isEmpty()) conversation.oldestCursor else oldestCursor,
        isLoadingOlderMessages = isSameSession && isLoadingOlderMessages
    )
}
