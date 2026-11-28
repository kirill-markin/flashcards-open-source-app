import {
  emptyChatComposerSuggestions,
  type ChatComposerSuggestion,
} from "../composerSuggestions";
import { HttpError } from "../../shared/errors";
import type {
  StoredOpenAIReplayItem,
} from "../openai/replayItems";
import type {
  ContentPart,
} from "../types";
import type { ChatTerminalError } from "../terminalErrors";
import {
  logChatWorkerLifecycleEvent,
  type ChatWorkerLogContext,
} from "../worker/logging";
import {
  classifyChatRunFailureCategory,
  createOwnOpenAIKeyPublicTerminalError,
  createSafeProviderErrorDetails,
  createPublicTerminalError,
} from "./providerErrors";
import {
  finalizeAssistantToolCalls,
} from "./assistantContent";
import {
  logTerminalStatePersisted,
} from "./lifecycleLogs";
import type {
  ChatRuntimeDependencies,
} from "./dependencies";
import type {
  ChatWorkerAbortReason,
  ChatWorkerRunResult,
  StartPersistedChatRunParams,
} from "./types";

type TerminalFinalizationBaseParams = Readonly<{
  params: StartPersistedChatRunParams;
  dependencies: ChatRuntimeDependencies;
  logContext: ChatWorkerLogContext;
  startedAt: Date;
  assistantContent: ReadonlyArray<ContentPart>;
  readLifecycleState: () => TerminalFinalizationLifecycleState;
}>;

type TerminalFinalizationLifecycleState = Readonly<{
  abortReason: ChatWorkerAbortReason | null;
  signalAborted: boolean;
  stopRequestedByUser: boolean;
  ownershipLost: boolean;
}>;

type TerminalFinalizationResult = Readonly<{
  assistantContent: ReadonlyArray<ContentPart>;
  result: ChatWorkerRunResult;
}>;

async function generateTerminalComposerSuggestions(
  params: StartPersistedChatRunParams,
  assistantContent: ReadonlyArray<ContentPart>,
  logContext: ChatWorkerLogContext,
  dependencies: ChatRuntimeDependencies,
): Promise<ReadonlyArray<ChatComposerSuggestion>> {
  // Suggestions would be a platform-key call on a run the person pays for themselves.
  if (params.userOpenAIApiKey !== null) {
    return emptyChatComposerSuggestions();
  }

  try {
    return await dependencies.generateFollowUpChatComposerSuggestions(
      params.userId,
      params.turnInput,
      assistantContent,
      params.assistantItemId,
      params.uiLocale,
      {
        workspaceId: params.workspaceId,
        requestId: params.requestId,
        tierAtCall: params.tierAtCall,
      },
      params.aiConsentId ?? null,
    );
  } catch (error) {
    if (error instanceof HttpError && error.code === "AI_CONSENT_REQUIRED") {
      return emptyChatComposerSuggestions();
    }
    logChatWorkerLifecycleEvent("chat_worker_composer_suggestions_failed", logContext, {
      abortReason: null,
      signalAborted: false,
      cancellationRequested: false,
      ownershipLost: false,
      runStatus: null,
      sessionState: null,
      ...createSafeProviderErrorDetails(error),
      heartbeatAt: null,
      startedAt: null,
      finishedAt: null,
      outcome: null,
    }, true);
    return emptyChatComposerSuggestions();
  }
}

export async function persistCancelledChatRun(
  input: TerminalFinalizationBaseParams & Readonly<{
    reason: ChatWorkerAbortReason;
  }>,
): Promise<TerminalFinalizationResult> {
  const assistantContent = finalizeAssistantToolCalls(input.assistantContent);
  const finishedAt = new Date();
  await input.dependencies.persistAssistantCancelled(input.params.userId, input.params.workspaceId, {
    runId: input.params.runId,
    sessionId: input.params.sessionId,
    assistantItemId: input.params.assistantItemId,
    assistantContent,
  }, input.params.claimToken);
  const lifecycleState = input.readLifecycleState();
  logTerminalStatePersisted(
    input.logContext,
    null,
    input.reason,
    lifecycleState.signalAborted,
    "cancelled",
    "idle",
    lifecycleState.stopRequestedByUser,
    lifecycleState.ownershipLost,
    input.startedAt,
    finishedAt,
    input.params.userOpenAIApiKey !== null,
  );
  return {
    assistantContent,
    result: {
      outcome: "cancelled",
      abortReason: input.reason,
      runStatus: "cancelled",
      sessionState: "idle",
    },
  };
}

