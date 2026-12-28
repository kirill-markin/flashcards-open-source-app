package com.flashcardsopensourceapp.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.res.Configuration
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material3.Badge
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.ShortNavigationBarItemDefaults
import androidx.compose.material3.Snackbar
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.autoSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.material3.adaptive.currentWindowAdaptiveInfoV2
import androidx.compose.material3.adaptive.navigationsuite.NavigationSuiteItem
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.material3.adaptive.navigationsuite.NavigationSuiteScaffold
import androidx.compose.material3.adaptive.navigationsuite.NavigationSuiteScaffoldDefaults
import androidx.compose.material3.adaptive.navigationsuite.NavigationSuiteScaffoldValue
import androidx.compose.material3.adaptive.navigationsuite.NavigationSuiteType
import androidx.compose.material3.adaptive.navigationsuite.rememberNavigationSuiteScaffoldState
import androidx.compose.ui.layout.onVisibilityChanged
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTag
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.ContextCompat
import androidx.core.graphics.toColorInt
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import com.flashcardsopensourceapp.app.analytics.analyticsSurfaceForEntry
import com.flashcardsopensourceapp.app.analytics.analyticsSyncFailureReason
import com.flashcardsopensourceapp.app.analytics.trackNavigationSelection
import com.flashcardsopensourceapp.app.premium.PremiumPresentationHost
import com.flashcardsopensourceapp.app.premium.PremiumReason
import com.flashcardsopensourceapp.app.premium.ReservedOffer
import com.flashcardsopensourceapp.app.premium.isFreeForAutomaticOffer
import com.flashcardsopensourceapp.app.di.AppGraph
import com.flashcardsopensourceapp.app.di.AppStartupState
import com.flashcardsopensourceapp.app.navigation.AiDestination
import com.flashcardsopensourceapp.app.navigation.AppNavHost
import com.flashcardsopensourceapp.app.navigation.AppNotificationTapHandoffRequest
import com.flashcardsopensourceapp.app.navigation.ReviewWidgetTapHandoffRequest
import com.flashcardsopensourceapp.app.navigation.LibraryDestination
import com.flashcardsopensourceapp.app.navigation.ReviewDestination
import com.flashcardsopensourceapp.app.navigation.SettingsDestination
import com.flashcardsopensourceapp.app.navigation.ai.sharedAiViewModel
import com.flashcardsopensourceapp.app.navigation.currentVisibleAppScreen
import com.flashcardsopensourceapp.app.navigation.isWithinRoutePrefix
import com.flashcardsopensourceapp.app.navigation.navigateToTopLevelDestination
import com.flashcardsopensourceapp.app.navigation.reviewDueBadgeTag
import com.flashcardsopensourceapp.app.store.GooglePlaySubscriptionOperationState as PlayOperation
import com.flashcardsopensourceapp.app.navigation.settings.SettingsAccountMethodsDestination
import com.flashcardsopensourceapp.app.navigation.settings.SettingsAccountPostAuthDestination
import com.flashcardsopensourceapp.app.navigation.settings.SettingsAccountSignInEmailDestination
import com.flashcardsopensourceapp.app.navigation.settings.BindAiSignInDraftOwner
import com.flashcardsopensourceapp.app.navigation.settings.navigateToAiSignIn
import com.flashcardsopensourceapp.app.navigation.settings.settingsStyles
import com.flashcardsopensourceapp.app.navigation.topLevelDestinationForRoute
import com.flashcardsopensourceapp.app.navigation.topLevelDestinations
import com.flashcardsopensourceapp.app.prompts.feedback.FeedbackPromptContext
import com.flashcardsopensourceapp.app.prompts.feedback.FeedbackPromptDialog
import com.flashcardsopensourceapp.app.prompts.feedback.FeedbackPromptUiState
import com.flashcardsopensourceapp.app.prompts.guestreview.GuestSignInAfterReviewPromptContext
import com.flashcardsopensourceapp.app.prompts.guestreview.GuestSignInAfterReviewPromptDialog
import com.flashcardsopensourceapp.app.prompts.guestreview.GuestSignInAfterReviewPromptUiState
import com.flashcardsopensourceapp.data.local.model.cloud.AccountDeletionState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestTransferStage
import com.flashcardsopensourceapp.data.local.model.feedback.CloudFeedbackTrigger
import com.flashcardsopensourceapp.feature.ai.AiChatAnalytics
import com.flashcardsopensourceapp.feature.ai.AiViewModel
import com.flashcardsopensourceapp.feature.ai.LocalAiChatAnalytics
import com.flashcardsopensourceapp.feature.ai.runtime.AiChatStudyResult
import com.flashcardsopensourceapp.feature.ai.ui.AiStudyResultContent
import com.flashcardsopensourceapp.feature.ai.R as AiR
import com.flashcardsopensourceapp.feature.ai.ui.LocalAiStudyResult
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferences
import com.flashcardsopensourceapp.feature.settings.accent.AccentColorViewModel
import com.flashcardsopensourceapp.feature.settings.theme.ThemeChoice
import com.flashcardsopensourceapp.feature.settings.theme.ThemeViewModel
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatusSnapshot
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatus
import com.flashcardsopensourceapp.data.local.notifications.ReviewNotificationsReconcileTrigger
import com.flashcardsopensourceapp.data.local.notifications.StrictRemindersReconcileTrigger
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncSource
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsNavigationEntryPoint
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallPresentation
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallSkipReason as Skip
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsStyleEntryPoint
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.core.ui.AppTechnicalError
import com.flashcardsopensourceapp.core.ui.VisibleAppScreen
import com.flashcardsopensourceapp.core.ui.components.AppTechnicalErrorDialog
import com.flashcardsopensourceapp.core.ui.renderTechnicalErrorDetails
import com.flashcardsopensourceapp.core.ui.theme.FlashcardsAppearance
import com.flashcardsopensourceapp.core.ui.theme.FlashcardsOrange
import com.flashcardsopensourceapp.core.ui.theme.FlashcardsTheme
import com.flashcardsopensourceapp.core.ui.theme.accentContentColor
import com.flashcardsopensourceapp.core.ui.theme.displayedAccentColor
import com.flashcardsopensourceapp.core.observability.AndroidReviewReactionSource
import com.flashcardsopensourceapp.feature.review.R as ReviewR
import com.flashcardsopensourceapp.feature.review.reaction.rememberReviewReactionLottieConfigurationStore
import com.flashcardsopensourceapp.feature.settings.LocalSettingsStyles
import com.flashcardsopensourceapp.feature.settings.R as SettingsR
import com.flashcardsopensourceapp.feature.settings.SettingsAttentionBadge
import com.flashcardsopensourceapp.feature.settings.SettingsAttentionIssue
import com.flashcardsopensourceapp.feature.settings.SettingsAttentionSummary
import com.flashcardsopensourceapp.feature.settings.makeSettingsAttentionIssues
import com.flashcardsopensourceapp.feature.settings.makeSettingsAttentionSummary
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import java.text.NumberFormat
import java.util.Locale

private const val startupLoadingTag: String = "app.startupLoading"
private const val startupErrorTag: String = "app.startupError"
internal const val appSnackbarTag: String = "app.snackbar"
internal const val accountDeletionBlockingTechnicalDetailsTag: String =
    "accountDeletionBlocking.technicalDetails"

