package com.flashcardsopensourceapp.app.store

import android.app.Activity
import android.content.Context
import android.util.Log
import androidx.lifecycle.DefaultLifecycleObserver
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
import com.flashcardsopensourceapp.app.observability.renderSanitizedThrowableLogFields
import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallPresentation
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPurchaseErrorCode
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPurchaseErrorSource
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPurchaseKind
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPurchaseOfferType
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPurchaseOutcome
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPurchaseRestoreOutcome
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.data.local.repository.billing.GoogleBillingIdentity
import com.flashcardsopensourceapp.data.local.repository.billing.GoogleBillingIdentityChangedException
import com.flashcardsopensourceapp.data.local.repository.billing.GooglePlayBillingRepository
import com.flashcardsopensourceapp.data.local.cloud.remote.billing.GooglePlayProduct
import com.flashcardsopensourceapp.data.local.cloud.remote.billing.GooglePurchaseMode
import com.flashcardsopensourceapp.data.local.cloud.remote.billing.GooglePurchaseTerminatedException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement
import com.flashcardsopensourceapp.data.local.model.cloud.hasPremiumAccess
import com.flashcardsopensourceapp.data.local.model.cloud.hasStyleAccess
import kotlin.coroutines.resume
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.job
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

private const val googlePlaySubscriptionLogTag: String = "GooglePlaySubscription"

private class GooglePlayBillingException(val responseCode: Int) : IllegalStateException("Google Play billing request failed.")

private data class GooglePlayPurchaseReport(
    val product: GooglePlayProduct,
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
    val isAlreadyCovered: (CloudEntitlement) -> Boolean,
    val purchaseReport: GooglePlayPurchaseReport
)

private class GooglePlayInventory(
    val purchases: List<Purchase>,
    val failures: Map<GooglePlayProduct, Exception>
)

private class GooglePlayVerificationRetry(
    val failure: GooglePlaySubscriptionOperationState.Failed,
    val purchase: GooglePlayPendingPurchase
)

private enum class GooglePlayPurchaseSource { UPDATE, RESTORE, RESUME }

