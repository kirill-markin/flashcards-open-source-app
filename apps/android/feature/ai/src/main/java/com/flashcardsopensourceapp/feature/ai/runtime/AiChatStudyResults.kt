package com.flashcardsopensourceapp.feature.ai.runtime

import com.flashcardsopensourceapp.data.local.model.ai.AiChatRole
import com.flashcardsopensourceapp.data.local.model.ai.AiChatRunResult
import com.flashcardsopensourceapp.data.local.model.ai.AiChatStartRunResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiUsageStatus
import com.flashcardsopensourceapp.data.local.repository.CompletedWorkspaceSync
import com.flashcardsopensourceapp.data.local.review.RecentTagBadgeScope
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiComposerPhase
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.AiConversationBootstrapState
import com.flashcardsopensourceapp.feature.ai.runtime.conversation.setPendingToolRunPostSync
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update

class AiChatStudyResult internal constructor(
    val run: AiChatRunResult,
    val itemId: String,
    val scope: RecentTagBadgeScope
) {
    internal val receivedAtNanos = System.nanoTime()
}

// A snapshot can finish a send made during this visit, but history alone never starts one.
internal class AiChatStudyResults(private val context: AiChatRuntimeContext) {
    private data class LocalRun(
        val sessionId: String,
        val conversationScopeId: String,
        val runId: String,
        val scope: RecentTagBadgeScope
    )

    private val usage = MutableStateFlow<Pair<RecentTagBadgeScope, AiUsageStatus>?>(null)
    private var generation = 0L
    private var requestOwner: RecentTagBadgeScope? = null
    private var origin: LocalRun? = null
    private val ready = MutableStateFlow<AiChatStudyResult?>(null)
    val current = ready.asStateFlow()
    var pending: AiChatStudyResult? = null
        private set

    fun receivedUsage(owner: RecentTagBadgeScope?, status: AiUsageStatus) {
        if (owner != null && owner == context.recentTagBadges?.currentScope()) usage.value = owner to status
    }

    fun usageFor(result: AiChatStudyResult): Flow<AiUsageStatus?> =
        usage.map { it?.takeIf { (owner, _) -> owner == result.scope }?.second }

    fun ownerChanged(owner: RecentTagBadgeScope?) {
        val previous = origin?.scope ?: requestOwner
        if (previous != null && previous != owner) clear()
        if (usage.value?.first != owner) usage.value = null
    }

    fun clear() {
        generation++
        requestOwner = null
        origin = null
        pending = null
        ready.value = null
    }

    fun beginRequest(): Long? {
        clear()
        if (!context.isScreenVisible) return null
        requestOwner = context.recentTagBadges?.currentScope()?.takeUnless { it.userId.isNullOrBlank() }
        return generation
    }

    fun accepted(request: Long?, sessionId: String, scope: RecentTagBadgeScope?, response: AiChatStartRunResponse) {
        val runId = response.acceptedRunId
        if (request != generation || (requestOwner != null && requestOwner != scope) ||
            !response.accepted || response.deduplicated == true ||
            runId.isNullOrBlank() || scope == null || scope.userId.isNullOrBlank() ||
            scope.installationId.isBlank() || scope.apiBaseUrl.isBlank() || scope.workspaceId.isBlank() ||
            response.sessionId != sessionId || !context.isScreenVisible || scope != context.recentTagBadges?.currentScope()
        ) return
        origin = LocalRun(sessionId, response.conversationScopeId, runId, scope)
        appliedSnapshot()
    }

    fun appliedSnapshot() {
        val run = origin ?: return
        val state = context.state.value
        val active = state.activeRun
        if (!matches(run) || (active != null && active.runId != run.runId)) {
            clear()
        } else if (active == null) {
            val last = state.persistedState.messages.lastOrNull()
            completed(last?.runResult, last?.itemId, state.conversationScopeId)
        }
    }

    fun completed(result: AiChatRunResult?, itemId: String?, conversationScopeId: String?) {
        val run = origin ?: return
        if (result == null || result.runId != run.runId || result.workspaceId != run.scope.workspaceId ||
            result.createdCardCount < 5 || itemId.isNullOrBlank() || conversationScopeId != run.conversationScopeId ||
            !matchesLastAnswer(run, itemId)
        ) {
            clear()
            return
        }
        val existing = pending ?: ready.value
        if (existing != null && (existing.run != result || existing.itemId != itemId)) {
            clear()
            return
        }
        if (ready.value != null) return
        if (pending == null) pending = AiChatStudyResult(result, itemId, run.scope)
        context.runtimeStateMutable.update { state ->
            state.copy(persistedState = setPendingToolRunPostSync(state.persistedState, true))
        }
    }

    // A pull already in progress when this turn finished may have read an older card cursor.
    suspend fun synced(sync: CompletedWorkspaceSync) {
        val result = pending ?: return
        val run = origin ?: return
        if (sync.startedAtNanos - result.receivedAtNanos < 0L ||
            sync.workspaceId != run.scope.workspaceId || sync.userId != run.scope.userId ||
            sync.apiBaseUrl != run.scope.apiBaseUrl || sync.installationId != run.scope.installationId
        ) return
        if (context.state.value.conversationBootstrapState == AiConversationBootstrapState.LOADING) return
        if (!matchesLastAnswer(run, result.itemId)) {
            clear()
            return
        }
        context.finishStudySync(result)
        if (pending !== result || !matchesLastAnswer(run, result.itemId)) return
        pending = null
        ready.value = result
    }

    fun isCurrent(result: AiChatStudyResult): Boolean =
        ready.value === result && origin?.let { matchesLastAnswer(it, result.itemId) } == true

    private fun matches(run: LocalRun): Boolean {
        val state = context.state.value
        return context.isScreenVisible && run.scope == context.recentTagBadges?.currentScope() &&
            state.workspaceId == run.scope.workspaceId && state.persistedState.chatSessionId == run.sessionId &&
            state.conversationScopeId == run.conversationScopeId &&
            state.conversationBootstrapState == AiConversationBootstrapState.READY
    }

    private fun matchesLastAnswer(run: LocalRun, itemId: String): Boolean {
        val state = context.state.value
        val last = state.persistedState.messages.lastOrNull() ?: return false
        return matches(run) && state.activeRun == null && state.composerPhase == AiComposerPhase.IDLE &&
            last.role == AiChatRole.ASSISTANT && last.itemId == itemId && !last.isError && !last.isStopped
    }
}
