package com.flashcardsopensourceapp.app.premium

import android.app.Activity
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.onVisibilityChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.flashcardsopensourceapp.app.FlashcardsApplication
import com.flashcardsopensourceapp.app.R
import com.flashcardsopensourceapp.app.di.AppGraph
import com.flashcardsopensourceapp.app.store.GooglePlayOffer
import com.flashcardsopensourceapp.app.store.GooglePlayPendingProduct
import com.flashcardsopensourceapp.app.store.GooglePlayStylesOfferState
import com.flashcardsopensourceapp.app.store.GooglePlaySubscriptionConnector
import com.flashcardsopensourceapp.app.store.GooglePlaySubscriptionFailure as Failure
import com.flashcardsopensourceapp.app.store.GooglePlaySubscriptionFailurePhase as Phase
import com.flashcardsopensourceapp.app.store.GooglePlaySubscriptionOfferState
import com.flashcardsopensourceapp.app.store.GooglePlaySubscriptionOperationState as Operation
import com.flashcardsopensourceapp.app.store.PremiumQuote
import com.flashcardsopensourceapp.app.store.annualOfferMessages
import com.flashcardsopensourceapp.app.store.offersFor
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallChoice
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallFailureReason
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallPresentation
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPremiumPrices
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSubscriptionPeriod as Period
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.data.local.cloud.remote.billing.GooglePlayProduct
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfigurationMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.hasPremiumAccess
import com.flashcardsopensourceapp.data.local.model.cloud.hasStyleAccess
import com.flashcardsopensourceapp.data.local.repository.billing.GoogleBillingIdentity
import com.flashcardsopensourceapp.feature.ai.R as AiR
import com.flashcardsopensourceapp.feature.settings.R as SettingsR
import java.time.Duration
import java.time.LocalDate
import java.time.ZonedDateTime
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.job
import kotlinx.coroutines.launch

