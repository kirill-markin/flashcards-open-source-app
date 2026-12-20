import pg from "pg";
import { resolveAmbientDatabaseCallDeadline, type DatabaseExecutor } from "../database/core";
import {
  repeatableReadReadOnlyTransactionWithPostgresDeadline,
  resolvePostgresPoolUntilDeadline,
} from "../database/deadline";
import {
  getDatabaseErrorFields,
  logDatabasePoolError,
  toDatabaseBoundaryError,
  toDatabasePoolBoundaryError,
  withTransientDatabaseRetry,
} from "../database/transient";
import {
  captureBackendWarning,
  createBackendRuntimeObservationScope,
} from "../observability/sentry";
import { getDatabaseCredentialsSecret, getDatabaseCredentialsSecretWithAbortSignal } from "../aws/secrets";

const reportingPoolMaxConnections = 2;
const reportingPoolConnectionTimeoutMs = 5_000;

let reportingDatabaseUrl: string | undefined;
const getReportingPool = createReportingPoolProvider(reportingPoolMaxConnections);
// Local Admin serves every request in one process. Cancellation must still run with both reports busy.
const getCancellationPool = createReportingPoolProvider(1);

async function getReportingDatabaseUrl(signal: AbortSignal | null): Promise<string> {
  if (reportingDatabaseUrl !== undefined) {
    return reportingDatabaseUrl;
  }

  const secretArn = process.env.REPORTING_DB_SECRET_ARN;
  if (secretArn !== undefined && secretArn !== "") {
    const secret = signal === null
      ? await getDatabaseCredentialsSecret(secretArn)
      : await getDatabaseCredentialsSecretWithAbortSignal(secretArn, signal);
    signal?.throwIfAborted();
    const host = process.env.DB_HOST;
    const dbName = process.env.DB_NAME;
    if (host === undefined || host.trim() === "" || dbName === undefined || dbName.trim() === "") {
      throw new Error("DB_HOST and DB_NAME are required when REPORTING_DB_SECRET_ARN is set");
    }

    reportingDatabaseUrl = `postgresql://${secret.username}:${encodeURIComponent(secret.password)}@${host}:5432/${dbName}`;
    return reportingDatabaseUrl;
  }

  const localDatabaseUrl = process.env.REPORTING_DATABASE_URL;
  if (localDatabaseUrl === undefined || localDatabaseUrl.trim() === "") {
    throw new Error("REPORTING_DATABASE_URL is required when REPORTING_DB_SECRET_ARN is not set");
  }

  reportingDatabaseUrl = localDatabaseUrl;
  return reportingDatabaseUrl;
}

type ReportingPoolProvider = (signal: AbortSignal | null) => Promise<pg.Pool>;

function createReportingPoolProvider(max: number): ReportingPoolProvider {
  let reportingPool: pg.Pool | undefined;
  return async (signal) => {
    if (reportingPool !== undefined) {
      return reportingPool;
    }

    const connectionString = await getReportingDatabaseUrl(signal);
    signal?.throwIfAborted();
    if (reportingPool !== undefined) {
      return reportingPool;
    }

    const ssl = process.env.REPORTING_DB_SECRET_ARN !== undefined && process.env.REPORTING_DB_SECRET_ARN !== "";
    reportingPool = new pg.Pool({
      connectionString,
      ssl,
      max,
      connectionTimeoutMillis: reportingPoolConnectionTimeoutMs,
    });
    reportingPool.on("error", (error: Error): void => {
      logDatabasePoolError("reporting", error);
    });
    return reportingPool;
  };
}

async function connectReportingClient(
  getPool: ReportingPoolProvider,
  signal: AbortSignal | null,
): Promise<pg.PoolClient> {
  return withTransientDatabaseRetry(
    async () => {
      signal?.throwIfAborted();
      try {
        const pool = await getPool(signal);
        signal?.throwIfAborted();
        return await pool.connect();
      } catch (error) {
        signal?.throwIfAborted();
        throw toDatabasePoolBoundaryError(error);
      }
    },
    createBackendRuntimeObservationScope,
  );
}

