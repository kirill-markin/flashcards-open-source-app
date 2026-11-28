import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";
import {
  getDatabaseUrl,
  getDatabaseUrlWithAbortSignal,
} from "./config";
import {
  getDatabaseErrorFields,
  logDatabasePoolError,
  toDatabaseBoundaryError,
  toDatabaseCommitBoundaryError,
  toDatabasePoolBoundaryError,
} from "./transient";
import {
  captureBackendRuntimeWarning,
  createBackendRuntimeObservationScope,
} from "../observability/runtime";
import {
  queryWithPostgresDeadline,
  repeatableReadReadOnlyTransactionWithPostgresDeadline,
  repeatableReadTransactionWithPostgresDeadline,
  resolvePostgresPoolUntilDeadline,
  transactionWithPostgresDeadline,
  validateDatabaseDeadline,
} from "./deadline";

let pool: pg.Pool | undefined;
// Per-container share of the fleet-wide Postgres connection budget. Infrastructure owns the number:
// infra/aws/lib/gateways/api-gateway.ts multiplies it by each DB-backed Lambda's
// reservedConcurrentExecutions and refuses to synthesize a stack that exceeds the instance's usable
// connections, so it sets DB_POOL_MAX_CONNECTIONS on every budgeted function to make the check
// govern what containers actually open.
const databasePoolMaxConnectionsEnvName = "DB_POOL_MAX_CONNECTIONS";
// Used for local runs and for the unbudgeted scheduled-job containers, which bundle this code but
// receive no reservation and are treated as headroom rather than as budget. 3 is a floor, not a
// tuning choice: a handler that holds a transaction client from pool.connect() and then issues a
// pooled query needs at least two connections in the same container, so 1 or 2 can self-deadlock.
const defaultMainPoolMaxConnections = 3;
// The pg default is 0, which waits for a free connection forever. Match the session advisory lock
// pool instead, so a saturated database fails fast rather than holding the request until the Lambda
// timeout. The errors this raises carry no code and no SQLSTATE, so every checkout goes through
// toDatabasePoolBoundaryError to reach the caller as a retryable 503 instead of a generic 500.
const mainPoolConnectionTimeoutMs = 5_000;
// The pg default of 0 leaves the OS idle time before the first keepalive probe, two hours on Linux,
// far past any Lambda timeout.
const mainPoolKeepAliveInitialDelayMs = 10_000;
const databaseDeadlineStorage = new AsyncLocalStorage<number>();
const databasePerCallCapStorage = new AsyncLocalStorage<number>();

function resolveMainPoolMaxConnections(): number {
  const configuredValue = process.env[databasePoolMaxConnectionsEnvName];
  if (configuredValue === undefined || configuredValue === "") {
    return defaultMainPoolMaxConnections;
  }

  const parsedValue = Number(configuredValue);
  if (!Number.isSafeInteger(parsedValue) || parsedValue < defaultMainPoolMaxConnections) {
    throw new Error(
      `${databasePoolMaxConnectionsEnvName} must be an integer of at least `
        + `${defaultMainPoolMaxConnections}. value=${configuredValue}`,
    );
  }

  return parsedValue;
}

export type SqlValue = string | number | boolean | Date | null | ReadonlyArray<string> | ReadonlyArray<number>;

export type UserDatabaseScope = Readonly<{
  userId: string;
}>;

export type WorkspaceDatabaseScope = Readonly<{
  userId: string;
  workspaceId: string;
}>;

export type DatabaseExecutor = Readonly<{
  query<Row extends pg.QueryResultRow>(
    text: string,
    params: ReadonlyArray<SqlValue>,
  ): Promise<pg.QueryResult<Row>>;
}>;

function createDatabasePool(connectionString: string): pg.Pool {
  const ssl = process.env.DB_SECRET_ARN ? true : false;
  const databasePool = new pg.Pool({
    connectionString,
    ssl,
    max: resolveMainPoolMaxConnections(),
    connectionTimeoutMillis: mainPoolConnectionTimeoutMs,
    // Lets the OS probe pooled connections, so a peer that vanished without closing the socket is
    // eventually detected instead of waited on forever.
    keepAlive: true,
    keepAliveInitialDelayMillis: mainPoolKeepAliveInitialDelayMs,
  });
  databasePool.on("error", (error: Error): void => {
    logDatabasePoolError("main", error);
  });
  return databasePool;
}

