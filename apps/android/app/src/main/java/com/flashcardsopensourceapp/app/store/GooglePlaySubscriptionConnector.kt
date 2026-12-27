package com.flashcardsopensourceapp.app.store

import android.app.Activity
import android.content.Context
import android.util.Log
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import com.android.billingclient.api.BillingClient
import com.android.billingclient.api.BillingClient.BillingResponseCode
import com.android.billingclient.api.BillingClientStateListener
import com.android.billingclient.api.BillingFlowParams
import com.android.billingclient.api.BillingResult
import com.android.billingclient.api.PendingPurchasesParams
import com.android.billingclient.api.ProductDetails
import com.android.billingclient.api.Purchase
import com.android.billingclient.api.QueryProductDetailsParams
import com.android.billingclient.api.QueryPurchasesParams
import com.android.billingclient.api.queryProductDetails
import com.android.billingclient.api.queryPurchasesAsync
import com.flashcardsopensourceapp.app.FlashcardsApplication
import com.flashcardsopensourceapp.app.observability.renderSanitizedThrowableLogFields
import com.flashcardsopensourceapp.app.premium.StylePreviewDraft
import com.flashcardsopensourceapp.app.premium.isPaymentPath
import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallPresentation
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPurchaseErrorCode
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPurchaseErrorSource
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPurchaseKind
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPurchaseOfferType
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPurchaseOutcome
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPurchaseRestoreOutcome
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSubscriptionPeriod
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.data.local.repository.billing.GoogleBillingAccount
import com.flashcardsopensourceapp.data.local.repository.billing.GoogleBillingIdentity
import com.flashcardsopensourceapp.data.local.repository.billing.GoogleBillingIdentityChangedException
import com.flashcardsopensourceapp.data.local.repository.billing.GooglePlayBillingRepository
import com.flashcardsopensourceapp.data.local.cloud.remote.billing.GooglePlayProduct
import com.flashcardsopensourceapp.data.local.cloud.remote.billing.GooglePurchaseMode
import com.flashcardsopensourceapp.data.local.cloud.remote.billing.GooglePurchaseTerminatedException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.hasStyleAccess
import java.util.UUID
import kotlin.coroutines.resume
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import kotlinx.coroutines.job
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

private const val googlePlaySubscriptionLogTag: String = "GooglePlaySubscription"

private val definiteRejections = setOf(
    BillingResponseCode.USER_CANCELED, BillingResponseCode.DEVELOPER_ERROR,
    BillingResponseCode.FEATURE_NOT_SUPPORTED, BillingResponseCode.ITEM_UNAVAILABLE,
    BillingResponseCode.BILLING_UNAVAILABLE, BillingResponseCode.ITEM_ALREADY_OWNED
)

private class GooglePlayBillingException(val responseCode: Int) : IllegalStateException("Google Play billing request failed.")

private data class GooglePlayPurchaseReport(
    val product: GooglePlayProduct,
    val period: AnalyticsSubscriptionPeriod?,
    val analyticsSurface: AnalyticsSurface?,
    val presentation: AnalyticsPaywallPresentation?
)

private data class GooglePlayPurchaseResult(
    val outcome: AnalyticsPurchaseOutcome,
    val errorCode: AnalyticsPurchaseErrorCode?
)

private data class GooglePlayPurchasePreparationReport(
    val identity: GoogleBillingIdentity?,
    val offer: GooglePlayOffer,
    val premiumAiMonthlyMessages: Int?,
    val isAlreadyCovered: (CloudEntitlement) -> Boolean,
    val purchaseReport: GooglePlayPurchaseReport,
    val draft: StylePreviewDraft?,
    val canLaunch: (GoogleBillingIdentity) -> Boolean
)

private class GooglePlayInventory(
    val purchases: List<Purchase>,
    val failures: Map<GooglePlayProduct, Exception>
)

private sealed interface GooglePlayPurchaseSource {
    class Update(val launch: GooglePlayLaunch?, val candidates: List<GooglePlayLaunch>) : GooglePlayPurchaseSource
    data object Restore : GooglePlayPurchaseSource
    data object Resume : GooglePlayPurchaseSource
}

