package com.flashcardsopensourceapp.app.navigation.settings

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.NavBackStackEntry
import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import com.flashcardsopensourceapp.app.R
import com.flashcardsopensourceapp.app.analytics.trackFriendInvitationDialogDismissed
import com.flashcardsopensourceapp.app.analytics.trackFriendInvitationDialogShown
import com.flashcardsopensourceapp.app.di.AppGraph
import com.flashcardsopensourceapp.app.navigation.ai.AiChatCustomInstructionsDestination
import com.flashcardsopensourceapp.app.premium.PremiumPresenter
import com.flashcardsopensourceapp.app.premium.StylePreviewState
import com.flashcardsopensourceapp.app.premium.StyleSelection
import com.flashcardsopensourceapp.app.premium.premiumPresentation
import com.flashcardsopensourceapp.app.navigation.AppPackageInfo
import com.flashcardsopensourceapp.app.navigation.SettingsDestination
import com.flashcardsopensourceapp.app.navigation.rememberRouteBackStackEntry
import com.flashcardsopensourceapp.app.notifications.loadNotificationDiagnosticsUiState
import com.flashcardsopensourceapp.app.store.googlePlaySubscriptionManagementUrl
import com.flashcardsopensourceapp.app.premium.PremiumBillingActions
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallEntryPoint
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsStyleEntryPoint
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSubscriptionManagementDestination
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.core.ui.AppTechnicalError
import com.flashcardsopensourceapp.core.ui.bidiWrap
import com.flashcardsopensourceapp.core.ui.currentResourceLocale
import com.flashcardsopensourceapp.core.ui.makeAppTechnicalError
import com.flashcardsopensourceapp.data.local.ai.diagnostics.AiChatDiagnosticsLogger
import com.flashcardsopensourceapp.data.local.model.cloud.hasPremiumAccess
import com.flashcardsopensourceapp.data.local.model.cloud.hasStyleAccess
import com.flashcardsopensourceapp.feature.friendinvite.FriendInvitationDialog
import com.flashcardsopensourceapp.feature.friendinvite.FriendInvitationShareEffect
import com.flashcardsopensourceapp.feature.friendinvite.FriendInvitationViewModel
import com.flashcardsopensourceapp.feature.friendinvite.createFriendInvitationViewModelFactory
import com.flashcardsopensourceapp.feature.review.R as ReviewR
import com.flashcardsopensourceapp.feature.review.reaction.TestAnimationsRoute
import com.flashcardsopensourceapp.feature.review.reaction.testAnimationCount
import com.flashcardsopensourceapp.feature.settings.LocalSettingsStyles
import com.flashcardsopensourceapp.feature.settings.R as SettingsR
import com.flashcardsopensourceapp.feature.settings.SettingsFriendInviteAvailability
import com.flashcardsopensourceapp.feature.settings.OfflineMediaRoute
import com.flashcardsopensourceapp.feature.settings.SettingsRoute
import com.flashcardsopensourceapp.feature.settings.SettingsSchedulingSection
import com.flashcardsopensourceapp.feature.settings.SettingsStylePreviewPanel
import com.flashcardsopensourceapp.feature.settings.SettingsStyleUiState
import com.flashcardsopensourceapp.feature.settings.SettingsViewModel
import com.flashcardsopensourceapp.feature.settings.TestReviewPromptPreview
import com.flashcardsopensourceapp.feature.settings.TestSettingsRoute
import com.flashcardsopensourceapp.feature.settings.ai.AiChatSuggestionsRoute
import com.flashcardsopensourceapp.feature.settings.ai.OwnOpenAiKeyRoute
import com.flashcardsopensourceapp.feature.settings.ai.OwnOpenAiKeyViewModel
import com.flashcardsopensourceapp.feature.settings.ai.createOwnOpenAiKeyViewModelFactory
import com.flashcardsopensourceapp.feature.settings.appicon.AppIconRoute
import com.flashcardsopensourceapp.feature.settings.appicon.appIconLabel
import com.flashcardsopensourceapp.feature.settings.createSettingsViewModelFactory
import com.flashcardsopensourceapp.feature.settings.device.DeviceDiagnosticsRoute
import com.flashcardsopensourceapp.feature.settings.device.createDeviceDiagnosticsViewModelFactory
import com.flashcardsopensourceapp.feature.settings.feedback.FeedbackSettingsRoute
import com.flashcardsopensourceapp.feature.settings.language.LanguageSettingsRoute
import com.flashcardsopensourceapp.feature.settings.leaderboard.LeaderboardParticipationRoute
import com.flashcardsopensourceapp.feature.settings.leaderboard.createLeaderboardParticipationViewModelFactory
import com.flashcardsopensourceapp.feature.settings.localSyncDiagnostics.LocalSyncDiagnosticsRoute
import com.flashcardsopensourceapp.feature.settings.localSyncDiagnostics.LocalSyncDiagnosticsViewModel
import com.flashcardsopensourceapp.feature.settings.localSyncDiagnostics.createLocalSyncDiagnosticsViewModelFactory
import com.flashcardsopensourceapp.feature.settings.notifications.NotificationDiagnosticsRoute
import com.flashcardsopensourceapp.feature.settings.notifications.NotificationDiagnosticsUiState
import com.flashcardsopensourceapp.feature.settings.openExternalUrl
import com.flashcardsopensourceapp.feature.settings.privacy.ProductAnalyticsRoute
import com.flashcardsopensourceapp.feature.settings.review.OnboardingGuideSettings
import com.flashcardsopensourceapp.feature.settings.review.OnboardingGuideSettingsScreen
import com.flashcardsopensourceapp.feature.settings.review.ReviewAnimationsRoute
import com.flashcardsopensourceapp.feature.settings.settingsInviteFriendDisplayNameFieldTag
import com.flashcardsopensourceapp.feature.settings.shareFlashcardsApp
import com.flashcardsopensourceapp.feature.settings.subscription.SubscriptionRoute
import com.flashcardsopensourceapp.feature.settings.subscription.SubscriptionViewModel
import com.flashcardsopensourceapp.feature.settings.subscription.createSubscriptionViewModelFactory
import com.flashcardsopensourceapp.feature.settings.theme.themeChoiceLabel
import com.flashcardsopensourceapp.feature.settings.workspace.current.CurrentWorkspaceRoute
import com.flashcardsopensourceapp.feature.settings.workspace.current.createCurrentWorkspaceViewModelFactory
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import org.xmlpull.v1.XmlPullParser

