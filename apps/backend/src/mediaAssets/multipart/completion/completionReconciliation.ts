import {
  DatabaseDeadlineExceededError,
  type DatabaseExecutor,
} from "../../../database";
import {
  unsafeQueryWithDeadline,
  unsafeTransactionWithDeadline,
} from "../../../database/unsafe";
import {
  DatabaseCommitOutcomeUnknownError,
  isTransientDatabaseError,
  TransientDatabaseHttpError,
} from "../../../database/transient";
import { HttpError } from "../../../shared/errors";
import type {
  BackendObservationScope,
  MultipartCompletionReconciliationStage,
} from "../../../observability/sentry";
import { isLowercaseWorkspaceId } from "../../../workspaces/identity";
import { mediaBlobCleanupDelayMs } from "../../blobLifecycle";
import { isValidMediaAssetLastOperationId } from "../../lastOperationId";
import {
  upsertMediaAssetSnapshotWithBlobNormalizationInExecutor,
} from "../../persistence";
import {
  MultipartCompletionReconciliationStorageTerminalError,
  MultipartCompletionReconciliationStorageTransientError,
  reconcileMultipartMediaAssetUpload,
} from "../../storage";
import { getMediaAssetsStorageProfile } from "../../storage/config";
import {
  buildMediaBlobStorageKey,
  buildMediaMultipartUploadStagingStorageKey,
} from "../../storageKeys";
import {
  mediaBlobNormalizationVersions,
  type MediaAsset,
  type MediaBlobNormalizationVersion,
} from "../../types";

export * from "./completionFailureReports";

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const sha256Pattern = /^[0-9a-f]{64}$/u;
const safeErrorCodePattern = /^[A-Z][A-Z0-9_]{0,63}$/u;
const mimeTypePattern =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/u;
const controlCharacterPattern = /[\u0000-\u001f\u007f-\u009f]/u;
const maximumJobAttempts = 5;
const retryBaseDelayMs = 30_000;
const retryMaximumDelayMs = 15 * 60_000;
const minimumNewJobBudgetMs = 1_000;

export type ClaimedMultipartCompletionReconciliation = Readonly<{
  attemptToken: string;
  reservationToken: string;
  userId: string;
  workspaceId: string;
  sessionId: string;
  mediaAssetId: string;
  replicaId: string;
  lastOperationId: string;
  sha256: string;
  stagingStorageKey: string;
  blobStorageKey: string;
  s3UploadId: string;
  mimeType: string;
  sizeBytes: number;
  partSizeBytes: number;
  partCount: number;
  sourceUrl: string | null;
  assetCreatedAt: string;
  clientUpdatedAt: string;
  sessionExpiresAt: string;
  normalizationVersion: MediaBlobNormalizationVersion;
  completedPartsFingerprint: string;
  retryCount: number;
  leaseToken: string;
  leaseOwner: string;
  leaseExpiresAt: string;
  handedOffAt: string;
  updatedAt: string;
}>;

export type MultipartCompletionReconciliationSafeError = Readonly<{
  code: string;
  message: string;
}>;

export type MultipartCompletionReconciliationJobOutcome =
  | "applied"
  | "ambiguous"
  | "failed"
  | "interrupted"
  | "lease_lost"
  | "rescheduled";

export type MultipartCompletionReconciliationJobResult = Readonly<{
  attemptToken: string;
  workspaceId: string;
  outcome: MultipartCompletionReconciliationJobOutcome;
  retryCount: number;
  errorCode: string | null;
}>;

export type MultipartCompletionReconciliationBatchInput = Readonly<{
  leaseOwner: string;
  leaseDurationMs: number;
  maximumJobs: number;
  deadlineAtMs: number;
  observationScope: BackendObservationScope;
  signal: AbortSignal;
  onAccountScopeChanged?: (failure: MultipartCompletionReconciliationBatchError) => void;
}>;

export type MultipartCompletionReconciliationBatchResult = Readonly<{
  claimed: number;
  applied: number;
  ambiguous: number;
  failed: number;
  interrupted: number;
  leaseLost: number;
  rescheduled: number;
  results: ReadonlyArray<MultipartCompletionReconciliationJobResult>;
}>;

export type MultipartCompletionReconciliationDurableOutcome = Readonly<{
  status: "active" | "applied" | "failed" | "missing";
  errorCode: string | null;
}>;

