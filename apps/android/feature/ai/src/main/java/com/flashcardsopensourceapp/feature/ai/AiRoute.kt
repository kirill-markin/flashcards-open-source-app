package com.flashcardsopensourceapp.feature.ai

import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.runtime.Composable
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsDictationFailureReason
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsFilePickerKind
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsMediaSource
import com.flashcardsopensourceapp.core.ui.AppTechnicalErrorController
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment
import com.flashcardsopensourceapp.data.local.model.ai.AiChatComposerSuggestion
import com.flashcardsopensourceapp.feature.ai.runtime.errors.AiAlertState
import com.flashcardsopensourceapp.feature.ai.ui.AiRouteContent

data class AiPendingImport(val fileNames: List<String>, val onCancel: () -> Unit)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AiRoute(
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
    onImportPendingAttachment: (suspend () -> AiChatAttachment) -> Unit,
    onCancelAttachmentImport: () -> Unit,
    onRemovePendingAttachment: (String) -> Unit,
    onFilePickerOpened: (AnalyticsFilePickerKind) -> Unit,
    onMediaAttached: (AnalyticsMediaSource) -> Unit,
    onMediaAttachmentFailed: (Throwable) -> Unit,
    onStartDictationPermissionRequest: () -> Unit,
    onStartDictationRecording: () -> Unit,
    onTranscribeRecordedAudio: (String, String, ByteArray) -> Unit,
    onCancelDictation: () -> Unit,
    onDictationFailed: (AnalyticsDictationFailureReason) -> Unit,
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
    AiRouteContent(
        uiState = uiState,
        pendingImport = pendingImport,
        hasPendingCreateCardPrefill = hasPendingCreateCardPrefill,
        onCancelCatalogDeckDraft = onCancelCatalogDeckDraft,
        onAcceptConsent = onAcceptConsent,
        onDraftMessageChange = onDraftMessageChange,
        onComposerFocusApplied = onComposerFocusApplied,
        onApplyComposerSuggestion = onApplyComposerSuggestion,
        onSendMessage = onSendMessage,
        onCancelStreaming = onCancelStreaming,
        onNewChat = onNewChat,
        onRecoverDraft = onRecoverDraft,
        onOpenHistory = onOpenHistory,
        onOpenCustomInstructions = onOpenCustomInstructions,
        onOpenAccountStatus = onOpenAccountStatus,
        onViewPremium = onViewPremium,
        onDismissErrorMessage = onDismissErrorMessage,
        onDismissAlert = onDismissAlert,
        onAddPendingAttachment = onAddPendingAttachment,
        onImportPendingAttachment = onImportPendingAttachment,
        onCancelAttachmentImport = onCancelAttachmentImport,
        onRemovePendingAttachment = onRemovePendingAttachment,
        onFilePickerOpened = onFilePickerOpened,
        onMediaAttached = onMediaAttached,
        onMediaAttachmentFailed = onMediaAttachmentFailed,
        onStartDictationPermissionRequest = onStartDictationPermissionRequest,
        onStartDictationRecording = onStartDictationRecording,
        onTranscribeRecordedAudio = onTranscribeRecordedAudio,
        onCancelDictation = onCancelDictation,
        onDictationFailed = onDictationFailed,
        onCameraPermissionResult = onCameraPermissionResult,
        onMicrophonePermissionResult = onMicrophonePermissionResult,
        onScreenVisible = onScreenVisible,
        onScreenHidden = onScreenHidden,
        onWarmUpSessionIfNeeded = onWarmUpSessionIfNeeded,
        onRetryConversationLoad = onRetryConversationLoad,
        onLoadOlderMessages = onLoadOlderMessages,
        onShowAlert = onShowAlert,
        onShowErrorMessage = onShowErrorMessage,
        technicalErrorController = technicalErrorController
    )
}
