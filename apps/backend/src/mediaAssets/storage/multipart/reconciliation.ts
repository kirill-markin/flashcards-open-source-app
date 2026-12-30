import {
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  HeadObjectCommand,
  S3ServiceException,
  type CompletedPart,
  type HeadObjectCommandOutput,
} from "@aws-sdk/client-s3";
import { HttpError } from "../../../shared/errors";
import type { MediaAssetObjectMetadata } from "../../types";
import { headMediaObjectWithFullObjectChecksum } from "../checksumHead";
import type {
  AssertMediaAssetObjectInput,
  MediaAssetStorageDependencies,
  ReconcileMultipartMediaAssetUploadInput,
} from "../contracts";
import {
  createMultipartReconciliationTerminalError,
  getS3ErrorStatusCode,
  isCopyObjectIfNoneMatchFailure,
  isNoSuchMultipartUploadError,
  mediaAssetStorageMaximumAttemptCount,
  MultipartCompletionReconciliationStorageTransientError,
} from "../errors";
import {
  assertMediaAssetObjectContentMatches,
  assertMediaAssetObjectMetadataMatches,
  assertMediaAssetObjectShapeAndProofMatches,
  createUploadProofMetadata,
  toHexSha256Digest,
  uploadProofSha256Key,
  uploadProofLastOperationIdSha256Key,
  uploadProofMediaAssetIdKey,
  uploadProofWorkspaceIdKey,
} from "../proof";
import {
  assertMultipartCompletionPartsIntent,
  verifyMultipartCompletionParts,
} from "./reconciliationParts";
import {
  addStorageRetryBreadcrumb,
  createTerminalS3StorageError,
  isRecognizedS3Error,
  isTransientS3Error,
  runS3Operation,
  S3OperationRejectedError,
} from "./reconciliationS3";
import {
  createThrottledProgress,
  readMultipartObjectContentUnderETag,
} from "./rustfsMultipartContent";

export { createMultipartCompletedPartsFingerprint } from "./completedPartsManifest";

const verificationLeaseRenewalIntervalMs = 5_000;

type MultipartReconciliationObjectMetadata =
  MediaAssetObjectMetadata
  & Readonly<{ customMetadata: Readonly<Record<string, string>> }>;

function isMissingS3ObjectError(error: unknown): boolean {
  return error instanceof S3ServiceException
    && (
      getS3ErrorStatusCode(error) === 404
      || error.name === "NoSuchKey"
    );
}

function createCopySource(bucketName: string, storageKey: string): string {
  return `${bucketName}/${storageKey.split("/").map(encodeURIComponent).join("/")}`;
}

function readBucketName(
  dependencies: MediaAssetStorageDependencies,
): string {
  const { bucketName } = dependencies.getMediaAssetsStorageConfigFn();
  if (
    typeof bucketName !== "string"
    || bucketName.trim() === ""
    || bucketName.trim() !== bucketName
  ) {
    throw new Error(
      "Media asset storage bucket name must be a non-empty trimmed string.",
    );
  }
  return bucketName;
}

function toObjectMetadata(response: Readonly<{
  ContentLength?: number;
  ContentType?: string;
  ETag?: string;
  ChecksumSHA256?: string;
  ChecksumType?: "COMPOSITE" | "FULL_OBJECT";
  Metadata?: Readonly<Record<string, string>>;
}>): MultipartReconciliationObjectMetadata {
  return {
    sizeBytes: response.ContentLength ?? null,
    mimeType: response.ContentType ?? null,
    eTag: response.ETag ?? null,
    checksumSha256: toHexSha256Digest(response.ChecksumSHA256),
    checksumType: response.ChecksumType ?? null,
    uploadProof: {
      workspaceId: response.Metadata?.[uploadProofWorkspaceIdKey] ?? null,
      mediaAssetId: response.Metadata?.[uploadProofMediaAssetIdKey] ?? null,
      lastOperationIdSha256:
        response.Metadata?.[uploadProofLastOperationIdSha256Key] ?? null,
      sha256: response.Metadata?.[uploadProofSha256Key] ?? null,
    },
    customMetadata: response.Metadata ?? {},
  };
}

