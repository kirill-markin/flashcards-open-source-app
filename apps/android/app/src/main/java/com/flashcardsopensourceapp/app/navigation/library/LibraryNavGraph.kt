package com.flashcardsopensourceapp.app.navigation.library

import androidx.compose.runtime.getValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import androidx.navigation.navigation
import com.flashcardsopensourceapp.app.di.AppGraph
import com.flashcardsopensourceapp.app.navigation.LibraryDestination
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsCatalogEntryPoint
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsImportSource
import com.flashcardsopensourceapp.feature.ai.brandimport.analyticsSource
import com.flashcardsopensourceapp.feature.cards.createLibraryViewModelFactory
import com.flashcardsopensourceapp.feature.cards.library.LibraryImportRoute
import com.flashcardsopensourceapp.feature.cards.library.LibraryRoute
import com.flashcardsopensourceapp.feature.cards.library.LibraryViewModel
import kotlinx.coroutines.CoroutineScope

internal fun NavGraphBuilder.registerLibraryNavGraph(
    appGraph: AppGraph,
    navController: NavHostController,
    coroutineScope: CoroutineScope
) {
    navigation(
        startDestination = LibraryDestination.route,
        route = LibraryRootGraph.route
    ) {
        composable(route = LibraryDestination.route) {
            val libraryViewModel = viewModel<LibraryViewModel>(
                factory = createLibraryViewModelFactory(workspaceRepository = appGraph.workspaceRepository)
            )
            val uiState by libraryViewModel.uiState.collectAsStateWithLifecycle()

            LibraryRoute(
                uiState = uiState,
                onOpenCards = {
                    navController.navigate(route = LibraryCardsDestination.route)
                },
                onOpenTags = {
                    navController.navigate(route = LibraryTagsDestination.route)
                },
                onOpenDecks = {
                    navController.navigate(route = LibraryDecksDestination.route)
                },
                onOpenDeckCatalog = {
                    appGraph.analytics.track(AnalyticsEvent.CatalogOpened(AnalyticsCatalogEntryPoint.LIBRARY))
                    navController.navigate(route = LibraryDeckCatalogDestination.route)
                },
                onOpenImport = {
                    appGraph.analytics.track(event = AnalyticsEvent.ImportOpened)
                    navController.navigate(route = LibraryImportDestination.route)
                },
                onOpenExport = {
                    appGraph.analytics.track(event = AnalyticsEvent.ExportOpened)
                    navController.navigate(route = LibraryExportDestination.route)
                }
            )
        }
        composable(route = LibraryImportDestination.route) {
            LibraryImportRoute(
                onOpenNibomoImport = {
                    appGraph.analytics.track(
                        event = AnalyticsEvent.ImportSourceSelected(source = AnalyticsImportSource.NIBOMO)
                    )
                    navController.navigate(route = LibraryNibomoImportDestination.route) {
                        launchSingleTop = true
                    }
                },
                onOpenBrandImport = { source ->
                    appGraph.analytics.track(
                        event = AnalyticsEvent.ImportSourceSelected(source = source.analyticsSource())
                    )
                    navController.navigate(route = LibraryBrandImportDestination.createRoute(source = source)) {
                        launchSingleTop = true
                    }
                },
                onOpenSpreadsheetImport = {
                    appGraph.analytics.track(
                        event = AnalyticsEvent.ImportSourceSelected(source = AnalyticsImportSource.SPREADSHEET)
                    )
                    navController.navigate(route = LibrarySpreadsheetImportGraph.route) {
                        launchSingleTop = true
                    }
                },
                onBack = { navController.popBackStack() }
            )
        }
        registerLibraryBrandImportDestination(
            appGraph = appGraph,
            navController = navController
        )
        registerLibrarySpreadsheetImportDestinations(
            appGraph = appGraph,
            navController = navController
        )
        registerLibraryCardsDestination(
            appGraph = appGraph,
            navController = navController,
            coroutineScope = coroutineScope
        )
        registerLibraryWorkspaceDestinations(
            appGraph = appGraph,
            navController = navController,
            coroutineScope = coroutineScope
        )
        registerLibraryCatalogDestinations(
            appGraph = appGraph,
            navController = navController
        )
    }
}
