package com.flashcardsopensourceapp.data.local.model.feedback

import com.flashcardsopensourceapp.core.observability.ClientDeviceType
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings

const val cloudFeedbackMessageMaximumLength: Int = 5000

enum class CloudFeedbackTrigger(
    val wireValue: String
) {
    SETTINGS(wireValue = "settings"),
    AUTOMATIC(wireValue = "automatic")
}

enum class CloudFeedbackPromptEventType(
    val wireValue: String
) {
    AUTOMATIC_PROMPT_SHOWN(wireValue = "automatic_prompt_shown"),
    AUTOMATIC_PROMPT_CLAIMED(wireValue = "automatic_prompt_claimed"),
    AUTOMATIC_PROMPT_CLAIM_CANCELLED(wireValue = "automatic_prompt_claim_cancelled")
}

data class CloudFeedbackState(
    val automaticPromptCooldownDays: Int,
    val lastAutomaticPromptShownAtMillis: Long?,
    val lastFeedbackSubmittedAtMillis: Long?,
    val nextAutomaticPromptAtMillis: Long?,
    val automaticPromptClaimGranted: Boolean?
)

data class CloudFeedbackPromptOwner(
    val cloudState: CloudAccountState,
    val userId: String?,
    val installationId: String
)

fun CloudSettings.toFeedbackPromptOwner(): CloudFeedbackPromptOwner =
    CloudFeedbackPromptOwner(cloudState = cloudState, userId = linkedUserId, installationId = installationId)

data class CloudFeedbackPromptEventRequest(
    val feedbackPromptEventId: String,
    val expectedAccountId: String,
    val workspaceId: String?,
    val installationId: String?,
    val platform: String,
    val osName: String,
    val deviceType: ClientDeviceType,
    val appVersion: String?,
    val locale: String,
    val timezone: String,
    val eventType: CloudFeedbackPromptEventType,
    val createdAtClient: String
)

data class CloudFeedbackSubmissionRequest(
    val feedbackSubmissionId: String,
    val workspaceId: String?,
    val installationId: String?,
    val platform: String,
    val osName: String,
    val deviceType: ClientDeviceType,
    val appVersion: String?,
    val locale: String,
    val timezone: String,
    val trigger: CloudFeedbackTrigger,
    val message: String,
    val createdAtClient: String
)
