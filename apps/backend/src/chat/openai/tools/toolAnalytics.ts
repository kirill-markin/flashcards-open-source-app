import type { ChatSandboxSqlCall } from "../../../chatSandbox/sqlBridge/operation";
import {
  runWithAgentToolCall,
  runWithAgentToolCallBatch,
  type AgentToolCall,
  type AgentToolResult,
} from "../../../productAnalytics/serverFacts/agentToolCalls";
import type { ClaimedChatRun } from "../../runs";
import type { ExecutedChatToolCall } from "./tools";

type ChatTool = Pick<Extract<AgentToolCall, { surface: "ai_chat" }>,
  "userId" | "workspaceId" | "platform" | "transportRequestId" | "tool" | "guideTopic">;

const refusalCodes = new Set([
  "SIGN_IN_REQUIRED", "BROWSER_GUEST_AI_TRIAL_QUOTA_REACHED", "LIMIT_REACHED",
  "DAILY_GENERATION_LIMIT_REACHED", "MONTHLY_GENERATION_LIMIT_REACHED", "MODERATION_BLOCKED",
  "SEARCH_LIMIT", "IMAGE_LIMIT", "UNVERIFIED_PUBLIC_QUERY", "REFUSED",
]);

type ChatToolResult = Pick<ExecutedChatToolCall, "succeeded" | "errorCode" | "sqlTelemetry"> | ChatSandboxSqlCall;

function readChatToolResult(result: ChatToolResult): AgentToolResult {
  const status = "succeeded" in result ? result : result.sqlTelemetry;
  if (status.succeeded) return { outcome: "success" };
  const errorCode = result.sqlTelemetry?.errorCode ?? status.errorCode?.toUpperCase() ?? null;
  return { outcome: errorCode !== null && refusalCodes.has(errorCode) ? "refused" : "error", errorCode };
}

export function runWithChatToolCall<Result extends ChatToolResult>(
  deadlineAtMs: number | null,
  actor: Pick<ClaimedChatRun, "initiatingAuthIsSignedIn" | "initiatingGuestSessionId">,
  input: ChatTool,
  execute: () => Promise<Result>,
): Promise<Result> {
  // A guest without a stored credential must never be reported as an account after an upgrade.
  if (!actor.initiatingAuthIsSignedIn && actor.initiatingGuestSessionId === null) return execute();

  return runWithAgentToolCallBatch(deadlineAtMs, () => runWithAgentToolCall({
    ...input,
    surface: "ai_chat",
    guestSessionId: actor.initiatingGuestSessionId,
    client: "unknown",
  }, async () => {
    const result = await execute();
    return { result, ...readChatToolResult(result) };
  }));
}