class GooglePlaySubscriptionConnector(
    context: Context,
    private val repository: GooglePlayBillingRepository,
    private val analytics: Analytics
) : DefaultLifecycleObserver {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val mutex = Mutex()
    private val pendingStore = GooglePlaySubscriptionPendingStore(context.noBackupFilesDir)
    private val offerState = MutableStateFlow<GooglePlaySubscriptionOfferState>(GooglePlaySubscriptionOfferState.NotLoaded)
    private val stylesOfferState = MutableStateFlow<GooglePlayStylesOfferState>(GooglePlayStylesOfferState.NotLoaded)
    private val operationState = MutableStateFlow<GooglePlaySubscriptionOperationState>(GooglePlaySubscriptionOperationState.Idle)
    val offer: StateFlow<GooglePlaySubscriptionOfferState> = offerState.asStateFlow()
    val stylesOffer: StateFlow<GooglePlayStylesOfferState> = stylesOfferState.asStateFlow()
    val operation: StateFlow<GooglePlaySubscriptionOperationState> = operationState.asStateFlow()
    private var activeLaunch: GooglePlayLaunch? = null
    private val settledUpdateTokens = mutableSetOf<String>()
    // Lives only in memory: a sheet whose result arrives after process death reports no outcome.
    private var pendingPurchaseReport: GooglePlayPurchaseReport? = null
    private var purchasePreparationReport: GooglePlayPurchasePreparationReport? = null
    private var verificationRetry: GooglePlayVerificationRetry? = null
    private var failurePhase = GooglePlaySubscriptionFailurePhase.PURCHASE_RECOVERY
    private var operationProduct: GooglePlayProduct? = null
    private var connectedOnce = false
    private var closed = false
    private val billingClient = BillingClient.newBuilder(context.applicationContext)
        .setListener { result, purchases ->
            runOperation {
                handleBillingResult(result.responseCode, purchases.orEmpty())
            }
        }
        .enablePendingPurchases(PendingPurchasesParams.newBuilder().enableOneTimeProducts().build())
        .enableAutoServiceReconnection()
        .build()

    init {
        scope.launch {
            var receivedInitialIdentity = false
            repository.observeIdentity().collect { identity ->
                settledUpdateTokens.clear()
                if (activeLaunch?.account?.identity != identity) {
                    pendingPurchaseReport = null
                    activeLaunch = null
                }
                val preparation = purchasePreparationReport
                if (preparation?.identity != null && preparation.identity != identity) {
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
                    is GooglePlaySubscriptionOperationState.Failed ->
                        verificationRetry?.takeIf { it.failure === state }?.purchase?.identity
                    else -> null
                }
                if (verificationRetry?.purchase?.identity != identity) verificationRetry = null
                if (stateIdentity != null && stateIdentity != identity) {
                    operationState.value = GooglePlaySubscriptionOperationState.Idle
                }
                // The initial identity is handled by the process lifecycle's first onResume.
                if (receivedInitialIdentity && identity != null) resume()
                receivedInitialIdentity = true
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

    fun loadOffer(): Job = scope.launch {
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

    private suspend fun refreshOffers() {
        // Keep the displayed instance when its terms are unchanged, including a tap during refresh.
        offerState.value = queryOffer(
            product = GooglePlayProduct.PREMIUM,
            failed = if (offerState.value == GooglePlaySubscriptionOfferState.NotLoaded) offerState.value
                else GooglePlaySubscriptionOfferState.Failed(GooglePlaySubscriptionFailure.STORE_UNAVAILABLE)
        ) { details ->
            val selected = details?.let(::selectGooglePlaySubscriptionOffer)
                ?: return@queryOffer GooglePlaySubscriptionOfferState.Unavailable
            val current = offerState.value as? GooglePlaySubscriptionOfferState.Available
            if (current != null && isSameGooglePlayOffer(current.offer, selected)) current
                else GooglePlaySubscriptionOfferState.Available(selected)
        }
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

    fun refreshEntitlement(): Job = runOperation {
        failurePhase = GooglePlaySubscriptionFailurePhase.ENTITLEMENT
        operationState.value = GooglePlaySubscriptionOperationState.Loading
        checkNotNull(repository.refreshEntitlement()) { "The server did not return the current account entitlement." }
        operationState.value = GooglePlaySubscriptionOperationState.Idle
    }

    fun purchase(
        activity: Activity,
        displayedOffer: GooglePlaySubscriptionOffer,
        analyticsSurface: AnalyticsSurface?,
        presentation: AnalyticsPaywallPresentation?
    ): Job = purchase(activity, displayedOffer, analyticsSurface, presentation, ::hasPremiumAccess)

    // The paywall supplies its product-specific access check to repeat on the fresh snapshot.
    fun purchase(
        activity: Activity,
        displayedOffer: GooglePlayOffer,
        analyticsSurface: AnalyticsSurface?,
        presentation: AnalyticsPaywallPresentation?,
        isAlreadyCovered: (CloudEntitlement) -> Boolean
    ): Job = runOperation {
        if (activeLaunch != null) return@runOperation
        failurePhase = GooglePlaySubscriptionFailurePhase.PURCHASE_PREPARATION
        operationProduct = displayedOffer.product
        purchasePreparationReport = null
        preparePurchase(
            activity,
            displayedOffer,
            GooglePlayPurchasePreparationReport(
                identity = repository.currentIdentity(),
                offer = displayedOffer,
                isAlreadyCovered = isAlreadyCovered,
                purchaseReport = GooglePlayPurchaseReport(displayedOffer.product, analyticsSurface, presentation)
            )
        )
    }

    private suspend fun preparePurchase(
        activity: Activity,
        displayedOffer: GooglePlayOffer,
        preparationReport: GooglePlayPurchasePreparationReport
    ) {
        if (activeLaunch != null) return
        val available = when (displayedOffer) {
            is GooglePlaySubscriptionOffer -> (offerState.value as? GooglePlaySubscriptionOfferState.Available)?.offer
            is GooglePlayStylesOffer -> (stylesOfferState.value as? GooglePlayStylesOfferState.Available)?.offer
        }
        val product = displayedOffer.product
        operationProduct = product
        if (available !== displayedOffer || preparationReport.offer !== displayedOffer) {
            operationState.value = GooglePlaySubscriptionOperationState.Failed(
                GooglePlaySubscriptionFailure.OFFER_CHANGED, null, GooglePlaySubscriptionFailurePhase.PURCHASE_PREPARATION, product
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
                purchasePreparationReport = preparationReport.copy(identity = identity)
            }
        }
        repository.withCurrentIdentity(account.identity) {
            val entitlement = checkNotNull(repository.refreshEntitlement()) {
                "The server did not return the current account entitlement."
            }
            val access = product.confirmedAccess(entitlement)
            if (access != false || preparationReport.isAlreadyCovered(entitlement)) {
                purchasePreparationReport = null
                operationState.value = if (access == true) {
                    GooglePlaySubscriptionOperationState.Complete(account.identity, product, entitlement)
                } else {
                    GooglePlaySubscriptionOperationState.Failed(
                        GooglePlaySubscriptionFailure.VERIFICATION_FAILED, null,
                        GooglePlaySubscriptionFailurePhase.ENTITLEMENT, product
                    )
                }
                return@withCurrentIdentity
            }
            val pending = loadPending()
            val existing = pending.purchases.firstOrNull { it.identity == account.identity && it.product == product }
            if (existing != null) {
                purchasePreparationReport = null
                operationState.value = if (existing.awaitingPayment) {
                    GooglePlaySubscriptionOperationState.Pending(account.identity, product)
                } else {
                    GooglePlaySubscriptionOperationState.Failed(
                        GooglePlaySubscriptionFailure.VERIFICATION_FAILED, null,
                        GooglePlaySubscriptionFailurePhase.PURCHASE_RECOVERY, product
                    )
                }
                return@withCurrentIdentity
            }
            val launch = GooglePlayLaunch(account, product)
            savePending(pending.copy(launch = launch))
            withContext(Dispatchers.Main.immediate) {
                val billingFlowParams = BillingFlowParams.newBuilder()
                    .setObfuscatedAccountId(account.obfuscatedAccountId)
                    .setProductDetailsParamsList(listOf(BillingFlowParams.ProductDetailsParams.newBuilder()
                        .setProductDetails(displayedOffer.productDetails)
                        .setOfferToken(displayedOffer.offerToken).build()))
                    .build()
                failurePhase = GooglePlaySubscriptionFailurePhase.PURCHASE_RECOVERY
                purchasePreparationReport = null
                activeLaunch = launch
                operationState.value = GooglePlaySubscriptionOperationState.Purchasing(account.identity, product)
                val report = preparationReport.purchaseReport
                pendingPurchaseReport = report
                analytics.track(event = AnalyticsEvent.PurchaseStarted(
                    offerType = purchaseOfferType(displayedOffer),
                    presentation = report.presentation,
                    screen = report.analyticsSurface,
                    kind = product.analyticsKind
                ))
                val result = try {
                    billingClient.launchBillingFlow(activity, billingFlowParams)
                } catch (error: CancellationException) {
                    throw error
                } catch (error: RuntimeException) {
                    reportPurchaseFinished(GooglePlayPurchaseResult(
                        AnalyticsPurchaseOutcome.FAILED, AnalyticsPurchaseErrorCode(AnalyticsPurchaseErrorSource.APP, "launch_failed")
                    ))
                    clearLaunch()
                    Log.w(googlePlaySubscriptionLogTag, "event=google_play_launch_failed errorType=${error.javaClass.name}")
                    throw GooglePlayBillingException(BillingResponseCode.ERROR)
                }
                if (result.responseCode != BillingResponseCode.OK) {
                    handleBillingResult(result.responseCode, emptyList())
                }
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

    private suspend fun handleBillingResult(responseCode: Int, purchases: List<Purchase>) {
        val launch = activeLaunch
        operationProduct = launch?.product
        if (responseCode != BillingResponseCode.OK) {
            if (launch == null) return
            reportPurchaseFinished(purchaseResult(responseCode, emptyList()))
            clearLaunch()
            when (responseCode) {
                BillingResponseCode.USER_CANCELED -> Unit
                // An owned item requires deliberate Restore before it may change app owners.
                BillingResponseCode.ITEM_ALREADY_OWNED -> recoverPurchases()
                else -> throw GooglePlayBillingException(responseCode)
            }
            return
        }
        val updates = purchases.filter { purchase ->
            purchase.nibomoProduct() != null && purchase.purchaseToken !in settledUpdateTokens
        }.distinctByToken()
        val matching = updates.filter { launch?.matches(it) == true }
        var inventory = GooglePlayInventory(updates, emptyMap())
        if (launch != null && (purchases.isEmpty() || purchases.any { purchase ->
            purchase.purchaseToken !in settledUpdateTokens &&
                purchase.productsList.any { it.productId == launch.product.productId }
        })) {
            val result = purchaseResult(responseCode, matching)
            reportPurchaseFinished(result)
            if (result.outcome == AnalyticsPurchaseOutcome.FAILED) {
                clearLaunch()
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
            processPurchases(identity, inventory, GooglePlayPurchaseSource.UPDATE)
        } finally {
            if (matching.isNotEmpty()) activeLaunch = null
        }
    }

    fun restore(analyticsSurface: AnalyticsSurface?): Job = runOperation {
        if (activeLaunch != null) return@runOperation
        operationState.value = GooglePlaySubscriptionOperationState.Loading
        val identity = repository.prepareRestore()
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
        processPurchases(identity, inventory, GooglePlayPurchaseSource.RESTORE)
    }

    fun resume(): Job = runOperation { recoverPurchases() }

    fun retryVerification(): Job {
        // A queued tap must never authorize the next operation's failed purchase.
        val requestedFailure = operationState.value
        return runOperation {
            val identity = repository.currentIdentity() ?: throw GoogleBillingIdentityChangedException()
            val pending = loadPending().purchases.filter { it.identity == identity && !it.awaitingPayment }
            if (pending.isEmpty()) {
                recoverPurchases()
                return@runOperation
            }
            repository.withCurrentIdentity(identity) {
                val target = verificationRetry?.takeIf {
                    it.failure === requestedFailure && it.failure === operationState.value
                }?.purchase
                val matched = target?.let { purchase -> pending.singleOrNull { it.matches(purchase) } }
                operationState.value = verifyPurchases(pending.distinctBy { it.token }.associateWith {
                    if (it === matched) it.mode else GooglePurchaseMode.PASSIVE
                })
            }
        }
    }

    private suspend fun recoverPurchases() {
        val identity = repository.currentIdentity() ?: return
        processPurchases(identity, queryPurchases(), GooglePlayPurchaseSource.RESUME)
    }

    private suspend fun processPurchases(
        identity: GoogleBillingIdentity,
        inventory: GooglePlayInventory,
        source: GooglePlayPurchaseSource
    ) = repository.withCurrentIdentity(identity) {
        val stored = loadPending()
        val records = stored.purchases.associateBy { it.token }.toMutableMap()
        val toVerify = mutableMapOf<GooglePlayPendingPurchase, GooglePurchaseMode>()
        val tokens = mutableSetOf<String>()
        val restoring = source == GooglePlayPurchaseSource.RESTORE
        var launch = stored.launch
        var failure: GooglePlaySubscriptionOperationState.Failed? = null

        for (purchase in inventory.purchases) {
            val product = checkNotNull(purchase.nibomoProduct())
            val token = purchase.purchaseToken
            val previous = records[token]
            // Play may deliver an older payment state after a foreground query observed the charge.
            if (purchase.purchaseState == Purchase.PurchaseState.PENDING &&
                (previous?.awaitingPayment == false || token in settledUpdateTokens)
            ) continue
            if (source == GooglePlayPurchaseSource.UPDATE && previous?.identity == identity &&
                previous.product == product && !previous.awaitingPayment
            ) continue
            tokens.add(token)
            val matched = launch?.takeIf { it.matches(purchase) }
            val owner = previous?.identity ?: matched?.account?.identity
            if (!restoring && owner != null && owner != identity) {
                failure = failureState(GoogleBillingIdentityChangedException(), product)
                continue
            }
            if ((previous != null && previous.product != product) ||
                (purchase.purchaseState != Purchase.PurchaseState.PURCHASED && purchase.purchaseState != Purchase.PurchaseState.PENDING)
            ) {
                failure = failureState(GooglePlayBillingException(BillingResponseCode.ERROR), product)
                continue
            }
            // A foreground query can beat the listener. It still cannot transfer ownership.
            val fromSheet = activeLaunch?.matches(purchase) == true
            if (fromSheet) {
                if (source == GooglePlayPurchaseSource.RESUME) {
                    reportPurchaseFinished(purchaseResult(BillingResponseCode.OK, listOf(purchase)))
                }
                activeLaunch = null
            }
            val explicit = restoring || (source == GooglePlayPurchaseSource.UPDATE && fromSheet)
            val mode = if (explicit) GooglePurchaseMode.EXPLICIT else GooglePurchaseMode.PASSIVE
            val record = GooglePlayPendingPurchase(
                token = token,
                identity = identity,
                product = product,
                mode = if (explicit || matched != null) GooglePurchaseMode.EXPLICIT else previous?.mode ?: mode,
                awaitingPayment = purchase.purchaseState == Purchase.PurchaseState.PENDING
            )
            if (matched != null) launch = null
            records[token] = record
            if (!record.awaitingPayment) toVerify[record] = mode
        }
        for (record in stored.purchases) {
            if (record.identity != identity || record.token in tokens) continue
            // A missing pending payment is a cancellation only after a successful query of its type.
            if (record.awaitingPayment) {
                if (source != GooglePlayPurchaseSource.UPDATE && record.product !in inventory.failures) {
                    records.remove(record.token)
                }
            } else if (source != GooglePlayPurchaseSource.UPDATE) {
                // Restore can transfer only the purchases Play actually returned.
                toVerify[record] = GooglePurchaseMode.PASSIVE
            }
        }
        val next = GooglePlayPendingState(launch, records.values.toList())
        if (next != stored) savePending(next)
        if (source == GooglePlayPurchaseSource.UPDATE && tokens.isEmpty() && inventory.failures.isEmpty()) return@withCurrentIdentity
        val result = verifyPurchases(toVerify)
        if (result is GooglePlaySubscriptionOperationState.Failed) failure = result
        val awaiting = records.values.firstOrNull { it.identity == identity && it.awaitingPayment }
        val inventoryFailure = inventory.failures.entries.firstOrNull()?.let { (product, error) -> failureState(error, product) }
        val active = activeLaunch
        operationState.value = when {
            failure?.phase == GooglePlaySubscriptionFailurePhase.ENTITLEMENT -> failure
            active != null && failure?.product != active.product ->
                GooglePlaySubscriptionOperationState.Purchasing(active.account.identity, active.product)
            failure != null -> failure
            source == GooglePlayPurchaseSource.UPDATE && inventoryFailure != null -> inventoryFailure
            awaiting != null -> GooglePlaySubscriptionOperationState.Pending(identity, awaiting.product)
            restoring && inventoryFailure != null -> inventoryFailure
            result is GooglePlaySubscriptionOperationState.Complete -> result
            inventoryFailure != null -> inventoryFailure
            restoring -> GooglePlaySubscriptionOperationState.NothingToRestore
            else -> GooglePlaySubscriptionOperationState.Idle
        }
    }

    private suspend fun verifyPurchases(
        purchases: Map<GooglePlayPendingPurchase, GooglePurchaseMode>
    ): GooglePlaySubscriptionOperationState {
        var failure: GooglePlaySubscriptionOperationState.Failed? = null
        var result: GooglePlaySubscriptionOperationState.Complete? = null
        val explicitFailures = mutableListOf<GooglePlayVerificationRetry>()
        var terminated: GooglePlayPendingPurchase? = null
        for ((record, mode) in purchases) {
            operationProduct = record.product
            val failed = try {
                val verified = verify(record, mode)
                if (verified is GooglePlaySubscriptionOperationState.Complete) result = verified
                verified as? GooglePlaySubscriptionOperationState.Failed
            } catch (error: CancellationException) {
                throw error
            } catch (_: GooglePurchaseTerminatedException) {
                terminated = record
                try {
                    settlePurchase(record)
                } catch (error: GooglePlaySubscriptionStorageException) {
                    failure = failureState(error, record.product)
                }
                continue
            } catch (error: Exception) {
                failureState(error, record.product)
            }
            if (failed != null) {
                failure = failed
                if (mode == GooglePurchaseMode.EXPLICIT) {
                    explicitFailures.add(GooglePlayVerificationRetry(failed, record))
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
        verificationRetry = explicitFailures.singleOrNull()
        return verificationRetry?.failure ?: failure ?: result ?: GooglePlaySubscriptionOperationState.Idle
    }

    private suspend fun verify(
        purchase: GooglePlayPendingPurchase,
        mode: GooglePurchaseMode
    ): GooglePlaySubscriptionOperationState {
        check(!purchase.awaitingPayment) { "A pending Google Play payment cannot be verified." }
        operationState.value = GooglePlaySubscriptionOperationState.Verifying(purchase.identity, purchase.product)
        val entitlement = repository.verifyPurchase(purchase.identity, purchase.token, purchase.product, mode)
        val access = entitlement?.let { purchase.product.confirmedAccess(it) }
        if (entitlement == null || access != true) {
            // A local payment or Restore keeps its explicit intent even during passive replay.
            if (access == false && mode == GooglePurchaseMode.PASSIVE && purchase.mode == GooglePurchaseMode.PASSIVE) {
                settlePurchase(purchase)
            }
            return GooglePlaySubscriptionOperationState.Failed(
                if (access == null) GooglePlaySubscriptionFailure.VERIFICATION_FAILED
                    else GooglePlaySubscriptionFailure.ENTITLEMENT_NOT_GRANTED,
                null,
                GooglePlaySubscriptionFailurePhase.PURCHASE_RECOVERY, purchase.product
            )
        }
        settlePurchase(purchase)
        return GooglePlaySubscriptionOperationState.Complete(purchase.identity, purchase.product, entitlement)
    }

    private suspend fun settlePurchase(purchase: GooglePlayPendingPurchase) {
        val pending = loadPending()
        savePending(pending.copy(purchases = pending.purchases.filterNot { !it.awaitingPayment && it.matches(purchase) }))
        settledUpdateTokens.add(purchase.token)
    }

    private fun reportPurchaseFinished(result: GooglePlayPurchaseResult) {
        val report = pendingPurchaseReport ?: return
        pendingPurchaseReport = null
        analytics.track(event = AnalyticsEvent.PurchaseFinished(
            outcome = result.outcome,
            errorCode = result.errorCode,
            presentation = report.presentation,
            screen = report.analyticsSurface,
            kind = report.product.analyticsKind
        ))
    }

    private fun trackRestoreFinished(outcome: AnalyticsPurchaseRestoreOutcome, analyticsSurface: AnalyticsSurface?) {
        analytics.track(event = AnalyticsEvent.PurchaseRestoreFinished(outcome = outcome, screen = analyticsSurface))
    }

    private suspend fun clearLaunch() {
        val launch = activeLaunch
        activeLaunch = null
        pendingPurchaseReport = null
        val pending = loadPending()
        if (pending.launch == launch) savePending(pending.copy(launch = null))
        operationState.value = GooglePlaySubscriptionOperationState.Idle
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
            product = product
        )
    }

    private suspend fun loadPending(): GooglePlayPendingState = withContext(Dispatchers.IO) { pendingStore.load() }
    private suspend fun savePending(state: GooglePlayPendingState) = withContext(Dispatchers.IO) { pendingStore.save(state) }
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

private fun purchaseOfferType(offer: GooglePlayOffer): AnalyticsPurchaseOfferType {
    return if (offer is GooglePlaySubscriptionOffer && googlePlaySubscriptionOfferHasFreeTrial(offer)) AnalyticsPurchaseOfferType.FREE_TRIAL
        else AnalyticsPurchaseOfferType.STANDARD
}

private fun isSameGooglePlayOffer(first: GooglePlaySubscriptionOffer, second: GooglePlaySubscriptionOffer): Boolean {
    return first.offerToken == second.offerToken && first.offerId == second.offerId &&
        first.pricingPhases == second.pricingPhases
}

private fun isSameGooglePlayOffer(first: GooglePlayStylesOffer, second: GooglePlayStylesOffer): Boolean {
    return first.offerToken == second.offerToken && first.purchaseOptionId == second.purchaseOptionId &&
        first.formattedPrice == second.formattedPrice && first.priceAmountMicros == second.priceAmountMicros &&
        first.priceCurrencyCode == second.priceCurrencyCode
}

private fun requireBillingSuccess(result: BillingResult) {
    if (result.responseCode != BillingResponseCode.OK) throw GooglePlayBillingException(result.responseCode)
}
