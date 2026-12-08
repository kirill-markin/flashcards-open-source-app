package com.flashcardsopensourceapp.feature.review

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.CreationExtras
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.flashcardsopensourceapp.core.ui.AppTechnicalErrorController
import com.flashcardsopensourceapp.core.ui.TransientMessageController
import com.flashcardsopensourceapp.core.ui.VisibleAppScreen
import com.flashcardsopensourceapp.core.ui.VisibleAppScreenRepository
import com.flashcardsopensourceapp.core.ui.makeAppTechnicalError
import com.flashcardsopensourceapp.core.observability.AndroidExceptionIssueEvent
import com.flashcardsopensourceapp.core.observability.AppObservability
import com.flashcardsopensourceapp.core.observability.AppPerformanceSpanName
import com.flashcardsopensourceapp.core.observability.AppPerformanceTracing
import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPrompt
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPromptOutcome
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewAnswerFailureReason
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.model.media.MediaAssetDownloadUrl
import com.flashcardsopensourceapp.data.local.model.media.ReviewMediaAssetFile
import com.flashcardsopensourceapp.data.local.model.review.PendingReviewedCard
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilterOptions
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.model.review.ReviewSessionQueryInputs
import com.flashcardsopensourceapp.data.local.model.review.ReviewSessionQueryResult
import com.flashcardsopensourceapp.data.local.model.review.ReviewSessionSnapshot
import com.flashcardsopensourceapp.data.local.notifications.ReviewNotificationsReconcileTrigger
import com.flashcardsopensourceapp.data.local.notifications.ReviewNotificationsStore
import com.flashcardsopensourceapp.data.local.review.ReviewPreferencesStore
import com.flashcardsopensourceapp.data.local.review.prompts.ReviewPromptHandler
import com.flashcardsopensourceapp.data.local.review.prompts.ReviewPromptId
import com.flashcardsopensourceapp.data.local.review.prompts.ReviewPromptConfigStore
import com.flashcardsopensourceapp.data.local.review.prompts.showFirstEligibleReviewPrompt
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncCompletion
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncEvent
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncEventRepository
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncOutcome
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncRequest
import com.flashcardsopensourceapp.data.local.repository.ProgressRepository
import com.flashcardsopensourceapp.data.local.repository.ReviewRepository
import com.flashcardsopensourceapp.data.local.repository.SyncBlockedException
import com.flashcardsopensourceapp.data.local.repository.WorkspaceRepository
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.getAndUpdate
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.shareIn
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.IOException
import java.net.SocketTimeoutException
import java.time.ZoneId

private const val maxAnalyticsReviewFailureCauseDepth: Int = 8

