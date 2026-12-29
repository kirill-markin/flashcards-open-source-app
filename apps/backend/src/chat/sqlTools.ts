import { z } from "zod";
import {
  DEFAULT_AGENT_TOOL_OPERATION_DEPENDENCIES,
  type AgentToolOperationDependencies,
} from "../aiTools/agentSql/operations";
import type { AgentSqlPayload } from "../aiTools/agentSql/shared";
import { createAgentToolErrorMessage } from "../aiTools/toolContract/remediationInstructions";
import type { AiChatRunClientDevice } from "../productAnalytics/serverFacts/reviewAnswers";
import { createPublicHttpErrorDetails, HttpError } from "../shared/errors";
import { ensureAIChatSyncReplica } from "../sync/identity/aiChatIdentity";
import { createToolErrorResult, type ToolErrorPayload } from "./openai/tools/toolResults";

/** There is no agent connection behind the chat, so its SQL runs under this fixed label. */
export const chatSqlConnectionId = "chat-v2";

/**
 * The chat's SQL writes, from its tools and from the sandbox's SQL bridge, carry the workspace's
 * AI-chat replica. That replica names no device, so their analytics device is aiChatClient.
 */
export function createChatSqlOperationDependencies(
  signal: AbortSignal | null,
  aiChatClient: AiChatRunClientDevice | null,
): AgentToolOperationDependencies {
  return {
    ...DEFAULT_AGENT_TOOL_OPERATION_DEPENDENCIES,
    ensureAgentSyncReplica: async (workspaceId: string, userId: string): Promise<string> =>
      ensureAIChatSyncReplica(
        workspaceId,
        userId,
        "web",
        signal,
      ),
    aiChatClient,
  };
}

export type SqlToolTelemetry = Readonly<{
  succeeded: boolean;
  errorCode: string | null;
  errorClass: string | null;
  dialectReason: string | null;
  statementType: string | null;
  statementCount: number | null;
  rowOrAffectedCount: number | null;
  durationMs: number;
}>;

function getSqlStatementCount(payload: AgentSqlPayload): number {
  return payload.statementType === "batch" ? payload.statementCount : 1;
}

function getSqlRowOrAffectedCount(payload: AgentSqlPayload): number | null {
  switch (payload.statementType) {
    case "batch":
      return payload.affectedCountTotal;
    case "insert":
    case "update":
    case "delete":
      return payload.affectedCount;
    default:
      return payload.rowCount;
  }
}

/**
 * Reads the dialect reason of a failed SQL tool call without depending on the dialect vocabulary.
 * The value is whatever the dialect reports today and stays valid when those codes change.
 */
function getSqlDialectReason(error: unknown): string | null {
  return error instanceof HttpError
    ? error.details?.validationIssues?.[0]?.code ?? null
    : null;
}

type SqlToolFailure = Readonly<{
  output: string;
  sqlTelemetry: SqlToolTelemetry;
}>;

export function createSqlToolSuccessTelemetry(data: AgentSqlPayload, startedAt: number): SqlToolTelemetry {
  return {
    succeeded: true,
    errorCode: null,
    errorClass: null,
    dialectReason: null,
    statementType: data.statementType,
    statementCount: getSqlStatementCount(data),
    rowOrAffectedCount: getSqlRowOrAffectedCount(data),
    durationMs: Date.now() - startedAt,
  };
}

/**
 * The status the chat remediates a failed tool call as. A call whose arguments never parsed -
 * malformed JSON, or arguments the tool schema rejects - is the model's to fix rather than ours,
 * so it is remediated as a rejected request instead of as a server-side failure.
 */
function getChatToolFailureStatusCode(error: unknown): number {
  if (error instanceof HttpError) {
    return error.statusCode;
  }

  return error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 500;
}

export function serializeToolError(error: unknown): Readonly<{
  name: string;
  message: string;
}> {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
    };
  }

  return {
    name: "Error",
    message: String(error),
  };
}

type SqlToolErrorMessageOverride = (message: string, code: string | null) => string | undefined;

/** What a failed registry tool call answers with, carrying an `HttpError`'s `code` and `details`. */
export function createChatToolErrorPayload(
  toolName: string,
  error: unknown,
  overrideMessage?: SqlToolErrorMessageOverride,
): ToolErrorPayload {
  const serializedError = serializeToolError(error);
  const code = error instanceof HttpError ? error.code : null;
  const toolError = {
    name: serializedError.name,
    message: overrideMessage?.(serializedError.message, code)
      ?? createAgentToolErrorMessage(serializedError.message, code, getChatToolFailureStatusCode(error), { surface: "chat", toolName }),
  };

  return error instanceof HttpError
    ? {
      error: toolError,
      code: error.code ?? "REQUEST_FAILED",
      details: createPublicHttpErrorDetails(error.details) ?? undefined,
    }
    : { error: toolError };
}

/** The `{ ok: false }` envelope a failed SQL call answers with, echoing the statement it was sent. */
export function createSqlToolFailure(
  toolName: string,
  sql: string | null,
  error: unknown,
  startedAt: number,
  overrideMessage: SqlToolErrorMessageOverride | undefined,
): SqlToolFailure {
  return {
    output: createToolErrorResult(toolName, { sql, ...createChatToolErrorPayload(toolName, error, overrideMessage) }),
    sqlTelemetry: {
      succeeded: false,
      errorCode: error instanceof HttpError ? error.code : null,
      errorClass: serializeToolError(error).name,
      dialectReason: getSqlDialectReason(error),
      statementType: null,
      statementCount: null,
      rowOrAffectedCount: null,
      durationMs: Date.now() - startedAt,
    },
  };
}
