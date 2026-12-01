import { randomUUID } from "node:crypto";
import { runDatabaseOperationsWithDeadline } from "../../database";
import {
  ingestImageMediaAsset,
  type ImageMediaAssetIngestionInput,
  type ImageMediaAssetIngestionResult,
} from "../../mediaAssets/ingestion";
import {
  completeMultipartUploadSessionAtApplicationBoundary,
  multipartCompletionApplicationDependencies,
} from "../../mediaAssets/multipart/completion/completionBoundary";
import {
  createMultipartUploadSessionAtApplicationBoundary,
  multipartUploadSessionCreationApplicationDependencies,
  multipartUploadSessionCreationClaimLeaseDurationMs,
} from "../../mediaAssets/multipart/creation/creationBoundary";
import {
  createMultipartCompletionDeadlineError,
  createMultipartCompletionRequestDeadline,
} from "../../mediaAssets/multipart/requestBoundary";
import { mapMultipartCompletionDeadlineError } from "../../mediaAssets/multipart/writerLifecycle/writerLease";
import { createPresignedMediaAssetUploadParts } from "../../mediaAssets/storage";
import {
  buildMediaBlobStorageKey,
  buildMediaMultipartUploadStagingStorageKey,
} from "../../mediaAssets/storageKeys";
import type {
  CompleteMediaAssetUploadPartInput,
  MediaAsset,
  MediaAssetMutationResult,
  MediaAssetUploadSession,
  MediaAssetUploadSessionCreateInput,
  MediaAssetUploadSessionCreateResult,
  MediaAssetUploadSessionPartRequest,
  PresignedMediaAssetUploadPart,
} from "../../mediaAssets/types";
import { loadMediaAssetUploadSessionForCompletionForWorkspace } from "../../mediaAssets/uploadSessions";
import { maximumImageIngestionOriginalBytes } from "../../mediaAssets/validators";
import type { BackendObservationScope } from "../../observability/sentry/events";
import {
  createStandaloneMultipartCompletionRequestTiming,
  getMultipartCompletionRequestTimingContext,
} from "../../server/mediaRequests/multipartCompletionRequestTiming";
import { expectUuidString } from "../../server/requestParsing";
import { HttpError } from "../../shared/errors";
import { assertUserHasWorkspaceAccess } from "../../workspaces/selection";
import type { CardImageTrustedScope } from "./service";

/**
 * Getting a caller's own image into the workspace as a managed media asset, by either of the two
 * transports the backend already has. Both end with a `mediaAssetId` that `attachCardImage` accepts,
 * and neither puts the image on a card.
 *
 * - Upload URL (`beginCardImageUpload`, `completeCardImageUpload`): the existing presigned upload
 *   session the clients use. Bytes go from the caller straight to storage, so no request body
 *   carries them, and storage verifies the declared SHA-256. The bytes are stored as uploaded:
 *   nothing decodes, resizes or re-encodes them.
 * - Inline (`uploadCardImageFromBase64`): bounded base64 handed to the existing image ingestion,
 *   which decodes the bytes, refuses anything but a still JPEG, PNG or WebP, and stores a
 *   normalized JPEG. For a surface whose request body can carry an image.
 *
 * There is no third transport that takes a location. This module never fetches a URL: a caller
 * that has an image somewhere else downloads it itself and uses one of the two above.
 */

/** What the surface knows about the request, none of it supplied by the caller's arguments. */
export type CardImageUploadRequestContext = Readonly<{
  observationScope: BackendObservationScope;
  /** Aborts storage work when the request is gone. */
  signal: AbortSignal;
  /**
   * A lower inline ceiling for a surface whose own request body is smaller than ingestion's limit.
   * It can only lower `maximumCardImageUploadBytes`.
   */
  maximumImageBytes?: number;
}>;

export type CardImageAssetSummary = Readonly<{
  workspaceId: string;
  mediaAssetId: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}>;

export type UploadCardImageFromBase64Input = Readonly<{
  /** Standard base64, optionally as a `data:image/…;base64,` URL of an accepted type. */
  imageBase64: string;
}>;