internal fun NavGraphBuilder.registerSettingsRootDestinations(
    appGraph: AppGraph,
    navController: NavHostController,
    packageInfo: AppPackageInfo,
    coroutineScope: CoroutineScope,
    isPowerSaveModeState: State<Boolean>,
    premiumPresenter: PremiumPresenter
) {
    fun openPremiumOffer() {
        val presentation = premiumPresentation(AnalyticsPaywallEntryPoint.SUBSCRIPTION_SETTINGS)
        appGraph.analytics.track(AnalyticsEvent.PremiumSettingsTapped(presentation))
        premiumPresenter.showOffer(presentation)
    }

    composable(route = SettingsDestination.route) { backStackEntry ->
        val context = LocalContext.current
        val settingsRootBackStackEntry = settingsRootBackStackEntry(
            navController = navController,
            currentBackStackEntry = backStackEntry
        ) ?: return@composable
        val settingsViewModel = settingsRootViewModel(appGraph, settingsRootBackStackEntry)
        val friendInvitationViewModel = viewModel<FriendInvitationViewModel>(
            viewModelStoreOwner = settingsRootBackStackEntry,
            factory = createFriendInvitationViewModelFactory(
                cloudAccountRepository = appGraph.cloudAccountRepository
            )
        )
        val subscriptionViewModel = settingsSubscriptionViewModel(
            appGraph = appGraph,
            settingsRootBackStackEntry = settingsRootBackStackEntry
        )
        val uiState by settingsViewModel.uiState.collectAsStateWithLifecycle()
        val subscriptionUiState by subscriptionViewModel.uiState.collectAsStateWithLifecycle()
        val style = appGraph.stylePreview.state.collectAsStateWithLifecycle().value
        val styles = LocalSettingsStyles.current
        val balance = if (style.owner != null && hasPremiumAccess(style.entitlement)) {
            key(style.owner, style.entitlement) { premiumMessageBalance(appGraph) }
        } else {
            null
        }
        val friendInvitationUiState by friendInvitationViewModel.uiState.collectAsStateWithLifecycle()
        var isFriendInvitationDialogVisible by rememberSaveable { mutableStateOf(false) }
        val shareUrl: String = stringResource(
            id = com.flashcardsopensourceapp.feature.settings.R.string.flashcards_share_url
        )
        val shareChooserTitle: String = stringResource(
            id = com.flashcardsopensourceapp.feature.settings.R.string.settings_share_app_chooser_title
        )
        val shareText: String = stringResource(
            id = com.flashcardsopensourceapp.feature.settings.R.string.settings_share_app_text
        )
        val googlePlayUrl: String = stringResource(
            id = com.flashcardsopensourceapp.feature.settings.R.string.flashcards_google_play_url
        )

        LaunchedEffect(settingsViewModel) {
            settingsViewModel.refreshAccountContextAsync()
        }

        FriendInvitationShareEffect(
            uiState = friendInvitationUiState,
            onFriendInvitationShared = friendInvitationViewModel::markFriendInvitationShared
        )

        SettingsRoute(
            uiState = uiState.copy(
                theme = style.theme ?: uiState.theme,
                reviewReactionAnimationsEnabled = style.reviewReactionAnimationsEnabled ?: uiState.reviewReactionAnimationsEnabled,
                aiChatComposerSuggestionsEnabled = style.aiChatComposerSuggestionsEnabled ?: uiState.aiChatComposerSuggestionsEnabled
            ),
            subscriptionUiState = if (balance == null) subscriptionUiState else {
                subscriptionUiState.copy(statusText = subscriptionUiState.statusText + "\n" + balance)
            },
            onOpenSubscription = {
                if (styles.isFree || styles.stylesOnly) {
                    openPremiumOffer()
                } else {
                    navController.navigate(route = SettingsSubscriptionDestination.route)
                }
            },
            onOpenFriendInvite = {
                when (uiState.friendInviteAvailability) {
                    SettingsFriendInviteAvailability.AVAILABLE -> {
                        friendInvitationViewModel.clearFriendInvitationFailure()
                        isFriendInvitationDialogVisible = true
                        trackFriendInvitationDialogShown(analytics = appGraph.analytics)
                    }

                    SettingsFriendInviteAvailability.SIGN_IN_REQUIRED -> {
                        navController.navigate(
                            route = SettingsAccountSignInEmailDestination.createRoute(origin = AnalyticsSurface.SETTINGS)
                        )
                    }

                    SettingsFriendInviteAvailability.LOADING -> Unit
                }
            },
            onShareApp = {
                shareFlashcardsApp(
                    context = context,
                    shareUrl = shareUrl,
                    title = shareChooserTitle,
                    text = shareText
                )
            },
            onReviewApp = {
                openExternalUrl(context = context, url = googlePlayUrl)
            },
            onOpenAccountStatus = {
                navController.navigate(route = SettingsAccountStatusDestination.route)
            },
            onOpenCurrentWorkspace = {
                navController.navigate(route = SettingsCurrentWorkspaceDestination.route)
            },
            onOpenOfflineMedia = {
                navController.navigate(route = SettingsOfflineMediaDestination.route)
            },
            onOpenReviewReminders = {
                navController.navigate(route = SettingsNotificationsDestination.route)
            },
            onOpenTheme = {
                navController.navigate(route = SettingsThemeDestination.route)
            },
            onOpenAccentColor = {
                navController.navigate(route = SettingsAccentColorDestination.route)
            },
            onOpenReviewAnimations = {
                navController.navigate(route = SettingsReviewAnimationsDestination.route)
            },
            onOpenAiChatSuggestions = {
                navController.navigate(route = SettingsAiChatSuggestionsDestination.route)
            },
            onOpenAppIcon = {
                navController.navigate(route = SettingsAppIconDestination.route)
            },
            onOpenOwnOpenAiKey = {
                navController.navigate(route = SettingsOwnOpenAiKeyDestination.route)
            },
            onOpenLeaderboardParticipation = {
                navController.navigate(route = SettingsLeaderboardParticipationDestination.route)
            },
            onOpenFirstReviewOnboarding = {
                navController.navigate(route = SettingsFirstReviewOnboardingDestination.route)
            },
            onOpenFirstCardAdditionOnboarding = {
                navController.navigate(route = SettingsFirstCardAdditionOnboardingDestination.route)
            },
            onOpenProductAnalytics = {
                navController.navigate(route = SettingsProductAnalyticsDestination.route)
            },
            onOpenLanguage = {
                navController.navigate(route = SettingsLanguageDestination.route)
            },
            onOpenAccess = {
                navController.navigate(route = SettingsAccessDestination.route)
            },
            onOpenFeedback = {
                navController.navigate(route = SettingsFeedbackDestination.route)
            },
            onOpenLegal = {
                navController.navigate(route = SettingsAccountLegalDestination.route)
            },
            onOpenSupport = {
                navController.navigate(route = SettingsAccountSupportDestination.route)
            },
            onOpenOpenSource = {
                navController.navigate(route = SettingsAccountOpenSourceDestination.route)
            },
            onOpenScheduling = { section ->
                val route = when (section) {
                    SettingsSchedulingSection.LATER -> SettingsLaterDestination.route
                    SettingsSchedulingSection.PRACTICE -> SettingsPracticeDestination.route
                    SettingsSchedulingSection.WORKSPACE -> SettingsWorkspaceSchedulerDestination.route
                }
                navController.navigate(route = route)
            },
            onOpenAgentConnections = {
                navController.navigate(route = SettingsAccountAgentConnectionsDestination.route)
            },
            onOpenServer = {
                navController.navigate(route = SettingsAccountServerDestination.route)
            },
            onOpenDeviceDiagnostics = {
                navController.navigate(route = SettingsDeviceDestination.route)
            },
            onOpenResetStudyProgress = {
                navController.navigate(route = SettingsWorkspaceResetStudyProgressDestination.route)
            },
            onOpenDeleteCurrentWorkspace = {
                navController.navigate(route = SettingsWorkspaceDeleteCurrentDestination.route)
            },
            onOpenDeleteAccount = {
                navController.navigate(route = SettingsAccountDangerZoneDestination.route)
            },
            onOpenTest = {
                navController.navigate(route = SettingsTestDestination.route)
            }
        )

        if (isFriendInvitationDialogVisible) {
            FriendInvitationDialog(
                uiState = friendInvitationUiState,
                displayNameFieldTag = settingsInviteFriendDisplayNameFieldTag,
                onCreateFriendInvitation = friendInvitationViewModel::createFriendInvitation,
                onClearFriendInvitationFailure = friendInvitationViewModel::clearFriendInvitationFailure,
                // The single way this dialog closes — the dismiss button, a back press, a tap
                // outside, and the effect that closes it once an invitation is created all arrive
                // here — so the visit to `settings` resumes on every path out of it.
                onDismiss = {
                    isFriendInvitationDialogVisible = false
                    trackFriendInvitationDialogDismissed(
                        analytics = appGraph.analytics,
                        restoredSurface = AnalyticsSurface.SETTINGS
                    )
                }
            )
        }
    }

    composable(route = SettingsSubscriptionDestination.route) { backStackEntry ->
        val context = LocalContext.current
        val settingsRootBackStackEntry = settingsRootBackStackEntry(
            navController = navController,
            currentBackStackEntry = backStackEntry
        ) ?: return@composable
        val subscriptionViewModel = settingsSubscriptionViewModel(
            appGraph = appGraph,
            settingsRootBackStackEntry = settingsRootBackStackEntry
        )
        val uiState by subscriptionViewModel.uiState.collectAsStateWithLifecycle()

        SubscriptionRoute(
            uiState = uiState,
            onPreviewPremium = ::openPremiumOffer,
            billingActions = {
                PremiumBillingActions(
                    connector = appGraph.googlePlaySubscriptionConnector,
                    analyticsSurface = AnalyticsSurface.SETTINGS
                )
            },
            onManageSubscription = {
                openExternalUrl(
                    context = context,
                    url = googlePlaySubscriptionManagementUrl(packageName = context.packageName)
                )
                appGraph.analytics.track(
                    event = AnalyticsEvent.SubscriptionManagementOpened(
                        destination = AnalyticsSubscriptionManagementDestination.GOOGLE_PLAY,
                        screen = AnalyticsSurface.SETTINGS
                    )
                )
            },
            onBack = {
                navController.popBackStack()
            }
        )
    }

    composable(route = SettingsOfflineMediaDestination.route) {
        val media = appGraph.offlineMediaRepository
        val status by media.status.collectAsStateWithLifecycle()
        OfflineMediaRoute(
            status = status,
            generationFailedLabel = stringResource(ReviewR.string.review_media_processing_failed),
            onDownloadAll = media::downloadAll,
            onAllowCellular = media::setAllowCellular,
            onBack = { navController.popBackStack() }
        )
    }

    composable(route = SettingsReviewAnimationsDestination.route) { backStackEntry ->
        val settingsRootBackStackEntry = settingsRootBackStackEntry(
            navController = navController,
            currentBackStackEntry = backStackEntry
        ) ?: return@composable
        val settingsViewModel = settingsRootViewModel(appGraph, settingsRootBackStackEntry)
        val uiState by settingsViewModel.uiState.collectAsStateWithLifecycle()

        LaunchedEffect(settingsViewModel) {
            settingsViewModel.refreshAccountContextAsync()
        }

        val style = appGraph.stylePreview.state.collectAsStateWithLifecycle().value
        ReviewAnimationsRoute(
            reviewReactionAnimationsEnabled = style.reviewReactionAnimationsEnabled ?: uiState.reviewReactionAnimationsEnabled,
            canManageAccountPreferences = uiState.canManageAccountPreferences,
            onUpdateReviewReactionAnimationsEnabled = { isEnabled ->
                if (style.isFree) {
                    appGraph.stylePreview.selectReviewAnimations(style.owner, isEnabled)
                } else {
                    settingsViewModel.updateReviewReactionAnimationsEnabled(isEnabled = isEnabled)
                }
            },
            onBack = {
                navController.popBackStack()
            }
        )
    }

    composable(route = SettingsAiChatSuggestionsDestination.route) { backStackEntry ->
        val settingsRootBackStackEntry = settingsRootBackStackEntry(
            navController = navController,
            currentBackStackEntry = backStackEntry
        ) ?: return@composable
        val settingsViewModel = settingsRootViewModel(appGraph, settingsRootBackStackEntry)
        val uiState by settingsViewModel.uiState.collectAsStateWithLifecycle()

        LaunchedEffect(settingsViewModel) {
            settingsViewModel.refreshAccountContextAsync()
        }

        val style = appGraph.stylePreview.state.collectAsStateWithLifecycle().value
        AiChatSuggestionsRoute(
            aiChatComposerSuggestionsEnabled = style.aiChatComposerSuggestionsEnabled ?: uiState.aiChatComposerSuggestionsEnabled,
            canManageAccountPreferences = uiState.canManageAccountPreferences,
            onUpdateAiChatComposerSuggestionsEnabled = { isEnabled ->
                if (style.isFree) {
                    appGraph.stylePreview.selectAiChatSuggestions(style.owner, isEnabled)
                } else {
                    settingsViewModel.updateAiChatComposerSuggestionsEnabled(isEnabled = isEnabled)
                }
            },
            onBack = {
                navController.popBackStack()
            }
        )
    }

    composable(route = SettingsAppIconDestination.route) {
        val storedAppIcon by appGraph.appIconPreferencesStore.observeAppIcon().collectAsStateWithLifecycle()
        val style = appGraph.stylePreview.state.collectAsStateWithLifecycle().value

        AppIconRoute(
            selectedAppIcon = style.appIcon ?: storedAppIcon,
            onSelectAppIcon = { appIcon ->
                if (style.isFree) {
                    appGraph.stylePreview.selectAppIcon(style.owner, appIcon)
                } else {
                    appGraph.saveAppIcon(appIcon)
                }
            },
            onBack = {
                navController.popBackStack()
            }
        )
    }

    composable(route = SettingsOwnOpenAiKeyDestination.route) {
        val context = LocalContext.current
        val ownOpenAiKeyViewModel = viewModel<OwnOpenAiKeyViewModel>(
            factory = createOwnOpenAiKeyViewModelFactory(
                aiChatRepository = appGraph.aiChatRepository,
                cloudAccountRepository = appGraph.cloudAccountRepository,
                applicationContext = context.applicationContext
            )
        )
        val uiState by ownOpenAiKeyViewModel.uiState.collectAsStateWithLifecycle()

        OwnOpenAiKeyRoute(
            uiState = uiState,
            onUpdateEnabled = ownOpenAiKeyViewModel::updateEnabled,
            onUpdateApiKey = ownOpenAiKeyViewModel::updateApiKey,
            onBack = {
                navController.popBackStack()
            }
        )
    }

    listOf(
        SettingsFirstReviewOnboardingDestination.route to OnboardingGuideSettings.FIRST_REVIEW,
        SettingsFirstCardAdditionOnboardingDestination.route to OnboardingGuideSettings.FIRST_CARD_ADDITION
    ).forEach { (route, guide) ->
        composable(route = route) { backStackEntry ->
            val settingsRootBackStackEntry = settingsRootBackStackEntry(
                navController = navController,
                currentBackStackEntry = backStackEntry
            ) ?: return@composable
            val settingsViewModel = settingsRootViewModel(appGraph, settingsRootBackStackEntry)
            val uiState by settingsViewModel.uiState.collectAsStateWithLifecycle()

            val isCardAddition = guide == OnboardingGuideSettings.FIRST_CARD_ADDITION
            val isSavingCardAddition by settingsViewModel.isFirstCardAdditionSaving.collectAsStateWithLifecycle()
            OnboardingGuideSettingsScreen(
                guide = guide,
                completed = if (isCardAddition) uiState.firstCardAdditionOnboardingCompleted else uiState.firstReviewOnboardingCompleted,
                isSaving = isCardAddition && isSavingCardAddition,
                onCompletedChanged = if (isCardAddition) settingsViewModel::updateFirstCardAdditionOnboardingCompleted
                    else settingsViewModel::updateFirstReviewOnboardingCompleted,
                onBack = {
                    navController.popBackStack()
                }
            )
        }
    }

    composable(route = SettingsProductAnalyticsDestination.route) { backStackEntry ->
        val settingsRootBackStackEntry = settingsRootBackStackEntry(
            navController = navController,
            currentBackStackEntry = backStackEntry
        ) ?: return@composable
        val settingsViewModel = settingsRootViewModel(appGraph, settingsRootBackStackEntry)
        val uiState by settingsViewModel.uiState.collectAsStateWithLifecycle()

        ProductAnalyticsRoute(
            productAnalyticsEnabled = uiState.productAnalyticsEnabled,
            onUpdateProductAnalyticsEnabled = settingsViewModel::updateProductAnalyticsEnabled,
            onBack = {
                navController.popBackStack()
            }
        )
    }

    composable(route = SettingsLeaderboardParticipationDestination.route) {
        val context = LocalContext.current
        val leaderboardParticipationViewModel = viewModel<com.flashcardsopensourceapp.feature.settings.leaderboard.LeaderboardParticipationViewModel>(
            factory = createLeaderboardParticipationViewModelFactory(
                cloudAccountRepository = appGraph.cloudAccountRepository,
                applicationContext = context.applicationContext
            )
        )
        val uiState by leaderboardParticipationViewModel.uiState.collectAsStateWithLifecycle()

        LeaderboardParticipationRoute(
            uiState = uiState,
            onUpdateLeaderboardParticipation = leaderboardParticipationViewModel::updateLeaderboardParticipation,
            onBack = {
                navController.popBackStack()
            }
        )
    }

    composable(route = SettingsCurrentWorkspaceDestination.route) {
        val context = LocalContext.current
        val instructionsScopeFlow = remember(appGraph) { appGraph.aiChatRepository.observeCustomInstructionsScope() }
        val instructionsScope by instructionsScopeFlow.collectAsStateWithLifecycle(initialValue = null)
        val manageSignInMessage = stringResource(
            id = com.flashcardsopensourceapp.feature.settings.R.string.settings_current_workspace_manage_sign_in_message
        )
        val currentWorkspaceViewModel = viewModel<com.flashcardsopensourceapp.feature.settings.workspace.current.CurrentWorkspaceViewModel>(
            factory = createCurrentWorkspaceViewModelFactory(
                workspaceRepository = appGraph.workspaceRepository,
                cloudAccountRepository = appGraph.cloudAccountRepository,
                autoSyncEventRepository = appGraph.autoSyncEventRepository,
                messageController = appGraph.appMessageBus,
                technicalErrorController = appGraph.appMessageBus,
                visibleAppScreenRepository = appGraph.visibleAppScreenController,
                applicationContext = context.applicationContext
            )
        )
        val uiState by currentWorkspaceViewModel.uiState.collectAsStateWithLifecycle()

        CurrentWorkspaceRoute(
            uiState = uiState,
            onReload = {
                currentWorkspaceViewModel.loadWorkspacesAsync()
            },
            onSwitchToExistingWorkspace = { workspaceId ->
                currentWorkspaceViewModel.switchWorkspaceAsync(
                    selection = com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkSelection.Existing(
                        workspaceId = workspaceId
                    )
                )
            },
            onCreateWorkspace = { name ->
                currentWorkspaceViewModel.switchWorkspaceAsync(
                    selection = com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkSelection.CreateNew(
                        name = name
                    )
                )
            },
            onWorkspaceNameChange = currentWorkspaceViewModel::updateWorkspaceNameDraft,
            onSaveWorkspaceName = currentWorkspaceViewModel::saveWorkspaceNameAsync,
            onOpenSignIn = {
                appGraph.appMessageBus.showMessage(
                    message = manageSignInMessage
                )
                navController.navigate(
                    route = SettingsAccountSignInEmailDestination.createRoute(origin = AnalyticsSurface.SETTINGS)
                )
            },
            onRetryLastWorkspaceAction = {
                currentWorkspaceViewModel.retryLastWorkspaceActionAsync()
            },
            onOpenChatInstructions = instructionsScope?.let {
                {
                    navController.navigate(route = AiChatCustomInstructionsDestination.SETTINGS.route) {
                        launchSingleTop = true
                    }
                }
            },
            onBack = {
                navController.popBackStack()
            }
        )
    }

    composable(route = SettingsLanguageDestination.route) {
        val context = LocalContext.current
        val supportedLanguageLabels = remember(context) {
            loadSupportedLanguageLabels(context = context)
        }
        LanguageSettingsRoute(
            supportedLanguageLabels = supportedLanguageLabels,
            onOpenAndroidLanguageSettings = {
                openAndroidAppLanguageSettings(context = context)
            },
            onOpenAndroidDeviceLanguageSettings = {
                openAndroidDeviceLanguageSettings(context = context)
            },
            onBack = {
                navController.popBackStack()
            }
        )
    }

    composable(route = SettingsFeedbackDestination.route) {
        FeedbackSettingsRoute(
            onOpenFeedbackForm = {
                appGraph.feedbackPromptController.openSettingsFeedback()
            },
            onBack = {
                navController.popBackStack()
            }
        )
    }

    composable(route = SettingsDeviceDestination.route) {
        val context = LocalContext.current
        val deviceDiagnosticsViewModel = viewModel<com.flashcardsopensourceapp.feature.settings.device.DeviceDiagnosticsViewModel>(
            factory = createDeviceDiagnosticsViewModelFactory(
                workspaceRepository = appGraph.workspaceRepository,
                appVersion = packageInfo.versionName,
                buildNumber = packageInfo.longVersionCode.toString(),
                testModeStore = appGraph.testModeStore,
                messageController = appGraph.appMessageBus,
                applicationContext = context.applicationContext
            )
        )
        val uiState by deviceDiagnosticsViewModel.uiState.collectAsStateWithLifecycle()

        DeviceDiagnosticsRoute(
            uiState = uiState,
            onAppVersionTap = {
                deviceDiagnosticsViewModel.handleAppVersionTap(
                    nowMillis = SystemClock.elapsedRealtime()
                )
            },
            onBack = {
                navController.popBackStack()
            }
        )
    }

    composable(route = SettingsTestDestination.route) {
        val technicalErrorTitle = stringResource(id = R.string.technical_error_dialog_default_title)
        val technicalErrorMessage = stringResource(id = R.string.technical_error_dialog_default_message)
        val technicalErrorDetails = stringResource(id = R.string.technical_error_dialog_preview_details)
        val reviewPromptConfig = remember { appGraph.reviewPromptConfigStore.loadActiveConfig() }
        var reviewPromptPreview by remember { mutableStateOf<TestReviewPromptPreview?>(null) }

        TestReviewPromptPreviewDialogs(
            appGraph = appGraph,
            preview = reviewPromptPreview,
            onOpenSignIn = {
                navController.navigate(
                    route = SettingsAccountSignInEmailDestination.createRoute(origin = AnalyticsSurface.SETTINGS)
                )
            },
            onDismiss = {
                reviewPromptPreview = null
            }
        )
        TestSettingsRoute(
            // A test preview is not a paywall showing, so it carries no entry point and reports nothing.
            onPreviewPremium = { premiumPresenter.showOfferPreview(paywallEntryPoint = null) },
            onPreviewAiLimit = premiumPresenter::showAiLimitPreview,
            animationCount = testAnimationCount,
            onOpenAnimations = {
                navController.navigate(route = SettingsTestAnimationsDestination.route)
            },
            onShowTechnicalErrorDialogPreview = {
                appGraph.testTechnicalErrorDialogPreviewController.showTestPreview(
                    error = AppTechnicalError(
                        reportId = "settings-test-technical-error-preview",
                        title = technicalErrorTitle,
                        message = technicalErrorMessage,
                        technicalDetails = technicalErrorDetails
                    )
                )
            },
            onOpenNotificationDiagnostics = {
                navController.navigate(route = SettingsNotificationDiagnosticsDestination.route)
            },
            onOpenLocalSyncDiagnostics = {
                navController.navigate(route = SettingsLocalSyncDiagnosticsDestination.route)
            },
            reviewPromptConfig = reviewPromptConfig,
            onPreviewReviewPrompt = { preview ->
                when (preview) {
                    TestReviewPromptPreview.PAYWALL_INITIAL,
                    TestReviewPromptPreview.PAYWALL_SECOND,
                    TestReviewPromptPreview.PAYWALL_PERIODIC -> premiumPresenter.showOfferPreview(paywallEntryPoint = null)
                    TestReviewPromptPreview.RATING_REQUEST -> coroutineScope.launch {
                        try {
                            val activity = appGraph.storeReviewActivityProvider.currentActivity()
                                ?: throw IllegalStateException("No resumed activity is available for the Google Play review flow.")
                            appGraph.storeReviewRequestManager.launchReviewFlowPreview(activity = activity)
                        } catch (error: CancellationException) {
                            throw error
                        } catch (error: Exception) {
                            appGraph.showReportedTechnicalErrorDialog(
                                title = technicalErrorTitle,
                                message = technicalErrorMessage,
                                technicalDetails = error.stackTraceToString()
                            )
                        }
                    }
                    TestReviewPromptPreview.HARD_REMINDER,
                    TestReviewPromptPreview.NOTIFICATIONS_PRE_PROMPT_SYSTEM_DIALOG,
                    TestReviewPromptPreview.NOTIFICATIONS_PRE_PROMPT_SETTINGS,
                    TestReviewPromptPreview.GUEST_SIGN_IN,
                    TestReviewPromptPreview.AUTOMATIC_FEEDBACK -> reviewPromptPreview = preview
                }
            },
            onResetReviewPromptState = {
                resetReviewPromptLocalState(appGraph = appGraph)
            },
            onBack = {
                navController.popBackStack()
            }
        )
    }

    composable(route = SettingsTestAnimationsDestination.route) {
        TestAnimationsRoute(
            isPowerSaveMode = isPowerSaveModeState.value,
            observability = appGraph.observability,
            onBack = {
                navController.popBackStack()
            }
        )
    }

    composable(route = SettingsNotificationDiagnosticsDestination.route) {
        val context = LocalContext.current
        val failedMessage = stringResource(id = R.string.notification_diagnostics_failed_message)
        val uiState by produceState<NotificationDiagnosticsUiState>(
            initialValue = NotificationDiagnosticsUiState.Loading,
            key1 = appGraph,
            key2 = context
        ) {
            value = try {
                loadNotificationDiagnosticsUiState(
                    context = context.applicationContext,
                    appGraph = appGraph
                )
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                NotificationDiagnosticsUiState.Failed(
                    message = error.message ?: failedMessage
                )
            }
        }

        NotificationDiagnosticsRoute(
            uiState = uiState,
            onBack = {
                navController.popBackStack()
            }
        )
    }

    composable(route = SettingsLocalSyncDiagnosticsDestination.route) {
        val context = LocalContext.current
        val localSyncDiagnosticsViewModel =
            viewModel<LocalSyncDiagnosticsViewModel>(
                factory = createLocalSyncDiagnosticsViewModelFactory(
                    workspaceRepository = appGraph.workspaceRepository,
                    applicationContext = context.applicationContext
                )
            )
        val uiState by localSyncDiagnosticsViewModel.uiState.collectAsStateWithLifecycle()

        LocalSyncDiagnosticsRoute(
            uiState = uiState,
            onRefresh = localSyncDiagnosticsViewModel::refresh,
            onBack = {
                navController.popBackStack()
            }
        )
    }
}

