package com.flashcardsopensourceapp.app.premium

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallEntryPoint
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallPresentation
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewPaywallTrigger
import com.flashcardsopensourceapp.data.local.model.ai.AiUsageStatus
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.canUseLocalPremiumFeatures
import com.flashcardsopensourceapp.data.local.model.cloud.hasPremiumAccess
import com.flashcardsopensourceapp.data.local.model.cloud.hasStyleAccess
import com.flashcardsopensourceapp.feature.ai.runtime.errors.AiAlertState
import java.util.UUID

internal const val premiumOfferContentVersion = "premium-styles-v1"

internal fun premiumPresentation(entryPoint: AnalyticsPaywallEntryPoint): AnalyticsPaywallPresentation =
    AnalyticsPaywallPresentation(UUID.randomUUID().toString(), entryPoint, premiumOfferContentVersion)

internal val AnalyticsPaywallPresentation.isPaymentPath: Boolean
    get() = contentVersion == premiumOfferContentVersion && when (entryPoint) {
        AnalyticsPaywallEntryPoint.SUBSCRIPTION_SETTINGS,
        AnalyticsPaywallEntryPoint.AI_LIMIT,
        AnalyticsPaywallEntryPoint.APP_OPEN,
        AnalyticsPaywallEntryPoint.CHAT_RESULT,
        AnalyticsPaywallEntryPoint.THEME,
        AnalyticsPaywallEntryPoint.ACCENT_COLOR,
        AnalyticsPaywallEntryPoint.ACCENT_TEXT_COLOR,
        AnalyticsPaywallEntryPoint.REVIEW_ANIMATIONS,
        AnalyticsPaywallEntryPoint.AI_CHAT_SUGGESTIONS,
        AnalyticsPaywallEntryPoint.APP_ICON -> true
        AnalyticsPaywallEntryPoint.REVIEW, AnalyticsPaywallEntryPoint.AI_LOW_BALANCE -> false
    }

internal sealed interface PremiumReason {
    val paywallEntryPoint: AnalyticsPaywallEntryPoint?

    data class OfferPreview(override val paywallEntryPoint: AnalyticsPaywallEntryPoint) : PremiumReason
    data object TestOfferPreview : PremiumReason {
        override val paywallEntryPoint: AnalyticsPaywallEntryPoint? = null
    }
    data class Feature(override val paywallEntryPoint: AnalyticsPaywallEntryPoint) : PremiumReason
    data object AiLimitPreview : PremiumReason {
        override val paywallEntryPoint: AnalyticsPaywallEntryPoint? = null
    }
    data class AiLimit(val refusal: AiAlertState.AiLimitReached) : PremiumReason {
        override val paywallEntryPoint: AnalyticsPaywallEntryPoint = AnalyticsPaywallEntryPoint.AI_LIMIT
    }
}

internal val PremiumReason.isAiOnly: Boolean
    get() = this == PremiumReason.AiLimitPreview || paywallEntryPoint == AnalyticsPaywallEntryPoint.AI_LIMIT ||
        paywallEntryPoint == AnalyticsPaywallEntryPoint.AI_LOW_BALANCE

internal enum class PremiumResult {
    ACCESS_GRANTED,
    DISMISSED
}

internal class PremiumPresenter(private val accountIdentityProvider: () -> String?) {
    var reason: PremiumReason? by mutableStateOf(null)
        private set
    var presentation: AnalyticsPaywallPresentation? by mutableStateOf(null)
        private set
    var entitlement: CloudEntitlement? by mutableStateOf(null)
        private set
    private var hasReportedOpened = false
    var hasReportedShown: Boolean = false
        private set
    val reviewTrigger: AnalyticsReviewPaywallTrigger? = null
    val reviewPromptConfigVersion: String? = null
    var appOpenOffer: ReservedOffer? by mutableStateOf(null)
        private set
    private var releaseUnshown: ((ReservedOffer) -> Unit)? = null
    var presentationIdentity: String? = null
        private set
    private var identity: CloudSettings? = null
    private var onFeatureResult: ((PremiumResult) -> Unit)? = null
    private var confirmedAiLimit = false

    fun updateIdentity(settings: CloudSettings) {
        val previous = identity
        identity = settings
        if (previous == null) return
        val isNewGuest = previous.linkedUserId == null && settings.cloudState == CloudAccountState.GUEST &&
            previous.installationId == settings.installationId
        if (isNewGuest) {
            presentationIdentity = accountIdentityProvider()
        }
        if (!isNewGuest && (previous.linkedUserId != settings.linkedUserId ||
                previous.cloudState != settings.cloudState || previous.installationId != settings.installationId)
        ) {
            dismiss()
            entitlement = null
        }
    }

