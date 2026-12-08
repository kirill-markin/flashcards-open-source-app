package com.flashcardsopensourceapp.app.prompts.feedback

import android.content.Context
import com.flashcardsopensourceapp.app.R
import com.flashcardsopensourceapp.core.observability.AndroidExceptionIssueEvent
import com.flashcardsopensourceapp.core.observability.AndroidFeedbackPromptAction
import com.flashcardsopensourceapp.core.observability.AndroidFeedbackPromptTrigger
import com.flashcardsopensourceapp.core.observability.AppObservability
import com.flashcardsopensourceapp.core.ui.TransientMessageController
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.feedback.CloudFeedbackPromptEventType
import com.flashcardsopensourceapp.data.local.model.feedback.CloudFeedbackPromptOwner
import com.flashcardsopensourceapp.data.local.model.feedback.CloudFeedbackTrigger
import com.flashcardsopensourceapp.data.local.model.feedback.cloudFeedbackMessageMaximumLength
import com.flashcardsopensourceapp.data.local.model.feedback.toFeedbackPromptOwner
import com.flashcardsopensourceapp.data.local.repository.FeedbackRepository
import java.io.IOException
import java.util.UUID
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

data class FeedbackPromptUiState(
    val isVisible: Boolean,
    val trigger: CloudFeedbackTrigger,
    val automaticPromptEventId: String?,
    val message: String,
    val isSubmitting: Boolean,
    val errorMessage: String?
)

private data class PendingAutomaticFeedbackPresentation(
    val eventId: String,
    val identityKey: FeedbackPromptIdentityKey,
    val owner: CloudFeedbackPromptOwner
) {
    val hasClaim: Boolean get() = owner.cloudState == CloudAccountState.LINKED
}

