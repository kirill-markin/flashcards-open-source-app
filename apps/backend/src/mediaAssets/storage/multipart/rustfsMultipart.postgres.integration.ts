/**
 * Real RustFS multipart completion and PostgreSQL writer fences, including migration 0268.
 * Explicit-only: run through the PostgreSQL integration runner with
 * RUSTFS_IT_ENDPOINT, RUSTFS_IT_PUBLIC_ENDPOINT, RUSTFS_IT_ACCESS_KEY_ID and
 * RUSTFS_IT_SECRET_ACCESS_KEY set; it creates one uniquely named bucket.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  type GetObjectCommandInput,
} from "@aws-sdk/client-s3";
import { runMultipartCompletionScheduledWorkloads } from "../../../entrypoints/scheduledJobs/multipartCompletionReconciliation";
import { HttpError } from "../../../shared/errors";
import {
  withPostgresIntegrationFixture,
  type PostgresIntegrationFixture,
} from "../../../testSupport/postgresIntegration";
import { buildMediaBlobStorageKey } from "../../storageKeys";
import {
  beginMediaAssetUploadSessionCompletionAttemptAtLeaseTargetWithOwner,
  completeMediaAssetUploadSessionForWorkspace,
  createMediaAssetUploadSessionCompletedPartsFingerprint,
  handoffMediaAssetUploadSessionCompletionAttempt,
  loadMediaAssetUploadSessionForCompletionForWorkspace,
  type MediaAssetUploadSessionCompletionWithOwnerInput,
  type MultipartMediaBlobWriterAttemptExactInput,
  type MultipartMediaBlobWriterAttemptInput,
} from "../../uploadSessions";
import type { CompleteMediaAssetUploadPartInput } from "../../types";
import {
  processClaimedMultipartCompletionReconciliationWithDependencies,
  type MultipartCompletionReconciliationJobResult,
} from "../../multipart/completion/completionReconciliation";
import {
  applyMultipartCompletionReconciliation,
  claimExpiredForegroundMultipartCompletionReconciliation,
  claimMultipartCompletionReconciliations,
  failMultipartCompletionReconciliation,
  readMultipartCompletionReconciliationOutcome,
  rescheduleMultipartCompletionReconciliation,
  renewMultipartCompletionReconciliationLease,
  type ClaimedMultipartCompletionReconciliation,
} from "../../multipart/completion/completionReconciliationRepository";
import {
  completeMultipartUploadSessionAtApplicationBoundary,
  type MultipartCompletionApplicationDependencies,
} from "../../multipart/completion/completionBoundary";
import {
  applicationAttemptResolutionDependencies,
  applicationObservationScope,
  createApplicationDeadlines,
  insertSession,
  session,
} from "../../multipart/atomicWriterPostgresTestSupport";
import {
  createMediaAssetsS3Client,
  getMediaAssetsStorageConfig,
  getMediaAssetsS3Client,
} from "../config";
import type { MediaAssetStorageDependencies } from "../contracts";
import { createPresignedMediaAssetUploadPartsWithDependencies } from "../presigned";
import { MultipartCompletionReconciliationStorageTerminalError } from "../errors";
import {
  completeMultipartMediaAssetUploadWithDependencies,
  createMultipartMediaAssetUploadWithDependencies,
} from "./multipart";
import { reconcileMultipartMediaAssetUploadWithDependencies } from "./reconciliation";
import {
  createCompletedPartsManifest,
  postgresCompletedPartsManifestStore,
} from "./completedPartsManifest";

function requiredTestEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} is required for the RustFS multipart integration.`);
  }
  return value;
}

const privateEndpoint = requiredTestEnv("RUSTFS_IT_ENDPOINT");
const publicEndpoint = requiredTestEnv("RUSTFS_IT_PUBLIC_ENDPOINT");
const accessKeyId = requiredTestEnv("RUSTFS_IT_ACCESS_KEY_ID");
const secretAccessKey = requiredTestEnv("RUSTFS_IT_SECRET_ACCESS_KEY");
/** The merged config reads the secret only from a file (MEDIA_ASSETS_S3_SECRET_ACCESS_KEY_FILE, at least 32 bytes). */
const secretAccessKeyDirectory = mkdtempSync(join(tmpdir(), "nibomo-rustfs-mp-it-"));
const secretAccessKeyFile = join(secretAccessKeyDirectory, "secret-access-key");
writeFileSync(secretAccessKeyFile, secretAccessKey, { mode: 0o600 });
test.after(() => rmSync(secretAccessKeyDirectory, { recursive: true, force: true }));
const bucketName = `nibomo-mp-it-${randomUUID()}`;
const region = "us-east-1";
Object.assign(process.env, {
  NIBOMO_DEPLOYMENT: "standalone",
  MEDIA_ASSETS_S3_BUCKET_NAME: bucketName,
  MEDIA_ASSETS_S3_ENDPOINT: privateEndpoint,
  MEDIA_ASSETS_S3_PUBLIC_ENDPOINT: publicEndpoint,
  MEDIA_ASSETS_S3_REGION: region,
  MEDIA_ASSETS_S3_ACCESS_KEY_ID: accessKeyId,
  MEDIA_ASSETS_S3_SECRET_ACCESS_KEY_FILE: secretAccessKeyFile,
});

const raw = new S3Client({
  endpoint: privateEndpoint,
  region,
  forcePathStyle: true,
  credentials: { accessKeyId, secretAccessKey },
});
const partSizeBytes = 5 * 1024 * 1024;
const future = (): string => new Date(Date.now() + 3_600_000).toISOString();
const noop = (): void => undefined;

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function storageDependencies(client: S3Client): MediaAssetStorageDependencies {
  return {
    s3Client: client,
    getMediaAssetsStorageConfigFn: getMediaAssetsStorageConfig,
    completedPartsManifestStore: postgresCompletedPartsManifestStore,
  };
}

/** A fresh private client; `failOn` makes every request of that command throw before it is sent. */
function privateClient(
  failOn: ReadonlyArray<string> = [],
  observe: (commandName: string, input: unknown) => void = noop,
): S3Client {
  const client = createMediaAssetsS3Client("private", {});
  client.middlewareStack.add(
    (next, context) => async (args) => {
      const commandName = context.commandName ?? "";
      observe(commandName, args.input);
      if (failOn.includes(commandName)) {
        throw new Error(`simulated process loss before ${commandName}`);
      }
      return next(args);
    },
    { step: "initialize", name: `mp-it-${randomUUID()}` },
  );
  return client;
}

