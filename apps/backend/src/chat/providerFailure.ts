import OpenAI, { type APIError } from "openai";
import { HttpError } from "../shared/errors";
import type { UserOpenAIApiKey } from "./userOpenAIApiKey";

export const CHAT_PROVIDER_TERMINAL_EVENT_ERROR_NAME = "ChatProviderTerminalEventError";
export const OPENAI_STREAM_OVERLOAD_ERROR_TYPE = "service_unavailable_error";

/**
 * Shape of the provider event stream behind a terminal failure, carried on the
 * error so the chat worker lifecycle payload can report what the stream had
 * produced before it died. Counts, lengths and enum-like strings only: never
 * provider text, prompt text or attachment content.
 */
export type ChatProviderStreamDiagnostics = Readonly<{
  streamResponseId: string | null;
  streamEventCount: number;
  streamLastEventType: string | null;
  streamSawIncompleteEvent: boolean;
  streamSawFailedEvent: boolean;
  streamedTextLength: number;
}>;

type ChatProviderStreamTransportCode = "ECONNRESET" | "UND_ERR_SOCKET";

export class ChatProviderStreamTransportError extends Error {
  declare readonly cause: TypeError;

  constructor(
    public readonly code: ChatProviderStreamTransportCode,
    public readonly callIndex: number,
    public readonly streamDiagnostics: ChatProviderStreamDiagnostics,
    cause: TypeError,
  ) {
    super("Connection to the chat provider closed while reading the response stream", { cause });
    this.name = "ChatProviderStreamTransportError";
  }
}

export type ChatProviderTerminalEventDetail = Readonly<{
  code?: string | null;
  message?: string | null;
  type?: string | null;
  streamDiagnostics?: ChatProviderStreamDiagnostics | null;
}>;

type ChatProviderTerminalEventError = Error & Readonly<{
  code?: string;
  type?: string;
  streamDiagnostics?: ChatProviderStreamDiagnostics;
}>;

function buildTerminalErrorMessage(detail: ChatProviderTerminalEventDetail | undefined): string {
  const trimmedMessage = typeof detail?.message === "string" ? detail.message.trim() : "";
  if (trimmedMessage !== "") {
    return trimmedMessage;
  }

  const trimmedCode = typeof detail?.code === "string" ? detail.code.trim() : "";
  if (trimmedCode !== "") {
    return `Chat provider emitted a terminal error event (${trimmedCode})`;
  }

  return "Chat provider emitted a terminal error event";
}

export function createProviderTerminalEventError(detail?: ChatProviderTerminalEventDetail): ChatProviderTerminalEventError {
  const error: ChatProviderTerminalEventError = new Error(buildTerminalErrorMessage(detail));
  error.name = CHAT_PROVIDER_TERMINAL_EVENT_ERROR_NAME;
  if (detail?.type === OPENAI_STREAM_OVERLOAD_ERROR_TYPE) {
    Object.assign(error, { type: detail.type });
  }

  const streamDiagnostics = detail?.streamDiagnostics ?? null;
  const errorWithDiagnostics = streamDiagnostics === null
    ? error
    : Object.assign(error, { streamDiagnostics });

  const trimmedCode = typeof detail?.code === "string" ? detail.code.trim() : "";
  if (trimmedCode !== "") {
    return Object.assign(errorWithDiagnostics, { code: trimmedCode });
  }

  return errorWithDiagnostics;
}

type ProviderIncompleteReason = "content_filter" | "max_output_tokens" | "max_messages" | "steered";

export class ChatProviderIncompleteResponseError extends Error {
  public readonly code: ProviderIncompleteReason | null;
  public readonly streamDiagnostics: ChatProviderStreamDiagnostics;