async function getPool(): Promise<pg.Pool> {
  if (pool) return pool;
  const connectionString = await getDatabaseUrl();
  if (pool) return pool;
  pool = createDatabasePool(connectionString);
  return pool;
}

/** Ends the main pool once its checked-out clients are released, for a long-lived server that is stopping. */
export async function closeDatabasePool(): Promise<void> {
  await pool?.end();
}

async function initializePoolUntilDeadline(
  deadlineAtMs: number,
  abortSignal: AbortSignal,
): Promise<pg.Pool> {
  if (pool) return pool;
  const connectionString = await getDatabaseUrlWithAbortSignal(
    abortSignal,
    deadlineAtMs,
  );
  abortSignal.throwIfAborted();
  validateDatabaseDeadline(deadlineAtMs);
  if (pool) return pool;

  const databasePool = createDatabasePool(connectionString);
  try {
    abortSignal.throwIfAborted();
    validateDatabaseDeadline(deadlineAtMs);
  } catch (error) {
    await databasePool.end();
    throw error;
  }
  pool = databasePool;
  return pool;
}

async function getPoolUntilDeadline(deadlineAtMs: number): Promise<pg.Pool> {
  return resolvePostgresPoolUntilDeadline(
    deadlineAtMs,
    async (abortSignal) => initializePoolUntilDeadline(deadlineAtMs, abortSignal),
  );
}

function resolveEffectiveDatabaseDeadline(deadlineAtMs: number): number {
  const inheritedDeadlineAtMs = databaseDeadlineStorage.getStore();
  return inheritedDeadlineAtMs === undefined
    ? deadlineAtMs
    : Math.min(deadlineAtMs, inheritedDeadlineAtMs);
}

export function resolveAmbientDatabaseCallDeadline(): number | undefined {
  const deadlineAtMs = databaseDeadlineStorage.getStore();
  const perCallCapMs = databasePerCallCapStorage.getStore();
  if (perCallCapMs === undefined) {
    return deadlineAtMs;
  }

  const cappedDeadlineAtMs = Date.now() + perCallCapMs;
  return deadlineAtMs === undefined
    ? cappedDeadlineAtMs
    : Math.min(deadlineAtMs, cappedDeadlineAtMs);
}

function resolveDatabaseCallDeadline(deadlineAtMs: number): number {
  const ambientDeadlineAtMs = resolveAmbientDatabaseCallDeadline();
  return ambientDeadlineAtMs === undefined
    ? deadlineAtMs
    : Math.min(deadlineAtMs, ambientDeadlineAtMs);
}

export function runDatabaseOperationsWithDeadline<Result>(
  deadlineAtMs: number,
  callback: () => Promise<Result>,
): Promise<Result> {
  const effectiveDeadlineAtMs = resolveEffectiveDatabaseDeadline(deadlineAtMs);
  validateDatabaseDeadline(effectiveDeadlineAtMs);
  return databaseDeadlineStorage.run(effectiveDeadlineAtMs, callback);
}

/**
 * Runs work under a deadline of its own, replacing whatever deadline the request installed rather
 * than narrowing to it.
 *
 * runDatabaseOperationsWithDeadline takes whichever deadline is nearer, which is the right rule for
 * work a caller is still waiting on: nothing may outlive the budget published above it. Work that
 * runs after its transaction already committed is not that. Inheriting a nearly spent request budget
 * would not shorten such work but cancel it before its first statement, and what it would have
 * produced is lost rather than retried.
 *
 * Only for work that carries a bound of its own: post-commit best-effort work whose failure changes
 * nothing the caller sees, which ../productAnalytics/serverFacts/postCommitBudget.ts bounds for the
 * analytics producers, and the chat worker's terminal persistence, which records how a run ended
 * after the run's own deadline stopped it and is bounded by the Lambda's remaining time
 * (../chat/runtime/executor.ts). Given to work a caller is still awaiting, it lets that work outlive
 * the request budget that keeps the response inside the API Gateway integration timeout.
 *
 * Kept out of ./index.ts and reached only through ./unsafe.ts, like the other primitives here that
 * step around a request-level guard, so the import path names the hazard rather than this docstring
 * alone.
 */
export function unsafeRunDatabaseOperationsWithIndependentDeadline<Result>(
  deadlineAtMs: number,
  callback: () => Promise<Result>,
): Promise<Result> {
  validateDatabaseDeadline(deadlineAtMs);
  return databaseDeadlineStorage.run(deadlineAtMs, callback);
}

