import { DatabaseDeadlineExceededError } from "../../../database";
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
import {
  MultipartCompletionReconciliationStorageTerminalError,
  MultipartCompletionReconciliationStorageTransientError,
  reconcileMultipartMediaAssetUpload,
} from "../../storage";
import { getMediaAssetsStorageProfile } from "../../storage/config";
import {
  applyMultipartCompletionReconciliation,
  claimExpiredForegroundMultipartCompletionReconciliation,
  claimMultipartCompletionReconciliations,
  failMultipartCompletionReconciliation,
  MultipartCompletionReconciliationAccessRevokedError,
  MultipartCompletionReconciliationLeaseLostError,
  MultipartCompletionReconciliationStateConflictError,
  readMultipartCompletionReconciliationOutcome,
  renewMultipartCompletionReconciliationLease,
  rescheduleMultipartCompletionReconciliation,
  type ClaimedMultipartCompletionReconciliation,
  type MultipartCompletionReconciliationClaimInput,
  type MultipartCompletionReconciliationSafeError,
} from "./completionReconciliationRepository";

export * from "./completionFailureReports";

const maximumJobAttempts = 5;
const retryBaseDelayMs = 30_000;
const retryMaximumDelayMs = 15 * 60_000;
const minimumNewJobBudgetMs = 1_000;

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

export type MultipartCompletionReconciliationBatchInput =
  MultipartCompletionReconciliationClaimInput & Readonly<{
    maximumJobs: number;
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
