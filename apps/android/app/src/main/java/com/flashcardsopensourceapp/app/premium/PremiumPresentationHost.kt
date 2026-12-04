package com.flashcardsopensourceapp.app.premium

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SheetValue
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.flashcardsopensourceapp.app.R
import com.flashcardsopensourceapp.app.di.AppGraph
import com.flashcardsopensourceapp.app.store.googlePlaySubscriptionManagementUrl
import com.flashcardsopensourceapp.app.store.GooglePlaySubscriptionOfferState
import com.flashcardsopensourceapp.app.store.googlePlaySubscriptionOfferHasFreeTrial
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallChoice
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallAccountKind
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPurchaseOfferType
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSubscriptionManagementDestination
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.data.local.ai.diagnostics.AiChatDiagnosticsLogger
import com.flashcardsopensourceapp.data.local.model.ai.AiUsageStatus
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.hasPremiumAccess
import com.flashcardsopensourceapp.feature.settings.ai.OwnOpenAiKeyRoute
import com.flashcardsopensourceapp.feature.settings.ai.OwnOpenAiKeyViewModel
import com.flashcardsopensourceapp.feature.settings.ai.createOwnOpenAiKeyViewModelFactory
import com.flashcardsopensourceapp.feature.settings.openExternalUrl
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import kotlinx.coroutines.CancellationException

