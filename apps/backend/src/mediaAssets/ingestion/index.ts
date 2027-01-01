import { createHash, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import {
  applyMediaAssetWithDirectWriterForWorkspace,
  assertExistingMediaBlobMatchesForWorkspace,
  DirectMediaAssetReplayUnconfirmedError,
  replayDirectMediaAssetForWorkspace,
  type DirectMediaAssetApplyHook,
} from "..";
import { resolveAmbientDatabaseCallDeadline } from "../../database/core";
import { DatabaseCommitOutcomeUnknownError } from "../../database/transient";
import {
  createStandaloneDirectImageIngestionRequestTiming,
  directImageIngestionMinimumAcquisitionBudgetMs,
} from "../../server/mediaRequests/directImageIngestionRequestTiming";
import type { BackendObservationScope } from "../../observability/sentry/events";
import { HttpError } from "../../shared/errors";
import {
  beginDirectMediaBlobWriterAttemptWithOwner,
  mediaBlobCleanupDelayMs,
  MediaBlobLifecycleBusyError,
  MediaBlobWriterLeaseDeadlineError,
  MediaBlobWriterOperationDeadlineExpiredError,
  MediaBlobWriterFenceError,
  resolveDirectMediaBlobWriterAttemptAfterAccessRevocation,
  resolveDirectMediaBlobWriterAttemptFailureWithOwner,
  type DirectMediaBlobStorageCapability,
  type DirectMediaBlobWriterAttemptExactInput,
  type DirectMediaBlobWriterAttemptFailureStatus,
  type DirectMediaBlobWriterAttemptInput,
  type DirectMediaBlobWriterAttemptResult,
  type DirectMediaBlobWriterAttemptRevocationStatus,
} from "../blobLifecycle";
import { storeMediaAssetBlobBytesIfAbsent } from "../storage/direct";
import { buildMediaBlobStorageKey } from "../storageKeys";
import {
  imageJpegCardMediaBlobNormalizationVersion,
  mp3MediaAssetMimeType,
  passthroughMediaBlobNormalizationVersion,
  type MediaBlobNormalizationVersion,
  type MediaAsset,
  type MediaAssetIngestionMetadataInput,
  type CompleteMediaAssetUploadInput,
} from "../types";
import {
  assertRemainingBudget,
  createDirectImageIngestionAbortHandle,
  createDirectImageIngestionDeadline,
  createDirectImageIngestionDeadlineError,
  createDirectImageIngestionRequestDeadline,
  directImageIngestionMinimumApplyBudgetMs,
  directImageIngestionMinimumStorageAndApplyBudgetMs,
  directImageIngestionMinimumTerminalizationBudgetMs,
  matchesLocalMediaDatabaseDeadlineExpiry,
  type DirectImageIngestionAbortHandleFactory,
  type DirectImageIngestionDeadline,
  type DirectImageIngestionRequestDeadline,
} from "./deadline";
import {
  normalizeImageBytesForCardUntilDeadline,
  normalizeImageBytesForCardWithExpectedMimeType,
  type NormalizedImageBytes,
  type SupportedImageIngestionMimeType,
} from "./imageNormalization";
import { assertMp3Audio } from "./mp3";

const directImageIngestionLeaseExpiryPaddingMs = 100;

type DirectMediaAssetIngestionInput = Readonly<{
  userId: string;
  workspaceId: string;
  metadata: MediaAssetIngestionMetadataInput;
  observationScope: BackendObservationScope;
  onApply?: DirectMediaAssetApplyHook;
}>;

export type ImageMediaAssetIngestionInput = DirectMediaAssetIngestionInput & Readonly<{ imageBytes: Buffer }>;
type Mp3MediaAssetIngestionInput = DirectMediaAssetIngestionInput & Readonly<{ audioBytes: Buffer }>;
type PreparedDirectMedia = Readonly<{
  bytes: Buffer;
  mimeType: string;
  normalizationVersion: MediaBlobNormalizationVersion;
}>;

export type ImageMediaAssetIngestionResult = Readonly<{
  mediaAsset: MediaAsset;
  applied: boolean;
}>;

type DirectWriterLease = Readonly<{
  leaseExpiresAt: string;
  storageCapability: DirectMediaBlobStorageCapability;
}>;

type DirectWriterStatus =
  | DirectMediaBlobWriterAttemptResult["status"]
  | DirectMediaBlobWriterAttemptFailureStatus
  | DirectMediaBlobWriterAttemptRevocationStatus
  | "ready";

type DirectMediaAssetIngestionDependencies = Readonly<{
  createAttemptTokenFn: () => string;
  createAbortHandleFn: DirectImageIngestionAbortHandleFactory;
  nowFn: () => number;
  waitForWriterLeaseExpiryFn: (
    leaseExpiresAt: string,
    requestDeadlineAtMs: number,
    signal: AbortSignal,
    getRemainingInvocationTimeMs: () => number,
  ) => Promise<void>;
  beginDirectMediaBlobWriterAttemptWithOwnerFn:
    typeof beginDirectMediaBlobWriterAttemptWithOwner;
  resolveDirectMediaBlobWriterAttemptAfterAccessRevocationFn:
    typeof resolveDirectMediaBlobWriterAttemptAfterAccessRevocation;
  resolveDirectMediaBlobWriterAttemptFailureWithOwnerFn:
    typeof resolveDirectMediaBlobWriterAttemptFailureWithOwner;
  assertExistingMediaBlobMatchesForWorkspaceFn: typeof assertExistingMediaBlobMatchesForWorkspace;
  replayDirectMediaAssetForWorkspaceFn:
    typeof replayDirectMediaAssetForWorkspace;
  storeMediaAssetBlobBytesIfAbsentFn: typeof storeMediaAssetBlobBytesIfAbsent;
  applyMediaAssetWithDirectWriterForWorkspaceFn:
    typeof applyMediaAssetWithDirectWriterForWorkspace;
}>;

export type ImageMediaAssetIngestionDependencies = DirectMediaAssetIngestionDependencies & Readonly<{
  normalizeImageBytesForCardFn: (
    inputBytes: Buffer,
    deadlineAtMs: number,
    signal: AbortSignal,
  ) => Promise<NormalizedImageBytes>;
}>;

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function toCompleteMediaAssetUploadInput(
  metadata: MediaAssetIngestionMetadataInput,
  media: PreparedDirectMedia,
): CompleteMediaAssetUploadInput {
  return {
    ...metadata,
    mimeType: media.mimeType,
    sizeBytes: media.bytes.byteLength,
    sha256: sha256Hex(media.bytes),
  };
}

function hasSqlState(error: unknown, sqlState: string): boolean {
  return typeof error === "object" && error !== null && "code" in error
    && error.code === sqlState;
}

async function replayCommitUnknown<Result>(
  operation: () => Promise<Result>,
  requestDeadlineAtMs: number,
  nowFn: () => number,
  getRemainingInvocationTimeMs: () => number,
  options?: Readonly<{ preserveUnconfirmedCommit: true }>,
): Promise<Result> {
  let unconfirmedCommit: DatabaseCommitOutcomeUnknownError | undefined;
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof DatabaseCommitOutcomeUnknownError)) {
        throw unconfirmedCommit ?? error;
      }
      if (options?.preserveUnconfirmedCommit) unconfirmedCommit ??= error;
      try {
        assertRemainingBudget(
          requestDeadlineAtMs,
          directImageIngestionMinimumTerminalizationBudgetMs,
          nowFn(),
          "database_commit_replay",
          getRemainingInvocationTimeMs,
        );
      } catch (budgetError) {
        throw unconfirmedCommit ?? budgetError;
      }
    }
  }
}