async function objectExists(key: string): Promise<boolean> {
  try {
    await raw.send(new HeadObjectCommand({ Bucket: bucketName, Key: key }));
    return true;
  } catch (error) {
    if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) {
      return false;
    }
    throw error;
  }
}

async function readObjectSha256(key: string): Promise<string> {
  const response = await raw.send(new GetObjectCommand({ Bucket: bucketName, Key: key }));
  return sha256Hex(Buffer.from(await response.Body!.transformToByteArray()));
}

type RealSession = Readonly<{
  input: MediaAssetUploadSessionCompletionWithOwnerInput;
  parts: ReadonlyArray<CompleteMediaAssetUploadPartInput>;
  bytes: Buffer;
}>;

async function uploadPart(
  input: MediaAssetUploadSessionCompletionWithOwnerInput,
  partNumber: number,
  body: Buffer,
): Promise<CompleteMediaAssetUploadPartInput> {
  const sha256 = sha256Hex(body);
  const [presigned] = await createPresignedMediaAssetUploadPartsWithDependencies({
    workspaceId: input.workspaceId,
    mediaAssetId: input.mediaAssetId,
    stagingStorageKey: input.stagingStorageKey,
    s3UploadId: input.s3UploadId,
    parts: [{ partNumber, sha256 }],
    observationScope: applicationObservationScope(input),
  }, {
    s3Client: createMediaAssetsS3Client("public_presign", {}),
    getMediaAssetsStorageConfigFn: getMediaAssetsStorageConfig,
  });
  assert.ok(presigned !== undefined);
  assert.ok(presigned.url.startsWith(publicEndpoint), "part URL must be signed for the public origin");
  const response = await fetch(presigned.url, {
    method: "PUT",
    headers: presigned.headers,
    body: body,
  });
  assert.equal(response.status, 200, await response.text());
  const eTag = response.headers.get("etag");
  assert.ok(eTag !== null);
  return { partNumber, eTag, sha256 };
}

/**
 * Creates a real multipart upload and session row. `declared` overrides what the session
 * (and the signed proof) claims; `proofLastOperationId` signs a different operation.
 */
async function createRealSession(
  fixture: PostgresIntegrationFixture,
  options: Readonly<{
    declaredSha256?: string;
    declaredSizeBytes?: number;
    proofLastOperationId?: string;
    mimeType?: string;
  }> = {},
): Promise<RealSession> {
  const bytes = Buffer.concat([randomBytes(partSizeBytes), randomBytes(4_321)]);
  const base = session(fixture, "active", future());
  const sha256 = options.declaredSha256 ?? sha256Hex(bytes);
  const draft: MediaAssetUploadSessionCompletionWithOwnerInput = {
    ...base,
    sha256,
    blobStorageKey: buildMediaBlobStorageKey(sha256),
    mimeType: options.mimeType ?? "video/mp4",
    sizeBytes: options.declaredSizeBytes ?? bytes.byteLength,
    partSizeBytes,
    partCount: 2,
  };
  const created = await createMultipartMediaAssetUploadWithDependencies({
    signal: new AbortController().signal,
    workspaceId: draft.workspaceId,
    mediaAssetId: draft.mediaAssetId,
    stagingStorageKey: draft.stagingStorageKey,
    mimeType: draft.mimeType,
    sha256: draft.sha256,
    lastOperationId: options.proofLastOperationId ?? draft.lastOperationId,
    observationScope: applicationObservationScope(draft),
  }, storageDependencies(privateClient()));
  const input = { ...draft, s3UploadId: created.s3UploadId };
  await insertSession(fixture, input, "active");
  const parts = [
    await uploadPart(input, 1, bytes.subarray(0, partSizeBytes)),
    await uploadPart(input, 2, bytes.subarray(partSizeBytes)),
  ];
  return { input, parts, bytes };
}

async function completeThroughApplicationBoundary(
  real: RealSession,
  client: S3Client,
  parts: ReadonlyArray<CompleteMediaAssetUploadPartInput> = real.parts,
  override?: Pick<
    MultipartCompletionApplicationDependencies,
    "beginCompletionAttemptAtLeaseTargetWithOwnerUntilSettledFn"
  >,
) {
  const loaded = await loadMediaAssetUploadSessionForCompletionForWorkspace(
    real.input.userId,
    real.input.workspaceId,
    real.input.sessionId,
  );
  const deadlines = createApplicationDeadlines(8_000, 15_000);
  try {
    return await completeMultipartUploadSessionAtApplicationBoundary(
      real.input.userId,
      loaded,
      parts,
      randomUUID(),
      applicationObservationScope(real.input),
      deadlines.operation,
      deadlines.writerLeaseTargetAtMs,
      deadlines.request,
      {
        ...applicationAttemptResolutionDependencies,
        ...override,
        abortMultipartMediaAssetUploadFn: async () => {},
        completeMultipartMediaAssetUploadFn: (storageInput) =>
          completeMultipartMediaAssetUploadWithDependencies(
            storageInput,
            storageDependencies(client),
          ),
        completeMediaAssetUploadSessionForWorkspaceFn:
          completeMediaAssetUploadSessionForWorkspace,
      },
    );
  } finally {
    deadlines.operation.dispose();
    deadlines.request.dispose();
  }
}

