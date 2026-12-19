package com.flashcardsopensourceapp.feature.ai.runtime.coordinators.bootstrap

import com.flashcardsopensourceapp.data.local.cloud.wire.CloudContractMismatchException
import com.flashcardsopensourceapp.data.local.model.ai.AiChatDraftState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatPersistedState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiAccessContextRuntimeKey
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiChatRuntimeState
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.resolveAiChatSessionIdForWorkspace

internal class AiChatBootstrapSessionMismatchException(message: String) : IllegalStateException(message)

internal fun shouldPreserveConversationStateOnBootstrapFailure(
    error: Exception,
    forceReloadState: Boolean,
    preBootstrapState: AiChatRuntimeState,
    workspaceId: String,
    persistedState: AiChatPersistedState
): Boolean {
    if (isConversationPreservableBootstrapFailure(error = error).not()) {
        return false
    }
    if (forceReloadState) {
        return false
    }
    if (preBootstrapState.workspaceId != workspaceId) {
        return false
    }
    val preBootstrapSessionId = resolveAiChatSessionIdForWorkspace(
        workspaceId = workspaceId,
        sessionId = preBootstrapState.persistedState.chatSessionId
    )
    val targetSessionId = resolveAiChatSessionIdForWorkspace(
        workspaceId = workspaceId,
        sessionId = persistedState.chatSessionId
    )
    return preBootstrapSessionId != null && preBootstrapSessionId == targetSessionId
}

internal fun draftToPreserveOnBootstrapFailure(
    preBootstrapState: AiChatRuntimeState,
    accessKey: AiAccessContextRuntimeKey,
    failureSessionId: String
): AiChatDraftState? {
    val workspaceId = accessKey.workspaceId ?: return null
    if (preBootstrapState.workspaceId != workspaceId) return null
    val freshSession = preBootstrapState.persistedState.requiresRemoteSessionProvisioning &&
        preBootstrapState.persistedState.messages.isEmpty()
    val loadedGuest = accessKey.cloudState == CloudAccountState.GUEST &&
        !accessKey.linkedUserId.isNullOrBlank() && preBootstrapState.loadedAccessKey == accessKey
    if (!freshSession && !loadedGuest) return null
    val preBootstrapSessionId = resolveAiChatSessionIdForWorkspace(
        workspaceId = workspaceId,
        sessionId = preBootstrapState.persistedState.chatSessionId
    )
    val targetSessionId = resolveAiChatSessionIdForWorkspace(
        workspaceId = workspaceId,
        sessionId = failureSessionId
    )
    if (preBootstrapSessionId == null || preBootstrapSessionId != targetSessionId) {
        return null
    }
    if (preBootstrapState.draftMessage.isBlank() && preBootstrapState.pendingAttachments.isEmpty()) {
        return null
    }
    return AiChatDraftState(
        draftMessage = preBootstrapState.draftMessage,
        pendingAttachments = preBootstrapState.pendingAttachments,
        importRequest = preBootstrapState.importRequest
    )
}

private fun isConversationPreservableBootstrapFailure(error: Exception): Boolean {
    return error is AiChatBootstrapSessionMismatchException || error is CloudContractMismatchException
}
