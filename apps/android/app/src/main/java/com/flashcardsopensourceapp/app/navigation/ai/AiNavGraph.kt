package com.flashcardsopensourceapp.app.navigation.ai

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import com.flashcardsopensourceapp.app.analytics.analyticsMediaUploadFailureReason
import com.flashcardsopensourceapp.app.di.AppGraph
import com.flashcardsopensourceapp.app.premium.PremiumPresenter
import com.flashcardsopensourceapp.app.premium.premiumPresentation
import com.flashcardsopensourceapp.feature.ai.runtime.errors.AiAlertState
import com.flashcardsopensourceapp.app.navigation.AiDestination
import com.flashcardsopensourceapp.app.navigation.AiEntryPrefillRequest
import com.flashcardsopensourceapp.app.navigation.rememberRouteBackStackEntry
import com.flashcardsopensourceapp.app.navigation.settings.SettingsAccountStatusDestination
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPaywallEntryPoint
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfigurationMode
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsFileOrigin
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPermission
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsPermissionOutcome
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.data.local.ai.diagnostics.AiChatDiagnosticsLogger
import com.flashcardsopensourceapp.feature.ai.AiCardHandoffResult
import com.flashcardsopensourceapp.feature.ai.AiPendingImport
import com.flashcardsopensourceapp.feature.ai.AiRoute
import com.flashcardsopensourceapp.feature.ai.AiViewModel
import com.flashcardsopensourceapp.feature.ai.createAiViewModelFactory
import com.flashcardsopensourceapp.feature.ai.history.AiChatHistoryListState
import com.flashcardsopensourceapp.feature.ai.history.AiChatHistoryRoute
import com.flashcardsopensourceapp.feature.ai.history.AiChatHistoryViewModel
import com.flashcardsopensourceapp.feature.ai.history.createAiChatHistoryViewModelFactory
import com.flashcardsopensourceapp.feature.settings.ai.AiChatCustomInstructionsLoadState
import com.flashcardsopensourceapp.feature.settings.ai.AiChatCustomInstructionsRoute
import com.flashcardsopensourceapp.feature.settings.ai.AiChatCustomInstructionsViewModel
import com.flashcardsopensourceapp.feature.settings.ai.createAiChatCustomInstructionsViewModelFactory
import kotlinx.coroutines.flow.collectLatest

internal data object AiChatHistoryDestination {
    const val route: String = "ai/history"
}

/** One editor screen, reachable from the AI tab and from Settings, so each entry keeps its own tab selected. */
internal enum class AiChatCustomInstructionsDestination(val route: String) {
    AI(route = "ai/custom-instructions"),
    SETTINGS(route = "settings/current-workspace/custom-instructions")
}

internal fun NavGraphBuilder.registerAiChatCustomInstructionsDestination(
    appGraph: AppGraph,
    navController: NavHostController,
    destination: AiChatCustomInstructionsDestination
) {
    composable(route = destination.route) { backStackEntry ->
        val customInstructionsViewModel = viewModel<AiChatCustomInstructionsViewModel>(
            factory = createAiChatCustomInstructionsViewModelFactory(
                aiChatRepository = appGraph.aiChatRepository
            )
        )
        val uiState by customInstructionsViewModel.uiState.collectAsStateWithLifecycle()
        if (uiState.loadState == AiChatCustomInstructionsLoadState.Unavailable) {
            LaunchedEffect(backStackEntry) {
                if (navController.currentBackStackEntry == backStackEntry) {
                    navController.popBackStack()
                }
            }
            return@composable
        }

        AiChatCustomInstructionsRoute(
            uiState = uiState,
            onRetryLoad = customInstructionsViewModel::reload,
            onSave = customInstructionsViewModel::save,
            onSaved = {
                if (navController.currentBackStackEntry == backStackEntry) {
                    navController.popBackStack()
                }
            },
            onBack = {
                navController.popBackStack()
            }
        )
    }
}

