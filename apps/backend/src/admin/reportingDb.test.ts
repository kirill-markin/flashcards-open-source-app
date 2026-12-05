import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import pg from "pg";
import {
  initializeBackendSentryWithDeps,
  resetBackendSentryForTests,
} from "../observability/sentry";

function createCodedError(code: string, message: string): Error & Readonly<{ code: string }> {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

test("withReportingReadOnlyTransaction preserves original error when rollback cleanup fails", async () => {
  const originalConnect = pg.Pool.prototype.connect;
  const originalWarn = console.warn;
  const originalReportingDatabaseUrl = process.env.REPORTING_DATABASE_URL;
  const originalReportingSecretArn = process.env.REPORTING_DB_SECRET_ARN;
  const originalError = createCodedError("42601", "syntax error at or near select");
  const rollbackError = createCodedError("57P01", "terminating connection due to administrator command");
  const executedStatements: Array<string> = [];
  const warningRecords: Array<Readonly<Record<string, unknown>>> = [];
  const releaseArguments: Array<Error | boolean | undefined> = [];

  const client = Object.assign(new EventEmitter(), {
    query: async (statement: string): Promise<pg.QueryResult<pg.QueryResultRow>> => {
      executedStatements.push(statement);
      if (statement === "ROLLBACK") {
        throw rollbackError;
      }

      return {
        command: statement,
        rowCount: 0,
        oid: 0,
        rows: [],
        fields: [],
      };
    },
    release: (error?: Error | boolean): void => {
      releaseArguments.push(error);
    },
  });

  process.env.REPORTING_DATABASE_URL = "postgresql://user:pass@localhost:5432/reporting";
  delete process.env.REPORTING_DB_SECRET_ARN;
  pg.Pool.prototype.connect = async (): Promise<pg.PoolClient> => client as pg.PoolClient;
  initializeBackendSentryWithDeps("backend-api", {}, { init: () => {} });
  console.warn = (message?: unknown): void => {
    if (typeof message !== "object" || message === null) {
      throw new Error("Expected rollback warning log to be a structured record object.");
    }

    warningRecords.push(message as Readonly<Record<string, unknown>>);
  };

  try {
    const { withReportingReadOnlyTransaction } = await import("./reportingDb");

    await assert.rejects(
      withReportingReadOnlyTransaction(async () => {
        throw originalError;
      }),
      (error: unknown) => error === originalError,
    );
  } finally {
    pg.Pool.prototype.connect = originalConnect;
    console.warn = originalWarn;
    resetBackendSentryForTests();
    if (originalReportingDatabaseUrl === undefined) {
      delete process.env.REPORTING_DATABASE_URL;
    } else {
      process.env.REPORTING_DATABASE_URL = originalReportingDatabaseUrl;
    }

    if (originalReportingSecretArn === undefined) {
      delete process.env.REPORTING_DB_SECRET_ARN;
    } else {
      process.env.REPORTING_DB_SECRET_ARN = originalReportingSecretArn;
    }
  }

  assert.deepEqual(executedStatements, [
    "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
    "ROLLBACK",
  ]);
  assert.deepEqual(releaseArguments, [true]);
  assert.deepEqual(warningRecords, [
    {
      domain: "backend",
      action: "reporting_read_only_transaction_rollback_failed",
      service: "backend-api",
      requestId: null,
      route: null,
      method: null,
      userId: null,
      workspaceId: null,
      chatRequestId: null,
      runId: null,
      sessionId: null,
      clientAppVersion: null,
      clientPlatform: null,
      originalSqlState: "42601",
      originalErrorCode: "42601",
      originalErrorClass: "Error",
      originalErrorMessage: "syntax error at or near select",
      rollbackSqlState: "57P01",
      rollbackErrorCode: "57P01",
      rollbackErrorClass: "Error",
      rollbackErrorMessage: "terminating connection due to administrator command",
    },
  ]);
});