async function beginDirectWriter(
  input: DirectMediaBlobWriterAttemptInput,
  deadline: DirectImageIngestionDeadline,
  dependencies: DirectMediaAssetIngestionDependencies,
): Promise<DirectMediaBlobWriterAttemptResult> {
  try {
    assertRemainingBudget(
      deadline.requestDeadlineAtMs,
      0,
      dependencies.nowFn(),
      "before_writer_mutation",
      deadline.getRemainingInvocationTimeMs,
    );
    return await replayCommitUnknown(
      async () => {
        deadline.requestSignal.throwIfAborted();
        return dependencies.beginDirectMediaBlobWriterAttemptWithOwnerFn(input, {
          leaseTargetAt: new Date(deadline.leaseTargetAtMs).toISOString(),
          operationDeadlineAt: deadline.operationDeadlineAt,
        });
      },
      deadline.requestDeadlineAtMs,
      dependencies.nowFn,
      deadline.getRemainingInvocationTimeMs,
      { preserveUnconfirmedCommit: true },
    );
  } catch (error) {
    if (error instanceof DatabaseCommitOutcomeUnknownError) throw error;
    if (error instanceof MediaBlobWriterLeaseDeadlineError) {
      throw createDirectImageIngestionDeadlineError("writer_lease");
    }
    if (!hasSqlState(error, "42501")) throw error;
    throw new HttpError(
      403,
      "Workspace access changed during media ingestion.",
      "WORKSPACE_ACCESS_DENIED",
    );
  }
}

