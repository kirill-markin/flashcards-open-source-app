import {
  GetObjectCommand,
  HeadObjectCommand,
  type HeadObjectCommandOutput,
} from "@aws-sdk/client-s3";
import { createHash } from "node:crypto";
import { addAbortSignal, Readable } from "node:stream";
import type { MediaAssetStorageDependencies } from "./contracts";

export type MediaObjectChecksumReadSize = Readonly<
  { expectedSizeBytes: number } | { maxSizeBytes: number }
>;

/**
 * Read the bytes and metadata in the same GET when the store cannot prove a full-object checksum.
 * A length mismatch leaves the checksum absent so callers keep their existing object mismatch handling.
 */
export async function headMediaObjectWithFullObjectChecksum(
  dependencies: MediaAssetStorageDependencies,
  bucketName: string,
  storageKey: string,
  readSize: MediaObjectChecksumReadSize,
  signal: AbortSignal | null,
): Promise<HeadObjectCommandOutput> {
  const sendOptions = signal === null ? undefined : { abortSignal: signal };
  if (dependencies.getMediaAssetsStorageConfigFn().fullObjectChecksumSource === "store") {
    return dependencies.s3Client.send(new HeadObjectCommand({
      Bucket: bucketName,
      Key: storageKey,
      ChecksumMode: "ENABLED",
    }), sendOptions);
  }

  const sizeLimit = "expectedSizeBytes" in readSize ? readSize.expectedSizeBytes : readSize.maxSizeBytes;
  if (!Number.isSafeInteger(sizeLimit) || sizeLimit < 0) {
    throw new RangeError(`Invalid checksum read size limit for media object storageKey=${storageKey}: ${sizeLimit}.`);
  }

  const response = await dependencies.s3Client.send(new GetObjectCommand({
    Bucket: bucketName,
    Key: storageKey,
  }), sendOptions);
  const body = response.Body;
  if (!(body instanceof Readable)) {
    throw new Error(`S3 get_object did not return a readable body while hashing media object storageKey=${storageKey}.`);
  }

  try {
    signal?.throwIfAborted();
    const metadata: HeadObjectCommandOutput = {
      $metadata: response.$metadata,
      ContentType: response.ContentType,
      ETag: response.ETag,
      Metadata: response.Metadata,
    };
    const declaredSizeBytes = response.ContentLength;
    if (declaredSizeBytes === undefined || !Number.isSafeInteger(declaredSizeBytes) || declaredSizeBytes < 0) {
      return metadata;
    }
    if (declaredSizeBytes > sizeLimit || ("expectedSizeBytes" in readSize && declaredSizeBytes !== sizeLimit)) {
      return { ...metadata, ContentLength: declaredSizeBytes };
    }

    if (signal !== null) addAbortSignal(signal, body);
    const hash = createHash("sha256");
    let sizeBytes = 0;
    for await (const chunk of body) {
      signal?.throwIfAborted();
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      if (!(bytes instanceof Uint8Array)) {
        throw new Error(`S3 get_object returned a non-binary chunk while hashing media object storageKey=${storageKey}.`);
      }
      sizeBytes += bytes.byteLength;
      if (sizeBytes > declaredSizeBytes) {
        return { ...metadata, ContentLength: sizeBytes };
      }
      hash.update(bytes);
    }
    signal?.throwIfAborted();
    if (sizeBytes !== declaredSizeBytes) {
      return { ...metadata, ContentLength: sizeBytes };
    }

    return {
      ...metadata,
      ContentLength: sizeBytes,
      ChecksumSHA256: hash.digest("base64"),
      ChecksumType: "FULL_OBJECT",
    };
  } finally {
    body.destroy();
  }
}