async function headObject(
  input: ReconcileMultipartMediaAssetUploadInput,
  read: () => Promise<HeadObjectCommandOutput>,
): Promise<MultipartReconciliationObjectMetadata | null> {
  try {
    const response = await runS3Operation(input, "head_object", read);
    return toObjectMetadata(response);
  } catch (error) {
    input.signal.throwIfAborted();
    if (
      error instanceof MultipartCompletionReconciliationStorageTransientError
    ) {
      throw error;
    }
    if (!(error instanceof S3OperationRejectedError)) throw error;
    if (isMissingS3ObjectError(error.s3Error)) return null;
    const statusCode = getS3ErrorStatusCode(error.s3Error);
    throw createTerminalS3StorageError(
      input,
      "head_object",
      `Object storage rejected multipart reconciliation HEAD. statusCode=${String(statusCode)}`,
      error.s3Error,
    );
  }
}

function headObjectWithFullChecksum(
  input: ReconcileMultipartMediaAssetUploadInput,
  storageKey: string,
  bucketName: string,
  dependencies: MediaAssetStorageDependencies,
): Promise<MultipartReconciliationObjectMetadata | null> {
  return headObject(input, () => headMediaObjectWithFullObjectChecksum(
    dependencies,
    bucketName,
    storageKey,
    { expectedSizeBytes: input.sizeBytes },
    input.signal,
  ));
}

function headStagingObject(
  input: ReconcileMultipartMediaAssetUploadInput,
  bucketName: string,
  dependencies: MediaAssetStorageDependencies,
): Promise<MultipartReconciliationObjectMetadata | null> {
  if (dependencies.getMediaAssetsStorageConfigFn().profile !== "rustfs") {
    return headObjectWithFullChecksum(input, input.stagingStorageKey, bucketName, dependencies);
  }
  // RustFS staging bytes are verified later by the lease-renewing conditional GET.
  return headObject(input, () => dependencies.s3Client.send(
    new HeadObjectCommand({ Bucket: bucketName, Key: input.stagingStorageKey }),
    { abortSignal: input.signal },
  ));
}

function createObjectInput(
  input: ReconcileMultipartMediaAssetUploadInput,
  storageKey: string,
): AssertMediaAssetObjectInput {
  return {
    workspaceId: input.workspaceId,
    mediaAssetId: input.mediaAssetId,
    storageKey,
    mimeType: input.mimeType,
    sizeBytes: input.sizeBytes,
    sha256: input.sha256,
    lastOperationId: input.lastOperationId,
    observationScope: input.observationScope,
  };
}

function assertStagingShapeAndProof(
  input: ReconcileMultipartMediaAssetUploadInput,
  metadata: MediaAssetObjectMetadata,
): void {
  try {
    assertMediaAssetObjectShapeAndProofMatches(
      createObjectInput(input, input.stagingStorageKey),
      metadata,
    );
  } catch (error) {
    if (error instanceof HttpError) {
      throw createMultipartReconciliationTerminalError(
        "MULTIPART_STAGING_OBJECT_MISMATCH",
        "Multipart staging object does not match its durable completion proof.",
      );
    }
    throw error;
  }
}

function assertStagingFullObject(
  input: ReconcileMultipartMediaAssetUploadInput,
  metadata: MediaAssetObjectMetadata,
): void {
  try {
    assertMediaAssetObjectMetadataMatches(
      createObjectInput(input, input.stagingStorageKey),
      metadata,
    );
  } catch (error) {
    if (error instanceof HttpError) {
      throw createMultipartReconciliationTerminalError(
        "MULTIPART_STAGING_OBJECT_MISMATCH",
        "Multipart staging object does not match its durable full-object checksum.",
      );
    }
    throw error;
  }
}

function assertBlobFullObject(
  input: ReconcileMultipartMediaAssetUploadInput,
  metadata: MultipartReconciliationObjectMetadata,
): void {
  try {
    assertMediaAssetObjectContentMatches(
      createObjectInput(input, input.blobStorageKey),
      metadata,
    );
    if (
      Object.keys(metadata.customMetadata).length !== 1
      || metadata.customMetadata[uploadProofSha256Key] !== input.sha256
    ) {
      throw new HttpError(
        409,
        "Existing media blob contains invalid permanent-object metadata.",
        "MEDIA_ASSET_UPLOAD_MISMATCH",
      );
    }
  } catch (error) {
    if (error instanceof HttpError) {
      throw createMultipartReconciliationTerminalError(
        "MULTIPART_BLOB_OBJECT_MISMATCH",
        "Existing media blob does not match the durable multipart completion.",
      );
    }
    throw error;
  }
}

