import { createHash } from "node:crypto";
import type { ChatRunClaimFenceParams } from "../chat/runs/claimFence";
import { isSqlBatchCountKey, type SqlBatchCountKey } from "../productAnalytics/catalog";
import { recordAgentToolSql } from "../productAnalytics/serverFacts/agentToolCalls";
import { cutHeadAtCodePoint } from "../shared/codePointCuts";
import { HttpError } from "../shared/errors";
import { logAgentSqlEvent } from "../server/logging";
import { executeWithinAgentSqlDatabaseTimeBudget } from "./agentSql/databaseTimeBudget";
import { writeAgentSqlFailureRecord } from "./agentSql/failureLog";
import {
  DEFAULT_AGENT_TOOL_OPERATION_DEPENDENCIES,
  type AgentToolOperationDependencies,
} from "./agentSql/operations";
import {
  parseSqlStatement,
  splitSqlStatements,
  type ParsedSqlStatement,
} from "./sqlDialect";
import { executeSqlMutationBatch } from "./agentSql/batchMutation";
import { createChatSqlBatchFingerprint, type ChatSqlBatchReceipt } from "./agentSql/chatBatchReceipt";
import { executeSqlReadBatch, executeSqlReadStatement } from "./agentSql/readExecution";
import {
  assertSqlResultWithinSizeBudget,
  reduceBatchMutationResultToSizeBudget,
  reduceMutationResultToSizeBudget,
  truncateReadResultToSizeBudget,
  type AgentSqlEmission,
  type AgentSqlResultMeasure,
} from "./agentSql/resultBudget";
import {
  isSqlMutationStatement,
  isSqlReadStatement,
  type AgentSqlContext,
  type AgentSqlExecutionResult,
  type AgentSqlMutationStatement,
  type AgentSqlPayload,
  type AgentSqlReadStatement,
  type AgentSqlSinglePayload,
} from "./agentSql/shared";
import { executeSqlMutationStatement } from "./agentSql/singleMutation";
import { buildInvalidSqlError, SqlDialectError } from "./sqlErrors";
import { MAX_SQL_BATCH_STATEMENT_COUNT } from "./toolContract/sqlToolLimits";

export type {
  AgentSqlExecutionResult,
  AgentSqlPayload,
} from "./agentSql/shared";

function parseSingleStatementSql(sql: string): ParsedSqlStatement {
  try {
    return parseSqlStatement(sql);
  } catch (error) {
    if (error instanceof SqlDialectError) {
      throw buildInvalidSqlError(error.message, error.reason, error.rejectedName);
    }

    throw error;
  }
}

function splitStatementSqls(sql: string): ReadonlyArray<string> {
  try {
    return splitSqlStatements(sql);
  } catch (error) {
    if (error instanceof SqlDialectError) {
      throw buildInvalidSqlError(error.message, error.reason, error.rejectedName);
    }

    throw error;
  }
}

function parseBatchStatements(statementSqls: ReadonlyArray<string>): ReadonlyArray<ParsedSqlStatement> {
  return statementSqls.map((statementSql, index) => {
    try {
      return parseSqlStatement(statementSql);
    } catch (error) {
      if (error instanceof SqlDialectError) {
        throw buildInvalidSqlError(`SQL batch statement ${index + 1} failed: ${error.message}`, error.reason, error.rejectedName);
      }

      throw error;
    }
  });
}

function parseSqlBatch(sql: string): ReadonlyArray<ParsedSqlStatement> {
  const statementSqls = splitStatementSqls(sql);

  if (statementSqls.length === 0) {
    throw buildInvalidSqlError("sql must not be empty", "empty_sql", null);
  }

  if (statementSqls.length > MAX_SQL_BATCH_STATEMENT_COUNT) {
    throw buildInvalidSqlError(`SQL batch must contain at most ${MAX_SQL_BATCH_STATEMENT_COUNT} statements`, "batch_too_large", null);
  }

  if (statementSqls.length === 1) {
    return [parseSingleStatementSql(sql)];
  }

  return parseBatchStatements(statementSqls);
}