@Composable
fun FlashcardsApp(
    appGraph: AppGraph,
    appNotificationTapRequest: AppNotificationTapHandoffRequest?,
    consumeAppNotificationTap: (Long) -> Unit,
    reviewWidgetTapState: StateFlow<ReviewWidgetTapHandoffRequest?>,
    consumeReviewWidgetTap: (Long) -> Unit,
    applySystemBarAppearance: (FlashcardsAppearance) -> Unit
) {
    key(appGraph) {
        val accountPreferencesFlow: Flow<AccountPreferences?> =
            remember(appGraph.cloudAccountRepository) {
                appGraph.cloudAccountRepository
                    .observeAccountPreferences()
                    .map<AccountPreferences, AccountPreferences?> { accountPreferences ->
                        accountPreferences
                    }
            }
        val accountPreferences: AccountPreferences? by accountPreferencesFlow.collectAsStateWithLifecycle(
            initialValue = null
        )
        val accentColorViewModel = viewModel<AccentColorViewModel>(
            viewModelStoreOwner = appGraph.accentColorViewModelStoreOwner,
            factory = appGraph.accentColorViewModelFactory
        )
        val accentColorState by accentColorViewModel.uiState.collectAsStateWithLifecycle()
        val accentTextState by accentColorViewModel.textUiState.collectAsStateWithLifecycle()
        val themeViewModel = viewModel<ThemeViewModel>(
            viewModelStoreOwner = appGraph.themeViewModelStoreOwner,
            factory = appGraph.themeViewModelFactory
        )
        val themeState by themeViewModel.uiState.collectAsStateWithLifecycle()
        val style by appGraph.stylePreview.state.collectAsStateWithLifecycle()
        val pendingAccentEdit by appGraph.stylePreview.pendingAccentEdit.collectAsStateWithLifecycle()
        val pendingTextEdit by appGraph.stylePreview.pendingAccentTextEdit.collectAsStateWithLifecycle()
        val entitlement = style.entitlement
        val effectiveAccentColor = style.effectiveAccent(pendingAccentEdit, style.accentColor, accentColorState)
        val effectiveAccentTextColor = style.effectiveAccent(pendingTextEdit, style.accentTextColor, accentTextState)
        val effectiveTheme = style.theme?.takeUnless { themeState.isSaving && !style.isFree }
            ?: themeState.selectedTheme
        val isSystemDark: Boolean = isSystemInDarkTheme()
        val effectiveAppearance = when (effectiveTheme) {
            ThemeChoice.DARK -> FlashcardsAppearance.DARK
            ThemeChoice.LIGHT -> FlashcardsAppearance.LIGHT
            ThemeChoice.SYSTEM -> if (isSystemDark) FlashcardsAppearance.DARK else FlashcardsAppearance.LIGHT
        }
        LaunchedEffect(effectiveAppearance) {
            applySystemBarAppearance(effectiveAppearance)
        }
        FlashcardsTheme(
            appearance = effectiveAppearance,
            accentColor = displayedAccentColor(
                color = Color(effectiveAccentColor.toColorInt()),
                appearance = effectiveAppearance
            ),
            accentTextOverrideArgb = effectiveAccentTextColor.overrideArgb
        ) {
        val signInApplication = LocalContext.current.applicationContext as FlashcardsApplication
        val appleReturn by signInApplication.appleSignInReturnState.collectAsStateWithLifecycle()
        if (appleReturn == AppleSignInReturnState.OwnershipStorageFailed) {
            CloudAppleReturnErrorDialog(
                appleReturn, signInApplication::retryAppleSignInReturn, signInApplication::consumeAppleSignInReturn
            )
        }
        val startupState by appGraph.startupState.collectAsStateWithLifecycle(
            initialValue = AppStartupState.Loading
        )
        val activeTechnicalError by appGraph.appMessageBus.activeTechnicalError.collectAsStateWithLifecycle()
        val activeTechnicalErrorPreview by appGraph.testTechnicalErrorDialogPreviewController
            .activePreviewTechnicalError
            .collectAsStateWithLifecycle()
        val displayedTechnicalError: AppTechnicalError? = activeTechnicalError ?: activeTechnicalErrorPreview
        val technicalErrorDialogTitle = stringResource(id = R.string.technical_error_dialog_default_title)
        val technicalErrorDialogMessage = stringResource(id = R.string.technical_error_dialog_default_message)
        val dismissDisplayedTechnicalError: () -> Unit = {
            if (activeTechnicalError != null) {
                appGraph.appMessageBus.dismissTechnicalError()
                appGraph.testTechnicalErrorDialogPreviewController.dismissTestPreview()
            } else {
                appGraph.testTechnicalErrorDialogPreviewController.dismissTestPreview()
            }
        }
        val guestTransferStage by appGraph.guestTransferStage.collectAsStateWithLifecycle()
        when (val currentStartupState = startupState) {
            AppStartupState.Loading -> {
                StartupLoadingScreen(guestTransferStage)
                return@FlashcardsTheme
            }

            is AppStartupState.Failed -> {
                SideEffect { appGraph.reviewPaywallScheduler.skipAppOpen(Skip.NOT_READY) }
                Box(modifier = Modifier.fillMaxSize()) {
                    StartupErrorScreen(
                        technicalDetails = currentStartupState.technicalDetails,
                        onShowTechnicalDetails = { technicalDetails ->
                            appGraph.showReportedTechnicalErrorDialog(
                                title = technicalErrorDialogTitle,
                                message = technicalErrorDialogMessage,
                                technicalDetails = technicalDetails
                            )
                        },
                        onRetry = appGraph::retryStartup
                    )
                    AppTechnicalErrorDialogHost(
                        error = displayedTechnicalError,
                        onDismiss = dismissDisplayedTechnicalError
                    )
                }
                return@FlashcardsTheme
            }

            AppStartupState.Ready -> guestTransferStage?.let { stage ->
                Dialog(
                    onDismissRequest = {},
                    properties = DialogProperties(
                        dismissOnBackPress = false,
                        dismissOnClickOutside = false,
                        usePlatformDefaultWidth = false
                    )
                ) {
                    Surface {
                        Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            GuestTransferProgress(stage)
                        }
                    }
                }
            }
        }

        val snackbarHostState = remember { SnackbarHostState() }
        val isPowerSaveMode: Boolean = rememberIsPowerSaveMode()
        val effectiveReviewReactionAnimationsEnabled: Boolean =
            (style.reviewReactionAnimationsEnabled ?: (accountPreferences?.reviewReactionAnimationsEnabled == true)) &&
                isPowerSaveMode.not()
        val reviewReactionLottieConfigurationStore = rememberReviewReactionLottieConfigurationStore(
            loadLottieCompositions = effectiveReviewReactionAnimationsEnabled,
            isPowerSaveMode = isPowerSaveMode,
            source = AndroidReviewReactionSource.REVIEW,
            observability = appGraph.observability
        )
        LaunchedEffect(appGraph.appMessageBus, snackbarHostState) {
            appGraph.appMessageBus.messages.collect { message ->
                snackbarHostState.showSnackbar(message = message)
            }
        }

        // The last surface reported to product analytics, shared by the credential-recovery gate
        // below and the navigation-driven tracker further down so a `screen_viewed` is never
        // repeated across the boundary between them.
        //
        // Saved, not remembered: a configuration change rebuilds the composition, and re-emitting
        // the surface already reported would put a duplicate `screen_viewed` into an append-only
        // table for every rotation.
        var lastEmittedAnalyticsSurfaceName: String? by rememberSaveable {
            mutableStateOf<String?>(value = null)
        }

        val cloudCredentialRecoveryState by appGraph.cloudAccountRepository
            .observeCloudCredentialRecoveryState()
            .collectAsStateWithLifecycle(
                initialValue = appGraph.currentCloudCredentialRecoveryState()
            )
        var retainedRecoveryState: CloudCredentialRecoveryState? by remember(appGraph) {
            mutableStateOf(appGraph.currentCloudCredentialRecoveryState())
        }
        LaunchedEffect(cloudCredentialRecoveryState) {
            if (cloudCredentialRecoveryState != null) {
                retainedRecoveryState = cloudCredentialRecoveryState
            }
        }
        val activeRecoveryState = cloudCredentialRecoveryState ?: retainedRecoveryState
        if (activeRecoveryState != null) {
            SideEffect { appGraph.reviewPaywallScheduler.skipAppOpen(Skip.OTHER_PROMPT) }
            LaunchedEffect(activeRecoveryState) {
                appGraph.visibleAppScreenController.updateVisibleAppScreen(
                    screen = VisibleAppScreen.OTHER
                )
            }
            // The gate replaces the app root instead of being a navigation destination, so it never
            // reaches the route tracker below and would otherwise be the one screen this client
            // reports as no screen at all. It shares the tracker's slot, so leaving the gate reports
            // the destination underneath as the next view.
            LaunchedEffect(Unit) {
                if (lastEmittedAnalyticsSurfaceName == AnalyticsSurface.CREDENTIAL_RECOVERY.name) {
                    return@LaunchedEffect
                }
                lastEmittedAnalyticsSurfaceName = AnalyticsSurface.CREDENTIAL_RECOVERY.name
                appGraph.analytics.track(
                    event = AnalyticsEvent.ScreenViewed(screen = AnalyticsSurface.CREDENTIAL_RECOVERY)
                )
            }
            Box(modifier = Modifier.fillMaxSize()) {
                CloudCredentialRecoveryGateContainer(
                    appGraph = appGraph,
                    recoveryState = activeRecoveryState,
                    isRecoveryStateActive = cloudCredentialRecoveryState != null,
                    onRecoveryGateFinished = {
                        retainedRecoveryState = null
                    }
                )
                SnackbarHost(
                    hostState = snackbarHostState,
                    modifier = Modifier
                        .align(alignment = Alignment.BottomCenter)
                        .padding(horizontal = 16.dp, vertical = 24.dp)
                ) { snackbarData ->
                    Snackbar(
                        snackbarData = snackbarData,
                        modifier = Modifier.testTag(appSnackbarTag)
                    )
                }
                AppTechnicalErrorDialogHost(
                    error = displayedTechnicalError,
                    onDismiss = dismissDisplayedTechnicalError
                )
            }
            return@FlashcardsTheme
        }

        val navController = rememberNavController()
        BindAiSignInDraftOwner(navController, appGraph)
        LaunchedEffect(appleReturn) {
            if (appleReturn.isLoginReturn &&
                navController.currentDestination?.route?.startsWith(SettingsAccountSignInEmailDestination.routePrefix) != true) {
                navController.navigate(SettingsAccountSignInEmailDestination.createRoute(AnalyticsSurface.SETTINGS)) {
                    launchSingleTop = true
                }
            }
        }
        val currentBackStackEntry by navController.currentBackStackEntryAsState()
        val currentRoute: String? = currentBackStackEntry?.destination?.route
        val applicationContext = LocalContext.current.applicationContext
        val lifecycleOwner = LocalLifecycleOwner.current
        val currentDestination = topLevelDestinationForRoute(route = currentRoute)
        val currentVisibleAppScreen = currentVisibleAppScreen(navController = navController)
        val adaptiveInfo = currentWindowAdaptiveInfoV2()
        val navigationSuiteType = if (
            LocalConfiguration.current.orientation == Configuration.ORIENTATION_PORTRAIT &&
            NavigationSuiteScaffoldDefaults.navigationSuiteType(adaptiveInfo = adaptiveInfo) ==
                NavigationSuiteType.ShortNavigationBarCompact
        ) {
            NavigationSuiteType.ShortNavigationBarCompact
        } else {
            NavigationSuiteScaffoldDefaults.calculateFromAdaptiveInfo(adaptiveInfo = adaptiveInfo)
        }
        val navigationSuiteState = rememberNavigationSuiteScaffoldState()
        val density = LocalDensity.current
        val isImeVisible = WindowInsets.ime.getBottom(density = density) > 0
        val isBottomNavigation = navigationSuiteType == NavigationSuiteType.NavigationBar ||
            navigationSuiteType == NavigationSuiteType.ShortNavigationBarCompact
        val shouldHideNavigationSuite = isImeVisible && isBottomNavigation
        val cloudSettings by appGraph.premiumAiUsage.settings.collectAsStateWithLifecycle()
        LaunchedEffect(appleReturn, cloudSettings.cloudState) {
            val managementReturn = appleReturn is AppleSignInReturnState.ManagementAccepted ||
                appleReturn == AppleSignInReturnState.ManagementRejected ||
                appleReturn == AppleSignInReturnState.ManagementStorageFailed
            if (managementReturn && cloudSettings.cloudState == CloudAccountState.LINKED &&
                navController.currentDestination?.route != SettingsAccountMethodsDestination.route) {
                navController.navigate(SettingsAccountMethodsDestination.route) { launchSingleTop = true }
            }
        }
        val premiumPresenter = appGraph.premiumPresenter
        DisposableEffect(premiumPresenter) {
            onDispose { premiumPresenter.dismiss() }
        }
        LaunchedEffect(premiumPresenter, cloudSettings, entitlement) {
            premiumPresenter.updateIdentity(settings = cloudSettings)
            premiumPresenter.updateEntitlement(value = entitlement)
        }
        val accountDeletionState by appGraph.cloudAccountRepository.observeAccountDeletionState().collectAsStateWithLifecycle(
            initialValue = AccountDeletionState.Hidden
        )
        LaunchedEffect(accountDeletionState) {
            if (accountDeletionState != AccountDeletionState.Hidden) {
                premiumPresenter.dismiss()
            }
        }
        val guestSignInAfterReviewPromptUiState by appGraph.guestSignInAfterReviewPromptController
            .observeUiState()
            .collectAsStateWithLifecycle(
                initialValue = GuestSignInAfterReviewPromptUiState(
                    isVisible = false,
                    reviewPromptConfigVersion = null
                )
            )
        val feedbackPromptUiState by appGraph.feedbackPromptController
            .observeUiState()
            .collectAsStateWithLifecycle(
                initialValue = FeedbackPromptUiState(
                    isVisible = false,
                    trigger = CloudFeedbackTrigger.SETTINGS,
                    automaticPromptEventId = null,
                    message = "",
                    isSubmitting = false,
                    errorMessage = null
                )
            )
        val syncStatusSnapshot by appGraph.syncRepository.observeSyncStatus().collectAsStateWithLifecycle(
            initialValue = SyncStatusSnapshot(
                status = SyncStatus.Idle,
                lastSuccessfulSyncAtMillis = null,
                lastErrorMessage = ""
            )
        )
        var isAppResumed by remember(lifecycleOwner) {
            mutableStateOf(
                value = lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
            )
        }
        val canRunBackgroundSync = currentRoute != null && currentRoute != SettingsAccountPostAuthDestination.route
        val pendingPostAuthSyncId by remember(appGraph.syncRepository) {
            appGraph.syncRepository.observePendingPostAuthSyncId()
        }.collectAsStateWithLifecycle(initialValue = null)
        var progressContextRefreshPending by remember { mutableStateOf(false) }
        var hasTriggeredLaunchAutoSync by remember(cloudSettings.cloudState, cloudSettings.linkedUserId) {
            mutableStateOf(value = false)
        }
        var hasTriggeredLaunchAccountContextRefresh by remember {
            mutableStateOf(value = false)
        }
        val pollingResetAtMillis by appGraph.autoSyncController.observePollingResetAtMillis().collectAsStateWithLifecycle(
            initialValue = 0L
        )
        val canRunImmediateAutoSync = canRunBackgroundSync && canRunForegroundAutoSync(
            cloudState = cloudSettings.cloudState,
            accountDeletionState = accountDeletionState,
            syncStatus = syncStatusSnapshot.status
        )
        val canRefreshCloudAccountContext = shouldRefreshCloudAccountContext(
            cloudState = cloudSettings.cloudState,
            accountDeletionState = accountDeletionState
        )
        val settingsAttentionSummary: SettingsAttentionSummary = makeSettingsAttentionSummary(
            issues = buildList {
                addAll(makeSettingsAttentionIssues(cloudState = cloudSettings.cloudState))
                if (style.active != null) add(SettingsAttentionIssue.STYLE_PREVIEW)
            }
        )
        val manualAccentTextSample = if (effectiveAccentTextColor.overrideArgb != null) {
            stringResource(ReviewR.string.review_show_answer)
        } else {
            null
        }
        val settingsStyle = remember(appGraph, style, manualAccentTextSample) {
            settingsStyles(appGraph, style, manualAccentTextSample)
        }
        // Collection restarts on every return to the foreground, so a resume re-reads the count.
        val reviewDueBadgeCountFlow = remember(appGraph) {
            appGraph.reviewRepository.observeWorkspaceReviewDueCount()
        }
        val reviewBadgeWorkspaceFlow = remember(appGraph) { appGraph.workspaceRepository.observeWorkspace() }
        val reviewBadgeWorkspace by reviewBadgeWorkspaceFlow.collectAsStateWithLifecycle(initialValue = null)
        val reviewDueBadge by reviewDueBadgeCountFlow.collectAsStateWithLifecycle(initialValue = null)
        val reviewDueBadgeCount = reviewDueBadge?.takeIf { badge ->
            badge.workspaceId == reviewBadgeWorkspace?.workspaceId &&
                (cloudSettings.activeWorkspaceId == null || badge.workspaceId == cloudSettings.activeWorkspaceId)
        }?.dueCount ?: 0
        val currentCanRunImmediateAutoSync by rememberUpdatedState(newValue = canRunImmediateAutoSync)
        val currentCanRefreshCloudAccountContext by rememberUpdatedState(newValue = canRefreshCloudAccountContext)
        val guestSignInAfterReviewPromptContext = GuestSignInAfterReviewPromptContext(
            isAuthFlowActive = isGuestSignInAfterReviewPromptAuthRoute(route = currentRoute),
            isAppModalActive = premiumPresenter.reason != null || isGuestSignInAfterReviewPromptModalActive(
                accountDeletionState = accountDeletionState,
                isFeedbackPromptVisible = feedbackPromptUiState.isVisible,
                isTechnicalErrorVisible = displayedTechnicalError != null
            )
        )
        // The single render condition for the after-review guest prompt, read both by the surface
        // tracker below and by the dialog itself so the surface can never disagree with what is on
        // screen.
        val isGuestSignInAfterReviewPromptShown: Boolean =
            BuildConfig.BUILD_TYPE != "marketingScreenshot" &&
                guestSignInAfterReviewPromptUiState.isVisible &&
                guestSignInAfterReviewPromptContext.isAuthFlowActive.not() &&
                guestSignInAfterReviewPromptContext.isAppModalActive.not()
        val feedbackPromptContext = FeedbackPromptContext(
            isAppResumed = isAppResumed,
            isAuthFlowActive = isFeedbackPromptAuthRoute(route = currentRoute),
            isAppModalActive = premiumPresenter.reason != null || isFeedbackPromptModalActive(
                accountDeletionState = accountDeletionState,
                isGuestSignInAfterReviewPromptVisible = guestSignInAfterReviewPromptUiState.isVisible,
                isTechnicalErrorVisible = displayedTechnicalError != null
            )
        )

        SideEffect {
            appGraph.reviewPaywallScheduler.appUnavailableReason = when {
                BuildConfig.BUILD_TYPE == "marketingScreenshot" || !isAppResumed || currentRoute == null -> Skip.NOT_READY
                currentRoute != ReviewDestination.route -> Skip.NAVIGATION
                accountDeletionState != AccountDeletionState.Hidden || displayedTechnicalError != null ||
                    guestSignInAfterReviewPromptUiState.isVisible || feedbackPromptUiState.isVisible -> Skip.OTHER_PROMPT
                else -> null
            }
        }
        LaunchedEffect(currentRoute) {
            if (currentRoute == null) return@LaunchedEffect
            if (currentRoute != ReviewDestination.route) {
                appGraph.reviewPaywallScheduler.interruptAppOpen()
                return@LaunchedEffect
            }
            val play = appGraph.googlePlaySubscriptionConnector.operation.value
            when {
                appNotificationTapRequest != null || reviewWidgetTapState.value != null ||
                    appleReturn != AppleSignInReturnState.Idle || pendingPostAuthSyncId != null ->
                    appGraph.reviewPaywallScheduler.skipAppOpen(Skip.NAVIGATION)
                play is PlayOperation.Purchasing || play is PlayOperation.Verifying || play is PlayOperation.Pending ||
                    accountPreferences?.firstReviewOnboardingCompleted == false ->
                    appGraph.reviewPaywallScheduler.skipAppOpen(Skip.OTHER_PROMPT)
                else -> appGraph.reviewPaywallScheduler.finishAppOpen()
            }
        }
        DisposableEffect(appGraph.reviewPaywallScheduler) {
            onDispose {
                appGraph.reviewPaywallScheduler.skipAppOpen(Skip.INTERRUPTED)
                appGraph.reviewPaywallScheduler.appUnavailableReason = Skip.NOT_READY
                appGraph.reviewPaywallScheduler.hasCurrentChatResult = false
            }
        }

        LaunchedEffect(currentVisibleAppScreen) {
            appGraph.visibleAppScreenController.updateVisibleAppScreen(
                screen = currentVisibleAppScreen
            )
        }

        // The after-review guest prompt is a screen of its own in the catalog, not decoration over
        // the destination it is drawn on: a person has to answer it before anything else continues.
        // It takes over the current surface rather than adding an event beside it, which is what
        // gives both edges for free — showing it reports the prompt, answering it reports whatever
        // the person lands back on, and neither edge can double-fire across a rotation because the
        // slot below is saved.
        val routeSurface = analyticsSurfaceForEntry(currentBackStackEntry)
        val currentAnalyticsSurface: AnalyticsSurface? = if (isGuestSignInAfterReviewPromptShown) {
            AnalyticsSurface.SIGNIN_AFTER_REVIEW_PROMPT
        } else {
            routeSurface
        }

        LaunchedEffect(currentAnalyticsSurface, currentRoute) {
            val visitedSurface: AnalyticsSurface? = currentAnalyticsSurface
            if (visitedSurface == null) {
                // A null route during recreation must not restart the saved visit.
                if (currentRoute.isNullOrBlank().not()) {
                    lastEmittedAnalyticsSurfaceName = null
                }
                return@LaunchedEffect
            }
            if (lastEmittedAnalyticsSurfaceName == visitedSurface.name) {
                return@LaunchedEffect
            }
            lastEmittedAnalyticsSurfaceName = visitedSurface.name
            val event = if (visitedSurface == AnalyticsSurface.SIGNIN_AFTER_REVIEW_PROMPT) {
                AnalyticsEvent.ScreenViewed(
                    screen = visitedSurface,
                    reviewPromptConfigVersion = guestSignInAfterReviewPromptUiState.reviewPromptConfigVersion
                )
            } else {
                AnalyticsEvent.ScreenViewed(screen = visitedSurface)
            }
            appGraph.analytics.track(event = event)
            AnalyticsStyleEntryPoint.entries.firstOrNull { it.screen == visitedSurface }?.let { setting ->
                appGraph.analytics.track(AnalyticsEvent.StyleSettingsOpened(setting))
            }
        }

        LaunchedEffect(
            guestSignInAfterReviewPromptContext,
            cloudSettings.cloudState,
            isAppResumed
        ) {
            if (isAppResumed.not()) {
                return@LaunchedEffect
            }

            appGraph.guestSignInAfterReviewPromptController.updateAppContext(
                context = guestSignInAfterReviewPromptContext
            )
        }

        LaunchedEffect(feedbackPromptContext) {
            appGraph.feedbackPromptController.updateAppContext(context = feedbackPromptContext)
        }

        LaunchedEffect(shouldHideNavigationSuite) {
            if (shouldHideNavigationSuite) {
                if (navigationSuiteState.targetValue != NavigationSuiteScaffoldValue.Hidden) {
                    navigationSuiteState.snapTo(targetValue = NavigationSuiteScaffoldValue.Hidden)
                }
                return@LaunchedEffect
            }

            if (navigationSuiteState.targetValue != NavigationSuiteScaffoldValue.Visible) {
                navigationSuiteState.show()
            }
        }

        LaunchedEffect(canRunImmediateAutoSync, cloudSettings.linkedUserId, pendingPostAuthSyncId, isAppResumed) {
            if (!canRunImmediateAutoSync) return@LaunchedEffect
            pendingPostAuthSyncId?.let { requestId ->
                if (!isAppResumed) return@LaunchedEffect
                hasTriggeredLaunchAutoSync = true
                appGraph.autoSyncController.resumePostAuthSync(
                    syncRepository = appGraph.syncRepository,
                    requestId = requestId,
                    currentTimeMillis = System.currentTimeMillis()
                )
                return@LaunchedEffect
            }
            if (hasTriggeredLaunchAutoSync) return@LaunchedEffect
            hasTriggeredLaunchAutoSync = true
            appGraph.autoSyncController.triggerImmediateAutoSync(
                source = AutoSyncSource.APP_LAUNCH,
                currentTimeMillis = System.currentTimeMillis(),
                shouldExtendPolling = true,
                allowsVisibleChangeMessage = true
            )
        }

        LaunchedEffect(
            canRefreshCloudAccountContext,
            hasTriggeredLaunchAccountContextRefresh
        ) {
            if (hasTriggeredLaunchAccountContextRefresh || canRefreshCloudAccountContext.not()) {
                return@LaunchedEffect
            }

            hasTriggeredLaunchAccountContextRefresh = true
            appGraph.refreshAccountContextInBackground(source = "app_launch")
        }

        if (isAppResumed && canRunBackgroundSync && progressContextRefreshPending) {
            SideEffect {
                progressContextRefreshPending = false
                appGraph.progressContextRefreshController.refreshIfInvalidated(
                    visibleScreen = currentVisibleAppScreen
                )
            }
        }

        DisposableEffect(lifecycleOwner) {
            val observer = LifecycleEventObserver { _, event ->
                when (event) {
                    Lifecycle.Event.ON_RESUME -> {
                        isAppResumed = true
                        appGraph.stylePreview.refresh()
                        if (currentCanRefreshCloudAccountContext) {
                            appGraph.refreshAccountContextInBackground(source = "app_foreground")
                            appGraph.saveAppLocaleInBackground(source = "app_foreground")
                        }
                        progressContextRefreshPending = true
                        appGraph.reviewNotificationsManager.reconcileCurrentWorkspaceReviewNotifications(
                            trigger = ReviewNotificationsReconcileTrigger.APP_ACTIVE,
                            nowMillis = System.currentTimeMillis()
                        )
                        appGraph.strictRemindersManager.reconcileStrictReminders(
                            trigger = StrictRemindersReconcileTrigger.APP_ACTIVE,
                            nowMillis = System.currentTimeMillis()
                        )
                        if (currentCanRunImmediateAutoSync) {
                            appGraph.autoSyncController.triggerImmediateAutoSync(
                                source = AutoSyncSource.APP_FOREGROUND,
                                currentTimeMillis = System.currentTimeMillis(),
                                shouldExtendPolling = true,
                                allowsVisibleChangeMessage = true
                            )
                        }
                    }

                    Lifecycle.Event.ON_PAUSE -> {
                        isAppResumed = false
                    }

                    Lifecycle.Event.ON_STOP -> {
                        appGraph.reviewNotificationsManager.reconcileCurrentWorkspaceReviewNotifications(
                            trigger = ReviewNotificationsReconcileTrigger.APP_BACKGROUND,
                            nowMillis = System.currentTimeMillis()
                        )
                        appGraph.strictRemindersManager.reconcileStrictReminders(
                            trigger = StrictRemindersReconcileTrigger.APP_BACKGROUND,
                            nowMillis = System.currentTimeMillis()
                        )
                    }

                    else -> Unit
                }
            }

            lifecycleOwner.lifecycle.addObserver(observer)
            onDispose {
                lifecycleOwner.lifecycle.removeObserver(observer)
            }
        }

        DisposableEffect(applicationContext, isAppResumed) {
            if (isAppResumed.not()) {
                onDispose {}
            } else {
                val receiver = object : BroadcastReceiver() {
                    override fun onReceive(context: Context?, intent: Intent?) {
                        if (isProgressContextRefreshBroadcastAction(action = intent?.action)) {
                            progressContextRefreshPending = true
                        }
                    }
                }
                val intentFilter = IntentFilter().apply {
                    addAction(Intent.ACTION_DATE_CHANGED)
                    addAction(Intent.ACTION_TIME_CHANGED)
                    addAction(Intent.ACTION_TIMEZONE_CHANGED)
                }

                ContextCompat.registerReceiver(
                    applicationContext,
                    receiver,
                    intentFilter,
                    ContextCompat.RECEIVER_NOT_EXPORTED
                )

                onDispose {
                    applicationContext.unregisterReceiver(receiver)
                }
            }
        }

        LaunchedEffect(appGraph.cloudAccountRepository) {
            appGraph.cloudAccountRepository.resumePendingAccountDeletionIfNeeded()
        }

        LaunchedEffect(
            isAppResumed,
            cloudSettings.cloudState,
            syncStatusSnapshot.status is SyncStatus.Blocked,
            accountDeletionState,
            currentDestination.route,
            pollingResetAtMillis
        ) {
            if (
                isAppResumed.not() || shouldRunForegroundSyncPolling(
                    cloudState = cloudSettings.cloudState,
                    accountDeletionState = accountDeletionState,
                    destination = currentDestination,
                    syncStatus = syncStatusSnapshot.status
                ).not()
            ) {
                return@LaunchedEffect
            }

            while (true) {
                delay(foregroundSyncPollingIntervalMillis(destination = currentDestination))
                runCatching {
                    appGraph.syncRepository.syncNow()
                }.onSuccess {
                    appGraph.syncFailureAnalyticsReporter.reportSuccess()
                }.onFailure { error ->
                    if (error !is CancellationException) {
                        // This loop polls every 15 s on Review and Library. Reporting through the
                        // shared gate makes an offline stretch cost one `sync_failed`, not one per
                        // poll, so the event keeps measuring failure incidence.
                        appGraph.syncFailureAnalyticsReporter.reportFailure(
                            reason = analyticsSyncFailureReason(error = error)
                        )
                    }
                }
            }
        }

        NavigationSuiteScaffold(
            // Publishes Compose test tags as accessibility resource ids so UiAutomator-driven
            // flows, such as the baseline profile generator, can reuse the same tags.
            modifier = Modifier.semantics { testTagsAsResourceId = true },
            state = navigationSuiteState,
            navigationSuiteType = navigationSuiteType,
            navigationItems = {
                val colorScheme = MaterialTheme.colorScheme
                val selectedLabelColor = when (effectiveAppearance) {
                    FlashcardsAppearance.DARK -> colorScheme.secondary
                    FlashcardsAppearance.LIGHT -> colorScheme.onSurface
                }
                val itemColors = if (
                    effectiveAppearance == FlashcardsAppearance.DARK &&
                    colorScheme.primary != FlashcardsOrange
                ) {
                    val indicatorColor = colorScheme.primary.copy(alpha = 0.18f).compositeOver(colorScheme.outline)
                    ShortNavigationBarItemDefaults.colors(
                        selectedIconColor = accentContentColor(indicatorColor, null),
                        selectedIndicatorColor = indicatorColor
                    )
                } else {
                    null
                }
                topLevelDestinations.forEach { destination ->
                    val isSelected = currentDestination.route == destination.route
                    val label = stringResource(destination.labelResId)
                    val destinationBadge: (@Composable () -> Unit)? = when {
                        destination == ReviewDestination && !isSelected && reviewDueBadgeCount > 0 -> {
                            {
                                ReviewDueBadge(count = reviewDueBadgeCount)
                            }
                        }
                        destination == SettingsDestination && settingsAttentionSummary.settingsTabCount > 0 -> {
                            {
                                SettingsAttentionBadge(count = settingsAttentionSummary.settingsTabCount)
                            }
                        }
                        else -> null
                    }

                    NavigationSuiteItem(
                        navigationSuiteType = navigationSuiteType,
                        selected = isSelected,
                        onClick = {
                            trackNavigationSelection(
                                analytics = appGraph.analytics,
                                sourceEntry = navController.currentBackStackEntry,
                                destination = destination,
                                entryPoint = if (isBottomNavigation) {
                                    AnalyticsNavigationEntryPoint.TAB_BAR
                                } else {
                                    AnalyticsNavigationEntryPoint.SIDEBAR
                                }
                            )
                            if (!isSelected && canRunImmediateAutoSync) {
                                if (destination == ReviewDestination) {
                                    appGraph.autoSyncController.triggerImmediateAutoSync(
                                        source = AutoSyncSource.REVIEW_TAB_SELECTED,
                                        currentTimeMillis = System.currentTimeMillis(),
                                        shouldExtendPolling = true,
                                        allowsVisibleChangeMessage = true
                                    )
                                }
                                if (destination == LibraryDestination) {
                                    appGraph.autoSyncController.triggerImmediateAutoSync(
                                        source = AutoSyncSource.LIBRARY_TAB_SELECTED,
                                        currentTimeMillis = System.currentTimeMillis(),
                                        shouldExtendPolling = true,
                                        allowsVisibleChangeMessage = true
                                    )
                                }
                            }
                            navigateToTopLevelDestination(
                                navController = navController,
                                destination = destination
                            )
                        },
                        modifier = Modifier.testTag(destination.testTag),
                        icon = {
                            Icon(
                                painter = painterResource(
                                    id = if (isSelected) destination.selectedIconResId else destination.iconResId
                                ),
                                contentDescription = null
                            )
                        },
                        label = {
                            Text(
                                text = label,
                                color = if (isSelected) selectedLabelColor else colorScheme.onSurfaceVariant
                            )
                        },
                        badge = destinationBadge,
                        colors = itemColors
                    )
                }
            }
        ) {
            Box(modifier = Modifier.fillMaxSize()) {
                // Keep impressions outside the saved tab stack and snapshot their values before disposal.
                val chatAnalytics = if (currentRoute == AiDestination.route) {
                    val consentReported = rememberSaveable(stateSaver = autoSaver<Boolean>()) { mutableStateOf(false) }
                    val suggestionsReported = rememberSaveable(stateSaver = autoSaver<Boolean>()) { mutableStateOf(false) }
                    remember(appGraph) { AiChatAnalytics(appGraph.analytics, consentReported, suggestionsReported) }
                } else null
                val studyResult = currentBackStackEntry?.takeIf { currentRoute == AiDestination.route }?.let { entry ->
                    val chat = sharedAiViewModel(appGraph, entry)
                    DisposableEffect(chat) {
                        onDispose { chat.clearStudyResult() }
                    }
                    val current by chat.studyResult.collectAsStateWithLifecycle()
                    current?.takeIf(chat::isCurrentStudyResult)?.let { result ->
                        // A confirmed hint stays tappable if the lazy list recycles its row.
                        val confirmedHint = remember(result) { mutableStateOf<AnalyticsPaywallPresentation?>(null) }
                        AiStudyResultContent(result) {
                            ChatStudyResult(
                                appGraph = appGraph,
                                chat = chat,
                                result = result,
                                confirmedHint = confirmedHint,
                                canOffer = style.isFree && isAppResumed && !guestSignInAfterReviewPromptContext.isAppModalActive &&
                                    !guestSignInAfterReviewPromptUiState.isVisible && !appGraph.reviewPaywallScheduler.isStoreReviewInProgress
                            )
                        }
                    }
                }
                SideEffect { appGraph.reviewPaywallScheduler.hasCurrentChatResult = studyResult != null }
                CompositionLocalProvider(
                    LocalSettingsStyles provides settingsStyle,
                    LocalAiStudyResult provides studyResult,
                    LocalAiChatAnalytics provides chatAnalytics
                ) {
                    AppNavHost(
                        appGraph = appGraph,
                        navController = navController,
                        reviewReactionLottieConfigurationStore = reviewReactionLottieConfigurationStore,
                        reviewReactionAnimationsEnabled = effectiveReviewReactionAnimationsEnabled,
                        isPowerSaveMode = isPowerSaveMode,
                        appNotificationTapRequest = appNotificationTapRequest,
                        consumeAppNotificationTap = consumeAppNotificationTap,
                        reviewWidgetTapState = reviewWidgetTapState,
                        consumeReviewWidgetTap = consumeReviewWidgetTap,
                        premiumPresenter = premiumPresenter
                    )
                }
                SnackbarHost(
                    hostState = snackbarHostState,
                    modifier = Modifier
                        .align(alignment = Alignment.BottomCenter)
                        .padding(horizontal = 16.dp, vertical = 24.dp)
                ) { snackbarData ->
                    Snackbar(
                        snackbarData = snackbarData,
                        modifier = Modifier.testTag(appSnackbarTag)
                    )
                }
                AccountDeletionBlockingSurface(
                    accountDeletionState = accountDeletionState,
                    onShowTechnicalDetails = { technicalDetails, reportId ->
                        appGraph.showTechnicalErrorDialog(
                            source = "account_deletion",
                            reportId = reportId,
                            title = technicalErrorDialogTitle,
                            message = technicalErrorDialogMessage,
                            technicalDetails = technicalDetails
                        )
                    },
                    onRetryDeletion = {
                        appGraph.cloudAccountRepository.retryPendingAccountDeletion()
                    }
                )
                val signInChat = currentBackStackEntry?.takeIf {
                    it.destination.route == AiDestination.route && premiumPresenter.reason is PremiumReason.AiLimit
                }?.let { sharedAiViewModel(appGraph, it) }
                PremiumPresentationHost(
                    presenter = premiumPresenter,
                    appGraph = appGraph,
                    cloudSettings = cloudSettings,
                    accountPreferences = accountPreferences,
                    analyticsSurface = routeSurface,
                    onOpenSignIn = {
                        if (signInChat == null) {
                            appGraph.appMessageBus.showMessage(
                                applicationContext.getString(com.flashcardsopensourceapp.feature.ai.R.string.ai_draft_recovery_failed)
                            )
                        } else {
                            navController.navigateToAiSignIn(signInChat)
                        }
                    }
                )
                if (isGuestSignInAfterReviewPromptShown) {
                    GuestSignInAfterReviewPromptDialog(
                        onSignIn = {
                            appGraph.guestSignInAfterReviewPromptController.acceptPrompt()
                            // The prompt belongs to the review flow, so `review` is its origin no
                            // matter which tab the dialog happened to be drawn over.
                            navController.navigate(
                                route = SettingsAccountSignInEmailDestination.createRoute(
                                    origin = AnalyticsSurface.REVIEW
                                )
                            )
                        },
                        onLater = {
                            appGraph.guestSignInAfterReviewPromptController.dismissForLater()
                        }
                    )
                }
                if (
                    feedbackPromptUiState.isVisible &&
                    feedbackPromptContext.isAppResumed &&
                    feedbackPromptContext.isAuthFlowActive.not() &&
                    feedbackPromptContext.isAppModalActive.not()
                ) {
                    FeedbackPromptDialog(
                        uiState = feedbackPromptUiState,
                        onMessageChange = appGraph.feedbackPromptController::updateMessage,
                        onShown = appGraph.feedbackPromptController::markVisibleDialogShown,
                        onSubmit = appGraph.feedbackPromptController::submit,
                        onDismiss = appGraph.feedbackPromptController::dismiss
                    )
                }
                AppTechnicalErrorDialogHost(
                    error = displayedTechnicalError,
                    onDismiss = dismissDisplayedTechnicalError
                )
            }
        }
    }
}
}