@Composable
private fun premiumMessageBalance(appGraph: AppGraph): String {
    val resources = LocalResources.current
    val destination = LocalLifecycleOwner.current
    val loading = stringResource(R.string.premium_allowance_loading)
    var balance by remember { mutableStateOf(loading) }
    var expiredMonth by remember { mutableLongStateOf(0L) }
    LifecycleResumeEffect(appGraph, resources, expiredMonth) {
        val request = destination.lifecycleScope.launch {
            try {
                val workspaceId = appGraph.cloudAccountRepository.observeCloudSettings().first().activeWorkspaceId
                val usage = appGraph.premiumAiUsage.loadUsage(workspaceId)
                ensureActive()
                val untilReset = usage.monthEndsAtMillis - System.currentTimeMillis()
                check(untilReset > 0) { "AI usage belongs to an expired month." }
                val remaining = usage.remainingMessages
                balance = if (remaining == null) {
                    resources.getString(R.string.premium_ai_unlimited)
                } else {
                    resources.getQuantityString(SettingsR.plurals.settings_ai_messages_left, remaining.toInt(), remaining)
                }
                delay(untilReset)
                balance = loading
                expiredMonth = usage.monthEndsAtMillis
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                ensureActive()
                AiChatDiagnosticsLogger.warn(
                    event = "settings_premium_usage_failed",
                    fields = listOf("errorType" to error::class.java.name)
                )
                balance = resources.getString(R.string.premium_allowance_unavailable)
            }
        }
        onPauseOrDispose {
            request.cancel()
            balance = loading
        }
    }
    return balance
}