class GooglePlaySubscriptionConnector(
    context: Context,
    private val repository: GooglePlayBillingRepository,
    private val analytics: Analytics
) : DefaultLifecycleObserver {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val mutex = Mutex()
    private val application = context.applicationContext as FlashcardsApplication
    private val stylePreview by lazy { application.appGraph.stylePreview }
    private val pendingStore = GooglePlaySubscriptionPendingStore(context.noBackupFilesDir)
    private val pendingProductsState = MutableStateFlow<Set<GooglePlayPendingProduct>>(emptySet())
    internal val pendingProducts: StateFlow<Set<GooglePlayPendingProduct>> = pendingProductsState.asStateFlow()
    private val offerState = MutableStateFlow<GooglePlaySubscriptionOfferState>(GooglePlaySubscriptionOfferState.NotLoaded)
    private val offerRefreshState = MutableStateFlow<Job?>(null)
    internal val offerRefresh = offerRefreshState.asStateFlow()
    private val stylesOfferState = MutableStateFlow<GooglePlayStylesOfferState>(GooglePlayStylesOfferState.NotLoaded)
    private val operationState = MutableStateFlow<GooglePlaySubscriptionOperationState>(GooglePlaySubscriptionOperationState.Idle)
    val offer: StateFlow<GooglePlaySubscriptionOfferState> = offerState.asStateFlow()
    val stylesOffer: StateFlow<GooglePlayStylesOfferState> = stylesOfferState.asStateFlow()
    val operation: StateFlow<GooglePlaySubscriptionOperationState> = operationState.asStateFlow()
    // These tokens can identify an update to the live sheet even when a legacy launch prevents binding.
    private val ambiguousSheetTokens = mutableSetOf<String>()
    private val ambiguousUpdateLaunchIds = mutableSetOf<UUID>()
    private var submittedLaunches = emptyList<GooglePlayLaunch>()
    private var activeLaunch: GooglePlayLaunch? = null
        set(value) {
            field = value
            ambiguousSheetTokens.clear()
        }
    private val openSheet: GooglePlayLaunch?
        get() = activeLaunch?.takeUnless { it.launchId in ambiguousUpdateLaunchIds }
    // Only a verified receipt can resolve competing launches later. Other settled tokens just suppress duplicates.
    private val settledUpdateTokens = mutableMapOf<String, GooglePlayPendingPurchase?>()
    // Lives only in memory: a sheet whose result arrives after process death reports no outcome.
    private var pendingPurchaseReport: GooglePlayPurchaseReport? = null
    // A charge can surface after Play reported a failure and the analytics report was consumed.
    private val launchPresentations = mutableMapOf<UUID, AnalyticsPaywallPresentation>()
    private val receiptPresentations = mutableMapOf<String, AnalyticsPaywallPresentation>()
    private var purchasePreparationReport: GooglePlayPurchasePreparationReport? = null
    private var failurePhase = GooglePlaySubscriptionFailurePhase.PURCHASE_RECOVERY
    private var operationProduct: GooglePlayProduct? = null
    private var operationIdentity: GoogleBillingIdentity? = null
    private var connectedOnce = false
    private var closed = false
    private val billingClient = BillingClient.newBuilder(context.applicationContext)
        .setListener { result, purchases ->
            // A checkout ahead of this callback on the mutex may not have reached Play yet.
            val update = GooglePlayPurchaseSource.Update(activeLaunch, submittedLaunches)
            val launch = update.launch
            val report = pendingPurchaseReport
            runOperation {
                if (result.responseCode != BillingResponseCode.OK && launch != activeLaunch) {
                    // A callback queued behind another checkout still belongs to the sheet live at delivery.
                    if (result.responseCode in definiteRejections && launch?.launchId != null &&
                        ambiguousUpdateLaunchIds.singleOrNull() == launch.launchId
                    ) {
                        removeRejectedLaunch(launch)
                        if (report != null) trackPurchaseFinished(report, purchaseResult(result.responseCode, emptyList()))
                    }
                    return@runOperation
                }
                handleBillingResult(result.responseCode, purchases.orEmpty(), update)
            }
        }
        .enablePendingPurchases(PendingPurchasesParams.newBuilder().enableOneTimeProducts().build())
        .enableAutoServiceReconnection()
        .build()

    init {
        runOperation { loadPending() }
        scope.launch {
            var previousInstallation: String? = null
            combine(repository.observeIdentity(), application.appGraph.cloudAccountRepository.observeCloudSettings()) { identity, settings ->
                identity to settings.installationId
            }.distinctUntilChanged().collect { (identity, installation) ->
                val reset = previousInstallation != null && previousInstallation != installation
                settledUpdateTokens.clear()
                launchPresentations.clear()
                receiptPresentations.clear()
                if (reset || activeLaunch?.account?.identity != identity) {
                    ambiguousUpdateLaunchIds.clear()
                    pendingPurchaseReport = null
                    activeLaunch = null
                }
                val preparation = purchasePreparationReport
                if (reset || (preparation?.identity != null && preparation.identity != identity)) {
                    purchasePreparationReport = null
                    val state = operationState.value
                    if (state is GooglePlaySubscriptionOperationState.Failed &&
                        state.phase == GooglePlaySubscriptionFailurePhase.PURCHASE_PREPARATION
                    ) {
                        operationState.value = GooglePlaySubscriptionOperationState.Idle
                    }
                }
                val stateIdentity = when (val state = operationState.value) {
                    is GooglePlaySubscriptionOperationState.Purchasing -> state.identity
                    is GooglePlaySubscriptionOperationState.Pending -> state.identity
                    is GooglePlaySubscriptionOperationState.Verifying -> state.identity
                    is GooglePlaySubscriptionOperationState.Complete -> state.identity
                    is GooglePlaySubscriptionOperationState.Failed -> state.identity
                    else -> null
                }
                pendingProductsState.value = pendingProductsState.value.mapTo(mutableSetOf()) { payment ->
                    if (!reset && payment.identity == identity) payment else payment.copy(retryMode = GooglePurchaseMode.PASSIVE)
                }
                if (reset || (stateIdentity != null && stateIdentity != identity)) {
                    operationState.value = GooglePlaySubscriptionOperationState.Idle
                }
                // The initial identity is handled by the process lifecycle's first onResume.
                if (previousInstallation != null && identity != null) resume()
                previousInstallation = installation
            }
        }
    }

    override fun onResume(owner: LifecycleOwner) {
        resume()
    }

    override fun onDestroy(owner: LifecycleOwner) {
        close()
    }

    fun close() {
        if (closed) return
        closed = true
        scope.cancel()
        billingClient.endConnection()
    }

    suspend fun closeAndJoin() {
        close()
        scope.coroutineContext.job.join()
    }

    fun loadOffer(): Job {
        offerRefreshState.value?.let { return it }
        val refresh = scope.launch(start = CoroutineStart.LAZY) { loadOffers() }
        offerRefreshState.value = refresh
        refresh.invokeOnCompletion { offerRefreshState.compareAndSet(refresh, null) }
        refresh.start()
        return refresh
    }

    private suspend fun loadOffers() {
        mutex.withLock {
            if (offerState.value !is GooglePlaySubscriptionOfferState.Available) {
                offerState.value = GooglePlaySubscriptionOfferState.Loading
            }
            if (stylesOfferState.value !is GooglePlayStylesOfferState.Available) {
                stylesOfferState.value = GooglePlayStylesOfferState.Loading
            }
            refreshOffers()
        }
    }

    fun prefetchOffer(): Job = scope.launch {
        mutex.withLock {
            if (offerState.value == GooglePlaySubscriptionOfferState.NotLoaded &&
                stylesOfferState.value == GooglePlayStylesOfferState.NotLoaded
            ) refreshOffers()
        }
    }

    private suspend fun querySubscriptions(): GooglePlaySubscriptionOfferState = queryOffer(
        product = GooglePlayProduct.PREMIUM,
        failed = if (offerState.value == GooglePlaySubscriptionOfferState.NotLoaded) offerState.value
            else GooglePlaySubscriptionOfferState.Failed(GooglePlaySubscriptionFailure.STORE_UNAVAILABLE)
    ) { details ->
        val offers = details?.let(::googlePlaySubscriptionOffers).orEmpty()
        if (offers.isEmpty()) GooglePlaySubscriptionOfferState.Unavailable
        else GooglePlaySubscriptionOfferState.Available(offers)
    }

    private suspend fun refreshOffers() {
        offerState.value = querySubscriptions()
        stylesOfferState.value = queryOffer(
            product = GooglePlayProduct.STYLES,
            failed = if (stylesOfferState.value == GooglePlayStylesOfferState.NotLoaded) stylesOfferState.value
                else GooglePlayStylesOfferState.Failed(GooglePlaySubscriptionFailure.STORE_UNAVAILABLE)
        ) { details ->
            val selected = details?.let(::selectGooglePlayStylesOffer)
                ?: return@queryOffer GooglePlayStylesOfferState.Unavailable
            val current = stylesOfferState.value as? GooglePlayStylesOfferState.Available
            if (current != null && isSameGooglePlayOffer(current.offer, selected)) current
                else GooglePlayStylesOfferState.Available(selected)
        }
    }

    private suspend fun <State> queryOffer(
        product: GooglePlayProduct,
        failed: State,
        select: (ProductDetails?) -> State
    ): State {
        try {
            connect()
            val result = billingClient.queryProductDetails(
                QueryProductDetailsParams.newBuilder().setProductList(
                    listOf(QueryProductDetailsParams.Product.newBuilder()
                        .setProductId(product.productId)
                        .setProductType(product.playType).build())
                ).build()
            )
            requireBillingSuccess(result.billingResult)
            return select(result.productDetailsList.orEmpty().singleOrNull { details ->
                details.productId == product.productId && details.productType == product.playType
            })
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            Log.w(
                googlePlaySubscriptionLogTag,
                "event=google_play_offer_query_failed productId=${product.productId} " +
                    "responseCode=${(error as? GooglePlayBillingException)?.responseCode} " +
                    renderSanitizedThrowableLogFields(error = error)
            )
            return failed
        }
    }

    fun refreshEntitlement(): Job = refreshEntitlement { }

    internal fun refreshEntitlement(onRefreshed: (CloudEntitlement) -> Unit): Job = runOperation {
        failurePhase = GooglePlaySubscriptionFailurePhase.ENTITLEMENT
        operationState.value = GooglePlaySubscriptionOperationState.Loading
        val entitlement = checkNotNull(repository.refreshEntitlement()) {
            "The server did not return the current account entitlement."
        }
        operationState.value = GooglePlaySubscriptionOperationState.Idle
        onRefreshed(entitlement)
    }

    internal fun purchase(
        activity: Activity,
        displayedOffer: GooglePlayOffer,
        premiumAiMonthlyMessages: Int?,
        analyticsSurface: AnalyticsSurface?,
        presentation: AnalyticsPaywallPresentation?,
        isAlreadyCovered: (CloudEntitlement) -> Boolean,
        draft: StylePreviewDraft?,
        canLaunch: (GoogleBillingIdentity) -> Boolean
    ): Job = runOperation {
        if (openSheet != null) return@runOperation
        failurePhase = GooglePlaySubscriptionFailurePhase.PURCHASE_PREPARATION
        operationProduct = displayedOffer.product
        purchasePreparationReport = null
        preparePurchase(
            activity,
            displayedOffer,
            GooglePlayPurchasePreparationReport(
                identity = repository.currentIdentity(),
                offer = displayedOffer,
                premiumAiMonthlyMessages = premiumAiMonthlyMessages,
                isAlreadyCovered = isAlreadyCovered,
                purchaseReport = GooglePlayPurchaseReport(
                    displayedOffer.product, (displayedOffer as? GooglePlaySubscriptionOffer)?.quote?.period,
                    analyticsSurface, presentation
                ),
                draft = draft,
                canLaunch = canLaunch
            )
        )
    }

    private suspend fun preparePurchase(
        activity: Activity,
        displayedOffer: GooglePlayOffer,
        preparationReport: GooglePlayPurchasePreparationReport
    ) {
        if (openSheet != null) return
        val available = when (displayedOffer) {
            is GooglePlaySubscriptionOffer -> offerState.value
                .offersFor(preparationReport.premiumAiMonthlyMessages)[displayedOffer.quote.period]
            is GooglePlayStylesOffer -> (stylesOfferState.value as? GooglePlayStylesOfferState.Available)?.offer
        }
        val product = displayedOffer.product
        operationProduct = product
        operationIdentity = preparationReport.identity
        if (!displayedOffer.matches(available) || preparationReport.offer !== displayedOffer) {
            operationState.value = GooglePlaySubscriptionOperationState.Failed(
                GooglePlaySubscriptionFailure.OFFER_CHANGED, null, GooglePlaySubscriptionFailurePhase.PURCHASE_PREPARATION,
                product, preparationReport.identity
            )
            return
        }
        purchasePreparationReport = preparationReport
        failurePhase = GooglePlaySubscriptionFailurePhase.PURCHASE_PREPARATION
        operationState.value = GooglePlaySubscriptionOperationState.Loading
        connect()
        val account = repository.preparePurchase { identity ->
            withContext(Dispatchers.Main.immediate) {
                if (purchasePreparationReport !== preparationReport ||
                    (preparationReport.identity != null && preparationReport.identity != identity)
                ) {
                    throw GoogleBillingIdentityChangedException()
                }
                operationIdentity = identity
                purchasePreparationReport = preparationReport.copy(identity = identity)
            }
        }
        repository.withCurrentIdentity(account.identity) {
            val entitlement = checkNotNull(repository.refreshEntitlement()) {
                "The server did not return the current account entitlement."
            }
            fun stopIfCovered(accessSnapshot: CloudEntitlement): Boolean {
                val access = product.confirmedAccess(accessSnapshot)
                if (access == false && !preparationReport.isAlreadyCovered(accessSnapshot)) return false
                purchasePreparationReport = null
                operationState.value = if (access == true) {
                    GooglePlaySubscriptionOperationState.Complete(account.identity, product, accessSnapshot)
                } else {
                    GooglePlaySubscriptionOperationState.Failed(
                        GooglePlaySubscriptionFailure.VERIFICATION_FAILED, null,
                        GooglePlaySubscriptionFailurePhase.ENTITLEMENT, product, account.identity
                    )
                }
                return true
            }
            if (stopIfCovered(entitlement)) return@withCurrentIdentity
            val pending = loadPending()
            val existing = pending.purchases.firstOrNull { it.identity == account.identity && it.product == product }
            if (existing != null) {
                purchasePreparationReport = null
                operationState.value = if (existing.awaitingPayment) {
                    GooglePlaySubscriptionOperationState.Pending(account.identity, product)
                } else {
                    GooglePlaySubscriptionOperationState.Failed(
                        GooglePlaySubscriptionFailure.VERIFICATION_FAILED, null,
                        GooglePlaySubscriptionFailurePhase.PURCHASE_RECOVERY, product, account.identity
                    )
                }
                return@withCurrentIdentity
            }
            val preparation = if (hasStyleAccess(entitlement)) preparationReport.copy(draft = null) else preparationReport
            if (displayedOffer is GooglePlaySubscriptionOffer) {
                val source = application.appGraph.premiumAiUsage
                val usage = source.loadUsage(source.settings.value.activeWorkspaceId)
                if (usage.entitlement?.let(::stopIfCovered) == true) return@withCurrentIdentity
                val allowance = usage.premiumAiMonthlyMessages
                val catalog = querySubscriptions()
                offerState.value = catalog
                val fresh = catalog.offersFor(allowance)[displayedOffer.quote.period]
                if (allowance != preparation.premiumAiMonthlyMessages || fresh == null || !displayedOffer.matches(fresh)) {
                    purchasePreparationReport = null
                    operationState.value = GooglePlaySubscriptionOperationState.Failed(
                        GooglePlaySubscriptionFailure.OFFER_CHANGED, null,
                        GooglePlaySubscriptionFailurePhase.PURCHASE_PREPARATION, product, account.identity
                    )
                    return@withCurrentIdentity
                }
                launchPurchase(activity, account, preparation.copy(offer = fresh), pending)
            } else {
                launchPurchase(activity, account, preparation, pending)
            }
        }
    }

    private suspend fun launchPurchase(
        activity: Activity,
        account: GoogleBillingAccount,
        preparation: GooglePlayPurchasePreparationReport,
        pending: GooglePlayPendingState
    ) {
        val offer = preparation.offer
        val report = preparation.purchaseReport
        val params = BillingFlowParams.newBuilder()
            .setObfuscatedAccountId(account.obfuscatedAccountId)
            .setProductDetailsParamsList(listOf(BillingFlowParams.ProductDetailsParams.newBuilder()
                .setProductDetails(offer.productDetails)
                .setOfferToken(offer.offerToken).build()))
            .build()
        val captureId = preparation.draft?.let { checkNotNull(report.presentation).id }
        val launchId = UUID.randomUUID()
        val launch = GooglePlayLaunch(account, offer.product, captureId, launchId)
        val stagedState = pending.copy(launches = pending.launches + launch)
        // Multiple attempts can still refer to the same selection after an ambiguous Play callback.
        val newCapture = captureId?.takeUnless(pending::retainsStyleCapture)
        var captured = false
        var staged = false
        var submitted = false
        try {
            withContext(NonCancellable) {
                if (newCapture != null) {
                    stylePreview.captureForPurchase(checkNotNull(preparation.draft), newCapture)
                    captured = true
                }
                writePending(stagedState)
                staged = true
            }
            withContext(Dispatchers.Main.immediate) {
                purchasePreparationReport = null
                if (closed || activity.isFinishing || activity.isDestroyed ||
                    (activity as? LifecycleOwner)?.lifecycle?.currentState != Lifecycle.State.RESUMED ||
                    !preparation.canLaunch(account.identity)
                ) {
                    operationState.value = GooglePlaySubscriptionOperationState.Idle
                    return@withContext
                }
                failurePhase = GooglePlaySubscriptionFailurePhase.PURCHASE_RECOVERY
                analytics.track(event = AnalyticsEvent.PurchaseStarted(
                    offerType = (offer as? GooglePlaySubscriptionOffer)?.quote?.offerType ?: AnalyticsPurchaseOfferType.STANDARD,
                    period = report.period,
                    presentation = report.presentation,
                    screen = report.analyticsSurface,
                    kind = offer.product.analyticsKind
                ))
                submittedLaunches = stagedState.launches
                activeLaunch = launch
                if (report.presentation != null) launchPresentations[launchId] = report.presentation
                operationState.value = GooglePlaySubscriptionOperationState.Purchasing(account.identity, offer.product)
                pendingPurchaseReport = report
                submitted = true
                val result = try {
                    billingClient.launchBillingFlow(activity, params)
                } catch (error: CancellationException) {
                    throw error
                } catch (error: RuntimeException) {
                    reportPurchaseFinished(GooglePlayPurchaseResult(
                        AnalyticsPurchaseOutcome.FAILED, AnalyticsPurchaseErrorCode(AnalyticsPurchaseErrorSource.APP, "launch_failed")
                    ))
                    cancelLaunch()
                    Log.w(googlePlaySubscriptionLogTag, "event=google_play_launch_failed errorType=${error.javaClass.name}")
                    throw GooglePlayBillingException(BillingResponseCode.ERROR)
                }
                if (result.responseCode != BillingResponseCode.OK) {
                    rejectLaunch(result.responseCode)
                } else if (report.presentation != null && report.presentation.isPaymentPath) {
                    analytics.track(AnalyticsEvent.CheckoutLaunched(
                        presentation = report.presentation,
                        screen = report.analyticsSurface,
                        kind = report.product.analyticsKind
                    ))
                }
            }
        } finally {
            if (!submitted) withContext(NonCancellable) {
                if (captured) cancelStyleCapture(checkNotNull(newCapture))
                if (staged) savePending(pending)
            }
        }
    }

    fun retryPurchasePreparation(activity: Activity, displayedOffer: GooglePlayOffer): Job = runOperation {
        val report = purchasePreparationReport ?: throw GoogleBillingIdentityChangedException()
        if (report.identity != repository.currentIdentity()) {
            purchasePreparationReport = null
            throw GoogleBillingIdentityChangedException()
        }
        preparePurchase(activity, displayedOffer, report)
    }

    private suspend fun rejectLaunch(responseCode: Int) {
        reportPurchaseFinished(purchaseResult(responseCode, emptyList()))
        cancelLaunch()
        when (responseCode) {
            BillingResponseCode.USER_CANCELED -> Unit
            BillingResponseCode.ITEM_ALREADY_OWNED -> recoverPurchases()
            else -> throw GooglePlayBillingException(responseCode)
        }
    }

    private suspend fun handleBillingResult(
        responseCode: Int,
        purchases: List<Purchase>,
        update: GooglePlayPurchaseSource.Update
    ) {
        val launch = update.launch?.takeIf { it == activeLaunch }
        operationProduct = launch?.product
        operationIdentity = launch?.account?.identity
        if (responseCode != BillingResponseCode.OK) {
            if (launch == null) return
            if (ambiguousUpdateLaunchIds.any { it != launch.launchId }) {
                // A rejection has no launch ID. It could belong to the previous sheet.
                ambiguousUpdateLaunchIds.add(checkNotNull(launch.launchId))
                recoverPurchases()
                return
            }
            if (responseCode in definiteRejections) return rejectLaunch(responseCode)
            // A transport failure after launch cannot rule out a charge. Keep the durable launch for replay.
            reportPurchaseFinished(purchaseResult(responseCode, emptyList()))
            activeLaunch = null
            throw GooglePlayBillingException(responseCode)
        }
        val updates = purchases.filter { purchase ->
            purchase.nibomoProduct() != null && (purchase.purchaseToken in ambiguousSheetTokens ||
                purchase.purchaseToken !in settledUpdateTokens || settledUpdateTokens[purchase.purchaseToken] != null)
        }.distinctByToken()
        val matching = updates.filter { launch?.matches(it) == true }
        var inventory = GooglePlayInventory(updates, emptyMap())
        if (launch != null && (purchases.isEmpty() || purchases.any { purchase ->
            purchase.purchaseToken !in settledUpdateTokens &&
                purchase.productsList.any { it.productId == launch.product.productId }
        })) {
            val result = purchaseResult(responseCode, matching)
            if (result.outcome == AnalyticsPurchaseOutcome.FAILED) {
                reportPurchaseFinished(result)
                activeLaunch = null
                val error = if (matching.isEmpty() && updates.any { it.nibomoProduct() == launch.product }) {
                    GoogleBillingIdentityChangedException()
                } else {
                    GooglePlayBillingException(BillingResponseCode.ERROR)
                }
                val independent = updates.filter { it.nibomoProduct() != launch.product }
                if (independent.isEmpty()) throw error
                inventory = GooglePlayInventory(independent, mapOf(launch.product to error))
            }
        }
        if (inventory.purchases.isEmpty()) return
        try {
            val identity = repository.currentIdentity() ?: throw GoogleBillingIdentityChangedException()
            processPurchases(identity, inventory, update, restorePresentation = null)
        } catch (error: Exception) {
            if (matching.isNotEmpty()) launch?.launchId?.let(ambiguousUpdateLaunchIds::add)
            throw error
        }
    }

    fun restore(
        analyticsSurface: AnalyticsSurface?,
        initiator: CloudSettings,
        apiBaseUrl: String,
        presentation: AnalyticsPaywallPresentation?
    ): Job = runOperation {
        if (openSheet != null) return@runOperation
        operationState.value = GooglePlaySubscriptionOperationState.Loading
        val identity = repository.prepareRestore(initiator, apiBaseUrl)
        val inventory = try {
            queryPurchases()
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            trackRestoreFinished(outcome = AnalyticsPurchaseRestoreOutcome.FAILED, analyticsSurface = analyticsSurface)
            throw error
        }
        // This records Play's answer, independently of server verification.
        trackRestoreFinished(
            outcome = when {
                inventory.failures.isNotEmpty() -> AnalyticsPurchaseRestoreOutcome.FAILED
                inventory.purchases.isEmpty() -> AnalyticsPurchaseRestoreOutcome.NOTHING_TO_RESTORE
                else -> AnalyticsPurchaseRestoreOutcome.RESTORED
            },
            analyticsSurface = analyticsSurface
        )
        processPurchases(identity, inventory, GooglePlayPurchaseSource.Restore, presentation)
    }

    fun resume(): Job = runOperation { recoverPurchases() }

    internal fun retryVerification(payment: GooglePlayPendingProduct): Job = runOperation {
        repository.withCurrentIdentity(payment.identity) {
            val record = loadPending().purchases.singleOrNull { !it.awaitingPayment && it.matches(payment.purchase) }
                ?: return@withCurrentIdentity
            // A queued tap cannot authorize a replacement receipt or a new attempt on a different account.
            if (pendingProductsState.value.none { it === payment }) return@withCurrentIdentity
            operationState.value = verifyPurchases(
                mapOf(record to payment.retryMode), application.appGraph.premiumPresenter::completeOffer
            )
        }
    }

    private suspend fun recoverPurchases() {
        val identity = repository.currentIdentity() ?: return
        processPurchases(identity, queryPurchases(), GooglePlayPurchaseSource.Resume, restorePresentation = null)
    }

    private suspend fun processPurchases(
        identity: GoogleBillingIdentity,
        inventory: GooglePlayInventory,
        source: GooglePlayPurchaseSource,
        restorePresentation: AnalyticsPaywallPresentation?
    ) = repository.withCurrentIdentity(identity) {
        operationIdentity = identity
        val stored = loadPending()
        val records = stored.purchases.associateBy { it.token }.toMutableMap()
        val toVerify = mutableMapOf<GooglePlayPendingPurchase, GooglePurchaseMode>()
        val tokens = mutableSetOf<String>()
        val restoring = source == GooglePlayPurchaseSource.Restore
        val update = source as? GooglePlayPurchaseSource.Update
        val launches = stored.launches.toMutableList()
        val sheet = openSheet?.takeIf { update == null || update.launch == it }
        val knownCandidates = candidateIdsByToken(stored)
        // Check the whole delivery before consuming any launch. Two new tokens can compete for the same sheet.
        val candidatesByToken = inventory.purchases.associate { purchase ->
            val originalIds = knownCandidates[purchase.purchaseToken]
            purchase.purchaseToken to stored.launches.filter { launch ->
                launch.matches(purchase) && (originalIds == null || launch.launchId in originalIds) &&
                    (update == null || launch in update.candidates)
            }
        }
        val claims = knownCandidates + candidatesByToken.mapValues { (_, candidates) ->
            candidates.mapNotNullTo(mutableSetOf()) { it.launchId }
        }
        var failure: GooglePlaySubscriptionOperationState.Failed? = null

        for (purchase in inventory.purchases) {
            val product = checkNotNull(purchase.nibomoProduct())
            val token = purchase.purchaseToken
            val previous = records[token]
            val candidates = candidatesByToken.getValue(token)
            val unique = candidates.uncontestedLaunch(token, claims)
            val matched = unique?.takeIf { it.account.identity == identity }
            if (matched == null && sheet in candidates) ambiguousSheetTokens.add(token)
            if (update != null && token in ambiguousSheetTokens &&
                sheet != null && sheet.matches(purchase)
            ) {
                // Let the user try again, but keep the sheet identifiable for a definite rejection.
                ambiguousUpdateLaunchIds.add(checkNotNull(sheet.launchId))
            }
            // Play may deliver an older payment state after a foreground query observed the charge.
            val alreadyPurchased = previous?.awaitingPayment == false || token in settledUpdateTokens
            if (alreadyPurchased && purchase.purchaseState == Purchase.PurchaseState.PENDING) continue
            if (update != null && matched == null && alreadyPurchased &&
                (previous == null || (previous.identity == identity && previous.product == product))
            ) continue
            tokens.add(token)
            if (!restoring && ((previous != null && previous.identity != identity) ||
                candidates.any { it.account.identity != identity })
            ) {
                failure = failureState(GoogleBillingIdentityChangedException(), product)
                continue
            }
            if ((previous != null && previous.product != product) ||
                (purchase.purchaseState != Purchase.PurchaseState.PURCHASED && purchase.purchaseState != Purchase.PurchaseState.PENDING)
            ) {
                failure = failureState(GooglePlayBillingException(BillingResponseCode.ERROR), product)
                continue
            }
            // A migrated selection can follow Restore without claiming the guest's checkout report.
            val resolved = matched ?: unique?.takeIf { restoring && it.hasMergedCapture(identity) }
            val fromSheet = matched != null && matched == activeLaunch && (update == null || matched == update.launch)
            val presentation = if (restoring) restorePresentation else matched?.launchId?.let(launchPresentations::get)
            if (presentation != null) receiptPresentations[token] = presentation
            if (fromSheet) {
                if (restoring) pendingPurchaseReport = null
                else reportPurchaseFinished(purchaseResult(BillingResponseCode.OK, listOf(purchase)))
                activeLaunch = null
            }
            // A foreground query can beat the listener. It still cannot authorize a transfer.
            val mode = if (restoring || (update != null && fromSheet)) {
                GooglePurchaseMode.EXPLICIT
            } else GooglePurchaseMode.PASSIVE
            val record = GooglePlayPendingPurchase(
                token = token,
                identity = identity,
                product = product,
                mode = if (mode == GooglePurchaseMode.EXPLICIT) mode else previous?.mode ?: mode,
                awaitingPayment = purchase.purchaseState == Purchase.PurchaseState.PENDING,
                stylePresentationId = previous?.stylePresentationId ?: resolved?.stylePresentationId
                    ?: candidates.sharedStyleCapture(identity),
                candidateLaunchIds = when {
                    resolved != null || (previous != null && previous.identity != identity) -> emptySet()
                    candidates.all { it.launchId != null && it.account.identity == identity } -> claims.getValue(token)
                    else -> emptySet()
                }
            )
            if (resolved != null) launches.remove(resolved)
            records[token] = record
            if (!record.awaitingPayment) toVerify[record] = mode
        }
        val cancelled = mutableSetOf<String>()
        for (record in stored.purchases) {
            if (record.identity != identity || record.token in tokens) continue
            // A missing pending payment is a cancellation only after a successful query of its type.
            if (record.awaitingPayment) {
                if (update == null && record.product !in inventory.failures) {
                    records.remove(record.token)
                    record.stylePresentationId?.let(cancelled::add)
                }
            } else if (update == null) {
                // Restore can transfer only the purchases Play actually returned.
                toVerify[record] = GooglePurchaseMode.PASSIVE
            }
        }
        val next = GooglePlayPendingState(launches, records.values.toList())
        for (id in cancelled) {
            if (!next.retainsStyleCapture(id)) cancelStyleCapture(id)
        }
        if (next != stored) savePending(next)
        if (update != null && tokens.isEmpty() && inventory.failures.isEmpty() &&
            openSheet == sheet
        ) return@withCurrentIdentity
        val presenter = application.appGraph.premiumPresenter
        var restoredOffer: AnalyticsPaywallPresentation? = null
        val result = verifyPurchases(toVerify) { offer, access ->
            if (!restoring && offer != pendingPurchaseReport?.presentation) presenter.completeOffer(offer, access)
            else if (offer == restorePresentation) restoredOffer = offer
        }
        if (result is GooglePlaySubscriptionOperationState.Failed) failure = result
        val awaiting = records.values.firstOrNull { it.identity == identity && it.awaitingPayment }
        val inventoryFailure = inventory.failures.entries.firstOrNull()?.let { (product, error) -> failureState(error, product) }
        val active = openSheet
        val outcome = when {
            failure?.phase == GooglePlaySubscriptionFailurePhase.ENTITLEMENT -> failure
            active != null && (active != sheet || failure?.product != active.product) ->
                GooglePlaySubscriptionOperationState.Purchasing(active.account.identity, active.product)
            failure != null -> failure
            update != null && inventoryFailure != null -> inventoryFailure
            awaiting != null -> GooglePlaySubscriptionOperationState.Pending(identity, awaiting.product)
            restoring && inventoryFailure != null -> inventoryFailure
            result is GooglePlaySubscriptionOperationState.Complete -> result
            inventoryFailure != null -> inventoryFailure
            restoring -> GooglePlaySubscriptionOperationState.NothingToRestore
            else -> GooglePlaySubscriptionOperationState.Idle
        }
        operationState.value = outcome
        if (outcome is GooglePlaySubscriptionOperationState.Complete) {
            restoredOffer?.let { presenter.completeOffer(it, outcome.entitlement) }
        }
    }

    private suspend fun verifyPurchases(
        purchases: Map<GooglePlayPendingPurchase, GooglePurchaseMode>,
        onOfferVerified: (AnalyticsPaywallPresentation, CloudEntitlement) -> Unit
    ): GooglePlaySubscriptionOperationState {
        var failure: GooglePlaySubscriptionOperationState.Failed? = null
        var result: GooglePlaySubscriptionOperationState.Complete? = null
        var terminated: GooglePlayPendingPurchase? = null
        for ((record, mode) in purchases) {
            operationProduct = record.product
            operationIdentity = record.identity
            val failed = try {
                val offer = receiptPresentations[record.token]
                val verified = verify(record, mode)
                if (verified is GooglePlaySubscriptionOperationState.Complete) {
                    result = verified
                    if (offer != null) onOfferVerified(offer, verified.entitlement)
                }
                verified as? GooglePlaySubscriptionOperationState.Failed
            } catch (error: CancellationException) {
                throw error
            } catch (_: GooglePurchaseTerminatedException) {
                terminated = record
                try {
                    discardPurchase(record)
                    null
                } catch (error: GooglePlaySubscriptionStorageException) {
                    failureState(error, record.product)
                }
            } catch (error: Exception) {
                failureState(error, record.product)
            }
            if (failed != null) {
                failure = failed
                pendingProductsState.value = pendingProductsState.value.mapTo(mutableSetOf()) { payment ->
                    if (!payment.purchase.matches(record)) payment else payment.copy(
                        failure = failed,
                        retryMode = if (mode == GooglePurchaseMode.EXPLICIT) mode else payment.retryMode
                    )
                }
            }
        }
        // A terminal response bypasses verification's normal sync. Refresh once for the whole account.
        if (terminated != null) {
            val entitlement = try {
                checkNotNull(repository.syncEntitlement(terminated.identity)) {
                    "The server did not return the current account entitlement."
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                return failureState(error, terminated.product).copy(phase = GooglePlaySubscriptionFailurePhase.ENTITLEMENT)
            }
            result = result?.takeIf { it.product.confirmedAccess(entitlement) == true }?.copy(entitlement = entitlement)
        }
        return failure ?: result ?: GooglePlaySubscriptionOperationState.Idle
    }

    private suspend fun verify(
        purchase: GooglePlayPendingPurchase,
        mode: GooglePurchaseMode
    ): GooglePlaySubscriptionOperationState {
        check(!purchase.awaitingPayment) { "A pending Google Play payment cannot be verified." }
        if (openSheet == null) {
            operationState.value = GooglePlaySubscriptionOperationState.Verifying(purchase.identity, purchase.product)
        }
        val entitlement = repository.verifyPurchase(purchase.identity, purchase.token, purchase.product, mode)
        val access = entitlement?.let { purchase.product.confirmedAccess(it) }
        if (entitlement == null || access != true) {
            // A local payment or Restore keeps its explicit intent even during passive replay.
            if (access == false && mode == GooglePurchaseMode.PASSIVE && purchase.mode == GooglePurchaseMode.PASSIVE) {
                discardPurchase(purchase)
            }
            return GooglePlaySubscriptionOperationState.Failed(
                if (access == null) GooglePlaySubscriptionFailure.VERIFICATION_FAILED
                    else GooglePlaySubscriptionFailure.ENTITLEMENT_NOT_GRANTED,
                null,
                GooglePlaySubscriptionFailurePhase.PURCHASE_RECOVERY, purchase.product, purchase.identity
            )
        }
        confirmStyleCapture(purchase)
        removePendingPurchase(purchase)
        settledUpdateTokens[purchase.token] = purchase.takeIf { it.candidateLaunchIds.isNotEmpty() }
        return GooglePlaySubscriptionOperationState.Complete(purchase.identity, purchase.product, entitlement)
    }

    private suspend fun removePendingPurchase(purchase: GooglePlayPendingPurchase): GooglePlayPendingState {
        val pending = loadPending()
        val remaining = pending.copy(purchases = pending.purchases.filterNot { !it.awaitingPayment && it.matches(purchase) })
        savePending(remaining)
        return remaining
    }

    private suspend fun discardPurchase(purchase: GooglePlayPendingPurchase) {
        val remaining = removePendingPurchase(purchase)
        settledUpdateTokens[purchase.token] = null
        val id = purchase.stylePresentationId
        if (id != null && !remaining.retainsStyleCapture(id)) cancelStyleCapture(id)
    }

    private fun reportPurchaseFinished(result: GooglePlayPurchaseResult) {
        val report = pendingPurchaseReport ?: return
        pendingPurchaseReport = null
        trackPurchaseFinished(report, result)
    }

    private fun trackPurchaseFinished(report: GooglePlayPurchaseReport, result: GooglePlayPurchaseResult) {
        analytics.track(event = AnalyticsEvent.PurchaseFinished(
            outcome = result.outcome,
            errorCode = result.errorCode,
            presentation = report.presentation,
            screen = report.analyticsSurface,
            kind = report.product.analyticsKind,
            period = report.period
        ))
    }

    private fun trackRestoreFinished(outcome: AnalyticsPurchaseRestoreOutcome, analyticsSurface: AnalyticsSurface?) {
        analytics.track(event = AnalyticsEvent.PurchaseRestoreFinished(outcome = outcome, screen = analyticsSurface))
    }

    private fun candidateIdsByToken(state: GooglePlayPendingState): Map<String, Set<UUID>> =
        settledUpdateTokens.mapValues { it.value?.candidateLaunchIds.orEmpty() } +
            state.purchases.associate { it.token to it.candidateLaunchIds }

    private suspend fun cancelLaunch() {
        val launch = checkNotNull(activeLaunch)
        pendingPurchaseReport = null
        ambiguousUpdateLaunchIds.add(checkNotNull(launch.launchId))
        removeRejectedLaunch(launch)
        activeLaunch = null
        operationState.value = GooglePlaySubscriptionOperationState.Idle
    }

    private suspend fun removeRejectedLaunch(launch: GooglePlayLaunch) {
        val rejectedId = checkNotNull(launch.launchId)
        val pending = loadPending()
        val launches = pending.launches.toMutableList()
        if (!launches.remove(launch)) return
        val known = candidateIdsByToken(pending)
        val resolvedLaunches = mutableMapOf<String, UUID>()
        fun narrow(record: GooglePlayPendingPurchase): GooglePlayPendingPurchase {
            if (rejectedId !in record.candidateLaunchIds) return record
            val candidates = launches.filter {
                it.launchId in record.candidateLaunchIds && it.product == record.product && it.account == launch.account
            }
            val matched = candidates.uncontestedLaunch(record.token, known)?.takeIf { it.account.identity == record.identity }
            if (matched != null) {
                launches.remove(matched)
                resolvedLaunches[record.token] = checkNotNull(matched.launchId)
            }
            return record.afterRejection(rejectedId, matched, candidates.sharedStyleCapture(record.identity))
        }
        val purchases = pending.purchases.map(::narrow)
        val verified = settledUpdateTokens.values.filterNotNull().filter { rejectedId in it.candidateLaunchIds }
        val narrowed = verified.map { receipt ->
            val remaining = narrow(receipt)
            if (receipt.stylePresentationId == null) confirmStyleCapture(remaining)
            remaining
        }
        val next = GooglePlayPendingState(launches, purchases)
        val id = launch.stylePresentationId
        if (id != null && !next.retainsStyleCapture(id)) cancelStyleCapture(id)
        savePending(next, resolvedLaunches)
        for (receipt in narrowed) {
            settledUpdateTokens[receipt.token] = receipt.takeIf { it.candidateLaunchIds.isNotEmpty() }
        }
    }

    private suspend fun GooglePlayLaunch.hasMergedCapture(identity: GoogleBillingIdentity): Boolean {
        val id = stylePresentationId ?: return false
        if (account.identity.apiBaseUrl != identity.apiBaseUrl) return false
        return withStyleCapture {
            stylePreview.hasMergedCapture(identity.apiBaseUrl, account.identity.userId, identity.userId, id)
        }
    }

    private suspend fun confirmStyleCapture(purchase: GooglePlayPendingPurchase) {
        val id = purchase.stylePresentationId ?: return
        withStyleCapture {
            stylePreview.confirmPurchase(purchase.identity.apiBaseUrl, purchase.identity.userId, id) {
                purchase.product.confirmedAccess(it) == true
            }
        }
    }

    private suspend fun cancelStyleCapture(id: String) = withStyleCapture { stylePreview.cancelPurchase(id) }

    private suspend fun <T> withStyleCapture(action: suspend () -> T): T {
        try {
            return action()
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            throw GooglePlaySubscriptionStorageException().apply { initCause(error) }
        }
    }

    private suspend fun queryPurchases(): GooglePlayInventory {
        try {
            connect()
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            Log.w(googlePlaySubscriptionLogTag, "event=google_play_connection_failed " +
                "responseCode=${(error as? GooglePlayBillingException)?.responseCode} errorType=${error.javaClass.name}")
            return GooglePlayInventory(emptyList(), GooglePlayProduct.entries.associateWith { error })
        }
        val purchases = mutableListOf<Purchase>()
        val failures = mutableMapOf<GooglePlayProduct, Exception>()
        for (product in GooglePlayProduct.entries) {
            try {
                val result = billingClient.queryPurchasesAsync(
                    QueryPurchasesParams.newBuilder().setProductType(product.playType).build()
                )
                requireBillingSuccess(result.billingResult)
                purchases.addAll(result.purchasesList.filter { it.nibomoProduct() == product })
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                failures[product] = error
                Log.w(googlePlaySubscriptionLogTag, "event=google_play_purchase_query_failed productId=${product.productId} " +
                    "responseCode=${(error as? GooglePlayBillingException)?.responseCode} errorType=${error.javaClass.name}")
            }
        }
        return GooglePlayInventory(purchases.distinctByToken(), failures)
    }

    private suspend fun connect() {
        check(!closed) { "Google Play billing connector is closed." }
        if (connectedOnce) return
        val result: BillingResult = suspendCancellableCoroutine { continuation ->
            billingClient.startConnection(object : BillingClientStateListener {
                override fun onBillingSetupFinished(result: BillingResult) {
                    if (continuation.isActive) continuation.resume(result)
                }
                override fun onBillingServiceDisconnected() {
                    if (continuation.isActive) {
                        continuation.resume(BillingResult.newBuilder()
                            .setResponseCode(BillingResponseCode.SERVICE_DISCONNECTED).build())
                    }
                    // enableAutoServiceReconnection reconnects on the next BillingClient request.
                }
            })
        }
        requireBillingSuccess(result)
        connectedOnce = true
    }

    private fun runOperation(block: suspend () -> Unit): Job = scope.launch {
        mutex.withLock {
            // Purchase callbacks can fail while loading storage, before Verifying is published.
            failurePhase = GooglePlaySubscriptionFailurePhase.PURCHASE_RECOVERY
            operationProduct = null
            operationIdentity = null
            try {
                block()
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                operationState.value = failureState(error, operationProduct)
            }
        }
    }

    private fun failureState(error: Exception, product: GooglePlayProduct?): GooglePlaySubscriptionOperationState.Failed {
        return GooglePlaySubscriptionOperationState.Failed(
            failure = when (error) {
                is GoogleBillingIdentityChangedException -> GooglePlaySubscriptionFailure.IDENTITY_CHANGED
                is GooglePlaySubscriptionStorageException -> GooglePlaySubscriptionFailure.LOCAL_STORAGE_FAILED
                is GooglePlayBillingException -> GooglePlaySubscriptionFailure.PURCHASE_FAILED
                else -> GooglePlaySubscriptionFailure.VERIFICATION_FAILED
            },
            responseCode = (error as? GooglePlayBillingException)?.responseCode,
            phase = failurePhase,
            product = product,
            identity = operationIdentity
        )
    }

    private suspend fun loadPending(): GooglePlayPendingState =
        withContext(Dispatchers.IO) { pendingStore.load() }.also(::publishPendingProducts)

    private suspend fun savePending(state: GooglePlayPendingState) = savePending(state, emptyMap())

    private suspend fun writePending(state: GooglePlayPendingState) =
        withContext(Dispatchers.IO) { pendingStore.save(state) }

    private suspend fun savePending(state: GooglePlayPendingState, resolvedLaunches: Map<String, UUID>) {
        writePending(state)
        for ((token, launchId) in resolvedLaunches) {
            launchPresentations[launchId]?.let { receiptPresentations[token] = it }
        }
        publishPendingProducts(state)
    }

    private fun publishPendingProducts(state: GooglePlayPendingState) {
        submittedLaunches = state.launches
        for (purchase in state.purchases) settledUpdateTokens.remove(purchase.token)
        ambiguousUpdateLaunchIds.removeAll { id -> state.launches.none { it.launchId == id } }
        launchPresentations.keys.removeAll { id -> state.launches.none { it.launchId == id } }
        receiptPresentations.keys.removeAll { token -> state.purchases.none { it.token == token } }
        val previous = pendingProductsState.value
        pendingProductsState.value = state.purchases.mapTo(mutableSetOf()) { record ->
            previous.singleOrNull {
                it.purchase.matches(record) && it.awaitingPayment == record.awaitingPayment && it.purchase.mode == record.mode
            } ?: GooglePlayPendingProduct(record, failure = null, retryMode = GooglePurchaseMode.PASSIVE)
        }
    }
}

@get:BillingClient.ProductType
private val GooglePlayProduct.playType: String
    get() = when (this) {
        GooglePlayProduct.PREMIUM -> BillingClient.ProductType.SUBS
        GooglePlayProduct.STYLES -> BillingClient.ProductType.INAPP
    }

private val GooglePlayProduct.analyticsKind: AnalyticsPurchaseKind
    get() = when (this) {
        GooglePlayProduct.PREMIUM -> AnalyticsPurchaseKind.SUBSCRIPTION
        GooglePlayProduct.STYLES -> AnalyticsPurchaseKind.ONE_TIME
    }

private fun GooglePlayProduct.confirmedAccess(entitlement: CloudEntitlement): Boolean? {
    val granted = when (this) {
        GooglePlayProduct.PREMIUM -> entitlement.hasPremiumAi
        GooglePlayProduct.STYLES -> entitlement.ownsStyles
    }
    return if (granted == true && !hasStyleAccess(entitlement)) null else granted
}

private fun List<Purchase>.distinctByToken(): List<Purchase> =
    sortedByDescending { it.purchaseState == Purchase.PurchaseState.PURCHASED }.distinctBy { it.purchaseToken }

private fun Purchase.nibomoProduct(): GooglePlayProduct? {
    val item = productsList.singleOrNull() ?: return null
    if (item.quantity != 1 || purchaseToken.isBlank()) return null
    return GooglePlayProduct.entries.firstOrNull { it.productId == item.productId }
}

private fun GooglePlayLaunch.matches(purchase: Purchase): Boolean =
    product == purchase.nibomoProduct() && account.obfuscatedAccountId == purchase.accountIdentifiers?.obfuscatedAccountId

private fun List<GooglePlayLaunch>.uncontestedLaunch(
    token: String,
    knownCandidates: Map<String, Set<UUID>>
): GooglePlayLaunch? = singleOrNull()?.takeIf { launch ->
    launch.launchId != null && knownCandidates.none { (other, ids) -> other != token && launch.launchId in ids }
}

private fun List<GooglePlayLaunch>.sharedStyleCapture(identity: GoogleBillingIdentity): String? {
    if (size < 2) return null
    val id = first().stylePresentationId ?: return null
    return id.takeIf { all { it.launchId != null && it.account.identity == identity && it.stylePresentationId == id } }
}

private fun GooglePlayPendingPurchase.matches(other: GooglePlayPendingPurchase): Boolean =
    identity == other.identity && product == other.product && token == other.token

private fun purchaseResult(responseCode: Int, purchases: List<Purchase>): GooglePlayPurchaseResult {
    val states = purchases.map { purchase -> purchase.purchaseState }
    return when {
        responseCode == BillingResponseCode.USER_CANCELED -> GooglePlayPurchaseResult(AnalyticsPurchaseOutcome.CANCELLED, null)
        responseCode != BillingResponseCode.OK -> GooglePlayPurchaseResult(
            AnalyticsPurchaseOutcome.FAILED,
            AnalyticsPurchaseErrorCode(AnalyticsPurchaseErrorSource.PLAY, billingResponseCodeName(responseCode))
        )
        states.contains(Purchase.PurchaseState.PURCHASED) -> GooglePlayPurchaseResult(AnalyticsPurchaseOutcome.COMPLETED, null)
        states.contains(Purchase.PurchaseState.PENDING) -> GooglePlayPurchaseResult(AnalyticsPurchaseOutcome.PENDING, null)
        else -> GooglePlayPurchaseResult(
            AnalyticsPurchaseOutcome.FAILED,
            AnalyticsPurchaseErrorCode(AnalyticsPurchaseErrorSource.APP, "no_matching_purchase")
        )
    }
}

/** The BillingResponseCode constant name; a code this library version does not name stays an integer. */
private fun billingResponseCodeName(responseCode: Int): String {
    return when (responseCode) {
        BillingResponseCode.FEATURE_NOT_SUPPORTED -> "FEATURE_NOT_SUPPORTED"
        BillingResponseCode.SERVICE_DISCONNECTED -> "SERVICE_DISCONNECTED"
        BillingResponseCode.OK -> "OK"
        BillingResponseCode.USER_CANCELED -> "USER_CANCELED"
        BillingResponseCode.SERVICE_UNAVAILABLE -> "SERVICE_UNAVAILABLE"
        BillingResponseCode.BILLING_UNAVAILABLE -> "BILLING_UNAVAILABLE"
        BillingResponseCode.ITEM_UNAVAILABLE -> "ITEM_UNAVAILABLE"
        BillingResponseCode.DEVELOPER_ERROR -> "DEVELOPER_ERROR"
        BillingResponseCode.ERROR -> "ERROR"
        BillingResponseCode.ITEM_ALREADY_OWNED -> "ITEM_ALREADY_OWNED"
        BillingResponseCode.ITEM_NOT_OWNED -> "ITEM_NOT_OWNED"
        BillingResponseCode.NETWORK_ERROR -> "NETWORK_ERROR"
        else -> responseCode.toString()
    }
}

private fun GooglePlayOffer.matches(available: GooglePlayOffer?): Boolean =
    this === available || this is GooglePlaySubscriptionOffer && available is GooglePlaySubscriptionOffer &&
        quote == available.quote

private fun isSameGooglePlayOffer(first: GooglePlayStylesOffer, second: GooglePlayStylesOffer): Boolean {
    return first.offerToken == second.offerToken && first.purchaseOptionId == second.purchaseOptionId &&
        first.formattedPrice == second.formattedPrice && first.priceAmountMicros == second.priceAmountMicros &&
        first.priceCurrencyCode == second.priceCurrencyCode
}

private fun requireBillingSuccess(result: BillingResult) {
    if (result.responseCode != BillingResponseCode.OK) throw GooglePlayBillingException(result.responseCode)
}
