import { runChatSqlExecute, runChatSqlExecuteWithReceipt, runChatSqlQuery } from "../../aiTools/agentSql";
import { readChatSqlBatchStatus } from "../../aiTools/agentSql/chatBatchReceipt";
import {
  buildAgentSqlToolPayload,
  SQL_EXECUTE_TOOL_INPUT_SCHEMA,
  SQL_EXECUTE_TOOL_NAME,
  SQL_QUERY_TOOL_INPUT_SCHEMA,
  SQL_QUERY_TOOL_NAME,
} from "../../aiTools/toolContract/sqlToolContract";
import { createToolSuccessResult, createWholeSqlToolSuccessResult } from "../../chat/openai/tools/toolResults";
import {
  ChatRunClaimBusyError,
  InactiveChatRunClaimError,
  type ChatRunClaimFenceParams,
} from "../../chat/runs/claimFence";
import {
  chatSqlConnectionId,
  createChatSqlOperationDependencies,
  createSqlToolFailure,
  createSqlToolSuccessTelemetry,
  type SqlToolTelemetry,
} from "../../chat/sqlTools";
import { setAgentToolWorkspaceId } from "../../productAnalytics/serverFacts/agentToolCalls";
import type { AiChatRunClientDevice } from "../../productAnalytics/serverFacts/reviewAnswers";
import { resolveAccessibleChatWorkspaceId } from "../../server/requestContext";
import { HttpError } from "../../shared/errors";
import { chatKeyedSqlRecovery } from "./batchKey";

type ChatSandboxSqlRequestFields = Readonly<{ sql: string; workspaceId: string | null }>;

export type ChatSandboxSqlRequest = ChatSandboxSqlRequestFields & (
  | Readonly<{ kind: "query"; batchKey?: never }>
  | Readonly<{ kind: "execute"; batchKey?: string }>
  | Readonly<{ kind: "batchStatus"; batchKey: string }>
);

export type ChatSandboxSqlCall = Readonly<{
  /** The tool's JSON result, which the bridge answers with. */
  output: string;
  sqlTelemetry: SqlToolTelemetry;
}>;

function sandboxSqlToolName(kind: ChatSandboxSqlRequest["kind"]): string {
  return kind === "batchStatus"
    ? "sql_batch_status"
    : kind === "query" ? SQL_QUERY_TOOL_NAME : SQL_EXECUTE_TOOL_NAME;
}

function createKeyedSqlErrorMessage(message: string, code: string | null): string {
  if (code === "DATABASE_COMMIT_OUTCOME_UNKNOWN") {
    return `The database did not confirm whether this batch committed. ${chatKeyedSqlRecovery}`;
  }
  if (code === "QUERY_TIME_LIMIT_EXCEEDED") {
    return `This attempt timed out and rolled back. Confirm that no attempt committed before splitting. ${chatKeyedSqlRecovery}`;
  }
  if (code === "SERVICE_UNAVAILABLE") {
    return `${message} ${chatKeyedSqlRecovery}`;
  }
  return message;
}

export function createChatSandboxSqlFailure(
  request: ChatSandboxSqlRequest,
  error: unknown,
  startedAt: number,
): ChatSandboxSqlCall {
  if (error instanceof InactiveChatRunClaimError || error instanceof ChatRunClaimBusyError) {
    throw error;
  }
  const { kind, sql, batchKey } = request;
  const toolName = sandboxSqlToolName(kind);
  if (kind === "batchStatus" && error instanceof HttpError
    && (error.code === "QUERY_TIME_LIMIT_EXCEEDED" || error.code === "DATABASE_COMMIT_OUTCOME_UNKNOWN")
  ) {
    const statusError = new HttpError(
      error.statusCode,
      "The receipt check did not return a confirmed result. Retry tools.sql.batchStatus with the original key and byte-for-byte SQL.",
      error.code === "QUERY_TIME_LIMIT_EXCEEDED" ? "CHAT_SANDBOX_SQL_BATCH_STATUS_TIMEOUT" : "CHAT_SANDBOX_SQL_BATCH_STATUS_UNCONFIRMED",
      undefined,
      error,
    );
    return createSqlToolFailure(toolName, sql, statusError, startedAt, (message) => message);
  }
  return createSqlToolFailure(toolName, sql, error, startedAt, (message, code) => {
    if (code === "CHAT_SANDBOX_SQL_BATCH_STATUS_TIMEOUT" || code === "CHAT_SANDBOX_SQL_BATCH_STATUS_UNCONFIRMED") {
      return message;
    }
    return kind === "execute" && batchKey !== undefined ? createKeyedSqlErrorMessage(message, code) : undefined;
  });
}

