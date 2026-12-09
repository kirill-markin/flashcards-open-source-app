package com.flashcardsopensourceapp.data.local.ai.remote

import com.flashcardsopensourceapp.core.observability.AndroidAlreadyObservedThrowable
import com.flashcardsopensourceapp.core.observability.AndroidBreadcrumbEvent
import com.flashcardsopensourceapp.core.observability.AndroidExceptionIssueEvent
import com.flashcardsopensourceapp.core.observability.AndroidObservationFeature
import com.flashcardsopensourceapp.core.observability.AndroidWarningIssueEvent
import com.flashcardsopensourceapp.core.observability.AppObservability
import com.flashcardsopensourceapp.core.observability.CloudObservationIdentity
import com.flashcardsopensourceapp.data.local.ai.diagnostics.AiChatDiagnosticsLogger
import com.flashcardsopensourceapp.data.local.cloud.remote.transport.readCloudResponseRequestId
import com.flashcardsopensourceapp.data.local.model.ai.aiChatAttachmentUnsupportedTypeCode
import com.flashcardsopensourceapp.data.local.model.ai.aiChatRequestTooLargeCode
import com.flashcardsopensourceapp.data.local.model.ai.aiChatSessionArchiveActiveRunCode
import com.flashcardsopensourceapp.data.local.model.ai.aiChatSessionNotCurrentCode
import com.flashcardsopensourceapp.data.local.model.ai.aiLimitReachedCode
import com.flashcardsopensourceapp.data.local.model.ai.guestAiLimitReachedCode
import com.flashcardsopensourceapp.data.local.model.ai.openAiApiKeyInvalidCode
import com.flashcardsopensourceapp.data.local.model.ai.ownOpenAiKeyProviderErrorCode
import okhttp3.Response
import org.json.JSONException
import org.json.JSONObject

private const val chatRequestIdHeaderName: String = "X-Chat-Request-Id"
private const val requestIdHeaderName: String = "X-Request-Id"

enum class StandaloneAiChatRefusal(val code: String) {
    UNAVAILABLE("AI_STANDALONE_GUEST_CHAT_UNAVAILABLE"),
    MONTHLY_LIMIT("AI_STANDALONE_GUEST_CHAT_MONTHLY_LIMIT_REACHED"),
    SHARED_DAILY_LIMIT("AI_STANDALONE_GUEST_CHAT_DAILY_LIMIT_REACHED"),
    TEXT_ONLY("AI_STANDALONE_GUEST_CHAT_TEXT_ONLY");

    companion object {
        fun fromCode(code: String?): StandaloneAiChatRefusal? {
            return entries.firstOrNull { refusal -> refusal.code == code }
        }
    }
}

