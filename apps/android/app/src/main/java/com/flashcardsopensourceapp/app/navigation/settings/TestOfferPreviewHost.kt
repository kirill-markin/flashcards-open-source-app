package com.flashcardsopensourceapp.app.navigation.settings

import android.os.SystemClock
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material3.AlertDialog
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
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.unit.dp
import com.flashcardsopensourceapp.app.R
import com.flashcardsopensourceapp.app.StudyPremiumHint
import com.flashcardsopensourceapp.app.StudyResultActions
import com.flashcardsopensourceapp.app.premium.PremiumExample
import com.flashcardsopensourceapp.app.premium.PremiumManage
import com.flashcardsopensourceapp.app.premium.PremiumPeriodOptions
import com.flashcardsopensourceapp.app.premium.PremiumPlanPurchase
import com.flashcardsopensourceapp.app.premium.PremiumPlans
import com.flashcardsopensourceapp.app.premium.PremiumPrice
import com.flashcardsopensourceapp.app.premium.PremiumReason
import com.flashcardsopensourceapp.app.premium.PremiumRestore
import com.flashcardsopensourceapp.app.premium.PremiumSheetBody
import com.flashcardsopensourceapp.app.premium.PremiumUsage
import com.flashcardsopensourceapp.app.premium.PremiumUsageSummary
import com.flashcardsopensourceapp.app.premium.StyleSelection
import com.flashcardsopensourceapp.app.premium.StyleSummary
import com.flashcardsopensourceapp.app.premium.premiumOfferDetails
import com.flashcardsopensourceapp.app.premium.premiumOfferProducts
import com.flashcardsopensourceapp.app.premium.premiumSheetTag
import com.flashcardsopensourceapp.app.premium.previewDurationMillis
import com.flashcardsopensourceapp.app.premium.secondsLeft
import com.flashcardsopensourceapp.app.premium.stylesOfferDetails
import com.flashcardsopensourceapp.app.store.PremiumQuote
import com.flashcardsopensourceapp.app.store.annualOfferMessages
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallEntryPoint as Entry
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPurchaseOfferType
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSubscriptionPeriod as Period
import com.flashcardsopensourceapp.data.local.appicon.AppIcon
import com.flashcardsopensourceapp.data.local.cloud.remote.billing.GooglePlayProduct
import com.flashcardsopensourceapp.data.local.model.ai.AiUsageStatus
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlementStatus
import com.flashcardsopensourceapp.data.local.model.sync.AccentTextColor
import com.flashcardsopensourceapp.data.local.model.sync.defaultAccountPreferences
import com.flashcardsopensourceapp.feature.ai.input.TestAiComposer
import com.flashcardsopensourceapp.feature.settings.R as SettingsR
import com.flashcardsopensourceapp.feature.settings.SettingsStylePreviewPanel
import com.flashcardsopensourceapp.feature.settings.TestOfferPreview as Scenario
import com.flashcardsopensourceapp.feature.settings.TestPreviewGroup
import com.flashcardsopensourceapp.feature.settings.subscription.TestSubscriptionRoute
import com.flashcardsopensourceapp.feature.settings.theme.ThemeChoice
import java.text.NumberFormat
import java.time.ZoneOffset
import java.time.ZonedDateTime
import java.util.Currency
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow

private val sampleStyle = StyleSelection(
    theme = ThemeChoice.LIGHT,
    accentColor = "#A78BFA",
    accentTextColor = AccentTextColor.AUTOMATIC,
    reviewReactionAnimationsEnabled = true,
    aiChatComposerSuggestionsEnabled = true,
    appIcon = AppIcon.DEFAULT
)

private val Scenario.isLimit: Boolean
    get() = this == Scenario.GUEST_LIMIT || this == Scenario.FREE_LIMIT || this == Scenario.PREMIUM_LIMIT

private val Scenario.hasContext: Boolean
    get() = group == TestPreviewGroup.AI_CHAT || this == Scenario.ACTIVE_STYLE || this == Scenario.EXPIRED_STYLE

