import { setTimeout as wait } from "node:timers/promises";
import { standaloneScheduledJobScope } from "../deployment/scheduledJobScope";
import { HttpError } from "../shared/errors";
import {
  addBackendRuntimeBreadcrumb,
  captureBackendRuntimeWarning,
  createBackendRuntimeObservationScope,
} from "../observability/runtime";
import type { BackendObservationScope } from "../observability/sentry/events";

const transientDatabaseSqlStates: ReadonlySet<string> = new Set([
  "40001",
  "40P01",
  "57P01",
  "57P02",
  "57P03",
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "08007",
  "53300",
]);

const transientDatabaseNetworkCodes: ReadonlySet<string> = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
]);

const transientDatabaseMessageFragments: ReadonlyArray<string> = [
  "terminating connection due to administrator command",
  "connection terminated unexpectedly",
];

// The exact, unabbreviated messages pg raises when connectionTimeoutMillis expires: the first from
// pg-pool while queueing for a free slot, the other two from the client's own connect handshake.
// Matched whole rather than as fragments, so only these three failures are reclassified.
const databasePoolConnectionTimeoutMessages: ReadonlySet<string> = new Set([
  "timeout exceeded when trying to connect",
  "timeout expired",
  "Connection terminated due to connection timeout",
]);

const transientDatabaseRetryMaxAttempts = 3;
const transientDatabaseRetryBaseDelayMs = 100;
const transientDatabaseRetryCapDelayMs = 750;

type TransientDatabaseRetryDependencies = Readonly<{
  sleep: (delayMs: number) => Promise<void>;
  random: () => number;
}>;

type TransientDatabaseRetryObservationScopeProvider = () => BackendObservationScope;

type DatabaseErrorFields = Readonly<{
  sqlState: string | null;
  errorCode: string | null;
  errorClass: string;
  errorMessage: string;
}>;

export type DatabaseBoundaryErrorFields = Readonly<{
  sqlState: string | null;
  errorCode: string | null;
  databaseErrorClass: string;
  databaseErrorMessage: string;
}>;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null;
}

function readStringField(value: unknown, fieldName: string): string | null {
  if (!isRecord(value)) {
    return null;
  }

  const fieldValue = value[fieldName];
  return typeof fieldValue === "string" && fieldValue !== "" ? fieldValue : null;
}