private val expectedAiChatHttpFailureCodes: Set<String> = setOf(
    "AI_LIMIT_REACHED",
    "AI_WORKSPACE_REQUIRED",
    "AUTH_UNAUTHORIZED",
    "CHAT_ACTIVE_RUN_IN_PROGRESS",
    "CHAT_LIVE_AFTER_CURSOR_INVALID",
    "CHAT_LIVE_AUTH_EXPIRED",
    "CHAT_LIVE_AUTH_INVALID",
    "CHAT_LIVE_NOT_FOUND",
    "CHAT_LIVE_RUN_ID_REQUIRED",
    "CHAT_LIVE_SESSION_ID_REQUIRED",
    "CHAT_TRANSCRIPTION_NOT_CONFIGURED",
    "CHAT_TRANSCRIPTION_UNAVAILABLE",
    "CHAT_TRANSCRIPTION_PROVIDER_AUTH_FAILED",
    "CHAT_ATTACHMENT_UNSUPPORTED_TYPE",
    "CHAT_FILE_UPLOAD_IMAGES_TOO_LARGE",
    "CHAT_FILE_UPLOAD_TOO_LARGE",
    "CHAT_FILE_UPLOADS_TOO_MANY",
    "CHAT_REQUEST_TOO_LARGE",
    "CHAT_SESSION_ARCHIVE_ACTIVE_RUN",
    "CHAT_SESSION_ID_CONFLICT",
    "CHAT_SESSION_NOT_CURRENT",
    "CHAT_TRANSCRIPTION_FILE_EMPTY",
    "CHAT_TRANSCRIPTION_FILE_REQUIRED",
    "CHAT_TRANSCRIPTION_FILE_UNSUPPORTED",
    "CHAT_TRANSCRIPTION_INVALID_AUDIO",
    "CHAT_TRANSCRIPTION_INVALID_MULTIPART",
    "CHAT_TRANSCRIPTION_RATE_LIMITED",
    "CHAT_TRANSCRIPTION_SOURCE_INVALID",
    "GUEST_AI_LIMIT_REACHED",
    "GUEST_AUTH_INVALID",
    "GUEST_SESSION_PLATFORM_INVALID",
    "GUEST_SESSION_PLATFORM_MISMATCH",
    "GUEST_WEB_SESSION_UNSUPPORTED",
    "GUEST_WEB_SYNC_UNSUPPORTED",
    "LOCAL_CHAT_CONTINUATION_FAILED",
    "LOCAL_CHAT_NOT_CONFIGURED",
    "LOCAL_CHAT_PROVIDER_AUTH_FAILED",
    "LOCAL_CHAT_RATE_LIMITED",
    "LOCAL_CHAT_UNAVAILABLE",
    "OPENAI_API_KEY_INVALID",
    "OWN_OPENAI_KEY_PROVIDER_ERROR",
    "WORKSPACE_ID_INVALID",
    "WORKSPACE_ID_REQUIRED",
    "WORKSPACE_NOT_FOUND",
    "WORKSPACE_SELECTION_REQUIRED"
)

internal data class AiChatHttpObservationVersions(
    val appVersion: String?,
    val clientVersion: String?,
    val versionCode: Int?
)

internal object NoopAiChatHttpObservability : AppObservability {
    override fun setCloudIdentity(identity: CloudObservationIdentity) {
    }

    override fun clearCloudIdentity() {
    }

    override fun addBreadcrumb(event: AndroidBreadcrumbEvent) {
    }

    override fun captureWarning(event: AndroidWarningIssueEvent) {
    }

    override fun captureException(event: AndroidExceptionIssueEvent) {
    }
}

internal fun createAiChatHttpObservationVersions(
    appVersion: String?,
    versionCode: Int?
): AiChatHttpObservationVersions {
    val resolvedAppVersion = appVersion?.trim()?.takeIf { value -> value.isNotEmpty() }
    return AiChatHttpObservationVersions(
        appVersion = resolvedAppVersion,
        clientVersion = resolvedAppVersion,
        versionCode = versionCode
    )
}

class AiChatRemoteException(
    message: String,
    val statusCode: Int?,
    val code: String?,
    val stage: String?,
    val requestId: String?,
    val responseBody: String?,
    override val androidObservationAlreadyCaptured: Boolean
) : Exception(message), AndroidAlreadyObservedThrowable

class AiChatUnavailableSessionException(cause: AiChatRemoteException) :
    IllegalStateException(cause.message, cause)

fun isAiChatRequestTooLargeRemoteError(error: AiChatRemoteException): Boolean {
    if (error.statusCode == 413) {
        return true
    }

    return error.code?.trim()?.uppercase() == aiChatRequestTooLargeCode
}

fun isAiLimitReachedRemoteError(error: AiChatRemoteException): Boolean {
    val code = error.code?.trim()?.uppercase()
    return code == aiLimitReachedCode || code == guestAiLimitReachedCode
}

/** A failure the person's own OpenAI key caused; its message is the provider's own text. */
fun isOwnOpenAiKeyRemoteError(error: AiChatRemoteException): Boolean {
    val code = error.code?.trim()?.uppercase()
    return code == openAiApiKeyInvalidCode || code == ownOpenAiKeyProviderErrorCode
}

fun isAiChatAttachmentUnsupportedTypeRemoteError(error: AiChatRemoteException): Boolean {
    return error.statusCode == 400
        && error.code?.trim()?.uppercase() == aiChatAttachmentUnsupportedTypeCode
}