type ClaimedRow = Readonly<{
  attempt_token: string;
  reservation_token: string;
  writer_kind: string;
  state: string;
  outcome: string | null;
  user_id: string;
  workspace_id: string;
  media_upload_session_id: string | null;
  media_asset_id: string;
  replica_id: string;
  last_operation_id: string | null;
  sha256: string;
  staging_storage_key: string | null;
  blob_storage_key: string;
  s3_upload_id: string | null;
  mime_type: string;
  size_bytes: string | number;
  part_size_bytes: string | number | null;
  part_count: number | null;
  source_url: string | null;
  asset_created_at: Date;
  client_updated_at: Date;
  session_expires_at: Date | null;
  normalization_version: string;
  completed_parts_fingerprint: string | null;
  reconciliation_retry_count: number;
  reconciliation_state: string | null;
  reconciliation_lease_token: string | null;
  reconciliation_lease_owner: string | null;
  reconciliation_lease_expires_at: Date | null;
  reconciliation_handed_off_at: Date | null;
  reconciliation_updated_at: Date | null;
}>;

type StatusRow = Readonly<{ status: string }>;
type RenewalRow = Readonly<{
  renewal_status: string;
  lease_expires_at: Date | null;
}>;
type DurableOutcomeRow = Readonly<{
  reconciliation_status: string;
  reconciliation_error_code: string | null;
}>;
export class MultipartCompletionReconciliationLeaseLostError extends Error {
  readonly code = "MULTIPART_COMPLETION_RECONCILIATION_LEASE_LOST";

  constructor(attemptToken: string) {
    super(
      `Multipart completion reconciliation lease is no longer active. attemptToken=${attemptToken}`,
    );
    this.name = "MultipartCompletionReconciliationLeaseLostError";
  }
}

export class MultipartCompletionReconciliationAccessRevokedError extends Error {
  readonly code = "WORKSPACE_ACCESS_REVOKED";

  constructor(attemptToken: string) {
    super(
      `Multipart completion reconciliation workspace access was revoked. attemptToken=${attemptToken}`,
    );
    this.name = "MultipartCompletionReconciliationAccessRevokedError";
  }
}

export class MultipartCompletionReconciliationStateConflictError extends Error {
  readonly code = "DURABLE_STATE_CONFLICT";

  constructor(attemptToken: string, status: string) {
    super(
      `Multipart completion reconciliation conflicts with durable state. attemptToken=${attemptToken}; status=${status}`,
    );
    this.name = "MultipartCompletionReconciliationStateConflictError";
  }
}

function toSafeInteger(
  value: string | number,
  fieldName: string,
): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (Number.isSafeInteger(parsed) === false) {
    throw new TypeError(`PostgreSQL returned an invalid ${fieldName}.`);
  }
  return parsed;
}

function toIsoString(value: Date | null, fieldName: string): string {
  if (
    value === null
    || value instanceof Date === false
    || Number.isFinite(value.getTime()) === false
  ) {
    throw new TypeError(`PostgreSQL returned an invalid ${fieldName}.`);
  }
  return value.toISOString();
}

function requireUuid(value: string, fieldName: string): void {
  if (uuidPattern.test(value) === false) {
    throw new TypeError(`${fieldName} must be a lowercase UUID.`);
  }
}

function requireWorkspaceId(value: string): void {
  if (isLowercaseWorkspaceId(value) === false) {
    throw new TypeError("workspaceId must be a lowercase UUID.");
  }
}

function requireClaimedJob(
  job: ClaimedMultipartCompletionReconciliation,
): void {
  requireUuid(job.attemptToken, "attemptToken");
  requireUuid(job.reservationToken, "reservationToken");
  requireWorkspaceId(job.workspaceId);
  requireUuid(job.sessionId, "sessionId");
  requireUuid(job.mediaAssetId, "mediaAssetId");
  requireUuid(job.replicaId, "replicaId");
  requireUuid(job.leaseToken, "leaseToken");
  if (
    job.userId !== job.userId.trim()
    || job.userId === ""
    || controlCharacterPattern.test(job.userId)
  ) {
    throw new TypeError(
      "userId must be non-empty, trimmed, and contain no control characters.",
    );
  }
  if (
    job.leaseOwner !== job.leaseOwner.trim()
    || job.leaseOwner.length < 1
    || job.leaseOwner.length > 200
    || controlCharacterPattern.test(job.leaseOwner)
  ) {
    throw new TypeError("leaseOwner is invalid.");
  }
  if (
    isValidMediaAssetLastOperationId(job.lastOperationId) === false
  ) {
    throw new TypeError("lastOperationId is invalid.");
  }
  if (sha256Pattern.test(job.sha256) === false) {
    throw new TypeError("sha256 must be a normalized lowercase SHA-256 digest.");
  }
  if (sha256Pattern.test(job.completedPartsFingerprint) === false) {
    throw new TypeError(
      "completedPartsFingerprint must be a normalized lowercase SHA-256 digest.",
    );
  }
  if (mimeTypePattern.test(job.mimeType) === false) {
    throw new TypeError("mimeType must be a normalized lowercase MIME type.");
  }
  if (
    Number.isSafeInteger(job.sizeBytes) === false
    || job.sizeBytes < 1
    || Number.isSafeInteger(job.partSizeBytes) === false
    || job.partSizeBytes < 1
    || Number.isSafeInteger(job.partCount) === false
    || job.partCount < 1
    || job.partCount > 10_000
    || Number.isSafeInteger(job.retryCount) === false
    || job.retryCount < 0
  ) {
    throw new RangeError("Durable multipart size, part, or retry fields are invalid.");
  }
  if (
    job.stagingStorageKey !== buildMediaMultipartUploadStagingStorageKey(
      job.workspaceId,
      job.mediaAssetId,
      job.sessionId,
    )
    || job.blobStorageKey !== buildMediaBlobStorageKey(job.sha256)
  ) {
    throw new TypeError("Durable multipart storage keys are not deterministic.");
  }
  if (
    job.s3UploadId !== job.s3UploadId.trim()
    || job.s3UploadId === ""
    || controlCharacterPattern.test(job.s3UploadId)
  ) {
    throw new TypeError("s3UploadId is invalid.");
  }
}