function assertDirectWriterLeaseWithinDeadline(
  lease: DirectWriterLease,
  deadline: DirectImageIngestionDeadline,
): void {
  const leaseExpiresAtMs = Date.parse(lease.leaseExpiresAt);
  if (
    !Number.isFinite(leaseExpiresAtMs)
    || leaseExpiresAtMs <= deadline.operationDeadlineAtMs
    || leaseExpiresAtMs > deadline.leaseTargetAtMs
  ) {
    throw createDirectImageIngestionDeadlineError("writer_lease");
  }
}

async function renewDirectWriterLease(
  input: DirectMediaBlobWriterAttemptInput,
  writer: DirectMediaBlobWriterAttemptExactInput,
  deadline: DirectImageIngestionDeadline,
  dependencies: DirectMediaAssetIngestionDependencies,
): Promise<DirectWriterLease> {
  const renewal = await beginDirectWriter(input, deadline, dependencies);
  if (!("reservationToken" in renewal)) {
    throwDirectAttemptStatus(
      renewal.status,
      "leaseExpiresAt" in renewal ? renewal.leaseExpiresAt : null,
      deadline,
      dependencies.nowFn(),
    );
  }
  if (
    renewal.status !== "replayed"
    || renewal.reservationToken !== writer.reservationToken
    || renewal.normalizationVersion !== writer.normalizationVersion
  ) {
    throw new MediaBlobWriterFenceError("direct_attempt_renewal");
  }
  const lease = {
    leaseExpiresAt: renewal.leaseExpiresAt,
    storageCapability: renewal.storageCapability,
  };
  assertDirectWriterLeaseWithinDeadline(lease, deadline);
  return lease;
}

async function waitForWriterLeaseExpiry(
  leaseExpiresAt: string,
  requestDeadlineAtMs: number,
  signal: AbortSignal,
  getRemainingInvocationTimeMs: () => number,
): Promise<void> {
  const leaseExpiresAtMs = Date.parse(leaseExpiresAt);
  const nowMs = Date.now();
  if (!Number.isFinite(leaseExpiresAtMs)) {
    throw new MediaBlobWriterFenceError("direct_attempt_lease_expiry");
  }
  const waitMs = Math.max(
    directImageIngestionLeaseExpiryPaddingMs,
    leaseExpiresAtMs - nowMs + directImageIngestionLeaseExpiryPaddingMs,
  );
  assertRemainingBudget(
    requestDeadlineAtMs,
    waitMs + directImageIngestionMinimumTerminalizationBudgetMs,
    nowMs,
    "revoked_writer_wait",
    getRemainingInvocationTimeMs,
  );
  try {
    await wait(waitMs, undefined, { signal });
  } catch (error) {
    if (signal.aborted) {
      throw createDirectImageIngestionDeadlineError("revoked_writer_wait");
    }
    throw error;
  }
}