fun isAiChatSessionNotCurrentRemoteError(error: AiChatRemoteException): Boolean {
    return error.statusCode == 409
        && error.code?.trim()?.uppercase() == aiChatSessionNotCurrentCode
}

/** The chat was archived, deleted, or never belonged to this workspace. */
fun isAiChatSessionUnavailableRemoteError(error: AiChatRemoteException): Boolean {
    return error.statusCode == 404 && error.message?.startsWith("Chat session not found: ") == true
}

fun isAiChatSessionArchiveActiveRunRemoteError(error: AiChatRemoteException): Boolean {
    return error.statusCode == 409
        && error.code?.trim()?.uppercase() == aiChatSessionArchiveActiveRunCode
}

fun isExpectedAiChatRemoteUserError(error: AiChatRemoteException): Boolean {
    return error.statusCode?.let { statusCode ->
        isExpectedAiChatHttpFailure(
            statusCode = statusCode,
            code = error.code,
            expectedStatusCodes = emptySet()
        )
    } ?: isExpectedAiChatHttpFailureCode(code = error.code)
}

internal fun readAiChatRemoteErrorResponse(
    response: Response,
    responseBody: String?,
    observability: AppObservability,
    observationVersions: AiChatHttpObservationVersions,
    expectedStatusCodes: Set<Int>
): AiChatRemoteException {
    val requestId = readAiChatRequestIdHeader(response = response)
    val parsedError = parseBackendErrorPayload(rawBody = responseBody)
    val endpointName = response.request.url.encodedPath
    val method = response.request.method
    val statusCode = response.code
    val resolvedRequestId = parsedError?.requestId ?: requestId
    val fields = listOf(
        "endpoint" to endpointName,
        "method" to method,
        "statusCode" to statusCode.toString(),
        "code" to parsedError?.code,
        "stage" to parsedError?.stage,
        "requestId" to resolvedRequestId
    )

    if (statusCode >= 500) {
        AiChatDiagnosticsLogger.error(
            event = "http_request_failed",
            fields = fields
        )
    } else {
        AiChatDiagnosticsLogger.warn(
            event = "http_request_failed",
            fields = fields
        )
    }
    val androidObservationAlreadyCaptured = captureAiChatHttpFailureObservation(
        observability = observability,
        observationVersions = observationVersions,
        endpointName = endpointName,
        method = method,
        requestId = resolvedRequestId,
        statusCode = statusCode,
        code = parsedError?.code,
        stage = parsedError?.stage,
        responseHasStackRequestId = requestId != null || readCloudResponseRequestId(response = response) != null,
        expectedStatusCodes = expectedStatusCodes
    )

    return AiChatRemoteException(
        message = parsedError?.message ?: "AI chat request failed.",
        statusCode = statusCode,
        code = parsedError?.code,
        stage = parsedError?.stage,
        requestId = resolvedRequestId,
        responseBody = responseBody,
        androidObservationAlreadyCaptured = androidObservationAlreadyCaptured
    )
}

