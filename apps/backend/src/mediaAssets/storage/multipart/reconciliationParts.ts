import {
  ListPartsCommand,
  type CompletedPart,
  type ListPartsCommandOutput,
} from "@aws-sdk/client-s3";
import type {
  MediaAssetStorageDependencies,
  ReconcileMultipartMediaAssetUploadInput,
} from "../contracts";
import {
  createMultipartReconciliationTerminalError,
  getS3ErrorStatusCode,
  isNoSuchMultipartUploadError,
  MultipartCompletionReconciliationStorageTransientError,
} from "../errors";
import { toBase64Sha256Digest, toHexSha256Digest } from "../proof";
import {
  CompletedPartsManifestInvalidError,
  createMultipartCompletedPartsFingerprint,
  isLowercaseSha256Digest,
  isValidMultipartPartCount,
  maximumMultipartPartCount,
  parseCompletedPartsManifest,
  type CompletedPartsManifestPart,
} from "./completedPartsManifest";
import {
  createTerminalS3StorageError,
  runS3Operation,
  S3OperationRejectedError,
  type MultipartReconciliationRequestContext,
} from "./reconciliationS3";

const listPartsPageSize = 1_000;

type MultipartCompletionPartsInput = MultipartReconciliationRequestContext & Pick<
  ReconcileMultipartMediaAssetUploadInput,
  | "attemptToken"
  | "leaseToken"
  | "stagingStorageKey"
  | "s3UploadId"
  | "partCount"
  | "completedPartsFingerprint"
>;

export function assertMultipartCompletionPartsIntent(
  input: Pick<
    MultipartCompletionPartsInput,
    "partCount" | "completedPartsFingerprint" | "workspaceId" | "mediaAssetId"
  >,
): void {
  if (
    isValidMultipartPartCount(input.partCount) === false
    || isLowercaseSha256Digest(input.completedPartsFingerprint) === false
  ) {
    throw createMultipartReconciliationTerminalError(
      "MULTIPART_PARTS_INVALID",
      `Durable multipart completion payload is invalid for workspaceId=${input.workspaceId} mediaAssetId=${input.mediaAssetId}.`,
    );
  }
}

function readListedPart(
  part: Readonly<{
    PartNumber?: number;
    ETag?: string;
    ChecksumSHA256?: string;
  }>,
  manifestParts: ReadonlyArray<CompletedPartsManifestPart> | null,
): CompletedPartsManifestPart {
  const partNumber = part.PartNumber;
  const eTag = part.ETag;
  const listedSha256 = toHexSha256Digest(part.ChecksumSHA256);
  const manifestPart = manifestParts === null || typeof partNumber !== "number"
    ? undefined
    : manifestParts[partNumber - 1];
  // RustFS lists no part checksum; the SHA-256 then comes from the manifest that
  // hashes to the fingerprint, and the listed ETag must equal the manifest's ETag.
  if (
    manifestParts !== null
    && (
      manifestPart === undefined
      || manifestPart.partNumber !== partNumber
      || manifestPart.eTag !== eTag
      || (listedSha256 !== null && listedSha256 !== manifestPart.sha256)
    )
  ) {
    throw createMultipartReconciliationTerminalError(
      "MULTIPART_PARTS_FINGERPRINT_MISMATCH",
      "S3 multipart parts do not match the immutable completion manifest.",
    );
  }
  const sha256 = manifestPart === undefined ? listedSha256 : manifestPart.sha256;
  if (
    typeof partNumber !== "number"
    || Number.isSafeInteger(partNumber) === false
    || partNumber < 1
    || partNumber > maximumMultipartPartCount
    || typeof eTag !== "string"
    || eTag.trim() === ""
    || eTag.length > 256
    || sha256 === null
    || isLowercaseSha256Digest(sha256) === false
  ) {
    throw createMultipartReconciliationTerminalError(
      "MULTIPART_PARTS_INVALID",
      "S3 returned an invalid multipart part number, ETag, or SHA-256 checksum.",
    );
  }
  return { partNumber, eTag, sha256 };
}

