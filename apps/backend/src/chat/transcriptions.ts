import { Buffer } from "node:buffer";
import OpenAI, { toFile } from "openai";
import { writeCloudWatchRecord } from "../observability/cloudWatch";
import { getReceiptProviderRetryDelayMs, waitForReceiptProviderRetry } from "./openai/receiptRetry";
import { assertAiConsentReceiptActive } from "../aiConsent";
import {
  toOpenAITranscriptionUsageCounters,
  type AiUsageCounters,
  type OpenAITranscriptionUsage,
} from "../aiUsage";
import { HttpError } from "../shared/errors";
import {
  addBackendBreadcrumb,
  captureBackendWarning,
  createBackendObservationScope,
  getBackendErrorLogDetails,
  type BackendObservationScope,
  type ChatTranscriptionFailureDetails,
} from "../observability/sentry";
import { expectWorkspaceIdString } from "../server/requestParsing";
import { createUserOpenAIClient, getOpenAIClient } from "./openai/client";
import {
  classifyChatTranscriptionFailure,
  getAIProviderFailureMetadata,
  getSafeOpenAIRetryLogDetails,
  makeChatTranscriptionNotConfiguredError,
  makeOwnOpenAIKeyProviderError,
  readOwnOpenAIKeyProviderErrorText,
  redactPersonalOpenAIError,
} from "./providerFailure";
import { isKeyOwnedProviderFailure } from "./runtime/providerErrors";
import type { UserOpenAIApiKey } from "./userOpenAIApiKey";

export type ChatTranscriptionSource = "android" | "ios" | "web";

type OpenAITranscriptionClient = Readonly<{
  audio: Readonly<{
    transcriptions: Readonly<{
      create: (
        body: Readonly<{
          file: File;
          model: "gpt-4o-transcribe";
        }>,
        options?: OpenAI.RequestOptions,
      ) => Promise<Readonly<{
        text: string;
        // Optional because the provider decides whether to report usage for a call, and a call it
        // reports nothing for is still metered, with null counters. The field and its two shapes are
        // the pinned SDK's own `Transcription.usage`; which of them this model returns is recorded in
        // `apps/backend/src/aiUsage/openaiUsage.ts`.
        usage?: OpenAITranscriptionUsage;
      }>>;
    }>;
  }>;
}>;

export type ChatTranscriptionUpload = Readonly<{
  file: File;
  source: ChatTranscriptionSource;
  sessionId?: string;
  workspaceId?: string;
  operationId?: string;
}>;

export type ChatTranscriptionRequestContext = Readonly<{
  aiConsent?: Readonly<{ userId: string; eventId: string | null }>;
  beforeProviderCall?: () => Promise<void>;
  requestId: string;
  sessionId: string;
  /** The person's own OpenAI key, which pays for this one transcription instead of the platform key. */
  userOpenAIApiKey: UserOpenAIApiKey | null;
}>;

/**
 * The transcript and what the provider charged for producing it. The counters travel back to the caller
 * rather than being appended here, because this module knows the provider and not who is paying: the
 * route holds the person, the workspace and the resolved tier a usage fact has to carry.
 */
export type ChatTranscriptionResult = Readonly<{
  text: string;
  usageCounters: AiUsageCounters | null;
}>;

/**
 * An empty transcript, carrying what the provider already charged for producing it. Silence or no speech
 * is an ordinary outcome of tapping the mic rather than a provider failure, and the call is paid for
 * either way, so the counters leave this module with the failure and the route appends the fact before
 * it answers. The status, the message and the code are the ones this failure has always carried, so no
 * released client sees a new shape.
 */
export class ChatTranscriptionEmptyTranscriptError extends HttpError {
  readonly usageCounters: AiUsageCounters | null;

  constructor(
    usageCounters: AiUsageCounters | null,
    statusCode: number,
    message: string,
    code: string,
  ) {
    super(statusCode, message, code);
    this.usageCounters = usageCounters;
  }
}

/**
 * The same empty transcript before it is classified. It is thrown inside the provider call's `try` so
 * that an empty transcript is logged and classified through exactly the path it already went through,
 * and only then rewritten into the exported error with its counters attached.
 */