internal fun settingsStyles(appGraph: AppGraph, style: StylePreviewState): SettingsStyleUiState {
    val entitlement = style.entitlement
    val panel: (@Composable (AnalyticsStyleEntryPoint?, () -> Unit) -> Unit)? = if (style.isFree && style.draft != null) {
        { field, resetEditor ->
            SettingsStylePreviewPanel(
                remainingSeconds = appGraph.stylePreview.remainingSeconds.takeIf { style.active != null },
                lastSelection = style.expired?.let { lastStyleSelection(it.selection) }.orEmpty(),
                onKeep = stylePreviewKeepAction(appGraph, style.owner, field, AnalyticsSurface.SETTINGS),
                onReset = {
                    resetEditor()
                    appGraph.stylePreview.reset(style.owner)
                }
            )
        }
    } else {
        null
    }
    return SettingsStyleUiState(
        isFree = style.isFree,
        stylesOnly = entitlement?.ownsStyles == true && hasStyleAccess(entitlement) && !hasPremiumAccess(entitlement),
        changed = style.changed,
        previewPanel = panel
    )
}

@Composable
private fun lastStyleSelection(selection: StyleSelection): List<Pair<String, String>> {
    val resources = LocalResources.current
    fun toggle(enabled: Boolean) = resources.getString(
        if (enabled) SettingsR.string.settings_common_on else SettingsR.string.settings_common_off
    )
    return selection.changed.map { field ->
        when (field) {
            AnalyticsStyleEntryPoint.THEME -> resources.getString(SettingsR.string.settings_theme_title) to
                resources.getString(themeChoiceLabel(selection.theme))
            AnalyticsStyleEntryPoint.ACCENT_COLOR -> resources.getString(SettingsR.string.settings_accent_title) to
                bidiWrap(selection.accentColor, currentResourceLocale(resources))
            AnalyticsStyleEntryPoint.REVIEW_ANIMATIONS -> resources.getString(SettingsR.string.settings_review_animations_title) to
                toggle(selection.reviewReactionAnimationsEnabled)
            AnalyticsStyleEntryPoint.AI_CHAT_SUGGESTIONS -> resources.getString(SettingsR.string.settings_ai_chat_suggestions_title) to
                toggle(selection.aiChatComposerSuggestionsEnabled)
            AnalyticsStyleEntryPoint.APP_ICON -> resources.getString(SettingsR.string.settings_app_icon_title) to
                resources.getString(appIconLabel(selection.appIcon))
        }
    }
}

