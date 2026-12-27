package com.flashcardsopensourceapp.app.navigation

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.navigation.NavController
import androidx.navigation.NavHostController
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.currentBackStackEntryAsState
import com.flashcardsopensourceapp.app.di.AppGraph
import com.flashcardsopensourceapp.app.premium.PremiumPresenter
import com.flashcardsopensourceapp.app.navigation.ai.registerAiNavGraph
import com.flashcardsopensourceapp.app.navigation.cards.CardEditorGraph
import com.flashcardsopensourceapp.app.navigation.cards.registerCardEditorNavGraph
import com.flashcardsopensourceapp.app.navigation.library.LibraryCardsDestination
import com.flashcardsopensourceapp.app.navigation.library.registerLibraryNavGraph
import com.flashcardsopensourceapp.app.navigation.maintenance.registerCardMaintenanceDestination
import com.flashcardsopensourceapp.app.navigation.progress.registerProgressNavGraph
import com.flashcardsopensourceapp.app.navigation.review.ReviewPreviewDestination
import com.flashcardsopensourceapp.app.navigation.review.ReviewRootGraph
import com.flashcardsopensourceapp.app.navigation.review.registerReviewNavGraph
import com.flashcardsopensourceapp.app.navigation.settings.SettingsCurrentWorkspaceDestination
import com.flashcardsopensourceapp.app.navigation.settings.SettingsWorkspaceDeleteCurrentDestination
import com.flashcardsopensourceapp.app.navigation.settings.registerSettingsNavGraph
import com.flashcardsopensourceapp.app.notifications.AppNotificationTapType
import com.flashcardsopensourceapp.app.widget.WidgetTapDestination
import com.flashcardsopensourceapp.core.ui.VisibleAppScreen
import com.flashcardsopensourceapp.feature.review.reaction.ReviewReactionLottieConfigurationStore
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.StateFlow

@Composable
internal fun AppNavHost(
    appGraph: AppGraph,
    navController: NavHostController,
    reviewReactionLottieConfigurationStore: ReviewReactionLottieConfigurationStore,
    reviewReactionAnimationsEnabled: Boolean,
    isPowerSaveMode: Boolean,
    appNotificationTapRequest: AppNotificationTapHandoffRequest?,
    consumeAppNotificationTap: (Long) -> Unit,
    reviewWidgetTapState: StateFlow<ReviewWidgetTapHandoffRequest?>,
    consumeReviewWidgetTap: (Long) -> Unit,
    premiumPresenter: PremiumPresenter
) {
    val coroutineScope = rememberCoroutineScope()
    val reviewReactionAnimationsEnabledState: State<Boolean> = rememberUpdatedState(
        newValue = reviewReactionAnimationsEnabled
    )
    val isPowerSaveModeState: State<Boolean> = rememberUpdatedState(newValue = isPowerSaveMode)
    val reviewWidgetTapRequest = reviewWidgetTapState.collectAsState().value
    val cardEditorRequest by appGraph.appHandoffCoordinator.observeCardEditor().collectAsStateWithLifecycle()
    val reviewFilterRequest by appGraph.appHandoffCoordinator.observeReviewFilter().collectAsStateWithLifecycle()
    val libraryNavigationRequest by appGraph.appHandoffCoordinator.observeLibraryNavigation().collectAsStateWithLifecycle()
    val packageInfo = appGraph.appPackageInfo

    DisposableEffect(navController, appGraph) {
        val listener = NavController.OnDestinationChangedListener { controller, _, _ ->
            appGraph.appHandoffCoordinator.discardCreateCardPrefillOutside(
                destinationEntryId = controller.currentBackStackEntry?.id
            )
        }
        navController.addOnDestinationChangedListener(listener)
        onDispose { navController.removeOnDestinationChangedListener(listener) }
    }

    LaunchedEffect(cardEditorRequest?.requestId) {
        val request = cardEditorRequest ?: return@LaunchedEffect
        navigateToCardEditor(
            navController = navController,
            cardId = request.cardId
        )
        appGraph.appHandoffCoordinator.consumeCardEditor(requestId = request.requestId)
    }

    LaunchedEffect(reviewFilterRequest?.requestId) {
        val request = reviewFilterRequest ?: return@LaunchedEffect
        if (request.studyOrigin != null && request.studyOrigin != appGraph.recentTagBadges.currentScope()) {
            appGraph.appHandoffCoordinator.consumeReviewFilter(request.requestId)
            return@LaunchedEffect
        }
        navigateToTopLevelDestination(
            navController = navController,
            destination = ReviewDestination
        )
        navController.popBackStack(route = ReviewDestination.route, inclusive = false)
    }

    LaunchedEffect(appNotificationTapRequest?.requestId) {
        val request = appNotificationTapRequest ?: return@LaunchedEffect
        appGraph.reviewPaywallScheduler.interruptAppOpen()
        when (request.request.type) {
            AppNotificationTapType.REVIEW_REMINDER -> {
                navigateToTopLevelDestination(
                    navController = navController,
                    destination = ReviewDestination
                )
            }

            AppNotificationTapType.STRICT_REMINDER -> {
                navigateToTopLevelDestination(
                    navController = navController,
                    destination = ReviewDestination
                )
            }
        }
        consumeAppNotificationTap(request.requestId)
    }

    LaunchedEffect(reviewWidgetTapRequest?.requestId) {
        val request = reviewWidgetTapRequest ?: return@LaunchedEffect
        if (reviewWidgetTapState.value?.requestId != request.requestId) {
            return@LaunchedEffect
        }

        appGraph.reviewPaywallScheduler.interruptAppOpen()
        when (request.request.destination) {
            WidgetTapDestination.REVIEW -> {
                navigateToTopLevelDestination(
                    navController = navController,
                    destination = ReviewDestination
                )
                navController.popBackStack(route = ReviewDestination.route, inclusive = false)
                val listener = NavController.OnDestinationChangedListener { _, destination, _ ->
                    if (destination.route != ReviewDestination.route) {
                        consumeReviewWidgetTap(request.requestId)
                    }
                }
                navController.addOnDestinationChangedListener(listener)
                try {
                    awaitCancellation()
                } finally {
                    navController.removeOnDestinationChangedListener(listener)
                }
            }

            WidgetTapDestination.PROGRESS -> {
                navigateToTopLevelDestination(
                    navController = navController,
                    destination = ProgressDestination
                )
                consumeReviewWidgetTap(request.requestId)
            }
        }
    }

    LaunchedEffect(libraryNavigationRequest?.requestId) {
        val request = libraryNavigationRequest ?: return@LaunchedEffect
        navigateToLibraryNavigationTarget(
            navController = navController,
            target = request.target
        )
        appGraph.appHandoffCoordinator.consumeLibraryNavigation(requestId = request.requestId)
    }

    NavHost(
        navController = navController,
        startDestination = ReviewRootGraph.route
    ) {
        registerReviewNavGraph(
            appGraph = appGraph,
            navController = navController,
            reviewReactionLottieConfigurationStore = reviewReactionLottieConfigurationStore,
            reviewReactionAnimationsEnabledState = reviewReactionAnimationsEnabledState,
            reviewWidgetTapState = reviewWidgetTapState,
            consumeReviewWidgetTap = consumeReviewWidgetTap
        )
        registerLibraryNavGraph(
            appGraph = appGraph,
            navController = navController,
            coroutineScope = coroutineScope
        )
        registerCardEditorNavGraph(
            appGraph = appGraph,
            navController = navController,
            coroutineScope = coroutineScope
        )
        registerCardMaintenanceDestination(appGraph = appGraph, navController = navController)
        registerAiNavGraph(
            appGraph = appGraph,
            navController = navController,
            premiumPresenter = premiumPresenter
        )
        registerProgressNavGraph(
            appGraph = appGraph,
            navController = navController
        )
        registerSettingsNavGraph(
            appGraph = appGraph,
            navController = navController,
            packageInfo = packageInfo,
            coroutineScope = coroutineScope,
            isPowerSaveModeState = isPowerSaveModeState,
            premiumPresenter = premiumPresenter
        )
    }
}