/**
 * A read answer above this would exceed Lambda's 6 MB response limit and reach the sandbox as an
 * opaque gateway error. Only a read is refused for it: a write has already committed by then.
 */
const maximumChatSandboxReadOutputBytes = 4 * 1024 * 1024;

// The command's code reads the detailed SQL result, so the model's output budget does not apply.
export async function executeChatSandboxSqlCall(
  request: ChatSandboxSqlRequest,
  claim: ChatRunClaimFenceParams,
  runClientDevice: AiChatRunClientDevice | null,
): Promise<ChatSandboxSqlCall> {
  const { kind, sql, workspaceId: explicitWorkspaceId, batchKey } = request;
  const toolName = sandboxSqlToolName(kind);
  const startedAt = Date.now();
  try {
    const rawInput = explicitWorkspaceId === null ? { sql } : { sql, workspaceId: explicitWorkspaceId };
    const parsed = kind === "query"
      ? SQL_QUERY_TOOL_INPUT_SCHEMA.parse(rawInput)
      : SQL_EXECUTE_TOOL_INPUT_SCHEMA.parse(rawInput);
    if (batchKey !== undefined && parsed.workspaceId !== undefined
      && parsed.workspaceId.toLowerCase() !== claim.workspaceId
    ) {
      throw new HttpError(
        400,
        "A batch key is scoped to this chat's workspace. Omit workspaceId or use this chat's workspaceId.",
        "CHAT_SANDBOX_SQL_BATCH_WORKSPACE",
      );
    }
    const workspaceId = await resolveAccessibleChatWorkspaceId(
      { userId: claim.userId, selectedWorkspaceId: claim.workspaceId },
      batchKey === undefined ? parsed.workspaceId : undefined,
    );
    setAgentToolWorkspaceId(workspaceId);
    if (kind === "batchStatus") {
      const status = await readChatSqlBatchStatus(claim, batchKey, sql);
      return {
        output: createToolSuccessResult(toolName, { workspaceId, batchKey, ...status }),
        sqlTelemetry: {
          succeeded: true,
          errorCode: null,
          errorClass: null,
          dialectReason: null,
          statementType: null,
          statementCount: null,
          rowOrAffectedCount: status.status === "committed" ? status.affectedCount : null,
          durationMs: Date.now() - startedAt,
        },
      };
    }
    const sqlContext = {
      userId: claim.userId,
      workspaceId,
      selectedWorkspaceId: claim.workspaceId,
      connectionId: chatSqlConnectionId,
      surface: "chat-sandbox",
      caller: null,
    } as const;
    const operationDependencies = createChatSqlOperationDependencies(null, runClientDevice);
    if (batchKey !== undefined) {
      const result = await runChatSqlExecuteWithReceipt(sqlContext, sql, operationDependencies, {
        claim,
        batchKey,
      });
      return {
        output: createToolSuccessResult(toolName, {
          workspaceId,
          batchKey,
          affectedCount: result.data.affectedCountTotal,
          replayed: result.replayed === true,
        }),
        sqlTelemetry: createSqlToolSuccessTelemetry(result.data, startedAt),
      };
    }
    const result = kind === "query"
      ? await runChatSqlQuery(sqlContext, parsed.sql, operationDependencies)
      : await runChatSqlExecute(sqlContext, parsed.sql, operationDependencies, claim);
    const output = createWholeSqlToolSuccessResult(toolName, {
      sql: parsed.sql,
      data: buildAgentSqlToolPayload(result.data, workspaceId),
    });
    if (kind === "query" && Buffer.byteLength(output) > maximumChatSandboxReadOutputBytes) {
      throw new HttpError(
        400,
        `The result is too large to return (${Buffer.byteLength(output)} bytes, limit ${maximumChatSandboxReadOutputBytes}). Read fewer rows per call: split a batch into separate calls, lower LIMIT, or SELECT fewer columns.`,
        "QUERY_RESULT_TOO_LARGE",
      );
    }

    return { output, sqlTelemetry: createSqlToolSuccessTelemetry(result.data, startedAt) };
  } catch (error) {
    return createChatSandboxSqlFailure(request, error, startedAt);
  }
}
