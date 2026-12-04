package com.flashcardsopensourceapp.app.premium

import com.flashcardsopensourceapp.data.local.ai.diagnostics.AiChatDiagnosticsLogger
import com.flashcardsopensourceapp.data.local.ai.remote.AiChatRemoteService
import com.flashcardsopensourceapp.data.local.ai.store.GuestAiSessionStore
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.model.ai.AiUsageStatus
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.repository.AiChatRepository
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudOperationCoordinator
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal class PremiumAiUsage(
    private val appScope: CoroutineScope,
    private val aiChatRepository: AiChatRepository,
    private val aiChatRemoteService: AiChatRemoteService,
    private val cloudPreferencesStore: CloudPreferencesStore,
    private val cloudOperationCoordinator: CloudOperationCoordinator,
    private val guestAiSessionStore: GuestAiSessionStore
) {
    private data class CacheEntry(
        val workspaceId: String,
        val usage: AiUsageStatus
    )

    private val cache = MutableStateFlow<CacheEntry?>(null)

    fun cachedUsage(workspaceId: String?): AiUsageStatus? {
        return cache.value?.takeIf { entry -> entry.workspaceId == workspaceId }?.usage
    }

    suspend fun loadUsage(workspaceId: String?): AiUsageStatus {
        val usage = aiChatRepository.loadAiUsage(workspaceId = workspaceId)
        if (workspaceId != null) {
            cache.value = CacheEntry(workspaceId = workspaceId, usage = usage)
        }
        return usage
    }

    // Only for an existing cloud session: loading usage without one would create a guest session.
    fun prefetch() {
        val settings = cloudPreferencesStore.currentCloudSettings()
        val workspaceId = settings.activeWorkspaceId ?: return
        if (settings.cloudState != CloudAccountState.GUEST && settings.cloudState != CloudAccountState.LINKED) return
        appScope.launch {
            try {
                loadUsage(workspaceId = workspaceId)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                AiChatDiagnosticsLogger.warn(
                    event = "premium_ai_usage_prefetch_failed",
                    fields = listOf(
                        "workspaceId" to workspaceId,
                        "errorType" to error::class.java.name
                    )
                )
            }
        }
    }

    suspend fun loadPreviewUsage(): AiUsageStatus = cloudOperationCoordinator.runExclusive {
        withContext(Dispatchers.IO) {
            check(cloudPreferencesStore.loadCloudCredentialRecoveryState() == null) {
                "Premium preview requires an established cloud session. Restore your session and retry."
            }
            val settings = cloudPreferencesStore.currentCloudSettings()
            val configuration = cloudPreferencesStore.currentServerConfiguration()
            val authorizationHeader = when (settings.cloudState) {
                CloudAccountState.LINKED -> {
                    aiChatRepository.warmUpLinkedSession()
                    val credentials = checkNotNull(cloudPreferencesStore.loadCredentials()) {
                        "Premium preview cannot load the current account credentials. Sign in and retry."
                    }
                    "Bearer ${credentials.idToken}"
                }
                CloudAccountState.GUEST -> {
                    val workspaceId = checkNotNull(settings.activeWorkspaceId ?: settings.linkedWorkspaceId) {
                        "Premium preview requires the current guest workspace. Reopen your workspace and retry."
                    }
                    val session = checkNotNull(guestAiSessionStore.loadSession(workspaceId, configuration)) {
                        "Premium preview cannot load the current guest credentials. Restore your session and retry."
                    }
                    check(session.userId == settings.linkedUserId && !session.isAnalyticsOnly) {
                        "Premium preview guest credentials do not match the current account. Restore your session and retry."
                    }
                    "Guest ${session.guestToken}"
                }
                else -> error("Premium preview requires an established cloud session. Connect your account and retry.")
            }
            aiChatRemoteService.loadAiUsage(
                apiBaseUrl = configuration.apiBaseUrl,
                authorizationHeader = authorizationHeader
            )
        }
    }
}