async function completeMultipartUpload(
  input: ReconcileMultipartMediaAssetUploadInput,
  completedParts: Array<CompletedPart>,
  bucketName: string,
  dependencies: MediaAssetStorageDependencies,
): Promise<MultipartReconciliationObjectMetadata> {
  let lastError: unknown = null;
  for (
    let attempt = 1;
    attempt <= mediaAssetStorageMaximumAttemptCount;
    attempt += 1
  ) {
    input.signal.throwIfAborted();
    await input.renewLease();
    input.signal.throwIfAborted();
    const command = new CompleteMultipartUploadCommand({
      Bucket: bucketName,
      Key: input.stagingStorageKey,
      UploadId: input.s3UploadId,
      MultipartUpload: { Parts: completedParts },
    });
    try {
      await dependencies.s3Client.send(
        command,
        { abortSignal: input.signal },
      );
    } catch (error) {
      input.signal.throwIfAborted();
      if (isRecognizedS3Error(error) === false) throw error;
      lastError = error;
      const observed = await headStagingObject(
        input,
        bucketName,
        dependencies,
      );
      if (observed !== null) return observed;
      if (isNoSuchMultipartUploadError(error)) {
        throw error;
      }
      if (isTransientS3Error(error) === false) {
        throw createTerminalS3StorageError(
          input,
          "complete_multipart_upload",
          `Object storage rejected CompleteMultipartUpload. statusCode=${String(getS3ErrorStatusCode(error))}`,
          error,
        );
      }
      if (attempt < mediaAssetStorageMaximumAttemptCount) {
        addStorageRetryBreadcrumb(
          input,
          "complete_multipart_upload",
          attempt,
          error,
        );
        continue;
      }
      throw new MultipartCompletionReconciliationStorageTransientError(
        "complete_multipart_upload",
        getS3ErrorStatusCode(error),
        error,
      );
    }

    const observed = await headStagingObject(
      input,
      bucketName,
      dependencies,
    );
    if (observed !== null) return observed;
    lastError = new Error(
      "CompleteMultipartUpload succeeded but the staging object is not visible.",
    );
  }

  throw new MultipartCompletionReconciliationStorageTransientError(
    "complete_multipart_upload",
    getS3ErrorStatusCode(lastError),
    lastError,
  );
}

/**
 * RustFS replacement for the normalizing self-copy (which stays COMPOSITE there):
 * the staging object must match its shape and ownership proof, and every byte of
 * that same entity (GET `If-Match` the HEAD ETag) must hash to the durable SHA-256
 * with the durable length. Returns the ETag that fences the promotion copy.
 */