@Composable
internal fun stylePreviewKeepAction(
    appGraph: AppGraph,
    owner: String?,
    field: AnalyticsStyleEntryPoint?,
    screen: AnalyticsSurface
): () -> Unit {
    val destination = LocalLifecycleOwner.current
    val resources = LocalResources.current
    return {
        // The timer can disappear while the final slider writes drain.
        destination.lifecycleScope.launch {
            val draft = try {
                appGraph.stylePreview.draftForKeep(owner)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                appGraph.appMessageBus.showTechnicalError(
                    error = makeAppTechnicalError(
                        title = resources.getString(SettingsR.string.settings_style_preview_keep),
                        message = resources.getString(R.string.premium_purchase_preparation_failed),
                        throwable = error
                    ),
                    throwable = error
                )
                return@launch
            } ?: return@launch
            val presenter = appGraph.premiumPresenter
            val current = appGraph.stylePreview.state.value
            if (destination.lifecycle.currentState != Lifecycle.State.RESUMED || presenter.reason != null ||
                current.owner != owner || current.draft?.previewId != draft.previewId
            ) return@launch
            val changes = draft.selection.changed
            val reason = field?.takeIf { it in changes } ?: changes.first()
            val entry = AnalyticsPaywallEntryPoint.entries.single { it.wireValue == reason.wireValue }
            presenter.requestFeature(entry) { }
            val presentation = presenter.presentation ?: return@launch
            appGraph.analytics.track(AnalyticsEvent.StylePreviewKeepRequested(draft.previewId, presentation.id, screen))
        }
    }
}

