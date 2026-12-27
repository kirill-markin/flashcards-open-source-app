import { getSafeChatFileUploadId, parseChatFileUploadResponse } from "../../apiContracts/chat";
import type {
  ChatFileUploadRequestBody,
  ChatFileUploadResponse,
} from "../../types";
import { parseContractResponse } from "../transport/response";
import {
  allowAuthRecoveryWithTransientNetworkRetry,
  requestJson,
} from "../transport/transport";
import type { ExpectedAuth } from "../transport/sessionRecovery";
import { waitForTransportDelay } from "../transport/transportSignals";

const chatFileUploadPutMaximumAttemptCount = 3;
const chatFileUploadPutRetryDelayMs = 500;
const s3ErrorCodePattern = /<Code>([A-Za-z0-9.]{1,64})<\/Code>/u;
const knownS3UploadErrorCodes: ReadonlySet<string> = new Set([
  "AccessDenied",
  "AuthorizationHeaderMalformed",
  "BadDigest",
  "ExpiredToken",
  "IncompleteBody",
  "InternalError",
  "InvalidArgument",
  "InvalidRequest",
  "InvalidToken",
  "MissingContentLength",
  "NoSuchBucket",
  "RequestExpired",
  "RequestTimeout",
  "RequestTimeTooSkewed",
  "ServiceUnavailable",
  "SignatureDoesNotMatch",
  "SlowDown",
  "XAmzContentSHA256Mismatch",
]);

export class ChatFileUploadTransferError extends Error {
  readonly uploadId: string | null;
  readonly statusCode: number | null;
  readonly s3ErrorCode: string | null;
  readonly sizeBytes: number;

  constructor(uploadId: string, statusCode: number | null, s3ErrorCode: string | null, sizeBytes: number) {
    // Sentry can capture linked causes, which may contain signing credentials.
    super(statusCode === null
      ? "Chat file PUT failed without a browser-readable HTTP response"
      : "Chat file PUT received an unsuccessful HTTP response");
    this.name = "ChatFileUploadTransferError";
    this.uploadId = getSafeChatFileUploadId(uploadId);
    this.statusCode = statusCode;
    this.s3ErrorCode = s3ErrorCode;
    this.sizeBytes = sizeBytes;
  }
}

export type ChatFileUploadAccount = Readonly<{
  accountId: string;
  userId: string;
  auth: ExpectedAuth;
}>;

/** Signs one PUT that stages the bytes a later `POST /chat` names in an `upload` part. */
export async function createChatFileUpload(
  body: ChatFileUploadRequestBody,
  account: ChatFileUploadAccount,
  signal: AbortSignal,
): Promise<ChatFileUploadResponse> {
  return parseContractResponse(await requestJson("/chat/files/uploads", {
    method: "POST",
    body: JSON.stringify(body),
    signal,
  }, {
    ...allowAuthRecoveryWithTransientNetworkRetry,
    expectedUserId: account.userId,
    expectedAuth: account.auth,
  }, account.accountId), "POST /chat/files/uploads", parseChatFileUploadResponse);
}

function isRetryableChatFileUploadStatus(statusCode: number): boolean {
  return statusCode === 408 || statusCode === 429 || statusCode >= 500;
}

async function readS3ErrorCode(response: Response): Promise<string | null> {
  try {
    const code = s3ErrorCodePattern.exec(await response.text())?.[1];
    return code !== undefined && knownS3UploadErrorCodes.has(code) ? code : null;
  } catch {
    return null;
  }
}

async function putChatFileUploadOnce(
  { uploadId, upload }: ChatFileUploadResponse,
  body: Blob,
  signal: AbortSignal,
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(upload.url, {
      method: upload.method,
      headers: upload.headers,
      body,
      signal,
    });
  } catch {
    signal.throwIfAborted();
    throw new ChatFileUploadTransferError(uploadId, null, null, body.size);
  }

  if (response.ok === false) {
    throw new ChatFileUploadTransferError(uploadId, response.status, await readS3ErrorCode(response), body.size);
  }
}

/** Sends `upload.headers` unchanged with the exact bytes: the signature binds their content type and length. */
export async function putChatFileUpload(
  target: ChatFileUploadResponse,
  body: Blob,
  signal: AbortSignal,
): Promise<void> {
  for (let attemptCount = 1; ; attemptCount += 1) {
    signal.throwIfAborted();
    try {
      await putChatFileUploadOnce(target, body, signal);
      return;
    } catch (error) {
      signal.throwIfAborted();
      if (
        error instanceof ChatFileUploadTransferError === false
        || attemptCount >= chatFileUploadPutMaximumAttemptCount
        || (error.statusCode !== null && isRetryableChatFileUploadStatus(error.statusCode) === false)
      ) {
        throw error;
      }

      console.warn("Chat file upload retry", {
        attemptCount,
        maximumAttemptCount: chatFileUploadPutMaximumAttemptCount,
        statusCode: error.statusCode,
        s3ErrorCode: error.s3ErrorCode,
        sizeBytes: error.sizeBytes,
        errorMessage: error.message,
      });
      await waitForTransportDelay(chatFileUploadPutRetryDelayMs * attemptCount, signal);
    }
  }
}