export type BeginCardImageUploadInput = Readonly<{
  mimeType: string;
  sizeBytes: number;
  /** Hex SHA-256 of the exact bytes that will be uploaded. */
  sha256: string;
}>;

export type CardImageUploadInstruction = Readonly<{
  method: "PUT";
  url: string;
  /** Headers the PUT must send exactly; storage rejects the upload without them. */
  headers: Readonly<Record<string, string>>;
  expiresAt: string;
}>;

export type BeginCardImageUploadResult =
  | (CardImageAssetSummary & Readonly<{ status: "ready" }>)
  | Readonly<{
    status: "upload_required";
    workspaceId: string;
    mediaAssetId: string;
    uploadSessionId: string;
    expiresAt: string;
    upload: CardImageUploadInstruction;
  }>;

export type CompleteCardImageUploadInput = Readonly<{
  uploadSessionId: string;
  /** The `ETag` response header of the PUT. */
  eTag: string;
}>;

export type CardImageUploadSessionCreateRequest = Readonly<{
  userId: string;
  workspaceId: string;
  sessionId: string;
  claimToken: string;
  input: MediaAssetUploadSessionCreateInput;
  observationScope: BackendObservationScope;
  signal: AbortSignal;
}>;

export type CardImageUploadPartPresignRequest = Readonly<{
  session: MediaAssetUploadSession;
  part: MediaAssetUploadSessionPartRequest;
  observationScope: BackendObservationScope;
}>;

export type CardImageUploadSessionCompleteRequest = Readonly<{
  userId: string;
  session: MediaAssetUploadSession;
  parts: ReadonlyArray<CompleteMediaAssetUploadPartInput>;
  attemptToken: string;
  observationScope: BackendObservationScope;
}>;

export type CardImageUploadDependencies = Readonly<{
  assertUserHasWorkspaceAccess: (userId: string, workspaceId: string) => Promise<void>;
  ingestImageMediaAsset: (input: ImageMediaAssetIngestionInput) => Promise<ImageMediaAssetIngestionResult>;
  createUploadSession: (request: CardImageUploadSessionCreateRequest) => Promise<MediaAssetUploadSessionCreateResult>;
  presignUploadPart: (request: CardImageUploadPartPresignRequest) => Promise<PresignedMediaAssetUploadPart>;
  loadUploadSession: (userId: string, workspaceId: string, sessionId: string) => Promise<MediaAssetUploadSession>;
  completeUploadSession: (request: CardImageUploadSessionCompleteRequest) => Promise<MediaAssetMutationResult>;
  createUuid: () => string;
  now: () => Date;
}>;

/** The byte ceiling of the existing image ingestion, which both transports share. */
export const maximumCardImageUploadBytes = maximumImageIngestionOriginalBytes;

