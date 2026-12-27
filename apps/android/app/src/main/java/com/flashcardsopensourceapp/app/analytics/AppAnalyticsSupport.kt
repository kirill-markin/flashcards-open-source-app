package com.flashcardsopensourceapp.app.analytics

import android.database.sqlite.SQLiteFullException
import com.flashcardsopensourceapp.app.navigation.AiDestination
import com.flashcardsopensourceapp.app.navigation.LibraryDestination
import com.flashcardsopensourceapp.app.navigation.ProgressDestination
import com.flashcardsopensourceapp.app.navigation.ReviewDestination
import com.flashcardsopensourceapp.app.navigation.SettingsDestination
import com.flashcardsopensourceapp.app.navigation.TopLevelDestination
import com.flashcardsopensourceapp.app.navigation.cards.CardEditorGraph
import com.flashcardsopensourceapp.app.navigation.isWithinRoutePrefix
import com.flashcardsopensourceapp.app.navigation.library.LibraryAllCardsDeckDetailDestination
import com.flashcardsopensourceapp.app.navigation.library.LibraryCardsDestination
import com.flashcardsopensourceapp.app.navigation.library.LibraryCatalogDeckDestination
import com.flashcardsopensourceapp.app.navigation.library.LibraryDeckCatalogDestination
import com.flashcardsopensourceapp.app.navigation.library.LibraryDeckDetailDestination
import com.flashcardsopensourceapp.app.navigation.library.LibraryDeckEditorDestination
import com.flashcardsopensourceapp.app.navigation.library.LibraryDecksDestination
import com.flashcardsopensourceapp.app.navigation.library.LibraryExportDestination
import com.flashcardsopensourceapp.app.navigation.library.LibraryImportDestination
import com.flashcardsopensourceapp.app.navigation.library.LibraryTagDetailDestination
import com.flashcardsopensourceapp.app.navigation.library.LibraryTagsDestination
import com.flashcardsopensourceapp.app.navigation.settings.SettingsAccountSignInEmailDestination
import com.flashcardsopensourceapp.app.navigation.settings.SettingsLaterDestination
import com.flashcardsopensourceapp.app.navigation.settings.SettingsPracticeDestination
import com.flashcardsopensourceapp.app.navigation.topLevelDestinationForRoute
import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsCredential
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsCredentialProvider
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsLaunchType
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsMediaUploadFailureReason
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsNavigationDestination
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsNavigationEntryPoint
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSyncFailureReason
import com.flashcardsopensourceapp.core.observability.shouldCaptureAndroidThrowable
import com.flashcardsopensourceapp.data.local.ai.store.GuestAiSessionStorageException
import com.flashcardsopensourceapp.data.local.ai.store.GuestAiSessionStore
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.model.ai.StoredGuestAiSession
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.StoredCloudCredentials
import com.flashcardsopensourceapp.data.local.model.cloud.shouldRefreshCloudIdToken
import com.flashcardsopensourceapp.data.local.network.isLikelyTransientNetworkIoException
import com.flashcardsopensourceapp.data.local.repository.SyncBlockedException
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.AnalyticsGuestSessionMinter
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.loadProductAnalyticsGuestSessionOrNull
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudOperationCoordinator
import com.flashcardsopensourceapp.data.local.repository.media.ManagedMediaAuthoringImportException
import com.flashcardsopensourceapp.feature.ai.input.AiAttachmentEncodeFailedException
import com.flashcardsopensourceapp.feature.ai.input.AiAttachmentImportUserException
import com.flashcardsopensourceapp.feature.ai.input.AiAttachmentTooLargeUserException
import java.io.IOException
import java.net.SocketTimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private const val maxAnalyticsFailureCauseDepth: Int = 8

/**
 * Process-scoped so exactly one launch per process is `cold`. It deliberately does not live in
 * `AppGraph`, which can be torn down and rebuilt inside a running process.
 */
private val hasReportedColdLaunch = AtomicBoolean(false)

/**
 * Whether the process is currently in the foreground, so `app_opened` counts foreground entries
 * rather than observer registrations.
 *
 * `ProcessLifecycleOwner` already ignores configuration changes and intra-app activity
 * transitions, but adding an observer replays the current state to it. The observer is registered
 * once per process from `FlashcardsApplication`, so that replay happens at most once; the flag
 * keeps it a no-op regardless, so only a real background-to-foreground transition produces an
 * event. It is process-scoped for the same reason the observer is: `AppGraph` is rebuilt inside a
 * running process, and `FlashcardsApp` returns early on three branches before the composition
 * reaches any effect.
 */
