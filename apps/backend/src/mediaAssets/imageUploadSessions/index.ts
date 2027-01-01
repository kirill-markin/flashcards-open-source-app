import { randomUUID } from "node:crypto";
import { resolveAmbientDatabaseCallDeadline } from "../../database/core";
import type { BackendObservationScope } from "../../observability/sentry/events";
import { HttpError } from "../../shared/errors";
import { ingestImageMediaAssetWithExpectedMimeType } from "../ingestion";
import {
  DirectImageIngestionDeadlineError,
  matchesLocalMediaDatabaseDeadlineExpiry,
  type DirectImageIngestionRequestDeadline,
} from "../ingestion/deadline";
import { isSupportedImageIngestionMimeType } from "../ingestion/imageNormalization";
import { toIsoString } from "../persistence/rows";
import { createPresignedMediaAssetUpload, loadMediaAssetObjectBytesWithAbortSignal } from "../storage";
import { buildMediaUploadStagingStorageKey } from "../storageKeys";
import type { PresignedMediaAssetUpload } from "../types";
import { maximumImageIngestionOriginalBytes, parseMediaAssetUploadSessionIdParam } from "../validators";
import {
  abortImageUploadSessionInExecutor,
  assertImageUploadSessionCanComplete,
  insertImageUploadSessionInExecutor,
  readImageUploadSessionInExecutor,
  recordCompletedImageUploadSessionInExecutor,
  withImageUploadSessionScope,
  type ImageUploadSessionScope,
} from "./persistence";

export type { ImageUploadSessionScope } from "./persistence";

// MCP File Transfers requires the target to live at least 20 minutes and expire before request state.
const mcpUploadUrlLifetimeSeconds = 25 * 60;
const mcpRequestStateLifetimeSeconds = 60 * 60;

type ImageUploadSessionRequest = ImageUploadSessionScope & Readonly<{
  requestDeadline: DirectImageIngestionRequestDeadline;
}>;

export type BeginImageUploadSessionInput = ImageUploadSessionRequest & Readonly<{
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  mcpRequestSha256?: string | null;
  lastModifiedByReplicaId: string;
  observationScope: BackendObservationScope;
}>;

export type BeginImageUploadSessionResult = Readonly<{
  sessionId: string;
  upload: PresignedMediaAssetUpload;
}>;

export type AbortImageUploadSessionInput = ImageUploadSessionRequest & Readonly<{
  sessionId: string;
}>;

export type CompleteImageUploadSessionInput = AbortImageUploadSessionInput & Readonly<{
  mcpRequestSha256?: string | null;
  observationScope: BackendObservationScope;
}>;

export type CompleteImageUploadSessionResult = Readonly<{
  mediaAssetId: string;
  mimeType: string;
  sizeBytes: number;
}>;

function normalizeMcpRequestSha256(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/i.test(value)) {
    throw new HttpError(
      400,
      "mcpRequestSha256 must be the 64-character hex SHA-256 of the validated MCP request.",
      "IMAGE_UPLOAD_SESSION_MCP_REQUEST_SHA256_INVALID",
    );
  }
  return value.toLowerCase();
}

export async function beginImageUploadSession(
  input: BeginImageUploadSessionInput,
): Promise<BeginImageUploadSessionResult> {
  const mimeType = input.mimeType.toLowerCase();
  if (!isSupportedImageIngestionMimeType(mimeType)) {
    throw new HttpError(415, "Declare image/jpeg, image/png or image/webp for a signed image upload.", "MEDIA_ASSET_IMAGE_FORMAT_UNSUPPORTED");
  }
  const sizeBytes = input.sizeBytes;
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    throw new HttpError(400, "sizeBytes must be a positive integer.", "IMAGE_UPLOAD_SESSION_SIZE_INVALID");
  }
  if (sizeBytes > maximumImageIngestionOriginalBytes) {
    throw new HttpError(
      413,
      `Signed image uploads must be at most ${maximumImageIngestionOriginalBytes} bytes.`,
      "MEDIA_ASSET_IMAGE_BYTES_TOO_LARGE",
    );
  }
  if (!/^[0-9a-f]{64}$/i.test(input.sha256)) {
    throw new HttpError(400, "sha256 must be the 64-character hex SHA-256 of the file.", "IMAGE_UPLOAD_SESSION_SHA256_INVALID");
  }
  const sha256 = input.sha256.toLowerCase();
  const mcpRequestSha256 = normalizeMcpRequestSha256(input.mcpRequestSha256);
  const sessionId = randomUUID();
  const mediaAssetId = randomUUID();
  const operationId = randomUUID();
  input.requestDeadline.requestSignal.throwIfAborted();
  const upload = await createPresignedMediaAssetUpload({
    workspaceId: input.workspaceId,
    storageKey: buildMediaUploadStagingStorageKey(input.workspaceId, mediaAssetId, operationId),
    mediaAssetId,
    mimeType,
    sizeBytes,
    sha256,
    expiresInSeconds: mcpRequestSha256 === null ? undefined : mcpUploadUrlLifetimeSeconds,
    lastOperationId: operationId,
    observationScope: input.observationScope,
  });
  const expiresAt = mcpRequestSha256 === null ? upload.expiresAt : new Date(
    Date.parse(upload.expiresAt) + (mcpRequestStateLifetimeSeconds - mcpUploadUrlLifetimeSeconds) * 1_000,
  ).toISOString();
  await withImageUploadSessionScope(input, input.requestDeadline, (executor) =>
    insertImageUploadSessionInExecutor(executor, input, {
      sessionId, mediaAssetId, operationId, replicaId: input.lastModifiedByReplicaId,
      mimeType, sizeBytes, sha256, mcpRequestSha256, expiresAt,
    }));
  return { sessionId, upload };
}