async function verifyRustfsStagingObject(
  input: ReconcileMultipartMediaAssetUploadInput,
  metadata: MediaAssetObjectMetadata,
  bucketName: string,
  dependencies: MediaAssetStorageDependencies,
): Promise<string> {
  assertStagingShapeAndProof(input, metadata);
  const eTag = metadata.eTag;
  if (eTag === null) {
    throw createMultipartReconciliationTerminalError(
      "MULTIPART_STAGING_OBJECT_MISMATCH",
      "Multipart staging object is missing the ETag required for fenced verification.",
    );
  }
  const renewDuringRead = createThrottledProgress(
    input.renewLease,
    verificationLeaseRenewalIntervalMs,
    Date.now,
  );
  let observation: Awaited<ReturnType<typeof readMultipartObjectContentUnderETag>>;
  try {
    observation = await runS3Operation(
      input,
      "get_object",
      async () => readMultipartObjectContentUnderETag(
        dependencies.s3Client,
        bucketName,
        input.stagingStorageKey,
        eTag,
        input.sizeBytes,
        input.signal,
        renewDuringRead,
      ),
    );
  } catch (error) {
    input.signal.throwIfAborted();
    if (!(error instanceof S3OperationRejectedError)) throw error;
    const statusCode = getS3ErrorStatusCode(error.s3Error);
    if (statusCode === 412 || isMissingS3ObjectError(error.s3Error)) {
      // The entity changed or vanished after HEAD; a later run re-verifies from scratch.
      throw new MultipartCompletionReconciliationStorageTransientError(
        "get_object",
        statusCode,
        error.s3Error,
      );
    }
    throw createTerminalS3StorageError(
      input,
      "get_object",
      `Object storage rejected multipart staging verification GET. statusCode=${String(statusCode)}`,
      error.s3Error,
    );
  }
  if (
    observation.metadata.eTag !== eTag
    || observation.sha256 === null
    || observation.sha256 !== input.sha256
    || observation.sizeBytes !== input.sizeBytes
  ) {
    throw createMultipartReconciliationTerminalError(
      "MULTIPART_STAGING_OBJECT_MISMATCH",
      "Multipart staging object bytes do not match the durable completion SHA-256 and size.",
    );
  }
  assertStagingShapeAndProof(input, observation.metadata);
  return eTag;
}

async function normalizeStagingObject(
  input: ReconcileMultipartMediaAssetUploadInput,
  initialMetadata: MediaAssetObjectMetadata,
  bucketName: string,
  dependencies: MediaAssetStorageDependencies,
): Promise<string | null> {
  if (dependencies.getMediaAssetsStorageConfigFn().profile === "rustfs") {
    return verifyRustfsStagingObject(
      input,
      initialMetadata,
      bucketName,
      dependencies,
    );
  }
  let metadata = initialMetadata;
  for (
    let attempt = 1;
    attempt <= mediaAssetStorageMaximumAttemptCount;
    attempt += 1
  ) {
    if (metadata.checksumType === "FULL_OBJECT") {
      assertStagingFullObject(input, metadata);
      return null;
    }
    assertStagingShapeAndProof(input, metadata);
    if (metadata.eTag === null) {
      throw createMultipartReconciliationTerminalError(
        "MULTIPART_STAGING_OBJECT_MISMATCH",
        "Multipart staging object is missing the ETag required for fenced normalization.",
      );
    }

    input.signal.throwIfAborted();
    await input.renewLease();
    input.signal.throwIfAborted();
    const command = new CopyObjectCommand({
      Bucket: bucketName,
      Key: input.stagingStorageKey,
      CopySource: createCopySource(
        bucketName,
        input.stagingStorageKey,
      ),
      CopySourceIfMatch: metadata.eTag,
      ContentType: input.mimeType,
      ChecksumAlgorithm: "SHA256",
      MetadataDirective: "REPLACE",
      Metadata: createUploadProofMetadata(input),
    });
    try {
      await dependencies.s3Client.send(
        command,
        { abortSignal: input.signal },
      );
    } catch (error) {
      input.signal.throwIfAborted();
      if (isRecognizedS3Error(error) === false) throw error;
      if (
        isCopyObjectIfNoneMatchFailure(error) === false
        && isTransientS3Error(error) === false
      ) {
        throw createTerminalS3StorageError(
          input,
          "copy_object",
          `Object storage rejected staging normalization. statusCode=${String(getS3ErrorStatusCode(error))}`,
          error,
        );
      }
      if (
        isTransientS3Error(error)
        && attempt < mediaAssetStorageMaximumAttemptCount
      ) {
        addStorageRetryBreadcrumb(input, "copy_object", attempt, error);
      }
    }

    const observed = await headObjectWithFullChecksum(
      input,
      input.stagingStorageKey,
      bucketName,
      dependencies,
    );
    if (observed === null) {
      throw createMultipartReconciliationTerminalError(
        "MULTIPART_STAGING_OBJECT_MISMATCH",
        "Multipart staging object disappeared during normalization.",
      );
    }
    metadata = observed;
  }

  throw new MultipartCompletionReconciliationStorageTransientError(
    "copy_object",
    null,
    new Error("Multipart staging normalization did not converge."),
  );
}