function throwDirectAttemptStatus(
  status: DirectWriterStatus,
  leaseExpiresAt: string | null,
  deadline: DirectImageIngestionDeadline,
  nowMs: number,
): never {
  if (status === "cleanup_claimed") throw new MediaBlobLifecycleBusyError();
  if (status === "access_denied") {
    throw new HttpError(
      403,
      "Workspace access changed during media ingestion.",
      "WORKSPACE_ACCESS_DENIED",
    );
  }
  if (status === "replica_mismatch") {
    throw new HttpError(
      400,
      "lastModifiedByReplicaId must reference a workspace replica accessible to the authenticated user.",
      "MEDIA_ASSET_REPLICA_INVALID",
    );
  }
  if (status === "ready" || status === "access_active") {
    throw new MediaBlobWriterFenceError(`direct_attempt_${status}`);
  }
  if (status === "busy") {
    const leaseExpiresAtMs = leaseExpiresAt === null
      ? Number.NaN
      : Date.parse(leaseExpiresAt);
    if (!Number.isFinite(leaseExpiresAtMs)) {
      throw new MediaBlobWriterFenceError("direct_attempt_busy_lease");
    }
    const retryAfterSeconds = Math.max(
      1,
      Math.min(
        60,
        Math.ceil(
          (Math.min(leaseExpiresAtMs, deadline.requestDeadlineAtMs) - nowMs)
          / 1_000,
        ),
      ),
    );
    throw new HttpError(
      409,
      "Media ingestion is already in progress. Retry after the active writer lease expires.",
      "MEDIA_ASSET_WRITER_BUSY",
      { retryAfterSeconds },
    );
  }
  throw new HttpError(
    409,
    `Media ingestion conflicts with its current writer state. status=${status}`,
    "MEDIA_ASSET_ID_CONFLICT",
  );
}

async function resolveDirectWriterAfterRevocation(
  writer: DirectMediaBlobWriterAttemptExactInput,
  leaseExpiresAt: string,
  deadline: DirectImageIngestionDeadline,
  dependencies: DirectMediaAssetIngestionDependencies,
): Promise<DirectMediaBlobWriterAttemptRevocationStatus> {
  const resolve = (): Promise<DirectMediaBlobWriterAttemptRevocationStatus> =>
    replayCommitUnknown(
      () => dependencies.resolveDirectMediaBlobWriterAttemptAfterAccessRevocationFn(
        writer,
        mediaBlobCleanupDelayMs,
        deadline.requestDeadlineAt,
      ),
      deadline.requestDeadlineAtMs,
      dependencies.nowFn,
      deadline.getRemainingInvocationTimeMs,
    );
  const initialResolution = await resolve();
  if (initialResolution !== "busy") {
    return initialResolution;
  }
  await dependencies.waitForWriterLeaseExpiryFn(
    leaseExpiresAt,
    deadline.requestDeadlineAtMs,
    deadline.requestSignal,
    deadline.getRemainingInvocationTimeMs,
  );
  const replayedResolution = await resolve();
  if (replayedResolution === "busy") {
    throw new MediaBlobWriterFenceError("revoked_writer_busy_after_lease_expiry");
  }
  return replayedResolution;
}

async function resolveDirectWriterFailureWithCurrentAccess(
  writer: DirectMediaBlobWriterAttemptExactInput,
  deadline: DirectImageIngestionDeadline,
  dependencies: DirectMediaAssetIngestionDependencies,
): Promise<DirectMediaBlobWriterAttemptFailureStatus> {
  try {
    return await replayCommitUnknown(
      () => dependencies.resolveDirectMediaBlobWriterAttemptFailureWithOwnerFn(
        writer,
        mediaBlobCleanupDelayMs,
        deadline.requestDeadlineAt,
      ),
      deadline.requestDeadlineAtMs,
      dependencies.nowFn,
      deadline.getRemainingInvocationTimeMs,
    );
  } catch (error) {
    if (hasSqlState(error, "42501")) return "access_denied";
    throw error;
  }
}

async function resolveDirectWriterFailure(
  writer: DirectMediaBlobWriterAttemptExactInput,
  leaseExpiresAt: string,
  deadline: DirectImageIngestionDeadline,
  dependencies: DirectMediaAssetIngestionDependencies,
): Promise<DirectWriterStatus> {
  let resolution = await resolveDirectWriterFailureWithCurrentAccess(
    writer,
    deadline,
    dependencies,
  );
  if (resolution !== "access_denied") return resolution;
  const revokedResolution = await resolveDirectWriterAfterRevocation(
    writer,
    leaseExpiresAt,
    deadline,
    dependencies,
  );
  if (revokedResolution !== "access_active") return revokedResolution;
  resolution = await resolveDirectWriterFailureWithCurrentAccess(
    writer,
    deadline,
    dependencies,
  );
  if (resolution !== "access_denied") return resolution;
  return resolveDirectWriterAfterRevocation(
    writer,
    leaseExpiresAt,
    deadline,
    dependencies,
  );
}

