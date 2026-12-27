package com.flashcardsopensourceapp.feature.ai.runtime

import androidx.compose.ui.text.TextRange
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiComposerPhase
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.makeAssistantStatusMessage
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.makeUserMessage
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment
import com.flashcardsopensourceapp.data.local.model.ai.AiChatContentPart
import com.flashcardsopensourceapp.data.local.model.ai.AiChatLiveEvent
import com.flashcardsopensourceapp.feature.ai.AiEntryPrefill
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class AiChatRuntimeActiveRunComposerGuardTest {
    @Test
    fun switchingAwayFromActiveRunKeepsItsDraftAndReattachesWithTheExactChatCursor() = runTest {
        val repository = FakeAiChatRepository()
        val liveEvents = MutableSharedFlow<AiChatLiveEvent>()
        repository.nextEnsureSessionId = "session-1"
        repository.bootstrapResponses += makeBootstrapResponse(
            sessionId = "session-1",
            activeRun = null
        )
        repository.startRunResponse = makeAcceptedStartRunResponse(
            sessionId = "session-1",
            activeRun = makeActiveRun(runId = "run-1", cursor = "0"),
            messages = listOf(
                makeUserMessage(
                    content = listOf(AiChatContentPart.Text(text = "First prompt")),
                    timestampMillis = 1L
                ),
                makeAssistantStatusMessage(timestampMillis = 2L)
            ),
            composerSuggestions = emptyList()
        )
        repository.liveFlows["run-1"] = liveEvents
        val runtime = makeRuntime(scope = this, repository = repository)
        val nextAttachment = AiChatAttachment.Binary(
            id = "attachment-1",
            fileName = "notes.txt",
            mediaType = "text/plain",
            localFilePath = "/missing/ai-chat-attachments/attachment-1",
            sizeBytes = 4L
        )

        runtime.onScreenVisible()
        runtime.updateAccessContext(makeAccessContext(workspaceId = defaultTestWorkspaceId))
        advanceUntilIdle()
        runtime.updateDraftMessage(draftMessage = "First prompt")
        runtime.sendMessage()
        advanceUntilIdle()

        assertEquals(AiComposerPhase.RUNNING, runtime.state.value.composerPhase)

        runtime.updateDraftMessage(draftMessage = "Next draft")
        runtime.addPendingAttachment(attachment = nextAttachment)
        runtime.sendMessage()
        advanceUntilIdle()
        assertEquals(1, repository.startRunCalls)

        runtime.clearConversation()
        advanceUntilIdle()
        assertTrue(runtime.state.value.draftMessage.isEmpty())
        assertTrue(runtime.state.value.pendingAttachments.isEmpty())
        assertFalse(runtime.state.value.isLiveAttached)
        val newSessionId = repository.createNewSessionRequests.last()
        assertEquals(newSessionId, runtime.state.value.persistedState.chatSessionId)
        runtime.updateDraftMessage(draftMessage = "New chat draft")

        repository.bootstrapResponses += makeBootstrapResponse(
            sessionId = "session-1",
            activeRun = makeActiveRun(runId = "run-1", cursor = "6")
        )
        assertTrue(runtime.selectHistorySession(workspaceId = defaultTestWorkspaceId, sessionId = "session-1", isKnownRemote = true))
        advanceUntilIdle()

        assertEquals("session-1", repository.loadBootstrapSessionIds.last())
        assertEquals("6", repository.attachedCursors.last())
        assertEquals("session-1", runtime.state.value.persistedState.chatSessionId)
        assertEquals("Next draft", runtime.state.value.draftMessage)
        assertEquals(listOf(nextAttachment), runtime.state.value.pendingAttachments)
        assertEquals("New chat draft", repository.draftStates[defaultTestWorkspaceId to newSessionId]?.draftMessage)
        assertEquals(newSessionId, repository.persistedStates[defaultTestWorkspaceId]?.chatSessionId)
        assertTrue(repository.stopRunIds.isEmpty())
        runtime.sendMessage()
        assertEquals(1, repository.startRunCalls)

        runtime.onScreenHidden()
        advanceUntilIdle()
    }

    @Test
    fun acceptedRunningRunAppliesEntryPrefillToNextDraftButBlocksSecondSend() = runTest {
        val repository = FakeAiChatRepository()
        val liveEvents = MutableSharedFlow<AiChatLiveEvent>()
        repository.nextEnsureSessionId = "session-1"
        repository.bootstrapResponses += makeBootstrapResponse(
            sessionId = "session-1",
            activeRun = null
        )
        repository.startRunResponse = makeAcceptedStartRunResponse(
            sessionId = "session-1",
            activeRun = makeActiveRun(runId = "run-1", cursor = "0"),
            messages = listOf(
                makeUserMessage(
                    content = listOf(AiChatContentPart.Text(text = "First prompt")),
                    timestampMillis = 1L
                ),
                makeAssistantStatusMessage(timestampMillis = 2L)
            ),
            composerSuggestions = emptyList()
        )
        repository.liveFlows["run-1"] = liveEvents
        val runtime = makeRuntime(scope = this, repository = repository)

        runtime.onScreenVisible()
        runtime.updateAccessContext(makeAccessContext(workspaceId = defaultTestWorkspaceId))
        advanceUntilIdle()
        runtime.updateDraftMessage(draftMessage = "First prompt")
        runtime.sendMessage()
        advanceUntilIdle()

        assertEquals(AiComposerPhase.RUNNING, runtime.state.value.composerPhase)

        val promptPrefix = "Aide-moi à créer une carte sur"
        val prefill = AiEntryPrefill.CreateCard(promptPrefix = "$promptPrefix  ")
        val didApplyPrefill = runtime.applyEntryPrefill(prefill = prefill)
        runtime.sendMessage()
        advanceUntilIdle()

        val firstPrefill = runtime.state.value
        val firstVersion = requireNotNull(firstPrefill.createCardPrefillVersion)
        val prompt = "$promptPrefix "
        assertTrue(didApplyPrefill)
        assertEquals(prompt, firstPrefill.draftMessage)
        assertEquals("run-1", firstPrefill.activeRun?.runId)
        assertEquals(AiComposerPhase.RUNNING, firstPrefill.composerPhase)
        assertEquals(1, repository.startRunCalls)

        runtime.acknowledgeComposerFocusRequest(version = firstVersion)
        assertNull(runtime.state.value.pendingComposerFocusRequestVersion)
        firstPrefill.composerSelection.save(sessionId = "session-1", text = prompt, range = TextRange(3))
        assertTrue(runtime.applyEntryPrefill(prefill = prefill))
        val secondPrefill = runtime.state.value
        val secondVersion = requireNotNull(secondPrefill.createCardPrefillVersion)
        assertTrue(secondVersion > firstVersion)
        assertEquals(
            TextRange(prompt.length),
            secondPrefill.composerSelection.forDraft(sessionId = "session-1", text = prompt)
        )

        runtime.acknowledgeComposerFocusRequest(version = firstVersion)
        runtime.updateDraftMessage(draftMessage = "Late edit", createCardPrefillVersion = firstVersion)
        assertEquals(secondVersion, runtime.state.value.pendingComposerFocusRequestVersion)
        assertEquals(prompt, runtime.state.value.draftMessage)

        runtime.updateDraftMessage(draftMessage = "${prompt}Saturn", createCardPrefillVersion = secondVersion)
        assertEquals("${prompt}Saturn", runtime.state.value.draftMessage)
        assertNull(runtime.state.value.pendingComposerFocusRequestVersion)

        runtime.onScreenHidden()
        advanceUntilIdle()
    }
}
