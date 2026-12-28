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
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.SheetValue
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalWindowInfo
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
import com.flashcardsopensourceapp.app.store.GooglePlaySubscriptionFailurePhase
import com.flashcardsopensourceapp.app.store.GooglePlaySubscriptionOperationState as Operation
import com.flashcardsopensourceapp.app.store.PremiumQuote
import com.flashcardsopensourceapp.app.store.googlePlaySubscriptionManagementUrl
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallAccountKind
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallChoice
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallEntryPoint
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallFailureReason as Failure
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallSkipReason as Skip
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPremiumPrices
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSubscriptionManagementDestination
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.data.local.ai.diagnostics.AiChatDiagnosticsLogger
import com.flashcardsopensourceapp.data.local.cloud.remote.billing.GooglePlayProduct
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfigurationMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.hasPremiumAccess
import com.flashcardsopensourceapp.data.local.model.cloud.hasStyleAccess
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferences
import com.flashcardsopensourceapp.feature.ai.R as AiR
import com.flashcardsopensourceapp.feature.settings.R as SettingsR
import com.flashcardsopensourceapp.feature.settings.ai.OwnOpenAiKeyRoute
import com.flashcardsopensourceapp.feature.settings.ai.OwnOpenAiKeyViewModel
import com.flashcardsopensourceapp.feature.settings.ai.createOwnOpenAiKeyViewModelFactory
import com.flashcardsopensourceapp.feature.settings.openExternalUrl
import com.flashcardsopensourceapp.feature.settings.subscription.SubscriptionStatusCard
import java.time.Instant
import java.time.ZoneId
import kotlinx.coroutines.Job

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
    accountPreferences: AccountPreferences?,
    analyticsSurface: AnalyticsSurface?,
    onOpenSignIn: () -> Unit
) {
    val reason = presenter.reason ?: return
    val presentation = presenter.presentation
    key(presentation, reason) {
        var dismissing by remember { mutableStateOf(false) }
        val sheetState = rememberBottomSheetState(
            initialValue = SheetValue.Hidden,
            enabledValues = setOf(SheetValue.Hidden, SheetValue.Expanded),
            confirmValueChange = { target ->
                dismissing = target == SheetValue.Hidden
                true
            }
        )
        val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateFlow.collectAsStateWithLifecycle(
            minActiveState = Lifecycle.State.CREATED
        )
        val originSurface = remember { analyticsSurface }
        val context = LocalContext.current
        var isEditingOwnKey by remember { mutableStateOf(false) }
        var shownQuote by remember { mutableStateOf<PremiumQuote?>(null) }
        val connector = appGraph.googlePlaySubscriptionConnector
        val operation by connector.operation.collectAsStateWithLifecycle()
        val configuration by appGraph.premiumAiUsage.configuration.collectAsStateWithLifecycle()
        val official = configuration.mode == CloudServiceConfigurationMode.OFFICIAL
        val usage = rememberPremiumUsage(appGraph.premiumAiUsage, reason, presenter.entitlement)
        val isLimit = reason is PremiumReason.AiLimit
        val usageAccess = usage.status?.entitlement?.takeIf { it.hasPremiumAi != null && it.ownsStyles != null }
        var refreshed by remember(lifecycle, cloudSettings.linkedUserId, configuration, usage.status, usage.failed) {
            mutableStateOf<CloudEntitlement?>(null)
        }
        val currentAccess = refreshed ?: usageAccess
        val entitlement = currentAccess ?: presenter.entitlement
        val known = currentAccess?.hasPremiumAi != null && currentAccess.ownsStyles != null
        val paid = hasPremiumAccess(entitlement)
        val keep = reason is PremiumReason.Feature
        val draft = remember {
            val state = appGraph.stylePreview.state.value
            if (keep) state.draft else if (presentation != null) state.active else null
        }?.takeUnless { hasStyleAccess(entitlement) }
        val noQuotaBenefit = isLimit && usage.status?.let { status ->
            val used = status.usedMessages
            val allowance = status.premiumAiMonthlyMessages
            status.remainingMessages != 0L || used != null && allowance != null && used >= allowance
        } == true
        val showSignIn = reason is PremiumReason.AiLimit && official && !paid &&
            cloudSettings.cloudState == CloudAccountState.GUEST && (usage.status == null || usage.status.remainingMessages == 0L)
        val products = when {
            presentation == null || !official || !known || paid || noQuotaBenefit -> emptyList()
            keep && draft == null || isLimit && usage.status == null -> emptyList()
            else -> premiumOfferProducts(reason, entitlement)
        }

        val scheduler = appGraph.reviewPaywallScheduler
        val pending = presenter.appOpenOffer
        if (pending != null) {
            LaunchedEffect(pending) {
                pending.awaitExpiry()
                if (presenter.appOpenOffer === pending) scheduler.cancelPending(OfferCheck.Skipped(Skip.EXPIRED))
            }
        }
        val block = pending?.let {
            scheduler.displayBlock(it) ?: currentAccess?.accessBlock() ?: if (
                operation is Operation.Purchasing || operation is Operation.Verifying || operation is Operation.Pending
            ) OfferCheck.Skipped(Skip.OTHER_PROMPT) else null
        }
        if (pending != null && block != null) {
            LaunchedEffect(pending) {
                if (presenter.appOpenOffer === pending) scheduler.cancelPending(block)
            }
        } else {
            fun reportShown(quote: PremiumQuote?, prices: AnalyticsPremiumPrices?) {
                if (presentation == null || !presenter.isCurrent(presentation) || presenter.hasReportedShown ||
                    !sheetState.isVisible || dismissing || lifecycle != Lifecycle.State.RESUMED || isEditingOwnKey
                ) return
                val now = Instant.now()
                val zone = ZoneId.systemDefault()
                try {
                    if (!scheduler.recordShown(presentation, now, zone)) {
                        if (presenter.presentation == presentation) presenter.cancelUnshownAppOpen()
                        return
                    }
                } catch (error: Exception) {
                    AiChatDiagnosticsLogger.warn(
                        event = "paywall_impression_persist_failed",
                        fields = listOf("errorType" to error::class.java.name)
                    )
                    if (pending != null) {
                        if (presenter.appOpenOffer === pending) {
                            scheduler.cancelPending(OfferCheck.Failed(Failure.PRESENTATION))
                        }
                        return
                    }
                }
                presenter.markVisible(presentation.id)
                appGraph.analytics.track(
                    AnalyticsEvent.PaywallShown(
                        presentation = presentation,
                        localDate = now.atZone(zone).toLocalDate().toString(),
                        timeZone = zone.id,
                        screen = originSurface,
                        reviewTrigger = presenter.reviewTrigger,
                        accountKind = when (cloudSettings.cloudState) {
                            CloudAccountState.GUEST -> AnalyticsPaywallAccountKind.GUEST
                            CloudAccountState.LINKED -> AnalyticsPaywallAccountKind.REGISTERED
                            else -> null
                        },
                        offerType = quote?.offerType,
                        period = quote?.period,
                        prices = prices,
                        reviewPromptConfigVersion = presenter.reviewPromptConfigVersion
                    )
                )
            }

            fun reportChoice(choice: AnalyticsPaywallChoice, quote: PremiumQuote?) {
                if (presentation != null && presenter.isCurrent(presentation) && presenter.hasReportedShown) {
                    appGraph.analytics.track(AnalyticsEvent.PaywallChoice(
                        presentation, choice, originSurface, quote?.offerType,
                        quote?.period
                    ))
                }
            }

            fun close(choice: AnalyticsPaywallChoice) {
                if (presenter.reason != reason || presenter.presentation != presentation) return
                if (!isEditingOwnKey) reportChoice(choice, shownQuote)
                presenter.dismiss()
            }

            val dismiss = { close(AnalyticsPaywallChoice.DISMISSED) }
            val canRefresh = operation !is Operation.Purchasing && operation !is Operation.Verifying &&
                operation != Operation.Loading
            val usageReady = usage.status != null || usage.failed
            var requested by remember(lifecycle, cloudSettings.linkedUserId, configuration, usageReady) { mutableStateOf(false) }
            if (pending != null && !known) {
                val failure = operation as? Operation.Failed
                val accessFailed = usage.failed || requested && failure?.phase == GooglePlaySubscriptionFailurePhase.ENTITLEMENT &&
                    failure.product == null
                SideEffect { pending.loadingFailure = if (accessFailed) Failure.STATE else null }
            }
            fun checkAccess(): Job? {
                if (presentation == null || !presenter.isCurrent(presentation)) return null
                requested = true
                return connector.refreshEntitlement { access ->
                    if (presenter.isCurrent(presentation)) refreshed = access
                }
            }
            LaunchedEffect(usage.status, isEditingOwnKey) {
                if (reason is PremiumReason.AiLimit && presentation != null && !isEditingOwnKey) {
                    usage.status?.let { presenter.updateAiLimitUsage(presentation, it) }
                }
            }
            LaunchedEffect(usageReady, official, canRefresh, lifecycle) {
                if (presentation != null && official && lifecycle == Lifecycle.State.RESUMED && usageReady &&
                    canRefresh && !requested && (usageAccess == null || usageAccess != presenter.entitlement)
                ) checkAccess()
            }

            ModalBottomSheet(
                onDismissRequest = dismiss,
                sheetState = sheetState,
                modifier = Modifier.testTag(tag = premiumSheetTag)
            ) {
                val sheetVisible = sheetState.isVisible && lifecycle == Lifecycle.State.RESUMED &&
                    LocalWindowInfo.current.isWindowFocused
                if (presentation != null && sheetVisible && !dismissing && !isEditingOwnKey &&
                    (!isLimit || products.isNotEmpty())
                ) {
                    SideEffect {
                        if (presenter.claimPaywallOpen(presentation)) {
                            appGraph.analytics.track(AnalyticsEvent.PaywallOpened(presentation, originSurface))
                        }
                    }
                }
                PremiumSheetBody(
                    reason = reason,
                    products = products,
                    entitlement = entitlement,
                    usage = usage,
                    selection = draft?.selection,
                    accountPreferences = accountPreferences,
                    showStatus = paid || !official || keep && hasStyleAccess(entitlement),
                    showSignIn = showSignIn,
                    draftExcerpt = null,
                    keyEditor = if (isEditingOwnKey) {
                        { PremiumOwnKeyEditor(appGraph = appGraph, onDone = dismiss) }
                    } else null,
                    dismiss = dismiss,
                    onContinueFree = { close(AnalyticsPaywallChoice.FREE) },
                    onOpenSignIn = {
                        dismiss()
                        onOpenSignIn()
                    },
                    onEditKey = {
                        reportChoice(AnalyticsPaywallChoice.DISMISSED, shownQuote)
                        isEditingOwnKey = true
                    },
                    onOpenMcp = {
                        dismiss()
                        openExternalUrl(context, "https://nibomo.com/docs/mcp-connector/")
                    },
                    onOpenLegal = { url -> openExternalUrl(context, url) },
                    plans = { primary, onSwitch ->
                        if (presentation != null && official && usageReady && !known) {
                            Text(stringResource(R.string.premium_purchase_access_unknown), Modifier.testTag("premium_entitlement_unknown"))
                            TextButton(
                                onClick = { checkAccess() },
                                enabled = canRefresh,
                                modifier = Modifier.testTag("premium_entitlement_retry")
                            ) { Text(stringResource(R.string.premium_retry_plan)) }
                        } else if (keep && draft == null && !hasStyleAccess(entitlement)) {
                            Text(stringResource(R.string.premium_purchase_preparation_failed), color = MaterialTheme.colorScheme.error)
                        }
                        if (products.isNotEmpty() && presentation != null) {
                            PremiumStoreOffer(
                                appGraph = appGraph,
                                presentation = presentation,
                                analyticsSurface = originSurface,
                                products = products,
                                primary = primary,
                                onSwitch = onSwitch,
                                draft = draft,
                                usage = usage,
                                canLaunch = {
                                    presenter.appOpenOffer == null && !dismissing && !isEditingOwnKey &&
                                        sheetState.targetValue != SheetValue.Hidden
                                },
                                onSelection = { shownQuote = it },
                                onPriceVisible = if (sheetVisible) ::reportShown else null,
                                onChoice = ::reportChoice
                            )
                        }
                    },
                    billing = {
                        if (presentation != null && official) {
                            Column {
                                PremiumBillingActions(
                                    connector, originSurface, appGraph.premiumAiUsage, entitlement, usage,
                                    presentation = presentation, onRefreshEntitlement = ::checkAccess
                                )
                                PremiumManage {
                                    openExternalUrl(context, googlePlaySubscriptionManagementUrl(context.packageName))
                                    appGraph.analytics.track(AnalyticsEvent.SubscriptionManagementOpened(
                                        destination = AnalyticsSubscriptionManagementDestination.GOOGLE_PLAY,
                                        screen = originSurface
                                    ))
                                }
                            }
                        }
                    }
                )
            }
        }
    }
}

