package com.flashcardsopensourceapp.feature.review

import androidx.compose.material3.AlertDialog
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.plus
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import coil3.SingletonImageLoader
import com.flashcardsopensourceapp.core.observability.AndroidReviewReactionStage
import com.flashcardsopensourceapp.core.observability.AppObservability
import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsNavigationEntryPoint
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewMenuAction
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewMode
import com.flashcardsopensourceapp.core.ui.bidiWrap
import com.flashcardsopensourceapp.core.ui.currentResourceLocale
import com.flashcardsopensourceapp.data.local.model.cards.normalizeTagKey
import com.flashcardsopensourceapp.data.local.model.media.MediaAssetDownloadUrl
import com.flashcardsopensourceapp.data.local.model.media.OfflineMediaRepository
import com.flashcardsopensourceapp.data.local.model.media.ReviewMediaAssetFile
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.model.review.makeReviewTagFilter
import com.flashcardsopensourceapp.data.local.review.RecentTagBadgeSnapshot
import com.flashcardsopensourceapp.data.local.review.RecentTagBadgeStore
import com.flashcardsopensourceapp.feature.review.reaction.ReviewReactionLottieConfigurationStore
import com.flashcardsopensourceapp.feature.review.reaction.ReviewReactionOverlay
import com.flashcardsopensourceapp.feature.review.reaction.ReviewReactionEvent
import com.flashcardsopensourceapp.feature.review.reaction.ReviewReactionSlot
import com.flashcardsopensourceapp.feature.review.reaction.finishReviewReactionSlot
import com.flashcardsopensourceapp.feature.review.reaction.makeRandomReadyReviewReactionEvent
import com.flashcardsopensourceapp.feature.review.reaction.playPreparedReviewReactionSlot
import com.flashcardsopensourceapp.feature.review.reaction.playRequestedReviewReactionSlot
import com.flashcardsopensourceapp.feature.review.reaction.prepareReviewReactionSlot
import com.flashcardsopensourceapp.feature.review.reaction.reviewReactionMotionModeFromAnimatorSettings
import com.flashcardsopensourceapp.feature.review.reaction.reviewReactionRatingToPrepare
import com.flashcardsopensourceapp.feature.review.reaction.stopReviewReactionSlots
import com.flashcardsopensourceapp.feature.review.onboarding.ReviewOnboardingGuide
import com.flashcardsopensourceapp.feature.review.onboarding.ReviewOnboardingOverlay
import com.flashcardsopensourceapp.feature.review.reaction.ReviewReactionMotionMode
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first

val LocalReviewRecentTagBadges = staticCompositionLocalOf<RecentTagBadgeStore?> { null }
val LocalReviewStylePreviewAction = staticCompositionLocalOf<@Composable () -> Unit> { {} }