function isReplayedApplyStatus(
  status: DirectWriterStatus,
): status is "already_applied" | "live_applied" | "referenced" | "peer_conflict" {
  return status === "already_applied"
    || status === "live_applied"
    || status === "referenced"
    || status === "peer_conflict";
}

async function ingestDirectMediaAsset(
  input: DirectMediaAssetIngestionInput,
  requestDeadline: DirectImageIngestionRequestDeadline,
  dependencies: DirectMediaAssetIngestionDependencies,
  prepareMedia: () => Promise<PreparedDirectMedia>,
): Promise<ImageMediaAssetIngestionResult> {
  const deadline = createDirectImageIngestionDeadline(
    requestDeadline,
    dependencies.nowFn(),
    dependencies.createAbortHandleFn,
  );
  try {
    assertRemainingBudget(
      requestDeadline.preprocessingDeadlineAtMs,
      0,
      dependencies.nowFn(),
      "before_preprocessing",
      requestDeadline.getRemainingInvocationTimeMs,
    );
    requestDeadline.preprocessingSignal.throwIfAborted();
    const media = await prepareMedia();
    requestDeadline.disposePreprocessing();
    const uploadInput = toCompleteMediaAssetUploadInput(input.metadata, media);
    deadline.requestSignal.throwIfAborted();
    assertRemainingBudget(
      deadline.requestDeadlineAtMs,
      directImageIngestionMinimumAcquisitionBudgetMs,
      dependencies.nowFn(),
      "before_acquisition",
      deadline.getRemainingInvocationTimeMs,
    );
    const attemptInput: DirectMediaBlobWriterAttemptInput = {
      attemptToken: dependencies.createAttemptTokenFn(),
      userId: input.userId,
      workspaceId: input.workspaceId,
      mediaAssetId: uploadInput.mediaAssetId,
      operationId: uploadInput.lastOperationId,
      lastModifiedByReplicaId: uploadInput.lastModifiedByReplicaId,
      sha256: uploadInput.sha256,
      storageKey: buildMediaBlobStorageKey(uploadInput.sha256),
      mimeType: media.mimeType,
      sizeBytes: uploadInput.sizeBytes,
      normalizationVersion: media.normalizationVersion,
      sourceUrl: uploadInput.sourceUrl,
      assetCreatedAt: uploadInput.createdAt,
      clientUpdatedAt: uploadInput.clientUpdatedAt,
    };
    const ambientDeadlineAtMs = resolveAmbientDatabaseCallDeadline();
    let attempt: DirectMediaBlobWriterAttemptResult;
    try {
      attempt = await beginDirectWriter(attemptInput, deadline, dependencies);
    } catch (error) {
      if (
        error instanceof MediaBlobWriterOperationDeadlineExpiredError
        || matchesLocalMediaDatabaseDeadlineExpiry(error, deadline.operationDeadlineAtMs, ambientDeadlineAtMs)
      ) {
        deadline.requestSignal.throwIfAborted();
        throw createDirectImageIngestionDeadlineError("acquisition");
      }
      throw error;
    }
    if (!("reservationToken" in attempt)) {
      if (isReplayedApplyStatus(attempt.status)) {
        return dependencies.replayDirectMediaAssetForWorkspaceFn(
          input.userId,
          input.workspaceId,
          uploadInput,
          attempt.status,
          deadline.requestDeadlineAtMs,
        );
      }
      throwDirectAttemptStatus(
        attempt.status,
        "leaseExpiresAt" in attempt ? attempt.leaseExpiresAt : null,
        deadline,
        dependencies.nowFn(),
      );
    }
    const writer: DirectMediaBlobWriterAttemptExactInput = {
      ...attemptInput,
      reservationToken: attempt.reservationToken,
      normalizationVersion: attempt.normalizationVersion,
    };
    let lease: DirectWriterLease = {
      leaseExpiresAt: attempt.leaseExpiresAt,
      storageCapability: attempt.storageCapability,
    };

    try {
      assertDirectWriterLeaseWithinDeadline(lease, deadline);
      await dependencies.assertExistingMediaBlobMatchesForWorkspaceFn(
        input.userId,
        input.workspaceId,
        uploadInput,
        deadline.operationDeadlineAtMs,
      );
      lease = await renewDirectWriterLease(
        attemptInput,
        writer,
        deadline,
        dependencies,
      );
      assertRemainingBudget(
        deadline.operationDeadlineAtMs,
        directImageIngestionMinimumStorageAndApplyBudgetMs,
        dependencies.nowFn(),
        "before_storage",
        deadline.getRemainingInvocationTimeMs,
      );
      // Cleanup can remove the object while retaining the blob metadata.
      await dependencies.storeMediaAssetBlobBytesIfAbsentFn({
        writer,
        storageCapability: lease.storageCapability,
        signal: deadline.storageSignal,
        workspaceId: input.workspaceId,
        mediaAssetId: uploadInput.mediaAssetId,
        storageKey: attemptInput.storageKey,
        mimeType: media.mimeType,
        sha256: uploadInput.sha256,
        lastOperationId: uploadInput.lastOperationId,
        bytes: media.bytes,
        observationScope: input.observationScope,
      });
      lease = await renewDirectWriterLease(
        attemptInput,
        writer,
        deadline,
        dependencies,
      );
      deadline.requestSignal.throwIfAborted();
      assertRemainingBudget(
        deadline.operationDeadlineAtMs,
        directImageIngestionMinimumApplyBudgetMs,
        dependencies.nowFn(),
        "before_apply",
        deadline.getRemainingInvocationTimeMs,
      );
      return await replayCommitUnknown(
        () => dependencies.applyMediaAssetWithDirectWriterForWorkspaceFn(
          input.userId,
          input.workspaceId,
          uploadInput,
          writer,
          deadline.operationDeadlineAt,
          input.onApply,
        ),
        deadline.requestDeadlineAtMs,
        dependencies.nowFn,
        deadline.getRemainingInvocationTimeMs,
        { preserveUnconfirmedCommit: true },
      );
    } catch (error) {
      if (hasSqlState(error, "P0A01") || hasSqlState(error, "ACCOUNT_SCOPE_CHANGED")) {
        throw error;
      }
      let resolution: DirectWriterStatus;
      try {
        resolution = await resolveDirectWriterFailure(
          writer,
          lease.leaseExpiresAt,
          deadline,
          dependencies,
        );
      } catch (resolutionError) {
        if (error instanceof DatabaseCommitOutcomeUnknownError) {
          throw error;
        }
        if (resolutionError instanceof HttpError) {
          throw resolutionError;
        }
        throw new AggregateError(
          [error, resolutionError],
          "Media asset ingestion failed and exact attempt resolution also failed.",
        );
      }
      if (isReplayedApplyStatus(resolution)) {
        try {
          return await dependencies.replayDirectMediaAssetForWorkspaceFn(
            input.userId,
            input.workspaceId,
            uploadInput,
            resolution,
            deadline.requestDeadlineAtMs,
          );
        } catch (replayError) {
          if (error instanceof DatabaseCommitOutcomeUnknownError) throw error;
          if (!(replayError instanceof DirectMediaAssetReplayUnconfirmedError)) throw replayError;
        }
      }
      if (error instanceof DatabaseCommitOutcomeUnknownError) {
        if (resolution !== "unreferenced") throw error;
        throw new HttpError(
          503,
          "The upload did not save the file. Retry after a short delay.",
          "SERVICE_UNAVAILABLE",
          undefined,
          error,
        );
      }
      if (resolution !== "unreferenced" && resolution !== "referenced") {
        throwDirectAttemptStatus(
          resolution,
          lease.leaseExpiresAt,
          deadline,
          dependencies.nowFn(),
        );
      }
      if (error instanceof MediaBlobWriterOperationDeadlineExpiredError) {
        throw createDirectImageIngestionDeadlineError("storage_and_apply");
      }
      throw error;
    }
  } finally {
    deadline.dispose();
  }
}