@Composable
private fun ChatStudyResult(
    appGraph: AppGraph,
    chat: AiViewModel,
    result: AiChatStudyResult,
    confirmedHint: MutableState<AnalyticsPaywallPresentation?>,
    canOffer: Boolean
) {
    val scheduler = appGraph.reviewPaywallScheduler
    val count = result.run.createdCardCount
    fun isCurrent(): Boolean = chat.isCurrentStudyResult(result)

    var inView by remember(result) { mutableStateOf(false) }
    Column(
        modifier = Modifier.onVisibilityChanged(minFractionVisible = 0.1f) { inView = it },
        verticalArrangement = Arrangement.spacedBy(4.dp)
    ) {
        StudyResultActions(count) {
            if (isCurrent()) {
                appGraph.analytics.track(AnalyticsEvent.ChatReviewRequested)
                chat.clearStudyResult()
                appGraph.appHandoffCoordinator.requestStudyReview(result.scope)
            }
        }

        val window = LocalWindowInfo.current
        if (!canOffer || !inView || !window.isWindowFocused || BuildConfig.BUILD_TYPE == "marketingScreenshot") return@Column
        val usageFlow = remember(chat, result) { chat.studyUsage(result) }
        val liveUsage by usageFlow.collectAsStateWithLifecycle(initialValue = null)
        val usage = liveUsage?.takeIf { it.monthEndsAtMillis > System.currentTimeMillis() }
            ?: appGraph.premiumAiUsage.cachedUsage(result.scope.workspaceId) ?: return@Column
        val limit = usage.premiumAiMonthlyMessages ?: return@Column
        if (limit <= 0 || usage.entitlement?.isFreeForAutomaticOffer() == false) return@Column
        var hint by remember(result) { mutableStateOf<ReservedOffer?>(null) }
        fun discardHint() {
            val candidate = hint ?: return
            hint = null
            scheduler.release(candidate)
        }
        if (confirmedHint.value == null) {
            DisposableEffect(result) {
                var active = true
                scheduler.prepareChatHint(count, { active && inView && window.isWindowFocused && isCurrent() }) { hint = it }
                onDispose {
                    active = false
                    discardHint()
                }
            }
            val candidate = hint ?: return@Column
            LaunchedEffect(candidate) {
                candidate.awaitExpiry()
                if (hint === candidate) discardHint()
            }
        }
        val offer = confirmedHint.value ?: hint?.presentation ?: return@Column
        var visible by remember(offer) { mutableStateOf(false) }
        fun confirmHint(): Boolean {
            if (!isCurrent() || !window.isWindowFocused || !inView) return false
            if (confirmedHint.value == offer) return true
            val candidate = hint ?: return false
            if (candidate.presentation != offer) return false
            if (!scheduler.recordHintShown(candidate)) {
                discardHint()
                return false
            }
            hint = null
            confirmedHint.value = offer
            appGraph.analytics.track(AnalyticsEvent.PaywallHintShown(offer.id, offer.contentVersion, count, AnalyticsSurface.AI))
            return true
        }
        LaunchedEffect(visible, offer) {
            if (visible) {
                withFrameNanos { }
                if (visible) confirmHint()
            }
        }
        StudyPremiumHint(
            limit = limit,
            modifier = Modifier.onVisibilityChanged(minFractionVisible = 0.9f) { visible = it }
        ) {
            if (appGraph.premiumPresenter.reason == null && confirmHint()) {
                appGraph.analytics.track(AnalyticsEvent.PaywallHintTapped(offer))
                appGraph.premiumPresenter.showOffer(offer)
                confirmedHint.value = null
            }
        }
    }
}