internal fun premiumOfferProducts(reason: PremiumReason, entitlement: CloudEntitlement?): List<GooglePlayProduct> =
    when {
        reason.isAiOnly || entitlement?.ownsStyles == true || hasStyleAccess(entitlement) -> listOf(GooglePlayProduct.PREMIUM)
        reason is PremiumReason.Feature -> listOf(GooglePlayProduct.STYLES, GooglePlayProduct.PREMIUM)
        else -> listOf(GooglePlayProduct.PREMIUM, GooglePlayProduct.STYLES)
    }

@Composable
internal fun PremiumManage(onManage: () -> Unit) {
    TextButton(onClick = onManage, modifier = Modifier.fillMaxWidth().testTag("premium_manage")) {
        Text(stringResource(R.string.premium_manage), color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
    }
}

@Composable
internal fun PremiumSheetBody(
    reason: PremiumReason,
    products: List<GooglePlayProduct>,
    entitlement: CloudEntitlement?,
    usage: PremiumUsage,
    selection: StyleSelection?,
    accountPreferences: AccountPreferences?,
    showStatus: Boolean,
    showSignIn: Boolean,
    draftExcerpt: String?,
    keyEditor: (@Composable () -> Unit)?,
    dismiss: () -> Unit,
    onContinueFree: () -> Unit,
    onOpenSignIn: () -> Unit,
    onEditKey: () -> Unit,
    onOpenMcp: () -> Unit,
    onOpenLegal: (String) -> Unit,
    plans: @Composable (GooglePlayProduct?, () -> Unit) -> Unit,
    billing: @Composable () -> Unit
) {
    val isEditingOwnKey = keyEditor != null
    val isLimit = reason.paywallEntryPoint == AnalyticsPaywallEntryPoint.AI_LIMIT
    var wantsStyles by rememberSaveable { mutableStateOf(reason is PremiumReason.Feature) }
    val styles = wantsStyles && GooglePlayProduct.STYLES in products
    val current = if (styles) GooglePlayProduct.STYLES else products.firstOrNull { it == GooglePlayProduct.PREMIUM }
    val paid = hasPremiumAccess(entitlement)
    val signInHelps = showSignIn && usage.status?.canContinueWithFreeAccount == true
    Column(modifier = if (isEditingOwnKey) Modifier.fillMaxHeight(0.9f) else Modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(start = 12.dp, end = 8.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            IconButton(onClick = dismiss, modifier = Modifier.size(48.dp).testTag(premiumCloseButtonTag)) {
                Icon(
                    Icons.Outlined.Close,
                    contentDescription = stringResource(if (styles) SettingsR.string.settings_accent_close else R.string.premium_close)
                )
            }
            Text(
                stringResource(if (styles) R.string.premium_styles_lifetime_title else R.string.premium_title),
                modifier = Modifier.weight(1f).padding(horizontal = 4.dp),
                style = MaterialTheme.typography.titleSmall, textAlign = TextAlign.Center
            )
            if (!isEditingOwnKey && (isLimit || !paid)) {
                TextButton(
                    onClick = { if (isLimit) dismiss() else onContinueFree() },
                    modifier = Modifier.weight(1f, fill = false).testTag("premium_continue_free")
                ) {
                    Text(
                        stringResource(if (isLimit) AiR.string.ai_back_to_draft else R.string.premium_continue_free),
                        color = MaterialTheme.colorScheme.onSurface, textAlign = TextAlign.Center
                    )
                }
            }
        }
        if (keyEditor != null) {
            Box(modifier = Modifier.weight(1f)) {
                keyEditor()
            }
            return@Column
        }
        Column(
            modifier = Modifier.weight(1f, fill = false).fillMaxWidth()
                .verticalScroll(key(styles) { rememberScrollState() }).padding(start = 20.dp, end = 20.dp, bottom = 20.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(14.dp)
        ) {
            if (isLimit) {
                if (draftExcerpt != null) {
                    Surface(
                        modifier = Modifier.align(Alignment.End).fillMaxWidth(0.88f).testTag("premium_draft_excerpt"),
                        shape = MaterialTheme.shapes.large,
                        color = MaterialTheme.colorScheme.primaryContainer
                    ) {
                        Text(draftExcerpt, Modifier.padding(14.dp), style = MaterialTheme.typography.bodyLarge)
                    }
                }
                PremiumOfferIntro(reason, products, usage)
                PremiumLimitSummary(usage)
                if (paid && entitlement != null) SubscriptionStatusCard(entitlement)
                if (showSignIn) {
                    val modifier = Modifier.fillMaxWidth().testTag(premiumSignInButtonTag)
                    if (signInHelps) {
                        OfferButton(stringResource(AiR.string.ai_sign_in_and_continue), true, modifier, onOpenSignIn)
                    } else {
                        TextButton(onClick = onOpenSignIn, modifier = modifier) {
                            Text(stringResource(R.string.premium_sign_in))
                        }
                    }
                }
            } else if (styles) {
                PremiumExample(selection, accountPreferences)
                val heading = if (selection == null) R.string.premium_styles_heading else SettingsR.string.settings_style_preview_keep_last
                OfferHeading(stringResource(heading))
                Text(
                    stringResource(R.string.premium_style_benefits), textAlign = TextAlign.Center,
                    style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                if (selection != null) StyleSummary(selection)
            } else if (products.isNotEmpty()) {
                PremiumOfferIntro(reason, products, usage)
                if (!reason.isAiOnly && selection != null) StyleSummary(selection)
                if (!reason.isAiOnly && entitlement?.ownsStyles == true) {
                    Text(stringResource(SettingsR.string.settings_styles_purchased))
                }
            } else if (showStatus) {
                if (entitlement != null) SubscriptionStatusCard(entitlement)
                else Text(stringResource(SettingsR.string.settings_subscription_status_unknown))
                PremiumUsageSummary(usage)
            } else if (usage.status == null) {
                PremiumUsageLoading(usage)
            }
            plans(if (signInHelps) null else current) { wantsStyles = !styles }
            if (isLimit) {
                val keyButton = Modifier.fillMaxWidth().testTag(premiumOwnKeyButtonTag)
                if (products.isEmpty() && !showSignIn) {
                    OfferButton(stringResource(AiR.string.ai_use_own_openai_key), true, keyButton, onEditKey)
                } else {
                    OutlinedButton(onClick = onEditKey, modifier = keyButton) {
                        Text(stringResource(AiR.string.ai_use_own_openai_key), color = offerAccent())
                    }
                }
                TextButton(
                    onClick = onOpenMcp,
                    modifier = Modifier.fillMaxWidth().testTag("premium_mcp")
                ) { Text(stringResource(AiR.string.ai_external_ai_mcp), color = offerAccent()) }
            }
            HorizontalDivider()
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                billing()
                PremiumLegalLinks(onOpenLegal)
            }
        }
    }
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
