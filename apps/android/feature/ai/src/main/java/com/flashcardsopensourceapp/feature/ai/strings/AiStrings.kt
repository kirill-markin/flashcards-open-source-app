package com.flashcardsopensourceapp.feature.ai.strings

import android.content.Context
import com.flashcardsopensourceapp.core.ui.bidiWrap
import com.flashcardsopensourceapp.core.ui.currentResourceLocale
import com.flashcardsopensourceapp.data.local.ai.remote.StandaloneAiChatRefusal
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachmentLimitViolation
import com.flashcardsopensourceapp.data.local.model.ai.AiChatToolCallStatus
import com.flashcardsopensourceapp.data.local.model.ai.aiChatAttachmentUnsupportedTypeCode
import com.flashcardsopensourceapp.data.local.model.ai.openAiApiKeyInvalidCode
import com.flashcardsopensourceapp.feature.ai.R
import com.flashcardsopensourceapp.feature.ai.runtime.errors.AiAlertState
import com.flashcardsopensourceapp.feature.ai.runtime.errors.AiAttachmentSettingsSource
import com.flashcardsopensourceapp.feature.settings.access.AccessCapability
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale

data class AiTextProvider(
    val loadingLabel: String,
    val unavailableLabel: String,
    val requestFailed: String,
    val bootstrapNetworkErrorMessage: String,
    val bootstrapGenericErrorMessage: String,
    val bootstrapAccountStatusErrorMessage: String,
    val noSpeechRecorded: String,
    val cardHandoffRequiresNewChat: String,
    val entryPrefillRequiresNewChat: String,
    val importWorkspaceChanged: String,
    val importChatReplaced: String,
    val importRetryUnavailable: String,
    val draftRecoveryFailed: String,
    val importPersistenceFailed: String,
    val importDraftChanged: String,
    val importAttachmentsUnavailable: String,
    val responseInProgress: String,
    val chatNotCurrentNotice: String,
    val chatNotCurrentImportNotice: String,
    val chatNotCurrentUnsentMessageNotice: String,
    val chatFailed: String,
    val chatErrorRunDeadlineReached: String,
    val chatErrorRunInterrupted: String,
    val chatErrorRuntime: String,
    val chatErrorProvider: String,
    val chatErrorProviderAuthFailed: String,
    val chatErrorProviderRateLimited: String,
    val chatErrorProviderUnavailable: String,
    val chatErrorProviderAborted: String,
    val chatErrorContextLengthExceeded: String,
    val chatErrorConsentRequired: String,
    val chatErrorOpenAiApiKeyInvalid: String,
    val liveStreamEndedBeforeCompletion: String,
    val errorTitle: String,
    val dictationRequestingPermission: String,
    val dictationRecording: String,
    val dictationTranscribing: String,
    val cameraUnavailableInHost: String,
    val cameraPermissionUnavailable: String,
    val audioRecordingFinishFailed: String,
    val microphoneUnavailableInHost: String,
    val microphonePermissionUnavailable: String,
    val audioRecordingStartFailed: String,
    val selectedAttachmentCouldNotBeAdded: String,
    val attachmentBatchNotAdded: String,
    private val attachmentBatchItemErrorFormat: String,
    val selectedAttachmentNotAddedChatBusy: String,
    val cameraUnavailableOnDevice: String,
    val microphoneUnavailableOnDevice: String,
    val photoAccessUnavailableOnDevice: String,
    val fileAccessUnavailableOnDevice: String,
    val dictationRecordingNotActive: String,
    val dictationRecordingFileMissing: String,
    val capturedPhotoEncodeFailed: String,
    val selectedImageReadFailed: String,
    val selectedItemNotImage: String,
    val selectedFileReadFailed: String,
    val selectedFileEmpty: String,
    val selectedFileNameUnavailable: String,
    val selectedFileTypeUnsupported: String,
    val selectedFileTypeUnsupportedWithExtensionFormat: String,
    val attachmentTooLarge: String,
    val attachmentUploadsTooMany: String,
    val attachmentImagesTooLarge: String,
    val attachmentUploadFailed: String,
    val attachmentUploadNotFound: String,
    val attachmentFileMissing: String,
    val attachmentUnsupportedTitle: String,
    val attachmentUnsupportedMessage: String,
    val requestTooLargeTitle: String,
    val requestTooLargeMessage: String,
    val serverChatOfficialUnavailable: String,
    val serverChatCustomUnavailable: String,
    val serverDictationOfficialUnavailable: String,
    val serverDictationCustomUnavailable: String,
    val entryPrefillCreateCatalogDeckFormat: String,
    val microphoneSettingsTitle: String,
    val microphoneSettingsMessage: String,
    val cameraSettingsTitle: String,
    val cameraSettingsMessage: String,
    val photosSettingsTitle: String,
    val photosSettingsMessage: String,
    val filesSettingsTitle: String,
    val filesSettingsMessage: String,
    val toolSql: String,
    val toolSqlQuery: String,
    val toolSqlExecute: String,
    val toolListWorkspaces: String,
    val toolGetGuide: String,
    val toolNextReviewCard: String,
    val toolRevealAnswer: String,
    val toolSubmitReview: String,
    val toolCodeExecution: String,
    val toolGeneratedCardImage: String,
    val toolWebSearch: String,
    val toolRunning: String,
    val toolDone: String,
    val consentRequiredMessage: String,
    val aiLimitReachedGuestMessage: String,
    val guestQuotaButtonTitle: String,
    private val aiLimitReachedAccountMessageFormat: String,
    /** The account refusal while the renewal day is not known yet. */
    val aiLimitReachedAccountMessageWithoutDate: String,
    private val standaloneGuestChatUnavailable: String,
    private val standaloneGuestChatMonthlyLimit: String,
    private val standaloneGuestChatSharedDailyLimit: String,
    private val standaloneGuestChatTextOnly: String,
    private val ownOpenAiKeyErrorPrefix: String,
    private val messageWithRequestIdFormat: String,
    private val bidiLocale: Locale
) {
    fun generalError(message: String): AiAlertState {
        return AiAlertState.GeneralError(
            title = errorTitle,
            message = message,
            technicalError = null
        )
    }

    fun standaloneChatRefusalAlert(refusal: StandaloneAiChatRefusal): AiAlertState {
        return generalError(
            message = when (refusal) {
                StandaloneAiChatRefusal.UNAVAILABLE -> standaloneGuestChatUnavailable
                StandaloneAiChatRefusal.MONTHLY_LIMIT -> standaloneGuestChatMonthlyLimit
                StandaloneAiChatRefusal.SHARED_DAILY_LIMIT -> standaloneGuestChatSharedDailyLimit
                StandaloneAiChatRefusal.TEXT_ONLY -> standaloneGuestChatTextOnly
            }
        )
    }

    fun technicalError(
        message: String,
        throwable: Throwable
    ): AiAlertState {
        return AiAlertState.GeneralError(
            title = errorTitle,
            message = message,
            technicalError = throwable
        )
    }

    fun requestTooLargeAlert(): AiAlertState {
        return AiAlertState.GeneralError(
            title = requestTooLargeTitle,
            message = requestTooLargeMessage,
            technicalError = null
        )
    }

    /** Titled like [requestTooLargeAlert]: both refuse a turn before anything is sent. */
    fun attachmentLimitAlert(violation: AiChatAttachmentLimitViolation): AiAlertState {
        return AiAlertState.GeneralError(
            title = requestTooLargeTitle,
            message = when (violation) {
                AiChatAttachmentLimitViolation.FILE_TOO_LARGE -> attachmentTooLarge
                AiChatAttachmentLimitViolation.TOO_MANY_UPLOADS -> attachmentUploadsTooMany
                AiChatAttachmentLimitViolation.IMAGES_TOO_LARGE -> attachmentImagesTooLarge
            },
            technicalError = null
        )
    }

    fun attachmentBatchItemError(position: Int, total: Int, reason: String): String {
        return attachmentBatchItemErrorFormat.format(bidiLocale, position, total, reason)
    }

    fun attachmentUnsupportedAlert(): AiAlertState {
        return AiAlertState.GeneralError(
            title = attachmentUnsupportedTitle,
            message = attachmentUnsupportedMessage,
            technicalError = null
        )
    }

    fun microphoneSettingsAlert(): AiAlertState {
        return AiAlertState.SettingsActionRequired(
            title = microphoneSettingsTitle,
            message = microphoneSettingsMessage
        )
    }

    fun attachmentSettingsAlert(source: AiAttachmentSettingsSource): AiAlertState {
        return when (source) {
            AiAttachmentSettingsSource.CAMERA -> AiAlertState.SettingsActionRequired(
                title = cameraSettingsTitle,
                message = cameraSettingsMessage
            )

            AiAttachmentSettingsSource.PHOTOS -> AiAlertState.SettingsActionRequired(
                title = photosSettingsTitle,
                message = photosSettingsMessage
            )

            AiAttachmentSettingsSource.FILES -> AiAlertState.SettingsActionRequired(
                title = filesSettingsTitle,
                message = filesSettingsMessage
            )
        }
    }

    fun deviceUnavailableMessage(capability: AccessCapability): String {
        return when (capability) {
            AccessCapability.CAMERA -> cameraUnavailableOnDevice
            AccessCapability.MICROPHONE -> microphoneUnavailableOnDevice
            AccessCapability.PHOTOS -> photoAccessUnavailableOnDevice
            AccessCapability.FILES -> fileAccessUnavailableOnDevice
        }
    }

    fun toolLabel(name: String): String {
        return when (name) {
            // The server is still moving off "sql" toward split sql_query/sql_execute
            // names, but this branch stays forever: stored chat transcripts replay
            // historic tool calls under that name.
            "sql" -> toolSql
            "sql_query" -> toolSqlQuery
            "sql_execute" -> toolSqlExecute
            "list_workspaces" -> toolListWorkspaces
            "get_guide" -> toolGetGuide
            "next_review_card" -> toolNextReviewCard
            "reveal_answer" -> toolRevealAnswer
            "submit_review" -> toolSubmitReview
            "code_execution", "code_interpreter" -> toolCodeExecution
            "add_generated_image_to_card" -> toolGeneratedCardImage
            "web_search" -> toolWebSearch
            else -> name
        }
    }

    fun toolStatus(status: AiChatToolCallStatus): String {
        return when (status) {
            AiChatToolCallStatus.STARTED -> toolRunning
            AiChatToolCallStatus.COMPLETED -> toolDone
        }
    }

    fun messageWithRequestId(message: String, requestId: String): String {
        return messageWithRequestIdFormat.format(
            bidiWrap(
                text = message,
                locale = bidiLocale
            ),
            bidiWrap(
                text = requestId,
                locale = bidiLocale
            )
        )
    }

    fun aiLimitReachedAccountMessage(monthEndsAtMillis: Long): String {
        val renewalDate = DateTimeFormatter
            .ofLocalizedDate(FormatStyle.MEDIUM)
            .withLocale(bidiLocale)
            .format(Instant.ofEpochMilli(monthEndsAtMillis).atZone(ZoneId.systemDefault()))
        return aiLimitReachedAccountMessageFormat.format(
            bidiWrap(
                text = renewalDate,
                locale = bidiLocale
            )
        )
    }

    /** A run's terminal error by its server code; the stored text for no code and for codes newer than this build. */
    fun chatErrorText(errorCode: String?, storedText: String): String {
        return when (errorCode) {
            "CHAT_RUN_DEADLINE_REACHED" -> chatErrorRunDeadlineReached
            "CHAT_RUN_INTERRUPTED" -> chatErrorRunInterrupted
            "CHAT_RUNTIME_ERROR" -> chatErrorRuntime
            "CHAT_PROVIDER_ERROR" -> chatErrorProvider
            "CHAT_PROVIDER_AUTH_FAILED" -> chatErrorProviderAuthFailed
            "CHAT_PROVIDER_RATE_LIMITED" -> chatErrorProviderRateLimited
            "CHAT_PROVIDER_UNAVAILABLE" -> chatErrorProviderUnavailable
            "CHAT_PROVIDER_ABORTED" -> chatErrorProviderAborted
            "CHAT_CONTEXT_LENGTH_EXCEEDED" -> chatErrorContextLengthExceeded
            aiChatAttachmentUnsupportedTypeCode -> attachmentUnsupportedMessage
            "AI_CONSENT_REQUIRED" -> chatErrorConsentRequired
            openAiApiKeyInvalidCode -> chatErrorOpenAiApiKeyInvalid
            else -> storedText
        }
    }

    /** The provider's text stays unchanged below the prefix. */
    fun ownOpenAiKeyErrorMessage(providerMessage: String): String {
        return "$ownOpenAiKeyErrorPrefix\n\n$providerMessage"
    }

    fun unsupportedFileType(extension: String): String {
        val normalizedExtension = extension.trim().lowercase()
        if (normalizedExtension.isEmpty()) {
            return selectedFileTypeUnsupported
        }

        return selectedFileTypeUnsupportedWithExtensionFormat.format(
            bidiWrap(
                text = normalizedExtension,
                locale = bidiLocale
            )
        )
    }

}