private fun loadSupportedLanguageLabels(context: Context): List<String> {
    val displayLocale = context.resources.configuration.locales[0] ?: Locale.getDefault()
    val parser = context.resources.getXml(com.flashcardsopensourceapp.app.R.xml.locales_config)
    val labels = mutableListOf<String>()

    try {
        while (parser.next() != XmlPullParser.END_DOCUMENT) {
            if (parser.eventType == XmlPullParser.START_TAG && parser.name == "locale") {
                val languageTag = parser.getAttributeValue(
                    "http://schemas.android.com/apk/res/android",
                    "name"
                )?.trim().orEmpty()
                require(languageTag.isNotEmpty()) {
                    "Supported Android locale entry is missing android:name."
                }
                labels += languageLabel(languageTag = languageTag, displayLocale = displayLocale)
            }
        }
    } finally {
        parser.close()
    }

    require(labels.isNotEmpty()) {
        "apps/android/app/src/main/res/xml/locales_config.xml must declare at least one supported locale."
    }
    return labels
}

private fun languageLabel(languageTag: String, displayLocale: Locale): String {
    val locale = Locale.forLanguageTag(languageTag)
    require(locale.language.isNotBlank()) {
        "Unsupported Android locale tag in locales_config.xml: $languageTag"
    }
    val displayName = locale.getDisplayName(displayLocale).replaceFirstChar { char ->
        if (char.isLowerCase()) {
            char.titlecase(displayLocale)
        } else {
            char.toString()
        }
    }
    return "$displayName ($languageTag)"
}