internal fun NavGraphBuilder.registerAiNavGraph(
    appGraph: AppGraph,
    navController: NavHostController,
    premiumPresenter: PremiumPresenter
) {
    composable(route = AiDestination.route) { backStackEntry ->
        val aiViewModel = sharedAiViewModel(
            appGraph = appGraph,
            viewModelStoreOwner = backStackEntry
        )
        val uiState by aiViewModel.uiState.collectAsStateWithLifecycle()
        val usage by aiViewModel.aiUsageState.collectAsStateWithLifecycle()
        val lastRefusal by aiViewModel.limitRefusal.collectAsStateWithLifecycle()
        val importRequests = remember(appGraph) { appGraph.appHandoffCoordinator.observeAiImport() }
        val importRequest by importRequests.collectAsStateWithLifecycle()
        val cloudSettingsFlow = remember(appGraph) { appGraph.cloudAccountRepository.observeCloudSettings() }
        val cloudSettings by cloudSettingsFlow.collectAsStateWithLifecycle(initialValue = null)
        val configurationFlow = remember(appGraph) { appGraph.cloudAccountRepository.observeServerConfiguration() }
        val configuration by configurationFlow.collectAsStateWithLifecycle(initialValue = null)
        val instructionsScopeFlow = remember(appGraph) { appGraph.aiChatRepository.observeCustomInstructionsScope() }
        val instructionsScope by instructionsScopeFlow.collectAsStateWithLifecycle(initialValue = null)
        LaunchedEffect(
            importRequest?.requestId,
            cloudSettings?.installationId,
            cloudSettings?.linkedUserId,
            cloudSettings?.cloudState,
            cloudSettings?.activeWorkspaceId,
            configuration,
            uiState.workspaceId,
            uiState.isConsentRequired,
            uiState.isCardHandoffReady,
            uiState.isComposerBusy,
            uiState.isImportingAttachment
        ) {
            val request = importRequest ?: return@LaunchedEffect
            appGraph.aiImportHandoffCoordinator.deliver(
                request = request,
                handoff = aiViewModel::handoffImportToChat
            )
        }

        val activeBackStackEntry by navController.currentBackStackEntryAsState()
        val entryPrefillRequests = remember(appGraph) { appGraph.appHandoffCoordinator.observeAiEntryPrefill() }
        val entryPrefillRequest by entryPrefillRequests.collectAsStateWithLifecycle()
        val createCardRequest = (entryPrefillRequest as? AiEntryPrefillRequest.CreateCard)
            ?.takeIf { it.destinationEntryId == backStackEntry.id }
        val catalogRequest = entryPrefillRequest as? AiEntryPrefillRequest.CatalogDeck
        val cardHandoffRequests = remember(appGraph) { appGraph.appHandoffCoordinator.observeAiCardHandoff() }
        val cardHandoffRequest by cardHandoffRequests.collectAsStateWithLifecycle()
        val isAiChatCurrent = activeBackStackEntry == backStackEntry
        val quotaRefusal = uiState.activeAlert as? AiAlertState.AiLimitReached
        LaunchedEffect(quotaRefusal?.requestId, isAiChatCurrent) {
            val refusal = quotaRefusal ?: return@LaunchedEffect
            if (isAiChatCurrent && aiViewModel.consumeLimitRefusal(refusal)) {
                premiumPresenter.showAiLimit(refusal = refusal)
            }
        }
        val lowBalance = uiState.remainingAiMessagesNotice == 1 &&
            configuration?.mode == CloudServiceConfigurationMode.OFFICIAL &&
            (usage?.entitlement ?: premiumPresenter.entitlement)?.hasPremiumAi == false
        val limitOptions = lastRefusal?.takeIf {
            (usage == null || uiState.remainingAiMessagesNotice == 0) && !appGraph.aiChatRepository.isOwnOpenAiKeyActive()
        }
        val canOpenCatalogDeckDraft = uiState.canOpenCatalogDeckDraft &&
            importRequest == null &&
            cardHandoffRequest == null

        LaunchedEffect(createCardRequest?.requestId) {
            val request = createCardRequest ?: return@LaunchedEffect
            appGraph.observeCreateCardAiPrefillScope(origin = request.origin).collectLatest { scope ->
                if (scope == null) {
                    appGraph.appHandoffCoordinator.consumeAiEntryPrefill(requestId = request.requestId)
                } else if (scope.cloudState != CloudAccountState.DISCONNECTED) {
                    backStackEntry.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
                        val applied = aiViewModel.applyCreateCardPrefillWhenReady(
                            prefill = request.prefill,
                            scope = scope,
                            isCurrent = {
                                navController.currentBackStackEntry?.id == request.destinationEntryId &&
                                    entryPrefillRequests.value?.requestId == request.requestId &&
                                    appGraph.isCurrentCreateCardAiPrefillScope(scope = scope)
                            }
                        )
                        if (applied) {
                            appGraph.appHandoffCoordinator.consumeAiEntryPrefill(requestId = request.requestId)
                        }
                    }
                }
            }
        }

        LaunchedEffect(
            catalogRequest?.requestId,
            cloudSettings?.installationId,
            cloudSettings?.linkedUserId,
            cloudSettings?.cloudState,
            cloudSettings?.activeWorkspaceId,
            uiState.workspaceId,
            uiState.canEditDraft,
            uiState.isConsentRequired,
            uiState.isConversationReady,
            canOpenCatalogDeckDraft,
            isAiChatCurrent
        ) {
            val request = catalogRequest ?: return@LaunchedEffect
            if (
                uiState.isConsentRequired ||
                uiState.isConversationReady.not() ||
                entryPrefillRequests.value?.requestId != request.requestId
            ) {
                return@LaunchedEffect
            }
            if (canOpenCatalogDeckDraft && isAiChatCurrent) {
                appGraph.deliverCatalogAiPrefill(request = request) { prefill, workspaceId ->
                    navController.currentBackStackEntry == backStackEntry &&
                        aiViewModel.uiState.value.workspaceId == workspaceId &&
                        importRequests.value == null &&
                        cardHandoffRequests.value == null &&
                        aiViewModel.applyCatalogDeckPrefill(prefill = prefill)
                }
            }
        }

        LaunchedEffect(
            cardHandoffRequest?.requestId,
            uiState.isCardHandoffReady,
            uiState.dictationState
        ) {
            val request = cardHandoffRequest ?: return@LaunchedEffect
            AiChatDiagnosticsLogger.info(
                event = "ai_nav_handoff_effect_started",
                fields = listOf(
                    "requestId" to request.requestId.toString(),
                    "cardId" to request.cardId,
                    "uiCardHandoffReady" to uiState.isCardHandoffReady.toString(),
                    "uiConsentRequired" to uiState.isConsentRequired.toString(),
                    "uiConversationReady" to uiState.isConversationReady.toString(),
                    "uiConversationLoading" to uiState.isConversationLoading.toString(),
                    "uiDictationState" to uiState.dictationState.name,
                    "uiPendingAttachmentCount" to uiState.pendingAttachments.size.toString(),
                    "uiDraftLength" to uiState.draftMessage.length.toString()
                )
            )
            if (uiState.isCardHandoffReady.not()) {
                AiChatDiagnosticsLogger.info(
                    event = "ai_nav_handoff_effect_deferred",
                    fields = listOf(
                        "requestId" to request.requestId.toString(),
                        "cardId" to request.cardId,
                        "uiCardHandoffReady" to uiState.isCardHandoffReady.toString(),
                        "isConsentRequired" to uiState.isConsentRequired.toString(),
                        "uiConversationReady" to uiState.isConversationReady.toString(),
                        "uiConversationLoading" to uiState.isConversationLoading.toString(),
                        "uiDictationState" to uiState.dictationState.name
                    )
                )
                return@LaunchedEffect
            }
            val handoffResult = aiViewModel.handoffCardToChat(
                cardId = request.cardId,
                frontText = request.frontText,
                backText = request.backText,
                tags = request.tags
            )
            AiChatDiagnosticsLogger.info(
                event = "ai_nav_handoff_effect_finished",
                fields = listOf(
                    "requestId" to request.requestId.toString(),
                    "cardId" to request.cardId,
                    "handoffResult" to handoffResult.name
                )
            )
            when (handoffResult) {
                AiCardHandoffResult.APPLIED,
                AiCardHandoffResult.REQUIRES_FRESH_CHAT -> {
                    appGraph.appHandoffCoordinator.consumeAiCardHandoff(requestId = request.requestId)
                }

                AiCardHandoffResult.DEFERRED -> Unit
            }
        }

        fun abandonCreateCardPrefill() {
            createCardRequest?.let { request ->
                appGraph.appHandoffCoordinator.consumeAiEntryPrefill(requestId = request.requestId)
            }
        }

        val createCardPrefillVersion = uiState.createCardPrefillVersion
        AiRoute(
            uiState = uiState,
            pendingImport = importRequest?.let { request ->
                AiPendingImport(
                    fileNames = request.aiImport.attachments.map { attachment -> attachment.fileName },
                    onCancel = { appGraph.appHandoffCoordinator.cancelAiImport(requestId = request.requestId) }
                )
            },
            hasPendingCreateCardPrefill = createCardRequest != null && isAiChatCurrent,
            onCancelCatalogDeckDraft = catalogRequest?.let { request ->
                { appGraph.appHandoffCoordinator.consumeAiEntryPrefill(requestId = request.requestId) }
            },
            onAcceptConsent = aiViewModel::acceptConsent,
            onDraftMessageChange = { draftMessage ->
                aiViewModel.updateDraftMessage(
                    draftMessage = draftMessage,
                    createCardPrefillVersion = createCardPrefillVersion
                )
            },
            onComposerFocusApplied = aiViewModel::acknowledgeComposerFocusRequest,
            onApplyComposerSuggestion = aiViewModel::applyComposerSuggestion,
            onSendMessage = aiViewModel::sendMessage,
            onCancelStreaming = {
                appGraph.analytics.track(AnalyticsEvent.ChatStopRequested)
                aiViewModel.cancelStreaming()
            },
            onNewChat = {
                appGraph.analytics.track(AnalyticsEvent.ChatNewRequested)
                abandonCreateCardPrefill()
                aiViewModel.clearConversation()
            },
            onRecoverDraft = {
                appGraph.analytics.track(AnalyticsEvent.ChatNewRequested)
                abandonCreateCardPrefill()
                aiViewModel.recoverUnavailableDraft()
            },
            onOpenHistory = {
                appGraph.analytics.track(AnalyticsEvent.ChatHistoryOpened)
                navController.navigate(route = AiChatHistoryDestination.route) {
                    launchSingleTop = true
                }
            },
            onOpenCustomInstructions = instructionsScope?.takeIf { it.workspaceId == uiState.workspaceId }?.let {
                {
                    navController.navigate(route = AiChatCustomInstructionsDestination.AI.route) {
                        launchSingleTop = true
                    }
                }
            },
            onOpenAccountStatus = {
                navController.navigate(route = SettingsAccountStatusDestination.route)
            },
            onViewPremium = if (lowBalance) {
                { premiumPresenter.showOffer(premiumPresentation(AnalyticsPaywallEntryPoint.AI_LOW_BALANCE)) }
            } else limitOptions?.let { refusal -> { premiumPresenter.showAiLimit(refusal) } },
            onDismissErrorMessage = aiViewModel::dismissErrorMessage,
            onDismissAlert = aiViewModel::dismissAlert,
            onAddPendingAttachment = aiViewModel::addPendingAttachment,
            onImportPendingAttachment = aiViewModel::importPendingAttachment,
            onCancelAttachmentImport = aiViewModel::cancelAttachmentImport,
            onRemovePendingAttachment = aiViewModel::removePendingAttachment,
            onFilePickerOpened = { kind ->
                appGraph.analytics.track(
                    event = AnalyticsEvent.FilePickerOpened(origin = AnalyticsFileOrigin.Chat, kind = kind)
                )
            },
            onMediaAttached = { source ->
                appGraph.analytics.track(
                    event = AnalyticsEvent.MediaAttached(
                        source = source,
                        screen = AnalyticsSurface.AI
                    )
                )
            },
            onMediaAttachmentFailed = { error ->
                appGraph.analytics.track(
                    event = AnalyticsEvent.MediaUploadFailed(
                        reason = analyticsMediaUploadFailureReason(error = error),
                        screen = AnalyticsSurface.AI
                    )
                )
            },
            onStartDictationPermissionRequest = aiViewModel::startDictationPermissionRequest,
            onStartDictationRecording = aiViewModel::startDictationRecording,
            onTranscribeRecordedAudio = aiViewModel::transcribeRecordedAudio,
            onCancelDictation = aiViewModel::cancelDictation,
            onDictationFailed = { reason ->
                appGraph.analytics.track(event = AnalyticsEvent.DictationFailed(reason = reason))
            },
            // The per-capability screen under settings asks for these same two permissions, and
            // `permission_prompt_answered` carries no property naming the asker: its surface is the
            // event's own `screen`. Each entry point therefore names where its own person is, so an
            // attachment or dictation refusal here stays distinguishable from one made in settings.
            onCameraPermissionResult = { isGranted ->
                reportAiPermissionResult(
                    appGraph = appGraph,
                    permission = AnalyticsPermission.CAMERA,
                    isGranted = isGranted
                )
            },
            onMicrophonePermissionResult = { isGranted ->
                reportAiPermissionResult(
                    appGraph = appGraph,
                    permission = AnalyticsPermission.MICROPHONE,
                    isGranted = isGranted
                )
            },
            onScreenVisible = aiViewModel::onScreenVisible,
            onScreenHidden = aiViewModel::onScreenHidden,
            onWarmUpSessionIfNeeded = aiViewModel::warmUpLinkedSessionIfNeeded,
            onRetryConversationLoad = aiViewModel::retryConversationBootstrap,
            onLoadOlderMessages = aiViewModel::loadOlderMessages,
            onShowAlert = aiViewModel::showAlert,
            onShowErrorMessage = aiViewModel::showErrorMessage,
            technicalErrorController = appGraph.appMessageBus
        )
    }

    registerAiChatHistoryDestination(
        appGraph = appGraph,
        navController = navController
    )
    registerAiChatCustomInstructionsDestination(
        appGraph = appGraph,
        navController = navController,
        destination = AiChatCustomInstructionsDestination.AI
    )
}