async function executeReportingTransactionCommand(
  client: pg.PoolClient,
  command: string,
): Promise<void> {
  try {
    await client.query(command);
  } catch (error) {
    throw toDatabaseBoundaryError(error);
  }
}

function logReportingRollbackFailure(originalError: unknown, rollbackError: unknown): void {
  const originalFields = getDatabaseErrorFields(originalError);
  const rollbackFields = getDatabaseErrorFields(rollbackError);
  captureBackendWarning({
    action: "reporting_read_only_transaction_rollback_failed",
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

function tryLogReportingRollbackFailure(originalError: unknown, rollbackError: unknown): void {
  try {
    logReportingRollbackFailure(originalError, rollbackError);
  } catch {
    // Observability must not mask the original reporting transaction failure.
  }
}

async function rollbackReportingTransaction(client: pg.PoolClient): Promise<unknown | null> {
  try {
    await client.query("ROLLBACK");
    return null;
  } catch (rollbackError) {
    return rollbackError;
  }
}

export async function withReportingClient<Result>(
  run: (client: pg.PoolClient) => Promise<Result>,
): Promise<Result> {
  return runWithReportingClient(getReportingPool, run);
}

export async function withReportingCancellationClient(
  run: (client: pg.PoolClient) => Promise<void>,
): Promise<void> {
  return runWithReportingClient(getCancellationPool, run);
}

async function runWithReportingClient<Result>(
  getPool: ReportingPoolProvider,
  run: (client: pg.PoolClient) => Promise<Result>,
): Promise<Result> {
  const client = await connectReportingClient(getPool, null);
  const onClientError = (error: Error): void => logDatabasePoolError("reporting", error);
  client.on("error", onClientError);
  try {
    return await run(client);
  } catch (error) {
    throw toDatabaseBoundaryError(error);
  } finally {
    // Idle Lambda containers must not retain the reporting role's limited connections.
    client.release(true);
    client.removeListener("error", onClientError);
  }
}

export async function withReportingReadOnlyTransaction<Result>(
  run: (client: pg.PoolClient) => Promise<Result>,
  signal?: AbortSignal,
): Promise<Result> {
  const client = await connectReportingClient(getReportingPool, signal ?? null);
  // pg cannot abort an in-progress checkout. Discard a late client before starting a transaction.
  if (signal?.aborted) {
    client.release(true);
    throw signal.reason;
  }
  const onClientError = (error: Error): void => logDatabasePoolError("reporting transaction", error);
  client.on("error", onClientError);
  try {
    await executeReportingTransactionCommand(client, "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await run(client);
    await executeReportingTransactionCommand(client, "COMMIT");
    return result;
  } catch (error) {
    const rollbackError = await rollbackReportingTransaction(client);
    if (rollbackError !== null) {
      tryLogReportingRollbackFailure(error, rollbackError);
      throw toDatabaseBoundaryError(error);
    }

    throw toDatabaseBoundaryError(error);
  } finally {
    client.release(true);
    client.removeListener("error", onClientError);
  }
}

export async function readReportingTransactionTimestamp(executor: Pick<pg.PoolClient, "query">): Promise<string> {
  const result = await executor.query<Readonly<{ generated_at_utc: string }>>(
    `SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS generated_at_utc`,
  );
  const generatedAtUtc = result.rows[0]?.generated_at_utc;
  if (generatedAtUtc === undefined) throw new Error("Could not read the reporting transaction time.");
  return generatedAtUtc;
}

export async function withReportingReadOnlyExecutor<Result>(
  run: (executor: DatabaseExecutor) => Promise<Result>,
): Promise<Result> {
  const deadlineAtMs = resolveAmbientDatabaseCallDeadline();
  if (deadlineAtMs === undefined) {
    return withReportingReadOnlyTransaction((client) => run({
      query: (text, params) => client.query(text, [...params]),
    }));
  }
  const pool = await resolvePostgresPoolUntilDeadline(deadlineAtMs, getReportingPool);
  return repeatableReadReadOnlyTransactionWithPostgresDeadline(pool, deadlineAtMs, run);
}
