import {
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { XMLParser } from "fast-xml-parser";
import { setTimeout as wait } from "node:timers/promises";
import { addBackendRuntimeBreadcrumb } from "../../observability/runtime";
import { buildMediaBlobStorageKey } from "../storageKeys";
import type {
  DeletePermanentMediaBlobInput,
  MediaAssetStorageDependencies,
} from "./contracts";
import { getS3ErrorStatusCode } from "./errors";

const maximumAttemptCount = 3;
const retryBaseDelayMs = 50;
const cleanupListXmlParser = new XMLParser({
  ignoreAttributes: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
  parseTagValue: false,
  processEntities: false,
  trimValues: false,
});
const emptyCleanupListFields: ReadonlySet<string> = new Set([
  "Name",
  "Prefix",
  "MaxKeys",
  "KeyCount",
  "IsTruncated",
]);

export type PermanentMediaBlobDeleteOutcome = "deleted" | "not_found";
type CleanupStorageReadOperation = "head_object" | "list_objects";
type CleanupStorageOperation = CleanupStorageReadOperation | "delete_object";

type S3ErrorFields = Readonly<{
  $retryable?: unknown;
  code?: unknown;
  name?: unknown;
}>;

export class MediaBlobCleanupStorageTransientError extends Error {
  readonly code = "MEDIA_BLOB_CLEANUP_STORAGE_TRANSIENT";

  constructor(
    readonly operation: CleanupStorageOperation,
    readonly statusCode: number | null,
    cause: unknown,
  ) {
    super(
      `Permanent media-blob cleanup exhausted transient S3 retries. operation=${operation}; statusCode=${String(statusCode)}`,
      { cause },
    );
    this.name = "MediaBlobCleanupStorageTransientError";
  }
}

export class MediaBlobCleanupStorageTerminalError extends Error {
  readonly code = "MEDIA_BLOB_CLEANUP_STORAGE_REJECTED";

  constructor(
    readonly operation: CleanupStorageOperation,
    readonly statusCode: number | null,
    readonly storageKey: string,
    cause: unknown,
  ) {
    super(
      `Permanent media-blob cleanup S3 request was rejected. operation=${operation}; storageKey=${storageKey}; statusCode=${String(statusCode)}`,
      { cause },
    );
    this.name = "MediaBlobCleanupStorageTerminalError";
  }
}

export class MediaBlobCleanupStorageConditionalConflictError extends Error {
  readonly code = "MEDIA_BLOB_CLEANUP_CONDITIONAL_CONFLICT";
  readonly operation = "delete_object";

  constructor(
    readonly statusCode: number,
    readonly storageKey: string,
    cause: unknown,
  ) {
    super(
      `Permanent media-blob cleanup conditional delete conflicted with the observed object. storageKey=${storageKey}; statusCode=${String(statusCode)}`,
      { cause },
    );
    this.name = "MediaBlobCleanupStorageConditionalConflictError";
  }
}

export class MediaBlobCleanupStorageAmbiguousDeleteError extends Error {
  readonly code = "MEDIA_BLOB_CLEANUP_DELETE_AMBIGUOUS";
  readonly operation = "delete_object";

  constructor(
    readonly statusCode: number | null,
    readonly storageKey: string,
    cause: unknown,
  ) {
    super(
      `Permanent media-blob cleanup conditional delete has an unknown commit outcome and requires reconciliation. storageKey=${storageKey}; statusCode=${String(statusCode)}`,
      { cause },
    );
    this.name = "MediaBlobCleanupStorageAmbiguousDeleteError";
  }
}

function readS3ErrorFields(error: unknown): S3ErrorFields | null {
  return typeof error === "object" && error !== null
    ? error as S3ErrorFields
    : null;
}

function getS3ErrorCode(error: unknown): string | null {
  const fields = readS3ErrorFields(error);
  if (typeof fields?.name === "string") return fields.name;
  return typeof fields?.code === "string" ? fields.code : null;
}

function isS3TransportError(error: unknown): boolean {
  const fields = readS3ErrorFields(error);
  return fields?.name === "TimeoutError"
    || (
      typeof fields?.code === "string"
      && [
        "ECONNRESET",
        "ECONNREFUSED",
        "EPIPE",
        "ETIMEDOUT",
        "EHOSTUNREACH",
        "ENETUNREACH",
        "ENOTFOUND",
        "EAI_AGAIN",
      ].includes(fields.code)
    );
}

function isRecognizedS3Error(error: unknown): boolean {
  return error instanceof S3ServiceException || isS3TransportError(error);
}

function isMissingObjectError(error: unknown): boolean {
  return error instanceof S3ServiceException
    && (
      getS3ErrorStatusCode(error) === 404
      || error.name === "NoSuchKey"
    );
}

function isRetryableS3Status(statusCode: number | null): boolean {
  return statusCode !== null
    && ([408, 409, 425, 429].includes(statusCode) || statusCode >= 500);
}

function isTransientS3Error(error: unknown, statusCode: number | null): boolean {
  const fields = readS3ErrorFields(error);
  return fields?.$retryable !== undefined
    || isS3TransportError(error)
    || isRetryableS3Status(statusCode);
}

function isConditionalDeleteConflict(error: unknown): boolean {
  const statusCode = getS3ErrorStatusCode(error);
  const errorCode = getS3ErrorCode(error);
  return statusCode === 409
    || statusCode === 412
    || errorCode === "ConditionalRequestConflict"
    || errorCode === "PreconditionFailed";
}

function isDefinitiveDeleteRejection(error: unknown): boolean {
  const statusCode = getS3ErrorStatusCode(error);
  return error instanceof S3ServiceException
    && statusCode !== null
    && statusCode >= 400
    && statusCode < 500
    && ![408, 409, 412, 425, 429].includes(statusCode);
}

function assertExactETag(
  etag: string | undefined,
  storageKey: string,
): string {
  if (etag === undefined || !/^"[^"\r\n]+"$/u.test(etag)) {
    throw new MediaBlobCleanupStorageTerminalError(
      "head_object",
      null,
      storageKey,
      new TypeError(
        "S3 HEAD did not return a valid exact ETag for conditional cleanup deletion.",
      ),
    );
  }
  return etag;
}