internal fun topLevelDestinationForRoute(route: String?): TopLevelDestination {
    return when {
        route == null -> ReviewDestination
        // The card editor lives outside the Library graph so any tab can push it, yet it belongs to Library.
        route.isWithinTopLevelDestination(destination = LibraryDestination) ||
            route.isWithinRoutePrefix(routePrefix = CardEditorGraph.routePrefix) -> LibraryDestination
        route.isWithinTopLevelDestination(destination = AiDestination) -> AiDestination
        route.isWithinTopLevelDestination(destination = ProgressDestination) -> ProgressDestination
        route.isWithinTopLevelDestination(destination = SettingsDestination) -> SettingsDestination
        else -> ReviewDestination
    }
}

@Composable
fun currentVisibleAppScreen(navController: NavHostController): VisibleAppScreen {
    val backStackEntry by navController.currentBackStackEntryAsState()
    val route = backStackEntry?.destination?.route

    return when {
        route == null -> VisibleAppScreen.OTHER
        route == ReviewDestination.route || route == ReviewPreviewDestination.route -> VisibleAppScreen.REVIEW
        route == ProgressDestination.route -> VisibleAppScreen.PROGRESS
        route == LibraryCardsDestination.route -> VisibleAppScreen.CARDS
        route == SettingsDestination.route -> VisibleAppScreen.SETTINGS_ROOT
        route == SettingsCurrentWorkspaceDestination.route -> VisibleAppScreen.SETTINGS_CURRENT_WORKSPACE
        route == SettingsWorkspaceDeleteCurrentDestination.route -> VisibleAppScreen.SETTINGS_WORKSPACE_OVERVIEW
        else -> VisibleAppScreen.OTHER
    }
}

/**
 * A tab owns the route when the route is the tab's own route or continues past it at a separator of
 * the app's route grammar: `/` opens a nested path segment or a path argument
 * (`settings/access/detail/{capability}`), `?` opens the optional query arguments
 * (`settings/account/sign-in?origin={origin}`). No tab route declares an argument today, so only
 * `/` occurs here; `?` keeps the check correct if one ever gains one.
 */
private fun String.isWithinTopLevelDestination(destination: TopLevelDestination): Boolean {
    if (!startsWith(prefix = destination.route)) {
        return false
    }
    val boundary = getOrNull(index = destination.route.length) ?: return true
    return boundary == '/' || boundary == '?'
}