private fun NavGraphBuilder.registerAiChatHistoryDestination(
    appGraph: AppGraph,
    navController: NavHostController
) {
    composable(route = AiChatHistoryDestination.route) { backStackEntry ->
        val aiBackStackEntry = rememberRouteBackStackEntry(
            navController = navController,
            currentBackStackEntry = backStackEntry,
            route = AiDestination.route
        ) ?: return@composable
        val aiViewModel = sharedAiViewModel(
            appGraph = appGraph,
            viewModelStoreOwner = aiBackStackEntry
        )
        val aiUiState by aiViewModel.uiState.collectAsStateWithLifecycle()
        val workspaceId = aiUiState.workspaceId ?: return@composable
        val historyViewModel = aiChatHistoryViewModel(
            appGraph = appGraph,
            viewModelStoreOwner = backStackEntry,
            archiveHistorySession = aiViewModel::archiveHistorySession,
            listDraftSessions = aiViewModel::listDraftSessions,
            workspaceId = workspaceId
        )
        val historyUiState by historyViewModel.uiState.collectAsStateWithLifecycle()

        val listedSessions = (historyUiState.listState as? AiChatHistoryListState.Loaded)?.sessions.orEmpty()
        LaunchedEffect(listedSessions, aiUiState.unlistedRunSessionIds) {
            if (aiUiState.unlistedRunSessionIds.isNotEmpty()) {
                aiViewModel.acknowledgeListedHistorySessions(
                    workspaceId = workspaceId,
                    sessionIds = listedSessions.map { summary -> summary.sessionId }.toSet()
                )
            }
        }

        LaunchedEffect(historyUiState.archivedSessionIds) {
            val archivedSessionIds = historyUiState.archivedSessionIds
            if (archivedSessionIds.isEmpty()) return@LaunchedEffect
            historyViewModel.consumeArchivedChats(sessionIds = archivedSessionIds)
            if (navController.currentBackStackEntry == backStackEntry &&
                archivedSessionIds.any { sessionId ->
                    aiViewModel.isSelectedChatUnavailable(workspaceId = workspaceId, sessionId = sessionId)
                }
            ) {
                navController.popBackStack(route = AiDestination.route, inclusive = false)
            }
        }

        AiChatHistoryRoute(
            uiState = historyUiState,
            currentSessionId = aiUiState.chatSessionId,
            isCurrentChatArchiveDisabled = aiUiState.isStreaming,
            unlistedRunSessionIds = aiUiState.unlistedRunSessionIds,
            unavailableSessionIds = aiUiState.unavailableSessionIds,
            onSearchQueryChange = historyViewModel::updateSearchQuery,
            onRefresh = historyViewModel::refresh,
            onRetry = historyViewModel::retry,
            onLoadMore = historyViewModel::loadMore,
            onOpenSession = { sessionId, isKnownRemote ->
                val isDifferentChat = sessionId != aiUiState.chatSessionId
                if (aiViewModel.selectHistorySession(workspaceId = workspaceId, sessionId = sessionId, isKnownRemote = isKnownRemote)) {
                    if (isDifferentChat) appGraph.analytics.track(AnalyticsEvent.ChatSwitched)
                    navController.popBackStack(route = AiDestination.route, inclusive = false)
                }
            },
            onRenameSession = historyViewModel::renameSession,
            onArchiveSession = historyViewModel::archiveSession,
            onBack = {
                navController.popBackStack()
            }
        )
    }
}