async function loadCompletedPartsManifestParts(
  input: MultipartCompletionPartsInput,
  dependencies: MediaAssetStorageDependencies,
): Promise<ReadonlyArray<CompletedPartsManifestPart>> {
  const store = dependencies.completedPartsManifestStore;
  if (store === undefined) {
    throw createMultipartReconciliationTerminalError(
      "S3_REQUEST_REJECTED",
      "Multipart reconciliation under this storage profile requires the completed-parts manifest store.",
    );
  }
  input.signal.throwIfAborted();
  await input.renewLease();
  input.signal.throwIfAborted();
  const manifest = await store.read(input.attemptToken, input.leaseToken);
  input.signal.throwIfAborted();
  if (manifest === null) {
    throw createMultipartReconciliationTerminalError(
      "MULTIPART_PARTS_INVALID",
      "No completed-parts manifest is available for this multipart reconciliation attempt.",
    );
  }
  try {
    return parseCompletedPartsManifest(
      manifest,
      input.completedPartsFingerprint,
      input.partCount,
    );
  } catch (error) {
    if (error instanceof CompletedPartsManifestInvalidError) {
      throw createMultipartReconciliationTerminalError(
        "MULTIPART_PARTS_INVALID",
        "Stored completed-parts manifest does not match the durable completion fingerprint.",
      );
    }
    throw error;
  }
}

export async function verifyMultipartCompletionParts(
  input: MultipartCompletionPartsInput,
  bucketName: string,
  dependencies: MediaAssetStorageDependencies,
): Promise<Array<CompletedPart>> {
  const manifestParts =
    dependencies.getMediaAssetsStorageConfigFn().profile === "rustfs"
      ? await loadCompletedPartsManifestParts(input, dependencies)
      : null;
  const parts: Array<CompletedPartsManifestPart> = [];
  let partNumberMarker: string | undefined;
  while (true) {
    let response: ListPartsCommandOutput;
    const command = new ListPartsCommand({
      Bucket: bucketName,
      Key: input.stagingStorageKey,
      UploadId: input.s3UploadId,
      MaxParts: listPartsPageSize,
      PartNumberMarker: partNumberMarker,
    });
    try {
      response = await runS3Operation(
        input,
        "list_multipart_upload_parts",
        async () => dependencies.s3Client.send(
          command,
          { abortSignal: input.signal },
        ),
      );
    } catch (error) {
      input.signal.throwIfAborted();
      if (
        error instanceof MultipartCompletionReconciliationStorageTransientError
      ) {
        throw error;
      }
      if (!(error instanceof S3OperationRejectedError)) throw error;
      if (isNoSuchMultipartUploadError(error.s3Error)) throw error.s3Error;
      throw createTerminalS3StorageError(
        input,
        "list_multipart_upload_parts",
        `Object storage rejected ListParts. statusCode=${String(getS3ErrorStatusCode(error.s3Error))}`,
        error.s3Error,
      );
    }

    for (const rawPart of response.Parts ?? []) {
      parts.push(readListedPart(rawPart, manifestParts));
      if (parts.length > maximumMultipartPartCount) {
        throw createMultipartReconciliationTerminalError(
          "MULTIPART_PARTS_INVALID",
          "Multipart upload exceeded the supported 10,000-part limit.",
        );
      }
    }

    if (response.IsTruncated !== true) break;
    const nextMarker = response.NextPartNumberMarker;
    if (
      typeof nextMarker !== "string"
      || nextMarker.trim() === ""
      || nextMarker === partNumberMarker
    ) {
      throw createMultipartReconciliationTerminalError(
        "MULTIPART_PARTS_INVALID",
        "S3 returned an invalid ListParts pagination marker.",
      );
    }
    partNumberMarker = nextMarker;
  }

  const orderedParts = [...parts].sort(
    (left, right) => left.partNumber - right.partNumber,
  );
  if (
    orderedParts.length !== input.partCount
    || orderedParts.some((part, index) => part.partNumber !== index + 1)
  ) {
    throw createMultipartReconciliationTerminalError(
      "MULTIPART_PARTS_INVALID",
      "S3 multipart parts are incomplete, duplicated, or non-contiguous.",
    );
  }
  if (
    createMultipartCompletedPartsFingerprint(orderedParts)
    !== input.completedPartsFingerprint
  ) {
    throw createMultipartReconciliationTerminalError(
      "MULTIPART_PARTS_FINGERPRINT_MISMATCH",
      "S3 multipart parts do not match the immutable completion fingerprint.",
    );
  }
  return orderedParts.map((part) => ({
    PartNumber: part.partNumber,
    ETag: part.eTag,
    ChecksumSHA256: toBase64Sha256Digest(part.sha256),
  }));
}