  constructor(reason: string | undefined, streamDiagnostics: ChatProviderStreamDiagnostics) {
    super("Chat provider returned an incomplete response");
    this.name = CHAT_PROVIDER_TERMINAL_EVENT_ERROR_NAME;
    switch (reason) {
      case "content_filter":
      case "max_output_tokens":
      case "max_messages":
      case "steered":
        this.code = reason;
        break;
      default:
        this.code = null;
    }
    this.streamDiagnostics = streamDiagnostics;
  }
}

export type AIProviderFailureMetadata = Readonly<{
  upstreamStatus: number | null;
  upstreamRequestId: string | null;
  upstreamMessage: string | null;
  originalMessage: string;
}>;

export type ChatTranscriptionFailureClassification = AIProviderFailureMetadata & Readonly<{
  statusCode: number;
  code: string;
  message: string;
  provider: "openai";
}>;

type ErrorRecord = Readonly<Record<string, unknown>>;

function asRecord(value: unknown): ErrorRecord | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }

  return value as ErrorRecord;
}

function readTransportCode(cause: unknown): ChatProviderStreamTransportCode | null {
  const code = asRecord(cause)?.code;
  return code === "ECONNRESET" || code === "UND_ERR_SOCKET" ? code : null;
}

export function readProviderStreamTransportCode(error: TypeError): ChatProviderStreamTransportCode | null {
  return readTransportCode(error.cause);
}

export function readOpenAIConnectionErrorCode(
  error: InstanceType<typeof OpenAI.APIConnectionError>,
): ChatProviderStreamTransportCode | null {
  return readTransportCode(error.cause) ?? readTransportCode(asRecord(error.cause)?.cause);
}

function readStringField(record: ErrorRecord | null, fieldName: string): string | null {
  if (record === null) {
    return null;
  }

  const value = record[fieldName];
  if (typeof value !== "string") {
    return null;
  }

  const trimmedValue = value.trim();
  return trimmedValue === "" ? null : trimmedValue;
}

function readNumberField(record: ErrorRecord | null, fieldName: string): number | null {
  if (record === null) {
    return null;
  }

  const value = record[fieldName];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    const trimmedMessage = error.message.trim();
    return trimmedMessage === "" ? error.name : trimmedMessage;
  }

  if (typeof error === "string") {
    const trimmedMessage = error.trim();
    return trimmedMessage === "" ? "Unknown error" : trimmedMessage;
  }

  return String(error);
}

const contextLengthExceeded = Symbol("contextLengthExceeded");

export function isContextLengthExceededError(error: unknown): boolean {
  return (error instanceof Error && contextLengthExceeded in error)
    || readStringField(asRecord(error), "code") === "context_length_exceeded";
}

function redactErrorString(value: string | null, key: UserOpenAIApiKey | null): string | null {
  return value === null || key === null ? value : key.redactFrom(value);
}

function serializeProviderErrorBody(body: object, key: UserOpenAIApiKey): string {
  // The SDK's fallback prints the parsed JSON body. Sanitize its string values before serializing,
  // then redact any credential in a property name as well.
  return key.redactFrom(JSON.stringify(body, (_field, value: unknown) =>
    typeof value === "string" ? key.redactFrom(value) : value));
}

function safeProviderErrorMessage(error: APIError, key: UserOpenAIApiKey): string {
  const body = asRecord(error.error);
  if (body === null) return key.redactFrom(error.message);

  const message = body.message;
  const safeMessage = typeof message === "string" && message !== ""
    ? key.redactFrom(message)
    : serializeProviderErrorBody(typeof message === "object" && message !== null ? message : body, key);
  return error.status === undefined ? safeMessage : `${error.status} ${safeMessage}`;
}

