/**
 * Storage-boundary integration against a real, isolated RustFS 1.0.6 store
 * (`rustfs/rustfs@sha256:ee717072290bec9b11abfc0365f8310b00df1cd9b3639943edae47bdef05044a`).
 * Not part of `npm test`. It creates one uniquely named bucket and run it with:
 * RUSTFS_IT_ENDPOINT=<private origin> RUSTFS_IT_PUBLIC_ENDPOINT=<second origin to the same store>
 * RUSTFS_IT_ACCESS_KEY_ID=... RUSTFS_IT_SECRET_ACCESS_KEY=<at least 32 bytes>
 * node --test --import tsx src/mediaAssets/storage/rustfs.integration.ts
 * Set DATABASE_URL (backend_app) and TEST_DATABASE_ADMIN_URL for signed image sessions
 * and cleanup/re-upload tests against a disposable migrated Postgres database.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import sharp from "sharp";
import { createStandaloneDirectImageIngestionRequestTiming } from "../../server/mediaRequests/directImageIngestionRequestTiming";
import { HttpError } from "../../shared/errors";
import { withPostgresIntegrationFixture } from "../../testSupport/postgresIntegration";
import {
  createChatFileUploadPutUrl,
  getChatFileObjectBytes,
  headChatFileObjectSize,
  putChatFileObject,
} from "../../chatFiles/storage";
import { loadMediaAssetWithBlobForWorkspace, replayDirectMediaAssetForWorkspace } from "..";
import { beginDirectMediaBlobWriterAttemptWithOwner } from "../blobLifecycle";
import { runMediaBlobCleanupBatch } from "../blobLifecycle/cleanup/processor";
import {
  abortImageUploadSession,
  beginImageUploadSession,
  completeImageUploadSession,
  type ImageUploadSessionScope,
} from "../imageUploadSessions";
import { ingestImageMediaAsset } from "../ingestion";
import { createDirectImageIngestionRequestDeadline } from "../ingestion/deadline";
import { buildMediaBlobStorageKey, buildMediaUploadStagingStorageKey } from "../storageKeys";
import { imageJpegCardMediaBlobNormalizationVersion } from "../types";
import {
  createMediaAssetsS3Client,
  getMediaAssetsS3Client,
  getMediaAssetsStorageConfig,
  getMediaBlobCleanupS3Client,
} from "./config";
import {
  abortMultipartMediaAssetUpload,
  assertMediaAssetObjectMatches,
  createMultipartMediaAssetUpload,
  createPresignedMediaAssetDownload,
  createPresignedMediaAssetUpload,
  createPresignedMediaAssetUploadParts,
  deletePermanentMediaBlob,
  loadMediaAssetObjectBytes,
  MediaBlobCleanupStorageConditionalConflictError,
} from "./index";
import { loadMediaAssetObjectMetadataWithDependencies } from "./objects";
import { storeCatalogImageBlobBytesIfAbsent } from "./direct";
import { getS3ErrorStatusCode } from "./errors";
import {
  promoteMediaAssetUploadToBlobWithCapabilityVerifier,
  storeMediaAssetBlobBytesIfAbsentWithCapabilityVerifier,
} from "./promotion/promotion";
import {
  loadGeneratedMediaStagingObject,
  promoteGeneratedMediaObjectWithCapabilityVerifier,
  storeGeneratedMediaStagingObject,
} from "./promotion/generatedPromotion";
import { testObservationScope } from "./testHelpers";

function requiredTestEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} is required for the RustFS storage integration.`);
  }
  return value;
}

const privateEndpoint = requiredTestEnv("RUSTFS_IT_ENDPOINT");
const publicEndpoint = requiredTestEnv("RUSTFS_IT_PUBLIC_ENDPOINT");
const accessKeyId = requiredTestEnv("RUSTFS_IT_ACCESS_KEY_ID");
const secretAccessKey = requiredTestEnv("RUSTFS_IT_SECRET_ACCESS_KEY");
/** The merged config reads the secret only from a file (MEDIA_ASSETS_S3_SECRET_ACCESS_KEY_FILE, at least 32 bytes). */
const secretAccessKeyDirectory = mkdtempSync(join(tmpdir(), "nibomo-rustfs-it-"));
const secretAccessKeyFile = join(secretAccessKeyDirectory, "secret-access-key");
writeFileSync(secretAccessKeyFile, secretAccessKey, { mode: 0o600 });
test.after(() => rmSync(secretAccessKeyDirectory, { recursive: true, force: true }));
const bucketName = `nibomo-it-${randomUUID()}`;
const region = "us-east-1";
const standaloneEnv = {
  NIBOMO_DEPLOYMENT: "standalone",
  MEDIA_ASSETS_S3_BUCKET_NAME: bucketName,
  MEDIA_ASSETS_S3_ENDPOINT: privateEndpoint,
  MEDIA_ASSETS_S3_PUBLIC_ENDPOINT: publicEndpoint,
  MEDIA_ASSETS_S3_REGION: region,
  MEDIA_ASSETS_S3_ACCESS_KEY_ID: accessKeyId,
  MEDIA_ASSETS_S3_SECRET_ACCESS_KEY_FILE: secretAccessKeyFile,
} as const;
Object.assign(process.env, standaloneEnv);

const raw = new S3Client({
  endpoint: privateEndpoint,
  region,
  forcePathStyle: true,
  credentials: { accessKeyId, secretAccessKey },
});
const workspaceId = randomUUID();
const noop = (): void => undefined;

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function uniqueBytes(label: string): Buffer {
  return Buffer.from(`${label}:${randomUUID()}:${"x".repeat(1024)}`);
}