fun aiTextProvider(context: Context): AiTextProvider {
    return AiTextProvider(
        loadingLabel = context.getString(R.string.ai_loading),
        unavailableLabel = context.getString(R.string.ai_unavailable),
        requestFailed = context.getString(R.string.ai_request_failed),
        bootstrapNetworkErrorMessage = context.getString(R.string.ai_bootstrap_network_error_message),
        bootstrapGenericErrorMessage = context.getString(R.string.ai_bootstrap_generic_error_message),
        bootstrapAccountStatusErrorMessage = context.getString(R.string.ai_bootstrap_account_status_error_message),
        noSpeechRecorded = context.getString(R.string.ai_no_speech_recorded),
        cardHandoffRequiresNewChat = context.getString(R.string.ai_card_handoff_requires_new_chat),
        entryPrefillRequiresNewChat = context.getString(R.string.ai_entry_prefill_import_pending),
        importWorkspaceChanged = context.getString(R.string.ai_import_workspace_changed),
        importChatReplaced = context.getString(R.string.ai_import_chat_replaced),
        importRetryUnavailable = context.getString(R.string.ai_import_retry_unavailable),
        draftRecoveryFailed = context.getString(R.string.ai_draft_recovery_failed),
        importPersistenceFailed = context.getString(R.string.ai_import_persistence_failed),
        importDraftChanged = context.getString(R.string.ai_import_draft_changed),
        importAttachmentsUnavailable = context.getString(R.string.ai_import_attachments_unavailable),
        responseInProgress = context.getString(R.string.ai_response_in_progress),
        chatNotCurrentNotice = context.getString(R.string.ai_chat_not_current_notice),
        chatNotCurrentImportNotice = context.getString(R.string.ai_chat_not_current_import_notice),
        chatNotCurrentUnsentMessageNotice = context.getString(R.string.ai_chat_not_current_unsent_message_notice),
        chatFailed = context.getString(R.string.ai_chat_failed),
        chatErrorRunDeadlineReached = context.getString(R.string.ai_chat_error_run_deadline_reached),
        chatErrorRunInterrupted = context.getString(R.string.ai_chat_error_run_interrupted),
        chatErrorRuntime = context.getString(R.string.ai_chat_error_runtime),
        chatErrorProvider = context.getString(R.string.ai_chat_error_provider),
        chatErrorProviderAuthFailed = context.getString(R.string.ai_chat_error_provider_auth_failed),
        chatErrorProviderRateLimited = context.getString(R.string.ai_chat_error_provider_rate_limited),
        chatErrorProviderUnavailable = context.getString(R.string.ai_chat_error_provider_unavailable),
        chatErrorProviderAborted = context.getString(R.string.ai_chat_error_provider_aborted),
        chatErrorContextLengthExceeded = context.getString(R.string.ai_chat_error_context_length_exceeded),
        chatErrorConsentRequired = context.getString(R.string.ai_chat_error_consent_required),
        chatErrorOpenAiApiKeyInvalid = context.getString(R.string.ai_chat_error_openai_api_key_invalid),
        liveStreamEndedBeforeCompletion = context.getString(R.string.ai_live_stream_ended_before_completion),
        errorTitle = context.getString(R.string.ai_alert_error_title),
        dictationRequestingPermission = context.getString(R.string.ai_dictation_requesting_permission),
        dictationRecording = context.getString(R.string.ai_dictation_recording),
        dictationTranscribing = context.getString(R.string.ai_dictation_transcribing),
        cameraUnavailableInHost = context.getString(R.string.ai_camera_unavailable_in_host),
        cameraPermissionUnavailable = context.getString(R.string.ai_camera_permission_unavailable),
        audioRecordingFinishFailed = context.getString(R.string.ai_audio_recording_finish_failed),
        microphoneUnavailableInHost = context.getString(R.string.ai_microphone_unavailable_in_host),
        microphonePermissionUnavailable = context.getString(R.string.ai_microphone_permission_unavailable),
        audioRecordingStartFailed = context.getString(R.string.ai_audio_recording_start_failed),
        selectedAttachmentCouldNotBeAdded = context.getString(R.string.ai_selected_attachment_could_not_be_added),
        attachmentBatchNotAdded = context.getString(R.string.ai_attachment_batch_not_added),
        attachmentBatchItemErrorFormat = context.getString(R.string.ai_attachment_batch_item_error),
        selectedAttachmentNotAddedChatBusy = context.getString(R.string.ai_selected_attachment_not_added_chat_busy),
        cameraUnavailableOnDevice = context.getString(R.string.ai_camera_unavailable_on_device),
        microphoneUnavailableOnDevice = context.getString(R.string.ai_microphone_unavailable_on_device),
        photoAccessUnavailableOnDevice = context.getString(R.string.ai_photo_access_unavailable_on_device),
        fileAccessUnavailableOnDevice = context.getString(R.string.ai_file_access_unavailable_on_device),
        dictationRecordingNotActive = context.getString(R.string.ai_dictation_recording_not_active),
        dictationRecordingFileMissing = context.getString(R.string.ai_dictation_recording_file_missing),
        capturedPhotoEncodeFailed = context.getString(R.string.ai_captured_photo_encode_failed),
        selectedImageReadFailed = context.getString(R.string.ai_selected_image_read_failed),
        selectedItemNotImage = context.getString(R.string.ai_selected_item_not_image),
        selectedFileReadFailed = context.getString(R.string.ai_selected_file_read_failed),
        selectedFileEmpty = context.getString(R.string.ai_selected_file_empty),
        selectedFileNameUnavailable = context.getString(R.string.ai_selected_file_name_unavailable),
        selectedFileTypeUnsupported = context.getString(R.string.ai_selected_file_type_unsupported),
        selectedFileTypeUnsupportedWithExtensionFormat = context.getString(R.string.ai_selected_file_type_unsupported_with_extension),
        attachmentTooLarge = context.getString(R.string.ai_attachment_too_large),
        attachmentUploadsTooMany = context.getString(R.string.ai_attachment_uploads_too_many),
        attachmentImagesTooLarge = context.getString(R.string.ai_attachment_images_too_large),
        attachmentUploadFailed = context.getString(R.string.ai_attachment_upload_failed),
        attachmentUploadNotFound = context.getString(R.string.ai_attachment_upload_not_found),
        attachmentFileMissing = context.getString(R.string.ai_attachment_file_missing),
        attachmentUnsupportedTitle = context.getString(R.string.ai_attachment_unsupported_title),
        attachmentUnsupportedMessage = context.getString(R.string.ai_attachment_unsupported_message),
        requestTooLargeTitle = context.getString(R.string.ai_request_too_large_title),
        requestTooLargeMessage = context.getString(R.string.ai_request_too_large_message),
        serverChatOfficialUnavailable = context.getString(R.string.ai_server_chat_official_unavailable),
        serverChatCustomUnavailable = context.getString(R.string.ai_server_chat_custom_unavailable),
        serverDictationOfficialUnavailable = context.getString(R.string.ai_server_dictation_official_unavailable),
        serverDictationCustomUnavailable = context.getString(R.string.ai_server_dictation_custom_unavailable),
        entryPrefillCreateCatalogDeckFormat = context.getString(R.string.ai_entry_prefill_create_catalog_deck),
        microphoneSettingsTitle = context.getString(R.string.ai_alert_microphone_title),
        microphoneSettingsMessage = context.getString(R.string.ai_alert_microphone_message),
        cameraSettingsTitle = context.getString(R.string.ai_alert_camera_title),
        cameraSettingsMessage = context.getString(R.string.ai_alert_camera_message),
        photosSettingsTitle = context.getString(R.string.ai_alert_photos_title),
        photosSettingsMessage = context.getString(R.string.ai_alert_photos_message),
        filesSettingsTitle = context.getString(R.string.ai_alert_files_title),
        filesSettingsMessage = context.getString(R.string.ai_alert_files_message),
        toolSql = context.getString(R.string.ai_tool_sql),
        toolSqlQuery = context.getString(R.string.ai_tool_sql_query),
        toolSqlExecute = context.getString(R.string.ai_tool_sql_execute),
        toolListWorkspaces = context.getString(R.string.ai_tool_list_workspaces),
        toolGetGuide = context.getString(R.string.ai_tool_get_guide),
        toolNextReviewCard = context.getString(R.string.ai_tool_next_review_card),
        toolRevealAnswer = context.getString(R.string.ai_tool_reveal_answer),
        toolSubmitReview = context.getString(R.string.ai_tool_submit_review),
        toolCodeExecution = context.getString(R.string.ai_tool_code_execution),
        toolGeneratedCardImage = context.getString(R.string.ai_tool_generated_card_image),
        toolWebSearch = context.getString(R.string.ai_tool_web_search),
        toolRunning = context.getString(R.string.ai_tool_running),
        toolDone = context.getString(R.string.ai_tool_done),
        consentRequiredMessage = context.getString(R.string.ai_consent_required_message),
        aiLimitReachedGuestMessage = context.getString(R.string.ai_limit_reached_guest_message),
        guestQuotaButtonTitle = context.getString(R.string.ai_guest_quota_button_title),
        aiLimitReachedAccountMessageFormat = context.getString(R.string.ai_limit_reached_account_message),
        aiLimitReachedAccountMessageWithoutDate = context.getString(
            R.string.ai_limit_reached_account_message_without_date
        ),
        ownOpenAiKeyErrorPrefix = context.getString(R.string.ai_own_openai_key_error_prefix),
        standaloneGuestChatUnavailable = context.getString(R.string.ai_standalone_guest_chat_unavailable),
        standaloneGuestChatMonthlyLimit = context.getString(R.string.ai_standalone_guest_chat_monthly_limit),
        standaloneGuestChatSharedDailyLimit = context.getString(R.string.ai_standalone_guest_chat_shared_daily_limit),
        standaloneGuestChatTextOnly = context.getString(R.string.ai_standalone_guest_chat_text_only),
        messageWithRequestIdFormat = context.getString(R.string.ai_message_with_request_id),
        bidiLocale = currentResourceLocale(resources = context.resources)
    )
}