async function loseForegroundBeforePromotion(
  real: RealSession,
): Promise<MultipartMediaBlobWriterAttemptExactInput> {
  const attemptInput: MultipartMediaBlobWriterAttemptInput = {
    ...real.input,
    attemptToken: randomUUID(),
    completedPartsFingerprint:
      createMediaAssetUploadSessionCompletedPartsFingerprint(real.parts),
  };
  const attempt = await beginMediaAssetUploadSessionCompletionAttemptAtLeaseTargetWithOwner(
    attemptInput,
    Date.now() + 60_000,
    createCompletedPartsManifest(real.parts),
  );
  assert.equal(attempt.status, "acquired");
  assert.ok("reservationToken" in attempt);
  const writer: MultipartMediaBlobWriterAttemptExactInput = {
    ...attemptInput,
    reservationToken: attempt.reservationToken,
    normalizationVersion: attempt.normalizationVersion,
  };
  await assert.rejects(completeMultipartMediaAssetUploadWithDependencies({
    writer,
    getStorageCapability: async () => attempt.storageCapability,
    assertStorageMutationAuthorized: noop,
    signal: new AbortController().signal,
    workspaceId: real.input.workspaceId,
    mediaAssetId: real.input.mediaAssetId,
    stagingStorageKey: real.input.stagingStorageKey,
    blobStorageKey: real.input.blobStorageKey,
    s3UploadId: real.input.s3UploadId,
    mimeType: real.input.mimeType,
    sizeBytes: real.input.sizeBytes,
    sha256: real.input.sha256,
    lastOperationId: real.input.lastOperationId,
    parts: real.parts,
    observationScope: applicationObservationScope(real.input),
  }, storageDependencies(privateClient(["CopyObjectCommand"]))));
  assert.equal(
    await handoffMediaAssetUploadSessionCompletionAttempt(writer),
    "handed_off",
  );
  return writer;
}

async function loseForegroundAfterWriterCommit(
  real: RealSession,
): Promise<MultipartMediaBlobWriterAttemptExactInput> {
  const failure = new Error("simulated process loss after writer commit");
  const acquisition: MultipartMediaBlobWriterAttemptExactInput[] = [];
  const commands: string[] = [];
  await assert.rejects(completeThroughApplicationBoundary(
    real,
    privateClient([], (name) => commands.push(name)),
    [...real.parts].reverse(),
    {
      async beginCompletionAttemptAtLeaseTargetWithOwnerUntilSettledFn(...args) {
        const attempt = await applicationAttemptResolutionDependencies
          .beginCompletionAttemptAtLeaseTargetWithOwnerUntilSettledFn(...args);
        assert.equal(attempt.status, "acquired");
        assert.ok("reservationToken" in attempt);
        acquisition.push({
          ...args[0],
          reservationToken: attempt.reservationToken,
          normalizationVersion: attempt.normalizationVersion,
        });
        throw failure;
      },
    },
  ), (error: unknown) => error === failure);
  assert.deepEqual(commands, []);
  assert.equal(acquisition.length, 1);
  return acquisition[0]!;
}

async function expireForegroundWriter(
  fixture: PostgresIntegrationFixture,
  attemptToken: string,
): Promise<void> {
  const expired = await fixture.ownerPool.query(
    `UPDATE content.media_blob_writer_attempts
     SET lease_expires_at = pg_catalog.clock_timestamp() - interval '1 second'
     WHERE attempt_token = $1 AND state = 'leased' AND reconciliation_state IS NULL`,
    [attemptToken],
  );
  assert.equal(expired.rowCount, 1);
}

type WorkerRun = Readonly<{
  result: MultipartCompletionReconciliationJobResult;
  leaseRenewals: number;
  copies: ReadonlyArray<Readonly<Record<string, unknown>>>;
  stagingGetIfMatches: ReadonlyArray<string | undefined>;
  terminalCode: string | null;
}>;

async function claimReconciliationJob(attemptToken: string): Promise<ClaimedMultipartCompletionReconciliation> {
  const [job] = await claimMultipartCompletionReconciliations({
    leaseOwner: `rustfs-it-${randomUUID()}`,
    leaseDurationMs: 60_000,
    limit: 1,
    deadlineAtMs: Date.now() + 10_000,
  });
  assert.ok(job !== undefined, "a recoverable job must be claimable");
  assert.equal(job.attemptToken, attemptToken);
  return job;
}

async function runReconciliationWorker(job: ClaimedMultipartCompletionReconciliation): Promise<WorkerRun> {
  const deadlineAtMs = Date.now() + 60_000;
  let leaseRenewals = 0;
  let terminalCode: string | null = null;
  const copies: Array<Readonly<Record<string, unknown>>> = [];
  const stagingGetIfMatches: Array<string | undefined> = [];
  const client = privateClient([], (commandName, commandInput) => {
    if (commandName === "CopyObjectCommand") {
      copies.push(commandInput as Readonly<Record<string, unknown>>);
    }
    if (commandName === "GetObjectCommand") {
      const { Key, IfMatch } = commandInput as GetObjectCommandInput;
      if (Key === job.stagingStorageKey) stagingGetIfMatches.push(IfMatch);
    }
  });
  const result = await processClaimedMultipartCompletionReconciliationWithDependencies(
    job,
    {
      leaseOwner: job.leaseOwner,
      leaseDurationMs: 60_000,
      maximumJobs: 1,
      deadlineAtMs,
      observationScope: applicationObservationScope({
        userId: job.userId,
        workspaceId: job.workspaceId,
      } as MediaAssetUploadSessionCompletionWithOwnerInput),
      signal: new AbortController().signal,
    },
    {
      claimJobsFn: claimMultipartCompletionReconciliations,
      reconcileStorageFn: async (storageInput) => {
        try {
          await reconcileMultipartMediaAssetUploadWithDependencies(
            storageInput,
            storageDependencies(client),
          );
        } catch (error) {
          if (error instanceof MultipartCompletionReconciliationStorageTerminalError) {
            terminalCode = error.code;
          }
          throw error;
        }
      },
      renewLeaseFn: async (...args) => {
        leaseRenewals += 1;
        return renewMultipartCompletionReconciliationLease(...args);
      },
      applyJobFn: applyMultipartCompletionReconciliation,
      rescheduleJobFn: rescheduleMultipartCompletionReconciliation,
      failJobFn: failMultipartCompletionReconciliation,
      readJobOutcomeFn: readMultipartCompletionReconciliationOutcome,
      nowFn: Date.now,
    },
  );
  return { result, leaseRenewals, copies, stagingGetIfMatches, terminalCode };
}

async function sessionState(real: RealSession): Promise<string> {
  return (await loadMediaAssetUploadSessionForCompletionForWorkspace(
    real.input.userId,
    real.input.workspaceId,
    real.input.sessionId,
  )).state;
}

test("RustFS multipart: bucket", async () => {
  await raw.send(new CreateBucketCommand({ Bucket: bucketName }));
});