/** Every AI destination shares the one live-chat ViewModel owned by the AI root entry. */
@Composable
internal fun sharedAiViewModel(
    appGraph: AppGraph,
    viewModelStoreOwner: ViewModelStoreOwner
): AiViewModel {
    return viewModel(
        viewModelStoreOwner = viewModelStoreOwner,
        factory = createAiViewModelFactory(
            aiChatRepository = appGraph.aiChatRepository,
            guestDrafts = appGraph.aiGuestDrafts,
            syncRepository = appGraph.syncRepository,
            autoSyncEventRepository = appGraph.autoSyncEventRepository,
            recentTagBadges = appGraph.recentTagBadges,
            workspaceRepository = appGraph.workspaceRepository,
            cloudAccountRepository = appGraph.cloudAccountRepository,
            composerSuggestionsEnabled = appGraph.aiChatSuggestionsEnabled,
            appVersion = appGraph.appPackageInfo.versionName,
            versionCode = appGraph.appPackageInfo.longVersionCode.toInt(),
            observability = appGraph.observability,
            analytics = appGraph.analytics
        )
    )
}

@Composable
private fun aiChatHistoryViewModel(
    appGraph: AppGraph,
    viewModelStoreOwner: ViewModelStoreOwner,
    archiveHistorySession: suspend (String, String) -> Unit,
    listDraftSessions: suspend (String) -> Map<String, String?>,
    workspaceId: String
): AiChatHistoryViewModel {
    return viewModel(
        viewModelStoreOwner = viewModelStoreOwner,
        key = "ai_chat_history_$workspaceId",
        factory = createAiChatHistoryViewModelFactory(
            aiChatRepository = appGraph.aiChatRepository,
            archiveHistorySession = archiveHistorySession,
            listDraftSessions = listDraftSessions,
            workspaceId = workspaceId
        )
    )
}

private fun reportAiPermissionResult(
    appGraph: AppGraph,
    permission: AnalyticsPermission,
    isGranted: Boolean
) {
    appGraph.analytics.track(
        event = AnalyticsEvent.PermissionPromptAnswered(
            permission = permission,
            outcome = if (isGranted) {
                AnalyticsPermissionOutcome.GRANTED
            } else {
                AnalyticsPermissionOutcome.DENIED
            },
            screen = AnalyticsSurface.AI
        )
    )
}
