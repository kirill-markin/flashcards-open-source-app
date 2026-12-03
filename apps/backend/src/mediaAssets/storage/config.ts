import { S3Client, type S3ClientConfig } from "@aws-sdk/client-s3";
import { standaloneScheduledJobScope } from "../../deployment/scheduledJobScope";
import { isStandaloneDeployment, readStandaloneSecretFile } from "../../deployment/standalone";
import { HttpError } from "../../shared/errors";
import { getS3ErrorStatusCode } from "./errors";

/**
 * `content_read` on the standalone store, which reports no FULL_OBJECT checksum (none on single-part
 * objects, COMPOSITE on multipart ones even after a self-copy): media proofs hash the bytes they read.
 */
export type MediaAssetsFullObjectChecksumSource = "store" | "content_read";

/**
 * `rustfs` exactly when NIBOMO_DEPLOYMENT=standalone: the S3-compatible store, verified against
 * RustFS 1.0.6. It selects the completed-parts manifest and content-read staging verification for
 * multipart uploads (multipart/completedPartsManifest.ts); there is no separate profile input.
 */
export type MediaAssetsStorageProfile = "aws" | "rustfs";

export type MediaAssetsStorageConfig = Readonly<{
  bucketName: string;
  profile: MediaAssetsStorageProfile;
  fullObjectChecksumSource: MediaAssetsFullObjectChecksumSource;
  /** The standalone store answers a conditional delete of a missing key with 412, not 404. */
  conditionalDeleteOfMissingKeyFails: boolean;
}>;

/** `private` sends requests over the internal address; `public_presign` only signs URLs that browsers and phones open. */
export type MediaAssetsS3ClientPurpose = "private" | "public_presign";

type MediaAssetsS3ClientOptions = Readonly<Pick<
  S3ClientConfig,
  "maxAttempts" | "requestChecksumCalculation" | "responseChecksumValidation"
>>;

type StandaloneMediaStorageEndpoints = Readonly<{
  privateEndpoint: string;
  publicEndpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}>;

export const uploadUrlExpiresSeconds = 15 * 60;
export const downloadUrlExpiresSeconds = 60 * 60;
export const multipartUploadExpiresSeconds = 24 * 60 * 60;
/**
 * Largest upload session accepted while proofs read content. One completion reads and hashes the whole
 * object twice (staging proof, then blob proof) around one store-side copy, inside the ~21 s completion
 * operation budget, and a retry repeats every read. RustFS 1.0.6 streamed about 110 MiB/s on a 10-core
 * laptop: 512 MiB took 12 s warm and 26 s cold, 256 MiB about 5.5 s, which leaves a slower host headroom.
 */
export const maximumContentReadMediaUploadBytes = 256 * 1024 * 1024;

/**
 * Every input the standalone store reads, by role. The secret is a file (readStandaloneSecretFile);
 * the profile has no input, it follows NIBOMO_DEPLOYMENT.
 */
const standaloneMediaStorageEnv = {
  bucketName: "MEDIA_ASSETS_S3_BUCKET_NAME",
  privateEndpoint: "MEDIA_ASSETS_S3_ENDPOINT",
  publicEndpoint: "MEDIA_ASSETS_S3_PUBLIC_ENDPOINT",
  region: "MEDIA_ASSETS_S3_REGION",
  accessKeyId: "MEDIA_ASSETS_S3_ACCESS_KEY_ID",
  secretAccessKeyFile: "MEDIA_ASSETS_S3_SECRET_ACCESS_KEY_FILE",
} as const;

export const STANDALONE_MEDIA_STORAGE_ENV_NAMES: ReadonlyArray<string> = Object.freeze(Object.values(standaloneMediaStorageEnv));

let mediaAssetsS3Client: S3Client | undefined;
let mediaBlobCleanupS3Client: S3Client | undefined;
let mediaAssetsPresignS3Client: S3Client | undefined;

function getRequiredMediaAssetsEnv(envName: string): string {
  const value = process.env[envName];
  if (value === undefined || value.trim() === "") {
    throw new Error(`${envName} is required for media asset storage.`);
  }

  return value.trim();
}