test("RustFS multipart: foreground completion verifies bytes, promotes once, and discards the manifest", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const real = await createRealSession(fixture);
    const listed = await raw.send(new ListPartsCommand({
      Bucket: bucketName, Key: real.input.stagingStorageKey, UploadId: real.input.s3UploadId,
    }));
    assert.equal(listed.Parts?.length, 2);
    assert.ok(listed.Parts?.every((part) => part.ChecksumSHA256 === undefined), "RustFS ListParts omits part SHA-256 (G2)");
    assert.deepEqual(listed.Parts?.map((part) => part.ETag), real.parts.map((part) => part.eTag));

    const copies: Array<Readonly<Record<string, unknown>>> = [];
    const client = privateClient([], (name, input) => {
      if (name === "CopyObjectCommand") copies.push(input as Readonly<Record<string, unknown>>);
    });
    const result = await completeThroughApplicationBoundary(real, client);
    assert.equal(result.applied, true);
    assert.equal(await sessionState(real), "completed");
    assert.equal(await readObjectSha256(real.input.blobStorageKey), real.input.sha256);
    assert.equal(copies.length, 1, "exactly one promotion copy, no normalizing self-copy");
    assert.equal(copies[0]?.Key, real.input.blobStorageKey);
    assert.equal(typeof copies[0]?.CopySourceIfMatch, "string", "promotion is fenced on the verified staging ETag");

    const stored = await fixture.ownerPool.query(
      "SELECT 1 FROM content.media_multipart_completed_parts_manifests WHERE media_upload_session_id = $1",
      [real.input.sessionId],
    );
    assert.equal(stored.rows.length, 0);

    // Replay of the same completion does not copy again.
    const replayCopies: Array<unknown> = [];
    const replay = await completeThroughApplicationBoundary(real, privateClient([], (name) => {
      if (name === "CopyObjectCommand") replayCopies.push(name);
    }));
    assert.equal(replay.applied, false);
    assert.equal(replayCopies.length, 0);
  });
});

test("RustFS multipart: scheduled recovery after the writer commit uses the manifest", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const real = await createRealSession(fixture);
    const writer = await loseForegroundAfterWriterCommit(real);
    const manifest = createCompletedPartsManifest(real.parts);
    const stored = await fixture.ownerPool.query<{ manifest: string }>(
      "SELECT manifest FROM content.media_multipart_completed_parts_manifests WHERE attempt_token = $1",
      [writer.attemptToken],
    );
    assert.deepEqual(stored.rows, [{ manifest }]);
    assert.equal(await postgresCompletedPartsManifestStore.read(writer.attemptToken, writer.reservationToken), null);
    assert.equal(sha256Hex(Buffer.from(manifest, "utf8")), writer.completedPartsFingerprint);
    assert.equal(await objectExists(real.input.stagingStorageKey), false);
    const open = await raw.send(new ListMultipartUploadsCommand({ Bucket: bucketName }));
    assert.ok(open.Uploads?.some((upload) => upload.UploadId === real.input.s3UploadId));
    const runScheduled = () => runMultipartCompletionScheduledWorkloads({
      invocationId: randomUUID(),
      deadlineAtMs: Date.now() + 30_000,
      observationScope: applicationObservationScope(real.input),
      signal: new AbortController().signal,
    });
    assert.equal((await runScheduled()).claimed, 0);
    assert.equal(await sessionState(real), "completing");
    await expireForegroundWriter(fixture, writer.attemptToken);

    const run = await runScheduled();
    assert.equal(run.claimed, 1);
    assert.equal(run.applied, 1, JSON.stringify(run.results));
    assert.equal(run.results[0]?.attemptToken, writer.attemptToken);
    assert.equal(await sessionState(real), "completed");
    assert.equal(await readObjectSha256(real.input.blobStorageKey), real.input.sha256);
    assert.equal((await fixture.ownerPool.query(
      "SELECT 1 FROM content.media_multipart_completed_parts_manifests WHERE attempt_token = $1",
      [writer.attemptToken],
    )).rows.length, 0);

    assert.equal((await runScheduled()).claimed, 0);
  });
});