async function withEnv(overrides: Readonly<Record<string, string | undefined>>, run: () => void): Promise<void> {
  const saved = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

type Hook = (commandName: string) => Promise<void>;

/** Runs `hook` once, right before the next request of `commandName` on `client`. */
function interceptOnce(client: S3Client, commandName: string, hook: () => Promise<void>): void {
  let pending: Hook | null = async (name) => {
    if (name !== commandName) return;
    pending = null;
    await hook();
  };
  const middlewareName = `rustfs-it-${randomUUID()}`;
  client.middlewareStack.add(
    (next, context) => async (args) => {
      if (pending !== null) await pending(context.commandName ?? "");
      if (pending === null) client.middlewareStack.remove(middlewareName);
      return next(args);
    },
    { step: "initialize", name: middlewareName },
  );
}

async function presignedPut(sessionMediaAssetId: string, operationId: string, bytes: Buffer, mimeType: string): Promise<string> {
  const storageKey = buildMediaUploadStagingStorageKey(workspaceId, sessionMediaAssetId, operationId);
  const upload = await createPresignedMediaAssetUpload({
    workspaceId,
    mediaAssetId: sessionMediaAssetId,
    storageKey,
    mimeType,
    sha256: sha256Hex(bytes),
    lastOperationId: operationId,
    observationScope: testObservationScope,
  });
  assert.equal(new URL(upload.url).origin, new URL(publicEndpoint).origin);
  const response = await fetch(upload.url, { method: "PUT", headers: upload.headers, body: bytes });
  assert.equal(response.status, 200, await response.text());
  return storageKey;
}

async function withImageUploadDeadline<Result>(
  run: (deadline: ReturnType<typeof createDirectImageIngestionRequestDeadline>) => Promise<Result>,
): Promise<Result> {
  const deadline = createDirectImageIngestionRequestDeadline(createStandaloneDirectImageIngestionRequestTiming(Date.now()));
  try {
    return await run(deadline);
  } finally {
    deadline.dispose();
  }
}

test.before(async () => {
  await raw.send(new CreateBucketCommand({ Bucket: bucketName }));
});

// The deployment switch and secret file are resolved once per process, so the AWS profile is not
// reachable here; this covers the per-call standalone inputs.
test("config fails closed for missing or malformed standalone inputs", async () => {
  for (const missing of [
    "MEDIA_ASSETS_S3_ENDPOINT",
    "MEDIA_ASSETS_S3_PUBLIC_ENDPOINT",
    "MEDIA_ASSETS_S3_REGION",
    "MEDIA_ASSETS_S3_ACCESS_KEY_ID",
    "MEDIA_ASSETS_S3_SECRET_ACCESS_KEY_FILE",
  ]) {
    await withEnv({ [missing]: undefined }, () => {
      assert.throws(() => createMediaAssetsS3Client("private", {}), new RegExp(`${missing} is required`, "u"));
    });
  }
  await withEnv({ MEDIA_ASSETS_S3_PUBLIC_ENDPOINT: "https://user:pw@media.example.test/bucket" }, () => {
    assert.throws(() => createMediaAssetsS3Client("public_presign", {}), /bare http\(s\) origin/u);
  });
  assert.deepEqual(getMediaAssetsStorageConfig(), {
    bucketName,
    profile: "rustfs",
    fullObjectChecksumSource: "content_read",
    conditionalDeleteOfMissingKeyFails: true,
  });
});

test("presigned direct upload is verified by full read, and its proof still binds owner, length, type", async () => {
  const mediaAssetId = randomUUID();
  const operationId = `op-${randomUUID()}`;
  const bytes = uniqueBytes("direct");
  const storageKey = await presignedPut(mediaAssetId, operationId, bytes, "image/png");
  const input = {
    workspaceId, mediaAssetId, storageKey, mimeType: "image/png", sizeBytes: bytes.byteLength,
    sha256: sha256Hex(bytes), lastOperationId: operationId, observationScope: testObservationScope,
  };

  const rawHead = await raw.send(new HeadObjectCommand({ Bucket: bucketName, Key: storageKey, ChecksumMode: "ENABLED" }));
  assert.equal(rawHead.ChecksumType, undefined, "RustFS 1.0.6 omits ChecksumType (gap G1)");
  await assertMediaAssetObjectMatches(input);

  await assert.rejects(assertMediaAssetObjectMatches({ ...input, workspaceId: randomUUID() }),
    (error) => error instanceof HttpError && error.code === "MEDIA_ASSET_UPLOAD_PROOF_MISMATCH");
  await assert.rejects(assertMediaAssetObjectMatches({ ...input, lastOperationId: "other-op" }),
    (error) => error instanceof HttpError && error.code === "MEDIA_ASSET_UPLOAD_PROOF_MISMATCH");
  await assert.rejects(assertMediaAssetObjectMatches({ ...input, sizeBytes: bytes.byteLength + 1 }),
    (error) => error instanceof HttpError && error.code === "MEDIA_ASSET_UPLOAD_MISMATCH");
  await assert.rejects(assertMediaAssetObjectMatches({ ...input, mimeType: "image/jpeg" }),
    (error) => error instanceof HttpError && error.code === "MEDIA_ASSET_UPLOAD_MISMATCH");
  await assert.rejects(assertMediaAssetObjectMatches({ ...input, sha256: sha256Hex(uniqueBytes("other")) }),
    (error) => error instanceof HttpError && error.code === "MEDIA_ASSET_UPLOAD_MISMATCH");

  const replay = await createPresignedMediaAssetUpload({ ...input });
  const replayResponse = await fetch(replay.url, { method: "PUT", headers: replay.headers, body: uniqueBytes("replay") });
  assert.notEqual(replayResponse.status, 200, "an overwrite through a fresh signed URL must not succeed");

  const download = await createPresignedMediaAssetDownload(input);
  assert.equal(new URL(download.url).origin, new URL(publicEndpoint).origin);
  const ranged = await fetch(download.url, { headers: { range: "bytes=0-9" } });
  assert.equal(ranged.status, 206);
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), bytes.subarray(0, 10));

  const loaded = await loadMediaAssetObjectBytes({ ...input, maxByteSize: 1_000_000 });
  assert.equal(loaded.sha256, input.sha256);
});