function assertCleanupInput(input: DeletePermanentMediaBlobInput): void {
  if (
    !/^[0-9a-f]{64}$/iu.test(input.sha256)
    || input.storageKey !== buildMediaBlobStorageKey(input.sha256)
  ) {
    throw new TypeError(
      "Permanent media-blob cleanup requires the exact content-addressed storage key.",
    );
  }
  if (
    !Number.isSafeInteger(input.cleanupGeneration)
    || input.cleanupGeneration < 1
  ) {
    throw new RangeError("cleanupGeneration must be a positive safe integer.");
  }
}

function readBucketName(dependencies: MediaAssetStorageDependencies): string {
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

function addRetryBreadcrumb(
  input: DeletePermanentMediaBlobInput,
  operation: CleanupStorageOperation,
  attempt: number,
  error: unknown,
): void {
  addBackendRuntimeBreadcrumb({
    action: "media_blob_cleanup_retry",
    scope: input.observationScope,
    details: {
      phase: operation,
      attempt,
      maxAttempts: maximumAttemptCount,
      sha256: input.sha256,
      cleanupGeneration: input.cleanupGeneration,
      statusCode: getS3ErrorStatusCode(error),
      errorCode: getS3ErrorCode(error),
      errorClass: error instanceof Error ? error.name : "UnknownError",
    },
  });
}

async function waitBeforeRetry(
  input: DeletePermanentMediaBlobInput,
  attempt: number,
): Promise<void> {
  await wait(
    retryBaseDelayMs * (2 ** (attempt - 1)),
    undefined,
    { signal: input.signal },
  );
}

async function runCleanupStorageReadWithRetries<Result>(
  input: DeletePermanentMediaBlobInput,
  operation: CleanupStorageReadOperation,
  run: () => Promise<Result>,
): Promise<Result> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= maximumAttemptCount; attempt += 1) {
    input.signal.throwIfAborted();
    // Both reads use the database's pre-delete lease phase.
    await input.renewLease("head_object");
    input.signal.throwIfAborted();
    try {
      const result = await run();
      input.signal.throwIfAborted();
      return result;
    } catch (error) {
      input.signal.throwIfAborted();
      const statusCode = getS3ErrorStatusCode(error);
      // LIST can return a retryable HTTP response the SDK fails to deserialize.
      if (!isRecognizedS3Error(error) && !(operation === "list_objects" && isRetryableS3Status(statusCode))) {
        throw error;
      }
      if (isMissingObjectError(error) || !isTransientS3Error(error, statusCode)) {
        throw new MediaBlobCleanupStorageTerminalError(
          operation,
          statusCode,
          input.storageKey,
          error,
        );
      }
      lastError = error;
      if (attempt === maximumAttemptCount) break;
      addRetryBreadcrumb(input, operation, attempt, error);
      await waitBeforeRetry(input, attempt);
    }
  }
  throw new MediaBlobCleanupStorageTransientError(
    operation,
    getS3ErrorStatusCode(lastError),
    lastError,
  );
}