/**
 * Caps every database call started inside the callback, one query or one whole transaction, at
 * `capMs` from the moment that call starts. A deadline published around the call still applies, so
 * each call ends at the nearer of the two; a nested cap narrows to the smaller one. Replacing the
 * deadline with unsafeRunDatabaseOperationsWithIndependentDeadline keeps the cap.
 */
export function runDatabaseOperationsWithPerCallCap<Result>(
  capMs: number,
  callback: () => Promise<Result>,
): Promise<Result> {
  if (!Number.isSafeInteger(capMs) || capMs < 1) {
    throw new RangeError(`Database per-call cap must be a positive safe integer of milliseconds. capMs=${capMs}`);
  }
  const inheritedCapMs = databasePerCallCapStorage.getStore();
  return databasePerCallCapStorage.run(
    inheritedCapMs === undefined ? capMs : Math.min(capMs, inheritedCapMs),
    callback,
  );
}

async function executeQuery<Row extends pg.QueryResultRow>(
  executor: pg.Pool | pg.PoolClient,
  text: string,
  params: ReadonlyArray<SqlValue>,
): Promise<pg.QueryResult<Row>> {
  try {
    return await executor.query<Row>(text, params as Array<unknown>);
  } catch (error) {
    // A pool executor checks a connection out before it runs the statement, so a checkout or
    // handshake timeout surfaces here too.
    throw toDatabasePoolBoundaryError(error);
  }
}

async function applyDatabaseScopeInExecutor(
  executor: DatabaseExecutor,
  userId: string,
  workspaceId: string | null,
): Promise<void> {
  await executor.query(
    [
      "SELECT auth.assert_account_write_scope($1),",
      "set_config('app.user_id', $1, true),",
      "set_config('app.workspace_id', $2, true)",
    ].join(" "),
    [userId, workspaceId ?? ""],
  );
}

async function commitTransaction(client: pg.PoolClient): Promise<unknown | null> {
  try {
    await client.query("COMMIT");
    return null;
  } catch (error) {
    return error;
  }
}

async function rollbackTransaction(client: pg.PoolClient): Promise<unknown | null> {
  try {
    await client.query("ROLLBACK");
    return null;
  } catch (rollbackError) {
    return rollbackError;
  }
}

function toClientReleaseError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }

  return new Error(String(error));
}

function logUnsafeTransactionRollbackFailure(originalError: unknown, rollbackError: unknown): void {
  const originalFields = getDatabaseErrorFields(originalError);
  const rollbackFields = getDatabaseErrorFields(rollbackError);
  captureBackendRuntimeWarning({
    action: "unsafe_transaction_rollback_failed",
    scope: createBackendRuntimeObservationScope(),
    details: {
      originalSqlState: originalFields.sqlState,
      originalErrorCode: originalFields.errorCode,
      originalErrorClass: originalFields.errorClass,
      originalErrorMessage: originalFields.errorMessage,
      rollbackSqlState: rollbackFields.sqlState,
      rollbackErrorCode: rollbackFields.errorCode,
      rollbackErrorClass: rollbackFields.errorClass,
      rollbackErrorMessage: rollbackFields.errorMessage,
    },
  });
}

function tryLogUnsafeTransactionRollbackFailure(originalError: unknown, rollbackError: unknown): void {
  try {
    logUnsafeTransactionRollbackFailure(originalError, rollbackError);
  } catch {
    // Observability must not mask the original transaction failure.
  }
}

export async function applyUserDatabaseScopeInExecutor(
  executor: DatabaseExecutor,
  scope: UserDatabaseScope,
): Promise<void> {
  await applyDatabaseScopeInExecutor(executor, scope.userId, null);
}

export async function applyWorkspaceDatabaseScopeInExecutor(
  executor: DatabaseExecutor,
  scope: WorkspaceDatabaseScope,
): Promise<void> {
  await applyDatabaseScopeInExecutor(executor, scope.userId, scope.workspaceId);
}

/**
 * Executes one privileged query without applying any request scope.
 * Only auth/bootstrap/system code should use this entrypoint.
 */
export async function unsafeQuery<Row extends pg.QueryResultRow>(
  text: string,
  params: ReadonlyArray<SqlValue>,
): Promise<pg.QueryResult<Row>> {
  const deadlineAtMs = resolveAmbientDatabaseCallDeadline();
  if (deadlineAtMs !== undefined) {
    return unsafeQueryWithDeadline(deadlineAtMs, text, params);
  }
  return executeQuery<Row>(await getPool(), text, params);
}