test("signed image sessions verify staging and commit exactly one replayable asset", {
  skip: process.env.DATABASE_URL === undefined && process.env.TEST_DATABASE_ADMIN_URL === undefined,
  timeout: 30_000,
}, async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const scope = {
      userId: fixture.userId,
      workspaceId: fixture.workspaceId,
      connectionId: randomUUID(),
    };
    const png = await sharp({ create: { width: 3, height: 3, channels: 3, background: "#2c7da0" } }).png().toBuffer();
    const begin = (mimeType: string, bytes: Buffer) => withImageUploadDeadline((requestDeadline) => beginImageUploadSession({
      ...scope, mimeType, sizeBytes: bytes.byteLength, sha256: sha256Hex(bytes),
      lastModifiedByReplicaId: fixture.replicaId, requestDeadline, observationScope: testObservationScope,
    }));
    const complete = (sessionId: string, actor: ImageUploadSessionScope) =>
      withImageUploadDeadline((requestDeadline) => completeImageUploadSession({
        ...actor, sessionId, requestDeadline, observationScope: testObservationScope,
      }));
    const abort = (sessionId: string, actor: ImageUploadSessionScope) =>
      withImageUploadDeadline((requestDeadline) => abortImageUploadSession({ ...actor, sessionId, requestDeadline }));
    const hasCode = (code: string) => (error: unknown) => error instanceof HttpError && error.code === code;
    const put = async (target: Awaited<ReturnType<typeof begin>>, bytes: Buffer, headers: Readonly<Record<string, string>>) => {
      const response = await fetch(target.upload.url, { method: target.upload.method, headers, body: bytes });
      return { status: response.status, text: await response.text() };
    };
    const keyOf = (target: Awaited<ReturnType<typeof begin>>) =>
      decodeURIComponent(new URL(target.upload.url).pathname).slice(bucketName.length + 2);

    const target = await begin("image/png", png);
    assert.match(keyOf(target), /^media\/uploads\/workspaces\//);
    assert.equal(new URL(target.upload.url).origin, new URL(publicEndpoint).origin);
    await assert.rejects(complete(target.sessionId, scope), hasCode("IMAGE_UPLOAD_SESSION_PUT_REQUIRED"));
    const differentConnection = { ...scope, connectionId: randomUUID() };
    await assert.rejects(complete(target.sessionId, differentConnection), hasCode("IMAGE_UPLOAD_SESSION_NOT_FOUND"));
    await assert.rejects(abort(target.sessionId, differentConnection), hasCode("IMAGE_UPLOAD_SESSION_NOT_FOUND"));
    await withPostgresIntegrationFixture(async (other) => {
      await fixture.ownerPool.query(
        "INSERT INTO org.workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner'), ($3, $4, 'owner')",
        [other.workspaceId, scope.userId, scope.workspaceId, other.userId],
      );
      await assert.rejects(complete(target.sessionId, { ...scope, workspaceId: other.workspaceId }),
        hasCode("IMAGE_UPLOAD_SESSION_NOT_FOUND"));
      await assert.rejects(abort(target.sessionId, { ...scope, userId: other.userId }),
        hasCode("IMAGE_UPLOAD_SESSION_NOT_FOUND"));
    });

    const tooLong = Buffer.concat([png, Buffer.from([0])]);
    const wrongLengthPut = await put(target, tooLong, { ...target.upload.headers, "content-length": String(tooLong.length) });
    assert.equal(wrongLengthPut.status, 403, wrongLengthPut.text);
    const validPut = await put(target, png, target.upload.headers);
    assert.equal(validPut.status, 200, validPut.text);
    const repeatPut = await put(target, png, target.upload.headers);
    assert.equal(repeatPut.status, 412, repeatPut.text);
    const receipt = await complete(target.sessionId, scope);
    assert.equal(receipt.mimeType, "image/jpeg");
    await raw.send(new DeleteObjectCommand({ Bucket: bucketName, Key: keyOf(target) }));
    assert.deepEqual(await complete(target.sessionId, scope), receipt);
    await assert.rejects(abort(target.sessionId, scope), hasCode("IMAGE_UPLOAD_SESSION_COMPLETED"));

    const wrongBytesTarget = await begin("image/png", png);
    const wrongBytes = Buffer.from(png);
    wrongBytes[0] ^= 1;
    const wrongBytesPut = await put(wrongBytesTarget, wrongBytes, wrongBytesTarget.upload.headers);
    assert.equal(wrongBytesPut.status, 400, wrongBytesPut.text);
    await raw.send(new PutObjectCommand({
      Bucket: bucketName, Key: keyOf(wrongBytesTarget), Body: wrongBytes, ContentType: "image/png",
    }));
    await assert.rejects(complete(wrongBytesTarget.sessionId, scope), hasCode("MEDIA_ASSET_OBJECT_BYTES_MISMATCH"));

    const wrongFormatTarget = await begin("image/webp", png);
    const wrongFormatPut = await put(wrongFormatTarget, png, wrongFormatTarget.upload.headers);
    assert.equal(wrongFormatPut.status, 200, wrongFormatPut.text);
    await assert.rejects(complete(wrongFormatTarget.sessionId, scope), hasCode("MEDIA_ASSET_IMAGE_FORMAT_MISMATCH"));

    const aborted = await begin("image/png", png);
    assert.deepEqual(await abort(aborted.sessionId, scope), { sessionId: aborted.sessionId, status: "aborted" });
    assert.deepEqual(await abort(aborted.sessionId, scope), { sessionId: aborted.sessionId, status: "aborted" });
    const latePut = await put(aborted, png, aborted.upload.headers);
    assert.equal(latePut.status, 200, latePut.text);
    await assert.rejects(complete(aborted.sessionId, scope), hasCode("IMAGE_UPLOAD_SESSION_ABORTED"));

    const racing = await begin("image/png", png);
    const racingPut = await put(racing, png, racing.upload.headers);
    assert.equal(racingPut.status, 200, racingPut.text);
    interceptOnce(getMediaAssetsS3Client(), "GetObjectCommand", async () => {
      await abort(racing.sessionId, scope);
    });
    await assert.rejects(complete(racing.sessionId, scope), hasCode("IMAGE_UPLOAD_SESSION_ABORTED"));

    const assets = await fixture.ownerPool.query<{ media_asset_id: string; storage_key: string }>(
      `SELECT assets.media_asset_id, blobs.storage_key
       FROM content.media_assets AS assets
       JOIN content.media_blobs AS blobs USING (media_blob_id)
       WHERE assets.workspace_id = $1`,
      [scope.workspaceId],
    );
    assert.equal(assets.rowCount, 1);
    assert.equal(assets.rows[0]?.media_asset_id, receipt.mediaAssetId);
    const stored = await raw.send(new GetObjectCommand({ Bucket: bucketName, Key: assets.rows[0]?.storage_key }));
    assert.equal(stored.ContentType, receipt.mimeType);
    assert.equal(stored.ContentLength, receipt.sizeBytes);
    await stored.Body?.transformToByteArray();

    for (const format of ["jpeg", "webp"] as const) {
      const source = await sharp(png).toFormat(format).toBuffer();
      const otherFormat = await begin(`image/${format}`, source);
      const otherPut = await put(otherFormat, source, otherFormat.upload.headers);
      assert.equal(otherPut.status, 200, otherPut.text);
      assert.equal((await complete(otherFormat.sessionId, scope)).mimeType, "image/jpeg");
    }

    await fixture.ownerPool.query(
      "DELETE FROM org.workspace_memberships WHERE workspace_id = $1 AND user_id = $2",
      [scope.workspaceId, scope.userId],
    );
    await assert.rejects(complete(target.sessionId, scope), hasCode("WORKSPACE_ACCESS_DENIED"));
    await assert.rejects(abort(target.sessionId, scope), hasCode("WORKSPACE_ACCESS_DENIED"));
  });
});