fun testAiTextProvider(): AiTextProvider {
    return AiTextProvider(
        loadingLabel = "Loading...",
        unavailableLabel = "Unavailable",
        requestFailed = "AI request failed.",
        bootstrapNetworkErrorMessage = "We could not connect to AI. Check your connection and try again.",
        bootstrapGenericErrorMessage = "AI chat could not be loaded. Try again.",
        bootstrapAccountStatusErrorMessage = "AI chat needs your cloud account status to be resolved before it can load.",
        noSpeechRecorded = "No speech was recorded.",
        cardHandoffRequiresNewChat = "Start a new chat before handing off a card to AI.",
        entryPrefillRequiresNewChat = "An import is pending in this chat. Open a new chat, then try Create with AI again.",
        importWorkspaceChanged = "The workspace, account, or server changed. Open Library and start the import again.",
        importChatReplaced = "The active chat changed. Return to Library and start the import again.",
        importRetryUnavailable = "This draft can no longer be retried safely. Check whether the decks were imported before starting again from Library.",
        draftRecoveryFailed = "Could not move the draft. Try again.",
        importPersistenceFailed = "Could not save the import’s progress on this device. Try sending the same draft again.",
        importDraftChanged = "This import changed while it was sending. Close and reopen the app to load the latest draft.",
        importAttachmentsUnavailable = "File attachments are unavailable in AI chat. Try importing again when attachments are available.",
        responseInProgress = "A response is already in progress. Wait for it to finish or stop it before sending another message.",
        chatNotCurrentNotice = "This chat was replaced by a newer one. Your message is still in the box — send it again.",
        chatNotCurrentImportNotice = "The current chat has a pending import. Finish it or start a new chat before sending your message.",
        chatNotCurrentUnsentMessageNotice = "Your message was not sent. It could not be moved to the current chat.",
        chatFailed = "AI chat failed.",
        chatErrorRunDeadlineReached = "This took too long, so I stopped. Everything already saved is kept. Write \"continue\" to finish the rest.",
        chatErrorRunInterrupted = "The AI response was interrupted before it finished. Please try again.",
        chatErrorRuntime = "The AI response failed before it could finish. Please try again.",
        chatErrorProvider = "The AI service could not complete the response. Please try again.",
        chatErrorProviderAuthFailed = "The AI service could not authenticate the request. Please try again later.",
        chatErrorProviderRateLimited = "The AI service is rate limited right now. Please try again in a few minutes.",
        chatErrorProviderUnavailable = "The AI service is temporarily unavailable. Please try again soon.",
        chatErrorProviderAborted = "The AI request was interrupted. Please try again.",
        chatErrorContextLengthExceeded = "This conversation has grown too long for the AI to continue. Please start a new chat to keep going.",
        chatErrorConsentRequired = "AI consent was withdrawn or superseded. Review the disclosure and grant consent before sending another message.",
        chatErrorOpenAiApiKeyInvalid = "Your OpenAI key does not work. Check it in Settings.",
        liveStreamEndedBeforeCompletion = "AI live stream ended before message completion.",
        errorTitle = "Error",
        dictationRequestingPermission = "Requesting microphone access...",
        dictationRecording = "Recording audio...",
        dictationTranscribing = "Transcribing audio...",
        cameraUnavailableInHost = "Camera is unavailable in this Android host.",
        cameraPermissionUnavailable = "Camera permission is unavailable.",
        audioRecordingFinishFailed = "Audio recording could not be finished.",
        microphoneUnavailableInHost = "Microphone is unavailable in this Android host.",
        microphonePermissionUnavailable = "Microphone permission is unavailable.",
        audioRecordingStartFailed = "Audio recording could not be started.",
        selectedAttachmentCouldNotBeAdded = "The selected attachment could not be added.",
        attachmentBatchNotAdded = "No new attachments added",
        attachmentBatchItemErrorFormat = "Item %1\$d of %2\$d\n%3\$s",
        selectedAttachmentNotAddedChatBusy = "The selected attachment was not added because the chat was busy. Wait a moment, then attach it again.",
        cameraUnavailableOnDevice = "Camera is not available on this device.",
        microphoneUnavailableOnDevice = "Microphone is not available on this device.",
        photoAccessUnavailableOnDevice = "Photo access is not available on this device.",
        fileAccessUnavailableOnDevice = "File access is not available on this device.",
        dictationRecordingNotActive = "Dictation recording is not active.",
        dictationRecordingFileMissing = "Dictation recording file is missing.",
        capturedPhotoEncodeFailed = "Captured photo could not be encoded.",
        selectedImageReadFailed = "Selected image could not be read.",
        selectedItemNotImage = "Selected item is not an image.",
        selectedFileReadFailed = "Selected file could not be read.",
        selectedFileEmpty = "Selected file is empty.",
        selectedFileNameUnavailable = "Selected file name is unavailable.",
        selectedFileTypeUnsupported = "Selected file type is unsupported.",
        selectedFileTypeUnsupportedWithExtensionFormat = "Unsupported file type: .%1\$s",
        attachmentTooLarge = "This file is too large for AI chat. Files can be at most 100 MB, and images at most 10 MB.",
        attachmentUploadsTooMany = "A message can carry at most 10 attached files. Send some of them in another message.",
        attachmentImagesTooLarge = "The images attached to one message can be at most 15 MB together. Send some of them in another message.",
        attachmentUploadFailed = "An attached file could not be uploaded. Check your connection and send the message again.",
        attachmentUploadNotFound = "An attached file was not found on the server: its upload failed or expired. Send the message again.",
        attachmentFileMissing = "An attached file is no longer on this device. Remove it, attach it again, then send the message.",
        attachmentUnsupportedTitle = "Unsupported file type",
        attachmentUnsupportedMessage = "This file type is not supported for AI chat. Remove the file or save it as PDF, TXT, CSV, JSON, XML, Markdown, HTML, Python, JavaScript, TypeScript, YAML, XLS/XLSX, DOCX, ZIP, Anki APKG/COLPKG, Mochi, Noji OFC, or an image, then try again.",
        requestTooLargeTitle = "Message is too large",
        requestTooLargeMessage = "AI chat can’t send this much content at once. Remove one or more attachments, choose a smaller file or photo, or split the request and try again.",
        serverChatOfficialUnavailable = "AI is temporarily unavailable on the official server. Try again later.",
        serverChatCustomUnavailable = "AI is unavailable on this server. Contact the server operator.",
        serverDictationOfficialUnavailable = "AI dictation is temporarily unavailable on the official server. Try again later.",
        serverDictationCustomUnavailable = "AI dictation is unavailable on this server. Contact the server operator.",
        entryPrefillCreateCatalogDeckFormat = "Help me create a flashcard deck about %1\$s.",
        microphoneSettingsTitle = "Microphone access needed",
        microphoneSettingsMessage = "Microphone access is turned off for Nibomo. Open Settings to allow it.",
        cameraSettingsTitle = "Camera access needed",
        cameraSettingsMessage = "Camera access is turned off for Nibomo. Open Settings to allow it.",
        photosSettingsTitle = "Photo access needed",
        photosSettingsMessage = "Photo access is turned off for Nibomo. Open Settings to allow it.",
        filesSettingsTitle = "File access needed",
        filesSettingsMessage = "File access is turned off for Nibomo. Open Settings to allow it.",
        toolSql = "SQL",
        toolSqlQuery = "SQL query",
        toolSqlExecute = "SQL write",
        toolListWorkspaces = "List workspaces",
        toolGetGuide = "Get guide",
        toolNextReviewCard = "Next review card",
        toolRevealAnswer = "Reveal answer",
        toolSubmitReview = "Submit review",
        toolCodeExecution = "Code execution",
        toolGeneratedCardImage = "Generate card image",
        toolWebSearch = "Web search",
        toolRunning = "Running",
        toolDone = "Done",
        consentRequiredMessage = "Review AI data use and accept it on this device before using AI features.",
        aiLimitReachedGuestMessage = "You've used this month's free AI messages. Create an account or add your own OpenAI key in Settings to keep going.",
        guestQuotaButtonTitle = "Create account or Log in",
        aiLimitReachedAccountMessageFormat = "You've used this month's AI messages. They renew on %1\$s. You can add your own OpenAI key in Settings to keep going.",
        aiLimitReachedAccountMessageWithoutDate = "You've used this month's AI messages. You can add your own OpenAI key in Settings to keep going.",
        ownOpenAiKeyErrorPrefix = "Your own OpenAI key is on. OpenAI returned this error for your key. Fix it in your OpenAI account and try again.",
        standaloneGuestChatUnavailable = "This server does not fund AI chat for this guest session. Ask the server operator about guest access.",
        standaloneGuestChatMonthlyLimit = "You’ve used this month’s guest AI chat messages. Try again on the first of next month (UTC).",
        standaloneGuestChatSharedDailyLimit = "Guests have used today’s shared AI chat messages. Try again after midnight UTC.",
        standaloneGuestChatTextOnly = "This server funds guest chat for plain text only. Remove the attachments or start a new text-only chat.",
        messageWithRequestIdFormat = "%1\$s Request ID: %2\$s",
        bidiLocale = Locale.ENGLISH
    )
}
