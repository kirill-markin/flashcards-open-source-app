package com.flashcardsopensourceapp.app.navigation.review

import android.Manifest
import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.navigation
import com.flashcardsopensourceapp.app.analytics.trackNavigationSelection
import com.flashcardsopensourceapp.app.di.AppGraph
import com.flashcardsopensourceapp.app.navigation.AiDestination
import com.flashcardsopensourceapp.app.navigation.LibraryNavigationTarget
import com.flashcardsopensourceapp.app.navigation.ProgressDestination
import com.flashcardsopensourceapp.app.navigation.ProgressNavigationTarget
import com.flashcardsopensourceapp.app.navigation.ReviewDestination
import com.flashcardsopensourceapp.app.navigation.ReviewWidgetTapHandoffRequest
import com.flashcardsopensourceapp.app.navigation.SettingsDestination
import com.flashcardsopensourceapp.app.navigation.TopLevelDestination
import com.flashcardsopensourceapp.app.navigation.navigateToAiChat
import com.flashcardsopensourceapp.app.navigation.navigateToTopLevelDestination
import com.flashcardsopensourceapp.app.navigation.rememberRouteBackStackEntry
import com.flashcardsopensourceapp.app.navigation.settings.SettingsLaterDestination
import com.flashcardsopensourceapp.app.navigation.settings.SettingsPracticeDestination
import com.flashcardsopensourceapp.app.navigation.settings.stylePreviewKeepAction
import com.flashcardsopensourceapp.app.notifications.canShowNotificationPermissionDialog
import com.flashcardsopensourceapp.app.notifications.hasNotificationPermission
import com.flashcardsopensourceapp.app.widget.WidgetTapDestination
import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsCardCreateEntryPoint
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsCatalogEntryPoint
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsNavigationEntryPoint
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPermission
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPermissionOutcome
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewMode
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.data.local.ai.diagnostics.AiChatDiagnosticsLogger
import com.flashcardsopensourceapp.data.local.notifications.ReviewNotificationsReconcileTrigger
import com.flashcardsopensourceapp.data.local.notifications.StrictRemindersReconcileTrigger
import com.flashcardsopensourceapp.feature.ai.R as AiR
import com.flashcardsopensourceapp.feature.review.LocalReviewRecentTagBadges
import com.flashcardsopensourceapp.feature.review.LocalReviewStylePreviewAction
import com.flashcardsopensourceapp.feature.review.NotificationPermissionPromptContinueAction
import com.flashcardsopensourceapp.feature.review.R as ReviewR
import com.flashcardsopensourceapp.feature.review.ReviewQueueRoute
import com.flashcardsopensourceapp.feature.review.ReviewScreenState
import com.flashcardsopensourceapp.feature.review.ReviewRoute
import com.flashcardsopensourceapp.feature.review.createReviewViewModelFactory
import com.flashcardsopensourceapp.feature.review.rememberReviewOptionsMode
import com.flashcardsopensourceapp.feature.review.reaction.ReviewReactionLottieConfigurationStore
import com.flashcardsopensourceapp.feature.settings.stylePreviewTime
import kotlinx.coroutines.flow.StateFlow

private const val previewModeKey = "reviewPreviewMode"

@Composable
private fun ReviewStylePreviewButton(appGraph: AppGraph) {
    val style by appGraph.stylePreview.state.collectAsStateWithLifecycle()
    if (style.active == null) return
    val keep = stylePreviewKeepAction(appGraph, style.owner, field = null, screen = AnalyticsSurface.REVIEW)
    val time = stylePreviewTime(appGraph.stylePreview.remainingSeconds)
    val label = stringResource(ReviewR.string.review_style_preview_time_left, time)
    FilledTonalButton(
        onClick = keep,
        shape = CircleShape,
        contentPadding = PaddingValues(horizontal = 8.dp),
        modifier = Modifier
            .sizeIn(minWidth = 48.dp, minHeight = FilterChipDefaults.Height)
            .testTag("review_style_preview_keep")
            .semantics { contentDescription = label }
    ) {
        Text(time, maxLines = 1, modifier = Modifier.clearAndSetSemantics {})
    }
}

private class ReviewQueueVisit(
    private val analytics: Analytics,
    private val mode: AnalyticsReviewMode
) : ViewModel() {
    override fun onCleared() {
        analytics.track(AnalyticsEvent.ReviewQueueClosed(mode))
    }
}

