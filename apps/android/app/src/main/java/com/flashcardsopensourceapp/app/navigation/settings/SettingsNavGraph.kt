package com.flashcardsopensourceapp.app.navigation.settings

import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.ui.platform.LocalFocusManager
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.navigation.NavController
import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import androidx.navigation.navigation
import com.flashcardsopensourceapp.app.di.AppGraph
import com.flashcardsopensourceapp.app.navigation.ai.AiChatCustomInstructionsDestination
import com.flashcardsopensourceapp.app.navigation.ai.registerAiChatCustomInstructionsDestination
import com.flashcardsopensourceapp.app.premium.PremiumPresenter
import com.flashcardsopensourceapp.app.navigation.AppPackageInfo
import com.flashcardsopensourceapp.app.navigation.SettingsDestination
import com.flashcardsopensourceapp.feature.settings.review.LaterSettingsRoute
import com.flashcardsopensourceapp.feature.settings.review.PracticeSettingsRoute
import kotlinx.coroutines.CoroutineScope

internal fun NavGraphBuilder.registerSettingsNavGraph(
    appGraph: AppGraph,
    navController: NavHostController,
    packageInfo: AppPackageInfo,
    coroutineScope: CoroutineScope,
    isPowerSaveModeState: State<Boolean>,
    premiumPresenter: PremiumPresenter
) {
    navigation(
        startDestination = SettingsDestination.route,
        route = SettingsRootGraph.route
    ) {
        registerSettingsRootDestinations(
            appGraph = appGraph,
            navController = navController,
            packageInfo = packageInfo,
            coroutineScope = coroutineScope,
            isPowerSaveModeState = isPowerSaveModeState,
            premiumPresenter = premiumPresenter
        )
        registerReviewTimingDestinations(appGraph = appGraph, navController = navController)
        registerThemeDestination(
            appGraph = appGraph,
            navController = navController,
            premiumPresenter = premiumPresenter
        )
        registerAccentColorDestination(
            appGraph = appGraph,
            navController = navController,
            premiumPresenter = premiumPresenter
        )
        registerSettingsNotificationsDestination(
            appGraph = appGraph,
            navController = navController,
            coroutineScope = coroutineScope
        )
        registerSettingsWorkspaceNavGraph(
            appGraph = appGraph,
            navController = navController,
            coroutineScope = coroutineScope
        )
        registerAiChatCustomInstructionsDestination(
            appGraph = appGraph,
            navController = navController,
            destination = AiChatCustomInstructionsDestination.SETTINGS
        )
        registerSettingsAccountNavGraph(
            appGraph = appGraph,
            navController = navController,
            coroutineScope = coroutineScope
        )
        registerSettingsAccountAuthNavGraph(
            appGraph = appGraph,
            navController = navController,
            coroutineScope = coroutineScope
        )
        registerSettingsAccessNavGraph(
            appGraph = appGraph,
            navController = navController
        )
    }
}

private fun NavGraphBuilder.registerReviewTimingDestinations(
    appGraph: AppGraph,
    navController: NavHostController
) {
    listOf(SettingsLaterDestination.route, SettingsPracticeDestination.route).forEach { route ->
        composable(route = route) { backStackEntry ->
            val root = settingsRootBackStackEntry(navController, backStackEntry) ?: return@composable
            val settingsViewModel = settingsRootViewModel(appGraph, root)
            val uiState by settingsViewModel.reviewTimingUiState.collectAsStateWithLifecycle()
            val focusManager = LocalFocusManager.current
            // Commit on navigation, including a tab change, without submitting on an activity pause.
            DisposableEffect(navController, backStackEntry, focusManager) {
                var current = false
                val listener = NavController.OnDestinationChangedListener { controller, _, _ ->
                    val active = controller.currentBackStackEntry == backStackEntry
                    if (current && !active) focusManager.clearFocus()
                    current = active
                }
                navController.addOnDestinationChangedListener(listener)
                onDispose { navController.removeOnDestinationChangedListener(listener) }
            }

            if (route == SettingsLaterDestination.route) {
                LaterSettingsRoute(
                    uiState = uiState,
                    onToggleLater = settingsViewModel::toggleLater,
                    onSubmitDuration = settingsViewModel::submitReviewDuration,
                    onBack = { navController.popBackStack() }
                )
            } else {
                PracticeSettingsRoute(
                    uiState = uiState,
                    onSubmitDuration = settingsViewModel::submitReviewDuration,
                    onBack = { navController.popBackStack() }
                )
            }
        }
    }
}