function toClaimedJob(row: ClaimedRow): ClaimedMultipartCompletionReconciliation {
  const normalizationVersion = mediaBlobNormalizationVersions.find(
    (candidate) => candidate === row.normalization_version,
  );
  if (
    row.writer_kind !== "multipart_completion"
    || row.state !== "expired"
    || row.outcome !== "stale_attempt"
    || row.reconciliation_state !== "leased"
    ||
    row.media_upload_session_id === null
    || row.last_operation_id === null
    || row.staging_storage_key === null
    || row.s3_upload_id === null
    || row.part_size_bytes === null
    || row.part_count === null
    || row.completed_parts_fingerprint === null
    || row.reconciliation_lease_token === null
    || row.reconciliation_lease_owner === null
    || normalizationVersion === undefined
  ) {
    throw new TypeError(
      `PostgreSQL returned an incomplete claimed multipart reconciliation. attemptToken=${row.attempt_token}`,
    );
  }
  const job: ClaimedMultipartCompletionReconciliation = {
    attemptToken: row.attempt_token,
    reservationToken: row.reservation_token,
    userId: row.user_id,
    workspaceId: row.workspace_id,
    sessionId: row.media_upload_session_id,
    mediaAssetId: row.media_asset_id,
    replicaId: row.replica_id,
    lastOperationId: row.last_operation_id,
    sha256: row.sha256,
    stagingStorageKey: row.staging_storage_key,
    blobStorageKey: row.blob_storage_key,
    s3UploadId: row.s3_upload_id,
    mimeType: row.mime_type,
    sizeBytes: toSafeInteger(row.size_bytes, "size_bytes"),
    partSizeBytes: toSafeInteger(row.part_size_bytes, "part_size_bytes"),
    partCount: row.part_count,
    sourceUrl: row.source_url,
    assetCreatedAt: toIsoString(row.asset_created_at, "asset_created_at"),
    clientUpdatedAt: toIsoString(row.client_updated_at, "client_updated_at"),
    sessionExpiresAt: toIsoString(
      row.session_expires_at,
      "session_expires_at",
    ),
    normalizationVersion,
    completedPartsFingerprint: row.completed_parts_fingerprint,
    retryCount: row.reconciliation_retry_count,
    leaseToken: row.reconciliation_lease_token,
    leaseOwner: row.reconciliation_lease_owner,
    leaseExpiresAt: toIsoString(
      row.reconciliation_lease_expires_at,
      "reconciliation_lease_expires_at",
    ),
    handedOffAt: toIsoString(
      row.reconciliation_handed_off_at,
      "reconciliation_handed_off_at",
    ),
    updatedAt: toIsoString(
      row.reconciliation_updated_at,
      "reconciliation_updated_at",
    ),
  };
  requireClaimedJob(job);
  return job;
}

type MultipartCompletionReconciliationClaimInput = Pick<
  MultipartCompletionReconciliationBatchInput,
  "leaseOwner" | "leaseDurationMs" | "deadlineAtMs"
>;

function validateClaimLease(input: MultipartCompletionReconciliationClaimInput): void {
  if (
    input.leaseOwner !== input.leaseOwner.trim()
    || input.leaseOwner.length < 1
    || input.leaseOwner.length > 200
    || controlCharacterPattern.test(input.leaseOwner)
  ) {
    throw new TypeError(
      "leaseOwner must be 1 to 200 trimmed characters without control characters.",
    );
  }
  if (
    Number.isSafeInteger(input.leaseDurationMs) === false
    || input.leaseDurationMs < 1
    || input.leaseDurationMs > 3_600_000
  ) {
    throw new RangeError("leaseDurationMs must be between 1 and 3600000.");
  }
}

