package com.flashcardsopensourceapp.feature.ai.runtime

import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiComposerPhase
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.makeAssistantStatusMessage
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.makeUserMessage
import com.flashcardsopensourceapp.feature.ai.runtime.errors.AiAlertState
import com.flashcardsopensourceapp.data.local.ai.remote.AiChatRemoteException
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment
import com.flashcardsopensourceapp.data.local.model.ai.AiChatBootstrapResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiChatContentPart
import com.flashcardsopensourceapp.data.local.model.ai.AiChatConversation
import com.flashcardsopensourceapp.data.local.model.ai.AiChatMessage
import com.flashcardsopensourceapp.data.local.model.ai.AiChatRole
import com.flashcardsopensourceapp.data.local.model.ai.defaultAiChatServerConfig
import com.flashcardsopensourceapp.data.local.model.ai.makeDefaultAiChatPersistedState
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class AiChatRuntimeGuestQuotaPromptTest {
    @Test
    fun standaloneGuestDailyRefusalRestoresDraftAndRefreshesUsageWithoutUpgradePrompt() = runTest {
        val repository = FakeAiChatRepository()
        repository.persistedStates[defaultTestWorkspaceId] = makeDefaultAiChatPersistedState().copy(
            chatSessionId = "session-1"
        )
        repository.bootstrapResponses += makeBootstrapResponse(
            sessionId = "session-1",
            activeRun = null
        )
        repository.startRunError = AiChatRemoteException(
            message = "Synthetic server response.",
            statusCode = 429,
            code = "AI_STANDALONE_GUEST_CHAT_DAILY_LIMIT_REACHED",
            stage = null,
            requestId = "request-1",
            responseBody = null,
            androidObservationAlreadyCaptured = false
        )
        val runtime = makeRuntime(scope = this, repository = repository)
        runtime.updateAccessContext(makeAccessContext(workspaceId = defaultTestWorkspaceId))
        advanceUntilIdle()

        assertEquals(null, runtime.aiUsageState.value?.remainingMessages)
        repository.aiUsageStatus = repository.aiUsageStatus.copy(remainingMessages = 2)
        runtime.updateDraftMessage(draftMessage = "keep this")
        runtime.sendMessage()
        advanceUntilIdle()

        assertEquals("keep this", runtime.state.value.draftMessage)
        assertEquals("keep this", repository.draftStates[defaultTestWorkspaceId to "session-1"]?.draftMessage)
        assertTrue(runtime.state.value.persistedState.messages.isEmpty())
        assertEquals(AiComposerPhase.IDLE, runtime.state.value.composerPhase)
        val alert = runtime.state.value.activeAlert as AiAlertState.GeneralError
        assertTrue(alert.message.contains("Try again after midnight UTC."))
        assertEquals(2L, runtime.aiUsageState.value?.remainingMessages)
    }

    @Test
    fun guestQuotaSendFailureRestoresDraftAndAttachmentsForTheLimitSheet() = runTest {
        val repository = FakeAiChatRepository()
        repository.aiUsageStatus = repository.aiUsageStatus.copy(
            monthEndsAtMillis = System.currentTimeMillis() + 60_000L,
            remainingMessages = 0L
        )
        repository.persistedStates[defaultTestWorkspaceId] = makeDefaultAiChatPersistedState().copy(
            chatSessionId = "session-1"
        )
        repository.bootstrapResponses += makeBootstrapResponse(
            sessionId = "session-1",
            activeRun = null
        )
        repository.startRunError = AiChatRemoteException(
            message = "Guest quota reached.",
            statusCode = 429,
            code = "GUEST_AI_LIMIT_REACHED",
            stage = null,
            requestId = "request-1",
            responseBody = null,
            androidObservationAlreadyCaptured = false
        )
        val runtime = makeRuntime(scope = this, repository = repository)
        val attachment = AiChatAttachment.Binary(
            id = "attachment-1",
            fileName = "notes.txt",
            mediaType = "text/plain",
            localFilePath = "/missing/ai-chat-attachments/attachment-1",
            sizeBytes = 4L
        )

        runtime.updateAccessContext(makeAccessContext(workspaceId = defaultTestWorkspaceId))
        advanceUntilIdle()

        runtime.updateDraftMessage(draftMessage = "keep this")
        runtime.addPendingAttachment(attachment = attachment)
        runtime.sendMessage()

        assertEquals("keep this", runtime.state.value.draftMessage)
        assertEquals(listOf(attachment), runtime.state.value.pendingAttachments)
        assertEquals(AiComposerPhase.PREPARING_SEND, runtime.state.value.composerPhase)

        advanceUntilIdle()

        assertEquals("keep this", runtime.state.value.draftMessage)
        assertEquals(listOf(attachment), runtime.state.value.pendingAttachments)
        assertTrue(runtime.state.value.persistedState.messages.isEmpty())
        val refusal = runtime.state.value.activeAlert as AiAlertState.AiLimitReached
        assertEquals("GUEST_AI_LIMIT_REACHED", refusal.code)
        assertEquals(AiComposerPhase.IDLE, runtime.state.value.composerPhase)
        assertEquals(
            "keep this",
            repository.draftStates[defaultTestWorkspaceId to "session-1"]?.draftMessage
        )
        assertEquals(
            listOf(attachment),
            repository.draftStates[defaultTestWorkspaceId to "session-1"]?.pendingAttachments
        )
    }

    @Test
    fun guestQuotaSendFailureKeepsTheOriginalConversation() = runTest {
        val repository = FakeAiChatRepository()
        val nowMillis = System.currentTimeMillis()
        val restoredMessages = listOf(
            makeUserMessage(
                content = listOf(AiChatContentPart.Text(text = "Original question")),
                timestampMillis = nowMillis - 1_000L
            ),
            makeAssistantTextMessage(
                text = "Original answer",
                timestampMillis = nowMillis
            )
        )
        repository.persistedStates[defaultTestWorkspaceId] = makeDefaultAiChatPersistedState().copy(
            chatSessionId = "session-1",
            messages = restoredMessages
        )
        repository.bootstrapResponses += makeBootstrapResponseWithMessages(
            sessionId = "session-1",
            messages = restoredMessages
        )
        repository.startRunError = AiChatRemoteException(
            message = "Guest quota reached.",
            statusCode = 429,
            code = "GUEST_AI_LIMIT_REACHED",
            stage = null,
            requestId = "request-1",
            responseBody = null,
            androidObservationAlreadyCaptured = false
        )
        val runtime = makeRuntime(scope = this, repository = repository)

        runtime.updateAccessContext(makeAccessContext(workspaceId = defaultTestWorkspaceId))
        advanceUntilIdle()

        runtime.updateDraftMessage(draftMessage = "keep this")
        runtime.sendMessage()
        advanceUntilIdle()

        assertEquals(restoredMessages, runtime.state.value.persistedState.messages)
        assertTrue(runtime.state.value.activeAlert is AiAlertState.AiLimitReached)
    }

    @Test
    fun guestQuotaSendFailureLeavesThePreviousAssistantPlaceholderUntouched() = runTest {
        val repository = FakeAiChatRepository()
        val nowMillis = System.currentTimeMillis()
        val restoredMessages = listOf(
            makeUserMessage(
                content = listOf(AiChatContentPart.Text(text = "Original question")),
                timestampMillis = nowMillis - 1_000L
            ),
            makeAssistantStatusMessage(timestampMillis = nowMillis)
        )
        repository.persistedStates[defaultTestWorkspaceId] = makeDefaultAiChatPersistedState().copy(
            chatSessionId = "session-1",
            messages = restoredMessages
        )
        repository.bootstrapResponses += makeBootstrapResponseWithMessages(
            sessionId = "session-1",
            messages = restoredMessages
        )
        repository.startRunError = AiChatRemoteException(
            message = "Guest quota reached.",
            statusCode = 429,
            code = "GUEST_AI_LIMIT_REACHED",
            stage = null,
            requestId = "request-1",
            responseBody = null,
            androidObservationAlreadyCaptured = false
        )
        val runtime = makeRuntime(scope = this, repository = repository)

        runtime.updateAccessContext(makeAccessContext(workspaceId = defaultTestWorkspaceId))
        advanceUntilIdle()

        runtime.updateDraftMessage(draftMessage = "keep this")
        runtime.sendMessage()
        advanceUntilIdle()

        assertEquals(restoredMessages, runtime.state.value.persistedState.messages)
        assertTrue(runtime.state.value.activeAlert is AiAlertState.AiLimitReached)
    }

    private fun makeBootstrapResponseWithMessages(
        sessionId: String,
        messages: List<AiChatMessage>
    ): AiChatBootstrapResponse {
        return AiChatBootstrapResponse(
            sessionId = sessionId,
            conversationScopeId = sessionId,
            conversation = AiChatConversation(
                messages = messages,
                updatedAtMillis = 100L,
                mainContentInvalidationVersion = 0L,
                hasOlder = false,
                oldestCursor = null
            ),
            composerSuggestions = emptyList(),
            chatConfig = defaultAiChatServerConfig,
            activeRun = null,
            customInstructions = null
        )
    }

    private fun makeAssistantTextMessage(
        text: String,
        timestampMillis: Long
    ): AiChatMessage {
        return AiChatMessage(
            messageId = "assistant-$timestampMillis",
            role = AiChatRole.ASSISTANT,
            content = listOf(AiChatContentPart.Text(text = text)),
            timestampMillis = timestampMillis,
            isError = false,
            errorCode = null,
            isStopped = false,
            cursor = null,
            itemId = null,
            completedAtMillis = null
        )
    }
}