@Composable
fun rememberReviewOptionsMode(workspaceId: String?): MutableState<AnalyticsReviewMode?> =
    rememberSaveable(workspaceId) { mutableStateOf<AnalyticsReviewMode?>(null) }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ReviewRoute(
    screen: ReviewScreenState,
    analytics: Analytics,
    widgetRequestId: Long?,
    onWidgetRequest: suspend (Long) -> Unit,
    widgetRevealRequestId: Long?,
    isCurrentWidgetRevealRequest: (Long) -> Boolean,
    onWidgetAnswerPositioned: (Long) -> Unit,
    workspaceId: String?,
    reviewReactionLottieConfigurationStore: ReviewReactionLottieConfigurationStore,
    reviewReactionAnimationsEnabled: Boolean,
    firstReviewOnboardingCompleted: Boolean?,
    firstCardAdditionOnboardingCompleted: Boolean?,
    isOnboardingSurfaceAvailable: Boolean,
    observability: AppObservability,
    onSelectFilter: (String, ReviewFilter, ReviewFilter) -> Unit,
    optionsModeState: MutableState<AnalyticsReviewMode?>,
    onPrewarmMode: (AnalyticsReviewMode) -> Unit,
    onCommitMode: (AnalyticsReviewMode) -> Unit,
    onOpenPreview: (AnalyticsReviewMode) -> Unit,
    onOpenLaterSettings: () -> Unit,
    onOpenPracticeSettings: () -> Unit,
    onOpenCurrentCard: (String) -> Unit,
    onOpenCurrentCardWithAi: (
        cardId: String,
        frontText: String,
        backText: String,
        tags: List<String>
    ) -> Unit,
    onOpenDeckManagement: () -> Unit,
    onOpenTagManagement: () -> Unit,
    onCreateCard: () -> Unit,
    onCreateCardWithAi: () -> Unit,
    onBrowsePublicDecks: () -> Unit,
    offlineMedia: OfflineMediaRepository,
    onLoadCachedManagedMediaFile: suspend (String) -> ReviewMediaAssetFile,
    onLoadManagedMediaFile: suspend (String) -> ReviewMediaAssetFile,
    onLoadManagedMediaDownloadUrl: suspend (String) -> MediaAssetDownloadUrl,
    onConsumeRelocationTarget: (String?, Boolean) -> ReviewRelocationTarget?,
    onPresentationDrawn: (String?) -> Unit,
    onRevealAnswer: (String) -> Boolean,
    onHideAnswer: (String) -> Boolean,
    onUndo: (() -> Unit)?,
    onLater: (String) -> Boolean,
    onRateCard: (String, ReviewRating, () -> Boolean) -> Boolean,
    onDismissHardAnswerReminder: () -> Unit,
    onDismissErrorMessage: () -> Unit,
    notificationPermissionPromptContinueAction: NotificationPermissionPromptContinueAction,
    onDismissNotificationPermissionPrompt: () -> Unit,
    onContinueNotificationPermissionPrompt: () -> Unit,
    onOpenLeaderboard: (AnalyticsNavigationEntryPoint) -> Unit,
    onOpenProgress: () -> Unit,
    onScreenVisible: () -> Unit,
    onReviewSurfaceBusyChanged: (Boolean) -> Unit,
    onFilterSheetVisibilityChanged: (Boolean) -> Unit
) {
    val uiState = screen.uiState
    val presentationId = screen.presentationId
    var optionsMode by optionsModeState
    val optionsFocusRequester = remember { FocusRequester() }
    val selection = optionsMode?.takeIf { widgetRequestId == null }
    LaunchedEffect(selection, widgetRequestId) {
        if (widgetRequestId != null) {
            optionsMode = null
            onWidgetRequest(widgetRequestId)
        } else if (selection != null && optionsMode == selection) {
            onPrewarmMode(selection)
        }
    }

    var filterSheetTransaction by rememberSaveable(
        stateSaver = reviewFilterSheetTransactionSaver
    ) {
        mutableStateOf(
            value = closedReviewFilterSheetTransaction(
                workspaceId = workspaceId,
                selection = uiState.requestedFilter
            )
        )
    }
    val widgetAnswerRequestId = uiState.widgetPresentation?.takeIf { presentation ->
        presentation.requestId == widgetRevealRequestId && presentation.needsAnswerPosition &&
            presentation.cardId != null && presentation.cardId == uiState.preparedCurrentCard?.card?.cardId
    }?.requestId
    val isLoading = uiState.isLoading || widgetAnswerRequestId != null
    val isFilterSheetVisible = filterSheetTransaction.isVisible && widgetRevealRequestId == null
    var appliedFilterTitle by remember {
        mutableStateOf<AppliedReviewFilterTitle?>(value = null)
    }
    var speechErrorMessage by remember { mutableStateOf(value = "") }
    var tagFilterRequest by remember {
        mutableStateOf<ReviewTagFilterRequest?>(value = null)
    }
    LaunchedEffect(widgetRevealRequestId) {
        if (widgetRevealRequestId != null) {
            tagFilterRequest = null
            if (filterSheetTransaction.isVisible) {
                filterSheetTransaction = closedReviewFilterSheetTransaction(
                    workspaceId = workspaceId,
                    selection = uiState.requestedFilter
                )
            }
        }
    }
    var reviewReactionSlots by remember {
        mutableStateOf<List<ReviewReactionSlot>>(value = emptyList())
    }
    var reviewReactionRatedPresentationId by remember { mutableStateOf<String?>(value = null) }
    // A rating whose prepared slot was consumed plays a fresh variant built after the next card shows.
    var reviewReactionRequestedEvent by remember { mutableStateOf<ReviewReactionEvent?>(value = null) }
    var isReviewReactionSpentSlotRebuildAllowed by remember { mutableStateOf(value = true) }
    var isReviewPointerDown by remember { mutableStateOf(value = false) }
    val snackbarHostState = remember { SnackbarHostState() }
    val configuration = LocalConfiguration.current
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val lifecycleState by lifecycleOwner.lifecycle.currentStateFlow.collectAsState()
    val view = LocalView.current
    var hasWindowFocus by remember(view) { mutableStateOf(view.hasWindowFocus()) }
    DisposableEffect(view) {
        val observer = android.view.ViewTreeObserver.OnWindowFocusChangeListener { focused -> hasWindowFocus = focused }
        view.viewTreeObserver.addOnWindowFocusChangeListener(observer)
        onDispose { view.viewTreeObserver.removeOnWindowFocusChangeListener(observer) }
    }
    val reviewReactionMotionMode = reviewReactionMotionModeFromAnimatorSettings()
    var guideRoot by remember { mutableStateOf<LayoutCoordinates?>(null) }
    var guideTarget by remember(workspaceId, presentationId, uiState.isAnswerVisible) {
        mutableStateOf<LayoutCoordinates?>(null)
    }
    var guideBounds by remember(workspaceId, presentationId, uiState.isAnswerVisible) {
        mutableStateOf<Rect?>(null)
    }
    var cardAdditionGuideTarget by remember(workspaceId, uiState.selectedFilter, uiState.emptyState != null) {
        mutableStateOf<LayoutCoordinates?>(null)
    }
    var cardAdditionGuideBounds by remember(workspaceId, uiState.selectedFilter, uiState.emptyState != null) {
        mutableStateOf<Rect?>(null)
    }
    var guideViewport by remember { mutableStateOf(Size.Zero) }

    fun updateCardAdditionGuideBounds() {
        val root = guideRoot
        val target = cardAdditionGuideTarget
        cardAdditionGuideBounds = if (root != null && target != null && root.isAttached && target.isAttached) {
            val clipped = root.localBoundingBoxOf(target, clipBounds = true)
            val bounds = root.localBoundingBoxOf(target, clipBounds = false)
            bounds.takeIf { it == clipped && it.width > 0f && it.height > 0f }
        } else {
            null
        }
    }

    fun updateGuideBounds() {
        val root = guideRoot
        val target = guideTarget
        guideBounds = if (root != null && target != null && root.isAttached && target.isAttached) {
            val bounds = root.localBoundingBoxOf(target, clipBounds = false)
            val viewport = Rect(0f, 0f, root.size.width.toFloat(), root.size.height.toFloat())
            bounds.takeIf { it.width > 0f && it.height > 0f && viewport.contains(it.topLeft) && viewport.contains(it.bottomRight) }
        } else {
            null
        }
    }
    val reviewSpeechFallbackLanguageTag = configuration.locales[0].toLanguageTag()
    val currentScreenVisibleAction = rememberUpdatedState(newValue = onScreenVisible)
    val reviewSpeechUnavailableMessage = stringResource(R.string.review_speech_unavailable)
    val reviewSpeechController = remember(context, observability, analytics) {
        ReviewSpeechController(
            analytics = analytics,
            context = context,
            unavailableMessage = reviewSpeechUnavailableMessage,
            observability = observability
        )
    }
    val currentId = uiState.preparedCurrentCard?.card?.cardId
    val nextId = uiState.preparedNextCard?.card?.cardId
    LifecycleResumeEffect(offlineMedia, workspaceId, currentId, nextId, uiState.sessionWorkspaceId) {
        if (workspaceId != null && uiState.sessionWorkspaceId == workspaceId) {
            offlineMedia.prioritizeReview(workspaceId, currentId, nextId)
        }
        onPauseOrDispose {
            if (workspaceId != null) offlineMedia.prioritizeReview(workspaceId, null, null)
        }
    }
    val currentLoadManagedMediaFile = rememberUpdatedState(newValue = onLoadManagedMediaFile)
    val reviewAudioPlaybackScope = rememberCoroutineScope()
    val reviewAudioPlayback = remember(context, lifecycleOwner, reviewSpeechController, offlineMedia) {
        ReviewAudioPlayback(
            context = context,
            lifecycle = lifecycleOwner.lifecycle,
            scope = reviewAudioPlaybackScope,
            offlineMedia = offlineMedia,
            loadManagedMediaFile = { mediaAssetId -> currentLoadManagedMediaFile.value(mediaAssetId) },
            onPlaybackRequested = reviewSpeechController::stop
        )
    }
    LifecycleResumeEffect(
        reviewAudioPlayback,
        workspaceId,
        presentationId,
        uiState.isAnswerVisible || widgetAnswerRequestId != null,
        lifecycleOwner = lifecycleOwner
    ) {
        onPauseOrDispose { reviewAudioPlayback.stop() }
    }
    // Outlives each image-set effect below, so a rating cancels only the jobs the preparer drops.
    val reviewImagePreparationScope = rememberCoroutineScope()
    val currentLoadCachedFile = rememberUpdatedState(onLoadCachedManagedMediaFile)
    val reviewImagePreparer = remember(context, offlineMedia, reviewImagePreparationScope) {
        ReviewImagePreparer(
            context = context,
            imageLoader = SingletonImageLoader.get(context),
            offlineMedia = offlineMedia,
            preparationScope = reviewImagePreparationScope,
            loadCachedFile = { mediaAssetId -> currentLoadCachedFile.value(mediaAssetId) }
        )
    }
    LaunchedEffect(reviewImagePreparer, screen.imagesToPrepare, lifecycleState) {
        reviewImagePreparer.prepareOnly(
            mediaAssets = if (lifecycleState.isAtLeast(Lifecycle.State.STARTED)) screen.imagesToPrepare else emptyList()
        )
    }
    val isReviewSurfaceBusy = widgetRequestId != null || selection != null || isFilterSheetVisible ||
        tagFilterRequest != null || uiState.isHardAnswerReminderVisible || uiState.isNotificationPermissionPromptVisible
    val canDraw = !isLoading && !isReviewSurfaceBusy && lifecycleState == Lifecycle.State.RESUMED && hasWindowFocus
    LaunchedEffect(canDraw, presentationId, uiState.emptyState != null) {
        if (canDraw && (presentationId != null || uiState.emptyState != null)) {
            withFrameNanos { }
            onPresentationDrawn(presentationId)
        }
    }
    SideEffect { onReviewSurfaceBusyChanged(isReviewSurfaceBusy) }
    DisposableEffect(Unit) {
        onDispose { onReviewSurfaceBusyChanged(true) }
    }
    // Filter options and deck due counts load only while the sheet is open.
    DisposableEffect(isFilterSheetVisible) {
        onFilterSheetVisibilityChanged(isFilterSheetVisible)
        onDispose { onFilterSheetVisibilityChanged(false) }
    }

    fun dismissReviewReactions(): Unit {
        reviewReactionSlots = stopReviewReactionSlots(slots = reviewReactionSlots)
        reviewReactionRequestedEvent = null
        // A touch-down may become a rating click, so the slot it stopped waits for the next card.
        isReviewReactionSpentSlotRebuildAllowed = false
    }

    fun playReviewReaction(rating: ReviewRating): Boolean {
        if (reviewReactionAnimationsEnabled.not()) {
            return false
        }

        reviewReactionRatedPresentationId = presentationId
        val playingSlots: List<ReviewReactionSlot>? = playPreparedReviewReactionSlot(
            slots = reviewReactionSlots,
            rating = rating
        )
        if (playingSlots != null) {
            reviewReactionSlots = playingSlots
            reviewReactionRequestedEvent = null
        } else {
            // Picking a variant only reads readiness; the build waits for the frame after the next card.
            reviewReactionRequestedEvent = makeRandomReadyReviewReactionEvent(
                rating = rating,
                configurationStore = reviewReactionLottieConfigurationStore
            ) ?: run {
                reviewReactionLottieConfigurationStore.record(stage = AndroidReviewReactionStage.UNAVAILABLE_SKIPPED, variant = null)
                return false
            }
            reviewReactionSlots = stopReviewReactionSlots(slots = reviewReactionSlots)
        }
        return true
    }
    // The loaded session names the previous filter until Room emits the next one, so the title names the choice.
    fun applyReviewFilterSelection(
        openingWorkspaceId: String,
        openingSelection: ReviewFilter,
        selection: ReviewFilter
    ): Unit {
        val deckTitle: String? = when (selection) {
            is ReviewFilter.Deck -> uiState.availableDeckFilters.firstOrNull { deck ->
                deck.deckId == selection.deckId
            }?.title
            else -> ""
        }
        appliedFilterTitle = deckTitle?.let { title ->
            AppliedReviewFilterTitle(
                uiStateAtSelection = uiState,
                filter = selection,
                title = reviewTextProvider(context = context).filterTitle(
                    selectedFilter = selection,
                    deckTitle = title
                )
            )
        }
        onSelectFilter(openingWorkspaceId, openingSelection, selection)
    }

    fun finalizeFilterSheetSelection(): Unit {
        val transaction: ReviewFilterSheetTransaction = filterSheetTransaction
        if (!isFilterSheetVisible) {
            return
        }

        filterSheetTransaction = closedReviewFilterSheetTransaction(
            workspaceId = workspaceId,
            selection = uiState.requestedFilter
        )
        val openingWorkspaceId: String = transaction.workspaceId ?: return
        if (transaction.draftSelection != transaction.openingSelection) {
            applyReviewFilterSelection(
                openingWorkspaceId = openingWorkspaceId,
                openingSelection = transaction.openingSelection,
                selection = transaction.draftSelection
            )
        }
    }

    // Applies while the sheet is still hiding, so the filter title updates at once.
    fun applyFilterSheetSelection(selection: ReviewFilter): Unit {
        val transaction: ReviewFilterSheetTransaction = filterSheetTransaction
        val openingWorkspaceId: String = transaction.workspaceId ?: return
        filterSheetTransaction = transaction.copy(
            openingSelection = selection,
            draftSelection = selection
        )
        if (selection != transaction.openingSelection) {
            applyReviewFilterSelection(
                openingWorkspaceId = openingWorkspaceId,
                openingSelection = transaction.openingSelection,
                selection = selection
            )
        }
    }
    LaunchedEffect(uiState.errorMessage) {
        if (uiState.errorMessage.isEmpty()) {
            return@LaunchedEffect
        }

        snackbarHostState.showSnackbar(message = uiState.errorMessage)
        onDismissErrorMessage()
    }

    // The rated card's replacement must be on screen before its reaction starts or is built.
    val isReviewReactionPlaybackStartAllowed: Boolean =
        presentationId != reviewReactionRatedPresentationId
    val currentIsReviewReactionPlaybackStartAllowed by rememberUpdatedState(
        newValue = isReviewReactionPlaybackStartAllowed
    )

    // A new card on screen lets spent slots rebuild; the builder below starts a frame later.
    LaunchedEffect(presentationId) {
        isReviewReactionSpentSlotRebuildAllowed = true
    }

    LaunchedEffect(reviewReactionRequestedEvent) {
        val event: ReviewReactionEvent = reviewReactionRequestedEvent ?: return@LaunchedEffect
        snapshotFlow { currentIsReviewReactionPlaybackStartAllowed }.first { isAllowed -> isAllowed }
        withFrameNanos { }
        reviewReactionSlots = playRequestedReviewReactionSlot(slots = reviewReactionSlots, event = event)
        reviewReactionRequestedEvent = null
    }

    LaunchedEffect(reviewReactionAnimationsEnabled, reviewReactionLottieConfigurationStore) {
        if (reviewReactionAnimationsEnabled.not()) {
            reviewReactionSlots = stopReviewReactionSlots(slots = reviewReactionSlots)
            reviewReactionRequestedEvent = null
            // Release one frame later, so the frame that hides a reaction never disposes it.
            withFrameNanos { }
            reviewReactionSlots = emptyList()
            return@LaunchedEffect
        }

        fun ratingToPrepare(): ReviewRating? {
            if (
                isReviewPointerDown
                || reviewReactionRequestedEvent != null
                || currentIsReviewReactionPlaybackStartAllowed.not()
            ) {
                return null
            }
            return reviewReactionRatingToPrepare(
                slots = reviewReactionSlots,
                isSpentSlotRebuildAllowed = isReviewReactionSpentSlotRebuildAllowed,
                configurationStore = reviewReactionLottieConfigurationStore
            )
        }

        // Each build changes the next rating to prepare, so this builds at most one slot per frame.
        snapshotFlow { ratingToPrepare() }.collectLatest { rating ->
            if (rating == null) {
                return@collectLatest
            }

            // Builds wait for a later frame than the state that allowed them, and re-read state so
            // a touch or rating in this frame defers them.
            withFrameNanos { }
            val currentRating: ReviewRating = ratingToPrepare() ?: return@collectLatest
            reviewReactionSlots = prepareReviewReactionSlot(
                slots = reviewReactionSlots,
                rating = currentRating,
                configurationStore = reviewReactionLottieConfigurationStore
            )
        }
    }

    LaunchedEffect(workspaceId, uiState.requestedFilter, uiState.isLoading) {
        val transaction: ReviewFilterSheetTransaction = filterSheetTransaction
        if (
            transaction.isVisible
            && uiState.isLoading.not()
            && (
                transaction.workspaceId != workspaceId
                    || transaction.openingSelection != uiState.requestedFilter
                )
        ) {
            filterSheetTransaction = closedReviewFilterSheetTransaction(
                workspaceId = workspaceId,
                selection = uiState.requestedFilter
            )
        }
    }

    // A reload would make "Change filter" a no-op, so the dialog closes instead of lingering.
    LaunchedEffect(workspaceId, uiState.requestedFilter, uiState.isLoading) {
        val request: ReviewTagFilterRequest = tagFilterRequest ?: return@LaunchedEffect
        if (
            uiState.isLoading
            || request.workspaceId != workspaceId
            || request.openingFilter != uiState.requestedFilter
        ) {
            tagFilterRequest = null
        }
    }

    LaunchedEffect(speechErrorMessage) {
        if (speechErrorMessage.isEmpty()) {
            return@LaunchedEffect
        }

        snackbarHostState.showSnackbar(message = speechErrorMessage)
        speechErrorMessage = ""
    }

    LaunchedEffect(presentationId) {
        reviewSpeechController.stop()
    }

    LaunchedEffect(uiState.isAnswerVisible) {
        if (uiState.isAnswerVisible.not() && reviewSpeechController.activeSide == ReviewSpeechSide.BACK) {
            reviewSpeechController.stop()
        }
    }

    DisposableEffect(reviewSpeechController) {
        // Binding the engine on open keeps the first tap from waiting for it.
        reviewSpeechController.warmUp(fallbackLanguageTag = reviewSpeechFallbackLanguageTag)
        onDispose {
            reviewSpeechController.release()
        }
    }

    DisposableEffect(lifecycleOwner) {
        if (shouldTriggerInitialReviewProgressLoad(lifecycleState = lifecycleOwner.lifecycle.currentState)) {
            currentScreenVisibleAction.value()
        }

        val observer = LifecycleEventObserver { _, event ->
            if (event == androidx.lifecycle.Lifecycle.Event.ON_RESUME) {
                currentScreenVisibleAction.value()
            }
        }

        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
        }
    }

    // The sheet's tag rows apply on close, so the title names that draft at once, as a deck choice does.
    val filterSheetDraft: ReviewFilter = filterSheetTransaction.draftSelection
    val pendingFilterTitle: String? = if (
        isFilterSheetVisible
        && filterSheetTransaction.workspaceId == workspaceId
        && filterSheetDraft != filterSheetTransaction.openingSelection
    ) {
        // A deck choice applies at once, so a draft that differs from the opening selection is never a deck.
        reviewTextProvider(context = context).filterTitle(
            selectedFilter = filterSheetDraft,
            deckTitle = uiState.selectedFilterTitle
        )
    } else {
        appliedFilterTitle?.takeIf { applied ->
            isAppliedReviewFilterTitleCurrent(applied = applied, uiState = uiState)
        }?.title
    }
    LaunchedEffect(uiState, appliedFilterTitle) {
        val applied: AppliedReviewFilterTitle = appliedFilterTitle ?: return@LaunchedEffect
        if (isAppliedReviewFilterTitleCurrent(applied = applied, uiState = uiState).not()) {
            appliedFilterTitle = null
        }
    }
    val isEmptyFilterPending = uiState.preparedCurrentCard == null &&
        (uiState.isRequestedFilterSessionPending ||
            appliedFilterTitle?.let { isAppliedReviewFilterTitleCurrent(applied = it, uiState = uiState) } == true)
    val showsCardAdditionGuide = screen.mode == AnalyticsReviewMode.REVIEW && firstCardAdditionOnboardingCompleted == false &&
        uiState.preparedCurrentCard == null && uiState.emptyState != null && !isEmptyFilterPending &&
        workspaceId != null && uiState.sessionWorkspaceId == workspaceId
    val cardAdditionGuideClearance = if (showsCardAdditionGuide && uiState.emptyState.allCardsDueCount == 0) 56.dp else 0.dp

    val showLeaderboardInBar = configuration.screenWidthDp >= 600
    Scaffold(
        topBar = {
            ReviewTopBar(
                stylePreviewAction = LocalReviewStylePreviewAction.current,
                isLoading = isLoading,
                remainingCount = if (
                    workspaceId != null && uiState.sessionWorkspaceId == workspaceId &&
                    !uiState.isRequestedFilterSessionPending && pendingFilterTitle == null
                ) {
                    uiState.remainingCount
                } else {
                    0
                },
                mode = screen.mode,
                showLeaderboard = showLeaderboardInBar,
                optionsFocusRequester = optionsFocusRequester,
                reviewLeaderboardBadge = uiState.reviewLeaderboardBadge,
                reviewProgressBadge = uiState.reviewProgressBadge,
                selectedFilterTitle = pendingFilterTitle ?: uiState.selectedFilterTitle,
                onOpenFilter = {
                    if (workspaceId != null && !isLoading) {
                        filterSheetTransaction = openReviewFilterSheetTransaction(
                            workspaceId = workspaceId,
                            selection = uiState.requestedFilter
                        )
                    }
                },
                onOpenOptions = {
                    if (optionsMode == null && !isReviewSurfaceBusy) {
                        dismissReviewReactions()
                        optionsMode = screen.mode
                        analytics.track(AnalyticsEvent.ReviewMenuOpened(screen.mode))
                    }
                },
                onOpenLeaderboard = { onOpenLeaderboard(AnalyticsNavigationEntryPoint.LEADERBOARD_BADGE) },
                onOpenProgress = onOpenProgress
            )
        },
        snackbarHost = {
            SnackbarHost(hostState = snackbarHostState)
        }
    ) { innerPadding ->
        BoxWithConstraints(
            modifier = Modifier
                .fillMaxSize()
                .onGloballyPositioned { coordinates ->
                    guideRoot = coordinates
                    guideViewport = Size(coordinates.size.width.toFloat(), coordinates.size.height.toFloat())
                    updateGuideBounds()
                    updateCardAdditionGuideBounds()
                }
                .pointerInput(Unit) {
                    awaitEachGesture {
                        awaitFirstDown(
                            requireUnconsumed = false,
                            pass = PointerEventPass.Initial
                        )
                        isReviewPointerDown = true
                        dismissReviewReactions()
                        try {
                            do {
                                val event = awaitPointerEvent(pass = PointerEventPass.Initial)
                            } while (event.changes.any { change -> change.pressed })
                        } finally {
                            isReviewPointerDown = false
                        }
                    }
                }
        ) {
            val hasAnswer = uiState.isAnswerVisible || widgetAnswerRequestId != null
            val hasSecondaryActions = hasAnswer || screen.isLaterEnabled || onUndo != null
            val showReviewGuide = firstReviewOnboardingCompleted == false && screen.mode == AnalyticsReviewMode.REVIEW
            val actionSpacing = if (showReviewGuide && hasSecondaryActions) 56.dp else reviewActionSpacing
            val contentHeight = maxHeight - innerPadding.calculateTopPadding() - innerPadding.calculateBottomPadding()
            val primaryHeight = if (hasAnswer) reviewRatingGridMinHeight else reviewShowAnswerButtonMinHeight
            val secondaryHeight = if (hasSecondaryActions) reviewStudyButtonMinHeight + actionSpacing else 0.dp
            val fontScale = configuration.fontScale.coerceAtLeast(1f)
            val scrollActions = uiState.preparedCurrentCard != null &&
                (contentHeight < (primaryHeight + secondaryHeight + 200.dp) * fontScale || maxWidth < 200.dp * fontScale)
            val actions: @Composable (Modifier) -> Unit = { modifier ->
                if (!uiState.isLoading && uiState.preparedCurrentCard != null && presentationId != null) {
                    key(presentationId) {
                        ReviewBottomActionOverlay(
                            // The widget must position the answer in the same viewport as the revealed card.
                            modifier = if (widgetAnswerRequestId == null) modifier else modifier
                                .drawWithContent { }
                                .clearAndSetSemantics { hideFromAccessibility() },
                            currentCard = uiState.preparedCurrentCard,
                            isAnswerVisible = hasAnswer,
                            actionSpacing = actionSpacing,
                            onUndo = onUndo,
                            onLater = if (screen.isLaterEnabled) {
                                { val _ = onLater(presentationId) }
                            } else null,
                            onHideAnswer = { val _ = onHideAnswer(presentationId) },
                            contentPadding = if (scrollActions) {
                                PaddingValues(bottom = reviewBottomOverlayBottomPadding)
                            } else {
                                PaddingValues(
                                    start = 16.dp,
                                    top = 24.dp,
                                    end = 16.dp,
                                    bottom = reviewBottomOverlayBottomPadding
                                )
                            },
                            onRevealAnswer = { val _ = onRevealAnswer(presentationId) },
                            onGuideTargetPositioned = { coordinates ->
                                guideTarget = coordinates
                                updateGuideBounds()
                            },
                            onRate = { rating ->
                                val _ = onRateCard(presentationId, rating) { playReviewReaction(rating) }
                            }
                        )
                    }
                }
            }
            Scaffold(
                modifier = Modifier.fillMaxSize().padding(
                    top = innerPadding.calculateTopPadding(),
                    bottom = innerPadding.calculateBottomPadding()
                ),
                contentWindowInsets = WindowInsets(0, 0, 0, 0),
                bottomBar = {
                    if (!scrollActions) actions(Modifier)
                    if (onUndo != null && !isLoading && !isEmptyFilterPending &&
                        uiState.preparedCurrentCard == null && uiState.emptyState != null
                    ) {
                        ReviewFrontActions(
                            onUndo = onUndo,
                            onLater = null,
                            modifier = Modifier.padding(horizontal = 16.dp, vertical = reviewBottomOverlayBottomPadding)
                        )
                    }
                }
            ) { actionPadding ->
                ReviewContent(
                    uiState = if (isEmptyFilterPending) uiState.copy(isLoading = true, emptyState = null) else uiState,
                    mode = screen.mode,
                    presentationId = presentationId,
                    widgetAnswerRequestId = widgetAnswerRequestId,
                    isCurrentWidgetRevealRequest = isCurrentWidgetRevealRequest,
                    onWidgetAnswerPositioned = onWidgetAnswerPositioned,
                    activeSpeechSide = reviewSpeechController.activeSide,
                    onOpenCurrentCard = onOpenCurrentCard,
                    onOpenCurrentCardWithAi = onOpenCurrentCardWithAi,
                    onCreateCard = onCreateCard,
                    onCreateCardWithAi = onCreateCardWithAi,
                    cardAdditionGuideClearance = cardAdditionGuideClearance,
                    onAiButtonPositioned = { coordinates ->
                        cardAdditionGuideTarget = coordinates
                        updateCardAdditionGuideBounds()
                    },
                    onBrowsePublicDecks = onBrowsePublicDecks,
                    onSwitchToAllCards = {
                        uiState.sessionWorkspaceId?.let { openingWorkspaceId ->
                            applyReviewFilterSelection(
                                openingWorkspaceId = openingWorkspaceId,
                                openingSelection = uiState.requestedFilter,
                                selection = ReviewFilter.AllCards
                            )
                        }
                    },
                    reviewImagePreparer = reviewImagePreparer,
                    reviewAudioPlayback = reviewAudioPlayback,
                    mediaFiles = ReviewMediaFiles(offlineMedia, onLoadManagedMediaFile, onLoadManagedMediaDownloadUrl),
                    onConsumeRelocationTarget = onConsumeRelocationTarget,
                    onToggleFrontSpeech = {
                        uiState.preparedCurrentCard?.let { currentCard ->
                            reviewAudioPlayback.stop()
                            reviewSpeechController.toggleSpeech(
                                side = ReviewSpeechSide.FRONT,
                                speakableText = currentCard.frontSpeakableText,
                                fallbackLanguageTag = reviewSpeechFallbackLanguageTag,
                                onError = { message ->
                                    speechErrorMessage = message
                                }
                            )
                        }
                    },
                    onToggleBackSpeech = {
                        uiState.preparedCurrentCard?.let { currentCard ->
                            reviewAudioPlayback.stop()
                            reviewSpeechController.toggleSpeech(
                                side = ReviewSpeechSide.BACK,
                                speakableText = currentCard.backSpeakableText,
                                fallbackLanguageTag = reviewSpeechFallbackLanguageTag,
                                onError = { message ->
                                    speechErrorMessage = message
                                }
                            )
                        }
                    },
                    onRequestTagFilter = { tag ->
                        if (workspaceId != null && uiState.isLoading.not()) {
                            tagFilterRequest = ReviewTagFilterRequest(
                                workspaceId = workspaceId,
                                openingFilter = uiState.requestedFilter,
                                tag = tag,
                                currentFilterLabel = reviewFilterScopeLabel(
                                    selectedFilter = uiState.selectedFilter,
                                    selectedFilterTitle = uiState.selectedFilterTitle,
                                    locale = currentResourceLocale(resources = context.resources)
                                ),
                                isTagAlreadySelected = isSingleTagReviewFilter(
                                    filter = uiState.selectedFilter,
                                    tag = tag
                                )
                            )
                        }
                    },
                    onOpenTags = onOpenTagManagement,
                    inlineActions = if (scrollActions) actions else null,
                    modifier = Modifier.padding(bottom = if (uiState.preparedCurrentCard == null) 16.dp else 0.dp),
                    contentPadding = actionPadding + PaddingValues(start = 16.dp, top = 10.dp, end = 16.dp)
                )
            }

            if (widgetAnswerRequestId != null) {
                Box(
                    modifier = Modifier
                        .matchParentSize()
                        .padding(top = innerPadding.calculateTopPadding() + 16.dp, start = 16.dp, end = 16.dp)
                        .pointerInput(Unit) { detectTapGestures() }
                ) {
                    LoadingReviewState()
                }
            }

            if (canDraw && isOnboardingSurfaceAvailable && screen.mode == AnalyticsReviewMode.REVIEW) {
                val guide = when {
                    showReviewGuide && uiState.preparedCurrentCard != null &&
                        guideTarget?.isAttached == true -> ReviewOnboardingGuide.FIRST_REVIEW

                    showsCardAdditionGuide && cardAdditionGuideTarget?.isAttached == true ->
                        ReviewOnboardingGuide.FIRST_CARD_ADDITION

                    else -> null
                }
                val bounds = when (guide) {
                    ReviewOnboardingGuide.FIRST_REVIEW -> guideBounds
                    ReviewOnboardingGuide.FIRST_CARD_ADDITION -> cardAdditionGuideBounds
                    null -> null
                }
                if (guide != null && bounds != null) {
                    val availableTop = with(LocalDensity.current) {
                        val contentTop = (innerPadding.calculateTopPadding() + 8.dp).toPx()
                        when {
                            guide == ReviewOnboardingGuide.FIRST_CARD_ADDITION ->
                                maxOf(contentTop, bounds.top - cardAdditionGuideClearance.toPx())
                            hasSecondaryActions -> maxOf(contentTop, bounds.top - actionSpacing.toPx())
                            else -> contentTop
                        }
                    }
                    ReviewOnboardingOverlay(
                        guide = guide,
                        target = bounds,
                        viewport = guideViewport,
                        availableTop = availableTop,
                        animationsEnabled = reviewReactionMotionMode == ReviewReactionMotionMode.STANDARD,
                        modifier = Modifier.matchParentSize()
                    )
                }
            }

            ReviewReactionOverlay(
                modifier = Modifier.matchParentSize(),
                slots = reviewReactionSlots,
                isPlaybackStartAllowed = isReviewReactionPlaybackStartAllowed,
                motionMode = reviewReactionMotionMode,
                configurationStore = reviewReactionLottieConfigurationStore,
                onEventFinished = { eventId ->
                    reviewReactionSlots = finishReviewReactionSlot(slots = reviewReactionSlots, eventId = eventId)
                    if (isReviewPointerDown.not()) {
                        isReviewReactionSpentSlotRebuildAllowed = true
                    }
                }
            )
        }
    }

    if (selection != null && lifecycleState == Lifecycle.State.RESUMED) {
        fun openMenuAction(action: AnalyticsReviewMenuAction, open: () -> Unit) {
            analytics.track(AnalyticsEvent.ReviewMenuAction(selection, action))
            open()
        }

        ReviewOptionsSheet(
            selection = selection,
            queueCount = when (selection) {
                AnalyticsReviewMode.REVIEW -> uiState.reviewTimelineCount
                AnalyticsReviewMode.PRACTICE -> uiState.totalCount
            },
            leaderboard = uiState.reviewLeaderboardBadge.takeUnless { showLeaderboardInBar },
            onSelect = { mode ->
                analytics.track(AnalyticsEvent.ReviewModeSelected(selection, mode))
                optionsMode = mode
            },
            onOpenPreview = {
                openMenuAction(AnalyticsReviewMenuAction.QUEUE) { onOpenPreview(selection) }
            },
            onOpenLeaderboard = {
                openMenuAction(AnalyticsReviewMenuAction.LEADERBOARD) {
                    onOpenLeaderboard(AnalyticsNavigationEntryPoint.REVIEW_MENU)
                }
            },
            onOpenLaterSettings = { openMenuAction(AnalyticsReviewMenuAction.SETTINGS_LATER, onOpenLaterSettings) },
            onOpenPracticeSettings = { openMenuAction(AnalyticsReviewMenuAction.SETTINGS_PRACTICE, onOpenPracticeSettings) },
            onClose = {
                val chosenMode = optionsMode ?: return@ReviewOptionsSheet
                optionsMode = null
                onCommitMode(chosenMode)
                if (screen.mode != chosenMode) {
                    analytics.track(AnalyticsEvent.ReviewModeChanged(screen.mode, chosenMode))
                }
                analytics.track(AnalyticsEvent.ReviewMenuClosed(chosenMode))
                optionsFocusRequester.requestFocus()
            }
        )
    }

    if (
        workspaceId != null
        && isFilterSheetVisible
        && filterSheetTransaction.workspaceId == workspaceId
    ) {
        val badgeStore = LocalReviewRecentTagBadges.current
        val badgeSnapshot by produceState<RecentTagBadgeSnapshot?>(null, badgeStore, workspaceId, lifecycleOwner) {
            if (badgeStore == null) return@produceState
            lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
                try {
                    badgeStore.observeRecentTagBadges().collect { value = it }
                } finally {
                    value = null
                }
            }
        }
        ReviewFilterSheet(
            selectedFilter = filterSheetTransaction.draftSelection,
            availableDeckFilters = uiState.availableDeckFilters,
            availableTagFilters = uiState.availableTagFilters,
            recentTagKeys = badgeStore?.recentTagKeysForWorkspace(snapshot = badgeSnapshot, workspaceId = workspaceId)
                .orEmpty(),
            areFilterOptionsLoaded = uiState.areFilterOptionsLoaded,
            onDismiss = ::finalizeFilterSheetSelection,
            onApplyFilter = ::applyFilterSheetSelection,
            onToggleTag = { tagName ->
                val nextFilter = toggleReviewTagFilter(
                    selectedFilter = filterSheetTransaction.draftSelection,
                    toggledTagName = tagName
                )
                filterSheetTransaction = filterSheetTransaction.copy(
                    draftSelection = nextFilter
                )
            },
            onManageDecks = {
                finalizeFilterSheetSelection()
                onOpenDeckManagement()
            }
        )
    }

    tagFilterRequest?.takeIf { widgetRevealRequestId == null }?.let { request ->
        ReviewTagFilterDialog(
            request = request,
            onConfirm = {
                tagFilterRequest = null
                onSelectFilter(
                    request.workspaceId,
                    request.openingFilter,
                    makeReviewTagFilter(tagNames = listOf(request.tag))
                )
            },
            onDismiss = {
                tagFilterRequest = null
            }
        )
    }

    if (uiState.isHardAnswerReminderVisible) {
        HardAnswerReminderDialog(
            onDismissRequest = onDismissHardAnswerReminder
        )
    }

    if (uiState.isNotificationPermissionPromptVisible) {
        NotificationPermissionPromptDialog(
            continueAction = notificationPermissionPromptContinueAction,
            onContinue = onContinueNotificationPermissionPrompt,
            onDismiss = onDismissNotificationPermissionPrompt
        )
    }
}

