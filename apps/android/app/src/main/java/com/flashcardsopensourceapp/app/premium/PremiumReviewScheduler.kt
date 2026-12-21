package com.flashcardsopensourceapp.app.premium

import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsNetworkState
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsNetworkStateProvider
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallEntryPoint
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallFailureReason as Failure
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallPresentation
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallSkipReason as Skip
import com.flashcardsopensourceapp.data.local.ai.diagnostics.AiChatDiagnosticsLogger
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.model.cloud.AccountDeletionState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlementStatus
import com.flashcardsopensourceapp.data.local.model.cloud.CloudPaywallClaim
import com.flashcardsopensourceapp.data.local.model.cloud.CloudPaywallImpression
import com.flashcardsopensourceapp.data.local.model.cloud.CloudPaywallState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudPaywallTrigger
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfigurationMode
import com.flashcardsopensourceapp.data.local.model.cloud.hasStyleAccess
import com.flashcardsopensourceapp.data.local.repository.billing.LocalPaywallRepository
import com.flashcardsopensourceapp.data.local.repository.billing.PaywallClaimResult
import com.flashcardsopensourceapp.data.local.repository.billing.PaywallReservation
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.launch

private val offerCooldown = Duration.ofHours(168)

internal class ReservedOffer(
    val presentation: AnalyticsPaywallPresentation,
    val identity: String,
    val reservation: PaywallReservation
) {
    // A retry or the other product can still show prices. Report an error only if the sheet closes unshown.
    var loadingFailure: Failure? = null

    suspend fun awaitExpiry() {
        delay(Duration.between(Instant.now(), reservation.expiresAt).toMillis().coerceAtLeast(0L))
    }
}

internal fun CloudEntitlement.isFreeForAutomaticOffer(): Boolean =
    tierRank == 10 && status == CloudEntitlementStatus.NONE && !isTrial &&
        ownsStyles == false && hasPremiumAi == false

private data class AppOpenAttempt(
    val offer: AnalyticsPaywallPresentation,
    val identity: String?,
    val analyticsGeneration: String?
)

internal sealed interface OfferCheck {
    data class Ready(val state: CloudPaywallState) : OfferCheck
    sealed interface Blocked : OfferCheck
    data class Skipped(val reason: Skip) : Blocked
    data class Failed(val reason: Failure) : Blocked
}

internal fun CloudEntitlement.accessBlock(): OfferCheck.Skipped? = when {
    isFreeForAutomaticOffer() -> null
    hasStyleAccess(this) || ownsStyles == true || hasPremiumAi == true -> OfferCheck.Skipped(Skip.ACCESS)
    else -> OfferCheck.Skipped(Skip.NOT_READY)
}