class EmptyTranscriptTextError extends Error {
  readonly usageCounters: AiUsageCounters | null;

  constructor(usageCounters: AiUsageCounters | null) {
    super("Transcription response was empty");
    this.usageCounters = usageCounters;
  }
}

export const CHAT_TRANSCRIPTION_MODEL = "gpt-4o-transcribe";
const CHAT_TRANSCRIPTION_INVALID_AUDIO_ERROR_MESSAGE = "We couldn’t process that recording. Please try again.";
const SUPPORTED_AUDIO_FILE_EXTENSIONS = new Set(["m4a", "wav", "webm"]);
const SUPPORTED_AUDIO_MEDIA_TYPES = new Set([
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/wav",
  "audio/wave",
  "audio/x-wav",
  "audio/webm",
]);

type ChatTranscriptionDependencies = Readonly<{
  getOpenAIClient: () => OpenAITranscriptionClient;
  createUserOpenAIClient: (userOpenAIApiKey: UserOpenAIApiKey) => OpenAITranscriptionClient;
}>;

function createOpenAITranscriptionClient(): OpenAITranscriptionClient {
  return getOpenAIClient() as unknown as OpenAITranscriptionClient;
}

function createUserOpenAITranscriptionClient(userOpenAIApiKey: UserOpenAIApiKey): OpenAITranscriptionClient {
  return createUserOpenAIClient(userOpenAIApiKey) as unknown as OpenAITranscriptionClient;
}

function normalizeFileExtension(fileName: string): string | null {
  const extensionIndex = fileName.lastIndexOf(".");
  if (extensionIndex < 0 || extensionIndex === fileName.length - 1) {
    return null;
  }

  return fileName.slice(extensionIndex + 1).toLowerCase();
}

function isSupportedAudioUpload(file: File): boolean {
  const normalizedMediaType = file.type.trim().toLowerCase();
  const normalizedExtension = normalizeFileExtension(file.name);

  return SUPPORTED_AUDIO_MEDIA_TYPES.has(normalizedMediaType)
    || (normalizedExtension !== null && SUPPORTED_AUDIO_FILE_EXTENSIONS.has(normalizedExtension));
}

export async function parseChatTranscriptionUpload(request: Request): Promise<ChatTranscriptionUpload> {
  let formData: FormData;

  try {
    formData = await request.formData();
  } catch {
    throw new HttpError(400, "Invalid multipart form data", "CHAT_TRANSCRIPTION_INVALID_MULTIPART");
  }

  const fileValue = formData.get("file");
  if (!(fileValue instanceof File)) {
    throw new HttpError(400, "file is required", "CHAT_TRANSCRIPTION_FILE_REQUIRED");
  }

  if (fileValue.size <= 0) {
    throw new HttpError(400, "file must not be empty", "CHAT_TRANSCRIPTION_FILE_EMPTY");
  }

  if (isSupportedAudioUpload(fileValue) === false) {
    throw new HttpError(
      400,
      "Unsupported audio file type. Use m4a, wav, or webm.",
      "CHAT_TRANSCRIPTION_FILE_UNSUPPORTED",
    );
  }

  const sourceValue = formData.get("source");
  if (sourceValue !== "android" && sourceValue !== "ios" && sourceValue !== "web") {
    throw new HttpError(
      400,
      "source must be either android, ios, or web",
      "CHAT_TRANSCRIPTION_SOURCE_INVALID",
    );
  }

  const sessionValue = formData.get("sessionId");
  const sessionId = typeof sessionValue === "string" && sessionValue.trim() !== ""
    ? sessionValue.trim()
    : undefined;
  const operationValue = formData.get("operationId");
  const workspaceValue = formData.get("workspaceId");
  const workspaceId = workspaceValue === null
    ? undefined
    : expectWorkspaceIdString(workspaceValue, "workspaceId");

  return {
    file: fileValue,
    source: sourceValue,
    sessionId,
    workspaceId,
    ...(typeof operationValue === "string" ? { operationId: operationValue } : {}),
  };
}