private fun captureAiChatHttpFailureObservation(
    observability: AppObservability,
    observationVersions: AiChatHttpObservationVersions,
    endpointName: String,
    method: String,
    requestId: String?,
    statusCode: Int,
    code: String?,
    stage: String?,
    responseHasStackRequestId: Boolean,
    expectedStatusCodes: Set<Int>
): Boolean {
    if (observability === NoopAiChatHttpObservability) {
        return false
    }

    if (
        isExpectedAiChatHttpFailure(
            statusCode = statusCode,
            code = code,
            expectedStatusCodes = expectedStatusCodes
        )
    ) {
        observability.addBreadcrumb(
            event = AndroidBreadcrumbEvent.ExpectedHttpFailure(
                feature = AndroidObservationFeature.AI,
                endpointName = endpointName,
                method = method,
                requestId = requestId,
                statusCode = statusCode,
                code = code,
                appVersion = observationVersions.appVersion,
                clientVersion = observationVersions.clientVersion,
                versionCode = observationVersions.versionCode
            )
        )
        return false
    }

    if (statusCode >= 500) {
        // API Gateway and Lambda URLs stamp a request id even on their own errors, so a 5xx without one came from a proxy outside our stack.
        if (responseHasStackRequestId.not()) {
            observability.addBreadcrumb(
                event = AndroidBreadcrumbEvent.HttpServerErrorUnattributed(
                    feature = AndroidObservationFeature.AI,
                    endpointName = endpointName,
                    method = method,
                    statusCode = statusCode,
                    code = code,
                    stage = stage,
                    appVersion = observationVersions.appVersion,
                    clientVersion = observationVersions.clientVersion,
                    versionCode = observationVersions.versionCode
                )
            )
            return true
        }

        observability.captureWarning(
            event = AndroidWarningIssueEvent.HttpServerError(
                feature = AndroidObservationFeature.AI,
                endpointName = endpointName,
                method = method,
                requestId = requestId,
                statusCode = statusCode,
                code = code,
                stage = stage,
                appVersion = observationVersions.appVersion,
                clientVersion = observationVersions.clientVersion,
                versionCode = observationVersions.versionCode
            )
        )
        return true
    }

    if (statusCode in 400..499) {
        observability.captureWarning(
            event = AndroidWarningIssueEvent.HttpUnexpectedClientError(
                feature = AndroidObservationFeature.AI,
                endpointName = endpointName,
                method = method,
                requestId = requestId,
                statusCode = statusCode,
                code = code,
                stage = stage,
                appVersion = observationVersions.appVersion,
                clientVersion = observationVersions.clientVersion,
                versionCode = observationVersions.versionCode
            )
        )
        return true
    }

    return false
}

private fun isExpectedAiChatHttpFailure(
    statusCode: Int,
    code: String?,
    expectedStatusCodes: Set<Int>
): Boolean {
    if (isExpectedAiChatHttpFailureCode(code = code)) {
        return true
    }
    if (expectedStatusCodes.contains(element = statusCode)) {
        return true
    }
    if (statusCode == 401 || statusCode == 403 || statusCode == 413 || statusCode == 429) {
        return true
    }

    return false
}

private fun isExpectedAiChatHttpFailureCode(code: String?): Boolean {
    val normalizedCode = code?.trim()?.uppercase() ?: return false
    return expectedAiChatHttpFailureCodes.contains(element = normalizedCode) ||
        StandaloneAiChatRefusal.fromCode(code = normalizedCode) != null
}

internal fun readAiChatRequestIdHeader(response: Response): String? {
    return response.header(chatRequestIdHeaderName)?.trim()?.ifEmpty { null }
        ?: response.header(requestIdHeaderName)?.trim()?.ifEmpty { null }
}

private data class ParsedBackendError(
    val message: String,
    val code: String?,
    val stage: String?,
    val requestId: String?
)

private fun parseBackendErrorPayload(rawBody: String?): ParsedBackendError? {
    if (rawBody.isNullOrBlank()) {
        return null
    }

    val trimmedBody = rawBody.trim()
    if (trimmedBody.startsWith("data: ")) {
        val firstDataLine = trimmedBody.lineSequence().firstOrNull { line ->
            line.startsWith("data: ")
        } ?: return null
        return try {
            parseBackendErrorJson(jsonObject = JSONObject(firstDataLine.removePrefix("data: ")))
        } catch (_: JSONException) {
            null
        }
    }

    return try {
        val jsonObject = JSONObject(trimmedBody)
        if (jsonObject.has("error")) {
            ParsedBackendError(
                message = jsonObject.getString("error"),
                code = jsonObject.optString("code", "").ifBlank { null },
                stage = null,
                requestId = jsonObject.optString("requestId", "").ifBlank { null }
            )
        } else {
            parseBackendErrorJson(jsonObject = jsonObject)
        }
    } catch (_: JSONException) {
        null
    }
}

private fun parseBackendErrorJson(jsonObject: JSONObject): ParsedBackendError? {
    if (jsonObject.optString("type") != "error") {
        return null
    }

    return ParsedBackendError(
        message = jsonObject.getString("message"),
        code = jsonObject.optString("code", "").ifBlank { null },
        stage = jsonObject.optString("stage", "").ifBlank { null },
        requestId = jsonObject.optString("requestId", "").ifBlank { null }
    )
}