@Composable
internal fun StudyResultActions(count: Int, onReview: () -> Unit) {
    Text(pluralStringResource(AiR.plurals.ai_cards_ready, count, count), modifier = Modifier.testTag("ai_cards_ready"))
    Button(onClick = onReview, modifier = Modifier.testTag("ai_start_review")) {
        Text(stringResource(AiR.string.ai_start_review))
    }
}

@Composable
internal fun StudyPremiumHint(limit: Int, modifier: Modifier, onClick: () -> Unit) {
    TextButton(onClick = onClick, modifier = Modifier.testTag("ai_premium_hint").then(modifier)) {
        Text(pluralStringResource(AiR.plurals.ai_premium_monthly_messages, limit, limit))
    }
}

@Composable
internal fun FlashcardsAppLoadingScreen() {
    FlashcardsTheme {
        StartupLoadingScreen(guestTransferStage = null)
    }
}

@Composable
private fun ReviewDueBadge(count: Int) {
    val badgeContentDescription: String = pluralStringResource(
        SettingsR.plurals.settings_workspace_deck_due_summary,
        count,
        count
    )
    val locale: Locale = LocalConfiguration.current.locales[0]
    val countFormatter: NumberFormat = remember(locale) {
        NumberFormat.getIntegerInstance(locale)
    }
    Badge(
        modifier = Modifier.clearAndSetSemantics {
            testTag = reviewDueBadgeTag
            contentDescription = badgeContentDescription
        },
        containerColor = MaterialTheme.colorScheme.error,
        contentColor = MaterialTheme.colorScheme.onError
    ) {
        Text(text = countFormatter.format(count))
    }
}