private val isProcessForegrounded = AtomicBoolean(false)

/**
 * Process-wide kill switch, set by the instrumentation runner before the application exists.
 *
 * Instrumentation signs into a real account in the live-smoke flow, so anything a test run emitted
 * would land in production `product_events` indistinguishable from a real person's rows. This is
 * process-scoped rather than graph-scoped because the graph is rebuilt several times per test and
 * most instrumentation classes never touch the reset rule.
 */
private val productAnalyticsDisabledForProcess = AtomicBoolean(false)

/**
 * Bounds guest minting to one attempt per process. Process-scoped rather than graph-scoped for the
 * same reason as the flags above: `AppGraph` is rebuilt inside a running process.
 */
private val hasAttemptedAnalyticsGuestMint = AtomicBoolean(false)

internal fun disableProductAnalyticsForProcess() {
    productAnalyticsDisabledForProcess.set(true)
}

internal fun isProductAnalyticsDisabledForProcess(): Boolean {
    return productAnalyticsDisabledForProcess.get()
}

/** Returns null when the process was already foregrounded, which is not a new app open. */
internal fun consumeAnalyticsForegroundEntry(): AnalyticsLaunchType? {
    if (isProcessForegrounded.compareAndSet(false, true).not()) {
        return null
    }
    return if (hasReportedColdLaunch.compareAndSet(false, true)) {
        AnalyticsLaunchType.COLD
    } else {
        AnalyticsLaunchType.WARM
    }
}

internal fun markAnalyticsProcessBackgrounded() {
    isProcessForegrounded.set(false)
}

/**
 * Supplies the human-authenticated transport the analytics endpoint requires.
 *
 * It deliberately never refreshes an account token: analytics may not drive auth traffic. A
 * signed-in install whose id token has expired therefore keeps its events queued, which the 14-day
 * queue TTL and the 30-day server window make free.
 *
 * An install that never signs in has no account token to wait for, so the first credential miss
 * mints a guest session instead. That credential is read independently of `cloudState`, because an
 * install now commonly holds one while not being a cloud guest. Being its only user, this provider
 * is also the only thing that can notice the server revoking it, which is what
 * [onCredentialRefused] is for.
 */