private fun openAndroidAppLanguageSettings(context: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
        throw IllegalStateException("App language settings require Android 13 or newer.")
    }

    val intent = Intent(Settings.ACTION_APP_LOCALE_SETTINGS).apply {
        data = Uri.fromParts("package", context.packageName, null)
    }
    context.startActivity(intent)
}

/** Android 11-12 have no per-app language setting, so the app follows the device language. */
private fun openAndroidDeviceLanguageSettings(context: Context) {
    context.startActivity(Intent(Settings.ACTION_LOCALE_SETTINGS))
}

@Composable
internal fun settingsRootViewModel(
    appGraph: AppGraph,
    settingsRootBackStackEntry: NavBackStackEntry
): SettingsViewModel {
    return viewModel(
        viewModelStoreOwner = settingsRootBackStackEntry,
        factory = createSettingsViewModelFactory(
            workspaceRepository = appGraph.workspaceRepository,
            cloudAccountRepository = appGraph.cloudAccountRepository,
            aiChatRepository = appGraph.aiChatRepository,
            autoSyncEventRepository = appGraph.autoSyncEventRepository,
            messageController = appGraph.appMessageBus,
            analytics = appGraph.analytics,
            testModeStore = appGraph.testModeStore,
            visibleAppScreenRepository = appGraph.visibleAppScreenController,
            applicationContext = LocalContext.current.applicationContext
        )
    )
}

@Composable
private fun settingsSubscriptionViewModel(
    appGraph: AppGraph,
    settingsRootBackStackEntry: NavBackStackEntry
): SubscriptionViewModel {
    val applicationContext: Context = LocalContext.current.applicationContext
    return viewModel<SubscriptionViewModel>(
        viewModelStoreOwner = settingsRootBackStackEntry,
        factory = createSubscriptionViewModelFactory(
            cloudAccountRepository = appGraph.cloudAccountRepository,
            applicationContext = applicationContext
        )
    )
}

@Composable
internal fun settingsRootBackStackEntry(
    navController: NavHostController,
    currentBackStackEntry: NavBackStackEntry
): NavBackStackEntry? {
    return rememberRouteBackStackEntry(
        navController = navController,
        currentBackStackEntry = currentBackStackEntry,
        route = SettingsRootGraph.route
    )
}