private fun shouldRefreshCloudAccountContext(
    cloudState: CloudAccountState,
    accountDeletionState: AccountDeletionState
): Boolean {
    return accountDeletionState == AccountDeletionState.Hidden &&
        (cloudState == CloudAccountState.LINKED || cloudState == CloudAccountState.GUEST)
}

private fun isProgressContextRefreshBroadcastAction(action: String?): Boolean {
    return when (action) {
        Intent.ACTION_DATE_CHANGED,
        Intent.ACTION_TIME_CHANGED,
        Intent.ACTION_TIMEZONE_CHANGED -> true

        else -> false
    }
}

private fun isGuestSignInAfterReviewPromptAuthRoute(route: String?): Boolean {
    return route?.isWithinRoutePrefix(routePrefix = SettingsAccountSignInEmailDestination.routePrefix) == true
}

private fun isGuestSignInAfterReviewPromptModalActive(
    accountDeletionState: AccountDeletionState,
    isFeedbackPromptVisible: Boolean,
    isTechnicalErrorVisible: Boolean
): Boolean {
    return accountDeletionState != AccountDeletionState.Hidden ||
        isFeedbackPromptVisible ||
        isTechnicalErrorVisible
}

private fun isFeedbackPromptAuthRoute(route: String?): Boolean {
    return route?.isWithinRoutePrefix(routePrefix = SettingsAccountSignInEmailDestination.routePrefix) == true
}