function assertCompleteListResponseXml(bytes: Uint8Array): void {
  const xml = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const document: Readonly<{
    ListBucketResult?: Readonly<{
      Name?: unknown;
      Prefix?: unknown;
      MaxKeys?: unknown;
      KeyCount?: unknown;
      IsTruncated?: unknown;
    }>;
  }> = cleanupListXmlParser.parse(xml, true);
  const list = document.ListBucketResult;
  if (
    Object.keys(document).length !== 1
    || typeof list?.Name !== "string"
    || typeof list.Prefix !== "string"
    || list.MaxKeys !== "1"
    || (list.KeyCount !== "0" && list.KeyCount !== "1")
    || (list.IsTruncated !== "true" && list.IsTruncated !== "false")
    || (list.KeyCount === "0" && (
      list.IsTruncated !== "false"
      || Object.keys(list).some((key) => key !== "@_xmlns" && !emptyCleanupListFields.has(key))
    ))
    // The SDK can let XML attributes overwrite elements of the same name.
    || Object.keys(list).some((key) => key.startsWith("@_") && !/^@_xmlns(?::|$)/u.test(key))
  ) {
    throw new TypeError("S3 ListObjectsV2 XML did not contain valid Name, Prefix, MaxKeys, KeyCount, and IsTruncated elements.");
  }
}

async function isExactObjectAbsent(
  input: DeletePermanentMediaBlobInput,
  bucketName: string,
  dependencies: MediaAssetStorageDependencies,
): Promise<boolean> {
  const command = new ListObjectsV2Command({ Bucket: bucketName, Prefix: input.storageKey, MaxKeys: 1 });
  const validateListResponse: Parameters<typeof command.middlewareStack.add>[0] = (next) => async (args) => {
    const result = await next(args);
    const { response } = result;
    if (
      typeof response !== "object"
      || response === null
      || !("statusCode" in response)
      || response.statusCode !== 200
      || !("body" in response)
    ) {
      return result;
    }

    const body = response.body ?? new Uint8Array();
    const bytes = body instanceof Uint8Array
      ? body
      : await dependencies.s3Client.config.streamCollector(body);
    try {
      assertCompleteListResponseXml(bytes);
    } catch (error) {
      throw new MediaBlobCleanupStorageTerminalError("list_objects", response.statusCode, input.storageKey, error);
    }
    response.body = bytes;
    return result;
  };
  command.middlewareStack.addRelativeTo(validateListResponse, {
    name: "validateCleanupListResponseXml",
    // Let the SDK classify embedded errors before inspecting successful XML.
    relation: "before",
    toMiddleware: "throw200ExceptionsMiddleware",
  });
  const listed = await runCleanupStorageReadWithRetries(input, "list_objects", () =>
    dependencies.s3Client.send(command, { abortSignal: input.signal }),
  );
  const { Contents: contents = [], IsTruncated: truncated, NextContinuationToken: nextToken } = listed;
  const statusCode = getS3ErrorStatusCode(listed);
  if (
    statusCode === 200
    && listed.Name === bucketName
    && listed.Prefix === input.storageKey
    && listed.MaxKeys === 1
    && listed.Delimiter === undefined
    && listed.ContinuationToken === undefined
    && listed.StartAfter === undefined
    && (listed.CommonPrefixes?.length ?? 0) === 0
    && (
      (truncated === false && nextToken === undefined)
      || (truncated === true && typeof nextToken === "string" && nextToken.length > 0)
    )
  ) {
    if (listed.KeyCount === 0 && contents.length === 0 && truncated === false) return true;
    if (listed.KeyCount === 1 && contents.length === 1 && contents[0]?.Key?.startsWith(input.storageKey)) {
      return false;
    }
  }
  throw new MediaBlobCleanupStorageTerminalError(
    "list_objects",
    statusCode,
    input.storageKey,
    new TypeError("S3 ListObjectsV2 did not confirm whether the exact cleanup key exists."),
  );
}