function getErrorClass(error: unknown): string {
  if (error instanceof Error) {
    return error.name;
  }

  return "UnknownError";
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

function getErrorCode(error: unknown): string | null {
  return readStringField(error, "code");
}

function getDatabaseBoundaryErrorCode(error: unknown): string | null {
  return readStringField(error, "errorCode");
}

function isSqlStateCode(code: string): boolean {
  return code.length === 5 && /^[0-9A-Z]+$/u.test(code) && !transientDatabaseNetworkCodes.has(code);
}

function getSqlStateFromCode(code: string | null): string | null {
  if (code === null || !isSqlStateCode(code)) {
    return null;
  }

  return code;
}

/**
 * A transient failure the database layer already wrapped at its boundary. isTransientDatabaseError
 * inspects a driver error's code and message, which a boundary error no longer carries, so callers
 * that classify an error caught above the database have to ask both.
 */
export function isServiceUnavailableDatabaseError(error: unknown): boolean {
  return error instanceof TransientDatabaseHttpError;
}

function calculateTransientDatabaseRetryDelayMs(attempt: number, random: () => number): number {
  const exponentialDelayMs = transientDatabaseRetryBaseDelayMs * (2 ** (attempt - 1));
  const cappedDelayMs = Math.min(exponentialDelayMs, transientDatabaseRetryCapDelayMs);
  return Math.floor(random() * cappedDelayMs);
}

function toDatabaseBoundaryErrorFields(error: unknown): DatabaseBoundaryErrorFields {
  const fields = getDatabaseErrorFields(error);
  return {
    sqlState: fields.sqlState,
    errorCode: fields.errorCode,
    databaseErrorClass: fields.errorClass,
    databaseErrorMessage: fields.errorMessage,
  };
}

function logDatabaseTransientRetry(
  getObservationScope: TransientDatabaseRetryObservationScopeProvider,
  attempt: number,
  delayMs: number,
  error: unknown,
): void {
  addBackendRuntimeBreadcrumb({
    action: "database_transient_retry",
    scope: getObservationScope(),
    details: {
      attempt,
      maxAttempts: transientDatabaseRetryMaxAttempts,
      delayMs,
      ...getDatabaseErrorFields(error),
    },
  });
}

function tryLogDatabaseTransientRetry(
  getObservationScope: TransientDatabaseRetryObservationScopeProvider,
  attempt: number,
  delayMs: number,
  error: unknown,
): void {
  try {
    logDatabaseTransientRetry(getObservationScope, attempt, delayMs, error);
  } catch {
    // Observability must not interrupt the transient database retry path.
  }
}

/**
 * Carries a pg connection timeout as ETIMEDOUT, which isTransientDatabaseError already recognizes,
 * so the failure reaches the caller as a retryable 503 instead of an unclassified 500. Mirrors
 * SessionAdvisoryLockConnectionTimeoutError in sessionAdvisoryLock.ts.
 */
export class DatabasePoolConnectionTimeoutError extends Error {
  readonly code = "ETIMEDOUT";

  constructor(cause: Error) {
    super(`PostgreSQL pool connection timed out. cause=${cause.message}`, { cause });
    this.name = "DatabasePoolConnectionTimeoutError";
  }
}

export class TransientDatabaseHttpError extends HttpError implements DatabaseBoundaryErrorFields {
  readonly sqlState: string | null;
  readonly errorCode: string | null;
  readonly databaseErrorClass: string;
  readonly databaseErrorMessage: string;

  constructor(sourceError: unknown) {
    super(
      503,
      "Service is temporarily unavailable. Retry shortly.",
      "SERVICE_UNAVAILABLE",
    );
    const fields = toDatabaseBoundaryErrorFields(sourceError);
    this.sqlState = fields.sqlState;
    this.errorCode = fields.errorCode;
    this.databaseErrorClass = fields.databaseErrorClass;
    this.databaseErrorMessage = fields.databaseErrorMessage;
  }
}

export class DatabaseCommitOutcomeUnknownError extends HttpError implements DatabaseBoundaryErrorFields {
  readonly sqlState: string | null;
  readonly errorCode: string | null;
  readonly databaseErrorClass: string;
  readonly databaseErrorMessage: string;

  constructor(sourceError: unknown) {
    super(
      500,
      "Request outcome could not be confirmed. Check current state before retrying the request.",
      "DATABASE_COMMIT_OUTCOME_UNKNOWN",
    );
    const fields = toDatabaseBoundaryErrorFields(sourceError);
    this.sqlState = fields.sqlState;
    this.errorCode = fields.errorCode;
    this.databaseErrorClass = fields.databaseErrorClass;
    this.databaseErrorMessage = fields.databaseErrorMessage;
  }
}

export function getDatabaseErrorFields(error: unknown): DatabaseErrorFields {
  const code = getDatabaseBoundaryErrorCode(error) ?? getErrorCode(error);
  const sqlState = readStringField(error, "sqlState") ?? getSqlStateFromCode(code);
  const databaseErrorClass = readStringField(error, "databaseErrorClass");
  const databaseErrorMessage = readStringField(error, "databaseErrorMessage");
  return {
    sqlState,
    errorCode: code,
    errorClass: databaseErrorClass ?? getErrorClass(error),
    errorMessage: databaseErrorMessage ?? getErrorMessage(error),
  };
}

export function isTransientDatabaseError(error: unknown): boolean {
  const code = getErrorCode(error);
  if (code !== null && transientDatabaseSqlStates.has(code)) {
    return true;
  }

  if (code !== null && transientDatabaseNetworkCodes.has(code)) {
    return true;
  }

  const message = getErrorMessage(error).toLowerCase();
  return transientDatabaseMessageFragments.some((fragment) => message.includes(fragment));
}

export function toDatabaseBoundaryError(error: unknown): unknown {
  // This refusal requires fresh authorization; the transient retry loop must not replay it.
  if (getErrorCode(error) === "P0A01") {
    return new HttpError(409, "Account ownership changed or is busy. Reload the account and retry the request.", "ACCOUNT_SCOPE_CHANGED", undefined, error);
  }
  if (!isTransientDatabaseError(error)) {
    return error;
  }

  return new TransientDatabaseHttpError(error);
}

/**
 * Normalizes the errors a bounded pg pool raises while it is still trying to hand out a connection,
 * then classifies them like any other database failure.
 *
 * pg answers a failed acquisition with a bare Error: no `code` and no SQLSTATE, so
 * isTransientDatabaseError matches nothing and the caller would see a generic 500 for what is
 * plainly a retryable capacity or reachability problem. The message is the only thing that names it.
 * Normalizing here rather than widening transientDatabaseMessageFragments keeps the classifier
 * untouched for the session advisory lock pool, which treats a checkout timeout as its own distinct
 * capacity condition (sessionAdvisoryLock.ts) rather than as a transient database error.
 *
 * Use this wherever a pool checkout or a connection handshake can fail. Once a client is checked
 * out, these messages can no longer occur, so plain toDatabaseBoundaryError is enough there.
 */
export function toDatabasePoolBoundaryError(error: unknown): unknown {
  if (error instanceof Error && databasePoolConnectionTimeoutMessages.has(error.message)) {
    return toDatabaseBoundaryError(new DatabasePoolConnectionTimeoutError(error));
  }

  return toDatabaseBoundaryError(error);
}

export function toDatabaseCommitOutcomeUnknownError(error: unknown): HttpError {
  return new DatabaseCommitOutcomeUnknownError(error);
}

export function toDatabaseCommitBoundaryError(error: unknown): unknown {
  if (!isTransientDatabaseError(error)) {
    return toDatabaseBoundaryError(error);
  }

  return toDatabaseCommitOutcomeUnknownError(error);
}

export function logDatabasePoolError(poolName: string, error: unknown): void {
  try {
    captureBackendRuntimeWarning({
      action: "database_pool_error",
      scope: createBackendRuntimeObservationScope(),
      details: {
        poolName,
        ...getDatabaseErrorFields(error),
      },
    });
  } catch {
    // Pool error events are already reported by pg; observability must not throw from the event handler.
  }
}

export async function retryTransientDatabaseOperationWithDependencies<Result>(
  operation: () => Promise<Result>,
  getObservationScope: TransientDatabaseRetryObservationScopeProvider,
  dependencies: TransientDatabaseRetryDependencies,
): Promise<Result> {
  let attempt = 1;
  let lastTransientError: unknown = null;

  while (attempt <= transientDatabaseRetryMaxAttempts) {
    try {
      return await operation();
    } catch (error) {
      if (!isTransientDatabaseError(error) && !isServiceUnavailableDatabaseError(error)) {
        throw error;
      }

      lastTransientError = error;
      if (attempt === transientDatabaseRetryMaxAttempts) {
        throw error;
      }

      const delayMs = calculateTransientDatabaseRetryDelayMs(attempt, dependencies.random);
      tryLogDatabaseTransientRetry(getObservationScope, attempt, delayMs, error);
      await dependencies.sleep(delayMs);
      attempt += 1;
    }
  }

  throw lastTransientError;
}

export async function withTransientDatabaseRetry<Result>(
  operation: () => Promise<Result>,
  getObservationScope: TransientDatabaseRetryObservationScopeProvider,
): Promise<Result> {
  return retryTransientDatabaseOperationWithDependencies(
    operation,
    getObservationScope,
    {
      sleep: (delayMs) => wait(delayMs, undefined, { signal: standaloneScheduledJobScope.getStore()?.signal }),
      random: Math.random,
    },
  );
}
