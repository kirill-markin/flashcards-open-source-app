import { findAgentToolSpecForSurface, GET_GUIDE_TOOL_SPEC } from "../../../aiTools/toolRegistry/specs";
import { createBackendObservationScope } from "../../../observability/sentry";
import { readAgentToolName } from "../../../productAnalytics/serverFacts/agentToolCalls";
import { CHAT_WORKER_PRE_TIMEOUT_BUFFER_MS } from "../../runtime/control";
import type { RunOneToolCall } from "../loop/modelCall";
import { BASH_TOOL_NAME } from "./bashToolContract";
import { GENERATED_IMAGE_TOOL_NAME } from "./generatedImage/contract";
import { runWithChatToolCall } from "./toolAnalytics";
import { executeChatToolCall } from "./tools";
import { VIEW_FILE_TOOL_NAME } from "./viewFileToolContract";
import { isWebSearchToolName } from "./webSearchTools";

function readGuideTopic(rawArguments: string): string | null {
  let input: unknown;
  try {
    input = JSON.parse(rawArguments);
  } catch {
    // Malformed arguments are handled by the tool itself.
    return null;
  }
  return typeof input === "object" && input !== null
    && "topic" in input && typeof input.topic === "string" ? input.topic : null;
}

export const runOneToolCall: RunOneToolCall = async (params) => {
  const execute = () => executeChatToolCall(
    params.item.name,
    params.item.arguments,
    {
      runId: params.runId,
      sessionId: params.sessionId,
      toolCallId: params.item.call_id,
      operationKey: params.operationKey,
      runWebSearchTool: params.runWebSearchTool,
      browserGuestTrial: params.browserGuestTrial,
      generatedImageEligible: params.generatedImageEligible,
      keyedSandboxSql: params.keyedSandboxSql,
      userId: params.userId,
      workspaceId: params.workspaceId,
      aiConsentId: params.aiConsentId ?? null,
      claimToken: params.claimToken,
      signal: params.signal,
      workerDeadlineAtMs: params.workerDeadlineAtMs,
      generatedImageOperationDeadlineMs: params.generatedImageOperationDeadlineMs,
      clientPlatform: params.clientPlatform,
      clientOsName: params.clientOsName,
      clientDeviceType: params.clientDeviceType,
      initiatingAuthIsSignedIn: params.initiatingAuthIsSignedIn,
      userOpenAIApiKey: params.userOpenAIApiKey,
      generatedImageObservationContext: {
        scope: createBackendObservationScope(
          "chat-worker", null, null, null, params.userId, params.workspaceId,
          params.requestId, params.runId, params.sessionId, null, null,
        ),
      },
    },
  );

  const { name } = params.item;
  const sessionTool = name === GENERATED_IMAGE_TOOL_NAME || name === BASH_TOOL_NAME
    || name === VIEW_FILE_TOOL_NAME || isWebSearchToolName(name);
  if (!sessionTool && findAgentToolSpecForSurface("chat", name) === null) return execute();

  const deadlineAtMs = params.workerDeadlineAtMs - CHAT_WORKER_PRE_TIMEOUT_BUFFER_MS;
  return runWithChatToolCall(deadlineAtMs, params, {
    userId: params.userId,
    platform: params.clientPlatform,
    workspaceId: sessionTool ? params.workspaceId : null,
    transportRequestId: params.requestId,
    tool: readAgentToolName(name),
    guideTopic: name === GET_GUIDE_TOOL_SPEC.name ? readGuideTopic(params.item.arguments) : null,
  }, execute);
};