internal class AppAnalyticsCredentialProvider(
    private val cloudPreferencesStore: CloudPreferencesStore,
    private val guestAiSessionStore: GuestAiSessionStore,
    private val analyticsGuestSessionMinter: AnalyticsGuestSessionMinter,
    private val operationCoordinator: CloudOperationCoordinator,
    private val reportGuestSessionMintFailure: () -> Unit = {},
    private val currentTimeMillisProvider: () -> Long = System::currentTimeMillis
) : AnalyticsCredentialProvider {
    override suspend fun currentCredential(): AnalyticsCredential? = operationCoordinator.runExclusive {
        val configuration = cloudPreferencesStore.currentServerConfiguration()
        val cloudSettings = cloudPreferencesStore.currentCloudSettings()
        if (cloudSettings.cloudState != CloudAccountState.LINKED && cloudPreferencesStore.isGuestUpgradePreparationPending()) {
            return@runExclusive null
        }
        when (cloudSettings.cloudState) {
            CloudAccountState.LINKED -> withContext(Dispatchers.IO) {
                bearerCredential(configuration = configuration)
            }
            CloudAccountState.GUEST -> guestCredential(configuration = configuration)
            CloudAccountState.DISCONNECTED, CloudAccountState.LINKING_READY ->
                guestCredential(configuration = configuration) ?: mintedGuestCredential()
        }
    }

    /**
     * Retires an analytics-only guest the server has revoked, so a later process mints a fresh one.
     *
     * A cloud guest is validated and cleared on `GUEST_AUTH_INVALID` by AI chat, feedback and sync.
     * An analytics-only guest is presented by this flush path and by the product-analytics
     * preference push in `LocalCloudAccountRepository`, which retires it on the same two status
     * codes; one dead token can be refused on both in the same process. Whichever runs second finds
     * the session already gone, or a replacement the check below rejects as not the refused one, so
     * the second retire is a no-op. Left in place the token would
     * be handed back on every flush — [guestCredential] returns whatever is stored while
     * [mintedGuestCredential] is unreachable as long as it is — and analytics for that install would
     * stay silent until the 14-day queue TTL discarded the events.
     *
     * Only `401` and `410` retire it: those are the revoked-credential and deleted-account answers.
     * A `403` is an authorization refusal that says nothing about the credential being dead.
     *
     * The replacement arrives on the next process rather than immediately, because the mint stays
     * bounded to one attempt per process. That is deliberate: every mint is a permanent server-side
     * user, workspace and membership, and a refusal loop must never be able to create them in a row.
     */
    override suspend fun onCredentialRefused(credential: AnalyticsCredential, statusCode: Int) {
        if (statusCode != 401 && statusCode != 410) {
            return
        }

        try {
            operationCoordinator.runExclusive {
                withContext(Dispatchers.IO) {
                    retireRefusedAnalyticsGuestSession(credential = credential)
                }
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: GuestAiSessionStorageException) {
            throw error
        } catch (_: Exception) {
            // The next refusal retries. `AnalyticsClient` reports everything that escapes a
            // non-enqueue command as `QUEUE_STORE_READ_FAILED`, which a store write fault here is
            // not, and the refusal itself is already handled by the caller's backoff.
        }
    }

    private suspend fun retireRefusedAnalyticsGuestSession(credential: AnalyticsCredential) {
        val configuration: CloudServiceConfiguration = cloudPreferencesStore.currentServerConfiguration()
        // The same lookup the batches and the preference push resolve through, so this retires the
        // credential that was actually presented rather than whichever session happens to be read
        // another way.
        val guestSession: StoredGuestAiSession = loadProductAnalyticsGuestSessionOrNull(
            guestSessionStore = guestAiSessionStore,
            configuration = configuration
        ) ?: return
        if (guestSession.isAnalyticsOnly.not()) {
            return
        }
        // The refused credential has to be this session: a bearer token, or a guest already replaced
        // between the flush and this callback, says nothing about what is stored now.
        if (credential.authorizationHeader != guestAuthorizationHeader(guestSession = guestSession)) {
            return
        }

        // Not the two keys it happens to sit under: a session bound to another local workspace would
        // survive and be presented as the next analytics credential.
        guestAiSessionStore.clearStoredSessions()
    }

    /**
     * Bounded to one attempt per process: every mint is a permanent server-side user, workspace and
     * membership, and the credential miss repeats on every flush. A failed attempt leaves the events
     * queued exactly as before and the persisted idempotency key makes the next process reuse rather
     * than duplicate.
     *
     * The failure is swallowed here rather than left to the caller. This is the only request this
     * provider makes, and `AnalyticsClient`'s command loop reports everything that escapes a
     * non-enqueue command as `QUEUE_STORE_READ_FAILED`, so an offline first launch — the likeliest
     * mint failure by far — would be filed as a SQLite read fault.
     */
    private suspend fun mintedGuestCredential(): AnalyticsCredential? {
        if (isProductAnalyticsDisabledForProcess()) {
            return null
        }
        if (cloudPreferencesStore.loadCloudCredentialRecoveryState() != null) {
            return null
        }
        if (hasAttemptedAnalyticsGuestMint.compareAndSet(false, true).not()) {
            return null
        }

        val guestSession: StoredGuestAiSession = try {
            analyticsGuestSessionMinter.mintAnalyticsGuestSession()
        } catch (error: CancellationException) {
            throw error
        } catch (error: GuestAiSessionStorageException) {
            throw error
        } catch (error: Exception) {
            if (isSilentAnalyticsGuestMintFailure(error = error).not()) {
                reportGuestSessionMintFailure()
            }
            return null
        }
        return AnalyticsCredential(
            apiBaseUrl = guestSession.apiBaseUrl,
            authorizationHeader = guestAuthorizationHeader(guestSession = guestSession)
        )
    }

    private fun bearerCredential(configuration: CloudServiceConfiguration): AnalyticsCredential? {
        val credentials: StoredCloudCredentials = cloudPreferencesStore.loadCredentials() ?: return null
        if (
            shouldRefreshCloudIdToken(
                idTokenExpiresAtMillis = credentials.idTokenExpiresAtMillis,
                nowMillis = currentTimeMillisProvider()
            )
        ) {
            return null
        }

        return AnalyticsCredential(
            apiBaseUrl = configuration.apiBaseUrl,
            authorizationHeader = "Bearer ${credentials.idToken}"
        )
    }

    private suspend fun guestCredential(configuration: CloudServiceConfiguration): AnalyticsCredential? {
        // Shared with the product-analytics preference push, so the answer always lands on the
        // credential these batches are actually sent under.
        val guestSession: StoredGuestAiSession = loadProductAnalyticsGuestSessionOrNull(
            guestSessionStore = guestAiSessionStore,
            configuration = configuration
        ) ?: return null

        return AnalyticsCredential(
            apiBaseUrl = guestSession.apiBaseUrl,
            authorizationHeader = guestAuthorizationHeader(guestSession = guestSession)
        )
    }

    /** Rendered in one place so [onCredentialRefused] can recognise a credential it handed out. */
    private fun guestAuthorizationHeader(guestSession: StoredGuestAiSession): String {
        return "Guest ${guestSession.guestToken}"
    }
}

/**
 * Offline and transient transport failures stay unreported, the same way every other background
 * capture path in this repository treats them: on a first launch without connectivity the mint is
 * expected to fail, and the events simply stay queued for the next process. Failures the transport
 * layer already observed stay silent too, so one failed request never files a second issue.
 */
private fun isSilentAnalyticsGuestMintFailure(error: Throwable): Boolean {
    if (shouldCaptureAndroidThrowable(throwable = error).not()) {
        return true
    }
    var currentError: Throwable? = error
    var depth = 0
    while (currentError != null && depth < maxAnalyticsFailureCauseDepth) {
        val inspectedError: Throwable = currentError
        if (inspectedError is IOException && isLikelyTransientNetworkIoException(error = inspectedError)) {
            return true
        }
        currentError = inspectedError.cause
        depth += 1
    }
    return false
}

/**
 * Maps a Compose navigation route onto the shared cross-platform surface enum. Native destination
 * names are never sent: cross-platform funnel comparison is the only reason the enum is shared.
 *
 * Every destination registered in `navigation/` is covered today except the two `library/catalog…`
 * screens, which deliberately report no surface and fall through to `null`: `review` and
 * `review/preview`; `library` and every other `library/…` leaf; `ai`; `progress`; the three
 * `cards/editor/…` steps; `settings` and every `settings/…` leaf.
 *
 * The sign-in flow reports `signin` for all three steps, which is `screen` in its ordinary
 * reading, where the person is now. That is *not* the
 * entry-point reading `signin_failed` needs: the surface that owned the tapped sign-in control rides
 * in on the route's `origin` argument instead, so nothing here may be used to attribute a sign-in
 * failure.
 *
 * The order below is load-bearing: the specific `settings/…` branches must stay above the catch-all
 * one, and the two `library/decks/…` sub-screens above the exact `library/decks` list.
 *
 * Two surfaces this client does reach are deliberately absent, because neither is a route.
 * `credential_recovery` is the gate that replaces the whole app root, reported by `FlashcardsApp`
 * from the gate branch itself, and `friend_invite` is a dialog, reported by each of its two render
 * sites — the settings screen and the progress leaderboard.
 *
 * The catalog import steps, `share` and `friend_invite_accept` have no Android surface at all. When
 * one is added, map it here: an unmapped route ends the previous surface's visit at the call site,
 * so leaving it unmapped costs the view rather than corrupting the counts, but it still costs it.
 */
internal fun analyticsSurfaceForRoute(route: String?): AnalyticsSurface? {
    val normalizedRoute: String = route?.trim().orEmpty()
    if (normalizedRoute.isEmpty()) {
        return null
    }

    return when {
        normalizedRoute.startsWith(prefix = CardEditorGraph.routePrefix) -> AnalyticsSurface.CARD_EDITOR
        normalizedRoute.startsWith(prefix = LibraryDeckDetailDestination.routePrefix) ||
            normalizedRoute == LibraryAllCardsDeckDetailDestination.route -> AnalyticsSurface.DECK_DETAIL
        normalizedRoute.startsWith(prefix = LibraryDeckEditorDestination.routePrefix) ->
            AnalyticsSurface.DECK_EDITOR
        normalizedRoute == LibraryDecksDestination.route -> AnalyticsSurface.DECKS
        normalizedRoute == LibraryTagsDestination.route -> AnalyticsSurface.TAGS
        normalizedRoute == LibraryCardsDestination.route -> AnalyticsSurface.CARDS
        normalizedRoute == LibraryDestination.route ||
            normalizedRoute.isWithinRoutePrefix(routePrefix = LibraryImportDestination.route) ||
            normalizedRoute.isWithinRoutePrefix(routePrefix = LibraryExportDestination.route) ->
            AnalyticsSurface.LIBRARY
        normalizedRoute.isWithinRoutePrefix(routePrefix = SettingsAccountSignInEmailDestination.routePrefix) ->
            AnalyticsSurface.SIGNIN
        normalizedRoute == SettingsLaterDestination.route -> AnalyticsSurface.SETTINGS_LATER
        normalizedRoute == SettingsPracticeDestination.route -> AnalyticsSurface.SETTINGS_PRACTICE
        normalizedRoute == SettingsDestination.route ||
            normalizedRoute.startsWith(prefix = "${SettingsDestination.route}/") -> AnalyticsSurface.SETTINGS
        normalizedRoute == ReviewDestination.route ||
            normalizedRoute.startsWith(prefix = "${ReviewDestination.route}/") -> AnalyticsSurface.REVIEW
        normalizedRoute == AiDestination.route ||
            normalizedRoute.startsWith(prefix = "${AiDestination.route}/") -> AnalyticsSurface.AI
        normalizedRoute == ProgressDestination.route -> AnalyticsSurface.PROGRESS
        else -> null
    }
}

private val TopLevelDestination.analyticsDestination: AnalyticsNavigationDestination
    get() = when (this) {
        ReviewDestination -> AnalyticsNavigationDestination.REVIEW
        ProgressDestination -> AnalyticsNavigationDestination.PROGRESS
        AiDestination -> AnalyticsNavigationDestination.AI
        LibraryDestination -> AnalyticsNavigationDestination.LIBRARY
        SettingsDestination -> AnalyticsNavigationDestination.SETTINGS
    }

internal fun trackNavigationSelection(
    analytics: Analytics,
    sourceRoute: String?,
    destination: TopLevelDestination,
    entryPoint: AnalyticsNavigationEntryPoint
) {
    if (sourceRoute == null) return
    val source = topLevelDestinationForRoute(sourceRoute)
    if (source == destination) return

    // Some Library screens have no screen_viewed event. Keep that visit policy separate.
    val screen = analyticsSurfaceForRoute(sourceRoute) ?: when (sourceRoute) {
        LibraryDeckCatalogDestination.route, LibraryCatalogDeckDestination.routePattern -> AnalyticsSurface.CATALOG
        LibraryTagDetailDestination.routePattern -> AnalyticsSurface.TAGS
        else -> source.analyticsDestination.surface
    }
    analytics.track(
        event = AnalyticsEvent.NavigationSelected(
            screen = screen,
            destination = destination.analyticsDestination,
            entryPoint = entryPoint
        )
    )
}

/**
 * The showing half of the friend invitation dialog's visit.
 *
 * That dialog is a screen of its own in the shared surface enum rather than decoration over the one
 * it is drawn on — a prompt a person fills in and can abandon — so opening it ends the visit to the
 * destination underneath and closing it starts a new one. Web reads the structurally identical
 * dialog the same way.
 *
 * Both edges are reported from the two render sites because the app-wide route tracker cannot see
 * them: the dialog's visibility is local state inside two different composables, and no route
 * changes while it is up. Within a site they are reported from the open and dismiss handlers rather
 * than from an effect watching that state, because a handler runs once per action while an effect
 * runs again on every configuration change, and a repeated view is permanent in an append-only
 * table.
 *
 * The tracker's own last-reported-surface slot is deliberately left alone. It keeps naming the
 * destination underneath, which is both what the tracker needs in order to suppress a repeat of it
 * when a rotation restarts its effect with the dialog still up, and what
 * [trackFriendInvitationDialogDismissed] hands the visit back to. Moving the slot to `friend_invite`
 * would instead make the tracker report the destination underneath while the person is still
 * looking at the dialog.
 */
internal fun trackFriendInvitationDialogShown(analytics: Analytics) {
    analytics.track(event = AnalyticsEvent.ScreenViewed(screen = AnalyticsSurface.FRIEND_INVITE))
}

/**
 * The closing half, emitted from the single callback each render site closes the dialog through.
 *
 * [restoredSurface] is the destination the dialog was opened over, which the person is back on.
 *
 * Unconditional, unlike web's `trackScreenViewedOnDismiss` and the iOS call it ports, which restore
 * only while the dismissed surface is still the last one reported. That guard reads a slot those
 * clients set to `friend_invite` when the dialog opens; this one cannot set it, for the reason on
 * [trackFriendInvitationDialogShown], so the same guard here would either never pass or cost a
 * duplicate `screen_viewed` on every rotation with the dialog up. What it protects against is
 * removed structurally instead: both render sites keep the dialog outside every subtree that can be
 * disposed under them, so the only ways out are this callback and leaving the destination, and
 * leaving reports the destination it goes to.
 */
internal fun trackFriendInvitationDialogDismissed(
    analytics: Analytics,
    restoredSurface: AnalyticsSurface
) {
    analytics.track(event = AnalyticsEvent.ScreenViewed(screen = restoredSurface))
}

/**
 * Maps a failed attachment onto the `media_upload_failed` reasons this client can prove.
 *
 * Both attach paths are entirely local — the asset is written to the draft or to the card and
 * uploaded later by the media upload worker, which reports nothing here — so no transport reason can
 * reach this function, and the two reasons a person can act on are read off the type the throw site
 * already chose rather than off a localized message.
 *
 * The technical types are matched over the whole cause chain before the refusal types, because the
 * photo picker wraps an [AiAttachmentEncodeFailedException] in an [AiAttachmentImportUserException]
 * to keep the dialog it has always shown; matching in declaration order would stop on that wrapper.
 *
 * [AiAttachmentImportUserException] and [ManagedMediaAuthoringImportException] are the two "this
 * item cannot be attached" types: an animated or unsupported source, an unreadable frame, a name
 * that cannot be resolved. [AiAttachmentTooLargeUserException] is the single one of them that names
 * an oversized payload instead. [AiAttachmentEncodeFailedException] covers a refused JPEG encode on
 * the chat photo-picker path, and the chat camera path reaches the same `server_error` through the
 * catch-all because it keeps that failure untyped; the card editor raises the same encode failure as a
 * [ManagedMediaAuthoringImportException] and therefore reports `unsupported_type`, matching how iOS
 * splits the two surfaces. Everything else is the catch-all bucket, which here means the attachment
 * could not be completed for a reason the person cannot act on.
 */
internal fun analyticsMediaUploadFailureReason(error: Throwable): AnalyticsMediaUploadFailureReason {
    val causeChain: List<Throwable> = analyticsFailureCauseChain(error = error)
    for (inspectedError in causeChain) {
        when (inspectedError) {
            is AiAttachmentTooLargeUserException -> return AnalyticsMediaUploadFailureReason.TOO_LARGE
            is AiAttachmentEncodeFailedException -> return AnalyticsMediaUploadFailureReason.SERVER_ERROR
            else -> Unit
        }
    }
    for (inspectedError in causeChain) {
        when (inspectedError) {
            is AiAttachmentImportUserException,
            is ManagedMediaAuthoringImportException -> return AnalyticsMediaUploadFailureReason.UNSUPPORTED_TYPE
            else -> Unit
        }
    }
    return AnalyticsMediaUploadFailureReason.SERVER_ERROR
}

private fun analyticsFailureCauseChain(error: Throwable): List<Throwable> {
    val chain: MutableList<Throwable> = mutableListOf()
    var currentError: Throwable? = error
    while (currentError != null && chain.size < maxAnalyticsFailureCauseDepth) {
        chain.add(currentError)
        currentError = currentError.cause
    }
    return chain
}

/** Maps a sync failure onto the closed reason set the server catalog declares. */
internal fun analyticsSyncFailureReason(error: Throwable): AnalyticsSyncFailureReason {
    var currentError: Throwable? = error
    var depth = 0
    while (currentError != null && depth < maxAnalyticsFailureCauseDepth) {
        val inspectedError: Throwable = currentError
        when (inspectedError) {
            is SQLiteFullException -> return AnalyticsSyncFailureReason.STORAGE_FULL
            is SyncBlockedException -> return AnalyticsSyncFailureReason.CONFLICT
            is SocketTimeoutException -> return AnalyticsSyncFailureReason.TIMEOUT
            is IOException -> return AnalyticsSyncFailureReason.OFFLINE
            is CloudRemoteException -> return analyticsCloudSyncFailureReason(error = inspectedError)
            else -> Unit
        }
        currentError = inspectedError.cause
        depth += 1
    }
    return AnalyticsSyncFailureReason.SERVER_ERROR
}

private fun analyticsCloudSyncFailureReason(error: CloudRemoteException): AnalyticsSyncFailureReason {
    if (
        error.syncConflict != null ||
        error.errorCode?.trim()?.uppercase() == "SYNC_WORKSPACE_FORK_REQUIRED"
    ) {
        return AnalyticsSyncFailureReason.CONFLICT
    }

    return when (error.statusCode) {
        401, 403 -> AnalyticsSyncFailureReason.UNAUTHORIZED
        408, 504 -> AnalyticsSyncFailureReason.TIMEOUT
        409 -> AnalyticsSyncFailureReason.CONFLICT
        else -> AnalyticsSyncFailureReason.SERVER_ERROR
    }
}