for (const uploadMethod of ["direct", "signed"] as const) {
  test(`${uploadMethod} image re-upload restores permanent bytes after cleanup`, {
    skip: process.env.DATABASE_URL === undefined && process.env.TEST_DATABASE_ADMIN_URL === undefined,
    timeout: 30_000,
  }, async () => {
    await withPostgresIntegrationFixture(async (fixture) => {
      const { userId, workspaceId, replicaId, createdAt, ownerPool } = fixture;
      const png = await sharp(randomBytes(8 * 8 * 3), {
        raw: { width: 8, height: 8, channels: 3 },
      }).png().toBuffer();
      const observationScope = testObservationScope;
      const directInput = () => ({
        userId, workspaceId, imageBytes: png, observationScope,
        metadata: {
          mediaAssetId: randomUUID(), lastOperationId: randomUUID(),
          lastModifiedByReplicaId: replicaId, createdAt, clientUpdatedAt: createdAt, sourceUrl: null,
        },
      });
      const original = await ingestImageMediaAsset(directInput());
      assert.equal(original.applied, true);
      const { mediaBlob } = await loadMediaAssetWithBlobForWorkspace(
        userId, workspaceId, original.mediaAsset.mediaAssetId,
      );
      const { mediaBlobId, sha256, storageKey, sizeBytes, mimeType } = mediaBlob;
      const permanentObject = { Bucket: bucketName, Key: storageKey };
      const readPermanent = async (): Promise<Buffer> => {
        const stored = await raw.send(new GetObjectCommand(permanentObject));
        assert.equal(stored.ContentType, mimeType);
        assert.equal(stored.ContentLength, sizeBytes);
        assert.ok(stored.Body);
        return Buffer.from(await stored.Body.transformToByteArray());
      };

      try {
        const originalBytes = await readPermanent();
        assert.equal(sha256Hex(originalBytes), sha256);

        const duplicateInput = directInput();
        const duplicate = await ingestImageMediaAsset(duplicateInput);
        assert.equal(duplicate.applied, true);
        assert.notEqual(duplicate.mediaAsset.mediaAssetId, original.mediaAsset.mediaAssetId);
        assert.equal(duplicate.mediaAsset.sha256, sha256);
        assert.deepEqual(await readPermanent(), originalBytes);
        assert.deepEqual(await ingestImageMediaAsset(duplicateInput), { ...duplicate, applied: false });

        const tombstones = await ownerPool.query(
          "UPDATE content.media_assets SET deleted_at = now() WHERE workspace_id = $1 AND media_blob_id = $2 AND deleted_at IS NULL",
          [workspaceId, mediaBlobId],
        );
        assert.equal(tombstones.rowCount, 2);
        const due = await ownerPool.query(
          "UPDATE content.media_blob_lifecycles SET cleanup_eligible_at = now() - interval '1 second' WHERE sha256 = $1",
          [sha256],
        );
        assert.equal(due.rowCount, 1);
        const cleanup = await runMediaBlobCleanupBatch({
          leaseDurationMs: 30_000, maximumCandidates: 1, deadlineAtMs: Date.now() + 10_000,
          observationScope, signal: AbortSignal.timeout(10_000),
        });
        assert.deepEqual(cleanup.results.map(({ sha256, outcome }) => ({ sha256, outcome })), [
          { sha256, outcome: "deleted" },
        ]);
        await assert.rejects(
          raw.send(new HeadObjectCommand(permanentObject)),
          (error: unknown) => getS3ErrorStatusCode(error) === 404,
        );
        const retained = await ownerPool.query<{ sha256: string }>(
          "SELECT sha256 FROM content.media_blobs WHERE media_blob_id = $1", [mediaBlobId],
        );
        assert.equal(retained.rows[0]?.sha256, sha256);

        const assertRestored = async (mediaAssetId: string): Promise<void> => {
          assert.notEqual(mediaAssetId, original.mediaAsset.mediaAssetId);
          assert.notEqual(mediaAssetId, duplicate.mediaAsset.mediaAssetId);
          const restored = await loadMediaAssetWithBlobForWorkspace(userId, workspaceId, mediaAssetId);
          assert.equal(restored.mediaBlob.mediaBlobId, mediaBlobId);
          assert.deepEqual(await readPermanent(), originalBytes);
        };
        if (uploadMethod === "direct") {
          const input = directInput();
          const result = await ingestImageMediaAsset(input);
          assert.equal(result.applied, true);
          await assertRestored(result.mediaAsset.mediaAssetId);
          assert.deepEqual(await ingestImageMediaAsset(input), { ...result, applied: false });
        } else {
          const scope = { userId, workspaceId, connectionId: randomUUID() };
          const target = await withImageUploadDeadline((requestDeadline) => beginImageUploadSession({
            ...scope, mimeType: "image/png", sizeBytes: png.byteLength, sha256: sha256Hex(png),
            lastModifiedByReplicaId: replicaId, requestDeadline, observationScope,
          }));
          const response = await fetch(target.upload.url, {
            method: target.upload.method, headers: target.upload.headers, body: png,
          });
          assert.equal(response.status, 200, await response.text());
          const complete = () => withImageUploadDeadline((requestDeadline) => completeImageUploadSession({
            ...scope, sessionId: target.sessionId, requestDeadline, observationScope,
          }));
          const receipt = await complete();
          assert.equal(receipt.mimeType, mimeType);
          assert.equal(receipt.sizeBytes, sizeBytes);
          await assertRestored(receipt.mediaAssetId);
          assert.deepEqual(await complete(), receipt);
        }
      } finally {
        await ownerPool.query("DELETE FROM content.media_blob_cleanup_attempts WHERE sha256 = $1", [sha256]);
      }
    });
  });
}

