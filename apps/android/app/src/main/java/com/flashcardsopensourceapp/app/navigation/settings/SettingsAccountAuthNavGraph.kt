package com.flashcardsopensourceapp.app.navigation.settings

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import androidx.navigation.NavBackStackEntry
import androidx.navigation.NavController
import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.NavType
import androidx.navigation.compose.composable
import androidx.navigation.navArgument
import androidx.navigation.navigation
import com.flashcardsopensourceapp.app.R
import com.flashcardsopensourceapp.app.di.AppGraph
import com.flashcardsopensourceapp.app.CloudSignInEntryContainer
import com.flashcardsopensourceapp.app.navigation.AiDestination
import com.flashcardsopensourceapp.app.navigation.LibraryDestination
import com.flashcardsopensourceapp.app.navigation.SettingsDestination
import com.flashcardsopensourceapp.app.navigation.library.LibraryCardsDestination
import com.flashcardsopensourceapp.app.navigation.navigateToTopLevelDestination
import com.flashcardsopensourceapp.app.navigation.rememberRouteBackStackEntry
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.feature.ai.AiViewModel
import com.flashcardsopensourceapp.feature.settings.cloud.CloudPostAuthRoute
import com.flashcardsopensourceapp.feature.settings.cloud.CloudSignInCodeRoute
import com.flashcardsopensourceapp.feature.settings.cloud.createCloudSignInViewModelFactory
import com.flashcardsopensourceapp.feature.settings.cloud.signIn.CloudSendCodeNavigationOutcome
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private const val socialPostAuthAttemptKey = "socialPostAuthAttemptId"
private const val aiDraftAttemptKey = "aiDraftAttemptId"

private class AiSignInDraftOwner(
    private val state: SavedStateHandle,
    private val appGraph: AppGraph
) : ViewModel() {
    override fun onCleared() {
        state.get<String>(aiDraftAttemptKey)?.let(appGraph::abandonAiGuestDraft)
    }
}

@Composable
internal fun BindAiSignInDraftOwner(navController: NavHostController, appGraph: AppGraph) {
    DisposableEffect(navController, appGraph) {
        // A saved stack can be restored and popped before any of its screens compose.
        val listener = NavController.OnDestinationChangedListener { controller, destination, _ ->
            if (destination.parent?.route == SettingsAccountAuthGraph.route && controller.currentDestination === destination) {
                val graph = controller.getBackStackEntry(SettingsAccountAuthGraph.route)
                val factory = viewModelFactory {
                    initializer { AiSignInDraftOwner(graph.savedStateHandle, appGraph) }
                }
                ViewModelProvider(graph, factory)[AiSignInDraftOwner::class.java]
            }
        }
        navController.addOnDestinationChangedListener(listener)
        onDispose { navController.removeOnDestinationChangedListener(listener) }
    }
}

internal fun NavHostController.navigateToAiSignIn(chat: AiViewModel) {
    val origin = currentBackStackEntry ?: return
    if (origin.destination.route != AiDestination.route) return
    fun open(attemptId: String?): Boolean {
        if (currentBackStackEntry !== origin || origin.lifecycle.currentState != Lifecycle.State.RESUMED) return false
        navigate(SettingsAccountSignInEmailDestination.createRoute(origin = AnalyticsSurface.AI))
        if (currentDestination?.route != SettingsAccountSignInEmailDestination.routePattern) return false
        if (attemptId != null) {
            getBackStackEntry(SettingsAccountAuthGraph.route).savedStateHandle[aiDraftAttemptKey] = attemptId
        }
        return true
    }
    chat.prepareGuestSignIn(scope = origin.lifecycleScope, onReady = ::open)
}

internal fun NavHostController.navigateToSocialPostAuth(attemptId: String) {
    navigate(route = SettingsAccountPostAuthDestination.route)
    getBackStackEntry(SettingsAccountPostAuthDestination.route).savedStateHandle[socialPostAuthAttemptKey] = attemptId
}