internal fun NavGraphBuilder.registerReviewNavGraph(
    appGraph: AppGraph,
    navController: NavHostController,
    reviewReactionLottieConfigurationStore: ReviewReactionLottieConfigurationStore,
    reviewReactionAnimationsEnabledState: State<Boolean>,
    reviewWidgetTapState: StateFlow<ReviewWidgetTapHandoffRequest?>,
    consumeReviewWidgetTap: (Long) -> Unit
) {
    fun isCurrentWidgetTap(requestId: Long): Boolean {
        return navController.currentDestination?.route == ReviewDestination.route &&
            reviewWidgetTapState.value?.requestId == requestId
    }

    fun handleNotificationPermissionGranted() {
        appGraph.reviewNotificationsManager.reconcileCurrentWorkspaceReviewNotifications(
            trigger = ReviewNotificationsReconcileTrigger.PERMISSION_CHANGED,
            nowMillis = System.currentTimeMillis()
        )
        appGraph.strictRemindersManager.reconcileStrictReminders(
            trigger = StrictRemindersReconcileTrigger.PERMISSION_CHANGED,
            nowMillis = System.currentTimeMillis()
        )
    }

    // The OS answer to the notifications permission, asked from the review flow. The settings
    // notifications screen asks for the same permission, and `permission_prompt_answered` carries no
    // property naming the asker: its surface is the event's own `screen`. Each entry point therefore
    // names where its own person is, rather than one shared constant answering for both and making
    // the two indistinguishable.
    fun reportNotificationPermissionResult(isGranted: Boolean) {
        appGraph.analytics.track(
            event = AnalyticsEvent.PermissionPromptAnswered(
                permission = AnalyticsPermission.NOTIFICATIONS,
                outcome = if (isGranted) {
                    AnalyticsPermissionOutcome.GRANTED
                } else {
                    AnalyticsPermissionOutcome.DENIED
                },
                screen = AnalyticsSurface.REVIEW
            )
        )
    }

    fun reviewViewModelFactory(context: Context): ViewModelProvider.Factory {
        return createReviewViewModelFactory(
            reviewRepository = appGraph.reviewRepository,
            progressRepository = appGraph.progressRepository,
            autoSyncEventRepository = appGraph.autoSyncEventRepository,
            messageController = appGraph.appMessageBus,
            technicalErrorController = appGraph.appMessageBus,
            reviewNotificationsStore = appGraph.reviewNotificationsStore,
            shouldShowNotificationPermissionPrePrompt = {
                hasNotificationPermission(context = context).not()
            },
            onReviewNotificationsChanged = { trigger ->
                appGraph.reviewNotificationsManager.reconcileCurrentWorkspaceReviewNotifications(
                    trigger = trigger,
                    nowMillis = System.currentTimeMillis()
                )
            },
            onSuccessfulReviewRecorded = { reviewedAtMillis ->
                appGraph.strictRemindersManager.recordSuccessfulReview(
                    reviewedAtMillis = reviewedAtMillis,
                    nowMillis = System.currentTimeMillis()
                )
            },
            appReviewPromptHandlers = makeAppReviewPromptHandlers(appGraph = appGraph),
            onNotificationPermissionGranted = ::handleNotificationPermissionGranted,
            reviewPreferencesStore = appGraph.reviewPreferencesStore,
            reviewPromptConfigStore = appGraph.reviewPromptConfigStore,
            analytics = appGraph.analytics,
            observability = appGraph.observability,
            performanceTracing = appGraph.performanceTracing,
            visibleAppScreenRepository = appGraph.visibleAppScreenController,
            workspaceRepository = appGraph.workspaceRepository
        )
    }

    navigation(
        startDestination = ReviewDestination.route,
        route = ReviewRootGraph.route
    ) {
        composable(route = ReviewDestination.route) { backStackEntry ->
            val context = LocalContext.current
            val activity = context as? ComponentActivity
            val notificationPermissionLauncher = rememberLauncherForActivityResult(
                contract = ActivityResultContracts.RequestPermission()
            ) { isGranted ->
                reportNotificationPermissionResult(isGranted = isGranted)
                if (isGranted) {
                    handleNotificationPermissionGranted()
                }
            }
            val reviewBackStackEntry = rememberRouteBackStackEntry(
                navController = navController,
                currentBackStackEntry = backStackEntry,
                route = ReviewRootGraph.route
            ) ?: return@composable
            val reviewViewModel = viewModel<com.flashcardsopensourceapp.feature.review.ReviewViewModel>(
                viewModelStoreOwner = reviewBackStackEntry,
                factory = reviewViewModelFactory(context = context)
            )
            SideEffect {
                reviewViewModel.updateAppPresentationAvailability {
                    reviewWidgetTapState.value?.request?.revealAnswer != true &&
                        canPresentReviewPrompt(appGraph = appGraph)
                }
            }
            val presentation by reviewViewModel.presentationState.collectAsStateWithLifecycle()
            val observedUiState = presentation.uiState
            val reviewWidgetTapRequest by reviewWidgetTapState.collectAsState()
            val currentEntry by navController.currentBackStackEntryAsState()
            val reviewWidgetTap = reviewWidgetTapRequest?.takeIf {
                it.request.destination == WidgetTapDestination.REVIEW && currentEntry == backStackEntry
            }
            val widgetCardTap = reviewWidgetTap?.takeIf { tap ->
                tap.request.workspaceId != null && tap.request.cardId != null
            }
            val widgetPresentation = observedUiState.widgetPresentation?.takeIf { presentation ->
                presentation.requestId == widgetCardTap?.requestId &&
                    (presentation.cardId == null || presentation.cardId == observedUiState.preparedCurrentCard?.card?.cardId)
            }
            val widgetRevealRequestId = widgetCardTap?.takeIf { it.request.revealAnswer }?.requestId
            val uiState = if (widgetRevealRequestId != null && widgetPresentation == null) {
                observedUiState.copy(
                    isLoading = true,
                    isAnswerVisible = false,
                    preparedCurrentCard = null,
                    preparedNextCard = null
                )
            } else {
                observedUiState
            }
            val workspaceId by reviewViewModel.workspaceId.collectAsStateWithLifecycle()
            val guestReviewPrompt by appGraph.guestSignInAfterReviewPromptController.observeUiState().collectAsStateWithLifecycle()
            val feedbackPrompt by appGraph.feedbackPromptController.observeUiState().collectAsStateWithLifecycle()
            val technicalError by appGraph.appMessageBus.activeTechnicalError.collectAsStateWithLifecycle()
            val accountPreferences by appGraph.cloudAccountRepository.observeAccountPreferences().collectAsStateWithLifecycle(
                initialValue = com.flashcardsopensourceapp.data.local.model.sync.defaultAccountPreferences().copy(firstReviewOnboardingCompleted = null)
            )
            val optionsMode = rememberReviewOptionsMode(workspaceId)
            val reviewFilterRequest by appGraph.appHandoffCoordinator.observeReviewFilter().collectAsStateWithLifecycle()
            // Resolved when the prompt appears, so its button text and its action stay one decision.
            val notificationPermissionPromptContinueAction = remember(uiState.isNotificationPermissionPromptVisible) {
                if (
                    activity != null &&
                    canShowNotificationPermissionDialog(
                        activity = activity,
                        hasRequestedSystemPermission = appGraph.reviewNotificationsStore.loadPromptState().hasRequestedSystemPermission
                    )
                ) {
                    NotificationPermissionPromptContinueAction.REQUEST_PERMISSION
                } else {
                    NotificationPermissionPromptContinueAction.OPEN_NOTIFICATION_SETTINGS
                }
            }

            LaunchedEffect(reviewFilterRequest?.requestId, uiState, workspaceId) {
                val request = reviewFilterRequest ?: return@LaunchedEffect
                val origin = request.studyOrigin
                if (origin != null) {
                    if (origin != appGraph.recentTagBadges.currentScope()) {
                        appGraph.appHandoffCoordinator.consumeReviewFilter(request.requestId)
                        return@LaunchedEffect
                    }
                    if (workspaceId != origin.workspaceId ||
                        !reviewViewModel.startReviewFromChat(origin.workspaceId)
                    ) return@LaunchedEffect
                    if (optionsMode.value != null) {
                        optionsMode.value = null
                        appGraph.analytics.track(AnalyticsEvent.ReviewMenuClosed(AnalyticsReviewMode.REVIEW))
                    }
                } else if (!reviewViewModel.selectFilterForHandoff(reviewFilter = request.reviewFilter)) {
                    return@LaunchedEffect
                }
                appGraph.appHandoffCoordinator.consumeReviewFilter(requestId = request.requestId)
            }

            suspend fun handleWidgetTap(requestId: Long) {
                if (!isCurrentWidgetTap(requestId)) return
                if (widgetCardTap == null) {
                    reviewViewModel.showReviewQuestionForHandoff()
                    consumeReviewWidgetTap(requestId)
                    return
                }
                reviewViewModel.startSessionOnCardForHandoff(
                    requestId = requestId,
                    workspaceId = requireNotNull(widgetCardTap.request.workspaceId),
                    cardId = requireNotNull(widgetCardTap.request.cardId),
                    revealAnswer = widgetCardTap.request.revealAnswer,
                    isCurrentHandoff = { isCurrentWidgetTap(requestId) }
                )
            }

            LaunchedEffect(widgetCardTap?.requestId, widgetPresentation) {
                val presentation = widgetPresentation ?: return@LaunchedEffect
                if (presentation.needsAnswerPosition && presentation.cardId != null) {
                    return@LaunchedEffect
                }
                val revealedCardId = presentation.cardId?.takeIf { presentation.didRevealAnswer }
                if (revealedCardId != null) {
                    withFrameNanos { }
                }
                if (!isCurrentWidgetTap(requestId = presentation.requestId)) {
                    return@LaunchedEffect
                }
                if (revealedCardId != null) {
                    val drawnUiState = reviewViewModel.presentationState.value.uiState
                    if (drawnUiState.isAnswerVisible &&
                        drawnUiState.preparedCurrentCard?.card?.cardId == revealedCardId
                    ) {
                        appGraph.analytics.track(event = AnalyticsEvent.ReviewCardRevealed)
                    }
                }
                consumeReviewWidgetTap(presentation.requestId)
            }

            LifecycleStartEffect(reviewViewModel) {
                reviewViewModel.onReviewScreenStarted()
                onStopOrDispose {
                    reviewViewModel.onReviewScreenStopped()
                }
            }

            val screen = remember(presentation, uiState) {
                val state = ReviewScreenState(presentation)
                if (uiState === observedUiState) state else state.copy(uiState = uiState, presentationId = null)
            }
            fun trackShortcut(destination: TopLevelDestination, entryPoint: AnalyticsNavigationEntryPoint) {
                trackNavigationSelection(
                    analytics = appGraph.analytics,
                    sourceEntry = navController.currentBackStackEntry,
                    destination = destination,
                    entryPoint = entryPoint
                )
            }

            val createCardPromptPrefix = stringResource(AiR.string.ai_entry_prefill_create_card)
            val stylePreviewAction: @Composable () -> Unit = { ReviewStylePreviewButton(appGraph) }
            CompositionLocalProvider(
                LocalReviewRecentTagBadges provides appGraph.recentTagBadges,
                LocalReviewStylePreviewAction provides stylePreviewAction
            ) {
                ReviewRoute(
                    screen = screen,
                    analytics = appGraph.analytics,
                    widgetRequestId = reviewWidgetTap?.requestId,
                    onWidgetRequest = ::handleWidgetTap,
                    widgetRevealRequestId = widgetRevealRequestId,
                    isCurrentWidgetRevealRequest = ::isCurrentWidgetTap,
                    onWidgetAnswerPositioned = { requestId ->
                        if (isCurrentWidgetTap(requestId = requestId)) {
                            reviewViewModel.completeWidgetAnswerPosition(requestId = requestId)
                        }
                    },
                    workspaceId = workspaceId,
                    reviewReactionLottieConfigurationStore = reviewReactionLottieConfigurationStore,
                    reviewReactionAnimationsEnabled = reviewReactionAnimationsEnabledState.value,
                    firstReviewOnboardingCompleted = accountPreferences.firstReviewOnboardingCompleted,
                    firstCardAdditionOnboardingCompleted = accountPreferences.firstCardAdditionOnboardingCompleted,
                    isOnboardingSurfaceAvailable = !appGraph.reviewPaywallScheduler.isStoreReviewInProgress &&
                        appGraph.premiumPresenter.reason == null && !guestReviewPrompt.isVisible && !feedbackPrompt.isVisible && technicalError == null,
                    observability = appGraph.observability,
                    onSelectFilter = reviewViewModel::selectFilterForWorkspaceIfUnchanged,
                    optionsModeState = optionsMode,
                    onPrewarmMode = reviewViewModel::prewarmReviewMode,
                    onCommitMode = reviewViewModel::commitReviewMode,
                    onOpenPreview = { mode ->
                        if (navController.currentBackStackEntry == backStackEntry) {
                            if (mode == AnalyticsReviewMode.REVIEW) reviewViewModel.preparePreview()
                            navController.navigate(route = ReviewPreviewDestination.route)
                            navController.getBackStackEntry(ReviewPreviewDestination.route).savedStateHandle[previewModeKey] = mode
                            appGraph.analytics.track(AnalyticsEvent.ReviewQueueOpened(mode))
                        }
                    },
                    onOpenLaterSettings = {
                        trackShortcut(SettingsDestination, AnalyticsNavigationEntryPoint.REVIEW_MENU)
                        navController.navigate(route = SettingsLaterDestination.route) { launchSingleTop = true }
                    },
                    onOpenPracticeSettings = {
                        trackShortcut(SettingsDestination, AnalyticsNavigationEntryPoint.REVIEW_MENU)
                        navController.navigate(route = SettingsPracticeDestination.route) { launchSingleTop = true }
                    },
                    onOpenCurrentCard = { cardId ->
                        appGraph.appHandoffCoordinator.requestCardEditor(cardId = cardId)
                    },
                    onOpenCurrentCardWithAi = { cardId, frontText, backText, tags ->
                        appGraph.analytics.track(AnalyticsEvent.ReviewCardAiRequested(AnalyticsSurface.REVIEW))
                        AiChatDiagnosticsLogger.info(
                            event = "review_ai_handoff_requested",
                            fields = listOf(
                                "cardId" to cardId,
                                "frontText" to frontText,
                                "backTextLength" to backText.length.toString(),
                                "tagsCount" to tags.size.toString()
                            )
                        )
                        appGraph.appHandoffCoordinator.requestAiCardHandoff(
                            cardId = cardId,
                            frontText = frontText,
                            backText = backText,
                            tags = tags
                        )
                        navigateToAiChat(navController = navController)
                    },
                    onOpenDeckManagement = {
                        appGraph.appHandoffCoordinator.requestLibraryNavigation(
                            target = LibraryNavigationTarget.DECKS
                        )
                    },
                    onOpenTagManagement = {
                        appGraph.appHandoffCoordinator.requestLibraryNavigation(
                            target = LibraryNavigationTarget.TAGS
                        )
                    },
                    onCreateCard = {
                        appGraph.analytics.track(
                            event = AnalyticsEvent.CardCreateStarted(
                                entryPoint = AnalyticsCardCreateEntryPoint.REVIEW,
                                screen = AnalyticsSurface.REVIEW
                            )
                        )
                        appGraph.appHandoffCoordinator.requestCardEditor(cardId = null)
                    },
                    onCreateCardWithAi = {
                        appGraph.analytics.track(
                            event = AnalyticsEvent.CardCreateStarted(
                                entryPoint = AnalyticsCardCreateEntryPoint.AI,
                                screen = AnalyticsSurface.REVIEW
                            )
                        )
                        val origin = appGraph.captureCreateCardAiPrefillOrigin(workspaceId = workspaceId)
                        navigateToAiChat(navController = navController)
                        val destination = navController.currentBackStackEntry
                        if (origin != null && destination?.destination?.route == AiDestination.route) {
                            appGraph.appHandoffCoordinator.requestCreateCardPrefill(
                                promptPrefix = createCardPromptPrefix,
                                destinationEntryId = destination.id,
                                origin = origin
                            )
                        }
                    },
                    onBrowsePublicDecks = {
                        appGraph.analytics.track(AnalyticsEvent.CatalogOpened(AnalyticsCatalogEntryPoint.REVIEW))
                        appGraph.appHandoffCoordinator.requestLibraryNavigation(
                            target = LibraryNavigationTarget.CATALOG
                        )
                    },
                    offlineMedia = appGraph.offlineMediaRepository,
                    onLoadCachedManagedMediaFile = reviewViewModel::loadCachedManagedMediaFile,
                    onLoadManagedMediaFile = reviewViewModel::loadManagedMediaFile,
                    onLoadManagedMediaDownloadUrl = reviewViewModel::loadManagedMediaDownloadUrl,
                    onConsumeRelocationTarget = reviewViewModel::consumePresentationRelocationTarget,
                    onPresentationDrawn = { id ->
                        if (id == null) reviewViewModel.onReviewEmptyStateDrawn()
                        else reviewViewModel.onReviewCardDrawn(presentationId = id)
                    },
                    onRevealAnswer = reviewViewModel::revealAnswer,
                    onHideAnswer = reviewViewModel::hideAnswer,
                    onUndo = presentation.undoTarget?.let { target ->
                        val id = screen.presentationId
                        remember(reviewViewModel, target, id) { { reviewViewModel.undo(target, id) } }
                    },
                    onLater = reviewViewModel::deferCard,
                    onRateCard = reviewViewModel::rateCard,
                    onDismissHardAnswerReminder = reviewViewModel::dismissHardAnswerReminder,
                    onDismissErrorMessage = reviewViewModel::dismissErrorMessage,
                    notificationPermissionPromptContinueAction = notificationPermissionPromptContinueAction,
                    onDismissNotificationPermissionPrompt = reviewViewModel::dismissNotificationPermissionPrompt,
                    onContinueNotificationPermissionPrompt = {
                        reviewViewModel.continueNotificationPermissionPrompt()
                        when (notificationPermissionPromptContinueAction) {
                            NotificationPermissionPromptContinueAction.REQUEST_PERMISSION -> {
                                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                                    throw IllegalStateException(
                                        "The notifications permission dialog requires API 33, but the device runs API ${Build.VERSION.SDK_INT}."
                                    )
                                }
                                reviewViewModel.markSystemNotificationPermissionRequested()
                                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                            }
                            NotificationPermissionPromptContinueAction.OPEN_NOTIFICATION_SETTINGS -> {
                                context.startActivity(
                                    Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                                        .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                                )
                            }
                        }
                    },
                    onOpenLeaderboard = { entryPoint ->
                        trackShortcut(ProgressDestination, entryPoint)
                        appGraph.appHandoffCoordinator.requestProgressNavigation(
                            target = ProgressNavigationTarget.LEADERBOARD
                        )
                        navigateToTopLevelDestination(
                            navController = navController,
                            destination = ProgressDestination
                        )
                    },
                    onOpenProgress = {
                        trackShortcut(ProgressDestination, AnalyticsNavigationEntryPoint.STREAK_BADGE)
                        appGraph.appHandoffCoordinator.requestProgressNavigation(
                            target = ProgressNavigationTarget.STREAK
                        )
                        navigateToTopLevelDestination(
                            navController = navController,
                            destination = ProgressDestination
                        )
                    },
                    onScreenVisible = reviewViewModel::onScreenVisible,
                    onReviewSurfaceBusyChanged = { isBusy ->
                        reviewViewModel.updateReviewSurfaceBusy(isBusy)
                        appGraph.reviewPaywallScheduler.isReviewSurfaceBusy = isBusy
                    },
                    onFilterSheetVisibilityChanged = reviewViewModel::updateFilterSheetVisibility
                )
            }
        }

        composable(route = ReviewPreviewDestination.route) { backStackEntry ->
            val context = LocalContext.current
            val reviewBackStackEntry = rememberRouteBackStackEntry(
                navController = navController,
                currentBackStackEntry = backStackEntry,
                route = ReviewRootGraph.route
            ) ?: return@composable
            val reviewViewModel = viewModel<com.flashcardsopensourceapp.feature.review.ReviewViewModel>(
                viewModelStoreOwner = reviewBackStackEntry,
                factory = reviewViewModelFactory(context = context)
            )
            SideEffect {
                reviewViewModel.updateAppPresentationAvailability {
                    canPresentReviewPrompt(appGraph = appGraph)
                }
            }
            val mode = remember(backStackEntry) {
                requireNotNull(backStackEntry.savedStateHandle.get<AnalyticsReviewMode>(previewModeKey))
            }
            viewModel(viewModelStoreOwner = backStackEntry) {
                ReviewQueueVisit(appGraph.analytics, mode)
            }

            ReviewQueueRoute(
                viewModel = reviewViewModel,
                mode = mode,
                analytics = appGraph.analytics,
                onOpenCard = { cardId ->
                    appGraph.appHandoffCoordinator.requestCardEditor(cardId = cardId)
                },
                onBack = {
                    navController.popBackStack()
                }
            )
        }
    }
}