test("a failed same-asset upload cannot replay an older live reference", {
  skip: process.env.DATABASE_URL === undefined && process.env.TEST_DATABASE_ADMIN_URL === undefined,
  timeout: 30_000,
}, async () => {
  await withPostgresIntegrationFixture(async ({ userId, workspaceId, replicaId, createdAt, ownerPool }) => {
    const png = await sharp(randomBytes(8 * 8 * 3), {
      raw: { width: 8, height: 8, channels: 3 },
    }).png().toBuffer();
    const originalInput = {
      userId, workspaceId, imageBytes: png, observationScope: testObservationScope,
      metadata: {
        mediaAssetId: randomUUID(), lastOperationId: randomUUID(),
        lastModifiedByReplicaId: replicaId, createdAt, clientUpdatedAt: createdAt, sourceUrl: null,
      },
    };
    const original = await ingestImageMediaAsset(originalInput);
    assert.equal(original.applied, true);
    const { mediaBlob } = await loadMediaAssetWithBlobForWorkspace(
      userId, workspaceId, original.mediaAsset.mediaAssetId,
    );
    const { sha256, storageKey, sizeBytes, mimeType } = mediaBlob;
    const permanentObject = { Bucket: bucketName, Key: storageKey };
    const stored = await raw.send(new GetObjectCommand(permanentObject));
    assert.ok(stored.Body);
    const originalBytes = Buffer.from(await stored.Body.transformToByteArray());
    const corruptBytes = Buffer.from(originalBytes);
    corruptBytes[0] ^= 1;
    await raw.send(new PutObjectCommand({ ...permanentObject, Body: corruptBytes, ContentType: mimeType }));

    const input = {
      ...originalInput,
      metadata: {
        ...originalInput.metadata,
        lastOperationId: randomUUID(),
        clientUpdatedAt: new Date(Date.parse(createdAt) + 1_000).toISOString(),
      },
    };
    const isStorageMismatch = (error: unknown) =>
      error instanceof HttpError && error.code === "MEDIA_ASSET_UPLOAD_MISMATCH"
      && error.message.includes("mismatchedFields=sha256");
    await assert.rejects(ingestImageMediaAsset(input), isStorageMismatch);
    await assert.rejects(ingestImageMediaAsset(input), isStorageMismatch);
    const unchanged = await loadMediaAssetWithBlobForWorkspace(userId, workspaceId, input.metadata.mediaAssetId);
    assert.deepEqual(unchanged.mediaAsset, original.mediaAsset);

    const attempts = await ownerPool.query<{ attempt_token: string; outcome: string }>(
      `SELECT attempt_token, outcome FROM content.media_blob_writer_attempts
       WHERE workspace_id = $1 AND media_asset_id = $2 AND operation_id = $3`,
      [workspaceId, input.metadata.mediaAssetId, input.metadata.lastOperationId],
    );
    assert.deepEqual(attempts.rows.map(({ outcome }) => outcome), ["referenced", "referenced"]);
    const terminalAttempt = await beginDirectMediaBlobWriterAttemptWithOwner({
      attemptToken: attempts.rows[0]!.attempt_token,
      userId, workspaceId, mediaAssetId: input.metadata.mediaAssetId,
      operationId: input.metadata.lastOperationId, lastModifiedByReplicaId: replicaId,
      sha256, storageKey, mimeType, sizeBytes, normalizationVersion: imageJpegCardMediaBlobNormalizationVersion,
      sourceUrl: input.metadata.sourceUrl, assetCreatedAt: createdAt, clientUpdatedAt: input.metadata.clientUpdatedAt,
    }, {
      leaseTargetAt: new Date(Date.now() + 10_000).toISOString(),
      operationDeadlineAt: new Date(Date.now() + 5_000).toISOString(),
    });
    const { status } = terminalAttempt;
    assert.equal(status, "referenced");
    const replayFailedAttempt = () => replayDirectMediaAssetForWorkspace(
      userId, workspaceId, { ...input.metadata, sha256, mimeType, sizeBytes },
      status, Date.now() + 5_000,
    );
    await assert.rejects(replayFailedAttempt(),
      (error: unknown) => error instanceof HttpError && error.code === "MEDIA_ASSET_ID_CONFLICT");
    assert.deepEqual(await ingestImageMediaAsset(originalInput), { ...original, applied: false });

    await raw.send(new PutObjectCommand({ ...permanentObject, Body: originalBytes, ContentType: mimeType }));
    const applied = await ingestImageMediaAsset(input);
    assert.equal(applied.applied, true);
    const { mediaAsset } = await loadMediaAssetWithBlobForWorkspace(userId, workspaceId, input.metadata.mediaAssetId);
    assert.equal(mediaAsset.lastOperationId, input.metadata.lastOperationId);
    assert.deepEqual(await replayFailedAttempt(), { mediaAsset, applied: false });
  });
});

