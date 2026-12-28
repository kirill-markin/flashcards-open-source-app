package com.flashcardsopensourceapp.app.premium

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.flashcardsopensourceapp.app.R
import com.flashcardsopensourceapp.data.local.ai.diagnostics.AiChatDiagnosticsLogger
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.paywallIdentity
import com.flashcardsopensourceapp.data.local.model.ai.AiUsageStatus
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement
import com.flashcardsopensourceapp.data.local.repository.AiChatRepository
import com.flashcardsopensourceapp.feature.ai.R as AiR
import com.flashcardsopensourceapp.feature.settings.R as SettingsR
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch

internal class PremiumAiUsage(
    private val appScope: CoroutineScope,
    private val aiChatRepository: AiChatRepository,
    private val cloudPreferencesStore: CloudPreferencesStore
) {
    val settings = cloudPreferencesStore.observeCloudSettings()
    val configuration = cloudPreferencesStore.observeServerConfiguration()

    private data class CacheEntry(
        val owner: String,
        val workspaceId: String,
        val usage: AiUsageStatus
    )

    private val cache = MutableStateFlow<CacheEntry?>(null)

    private fun owner(): String? = paywallIdentity(settings.value, configuration.value.apiBaseUrl)

    fun cachedUsage(workspaceId: String?): AiUsageStatus? = cache.value?.takeIf { entry ->
        entry.owner == owner() && entry.workspaceId == workspaceId && entry.usage.monthEndsAtMillis > System.currentTimeMillis()
    }?.usage

    suspend fun loadUsage(workspaceId: String?): AiUsageStatus {
        val requestOwner = owner()
        val usage = aiChatRepository.loadAiUsage(workspaceId = workspaceId)
        check(requestOwner == owner() && workspaceId == settings.value.activeWorkspaceId) {
            "The account or workspace changed while checking the AI allowance."
        }
        if (requestOwner != null && workspaceId != null) {
            cache.value = CacheEntry(owner = requestOwner, workspaceId = workspaceId, usage = usage)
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
}

internal data class PremiumUsage(
    val status: AiUsageStatus?,
    val failed: Boolean,
    val retry: () -> Unit
)

@Composable
internal fun rememberPremiumUsage(
    source: PremiumAiUsage,
    reason: PremiumReason?,
    entitlement: CloudEntitlement?
): PremiumUsage {
    val settings by source.settings.collectAsStateWithLifecycle()
    val configuration by source.configuration.collectAsStateWithLifecycle()
    val owner = paywallIdentity(settings, configuration.apiBaseUrl)
    val workspace = settings.activeWorkspaceId
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateFlow.collectAsStateWithLifecycle(
        minActiveState = Lifecycle.State.CREATED
    )
    var attempt by remember { mutableIntStateOf(0) }
    var status by remember(source, owner, workspace, reason, entitlement, lifecycle) {
        // A prefetched balance can fill Settings, but cannot establish ownership for a new offer.
        mutableStateOf(if (reason == null) source.cachedUsage(workspace) else null)
    }
    var failed by remember(source, owner, workspace, reason, entitlement, lifecycle) { mutableStateOf(false) }
    LaunchedEffect(source, owner, workspace, reason, entitlement, attempt, lifecycle) {
        if (lifecycle != Lifecycle.State.RESUMED) return@LaunchedEffect
        failed = false
        try {
            val result = source.loadUsage(workspace)
            val remainingMillis = result.monthEndsAtMillis - System.currentTimeMillis()
            check(remainingMillis > 0) { "The AI allowance period has ended." }
            status = result
            delay(remainingMillis)
            status = null
            attempt++
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            status = null
            failed = true
            AiChatDiagnosticsLogger.warn(
                event = "premium_ai_usage_refresh_failed",
                fields = listOf("workspaceId" to workspace, "errorType" to error::class.java.name)
            )
        }
    }
    return PremiumUsage(status, failed) { attempt++ }
}

@Composable
internal fun PremiumLimitSummary(usage: PremiumUsage) {
    Surface(
        modifier = Modifier.fillMaxWidth().testTag(premiumAiRefusalTag),
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        shape = MaterialTheme.shapes.large
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            val status = usage.status
            val used = status?.usedMessages
            val remaining = status?.remainingMessages
            if (used == null || remaining == null) {
                PremiumUsageSummary(usage)
                return@Column
            }
            Text(
                pluralStringResource(SettingsR.plurals.settings_ai_messages_used, used.quantity(), used),
                style = MaterialTheme.typography.titleSmall, textAlign = TextAlign.Center
            )
            if (used > 0 || remaining > 0) {
                LinearProgressIndicator(
                    progress = { used.toFloat() / (used.toFloat() + remaining) },
                    modifier = Modifier.fillMaxWidth(), color = offerAccent()
                )
            }
            val reset = Instant.ofEpochMilli(status.monthEndsAtMillis).atZone(ZoneId.systemDefault())
            val formatter = DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT)
                .withLocale(LocalConfiguration.current.locales[0])
            Text(
                pluralStringResource(SettingsR.plurals.settings_ai_messages_left, remaining.quantity(), remaining) +
                    " · " + stringResource(AiR.string.ai_messages_reset, formatter.format(reset)),
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center
            )
        }
    }
}

@Composable
internal fun PremiumUsageSummary(usage: PremiumUsage) {
    val status = usage.status
    if (status == null) {
        PremiumUsageLoading(usage)
        return
    }
    status.usedMessages?.let { used ->
        Text(pluralStringResource(SettingsR.plurals.settings_ai_messages_used, used.quantity(), used))
    }
    val remaining = status.remainingMessages
    if (remaining == null) {
        Text(stringResource(R.string.premium_ai_unlimited))
        return
    }
    Text(pluralStringResource(SettingsR.plurals.settings_ai_messages_left, remaining.quantity(), remaining))
    val renewal = Instant.ofEpochMilli(status.monthEndsAtMillis).atZone(ZoneId.systemDefault())
    val formatter = DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM).withLocale(LocalConfiguration.current.locales[0])
    Text(stringResource(AiR.string.ai_messages_reset, formatter.format(renewal)))
}

private fun Long.quantity(): Int = coerceAtMost(Int.MAX_VALUE.toLong()).toInt()

@Composable
internal fun PremiumUsageLoading(usage: PremiumUsage) {
    if (usage.failed) {
        Text(stringResource(R.string.premium_allowance_unavailable), color = MaterialTheme.colorScheme.error)
        TextButton(onClick = usage.retry, modifier = Modifier.testTag("premium_allowance_retry")) {
            Text(stringResource(R.string.premium_retry))
        }
    } else {
        Text(stringResource(R.string.premium_allowance_loading))
    }
}