private fun isFeedbackPromptModalActive(
    accountDeletionState: AccountDeletionState,
    isGuestSignInAfterReviewPromptVisible: Boolean,
    isTechnicalErrorVisible: Boolean
): Boolean {
    return accountDeletionState != AccountDeletionState.Hidden ||
        isGuestSignInAfterReviewPromptVisible ||
        isTechnicalErrorVisible
}

@Composable
private fun AppTechnicalErrorDialogHost(
    error: AppTechnicalError?,
    onDismiss: () -> Unit
) {
    val activeError = error ?: return
    AppTechnicalErrorDialog(
        error = activeError,
        showDetailsLabel = stringResource(id = R.string.technical_error_dialog_show_details),
        hideDetailsLabel = stringResource(id = R.string.technical_error_dialog_hide_details),
        dismissLabel = stringResource(id = R.string.technical_error_dialog_close),
        onDismiss = onDismiss
    )
}

@Composable
private fun StartupLoadingScreen(guestTransferStage: CloudGuestTransferStage?) {
    Surface(
        modifier = Modifier
            .fillMaxSize()
            .testTag(startupLoadingTag)
    ) {
        Box(
            modifier = Modifier.fillMaxSize(),
            contentAlignment = Alignment.Center
        ) {
            if (guestTransferStage == null) CircularProgressIndicator() else GuestTransferProgress(guestTransferStage)
        }
    }
}