@OptIn(ExperimentalCoroutinesApi::class)
class ReviewViewModel(
    private val reviewRepository: ReviewRepository,
    private val progressRepository: ProgressRepository,
    private val autoSyncEventRepository: AutoSyncEventRepository,
    private val messageController: TransientMessageController,
    private val technicalErrorController: AppTechnicalErrorController,
    private val reviewNotificationsStore: ReviewNotificationsStore,
    private val shouldShowNotificationPermissionPrePrompt: () -> Boolean,
    private val onReviewNotificationsChanged: (ReviewNotificationsReconcileTrigger) -> Unit,
    private val onSuccessfulReviewRecorded: suspend (Long) -> Unit,
    /** The after-review prompts the app shows over this screen; the view model owns the others. */
    private val appReviewPromptHandlers: Map<ReviewPromptId, ReviewPromptHandler>,
    private val onNotificationPermissionGranted: () -> Unit,
    private val reviewPreferencesStore: ReviewPreferencesStore,
    private val reviewPromptConfigStore: ReviewPromptConfigStore,
    private val analytics: Analytics,
    private val observability: AppObservability,
    private val performanceTracing: AppPerformanceTracing,
    visibleAppScreenRepository: VisibleAppScreenRepository,
    workspaceRepository: WorkspaceRepository,
    private val textProvider: ReviewTextProvider
) : ViewModel() {
    private var isReviewSurfaceBusy: Boolean = false
    private var isAppPresentationAvailable: () -> Boolean = { true }

    fun updateAppPresentationAvailability(isAvailable: () -> Boolean) {
        isAppPresentationAvailable = isAvailable
    }

    fun updateReviewSurfaceBusy(isBusy: Boolean) {
        isReviewSurfaceBusy = isBusy
    }

    private val draftState = MutableStateFlow(
        value = makeWorkspaceScopedDraftState(reviewFilter = ReviewFilter.AllCards)
    )
    private val reviewDataRebuild = MutableStateFlow(
        value = ReviewDataRebuild(reason = ReviewDataRebuildReason.INITIAL_LOAD, generation = 0L, workspaceId = null)
    )
    /** The queue's "now"; it moves only on a rebuild or at the next due time, never on a rating. */
    private val reviewSessionNowMillis = MutableStateFlow(value = System.currentTimeMillis())
    private val isFilterSheetVisible = MutableStateFlow(value = false)

    // Draft changes such as reveal, prompts, or preview must not restart the queries, so only the
    // query inputs reach the repository. See docs/fsrs-scheduling-logic.md#non-blocking-review.
    private val reviewSessionQueryInputs = combine(draftState, reviewSessionNowMillis) { state, nowMillis ->
        ReviewSessionQueryInputs(
            pendingReviewedCards = state.pendingReviewedCards,
            presentedCardId = state.presentedCard?.cardId,
            preparedNextCardId = state.preparedNextCardId,
            nowMillis = nowMillis,
            ratingRevision = state.ratingRevision
        )
    }.distinctUntilChanged()

    // Every requested-filter change goes through [rebuildReviewSession], which restarts this flow.
    private val reviewSessionState = reviewDataRebuild.flatMapLatest { rebuild ->
        val requestedFilter = draftState.value.requestedFilter
        reviewRepository.observeReviewSessionWithInputs(
            selectedFilter = requestedFilter,
            queryInputs = reviewSessionQueryInputs
        ).filter { result ->
            result.workspaceId == rebuild.workspaceId
        }.map { result ->
            ObservedReviewSessionState(requestedFilter = requestedFilter, result = result)
        }
    }.flowOn(Dispatchers.Default).stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        initialValue = ObservedReviewSessionState(
            requestedFilter = ReviewFilter.AllCards,
            result = ReviewSessionQueryResult(
                workspaceId = null,
                queryInputs = null,
                snapshot = loadingReviewSessionSnapshot(textProvider = textProvider),
                countedCardVersions = emptySet(),
                workspaceHasCards = false,
                recoveryDueCount = 0,
                nextRefreshAtMillis = null
            )
        )
    )
    // Eagerly, because the auto-sync handlers only ever read this through [StateFlow.value]: a
    // lazily started wrapper would have no subscriber and stay stuck on [VisibleAppScreen.OTHER].
    private val visibleAppScreenState = visibleAppScreenRepository.observeVisibleAppScreen().stateIn(
        scope = viewModelScope,
        started = SharingStarted.Eagerly,
        initialValue = VisibleAppScreen.OTHER
    )
    private val workspaceState = workspaceRepository.observeWorkspace().shareIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        replay = 1
    )
    private val workspaceInitialized = CompletableDeferred<Unit>()
    val workspaceId: StateFlow<String?> = workspaceState.map { workspace ->
        workspace?.workspaceId
    }.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        initialValue = null
    )
    private val progressBadgeInputsState = combine(
        progressRepository.observeSummarySnapshot(),
        progressRepository.observeLeaderboardSnapshot()
    ) { progressSummarySnapshot, progressLeaderboardSnapshot ->
        progressSummarySnapshot to progressLeaderboardSnapshot
    }.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        initialValue = null to null
    )
    private val reviewMediaAssetsState = reviewRepository.observeReviewMediaAssets().stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        initialValue = emptyList()
    )
    private val reviewPresentationInputs = combine(
        reviewMediaAssetsState,
        // Null until the open sheet's first load, so the sheet can show it is still loading.
        isFilterSheetVisible.flatMapLatest { isVisible ->
            if (isVisible) {
                reviewRepository.observeReviewFilterOptions()
            } else {
                flowOf<ReviewFilterOptions?>(null)
            }
        }
    ) { mediaAssets, filterOptions ->
        mediaAssets to filterOptions
    }

    private var pendingAutoSyncRequestId: String? = null
    private var visibleAutoSyncChangeSignatureAtStart: VisibleAutoSyncChangeSignature? = null
    private var lastVisibleAutoSyncChangeSignature: VisibleAutoSyncChangeSignature? = null
    private var lastObservedReviewSessionSignature: ObservedReviewSessionSignature? = null
    private var ownedReviewSubmissions: Map<PendingReviewedCard, OwnedReviewSubmission> = emptyMap()
    // One rating is on screen at a time; a newer rating replaces an unfinished span, which is then never sent.
    private var pendingReviewNextCardVisible: PendingReviewNextCardVisible? = null
    private var reviewAfterRatingWork: Map<PendingReviewedCard, ReviewAfterRatingWork> = emptyMap()
    private var reviewSessionGeneration: Long = 0L
    private var reviewFilterGeneration: Long = 0L
    private var scheduledNextDueAtMillis: Long? = null
    private var nextDueRefreshJob: Job? = null
    private var safetyRebuildJob: Job? = null
    private var previewPageLoadJob: Job? = null
    private var reviewScreenStoppedAtMillis: Long? = null
    private var activeWorkspaceId: String? = null
    private var workspaceGeneration: Long = 0L
    private var handledPresentedCardId: String? = null
    private var handledAnswerRevealCardId: String? = null
    /** Fixed-size in-memory review history for the current review session only. */
    private var recentReviewRatings: List<ReviewRating> = emptyList()
    /** The config version that chose the prompt this view model last showed, for its `screen_viewed`. */
    private var shownReviewPromptConfigVersion: String? = null

    val uiState: StateFlow<ReviewUiState> = combine(
        reviewSessionState,
        draftState,
        progressBadgeInputsState,
        reviewPresentationInputs
    ) { _, state, progressBadgeInputs, presentationInputs ->
        mapToReviewUiState(
            // A draft can already have retired commits observed by a newer session emission.
            observedSession = reviewSessionState.value,
            state = state,
            progressSummarySnapshot = progressBadgeInputs.first,
            progressLeaderboardSnapshot = progressBadgeInputs.second,
            mediaAssets = presentationInputs.first,
            filterOptions = presentationInputs.second,
            textProvider = textProvider
        )
    }.flowOn(Dispatchers.Default).stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        initialValue = initialReviewUiState(textProvider = textProvider)
    )

    init {
        observeWorkspaceChanges()
        observeResolvedFilterChanges()
        observePresentedCardChanges()
        observeAutoSyncDrivenReviewChanges()
        observeNotificationPermissionPromptVisibility()
        observeHardAnswerReminderVisibility()
    }

    fun selectFilter(reviewFilter: ReviewFilter) {
        val nextReviewFilterGeneration = nextReviewFilterGenerationAfterSelection(
            requestedFilter = draftState.value.requestedFilter,
            selectedFilter = reviewFilter,
            currentFilterGeneration = reviewFilterGeneration
        )
        if (nextReviewFilterGeneration == reviewFilterGeneration) {
            return
        }

        reviewFilterGeneration = nextReviewFilterGeneration
        lastObservedReviewSessionSignature = null
        ownedReviewSubmissions = emptyMap()
        draftState.update { state ->
            applyReviewFilterChange(
                state = state,
                reviewFilter = reviewFilter
            )
        }
        rebuildReviewSession(reason = ReviewDataRebuildReason.FILTER_CHANGED)
        persistSelectedReviewFilter(reviewFilter = reviewFilter)
        onReviewNotificationsChanged(ReviewNotificationsReconcileTrigger.FILTER_CHANGED)
    }

    fun selectFilterForWorkspaceIfUnchanged(
        workspaceId: String,
        openingFilter: ReviewFilter,
        reviewFilter: ReviewFilter
    ) {
        if (
            workspaceId != activeWorkspaceId
            || draftState.value.requestedFilter != openingFilter
            || uiState.value.isLoading
            || reviewFilter == openingFilter
        ) {
            return
        }

        selectFilter(reviewFilter = reviewFilter)
    }

    fun selectFilterForHandoff(reviewFilter: ReviewFilter): Boolean {
        if (activeWorkspaceId == null) {
            return false
        }

        selectFilter(reviewFilter = reviewFilter)
        return true
    }

    suspend fun startSessionOnCardForHandoff(
        requestId: Long,
        workspaceId: String,
        cardId: String,
        revealAnswer: Boolean,
        isCurrentHandoff: () -> Boolean
    ) {
        workspaceInitialized.await()
        if (!isCurrentHandoff() || draftState.value.widgetPresentation?.requestId == requestId) {
            return
        }

        val operationWorkspaceGeneration = workspaceGeneration
        val operationFilterGeneration = reviewFilterGeneration
        val requestedFilter = draftState.value.requestedFilter
        val card = if (workspaceId == activeWorkspaceId && !isRatingCard(cardId = cardId)) {
            try {
                reviewRepository.loadActiveReviewCard(selectedFilter = requestedFilter, cardId = cardId)
            } catch (error: Exception) {
                if (error is CancellationException) {
                    throw error
                }
                if (!isCurrentHandoff()) {
                    return
                }
                technicalErrorController.showTechnicalError(
                    error = makeAppTechnicalError(
                        title = textProvider.technicalErrorTitle,
                        message = textProvider.reviewQueueCouldNotBeLoaded,
                        throwable = error
                    ),
                    throwable = error
                )
                null
            }
        } else {
            null
        }
        if (!isCurrentHandoff()) {
            return
        }

        val target = card?.takeIf {
            operationWorkspaceGeneration == workspaceGeneration &&
                operationFilterGeneration == reviewFilterGeneration &&
                !isRatingCard(cardId = cardId)
        }
        val presentation = ReviewWidgetPresentation(
            requestId = requestId,
            workspaceId = workspaceId,
            cardId = target?.cardId,
            needsAnswerPosition = target != null && revealAnswer,
            didRevealAnswer = false
        )
        if (target == null) {
            draftState.update { state -> state.copy(widgetPresentation = presentation) }
            return
        }

        val startsNewSession = draftState.value.presentedCard?.cardId != cardId
        if (startsNewSession) {
            reviewFilterGeneration += 1L
            lastObservedReviewSessionSignature = null
            ownedReviewSubmissions = emptyMap()
            reviewSessionNowMillis.value = System.currentTimeMillis()
        }
        draftState.update { state ->
            val session = if (startsNewSession) applyReviewSessionStartOnCard(state = state, card = target) else state
            session.copy(
                widgetPresentation = presentation,
                isNotificationPermissionPromptVisible = session.isNotificationPermissionPromptVisible && !revealAnswer,
                isHardAnswerReminderVisible = session.isHardAnswerReminderVisible && !revealAnswer
            )
        }
    }

    fun completeWidgetAnswerPosition(requestId: Long) {
        draftState.update { state ->
            val presentation = state.widgetPresentation ?: return@update state
            val cardId = presentation.cardId ?: return@update state
            if (presentation.requestId != requestId || !presentation.needsAnswerPosition ||
                state.presentedCard?.cardId != cardId
            ) {
                return@update state
            }

            state.copy(
                revealedCardId = cardId,
                widgetPresentation = presentation.copy(
                    needsAnswerPosition = false,
                    didRevealAnswer = state.revealedCardId != cardId
                )
            )
        }
    }

    private fun isRatingCard(cardId: String): Boolean {
        return draftState.value.pendingReviewedCards.any { pending -> pending.cardId == cardId }
    }

    private fun persistSelectedReviewFilter(reviewFilter: ReviewFilter) {
        val workspaceId = activeWorkspaceId ?: return
        reviewPreferencesStore.saveSelectedReviewFilter(
            workspaceId = workspaceId,
            reviewFilter = reviewFilter
        )
    }

    /**
     * It is reported from the user's action rather than from an effect that observes the revealed
     * state, because an observer runs again on every recomposition and on every configuration
     * change, and it also runs for the *next* card at the moment that card is presented. Being a
     * plain call on the view model, this survives rotation without a saved slot: the view model
     * outlives the composition, so the flip is one call whatever the UI does around it.
     *
     * The guard is the presentation, not the card. [ReviewDraftState.revealedCardId] is cleared
     * whenever a different card takes the head of the queue and by every answer that is submitted,
     * so tapping reveal twice on one presentation reports once, while a card that comes back around
     * — an `again` that returns it to the head — is a new presentation and reports again. A guard
     * remembering the last card reported would go silent on exactly that case.
     */
    fun revealAnswer() {
        val currentCardId = uiState.value.preparedCurrentCard?.card?.cardId ?: return
        val previousState: ReviewDraftState = draftState.getAndUpdate { state ->
            state.copy(
                revealedCardId = currentCardId,
                errorMessage = ""
            )
        }
        if (previousState.revealedCardId == currentCardId) {
            return
        }
        analytics.track(event = AnalyticsEvent.ReviewCardRevealed)
    }

    fun consumeReviewRelocationTarget(
        presentedCardId: String?,
        isAnswerVisible: Boolean
    ): ReviewRelocationTarget? {
        if (presentedCardId != handledPresentedCardId) {
            handledPresentedCardId = presentedCardId
            handledAnswerRevealCardId = if (isAnswerVisible) presentedCardId else null
            return if (presentedCardId == null) null else ReviewRelocationTarget.FRONT
        }

        if (isAnswerVisible.not()) {
            handledAnswerRevealCardId = null
            return null
        }
        if (presentedCardId == null || handledAnswerRevealCardId == presentedCardId) {
            return null
        }

        handledAnswerRevealCardId = presentedCardId
        return ReviewRelocationTarget.BACK
    }

    fun dismissErrorMessage() {
        draftState.update { state ->
            state.copy(errorMessage = "")
        }
    }

    fun dismissNotificationPermissionPrompt() {
        // `snoozed`: the pre-prompt returns after its cooldown while notifications stay off.
        reportNotificationPermissionPromptAnswer(outcome = AnalyticsPromptOutcome.SNOOZED)
        closeNotificationPermissionPrompt()
    }

    fun continueNotificationPermissionPrompt() {
        // Accepting our own prompt is a different fact from what the OS dialog that follows answers,
        // which the caller reports as `permission_prompt_answered`. A person can accept here and
        // still deny there, and that gap is the reason both events exist.
        reportNotificationPermissionPromptAnswer(outcome = AnalyticsPromptOutcome.ACCEPTED)
        closeNotificationPermissionPrompt()
    }

    fun markSystemNotificationPermissionRequested() {
        reviewNotificationsStore.savePromptState(
            state = reviewNotificationsStore.loadPromptState().copy(hasRequestedSystemPermission = true)
        )
    }

    private fun closeNotificationPermissionPrompt() {
        draftState.update { state ->
            state.copy(isNotificationPermissionPromptVisible = false)
        }
    }

    /**
     * Reports the answer to the pre-prompt, and only when a visible prompt is what is being
     * answered, so a second tap arriving before the dialog is off screen reports once.
     *
     * Called before [closeNotificationPermissionPrompt] on purpose. That flip is also the surface
     * change back to `review`, which [observeNotificationPermissionPromptVisibility] emits off the
     * flag, so closing first would file the answer behind the person's departure from the prompt and
     * a strictly sequenced funnel would read it as arriving after they left. Both handlers run on
     * the main thread with no suspension between the read and the flip, so the read is as good a
     * guard against a double tap as consuming the flag atomically was.
     *
     * The surface change itself stays with [observeNotificationPermissionPromptVisibility], which
     * sees every way the prompt closes rather than only the two a person can take.
     */
    private fun reportNotificationPermissionPromptAnswer(outcome: AnalyticsPromptOutcome) {
        if (draftState.value.isNotificationPermissionPromptVisible.not()) {
            return
        }

        analytics.track(
            event = AnalyticsEvent.PromptAnswered(
                prompt = AnalyticsPrompt.NOTIFICATIONS_PRE_PROMPT,
                outcome = outcome
            )
        )
    }

    /**
     * Both surface edges of the notifications pre-prompt, taken from the visibility flag itself.
     *
     * The pre-prompt is a surface of its own in the catalog — a screen a person has to answer before
     * anything else continues — so its showing and its closing are both surface changes. They are
     * reported from here rather than from the app-wide route tracker because this view model owns
     * the prompt's visibility and the route does not change while it is up.
     *
     * Keyed on the transition rather than on the call sites that produce it, because answering is
     * not the only way it closes. A workspace change rebuilds the whole draft state, and both filter
     * paths clear the flag as part of starting a new session — one of them, the resolved-filter
     * correction, with no user action at all. Reported from the answer handlers instead, every one
     * of those would end the person's stream on `notifications_pre_prompt` while they are back on
     * review, and, because a repeat of the same surface is collapsed, would also swallow their next
     * genuine arrival there. A fifth teardown added later is covered by construction.
     *
     * The first value is dropped: the flag starts false, and this runs from `init`, long before any
     * review can be answered, so the only `false` this could see at that point is the initial one.
     * Being a view-model state transition, each edge happens once no matter how the composition is
     * rebuilt around it.
     */
    private fun observeNotificationPermissionPromptVisibility() {
        viewModelScope.launch {
            draftState
                .map { state -> state.isNotificationPermissionPromptVisible }
                .distinctUntilChanged()
                .drop(count = 1)
                .collect { isPromptVisible ->
                    trackReviewPromptVisibilityChange(
                        isPromptVisible = isPromptVisible,
                        promptSurface = AnalyticsSurface.NOTIFICATIONS_PRE_PROMPT
                    )
                }
        }
    }

    /**
     * Both surface edges of the hard-answer reminder, for the reasons
     * [observeNotificationPermissionPromptVisibility] gives. The reminder has no answer: its effect
     * is read from the ratings that follow it.
     */
    private fun observeHardAnswerReminderVisibility() {
        viewModelScope.launch {
            draftState
                .map { state -> state.isHardAnswerReminderVisible }
                .distinctUntilChanged()
                .drop(count = 1)
                .collect { isReminderVisible ->
                    trackReviewPromptVisibilityChange(
                        isPromptVisible = isReminderVisible,
                        promptSurface = AnalyticsSurface.REVIEW_HARD_REMINDER
                    )
                }
        }
    }

    private fun trackReviewPromptVisibilityChange(isPromptVisible: Boolean, promptSurface: AnalyticsSurface) {
        val event = if (isPromptVisible) {
            AnalyticsEvent.ScreenViewed(
                screen = promptSurface,
                reviewPromptConfigVersion = shownReviewPromptConfigVersion
            )
        } else {
            AnalyticsEvent.ScreenViewed(screen = AnalyticsSurface.REVIEW)
        }
        analytics.track(event = event)
    }

    /**
     * Closes the hard-answer reminder without affecting the saved review result.
     */
    fun dismissHardAnswerReminder() {
        draftState.update { state ->
            state.copy(isHardAnswerReminderVisible = false)
        }
    }

    fun updateFilterSheetVisibility(isVisible: Boolean) {
        isFilterSheetVisible.value = isVisible
    }

    fun onReviewScreenStarted() {
        val nowMillis = System.currentTimeMillis()
        reviewResumeRebuildReason(
            stoppedAtMillis = reviewScreenStoppedAtMillis,
            sessionNowMillis = reviewSessionNowMillis.value,
            nowMillis = nowMillis,
            zoneId = ZoneId.systemDefault()
        )?.let(::rebuildReviewSession)
        reviewScreenStoppedAtMillis = null
        safetyRebuildJob?.cancel()
        safetyRebuildJob = viewModelScope.launch {
            while (true) {
                delay(duration = reviewSafetyRebuildInterval)
                rebuildReviewSession(
                    reason = reviewSafetyIntervalRebuildReason(
                        sessionNowMillis = reviewSessionNowMillis.value,
                        nowMillis = System.currentTimeMillis(),
                        zoneId = ZoneId.systemDefault()
                    )
                )
            }
        }
    }

    fun onReviewScreenStopped() {
        reviewScreenStoppedAtMillis = System.currentTimeMillis()
        safetyRebuildJob?.cancel()
        safetyRebuildJob = null
    }

    /** The only entry point for a full rebuild; see [ReviewDataRebuildReason]. */
    private fun rebuildReviewSession(reason: ReviewDataRebuildReason) {
        reviewSessionNowMillis.value = System.currentTimeMillis()
        reviewDataRebuild.update { rebuild ->
            ReviewDataRebuild(
                reason = reason,
                generation = rebuild.generation + 1L,
                workspaceId = activeWorkspaceId
            )
        }
    }

    /**
     * One timer at the earliest future due time moves the queue's "now", which re-runs only the bounded
     * queue window and counts. See docs/fsrs-scheduling-logic.md#non-blocking-review.
     */
    private fun scheduleNextDueRefresh(nextDueAtMillis: Long?) {
        if (nextDueAtMillis == scheduledNextDueAtMillis) {
            return
        }
        scheduledNextDueAtMillis = nextDueAtMillis
        nextDueRefreshJob?.cancel()
        val dueAtMillis = nextDueAtMillis ?: return
        nextDueRefreshJob = viewModelScope.launch {
            delay(timeMillis = dueAtMillis - System.currentTimeMillis())
            // At least the due time, so that card counts even if the wall clock lags the delay.
            reviewSessionNowMillis.value = maxOf(System.currentTimeMillis(), dueAtMillis)
        }
    }

    fun onScreenVisible() {
        viewModelScope.launch {
            progressRepository.refreshSummaryIfInvalidated()
        }
        viewModelScope.launch {
            progressRepository.refreshLeaderboardForReviewShortcut()
        }
    }

    suspend fun loadManagedMediaDownloadUrl(mediaAssetId: String): MediaAssetDownloadUrl {
        return reviewRepository.loadReviewMediaAssetDownloadUrl(mediaAssetId = mediaAssetId)
    }

    suspend fun loadManagedMediaFile(mediaAssetId: String): ReviewMediaAssetFile {
        return reviewRepository.loadReviewMediaAssetFile(mediaAssetId = mediaAssetId)
    }

    fun handleNotificationPermissionGranted() {
        onNotificationPermissionGranted()
    }

    fun preparePreview() {
        draftState.update(::applyStartReviewPreview)
    }

    suspend fun observePreview() {
        try {
            workspaceInitialized.await()
            combine(
                reviewDataRebuild.map { rebuild ->
                    rebuild.workspaceId to draftState.value.requestedFilter
                }.distinctUntilChanged(),
                reviewRepository.observeReviewTimelineInvalidations()
            ) { _, _ -> Unit }.collect {
                refreshPreview()
            }
        } finally {
            previewPageLoadJob?.cancel()
            preparePreview()
        }
    }

    private fun refreshPreview() {
        preparePreview()
        loadPreviewPage(offset = 0, replaceCards = true)
    }

    fun loadNextPreviewPageIfNeeded(itemCardId: String) {
        val currentState = draftState.value
        if (
            shouldLoadNextReviewPreviewPage(
                state = currentState,
                itemCardId = itemCardId
            ).not()
        ) {
            return
        }

        draftState.update(::applyReviewPreviewPageLoading)
        loadPreviewPage(
            offset = currentState.nextPreviewOffset,
            replaceCards = false
        )
    }

    fun retryPreview() {
        refreshPreview()
    }

    fun rateCard(rating: ReviewRating, reactionPlayed: Boolean) {
        val displayedState = uiState.value
        val currentCard = displayedState.preparedCurrentCard?.card ?: return
        val observedSession = reviewSessionState.value
        val draft = draftState.value
        if (
            observedSession.result.workspaceId != activeWorkspaceId ||
            displayedState.sessionWorkspaceId != activeWorkspaceId ||
            observedSession.requestedFilter != draft.requestedFilter ||
            displayedState.requestedFilter != observedSession.requestedFilter ||
            displayedState.isRequestedFilterSessionPending
        ) {
            return
        }
        val observedRatingRevision = observedSession.result.queryInputs?.ratingRevision ?: return
        val cardId = currentCard.cardId
        val pendingReviewedCard = PendingReviewedCard(
            cardId = cardId,
            updatedAtMillis = currentCard.updatedAtMillis
        )
        val pendingReviewedCardIds = draft.pendingReviewedCards.mapTo(mutableSetOf(), PendingReviewedCard::cardId)
        // uiState is mapped off Main, so a fast second tap can still see the card this rating replaced.
        if (cardId in pendingReviewedCardIds) {
            return
        }
        // Tap-to-next-card time; non-blocking review plans read it as their before/after number.
        pendingReviewNextCardVisible = PendingReviewNextCardVisible(
            span = performanceTracing.startSpan(name = AppPerformanceSpanName.REVIEW_NEXT_CARD_VISIBLE),
            ratedCardId = cardId,
            reactionPlayed = reactionPlayed
        )
        val optimisticPreparedCurrentCard = displayedState.preparedNextCard
        val nextPresentedCard = optimisticPreparedCurrentCard?.card
        val nextPreparedNextCardId = chooseNextCardIdAfterRating(
            sessionCards = observedSession.sessionSnapshot.cards,
            nextPresentedCard = nextPresentedCard,
            excludedCardIds = pendingReviewedCardIds + cardId,
            excludedRatings = unreflectedReviewRatings(
                state = draft,
                observedRevision = observedRatingRevision
            )
        )
        val operationWorkspaceGeneration = workspaceGeneration
        val submittedSessionContext = captureReviewSubmissionSessionContext()
        val reviewedAtMillis = System.currentTimeMillis()
        // Rating until the review is recorded and the review session re-emits; non-blocking review
        // plans read it as their before/after number.
        reviewAfterRatingWork = reviewAfterRatingWork + (
            pendingReviewedCard to ReviewAfterRatingWork(
                span = performanceTracing.startSpan(name = AppPerformanceSpanName.REVIEW_AFTER_RATING_WORK),
                isReviewRecorded = false,
                sessionEmissionCount = 0L
            )
        )
        ownedReviewSubmissions = ownedReviewSubmissions + (
            pendingReviewedCard to OwnedReviewSubmission(
                pendingReviewedCard = pendingReviewedCard,
                reviewedCard = currentCard,
                presentedCard = nextPresentedCard,
                observationState = OwnedReviewSubmissionObservationState.LOCAL_WRITE_PENDING
            )
        )

        draftState.update { state ->
            applyOptimisticReviewSubmission(
                state = state,
                nextPresentedCard = nextPresentedCard,
                nextPreparedNextCardId = nextPreparedNextCardId,
                pendingReviewedCard = pendingReviewedCard,
                optimisticPreparedCurrentCard = optimisticPreparedCurrentCard
            )
        }

        viewModelScope.launch {
            try {
                reviewRepository.recordReview(
                    cardId = cardId,
                    rating = rating,
                    reviewedAtMillis = reviewedAtMillis
                )
                if (operationWorkspaceGeneration != workspaceGeneration) {
                    reviewAfterRatingWork = reviewAfterRatingWork - pendingReviewedCard
                    return@launch
                }
                reviewAfterRatingWork[pendingReviewedCard]?.let { work ->
                    reviewAfterRatingWork = reviewAfterRatingWork + (
                        pendingReviewedCard to work.copy(isReviewRecorded = true)
                    )
                }
                val currentSessionContext = captureReviewSubmissionSessionContext()
                val isCurrentSubmissionContext = isCurrentReviewSubmissionContext(
                    submittedContext = submittedSessionContext,
                    currentContext = currentSessionContext
                )
                draftState.update { state ->
                    val commitRevision = state.ratingRevision + 1L
                    applySuccessfulReviewSubmission(
                        state = state,
                        submittedContext = submittedSessionContext,
                        currentContext = currentSessionContext,
                        pendingReviewedCard = pendingReviewedCard
                    ).copy(
                        ratingRevision = commitRevision,
                        committedCountRatings = state.committedCountRatings + (pendingReviewedCard to commitRevision)
                    )
                }
                ownedReviewSubmissions = if (isCurrentSubmissionContext) {
                    markOwnedReviewSubmissionCommitPendingObservation(
                        ownedReviewSubmissions = ownedReviewSubmissions,
                        pendingReviewedCard = pendingReviewedCard
                    )
                } else {
                    ownedReviewSubmissions - pendingReviewedCard
                }
                if (isCurrentSubmissionContext) {
                    recentReviewRatings = appendRecentReviewRatings(
                        recentReviewRatings = recentReviewRatings,
                        nextRating = rating
                    )
                }
                handleSuccessfulReviewRecorded(
                    reviewedAtMillis = reviewedAtMillis,
                    savedRating = rating,
                    canEvaluatePostReviewPrompts = isCurrentSubmissionContext
                )
            } catch (error: Throwable) {
                if (error is CancellationException) {
                    throw error
                }
                if (operationWorkspaceGeneration != workspaceGeneration) {
                    reviewAfterRatingWork = reviewAfterRatingWork - pendingReviewedCard
                    return@launch
                }
                val currentSessionContextBeforeLookup = captureReviewSubmissionSessionContext()
                val rollbackLookup = resolveFailedReviewSubmissionRollback(
                    submittedContext = submittedSessionContext,
                    currentContextBeforeLookup = currentSessionContextBeforeLookup,
                    cardId = cardId,
                    loadRollbackCard = reviewRepository::loadActiveReviewCard,
                    captureCurrentContext = ::captureReviewSubmissionSessionContext
                )
                if (operationWorkspaceGeneration != workspaceGeneration) {
                    reviewAfterRatingWork = reviewAfterRatingWork - pendingReviewedCard
                    return@launch
                }
                draftState.update { state ->
                    applyFailedReviewSubmission(
                        state = state,
                        submittedContext = submittedSessionContext,
                        currentContext = rollbackLookup.currentContext,
                        rollbackCard = rollbackLookup.rollbackCard,
                        pendingReviewedCard = pendingReviewedCard,
                        errorMessage = textProvider.reviewCouldNotBeSaved
                    )
                }
                analytics.track(
                    event = AnalyticsEvent.ReviewAnswerFailed(
                        reason = analyticsReviewAnswerFailureReason(error = error)
                    )
                )
                technicalErrorController.showTechnicalError(
                    error = makeAppTechnicalError(
                        title = textProvider.technicalErrorTitle,
                        message = textProvider.reviewCouldNotBeSaved,
                        throwable = error
                    ),
                    throwable = error
                )
                ownedReviewSubmissions = ownedReviewSubmissions - pendingReviewedCard
                reviewAfterRatingWork[pendingReviewedCard]?.let(::finishReviewAfterRatingWorkSpan)
                reviewAfterRatingWork = reviewAfterRatingWork - pendingReviewedCard
            }
        }
    }

    fun onReviewCardDrawn(shownCard: PreparedReviewCardPresentation) {
        val pending = pendingReviewNextCardVisible ?: return
        if (pending.ratedCardId == shownCard.card.cardId) {
            return
        }

        pendingReviewNextCardVisible = null
        finishReviewNextCardVisibleSpan(
            span = pending.span,
            hasImages = reviewRenderedContentHasImages(content = shownCard.frontContent),
            reactionPlayed = pending.reactionPlayed
        )
    }

    /** An empty review screen has no next card to measure. */
    fun onReviewEmptyStateDrawn() {
        pendingReviewNextCardVisible = null
    }

    private fun settleReviewAfterRatingWorkOnSessionEmission() {
        val countedWork = reviewAfterRatingWork.mapValues { (_, work) ->
            work.copy(sessionEmissionCount = work.sessionEmissionCount + 1L)
        }
        val settledWork = countedWork.filterValues(ReviewAfterRatingWork::isReviewRecorded)
        settledWork.values.forEach(::finishReviewAfterRatingWorkSpan)
        reviewAfterRatingWork = countedWork - settledWork.keys
    }

    private fun captureReviewSubmissionSessionContext(): ReviewSubmissionSessionContext {
        val observedState = reviewSessionState.value
        return ReviewSubmissionSessionContext(
            requestedFilter = draftState.value.requestedFilter,
            observedRequestedFilter = observedState.requestedFilter,
            selectedFilter = observedState.sessionSnapshot.selectedFilter,
            sessionGeneration = reviewSessionGeneration,
            filterGeneration = reviewFilterGeneration
        )
    }

    private suspend fun handleSuccessfulReviewRecorded(
        reviewedAtMillis: Long,
        savedRating: ReviewRating,
        canEvaluatePostReviewPrompts: Boolean
    ) {
        val nowMillis = System.currentTimeMillis()
        reviewNotificationsStore.saveLastActiveAtMillis(timestampMillis = nowMillis)
        onReviewNotificationsChanged(ReviewNotificationsReconcileTrigger.REVIEW_RECORDED)
        onSuccessfulReviewRecorded(reviewedAtMillis)

        if (canEvaluatePostReviewPrompts.not() || canPresentReviewPrompt().not()) {
            return
        }

        showFirstEligibleReviewPromptAfterSavedReview(savedRating = savedRating, nowMillis = nowMillis)
    }

    /**
     * The review is already saved here, so a prompt failure must not reach the save-failure path,
     * which would roll the card back and invite a duplicate review log. It skips this review's prompts.
     */
    private suspend fun showFirstEligibleReviewPromptAfterSavedReview(savedRating: ReviewRating, nowMillis: Long) {
        val promptContext = captureReviewSubmissionSessionContext()
        val promptWorkspaceGeneration = workspaceGeneration
        val ratingRevision = draftState.value.ratingRevision
        try {
            showFirstEligibleReviewPrompt(
                config = reviewPromptConfigStore.loadActiveConfig(),
                counters = reviewRepository.loadReviewPromptCounters(
                    nowMillis = nowMillis,
                    zoneId = ZoneId.systemDefault()
                ),
                nowMillis = nowMillis,
                handlers = appReviewPromptHandlers + reviewScreenPromptHandlers(
                    savedRating = savedRating,
                    nowMillis = nowMillis
                ),
                canPresent = {
                    workspaceGeneration == promptWorkspaceGeneration &&
                        draftState.value.ratingRevision == ratingRevision &&
                        isCurrentReviewSubmissionContext(
                            submittedContext = promptContext,
                            currentContext = captureReviewSubmissionSessionContext()
                        ) &&
                        canPresentReviewPrompt()
                }
            )
        } catch (error: CancellationException) {
            throw error
        } catch (error: Throwable) {
            observability.captureException(event = AndroidExceptionIssueEvent.ReviewPromptException(throwable = error))
        }
    }

    private fun canPresentReviewPrompt(): Boolean {
        return isReviewPromptVisible().not() &&
            isReviewSurfaceBusy.not() &&
            isAppPresentationAvailable() &&
            visibleAppScreenState.value == VisibleAppScreen.REVIEW
    }

    private fun reviewScreenPromptHandlers(
        savedRating: ReviewRating,
        nowMillis: Long
    ): Map<ReviewPromptId, ReviewPromptHandler> {
        return mapOf(
            ReviewPromptId.HARD_REMINDER to ReviewPromptHandler(
                loadLastShownAtMillis = { reviewPreferencesStore.loadHardAnswerReminderLastShownAt() },
                tryShow = { reviewPromptConfigVersion, _ ->
                    tryShowHardAnswerReminder(
                        savedRating = savedRating,
                        nowMillis = nowMillis,
                        reviewPromptConfigVersion = reviewPromptConfigVersion
                    )
                }
            ),
            ReviewPromptId.NOTIFICATIONS_PRE_PROMPT to ReviewPromptHandler(
                loadLastShownAtMillis = { reviewNotificationsStore.loadPromptState().lastShownAtMillis },
                tryShow = { reviewPromptConfigVersion, _ ->
                    tryShowNotificationPermissionPrompt(
                        nowMillis = nowMillis,
                        reviewPromptConfigVersion = reviewPromptConfigVersion
                    )
                }
            )
        )
    }

    private fun tryShowHardAnswerReminder(
        savedRating: ReviewRating,
        nowMillis: Long,
        reviewPromptConfigVersion: String
    ): Boolean {
        if (
            shouldShowHardAnswerReminder(
                savedRating = savedRating,
                recentReviewRatings = recentReviewRatings
            ).not()
        ) {
            return false
        }

        reviewPreferencesStore.saveHardAnswerReminderLastShownAt(timestampMillis = nowMillis)
        shownReviewPromptConfigVersion = reviewPromptConfigVersion
        draftState.update { state ->
            state.copy(isHardAnswerReminderVisible = true)
        }
        return true
    }

    private fun tryShowNotificationPermissionPrompt(nowMillis: Long, reviewPromptConfigVersion: String): Boolean {
        if (shouldShowNotificationPermissionPrePrompt().not()) {
            return false
        }

        // The showing half of the prompt rides on the flag, reported by
        // `observeNotificationPermissionPromptVisibility`. Recording only the answer, as the
        // retired onboarding event did, leaves no denominator and therefore no rate to compute.
        shownReviewPromptConfigVersion = reviewPromptConfigVersion
        draftState.update { state ->
            state.copy(isNotificationPermissionPromptVisible = true)
        }
        reviewNotificationsStore.savePromptState(
            state = reviewNotificationsStore.loadPromptState().copy(lastShownAtMillis = nowMillis)
        )
        return true
    }

    private fun isReviewPromptVisible(): Boolean {
        val state = draftState.value
        return state.isNotificationPermissionPromptVisible || state.isHardAnswerReminderVisible
    }

    private fun loadPreviewPage(offset: Int, replaceCards: Boolean) {
        val request = draftState.value
        val operationFilterGeneration = reviewFilterGeneration
        previewPageLoadJob?.cancel()

        previewPageLoadJob = viewModelScope.launch {
            try {
                val page = withContext(Dispatchers.Default) {
                    reviewRepository.loadReviewTimelinePage(
                        selectedFilter = request.requestedFilter,
                        pendingReviewedCards = request.pendingReviewedCards,
                        offset = offset,
                        limit = reviewPreviewPageSize
                    )
                }
                if (
                    operationFilterGeneration != reviewFilterGeneration ||
                    request.previewGeneration != draftState.value.previewGeneration
                ) {
                    return@launch
                }

                draftState.update { state ->
                    applyLoadedReviewPreviewPage(
                        state = state,
                        page = page,
                        replaceCards = replaceCards
                    )
                }
            } catch (error: Throwable) {
                if (error is CancellationException) {
                    throw error
                }
                if (
                    operationFilterGeneration != reviewFilterGeneration ||
                    request.previewGeneration != draftState.value.previewGeneration
                ) {
                    return@launch
                }
                draftState.update { state ->
                    applyFailedReviewPreviewPage(
                        state = state,
                        errorMessage = textProvider.reviewQueueCouldNotBeLoaded
                    )
                }
                technicalErrorController.showTechnicalError(
                    error = makeAppTechnicalError(
                        title = textProvider.technicalErrorTitle,
                        message = textProvider.reviewQueueCouldNotBeLoaded,
                        throwable = error
                    ),
                    throwable = error
                )
            }
        }
    }

    private fun observeAutoSyncDrivenReviewChanges() {
        viewModelScope.launch {
            autoSyncEventRepository.observeAutoSyncEvents().collect { event ->
                when (event) {
                    is AutoSyncEvent.Requested -> {
                        handleAutoSyncRequested(request = event.request)
                    }

                    is AutoSyncEvent.Completed -> {
                        handleAutoSyncCompleted(completion = event.completion)
                    }
                }
            }
        }
    }

    private fun observeWorkspaceChanges() {
        viewModelScope.launch {
            workspaceState.collect { workspace ->
                val workspaceId = workspace?.workspaceId
                if (workspaceId == activeWorkspaceId) {
                    workspaceInitialized.complete(Unit)
                    return@collect
                }

                activeWorkspaceId = workspaceId
                workspaceGeneration += 1L
                reviewFilterGeneration += 1L
                lastObservedReviewSessionSignature = null
                ownedReviewSubmissions = emptyMap()
                recentReviewRatings = emptyList()
                val restoredFilter = if (workspaceId == null) {
                    ReviewFilter.AllCards
                } else {
                    reviewPreferencesStore.loadSelectedReviewFilter(workspaceId = workspaceId)
                }

                draftState.update { state ->
                    makeWorkspaceScopedDraftState(reviewFilter = restoredFilter).copy(
                        widgetPresentation = state.widgetPresentation?.copy(cardId = null)
                    )
                }
                rebuildReviewSession(reason = ReviewDataRebuildReason.WORKSPACE_CHANGED)
                workspaceInitialized.complete(Unit)
            }
        }
    }

    private fun observeResolvedFilterChanges() {
        viewModelScope.launch {
            combine(reviewSessionState, workspaceState) { reviewSessionState, workspace ->
                reviewSessionState to workspace?.workspaceId
            }.collect { (reviewSessionState, workspaceId) ->
                val sessionSnapshot = reviewSessionState.sessionSnapshot
                if (workspaceId == null || reviewSessionState.result.workspaceId != workspaceId || sessionSnapshot.isLoading) {
                    return@collect
                }

                val requestedFilter = draftState.value.requestedFilter
                if (reviewSessionState.requestedFilter != requestedFilter) {
                    return@collect
                }
                val resolvedFilterToApply = reviewFilterResolutionToApply(
                    requestedFilter = requestedFilter,
                    resolvedFilter = sessionSnapshot.selectedFilter,
                    availableTagNames = sessionSnapshot.reviewTagNames
                ) ?: return@collect

                reviewFilterGeneration += 1L
                lastObservedReviewSessionSignature = null
                ownedReviewSubmissions = emptyMap()
                draftState.update { state ->
                    applyResolvedReviewFilter(
                        state = state,
                        reviewFilter = resolvedFilterToApply
                    )
                }
                rebuildReviewSession(reason = ReviewDataRebuildReason.FILTER_CHANGED)
                reviewPreferencesStore.saveSelectedReviewFilter(
                    workspaceId = workspaceId,
                    reviewFilter = resolvedFilterToApply
                )
            }
        }
    }

    private fun observePresentedCardChanges() {
        viewModelScope.launch {
            reviewSessionState.collect { observedState ->
                val sessionSnapshot = observedState.sessionSnapshot
                if (sessionSnapshot.isLoading || observedState.result.workspaceId != activeWorkspaceId) {
                    return@collect
                }
                settleReviewAfterRatingWorkOnSessionEmission()
                scheduleNextDueRefresh(nextDueAtMillis = observedState.result.nextRefreshAtMillis)
                val queryInputs = observedState.result.queryInputs ?: return@collect
                if (observedState.requestedFilter != draftState.value.requestedFilter) {
                    return@collect
                }

                draftState.update { state ->
                    state.copy(
                        committedCountRatings = state.committedCountRatings.filterValues { revision ->
                            revision > queryInputs.ratingRevision
                        }
                    )
                }
                val currentState = draftState.value
                if (!queryInputs.matchesPresentation(state = currentState)) {
                    return@collect
                }

                val nextObservedSignature = makeObservedReviewSessionSignature(observedState = observedState)
                val ownedSuppression = findOwnedReviewSessionObservationSuppression(
                    previousSignature = lastObservedReviewSessionSignature,
                    nextSignature = nextObservedSignature,
                    state = currentState,
                    ownedReviewSubmissions = ownedReviewSubmissions
                )
                if (
                    lastObservedReviewSessionSignature != null
                    && lastObservedReviewSessionSignature != nextObservedSignature
                    && ownedSuppression == null
                ) {
                    reviewSessionGeneration += 1L
                }
                if (ownedSuppression != null) {
                    ownedReviewSubmissions = ownedReviewSubmissions - ownedSuppression.consumedPendingReviewedCards
                }
                lastObservedReviewSessionSignature = nextObservedSignature

                draftState.update { state ->
                    val nextPresentedCard = sessionSnapshot.presentedCard
                    // Pins the session's next card so later background refreshes keep it next.
                    val nextPreparedNextCardId = sessionSnapshot.preparedNextCard?.cardId
                    if (
                        nextPresentedCard == state.presentedCard
                        && nextPreparedNextCardId == state.preparedNextCardId
                    ) {
                        return@update state
                    }

                    state.copy(
                        presentedCard = nextPresentedCard,
                        preparedNextCardId = nextPreparedNextCardId,
                        widgetPresentation = state.widgetPresentation?.let { presentation ->
                            if (presentation.cardId == nextPresentedCard?.cardId) presentation else presentation.copy(cardId = null)
                        },
                        revealedCardId = if (state.revealedCardId == nextPresentedCard?.cardId) {
                            state.revealedCardId
                        } else {
                            null
                        },
                        optimisticPreparedCurrentCard = if (state.optimisticPreparedCurrentCard?.card?.cardId == nextPresentedCard?.cardId) {
                            state.optimisticPreparedCurrentCard
                        } else {
                            null
                        }
                    )
                }
            }
        }
    }

    private fun handleAutoSyncRequested(request: AutoSyncRequest) {
        if (request.allowsVisibleChangeMessage.not()) {
            return
        }
        if (visibleAppScreenState.value != VisibleAppScreen.REVIEW) {
            return
        }

        pendingAutoSyncRequestId = request.requestId
        visibleAutoSyncChangeSignatureAtStart = makeVisibleAutoSyncChangeSignature(
            sessionSnapshot = reviewSessionState.value.sessionSnapshot,
            preparedCurrentCard = uiState.value.preparedCurrentCard
        )
    }

    private fun handleAutoSyncCompleted(completion: AutoSyncCompletion) {
        if (completion.request.requestId != pendingAutoSyncRequestId) {
            return
        }

        pendingAutoSyncRequestId = null
        val visibleSignatureBeforeSync = visibleAutoSyncChangeSignatureAtStart
        visibleAutoSyncChangeSignatureAtStart = null

        if (completion.outcome !is AutoSyncOutcome.Succeeded) {
            return
        }
        if (completion.request.allowsVisibleChangeMessage.not()) {
            return
        }
        if (visibleAppScreenState.value != VisibleAppScreen.REVIEW) {
            return
        }

        reconcileReviewAfterSuccessfulAutoSync(
            visibleSignatureBeforeSync = visibleSignatureBeforeSync,
            sessionSnapshot = reviewSessionState.value.sessionSnapshot
        )
    }

    private fun reconcileReviewAfterSuccessfulAutoSync(
        visibleSignatureBeforeSync: VisibleAutoSyncChangeSignature?,
        sessionSnapshot: ReviewSessionSnapshot
    ) {
        if (visibleSignatureBeforeSync == null) {
            return
        }

        val displayedCurrentCardAfterSync = resolveDisplayedCurrentCard(
            sessionCards = sessionSnapshot.cards,
            presentedCard = sessionSnapshot.presentedCard
        )
        val preparedCurrentCardAfterSync = prepareDisplayedSessionCardPresentation(
            displayedCard = displayedCurrentCardAfterSync,
            answerOptionsByCardId = sessionSnapshot.answerOptionsByCardId,
            mediaAssetsById = reviewMediaAssetsState.value.associateBy { mediaAsset ->
                mediaAsset.mediaAssetId
            },
            textProvider = textProvider
        )
        val nextVisibleChangeSignature = makeVisibleAutoSyncChangeSignature(
            sessionSnapshot = sessionSnapshot,
            preparedCurrentCard = preparedCurrentCardAfterSync
        )
        if (
            hasNewVisibleAutoSyncChange(
                visibleSignatureBeforeSync = visibleSignatureBeforeSync,
                nextVisibleChangeSignature = nextVisibleChangeSignature,
                lastVisibleAutoSyncChangeSignature = lastVisibleAutoSyncChangeSignature
            ).not()
        ) {
            return
        }

        draftState.update { state ->
            applySuccessfulAutoSyncReviewState(
                state = state,
                sessionSnapshot = sessionSnapshot
            )
        }
        lastVisibleAutoSyncChangeSignature = nextVisibleChangeSignature
        if (
            shouldShowReviewUpdatedOnAnotherDeviceMessage(
                visibleSignatureBeforeSync = visibleSignatureBeforeSync,
                nextVisibleChangeSignature = nextVisibleChangeSignature
            )
        ) {
            messageController.showMessage(message = textProvider.reviewUpdatedOnAnotherDeviceMessage)
        }
    }
}