export async function ingestImageMediaAsset(
  input: ImageMediaAssetIngestionInput,
): Promise<ImageMediaAssetIngestionResult> {
  const requestDeadline = createDirectImageIngestionRequestDeadline(
    createStandaloneDirectImageIngestionRequestTiming(Date.now()),
  );
  try {
    return await ingestImageMediaAssetWithRequestDeadline(input, requestDeadline);
  } finally {
    requestDeadline.dispose();
  }
}

export function ingestImageMediaAssetWithRequestDeadline(
  input: ImageMediaAssetIngestionInput,
  requestDeadline: DirectImageIngestionRequestDeadline,
): Promise<ImageMediaAssetIngestionResult> {
  return ingestImageMediaAssetWithDependencies(input, requestDeadline, {
    ...directMediaAssetIngestionDependencies,
    normalizeImageBytesForCardFn: normalizeImageBytesForCardUntilDeadline,
  });
}

export function ingestImageMediaAssetWithExpectedMimeType(
  input: ImageMediaAssetIngestionInput,
  expectedMimeType: SupportedImageIngestionMimeType,
  requestDeadline: DirectImageIngestionRequestDeadline,
): Promise<ImageMediaAssetIngestionResult> {
  return ingestImageMediaAssetWithDependencies(input, requestDeadline, {
    ...directMediaAssetIngestionDependencies,
    normalizeImageBytesForCardFn: (bytes, deadlineAtMs, signal) =>
      normalizeImageBytesForCardWithExpectedMimeType(bytes, expectedMimeType, deadlineAtMs, signal),
  });
}