export async function persistFailedChatRun(
  input: TerminalFinalizationBaseParams & Readonly<{
    error: unknown;
    assistantOpenAIItems?: ReadonlyArray<StoredOpenAIReplayItem>;
    hasVerifiedWorkspaceWrite?: boolean;
  }>,
): Promise<TerminalFinalizationResult> {
  const assistantContent = finalizeAssistantToolCalls(input.assistantContent);
  const finishedAt = new Date();
  const terminalError = input.params.userOpenAIApiKey === null
    ? createPublicTerminalError(input.error, input.hasVerifiedWorkspaceWrite)
    : createOwnOpenAIKeyPublicTerminalError(input.error);
  await input.dependencies.persistAssistantTerminalError(input.params.userId, input.params.workspaceId, {
    runId: input.params.runId,
    sessionId: input.params.sessionId,
    assistantItemId: input.params.assistantItemId,
    assistantContent,
    assistantOpenAIItems: input.assistantOpenAIItems,
    errorMessage: terminalError.message,
    errorCode: terminalError.code,
    sessionState: "idle",
  }, input.params.claimToken);
  // After the terminal state is stored, never before: a worker that lost the run throws above, and
  // the fact belongs to the run that really ended as failed. The emission never throws, so it
  // cannot turn a persisted failure into an unpersisted one.
  await input.dependencies.recordAiRunFailedAnalytics(
    input.params.userId,
    input.params.workspaceId,
    input.params.runId,
    classifyChatRunFailureCategory(input.error),
    {
      platform: input.params.clientPlatform,
      osName: input.params.clientOsName,
      deviceType: input.params.clientDeviceType,
    },
  );
  const lifecycleState = input.readLifecycleState();
  logTerminalStatePersisted(
    input.logContext,
    input.error,
    lifecycleState.abortReason,
    lifecycleState.signalAborted,
    "failed",
    "idle",
    lifecycleState.stopRequestedByUser,
    lifecycleState.ownershipLost,
    input.startedAt,
    finishedAt,
    input.params.userOpenAIApiKey !== null,
  );
  return {
    assistantContent,
    result: {
      outcome: "failed",
      abortReason: lifecycleState.abortReason,
      runStatus: "failed",
      sessionState: "idle",
    },
  };
}

export async function persistInterruptedChatRun(
  input: TerminalFinalizationBaseParams & Readonly<{
    terminalError: ChatTerminalError;
    assistantOpenAIItems: ReadonlyArray<StoredOpenAIReplayItem> | undefined;
  }>,
): Promise<TerminalFinalizationResult> {
  const assistantContent = finalizeAssistantToolCalls(input.assistantContent);
  const finishedAt = new Date();
  await input.dependencies.persistAssistantTerminalError(input.params.userId, input.params.workspaceId, {
    runId: input.params.runId,
    sessionId: input.params.sessionId,
    assistantItemId: input.params.assistantItemId,
    assistantContent,
    assistantOpenAIItems: input.assistantOpenAIItems,
    errorMessage: input.terminalError.message,
    errorCode: input.terminalError.code,
    sessionState: "interrupted",
  }, input.params.claimToken);
  const lifecycleState = input.readLifecycleState();
  logTerminalStatePersisted(
    input.logContext,
    null,
    lifecycleState.abortReason,
    lifecycleState.signalAborted,
    "interrupted",
    "interrupted",
    lifecycleState.stopRequestedByUser,
    lifecycleState.ownershipLost,
    input.startedAt,
    finishedAt,
    input.params.userOpenAIApiKey !== null,
  );
  return {
    assistantContent,
    result: {
      outcome: "interrupted",
      abortReason: lifecycleState.abortReason,
      runStatus: "interrupted",
      sessionState: "interrupted",
    },
  };
}

export async function persistCompletedChatRun(
  input: TerminalFinalizationBaseParams & Readonly<{
    assistantOpenAIItems: ReadonlyArray<StoredOpenAIReplayItem>;
  }>,
): Promise<TerminalFinalizationResult> {
  const assistantContent = finalizeAssistantToolCalls(input.assistantContent);
  const composerSuggestions = await generateTerminalComposerSuggestions(
    input.params,
    assistantContent,
    input.logContext,
    input.dependencies,
  );
  const finishedAt = new Date();
  await input.dependencies.completeChatRun(input.params.userId, input.params.workspaceId, {
    runId: input.params.runId,
    sessionId: input.params.sessionId,
    assistantItemId: input.params.assistantItemId,
    assistantContent,
    assistantOpenAIItems: input.assistantOpenAIItems,
    composerSuggestions,
  }, input.params.claimToken);
  const lifecycleState = input.readLifecycleState();
  logTerminalStatePersisted(
    input.logContext,
    null,
    null,
    lifecycleState.signalAborted,
    "completed",
    "idle",
    lifecycleState.stopRequestedByUser,
    lifecycleState.ownershipLost,
    input.startedAt,
    finishedAt,
    input.params.userOpenAIApiKey !== null,
  );
  return {
    assistantContent,
    result: {
      outcome: "completed",
      abortReason: null,
      runStatus: "completed",
      sessionState: "idle",
    },
  };
}