internal fun NavGraphBuilder.registerSettingsAccountAuthNavGraph(
    appGraph: AppGraph,
    navController: NavHostController,
    coroutineScope: CoroutineScope
) {
    navigation(
        startDestination = SettingsAccountSignInEmailDestination.routePattern,
        route = SettingsAccountAuthGraph.route
    ) {
        composable(
            route = SettingsAccountSignInEmailDestination.routePattern,
            arguments = listOf(navArgument(name = SettingsAccountSignInEmailDestination.routeArgument) {
                type = NavType.StringType
                nullable = true
                defaultValue = null
            })
        ) { backStackEntry ->
            val context = LocalContext.current
            val technicalErrorDialogTitle = stringResource(id = R.string.technical_error_dialog_default_title)
            val technicalErrorDialogMessage = stringResource(id = R.string.technical_error_dialog_default_message)
            val authGraphBackStackEntry = settingsAccountAuthBackStackEntry(
                navController = navController,
                currentBackStackEntry = backStackEntry
            ) ?: return@composable
            val signInViewModel = viewModel<com.flashcardsopensourceapp.feature.settings.cloud.CloudSignInViewModel>(
                viewModelStoreOwner = authGraphBackStackEntry,
                factory = createCloudSignInViewModelFactory(
                    cloudAccountRepository = appGraph.cloudAccountRepository,
                    cloudSocialSignInRepository = appGraph.cloudSocialSignInRepository,
                    syncRepository = appGraph.syncRepository,
                    messageController = appGraph.appMessageBus,
                    analytics = appGraph.analytics,
                    pendingSignOutReport = appGraph.pendingSignOutReport,
                    originSurface = signInOriginSurface(authGraphBackStackEntry = authGraphBackStackEntry),
                    signInStepSurface = AnalyticsSurface.SIGNIN,
                    applicationContext = context.applicationContext
                )
            )
            CloudSignInEntryContainer(
                viewModel = signInViewModel,
                onPostAuth = {
                    val attemptId = signInViewModel.acceptedSocialAttemptId
                    if (attemptId == null) {
                        navController.navigate(route = SettingsAccountPostAuthDestination.route)
                    } else {
                        navController.navigateToSocialPostAuth(attemptId)
                    }
                },
                onSendCode = {
                    coroutineScope.launch {
                        when (signInViewModel.sendCode()) {
                            CloudSendCodeNavigationOutcome.OtpRequired -> {
                                runAuthNavigationOnMainThread {
                                    navController.navigate(route = SettingsAccountSignInCodeDestination.route)
                                }
                            }

                            CloudSendCodeNavigationOutcome.Verified -> {
                                runAuthNavigationOnMainThread {
                                    navController.navigate(route = SettingsAccountPostAuthDestination.route)
                                }
                            }

                            CloudSendCodeNavigationOutcome.NoNavigation -> Unit
                        }
                    }
                },
                onShowTechnicalDetails = { technicalDetails, reportId ->
                    appGraph.showTechnicalErrorDialog(
                        source = "sign_in_email",
                        reportId = reportId,
                        title = technicalErrorDialogTitle,
                        message = technicalErrorDialogMessage,
                        technicalDetails = technicalDetails
                    )
                },
                onBack = {
                    signInViewModel.cancelSignIn()
                    navController.popBackStack()
                }
            )
        }

        composable(route = SettingsAccountSignInCodeDestination.route) { backStackEntry ->
            val context = LocalContext.current
            val technicalErrorDialogTitle = stringResource(id = R.string.technical_error_dialog_default_title)
            val technicalErrorDialogMessage = stringResource(id = R.string.technical_error_dialog_default_message)
            val authGraphBackStackEntry = settingsAccountAuthBackStackEntry(
                navController = navController,
                currentBackStackEntry = backStackEntry
            ) ?: return@composable
            val signInViewModel = viewModel<com.flashcardsopensourceapp.feature.settings.cloud.CloudSignInViewModel>(
                viewModelStoreOwner = authGraphBackStackEntry,
                factory = createCloudSignInViewModelFactory(
                    cloudAccountRepository = appGraph.cloudAccountRepository,
                    cloudSocialSignInRepository = appGraph.cloudSocialSignInRepository,
                    syncRepository = appGraph.syncRepository,
                    messageController = appGraph.appMessageBus,
                    analytics = appGraph.analytics,
                    pendingSignOutReport = appGraph.pendingSignOutReport,
                    originSurface = signInOriginSurface(authGraphBackStackEntry = authGraphBackStackEntry),
                    signInStepSurface = AnalyticsSurface.SIGNIN,
                    applicationContext = context.applicationContext
                )
            )
            val uiState by signInViewModel.uiState.collectAsStateWithLifecycle()

            CloudSignInCodeRoute(
                uiState = uiState,
                onShown = signInViewModel::reportEmailCodeFormShown,
                onCodeChange = signInViewModel::updateCode,
                onVerifyCode = {
                    coroutineScope.launch {
                        val didVerify = signInViewModel.verifyCode()
                        if (didVerify) {
                            runAuthNavigationOnMainThread {
                                navController.navigate(route = SettingsAccountPostAuthDestination.route)
                            }
                        }
                    }
                },
                onShowTechnicalDetails = { technicalDetails, reportId ->
                    appGraph.showTechnicalErrorDialog(
                        source = "sign_in_code",
                        reportId = reportId,
                        title = technicalErrorDialogTitle,
                        message = technicalErrorDialogMessage,
                        technicalDetails = technicalDetails
                    )
                },
                onBack = {
                    navController.popBackStack()
                }
            )
        }

        composable(route = SettingsAccountPostAuthDestination.route) { backStackEntry ->
            val context = LocalContext.current
            val keyboardController = LocalSoftwareKeyboardController.current
            val technicalErrorDialogTitle = stringResource(id = R.string.technical_error_dialog_default_title)
            val technicalErrorDialogMessage = stringResource(id = R.string.technical_error_dialog_default_message)
            val authGraphBackStackEntry = settingsAccountAuthBackStackEntry(
                navController = navController,
                currentBackStackEntry = backStackEntry
            ) ?: return@composable
            val signInViewModel = viewModel<com.flashcardsopensourceapp.feature.settings.cloud.CloudSignInViewModel>(
                viewModelStoreOwner = authGraphBackStackEntry,
                factory = createCloudSignInViewModelFactory(
                    cloudAccountRepository = appGraph.cloudAccountRepository,
                    cloudSocialSignInRepository = appGraph.cloudSocialSignInRepository,
                    syncRepository = appGraph.syncRepository,
                    messageController = appGraph.appMessageBus,
                    analytics = appGraph.analytics,
                    pendingSignOutReport = appGraph.pendingSignOutReport,
                    originSurface = signInOriginSurface(authGraphBackStackEntry = authGraphBackStackEntry),
                    signInStepSurface = AnalyticsSurface.SIGNIN,
                    applicationContext = context.applicationContext
                )
            )
            val socialAttemptId = backStackEntry.savedStateHandle.get<String>(socialPostAuthAttemptKey)
            LaunchedEffect(signInViewModel, socialAttemptId) {
                signInViewModel.restoreAcceptedPostAuth(socialAttemptId)
            }
            val uiState by signInViewModel.postAuthUiState.collectAsStateWithLifecycle()
            val aiEntry = if (signInOriginSurface(authGraphBackStackEntry) == AnalyticsSurface.AI) {
                rememberRouteBackStackEntry(navController, backStackEntry, AiDestination.route)
            } else null
            // The failure action logs out, and the log out waits for the analytics queue to drain
            // before it clears the credential, so the button reports that wait rather than looking
            // dead. The flag is read from the ViewModel and not remembered here: a configuration
            // change disposes this composition, and a remembered flag would come back false while
            // the sign-out it describes is still running on the ViewModel's own scope.
            val isFailureActionInFlight by signInViewModel.isPostAuthFailureActionInFlight
                .collectAsStateWithLifecycle()

            val shouldLeaveStalePostAuth by signInViewModel.shouldLeaveStalePostAuth.collectAsStateWithLifecycle()
            LaunchedEffect(backStackEntry, shouldLeaveStalePostAuth) {
                if (shouldLeaveStalePostAuth && navController.currentBackStackEntry == backStackEntry) {
                    navController.popBackStack(route = SettingsAccountAuthGraph.route, inclusive = true)
                    if (navController.currentDestination?.route != SettingsAccountStatusDestination.route) {
                        navigateToSettingsAccountStatus(navController = navController)
                    }
                }
            }

            val completionToken = uiState.completionToken
            if (completionToken != null) {
                LaunchedEffect(completionToken) {
                    signInViewModel.acknowledgePostAuthCompletion()
                    runAuthNavigationOnMainThread {
                        // The IME can reopen while Android detaches the sign-in text field.
                        keyboardController?.hide()
                        if (aiEntry == null || !navController.popBackStack(AiDestination.route, inclusive = false)) {
                            navigateToSettingsAccountStatus(navController = navController)
                        }
                    }
                }
            }

            CloudPostAuthRoute(
                uiState = uiState,
                onAutoContinue = {
                    coroutineScope.launch {
                        signInViewModel.completePendingPostAuthIfNeeded()
                    }
                },
                onSelectWorkspace = { selection ->
                    coroutineScope.launch {
                        signInViewModel.selectPostAuthWorkspace(selection = selection)
                    }
                },
                onRetry = {
                    coroutineScope.launch {
                        signInViewModel.retryPostAuth()
                    }
                },
                onFailureAction = {
                    coroutineScope.launch {
                        signInViewModel.runPostAuthFailureAction()
                        runAuthNavigationOnMainThread {
                            navigateToSettingsAccountStatus(navController = navController)
                        }
                    }
                },
                onShowTechnicalDetails = { technicalDetails, reportId ->
                    appGraph.showTechnicalErrorDialog(
                        source = "sign_in_post_auth",
                        reportId = reportId,
                        title = technicalErrorDialogTitle,
                        message = technicalErrorDialogMessage,
                        technicalDetails = technicalDetails
                    )
                },
                onBack = {
                    if (uiState.requiresFreshSignIn) {
                        signInViewModel.startSignIn()
                        val returnedToEntry = navController.popBackStack(
                            route = SettingsAccountSignInEmailDestination.routePattern,
                            inclusive = false
                        )
                        if (!returnedToEntry) {
                            navController.navigate(SettingsAccountSignInEmailDestination.routePrefix) {
                                popUpTo(SettingsAccountPostAuthDestination.route) { inclusive = true }
                            }
                        }
                    } else if (uiState.canOpenLocalCards) {
                        navController.popBackStack(route = SettingsAccountAuthGraph.route, inclusive = true)
                        navigateToTopLevelDestination(navController, LibraryDestination)
                        navController.popBackStack(route = LibraryDestination.route, inclusive = false)
                        navController.navigate(route = LibraryCardsDestination.route) { launchSingleTop = true }
                    } else {
                        navController.popBackStack()
                    }
                },
                // Back is closed while either failure action runs, because the flag behind this is
                // set for both of them in `runPostAuthFailureActionOnOwnScope`. On the sign-out
                // branch popping this destination would report the person as done while the
                // credential is still on the device; on the recovery-state reset nothing is
                // destroyed, and the closure only keeps the pop from racing the navigation the
                // launch body above still has to perform once the action returns.
                canNavigateBack = isFailureActionInFlight.not(),
                isFailureActionInFlight = isFailureActionInFlight
            )
        }
    }
}

