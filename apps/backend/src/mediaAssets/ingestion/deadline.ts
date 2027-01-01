import { DatabaseDeadlineExceededError, matchesDatabaseDeadlineExpiry } from "../../database/deadline";
import { DatabaseCommitOutcomeUnknownError } from "../../database/transient";
import {
  directImageIngestionMinimumAcquisitionBudgetMs,
  directImageIngestionRequestBudgetMs,
  directImageIngestionResponseMarginMs,
  publicRestApiIntegrationTimeoutMs,
  type DirectImageIngestionRequestTiming,
} from "../../server/mediaRequests/directImageIngestionRequestTiming";
import { HttpError } from "../../shared/errors";

export const directImageIngestionWorkCompletionMarginMs = 4_000;
export const directImageIngestionLeaseTerminalMarginMs = 2_000;
export const directImageIngestionMinimumStorageAndApplyBudgetMs = 6_000;
export const directImageIngestionMinimumApplyBudgetMs = 1_500;
export const directImageIngestionMinimumTerminalizationBudgetMs = 1_000;

type DirectImageIngestionAbortHandle = Readonly<{
  signal: AbortSignal;
  dispose: () => void;
}>;

export type DirectImageIngestionAbortHandleFactory = (
  deadlineAtMs: number,
  phase: string,
) => DirectImageIngestionAbortHandle;

export type DirectImageIngestionRequestDeadline = Readonly<{
  requestDeadlineAtMs: number;
  preprocessingDeadlineAtMs: number;
  requestSignal: AbortSignal;
  preprocessingSignal: AbortSignal;
  getRemainingInvocationTimeMs: () => number;
  disposePreprocessing: () => void;
  dispose: () => void;
}>;

export type DirectImageIngestionDeadline = Readonly<{
  requestDeadlineAtMs: number;
  requestDeadlineAt: string;
  operationDeadlineAtMs: number;
  operationDeadlineAt: string;
  leaseTargetAtMs: number;
  requestSignal: AbortSignal;
  storageSignal: AbortSignal;
  getRemainingInvocationTimeMs: () => number;
  dispose: () => void;
}>;

export function matchesLocalMediaDatabaseDeadlineExpiry(
  error: unknown,
  deadlineAtMs: number,
  ambientDeadlineAtMs: number | undefined,
): boolean {
  return (ambientDeadlineAtMs === undefined || ambientDeadlineAtMs > deadlineAtMs)
    && !(error instanceof DatabaseCommitOutcomeUnknownError)
    && matchesDatabaseDeadlineExpiry(error)
    && (!(error instanceof DatabaseDeadlineExceededError) || error.deadlineAtMs === deadlineAtMs);
}

export class DirectImageIngestionDeadlineError extends HttpError {
  constructor(phase: string) {
    super(
      503,
      `Media ingestion cannot safely finish within its request deadline. phase=${phase}`,
      "MEDIA_ASSET_INGESTION_DEADLINE_EXCEEDED",
      { retryAfterSeconds: 1 },
    );
  }
}

export function createDirectImageIngestionDeadlineError(phase: string): HttpError {
  return new DirectImageIngestionDeadlineError(phase);
}

export function createDirectImageIngestionAbortHandle(
  deadlineAtMs: number,
  phase: string,
): DirectImageIngestionAbortHandle {
  const controller = new AbortController();
  const remainingMs = deadlineAtMs - Date.now();
  if (remainingMs <= 0) {
    controller.abort(createDirectImageIngestionDeadlineError(phase));
    return Object.freeze({
      signal: controller.signal,
      dispose: () => {},
    });
  }
  const timer = setTimeout(
    () => controller.abort(createDirectImageIngestionDeadlineError(phase)),
    remainingMs,
  );
  timer.unref();
  return Object.freeze({
    signal: controller.signal,
    dispose: () => clearTimeout(timer),
  });
}

export function createDirectImageIngestionRequestDeadline(
  timing: Pick<
    DirectImageIngestionRequestTiming,
    "requestDeadlineAtMs" | "preprocessingDeadlineAtMs" | "getRemainingInvocationTimeMs"
  >,
): DirectImageIngestionRequestDeadline {
  const requestDeadlineAtMs = timing.requestDeadlineAtMs;
  const preprocessingDeadlineAtMs = timing.preprocessingDeadlineAtMs;
  const requestAbort = createDirectImageIngestionAbortHandle(
    requestDeadlineAtMs,
    "request",
  );
  const preprocessingAbort = createDirectImageIngestionAbortHandle(
    preprocessingDeadlineAtMs,
    "preprocessing",
  );
  return Object.freeze({
    requestDeadlineAtMs,
    preprocessingDeadlineAtMs,
    requestSignal: requestAbort.signal,
    preprocessingSignal: preprocessingAbort.signal,
    getRemainingInvocationTimeMs: timing.getRemainingInvocationTimeMs,
    disposePreprocessing: preprocessingAbort.dispose,
    dispose: () => {
      preprocessingAbort.dispose();
      requestAbort.dispose();
    },
  });
}

export function createDirectImageIngestionDeadline(
  requestDeadline: DirectImageIngestionRequestDeadline,
  nowMs: number,
  createAbortHandleFn: DirectImageIngestionAbortHandleFactory,
): DirectImageIngestionDeadline {
  const requestDeadlineAtMs = requestDeadline.requestDeadlineAtMs;
  const operationDeadlineAtMs =
    requestDeadlineAtMs - directImageIngestionWorkCompletionMarginMs;
  const leaseTargetAtMs =
    requestDeadlineAtMs - directImageIngestionLeaseTerminalMarginMs;
  if (
    directImageIngestionRequestBudgetMs >= publicRestApiIntegrationTimeoutMs
    || operationDeadlineAtMs >= leaseTargetAtMs
    || requestDeadline.preprocessingDeadlineAtMs
      !== requestDeadlineAtMs - directImageIngestionMinimumAcquisitionBudgetMs
    || requestDeadlineAtMs - nowMs > directImageIngestionRequestBudgetMs
  ) {
    throw new Error("Direct image ingestion deadline margins are invalid.");
  }
  const operationAbort = createAbortHandleFn(
    operationDeadlineAtMs,
    "storage_and_apply",
  );
  return Object.freeze({
    requestDeadlineAtMs,
    requestDeadlineAt: new Date(requestDeadlineAtMs).toISOString(),
    operationDeadlineAtMs,
    operationDeadlineAt: new Date(operationDeadlineAtMs).toISOString(),
    leaseTargetAtMs,
    requestSignal: requestDeadline.requestSignal,
    storageSignal: AbortSignal.any([operationAbort.signal, requestDeadline.requestSignal]),
    getRemainingInvocationTimeMs:
      requestDeadline.getRemainingInvocationTimeMs,
    dispose: operationAbort.dispose,
  });
}

export function assertRemainingBudget(
  deadlineAtMs: number,
  minimumRemainingMs: number,
  nowMs: number,
  phase: string,
  getRemainingInvocationTimeMs: () => number,
): void {
  const remainingInvocationTimeMs = getRemainingInvocationTimeMs();
  if (
    !Number.isFinite(nowMs)
    || deadlineAtMs - nowMs <= minimumRemainingMs
    || !Number.isSafeInteger(remainingInvocationTimeMs)
    || remainingInvocationTimeMs
      - directImageIngestionResponseMarginMs <= minimumRemainingMs
  ) {
    throw createDirectImageIngestionDeadlineError(phase);
  }
}