@Composable
private fun GuestTransferProgress(stage: CloudGuestTransferStage) {
    val label = when (stage) {
        CloudGuestTransferStage.SYNCING_GUEST -> R.string.guest_transfer_syncing
        CloudGuestTransferStage.TRANSFERRING -> R.string.guest_transfer_transferring
        CloudGuestTransferStage.LOADING_WORKSPACE -> R.string.guest_transfer_loading
    }
    Column(
        modifier = Modifier.padding(24.dp).testTag("guest_transfer_progress"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(16.dp)
    ) {
        CircularProgressIndicator()
        Text(
            text = stringResource(label),
            modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            style = MaterialTheme.typography.titleMedium
        )
    }
}

@Composable
private fun StartupErrorScreen(
    technicalDetails: String,
    onShowTechnicalDetails: (String) -> Unit,
    onRetry: () -> Unit
) {
    Surface(
        modifier = Modifier
            .fillMaxSize()
            .testTag(startupErrorTag)
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(24.dp),
            contentAlignment = Alignment.Center
        ) {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(
                    modifier = Modifier.padding(20.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    Text(
                        text = stringResource(id = R.string.startup_error_title),
                        style = MaterialTheme.typography.titleLarge
                    )
                    Text(
                        text = stringResource(id = R.string.startup_error_message),
                        style = MaterialTheme.typography.bodyMedium
                    )
                    if (technicalDetails.isNotBlank()) {
                        OutlinedButton(onClick = { onShowTechnicalDetails(technicalDetails) }) {
                            Text(text = stringResource(id = R.string.technical_error_dialog_show_details))
                        }
                    }
                    Button(onClick = onRetry) {
                        Text(text = stringResource(id = R.string.startup_error_retry))
                    }
                }
            }
        }
    }
}