test("RustFS multipart: scheduled recovery yields to a foreground takeover holding the writer locks", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const real = await createRealSession(fixture);
    const writer = await loseForegroundAfterWriterCommit(real);
    await expireForegroundWriter(fixture, writer.attemptToken);

    const copies: Array<unknown> = [];
    const storage = privateClient([], (name, input) => {
      if (name === "CopyObjectCommand") copies.push(input);
    });
    const holder = await fixture.ownerPool.connect();
    let foreground: ReturnType<typeof completeThroughApplicationBoundary> | undefined;
    try {
      const holderPid = (await holder.query<{ pid: number }>("SELECT pg_catalog.pg_backend_pid() AS pid")).rows[0].pid;
      await holder.query("BEGIN");
      await holder.query(
        "SELECT 1 FROM content.media_upload_sessions WHERE media_upload_session_id = $1 FOR UPDATE",
        [real.input.sessionId],
      );
      foreground = completeThroughApplicationBoundary(real, storage);
      void foreground.catch(noop);
      const waitDeadlineAtMs = Date.now() + 2_000;
      let waiting = false;
      while (!waiting && Date.now() < waitDeadlineAtMs) {
        const observed = await fixture.ownerPool.query<{ waiting: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_catalog.pg_stat_activity AS activity
             WHERE activity.usename = 'backend_app'
               AND activity.query LIKE '%begin_media_upload_session_completion_attempt_at_lease_target_with_owner%'
               AND $1 = ANY(pg_catalog.pg_blocking_pids(activity.pid))
           ) AS waiting`,
          [holderPid],
        );
        waiting = observed.rows[0]?.waiting === true;
        if (!waiting) await wait(10);
      }
      assert.equal(waiting, true, "foreground retry reached the session lock");
      assert.equal(await claimExpiredForegroundMultipartCompletionReconciliation({
        leaseOwner: `rustfs-it-${randomUUID()}`,
        leaseDurationMs: 60_000,
        deadlineAtMs: Date.now() + 1_000,
      }), undefined);
    } finally {
      try {
        await holder.query("ROLLBACK");
      } finally {
        holder.release();
      }
      if (foreground !== undefined) await Promise.allSettled([foreground]);
    }

    assert.equal((await foreground)?.applied, true);
    assert.equal(copies.length, 1);
    assert.equal(await readObjectSha256(real.input.blobStorageKey), real.input.sha256);
    assert.deepEqual((await fixture.ownerPool.query(
      `SELECT state, reconciliation_state FROM content.media_blob_writer_attempts
       WHERE attempt_token = $1`,
      [writer.attemptToken],
    )).rows, [{ state: "expired", reconciliation_state: null }]);
  });
});

test("RustFS multipart: one scheduled slice serves expired writers and a full ordinary queue", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const queued: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const real = await createRealSession(fixture);
      queued.push((await loseForegroundBeforePromotion(real)).attemptToken);
    }

    const crashed: Array<{ real: RealSession; writer: MultipartMediaBlobWriterAttemptExactInput }> = [];
    for (let index = 0; index < 3; index += 1) {
      const real = await createRealSession(fixture);
      const writer = await loseForegroundAfterWriterCommit(real);
      await expireForegroundWriter(fixture, writer.attemptToken);
      crashed.push({ real, writer });
    }
    const runScheduled = () => runMultipartCompletionScheduledWorkloads({
      invocationId: randomUUID(),
      deadlineAtMs: Date.now() + 30_000,
      observationScope: applicationObservationScope(crashed[0]!.real.input),
      signal: new AbortController().signal,
    });

    const first = await runScheduled();
    assert.equal(first.applied, 5, JSON.stringify(first.results));
    const firstStartedWithForeground = first.results[0]?.attemptToken === crashed[0]!.writer.attemptToken;
    assert.deepEqual(first.results.map((job) => job.attemptToken), [
      ...(firstStartedWithForeground
        ? [crashed[0]!.writer.attemptToken, queued[0]]
        : [queued[0], crashed[0]!.writer.attemptToken]),
      ...queued.slice(1, 4),
    ]);

    const second = await runScheduled();
    assert.equal(second.applied, 3, JSON.stringify(second.results));
    assert.deepEqual(second.results.map((job) => job.attemptToken), [
      ...(firstStartedWithForeground
        ? [queued[4], crashed[1]!.writer.attemptToken]
        : [crashed[1]!.writer.attemptToken, queued[4]]),
      crashed[2]!.writer.attemptToken,
    ]);
    for (const { real } of crashed) {
      assert.equal(await sessionState(real), "completed");
      assert.equal(await readObjectSha256(real.input.blobStorageKey), real.input.sha256);
    }
  });
});

test("RustFS multipart: the other queue starts after a job uses the entire prior invocation", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const queued: string[] = [];
    const foreground: string[] = [];
    const expiredSession = await createRealSession(fixture);
    for (const real of [expiredSession, await createRealSession(fixture)]) {
      const writer = await loseForegroundAfterWriterCommit(real);
      await expireForegroundWriter(fixture, writer.attemptToken);
      foreground.push(writer.attemptToken);
      const queuedSession = await createRealSession(fixture);
      queued.push((await loseForegroundBeforePromotion(queuedSession)).attemptToken);
    }
    const runScheduled = (signal: AbortSignal) => runMultipartCompletionScheduledWorkloads({
      invocationId: randomUUID(),
      deadlineAtMs: Date.now() + 30_000,
      observationScope: applicationObservationScope(expiredSession.input),
      signal,
    });
    const deadline = new AbortController();
    const client = getMediaAssetsS3Client();
    const hook = "multipart-test-invocation-deadline";
    client.middlewareStack.add(() => async () => {
      const error = new Error("Scheduled job reached its invocation deadline");
      deadline.abort(error);
      throw error;
    }, { step: "initialize", name: hook });
    let first: Awaited<ReturnType<typeof runScheduled>>;
    try {
      first = await runScheduled(deadline.signal);
    } finally {
      client.middlewareStack.remove(hook);
    }
    assert.equal(first.claimed, 1);
    assert.equal(first.interrupted, 1);
    const firstAttempt = first.results[0]?.attemptToken;
    assert.ok(firstAttempt === foreground[0] || firstAttempt === queued[0]);

    const second = await runScheduled(new AbortController().signal);
    assert.equal(second.results[0]?.attemptToken, firstAttempt === foreground[0] ? queued[0] : foreground[0]);
    assert.equal(second.results[0]?.outcome, "applied");
  });
});

test("RustFS multipart: bounded reclaim advances past contention and releases unsuccessful locks", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const recoveryCandidates: Array<{ real: RealSession; writer: MultipartMediaBlobWriterAttemptExactInput }> = [];
    for (let index = 0; index < 9; index += 1) {
      const real = await createRealSession(fixture);
      const writer = await loseForegroundAfterWriterCommit(real);
      recoveryCandidates.push({ real, writer });
    }
    await fixture.ownerPool.query(
      `UPDATE content.media_blob_writer_attempts AS attempts
       SET lease_expires_at = pg_catalog.statement_timestamp() - interval '1 minute'
         + candidate.position * interval '1 millisecond'
       FROM unnest($1::uuid[]) WITH ORDINALITY AS candidate(attempt_token, position)
       WHERE attempts.attempt_token = candidate.attempt_token`,
      [recoveryCandidates.map(({ writer }) => writer.attemptToken)],
    );
    const first = recoveryCandidates[0]!;
    const ninth = recoveryCandidates[8]!;
    const assetLockKey = "pg_catalog.hashtextextended('multipart-asset:' || $1::text || ':' || $2::text, 4::bigint)";
    const claim = () => claimExpiredForegroundMultipartCompletionReconciliation({
      leaseOwner: `rustfs-it-${randomUUID()}`,
      leaseDurationMs: 60_000,
      deadlineAtMs: Date.now() + 2_000,
    });
    const holder = await fixture.ownerPool.connect();
    try {
      await holder.query("BEGIN");
      // The first candidate can lock its session and attempt before the reservation is contended.
      await holder.query(
        "SELECT 1 FROM content.media_blob_writer_reservations WHERE reservation_token = $1 FOR UPDATE",
        [first.writer.reservationToken],
      );
      for (const { real } of recoveryCandidates.slice(1, 8)) {
        await holder.query(`SELECT pg_catalog.pg_advisory_xact_lock(${assetLockKey})`, [
          real.input.workspaceId, real.input.mediaAssetId,
        ]);
      }

      const claimant = await fixture.runtimePool.connect();
      try {
        await claimant.query("BEGIN");
        await claimant.query("SET LOCAL statement_timeout = '2s'");
        await claimant.query("SET LOCAL lock_timeout = '500ms'");
        const claimed = await claimant.query(
          "SELECT attempt_token FROM content.claim_expired_foreground_multipart_completion_reconciliation($1, $2)",
          [`rustfs-it-${randomUUID()}`, 60_000],
        );
        assert.deepEqual(claimed.rows, [], "the first claim attempts at most eight candidates");
        assert.deepEqual((await claimant.query("SHOW lock_timeout")).rows, [{ lock_timeout: "500ms" }]);
        const workspaceLock = await fixture.ownerPool.query<{ acquired: boolean }>(
          "SELECT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended($1, 0::bigint)) AS acquired",
          [`${first.real.input.userId}:${first.real.input.workspaceId}`],
        );
        assert.equal(workspaceLock.rows[0]?.acquired, true);
        const assetLock = await fixture.ownerPool.query<{ acquired: boolean }>(
          `SELECT pg_catalog.pg_try_advisory_xact_lock(${assetLockKey}) AS acquired`,
          [first.real.input.workspaceId, first.real.input.mediaAssetId],
        );
        assert.equal(assetLock.rows[0]?.acquired, true);
        await fixture.ownerPool.query(
          "SELECT 1 FROM content.media_upload_sessions WHERE media_upload_session_id = $1 FOR UPDATE NOWAIT",
          [first.real.input.sessionId],
        );
        await fixture.ownerPool.query(
          "SELECT 1 FROM content.media_blob_writer_attempts WHERE attempt_token = $1 FOR UPDATE NOWAIT",
          [first.writer.attemptToken],
        );
        await claimant.query("COMMIT");
      } finally {
        try {
          await claimant.query("ROLLBACK");
        } finally {
          claimant.release();
        }
      }

      const job = await claim();
      assert.equal(job?.attemptToken, ninth.writer.attemptToken);
      assert.ok(job !== undefined);
      const run = await runReconciliationWorker(job);
      assert.equal(run.result.outcome, "applied", JSON.stringify(run.result));
      assert.equal(run.copies.length, 1);
      assert.equal(run.stagingGetIfMatches.length, 1, "one staging read after completing the upload");
      assert.equal(await readObjectSha256(ninth.real.input.blobStorageKey), ninth.real.input.sha256);
      assert.equal(await sessionState(ninth.real), "completed");
      assert.equal(await sessionState(first.real), "completing");
    } finally {
      try {
        await holder.query("ROLLBACK");
      } finally {
        holder.release();
      }
    }
    assert.equal((await claim())?.attemptToken, first.writer.attemptToken, "the next sweep revisits skipped writers");
  });
});

test("RustFS multipart: recovery after process loss before promotion verifies the completed object", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const real = await createRealSession(fixture);
    const writer = await loseForegroundBeforePromotion(real);
    assert.equal(await objectExists(real.input.stagingStorageKey), true);
    assert.equal(await objectExists(real.input.blobStorageKey), false);
    const run = await runReconciliationWorker(await claimReconciliationJob(writer.attemptToken));
    assert.equal(run.result.outcome, "applied", JSON.stringify(run.result));
    assert.ok(run.leaseRenewals > 0, "reconciliation renews its lease");
    assert.equal(run.copies.length, 1);
    assert.equal(typeof run.copies[0]?.CopySourceIfMatch, "string");
    assert.deepEqual(run.stagingGetIfMatches, [run.copies[0]?.CopySourceIfMatch]);
    assert.equal(await sessionState(real), "completed");
    assert.equal(await readObjectSha256(real.input.blobStorageKey), real.input.sha256);
  });
});

test("RustFS multipart: recovery rejects staging bytes replaced after foreground completion", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const real = await createRealSession(fixture);
    const writer = await loseForegroundBeforePromotion(real);
    const staged = await raw.send(new HeadObjectCommand({
      Bucket: bucketName, Key: real.input.stagingStorageKey,
    }));
    const replacement = await raw.send(new PutObjectCommand({
      Bucket: bucketName, Key: real.input.stagingStorageKey,
      Body: randomBytes(real.bytes.byteLength), ContentType: real.input.mimeType, Metadata: staged.Metadata,
    }));
    assert.ok(replacement.ETag);
    assert.notEqual(replacement.ETag, staged.ETag);

    const run = await runReconciliationWorker(await claimReconciliationJob(writer.attemptToken));
    assert.equal(run.result.outcome, "failed");
    assert.equal(run.terminalCode, "MULTIPART_STAGING_OBJECT_MISMATCH");
    assert.deepEqual(run.stagingGetIfMatches, [replacement.ETag]);
    assert.equal(run.copies.length, 0);
    assert.equal(await objectExists(real.input.blobStorageKey), false);
  });
});

test("RustFS multipart: a part overwritten after the fingerprint is refused, nothing promoted", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const real = await createRealSession(fixture);
    const writer = await loseForegroundAfterWriterCommit(real);
    await expireForegroundWriter(fixture, writer.attemptToken);
    const firstJob = await claimExpiredForegroundMultipartCompletionReconciliation({
      leaseOwner: `rustfs-it-${randomUUID()}`,
      leaseDurationMs: 60_000,
      deadlineAtMs: Date.now() + 10_000,
    });
    assert.ok(firstJob !== undefined);
    assert.equal(firstJob.attemptToken, writer.attemptToken);
    const manifest = createCompletedPartsManifest(real.parts);
    assert.equal(await postgresCompletedPartsManifestStore.read(writer.attemptToken, firstJob.leaseToken), manifest);
    assert.equal(await postgresCompletedPartsManifestStore.read(writer.attemptToken, randomUUID()), null);

    const foregroundCommands: Array<string> = [];
    await assert.rejects(
      completeThroughApplicationBoundary(real, privateClient([], (name) => foregroundCommands.push(name))),
      (error: unknown) => error instanceof HttpError
        && error.code === "MEDIA_ASSET_UPLOAD_SESSION_COMPLETION_IN_PROGRESS",
    );
    assert.deepEqual(foregroundCommands, []);

    const expiredLease = await fixture.ownerPool.query(
      `UPDATE content.media_blob_writer_attempts
       SET reconciliation_lease_expires_at = pg_catalog.clock_timestamp()
       WHERE attempt_token = $1 AND reconciliation_lease_token = $2`,
      [writer.attemptToken, firstJob.leaseToken],
    );
    assert.equal(expiredLease.rowCount, 1);
    assert.equal(await postgresCompletedPartsManifestStore.read(writer.attemptToken, firstJob.leaseToken), null);
    const job = await claimReconciliationJob(writer.attemptToken);
    assert.notEqual(job.leaseToken, firstJob.leaseToken);
    assert.equal(await postgresCompletedPartsManifestStore.read(writer.attemptToken, firstJob.leaseToken), null);
    assert.equal(await postgresCompletedPartsManifestStore.read(writer.attemptToken, job.leaseToken), manifest);

    // Same size, different bytes: a new ETag for part 1 after the manifest was recorded.
    const replaced = await uploadPart(real.input, 1, randomBytes(partSizeBytes));
    assert.notEqual(replaced.eTag, real.parts[0]?.eTag);
    const run = await runReconciliationWorker(job);
    assert.equal(run.result.outcome, "failed");
    assert.equal(run.terminalCode, "MULTIPART_PARTS_FINGERPRINT_MISMATCH");
    assert.equal(run.result.errorCode, "MULTIPART_PARTS_FINGERPRINT_MISMATCH");
    assert.equal(run.copies.length, 0);
    assert.equal(await objectExists(real.input.stagingStorageKey), false);
    assert.equal(await objectExists(real.input.blobStorageKey), false);
    assert.equal((await fixture.ownerPool.query(
      "SELECT 1 FROM content.media_multipart_completed_parts_manifests WHERE attempt_token = $1",
      [writer.attemptToken],
    )).rows.length, 0);
  });
});

test("RustFS multipart: foreground with a stale part ETag never promotes", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const real = await createRealSession(fixture);
    // The client declares the original parts but part 1 is overwritten before completion.
    await uploadPart(real.input, 1, randomBytes(partSizeBytes));
    await assert.rejects(completeThroughApplicationBoundary(real, privateClient()));
    assert.equal(await objectExists(real.input.blobStorageKey), false);
    assert.notEqual(await sessionState(real), "completed");
  });
});

test("RustFS multipart: invalid proof, size, and hash are refused before promotion", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const wrongProof = await createRealSession(fixture, { proofLastOperationId: randomUUID() });
    await assert.rejects(
      completeThroughApplicationBoundary(wrongProof, privateClient()),
      (error: unknown) => error instanceof HttpError && error.code === "MEDIA_ASSET_UPLOAD_PROOF_MISMATCH",
    );
    assert.equal(await objectExists(wrongProof.input.blobStorageKey), false);

    // Declared SHA-256 (and signed proof) differ from the bytes; the part checksums are honest.
    const wrongHash = await createRealSession(fixture, { declaredSha256: sha256Hex(randomBytes(32)) });
    await assert.rejects(
      completeThroughApplicationBoundary(wrongHash, privateClient()),
      (error: unknown) => error instanceof HttpError && error.statusCode === 409,
    );
    assert.equal(await objectExists(wrongHash.input.blobStorageKey), false);
    assert.notEqual(await sessionState(wrongHash), "completed");

    const wrongSize = await createRealSession(fixture, { declaredSizeBytes: partSizeBytes + 4_320 });
    await assert.rejects(
      completeThroughApplicationBoundary(wrongSize, privateClient()),
      (error: unknown) => error instanceof HttpError && error.code === "MEDIA_ASSET_UPLOAD_MISMATCH",
    );
    assert.equal(await objectExists(wrongSize.input.blobStorageKey), false);
  });
});

test("RustFS multipart: staging replaced between verification and promotion is not promoted", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const real = await createRealSession(fixture);
    const staged = await raw.send(new HeadObjectCommand({ Bucket: bucketName, Key: real.input.stagingStorageKey })).catch(() => null);
    assert.equal(staged, null);
    let replaced = false;
    const client = privateClient([], noop);
    client.middlewareStack.add(
      (next, context) => async (args) => {
        const commandInput = args.input as Readonly<{ Key?: string }>;
        if (!replaced && context.commandName === "CopyObjectCommand" && commandInput.Key === real.input.blobStorageKey) {
          replaced = true;
          const head = await raw.send(new HeadObjectCommand({ Bucket: bucketName, Key: real.input.stagingStorageKey }));
          // Same proof metadata and length, other bytes: only the ETag fence can tell.
          await raw.send(new PutObjectCommand({
            Bucket: bucketName, Key: real.input.stagingStorageKey, Body: randomBytes(real.bytes.byteLength),
            ContentType: real.input.mimeType, Metadata: head.Metadata,
          }));
        }
        return next(args);
      },
      { step: "initialize", name: "replace-staging-before-promotion" },
    );
    await assert.rejects(completeThroughApplicationBoundary(real, client));
    assert.equal(replaced, true);
    assert.equal(await objectExists(real.input.blobStorageKey), false);
  });
});

test("RustFS multipart: a wrong pre-existing blob is never accepted", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const real = await createRealSession(fixture);
    await raw.send(new PutObjectCommand({
      Bucket: bucketName, Key: real.input.blobStorageKey, Body: randomBytes(real.bytes.byteLength),
      ContentType: real.input.mimeType, Metadata: { "flashcards-sha256": real.input.sha256 },
    }));
    const writer = await loseForegroundBeforePromotion(real);
    const run = await runReconciliationWorker(await claimReconciliationJob(writer.attemptToken));
    assert.equal(run.result.outcome, "failed");
    assert.equal(run.terminalCode, "MULTIPART_BLOB_OBJECT_MISMATCH");
    assert.equal(run.copies.length, 0);
    assert.notEqual(await sessionState(real), "completed");
  });
});

test("RustFS multipart: absent manifest and absent upload fail closed", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const real = await createRealSession(fixture);
    const baseInput = {
      attemptToken: randomUUID(),
      leaseToken: randomUUID(),
      workspaceId: real.input.workspaceId,
      mediaAssetId: real.input.mediaAssetId,
      stagingStorageKey: real.input.stagingStorageKey,
      blobStorageKey: real.input.blobStorageKey,
      s3UploadId: real.input.s3UploadId,
      mimeType: real.input.mimeType,
      sizeBytes: real.input.sizeBytes,
      sha256: real.input.sha256,
      lastOperationId: real.input.lastOperationId,
      partCount: 2,
      completedPartsFingerprint: createMediaAssetUploadSessionCompletedPartsFingerprint(real.parts),
      renewLease: async () => {},
      signal: new AbortController().signal,
      observationScope: applicationObservationScope(real.input),
    };
    await assert.rejects(
      reconcileMultipartMediaAssetUploadWithDependencies(baseInput, storageDependencies(privateClient())),
      (error: unknown) => error instanceof MultipartCompletionReconciliationStorageTerminalError
        && error.code === "MULTIPART_PARTS_INVALID",
    );
    await assert.rejects(
      reconcileMultipartMediaAssetUploadWithDependencies(baseInput, {
        s3Client: privateClient(), getMediaAssetsStorageConfigFn: getMediaAssetsStorageConfig,
      }),
      (error: unknown) => error instanceof MultipartCompletionReconciliationStorageTerminalError
        && error.code === "S3_REQUEST_REJECTED",
    );
    assert.equal(await objectExists(real.input.stagingStorageKey), false);
    await assert.rejects(
      reconcileMultipartMediaAssetUploadWithDependencies(
        { ...baseInput, s3UploadId: "missing-upload-id" },
        storageDependencies(privateClient()),
      ),
      (error: unknown) => error instanceof MultipartCompletionReconciliationStorageTerminalError,
    );
    assert.equal(await objectExists(real.input.blobStorageKey), false);
  });
});

test("RustFS multipart: cancellation stops verification without promotion", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const real = await createRealSession(fixture);
    const writer = await loseForegroundBeforePromotion(real);
    const controller = new AbortController();
    const client = privateClient([], (name) => {
      if (name === "GetObjectCommand") controller.abort(new Error("cancelled by test"));
    });
    await assert.rejects(reconcileMultipartMediaAssetUploadWithDependencies({
      attemptToken: writer.attemptToken,
      leaseToken: randomUUID(),
      workspaceId: real.input.workspaceId,
      mediaAssetId: real.input.mediaAssetId,
      stagingStorageKey: real.input.stagingStorageKey,
      blobStorageKey: real.input.blobStorageKey,
      s3UploadId: real.input.s3UploadId,
      mimeType: real.input.mimeType,
      sizeBytes: real.input.sizeBytes,
      sha256: real.input.sha256,
      lastOperationId: real.input.lastOperationId,
      partCount: 2,
      completedPartsFingerprint: writer.completedPartsFingerprint,
      renewLease: async () => {},
      signal: controller.signal,
      observationScope: applicationObservationScope(real.input),
    }, storageDependencies(client)));
    assert.equal(await objectExists(real.input.blobStorageKey), false);
    // The durable job is still there and completes afterwards.
    const run = await runReconciliationWorker(await claimReconciliationJob(writer.attemptToken));
    assert.equal(run.result.outcome, "applied", JSON.stringify(run.result));
  });
});

test("RustFS multipart: an invalid manifest rolls back acquisition and a replay preserves the valid manifest", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const real = await createRealSession(fixture);
    const manifest = createCompletedPartsManifest(real.parts);
    const attemptInput: MultipartMediaBlobWriterAttemptInput = {
      ...real.input,
      attemptToken: randomUUID(),
      completedPartsFingerprint: createMediaAssetUploadSessionCompletedPartsFingerprint(real.parts),
    };
    const readManifest = async () => (await fixture.ownerPool.query<{ manifest: string }>(
      "SELECT manifest FROM content.media_multipart_completed_parts_manifests WHERE attempt_token = $1",
      [attemptInput.attemptToken],
    )).rows;
    const begin = (manifest: string, completedPartsFingerprint: string) =>
      beginMediaAssetUploadSessionCompletionAttemptAtLeaseTargetWithOwner(
        { ...attemptInput, completedPartsFingerprint },
        Date.now() + 60_000,
        manifest,
      );
    const fingerprint = attemptInput.completedPartsFingerprint;
    const wrongManifest = createCompletedPartsManifest(
      real.parts.map((part) => ({ ...part, eTag: '"wrong"' })),
    );
    await assert.rejects(begin(wrongManifest, fingerprint), /does not match the writer attempt/u);
    const repeatedPartNumber = real.parts.map((part) => ({ ...part, partNumber: 2 }));
    await assert.rejects(
      begin(
        createCompletedPartsManifest(repeatedPartNumber),
        createMediaAssetUploadSessionCompletedPartsFingerprint(repeatedPartNumber),
      ),
      /does not match the writer attempt/u,
    );
    assert.equal(await sessionState(real), "active");
    assert.equal((await fixture.ownerPool.query(
      "SELECT 1 FROM content.media_blob_writer_attempts WHERE attempt_token = $1",
      [attemptInput.attemptToken],
    )).rows.length, 0);
    assert.deepEqual(await readManifest(), []);

    assert.equal((await begin(manifest, fingerprint)).status, "acquired");
    assert.equal((await begin(manifest, fingerprint)).status, "replayed");
    await assert.rejects(begin(wrongManifest, fingerprint), /cannot change/u);
    assert.deepEqual(await readManifest(), [{ manifest }]);
    await assert.rejects(
      fixture.ownerPool.query(
        "UPDATE content.media_multipart_completed_parts_manifests SET manifest = manifest WHERE attempt_token = $1",
        [attemptInput.attemptToken],
      ),
      /immutable/u,
    );
    assert.equal(await postgresCompletedPartsManifestStore.read(attemptInput.attemptToken, randomUUID()), null);
    await assert.rejects(
      fixture.runtimePool.query("SELECT * FROM content.media_multipart_completed_parts_manifests"),
      /permission denied/u,
    );
    await assert.rejects(
      fixture.runtimePool.query(
        "INSERT INTO content.media_multipart_completed_parts_manifests (attempt_token, media_upload_session_id, manifest) VALUES ($1, $2, $3)",
        [randomUUID(), real.input.sessionId, manifest],
      ),
      /permission denied/u,
    );
    await fixture.ownerPool.query(
      "DELETE FROM content.media_upload_sessions WHERE media_upload_session_id = $1",
      [real.input.sessionId],
    );
    assert.deepEqual(await readManifest(), []);
  });
});