@Composable
internal fun PremiumStoreOffer(
    appGraph: AppGraph,
    presentation: AnalyticsPaywallPresentation,
    analyticsSurface: AnalyticsSurface?,
    products: List<GooglePlayProduct>,
    primary: GooglePlayProduct?,
    draft: StylePreviewDraft?,
    usage: PremiumUsage,
    canLaunch: () -> Boolean,
    onSelection: (PremiumQuote?) -> Unit,
    onPriceVisible: ((PremiumQuote?, AnalyticsPremiumPrices?) -> Unit)?,
    onChoice: (AnalyticsPaywallChoice, PremiumQuote?) -> Unit
) {
    val connector = appGraph.googlePlaySubscriptionConnector
    val subscription by connector.offer.collectAsStateWithLifecycle()
    val styles by connector.stylesOffer.collectAsStateWithLifecycle()
    val operation by connector.operation.collectAsStateWithLifecycle()
    val offerRefresh by connector.offerRefresh.collectAsStateWithLifecycle()
    val pending by connector.pendingProducts.collectAsStateWithLifecycle()
    val source = appGraph.premiumAiUsage
    val owner = source.billingIdentity()
    val checkoutScope = rememberCoroutineScope()
    val activity = LocalActivity.current
    val resources = LocalResources.current
    var requesting by remember { mutableStateOf(false) }
    val today by produceState(LocalDate.now(), presentation) {
        while (true) {
            val now = ZonedDateTime.now()
            value = now.toLocalDate()
            val tomorrow = value.plusDays(1).atStartOfDay(now.zone)
            delay(Duration.between(now, tomorrow).toMillis().coerceAtLeast(1L))
        }
    }
    LaunchedEffect(connector, presentation) { connector.loadOffer() }

    val allowance = usage.status?.premiumAiMonthlyMessages
    val offers = subscription.offersFor(allowance)
    val quotes = offers.mapValues { it.value.quote }
    val presenter = appGraph.premiumPresenter
    val period = presenter.selectedPeriod ?: if (Period.ANNUAL in offers) Period.ANNUAL else Period.MONTHLY
    val selected = offers[period]
    val quote = selected?.quote
    val subscriptionLoading = subscription == GooglePlaySubscriptionOfferState.Loading ||
        subscription == GooglePlaySubscriptionOfferState.NotLoaded
    val visible: (() -> Unit)? = onPriceVisible?.let { report ->
        { report(quote, quote?.displayedPrices(quotes)) }
    }
    SideEffect { onSelection(quote) }
    val appOpen = presenter.appOpenOffer
    if (appOpen != null && appOpen.presentation == presentation) {
        val noPremiumPrice = offers.isEmpty() && !subscriptionLoading
        val noStylesPrice = styles is GooglePlayStylesOfferState.Failed || styles == GooglePlayStylesOfferState.Unavailable
        SideEffect {
            appOpen.loadingFailure = if (noPremiumPrice && noStylesPrice) AnalyticsPaywallFailureReason.PRICE else null
        }
    }

    if (activity == null) {
        Text(stringResource(R.string.premium_activity_unavailable), color = MaterialTheme.colorScheme.error)
    }
    PremiumPlans(products, primary, usage) { product, tag ->
        val isStyles = product == GooglePlayProduct.STYLES
        val offer: GooglePlayOffer?
        val details: PremiumOfferDetails?
        val loading: Boolean
        val problem: Int
        if (isStyles) {
            val buy = (styles as? GooglePlayStylesOfferState.Available)?.offer
            offer = buy
            details = buy?.let { stylesOfferDetails(it.formattedPrice, resources) }
            loading = styles == GooglePlayStylesOfferState.Loading || styles == GooglePlayStylesOfferState.NotLoaded
            problem = R.string.premium_styles_unavailable
        } else {
            if (usage.status == null) return@PremiumPlans
            offer = selected
            details = quote?.let { premiumOfferDetails(it, resources, today) }
            loading = subscriptionLoading
            problem = when {
                subscription is GooglePlaySubscriptionOfferState.Available -> R.string.premium_offer_terms_unavailable
                subscription is GooglePlaySubscriptionOfferState.Failed -> R.string.premium_store_unavailable
                else -> R.string.premium_offer_unavailable
            }
        }
        val showPeriods = !isStyles && offers.isNotEmpty() && (allowance == annualOfferMessages || selected == null)
        if (showPeriods) {
            PremiumPeriodOptions(
                quotes, period, enabled = !requesting,
                onSelect = { if (!requesting) presenter.selectedPeriod = it },
                onVisible = visible
            )
        }
        if (!loading && (offer == null || showPeriods && quotes.size < Period.entries.size)) {
            if (!showPeriods) {
                Text(
                    stringResource(problem),
                    modifier = Modifier.testTag("${tag}_offer_unavailable"),
                    color = MaterialTheme.colorScheme.error
                )
            }
            TextButton(
                onClick = {
                    if (connector.offerRefresh.value == null) {
                        if (!isStyles && !showPeriods) usage.retry()
                        connector.loadOffer()
                    }
                },
                enabled = !requesting && offerRefresh == null,
                modifier = Modifier.testTag("${tag}_offer_retry")
            ) {
                if (offerRefresh != null) {
                    CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
                }
                Text(stringResource(if (offerRefresh == null) R.string.premium_retry_offer else R.string.premium_offer_loading))
            }
        }
        when {
            loading -> Row(
                modifier = Modifier.testTag("${tag}_offer_loading"),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
                Text(stringResource(R.string.premium_offer_loading))
            }
            offer != null && details != null -> {
                val canBuy = activity != null && owner != null && !requesting && canLaunch() &&
                    (isStyles || usage.status != null) && !operation.blocks(product, owner, pending)
                val buy = {
                    if (activity != null && owner != null && !requesting && canLaunch() &&
                        presenter.isCurrent(presentation) && source.billingIdentity() == owner &&
                        (isStyles || presenter.selectedPeriod == null || presenter.selectedPeriod == period) &&
                        !connector.operation.value.blocks(product, owner, connector.pendingProducts.value)
                    ) {
                        requesting = true
                        if (isStyles) {
                            onChoice(AnalyticsPaywallChoice.STYLES, null)
                        } else {
                            presenter.selectedPeriod = checkNotNull(quote).period
                            onChoice(AnalyticsPaywallChoice.PREMIUM, quote)
                        }
                        val preparation = purchaseOffer(
                            appGraph, activity, offer, presentation, analyticsSurface, today,
                            draft, owner, allowance
                        ) { checkoutScope.coroutineContext.job.isActive && canLaunch() }
                        checkoutScope.launch {
                            preparation.join()
                            requesting = false
                            val refreshUsage = when (val result = connector.operation.value) {
                                is Operation.Failed -> result.identity == owner && result.failure == Failure.OFFER_CHANGED
                                is Operation.Complete -> result.identity == owner
                                else -> false
                            }
                            if (!isStyles && refreshUsage) usage.retry()
                        }
                    }
                    Unit
                }
                val failure = operation as? Operation.Failed
                val label = if (failure?.product == product && failure.identity == owner &&
                    failure.phase == Phase.PURCHASE_PREPARATION
                ) {
                    stringResource(R.string.premium_retry) + " · " + details.purchaseLabel
                } else details.purchaseLabel
                if (!showPeriods) PremiumPrice(details, tag, visible)
                PremiumPlanPurchase(details, tag, label, product == primary, canBuy, visible, buy)
            }
        }
    }
}

