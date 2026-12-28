package com.flashcardsopensourceapp.feature.ai.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.net.Uri
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsDictationFailureReason
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsFilePickerKind
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsMediaSource
import com.flashcardsopensourceapp.core.ui.AppTechnicalError
import com.flashcardsopensourceapp.core.ui.AppTechnicalErrorController
import com.flashcardsopensourceapp.core.ui.components.AppTechnicalErrorDialog
import com.flashcardsopensourceapp.core.ui.makeAppTechnicalError
import com.flashcardsopensourceapp.core.ui.nextAppTechnicalErrorReportId
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment
import com.flashcardsopensourceapp.data.local.model.ai.AiChatComposerSuggestion
import com.flashcardsopensourceapp.data.local.model.ai.AiChatDictationState
import com.flashcardsopensourceapp.data.local.model.ai.aiChatMaximumUploadedAttachmentsPerMessage
import com.flashcardsopensourceapp.feature.ai.AiBootstrapErrorPresentation
import com.flashcardsopensourceapp.feature.ai.AiPendingImport
import com.flashcardsopensourceapp.feature.ai.AiUiState
import com.flashcardsopensourceapp.feature.ai.R
import com.flashcardsopensourceapp.feature.ai.aiCatalogDeckPromptCancelTag
import com.flashcardsopensourceapp.feature.ai.aiConversationLoadingTag
import com.flashcardsopensourceapp.feature.ai.aiConversationRetryTag
import com.flashcardsopensourceapp.feature.ai.aiHistoryButtonTag
import com.flashcardsopensourceapp.feature.ai.aiNewChatButtonTag
import com.flashcardsopensourceapp.feature.ai.aiRecoverDraftButtonTag
import com.flashcardsopensourceapp.feature.ai.input.AiAttachmentImport
import com.flashcardsopensourceapp.feature.ai.input.AiAttachmentImportItem
import com.flashcardsopensourceapp.feature.ai.input.AiCapabilityPresentationResult
import com.flashcardsopensourceapp.feature.ai.input.AiComposer
import com.flashcardsopensourceapp.feature.ai.input.AiPhotoPickerEvents
import com.flashcardsopensourceapp.feature.ai.input.AndroidAiChatDictationRecorder
import com.flashcardsopensourceapp.feature.ai.input.AttachmentAction
import com.flashcardsopensourceapp.feature.ai.input.AttachmentSheet
import com.flashcardsopensourceapp.feature.ai.input.aiAttachmentImportAlert
import com.flashcardsopensourceapp.feature.ai.input.aiCapabilityPresentationResult
import com.flashcardsopensourceapp.feature.ai.input.aiChatDocumentImport
import com.flashcardsopensourceapp.feature.ai.input.aiChatDocumentPickerMimeTypes
import com.flashcardsopensourceapp.feature.ai.input.aiChatSelectedUriSize
import com.flashcardsopensourceapp.feature.ai.input.attachAiChatContentUris
import com.flashcardsopensourceapp.feature.ai.input.deleteAiChatCameraCapture
import com.flashcardsopensourceapp.feature.ai.input.dictationAccessAlertFailureReason
import com.flashcardsopensourceapp.feature.ai.input.handleAttachmentAction
import com.flashcardsopensourceapp.feature.ai.input.handleCameraAction
import com.flashcardsopensourceapp.feature.ai.input.handleDictationToggle
import com.flashcardsopensourceapp.feature.ai.input.makeAiChatImageAttachmentFromUri
import com.flashcardsopensourceapp.feature.ai.input.makeAiChatAttachmentFromCameraUri
import com.flashcardsopensourceapp.feature.ai.input.makeAiChatCameraCaptureUri
import com.flashcardsopensourceapp.feature.ai.input.startDictationRecording
import com.flashcardsopensourceapp.feature.ai.runtime.errors.AiAlertState
import com.flashcardsopensourceapp.feature.ai.strings.aiTextProvider
import com.flashcardsopensourceapp.feature.settings.access.AccessCapability
import com.flashcardsopensourceapp.feature.settings.access.AccessStatus
import com.flashcardsopensourceapp.feature.settings.access.hasRequestedAccessPermission
import com.flashcardsopensourceapp.feature.settings.access.openApplicationSettings
import com.flashcardsopensourceapp.feature.settings.access.resolveAccessStatus