async function loadObjectETag(
  input: DeletePermanentMediaBlobInput,
  bucketName: string,
  dependencies: MediaAssetStorageDependencies,
): Promise<string | null> {
  try {
    const response = await runCleanupStorageReadWithRetries(input, "head_object", () =>
      dependencies.s3Client.send(
        new HeadObjectCommand({ Bucket: bucketName, Key: input.storageKey }),
        { abortSignal: input.signal },
      ),
    );
    return assertExactETag(response.ETag, input.storageKey);
  } catch (error) {
    if (error instanceof MediaBlobCleanupStorageTerminalError) {
      if (isMissingObjectError(error.cause)) return null;
      // Prefix-scoped ListBucket access can leave HEAD returning 403 for a missing object.
      if (
        error.statusCode === 403
        && dependencies.getMediaAssetsStorageConfigFn().profile === "aws"
        && await isExactObjectAbsent(input, bucketName, dependencies)
      ) {
        return null;
      }
    }
    throw error;
  }
}

async function deleteExistingObject(
  input: DeletePermanentMediaBlobInput,
  bucketName: string,
  etag: string,
  dependencies: MediaAssetStorageDependencies,
): Promise<PermanentMediaBlobDeleteOutcome> {
  input.signal.throwIfAborted();
  await input.renewLease("delete_object");
  input.signal.throwIfAborted();
  try {
    await dependencies.s3Client.send(
      new DeleteObjectCommand({
        Bucket: bucketName,
        Key: input.storageKey,
        IfMatch: etag,
      }),
      { abortSignal: input.signal },
    );
    return "deleted";
  } catch (error) {
    if (isMissingObjectError(error)) return "not_found";
    // A fresh HEAD tells the standalone store's 412 for a missing key from a changed object.
    if (
      getS3ErrorStatusCode(error) === 412
      && dependencies.getMediaAssetsStorageConfigFn().conditionalDeleteOfMissingKeyFails
      && await loadObjectETag(input, bucketName, dependencies) === null
    ) {
      return "not_found";
    }
    if (isConditionalDeleteConflict(error)) {
      throw new MediaBlobCleanupStorageConditionalConflictError(
        getS3ErrorStatusCode(error) ?? 412,
        input.storageKey,
        error,
      );
    }
    if (isDefinitiveDeleteRejection(error)) {
      throw new MediaBlobCleanupStorageTerminalError(
        "delete_object",
        getS3ErrorStatusCode(error),
        input.storageKey,
        error,
      );
    }
    throw new MediaBlobCleanupStorageAmbiguousDeleteError(
      getS3ErrorStatusCode(error),
      input.storageKey,
      error,
    );
  }
}

export async function deletePermanentMediaBlobWithDependencies(
  input: DeletePermanentMediaBlobInput,
  dependencies: MediaAssetStorageDependencies,
): Promise<PermanentMediaBlobDeleteOutcome> {
  assertCleanupInput(input);
  const bucketName = readBucketName(dependencies);
  const etag = await loadObjectETag(input, bucketName, dependencies);
  if (etag === null) {
    return "not_found";
  }
  return deleteExistingObject(input, bucketName, etag, dependencies);
}
