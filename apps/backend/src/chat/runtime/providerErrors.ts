import OpenAI from "openai";
import { HttpError } from "../../shared/errors";
import {
  chatAttachmentUnsupportedTypeCode,
  chatAttachmentUnsupportedTypeMessage,
  isChatAttachmentUnsupportedTypeError,
} from "../attachmentPolicy";
import {
  CHAT_PROVIDER_TERMINAL_EVENT_ERROR_NAME,
  OPENAI_STREAM_OVERLOAD_ERROR_TYPE,
  ChatProviderIncompleteResponseError,
  ChatProviderStreamTransportError,
  createProviderTerminalEventError,
  getAIProviderFailureMetadata,
  readOwnOpenAIKeyProviderErrorText,
  isContextLengthExceededError,
} from "../providerFailure";
import {
  getErrorLogContext,
} from "../../server/logging";
import type {
  ChatWorkerLifecycleDetails,
} from "../../observability/sentry";
import type { ChatTerminalError } from "../terminalErrors";

const GENERIC_RUNTIME_ERROR: ChatTerminalError = {
  code: "CHAT_RUNTIME_ERROR",
  message: "The AI response failed before it could finish. Please try again.",
};
const PROVIDER_ERROR: ChatTerminalError = {
  code: "CHAT_PROVIDER_ERROR",
  message: "The AI service could not complete the response. Please try again.",
};
const PROVIDER_AUTH_ERROR: ChatTerminalError = {
  code: "CHAT_PROVIDER_AUTH_FAILED",
  message: "The AI service could not authenticate the request. Please try again later.",
};
const PROVIDER_RATE_LIMITED_ERROR: ChatTerminalError = {
  code: "CHAT_PROVIDER_RATE_LIMITED",
  message: "The AI service is rate limited right now. Please try again in a few minutes.",
};
const PROVIDER_UNAVAILABLE_ERROR: ChatTerminalError = {
  code: "CHAT_PROVIDER_UNAVAILABLE",
  message: "The AI service is temporarily unavailable. Please try again soon.",
};
const PROVIDER_ABORT_ERROR: ChatTerminalError = {
  code: "CHAT_PROVIDER_ABORTED",
  message: "The AI request was interrupted. Please try again.",
};
const PROVIDER_CONTEXT_LENGTH_ERROR: ChatTerminalError = {
  code: "CHAT_CONTEXT_LENGTH_EXCEEDED",
  message: "This conversation has grown too long for the AI to continue. Please start a new chat to keep going.",
};
const ATTACHMENT_UNSUPPORTED_TYPE_ERROR: ChatTerminalError = {
  code: chatAttachmentUnsupportedTypeCode,
  message: chatAttachmentUnsupportedTypeMessage,
};
const AI_CONSENT_REQUIRED_ERROR: ChatTerminalError = {
  code: "AI_CONSENT_REQUIRED",
  message: "AI consent was withdrawn or superseded. Review the disclosure and grant consent before sending another message.",
};
const OPENAI_API_KEY_INVALID_ERROR: ChatTerminalError = {
  code: "OPENAI_API_KEY_INVALID",
  message: "Your OpenAI key does not work. Check it in Settings.",
};
const OPENAI_STREAM_OVERLOAD_ERROR_CODE = "server_is_overloaded";
const PROVIDER_ERROR_TYPE_MAX_LENGTH = 128;
const PROVIDER_ERROR_PARAM_MAX_LENGTH = 256;
const MISSING_PROVIDER_FINGERPRINT_COMPONENT = "none";
const STREAM_ENUM_LIKE_VALUE_MAX_LENGTH = 128;

type SafeProviderErrorDetails = Pick<
  ChatWorkerLifecycleDetails,
  | "providerErrorClass"
  | "providerErrorMessage"
  | "providerErrorStatus"
  | "providerErrorCode"
  | "providerErrorType"
  | "providerErrorParam"
  | "providerErrorCategory"
  | "providerRequestId"
> & SafeProviderStreamDiagnostics;

type SafeProviderStreamDiagnostics = Pick<
  ChatWorkerLifecycleDetails,
  | "streamCallIndex"
  | "streamResponseId"
  | "streamEventCount"
  | "streamLastEventType"
  | "streamSawIncompleteEvent"
  | "streamSawFailedEvent"
  | "streamedTextLength"
>;

const MISSING_STREAM_DIAGNOSTICS: SafeProviderStreamDiagnostics = {
  streamCallIndex: null,
  streamResponseId: null,
  streamEventCount: null,
  streamLastEventType: null,
  streamSawIncompleteEvent: null,
  streamSawFailedEvent: null,
  streamedTextLength: null,
};

type ChatTerminalWarningFingerprintDetails = Pick<
  ChatWorkerLifecycleDetails,
  | "providerErrorStatus"
  | "providerErrorCode"
  | "providerErrorType"
  | "providerErrorParam"
  | "providerErrorCategory"