@Composable
internal fun PremiumPlans(
    products: List<GooglePlayProduct>,
    primary: GooglePlayProduct?,
    usage: PremiumUsage,
    content: @Composable (GooglePlayProduct, String) -> Unit
) {
    products.forEachIndexed { index, product ->
        key(product) {
            if (index > 0) HorizontalDivider()
            val isStyles = product == GooglePlayProduct.STYLES
            val tag = if (isStyles) "premium_styles" else "premium"
            Column(
                modifier = Modifier.fillMaxWidth().testTag(if (isStyles) "premium_styles_plan" else "premium_paid_plan"),
                verticalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                val title = when {
                    !isStyles -> R.string.premium_title
                    product == primary -> R.string.premium_styles_lifetime_title
                    else -> R.string.premium_styles_only
                }
                Text(stringResource(title), style = MaterialTheme.typography.titleLarge)
                if (!isStyles) {
                    if (usage.status != null) {
                        val count = usage.status.premiumAiMonthlyMessages
                        Text(
                            if (count != null) pluralStringResource(AiR.plurals.ai_premium_monthly_messages, count, count)
                            else stringResource(R.string.premium_ai_unlimited),
                            modifier = Modifier.testTag("premium_ai_allowance")
                        )
                    } else {
                        PremiumUsageLoading(usage)
                    }
                    if (GooglePlayProduct.STYLES in products) Text(stringResource(R.string.premium_styles_included))
                }
                content(product, tag)
            }
        }
    }
}

@Composable
internal fun PremiumPlanPurchase(
    details: PremiumOfferDetails,
    tag: String,
    label: String,
    primary: Boolean,
    canBuy: Boolean,
    onPriceVisible: (() -> Unit)?,
    buy: () -> Unit
) {
    details.chargeToday?.let { Text(it, modifier = Modifier.observePrice(it, details.formattedPrice, onPriceVisible)) }
    Text(
        details.terms,
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.testTag("${tag}_renewal_terms").observePrice(details.terms, details.formattedPrice, onPriceVisible)
    )
    val button = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("${tag}_purchase")
        .observePrice(label, details.formattedPrice, onPriceVisible)
    if (primary) {
        Button(onClick = buy, enabled = canBuy, modifier = button) {
            Text(label, textAlign = TextAlign.Center)
        }
    } else {
        OutlinedButton(onClick = buy, enabled = canBuy, modifier = button) {
            Text(label, textAlign = TextAlign.Center)
        }
    }
}