function getRequiredStandaloneEndpoint(envName: string): string {
  const value = getRequiredMediaAssetsEnv(envName);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${envName} must be an absolute http(s) origin for media asset storage, got "${value}".`);
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:")
    || url.username !== ""
    || url.password !== ""
    || url.pathname !== "/"
    || url.search !== ""
    || url.hash !== ""
  ) {
    throw new Error(`${envName} must be a bare http(s) origin without credentials, path, query, or fragment, got "${value}".`);
  }

  return url.origin;
}

function getStandaloneMediaStorageEndpoints(): StandaloneMediaStorageEndpoints {
  return {
    privateEndpoint: getRequiredStandaloneEndpoint(standaloneMediaStorageEnv.privateEndpoint),
    publicEndpoint: getRequiredStandaloneEndpoint(standaloneMediaStorageEnv.publicEndpoint),
    region: getRequiredMediaAssetsEnv(standaloneMediaStorageEnv.region),
    accessKeyId: getRequiredMediaAssetsEnv(standaloneMediaStorageEnv.accessKeyId),
    secretAccessKey: readStandaloneSecretFile(standaloneMediaStorageEnv.secretAccessKeyFile),
  };
}

/**
 * Startup check of every standalone store input the clients below would read on first use: endpoint
 * shapes, bucket, and a readable secret file. Errors name settings and paths, never the secret.
 */
export function assertStandaloneMediaStorageConfigured(): void {
  if (isStandaloneDeployment() === false) {
    throw new Error("The standalone media storage check requires NIBOMO_DEPLOYMENT=standalone.");
  }
  getMediaAssetsStorageConfig();
  getStandaloneMediaStorageEndpoints();
}

/**
 * Outside standalone this is the SDK default chain, exactly as AWS runs it. On standalone every input
 * is required and explicit, so the client never reaches AWS or ambient AWS credentials.
 */
export function createMediaAssetsS3Client(
  purpose: MediaAssetsS3ClientPurpose,
  options: MediaAssetsS3ClientOptions,
): S3Client {
  if (isStandaloneDeployment() === false) {
    return new S3Client({ ...options });
  }

  const endpoints = getStandaloneMediaStorageEndpoints();
  const client = new S3Client({
    ...options,
    endpoint: purpose === "private" ? endpoints.privateEndpoint : endpoints.publicEndpoint,
    region: endpoints.region,
    forcePathStyle: true,
    credentials: {
      accessKeyId: endpoints.accessKeyId,
      secretAccessKey: endpoints.secretAccessKey,
    },
  });
  if (purpose === "private") {
    // An SDK retry can start after the deadline timer became due but before Node ran it.
    client.middlewareStack.add(
      (next) => async (args) => {
        const scope = standaloneScheduledJobScope.getStore();
        if (scope === undefined) return next(args);
        scope.throwIfCanceled();
        const request = args.request;
        const mutation = typeof request === "object" && request !== null && "method" in request
          && request.method !== "GET" && request.method !== "HEAD";
        if (!mutation) return next(args);
        try {
          return await next(args);
        } catch (error) {
          const status = getS3ErrorStatusCode(error);
          if (status === null || status === 408 || status >= 500) scope.recordUncertainStorageMutation();
          throw error;
        }
      },
      { name: "standaloneScheduledJobDeadline", step: "finalizeRequest", priority: "low" },
    );
  }
  return client;
}

export function getMediaAssetsS3Client(): S3Client {
  if (mediaAssetsS3Client !== undefined) {
    return mediaAssetsS3Client;
  }

  mediaAssetsS3Client = createMediaAssetsS3Client("private", {});
  return mediaAssetsS3Client;
}

export function getMediaBlobCleanupS3Client(): S3Client {
  if (mediaBlobCleanupS3Client !== undefined) {
    return mediaBlobCleanupS3Client;
  }

  mediaBlobCleanupS3Client = createMediaAssetsS3Client("private", { maxAttempts: 1 });
  return mediaBlobCleanupS3Client;
}

/** On AWS the private client signs too: one endpoint serves both. */
export function getMediaAssetsPresignS3Client(): S3Client {
  if (isStandaloneDeployment() === false) {
    return getMediaAssetsS3Client();
  }
  if (mediaAssetsPresignS3Client !== undefined) {
    return mediaAssetsPresignS3Client;
  }

  mediaAssetsPresignS3Client = createMediaAssetsS3Client("public_presign", {});
  return mediaAssetsPresignS3Client;
}

export function getMediaAssetsFullObjectChecksumSource(): MediaAssetsFullObjectChecksumSource {
  return isStandaloneDeployment() ? "content_read" : "store";
}

export function getMediaAssetsStorageConfig(): MediaAssetsStorageConfig {
  return {
    bucketName: getRequiredMediaAssetsEnv(standaloneMediaStorageEnv.bucketName),
    profile: getMediaAssetsStorageProfile(),
    fullObjectChecksumSource: getMediaAssetsFullObjectChecksumSource(),
    conditionalDeleteOfMissingKeyFails: isStandaloneDeployment(),
  };
}

export function getMediaAssetsStorageProfile(): MediaAssetsStorageProfile {
  return isStandaloneDeployment() ? "rustfs" : "aws";
}

/**
 * RustFS 1.0.6 omits per-part checksums from ListParts and keeps a composite checksum after the
 * normalizing self-copy. Multipart completion there is only sound with the content-addressed
 * completed-parts manifest and whole-object read verification, so a `rustfs` completion without the
 * manifest store is refused before any storage call.
 */
export function assertMultipartCompletionSupportedByStorageProfile(
  config: MediaAssetsStorageConfig,
  hasCompletedPartsManifestStore: boolean,
  workspaceId: string,
  mediaAssetId: string,
): void {
  if (config.profile === "rustfs" && hasCompletedPartsManifestStore === false) {
    throw new HttpError(
      501,
      [
        "Multipart media upload completion requires the completed-parts manifest store for the configured media storage profile",
        `profile=${config.profile}`,
        `workspaceId=${workspaceId}`,
        `mediaAssetId=${mediaAssetId}`,
      ].join(" "),
      "MEDIA_ASSET_MULTIPART_UNSUPPORTED_BY_STORAGE",
    );
  }
}

export function createExpiresAt(expiresSeconds: number): string {
  return new Date(Date.now() + expiresSeconds * 1_000).toISOString();
}