private fun sampleUsage(scenario: Scenario, now: ZonedDateTime, plan: String): PremiumUsage {
    val premium = scenario == Scenario.PREMIUM_LIMIT || scenario == Scenario.SUBSCRIPTION
    val guest = scenario == Scenario.GUEST_LIMIT
    val allowance = when {
        guest -> 3L
        premium -> annualOfferMessages.toLong()
        else -> 7L
    }
    val used = when {
        scenario.isLimit -> allowance
        scenario == Scenario.ONE_LEFT -> allowance - 1
        premium -> 42L
        else -> 1L
    }
    val access = when {
        premium -> CloudEntitlement(
            tierRank = 20, tierDisplayName = plan, status = CloudEntitlementStatus.ACTIVE,
            untilMillis = now.plusDays(14).toInstant().toEpochMilli(), isTrial = false, willRenew = true,
            ownsStyles = false, hasPremiumAi = true
        )
        scenario == Scenario.STYLES_UPGRADE -> CloudEntitlement(
            tierRank = 20, tierDisplayName = plan, status = CloudEntitlementStatus.ACTIVE,
            untilMillis = null, isTrial = false, willRenew = false, ownsStyles = true, hasPremiumAi = false
        )
        else -> null
    }
    val reset = now.withZoneSameInstant(ZoneOffset.UTC).toLocalDate().withDayOfMonth(1).plusMonths(1)
    val status = AiUsageStatus(
        monthEndsAtMillis = reset.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli(),
        remainingMessages = allowance - used,
        ownKeyMessages = 0,
        premiumAiMonthlyMessages = annualOfferMessages,
        usedMessages = used,
        entitlement = access,
        canContinueWithFreeAccount = guest
    )
    return PremiumUsage(status = status, failed = false, retry = {})
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun TestOfferPreviewHost(scenario: Scenario, onDismiss: () -> Unit) {
    val now = remember { ZonedDateTime.now() }
    val plan = stringResource(if (scenario == Scenario.STYLES_UPGRADE) SettingsR.string.settings_test_styles else R.string.premium_title)
    val usage = remember(scenario, now, plan) { sampleUsage(scenario, now, plan) }
    var showOffer by rememberSaveable(scenario) {
        mutableStateOf(scenario.isLimit || !scenario.hasContext && scenario != Scenario.SUBSCRIPTION)
    }
    var notice by remember { mutableStateOf<Int?>(null) }
    val explain = { notice = SettingsR.string.settings_test_notice }
    val dismiss = {
        if (showOffer && scenario.hasContext) showOffer = false else onDismiss()
    }

    val deadline = rememberSaveable { SystemClock.elapsedRealtime() + previewDurationMillis }
    key(showOffer) {
        ModalBottomSheet(
            onDismissRequest = dismiss,
            sheetState = rememberBottomSheetState(
                initialValue = SheetValue.Hidden,
                enabledValues = setOf(SheetValue.Hidden, SheetValue.Expanded)
            ),
            modifier = Modifier.semantics { testTagsAsResourceId = true }
                .testTag(if (showOffer) premiumSheetTag else "test_preview_context")
        ) {
            when {
                showOffer -> TestOffer(
                    scenario, usage, now, dismiss, explain,
                    onPurchase = { notice = R.string.premium_preview_purchase_notice }
                )
                scenario == Scenario.SUBSCRIPTION -> TestSubscriptionRoute(
                    entitlement = checkNotNull(usage.status?.entitlement),
                    onManageSubscription = explain,
                    billingActions = {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            PremiumUsageSummary(usage)
                            PremiumRestore(enabled = true, onRestore = explain)
                        }
                    },
                    onBack = dismiss
                )
                else -> TestOfferContext(scenario, deadline, { showOffer = true }, explain, dismiss)
            }
        }
    }

    notice?.let { message ->
        AlertDialog(
            onDismissRequest = { notice = null },
            title = { Text(stringResource(SettingsR.string.settings_test_title)) },
            text = { Text(stringResource(message)) },
            confirmButton = {
                TextButton(onClick = { notice = null }, modifier = Modifier.testTag("test_preview_ok")) {
                    Text(stringResource(android.R.string.ok))
                }
            },
            modifier = Modifier.semantics { testTagsAsResourceId = true }.testTag(
                if (message == R.string.premium_preview_purchase_notice) "premium_preview_purchase_notice" else "test_preview_notice"
            )
        )
    }
}

@Composable
private fun TestOfferContext(
    scenario: Scenario,
    deadline: Long,
    onOffer: () -> Unit,
    explain: () -> Unit,
    dismiss: () -> Unit
) {
    Column(
        modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(stringResource(scenario.group.title), Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
            IconButton(onClick = dismiss, modifier = Modifier.testTag("test_preview_close")) {
                Icon(Icons.Outlined.Close, contentDescription = stringResource(SettingsR.string.settings_accent_close))
            }
        }
        when (scenario) {
            Scenario.CARDS_CREATED -> {
                StudyResultActions(count = 5, onReview = explain)
                StudyPremiumHint(limit = annualOfferMessages, modifier = Modifier, onClick = onOffer)
            }
            Scenario.ACTIVE_STYLE, Scenario.EXPIRED_STYLE -> TestStylePreview(scenario, deadline, onOffer, dismiss)
            else -> TestAiComposer(
                draft = stringResource(SettingsR.string.settings_test_draft),
                remaining = if (scenario.isLimit) 0 else 1,
                isLinked = scenario != Scenario.GUEST_LIMIT,
                onViewPremium = onOffer,
                onSend = if (scenario.isLimit) onOffer else explain
            )
        }
    }
}