/** Captured when a tag chip is tapped, so the dialog variant and wording stay fixed while it is open. */
private data class ReviewTagFilterRequest(
    val workspaceId: String,
    val openingFilter: ReviewFilter,
    val tag: String,
    val currentFilterLabel: String,
    val isTagAlreadySelected: Boolean
)

private fun isSingleTagReviewFilter(filter: ReviewFilter, tag: String): Boolean {
    return filter is ReviewFilter.Tags
        && filter.tags.size == 1
        && normalizeTagKey(tag = filter.tags.single()) == normalizeTagKey(tag = tag)
}

@Composable
private fun ReviewTagFilterDialog(
    request: ReviewTagFilterRequest,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit
) {
    val context = LocalContext.current
    val locale = currentResourceLocale(resources = context.resources)
    val wrappedTag = bidiWrap(text = request.tag, locale = locale)

    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(stringResource(id = R.string.review_tag_filter_dialog_title))
        },
        text = {
            Text(
                if (request.isTagAlreadySelected) {
                    stringResource(id = R.string.review_tag_filter_dialog_already_selected_body, wrappedTag)
                } else {
                    stringResource(
                        id = R.string.review_tag_filter_dialog_change_body,
                        bidiWrap(text = request.currentFilterLabel, locale = locale),
                        wrappedTag
                    )
                }
            )
        },
        confirmButton = {
            if (request.isTagAlreadySelected) {
                TextButton(onClick = onDismiss) {
                    Text(stringResource(id = R.string.review_ok))
                }
            } else {
                TextButton(onClick = onConfirm) {
                    Text(stringResource(id = R.string.review_tag_filter_dialog_confirm))
                }
            }
        },
        dismissButton = if (request.isTagAlreadySelected) {
            null
        } else {
            {
                TextButton(onClick = onDismiss) {
                    Text(stringResource(id = R.string.review_cancel))
                }
            }
        }
    )
}

private data class AppliedReviewFilterTitle(
    val uiStateAtSelection: ReviewUiState,
    val filter: ReviewFilter,
    val title: String
)

/**
 * The title stays while the view model has not emitted since the selection, and then while the requested
 * filter's session is loading. It is keyed on that load, not on the filters differing, because a resolved
 * filter may never equal the requested one.
 */
private fun isAppliedReviewFilterTitleCurrent(
    applied: AppliedReviewFilterTitle,
    uiState: ReviewUiState
): Boolean {
    return uiState === applied.uiStateAtSelection
        || (uiState.requestedFilter == applied.filter && uiState.isRequestedFilterSessionPending)
}