/** Maps a failed review submission onto the closed reason set the server catalog declares. */
private fun analyticsReviewAnswerFailureReason(error: Throwable): AnalyticsReviewAnswerFailureReason {
    var currentError: Throwable? = error
    var depth = 0
    while (currentError != null && depth < maxAnalyticsReviewFailureCauseDepth) {
        val inspectedError: Throwable = currentError
        when (inspectedError) {
            is SyncBlockedException -> return AnalyticsReviewAnswerFailureReason.SYNC_CONFLICT
            is SocketTimeoutException -> return AnalyticsReviewAnswerFailureReason.TIMEOUT
            is IOException -> return AnalyticsReviewAnswerFailureReason.OFFLINE
            is CloudRemoteException -> {
                if (
                    inspectedError.syncConflict != null ||
                    inspectedError.errorCode?.trim()?.uppercase() == "SYNC_WORKSPACE_FORK_REQUIRED"
                ) {
                    return AnalyticsReviewAnswerFailureReason.SYNC_CONFLICT
                }
                return when (inspectedError.statusCode) {
                    408, 504 -> AnalyticsReviewAnswerFailureReason.TIMEOUT
                    409 -> AnalyticsReviewAnswerFailureReason.SYNC_CONFLICT
                    else -> AnalyticsReviewAnswerFailureReason.SERVER_ERROR
                }
            }
            else -> Unit
        }
        currentError = inspectedError.cause
        depth += 1
    }
    return AnalyticsReviewAnswerFailureReason.SERVER_ERROR
}