>;

function readErrorRecordStringField(error: unknown, fieldName: string): string | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }

  const value = (error as Readonly<Record<string, unknown>>)[fieldName];
  if (typeof value !== "string") {
    return null;
  }

  const trimmedValue = value.trim();
  return trimmedValue === "" ? null : trimmedValue;
}

function normalizeProviderErrorType(value: string | null): string | null {
  if (
    value === null
    || value.length > PROVIDER_ERROR_TYPE_MAX_LENGTH
    || !/^[A-Za-z0-9_-]+$/.test(value)
  ) {
    return null;
  }

  return value;
}

function normalizeProviderErrorParam(value: string | null): string | null {
  if (
    value === null
    || value.length > PROVIDER_ERROR_PARAM_MAX_LENGTH
    || !/^[A-Za-z0-9_.\[\]-]+$/.test(value)
  ) {
    return null;
  }

  return value.replace(/\[\d+\]/g, "[]");
}

function readStreamDiagnosticsRecord(error: unknown): Readonly<Record<string, unknown>> | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }

  const value = (error as Readonly<Record<string, unknown>>).streamDiagnostics;
  return typeof value === "object" && value !== null
    ? value as Readonly<Record<string, unknown>>
    : null;
}

function readStreamEnumLikeField(
  record: Readonly<Record<string, unknown>>,
  fieldName: string,
): string | null {
  const value = record[fieldName];
  if (typeof value !== "string") {
    return null;
  }

  const trimmedValue = value.trim();
  if (
    trimmedValue === ""
    || trimmedValue.length > STREAM_ENUM_LIKE_VALUE_MAX_LENGTH
    || !/^[A-Za-z0-9_.-]+$/.test(trimmedValue)
  ) {
    return null;
  }

  return trimmedValue;
}