/** The still raster formats the existing image ingestion decodes; nothing scriptable or animated. */
export const cardImageUploadMimeTypes: ReadonlyArray<string> = Object.freeze([
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const sha256Pattern = /^[0-9a-f]{64}$/u;
const base64Pattern = /^[A-Za-z0-9+/]*={0,2}$/u;
const uriSchemePattern = /^[a-z][a-z0-9+.-]*:/iu;
const dataUrlPrefixPattern = /^data:([^;,]*);base64,/iu;
const controlCharacterPattern = /[\u0000-\u001f\u007f-\u009f]/u;
const maximumETagLength = 256;
// Long enough for any location and far shorter than an image, so recognising one costs nothing.
const locationProbeLength = 2_048;

async function createUploadSessionWithExistingFlow(
  request: CardImageUploadSessionCreateRequest,
): Promise<MediaAssetUploadSessionCreateResult> {
  const result = await createMultipartUploadSessionAtApplicationBoundary(
    request.userId,
    request.workspaceId,
    request.sessionId,
    request.claimToken,
    request.input,
    buildMediaMultipartUploadStagingStorageKey(request.workspaceId, request.input.mediaAssetId, request.sessionId),
    buildMediaBlobStorageKey(request.input.sha256),
    request.observationScope,
    request.signal,
    multipartUploadSessionCreationClaimLeaseDurationMs,
    multipartUploadSessionCreationApplicationDependencies,
  );
  return result.sessionResult;
}

async function presignUploadPartWithExistingFlow(
  request: CardImageUploadPartPresignRequest,
): Promise<PresignedMediaAssetUploadPart> {
  const [presignedPart] = await createPresignedMediaAssetUploadParts({
    workspaceId: request.session.workspaceId,
    mediaAssetId: request.session.mediaAssetId,
    stagingStorageKey: request.session.stagingStorageKey,
    s3UploadId: request.session.s3UploadId,
    parts: [request.part],
    observationScope: request.observationScope,
  });
  if (presignedPart === undefined) {
    throw new Error("Storage returned no presigned part for the card image upload session.");
  }
  return presignedPart;
}

/**
 * The completion the media upload route runs (`routes/mediaAssets.ts`), with the same deadlines:
 * the route's own timing when a request installed one, a standalone budget otherwise.
 */
async function completeUploadSessionWithExistingFlow(
  request: CardImageUploadSessionCompleteRequest,
): Promise<MediaAssetMutationResult> {
  const observedAtMs = Date.now();
  const timingContext = getMultipartCompletionRequestTimingContext();
  const timing = timingContext === null
    ? createStandaloneMultipartCompletionRequestTiming(observedAtMs)
    : timingContext.timing;
  const requestDeadline = createMultipartCompletionRequestDeadline(timing?.requestDeadlineAtMs ?? observedAtMs);
  const operationDeadline = createMultipartCompletionRequestDeadline(timing?.operationDeadlineAtMs ?? observedAtMs);
  try {
    if (
      timing === null
      || observedAtMs >= timing.acquisitionDeadlineAtMs
      || observedAtMs >= timing.integrationDeadlineAtMs
    ) {
      throw createMultipartCompletionDeadlineError();
    }
    return await runDatabaseOperationsWithDeadline(
      timing.requestDeadlineAtMs,
      async () => completeMultipartUploadSessionAtApplicationBoundary(
        request.userId,
        request.session,
        request.parts,
        request.attemptToken,
        request.observationScope,
        operationDeadline,
        timing.writerLeaseTargetAtMs,
        requestDeadline,
        multipartCompletionApplicationDependencies,
      ),
    );
  } catch (error) {
    throw mapMultipartCompletionDeadlineError(error, operationDeadline, requestDeadline);
  } finally {
    operationDeadline.dispose();
    requestDeadline.dispose();
  }
}

export const DEFAULT_CARD_IMAGE_UPLOAD_DEPENDENCIES: CardImageUploadDependencies = Object.freeze({
  assertUserHasWorkspaceAccess,
  ingestImageMediaAsset,
  createUploadSession: createUploadSessionWithExistingFlow,
  presignUploadPart: presignUploadPartWithExistingFlow,
  loadUploadSession: loadMediaAssetUploadSessionForCompletionForWorkspace,
  completeUploadSession: completeUploadSessionWithExistingFlow,
  createUuid: randomUUID,
  now: () => new Date(),
});

function expectTrustedIdentifier(value: string, fieldName: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Card image scope ${fieldName} must be resolved by the surface before calling the service.`);
  }
  return value;
}

function normalizeTrustedScope(scope: CardImageTrustedScope): CardImageTrustedScope {
  return {
    userId: expectTrustedIdentifier(scope.userId, "userId"),
    workspaceId: expectTrustedIdentifier(scope.workspaceId, "workspaceId"),
    replicaId: expectUuidString(scope.replicaId, "replicaId"),
  };
}

function createTooLargeError(maximumBytes: number): HttpError {
  return new HttpError(
    413,
    `The image must be at most ${maximumBytes} bytes. Export it smaller, for example at a lower resolution, and retry.`,
    "CARD_IMAGE_BYTES_TOO_LARGE",
  );
}

function createMediaTypeError(mediaType: string): HttpError {
  return new HttpError(
    415,
    `${JSON.stringify(mediaType)} is not an accepted card image type. Use one of ${cardImageUploadMimeTypes.join(", ")}.`,
    "CARD_IMAGE_MEDIA_TYPE_UNSUPPORTED",
  );
}

function createBase64Error(reason: string): HttpError {
  return new HttpError(
    400,
    `imageBase64 ${reason} Send the image file's bytes as standard base64 with no line breaks.`,
    "CARD_IMAGE_BASE64_INVALID",
  );
}

/** Whether the value names a place to get an image from rather than being the image. */
function looksLikeLocation(value: string): boolean {
  const probe = value.slice(0, locationProbeLength).trimStart();
  if (/^data:/iu.test(probe)) {
    return false;
  }
  // Standard base64 has no colon, so a URI scheme cannot be image data. `//` can start base64, so a
  // scheme-relative location is recognised by the characters base64 cannot hold.
  return uriSchemePattern.test(probe) || (probe.startsWith("//") && !base64Pattern.test(probe));
}

function resolveMaximumImageBytes(requestedMaximumBytes: number | undefined): number {
  if (requestedMaximumBytes === undefined) {
    return maximumCardImageUploadBytes;
  }
  if (
    !Number.isSafeInteger(requestedMaximumBytes)
    || requestedMaximumBytes < 1
    || requestedMaximumBytes > maximumCardImageUploadBytes
  ) {
    throw new RangeError(
      `maximumImageBytes must be an integer from 1 to ${maximumCardImageUploadBytes}; it can only lower the image ingestion limit.`,
    );
  }
  return requestedMaximumBytes;
}

/**
 * The bytes of an inline image, or a refusal that costs at most one pass over a bounded string.
 *
 * The length is checked before any character is examined, so a payload past the limit is never
 * scanned or decoded, and the alphabet is checked before decoding because the platform decoder
 * skips what it does not recognise instead of rejecting it. A value that is a location is refused
 * here by shape: nothing in this module opens a connection.
 */
export function decodeBoundedCardImageBase64(value: string, maximumBytes: number): Buffer {
  if (typeof value !== "string") {
    throw createBase64Error("must be a string.");
  }
  if (looksLikeLocation(value)) {
    throw new HttpError(
      400,
      "imageBase64 is a location, and this server never fetches an image from one. Download the image yourself and send its bytes, or request an upload URL and PUT the file there.",
      "CARD_IMAGE_REMOTE_FETCH_UNSUPPORTED",
    );
  }

  let base64 = value;
  if (/^data:/iu.test(value.slice(0, 5))) {
    const prefix = dataUrlPrefixPattern.exec(value.slice(0, locationProbeLength));
    const mediaType = prefix?.[1]?.toLowerCase() ?? "";
    if (prefix === null || !cardImageUploadMimeTypes.includes(mediaType)) {
      // Only the declared type is echoed, never a slice that could hold image data.
      throw createMediaTypeError(
        prefix === null ? (value.slice("data:".length, 80).split(/[;,]/u)[0] ?? "").toLowerCase() : mediaType,
      );
    }
    base64 = value.slice(prefix[0].length);
  }

  if (base64.length > Math.ceil(maximumBytes / 3) * 4) {
    throw createTooLargeError(maximumBytes);
  }
  if (!base64Pattern.test(base64)) {
    throw createBase64Error("contains characters outside the standard base64 alphabet.");
  }
  const dataLength = base64.replace(/=+$/u, "").length;
  const paddingLength = base64.length - dataLength;
  if (dataLength === 0) {
    throw createBase64Error("must not be empty.");
  }
  if (dataLength % 4 === 1 || (paddingLength > 0 && base64.length % 4 !== 0)) {
    throw createBase64Error("is truncated or wrongly padded.");
  }

  const bytes = Buffer.from(base64, "base64");
  if (bytes.byteLength !== Math.floor((dataLength * 3) / 4)) {
    throw createBase64Error("could not be decoded.");
  }
  if (bytes.byteLength > maximumBytes) {
    throw createTooLargeError(maximumBytes);
  }
  return bytes;
}

function toAssetSummary(workspaceId: string, mediaAsset: MediaAsset): CardImageAssetSummary {
  return {
    workspaceId,
    mediaAssetId: mediaAsset.mediaAssetId,
    mimeType: mediaAsset.mimeType,
    sizeBytes: mediaAsset.sizeBytes,
    sha256: mediaAsset.sha256,
  };
}

function createUploadOperationId(mediaAssetId: string): string {
  return `card-image-upload:${mediaAssetId}`;
}

export async function uploadCardImageFromBase64(
  scope: CardImageTrustedScope,
  input: UploadCardImageFromBase64Input,
  requestContext: CardImageUploadRequestContext,
  dependencies: CardImageUploadDependencies = DEFAULT_CARD_IMAGE_UPLOAD_DEPENDENCIES,
): Promise<CardImageAssetSummary> {
  const { userId, workspaceId, replicaId } = normalizeTrustedScope(scope);
  const imageBytes = decodeBoundedCardImageBase64(
    input.imageBase64,
    resolveMaximumImageBytes(requestContext.maximumImageBytes),
  );

  await dependencies.assertUserHasWorkspaceAccess(userId, workspaceId);
  const mediaAssetId = dependencies.createUuid();
  const createdAt = dependencies.now().toISOString();
  const { mediaAsset } = await dependencies.ingestImageMediaAsset({
    userId,
    workspaceId,
    metadata: {
      mediaAssetId,
      sourceUrl: null,
      createdAt,
      clientUpdatedAt: createdAt,
      lastModifiedByReplicaId: replicaId,
      lastOperationId: createUploadOperationId(mediaAssetId),
    },
    imageBytes,
    observationScope: requestContext.observationScope,
  });
  return toAssetSummary(workspaceId, mediaAsset);
}

function normalizeUploadMimeType(mimeType: string): string {
  const normalizedMimeType = typeof mimeType === "string" ? mimeType.trim().toLowerCase() : "";
  if (!cardImageUploadMimeTypes.includes(normalizedMimeType)) {
    throw createMediaTypeError(typeof mimeType === "string" ? mimeType : String(mimeType));
  }
  return normalizedMimeType;
}

function normalizeUploadSizeBytes(sizeBytes: number): number {
  if (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1) {
    throw new HttpError(
      400,
      "sizeBytes must be the image file's size in bytes, a positive integer.",
      "CARD_IMAGE_UPLOAD_SIZE_INVALID",
    );
  }
  if (sizeBytes > maximumCardImageUploadBytes) {
    throw createTooLargeError(maximumCardImageUploadBytes);
  }
  return sizeBytes;
}

function normalizeUploadSha256(sha256: string): string {
  const normalizedSha256 = typeof sha256 === "string" ? sha256.trim().toLowerCase() : "";
  if (!sha256Pattern.test(normalizedSha256)) {
    throw new HttpError(
      400,
      "sha256 must be the hex SHA-256 digest of the exact image file that will be uploaded.",
      "CARD_IMAGE_UPLOAD_SHA256_INVALID",
    );
  }
  return normalizedSha256;
}

export async function beginCardImageUpload(
  scope: CardImageTrustedScope,
  input: BeginCardImageUploadInput,
  requestContext: CardImageUploadRequestContext,
  dependencies: CardImageUploadDependencies = DEFAULT_CARD_IMAGE_UPLOAD_DEPENDENCIES,
): Promise<BeginCardImageUploadResult> {
  const { userId, workspaceId, replicaId } = normalizeTrustedScope(scope);
  const mimeType = normalizeUploadMimeType(input.mimeType);
  const sizeBytes = normalizeUploadSizeBytes(input.sizeBytes);
  const sha256 = normalizeUploadSha256(input.sha256);

  await dependencies.assertUserHasWorkspaceAccess(userId, workspaceId);
  const mediaAssetId = dependencies.createUuid();
  const createdAt = dependencies.now().toISOString();
  const sessionResult = await dependencies.createUploadSession({
    userId,
    workspaceId,
    sessionId: dependencies.createUuid(),
    claimToken: dependencies.createUuid(),
    input: {
      mediaAssetId,
      mimeType,
      sizeBytes,
      sha256,
      partSizeBytes: sizeBytes,
      partCount: 1,
      sourceUrl: null,
      createdAt,
      clientUpdatedAt: createdAt,
      lastModifiedByReplicaId: replicaId,
      lastOperationId: createUploadOperationId(mediaAssetId),
    },
    observationScope: requestContext.observationScope,
    signal: requestContext.signal,
  });
  if (sessionResult.status === "already_available") {
    return { status: "ready", ...toAssetSummary(workspaceId, sessionResult.mediaAsset) };
  }

  const session = sessionResult.uploadSession;
  const presignedPart = await dependencies.presignUploadPart({
    session,
    part: { partNumber: 1, sha256 },
    observationScope: requestContext.observationScope,
  });
  return {
    status: "upload_required",
    workspaceId,
    mediaAssetId: session.mediaAssetId,
    uploadSessionId: session.sessionId,
    expiresAt: session.expiresAt,
    upload: {
      method: presignedPart.method,
      url: presignedPart.url,
      headers: presignedPart.headers,
      expiresAt: presignedPart.expiresAt,
    },
  };
}

function normalizeETag(eTag: string): string {
  if (
    typeof eTag !== "string"
    || eTag.trim() === ""
    || eTag.length > maximumETagLength
    || controlCharacterPattern.test(eTag)
  ) {
    throw new HttpError(
      400,
      "eTag must be the ETag response header of the upload PUT, exactly as returned.",
      "CARD_IMAGE_UPLOAD_ETAG_INVALID",
    );
  }
  return eTag;
}

/**
 * Whether a session is one `beginCardImageUpload` could have opened for this actor. Completion is
 * given the session's own checksum, so a session of any other shape would be completed on terms its
 * creator never asked for.
 */
function isOwnCardImageUploadSession(session: MediaAssetUploadSession, scope: CardImageTrustedScope): boolean {
  return session.workspaceId === scope.workspaceId
    && session.lastModifiedByReplicaId === scope.replicaId
    && session.partCount === 1
    && session.sizeBytes >= 1
    && session.sizeBytes <= maximumCardImageUploadBytes
    && cardImageUploadMimeTypes.includes(session.mimeType.toLowerCase());
}

export async function completeCardImageUpload(
  scope: CardImageTrustedScope,
  input: CompleteCardImageUploadInput,
  requestContext: CardImageUploadRequestContext,
  dependencies: CardImageUploadDependencies = DEFAULT_CARD_IMAGE_UPLOAD_DEPENDENCIES,
): Promise<CardImageAssetSummary> {
  const trustedScope = normalizeTrustedScope(scope);
  const { userId, workspaceId } = trustedScope;
  const uploadSessionId = expectUuidString(input.uploadSessionId, "uploadSessionId");
  const eTag = normalizeETag(input.eTag);

  await dependencies.assertUserHasWorkspaceAccess(userId, workspaceId);
  const session = await dependencies.loadUploadSession(userId, workspaceId, uploadSessionId);
  if (!isOwnCardImageUploadSession(session, trustedScope)) {
    throw new HttpError(
      409,
      `Upload session ${uploadSessionId} was not opened as a card image upload by this connection. Request a new upload URL and upload the image again.`,
      "CARD_IMAGE_UPLOAD_SESSION_UNSUPPORTED",
    );
  }

  const { mediaAsset } = await dependencies.completeUploadSession({
    userId,
    session,
    parts: [{ partNumber: 1, eTag, sha256: session.mediaBlobSha256 }],
    attemptToken: dependencies.createUuid(),
    observationScope: requestContext.observationScope,
  });
  return toAssetSummary(workspaceId, mediaAsset);
}