internal class PremiumReviewScheduler(
    private val repository: LocalPaywallRepository,
    private val preferencesStore: CloudPreferencesStore,
    private val network: AnalyticsNetworkStateProvider,
    private val analytics: Analytics,
    private val presenter: PremiumPresenter,
    private val appScope: CoroutineScope
) {
    private var appOpenAttempt: AppOpenAttempt? = null
    private var pendingAppOpenReports: MutableList<() -> Unit>? = mutableListOf()
    val isAppAvailable: Boolean get() = appUnavailableReason == null
    var appUnavailableReason: Skip? = Skip.NOT_READY
        set(value) {
            field = value
            if (value != null) cancelPending(OfferCheck.Skipped(value))
        }
    var isReviewSurfaceBusy: Boolean = true
        set(value) {
            field = value
            hasReviewSurface = true
            if (value) cancelPending(OfferCheck.Skipped(Skip.REVIEW_ACTIVE))
            if (awaitingFirstSurface) finishAppOpen()
        }
    private var hasReviewSurface = false
    private var awaitingFirstSurface = false
    var isStoreReviewInProgress: Boolean = false
        set(value) {
            field = value
            if (value) skipAppOpen(Skip.OTHER_PROMPT)
        }
    private var launchOpen = false
    var hasCurrentChatResult = false
        set(value) {
            field = value
            if (value) skipAppOpen(Skip.OTHER_PROMPT)
        }
    private var prepared: ReservedOffer? = null
    private val synchronizationRequests = Channel<Unit>(Channel.CONFLATED)

    init {
        appScope.launch {
            synchronizationRequests.receiveAsFlow().collect {
                try {
                    repository.synchronize()
                } catch (error: CancellationException) {
                    throw error
                } catch (error: Exception) {
                    reportFailure("paywall_state_sync_failed", error)
                }
            }
        }
    }

    // Race ordinary startup without holding the splash or waiting for the network on the review screen.
    fun prepareAppOpen() {
        launchOpen = true
        val zone = ZoneId.systemDefault()
        val offer = premiumPresentation(AnalyticsPaywallEntryPoint.APP_OPEN)
        reserve(offer, { launchOpen }, { state ->
            CloudPaywallClaim.AppOpen(
                offer.id, isStoreReviewInProgress, hasCurrentChatResult, zone.id, emptyList(),
                localAppOpenShownAt = state.appOpenShownAt, localLastShownAt = state.lastShownAt
            )
        }) { prepared = it }
    }

    fun reportSkippedLaunch(reason: Skip) {
        val generation = analytics.reviewTimingGeneration()
        trackAppOpen(AnalyticsEvent.PaywallSkipped(null, premiumOfferContentVersion, reason), generation)
    }

    // Activity creation can decide the offer before process ON_START timestamps the cold open.
    fun onColdAppOpened() {
        val pending = pendingAppOpenReports ?: return
        pendingAppOpenReports = null
        pending.forEach { report -> report() }
    }

    private fun trackAppOpen(event: AnalyticsEvent, generation: String?) {
        if (generation == null) return
        val report = { analytics.trackReviewTiming(event, generation) }
        pendingAppOpenReports?.add(report) ?: report()
    }

    private fun endAppOpen(outcome: OfferCheck.Blocked) {
        val attempt = appOpenAttempt ?: return
        appOpenAttempt = null
        if (attempt.identity != repository.currentIdentity()) return
        val offer = attempt.offer
        val failure = presenter.appOpenOffer?.loadingFailure
        val result = if (failure != null && outcome is OfferCheck.Skipped &&
            (outcome.reason == Skip.EXPIRED || outcome.reason == Skip.INTERRUPTED || outcome.reason == Skip.INTERACTION)
        ) OfferCheck.Failed(failure) else outcome
        val event = when (result) {
            is OfferCheck.Skipped -> AnalyticsEvent.PaywallSkipped(offer.id, offer.contentVersion, result.reason)
            is OfferCheck.Failed -> AnalyticsEvent.PaywallFailed(offer.id, offer.contentVersion, result.reason)
        }
        trackAppOpen(event, attempt.analyticsGeneration)
    }

    fun cancelPending(outcome: OfferCheck.Blocked) {
        if (presenter.appOpenOffer != null) endAppOpen(outcome)
        presenter.cancelUnshownAppOpen()
    }

    fun skipAppOpen(reason: Skip) {
        if (launchOpen || presenter.appOpenOffer != null) endAppOpen(OfferCheck.Skipped(reason))
        awaitingFirstSurface = false
        launchOpen = false
        prepared?.let(::release)
        prepared = null
        presenter.cancelUnshownAppOpen()
    }

    fun interruptAppOpen() {
        skipAppOpen(Skip.NAVIGATION)
        if (presenter.presentation?.entryPoint == AnalyticsPaywallEntryPoint.APP_OPEN) {
            presenter.dismiss()
        }
    }

    fun finishAppOpen() {
        if (!launchOpen) return
        if (isAppAvailable && !hasReviewSurface) {
            awaitingFirstSurface = true
            return
        }
        awaitingFirstSurface = false
        val candidate = prepared
        prepared = null
        launchOpen = false
        val blocked = surfaceBlock() ?: candidate?.let(::displayBlock)
        if (blocked != null) {
            endAppOpen(blocked)
            candidate?.let(::release)
            return
        }
        // A pending claim can still decline, fail or arrive too late. Never wait for it here.
        if (candidate == null) return
        presenter.showAppOpen(candidate) {
            endAppOpen(OfferCheck.Skipped(Skip.INTERRUPTED))
            release(it)
        }
    }

    fun prepareChatHint(createdCardCount: Int, isCurrent: () -> Boolean, onReady: (ReservedOffer) -> Unit) {
        val offer = premiumPresentation(AnalyticsPaywallEntryPoint.CHAT_RESULT)
        reserve(offer, isCurrent, {
            CloudPaywallClaim.ChatResult(offer.id, isStoreReviewInProgress, createdCardCount)
        }, onReady)
    }

    private fun reserve(
        offer: AnalyticsPaywallPresentation,
        isCurrent: () -> Boolean,
        makeClaim: (CloudPaywallState) -> CloudPaywallClaim,
        onReady: (ReservedOffer) -> Unit
    ) {
        val appOpen = offer.entryPoint == AnalyticsPaywallEntryPoint.APP_OPEN
        // A grant can arrive after an interruption has already cleared appOpenAttempt.
        val generation = if (appOpen) analytics.reviewTimingGeneration() else null
        appScope.launch(Dispatchers.Main.immediate) {
            fun blocked(outcome: OfferCheck.Blocked) {
                if (appOpen) endAppOpen(outcome)
            }
            var failure = Failure.STATE
            try {
                val identity = repository.currentIdentity()
                if (appOpen) appOpenAttempt = AppOpenAttempt(offer, identity, generation)
                if (identity == null) return@launch blocked(OfferCheck.Skipped(Skip.NOT_READY))
                if (!isCurrent()) return@launch blocked(OfferCheck.Skipped(Skip.INTERRUPTED))
                networkBlock()?.let { return@launch blocked(it) }
                val state = when (val check = eligibility(identity, offer)) {
                    is OfferCheck.Blocked -> return@launch blocked(check)
                    is OfferCheck.Ready -> check.state
                }
                val claim = makeClaim(state)
                failure = Failure.CLAIM
                val reservation = when (val result = repository.claim(identity, claim)) {
                    PaywallClaimResult.NotReady -> return@launch blocked(OfferCheck.Skipped(Skip.NOT_READY))
                    PaywallClaimResult.Declined -> return@launch blocked(OfferCheck.Skipped(Skip.SERVER_DECLINED))
                    is PaywallReservation -> result
                }
                if (appOpen && repository.currentIdentity() == identity) {
                    trackAppOpen(AnalyticsEvent.PaywallEligible(offer.id, offer.contentVersion), generation)
                }
                val candidate = ReservedOffer(offer, identity, reservation)
                val block = if (isCurrent()) displayBlock(candidate) else OfferCheck.Skipped(Skip.NOT_READY)
                if (block == null) onReady(candidate) else {
                    blocked(block)
                    release(candidate)
                }
            } catch (error: CancellationException) {
                blocked(OfferCheck.Skipped(Skip.INTERRUPTED))
                throw error
            } catch (error: Exception) {
                blocked(OfferCheck.Failed(failure))
                reportFailure("paywall_claim_failed", error)
            }
        }
    }

    private fun eligibility(identity: String, offer: AnalyticsPaywallPresentation): OfferCheck {
        if (presenter.reason != null && presenter.appOpenOffer?.presentation != offer ||
            offer.entryPoint == AnalyticsPaywallEntryPoint.APP_OPEN && hasCurrentChatResult || isStoreReviewInProgress
        ) return OfferCheck.Skipped(Skip.OTHER_PROMPT)
        if (repository.currentIdentity() != identity ||
            preferencesStore.currentServerConfiguration().mode != CloudServiceConfigurationMode.OFFICIAL ||
            preferencesStore.currentAccountDeletionState() != AccountDeletionState.Hidden
        ) return OfferCheck.Skipped(Skip.NOT_READY)
        val entitlement = preferencesStore.observeEntitlement().value ?: return OfferCheck.Skipped(Skip.NOT_READY)
        entitlement.accessBlock()?.let { return it }
        val state = repository.state(identity)
        if (offer.entryPoint == AnalyticsPaywallEntryPoint.CHAT_RESULT && state.chatResultShownAt != null ||
            state.lastShownAt?.let { Duration.between(it, Instant.now()) < offerCooldown } == true
        ) return OfferCheck.Skipped(Skip.COOLDOWN)
        return OfferCheck.Ready(state)
    }

    private fun networkBlock(): OfferCheck.Skipped? = when (network.currentNetworkState()) {
        AnalyticsNetworkState.WIFI, AnalyticsNetworkState.CELLULAR -> null
        AnalyticsNetworkState.OFFLINE -> OfferCheck.Skipped(Skip.OFFLINE)
        AnalyticsNetworkState.UNKNOWN -> OfferCheck.Skipped(Skip.NOT_READY)
    }

    private fun surfaceBlock(): OfferCheck.Skipped? =
        appUnavailableReason?.let { OfferCheck.Skipped(it) }
            ?: if (isReviewSurfaceBusy) OfferCheck.Skipped(Skip.REVIEW_ACTIVE) else null

    fun displayBlock(candidate: ReservedOffer): OfferCheck.Blocked? = try {
        networkBlock() ?: if (Instant.now() >= candidate.reservation.expiresAt) {
            OfferCheck.Skipped(Skip.EXPIRED)
        } else {
            when (val check = eligibility(candidate.identity, candidate.presentation)) {
                is OfferCheck.Ready -> null
                is OfferCheck.Blocked -> check
            }
        }
    } catch (error: Exception) {
        reportFailure("paywall_evaluation_failed", error)
        OfferCheck.Failed(Failure.STATE)
    }

    fun release(candidate: ReservedOffer) {
        appScope.launch {
            try {
                candidate.reservation.release()
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                reportFailure("paywall_release_failed", error)
            }
        }
    }

    fun recordHintShown(candidate: ReservedOffer): Boolean {
        if (displayBlock(candidate) != null) return false
        return try {
            record(candidate.identity, candidate.presentation, Instant.now(), ZoneId.systemDefault(), candidate)
            true
        } catch (error: Exception) {
            reportFailure("paywall_hint_persist_failed", error)
            false
        }
    }

    fun recordShown(presentation: AnalyticsPaywallPresentation, now: Instant, zone: ZoneId): Boolean {
        if (!presenter.isCurrent(presentation)) return false
        val candidate = presenter.appOpenOffer
        if (candidate != null) {
            val block = surfaceBlock() ?: if (candidate.presentation != presentation) {
                OfferCheck.Skipped(Skip.INTERRUPTED)
            } else displayBlock(candidate)
            if (block != null) {
                endAppOpen(block)
                return false
            }
        }
        val identity = requireNotNull(presenter.presentationIdentity)
        record(identity, presentation, now, zone, candidate)
        if (candidate != null) appOpenAttempt = null
        return true
    }

    private fun record(
        identity: String,
        presentation: AnalyticsPaywallPresentation,
        now: Instant,
        zone: ZoneId,
        candidate: ReservedOffer?
    ) {
        val impression = CloudPaywallImpression(
            presentationId = presentation.id,
            shownAt = now,
            localDate = now.atZone(zone).toLocalDate(),
            timeZone = zone.id,
            reviewTrigger = when (candidate?.presentation?.entryPoint) {
                AnalyticsPaywallEntryPoint.APP_OPEN -> CloudPaywallTrigger.APP_OPEN
                AnalyticsPaywallEntryPoint.CHAT_RESULT -> CloudPaywallTrigger.CHAT_RESULT
                else -> null
            }
        )
        repository.recordShown(identity, impression)
        if (candidate == null) return requestSynchronization()
        appScope.launch {
            try {
                candidate.reservation.confirm(impression)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                reportFailure("paywall_confirmation_failed", error)
                requestSynchronization()
            }
        }
    }

    fun requestSynchronization() {
        check(synchronizationRequests.trySend(Unit).isSuccess) { "Paywall synchronization channel is closed." }
    }

    private fun reportFailure(event: String, error: Exception) {
        AiChatDiagnosticsLogger.warn(
            event = event,
            fields = listOf("errorType" to error::class.java.name)
        )
    }
}
