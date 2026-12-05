import type { ScheduledJobInvocation } from "./invocation";
import {
  MultipartCompletionFailureReportBatchError,
  runMultipartCompletionFailureReportBatch,
  type MultipartCompletionFailureReportBatchResult,
} from "../../mediaAssets/multipart/completion/completionFailureReports";
import {
  MultipartCompletionReconciliationBatchError,
  runMultipartCompletionReconciliationBatch,
  type MultipartCompletionReconciliationBatchResult,
} from "../../mediaAssets/multipart/completion/completionReconciliation";
import { createCloudWatchRecord } from "../../observability/cloudWatch";
import {
  addBackendSentryBreadcrumb,
  captureBackendException,
  createBackendObservationScope,
  normalizeCaughtError,
  type BackendObservationScope,
  type MultipartCompletionFailureReportBatchDetails,
  type MultipartCompletionReconciliationBatchDetails,
  type MultipartCompletionReconciliationTerminalFailureDetails,
} from "../../observability/sentry";

export const multipartCompletionReconciliationMaximumJobs = 5;
export const multipartCompletionFailureReportMaximumJobs = 5;
export const multipartCompletionReconciliationLeaseDurationMs = 180_000;
export const multipartCompletionReconciliationFinalizationReserveMs = 10_000;

export function calculateMultipartCompletionReconciliationDeadlineAtMs(
  nowMs: number,
  remainingTimeMs: number,
): number {
  if (
    Number.isSafeInteger(nowMs) === false
    || nowMs < 1
    || Number.isSafeInteger(remainingTimeMs) === false
    || remainingTimeMs < 0
  ) {
    throw new RangeError(
      "Multipart completion reconciliation deadline inputs must be non-negative safe integers.",
    );
  }
  return nowMs + Math.max(
    0,
    remainingTimeMs
      - multipartCompletionReconciliationFinalizationReserveMs,
  );
}

type MultipartCompletionReconciliationResponse =
  Omit<MultipartCompletionReconciliationBatchResult, "results">
  & Readonly<{ ok: true }>;

function emptyFailureReportDetails():
MultipartCompletionFailureReportBatchDetails {
  return {
    maximumReports: multipartCompletionFailureReportMaximumJobs,
    claimed: 0,
    ambiguous: 0,
    leaseLost: 0,
    reported: 0,
    results: [],
  };
}

function toFailureReportDetails(
  result: MultipartCompletionFailureReportBatchResult,
): MultipartCompletionFailureReportBatchDetails {
  return {
    maximumReports: multipartCompletionFailureReportMaximumJobs,
    claimed: result.claimed,
    ambiguous: result.ambiguous,
    leaseLost: result.leaseLost,
    reported: result.reported,
    results: result.results.map((item) => ({
      failureEventId: item.failureEventId,
      outcome: item.outcome,
    })),
  };
}

function failureReportDetails(
  result: MultipartCompletionFailureReportBatchResult | null,
): MultipartCompletionFailureReportBatchDetails {
  return result === null
    ? emptyFailureReportDetails()
    : toFailureReportDetails(result);
}

function emptyDetails(
  reports: MultipartCompletionFailureReportBatchDetails,
): MultipartCompletionReconciliationBatchDetails {
  return {
    maximumJobs: multipartCompletionReconciliationMaximumJobs,
    claimed: 0,
    applied: 0,
    ambiguous: 0,
    failed: 0,
    interrupted: 0,
    leaseLost: 0,
    rescheduled: 0,
    results: [],
    failureReports: reports,
  };
}

function toDetails(
  result: MultipartCompletionReconciliationBatchResult,
  reports: MultipartCompletionFailureReportBatchDetails,
): MultipartCompletionReconciliationBatchDetails {
  return {
    maximumJobs: multipartCompletionReconciliationMaximumJobs,
    claimed: result.claimed,
    applied: result.applied,
    ambiguous: result.ambiguous,
    failed: result.failed,
    interrupted: result.interrupted,
    leaseLost: result.leaseLost,
    rescheduled: result.rescheduled,
    results: result.results.map((item) => ({
      attemptToken: item.attemptToken,
      outcome: item.outcome,
      retryCount: item.retryCount,
      errorCode: item.errorCode,
    })),
    failureReports: reports,
  };
}

export function getMultipartCompletionReconciliationFailureDetails(
  error: unknown,
  completedFailureReports: MultipartCompletionFailureReportBatchResult | null,
): MultipartCompletionReconciliationBatchDetails {
  const reports = error instanceof MultipartCompletionFailureReportBatchError
    ? toFailureReportDetails(error.partialResult)
    : failureReportDetails(completedFailureReports);
  if (error instanceof MultipartCompletionReconciliationBatchError) {
    return toDetails(error.partialResult, reports);
  }
  return emptyDetails(reports);
}