/**
 * The surface that opened this sign-in rides in as a query argument on the graph's start
 * destination, and Navigation copies a destination's arguments onto the parent graph's back stack
 * entry, so the `SettingsAccountAuthGraph` entry carries it too.
 *
 * Reading it from that entry — the single `CloudSignInViewModel` store owner — rather than from
 * each destination is what keeps all three steps on one value: the view model is built once per
 * graph entry, so whichever step composes first would otherwise decide the origin for the rest,
 * including a process-death restore that lands on the code step.
 *
 * An absent or unrecognised value stays `null`, which is what `signin_failed` reports when no
 * product surface opened the sign-in.
 */
private fun signInOriginSurface(authGraphBackStackEntry: NavBackStackEntry): AnalyticsSurface? {
    val originWireValue: String? = authGraphBackStackEntry.arguments
        ?.getString(SettingsAccountSignInEmailDestination.routeArgument)
    return AnalyticsSurface.entries.firstOrNull { surface -> surface.wireValue == originWireValue }
}

@Composable
private fun settingsAccountAuthBackStackEntry(
    navController: NavHostController,
    currentBackStackEntry: NavBackStackEntry
): NavBackStackEntry? {
    return rememberRouteBackStackEntry(
        navController = navController,
        currentBackStackEntry = currentBackStackEntry,
        route = SettingsAccountAuthGraph.route
    )
}

private fun navigateToSettingsAccountStatus(navController: NavHostController) {
    navigateToTopLevelDestination(
        navController = navController,
        destination = SettingsDestination
    )
    navController.navigate(route = SettingsAccountStatusDestination.route)
}

/**
 * Navigation callbacks here run after suspend auth work. Keeping the actual
 * `NavController` mutation on `Dispatchers.Main.immediate` prevents the demo
 * bypass path from resuming on a worker thread and tripping Navigation's
 * lifecycle thread checks in Firebase Test Lab.
 */
private suspend fun runAuthNavigationOnMainThread(action: () -> Unit) {
    withContext(Dispatchers.Main.immediate) {
        action()
    }
}