// A cold start can reopen Review with a new navigation graph. The activity must still
// deliver the result when chat opens, even if its saved draft key is gone.
@Composable
private fun <Input> rememberAiPicker(
    key: String,
    contract: ActivityResultContract<Input, List<Uri>>,
    onResult: (List<Uri>) -> Unit
): (Input) -> Unit {
    val registry = checkNotNull(LocalActivityResultRegistryOwner.current).activityResultRegistry
    val currentResult by rememberUpdatedState(onResult)
    var launcher by remember { mutableStateOf<ActivityResultLauncher<Input>?>(null) }
    DisposableEffect(registry, key) {
        val registered = registry.register(key, contract) { currentResult(it) }
        launcher = registered
        onDispose { registered.unregister() }
    }
    return { input -> checkNotNull(launcher).launch(input) }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun AiRouteContent(
    uiState: AiUiState,
    pendingImport: AiPendingImport?,
    hasPendingCreateCardPrefill: Boolean,
    onCancelCatalogDeckDraft: (() -> Unit)?,
    onAcceptConsent: () -> Unit,
    onDraftMessageChange: (String) -> Unit,
    onComposerFocusApplied: (Long) -> Unit,
    onApplyComposerSuggestion: (AiChatComposerSuggestion) -> Unit,
    onSendMessage: () -> Unit,
    onCancelStreaming: () -> Unit,
    onNewChat: () -> Unit,
    onRecoverDraft: () -> Unit,
    onOpenHistory: () -> Unit,
    onOpenCustomInstructions: (() -> Unit)?,
    onOpenAccountStatus: () -> Unit,
    onViewPremium: (() -> Unit)?,
    onDismissErrorMessage: () -> Unit,
    onDismissAlert: () -> Unit,
    onAddPendingAttachment: (AiChatAttachment) -> Boolean,
    onImportPendingAttachment: (AiAttachmentImport) -> Unit,
    onCancelAttachmentImport: () -> Unit,
    onRemovePendingAttachment: (String) -> Unit,
    onFilePickerOpened: (AnalyticsFilePickerKind) -> Unit,
    onMediaAttached: (AnalyticsMediaSource) -> Unit,
    onMediaAttachmentFailed: (Throwable) -> Unit,
    onStartDictationPermissionRequest: () -> Unit,
    onStartDictationRecording: () -> Unit,
    onTranscribeRecordedAudio: (String, String, ByteArray) -> Unit,
    onCancelDictation: () -> Unit,
    /**
     * One dictation attempt ended without a transcript. Reported from here rather than from the
     * runtime because these branches — a refused microphone, a recorder that would not start or
     * stop — never reach it: the screen owns the recorder.
     */
    onDictationFailed: (AnalyticsDictationFailureReason) -> Unit,
    // The OS answers to the two runtime permissions this screen asks for, granted or refused. Only
    // the caller knows which surface the person is on, so neither is reported from here.
    onCameraPermissionResult: (Boolean) -> Unit,
    onMicrophonePermissionResult: (Boolean) -> Unit,
    onScreenVisible: () -> Unit,
    onScreenHidden: () -> Unit,
    onWarmUpSessionIfNeeded: () -> Unit,
    onRetryConversationLoad: () -> Unit,
    onLoadOlderMessages: () -> Unit,
    onShowAlert: (AiAlertState) -> Unit,
    onShowErrorMessage: (String) -> Unit,
    technicalErrorController: AppTechnicalErrorController
) {
    val context = LocalContext.current
    val textProvider = remember(context) { aiTextProvider(context = context) }
    val focusManager = LocalFocusManager.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val activity = context as? ComponentActivity
    val dictationRecorder = remember(context) {
        AndroidAiChatDictationRecorder(
            context = context,
            textProvider = textProvider
        )
    }
    var isAttachmentSheetVisible by remember { mutableStateOf(value = false) }
    // Saveable so the result still finds its file after the process is recreated behind the camera.
    var pendingCameraCaptureUri by rememberSaveable { mutableStateOf<String?>(value = null) }
    val currentConsentRequired by rememberUpdatedState(uiState.isConsentRequired)
    val currentDictationState by rememberUpdatedState(uiState.dictationState)
    val currentChatUnavailable by rememberUpdatedState(uiState.isSelectedChatUnavailable)
    val currentWarmUpAction by rememberUpdatedState(onWarmUpSessionIfNeeded)
    val currentCancelDictationAction by rememberUpdatedState(onCancelDictation)
    val currentScreenVisibleAction by rememberUpdatedState(onScreenVisible)
    val currentScreenHiddenAction by rememberUpdatedState(onScreenHidden)
    val currentShowAlertAction by rememberUpdatedState(onShowAlert)
    val currentDictationFailedAction by rememberUpdatedState(onDictationFailed)
    val dismissComposerFocus: () -> Unit = {
        focusManager.clearFocus(force = true)
    }
    val hasLocalDraft = uiState.draftMessage.isNotEmpty() || uiState.pendingAttachments.isNotEmpty()
    val hasLocalConversationContent = hasLocalDraft ||
        uiState.messages.isNotEmpty() ||
        uiState.composerSuggestions.isNotEmpty()
    val isWaitingForImportGuestAccess = pendingImport != null && uiState.needsGuestAccessPreparation
    val isWaitingForCatalogGuestAccess = onCancelCatalogDeckDraft != null && uiState.needsGuestAccessPreparation
    val isWaitingForGuestAccess = isWaitingForImportGuestAccess ||
        isWaitingForCatalogGuestAccess ||
        (hasPendingCreateCardPrefill && uiState.needsGuestAccessPreparation)
    val conversationLoadError = uiState.conversationErrorPresentation.takeIf {
        uiState.isConversationReady.not() && uiState.isConversationLoading.not()
    } ?: uiState.guestAccessPreparationError.takeIf { isWaitingForGuestAccess }
    val showConversation = (isWaitingForGuestAccess.not() || (isWaitingForCatalogGuestAccess && hasLocalDraft)) &&
        (uiState.isConversationReady || (uiState.isConversationLoading && hasLocalConversationContent))
    val showComposer = uiState.isConsentRequired.not() && showConversation
    val retryConversationLoad = onRetryConversationLoad.takeIf { uiState.canRetryConversationLoad }
    val openAccountStatusForLoadError = onOpenAccountStatus.takeIf { uiState.showOpenAccountStatusForConversationError }

    // The camera pair is complete on its success half and incomplete on its failure half, by an OS
    // limitation rather than by choice: `TakePicture` hands back only true or false, so a
    // capture that genuinely failed is indistinguishable from a person backing out of the camera,
    // and both end here reporting nothing. iOS can tell them apart and reports the failure. So an
    // Android camera capture that fails is never reported at all, and `media_upload_failed` carries
    // no `source` to look the gap up by.
    val takePictureLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.TakePicture()
    ) { didCapture: Boolean ->
        val captureUri = Uri.parse(
            requireNotNull(pendingCameraCaptureUri) {
                "AI chat camera result arrived without a pending capture URI."
            }
        )
        pendingCameraCaptureUri = null

        try {
            if (didCapture.not()) {
                return@rememberLauncherForActivityResult
            }

            val attachment = makeAiChatAttachmentFromCameraUri(
                context = context,
                uri = captureUri,
                textProvider = textProvider
            )
            if (onAddPendingAttachment(attachment)) {
                onMediaAttached(AnalyticsMediaSource.CAMERA)
            }
        } catch (error: Exception) {
            currentShowAlertAction(
                aiAttachmentImportAlert(
                    capability = AccessCapability.CAMERA,
                    error = error,
                    textProvider = textProvider
                )
            )
            onMediaAttachmentFailed(error)
        } finally {
            deleteAiChatCameraCapture(
                context = context,
                uri = captureUri
            )
        }
    }
    val launchCamera: () -> Unit = {
        val captureUri = makeAiChatCameraCaptureUri(context = context)
        pendingCameraCaptureUri = captureUri.toString()
        takePictureLauncher.launch(captureUri)
        onFilePickerOpened(AnalyticsFilePickerKind.CAMERA)
    }
    val applicationContext = context.applicationContext
    var pendingPickerDraftKey by rememberSaveable { mutableStateOf<String?>(null) }
    val choosePhoto = rememberAiPicker(
        key = "ai.chat.photos",
        contract = ActivityResultContracts.PickMultipleVisualMedia(aiChatMaximumUploadedAttachmentsPerMessage)
    ) { uris ->
        val origin = pendingPickerDraftKey
        pendingPickerDraftKey = null
        if (uris.isEmpty()) return@rememberAiPicker
        onImportPendingAttachment(
            AiAttachmentImport(
                draftKey = origin,
                items = uris.map { uri ->
                    AiAttachmentImportItem(sizeBytes = { aiChatSelectedUriSize(applicationContext, uri) }) {
                        makeAiChatImageAttachmentFromUri(
                            context = applicationContext,
                            uri = uri,
                            textProvider = textProvider
                        )
                    }
                },
                photoEvents = AiPhotoPickerEvents(
                    onAttached = { onMediaAttached(AnalyticsMediaSource.PHOTO_LIBRARY) },
                    onFailure = onMediaAttachmentFailed
                )
            )
        )
    }
    val chooseDocument = rememberAiPicker(
        key = "ai.chat.documents",
        contract = ActivityResultContracts.OpenMultipleDocuments()
    ) { uris ->
        val origin = pendingPickerDraftKey
        pendingPickerDraftKey = null
        if (uris.isEmpty()) return@rememberAiPicker
        onImportPendingAttachment(
            AiAttachmentImport(
                draftKey = origin,
                items = uris.map { uri ->
                    AiAttachmentImportItem(
                        sizeBytes = { aiChatSelectedUriSize(applicationContext, uri) },
                        stage = aiChatDocumentImport(context = applicationContext, uri = uri, textProvider = textProvider)
                    )
                },
                photoEvents = null
            )
        )
    }
    val importSingleDocument: (suspend () -> AiChatAttachment) -> Unit = { stage ->
        val item = AiAttachmentImportItem(sizeBytes = { null }, stage = stage)
        onImportPendingAttachment(AiAttachmentImport(draftKey = uiState.attachmentDraftKey, items = listOf(item), photoEvents = null))
    }
    val cameraPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission()
    ) { isGranted ->
        // Reported before the host check below: losing the activity changes what this app can do
        // next, not what the person answered.
        onCameraPermissionResult(isGranted)
        if (activity == null) {
            return@rememberLauncherForActivityResult
        }

        val requestedStatus = resolveAccessStatus(
            activity = activity,
            capability = AccessCapability.CAMERA,
            hasRequestedPermission = hasRequestedAccessPermission(
                context = activity,
                capability = AccessCapability.CAMERA
            )
        )
        when (
            val result = aiCapabilityPresentationResult(
                capability = AccessCapability.CAMERA,
                initialStatus = if (isGranted) AccessStatus.ALLOWED else AccessStatus.ASK_EVERY_TIME,
                requestedStatus = if (isGranted) AccessStatus.ALLOWED else requestedStatus,
                textProvider = textProvider
            )
        ) {
            AiCapabilityPresentationResult.Present -> launchCamera()
            AiCapabilityPresentationResult.StopSilently -> Unit
            is AiCapabilityPresentationResult.ShowAlert -> currentShowAlertAction(result.alert)
        }
    }
    val microphonePermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission()
    ) { isGranted ->
        onMicrophonePermissionResult(isGranted)
        if (currentChatUnavailable) return@rememberLauncherForActivityResult
        if (activity == null) {
            currentDictationFailedAction(AnalyticsDictationFailureReason.SERVER_ERROR)
            currentCancelDictationAction()
            return@rememberLauncherForActivityResult
        }

        val requestedStatus = resolveAccessStatus(
            activity = activity,
            capability = AccessCapability.MICROPHONE,
            hasRequestedPermission = hasRequestedAccessPermission(
                context = activity,
                capability = AccessCapability.MICROPHONE
            )
        )
        when (
            val result = aiCapabilityPresentationResult(
                capability = AccessCapability.MICROPHONE,
                initialStatus = if (isGranted) AccessStatus.ALLOWED else AccessStatus.ASK_EVERY_TIME,
                requestedStatus = if (isGranted) AccessStatus.ALLOWED else requestedStatus,
                textProvider = textProvider
            )
        ) {
            AiCapabilityPresentationResult.Present -> {
                startDictationRecording(
                    dictationRecorder = dictationRecorder,
                    textProvider = textProvider,
                    onStartDictationRecording = onStartDictationRecording,
                    onShowAlert = currentShowAlertAction,
                    onCancelDictation = currentCancelDictationAction,
                    onDictationFailed = currentDictationFailedAction
                )
            }

            AiCapabilityPresentationResult.StopSilently -> {
                currentDictationFailedAction(AnalyticsDictationFailureReason.PERMISSION_DENIED)
                currentCancelDictationAction()
            }

            is AiCapabilityPresentationResult.ShowAlert -> {
                currentDictationFailedAction(
                    dictationAccessAlertFailureReason(status = requestedStatus)
                )
                currentCancelDictationAction()
                currentShowAlertAction(result.alert)
            }
        }
    }

    LaunchedEffect(uiState.isConsentRequired) {
        if (uiState.isConsentRequired) {
            return@LaunchedEffect
        }

        onWarmUpSessionIfNeeded()
    }

    LaunchedEffect(Unit) {
        currentScreenVisibleAction()
    }

    LaunchedEffect(uiState.isSelectedChatUnavailable) {
        if (uiState.isSelectedChatUnavailable && currentDictationState != AiChatDictationState.IDLE) {
            if (currentDictationState == AiChatDictationState.RECORDING) {
                currentDictationFailedAction(AnalyticsDictationFailureReason.CANCELLED)
                dictationRecorder.cancelRecording()
            }
            currentCancelDictationAction()
        }
    }

    DisposableEffect(lifecycleOwner, dictationRecorder) {
        // A recording torn down by the lifecycle is the only cancel that reports its own reason:
        // `cancelDictation` cancels the transcription job, which does not exist yet while the
        // recorder runs, so without this the attempt would leave `dictation_started` unpaired and
        // read as a transcript forever. A recording is reported once even though `ON_STOP` and
        // `onDispose` can both run before a recomposition refreshes `currentDictationState`.
        var hasReportedAbandonedDictation = false
        val abandonActiveDictation: () -> Unit = {
            val isRecording = currentDictationState == AiChatDictationState.RECORDING
            if (isRecording && hasReportedAbandonedDictation.not()) {
                hasReportedAbandonedDictation = true
                currentDictationFailedAction(AnalyticsDictationFailureReason.CANCELLED)
            }
            if (
                isRecording
                || currentDictationState == AiChatDictationState.REQUESTING_PERMISSION
            ) {
                dictationRecorder.cancelRecording()
                currentCancelDictationAction()
            }
        }
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_RESUME -> {
                    hasReportedAbandonedDictation = false
                    currentScreenVisibleAction()
                    if (currentConsentRequired.not()) {
                        currentWarmUpAction()
                    }
                }

                Lifecycle.Event.ON_STOP -> {
                    currentScreenHiddenAction()
                    abandonActiveDictation()
                }

                else -> Unit
            }
        }

        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            currentScreenHiddenAction()
            abandonActiveDictation()
        }
    }

    var isComposerDragHovering by remember { mutableStateOf(value = false) }

    AiChatDropTarget(
        isDropAllowed = showComposer && uiState.canAddDraftAttachment && activity != null,
        isComposerDragHovering = isComposerDragHovering,
        onDrop = { event ->
            attachDroppedAiChatContent(
                activity = requireNotNull(activity) {
                    "AI chat accepted a drop without an activity to request its permissions from."
                },
                event = event,
                textProvider = textProvider,
                onAddPendingAttachment = { val _ = onAddPendingAttachment(it) },
                onImportPendingAttachment = importSingleDocument,
                onShowAlert = currentShowAlertAction
            )
        },
        modifier = Modifier.fillMaxSize()
    ) {
        Scaffold(
            topBar = {
                Column {
                    TopAppBar(
                        expandedHeight = 80.dp,
                        title = {
                            Text(
                                text = stringResource(id = R.string.ai_title),
                                style = MaterialTheme.typography.headlineLargeEmphasized,
                                fontWeight = FontWeight.Bold
                            )
                        },
                        actions = {
                            IconButton(
                                onClick = onOpenHistory,
                                enabled = uiState.canOpenChatHistory && isWaitingForImportGuestAccess.not(),
                                modifier = Modifier.testTag(tag = aiHistoryButtonTag)
                            ) {
                                Icon(
                                    painter = painterResource(id = R.drawable.ms_format_list_bulleted),
                                    contentDescription = stringResource(id = R.string.ai_history_content_description)
                                )
                            }
                            IconButton(
                                onClick = onNewChat,
                                enabled = uiState.canStartNewChat && isWaitingForImportGuestAccess.not(),
                                modifier = Modifier.testTag(tag = aiNewChatButtonTag)
                            ) {
                                Icon(
                                    painter = painterResource(id = R.drawable.ms_add_comment),
                                    contentDescription = stringResource(id = R.string.ai_new_chat_content_description)
                                )
                            }
                        }
                    )
                    if (onCancelCatalogDeckDraft != null) {
                        ListItem(
                            content = { Text(stringResource(id = R.string.ai_catalog_deck_prompt_queued)) },
                            trailingContent = {
                                TextButton(
                                    onClick = onCancelCatalogDeckDraft,
                                    modifier = Modifier.testTag(tag = aiCatalogDeckPromptCancelTag)
                                ) {
                                    Text(stringResource(id = R.string.ai_cancel))
                                }
                            }
                        )
                        if (showComposer && isWaitingForCatalogGuestAccess && conversationLoadError == null) {
                            LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                        }
                    }
                    if (uiState.isConsentRequired.not() && pendingImport != null) {
                        ListItem(
                            content = { Text(stringResource(id = R.string.ai_import_pending)) },
                            supportingContent = {
                                Text(
                                    text = pendingImport.fileNames.joinToString(separator = ", "),
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis
                                )
                            },
                            trailingContent = {
                                TextButton(
                                    onClick = pendingImport.onCancel,
                                    modifier = Modifier.testTag(tag = "ai_pending_import_cancel")
                                ) {
                                    Text(stringResource(id = R.string.ai_import_cancel))
                                }
                            }
                        )
                    }
                }
            }
        ) { innerPadding ->
            val contentModifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .consumeWindowInsets(innerPadding)

            if (uiState.isConsentRequired) {
                ConsentGate(
                    currentWorkspaceName = uiState.currentWorkspaceName,
                    pendingImport = pendingImport,
                    onAcceptConsent = onAcceptConsent,
                    modifier = contentModifier
                )
            } else if (uiState.isSelectedChatUnavailable) {
                Column(
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                    modifier = contentModifier.padding(24.dp)
                ) {
                    Text(stringResource(id = R.string.ai_history_unavailable))
                    if (uiState.draftMessage.isNotBlank() || uiState.pendingAttachments.isNotEmpty()) {
                        Button(
                            onClick = onRecoverDraft,
                            enabled = uiState.canOpenChatHistory,
                            modifier = Modifier.testTag(aiRecoverDraftButtonTag)
                        ) {
                            Text(stringResource(id = R.string.ai_recover_draft_in_new_chat))
                        }
                    }
                    Button(onClick = onOpenHistory, enabled = uiState.canOpenChatHistory) {
                        Text(stringResource(id = R.string.ai_history_title))
                    }
                }
            } else if (showConversation.not() && conversationLoadError != null) {
                Box(
                    modifier = contentModifier
                ) {
                    Column(
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(24.dp)
                    ) {
                        Text(stringResource(id = R.string.ai_chat_unavailable_title))
                        AiConversationLoadError(
                            presentation = conversationLoadError,
                            onRetry = retryConversationLoad,
                            onOpenAccountStatus = openAccountStatusForLoadError,
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                }
            } else if (showConversation.not()) {
                AiConversationLoading(modifier = contentModifier)
            } else {
                Column(
                    modifier = contentModifier
                ) {
                    if (conversationLoadError != null) {
                        AiConversationLoadError(
                            presentation = conversationLoadError,
                            onRetry = retryConversationLoad,
                            onOpenAccountStatus = openAccountStatusForLoadError,
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp, vertical = 12.dp)
                        )
                    }
                    AiConversation(
                        conversationScrollStateKey = uiState.conversationScrollStateKey,
                        messages = uiState.messages,
                        composerSuggestions = uiState.composerSuggestions,
                        onApplyComposerSuggestion = onApplyComposerSuggestion,
                        canLoadOlderMessages = uiState.canLoadOlderMessages,
                        isLoadingOlderMessages = uiState.isLoadingOlderMessages,
                        onLoadOlderMessages = onLoadOlderMessages,
                        currentWorkspaceName = uiState.currentWorkspaceName,
                        customInstructions = uiState.customInstructions,
                        onOpenCustomInstructions = onOpenCustomInstructions
                            ?.takeIf { uiState.workspaceId != null }
                            ?.let { openInstructions ->
                                {
                                    dismissComposerFocus()
                                    openInstructions()
                                }
                            },
                        isStreaming = uiState.isStreaming,
                        onOpenAccountStatus = onOpenAccountStatus,
                        onDismissComposerFocus = dismissComposerFocus,
                        contentPadding = PaddingValues(
                            horizontal = 16.dp,
                            vertical = 16.dp
                        ),
                        modifier = Modifier
                            .fillMaxWidth()
                            .weight(weight = 1f)
                    )

                    if (showComposer) {
                        AiComposer(
                            uiState = uiState,
                            onViewPremium = onViewPremium,
                            onDraftMessageChange = onDraftMessageChange,
                            onComposerFocusApplied = onComposerFocusApplied,
                            onApplyComposerSuggestion = onApplyComposerSuggestion,
                            onSendMessage = {
                                dismissComposerFocus()
                                onSendMessage()
                            },
                            onCancelStreaming = onCancelStreaming,
                            onRemovePendingAttachment = onRemovePendingAttachment,
                            onCancelAttachmentImport = onCancelAttachmentImport,
                            onOpenAttachmentMenu = {
                                isAttachmentSheetVisible = true
                            },
                            onToggleDictation = {
                                handleDictationToggle(
                                    activity = activity,
                                    dictationState = uiState.dictationState,
                                    textProvider = textProvider,
                                    dictationRecorder = dictationRecorder,
                                    onStartDictationPermissionRequest = onStartDictationPermissionRequest,
                                    onStartDictationRecording = onStartDictationRecording,
                                    onTranscribeRecordedAudio = onTranscribeRecordedAudio,
                                    onCancelDictation = onCancelDictation,
                                    onDictationFailed = onDictationFailed,
                                    onShowAlert = onShowAlert,
                                    onShowErrorMessage = onShowErrorMessage,
                                    microphonePermissionLauncher = microphonePermissionLauncher
                                )
                            },
                            onComposerDragHoverChange = { isHovering ->
                                isComposerDragHovering = isHovering
                            },
                            onAttachContentUris = { uris ->
                                attachAiChatContentUris(
                                    context = context,
                                    uris = uris,
                                    textProvider = textProvider,
                                    onAddPendingAttachment = { val _ = onAddPendingAttachment(it) },
                                    onImportPendingAttachment = importSingleDocument,
                                    onShowAlert = currentShowAlertAction
                                )
                            },
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                }
            }
        }
    }

    if (isAttachmentSheetVisible) {
        AttachmentSheet(
            onDismiss = {
                isAttachmentSheetVisible = false
            },
            onSelectAction = { action ->
                isAttachmentSheetVisible = false
                if (action != AttachmentAction.TAKE_PHOTO && uiState.attachmentDraftKey == null) {
                    onShowAlert(textProvider.generalError(textProvider.selectedAttachmentNotAddedChatBusy))
                    return@AttachmentSheet
                }
                when (action) {
                    AttachmentAction.TAKE_PHOTO -> {
                        handleCameraAction(
                            activity = activity,
                            textProvider = textProvider,
                            onShowAlert = onShowAlert,
                            onShowErrorMessage = onShowErrorMessage,
                            onLaunchCamera = launchCamera,
                            cameraPermissionLauncher = cameraPermissionLauncher
                        )
                    }

                    AttachmentAction.CHOOSE_PHOTO -> {
                        handleAttachmentAction(
                            capability = AccessCapability.PHOTOS,
                            textProvider = textProvider,
                            onShowAlert = onShowAlert,
                            onPresent = {
                                pendingPickerDraftKey = uiState.attachmentDraftKey
                                choosePhoto(
                                    PickVisualMediaRequest.Builder()
                                        .setMediaType(ActivityResultContracts.PickVisualMedia.ImageOnly)
                                        .setOrderedSelection(true)
                                        .build()
                                )
                                onFilePickerOpened(AnalyticsFilePickerKind.PHOTO_LIBRARY)
                            }
                        )
                    }

                    AttachmentAction.CHOOSE_FILE -> {
                        handleAttachmentAction(
                            capability = AccessCapability.FILES,
                            textProvider = textProvider,
                            onShowAlert = onShowAlert,
                            onPresent = {
                                pendingPickerDraftKey = uiState.attachmentDraftKey
                                chooseDocument(aiChatDocumentPickerMimeTypes())
                                onFilePickerOpened(AnalyticsFilePickerKind.DOCUMENT)
                            }
                        )
                    }
                }
            }
        )
    }

    val activeTechnicalAlert = uiState.activeAlert as? AiAlertState.GeneralError
    val activeTechnicalError = activeTechnicalAlert?.technicalError
    LaunchedEffect(activeTechnicalAlert, activeTechnicalError) {
        if (activeTechnicalAlert == null || activeTechnicalError == null) {
            return@LaunchedEffect
        }

        technicalErrorController.showTechnicalError(
            error = makeAppTechnicalError(
                title = activeTechnicalAlert.title,
                message = activeTechnicalAlert.message,
                throwable = activeTechnicalError
            ),
            throwable = activeTechnicalError
        )
        onDismissAlert()
    }

    if (activeTechnicalError == null) {
        when (val activeAlert = uiState.activeAlert) {
            is AiAlertState.GeneralError -> {
                AppTechnicalErrorDialog(
                    error = AppTechnicalError(
                        reportId = nextAppTechnicalErrorReportId(source = "ai-general-error"),
                        title = activeAlert.title,
                        message = activeAlert.message,
                        technicalDetails = ""
                    ),
                    showDetailsLabel = stringResource(id = R.string.ai_error_show_details),
                    hideDetailsLabel = stringResource(id = R.string.ai_error_hide_details),
                    dismissLabel = stringResource(id = R.string.ai_ok),
                    onDismiss = onDismissAlert
                )
            }

            is AiAlertState.UnsentMessage -> {
                val copyLabel = stringResource(id = R.string.ai_copy_unsent_message)
                AlertDialog(
                    onDismissRequest = onDismissAlert,
                    title = { Text(activeAlert.title) },
                    text = {
                        Column(
                            modifier = Modifier.verticalScroll(rememberScrollState()),
                            verticalArrangement = Arrangement.spacedBy(12.dp)
                        ) {
                            Text(activeAlert.message)
                            if (activeAlert.draftMessage.isNotBlank()) {
                                Text(activeAlert.draftMessage)
                            }
                        }
                    },
                    confirmButton = {
                        TextButton(onClick = onDismissAlert) {
                            Text(stringResource(id = R.string.ai_ok))
                        }
                    },
                    dismissButton = if (activeAlert.draftMessage.isNotBlank()) {
                        {
                            TextButton(
                                onClick = {
                                    context.getSystemService(ClipboardManager::class.java).setPrimaryClip(
                                        ClipData.newPlainText(copyLabel, activeAlert.draftMessage)
                                    )
                                    onDismissAlert()
                                }
                            ) {
                                Text(copyLabel)
                            }
                        }
                    } else {
                        null
                    }
                )
            }

            is AiAlertState.SettingsActionRequired -> {
                AlertDialog(
                    onDismissRequest = onDismissAlert,
                    title = {
                        Text(activeAlert.title)
                    },
                    text = {
                        Text(activeAlert.message)
                    },
                    confirmButton = {
                        if (activeAlert.showsSettingsAction) {
                            TextButton(
                                onClick = {
                                    onDismissAlert()
                                    openApplicationSettings(context = context)
                                }
                            ) {
                                Text(stringResource(id = R.string.ai_open_settings))
                            }
                        } else {
                            TextButton(onClick = onDismissAlert) {
                                Text(stringResource(id = R.string.ai_ok))
                            }
                        }
                    },
                    dismissButton = if (activeAlert.showsSettingsAction) {
                        {
                            TextButton(onClick = onDismissAlert) {
                                Text(stringResource(id = R.string.ai_cancel))
                            }
                        }
                    } else {
                        null
                    }
                )
            }

            is AiAlertState.AiLimitReached -> Unit
            null -> Unit
        }
    }
}

@Composable
private fun AiConversationLoadError(
    presentation: AiBootstrapErrorPresentation,
    onRetry: (() -> Unit)?,
    onOpenAccountStatus: (() -> Unit)?,
    modifier: Modifier
) {
    Column(
        verticalArrangement = Arrangement.spacedBy(12.dp),
        modifier = modifier
    ) {
        AiConversationLoadErrorCard(
            presentation = presentation,
            modifier = Modifier.fillMaxWidth()
        )
        if (onRetry != null) {
            Button(
                onClick = onRetry,
                modifier = Modifier.testTag(tag = aiConversationRetryTag)
            ) {
                Text(stringResource(id = R.string.ai_retry))
            }
        }
        if (onOpenAccountStatus != null) {
            Button(onClick = onOpenAccountStatus) {
                Text(stringResource(id = R.string.ai_open_account_status))
            }
        }
    }
}

@Composable
private fun AiConversationLoadErrorCard(
    presentation: AiBootstrapErrorPresentation,
    modifier: Modifier
) {
    var isShowingDetails by rememberSaveable(presentation.message, presentation.technicalDetails) {
        mutableStateOf(value = false)
    }

    Card(
        modifier = modifier,
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.errorContainer
        )
    ) {
        Column(
            verticalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier.padding(20.dp)
        ) {
            Text(
                text = presentation.message,
                color = MaterialTheme.colorScheme.onErrorContainer
            )

            if (presentation.technicalDetails.isNullOrBlank().not()) {
                TextButton(
                    onClick = { isShowingDetails = isShowingDetails.not() },
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text(
                        text = if (isShowingDetails) {
                            stringResource(id = R.string.ai_error_hide_details)
                        } else {
                            stringResource(id = R.string.ai_error_show_details)
                        }
                    )
                }

                AnimatedVisibility(visible = isShowingDetails) {
                    SelectionContainer {
                        Text(
                            text = presentation.technicalDetails.orEmpty(),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onErrorContainer
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun AiConversationLoading(modifier: Modifier) {
    Box(
        modifier = modifier,
        contentAlignment = Alignment.Center
    ) {
        Column(
            verticalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier
                .padding(24.dp)
                .testTag(tag = aiConversationLoadingTag)
        ) {
            CircularProgressIndicator()
            Text(stringResource(id = R.string.ai_loading_chat_title))
            Text(stringResource(id = R.string.ai_loading_chat_body))
        }
    }
}