function readStreamCountField(
  record: Readonly<Record<string, unknown>>,
  fieldName: string,
): number | null {
  const value = record[fieldName];
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function readStreamFlagField(
  record: Readonly<Record<string, unknown>>,
  fieldName: string,
): boolean | null {
  const value = record[fieldName];
  return typeof value === "boolean" ? value : null;
}

/**
 * Lifts the stream-shape diagnostics an OpenAI loop terminal error carries into
 * the lifecycle payload. Every field is re-validated here rather than trusted,
 * so only counts, lengths and enum-like identifiers can ever reach the logs.
 */
function createSafeProviderStreamDiagnostics(error: unknown | null): SafeProviderStreamDiagnostics {
  const record = readStreamDiagnosticsRecord(error);
  if (record === null) {
    return MISSING_STREAM_DIAGNOSTICS;
  }

  return {
    streamCallIndex: error instanceof ChatProviderStreamTransportError
      && Number.isSafeInteger(error.callIndex) && error.callIndex > 0
      ? error.callIndex
      : null,
    streamResponseId: readStreamEnumLikeField(record, "streamResponseId"),
    streamEventCount: readStreamCountField(record, "streamEventCount"),
    streamLastEventType: readStreamEnumLikeField(record, "streamLastEventType"),
    streamSawIncompleteEvent: readStreamFlagField(record, "streamSawIncompleteEvent"),
    streamSawFailedEvent: readStreamFlagField(record, "streamSawFailedEvent"),
    streamedTextLength: readStreamCountField(record, "streamedTextLength"),
  };
}

function toProviderFingerprintComponent(value: string | number | null | undefined): string {
  return value === null || value === undefined
    ? MISSING_PROVIDER_FINGERPRINT_COMPONENT
    : String(value);
}

export function createChatTerminalWarningFingerprint(
  details: ChatTerminalWarningFingerprintDetails,
): readonly [string, string, string, string, string, string] {
  return [
    "chat_worker_terminal_state_persisted",
    toProviderFingerprintComponent(details.providerErrorCategory),
    toProviderFingerprintComponent(details.providerErrorStatus),
    toProviderFingerprintComponent(details.providerErrorCode),
    toProviderFingerprintComponent(details.providerErrorType),
    toProviderFingerprintComponent(details.providerErrorParam),
  ];
}

// The failure classifications this module makes, named once because two readers depend on them: the
// lifecycle log's `providerErrorCategory` and the `ai_run_failed` analytics reason.
export type ChatProviderErrorCategory =
  | "provider_abort"
  | "provider_auth"
  | "provider_rate_limited"
  | "provider_unavailable"
  | "provider_error"
  | "runtime_error";

function classifyProviderErrorCategory(
  error: unknown,
  providerStatus: number | null,
): ChatProviderErrorCategory | null {
  if (error instanceof OpenAI.APIUserAbortError || (error instanceof Error && error.name === "AbortError")) {
    return "provider_abort";
  }

  if (error instanceof ChatProviderStreamTransportError) {
    return "provider_unavailable";
  }

  if (error instanceof Error && error.name === CHAT_PROVIDER_TERMINAL_EVENT_ERROR_NAME) {
    return "provider_error";
  }

  if (providerStatus === 401 || providerStatus === 403) {
    return "provider_auth";
  }

  if (providerStatus === 402 || providerStatus === 429) {
    return "provider_rate_limited";
  }

  if (providerStatus !== null && providerStatus >= 500) {
    return "provider_unavailable";
  }

  if (providerStatus !== null || error instanceof OpenAI.APIError) {
    return "provider_error";
  }

  return error === null ? null : "runtime_error";
}

function classifyChatProviderErrorCategory(
  error: unknown,
  providerStatus: number | null,
): ChatProviderErrorCategory | null {
  const category = classifyProviderErrorCategory(error, providerStatus);
  return category === "provider_error" && isProviderStreamOverloadError(error)
    ? "provider_unavailable"
    : category;
}

export function createSafeProviderErrorDetails(error: unknown | null): SafeProviderErrorDetails {
  if (error === null) {
    return {
      providerErrorClass: null,
      providerErrorMessage: null,
      providerErrorStatus: null,
      providerErrorCode: null,
      providerErrorType: null,
      providerErrorParam: null,
      providerErrorCategory: null,
      providerRequestId: null,
      ...MISSING_STREAM_DIAGNOSTICS,
    };
  }

  const errorContext = getErrorLogContext(error);
  const providerMetadata = getAIProviderFailureMetadata(error);

  return {
    providerErrorClass: errorContext.errorClass,
    providerErrorMessage: null,
    providerErrorStatus: providerMetadata.upstreamStatus,
    providerErrorCode: readErrorRecordStringField(error, "code"),
    providerErrorType: normalizeProviderErrorType(readErrorRecordStringField(error, "type")),
    providerErrorParam: normalizeProviderErrorParam(readErrorRecordStringField(error, "param")),
    providerErrorCategory: classifyChatProviderErrorCategory(error, providerMetadata.upstreamStatus),
    providerRequestId: providerMetadata.upstreamRequestId,
    ...createSafeProviderStreamDiagnostics(error),
  };
}

export function createPublicTerminalError(
  error: unknown,
  hasVerifiedWorkspaceWrite?: boolean,
): ChatTerminalError {
  if (error instanceof ChatProviderIncompleteResponseError) {
    const workspaceGuidance = hasVerifiedWorkspaceWrite === true
      ? "Some changes from this request were saved. Check what changed first."
      : "If your request could change the workspace, check what changed first.";
    switch (error.code) {
      case "content_filter":
        return {
          code: "CHAT_PROVIDER_CONTENT_FILTERED",
          message: `The AI service's content filter stopped the response. ${workspaceGuidance} Revise your request to cover only the remaining work.`,
        };
      case "max_output_tokens":
        return {
          code: "CHAT_PROVIDER_OUTPUT_LIMIT_REACHED",
          message: `The AI reached its response length limit. ${workspaceGuidance} Ask for the remaining work in smaller steps.`,
        };
      default:
        return {
          code: "CHAT_PROVIDER_RESPONSE_INCOMPLETE",
          message: `The AI service stopped before finishing the response. ${workspaceGuidance} Ask for only the remaining work.`,
        };
    }
  }

  const terminalError = createBasePublicTerminalError(error);
  return terminalError.code === PROVIDER_ERROR.code && isProviderStreamOverloadError(error)
    ? PROVIDER_UNAVAILABLE_ERROR
    : terminalError;
}

function createBasePublicTerminalError(error: unknown): ChatTerminalError {
  if (error instanceof HttpError && error.code === "AI_CONSENT_REQUIRED") {
    return AI_CONSENT_REQUIRED_ERROR;
  }
  const providerMetadata = getAIProviderFailureMetadata(error);
  const category = classifyProviderErrorCategory(error, providerMetadata.upstreamStatus);
  if (isChatAttachmentRejectedError(error)) {
    return ATTACHMENT_UNSUPPORTED_TYPE_ERROR;
  }

  if (isContextLengthExceededError(error)) {
    return PROVIDER_CONTEXT_LENGTH_ERROR;
  }

  if (isProviderQuotaExhaustedError(error)) {
    return PROVIDER_UNAVAILABLE_ERROR;
  }

  if (category === "provider_auth") {
    return PROVIDER_AUTH_ERROR;
  }

  if (category === "provider_rate_limited") {
    return PROVIDER_RATE_LIMITED_ERROR;
  }

  if (category === "provider_unavailable") {
    return PROVIDER_UNAVAILABLE_ERROR;
  }

  if (category === "provider_abort") {
    return PROVIDER_ABORT_ERROR;
  }

  if (category === "provider_error") {
    return PROVIDER_ERROR;
  }

  return GENERIC_RUNTIME_ERROR;
}

/**
 * The terminal error of a run paid with the person's own key. A key OpenAI rejects gets a fixed text
 * the client translates; any other call OpenAI refused keeps OpenAI's own text, uncoded, which the
 * client shows under its "your own key" prefix. A rejected attachment and an overlong conversation keep
 * their guidance, because neither is about the key.
 */
export function createOwnOpenAIKeyPublicTerminalError(error: unknown): ChatTerminalError {
  if (isChatAttachmentRejectedError(error) || isContextLengthExceededError(error)) {
    return createBasePublicTerminalError(error);
  }

  if (isOpenAIApiKeyRejectedError(error)) {
    return OPENAI_API_KEY_INVALID_ERROR;
  }

  const providerErrorText = readOwnOpenAIKeyProviderErrorText(error);
  return providerErrorText === null
    ? createBasePublicTerminalError(error)
    : { code: null, message: providerErrorText };
}

function isOpenAIApiKeyRejectedError(error: unknown): boolean {
  return error instanceof OpenAI.APIError
    && (error.status === 401 || readErrorRecordStringField(error, "code") === "invalid_api_key");
}

/**
 * The category a run that reached the failure path is reported under.
 *
 * The classification's null case is folded into `runtime_error` rather than left unreported: only a
 * null error produces it, and a run finalized as failed failed for some reason whatever it carried.
 */
export function classifyChatRunFailureCategory(error: unknown): ChatProviderErrorCategory {
  const providerMetadata = getAIProviderFailureMetadata(error);
  return classifyChatProviderErrorCategory(error, providerMetadata.upstreamStatus) ?? "runtime_error";
}

export function isHandledProviderFailure(error: unknown): boolean {
  if (isChatAttachmentUnsupportedTypeError(error)) {
    return true;
  }

  const providerMetadata = getAIProviderFailureMetadata(error);
  const category = classifyProviderErrorCategory(error, providerMetadata.upstreamStatus);
  return category !== null && category !== "runtime_error";
}

/**
 * A failure the OpenAI key itself answers for: the key was refused, or its account is out of quota or
 * rate limited. On the person's own key only they can act on it, so callers keep it out of Sentry.
 */
export function isKeyOwnedProviderFailure(error: unknown): boolean {
  const category = classifyChatRunFailureCategory(error);
  return category === "provider_auth" || category === "provider_rate_limited";
}

export { createProviderTerminalEventError } from "../providerFailure";

export function isUserAbortError(error: unknown): boolean {
  return error instanceof OpenAI.APIUserAbortError
    || (error instanceof Error && error.name === "AbortError");
}

/**
 * OpenAI reported overload inside a stream it had already answered with HTTP 200. The SDK turns that
 * in-stream `error` event into an `APIError` without a status, which its own HTTP retry never sees.
 */
export function isTransientProviderOverloadError(
  error: unknown,
): error is InstanceType<typeof OpenAI.APIError> {
  return error instanceof OpenAI.APIError
    && error.status === undefined
    && (error.code === OPENAI_STREAM_OVERLOAD_ERROR_CODE || error.type === OPENAI_STREAM_OVERLOAD_ERROR_TYPE);
}

function isProviderStreamOverloadError(error: unknown): boolean {
  if (error instanceof OpenAI.APIError) {
    return error.status === undefined
      && (error.code === OPENAI_STREAM_OVERLOAD_ERROR_TYPE || isTransientProviderOverloadError(error));
  }

  if (!(error instanceof Error) || error.name !== CHAT_PROVIDER_TERMINAL_EVENT_ERROR_NAME) {
    return false;
  }

  const eventType = readStreamDiagnosticsRecord(error)?.streamLastEventType;
  if (eventType !== "error" && eventType !== "response.failed") {
    return false;
  }

  const code = readErrorRecordStringField(error, "code");
  return code === OPENAI_STREAM_OVERLOAD_ERROR_CODE
    || code === OPENAI_STREAM_OVERLOAD_ERROR_TYPE
    || readErrorRecordStringField(error, "type") === OPENAI_STREAM_OVERLOAD_ERROR_TYPE;
}

export { isContextLengthExceededError };

export function isChatAttachmentRejectedError(error: unknown): boolean {
  return isChatAttachmentUnsupportedTypeError(error)
    || readErrorRecordStringField(error, "code") === "invalid_file";
}

export function isProviderQuotaExhaustedError(error: unknown): boolean {
  return readErrorRecordStringField(error, "code") === "credit_balance_exhausted"
    || normalizeProviderErrorType(readErrorRecordStringField(error, "type")) === "insufficient_quota";
}
