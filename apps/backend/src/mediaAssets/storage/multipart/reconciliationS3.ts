import { S3ServiceException } from "@aws-sdk/client-s3";
import { addBackendRuntimeBreadcrumb } from "../../../observability/runtime";
import type {
  MediaAssetStorageOperation,
  ReconcileMultipartMediaAssetUploadInput,
} from "../contracts";
import {
  createMultipartCompletionReconciliationS3Diagnostics,
  getS3ErrorStatusCode,
  mediaAssetStorageMaximumAttemptCount,
  MultipartCompletionReconciliationStorageTerminalError,
  MultipartCompletionReconciliationStorageTransientError,
} from "../errors";

export type MultipartReconciliationRequestContext = Pick<
  ReconcileMultipartMediaAssetUploadInput,
  "signal" | "renewLease" | "workspaceId" | "mediaAssetId" | "observationScope"
>;

export class S3OperationRejectedError extends Error {
  constructor(readonly s3Error: unknown) {
    super("Multipart reconciliation S3 operation was rejected.", {
      cause: s3Error,
    });
    this.name = "S3OperationRejectedError";
  }
}

type S3ErrorFields = Readonly<{
  $retryable?: unknown;
  code?: unknown;
  name?: unknown;
}>;

function readS3ErrorFields(error: unknown): S3ErrorFields | null {
  return typeof error === "object" && error !== null
    ? error as S3ErrorFields
    : null;
}

function isS3TransportError(error: unknown): boolean {
  const fields = readS3ErrorFields(error);
  return fields?.name === "TimeoutError"
    || (typeof fields?.code === "string"
      && [
        "ECONNRESET",
        "ECONNREFUSED",
        "EPIPE",
        "ETIMEDOUT",
        "EHOSTUNREACH",
        "ENETUNREACH",
        "ENOTFOUND",
        "EAI_AGAIN",
      ].includes(fields.code));
}

export function isRecognizedS3Error(error: unknown): boolean {
  return error instanceof S3ServiceException
    || isS3TransportError(error);
}

export function isTransientS3Error(error: unknown): boolean {
  if (isRecognizedS3Error(error) === false) return false;
  const statusCode = getS3ErrorStatusCode(error);
  const fields = readS3ErrorFields(error);
  return fields?.$retryable !== undefined
    || isS3TransportError(error)
    || (statusCode !== null
      && ([408, 409, 425, 429].includes(statusCode) || statusCode >= 500));
}

export function createTerminalS3StorageError(
  input: MultipartReconciliationRequestContext,
  operation: MediaAssetStorageOperation,
  safeMessage: string,
  error: unknown,
): MultipartCompletionReconciliationStorageTerminalError {
  const diagnostics =
    createMultipartCompletionReconciliationS3Diagnostics(operation, error);
  addBackendRuntimeBreadcrumb({
    action: "media_asset_storage_terminal",
    scope: input.observationScope,
    details: {
      workspaceId: input.workspaceId,
      mediaAssetId: input.mediaAssetId,
      ...diagnostics,
    },
  });
  return new MultipartCompletionReconciliationStorageTerminalError(
    "S3_REQUEST_REJECTED",
    safeMessage,
    diagnostics,
    error,
  );
}

export async function runS3Operation<Result>(
  input: MultipartReconciliationRequestContext,
  operation: MediaAssetStorageOperation,
  run: () => Promise<Result>,
): Promise<Result> {
  let lastError: unknown = null;
  for (
    let attempt = 1;
    attempt <= mediaAssetStorageMaximumAttemptCount;
    attempt += 1
  ) {
    input.signal.throwIfAborted();
    await input.renewLease();
    input.signal.throwIfAborted();
    try {
      return await run();
    } catch (error) {
      input.signal.throwIfAborted();
      if (isRecognizedS3Error(error) === false) throw error;
      lastError = error;
      if (isTransientS3Error(error) === false) {
        throw new S3OperationRejectedError(error);
      }
      if (attempt === mediaAssetStorageMaximumAttemptCount) break;
      addStorageRetryBreadcrumb(input, operation, attempt, error);
    }
  }

  throw new MultipartCompletionReconciliationStorageTransientError(
    operation,
    getS3ErrorStatusCode(lastError),
    lastError,
  );
}

export function addStorageRetryBreadcrumb(
  input: MultipartReconciliationRequestContext,
  operation: MediaAssetStorageOperation,
  attempt: number,
  error: unknown,
): void {
  addBackendRuntimeBreadcrumb({
    action: "media_asset_storage_retry",
    scope: input.observationScope,
    details: {
      operation,
      attempt,
      maxAttempts: mediaAssetStorageMaximumAttemptCount,
      workspaceId: input.workspaceId,
      mediaAssetId: input.mediaAssetId,
      statusCode: getS3ErrorStatusCode(error),
      errorClass: error instanceof Error ? error.name : "UnknownError",
    },
  });
}