export async function claimMultipartCompletionReconciliations(
  input: MultipartCompletionReconciliationClaimInput & Readonly<{ limit: number }>,
): Promise<ReadonlyArray<ClaimedMultipartCompletionReconciliation>> {
  validateClaimLease(input);
  if (
    Number.isSafeInteger(input.limit) === false
    || input.limit < 1
    || input.limit > 100
  ) {
    throw new RangeError("limit must be between 1 and 100.");
  }
  const result = await unsafeQueryWithDeadline<ClaimedRow>(
    input.deadlineAtMs,
    "SELECT * FROM content.claim_media_upload_session_completion_reconciliations($1, $2, $3)",
    [input.leaseOwner, input.leaseDurationMs, input.limit],
  );
  return result.rows.map(toClaimedJob);
}

export async function claimExpiredForegroundMultipartCompletionReconciliation(
  input: MultipartCompletionReconciliationClaimInput,
): Promise<ClaimedMultipartCompletionReconciliation | undefined> {
  validateClaimLease(input);
  const result = await unsafeQueryWithDeadline<ClaimedRow>(
    input.deadlineAtMs,
    "SELECT * FROM content.claim_expired_foreground_multipart_completion_reconciliation($1, $2)",
    [input.leaseOwner, input.leaseDurationMs],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toClaimedJob(row);
}

export async function renewMultipartCompletionReconciliationLease(
  job: ClaimedMultipartCompletionReconciliation,
  leaseDurationMs: number,
  deadlineAtMs: number,
): Promise<void> {
  requireClaimedJob(job);
  const result = await unsafeQueryWithDeadline<RenewalRow>(
    deadlineAtMs,
    `SELECT renewal_status, lease_expires_at
     FROM content.renew_media_upload_session_completion_reconciliation($1, $2, $3)`,
    [job.attemptToken, job.leaseToken, leaseDurationMs],
  );
  if (result.rows[0]?.renewal_status !== "renewed") {
    throw new MultipartCompletionReconciliationLeaseLostError(job.attemptToken);
  }
}

async function readStatus(
  deadlineAtMs: number,
  text: string,
  params: ReadonlyArray<string | number | Date>,
): Promise<string> {
  const result = await unsafeQueryWithDeadline<StatusRow>(
    deadlineAtMs,
    text,
    params,
  );
  const status = result.rows[0]?.status;
  if (typeof status !== "string" || status === "") {
    throw new TypeError("PostgreSQL returned an invalid reconciliation status.");
  }
  return status;
}

export async function readMultipartCompletionReconciliationOutcome(
  attemptToken: string,
  deadlineAtMs: number,
): Promise<MultipartCompletionReconciliationDurableOutcome> {
  requireUuid(attemptToken, "attemptToken");
  const result = await unsafeQueryWithDeadline<DurableOutcomeRow>(
    deadlineAtMs,
    `SELECT reconciliation_status, reconciliation_error_code
     FROM content.get_media_upload_session_completion_reconciliation_outcome($1)`,
    [attemptToken],
  );
  const row = result.rows[0];
  if (
    row === undefined
    || (
      row.reconciliation_status !== "active"
      && row.reconciliation_status !== "applied"
      && row.reconciliation_status !== "failed"
      && row.reconciliation_status !== "missing"
    )
    || (
      row.reconciliation_status === "failed"
      && (
        row.reconciliation_error_code === null
        || safeErrorCodePattern.test(row.reconciliation_error_code) === false
      )
    )
    || (
      row.reconciliation_status !== "failed"
      && row.reconciliation_error_code !== null
    )
  ) {
    throw new TypeError(
      "PostgreSQL returned an invalid durable reconciliation outcome.",
    );
  }
  return {
    status: row.reconciliation_status,
    errorCode: row.reconciliation_error_code,
  };
}

export async function rescheduleMultipartCompletionReconciliation(
  job: ClaimedMultipartCompletionReconciliation,
  deadlineAtMs: number,
  nextAttemptAt: Date,
  error: MultipartCompletionReconciliationSafeError,
): Promise<void> {
  const status = await readStatus(
    deadlineAtMs,
    `SELECT content.reschedule_media_upload_session_completion_reconciliation(
       $1, $2, $3, $4, $5
     ) AS status`,
    [
      job.attemptToken,
      job.leaseToken,
      nextAttemptAt,
      error.code,
      error.message,
    ],
  );
  if (status === "rescheduled") return;
  throw new MultipartCompletionReconciliationLeaseLostError(job.attemptToken);
}

export async function failMultipartCompletionReconciliation(
  job: ClaimedMultipartCompletionReconciliation,
  deadlineAtMs: number,
  error: MultipartCompletionReconciliationSafeError,
): Promise<"applied" | "failed"> {
  const status = await readStatus(
    deadlineAtMs,
    `SELECT content.fail_media_upload_session_completion_reconciliation(
       $1, $2, $3, $4, $5
     ) AS status`,
    [
      job.attemptToken,
      job.leaseToken,
      error.code,
      error.message,
      mediaBlobCleanupDelayMs,
    ],
  );
  if (status === "applied" || status === "failed") return status;
  throw new MultipartCompletionReconciliationLeaseLostError(job.attemptToken);
}

function assertPersistedMediaIdentity(
  mediaAsset: MediaAsset,
  job: ClaimedMultipartCompletionReconciliation,
): void {
  if (
    mediaAsset.mediaAssetId !== job.mediaAssetId
    || mediaAsset.workspaceId !== job.workspaceId
    || mediaAsset.mimeType !== job.mimeType
    || mediaAsset.sizeBytes !== job.sizeBytes
    || mediaAsset.sha256 !== job.sha256
    || mediaAsset.sourceUrl !== job.sourceUrl
    || mediaAsset.createdAt !== job.assetCreatedAt
    || mediaAsset.clientUpdatedAt !== job.clientUpdatedAt
    || mediaAsset.lastModifiedByReplicaId !== job.replicaId
    || mediaAsset.lastOperationId !== job.lastOperationId
    || mediaAsset.deletedAt !== null
  ) {
    throw new MultipartCompletionReconciliationStateConflictError(
      job.attemptToken,
      "media_asset_identity_conflict",
    );
  }
}

async function applyMultipartCompletionReconciliationInExecutor(
  executor: DatabaseExecutor,
  job: ClaimedMultipartCompletionReconciliation,
): Promise<"applied" | "already_applied"> {
  const scopeResult = await executor.query<StatusRow>(
    `SELECT content.apply_media_upload_session_completion_reconciliation_scope(
       $1, $2
     ) AS status`,
    [job.attemptToken, job.leaseToken],
  );
  const scopeStatus = scopeResult.rows[0]?.status;
  if (scopeStatus === "applied") return "already_applied";
  if (scopeStatus === "access_revoked" || scopeStatus === "replica_revoked") {
    throw new MultipartCompletionReconciliationAccessRevokedError(
      job.attemptToken,
    );
  }
  if (scopeStatus === "lease_lost" || scopeStatus === "failed") {
    throw new MultipartCompletionReconciliationLeaseLostError(job.attemptToken);
  }
  if (scopeStatus !== "scoped") {
    throw new MultipartCompletionReconciliationStateConflictError(
      job.attemptToken,
      scopeStatus ?? "missing",
    );
  }

  const result = await upsertMediaAssetSnapshotWithBlobNormalizationInExecutor(
    executor,
    job.workspaceId,
    {
      mediaAssetId: job.mediaAssetId,
      mimeType: job.mimeType,
      sizeBytes: job.sizeBytes,
      sha256: job.sha256,
      sourceUrl: job.sourceUrl,
      createdAt: job.assetCreatedAt,
      deletedAt: null,
    },
    {
      clientUpdatedAt: job.clientUpdatedAt,
      lastModifiedByReplicaId: job.replicaId,
      lastOperationId: job.lastOperationId,
    },
    job.normalizationVersion,
  );
  assertPersistedMediaIdentity(result.mediaAsset, job);

  const finishResult = await executor.query<StatusRow>(
    `SELECT content.finish_media_upload_session_completion_reconciliation(
       $1, $2, $3
     ) AS status`,
    [job.attemptToken, job.leaseToken, mediaBlobCleanupDelayMs],
  );
  const finishStatus = finishResult.rows[0]?.status;
  if (finishStatus === "applied" || finishStatus === "already_applied") {
    return finishStatus;
  }
  if (finishStatus === "lease_lost" || finishStatus === "failed") {
    throw new MultipartCompletionReconciliationLeaseLostError(job.attemptToken);
  }
  if (finishStatus === "access_revoked") {
    throw new MultipartCompletionReconciliationAccessRevokedError(
      job.attemptToken,
    );
  }
  throw new MultipartCompletionReconciliationStateConflictError(
    job.attemptToken,
    finishStatus ?? "missing",
  );
}

export async function applyMultipartCompletionReconciliation(
  job: ClaimedMultipartCompletionReconciliation,
  deadlineAtMs: number,
): Promise<"applied" | "already_applied"> {
  requireClaimedJob(job);
  return unsafeTransactionWithDeadline(
    deadlineAtMs,
    async (executor) => applyMultipartCompletionReconciliationInExecutor(
      executor,
      job,
    ),
  );
}

export type MultipartCompletionReconciliationProcessorDependencies = Readonly<{
  claimJobsFn: typeof claimMultipartCompletionReconciliations;
  claimExpiredForegroundJobFn?: typeof claimExpiredForegroundMultipartCompletionReconciliation;
  reconcileStorageFn: typeof reconcileMultipartMediaAssetUpload;
  renewLeaseFn: typeof renewMultipartCompletionReconciliationLease;
  applyJobFn: typeof applyMultipartCompletionReconciliation;
  rescheduleJobFn: typeof rescheduleMultipartCompletionReconciliation;
  failJobFn: typeof failMultipartCompletionReconciliation;
  readJobOutcomeFn: typeof readMultipartCompletionReconciliationOutcome;
  nowFn: () => number;
}>;

function result(
  job: ClaimedMultipartCompletionReconciliation,
  outcome: MultipartCompletionReconciliationJobOutcome,
  errorCode: string | null,
): MultipartCompletionReconciliationJobResult {
  return {
    attemptToken: job.attemptToken,
    workspaceId: job.workspaceId,
    outcome,
    retryCount: job.retryCount,
    errorCode,
  };
}

function terminalError(
  error: unknown,
): MultipartCompletionReconciliationSafeError | null {
  if (error instanceof MultipartCompletionReconciliationStorageTerminalError) {
    return { code: error.code, message: error.safeMessage };
  }
  if (error instanceof MultipartCompletionReconciliationAccessRevokedError) {
    return {
      code: error.code,
      message: "Workspace or replica access was revoked before multipart completion finished.",
    };
  }
  if (error instanceof MultipartCompletionReconciliationStateConflictError) {
    return {
      code: "DURABLE_STATE_CONFLICT",
      message: "Durable multipart completion conflicts with current media state.",
    };
  }
  return null;
}

function isTransientFailure(error: unknown): boolean {
  return error instanceof MultipartCompletionReconciliationStorageTransientError
    || error instanceof TransientDatabaseHttpError
    || isTransientDatabaseError(error);
}

function retryError(
  error: unknown,
): MultipartCompletionReconciliationSafeError {
  if (error instanceof MultipartCompletionReconciliationStorageTransientError) {
    return { code: error.code, message: error.safeMessage };
  }
  return {
    code: "DATABASE_TRANSIENT",
    message: "PostgreSQL is temporarily unavailable.",
  };
}

function calculateRetryAt(
  job: ClaimedMultipartCompletionReconciliation,
  nowMs: number,
): Date {
  const delayMs = Math.min(
    retryBaseDelayMs * (2 ** job.retryCount),
    retryMaximumDelayMs,
  );
  return new Date(nowMs + delayMs);
}

async function resolveUnknownFailureTransition(
  job: ClaimedMultipartCompletionReconciliation,
  input: MultipartCompletionReconciliationBatchInput,
  dependencies: MultipartCompletionReconciliationProcessorDependencies,
): Promise<MultipartCompletionReconciliationJobResult> {
  try {
    const durableOutcome = await dependencies.readJobOutcomeFn(
      job.attemptToken,
      input.deadlineAtMs,
    );
    if (durableOutcome.status === "applied") {
      return result(job, "applied", null);
    }
    if (durableOutcome.status === "failed") {
      return result(job, "failed", durableOutcome.errorCode);
    }
    return result(job, "ambiguous", "DATABASE_COMMIT_OUTCOME_UNKNOWN");
  } catch (resolutionError) {
    if (
      input.signal.aborted
      || resolutionError instanceof DatabaseDeadlineExceededError
    ) {
      return result(job, "interrupted", "WORKER_DEADLINE");
    }
    if (
      resolutionError instanceof DatabaseCommitOutcomeUnknownError
      || resolutionError instanceof TransientDatabaseHttpError
      || isTransientDatabaseError(resolutionError)
    ) {
      return result(job, "ambiguous", "DATABASE_COMMIT_OUTCOME_UNKNOWN");
    }
    throw resolutionError;
  }
}

function settledFailureResult(
  job: ClaimedMultipartCompletionReconciliation,
  failureOutcome: "applied" | "failed",
  error: MultipartCompletionReconciliationSafeError,
): MultipartCompletionReconciliationJobResult {
  return result(
    job,
    failureOutcome === "applied" ? "applied" : "failed",
    failureOutcome === "applied" ? null : error.code,
  );
}

function knownFailureTransitionErrorResult(
  job: ClaimedMultipartCompletionReconciliation,
  input: MultipartCompletionReconciliationBatchInput,
  transitionError: unknown,
): MultipartCompletionReconciliationJobResult | null {
  if (transitionError instanceof HttpError && transitionError.code === "ACCOUNT_SCOPE_CHANGED") {
    throw transitionError;
  }
  if (
    transitionError instanceof MultipartCompletionReconciliationLeaseLostError
  ) {
    return result(job, "lease_lost", null);
  }
  if (
    input.signal.aborted
    || transitionError instanceof DatabaseDeadlineExceededError
  ) {
    return result(job, "interrupted", "WORKER_DEADLINE");
  }
  return null;
}

async function settleTerminalFailure(
  job: ClaimedMultipartCompletionReconciliation,
  input: MultipartCompletionReconciliationBatchInput,
  dependencies: MultipartCompletionReconciliationProcessorDependencies,
  error: MultipartCompletionReconciliationSafeError,
): Promise<MultipartCompletionReconciliationJobResult> {
  try {
    const failureOutcome = await dependencies.failJobFn(
      job,
      input.deadlineAtMs,
      error,
    );
    return settledFailureResult(job, failureOutcome, error);
  } catch (transitionError) {
    const knownResult = knownFailureTransitionErrorResult(
      job,
      input,
      transitionError,
    );
    if (knownResult !== null) return knownResult;
    if (transitionError instanceof DatabaseCommitOutcomeUnknownError) {
      return resolveUnknownFailureTransition(
        job,
        input,
        dependencies,
      );
    }
    throw transitionError;
  }
}

async function settleTransientFailure(
  job: ClaimedMultipartCompletionReconciliation,
  input: MultipartCompletionReconciliationBatchInput,
  dependencies: MultipartCompletionReconciliationProcessorDependencies,
  error: MultipartCompletionReconciliationSafeError,
): Promise<MultipartCompletionReconciliationJobResult> {
  if (job.retryCount >= maximumJobAttempts - 1) {
    return settleTerminalFailure(
      job,
      input,
      dependencies,
      {
        code: "RETRY_EXHAUSTED",
        message:
          "Multipart completion reconciliation exhausted its transient retry budget.",
      },
    );
  }
  try {
    await dependencies.rescheduleJobFn(
      job,
      input.deadlineAtMs,
      calculateRetryAt(job, dependencies.nowFn()),
      error,
    );
    return result(job, "rescheduled", error.code);
  } catch (transitionError) {
    const knownResult = knownFailureTransitionErrorResult(
      job,
      input,
      transitionError,
    );
    if (knownResult !== null) return knownResult;
    if (transitionError instanceof DatabaseCommitOutcomeUnknownError) {
      return resolveUnknownFailureTransition(
        job,
        input,
        dependencies,
      );
    }
    throw transitionError;
  }
}

export async function processClaimedMultipartCompletionReconciliationWithDependencies(
  job: ClaimedMultipartCompletionReconciliation,
  input: MultipartCompletionReconciliationBatchInput,
  dependencies: MultipartCompletionReconciliationProcessorDependencies,
): Promise<MultipartCompletionReconciliationJobResult> {
  try {
    input.signal.throwIfAborted();
    await dependencies.reconcileStorageFn({
      attemptToken: job.attemptToken,
      leaseToken: job.leaseToken,
      workspaceId: job.workspaceId,
      mediaAssetId: job.mediaAssetId,
      stagingStorageKey: job.stagingStorageKey,
      blobStorageKey: job.blobStorageKey,
      s3UploadId: job.s3UploadId,
      mimeType: job.mimeType,
      sizeBytes: job.sizeBytes,
      sha256: job.sha256,
      lastOperationId: job.lastOperationId,
      partCount: job.partCount,
      completedPartsFingerprint: job.completedPartsFingerprint,
      renewLease: async () => dependencies.renewLeaseFn(
        job,
        input.leaseDurationMs,
        input.deadlineAtMs,
      ),
      signal: input.signal,
      observationScope: input.observationScope,
    });
    input.signal.throwIfAborted();
    await dependencies.applyJobFn(job, input.deadlineAtMs);
    return result(job, "applied", null);
  } catch (error) {
    if (error instanceof HttpError && error.code === "ACCOUNT_SCOPE_CHANGED") {
      throw error;
    }
    if (error instanceof MultipartCompletionReconciliationLeaseLostError) {
      return result(job, "lease_lost", null);
    }
    if (error instanceof DatabaseCommitOutcomeUnknownError) {
      return result(job, "ambiguous", "DATABASE_COMMIT_OUTCOME_UNKNOWN");
    }
    if (input.signal.aborted || error instanceof DatabaseDeadlineExceededError) {
      return result(job, "interrupted", "WORKER_DEADLINE");
    }
    if (isTransientFailure(error)) {
      return settleTransientFailure(
        job,
        input,
        dependencies,
        retryError(error),
      );
    }
    const knownTerminalError = terminalError(error);
    if (knownTerminalError !== null) {
      return settleTerminalFailure(
        job,
        input,
        dependencies,
        knownTerminalError,
      );
    }
    throw error;
  }
}

function countOutcome(
  results: ReadonlyArray<MultipartCompletionReconciliationJobResult>,
  outcome: MultipartCompletionReconciliationJobOutcome,
): number {
  return results.filter((item) => item.outcome === outcome).length;
}

function toBatchResult(
  results: ReadonlyArray<MultipartCompletionReconciliationJobResult>,
): MultipartCompletionReconciliationBatchResult {
  return {
    claimed: results.length,
    applied: countOutcome(results, "applied"),
    ambiguous: countOutcome(results, "ambiguous"),
    failed: countOutcome(results, "failed"),
    interrupted: countOutcome(results, "interrupted"),
    leaseLost: countOutcome(results, "lease_lost"),
    rescheduled: countOutcome(results, "rescheduled"),
    results,
  };
}

export class MultipartCompletionReconciliationBatchError extends Error {
  constructor(
    readonly partialResult: MultipartCompletionReconciliationBatchResult,
    readonly stage: MultipartCompletionReconciliationStage,
    cause: unknown,
  ) {
    super("Multipart completion reconciliation batch failed.", { cause });
    this.name = "MultipartCompletionReconciliationBatchError";
  }
}

export async function runMultipartCompletionReconciliationBatchWithDependencies(
  input: MultipartCompletionReconciliationBatchInput,
  dependencies: MultipartCompletionReconciliationProcessorDependencies,
  foregroundPrioritySlot: 0 | 1 = 0,
): Promise<MultipartCompletionReconciliationBatchResult> {
  const results: Array<MultipartCompletionReconciliationJobResult> = [];
  const canStartJob = () => input.signal.aborted === false
    && dependencies.nowFn() + minimumNewJobBudgetMs < input.deadlineAtMs;
  const claimInput = {
    leaseOwner: input.leaseOwner,
    leaseDurationMs: input.leaseDurationMs,
    deadlineAtMs: input.deadlineAtMs,
  };
  const claimExpiredForegroundJob = dependencies.claimExpiredForegroundJobFn;
  let stage: MultipartCompletionReconciliationStage = "run_reconciliation_batch";
  try {
    while (results.length < input.maximumJobs && canStartJob()) {
      stage = "claim_reconciliation_job";
      // Prioritize one slot for foreground recovery and let either queue fill unused slots.
      const foregroundFirst = results.length === foregroundPrioritySlot && claimExpiredForegroundJob !== undefined;
      let job = foregroundFirst ? await claimExpiredForegroundJob(claimInput) : undefined;
      if (job === undefined && (!foregroundFirst || canStartJob())) {
        [job] = await dependencies.claimJobsFn({ ...claimInput, limit: 1 });
      }
      if (job === undefined && !foregroundFirst && claimExpiredForegroundJob !== undefined && canStartJob()) {
        job = await claimExpiredForegroundJob(claimInput);
      }
      if (job === undefined) break;
      stage = "process_reconciliation_job";
      const jobResult =
        await processClaimedMultipartCompletionReconciliationWithDependencies(
          job,
          input,
          dependencies,
        );
      results.push(jobResult);
      if (jobResult.outcome === "interrupted") break;
      stage = "run_reconciliation_batch";
    }
  } catch (error) {
    const batchFailure = new MultipartCompletionReconciliationBatchError(
      toBatchResult(results),
      stage,
      error,
    );
    if (error instanceof HttpError && error.code === "ACCOUNT_SCOPE_CHANGED") {
      input.onAccountScopeChanged?.(batchFailure);
      throw error;
    }
    throw batchFailure;
  }
  return toBatchResult(results);
}

const defaultDependencies: MultipartCompletionReconciliationProcessorDependencies = {
  claimJobsFn: claimMultipartCompletionReconciliations,
  reconcileStorageFn: reconcileMultipartMediaAssetUpload,
  renewLeaseFn: renewMultipartCompletionReconciliationLease,
  applyJobFn: applyMultipartCompletionReconciliation,
  rescheduleJobFn: rescheduleMultipartCompletionReconciliation,
  failJobFn: failMultipartCompletionReconciliation,
  readJobOutcomeFn: readMultipartCompletionReconciliationOutcome,
  nowFn: Date.now,
};

let nextRustfsForegroundPrioritySlot: 0 | 1 = 0;

export async function runMultipartCompletionReconciliationBatch(
  input: MultipartCompletionReconciliationBatchInput,
): Promise<MultipartCompletionReconciliationBatchResult> {
  if (getMediaAssetsStorageProfile() !== "rustfs") {
    return runMultipartCompletionReconciliationBatchWithDependencies(input, defaultDependencies);
  }
  // A single job can use the entire invocation. Alternate which queue can run before that happens.
  const foregroundPrioritySlot = nextRustfsForegroundPrioritySlot;
  nextRustfsForegroundPrioritySlot = foregroundPrioritySlot === 0 ? 1 : 0;
  return runMultipartCompletionReconciliationBatchWithDependencies(
    input,
    {
      ...defaultDependencies,
      claimExpiredForegroundJobFn: claimExpiredForegroundMultipartCompletionReconciliation,
    },
    foregroundPrioritySlot,
  );
}