export function reportMultipartCompletionReconciliationBatchCompleted(
  result: MultipartCompletionReconciliationBatchResult,
  failureReports: MultipartCompletionFailureReportBatchResult,
  observationScope: BackendObservationScope,
): void {
  const event = {
    action: "multipart_completion_reconciliation_batch_completed",
    scope: observationScope,
    details: toDetails(result, toFailureReportDetails(failureReports)),
  } as const;
  console.log(createCloudWatchRecord(event));
  addBackendSentryBreadcrumb(event);
}

export function reportMultipartCompletionReconciliationTerminalFailure(
  details: MultipartCompletionReconciliationTerminalFailureDetails,
  observationScope: BackendObservationScope,
): void {
  const event = {
    action: "multipart_completion_reconciliation_job_terminally_failed",
    scope: observationScope,
    details,
  } as const;
  console.log(createCloudWatchRecord(event));
  addBackendSentryBreadcrumb(event);
}

export type MultipartCompletionScheduledWorkloadInput = Readonly<{
  /** Identifies this run in the lease owners; the scheduled job passes its request id. */
  invocationId: string;
  deadlineAtMs: number;
  observationScope: BackendObservationScope;
  signal: AbortSignal;
}>;

/**
 * One bounded run: failure reports first, then completion reconciliation. A failure is captured with
 * its partial results and rethrown. Shared by the scheduled job and the standalone media-maintenance process.
 */
export async function runMultipartCompletionScheduledWorkloads(
  input: MultipartCompletionScheduledWorkloadInput,
): Promise<MultipartCompletionReconciliationBatchResult> {
  let failureReportResult: MultipartCompletionFailureReportBatchResult | null =
    null;
  try {
    failureReportResult = await runMultipartCompletionFailureReportBatch({
      leaseOwner:
        `multipart-completion-failure-report:${input.invocationId}`,
      leaseDurationMs: multipartCompletionReconciliationLeaseDurationMs,
      maximumReports: multipartCompletionFailureReportMaximumJobs,
      deadlineAtMs: input.deadlineAtMs,
      reportTerminalFailure: (details) =>
        reportMultipartCompletionReconciliationTerminalFailure(
          details,
          input.observationScope,
        ),
      signal: input.signal,
    });
    const result = await runMultipartCompletionReconciliationBatch({
      leaseOwner: `multipart-completion-reconciliation:${input.invocationId}`,
      leaseDurationMs: multipartCompletionReconciliationLeaseDurationMs,
      maximumJobs: multipartCompletionReconciliationMaximumJobs,
      deadlineAtMs: input.deadlineAtMs,
      observationScope: input.observationScope,
      signal: input.signal,
    });
    reportMultipartCompletionReconciliationBatchCompleted(
      result,
      failureReportResult,
      input.observationScope,
    );
    return result;
  } catch (error) {
    captureBackendException({
      action: "multipart_completion_reconciliation_batch_failed",
      error: normalizeCaughtError(error),
      scope: input.observationScope,
      details: getMultipartCompletionReconciliationFailureDetails(
        error,
        failureReportResult,
      ),
    });
    throw error;
  }
}

export async function runMultipartCompletionReconciliation(
  _event: unknown,
  context: ScheduledJobInvocation,
): Promise<MultipartCompletionReconciliationResponse> {
  const observationScope = createBackendObservationScope(
    "multipart-completion-reconciliation",
    context.awsRequestId ?? null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  );
  const deadlineAtMs =
    calculateMultipartCompletionReconciliationDeadlineAtMs(
      Date.now(),
      context.getRemainingTimeInMillis(),
  );
  const abortController = new AbortController();
  const signal = context.signal === undefined
    ? abortController.signal
    : AbortSignal.any([context.signal, abortController.signal]);
  const deadlineTimer = setTimeout(
    () => abortController.abort(
      new Error("Multipart completion reconciliation worker deadline reached."),
    ),
    Math.max(0, deadlineAtMs - Date.now()),
  );
  try {
    const result = await runMultipartCompletionScheduledWorkloads({
      invocationId: context.awsRequestId,
      deadlineAtMs,
      observationScope,
      signal,
    });
    return {
      ok: true,
      claimed: result.claimed,
      applied: result.applied,
      ambiguous: result.ambiguous,
      failed: result.failed,
      interrupted: result.interrupted,
      leaseLost: result.leaseLost,
      rescheduled: result.rescheduled,
    };
  } finally {
    clearTimeout(deadlineTimer);
  }
}
