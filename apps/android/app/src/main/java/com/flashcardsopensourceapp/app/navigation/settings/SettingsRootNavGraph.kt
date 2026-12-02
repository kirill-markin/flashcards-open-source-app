package com.flashcardsopensourceapp.app.navigation.settings

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.compose.collectAsStateWithLifecycle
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
import com.flashcardsopensourceapp.app.premium.PremiumResult
import com.flashcardsopensourceapp.app.navigation.AppPackageInfo
import com.flashcardsopensourceapp.app.navigation.SettingsDestination
import com.flashcardsopensourceapp.app.navigation.rememberRouteBackStackEntry
import com.flashcardsopensourceapp.app.notifications.loadNotificationDiagnosticsUiState
import com.flashcardsopensourceapp.app.store.googlePlaySubscriptionManagementUrl
import com.flashcardsopensourceapp.app.premium.PremiumBillingActions
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallEntryPoint
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSubscriptionManagementDestination
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.core.ui.AppTechnicalError
import com.flashcardsopensourceapp.data.local.appicon.AppIcon
import com.flashcardsopensourceapp.data.local.appicon.effectiveAppIcon
import com.flashcardsopensourceapp.data.local.model.cloud.canUseLocalPremiumFeatures
import com.flashcardsopensourceapp.feature.friendinvite.FriendInvitationDialog
import com.flashcardsopensourceapp.feature.friendinvite.FriendInvitationShareEffect
import com.flashcardsopensourceapp.feature.friendinvite.FriendInvitationViewModel
import com.flashcardsopensourceapp.feature.friendinvite.createFriendInvitationViewModelFactory
import com.flashcardsopensourceapp.feature.review.reaction.TestAnimationsRoute
import com.flashcardsopensourceapp.feature.settings.SettingsFriendInviteAvailability
import com.flashcardsopensourceapp.feature.settings.SettingsRoute
import com.flashcardsopensourceapp.feature.settings.TestReviewPromptPreview
import com.flashcardsopensourceapp.feature.settings.TestSettingsRoute
import com.flashcardsopensourceapp.feature.settings.ai.AiChatSuggestionsRoute
import com.flashcardsopensourceapp.feature.settings.ai.OwnOpenAiKeyRoute
import com.flashcardsopensourceapp.feature.settings.ai.OwnOpenAiKeyViewModel
import com.flashcardsopensourceapp.feature.settings.ai.createOwnOpenAiKeyViewModelFactory
import com.flashcardsopensourceapp.feature.settings.appicon.AppIconRoute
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
import com.flashcardsopensourceapp.feature.settings.workspace.current.CurrentWorkspaceRoute
import com.flashcardsopensourceapp.feature.settings.workspace.current.createCurrentWorkspaceViewModelFactory
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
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
    composable(route = SettingsDestination.route) { backStackEntry ->
        val context = LocalContext.current
        val settingsRootBackStackEntry = settingsRootBackStackEntry(
            navController = navController,
            currentBackStackEntry = backStackEntry
        ) ?: return@composable
        val settingsViewModel = viewModel<com.flashcardsopensourceapp.feature.settings.SettingsViewModel>(
            viewModelStoreOwner = settingsRootBackStackEntry,
            factory = createSettingsViewModelFactory(
                workspaceRepository = appGraph.workspaceRepository,
                cloudAccountRepository = appGraph.cloudAccountRepository,
                aiChatRepository = appGraph.aiChatRepository,
                autoSyncEventRepository = appGraph.autoSyncEventRepository,
                messageController = appGraph.appMessageBus,
                testModeStore = appGraph.testModeStore,
                visibleAppScreenRepository = appGraph.visibleAppScreenController,
                applicationContext = context.applicationContext
            )
        )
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
            uiState = uiState,
            subscriptionUiState = subscriptionUiState,
            onOpenSubscription = {
                navController.navigate(route = SettingsSubscriptionDestination.route)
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
            onOpenScheduling = {
                navController.navigate(route = SettingsWorkspaceSchedulerDestination.route)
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
            onPreviewPremium = {
                premiumPresenter.showOfferPreview(
                    paywallEntryPoint = AnalyticsPaywallEntryPoint.SUBSCRIPTION_SETTINGS
                )
            },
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

    composable(route = SettingsReviewAnimationsDestination.route) { backStackEntry ->
        val context = LocalContext.current
        val settingsRootBackStackEntry = settingsRootBackStackEntry(
            navController = navController,
            currentBackStackEntry = backStackEntry
        ) ?: return@composable
        val settingsViewModel = viewModel<com.flashcardsopensourceapp.feature.settings.SettingsViewModel>(
            viewModelStoreOwner = settingsRootBackStackEntry,
            factory = createSettingsViewModelFactory(
                workspaceRepository = appGraph.workspaceRepository,
                cloudAccountRepository = appGraph.cloudAccountRepository,
                aiChatRepository = appGraph.aiChatRepository,
                autoSyncEventRepository = appGraph.autoSyncEventRepository,
                messageController = appGraph.appMessageBus,
                testModeStore = appGraph.testModeStore,
                visibleAppScreenRepository = appGraph.visibleAppScreenController,
                applicationContext = context.applicationContext
            )
        )
        val uiState by settingsViewModel.uiState.collectAsStateWithLifecycle()

        LaunchedEffect(settingsViewModel) {
            settingsViewModel.refreshAccountContextAsync()
        }

        DisposableEffect(premiumPresenter) {
            onDispose { premiumPresenter.dismiss() }
        }

        ReviewAnimationsRoute(
            reviewReactionAnimationsEnabled = uiState.reviewReactionAnimationsEnabled,
            canManageAccountPreferences = uiState.canManageAccountPreferences,
            isPremiumRequired = canUseLocalPremiumFeatures(entitlement = premiumPresenter.entitlement).not(),
            onUpdateReviewReactionAnimationsEnabled = { isEnabled ->
                premiumPresenter.requestFeature(
                    paywallEntryPoint = AnalyticsPaywallEntryPoint.REVIEW_ANIMATIONS
                ) { result ->
                    if (result == PremiumResult.ACCESS_GRANTED) {
                        settingsViewModel.updateReviewReactionAnimationsEnabled(isEnabled = isEnabled)
                    }
                }
            },
            onBack = {
                navController.popBackStack()
            }
        )
    }

    composable(route = SettingsAiChatSuggestionsDestination.route) { backStackEntry ->
        val context = LocalContext.current
        val settingsRootBackStackEntry = settingsRootBackStackEntry(
            navController = navController,
            currentBackStackEntry = backStackEntry
        ) ?: return@composable
        val settingsViewModel = viewModel<com.flashcardsopensourceapp.feature.settings.SettingsViewModel>(
            viewModelStoreOwner = settingsRootBackStackEntry,
            factory = createSettingsViewModelFactory(
                workspaceRepository = appGraph.workspaceRepository,
                cloudAccountRepository = appGraph.cloudAccountRepository,
                aiChatRepository = appGraph.aiChatRepository,
                autoSyncEventRepository = appGraph.autoSyncEventRepository,
                messageController = appGraph.appMessageBus,
                testModeStore = appGraph.testModeStore,
                visibleAppScreenRepository = appGraph.visibleAppScreenController,
                applicationContext = context.applicationContext
            )
        )
        val uiState by settingsViewModel.uiState.collectAsStateWithLifecycle()

        DisposableEffect(premiumPresenter) {
            onDispose { premiumPresenter.dismiss() }
        }

        AiChatSuggestionsRoute(
            aiChatComposerSuggestionsEnabled = uiState.aiChatComposerSuggestionsEnabled,
            isPremiumRequired = canUseLocalPremiumFeatures(entitlement = premiumPresenter.entitlement).not(),
            onUpdateAiChatComposerSuggestionsEnabled = { isEnabled ->
                premiumPresenter.requestFeature(
                    paywallEntryPoint = AnalyticsPaywallEntryPoint.AI_CHAT_SUGGESTIONS
                ) { result ->
                    if (result == PremiumResult.ACCESS_GRANTED) {
                        settingsViewModel.updateAiChatComposerSuggestionsEnabled(isEnabled = isEnabled)
                    }
                }
            },
            onBack = {
                navController.popBackStack()
            }
        )
    }

    composable(route = SettingsAppIconDestination.route) {
        val storedAppIcon by appGraph.appIconPreferencesStore.observeAppIcon().collectAsStateWithLifecycle()
        val canCustomizeStyle: Boolean = canUseLocalPremiumFeatures(entitlement = premiumPresenter.entitlement)

        DisposableEffect(premiumPresenter) {
            onDispose { premiumPresenter.dismiss() }
        }

        AppIconRoute(
            selectedAppIcon = effectiveAppIcon(storedAppIcon = storedAppIcon, canCustomizeStyle = canCustomizeStyle),
            isPremiumRequired = canCustomizeStyle.not(),
            onSelectAppIcon = { appIcon ->
                if (appIcon == AppIcon.DEFAULT) {
                    premiumPresenter.dismiss()
                    // Default is already displayed without Premium; writing it would drop the retained choice.
                    if (canUseLocalPremiumFeatures(entitlement = premiumPresenter.entitlement)) {
                        appGraph.appIconPreferencesStore.updateAppIcon(appIcon = appIcon)
                    }
                } else {
                    premiumPresenter.requestFeature(
                        paywallEntryPoint = AnalyticsPaywallEntryPoint.APP_ICON
                    ) { result ->
                        if (result == PremiumResult.ACCESS_GRANTED) {
                            appGraph.appIconPreferencesStore.updateAppIcon(appIcon = appIcon)
                        }
                    }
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
            val context = LocalContext.current
            val settingsRootBackStackEntry = settingsRootBackStackEntry(
                navController = navController,
                currentBackStackEntry = backStackEntry
            ) ?: return@composable
            val settingsViewModel = viewModel<com.flashcardsopensourceapp.feature.settings.SettingsViewModel>(
                viewModelStoreOwner = settingsRootBackStackEntry,
                factory = createSettingsViewModelFactory(
                    workspaceRepository = appGraph.workspaceRepository,
                    cloudAccountRepository = appGraph.cloudAccountRepository,
                    aiChatRepository = appGraph.aiChatRepository,
                    autoSyncEventRepository = appGraph.autoSyncEventRepository,
                    messageController = appGraph.appMessageBus,
                    testModeStore = appGraph.testModeStore,
                    visibleAppScreenRepository = appGraph.visibleAppScreenController,
                    applicationContext = context.applicationContext
                )
            )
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
        val context = LocalContext.current
        val settingsRootBackStackEntry = settingsRootBackStackEntry(
            navController = navController,
            currentBackStackEntry = backStackEntry
        ) ?: return@composable
        val settingsViewModel = viewModel<com.flashcardsopensourceapp.feature.settings.SettingsViewModel>(
            viewModelStoreOwner = settingsRootBackStackEntry,
            factory = createSettingsViewModelFactory(
                workspaceRepository = appGraph.workspaceRepository,
                cloudAccountRepository = appGraph.cloudAccountRepository,
                aiChatRepository = appGraph.aiChatRepository,
                autoSyncEventRepository = appGraph.autoSyncEventRepository,
                messageController = appGraph.appMessageBus,
                testModeStore = appGraph.testModeStore,
                visibleAppScreenRepository = appGraph.visibleAppScreenController,
                applicationContext = context.applicationContext
            )
        )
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