export async function completeImageUploadSession(
  input: CompleteImageUploadSessionInput,
): Promise<CompleteImageUploadSessionResult> {
  const sessionId = parseMediaAssetUploadSessionIdParam(input.sessionId);
  const completionScope = {
    userId: input.userId,
    workspaceId: input.workspaceId,
    connectionId: input.connectionId,
    mcpRequestSha256: normalizeMcpRequestSha256(input.mcpRequestSha256),
  };
  const { requestDeadlineAtMs, requestSignal } = input.requestDeadline;
  const readSession = async () => {
    const ambientDeadlineAtMs = resolveAmbientDatabaseCallDeadline();
    try {
      return await withImageUploadSessionScope(input, input.requestDeadline, (executor) =>
        readImageUploadSessionInExecutor(executor, completionScope, sessionId));
    } catch (error) {
      const requestExpired = requestSignal.reason instanceof DirectImageIngestionDeadlineError;
      if (
        !(requestExpired && error === requestSignal.reason)
        && !matchesLocalMediaDatabaseDeadlineExpiry(error, requestDeadlineAtMs, ambientDeadlineAtMs)
      ) {
        throw error;
      }
      if (!requestExpired) requestSignal.throwIfAborted();
      throw new HttpError(
        503,
        "The upload session could not be read before the deadline. Completion may have already committed.",
        "IMAGE_UPLOAD_SESSION_READ_DEADLINE_EXCEEDED",
        { retryAfterSeconds: 1 },
      );
    }
  };
  const session = await readSession();
  if (session.stored_mime_type !== null && session.stored_size_bytes !== null) {
    if (completionScope.mcpRequestSha256 !== null) assertImageUploadSessionCanComplete(session);
    return {
      mediaAssetId: session.media_asset_id,
      mimeType: session.stored_mime_type,
      sizeBytes: session.stored_size_bytes,
    };
  }
  assertImageUploadSessionCanComplete(session);

  const stagedKey = buildMediaUploadStagingStorageKey(input.workspaceId, session.media_asset_id, session.operation_id);
  const staged = await loadMediaAssetObjectBytesWithAbortSignal({
    workspaceId: input.workspaceId,
    mediaAssetId: session.media_asset_id,
    storageKey: stagedKey,
    mimeType: session.expected_mime_type,
    sizeBytes: session.expected_size_bytes,
    sha256: session.expected_sha256,
    maxByteSize: maximumImageIngestionOriginalBytes,
    observationScope: input.observationScope,
  }, input.requestDeadline.preprocessingSignal).catch((error: unknown) => {
    if (!(error instanceof HttpError)) throw error;
    const storageError = error.details?.mediaAssetStorage;
    // S3 can report a missing key as AccessDenied when the reader cannot list the bucket.
    if (error.code === "MEDIA_ASSET_UPLOAD_NOT_FOUND" || storageError?.s3ErrorClass === "AccessDenied") {
      throw new HttpError(
        409,
        "Staged image is unavailable for this upload session.",
        "IMAGE_UPLOAD_SESSION_PUT_REQUIRED",
      );
    }
    throw error;
  });

  const createdAt = toIsoString(session.created_at);
  await ingestImageMediaAssetWithExpectedMimeType({
    userId: input.userId,
    workspaceId: input.workspaceId,
    imageBytes: staged.bytes,
    observationScope: input.observationScope,
    metadata: {
      mediaAssetId: session.media_asset_id,
      sourceUrl: null,
      createdAt,
      clientUpdatedAt: createdAt,
      lastModifiedByReplicaId: session.replica_id,
      lastOperationId: session.operation_id,
    },
    onApply: async (executor, asset) => {
      input.requestDeadline.requestSignal.throwIfAborted();
      await recordCompletedImageUploadSessionInExecutor(executor, completionScope, sessionId, asset);
      input.requestDeadline.requestSignal.throwIfAborted();
    },
  }, session.expected_mime_type, input.requestDeadline);

  const committed = await readSession();
  if (committed.stored_mime_type === null || committed.stored_size_bytes === null) {
    throw new HttpError(409, "Image upload session did not commit its media asset.", "MEDIA_ASSET_ID_CONFLICT");
  }
  return {
    mediaAssetId: committed.media_asset_id,
    mimeType: committed.stored_mime_type,
    sizeBytes: committed.stored_size_bytes,
  };
}

export async function abortImageUploadSession(
  input: AbortImageUploadSessionInput,
): Promise<Readonly<{ sessionId: string; status: "aborted" }>> {
  const sessionId = parseMediaAssetUploadSessionIdParam(input.sessionId);
  await withImageUploadSessionScope(input, input.requestDeadline, (executor) =>
    abortImageUploadSessionInExecutor(executor, input, sessionId));
  return { sessionId, status: "aborted" };
}
