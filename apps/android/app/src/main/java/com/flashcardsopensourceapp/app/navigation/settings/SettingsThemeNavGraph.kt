package com.flashcardsopensourceapp.app.navigation.settings

import androidx.compose.runtime.key
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import com.flashcardsopensourceapp.app.di.AppGraph
import com.flashcardsopensourceapp.app.premium.PremiumPresenter
import com.flashcardsopensourceapp.feature.settings.theme.ThemeRoute
import com.flashcardsopensourceapp.feature.settings.theme.ThemeViewModel

internal fun NavGraphBuilder.registerThemeDestination(
    appGraph: AppGraph,
    navController: NavHostController,
    premiumPresenter: PremiumPresenter
) {
    composable(route = SettingsThemeDestination.route) {
        val themeViewModel = viewModel<ThemeViewModel>(
            viewModelStoreOwner = appGraph.themeViewModelStoreOwner,
            factory = appGraph.themeViewModelFactory
        )
        val uiState = themeViewModel.uiState.collectAsStateWithLifecycle().value
        val style = appGraph.stylePreview.state.collectAsStateWithLifecycle().value
        key(premiumPresenter, uiState.identityKey, style.owner) {
            ThemeRoute(
                uiState = uiState,
                effectiveTheme = style.theme?.takeUnless { uiState.isSaving && !style.isFree }
                    ?: uiState.selectedTheme,
                onSelectTheme = { theme ->
                    if (style.isFree) {
                        appGraph.stylePreview.selectTheme(style.owner, theme)
                    } else {
                        themeViewModel.selectTheme(
                            theme = theme,
                            identityKey = uiState.identityKey,
                            purchaseTheme = style.theme
                        )
                    }
                },
                onBack = { navController.popBackStack() }
            )
        }
    }
}