function toStatementSqls(sql: string, statements: ReadonlyArray<ParsedSqlStatement>): ReadonlyArray<string> {
  if (statements.length === 1) {
    return [sql];
  }

  return splitStatementSqls(sql);
}

function getAgentSqlFingerprint(sql: string): string {
  return createHash("sha256")
    .update(sql)
    .digest("hex");
}

function getSingleStatementRowOrAffectedCount(payload: AgentSqlSinglePayload): number {
  return "rowCount" in payload ? payload.rowCount : payload.affectedCount;
}

function getAgentSqlRowOrAffectedCount(payload: AgentSqlPayload): number {
  if (payload.statementType === "batch") {
    return payload.statements.reduce(
      (total, statement) => total + getSingleStatementRowOrAffectedCount(statement),
      0,
    );
  }

  return getSingleStatementRowOrAffectedCount(payload);
}

function getSqlBatchCounts(statements: ReadonlyArray<AgentSqlSinglePayload>): Partial<Record<SqlBatchCountKey, number>> {
  const counts: Partial<Record<SqlBatchCountKey, number>> = {};
  for (const { statementType, resource } of statements) {
    const key = statementType === "show_tables" ? "sql_batch_show_tables" : `sql_batch_${statementType}_${resource}`;
    if (!isSqlBatchCountKey(key)) {
      console.warn({ domain: "backend", action: "unknown_sql_batch_property", statementType, resource });
      return {};
    }
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function getAgentSqlStatementCount(payload: AgentSqlPayload): number {
  return payload.statementType === "batch" ? payload.statementCount : 1;
}

/**
 * Reads the payload's own omission marker. Read payloads carry none, because no
 * read drops all of its rows: an oversized single `SELECT` keeps the rows that
 * fit and marks itself `data.rowsTruncated`, which `getAgentSqlRowsTruncated`
 * below records separately, whenever dropping rows leaves at least one row that
 * fits, and every other oversized read is rejected on the MCP and REST
 * surfaces, while the chat surface caps its tool output instead of rejecting.
 */
function getAgentSqlRowsOmitted(payload: AgentSqlPayload): boolean {
  return "rowsOmitted" in payload ? payload.rowsOmitted : false;
}

/**
 * Reads the payload's own truncation marker, the read counterpart of
 * `getAgentSqlRowsOmitted` above.
 *
 * Only a single read payload carries the marker, so a mutation and a batch
 * record `null` rather than `false`: neither can be truncated, and `false`
 * there would read as a payload that was measured and kept whole.
 */
function getAgentSqlRowsTruncated(payload: AgentSqlPayload): boolean | null {
  return "rowsTruncated" in payload ? payload.rowsTruncated : null;
}

function getAgentSqlErrorCode(error: unknown): string | null {
  return error instanceof HttpError ? error.code : null;
}

/**
 * Reads the dialect's reason for a rejection defensively: the first validation
 * issue code carried by the failure, treated as an opaque value. The dialect
 * owns that vocabulary (`SqlDialectReason` in `./sqlErrors`), so nothing here
 * may depend on which values appear.
 */
function getAgentSqlDialectReason(error: unknown): string | null {
  if (error instanceof HttpError) {
    const validationIssues = error.details?.validationIssues ?? [];
    return validationIssues.length === 0 ? null : validationIssues[0].code;
  }

  return null;
}

/**
 * Reads the identifier, function, or keyword the dialect refused, which only
 * `buildInvalidSqlError` sets, so every other failure records null.
 */
function getAgentSqlRejectedName(error: unknown): string | null {
  return error instanceof HttpError ? error.details?.sqlRejectedName ?? null : null;
}

/**
 * Reads the same minification-safe `error.name` that `getBackendErrorLogDetails`
 * records. The constructor binding is not usable here: backend Lambdas are
 * bundled with esbuild `minify: true` and no `keepNames`, so `constructor.name`
 * would be a mangled label that changes between deploys.
 */
function getAgentSqlErrorClass(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

// Keep one record well below the CloudWatch event size limit; `sqlLength` still counts the whole statement.
const maximumRecordedSqlChars = 64_000;
const maximumRecordedErrorMessageChars = 20_000;

function getAgentSqlErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Emits exactly one structured `agent_sql` record per execution, on success and
 * on failure alike, so the failure ratio of the agent SQL surface is computable
 * per surface and per caller instead of being invisible.
 *
 * It must stay wrapped around the executor bodies below, i.e. *inside*
 * `runSqlQuery` / `runSqlExecute` / `runChatSqlQuery` / `runChatSqlExecute`. The MCP tool handlers in
 * `apps/backend/src/mcp/server.ts` catch their own errors and answer with a
 * `CallToolResult`, so nothing above them ever reaches `app.onError`; anything
 * recorded higher up would leave every MCP dialect rejection unobserved, which
 * is the blind spot this exists to close.
 *
 * An MCP record carries no SQL text or error message: the Claude connector
 * directory forbids collecting extraneous conversation data, even for logging,
 * and the Lambda log groups never expire. Dialect and batch errors quote the offending
 * SQL fragment verbatim, so the message is SQL text too. An MCP failure's full
 * SQL and message go to the 30-day failure log (`./agentSql/failureLog.ts`)
 * instead.
 *
 * `execute` hands over the emitted result together with the size the budget
 * helpers already measured for it, so `resultChars` is the size of the payload
 * the surface really sent and can never drift from the size the guard enforces.
 *
 * The wrapped execution is also the one place every agent SQL surface passes
 * through, so it is where the database time budget is applied. It bounds the
 * database work of the execution, not `durationMs`, which is measured from here
 * and so also covers the post-commit server-facts drain that the budget
 * deliberately leaves outside itself: a committing write is legitimately
 * recorded above the budget by that tail. An execution the budget cancels is
 * recorded here as a failure like any other. Nothing else is changed on the way
 * through.
 */
async function withAgentSqlTelemetry<Result extends AgentSqlExecutionResult>(
  context: AgentSqlContext,
  sql: string,
  execute: () => Promise<AgentSqlEmission<Result>>,
): Promise<Result> {
  const startedAt = Date.now();
  const recordsSqlText = context.surface !== "mcp";
  const executionDetails = {
    userId: context.userId,
    workspaceId: context.workspaceId,
    surface: context.surface,
    caller: context.caller ?? null,
    connectionId: context.connectionId,
    sql: recordsSqlText ? cutHeadAtCodePoint(sql, maximumRecordedSqlChars) : null,
    sqlLength: sql.length,
    sqlFingerprint: getAgentSqlFingerprint(sql),
  };

  try {
    const { result, resultChars } = await executeWithinAgentSqlDatabaseTimeBudget(execute);
    const rowOrAffectedCount = getAgentSqlRowOrAffectedCount(result.data);
    recordAgentToolSql(context.workspaceId, {
      operation: result.data.statementType,
      resource: result.data.resource,
      rowCount: rowOrAffectedCount,
      ...(context.surface === "mcp" && result.data.statementType === "batch" && {
        batchCounts: getSqlBatchCounts(result.data.statements),
      }),
    }, null);
    logAgentSqlEvent({
      ...executionDetails,
      succeeded: true,
      statementType: result.data.statementType,
      resource: result.data.resource,
      statementCount: getAgentSqlStatementCount(result.data),
      rowOrAffectedCount,
      resultChars,
      rowsOmitted: getAgentSqlRowsOmitted(result.data),
      rowsTruncated: getAgentSqlRowsTruncated(result.data),
      durationMs: Date.now() - startedAt,
      errorCode: null,
      dialectReason: null,
      rejectedName: null,
      errorClass: null,
      errorMessage: null,
    });

    return result;
  } catch (error) {
    const failureDetails = {
      errorCode: getAgentSqlErrorCode(error),
      dialectReason: getAgentSqlDialectReason(error),
      errorClass: getAgentSqlErrorClass(error),
    };
    recordAgentToolSql(context.workspaceId, null, failureDetails.errorCode);
    const errorMessage = getAgentSqlErrorMessage(error);
    logAgentSqlEvent({
      ...executionDetails,
      succeeded: false,
      statementType: null,
      resource: null,
      statementCount: null,
      rowOrAffectedCount: null,
      resultChars: null,
      rowsOmitted: null,
      rowsTruncated: null,
      durationMs: Date.now() - startedAt,
      ...failureDetails,
      rejectedName: getAgentSqlRejectedName(error),
      errorMessage: recordsSqlText
        ? cutHeadAtCodePoint(errorMessage, maximumRecordedErrorMessageChars)
        : null,
    });
    if (!recordsSqlText) {
      await writeAgentSqlFailureRecord({
        surface: executionDetails.surface,
        caller: executionDetails.caller,
        userId: executionDetails.userId,
        workspaceId: executionDetails.workspaceId,
        connectionId: executionDetails.connectionId,
        sqlFingerprint: executionDetails.sqlFingerprint,
        ...failureDetails,
        sql,
        errorMessage,
      });
    }

    throw error;
  }
}

function parseSqlQueryBatch(sql: string): ReadonlyArray<AgentSqlReadStatement> {
  const statements = parseSqlBatch(sql);
  if (statements.every(isSqlReadStatement)) {
    return statements;
  }

  throw buildInvalidSqlError(
    "sql_query is read-only and accepts only SHOW TABLES, DESCRIBE, SHOW COLUMNS, and SELECT statements. Use sql_execute for INSERT, UPDATE, and DELETE.",
    "wrong_tool_for_statement",
    statements.find(isSqlMutationStatement)?.type.toUpperCase() ?? null,
  );
}

function parseSqlExecuteBatch(sql: string): ReadonlyArray<AgentSqlMutationStatement> {
  const statements = parseSqlBatch(sql);
  if (statements.every(isSqlMutationStatement)) {
    return statements;
  }

  throw buildInvalidSqlError(
    "sql_execute is write-only and accepts only INSERT, UPDATE, and DELETE statements. Use sql_query for SHOW TABLES, DESCRIBE, SHOW COLUMNS, and SELECT.",
    "wrong_tool_for_statement",
    statements.find(isSqlReadStatement)?.type.toUpperCase() ?? null,
  );
}

/**
 * Skips the Agent API result-size budget because the in-app chat tool and the
 * sandbox SQL bridge each apply their own output limit.
 */
export async function runChatSqlQuery(
  context: AgentSqlContext,
  sql: string,
  dependencies: AgentToolOperationDependencies,
) {
  return withAgentSqlTelemetry(context, sql, async (): Promise<AgentSqlEmission<AgentSqlExecutionResult>> => {
    const statements = parseSqlQueryBatch(sql);

    return {
      result: statements.length === 1
        ? await executeSqlReadStatement(dependencies, context, sql, statements[0])
        : await executeSqlReadBatch(dependencies, context, sql, statements, toStatementSqls(sql, statements)),
      resultChars: null,
    };
  });
}

/**
 * Write entrypoint for the in-app chat `sql_execute` tool and the chat
 * sandbox's SQL bridge: the direction rule of `runSqlExecute` without its
 * result-size budget, for the same reason as `runChatSqlQuery`.
 */
export async function runChatSqlExecute(
  context: AgentSqlContext,
  sql: string,
  dependencies: AgentToolOperationDependencies,
  claim: ChatRunClaimFenceParams,
) {
  return withAgentSqlTelemetry(context, sql, async (): Promise<AgentSqlEmission<AgentSqlExecutionResult>> => {
    const statements = parseSqlExecuteBatch(sql);
    const cardAdditionClaim = statements.some((statement) => statement.type === "insert" && statement.resourceName === "cards")
      ? claim
      : undefined;

    return {
      result: statements.length === 1
        ? await executeSqlMutationStatement(dependencies, context, sql, statements[0], cardAdditionClaim)
        : await executeSqlMutationBatch(
          dependencies, context, sql, statements, toStatementSqls(sql, statements),
          cardAdditionClaim === undefined ? undefined : { claim: cardAdditionClaim },
        ),
      resultChars: null,
    };
  });
}

export async function runChatSqlExecuteWithReceipt(
  context: AgentSqlContext,
  sql: string,
  dependencies: AgentToolOperationDependencies,
  batch: Omit<ChatSqlBatchReceipt, "sqlFingerprint">,
) {
  return withAgentSqlTelemetry(context, sql, async () => {
    const statements = parseSqlExecuteBatch(sql);
    if (statements.some((statement) => statement.returning !== null)) {
      throw new HttpError(
        400,
        "Keyed batches return affected counts. Remove RETURNING and use a separate SELECT for rows.",
        "CHAT_SANDBOX_SQL_BATCH_RETURNING_UNSUPPORTED",
      );
    }
    const result = await executeSqlMutationBatch(dependencies, context, sql, statements, toStatementSqls(sql, statements), {
      ...batch,
      sqlFingerprint: createChatSqlBatchFingerprint(context.workspaceId, sql),
    });
    return { result, resultChars: null };
  });
}

/**
 * Read-only entrypoint for the split external agent SQL surface (MCP
 * `sql_query` tool and `POST /agent/sql/query`). Parses the batch, rejects any
 * mutation with an actionable error that points at `sql_execute`, then runs the
 * existing read executors.
 *
 * `measureResultChars` is how the calling surface measures what it emits, so
 * the result-size budget is bound by the emitted result.
 *
 * The statement-direction parser guard (`parseSqlQueryBatch`) rejects
 * caller-authored writes. The repository read helpers reached from SELECT
 * statements also open repeatable-read `READ ONLY` transactions, so the
 * `readOnlyHint: true` annotation has a database-level guard as defense in
 * depth.
 */
export async function runSqlQuery(
  context: AgentSqlContext,
  sql: string,
  measureResultChars: AgentSqlResultMeasure,
  dependencies: AgentToolOperationDependencies = DEFAULT_AGENT_TOOL_OPERATION_DEPENDENCIES,
) {
  return withAgentSqlTelemetry(context, sql, async (): Promise<AgentSqlEmission<AgentSqlExecutionResult>> => {
    const statements = parseSqlQueryBatch(sql);
    const statementSqls = toStatementSqls(sql, statements);

    if (statements.length === 1) {
      return truncateReadResultToSizeBudget(
        await executeSqlReadStatement(dependencies, context, sql, statements[0]),
        measureResultChars,
      );
    }

    return assertSqlResultWithinSizeBudget(
      await executeSqlReadBatch(dependencies, context, sql, statements, statementSqls),
      measureResultChars,
    );
  });
}

/**
 * Write entrypoint for the split external agent SQL surface (MCP `sql_execute`
 * tool and `POST /agent/sql/execute`). Parses the batch, rejects any read with
 * an actionable error that points at `sql_query`, then runs the existing atomic
 * mutation executors.
 *
 * `measureResultChars` is how the calling surface measures what it emits, so
 * the result-size budget is bound by the emitted result.
 */
export async function runSqlExecute(
  context: AgentSqlContext,
  sql: string,
  measureResultChars: AgentSqlResultMeasure,
  dependencies: AgentToolOperationDependencies = DEFAULT_AGENT_TOOL_OPERATION_DEPENDENCIES,
) {
  return withAgentSqlTelemetry(context, sql, async (): Promise<AgentSqlEmission<AgentSqlExecutionResult>> => {
    const statements = parseSqlExecuteBatch(sql);
    const statementSqls = toStatementSqls(sql, statements);

    if (statements.length === 1) {
      return reduceMutationResultToSizeBudget(
        await executeSqlMutationStatement(dependencies, context, sql, statements[0]),
        measureResultChars,
      );
    }

    return reduceBatchMutationResultToSizeBudget(
      await executeSqlMutationBatch(dependencies, context, sql, statements, statementSqls),
      measureResultChars,
    );
  });
}