fun createReviewViewModelFactory(
    reviewRepository: ReviewRepository,
    progressRepository: ProgressRepository,
    autoSyncEventRepository: AutoSyncEventRepository,
    messageController: TransientMessageController,
    technicalErrorController: AppTechnicalErrorController,
    reviewNotificationsStore: ReviewNotificationsStore,
    shouldShowNotificationPermissionPrePrompt: () -> Boolean,
    onReviewNotificationsChanged: (ReviewNotificationsReconcileTrigger) -> Unit,
    onSuccessfulReviewRecorded: suspend (Long) -> Unit,
    appReviewPromptHandlers: Map<ReviewPromptId, ReviewPromptHandler>,
    onNotificationPermissionGranted: () -> Unit,
    reviewPreferencesStore: ReviewPreferencesStore,
    reviewPromptConfigStore: ReviewPromptConfigStore,
    analytics: Analytics,
    observability: AppObservability,
    performanceTracing: AppPerformanceTracing,
    visibleAppScreenRepository: VisibleAppScreenRepository,
    workspaceRepository: WorkspaceRepository
): ViewModelProvider.Factory {
    return viewModelFactory {
        initializer {
            val application = requireApplication()
            ReviewViewModel(
                reviewRepository = reviewRepository,
                progressRepository = progressRepository,
                autoSyncEventRepository = autoSyncEventRepository,
                messageController = messageController,
                technicalErrorController = technicalErrorController,
                reviewNotificationsStore = reviewNotificationsStore,
                shouldShowNotificationPermissionPrePrompt = shouldShowNotificationPermissionPrePrompt,
                onReviewNotificationsChanged = onReviewNotificationsChanged,
                onSuccessfulReviewRecorded = onSuccessfulReviewRecorded,
                appReviewPromptHandlers = appReviewPromptHandlers,
                onNotificationPermissionGranted = onNotificationPermissionGranted,
                reviewPreferencesStore = reviewPreferencesStore,
                reviewPromptConfigStore = reviewPromptConfigStore,
                analytics = analytics,
                observability = observability,
                performanceTracing = performanceTracing,
                visibleAppScreenRepository = visibleAppScreenRepository,
                workspaceRepository = workspaceRepository,
                textProvider = reviewTextProvider(context = application)
            )
        }
    }
}

private fun CreationExtras.requireApplication(): android.app.Application {
    return checkNotNull(this[ViewModelProvider.AndroidViewModelFactory.APPLICATION_KEY])
}