test("full-object verification is tied to the observed ETag entity", async () => {
  const mediaAssetId = randomUUID();
  const operationId = `op-${randomUUID()}`;
  const bytes = uniqueBytes("etag");
  const storageKey = await presignedPut(mediaAssetId, operationId, bytes, "image/png");
  const input = {
    workspaceId, mediaAssetId, storageKey, mimeType: "image/png", sizeBytes: bytes.byteLength,
    sha256: sha256Hex(bytes), lastOperationId: operationId, observationScope: testObservationScope,
  };
  const head = await raw.send(new HeadObjectCommand({ Bucket: bucketName, Key: storageKey }));
  await assert.rejects(
    raw.send(new GetObjectCommand({ Bucket: bucketName, Key: storageKey, IfMatch: "\"0000\"" })),
    (error) => (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 412,
  );
  assert.ok(head.ETag);

  // Replace the object (same length, same proof metadata) between the HEAD and the verifying GET.
  const swapped = Buffer.from(bytes);
  swapped[0] = swapped[0] === 0x41 ? 0x42 : 0x41;
  const client = getMediaAssetsS3Client();
  interceptOnce(client, "GetObjectCommand", async () => {
    const original = await raw.send(new HeadObjectCommand({ Bucket: bucketName, Key: storageKey }));
    await raw.send(new PutObjectCommand({
      Bucket: bucketName, Key: storageKey, Body: swapped, ContentType: "image/png",
      Metadata: original.Metadata,
    }));
  });
  const observed = await loadMediaAssetObjectMetadataWithDependencies(input, {
    s3Client: client, getMediaAssetsStorageConfigFn: getMediaAssetsStorageConfig,
  }).then((metadata) => metadata.checksumType, (error: unknown) => error);
  assert.notEqual(observed, "FULL_OBJECT", "a replaced entity must never be reported as FULL_OBJECT");
  await assert.rejects(assertMediaAssetObjectMatches(input));
});

test("composite multipart checksums are never upgraded to FULL_OBJECT", async () => {
  const key = `media/it/composite/${randomUUID()}`;
  const part = Buffer.alloc(5 * 1024 * 1024, 7);
  const tail = Buffer.from("tail");
  const created = await raw.send(new CreateMultipartUploadCommand({
    Bucket: bucketName, Key: key, ContentType: "image/png", ChecksumAlgorithm: "SHA256",
  }));
  const parts = [];
  for (const [index, body] of [part, tail].entries()) {
    const uploaded = await raw.send(new UploadPartCommand({
      Bucket: bucketName, Key: key, UploadId: created.UploadId, PartNumber: index + 1, Body: body,
      ChecksumSHA256: createHash("sha256").update(body).digest("base64"),
    }));
    parts.push({ PartNumber: index + 1, ETag: uploaded.ETag, ChecksumSHA256: uploaded.ChecksumSHA256 });
  }
  await raw.send(new CompleteMultipartUploadCommand({
    Bucket: bucketName, Key: key, UploadId: created.UploadId, MultipartUpload: { Parts: parts },
  }));
  const head = await getMediaAssetsS3Client().send(new HeadObjectCommand({ Bucket: bucketName, Key: key, ChecksumMode: "ENABLED" }));
  assert.match(head.ChecksumSHA256 ?? "", /-2$/u);
  assert.notEqual(head.ChecksumType, "FULL_OBJECT");
});

test("multipart create, part presign, and abort work on RustFS", async () => {
  const mediaAssetId = randomUUID();
  const stagingStorageKey = `media/uploads/multipart/${workspaceId}/${mediaAssetId}/${randomUUID()}`;
  const created = await createMultipartMediaAssetUpload({
    signal: new AbortController().signal, workspaceId, mediaAssetId, stagingStorageKey,
    mimeType: "video/mp4", sha256: sha256Hex(Buffer.from("x")), lastOperationId: "op",
    observationScope: testObservationScope,
  });
  const [part] = await createPresignedMediaAssetUploadParts({
    workspaceId, mediaAssetId, stagingStorageKey, s3UploadId: created.s3UploadId,
    parts: [{ partNumber: 1, sha256: sha256Hex(Buffer.from("x")) }],
    observationScope: testObservationScope,
  });
  assert.ok(part?.url.startsWith(publicEndpoint));
  await abortMultipartMediaAssetUpload({
    signal: new AbortController().signal, workspaceId, mediaAssetId, stagingStorageKey,
    s3UploadId: created.s3UploadId, observationScope: testObservationScope,
  });
  const uploads = await raw.send(new ListMultipartUploadsCommand({ Bucket: bucketName }));
  assert.equal(uploads.Uploads?.some((upload) => upload.UploadId === created.s3UploadId) ?? false, false);
});

test("direct ingestion store-if-absent, promotion, and generated media verify on RustFS", async () => {
  const mediaAssetId = randomUUID();
  const operationId = `op-${randomUUID()}`;
  const bytes = uniqueBytes("ingest");
  const sha256 = sha256Hex(bytes);
  const storageKey = buildMediaBlobStorageKey(sha256);
  const writer = { workspaceId, mediaAssetId, storageKey, mimeType: "image/png", sha256, operationId, sizeBytes: bytes.byteLength };
  const storeInput = {
    writer: writer as never, storageCapability: {} as never, signal: new AbortController().signal,
    workspaceId, mediaAssetId, storageKey, mimeType: "image/png", sha256, lastOperationId: operationId,
    bytes, observationScope: testObservationScope,
  };
  const dependencies = { s3Client: getMediaAssetsS3Client(), getMediaAssetsStorageConfigFn: getMediaAssetsStorageConfig };
  await storeMediaAssetBlobBytesIfAbsentWithCapabilityVerifier(storeInput, dependencies, noop);
  // Second write takes the 412 winner path and must verify the existing entity.
  await storeMediaAssetBlobBytesIfAbsentWithCapabilityVerifier(storeInput, dependencies, noop);

  // Upload-session promotion from a presigned staging object to its blob key.
  const promoteBytes = uniqueBytes("promote");
  const promoteSha = sha256Hex(promoteBytes);
  const promoteAssetId = randomUUID();
  const promoteOp = `op-${randomUUID()}`;
  const uploadStorageKey = await presignedPut(promoteAssetId, promoteOp, promoteBytes, "application/pdf");
  const blobStorageKey = buildMediaBlobStorageKey(promoteSha);
  const promoteWriter = {
    workspaceId, mediaAssetId: promoteAssetId, stagingStorageKey: uploadStorageKey, blobStorageKey,
    mimeType: "application/pdf", sizeBytes: promoteBytes.byteLength, sha256: promoteSha, lastOperationId: promoteOp,
  };
  await promoteMediaAssetUploadToBlobWithCapabilityVerifier({
    writer: promoteWriter as never, getStorageCapability: async () => ({}) as never,
    assertStorageMutationAuthorized: noop, signal: new AbortController().signal,
    workspaceId, mediaAssetId: promoteAssetId, uploadStorageKey, blobStorageKey, mimeType: "application/pdf",
    sizeBytes: promoteBytes.byteLength, sha256: promoteSha, lastOperationId: promoteOp,
    observationScope: testObservationScope,
  }, dependencies, noop);
  const promoted = await raw.send(new GetObjectCommand({ Bucket: bucketName, Key: blobStorageKey }));
  assert.equal(sha256Hex(Buffer.from(await promoted.Body!.transformToByteArray())), promoteSha);

  // A content-addressed key that already holds other bytes is rejected.
  const catalogBytes = uniqueBytes("catalog");
  const catalogSha = sha256Hex(catalogBytes);
  const catalogKey = buildMediaBlobStorageKey(catalogSha);
  const foreign = uniqueBytes("foreign");
  await raw.send(new PutObjectCommand({
    Bucket: bucketName, Key: catalogKey, Body: foreign, ContentType: "image/jpeg",
    ChecksumSHA256: createHash("sha256").update(foreign).digest("base64"),
  }));
  await assert.rejects(storeCatalogImageBlobBytesIfAbsent({
    signal: new AbortController().signal, storageKey: catalogKey, mimeType: "image/jpeg",
    sizeBytes: catalogBytes.byteLength, sha256: catalogSha, bytes: catalogBytes, observationScope: testObservationScope,
  }), (error) => error instanceof HttpError && error.code === "CATALOG_IMAGE_BLOB_OBJECT_MISMATCH");

  // Generated media: staging store, reload, and promotion.
  const generatedAssetId = randomUUID();
  const generatedOp = `op-${randomUUID()}`;
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), uniqueBytes("jpeg")]);
  const jpegSha = sha256Hex(jpeg);
  const stagingStorageKey = buildMediaUploadStagingStorageKey(workspaceId, generatedAssetId, generatedOp);
  const generatedInput = {
    workspaceId, mediaAssetId: generatedAssetId, operationId: generatedOp, signal: new AbortController().signal,
    observationScope: testObservationScope, stagingStorageKey,
  };
  const staged = await storeGeneratedMediaStagingObject({
    ...generatedInput, bytes: jpeg, mimeType: "image/jpeg", sizeBytes: jpeg.byteLength, sha256: jpegSha,
  });
  assert.equal(staged.sha256, jpegSha);
  assert.deepEqual(await loadGeneratedMediaStagingObject(generatedInput), staged);
  const generatedBlobKey = buildMediaBlobStorageKey(jpegSha);
  const generatedWriter = {
    workspaceId, mediaAssetId: generatedAssetId, operationId: generatedOp, stagingStorageKey,
    blobStorageKey: generatedBlobKey, mimeType: "image/jpeg", sizeBytes: jpeg.byteLength, sha256: jpegSha,
  };
  await promoteGeneratedMediaObjectWithCapabilityVerifier({
    ...generatedInput, writer: generatedWriter as never, storageCapability: {} as never,
    blobStorageKey: generatedBlobKey, mimeType: "image/jpeg", sizeBytes: jpeg.byteLength, sha256: jpegSha,
  }, dependencies, noop);
  const generatedBlob = await raw.send(new GetObjectCommand({ Bucket: bucketName, Key: generatedBlobKey }));
  assert.equal(sha256Hex(Buffer.from(await generatedBlob.Body!.transformToByteArray())), jpegSha);
});