function getUpstreamMessage(error: unknown): string | null {
  const message = getAIProviderFailureMetadata(error).upstreamMessage;
  return message === "" ? null : message;
}

function isInvalidAudioMessage(message: string | null): boolean {
  if (message === null) {
    return false;
  }

  return /corrupted|unsupported|processing failed|unprocessable/i.test(message);
}

function isInvalidAudioFailure(error: unknown): boolean {
  const upstreamStatus = getAIProviderFailureMetadata(error).upstreamStatus;
  if (upstreamStatus === null) {
    return false;
  }

  return [400, 415, 422, 500].includes(upstreamStatus) && isInvalidAudioMessage(getUpstreamMessage(error));
}

function createChatTranscriptionScope(details: ChatTranscriptionFailureDetails): BackendObservationScope {
  return createBackendObservationScope(
    "backend-api",
    details.requestId,
    null,
    null,
    null,
    null,
    null,
    null,
    details.sessionId,
    null,
    null,
  );
}

function logChatTranscriptionFailure(details: ChatTranscriptionFailureDetails): void {
  captureBackendWarning({
    action: "chat_transcription_failed",
    message: "Chat transcription failed.",
    scope: createChatTranscriptionScope(details),
    details,
  });
}

/**
 * Logs a refused or exhausted own key without creating a Sentry warning issue: only its owner can act on
 * it, and OpenAI's own text reaches them.
 */
function logChatTranscriptionKeyOwnedFailure(details: ChatTranscriptionFailureDetails): void {
  addBackendBreadcrumb({
    action: "chat_transcription_failed",
    scope: createChatTranscriptionScope(details),
    details,
  });
}

function logChatTranscriptionInvalidAudio(details: ChatTranscriptionFailureDetails): void {
  addBackendBreadcrumb({
    action: "chat_transcription_invalid_audio",
    scope: createChatTranscriptionScope(details),
    details,
  });
}

const DEFAULT_CHAT_TRANSCRIPTION_DEPENDENCIES: ChatTranscriptionDependencies = {
  getOpenAIClient: createOpenAITranscriptionClient,
  createUserOpenAIClient: createUserOpenAITranscriptionClient,
};

export async function transcribeChatAudioUpload(
  upload: ChatTranscriptionUpload,
  requestContext: ChatTranscriptionRequestContext,
  client?: OpenAITranscriptionClient,
): Promise<ChatTranscriptionResult> {
  return transcribeChatAudioUploadWithDependencies(
    upload,
    requestContext,
    client,
    DEFAULT_CHAT_TRANSCRIPTION_DEPENDENCIES,
  );
}

function throwChatTranscriptionFailure(
  error: unknown,
  upload: ChatTranscriptionUpload,
  requestContext: ChatTranscriptionRequestContext,
): never {
  const userOpenAIApiKey = requestContext.userOpenAIApiKey;
  const safeError = redactPersonalOpenAIError(error, userOpenAIApiKey);
  const metadata = getAIProviderFailureMetadata(safeError);
  const errorDetails = getBackendErrorLogDetails(safeError);
  const failureDetails: ChatTranscriptionFailureDetails = {
    requestId: requestContext.requestId,
    sessionId: requestContext.sessionId,
    source: upload.source,
    provider: "openai",
    userSuppliedKey: userOpenAIApiKey !== null,
    fileSize: upload.file.size,
    fileExtension: normalizeFileExtension(upload.file.name),
    mediaType: upload.file.type.trim().toLowerCase(),
    upstreamStatus: metadata.upstreamStatus,
    upstreamRequestId: metadata.upstreamRequestId,
    errorClass: errorDetails.errorClass,
    errorMessage: errorDetails.errorMessage,
  };

  if (isInvalidAudioFailure(error)) {
    logChatTranscriptionInvalidAudio(failureDetails);
    throw new HttpError(
      422,
      CHAT_TRANSCRIPTION_INVALID_AUDIO_ERROR_MESSAGE,
      "CHAT_TRANSCRIPTION_INVALID_AUDIO",
    );
  }

  if (failureDetails.userSuppliedKey && isKeyOwnedProviderFailure(error)) {
    logChatTranscriptionKeyOwnedFailure(failureDetails);
  } else {
    logChatTranscriptionFailure(failureDetails);
  }

  // OpenAI's answer to a call made with the person's own key is theirs to act on, so it is passed on.
  const ownKeyProviderErrorText = userOpenAIApiKey === null ? null : readOwnOpenAIKeyProviderErrorText(safeError);
  if (ownKeyProviderErrorText !== null) {
    throw makeOwnOpenAIKeyProviderError(ownKeyProviderErrorText);
  }

  const normalizedFailure = classifyChatTranscriptionFailure(error);
  if (error instanceof EmptyTranscriptTextError) {
    throw new ChatTranscriptionEmptyTranscriptError(
      error.usageCounters,
      normalizedFailure.statusCode,
      normalizedFailure.message,
      normalizedFailure.code,
    );
  }

  throw new HttpError(
    normalizedFailure.statusCode,
    normalizedFailure.message,
    normalizedFailure.code,
  );
}

