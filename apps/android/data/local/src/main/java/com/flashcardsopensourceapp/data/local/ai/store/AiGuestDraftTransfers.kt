package com.flashcardsopensourceapp.data.local.ai.store

import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestUpgradeState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatDraftState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatPersistedState
import com.flashcardsopensourceapp.data.local.model.ai.AiImportTarget
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudOperationCoordinator
import java.util.UUID
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable

@Serializable
data class AiGuestDraftTransfer(
    val source: AiImportTarget,
    val sourceSessionId: String,
    val draftDigest: String,
    val selection: Pair<Int, Int>?,
    val freshSessionId: String,
    val target: AiImportTarget?
)

class AiGuestDraftTransfers(
    private val history: AiChatHistoryStore,
    private val chatPreferences: AiChatPreferencesStore,
    private val cloud: CloudPreferencesStore,
    private val operations: CloudOperationCoordinator
) {
    val pending: Flow<AiGuestDraftTransfer?> = combine(
        history.observeGuestDraftTransfer(),
        cloud.observeCloudSettings(),
        cloud.observeServerConfiguration(),
        chatPreferences.observeConsent()
    ) { transfer, settings, server, consent ->
        transfer?.takeIf { consent && it.target?.matches(settings, server) == true }
    }.distinctUntilChanged()

    suspend fun prepare(
        source: AiImportTarget,
        sessionId: String,
        draft: AiChatDraftState,
        selection: Pair<Int, Int>?,
        accept: (String) -> Boolean
    ) = operations.runExclusive {
        val settings = cloud.requirePersistedCloudSettings()
        check(chatPreferences.hasConsent() && source.cloudState == CloudAccountState.GUEST &&
            source.matches(settings, cloud.currentServerConfiguration())
        ) { "Guest chat identity or consent changed before sign-in." }
        val attemptId = UUID.randomUUID().toString()
        var accepted = false
        try {
            history.prepareGuestDraftTransfer(settings, source, sessionId, draft, selection, attemptId)
            currentCoroutineContext().ensureActive()
            accepted = isCurrent(source) && accept(attemptId)
        } finally {
            if (!accepted) {
                withContext(NonCancellable) { history.abandonGuestDraftTransfer(attemptId) }
            }
        }
    }

    suspend fun abandon(attemptId: String) = operations.runExclusive {
        if (cloud.currentCloudSettings().cloudState == CloudAccountState.GUEST && !cloud.hasPendingGuestUpgrade()) {
            history.abandonGuestDraftTransfer(attemptId)
        }
    }

    fun isCurrent(target: AiImportTarget): Boolean =
        chatPreferences.hasConsent() && target.matches(cloud.currentCloudSettings(), cloud.currentServerConfiguration())

    internal suspend fun bind(upgrade: PendingGuestUpgradeState) {
        val settings = cloud.currentCloudSettings()
        val source = AiImportTarget(
            workspaceId = upgrade.guestSession.workspaceId,
            cloudState = CloudAccountState.GUEST,
            linkedUserId = upgrade.guestSession.userId,
            installationId = settings.installationId,
            configuration = upgrade.configuration
        )
        val target = source.copy(
            cloudState = CloudAccountState.LINKED,
            linkedUserId = upgrade.accountSnapshot.userId,
            workspaceId = requireNotNull(upgrade.completion).workspace.workspaceId
        )
        check(target.matches(settings, cloud.currentServerConfiguration())) {
            "Linked chat identity changed during guest upgrade."
        }
        history.bindGuestDraftTransfer(source, target)
    }

    suspend fun deliver(
        transfer: AiGuestDraftTransfer,
        sessionId: String,
        accept: (AiChatDraftState) -> AiChatPersistedState?
    ): Boolean = operations.runExclusive {
        val settings = cloud.requirePersistedCloudSettings()
        val target = transfer.target ?: return@runExclusive false
        if (!isCurrent(target)) return@runExclusive false
        history.moveGuestDraft(transfer, settings, sessionId) { draft ->
            if (isCurrent(target)) accept(draft) else null
        }
    }
}

private fun AiImportTarget.matches(settings: CloudSettings, server: CloudServiceConfiguration): Boolean =
    installationId.isNotBlank() && installationId == settings.installationId && configuration == server &&
        !linkedUserId.isNullOrBlank() && linkedUserId == settings.linkedUserId && cloudState == settings.cloudState &&
        workspaceId.isNotBlank() && workspaceId == settings.activeWorkspaceId &&
        (workspaceId == settings.linkedWorkspaceId || (cloudState == CloudAccountState.GUEST && settings.linkedWorkspaceId == null))
