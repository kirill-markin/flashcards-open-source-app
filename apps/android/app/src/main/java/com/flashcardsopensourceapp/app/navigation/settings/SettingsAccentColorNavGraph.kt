package com.flashcardsopensourceapp.app.navigation.settings

import androidx.compose.runtime.key
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import com.flashcardsopensourceapp.app.R
import com.flashcardsopensourceapp.app.di.AppGraph
import com.flashcardsopensourceapp.app.premium.PremiumPresenter
import com.flashcardsopensourceapp.core.ui.renderTechnicalErrorDetails
import com.flashcardsopensourceapp.feature.review.R as ReviewR
import com.flashcardsopensourceapp.feature.settings.R as SettingsR
import com.flashcardsopensourceapp.feature.settings.accent.AccentColorRoute
import com.flashcardsopensourceapp.feature.settings.accent.AccentColorViewModel
import com.flashcardsopensourceapp.feature.settings.accent.AccentTextColorRoute

internal fun NavGraphBuilder.registerAccentColorDestination(
    appGraph: AppGraph,
    navController: NavHostController,
    premiumPresenter: PremiumPresenter
) {
    composable(route = SettingsAccentColorDestination.route) {
        val accentColorViewModel = viewModel<AccentColorViewModel>(
            viewModelStoreOwner = appGraph.accentColorViewModelStoreOwner,
            factory = appGraph.accentColorViewModelFactory
        )
        val uiState = accentColorViewModel.uiState.collectAsStateWithLifecycle().value
        val preview = appGraph.stylePreview
        val style = preview.state.collectAsStateWithLifecycle().value
        val pending = preview.pendingAccentEdit.collectAsStateWithLifecycle().value
        val resources = LocalResources.current
        key(premiumPresenter, uiState.identityKey, style.owner) {
            AccentColorRoute(
                uiState = uiState,
                effectiveColor = style.effectiveAccent(pending, style.accentColor, uiState),
                currentPreviewColor = {
                    preview.pendingAccentEdit.value?.takeIf { it.owner == style.owner }?.color
                        ?: preview.state.value.takeIf { it.owner == style.owner && it.isFree }?.accentColor
                },
                onSelectColor = { color ->
                    if (style.isFree) {
                        preview.selectAccentColor(style.owner, color) { error ->
                            appGraph.showReportedTechnicalErrorDialog(
                                title = resources.getString(SettingsR.string.settings_accent_title),
                                message = resources.getString(R.string.technical_error_dialog_default_message),
                                technicalDetails = renderTechnicalErrorDetails(error)
                            )
                        }
                    } else {
                        accentColorViewModel.selectColor(
                            color = color,
                            identityKey = uiState.identityKey,
                            purchaseColor = style.accentColor
                        )
                    }
                },
                onBack = { navController.popBackStack() }
            )
        }
    }

    composable(route = SettingsAccentTextColorDestination.route) {
        val viewModel = viewModel<AccentColorViewModel>(
            viewModelStoreOwner = appGraph.accentColorViewModelStoreOwner,
            factory = appGraph.accentColorViewModelFactory
        )
        val uiState = viewModel.textUiState.collectAsStateWithLifecycle().value
        val preview = appGraph.stylePreview
        val style = preview.state.collectAsStateWithLifecycle().value
        val pending = preview.pendingAccentTextEdit.collectAsStateWithLifecycle().value
        val resources = LocalResources.current
        key(premiumPresenter, uiState.identityKey, style.owner) {
            AccentTextColorRoute(
                uiState = uiState,
                effectiveColor = style.effectiveAccent(pending, style.accentTextColor, uiState),
                sample = stringResource(ReviewR.string.review_show_answer),
                onSelectColor = { color ->
                    if (style.isFree) {
                        preview.selectAccentTextColor(style.owner, color) { error ->
                            appGraph.showReportedTechnicalErrorDialog(
                                title = resources.getString(SettingsR.string.settings_accent_text_title),
                                message = resources.getString(SettingsR.string.settings_accent_text_error),
                                technicalDetails = renderTechnicalErrorDetails(error)
                            )
                        }
                    } else {
                        viewModel.selectTextColor(color, uiState.identityKey, style.accentTextColor)
                    }
                },
                onBack = { navController.popBackStack() }
            )
        }
    }
}