/** Project provider failures onto the fields consumed by diagnostics and public error formatting. */
export function redactPersonalOpenAIError(error: unknown, key: UserOpenAIApiKey | null): unknown {
  if (key === null) return error;
  if (!(error instanceof Error)) return key.redactFrom(getErrorMessage(error));

  const apiError = error instanceof OpenAI.APIError ? error : null;
  const transportError = error instanceof ChatProviderStreamTransportError ? error : null;
  const record = asRecord(error);
  const message = apiError === null ? key.redactFrom(error.message) : safeProviderErrorMessage(apiError, key);
  const safeError = new Error(message, transportError === null ? undefined : { cause: transportError.cause });
  safeError.name = key.redactFrom(error.name);
  const stack = error.stack;
  const firstFrame = stack?.indexOf("\n    at ", `${error.name}: ${error.message}`.length) ?? -1;
  if (stack !== undefined && firstFrame !== -1) {
    safeError.stack = `${safeError.name}: ${safeError.message}${key.redactFrom(stack.slice(firstFrame))}`;
  }
  const body = asRecord(apiError?.error);
  const diagnostics = asRecord(record?.streamDiagnostics);
  Object.assign(safeError, {
    status: readNumberField(record, "status") ?? undefined,
    statusCode: readNumberField(record, "statusCode") ?? undefined,
    requestID: redactErrorString(requestIdFromError(error), key),
    code: transportError?.code ?? redactErrorString(readStringField(record, "code"), key),
    type: redactErrorString(readStringField(record, "type"), key),
    param: redactErrorString(readStringField(record, "param"), key),
    ...(body === null ? {} : {
      error: {
        message: redactErrorString(readStringField(body, "message"), key),
        code: redactErrorString(readStringField(body, "code"), key),
        type: redactErrorString(readStringField(body, "type"), key),
      },
    }),
    ...(diagnostics === null ? {} : {
      streamDiagnostics: {
        streamResponseId: redactErrorString(readStringField(diagnostics, "streamResponseId"), key),
        streamEventCount: readNumberField(diagnostics, "streamEventCount"),
        streamLastEventType: redactErrorString(readStringField(diagnostics, "streamLastEventType"), key),
        streamSawIncompleteEvent: diagnostics.streamSawIncompleteEvent === true,
        streamSawFailedEvent: diagnostics.streamSawFailedEvent === true,
        streamedTextLength: readNumberField(diagnostics, "streamedTextLength"),
      },
    }),
    ...(transportError === null ? {} : { callIndex: transportError.callIndex }),
    ...(isContextLengthExceededError(error) ? { [contextLengthExceeded]: true } : {}),
  });
  return Object.setPrototypeOf(safeError, Object.getPrototypeOf(error));
}

export function getSafeOpenAIRetryLogDetails(
  error: Error,
  key: UserOpenAIApiKey | null,
): Readonly<{ providerErrorCode: string | null; providerErrorType: string | null; providerRequestId: string | null }> {
  const record = asRecord(error);
  return {
    providerErrorCode: redactErrorString(readStringField(record, "code"), key),
    providerErrorType: redactErrorString(readStringField(record, "type"), key),
    providerRequestId: redactErrorString(requestIdFromError(error), key),
  };
}

function statusFromError(error: unknown): number | null {
  const record = asRecord(error);
  return readNumberField(record, "status") ?? readNumberField(record, "statusCode");
}

function requestIdFromError(error: unknown): string | null {
  const record = asRecord(error);
  return readStringField(record, "requestID")
    ?? readStringField(record, "requestId")
    ?? readStringField(record, "request_id");
}

function upstreamMessageFromError(error: unknown): string | null {
  const record = asRecord(error);
  return readStringField(record, "message");
}

function messageIncludesProviderAuthFailure(message: string | null): boolean {
  if (message === null) {
    return false;
  }

  return /authentication|unauthorized|invalid api key|invalid x-api-key|permission/i.test(message);
}

function messageIncludesRateLimitFailure(message: string | null): boolean {
  if (message === null) {
    return false;
  }

  return /rate limit|too many requests|quota|insufficient credits?|billing|credit balance/i.test(message);
}

function messageIncludesUnavailableFailure(message: string | null): boolean {
  if (message === null) {
    return false;
  }

  return /timeout|timed out|network|socket hang up|connection reset|connection refused|service unavailable|overloaded|temporarily unavailable|unavailable/i.test(message);
}

