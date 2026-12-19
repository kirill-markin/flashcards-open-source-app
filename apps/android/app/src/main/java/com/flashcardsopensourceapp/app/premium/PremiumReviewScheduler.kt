package com.flashcardsopensourceapp.app.premium

import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsNetworkState
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsNetworkStateProvider
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallEntryPoint
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallPresentation
import com.flashcardsopensourceapp.data.local.ai.diagnostics.AiChatDiagnosticsLogger
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.database.review.ReviewLogDao
import com.flashcardsopensourceapp.data.local.model.cloud.AccountDeletionState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlementStatus
import com.flashcardsopensourceapp.data.local.model.cloud.CloudPaywallClaim
import com.flashcardsopensourceapp.data.local.model.cloud.CloudPaywallImpression
import com.flashcardsopensourceapp.data.local.model.cloud.CloudPaywallTrigger
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfigurationMode
import com.flashcardsopensourceapp.data.local.repository.billing.LocalPaywallRepository
import com.flashcardsopensourceapp.data.local.repository.billing.PaywallReservation
import com.flashcardsopensourceapp.data.local.review.prompts.reviewPromptDayOf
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
import kotlinx.coroutines.withContext

private val offerCooldown = Duration.ofHours(168)

internal class ReservedOffer(
    val presentation: AnalyticsPaywallPresentation,
    val identity: String,
    val reservation: PaywallReservation
) {
    suspend fun awaitExpiry() {
        delay(Duration.between(Instant.now(), reservation.expiresAt).toMillis().coerceAtLeast(0L))
    }
}

internal fun CloudEntitlement.isFreeForAutomaticOffer(): Boolean =
    tierRank == 10 && status == CloudEntitlementStatus.NONE && !isTrial &&
        ownsStyles == false && hasPremiumAi == false

internal class PremiumReviewScheduler(
    private val repository: LocalPaywallRepository,
    private val preferencesStore: CloudPreferencesStore,
    private val network: AnalyticsNetworkStateProvider,
    private val presenter: PremiumPresenter,
    private val appScope: CoroutineScope
) {
    var isAppAvailable: Boolean = false
        set(value) {
            field = value
            if (!value) presenter.cancelUnshownAppOpen()
        }
    var isReviewSurfaceBusy: Boolean = true
        set(value) {
            field = value
            hasReviewSurface = true
            if (value) presenter.cancelUnshownAppOpen()
            if (awaitingFirstSurface) finishAppOpen()
        }
    private var hasReviewSurface = false
    private var awaitingFirstSurface = false
    var isStoreReviewInProgress: Boolean = false
        set(value) {
            field = value
            if (value) skipAppOpen()
        }
    private var launchOpen = false
    var hasCurrentChatResult = false
        set(value) {
            field = value
            if (value) skipAppOpen()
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
    fun prepareAppOpen(logs: ReviewLogDao) {
        launchOpen = true
        val zone = ZoneId.systemDefault()
        val offer = premiumPresentation(AnalyticsPaywallEntryPoint.APP_OPEN)
        reserve(offer, { launchOpen }, { id ->
            val days = withContext(Dispatchers.IO) { repository.previousStudyDays(logs, zone) }
            CloudPaywallClaim.AppOpen(id, isStoreReviewInProgress, hasCurrentChatResult, zone.id, days)
        }) { prepared = it }
    }

    fun skipAppOpen() {
        awaitingFirstSurface = false
        launchOpen = false
        prepared?.let(::release)
        prepared = null
        presenter.cancelUnshownAppOpen()
    }

    fun interruptAppOpen() {
        skipAppOpen()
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
        if (candidate == null) return
        if (!isAppAvailable || isReviewSurfaceBusy || !canDisplay(candidate)) {
            release(candidate)
            return
        }
        presenter.showAppOpen(candidate, ::release)
    }

    fun prepareChatHint(createdCardCount: Int, isCurrent: () -> Boolean, onReady: (ReservedOffer) -> Unit) {
        val offer = premiumPresentation(AnalyticsPaywallEntryPoint.CHAT_RESULT)
        reserve(offer, isCurrent, { id ->
            CloudPaywallClaim.ChatResult(id, isStoreReviewInProgress, createdCardCount)
        }, onReady)
    }

    private fun reserve(
        offer: AnalyticsPaywallPresentation,
        isCurrent: () -> Boolean,
        makeClaim: suspend (String) -> CloudPaywallClaim,
        onReady: (ReservedOffer) -> Unit
    ) {
        appScope.launch(Dispatchers.Main.immediate) {
            try {
                val identity = repository.currentIdentity() ?: return@launch
                if (!isCurrent() || !canOffer(identity, offer)) return@launch
                val claim = makeClaim(offer.id)
                if (claim is CloudPaywallClaim.AppOpen) {
                    val state = repository.state(identity)
                    val latest = claim.previousReviewDays.firstOrNull() ?: return@launch
                    if (state.appOpenShownAt == null) {
                        if (claim.previousReviewDays.size < 2) return@launch
                    } else {
                        val last = requireNotNull(state.lastShownAt)
                        if (latest <= reviewPromptDayOf(last.toEpochMilli(), ZoneId.of(claim.timeZone))) return@launch
                    }
                }
                if (!isCurrent() || !isConnected() || !canOffer(identity, offer)) return@launch
                val reservation = repository.claim(identity, claim) ?: return@launch
                val candidate = ReservedOffer(offer, identity, reservation)
                if (isCurrent() && canDisplay(candidate)) onReady(candidate) else release(candidate)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                reportFailure("paywall_claim_failed", error)
            }
        }
    }

    private fun canOffer(identity: String, offer: AnalyticsPaywallPresentation): Boolean {
        if (presenter.reason != null && presenter.appOpenOffer?.presentation != offer) return false
        if (offer.entryPoint == AnalyticsPaywallEntryPoint.APP_OPEN && hasCurrentChatResult) return false
        if (isStoreReviewInProgress || repository.currentIdentity() != identity ||
            preferencesStore.currentServerConfiguration().mode != CloudServiceConfigurationMode.OFFICIAL ||
            preferencesStore.currentAccountDeletionState() != AccountDeletionState.Hidden ||
            preferencesStore.observeEntitlement().value?.isFreeForAutomaticOffer() != true
        ) return false
        val state = repository.state(identity)
        if (offer.entryPoint == AnalyticsPaywallEntryPoint.CHAT_RESULT && state.chatResultShownAt != null) return false
        return state.lastShownAt?.let { Duration.between(it, Instant.now()) >= offerCooldown } ?: true
    }

    private fun isConnected(): Boolean = when (network.currentNetworkState()) {
        AnalyticsNetworkState.WIFI, AnalyticsNetworkState.CELLULAR -> true
        AnalyticsNetworkState.OFFLINE, AnalyticsNetworkState.UNKNOWN -> false
    }

    fun canDisplay(candidate: ReservedOffer): Boolean = try {
        isConnected() && Instant.now() < candidate.reservation.expiresAt &&
            canOffer(candidate.identity, candidate.presentation)
    } catch (error: Exception) {
        reportFailure("paywall_evaluation_failed", error)
        false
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
        if (!canDisplay(candidate)) return false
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
        if (candidate != null && (!isAppAvailable || isReviewSurfaceBusy ||
                candidate.presentation != presentation || !canDisplay(candidate))
        ) return false
        val identity = requireNotNull(presenter.presentationIdentity)
        record(identity, presentation, now, zone, candidate)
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
