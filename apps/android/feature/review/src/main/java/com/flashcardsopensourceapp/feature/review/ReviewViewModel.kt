package com.flashcardsopensourceapp.feature.review

import android.database.sqlite.SQLiteFullException
import android.util.Log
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
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPracticeEndReason
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPrompt
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPromptOutcome
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewAction
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewActionFailureReason
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewAnswerFailureReason
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewFilterKind
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewMode
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.model.media.MediaAsset
import com.flashcardsopensourceapp.data.local.model.media.MediaAssetDownloadUrl
import com.flashcardsopensourceapp.data.local.model.media.ReviewMediaAssetFile
import com.flashcardsopensourceapp.data.local.model.review.PendingReviewedCard
import com.flashcardsopensourceapp.data.local.model.review.PracticeAdvance
import com.flashcardsopensourceapp.data.local.model.review.PracticeSession
import com.flashcardsopensourceapp.data.local.model.review.PracticeWindow
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilterOptions
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.model.review.ReviewSessionQueryInputs
import com.flashcardsopensourceapp.data.local.model.review.ReviewSessionQueryResult
import com.flashcardsopensourceapp.data.local.model.review.StudyAction
import com.flashcardsopensourceapp.data.local.model.review.StudyFilterUnavailableException
import com.flashcardsopensourceapp.data.local.model.review.StudyReconciliationPendingException
import com.flashcardsopensourceapp.data.local.model.review.StudyRestore
import com.flashcardsopensourceapp.data.local.model.review.StudyUndoConflictException
import com.flashcardsopensourceapp.data.local.model.review.reviewFilter
import com.flashcardsopensourceapp.data.local.model.review.studyFilter
import com.flashcardsopensourceapp.data.local.model.sync.ReviewDelay
import com.flashcardsopensourceapp.data.local.notifications.ReviewNotificationsReconcileTrigger
import com.flashcardsopensourceapp.data.local.notifications.ReviewNotificationsStore
import com.flashcardsopensourceapp.data.local.review.ReviewPreferencesStore
import com.flashcardsopensourceapp.data.local.review.prompts.ReviewPromptHandler
import com.flashcardsopensourceapp.data.local.review.prompts.ReviewPromptId
import com.flashcardsopensourceapp.data.local.review.prompts.ReviewPromptConfigStore
import com.flashcardsopensourceapp.data.local.review.prompts.showFirstEligibleReviewPrompt
import com.flashcardsopensourceapp.data.local.repository.CardUnavailableException
import com.flashcardsopensourceapp.data.local.repository.review.ReviewActionScope
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncCompletion
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncEvent
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncEventRepository
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncOutcome
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncRequest
import com.flashcardsopensourceapp.data.local.repository.ProgressRepository
import com.flashcardsopensourceapp.data.local.repository.ReviewRepository
import com.flashcardsopensourceapp.data.local.repository.ReviewTimelinePins
import com.flashcardsopensourceapp.data.local.repository.SyncBlockedException
import com.flashcardsopensourceapp.data.local.repository.WorkspaceRepository
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.shareIn
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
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
        value = ReviewDataRebuild(ReviewDataRebuildReason.INITIAL_LOAD, 0L, null, ReviewFilter.AllCards)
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
            ratingRevision = state.ratingRevision,
            restored = state.restored
        )
    }.distinctUntilChanged()

    private val loadingSession = ObservedReviewSessionState(
        readiness = ReviewQueueReadiness.PENDING,
        requestedFilter = ReviewFilter.AllCards,
        result = ReviewSessionQueryResult(
            workspaceId = null,
            queryInputs = null,
            snapshot = loadingReviewSessionSnapshot(textProvider = textProvider),
            countedCardVersions = emptySet(),
            timelineCount = 0,
            workspaceHasCards = false,
            recoveryDueCount = 0,
            nextRefreshAtMillis = null
        )
    )
    private val reviewSessionState = MutableStateFlow(loadingSession)

    private fun observeReviewQueries() {
        viewModelScope.launch {
            reviewDataRebuild.flatMapLatest { rebuild ->
                reviewRepository.observeReviewSessionWithInputs(
                    selectedFilter = rebuild.requestedFilter,
                    queryInputs = reviewSessionQueryInputs
                ).filter { result -> result.workspaceId == rebuild.workspaceId }
                    .map { result ->
                        rebuild to ObservedReviewSessionState(rebuild.requestedFilter, result, ReviewQueueReadiness.READY)
                    }
            }.flowOn(Dispatchers.Default).collect { (rebuild, observed) ->
                if (rebuild != reviewDataRebuild.value) return@collect
                if (activeScope?.let { !reviewRepository.isCurrentReviewScope(it) } == true) return@collect
                val inputs = observed.result.queryInputs
                if (inputs != null && (!inputs.matchesPresentation(draftState.value) ||
                        inputs.nowMillis != reviewSessionNowMillis.value)
                ) return@collect
                reconcilePresentedCards(observed)
                reviewSessionState.value = observed
            }
        }
    }

    // Eagerly, because the auto-sync handlers only ever read this through [StateFlow.value]: a
    // lazily started wrapper would have no subscriber and stay stuck on [VisibleAppScreen.OTHER].
    private val visibleAppScreenState = visibleAppScreenRepository.observeVisibleAppScreen().stateIn(
        scope = viewModelScope,
        started = SharingStarted.Eagerly,
        initialValue = VisibleAppScreen.OTHER
    )
    private val workspaceState = reviewRepository.observeReviewActionScope(
        workspaceRepository.observeWorkspace().map { it?.workspaceId }
    ).map { result ->
        result.onFailure { error -> showReviewError(textProvider.reviewQueueCouldNotBeLoaded, error) }.getOrNull()
    }.distinctUntilChanged().shareIn(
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
    private val reviewMediaAssetsState = reviewRepository.observeReviewMediaAssets()
        .map { assets -> assets.associateBy(MediaAsset::mediaAssetId) }
        .flowOn(Dispatchers.Default)
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L), emptyMap())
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
    private var reviewAfterRatingWork: Map<String, ReviewAfterRatingWork> = emptyMap()
    private var reviewSessionGeneration: Long = 0L
    private var reviewFilterGeneration: Long = 0L
    private var scheduledNextDueAtMillis: Long? = null
    private var nextDueRefreshJob: Job? = null
    private var safetyRebuildJob: Job? = null
    private var previewPageLoadJob: Job? = null
    private var reviewScreenStoppedAtMillis: Long? = null
    private var activeScope: ReviewActionScope? = null
    private val activeWorkspaceId: String? get() = activeScope?.workspaceId
    private var workspaceGeneration: Long = 0L
    private var handledPresentationId: String? = null
    private var handledAnswerPresentationId: String? = null
    /** Fixed-size in-memory review history for the current review session only. */
    private var recentReviewRatings: List<ReviewRating> = emptyList()
    /** The config version that chose the prompt this view model last showed, for its `screen_viewed`. */
    private var shownReviewPromptConfigVersion: String? = null

    private var mode = AnalyticsReviewMode.REVIEW
    private var prewarming: AnalyticsReviewMode? = null
    private var timing = reviewRepository.currentReviewTiming()
    private var scheduledUi = initialReviewUiState(textProvider)
    private var scheduledReserve = emptyMap<String, PreparedReviewCardPresentation>()
    private var practiceSession: PracticeSession? = null
    private var practiceObservation: Job? = null
    private var practiceRefill: Job? = null
    private var practicePreparation: Job? = null
    private var preparedPractice: PreparedPracticeWindow? = null
    private var revealedPracticeId: String? = null
    private var practiceLoadError: Exception? = null
    private val practicePreviewRevision = MutableStateFlow(0L)
    private var practiceStarted = false
    private var practiceAnalyticsGeneration: String? = null
    private var lastShownPracticeId: String? = null
    private var lastActionId: String? = null
    private var ratingInProgress: String? = null
    private val studyWrites = Mutex()
    private var undoTarget: StudyUndoTarget? = null
    private var undoInProgress = false
    private var topObservation: Job? = null
    private var studyObservation: Job? = null
    private val reviewScreenStarted = MutableStateFlow(false)

    private val presentation = MutableStateFlow(
        makeReviewPresentation(null, scheduledUi, mode, null, null, timing.reviewLaterEnabled, null, scheduledReserve)
    )
    val presentationState: StateFlow<ReviewPresentationState> = presentation.asStateFlow()
    val uiState: StateFlow<ReviewUiState> = presentation.map { it.uiState }.stateIn(
        viewModelScope, SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L), scheduledUi
    )

    private val scheduledUiUpdates = combine(
        reviewSessionState,
        draftState,
        progressBadgeInputsState,
        reviewPresentationInputs
    ) { observed, state, progressBadgeInputs, presentationInputs ->
        mapToReviewUiState(
            observedSession = observed,
            state = state,
            progressSummarySnapshot = progressBadgeInputs.first,
            progressLeaderboardSnapshot = progressBadgeInputs.second,
            mediaAssetsById = presentationInputs.first,
            filterOptions = presentationInputs.second,
            textProvider = textProvider
        )
    }.flowOn(Dispatchers.Default)

    init {
        observeWorkspaceChanges()
        observeReviewQueries()
        observeResolvedFilterChanges()
        observePresentations()
        observeAutoSyncDrivenReviewChanges()
        observeNotificationPermissionPromptVisibility()
        observeHardAnswerReminderVisibility()
    }

    private fun observePresentations() {
        viewModelScope.launch {
            presentation.subscriptionCount.map { it > 0 }.distinctUntilChanged().collectLatest { subscribed ->
                if (!subscribed) return@collectLatest
                scheduledUiUpdates.collect { update ->
                    if (update.draft !== draftState.value || update.observed !== reviewSessionState.value ||
                        update.mediaAssetsById !== reviewMediaAssetsState.value ||
                        activeScope?.let { !reviewRepository.isCurrentReviewScope(it) } == true
                    ) return@collect
                    scheduledUi = update.state
                    scheduledReserve = update.reserve
                    publishPresentation()
                }
            }
        }
        viewModelScope.launch {
            reviewRepository.observeReviewTiming().collect {
                timing = reviewRepository.currentReviewTiming()
                publishPresentation()
                practiceSession?.let { preparePractice(it, it.window()) }
            }
        }
    }

    private fun publishPresentation() {
        val next = makeReviewPresentation(
            previous = presentation.value,
            scheduled = scheduledUi,
            mode = mode,
            practice = preparedPractice,
            prewarming = prewarming,
            laterEnabled = timing.reviewLaterEnabled,
            revealedPracticeId = revealedPracticeId,
            scheduledReserve = scheduledReserve
        )
        presentation.value = if (undoInProgress) {
            next.copy(uiState = next.uiState.copy(
                isLoading = true, preparedCurrentCard = null, preparedNextCard = null, emptyState = null,
                isAnswerVisible = false, currentCardIdForEditing = null
            ), current = null, next = null)
        } else next.copy(undoTarget = undoTarget)
    }

    private fun observeStudyHistory(scope: ReviewActionScope?) {
        studyObservation?.cancel()
        topObservation?.cancel()
        if (scope == null) return
        observeTop(scope)
        studyObservation = viewModelScope.launch {
            launch {
                reviewRepository.observeStudyUnsupported(scope).collect { unsupported ->
                    if (unsupported && canReportSaveFailure(scope)) {
                        messageController.showMessage(textProvider.studySyncUnsupported)
                    }
                }
            }
            launch {
                reviewScreenStarted.collectLatest { started ->
                    if (started) observeStudyRejections(scope)
                }
            }
            reviewRepository.observeStudySettlements(scope).collect { result ->
                studyWrites.withLock {
                    if (activeScope != scope || !reviewRepository.isCurrentReviewScope(scope)) return@withLock
                    practiceSession?.let { session ->
                        if (session.settle(result.accepted, result.rejected.keys)) refreshPracticeAfterRejection(session)
                    }
                    val pin = draftState.value.restored
                    if (pin != null && pin.undoOperationId in result.rejected) clearRejectedPin()
                }
            }
        }
    }

    private suspend fun observeStudyRejections(scope: ReviewActionScope) {
        try {
            reviewRepository.observeStudyRejections(scope).collect { feedback ->
                currentCoroutineContext().ensureActive()
                if (!reviewScreenStarted.value || activeScope != scope || !reviewRepository.isCurrentReviewScope(scope)) {
                    return@collect
                }
                val message = feedback.reasons.sorted().joinToString("\n") { textProvider.studySyncRejected(it) }
                messageController.showMessage(message)
                reviewRepository.acknowledgeStudyRejection(scope, feedback)
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            Log.e("ReviewViewModel", "event=study_rejection_delivery_failed", error)
        }
    }

    private fun clearRejectedPin() {
        draftState.update {
            it.copy(
                restored = null, presentedCard = null, revealedCardId = null, optimisticPreparedCurrentCard = null,
                ratingRevision = it.ratingRevision + 1
            )
        }
        scheduledUi = scheduledUi.copy(
            isLoading = true, preparedCurrentCard = null, preparedNextCard = null, isAnswerVisible = false
        )
        publishPresentation()
    }

    private fun observeTop(scope: ReviewActionScope) {
        topObservation?.cancel()
        topObservation = viewModelScope.launch {
            reviewRepository.observeStudyTop(scope).catch { error ->
                if (canReportSaveFailure(scope)) showReviewError(textProvider.reviewQueueCouldNotBeLoaded, error)
                emit(null)
            }.collect { top ->
                if (!isActive || activeScope != scope || !reviewRepository.isCurrentReviewScope(scope)) return@collect
                if (top?.actionId != undoTarget?.actionId) {
                    undoTarget = top?.let { StudyUndoTarget(it.actionId) }
                    publishPresentation()
                }
            }
        }
    }

    private fun beginStudyWrite(): StudyUndoTarget {
        topObservation?.cancel()
        return StudyUndoTarget(null).also { undoTarget = it }
    }

    private suspend fun saveStudyAction(scope: ReviewActionScope, target: StudyUndoTarget, save: suspend () -> String) {
        withContext(NonCancellable) {
            studyWrites.withLock {
                try {
                    target.actionId = withContext(Dispatchers.IO) { save() }
                } finally {
                    if (target === undoTarget && activeScope == scope && !undoInProgress) {
                        if (target.actionId == null) {
                            undoTarget = null
                            publishPresentation()
                        }
                        observeTop(scope)
                    }
                }
            }
        }
    }

    fun undo(target: StudyUndoTarget, presentationId: String?) {
        analytics.track(AnalyticsEvent.ReviewUndoRequested)
        val scope = activeScope ?: return
        val shown = presentation.value
        if (undoInProgress || shown.presentationId != presentationId || shown.uiState.isAnswerVisible ||
            shown.uiState.isLoading || prewarming != null || isReviewSurfaceBusy || isFilterSheetVisible.value ||
            isReviewPromptVisible() || reviewScreenStoppedAtMillis != null || !reviewRepository.isCurrentReviewScope(scope)
        ) return
        if (target !== undoTarget) {
            messageController.showMessage(textProvider.reviewUndoConflict)
            return
        }

        val now = System.currentTimeMillis()
        val workspace = workspaceGeneration
        val selection = reviewFilterGeneration
        undoInProgress = true
        topObservation?.cancel()
        resetInput()
        publishPresentation()
        viewModelScope.launch {
            try {
                studyWrites.withLock {
                    // A failed save reports its own error. Never substitute the next action on the stack.
                    val id = target.actionId ?: return@withLock
                    if (workspace != workspaceGeneration || selection != reviewFilterGeneration) return@withLock
                    val result = withContext(NonCancellable + Dispatchers.IO) {
                        reviewRepository.undoStudy(scope, id, now)
                    }
                    if (workspace == workspaceGeneration && selection == reviewFilterGeneration &&
                        reviewRepository.isCurrentReviewScope(scope)
                    ) restoreStudyFront(scope, result, now)
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if (canReportSaveFailure(scope)) showStudyFailure(textProvider.reviewUndoFailed, error)
            } finally {
                if (workspace == workspaceGeneration) {
                    undoInProgress = false
                    undoTarget = null
                    observeTop(scope)
                    publishPresentation()
                }
            }
        }
    }

    private fun restoreStudyFront(scope: ReviewActionScope, result: StudyRestore, now: Long) {
        val payload = result.entry.payload
        val filter = payload.filter.reviewFilter()
        val prior = draftState.value
        val sameSelection = prior.requestedFilter.sameStudySelection(filter)
        val sameQueue = sameSelection && reviewSessionState.value.sessionSnapshot.selectedFilter.sameStudySelection(filter)
        val practice = payload is StudyAction.PracticeRating || payload is StudyAction.PracticeLater
        if (!practice || !sameSelection) endPractice(
            if (sameSelection) AnalyticsPracticeEndReason.MODE_CHANGED else AnalyticsPracticeEndReason.SCOPE_CHANGED
        )
        mode = if (practice) AnalyticsReviewMode.PRACTICE else AnalyticsReviewMode.REVIEW
        reviewFilterGeneration++
        ownedReviewSubmissions = emptyMap()
        lastObservedReviewSessionSignature = null
        val changed = filter != prior.requestedFilter
        val state = applyReviewFilterChange(prior, filter).copy(
            ratingRevision = prior.ratingRevision + 1L,
            reviewedInSessionCount = (prior.reviewedInSessionCount - if (payload is StudyAction.ReviewRating) 1 else 0)
                .coerceAtLeast(0),
            widgetPresentation = null,
            restored = result.takeUnless { practice },
            presentedCard = if (practice) prior.presentedCard?.takeIf { sameQueue && prior.restored == null } else result.card,
            preparedNextCardId = prior.preparedNextCardId?.takeIf { practice && sameQueue }
        )
        reviewSessionNowMillis.value = now
        if (practice) {
            draftState.value = state
            if (!sameQueue) {
                reviewSessionState.value = loadingSession.copy(requestedFilter = filter)
                scheduledReserve = emptyMap()
                scheduledUi = initialReviewUiState(textProvider).copy(
                    requestedFilter = filter, selectedFilter = filter, sessionWorkspaceId = scope.workspaceId,
                    selectedFilterTitle = textProvider.filterTitle(filter, result.deckName)
                )
            }
            revealedPracticeId = null
            startPractice()
            val session = checkNotNull(practiceSession)
            val window = session.restore(result)
            preparedPractice = practiceWindowFor(window)
            practicePreviewRevision.value++
            preparePractice(session, window)
            refillPractice(session)
        } else {
            val seed = reviewSessionState.value.withRestoredFront(result, prior, state, scope.workspaceId, now)
            draftState.value = state.copy(preparedNextCardId = seed.sessionSnapshot.preparedNextCard?.cardId)
            reviewSessionState.value = seed
            scheduledUi = scheduledUi.copy(
                isLoading = true, preparedCurrentCard = null, preparedNextCard = null, emptyState = null,
                requestedFilter = filter, selectedFilter = filter, isAnswerVisible = false,
                selectedFilterTitle = textProvider.filterTitle(filter, result.deckName)
            )
        }
        if (changed) {
            rebuildReviewSession(ReviewDataRebuildReason.FILTER_CHANGED)
            persistSelectedReviewFilter(filter)
        }
        onReviewNotificationsChanged(ReviewNotificationsReconcileTrigger.REVIEW_RECORDED)
    }

    fun prewarmReviewMode(selection: AnalyticsReviewMode) {
        prewarming = selection
        if (selection == AnalyticsReviewMode.PRACTICE) startPractice()
        publishPresentation()
    }

    fun commitReviewMode(selection: AnalyticsReviewMode) {
        prewarming = null
        if (selection == AnalyticsReviewMode.REVIEW) endPractice(AnalyticsPracticeEndReason.MODE_CHANGED)
        if (selection != mode) {
            mode = selection
            reviewFilterGeneration++
            resetInput()
            clearReviewAnswer()
        }
        if (mode == AnalyticsReviewMode.PRACTICE) startPractice()
        publishPresentation()
    }

    private fun clearReviewAnswer() {
        draftState.update { it.copy(revealedCardId = null, widgetPresentation = null) }
        scheduledUi = scheduledUi.copy(isAnswerVisible = false, widgetPresentation = null)
    }

    private fun resetInput() {
        lastActionId = null
        pendingReviewNextCardVisible = null
        pendingAutoSyncRequestId = null
        visibleAutoSyncChangeSignatureAtStart = null
        lastVisibleAutoSyncChangeSignature = null
    }

    private fun resetScopePresentation() {
        resetInput()
        endPractice(AnalyticsPracticeEndReason.SCOPE_CHANGED)
        reviewSessionState.value = loadingSession.copy(requestedFilter = draftState.value.requestedFilter)
        scheduledReserve = emptyMap()
        scheduledUi = initialReviewUiState(textProvider).copy(
            requestedFilter = draftState.value.requestedFilter,
            isRequestedFilterSessionPending = true
        )
        timing = reviewRepository.currentReviewTiming()
        publishPresentation()
        if (mode == AnalyticsReviewMode.PRACTICE || prewarming == AnalyticsReviewMode.PRACTICE) startPractice()
    }

    private fun startPractice() {
        val scope = activeScope ?: return
        if (practiceObservation?.isActive == true) return
        practiceLoadError = null
        val initial = practiceSession ?: reviewRepository.newPracticeSession(scope, draftState.value.requestedFilter)
        practiceSession = initial
        practiceObservation = viewModelScope.launch {
            val mediaUpdates = launch {
                reviewMediaAssetsState.drop(1).collect {
                    practiceSession?.let { session -> preparePractice(session, session.window()) }
                }
            }
            try {
                reviewRepository.observePracticeSession(scope, draftState.map { it.requestedFilter }, initial).collect { session ->
                    if (!isActive || scope != activeScope || !reviewRepository.isCurrentReviewScope(scope)) return@collect
                    refillPractice(session)
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if (isActive && scope == activeScope) showPracticeLoadFailure(error)
            } finally {
                mediaUpdates.cancel()
            }
        }
    }

    private fun refillPractice(session: PracticeSession) {
        practiceRefill?.cancel()
        practiceRefill = viewModelScope.launch {
            try {
                val window = session.refill() ?: return@launch
                if (session !== practiceSession) return@launch
                practicePreviewRevision.value++
                preparePractice(session, window)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if (isActive && session === practiceSession) showPracticeLoadFailure(error)
            }
        }
    }

    private fun practiceWindowFor(
        window: PracticeWindow,
        rollback: PreparedPracticeWindow? = null
    ): PreparedPracticeWindow {
        val media = reviewMediaAssetsState.value
        val practiceTiming = timing.practiceTiming()
        fun reusable(prepared: PreparedPracticeWindow): Boolean =
            prepared.timing == practiceTiming && prepared.mediaAssetsById === media

        val latest = preparedPractice?.takeIf(::reusable)?.promote(window)
        if (rollback != null && latest?.current == null && reusable(rollback)) {
            val prior = rollback.promote(window)
            return if (latest == null) prior else latest.copy(ready = prior.ready + latest.ready)
        }
        return latest ?: PreparedPracticeWindow(window, practiceTiming, media, emptyMap())
    }

    private fun preparePractice(session: PracticeSession, window: PracticeWindow) {
        practicePreparation?.cancel()
        val partial = practiceWindowFor(window)
        practicePreparation = viewModelScope.launch {
            val prepared = try {
                if (partial.isComplete) partial else withContext(Dispatchers.Default) { partial.prepareMissingCards(textProvider) }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if (isActive && session === practiceSession) showPracticeLoadFailure(error)
                return@launch
            }
            if (!isActive || session !== practiceSession || window != session.window() ||
                prepared.mediaAssetsById !== reviewMediaAssetsState.value || prepared.timing != timing.practiceTiming() ||
                activeScope?.let(reviewRepository::isCurrentReviewScope) != true
            ) return@launch
            preparedPractice = prepared
            if (window.current == null && !window.isLoading) {
                reportPracticeEnded(AnalyticsPracticeEndReason.NO_ACTIVE_CARDS)
            }
            publishPresentation()
        }
    }

    fun observePracticePreview(): Flow<PracticeSession.PracticePreview?> = practicePreviewRevision.map {
        practiceLoadError?.let { throw it }
        practiceSession?.takeUnless { it.window().isLoading }?.preview()
    }

    private fun showPracticeLoadFailure(error: Exception) {
        if (mode != AnalyticsReviewMode.PRACTICE) {
            Log.w("ReviewViewModel", "Could not prepare Practice", error)
            endPractice(AnalyticsPracticeEndReason.MODE_CHANGED)
            practiceLoadError = error
            practicePreviewRevision.value++
            publishPresentation()
            return
        }
        if (!practiceStarted) {
            analytics.track(AnalyticsEvent.ReviewActionFailed(
                AnalyticsReviewAction.ChangeMode(AnalyticsReviewMode.PRACTICE), actionFailureReason(error)
            ))
        }
        if (preparedPractice?.current == null) commitReviewMode(AnalyticsReviewMode.REVIEW)
        draftState.update { it.copy(errorMessage = textProvider.reviewQueueCouldNotBeLoaded) }
        showReviewError(textProvider.reviewQueueCouldNotBeLoaded, error)
    }

    private fun reportPracticeEnded(reason: AnalyticsPracticeEndReason) {
        practiceAnalyticsGeneration?.let { analytics.trackReviewTiming(AnalyticsEvent.PracticeEnded(reason), it) }
        practiceAnalyticsGeneration = null
        practiceStarted = false
        lastShownPracticeId = null
    }

    private fun endPractice(reason: AnalyticsPracticeEndReason) {
        practiceObservation?.cancel()
        practiceRefill?.cancel()
        practicePreparation?.cancel()
        practiceSession?.end()
        practiceSession = null
        preparedPractice = null
        revealedPracticeId = null
        practiceLoadError = null
        practicePreviewRevision.value++
        reportPracticeEnded(reason)
    }

    override fun onCleared() {
        endPractice(AnalyticsPracticeEndReason.REVIEW_EXITED)
        super.onCleared()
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
        resetScopePresentation()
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
            || presentation.value.uiState.isLoading
            || reviewFilter == openingFilter
        ) {
            return
        }

        val kind = when (reviewFilter) {
            ReviewFilter.AllCards -> AnalyticsReviewFilterKind.ALL_CARDS
            is ReviewFilter.Deck -> AnalyticsReviewFilterKind.DECK
            is ReviewFilter.Tags -> AnalyticsReviewFilterKind.TAGS
            is ReviewFilter.CatalogImport -> null
        }
        if (kind != null) {
            analytics.track(AnalyticsEvent.ReviewFilterSelected(kind = kind, screen = AnalyticsSurface.REVIEW))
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

    fun startReviewFromChat(workspaceId: String): Boolean {
        val scope = activeScope ?: return false
        if (scope.workspaceId != workspaceId || !reviewRepository.isCurrentReviewScope(scope)) return false

        val previousMode = mode
        commitReviewMode(AnalyticsReviewMode.REVIEW)
        if (previousMode != mode) {
            analytics.track(AnalyticsEvent.ReviewModeChanged(previousMode, mode))
        }
        if (draftState.value.presentedCard == null) selectFilter(ReviewFilter.AllCards)
        return true
    }

    fun showReviewQuestionForHandoff() {
        if (mode == AnalyticsReviewMode.REVIEW) {
            if (scheduledUi.isAnswerVisible) handledPresentationId = null
            clearReviewAnswer()
        }
        commitReviewMode(AnalyticsReviewMode.REVIEW)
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

        commitReviewMode(AnalyticsReviewMode.REVIEW)
        val operationWorkspaceGeneration = workspaceGeneration
        val operationFilterGeneration = reviewFilterGeneration
        val openingActionId = lastActionId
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
                openingActionId == lastActionId &&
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
            resetInput()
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
        if (mode != AnalyticsReviewMode.REVIEW) return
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

    private fun acceptsInput(presentationId: String): Boolean {
        val scope = activeScope ?: return false
        val shown = presentation.value
        val state = shown.uiState
        val card = state.preparedCurrentCard?.card ?: return false
        if (undoInProgress || shown.presentationId != presentationId || presentationId == lastActionId || presentationId == ratingInProgress ||
            state.isLoading ||
            state.requestedFilter != draftState.value.requestedFilter || !reviewRepository.isCurrentReviewScope(scope) ||
            prewarming != null || isReviewSurfaceBusy || isFilterSheetVisible.value ||
            isReviewPromptVisible() || reviewScreenStoppedAtMillis != null
        ) return false

        if (mode == AnalyticsReviewMode.PRACTICE) {
            val current = practiceSession?.window()?.current ?: return false
            return current.presentationId == shown.current?.sourceId && current.card == card
        }

        val observed = reviewSessionState.value
        val draft = draftState.value
        return !state.isRequestedFilterSessionPending && state.sessionWorkspaceId == scope.workspaceId &&
            observed.result.workspaceId == scope.workspaceId && observed.requestedFilter == state.requestedFilter &&
            draft.presentedCard == card && !isRatingCard(card.cardId) &&
            draft.widgetPresentation?.takeIf { it.cardId != null }?.needsAnswerPosition != true
    }

    fun revealAnswer() {
        if (mode == AnalyticsReviewMode.REVIEW) presentation.value.presentationId?.let { revealAnswer(it) }
    }

    fun revealAnswer(presentationId: String): Boolean {
        val shown = presentation.value
        if (shown.uiState.isAnswerVisible || !acceptsInput(presentationId)) return false
        val revealed = shown.uiState.copy(isAnswerVisible = true, errorMessage = "")
        if (mode == AnalyticsReviewMode.PRACTICE) {
            val current = preparedPractice?.window?.current ?: return false
            revealedPracticeId = current.presentationId
            reportPracticeShown(presentationId)
            analytics.track(AnalyticsEvent.PracticeCardRevealed(current.shownEarly))
        } else {
            scheduledUi = revealed
            draftState.update { it.copy(revealedCardId = revealed.preparedCurrentCard?.card?.cardId, errorMessage = "") }
            analytics.track(AnalyticsEvent.ReviewCardRevealed)
        }
        presentation.value = shown.copy(uiState = revealed)
        return true
    }

    fun hideAnswer(presentationId: String): Boolean {
        if (!presentation.value.uiState.isAnswerVisible || !acceptsInput(presentationId)) return false
        if (mode == AnalyticsReviewMode.PRACTICE) {
            revealedPracticeId = null
        } else {
            clearReviewAnswer()
        }
        publishPresentation()
        return true
    }

    fun consumeReviewRelocationTarget(
        presentedCardId: String?,
        isAnswerVisible: Boolean
    ): ReviewRelocationTarget? {
        val shown = presentation.value
        if (presentedCardId != shown.uiState.preparedCurrentCard?.card?.cardId) return null
        return consumePresentationRelocationTarget(shown.presentationId, isAnswerVisible)
    }

    fun consumePresentationRelocationTarget(
        presentationId: String?,
        isAnswerVisible: Boolean
    ): ReviewRelocationTarget? {
        val shown = presentation.value
        if (shown.presentationId != presentationId || shown.uiState.isAnswerVisible != isAnswerVisible) return null
        if (presentationId != handledPresentationId) {
            handledPresentationId = presentationId
            handledAnswerPresentationId = if (isAnswerVisible) presentationId else null
            return if (presentationId == null) null else ReviewRelocationTarget.FRONT
        }

        if (!isAnswerVisible) {
            if (handledAnswerPresentationId == null) return null
            handledAnswerPresentationId = null
            return ReviewRelocationTarget.RETURN_TO_FRONT
        }
        if (presentationId == null || handledAnswerPresentationId == presentationId) return null
        handledAnswerPresentationId = presentationId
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
        reviewScreenStarted.value = true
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
        reviewScreenStarted.value = false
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
                workspaceId = activeWorkspaceId,
                requestedFilter = draftState.value.requestedFilter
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
        return loadReviewMedia(mediaAssetId, reviewRepository::loadReviewMediaAssetDownloadUrl, MediaAssetDownloadUrl::mediaAsset)
    }

    suspend fun loadCachedManagedMediaFile(mediaAssetId: String): ReviewMediaAssetFile {
        return loadReviewMedia(mediaAssetId, reviewRepository::loadCachedReviewMediaAssetFile, ReviewMediaAssetFile::mediaAsset)
    }

    suspend fun loadManagedMediaFile(mediaAssetId: String): ReviewMediaAssetFile {
        return loadReviewMedia(mediaAssetId, reviewRepository::loadReviewMediaAssetFile, ReviewMediaAssetFile::mediaAsset)
    }

    private suspend fun <T> loadReviewMedia(
        mediaAssetId: String,
        load: suspend (String) -> T,
        assetOf: (T) -> MediaAsset
    ): T = withContext(Dispatchers.Main.immediate) {
        val scope = activeScope ?: throw CancellationException("No active review workspace")
        val generation = workspaceGeneration
        val requested = reviewMediaAssetsState.value[mediaAssetId]
        val result = withContext(Dispatchers.IO) { load(mediaAssetId) }
        val asset = assetOf(result)
        val expected = reviewMediaAssetsState.value[mediaAssetId]
        fun matches(candidate: MediaAsset): Boolean =
            candidate.workspaceId == scope.workspaceId && candidate.mediaAssetId == mediaAssetId &&
                candidate.sha256 == asset.sha256 && candidate.deletedAtMillis == null

        if (generation != workspaceGeneration || !reviewRepository.isCurrentReviewScope(scope) || !matches(asset) ||
            (requested != null && (!matches(requested) || expected == null)) || (expected != null && !matches(expected))
        ) throw CancellationException("Review media changed while loading")
        result
    }

    fun handleNotificationPermissionGranted() {
        onNotificationPermissionGranted()
    }

    fun preparePreview() {
        draftState.update(::applyStartReviewPreview)
    }

    private fun ReviewDraftState.previewInputs(): Pair<ReviewTimelinePins?, Set<PendingReviewedCard>> {
        val pins = activeScope?.let { ReviewTimelinePins(it, presentedCard?.cardId, preparedNextCardId) }
        return pins to pendingReviewedCards
    }

    suspend fun observePreview() {
        try {
            workspaceInitialized.await()
            val inputs = draftState.map { it.previewInputs() }.distinctUntilChanged()
            reviewDataRebuild.map { rebuild ->
                rebuild.workspaceId to draftState.value.requestedFilter
            }.distinctUntilChanged().flatMapLatest { (_, filter) ->
                reviewRepository.observeReviewTimelineInvalidations(selectedFilter = filter)
                    .combine(inputs) { _, _ -> Unit }
            }.collect { refreshPreview() }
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
        if (mode == AnalyticsReviewMode.REVIEW) {
            presentation.value.presentationId?.let { id -> rateCard(id, rating) { reactionPlayed } }
        }
    }

    /** Run the reaction once, after accepting this answer and before publishing the next question. */
    fun rateCard(presentationId: String, rating: ReviewRating, playReaction: () -> Boolean): Boolean {
        if (!presentation.value.uiState.isAnswerVisible || !acceptsInput(presentationId)) return false
        ratingInProgress = presentationId
        try {
            return when (mode) {
                AnalyticsReviewMode.REVIEW -> submitScheduled(presentationId, ScheduledReviewAction.Grade(rating, playReaction()))
                AnalyticsReviewMode.PRACTICE -> gradePractice(presentationId, rating, playReaction)
            }
        } finally {
            ratingInProgress = null
        }
    }

    private fun gradePractice(presentationId: String, rating: ReviewRating, playReaction: () -> Boolean): Boolean {
        val session = practiceSession ?: return false
        val previous = preparedPractice ?: return false
        val current = previous.window.current ?: return false
        val advance = session.grade(current.presentationId, rating, reviewRepository.currentReviewTiming().practiceTiming())
            ?: return false
        startNextCardSpan(presentationId, playReaction())
        submitPractice(session, presentationId, advance, rating)
        return true
    }

    fun deferCard(presentationId: String): Boolean {
        if (presentation.value.uiState.isAnswerVisible || !acceptsInput(presentationId)) return false
        val preferences = reviewRepository.currentReviewTiming()
        if (!presentation.value.isLaterEnabled || !preferences.reviewLaterEnabled) return false
        if (mode == AnalyticsReviewMode.REVIEW) {
            return submitScheduled(presentationId, ScheduledReviewAction.Later(preferences.seconds(ReviewDelay.REVIEW_LATER)))
        }

        val session = practiceSession ?: return false
        val current = preparedPractice?.window?.current ?: return false
        val advance = session.later(current.presentationId, preferences.practiceTiming()) ?: return false
        reportPracticeShown(presentationId)
        pendingReviewNextCardVisible = null
        submitPractice(session, presentationId, advance, null)
        return true
    }

    private fun submitPractice(
        session: PracticeSession, presentationId: String, advance: PracticeAdvance, rating: ReviewRating?
    ) {
        val scope = checkNotNull(activeScope)
        val filter = draftState.value.requestedFilter
        val generation = analytics.reviewTimingGeneration()
        val target = beginStudyWrite()
        lastActionId = presentationId
        revealedPracticeId = null
        preparedPractice = checkNotNull(preparedPractice).promote(advance.window)
        publishPresentation()
        preparePractice(session, advance.window)
        refillPractice(session)
        viewModelScope.launch {
            try {
                saveStudyAction(scope, target) {
                    reviewRepository.recordStudyPractice(scope, filter.studyFilter(), advance, rating)
                }
            } catch (error: Exception) {
                currentCoroutineContext().ensureActive()
                if (!canReportSaveFailure(scope)) return@launch
                val restoreTurn = presentationId == lastActionId && !error.studyCardUnavailable()
                if (session === practiceSession && session.rejectTurn(advance, restoreTurn)) {
                    if (session.window().current == advance.presentation && rating != null) {
                        revealedPracticeId = advance.presentation.presentationId
                    }
                    refreshPracticeAfterRejection(session)
                }
                val action = if (rating == null) AnalyticsReviewAction.DeferCard(AnalyticsReviewMode.PRACTICE)
                    else AnalyticsReviewAction.PracticeAnswer
                reportActionFailure(action, generation, error)
                showStudyFailure(textProvider.reviewCouldNotBeSaved, error)
                return@launch
            }
            if (rating == null && canReportSaveFailure(scope)) {
                analytics.track(AnalyticsEvent.ReviewDeferred(AnalyticsReviewMode.PRACTICE, advance.delaySeconds))
            }
        }
    }

    private fun refreshPracticeAfterRejection(session: PracticeSession) {
        val window = session.window()
        preparedPractice = practiceWindowFor(window)
        practicePreviewRevision.value++
        publishPresentation()
        preparePractice(session, window)
        refillPractice(session)
    }

    private fun submitScheduled(presentationId: String, action: ScheduledReviewAction): Boolean {
        val scope = activeScope ?: return false
        val displayed = presentation.value.uiState
        val prepared = displayed.preparedCurrentCard ?: return false
        val observed = reviewSessionState.value
        if (observed.result.queryInputs == null) return false
        val draft = draftState.value
        val submission = ScheduledReviewSubmission(
            presentationId = presentationId,
            scope = scope,
            workspaceGeneration = workspaceGeneration,
            context = captureReviewSubmissionSessionContext(),
            prepared = prepared,
            restored = draft.restored,
            tappedAtMillis = System.currentTimeMillis(),
            action = action,
            analyticsGeneration = analytics.reviewTimingGeneration()
        )
        val target = beginStudyWrite()
        lastActionId = presentationId
        if (action is ScheduledReviewAction.Grade) {
            startNextCardSpan(presentationId, action.reactionPlayed)
            reviewAfterRatingWork = reviewAfterRatingWork + (
                presentationId to ReviewAfterRatingWork(
                    span = performanceTracing.startSpan(name = AppPerformanceSpanName.REVIEW_AFTER_RATING_WORK),
                    isReviewRecorded = false,
                    sessionEmissionCount = 0L
                )
            )
        } else {
            pendingReviewNextCardVisible = null
        }
        val successors = observed.reviewSuccessors(draft)
        val successor = successors.firstOrNull()
        val next = successors.getOrNull(1)
        scheduledReserve = successors.mapNotNull { card ->
            scheduledReserve[card.cardId]?.takeIf { it.card == card }?.let { card.cardId to it }
        }.toMap()
        val ready = successor?.let { scheduledReserve[it.cardId] }
        ownedReviewSubmissions = ownedReviewSubmissions + (
            submission.pending to OwnedReviewSubmission(
                pendingReviewedCard = submission.pending,
                reviewedCard = prepared.card,
                presentedCard = successor,
                observationState = OwnedReviewSubmissionObservationState.LOCAL_WRITE_PENDING
            )
        )
        val advanced = applyOptimisticReviewSubmission(draft, successor, next?.cardId, submission.pending, ready)
        draftState.value = advanced
        scheduledUi = displayed.promoteReviewCard(
            current = ready,
            next = next?.let { scheduledReserve[it.cardId] },
            remaining = observed.remainingForPresentation(advanced)
        )
        publishPresentation()
        if (action is ScheduledReviewAction.Later && submission.tappedAtMillis < reviewSessionNowMillis.value) {
            // After a backwards clock correction the old queue clock could already be past this new hold.
            scheduleNextDueRefresh(null)
            reviewSessionNowMillis.value = submission.tappedAtMillis
        }
        viewModelScope.launch { saveScheduled(submission, target) }
        return true
    }

    private fun canReportSaveFailure(scope: ReviewActionScope): Boolean =
        scope.sameOwnerAndWorkspace(activeScope) && activeScope?.let(reviewRepository::isCurrentReviewScope) == true

    private fun isCurrentWorkspace(submission: ScheduledReviewSubmission): Boolean =
        submission.workspaceGeneration == workspaceGeneration && submission.scope == activeScope &&
            reviewRepository.isCurrentReviewScope(submission.scope)

    private suspend fun saveScheduled(submission: ScheduledReviewSubmission, target: StudyUndoTarget) {
        val action = submission.action
        val pending = submission.pending
        try {
            saveStudyAction(submission.scope, target) {
                val filter = submission.restored?.entry?.payload?.filter ?: submission.context.selectedFilter.studyFilter()
                when (action) {
                    is ScheduledReviewAction.Grade -> reviewRepository.recordStudyReview(
                        submission.scope, filter, submission.prepared.card, action.rating,
                        submission.tappedAtMillis, submission.restored
                    )
                    is ScheduledReviewAction.Later -> reviewRepository.deferStudyReview(
                        submission.scope, filter, submission.prepared.card,
                        submission.tappedAtMillis, action.delaySeconds, submission.restored
                    )
                }
            }
        } catch (error: Exception) {
            currentCoroutineContext().ensureActive()
            if (!canReportSaveFailure(submission.scope)) return
            rejectScheduled(submission, error)
            if (canReportSaveFailure(submission.scope)) {
                when (action) {
                    is ScheduledReviewAction.Grade -> analytics.track(
                        AnalyticsEvent.ReviewAnswerFailed(analyticsReviewAnswerFailureReason(error))
                    )
                    is ScheduledReviewAction.Later -> reportActionFailure(
                        AnalyticsReviewAction.DeferCard(AnalyticsReviewMode.REVIEW), submission.analyticsGeneration, error
                    )
                }
                showStudyFailure(textProvider.reviewCouldNotBeSaved, error)
            }
            return
        }

        if (!isCurrentWorkspace(submission)) return
        val context = captureReviewSubmissionSessionContext()
        val sameSession = isCurrentReviewSubmissionContext(submission.context, context)
        reviewAfterRatingWork[submission.presentationId]?.let { work ->
            reviewAfterRatingWork = reviewAfterRatingWork + (submission.presentationId to work.copy(isReviewRecorded = true))
        }
        draftState.update { it.commitSubmission(submission, context) }
        ownedReviewSubmissions = if (sameSession) {
            markOwnedReviewSubmissionCommitPendingObservation(ownedReviewSubmissions, pending)
        } else ownedReviewSubmissions - pending

        when (action) {
            is ScheduledReviewAction.Later -> submission.analyticsGeneration?.let { generation ->
                analytics.trackReviewTiming(AnalyticsEvent.ReviewDeferred(AnalyticsReviewMode.REVIEW, action.delaySeconds), generation)
            }
            is ScheduledReviewAction.Grade -> {
                if (sameSession) recentReviewRatings = appendRecentReviewRatings(recentReviewRatings, action.rating)
                handleSuccessfulReviewRecorded(
                    reviewedAtMillis = submission.tappedAtMillis,
                    savedRating = action.rating,
                    canEvaluatePostReviewPrompts = sameSession && lastActionId == submission.presentationId
                )
            }
        }
    }

    private fun ownsScheduledTransition(submission: ScheduledReviewSubmission): Boolean =
        lastActionId == submission.presentationId && mode == AnalyticsReviewMode.REVIEW &&
            ownedReviewSubmissions[submission.pending]?.let {
                it.presentedCard?.cardId == draftState.value.presentedCard?.cardId
            } == true

    private suspend fun rejectScheduled(submission: ScheduledReviewSubmission, error: Exception) {
        if (!isCurrentWorkspace(submission)) return
        val pending = submission.pending
        val unavailable = submission.restored != null && error.studyCardUnavailable()
        val lookup = if (!unavailable && ownsScheduledTransition(submission)) {
            resolveFailedReviewSubmissionRollback(
                submittedContext = submission.context,
                currentContextBeforeLookup = captureReviewSubmissionSessionContext(),
                cardId = pending.cardId,
                loadRollbackCard = { filter, cardId ->
                    if (isCurrentWorkspace(submission) && ownsScheduledTransition(submission)) {
                        if (submission.restored != null) submission.prepared.card else reviewRepository.loadActiveReviewCard(filter, cardId)
                    } else null
                },
                captureCurrentContext = ::captureReviewSubmissionSessionContext
            )
        } else null
        if (!isCurrentWorkspace(submission)) return
        val context = captureReviewSubmissionSessionContext()
        val verified = lookup?.takeIf {
            ownsScheduledTransition(submission) && submission.context.sameReviewSelection(it.currentContext)
        }
        val restore = verified?.rollbackCard
        val state = draftState.value
        val failed = applyFailedReviewSubmission(
            state, verified?.currentContext ?: submission.context, context, restore, pending, state.errorMessage
        )
        if (restore == null) {
            draftState.value = if (unavailable) failed.copy(ratingRevision = failed.ratingRevision + 1) else failed
        } else {
            val ready = submission.prepared.takeIf { it.card == restore }
            val reveal = ready != null && submission.action is ScheduledReviewAction.Grade
            val restored = failed.copy(
                restored = submission.restored,
                optimisticPreparedCurrentCard = ready,
                revealedCardId = restore.cardId.takeIf { reveal }
            )
            val next = scheduledUi.preparedCurrentCard?.takeIf { it.card == state.presentedCard }
            if (next != null) scheduledReserve = scheduledReserve + (next.card.cardId to next)
            draftState.value = restored
            scheduledUi = scheduledUi.promoteReviewCard(
                current = ready,
                next = next,
                remaining = reviewSessionState.value.remainingForPresentation(restored)
            ).copy(isAnswerVisible = reveal)
            publishPresentation()
        }
        if (lastActionId == submission.presentationId) pendingReviewNextCardVisible = null
        ownedReviewSubmissions = ownedReviewSubmissions - pending
        reviewAfterRatingWork[submission.presentationId]?.let(::finishReviewAfterRatingWorkSpan)
        reviewAfterRatingWork = reviewAfterRatingWork - submission.presentationId
    }

    private fun reportActionFailure(action: AnalyticsReviewAction, generation: String?, error: Exception) {
        if (generation != null) {
            analytics.trackReviewTiming(AnalyticsEvent.ReviewActionFailed(action, actionFailureReason(error)), generation)
        }
    }

    private fun Exception.studyCardUnavailable(): Boolean =
        this is CardUnavailableException || this is StudyFilterUnavailableException

    private fun showStudyFailure(message: String, error: Exception) {
        val feedback = when (error) {
            is StudyUndoConflictException -> textProvider.reviewUndoConflict
            is StudyFilterUnavailableException -> textProvider.reviewFilterUnavailable
            is StudyReconciliationPendingException -> textProvider.studySyncPending
            is CardUnavailableException -> textProvider.reviewCardChanged
            else -> return showReviewError(message, error)
        }
        Log.w("ReviewViewModel", "event=study_action_unavailable", error)
        messageController.showMessage(feedback)
    }

    private fun showReviewError(message: String, error: Throwable) {
        technicalErrorController.showTechnicalError(
            error = makeAppTechnicalError(title = textProvider.technicalErrorTitle, message = message, throwable = error),
            throwable = error
        )
    }

    private fun startNextCardSpan(presentationId: String, reactionPlayed: Boolean) {
        pendingReviewNextCardVisible = PendingReviewNextCardVisible(
            span = performanceTracing.startSpan(name = AppPerformanceSpanName.REVIEW_NEXT_CARD_VISIBLE),
            ratedCardId = presentationId,
            reactionPlayed = reactionPlayed
        )
    }

    private fun reportPracticeShown(presentationId: String) {
        val current = preparedPractice?.window?.current ?: return
        if (mode != AnalyticsReviewMode.PRACTICE || presentationId == lastShownPracticeId) return
        if (!practiceStarted) {
            practiceStarted = true
            practiceAnalyticsGeneration = analytics.reviewTimingGeneration()
            analytics.track(AnalyticsEvent.PracticeStarted)
        }
        lastShownPracticeId = presentationId
        analytics.track(AnalyticsEvent.PracticeCardShown(current.shownEarly))
    }

    fun onReviewCardDrawn(shownCard: PreparedReviewCardPresentation) {
        val shown = presentation.value
        if (mode == AnalyticsReviewMode.REVIEW && shown.uiState.preparedCurrentCard == shownCard) {
            shown.presentationId?.let { onReviewCardDrawn(it) }
        }
    }

    fun onReviewCardDrawn(presentationId: String) {
        val shown = presentation.value
        val scope = activeScope ?: return
        val card = shown.uiState.preparedCurrentCard ?: return
        if (shown.presentationId != presentationId || shown.uiState.isLoading || reviewScreenStoppedAtMillis != null ||
            prewarming != null || isReviewSurfaceBusy || isFilterSheetVisible.value || !reviewRepository.isCurrentReviewScope(scope)
        ) return
        if (!shown.uiState.isAnswerVisible) reportPracticeShown(presentationId)
        val pending = pendingReviewNextCardVisible ?: return
        if (pending.ratedCardId == presentationId) return
        pendingReviewNextCardVisible = null
        finishReviewNextCardVisibleSpan(
            span = pending.span,
            hasImages = reviewRenderedContentHasImages(content = card.frontContent),
            reactionPlayed = pending.reactionPlayed
        )
    }

    fun onReviewEmptyStateDrawn() {
        if (presentation.value.uiState.emptyState != null) pendingReviewNextCardVisible = null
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
        val promptActionId = lastActionId
        val nowMillis = System.currentTimeMillis()
        reviewNotificationsStore.saveLastActiveAtMillis(timestampMillis = nowMillis)
        onReviewNotificationsChanged(ReviewNotificationsReconcileTrigger.REVIEW_RECORDED)
        onSuccessfulReviewRecorded(reviewedAtMillis)

        if (!canEvaluatePostReviewPrompts || lastActionId != promptActionId || !canPresentReviewPrompt()) {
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
        val promptActionId = lastActionId
        val ratingRevision = draftState.value.ratingRevision
        try {
            val config = reviewPromptConfigStore.loadActiveConfig()
            showFirstEligibleReviewPrompt(
                config = config,
                counters = reviewRepository.loadReviewPromptCounters(
                    config = config,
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
                        lastActionId == promptActionId &&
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
        return !undoInProgress && mode == AnalyticsReviewMode.REVIEW && prewarming == null &&
            isReviewPromptVisible().not() &&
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
        val inputs = request.previewInputs()
        val operationFilterGeneration = reviewFilterGeneration
        fun isCurrentRequest(): Boolean {
            val current = draftState.value
            return operationFilterGeneration == reviewFilterGeneration &&
                request.previewGeneration == current.previewGeneration && inputs == current.previewInputs()
        }

        previewPageLoadJob?.cancel()

        previewPageLoadJob = viewModelScope.launch {
            try {
                val page = withContext(Dispatchers.Default) {
                    val (pins, pendingReviewedCards) = inputs
                    reviewRepository.loadReviewTimelinePage(
                        selectedFilter = request.requestedFilter,
                        pendingReviewedCards = pendingReviewedCards,
                        offset = offset,
                        limit = reviewPreviewPageSize,
                        pins = pins
                    )
                }
                if (!isCurrentRequest()) return@launch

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
                if (!isCurrentRequest()) return@launch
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
                if (workspace == activeScope) {
                    workspaceInitialized.complete(Unit)
                    return@collect
                }

                activeScope = workspace
                undoInProgress = false
                undoTarget = null
                mode = AnalyticsReviewMode.REVIEW
                prewarming = null
                reviewAfterRatingWork = emptyMap()
                scheduleNextDueRefresh(null)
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
                resetScopePresentation()
                observeStudyHistory(workspace)
                rebuildReviewSession(reason = ReviewDataRebuildReason.WORKSPACE_CHANGED)
                workspaceInitialized.complete(Unit)
            }
        }
    }

    private fun observeResolvedFilterChanges() {
        viewModelScope.launch {
            reviewSessionState.collect { observed ->
                val workspaceId = activeWorkspaceId ?: return@collect
                val sessionSnapshot = observed.sessionSnapshot
                if (observed.result.workspaceId != workspaceId || sessionSnapshot.isLoading) {
                    return@collect
                }

                val requestedFilter = draftState.value.requestedFilter
                if (observed.requestedFilter != requestedFilter) {
                    return@collect
                }
                val resolvedFilterToApply = reviewFilterResolutionToApply(
                    requestedFilter = requestedFilter,
                    resolvedFilter = sessionSnapshot.selectedFilter,
                    availableTagNames = sessionSnapshot.reviewTagNames
                ) ?: return@collect

                if (requestedFilter is ReviewFilter.Tags && resolvedFilterToApply == ReviewFilter.AllCards) {
                    // The last missing tag disappeared. Both names now denote the same selection.
                    draftState.update { it.copy(requestedFilter = resolvedFilterToApply) }
                } else {
                    reviewFilterGeneration += 1L
                    lastObservedReviewSessionSignature = null
                    ownedReviewSubmissions = emptyMap()
                    draftState.update { applyResolvedReviewFilter(it, resolvedFilterToApply) }
                    resetScopePresentation()
                }
                rebuildReviewSession(reason = ReviewDataRebuildReason.FILTER_CHANGED)
                reviewPreferencesStore.saveSelectedReviewFilter(
                    workspaceId = workspaceId,
                    reviewFilter = resolvedFilterToApply
                )
            }
        }
    }

    private fun reconcilePresentedCards(observedState: ObservedReviewSessionState) {
        val sessionSnapshot = observedState.sessionSnapshot
        if (sessionSnapshot.isLoading || observedState.result.workspaceId != activeWorkspaceId) {
            return
        }
        settleReviewAfterRatingWorkOnSessionEmission()
        scheduleNextDueRefresh(nextDueAtMillis = observedState.result.nextRefreshAtMillis)
        val queryInputs = observedState.result.queryInputs ?: return
        if (observedState.requestedFilter != draftState.value.requestedFilter) {
            return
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
            return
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

        val invalidated = currentState.restored != null && queryInputs.restored == null
        draftState.update {
            val reconciled = it.reconcileReviewPins(sessionSnapshot)
            if (invalidated) reconciled.copy(
                restored = null, revealedCardId = null, ratingRevision = it.ratingRevision + 1
            ) else reconciled
        }
        if (invalidated) {
            Log.w("ReviewViewModel", "event=study_pin_invalidated undoId=${currentState.restored.undoOperationId} " +
                "cardId=${currentState.restored.card.cardId}")
            messageController.showMessage(textProvider.reviewCardChanged)
        }
    }

    private fun handleAutoSyncRequested(request: AutoSyncRequest) {
        if (!request.allowsVisibleChangeMessage || mode != AnalyticsReviewMode.REVIEW ||
            visibleAppScreenState.value != VisibleAppScreen.REVIEW
        ) return

        pendingAutoSyncRequestId = request.requestId
        visibleAutoSyncChangeSignatureAtStart = VisibleAutoSyncChangeSignature(
            lastActionId, presentation.value.uiState.preparedCurrentCard?.card
        )
    }

    private fun handleAutoSyncCompleted(completion: AutoSyncCompletion) {
        if (completion.request.requestId != pendingAutoSyncRequestId) return
        pendingAutoSyncRequestId = null
        val before = visibleAutoSyncChangeSignatureAtStart ?: return
        visibleAutoSyncChangeSignatureAtStart = null
        if (completion.outcome !is AutoSyncOutcome.Succeeded || completion.studyRejected ||
            !completion.request.allowsVisibleChangeMessage ||
            mode != AnalyticsReviewMode.REVIEW || visibleAppScreenState.value != VisibleAppScreen.REVIEW
        ) return

        val observed = reviewSessionState.value
        if (observed.result.queryInputs?.matchesPresentation(draftState.value) != true) return
        val after = VisibleAutoSyncChangeSignature(lastActionId, observed.sessionSnapshot.presentedCard)
        if (shouldShowReviewUpdatedOnAnotherDeviceMessage(before, after, lastVisibleAutoSyncChangeSignature)) {
            lastVisibleAutoSyncChangeSignature = after
            messageController.showMessage(message = textProvider.reviewUpdatedOnAnotherDeviceMessage)
        }
    }
}

private fun actionFailureReason(error: Exception): AnalyticsReviewActionFailureReason = when (error) {
    is SQLiteFullException -> AnalyticsReviewActionFailureReason.STORAGE_FULL
    is CardUnavailableException, is StudyFilterUnavailableException -> AnalyticsReviewActionFailureReason.UNAVAILABLE
    is IllegalStateException -> AnalyticsReviewActionFailureReason.CONFLICT
    else -> AnalyticsReviewActionFailureReason.STORAGE_ERROR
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