function messageIncludesMissingConfiguration(message: string | null): boolean {
  if (message === null) {
    return false;
  }

  return /(api key|credential|credentials|secret|token).*(not set|missing|required)/i.test(message);
}

function makeTranscriptionUnavailableMessage(): string {
  return "AI audio transcription is temporarily unavailable on this server. Try again later.";
}

export function getAIProviderFailureMetadata(error: unknown): AIProviderFailureMetadata {
  return {
    upstreamStatus: statusFromError(error),
    upstreamRequestId: requestIdFromError(error),
    upstreamMessage: upstreamMessageFromError(error),
    originalMessage: getErrorMessage(error),
  };
}

/**
 * OpenAI's own `code: message` for a call it answered with an error, or null when the failure is not an
 * OpenAI API response: an abort, a connection failure, or an error of ours. Only a call made with the
 * person's own key shows it, because only they can act on what OpenAI says about their key or account.
 */
export function readOwnOpenAIKeyProviderErrorText(error: unknown): string | null {
  if (!(error instanceof OpenAI.APIError) || error.status === undefined) {
    return null;
  }

  const providerMessage = readStringField(asRecord(error.error), "message") ?? getErrorMessage(error);
  const providerCode = readStringField(asRecord(error), "code") ?? readStringField(asRecord(error), "type");
  return providerCode === null ? providerMessage : `${providerCode}: ${providerMessage}`;
}

export function makeOwnOpenAIKeyProviderError(providerErrorText: string): HttpError {
  return new HttpError(400, providerErrorText, "OWN_OPENAI_KEY_PROVIDER_ERROR");
}

export function makeChatTranscriptionNotConfiguredError(): HttpError {
  return new HttpError(
    503,
    "AI audio transcription is not configured on this server.",
    "CHAT_TRANSCRIPTION_NOT_CONFIGURED",
  );
}

export function classifyChatTranscriptionFailure(error: unknown): ChatTranscriptionFailureClassification {
  const metadata = getAIProviderFailureMetadata(error);
  const normalizedMessage = metadata.upstreamMessage ?? metadata.originalMessage;

  if (messageIncludesMissingConfiguration(normalizedMessage)) {
    return {
      ...metadata,
      statusCode: 503,
      code: "CHAT_TRANSCRIPTION_NOT_CONFIGURED",
      message: "AI audio transcription is not configured on this server.",
      provider: "openai",
    };
  }

  if (
    metadata.upstreamStatus === 401
    || metadata.upstreamStatus === 403
    || messageIncludesProviderAuthFailure(normalizedMessage)
  ) {
    return {
      ...metadata,
      statusCode: 503,
      code: "CHAT_TRANSCRIPTION_PROVIDER_AUTH_FAILED",
      message: makeTranscriptionUnavailableMessage(),
      provider: "openai",
    };
  }

  if (
    metadata.upstreamStatus === 402
    || metadata.upstreamStatus === 429
    || messageIncludesRateLimitFailure(normalizedMessage)
  ) {
    return {
      ...metadata,
      statusCode: 429,
      code: "CHAT_TRANSCRIPTION_RATE_LIMITED",
      message: makeTranscriptionUnavailableMessage(),
      provider: "openai",
    };
  }

  if (
    (metadata.upstreamStatus !== null && metadata.upstreamStatus >= 500)
    || messageIncludesUnavailableFailure(normalizedMessage)
  ) {
    return {
      ...metadata,
      statusCode: 503,
      code: "CHAT_TRANSCRIPTION_UNAVAILABLE",
      message: makeTranscriptionUnavailableMessage(),
      provider: "openai",
    };
  }

  return {
    ...metadata,
    statusCode: 503,
    code: "CHAT_TRANSCRIPTION_UNAVAILABLE",
    message: makeTranscriptionUnavailableMessage(),
    provider: "openai",
  };
}