internal const val premiumSheetTag: String = "premium_sheet"
internal const val premiumCloseButtonTag: String = "premium_close"
internal const val premiumAiRefusalTag: String = "premium_ai_refusal"
internal const val premiumOwnKeyButtonTag: String = "premium_own_key"
internal const val premiumSignInButtonTag: String = "premium_sign_in"

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun PremiumPresentationHost(
    presenter: PremiumPresenter,
    appGraph: AppGraph,
    cloudSettings: CloudSettings,
    analyticsSurface: AnalyticsSurface?,
    onOpenSignIn: () -> Unit
) {
    val reason = presenter.reason ?: return
    val sheetState = rememberBottomSheetState(
        initialValue = SheetValue.Hidden,
        enabledValues = setOf(SheetValue.Hidden, SheetValue.Expanded),
        confirmValueChange = { true }
    )
    val lifecycleState by LocalLifecycleOwner.current.lifecycle.currentStateFlow.collectAsStateWithLifecycle(
        minActiveState = Lifecycle.State.CREATED
    )
    val presentation = presenter.presentation
    val originSurface = remember(presentation, reason) { analyticsSurface }
    var isEditingOwnKey by remember(presentation, reason) { mutableStateOf(false) }
    val cachedUsage = remember(presentation, reason) {
        appGraph.premiumAiUsage.cachedUsage(workspaceId = cloudSettings.activeWorkspaceId)
    }
    var renewalAtMillis: Long? by remember(presentation, reason) {
        mutableStateOf(cachedUsage?.let { usage -> premiumRenewalAtMillis(usage = usage) })
    }
    var allowance: PremiumAllowanceState by remember(presentation, reason) {
        mutableStateOf(
            cachedUsage?.let { usage -> PremiumAllowanceState.Available(usage.premiumAiMonthlyMessages) }
                ?: PremiumAllowanceState.Loading
        )
    }
    var usageRequestVersion by remember(presentation, reason) { mutableIntStateOf(0) }
    var hasRequestedEntitlement by remember(presentation, reason) { mutableStateOf(false) }
    var hasReportedShown by remember(presentation, reason) { mutableStateOf(presenter.hasReportedShown) }
    val isAiLimit = reason is PremiumReason.AiLimit || reason == PremiumReason.AiLimitPreview
    val isTestOfferPreview = reason == PremiumReason.TestOfferPreview
    val hasAccess = !isTestOfferPreview && presentation != null && hasPremiumAccess(entitlement = presenter.entitlement)
    val isOfferVisible = !hasAccess && (!isAiLimit || presenter.entitlement != null)
    val billingOperation by appGraph.googlePlaySubscriptionConnector.operation.collectAsStateWithLifecycle()
    val offerState by appGraph.googlePlaySubscriptionConnector.offer.collectAsStateWithLifecycle()
    val resources = LocalResources.current
    val displayedOffer = (offerState as? GooglePlaySubscriptionOfferState.Available)?.offer
    val displayedOfferType = displayedOffer?.takeIf {
        isOfferVisible && premiumOfferDetails(it, resources) != null
    }?.let {
        if (googlePlaySubscriptionOfferHasFreeTrial(it)) AnalyticsPurchaseOfferType.FREE_TRIAL
        else AnalyticsPurchaseOfferType.STANDARD
    }
    val locale = LocalConfiguration.current.locales[0]
    val context = LocalContext.current
    val reportChoice: (AnalyticsPaywallChoice) -> Unit = { outcome ->
        if (presentation != null && presenter.presentation == presentation && hasReportedShown) {
            appGraph.analytics.track(AnalyticsEvent.PaywallChoice(presentation, outcome, originSurface, displayedOfferType))
        }
    }
    val dismiss: () -> Unit = {
        if (presenter.reason == reason && presenter.presentation == presentation) {
            reportChoice(AnalyticsPaywallChoice.DISMISSED)
            presenter.dismiss()
        }
    }

    LaunchedEffect(presentation, isOfferVisible, sheetState.isVisible, isEditingOwnKey, lifecycleState) {
        if (presentation != null && isOfferVisible && sheetState.isVisible && !isEditingOwnKey &&
            lifecycleState.isAtLeast(Lifecycle.State.RESUMED) && !hasReportedShown
        ) {
            withFrameNanos { }
            if (presenter.presentation != presentation || !sheetState.isVisible) return@LaunchedEffect
            val now = Instant.now()
            val zone = ZoneId.systemDefault()
            try {
                appGraph.reviewPaywallScheduler.recordShown(presentation, now, zone)
            } catch (error: Exception) {
                AiChatDiagnosticsLogger.warn(
                    event = "paywall_impression_persist_failed",
                    fields = listOf("errorType" to error::class.java.name)
                )
                return@LaunchedEffect
            }
            presenter.markVisible(presentation.id)
            hasReportedShown = true
            appGraph.analytics.track(
                event = AnalyticsEvent.PaywallShown(
                    presentation = presentation,
                    localDate = now.atZone(zone).toLocalDate().toString(),
                    timeZone = zone.id,
                    contentVersion = "union-v1",
                    screen = originSurface,
                    reviewTrigger = presenter.reviewTrigger,
                    accountKind = when (cloudSettings.cloudState) {
                        CloudAccountState.GUEST -> AnalyticsPaywallAccountKind.GUEST
                        CloudAccountState.LINKED -> AnalyticsPaywallAccountKind.REGISTERED
                        else -> null
                    },
                    offerType = displayedOfferType,
                    reviewPromptConfigVersion = presenter.reviewPromptConfigVersion
                )
            )
        }
    }

    LaunchedEffect(presentation, billingOperation) {
        if (presentation != null && presenter.entitlement == null && !hasRequestedEntitlement &&
            !isBillingOperationBusy(billingOperation) && !requiresPurchaseVerification(billingOperation)
        ) {
            hasRequestedEntitlement = true
            appGraph.googlePlaySubscriptionConnector.refreshEntitlement()
        }
    }

    LaunchedEffect(presentation, reason, usageRequestVersion) {
        if (presentation == null && !isTestOfferPreview) return@LaunchedEffect
        // A cached allowance stays on screen while it refreshes.
        if (allowance !is PremiumAllowanceState.Available) {
            allowance = PremiumAllowanceState.Loading
        }
        try {
            val usage = if (isTestOfferPreview) {
                appGraph.premiumAiUsage.loadPreviewUsage()
            } else {
                appGraph.premiumAiUsage.loadUsage(workspaceId = cloudSettings.activeWorkspaceId)
            }
            renewalAtMillis = premiumRenewalAtMillis(usage = usage)
            allowance = PremiumAllowanceState.Available(usage.premiumAiMonthlyMessages)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            allowance = PremiumAllowanceState.Failed
            AiChatDiagnosticsLogger.warn(
                event = "premium_ai_usage_refresh_failed",
                fields = listOf(
                    "workspaceId" to cloudSettings.activeWorkspaceId,
                    "errorType" to error::class.java.name
                )
            )
        }
    }

    ModalBottomSheet(
        onDismissRequest = dismiss,
        sheetState = sheetState,
        modifier = Modifier.testTag(tag = premiumSheetTag)
    ) {
        Column(
            modifier = if (isEditingOwnKey) Modifier.fillMaxHeight(0.9f) else Modifier.fillMaxWidth()
        ) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(start = 24.dp, end = 8.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    stringResource(R.string.app_name),
                    style = MaterialTheme.typography.titleMedium,
                    modifier = Modifier.weight(1f)
                )
                if (isEditingOwnKey || !isOfferVisible) {
                    IconButton(
                        onClick = dismiss,
                        modifier = Modifier.size(48.dp).testTag(tag = premiumCloseButtonTag)
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Close,
                            contentDescription = stringResource(R.string.premium_close),
                            modifier = Modifier.size(20.dp)
                        )
                    }
                }
            }
            if (isEditingOwnKey) {
                Box(modifier = Modifier.weight(1f)) {
                    PremiumOwnKeyEditor(appGraph = appGraph, onDone = presenter::dismiss)
                }
            } else {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState())
                        .padding(start = 24.dp, end = 24.dp, bottom = 24.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    if (!hasAccess) {
                        PremiumOfferHeading()
                    }
                    if (isAiLimit) {
                        Text(
                            text = stringResource(R.string.premium_ai_limit_title),
                            style = MaterialTheme.typography.headlineSmall
                        )
                        Text(
                            text = (reason as? PremiumReason.AiLimit)?.refusal?.message
                                ?: stringResource(R.string.premium_ai_limit_message),
                            modifier = Modifier.testTag(tag = premiumAiRefusalTag)
                        )
                        renewalAtMillis?.let { renewal ->
                            Text(
                                stringResource(
                                    R.string.premium_ai_renewal,
                                    DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM)
                                        .withLocale(locale)
                                        .format(Instant.ofEpochMilli(renewal).atZone(ZoneId.systemDefault()))
                                )
                            )
                        }
                        if (allowance == PremiumAllowanceState.Failed) {
                            Text(
                                text = stringResource(R.string.premium_ai_usage_unavailable),
                                color = MaterialTheme.colorScheme.error
                            )
                            if (!isOfferVisible) {
                                TextButton(
                                    onClick = { usageRequestVersion += 1 },
                                    modifier = Modifier.testTag("premium_allowance_retry")
                                ) { Text(stringResource(R.string.premium_retry)) }
                            }
                        }
                    }
                    if (isOfferVisible) {
                        PremiumStoreOffer(
                            connector = appGraph.googlePlaySubscriptionConnector,
                            entitlement = presenter.entitlement,
                            analyticsSurface = originSurface,
                            presentation = presentation,
                            isTestOfferPreview = isTestOfferPreview,
                            allowance = allowance,
                            onRetryAllowance = { usageRequestVersion += 1 },
                            onChoosePremium = { reportChoice(AnalyticsPaywallChoice.PREMIUM) }
                        )
                        PremiumFreePlan(onContinueFree = {
                            if (presenter.reason == reason && presenter.presentation == presentation) {
                                reportChoice(AnalyticsPaywallChoice.FREE)
                                presenter.dismiss()
                            }
                        })
                    } else if (!isAiLimit) {
                        Text(
                            text = presenter.entitlement?.tierDisplayName.orEmpty(),
                            style = MaterialTheme.typography.headlineSmall
                        )
                        Text(stringResource(R.string.premium_already_active))
                    }
                    if (isOfferVisible) {
                        Text(
                            text = stringResource(R.string.premium_welcome),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            textAlign = TextAlign.Center,
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                    Column {
                        if (presentation != null) {
                            PremiumBillingActions(
                                connector = appGraph.googlePlaySubscriptionConnector,
                                analyticsSurface = originSurface
                            )
                            TextButton(
                                onClick = {
                                    openExternalUrl(context, googlePlaySubscriptionManagementUrl(context.packageName))
                                    appGraph.analytics.track(AnalyticsEvent.SubscriptionManagementOpened(
                                        destination = AnalyticsSubscriptionManagementDestination.GOOGLE_PLAY,
                                        screen = originSurface
                                    ))
                                },
                                modifier = Modifier.fillMaxWidth().testTag("premium_manage")
                            ) { Text(stringResource(R.string.premium_manage)) }
                        }
                        PremiumLegalLinks()
                    }
                    if (isAiLimit) {
                        Text(stringResource(R.string.premium_own_key_help))
                        Button(
                            onClick = { isEditingOwnKey = true },
                            enabled = presentation != null,
                            modifier = Modifier.fillMaxWidth().testTag(tag = premiumOwnKeyButtonTag)
                        ) {
                            Text(stringResource(R.string.premium_own_key_action))
                        }
                        if (presentation != null && cloudSettings.cloudState == CloudAccountState.GUEST) {
                            TextButton(
                                onClick = {
                                    presenter.dismiss()
                                    onOpenSignIn()
                                },
                                modifier = Modifier.fillMaxWidth().testTag(tag = premiumSignInButtonTag)
                            ) {
                                Text(stringResource(R.string.premium_sign_in))
                            }
                        }
                    }
                }
            }
        }
    }
}

private fun premiumRenewalAtMillis(usage: AiUsageStatus): Long? {
    return usage.monthEndsAtMillis.takeIf { it > System.currentTimeMillis() }
}

@Composable
private fun PremiumOwnKeyEditor(appGraph: AppGraph, onDone: () -> Unit) {
    val owner = remember {
        object : ViewModelStoreOwner {
            override val viewModelStore = ViewModelStore()
        }
    }
    DisposableEffect(owner) {
        onDispose { owner.viewModelStore.clear() }
    }
    val ownKeyViewModel = viewModel<OwnOpenAiKeyViewModel>(
        viewModelStoreOwner = owner,
        factory = createOwnOpenAiKeyViewModelFactory(
            aiChatRepository = appGraph.aiChatRepository,
            cloudAccountRepository = appGraph.cloudAccountRepository,
            applicationContext = LocalContext.current.applicationContext
        )
    )
    val uiState by ownKeyViewModel.uiState.collectAsStateWithLifecycle()
    OwnOpenAiKeyRoute(
        uiState = uiState,
        onUpdateEnabled = ownKeyViewModel::updateEnabled,
        onUpdateApiKey = ownKeyViewModel::updateApiKey,
        onBack = onDone
    )
}