@Composable
internal fun AccountDeletionBlockingSurface(
    accountDeletionState: AccountDeletionState,
    onShowTechnicalDetails: (String, String) -> Unit,
    onRetryDeletion: suspend () -> Unit
) {
    if (accountDeletionState == AccountDeletionState.Hidden) {
        return
    }

    val coroutineScope = rememberCoroutineScope()

    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.scrim.copy(alpha = 0.82f))
    ) {
        Surface(
            color = MaterialTheme.colorScheme.surface,
            shape = MaterialTheme.shapes.extraLarge,
            tonalElevation = 6.dp,
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 24.dp)
                .statusBarsPadding()
        ) {
            Column(
                verticalArrangement = Arrangement.spacedBy(16.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(24.dp)
            ) {
                Text(
                    text = stringResource(id = R.string.account_deletion_blocking_title),
                    style = MaterialTheme.typography.headlineSmall
                )
                when (accountDeletionState) {
                    AccountDeletionState.Hidden -> Unit
                    AccountDeletionState.InProgress -> {
                        CircularProgressIndicator()
                        Text(
                            text = stringResource(id = R.string.account_deletion_in_progress_message),
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                    is AccountDeletionState.Failed -> {
                        val technicalDetails = renderTechnicalErrorDetails(
                            errorType = "AccountDeletionState.Failed",
                            message = accountDeletionState.message
                        )
                        Text(
                            text = stringResource(id = R.string.account_deletion_failed_message),
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                        OutlinedButton(
                            onClick = {
                                onShowTechnicalDetails(
                                    technicalDetails,
                                    accountDeletionState.technicalDetailsReportId
                                )
                            },
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag(accountDeletionBlockingTechnicalDetailsTag)
                        ) {
                            Text(stringResource(id = R.string.technical_error_dialog_show_details))
                        }
                        Button(
                            onClick = {
                                coroutineScope.launch {
                                    onRetryDeletion()
                                }
                            },
                            enabled = true,
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Text(stringResource(id = R.string.account_deletion_retry))
                        }
                    }
                }
            }
        }
    }
}