async function promoteStagingObject(
  input: ReconcileMultipartMediaAssetUploadInput,
  bucketName: string,
  dependencies: MediaAssetStorageDependencies,
  verifiedStagingETag: string | null,
): Promise<void> {
  let existing = await headObjectWithFullChecksum(
    input,
    input.blobStorageKey,
    bucketName,
    dependencies,
  );
  if (existing !== null) {
    assertBlobFullObject(input, existing);
    return;
  }

  for (
    let attempt = 1;
    attempt <= mediaAssetStorageMaximumAttemptCount;
    attempt += 1
  ) {
    input.signal.throwIfAborted();
    await input.renewLease();
    input.signal.throwIfAborted();
    const command = new CopyObjectCommand({
      Bucket: bucketName,
      Key: input.blobStorageKey,
      CopySource: createCopySource(
        bucketName,
        input.stagingStorageKey,
      ),
      ...(verifiedStagingETag === null
        ? {}
        : { CopySourceIfMatch: verifiedStagingETag }),
      ContentType: input.mimeType,
      ChecksumAlgorithm: "SHA256",
      IfNoneMatch: "*",
      MetadataDirective: "REPLACE",
      Metadata: {
        [uploadProofSha256Key]: input.sha256,
      },
    });
    try {
      await dependencies.s3Client.send(
        command,
        { abortSignal: input.signal },
      );
    } catch (error) {
      input.signal.throwIfAborted();
      if (isRecognizedS3Error(error) === false) throw error;
      if (
        isCopyObjectIfNoneMatchFailure(error) === false
        && isTransientS3Error(error) === false
      ) {
        throw createTerminalS3StorageError(
          input,
          "copy_object",
          `Object storage rejected blob promotion. statusCode=${String(getS3ErrorStatusCode(error))}`,
          error,
        );
      }
      if (
        isTransientS3Error(error)
        && attempt < mediaAssetStorageMaximumAttemptCount
      ) {
        addStorageRetryBreadcrumb(input, "copy_object", attempt, error);
      }
    }

    existing = await headObjectWithFullChecksum(
      input,
      input.blobStorageKey,
      bucketName,
      dependencies,
    );
    if (existing !== null) {
      assertBlobFullObject(input, existing);
      return;
    }
  }

  throw new MultipartCompletionReconciliationStorageTransientError(
    "copy_object",
    null,
    new Error("Multipart blob promotion did not converge."),
  );
}

export async function reconcileMultipartMediaAssetUploadWithDependencies(
  input: ReconcileMultipartMediaAssetUploadInput,
  dependencies: MediaAssetStorageDependencies,
): Promise<void> {
  input.signal.throwIfAborted();
  assertMultipartCompletionPartsIntent(input);

  const bucketName = readBucketName(dependencies);
  const existingBlob = await headObjectWithFullChecksum(
    input,
    input.blobStorageKey,
    bucketName,
    dependencies,
  );
  if (existingBlob !== null) {
    assertBlobFullObject(input, existingBlob);
    return;
  }

  let staging = await headStagingObject(
    input,
    bucketName,
    dependencies,
  );
  if (staging === null) {
    try {
      const completedParts = await verifyMultipartCompletionParts(
        input,
        bucketName,
        dependencies,
      );
      staging = await completeMultipartUpload(
        input,
        completedParts,
        bucketName,
        dependencies,
      );
    } catch (error) {
      input.signal.throwIfAborted();
      if (isNoSuchMultipartUploadError(error) === false) throw error;

      const completedBlob = await headObjectWithFullChecksum(
        input,
        input.blobStorageKey,
        bucketName,
        dependencies,
      );
      if (completedBlob !== null) {
        assertBlobFullObject(input, completedBlob);
        return;
      }

      staging = await headStagingObject(
        input,
        bucketName,
        dependencies,
      );
      if (staging === null) {
        throw createMultipartReconciliationTerminalError(
          "MULTIPART_UPLOAD_NOT_FOUND",
          "Multipart upload no longer exists and no completed object was found.",
        );
      }
    }
  }

  const verifiedStagingETag = await normalizeStagingObject(
    input,
    staging,
    bucketName,
    dependencies,
  );
  await promoteStagingObject(
    input,
    bucketName,
    dependencies,
    verifiedStagingETag,
  );
}