@Composable
private fun TestStylePreview(scenario: Scenario, deadline: Long, onKeep: () -> Unit, onReset: () -> Unit) {
    val remaining = remember { MutableStateFlow(secondsLeft(deadline - SystemClock.elapsedRealtime())) }
    var active by remember { mutableStateOf(scenario == Scenario.ACTIVE_STYLE && remaining.value > 0) }
    LaunchedEffect(deadline) {
        while (active) {
            val left = (deadline - SystemClock.elapsedRealtime()).coerceAtLeast(0)
            remaining.value = secondsLeft(left)
            active = left > 0
            if (active) delay(minOf(left, 1_000L))
        }
    }
    SettingsStylePreviewPanel(
        remainingSeconds = remaining.takeIf { active },
        lastSelection = lastStyleSelection(sampleStyle),
        onKeep = onKeep,
        onReset = onReset
    )
    if (active) {
        PremiumExample(sampleStyle, defaultAccountPreferences())
        StyleSummary(sampleStyle)
    }
}

@Composable
private fun TestOffer(
    scenario: Scenario,
    usage: PremiumUsage,
    now: ZonedDateTime,
    dismiss: () -> Unit,
    explain: () -> Unit,
    onPurchase: () -> Unit
) {
    val styles = scenario.group == TestPreviewGroup.STYLES
    val reason = when {
        styles -> PremiumReason.Feature(Entry.THEME)
        scenario.isLimit -> PremiumReason.OfferPreview(Entry.AI_LIMIT)
        scenario == Scenario.ONE_LEFT -> PremiumReason.OfferPreview(Entry.AI_LOW_BALANCE)
        scenario == Scenario.CARDS_CREATED -> PremiumReason.OfferPreview(Entry.CHAT_RESULT)
        else -> PremiumReason.OfferPreview(Entry.SUBSCRIPTION_SETTINGS)
    }
    val products = if (scenario == Scenario.PREMIUM_LIMIT) emptyList() else premiumOfferProducts(reason, usage.status?.entitlement)
    val resources = LocalResources.current
    val usd = NumberFormat.getCurrencyInstance(resources.configuration.locales[0]).apply {
        currency = Currency.getInstance("USD")
        minimumFractionDigits = 2
        maximumFractionDigits = 2
    }
    val type = if (scenario == Scenario.WITHOUT_TRIAL) AnalyticsPurchaseOfferType.STANDARD
        else AnalyticsPurchaseOfferType.FREE_TRIAL
    val quotes = mapOf(
        Period.ANNUAL to PremiumQuote(Period.ANNUAL, type, usd.format(31.99), 31_990_000L, "USD"),
        Period.MONTHLY to PremiumQuote(Period.MONTHLY, AnalyticsPurchaseOfferType.STANDARD, usd.format(6.99), 6_990_000L, "USD")
    )
    var period by rememberSaveable(scenario) { mutableStateOf(Period.ANNUAL) }
    PremiumSheetBody(
        reason = reason,
        products = products,
        entitlement = usage.status?.entitlement,
        usage = usage,
        selection = sampleStyle.takeIf { styles },
        accountPreferences = defaultAccountPreferences(),
        showStatus = false,
        showSignIn = scenario == Scenario.GUEST_LIMIT,
        draftExcerpt = if (scenario.isLimit) stringResource(SettingsR.string.settings_test_draft) else null,
        keyEditor = null,
        dismiss = dismiss,
        onContinueFree = dismiss,
        onOpenSignIn = explain,
        onEditKey = explain,
        onOpenMcp = explain,
        onOpenLegal = { explain() },
        plans = { primary, onSwitch ->
            val stylesPrice = usd.format(9.99)
            PremiumPlans(products, primary, stylesPrice, null, onSwitch) { product, tag ->
                val details = when (product) {
                    GooglePlayProduct.PREMIUM -> {
                        PremiumPeriodOptions(quotes, period, true, { period = it }, null)
                        premiumOfferDetails(quotes.getValue(period), resources, now.toLocalDate())
                    }
                    GooglePlayProduct.STYLES -> stylesOfferDetails(stylesPrice, resources)
                }
                if (product == GooglePlayProduct.STYLES) PremiumPrice(details, tag, null)
                PremiumPlanPurchase(details, tag, details.purchaseLabel, product == primary, true, null, onPurchase)
            }
        },
        billing = {
            Column {
                PremiumRestore(enabled = true, onRestore = explain)
                PremiumManage(onManage = explain)
            }
        }
    )
}
