import {
  createBackendObservationScope,
} from "../../../observability/sentry";
import type { RunOneToolCall } from "../loop/modelCall";
import { executeChatToolCall } from "./tools";

export const runOneToolCall: RunOneToolCall = async (params) => {
  return executeChatToolCall(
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
};