class FeedbackPromptController(
    private val appScope: CoroutineScope,
    context: Context,
    private val feedbackRepository: FeedbackRepository,
    private val promptStore: FeedbackPromptStore,
    private val messageController: TransientMessageController,
    private val observability: AppObservability,
    private val appVersion: String,
    private val versionCode: Int,
    private val cloudSettingsProvider: () -> CloudSettings
) {
    private val applicationContext = context.applicationContext
    private val initialFeedbackPromptIdentityKey = currentFeedbackIdentityKey()
    private val activeFeedbackPromptIdentityKeyMutable = MutableStateFlow(initialFeedbackPromptIdentityKey)
    private val uiStateMutable = MutableStateFlow(
        FeedbackPromptUiState(
            isVisible = false,
            trigger = CloudFeedbackTrigger.SETTINGS,
            automaticPromptEventId = null,
            message = promptStore.loadState(identityKey = initialFeedbackPromptIdentityKey).draftMessage,
            isSubmitting = false,
            errorMessage = null
        )
    )
    private val contextMutable = MutableStateFlow(
        FeedbackPromptContext(
            isAppResumed = false,
            isAuthFlowActive = false,
            isAppModalActive = false
        )
    )
    private val pendingAutomaticPresentation = AtomicReference<PendingAutomaticFeedbackPresentation?>(null)

    fun observeUiState(): StateFlow<FeedbackPromptUiState> {
        return uiStateMutable.asStateFlow()
    }

    fun updateAppContext(context: FeedbackPromptContext) {
        contextMutable.value = context
        if (isAutomaticPromptContextBlocked(context = context).not()) {
            return
        }

        val currentUiState = uiStateMutable.value
        if (
            currentUiState.isVisible.not() ||
            currentUiState.trigger != CloudFeedbackTrigger.AUTOMATIC ||
            currentUiState.isSubmitting
        ) {
            return
        }

        closePrompt(currentUiState = currentUiState)
    }

    /** Only an automatic showing stamps this clock, so feedback sent from Settings never delays it. */
    fun lastAutomaticPromptShownAtMillis(): Long? {
        return promptStore.loadState(identityKey = currentFeedbackIdentityKey())
            .lastAutomaticFeedbackPromptShownAtMillis
    }

    suspend fun tryShowAutomaticPrompt(canPresent: () -> Boolean): Boolean {
        if (!canPresent() || isAutomaticPromptContextBlocked(context = contextMutable.value)) {
            return false
        }

        val cloudSettings = cloudSettingsProvider()
        val presentation = PendingAutomaticFeedbackPresentation(
            eventId = UUID.randomUUID().toString(),
            identityKey = feedbackPromptIdentityKey(cloudSettings = cloudSettings),
            owner = cloudSettings.toFeedbackPromptOwner()
        )
        if (presentation.hasClaim && !claimAutomaticPrompt(presentation = presentation, canPresent = canPresent)) {
            return false
        }
        showAutomaticPrompt(presentation = presentation)
        return true
    }

    private suspend fun claimAutomaticPrompt(
        presentation: PendingAutomaticFeedbackPresentation,
        canPresent: () -> Boolean
    ): Boolean {
        try {
            val response = feedbackRepository.recordAutomaticPromptEvent(
                owner = presentation.owner,
                feedbackPromptEventId = presentation.eventId,
                eventType = CloudFeedbackPromptEventType.AUTOMATIC_PROMPT_CLAIMED,
                nowMillis = System.currentTimeMillis()
            )
            val state = checkNotNull(response) { "An account feedback prompt requires an active cloud session." }
            val granted = checkNotNull(state.automaticPromptClaimGranted) {
                "Feedback prompt claim response is missing its decision."
            }
            if (!granted) {
                val shownAt = state.lastAutomaticPromptShownAtMillis
                if (shownAt != null && isCurrentPromptOwner(presentation)) {
                    promptStore.recordAutomaticPromptShown(identityKey = presentation.identityKey, nowMillis = shownAt)
                }
                return false
            }
            if (
                !isCurrentPromptOwner(presentation) ||
                !currentCoroutineContext().isActive ||
                !canPresent() ||
                isAutomaticPromptContextBlocked(context = contextMutable.value)
            ) {
                cancelAutomaticPromptClaim(presentation)
                return false
            }
            return true
        } catch (error: CancellationException) {
            cancelAutomaticPromptClaim(presentation)
            throw error
        } catch (error: Exception) {
            cancelAutomaticPromptClaim(presentation)
            captureAutomaticFeedbackPromptException(
                error = error,
                promptAction = AndroidFeedbackPromptAction.AUTOMATIC_PROMPT_CLAIM_FAILED
            )
            return false
        }
    }

    private fun isCurrentPromptOwner(presentation: PendingAutomaticFeedbackPresentation): Boolean {
        return cloudSettingsProvider().toFeedbackPromptOwner() == presentation.owner
    }

    private fun cancelAutomaticPromptClaim(presentation: PendingAutomaticFeedbackPresentation) {
        appScope.launch {
            if (!isCurrentPromptOwner(presentation)) {
                return@launch
            }
            reportAutomaticPromptEvent(
                presentation = presentation,
                eventType = CloudFeedbackPromptEventType.AUTOMATIC_PROMPT_CLAIM_CANCELLED,
                promptAction = AndroidFeedbackPromptAction.AUTOMATIC_PROMPT_CLAIM_CANCEL_FAILED,
                nowMillis = System.currentTimeMillis()
            )
        }
    }

    fun openSettingsFeedback() {
        val currentUiState = uiStateMutable.value
        if (currentUiState.isVisible) {
            return
        }

        val identityKey = currentFeedbackIdentityKey()
        activeFeedbackPromptIdentityKeyMutable.value = identityKey
        uiStateMutable.value = currentUiState.copy(
            isVisible = true,
            trigger = CloudFeedbackTrigger.SETTINGS,
            automaticPromptEventId = null,
            message = promptStore.loadState(identityKey = identityKey).draftMessage,
            isSubmitting = false,
            errorMessage = null
        )
    }

    fun updateMessage(message: String) {
        val currentUiState = uiStateMutable.value
        if (currentUiState.isVisible.not() || currentUiState.isSubmitting) {
            return
        }

        promptStore.saveDraftMessage(
            identityKey = activeFeedbackPromptIdentityKeyMutable.value,
            message = message
        )
        uiStateMutable.value = currentUiState.copy(
            message = message,
            errorMessage = null
        )
    }

    fun dismiss() {
        val currentUiState = uiStateMutable.value
        if (currentUiState.isVisible.not() || currentUiState.isSubmitting) {
            return
        }

        closePrompt(currentUiState = currentUiState)
    }

    private fun closePrompt(currentUiState: FeedbackPromptUiState) {
        val pending = pendingAutomaticPresentation.getAndSet(null)
        promptStore.saveDraftMessage(
            identityKey = activeFeedbackPromptIdentityKeyMutable.value,
            message = currentUiState.message
        )
        uiStateMutable.value = currentUiState.copy(
            isVisible = false,
            automaticPromptEventId = null,
            errorMessage = null
        )
        if (pending?.hasClaim == true) {
            cancelAutomaticPromptClaim(pending)
        }
    }

    fun markVisibleDialogShown(eventId: String) {
        val currentUiState = uiStateMutable.value
        if (currentUiState.isVisible.not() || currentUiState.trigger != CloudFeedbackTrigger.AUTOMATIC) {
            return
        }
        if (isAutomaticPromptContextBlocked(context = contextMutable.value)) {
            return
        }
        val pending = pendingAutomaticPresentation.get() ?: return
        if (pending.eventId != eventId) {
            return
        }
        if (!isCurrentPromptOwner(pending)) {
            closePrompt(currentUiState = currentUiState)
            return
        }
        if (!pendingAutomaticPresentation.compareAndSet(pending, null)) {
            return
        }
        val nowMillis = System.currentTimeMillis()
        promptStore.recordAutomaticPromptShown(identityKey = pending.identityKey, nowMillis = nowMillis)
        appScope.launch {
            if (!isCurrentPromptOwner(pending)) {
                return@launch
            }
            reportAutomaticPromptEvent(
                presentation = pending,
                eventType = CloudFeedbackPromptEventType.AUTOMATIC_PROMPT_SHOWN,
                promptAction = AndroidFeedbackPromptAction.AUTOMATIC_PROMPT_SHOWN_RECORD_FAILED,
                nowMillis = nowMillis
            )
        }
    }

    fun submit() {
        val currentUiState = uiStateMutable.value
        if (currentUiState.isVisible.not() || currentUiState.isSubmitting) {
            return
        }

        val trimmedMessage = currentUiState.message.trim()
        val validationError = validateFeedbackMessage(message = trimmedMessage)
        if (validationError != null) {
            uiStateMutable.value = currentUiState.copy(errorMessage = validationError)
            return
        }

        uiStateMutable.value = currentUiState.copy(
            message = trimmedMessage,
            isSubmitting = true,
            errorMessage = null
        )
        val identityKey = activeFeedbackPromptIdentityKeyMutable.value
        promptStore.saveDraftMessage(identityKey = identityKey, message = trimmedMessage)

        appScope.launch {
            try {
                feedbackRepository.submitFeedback(
                    trigger = currentUiState.trigger,
                    message = trimmedMessage
                )
                promptStore.clearDraftMessage(identityKey = identityKey)
                uiStateMutable.value = FeedbackPromptUiState(
                    isVisible = false,
                    trigger = CloudFeedbackTrigger.SETTINGS,
                    automaticPromptEventId = null,
                    message = "",
                    isSubmitting = false,
                    errorMessage = null
                )
                messageController.showMessage(
                    message = applicationContext.getString(R.string.feedback_prompt_submit_success)
                )
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                promptStore.saveDraftMessage(identityKey = identityKey, message = trimmedMessage)
                uiStateMutable.update { state ->
                    state.copy(
                        isSubmitting = false,
                        errorMessage = error.message
                            ?: applicationContext.getString(R.string.feedback_prompt_submit_failed)
                    )
                }
            }
        }
    }

    private fun currentFeedbackIdentityKey(): FeedbackPromptIdentityKey {
        return feedbackPromptIdentityKey(cloudSettings = cloudSettingsProvider())
    }

    private fun showAutomaticPrompt(presentation: PendingAutomaticFeedbackPresentation) {
        pendingAutomaticPresentation.set(presentation)
        activeFeedbackPromptIdentityKeyMutable.value = presentation.identityKey
        uiStateMutable.value = FeedbackPromptUiState(
            isVisible = true,
            trigger = CloudFeedbackTrigger.AUTOMATIC,
            automaticPromptEventId = presentation.eventId,
            message = promptStore.loadState(identityKey = presentation.identityKey).draftMessage,
            isSubmitting = false,
            errorMessage = null
        )
    }

    private suspend fun reportAutomaticPromptEvent(
        presentation: PendingAutomaticFeedbackPresentation,
        eventType: CloudFeedbackPromptEventType,
        promptAction: AndroidFeedbackPromptAction,
        nowMillis: Long
    ) {
        try {
            feedbackRepository.recordAutomaticPromptEvent(
                owner = presentation.owner,
                feedbackPromptEventId = presentation.eventId,
                eventType = eventType,
                nowMillis = nowMillis
            )
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            captureAutomaticFeedbackPromptException(error = error, promptAction = promptAction)
        }
    }

    private fun captureAutomaticFeedbackPromptException(
        error: Exception,
        promptAction: AndroidFeedbackPromptAction
    ) {
        if (shouldSkipAutomaticFeedbackPromptExceptionCapture(error = error)) {
            return
        }

        observability.captureException(
            event = AndroidExceptionIssueEvent.FeedbackPromptException(
                throwable = error,
                promptAction = promptAction,
                trigger = AndroidFeedbackPromptTrigger.AUTOMATIC,
                appVersion = appVersion,
                clientVersion = appVersion,
                versionCode = versionCode
            )
        )
    }

    private fun validateFeedbackMessage(message: String): String? {
        if (message.isEmpty()) {
            return applicationContext.getString(R.string.feedback_prompt_empty_message)
        }
        if (message.length > cloudFeedbackMessageMaximumLength) {
            return applicationContext.resources.getQuantityString(
                R.plurals.feedback_prompt_message_too_long,
                cloudFeedbackMessageMaximumLength,
                cloudFeedbackMessageMaximumLength
            )
        }

        return null
    }
}

private fun shouldSkipAutomaticFeedbackPromptExceptionCapture(error: Throwable): Boolean {
    var currentError: Throwable? = error
    while (currentError != null) {
        if (
            currentError is CloudRemoteException ||
            currentError is CloudCredentialRecoveryRequiredException ||
            currentError is IOException
        ) {
            return true
        }
        currentError = currentError.cause
    }

    return false
}

private fun isAutomaticPromptContextBlocked(context: FeedbackPromptContext): Boolean {
    return context.isAppResumed.not() || context.isAuthFlowActive || context.isAppModalActive
}