@Composable
internal fun Modifier.observePrice(
    text: String,
    formattedPrice: String,
    onVisible: (() -> Unit)?
): Modifier {
    if (!text.contains(formattedPrice)) return this
    var visible by remember { mutableStateOf(false) }
    val report by rememberUpdatedState(onVisible)
    LaunchedEffect(visible, onVisible != null, text) {
        if (visible && report != null) {
            withFrameNanos { }
            if (visible) report?.invoke()
        }
    }
    return onVisibilityChanged(minFractionVisible = 0.9f) { visible = it }
}

@Composable
internal fun PremiumPrice(details: PremiumOfferDetails, tag: String, onVisible: (() -> Unit)?) {
    Text(
        details.price,
        style = MaterialTheme.typography.titleMedium,
        modifier = Modifier.testTag("${tag}_price").observePrice(details.price, details.formattedPrice, onVisible)
    )
}

private fun purchaseOffer(
    appGraph: AppGraph,
    activity: Activity,
    offer: GooglePlayOffer,
    presentation: AnalyticsPaywallPresentation,
    analyticsSurface: AnalyticsSurface?,
    today: LocalDate,
    draft: StylePreviewDraft?,
    owner: GoogleBillingIdentity,
    allowance: Int?,
    isSheetActive: () -> Boolean
): Job = appGraph.googlePlaySubscriptionConnector.purchase(
    activity = activity,
    displayedOffer = offer,
    premiumAiMonthlyMessages = allowance,
    analyticsSurface = analyticsSurface,
    presentation = presentation,
    isAlreadyCovered = when (offer.product) {
        GooglePlayProduct.STYLES -> ::hasStyleAccess
        GooglePlayProduct.PREMIUM -> ::hasPremiumAccess
    },
    draft = draft,
    canLaunch = { preparedOwner ->
        isSheetActive() && preparedOwner == owner && appGraph.premiumAiUsage.billingIdentity() == owner &&
            appGraph.premiumPresenter.isCurrent(presentation) &&
            (offer.product != GooglePlayProduct.PREMIUM || today == LocalDate.now())
    }
)

private fun PremiumAiUsage.billingIdentity(): GoogleBillingIdentity? =
    settings.value.billingIdentity(configuration.value.apiBaseUrl)

private fun CloudSettings.billingIdentity(apiBaseUrl: String): GoogleBillingIdentity? {
    if (cloudState != CloudAccountState.GUEST && cloudState != CloudAccountState.LINKED) return null
    return linkedUserId?.let { GoogleBillingIdentity(apiBaseUrl, it) }
}

private fun Operation.blocks(
    product: GooglePlayProduct,
    owner: GoogleBillingIdentity,
    pending: Set<GooglePlayPendingProduct>
): Boolean {
    if (pending.any { it.identity == owner && it.product == product }) return true
    return when (this) {
        Operation.Loading -> true
        is Operation.Purchasing -> identity == owner
        is Operation.Verifying -> identity == owner && this.product == product
        is Operation.Pending -> identity == owner && this.product == product
        is Operation.Failed -> identity == owner && this.product == product && phase == Phase.PURCHASE_RECOVERY &&
            (failure == Failure.VERIFICATION_FAILED || failure == Failure.LOCAL_STORAGE_FAILED ||
                failure == Failure.ENTITLEMENT_NOT_GRANTED)
        else -> false
    }
}

@Composable
internal fun PremiumBillingActions(connector: GooglePlaySubscriptionConnector, analyticsSurface: AnalyticsSurface?) {
    val appGraph = (LocalContext.current.applicationContext as FlashcardsApplication).appGraph
    val style by appGraph.stylePreview.state.collectAsStateWithLifecycle()
    val configuration by appGraph.premiumAiUsage.configuration.collectAsStateWithLifecycle()
    val usage = rememberPremiumUsage(appGraph.premiumAiUsage, null, style.entitlement)
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        PremiumUsageSummary(usage)
        if (configuration.mode == CloudServiceConfigurationMode.OFFICIAL) {
            PremiumBillingActions(
                connector, analyticsSurface, appGraph.premiumAiUsage, style.entitlement, usage,
                presentation = null, onRefreshEntitlement = connector::refreshEntitlement
            )
        }
    }
}