export function ingestImageMediaAssetWithDependencies(
  input: ImageMediaAssetIngestionInput,
  requestDeadline: DirectImageIngestionRequestDeadline,
  dependencies: ImageMediaAssetIngestionDependencies,
): Promise<ImageMediaAssetIngestionResult> {
  return ingestDirectMediaAsset(input, requestDeadline, dependencies, async () => ({
    ...await dependencies.normalizeImageBytesForCardFn(
      input.imageBytes,
      requestDeadline.preprocessingDeadlineAtMs,
      requestDeadline.preprocessingSignal,
    ),
    normalizationVersion: imageJpegCardMediaBlobNormalizationVersion,
  }));
}

export async function ingestMp3MediaAsset(
  input: Mp3MediaAssetIngestionInput,
): Promise<ImageMediaAssetIngestionResult> {
  const requestDeadline = createDirectImageIngestionRequestDeadline(
    createStandaloneDirectImageIngestionRequestTiming(Date.now()),
  );
  try {
    return await ingestDirectMediaAsset(input, requestDeadline, directMediaAssetIngestionDependencies, async () => {
      assertMp3Audio(input.audioBytes);
      return {
        bytes: input.audioBytes,
        mimeType: mp3MediaAssetMimeType,
        normalizationVersion: passthroughMediaBlobNormalizationVersion,
      };
    });
  } finally {
    requestDeadline.dispose();
  }
}

const directMediaAssetIngestionDependencies: DirectMediaAssetIngestionDependencies = {
  createAttemptTokenFn: randomUUID,
  createAbortHandleFn: createDirectImageIngestionAbortHandle,
  nowFn: Date.now,
  waitForWriterLeaseExpiryFn: waitForWriterLeaseExpiry,
  beginDirectMediaBlobWriterAttemptWithOwnerFn: beginDirectMediaBlobWriterAttemptWithOwner,
  resolveDirectMediaBlobWriterAttemptAfterAccessRevocationFn:
    resolveDirectMediaBlobWriterAttemptAfterAccessRevocation,
  resolveDirectMediaBlobWriterAttemptFailureWithOwnerFn:
    resolveDirectMediaBlobWriterAttemptFailureWithOwner,
  assertExistingMediaBlobMatchesForWorkspaceFn: assertExistingMediaBlobMatchesForWorkspace,
  replayDirectMediaAssetForWorkspaceFn: replayDirectMediaAssetForWorkspace,
  storeMediaAssetBlobBytesIfAbsentFn: storeMediaAssetBlobBytesIfAbsent,
  applyMediaAssetWithDirectWriterForWorkspaceFn: applyMediaAssetWithDirectWriterForWorkspace,
};