export async function unsafeQueryWithDeadline<Row extends pg.QueryResultRow>(
  deadlineAtMs: number,
  text: string,
  params: ReadonlyArray<SqlValue>,
): Promise<pg.QueryResult<Row>> {
  const effectiveDeadlineAtMs = resolveDatabaseCallDeadline(deadlineAtMs);
  validateDatabaseDeadline(effectiveDeadlineAtMs);
  return queryWithPostgresDeadline<Row>(
    await getPoolUntilDeadline(effectiveDeadlineAtMs),
    effectiveDeadlineAtMs,
    text,
    params,
  );
}

/**
 * Opens one privileged transaction without applying any request scope.
 * Callers must set any needed user/workspace scope explicitly.
 */
export async function unsafeTransaction<Result>(
  callback: (executor: DatabaseExecutor) => Promise<Result>,
): Promise<Result> {
  const deadlineAtMs = resolveAmbientDatabaseCallDeadline();
  if (deadlineAtMs !== undefined) {
    return unsafeTransactionWithDeadline(deadlineAtMs, callback);
  }
  return unsafeTransactionWithBeginStatement("BEGIN", callback);
}

export async function unsafeTransactionWithDeadline<Result>(
  deadlineAtMs: number,
  callback: (executor: DatabaseExecutor) => Promise<Result>,
): Promise<Result> {
  const effectiveDeadlineAtMs = resolveDatabaseCallDeadline(deadlineAtMs);
  validateDatabaseDeadline(effectiveDeadlineAtMs);
  return transactionWithPostgresDeadline(
    await getPoolUntilDeadline(effectiveDeadlineAtMs),
    effectiveDeadlineAtMs,
    callback,
  );
}

export async function unsafeRepeatableReadTransaction<Result>(
  callback: (executor: DatabaseExecutor) => Promise<Result>,
): Promise<Result> {
  const deadlineAtMs = resolveAmbientDatabaseCallDeadline();
  if (deadlineAtMs !== undefined) {
    return repeatableReadTransactionWithPostgresDeadline(
      await getPoolUntilDeadline(deadlineAtMs),
      deadlineAtMs,
      callback,
    );
  }
  return unsafeTransactionWithBeginStatement(
    "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ",
    callback,
  );
}

export async function unsafeRepeatableReadReadOnlyTransaction<Result>(
  callback: (executor: DatabaseExecutor) => Promise<Result>,
): Promise<Result> {
  const deadlineAtMs = resolveAmbientDatabaseCallDeadline();
  if (deadlineAtMs !== undefined) {
    return repeatableReadReadOnlyTransactionWithPostgresDeadline(
      await getPoolUntilDeadline(deadlineAtMs),
      deadlineAtMs,
      callback,
    );
  }
  return unsafeTransactionWithBeginStatement(
    "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
    callback,
  );
}

async function unsafeTransactionWithBeginStatement<Result>(
  beginStatement: string,
  callback: (executor: DatabaseExecutor) => Promise<Result>,
): Promise<Result> {
  let client: pg.PoolClient;
  try {
    client = await (await getPool()).connect();
  } catch (error) {
    throw toDatabasePoolBoundaryError(error);
  }

  const executor: DatabaseExecutor = {
    query<Row extends pg.QueryResultRow>(
      text: string,
      params: ReadonlyArray<SqlValue>,
    ): Promise<pg.QueryResult<Row>> {
      return executeQuery<Row>(client, text, params);
    },
  };

  let releaseError: Error | undefined;
  try {
    try {
      await client.query(beginStatement);
    } catch (error) {
      releaseError = toClientReleaseError(error);
      throw toDatabaseBoundaryError(error);
    }

    let result: Result;
    try {
      result = await callback(executor);
    } catch (error) {
      const rollbackError = await rollbackTransaction(client);
      if (rollbackError !== null) {
        releaseError = toClientReleaseError(rollbackError);
        tryLogUnsafeTransactionRollbackFailure(error, rollbackError);
        throw toDatabaseBoundaryError(error);
      }

      throw toDatabaseBoundaryError(error);
    }

    const commitError = await commitTransaction(client);
    if (commitError !== null) {
      releaseError = toClientReleaseError(commitError);
      throw toDatabaseCommitBoundaryError(commitError);
    }

    return result;
  } finally {
    if (releaseError === undefined) {
      client.release();
    } else {
      client.release(releaseError);
    }
  }
}