test("guarded blob cleanup keeps If-Match, maps RustFS missing-key 412 to not_found, and still conflicts on change", async () => {
  async function putBlob(label: string): Promise<{ sha256: string; storageKey: string; bytes: Buffer }> {
    const bytes = uniqueBytes(label);
    const sha256 = sha256Hex(bytes);
    const storageKey = buildMediaBlobStorageKey(sha256);
    await raw.send(new PutObjectCommand({ Bucket: bucketName, Key: storageKey, Body: bytes, ContentType: "image/png" }));
    return { sha256, storageKey, bytes };
  }
  function cleanupInput(blob: { sha256: string; storageKey: string }) {
    return {
      sha256: blob.sha256, storageKey: blob.storageKey, cleanupGeneration: 1,
      renewLease: async () => undefined, signal: new AbortController().signal, observationScope: testObservationScope,
    };
  }
  const cleanupClient = getMediaBlobCleanupS3Client();

  const plain = await putBlob("cleanup-plain");
  assert.equal(await deletePermanentMediaBlob(cleanupInput(plain)), "deleted");
  assert.equal(await deletePermanentMediaBlob(cleanupInput(plain)), "not_found");

  const vanished = await putBlob("cleanup-vanished");
  interceptOnce(cleanupClient, "DeleteObjectCommand", async () => {
    await raw.send(new DeleteObjectCommand({ Bucket: bucketName, Key: vanished.storageKey }));
  });
  assert.equal(await deletePermanentMediaBlob(cleanupInput(vanished)), "not_found");

  const changed = await putBlob("cleanup-changed");
  interceptOnce(cleanupClient, "DeleteObjectCommand", async () => {
    await raw.send(new PutObjectCommand({
      Bucket: bucketName, Key: changed.storageKey, Body: uniqueBytes("rewritten"), ContentType: "image/png",
    }));
  });
  await assert.rejects(deletePermanentMediaBlob(cleanupInput(changed)),
    (error) => error instanceof MediaBlobCleanupStorageConditionalConflictError);
  const kept = await raw.send(new HeadObjectCommand({ Bucket: bucketName, Key: changed.storageKey }));
  assert.ok(kept.ETag, "a changed object must survive the guarded delete");
});

test("chat files use the private client for I/O and the public origin for signed URLs", async () => {
  const key = `chat-files/uploads/it-user/${randomUUID()}`;
  const bytes = uniqueBytes("chat");
  await putChatFileObject(key, bytes, "text/plain");
  assert.deepEqual(await getChatFileObjectBytes(key), bytes);
  assert.equal(await headChatFileObjectSize(key), bytes.byteLength);
  assert.equal(await headChatFileObjectSize(`${key}-missing`), null);

  const putKey = `chat-files/uploads/it-user/${randomUUID()}`;
  const url = await createChatFileUploadPutUrl(putKey, "text/plain", bytes.byteLength, new Date(), 300);
  assert.equal(new URL(url).origin, new URL(publicEndpoint).origin);
  const wrongType = await fetch(url, { method: "PUT", headers: { "content-type": "image/png" }, body: bytes });
  assert.equal(wrongType.status, 403);
  const ok = await fetch(url, { method: "PUT", headers: { "content-type": "text/plain" }, body: bytes });
  assert.equal(ok.status, 200);
  assert.equal(await headChatFileObjectSize(putKey), bytes.byteLength);
});