@Composable
internal fun PremiumBillingActions(
    connector: GooglePlaySubscriptionConnector,
    analyticsSurface: AnalyticsSurface?,
    source: PremiumAiUsage,
    entitlement: CloudEntitlement?,
    usage: PremiumUsage,
    presentation: AnalyticsPaywallPresentation?,
    onRefreshEntitlement: () -> Job?
) {
    val operation by connector.operation.collectAsStateWithLifecycle()
    val offerRefresh by connector.offerRefresh.collectAsStateWithLifecycle()
    val pending by connector.pendingProducts.collectAsStateWithLifecycle()
    val settings = source.settings.collectAsStateWithLifecycle().value
    val configuration = source.configuration.collectAsStateWithLifecycle().value
    val identity = settings.billingIdentity(configuration.apiBaseUrl)
    val (awaiting, unsettled) = pending.filter { it.identity == identity }.partition { it.awaitingPayment }
    val state = operation
    val scope = rememberCoroutineScope()
    var request by remember(identity) { mutableStateOf<Job?>(null) }
    val busy = request != null || state == Operation.Loading || state is Operation.Purchasing && state.identity == identity ||
        state is Operation.Verifying && state.identity == identity
    fun runAction(action: () -> Job?) {
        if (request != null || connector.operation.value !== state || source.billingIdentity() != identity) return
        val job = action() ?: return
        request = job
        scope.launch {
            job.join()
            request = null
        }
    }
    val message = billingOperationMessage(state, identity, entitlement).takeUnless {
        state is Operation.Failed && unsettled.any { it.failure == state }
    }
    if (message != null) {
        if (state is Operation.Failed && state.product != null) {
            BillingProductTitle(state.product)
        }
        Text(
            text = stringResource(message),
            color = if (state is Operation.Failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.testTag("premium_billing_status")
        )
        val reloadingOffer = state is Operation.Failed && state.failure == Failure.OFFER_CHANGED && offerRefresh != null
        if (busy || reloadingOffer) CircularProgressIndicator(modifier = Modifier.testTag("premium_billing_loading"))
        if (state is Operation.Failed &&
            (state.phase != Phase.PURCHASE_PREPARATION || state.failure == Failure.OFFER_CHANGED)
        ) {
            TextButton(
                onClick = {
                    runAction {
                        when {
                            state.failure == Failure.OFFER_CHANGED -> connector.loadOffer()
                            state.phase == Phase.ENTITLEMENT -> onRefreshEntitlement()
                            else -> connector.resume()
                        }
                    }
                },
                enabled = !busy && !reloadingOffer,
                modifier = Modifier.fillMaxWidth().testTag("premium_billing_retry")
            ) { Text(stringResource(R.string.premium_retry)) }
        }
    }
    for (payment in unsettled) {
        val tag = if (payment.product == GooglePlayProduct.STYLES) "premium_styles" else "premium"
        val error = payment.failure?.let { billingOperationMessage(it, identity, entitlement) }
        BillingProductTitle(payment.product)
        if (error != null) {
            Text(
                stringResource(error),
                color = MaterialTheme.colorScheme.error,
                modifier = Modifier.testTag("${tag}_verification_status")
            )
        }
        TextButton(
            onClick = { runAction { connector.retryVerification(payment) } },
            enabled = !busy,
            modifier = Modifier.fillMaxWidth().testTag("${tag}_verification_retry")
        ) { Text(stringResource(if (error == null) R.string.premium_pending_refresh else R.string.premium_retry)) }
    }
    if (awaiting.isNotEmpty()) {
        for (payment in awaiting) {
            val styles = payment.product == GooglePlayProduct.STYLES
            Text(
                text = stringResource(if (styles) R.string.premium_styles_pending else R.string.premium_billing_pending),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.testTag(if (styles) "premium_styles_pending" else "premium_billing_pending")
            )
        }
        TextButton(
            onClick = { runAction(connector::resume) },
            enabled = !busy,
            modifier = Modifier.fillMaxWidth().testTag("premium_pending_refresh")
        ) { Text(stringResource(R.string.premium_pending_refresh)) }
    }
    // Loading the allowance can replace the disconnected workspace with its first cloud guest.
    val initializingGuest = settings.cloudState == CloudAccountState.DISCONNECTED && usage.status == null && !usage.failed
    PremiumRestore(enabled = !busy && !initializingGuest) {
        runAction { connector.restore(analyticsSurface, settings, configuration.apiBaseUrl, presentation) }
    }
}

@Composable
internal fun PremiumRestore(enabled: Boolean, onRestore: () -> Unit) {
    TextButton(
        onClick = onRestore,
        enabled = enabled,
        modifier = Modifier.fillMaxWidth().testTag("premium_restore")
    ) { Text(stringResource(R.string.premium_restore)) }
}

@Composable
private fun BillingProductTitle(product: GooglePlayProduct) {
    Text(
        stringResource(if (product == GooglePlayProduct.STYLES) R.string.premium_styles_lifetime_title else R.string.premium_title),
        style = MaterialTheme.typography.titleSmall
    )
}

private fun billingOperationMessage(
    state: Operation,
    identity: GoogleBillingIdentity?,
    entitlement: CloudEntitlement?
): Int? = when (state) {
    Operation.Idle -> null
    Operation.Loading -> R.string.premium_billing_loading
    is Operation.Purchasing -> R.string.premium_billing_purchasing.takeIf { state.identity == identity }
    is Operation.Pending -> null
    is Operation.Verifying -> R.string.premium_billing_verifying.takeIf { state.identity == identity }
    is Operation.Complete -> when {
        state.identity != identity -> null
        state.product == GooglePlayProduct.STYLES && state.entitlement.ownsStyles == true &&
            entitlement?.ownsStyles == true && hasStyleAccess(entitlement) -> R.string.premium_styles_active
        state.product == GooglePlayProduct.PREMIUM && state.entitlement.hasPremiumAi == true &&
            entitlement?.hasPremiumAi == true && hasPremiumAccess(entitlement) -> R.string.premium_billing_complete
        else -> null
    }
    Operation.NothingToRestore -> R.string.premium_no_purchases_to_restore
    is Operation.Failed -> when {
        state.identity != null && state.identity != identity -> null
        state.failure == Failure.OFFER_CHANGED -> R.string.premium_purchase_offer_changed
        state.failure == Failure.IDENTITY_CHANGED -> R.string.premium_purchase_account_changed
        state.phase == Phase.ENTITLEMENT -> R.string.premium_entitlement_refresh_failed
        state.phase == Phase.PURCHASE_PREPARATION -> R.string.premium_purchase_preparation_failed
        state.failure == Failure.STORE_UNAVAILABLE -> R.string.premium_store_unavailable
        state.failure == Failure.VERIFICATION_FAILED -> R.string.premium_verification_failed
        state.failure == Failure.LOCAL_STORAGE_FAILED -> R.string.premium_storage_failed
        state.failure == Failure.ENTITLEMENT_NOT_GRANTED -> R.string.premium_purchase_access_missing
        else -> R.string.premium_purchase_failed
    }
}

@Composable
internal fun PremiumLegalLinks(onOpen: (String) -> Unit) {
    val termsUrl = stringResource(SettingsR.string.flashcards_terms_of_service_url)
    val privacyUrl = stringResource(SettingsR.string.flashcards_privacy_policy_url)
    FlowRow(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center) {
        TextButton(
            onClick = { onOpen(termsUrl) },
            modifier = Modifier.testTag("premium_terms")
        ) { Text(stringResource(R.string.premium_terms)) }
        TextButton(
            onClick = { onOpen(privacyUrl) },
            modifier = Modifier.testTag("premium_privacy")
        ) { Text(stringResource(R.string.premium_privacy)) }
    }
}