    fun showOfferPreview(paywallEntryPoint: AnalyticsPaywallEntryPoint?) {
        if (paywallEntryPoint == null) {
            dismiss()
            reason = PremiumReason.TestOfferPreview
        } else {
            showOffer(premiumPresentation(paywallEntryPoint))
        }
    }

    fun showOffer(offer: AnalyticsPaywallPresentation) {
        require(offer.contentVersion == premiumOfferContentVersion) { "Unexpected Premium offer version." }
        dismiss()
        presentationIdentity = accountIdentityProvider()
        presentation = offer
        reason = PremiumReason.OfferPreview(offer.entryPoint)
    }

    fun showAppOpen(offer: ReservedOffer, release: (ReservedOffer) -> Unit) {
        showOffer(offer.presentation)
        appOpenOffer = offer
        releaseUnshown = release
    }

    fun cancelUnshownAppOpen() {
        if (appOpenOffer != null) dismiss()
    }

    fun showAiLimitPreview() {
        dismiss()
        reason = PremiumReason.AiLimitPreview
    }

    fun showAiLimit(refusal: AiAlertState.AiLimitReached) {
        dismiss()
        presentationIdentity = accountIdentityProvider()
        presentation = premiumPresentation(AnalyticsPaywallEntryPoint.AI_LIMIT)
        reason = PremiumReason.AiLimit(refusal = refusal)
    }

    fun requestFeature(paywallEntryPoint: AnalyticsPaywallEntryPoint, onResult: (PremiumResult) -> Unit) {
        dismiss()
        // Local features fail open while access is unknown; AI always waits for the server.
        if (canUseLocalPremiumFeatures(entitlement = entitlement)) {
            onResult(PremiumResult.ACCESS_GRANTED)
            return
        }
        onFeatureResult = onResult
        presentationIdentity = accountIdentityProvider()
        presentation = premiumPresentation(paywallEntryPoint)
        reason = PremiumReason.Feature(paywallEntryPoint = paywallEntryPoint)
    }

    fun updateEntitlement(value: CloudEntitlement?) {
        if (value == null) return
        val before = entitlement
        entitlement = value
        val gainedAi = before?.hasPremiumAi == false && value.hasPremiumAi == true && hasPremiumAccess(value)
        val returnToAction = when (val current = reason) {
            is PremiumReason.Feature -> hasStyleAccess(value)
            is PremiumReason.OfferPreview -> current.isAiOnly && gainedAi
            is PremiumReason.AiLimit, PremiumReason.TestOfferPreview, PremiumReason.AiLimitPreview, null -> false
        }
        if (returnToAction) finish(result = PremiumResult.ACCESS_GRANTED)
    }

    fun completeOffer(value: AnalyticsPaywallPresentation, access: CloudEntitlement) {
        val current = reason as? PremiumReason.OfferPreview ?: return
        if (current.isAiOnly || !isCurrent(value)) return
        entitlement = access
        finish(PremiumResult.ACCESS_GRANTED)
    }

    fun updateAiLimitUsage(value: AnalyticsPaywallPresentation, usage: AiUsageStatus) {
        if (reason !is PremiumReason.AiLimit || !isCurrent(value)) return
        // A corrected Premium flag alone cannot tell us whether another message will be accepted.
        if (usage.remainingMessages == 0L) confirmedAiLimit = true
        else if (confirmedAiLimit) finish(PremiumResult.ACCESS_GRANTED)
    }

    fun isCurrent(value: AnalyticsPaywallPresentation): Boolean =
        presentation == value && presentationIdentity != null && presentationIdentity == accountIdentityProvider()

    fun claimPaywallOpen(value: AnalyticsPaywallPresentation): Boolean {
        if (hasReportedOpened || !value.isPaymentPath || !isCurrent(value)) return false
        hasReportedOpened = true
        return true
    }

    fun markVisible(presentationId: String) {
        check(presentation?.id == presentationId) { "Paywall presentation changed before visibility recording." }
        appOpenOffer = null
        releaseUnshown = null
        hasReportedShown = true
    }

    fun dismiss() {
        finish(result = PremiumResult.DISMISSED)
    }

    private fun finish(result: PremiumResult) {
        val continuation = onFeatureResult
        onFeatureResult = null
        reason = null
        presentation = null
        hasReportedOpened = false
        hasReportedShown = false
        confirmedAiLimit = false
        presentationIdentity = null
        appOpenOffer?.let { releaseUnshown?.invoke(it) }
        appOpenOffer = null
        releaseUnshown = null
        continuation?.invoke(result)
    }
}
