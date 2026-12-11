import { addAbortSignal, Readable } from "node:stream";
import {
  CopyObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { headMediaObjectWithFullObjectChecksum } from "../mediaAssets/storage/checksumHead";
import {
  createMediaAssetsS3Client,
  getMediaAssetsS3Client,
  getMediaAssetsStorageConfig,
} from "../mediaAssets/storage/config";

/** The chat sandbox uses a URL within the one call it is signed for. */
const sandboxObjectUrlExpiresSeconds = 5 * 60;

let presignS3Client: S3Client | null = null;

export class ChatFileStorageError extends Error {
  public constructor(
    operation: "put" | "get" | "head" | "copy" | "presign_get" | "presign_put",
    s3Key: string,
    cause: unknown,
  ) {
    const causeName = cause instanceof Error ? cause.name : "UnknownError";
    const causeMessage = cause instanceof Error ? cause.message : String(cause);
    super(`Chat file object ${operation} failed. s3Key=${s3Key} errorName=${causeName} errorMessage=${causeMessage}`);
    this.name = "ChatFileStorageError";
  }
}

/** The IAM grant in `infra/aws/lib/gateways/api-gateway.ts` covers exactly this prefix. */
export function buildChatFileS3Key(sessionId: string, fileId: string): string {
  return `chat-files/sessions/${sessionId}/${fileId}`;
}

/**
 * The bucket expires it a day later (`infra/aws/lib/media-assets.ts`); a turn that names it stores a copy
 * under a session key.
 */
export function buildChatFileUploadS3Key(userId: string, uploadId: string): string {
  return `chat-files/uploads/${userId}/${uploadId}`;
}

/** The client's default retry policy retries transient S3 failures before this throws. */
export async function putChatFileObject(
  s3Key: string,
  bytes: Buffer,
  mediaType: string,
  abortSignal?: AbortSignal,
): Promise<void> {
  try {
    await getMediaAssetsS3Client().send(new PutObjectCommand({
      Bucket: getMediaAssetsStorageConfig().bucketName,
      Key: s3Key,
      Body: bytes,
      ContentType: mediaType,
    }), { abortSignal });
  } catch (error) {
    throw new ChatFileStorageError("put", s3Key, error);
  }
}

export async function getChatFileObjectBytes(s3Key: string): Promise<Buffer> {
  try {
    const response = await getMediaAssetsS3Client().send(new GetObjectCommand({
      Bucket: getMediaAssetsStorageConfig().bucketName,
      Key: s3Key,
    }));
    if (response.Body === undefined) {
      throw new Error("S3 returned no body");
    }

    return Buffer.from(await response.Body.transformToByteArray());
  } catch (error) {
    throw new ChatFileStorageError("get", s3Key, error);
  }
}

export async function readChatFileObjectInto(
  s3Key: string,
  bytes: Buffer,
  signal: AbortSignal | null,
): Promise<string> {
  try {
    const response = await getMediaAssetsS3Client().send(new GetObjectCommand({
      Bucket: getMediaAssetsStorageConfig().bucketName,
      Key: s3Key,
    }), signal === null ? undefined : { abortSignal: signal });
    const body = response.Body;
    if (!(body instanceof Readable)) {
      throw new Error("S3 returned no readable body");
    }
    const eTag = response.ETag;
    if (eTag === undefined) {
      body.destroy();
      throw new Error("S3 did not identify the downloaded version");
    }
    if (response.ContentLength !== bytes.length) {
      body.destroy();
      throw new Error(`S3 object length changed: expected ${bytes.length}, received ${response.ContentLength}`);
    }

    if (signal !== null) addAbortSignal(signal, body);
    let offset = 0;
    for await (const chunk of body) {
      if (!(chunk instanceof Uint8Array) || chunk.length > bytes.length - offset) {
        throw new Error("S3 object body exceeds its declared length or contains a non-binary chunk");
      }
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    if (offset !== bytes.length) {
      throw new Error(`S3 object body is incomplete: expected ${bytes.length}, received ${offset}`);
    }
    signal?.throwIfAborted();
    return eTag;
  } catch (error) {
    signal?.throwIfAborted();
    throw new ChatFileStorageError("get", s3Key, error);
  }
}

/** A still-valid PUT URL can overwrite the staged key after validation. */
export async function copyValidatedChatFileObject(
  sourceKey: string,
  destinationKey: string,
  mediaType: string,
  eTag: string,
  sha256: string,
  sizeBytes: number,
): Promise<void> {
  try {
    const config = getMediaAssetsStorageConfig();
    const s3Client = getMediaAssetsS3Client();
    const result = await s3Client.send(new CopyObjectCommand({
      Bucket: config.bucketName,
      Key: destinationKey,
      CopySource: [config.bucketName, ...sourceKey.split("/")].map(encodeURIComponent).join("/"),
      CopySourceIfMatch: eTag,
      ContentType: mediaType,
      MetadataDirective: "REPLACE",
      ChecksumAlgorithm: "SHA256",
    }));
    let checksum = result.CopyObjectResult?.ChecksumSHA256;
    if (checksum === undefined && config.fullObjectChecksumSource === "content_read") {
      const copiedObject = await headMediaObjectWithFullObjectChecksum(
        { s3Client, getMediaAssetsStorageConfigFn: () => config },
        config.bucketName,
        destinationKey,
        { expectedSizeBytes: sizeBytes },
        null,
      );
      checksum = copiedObject.ChecksumSHA256;
    }
    if (checksum !== Buffer.from(sha256, "hex").toString("base64")) {
      throw new Error("The copied S3 object does not match the validated SHA-256 checksum");
    }
  } catch (error) {
    throw new ChatFileStorageError("copy", destinationKey, error);
  }
}

/**
 * Null when there is no object. The chat roles have no `s3:ListBucket`, so S3 answers a HEAD of a missing
 * key with 403 rather than 404.
 */
export async function headChatFileObjectSize(s3Key: string): Promise<number | null> {
  try {
    const response = await getMediaAssetsS3Client().send(new HeadObjectCommand({
      Bucket: getMediaAssetsStorageConfig().bucketName,
      Key: s3Key,
    }));
    if (response.ContentLength === undefined) {
      throw new Error("S3 returned no content length");
    }

    return response.ContentLength;
  } catch (error) {
    if (
      error instanceof S3ServiceException
      && (error.$metadata.httpStatusCode === 403 || error.$metadata.httpStatusCode === 404)
    ) {
      return null;
    }

    throw new ChatFileStorageError("head", s3Key, error);
  }
}

/**
 * By default the SDK signs a PUT URL with the CRC32 of an empty body, which S3 then enforces on the
 * upload, so checksums are added only where an operation requires one.
 */
function getPresignS3Client(): S3Client {
  presignS3Client ??= createMediaAssetsS3Client("public_presign", {
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  return presignS3Client;
}

export async function createChatFileDownloadUrl(s3Key: string): Promise<string> {
  try {
    return await getSignedUrl(getPresignS3Client(), new GetObjectCommand({
      Bucket: getMediaAssetsStorageConfig().bucketName,
      Key: s3Key,
    }), { expiresIn: sandboxObjectUrlExpiresSeconds });
  } catch (error) {
    throw new ChatFileStorageError("presign_get", s3Key, error);
  }
}

export async function createChatFileUploadUrl(s3Key: string): Promise<string> {
  try {
    return await getSignedUrl(getPresignS3Client(), new PutObjectCommand({
      Bucket: getMediaAssetsStorageConfig().bucketName,
      Key: s3Key,
    }), { expiresIn: sandboxObjectUrlExpiresSeconds });
  } catch (error) {
    throw new ChatFileStorageError("presign_put", s3Key, error);
  }
}

/** The signature binds the length and the type, so S3 refuses a PUT of any other size or type. */
export async function createChatFileUploadPutUrl(
  s3Key: string,
  mediaType: string,
  sizeBytes: number,
  signedAt: Date,
  expiresSeconds: number,
): Promise<string> {
  try {
    return await getSignedUrl(getPresignS3Client(), new PutObjectCommand({
      Bucket: getMediaAssetsStorageConfig().bucketName,
      Key: s3Key,
      ContentType: mediaType,
      ContentLength: sizeBytes,
    }), {
      expiresIn: expiresSeconds,
      signingDate: signedAt,
      signableHeaders: new Set(["content-length", "content-type"]),
    });
  } catch (error) {
    throw new ChatFileStorageError("presign_put", s3Key, error);
  }
}