export async function transcribeChatAudioUploadWithDependencies(
  upload: ChatTranscriptionUpload,
  requestContext: ChatTranscriptionRequestContext,
  client: OpenAITranscriptionClient | undefined,
  dependencies: ChatTranscriptionDependencies,
): Promise<ChatTranscriptionResult> {
  const userOpenAIApiKey = requestContext.userOpenAIApiKey;
  const apiKey = process.env.OPENAI_API_KEY;
  if (userOpenAIApiKey === null && (apiKey === undefined || apiKey.trim() === "")) {
    throw makeChatTranscriptionNotConfiguredError();
  }

  let transcriptionClient: OpenAITranscriptionClient;
  let file: File;
  try {
    transcriptionClient = client
      ?? (userOpenAIApiKey === null
        ? dependencies.getOpenAIClient()
        : dependencies.createUserOpenAIClient(userOpenAIApiKey));
    const buffer = Buffer.from(await upload.file.arrayBuffer());
    file = await toFile(buffer, upload.file.name, { type: upload.file.type });
  } catch (error) {
    throwChatTranscriptionFailure(error, upload, requestContext);
  }

  const receipt = requestContext.aiConsent;
  for (let attempt = 1; ; attempt += 1) {
    if (receipt !== undefined) {
      await assertAiConsentReceiptActive(receipt.userId, receipt.eventId);
    }
    await requestContext.beforeProviderCall?.();
    try {
      // OpenAI transcription requests do not expose an end-user safety identifier field.
      const result = await transcriptionClient.audio.transcriptions.create({
        file,
        model: CHAT_TRANSCRIPTION_MODEL,
      }, receipt?.eventId == null && requestContext.beforeProviderCall === undefined ? undefined : { maxRetries: 0 });
      const usageCounters = toOpenAITranscriptionUsageCounters(result.usage);
      const trimmedText = result.text.trim();
      if (trimmedText === "") {
        throw new EmptyTranscriptTextError(usageCounters);
      }
      return { text: trimmedText, usageCounters };
    } catch (error) {
      const retryDelayMs = receipt?.eventId == null || requestContext.beforeProviderCall !== undefined
        ? null : getReceiptProviderRetryDelayMs(error, attempt);
      if (retryDelayMs !== null && error instanceof OpenAI.APIError) {
        writeCloudWatchRecord({
          action: "chat_transcription_provider_call_retried",
          message: "OpenAI transcription will retry after a provider failure.",
          scope: createBackendObservationScope(
            "backend-api", requestContext.requestId, null, null, receipt?.userId ?? null,
            null, null, null, requestContext.sessionId, null, null,
          ),
          details: {
            callIndex: attempt,
            userSuppliedKey: userOpenAIApiKey !== null,
            ...getSafeOpenAIRetryLogDetails(error, userOpenAIApiKey),
            retryDelayMs,
          },
        }, "warning");
        await waitForReceiptProviderRetry(retryDelayMs, undefined);
        continue;
      }
      throwChatTranscriptionFailure(error, upload, requestContext);
    }
  }
}
