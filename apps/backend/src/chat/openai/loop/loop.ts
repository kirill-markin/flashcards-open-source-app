import type { BrowserGuestTrialContext } from "../../../aiUsage/browserGuestTrial/policy";
import OpenAI from "openai";
import {
  buildChatCompletionInput,
  buildChatCompletionInputWithBudget,
  estimateStoredReplayItemsTokens,
  placeSystemPrompt,
} from "./input";
import {
  createUserOpenAIClient,
  getOpenAIClient,
  resolveChatModel,
} from "../client";
import { prepareChatFileDerivatives, type ChatFileDerivativeIndex } from "../../../chatFiles";
import { isChatSandboxAvailable } from "../../../chatSandbox/availability";
import { ChatSandboxWorkerDeadlineError } from "../../../chatSandbox/client";
import { isDatabaseDeadlineExpiry } from "../../../database";
import { isContextLengthExceededError } from "../../runtime/providerErrors";
import type { GuestChatInstructionsAuthorization } from "../../customInstructions";
import { runOneToolCall } from "../tools/toolExecutor";
import {
  filterEncryptedHistoryForKey,
  sliceReplayItemsFromLatestCompaction,
  stripViewedContentFromReplayItems,
  toOpenAIResponseInputItem,
  type ServerChatMessage,
  type StoredOpenAIReplayItem,
} from "../replayItems";
import { buildOpenAIChatTools } from "../tools/tools";
import { createRunWebSearchTool } from "../tools/webSearchTools";
import { CHAT_WORKER_PRE_TIMEOUT_BUFFER_MS } from "../../runtime/control";
import { prepareChatFileDerivativesForDeployment } from "./standaloneDerivatives";
import { resolveChatClientApp, type ChatClientApp } from "../../shared";
import type { ContentPart } from "../../types";
import {
  CHAT_PROVIDER_TERMINAL_EVENT_ERROR_NAME,
  ChatProviderStreamTransportError,
  redactPersonalOpenAIError,
  type ChatProviderIncompleteResponseError,
} from "../../providerFailure";
import {
  CHAT_HISTORY_REPLAY_TOKEN_BUDGET,
  CHAT_MAX_OUTPUT_TOKENS,
  CHAT_MODEL_OPERATING_CONTEXT_WINDOW_TOKENS,
  type ChatRuntimeModelId,
  type ChatRuntimeReasoningEffort,
} from "../../config";
import type { ChatRunClaimToken } from "../../runs";
import type {
  ProductAnalyticsClientReportablePlatform,
  ProductAnalyticsDeviceType,
  ProductAnalyticsOsName,
} from "../../../productAnalytics/catalog";
import {
  appendAiUsageEvent,
  toOpenAIResponsesUsageCounters,
} from "../../../aiUsage";
import type { OpenAIResponsesUsage } from "../../../aiUsage/openaiUsage";
import type { EntitlementTier } from "../../../billing/tiers";
import type { UserOpenAIApiKey } from "../../userOpenAIApiKey";
import {
  addBackendBreadcrumb,
  captureBackendWarning,
  createBackendObservationScope,
  type BackendObservationScope,
} from "../../../observability/sentry";
import {
  buildOpenAIResponsesRequest,
  buildPromptCacheKey,
  buildToolLimitSummaryInstruction,
  CHAT_RUN_MAX_TOOL_CALL_MODEL_CALLS,
  completeToolLimitSummaryTurn,
  executeToolCalls,
  pruneUnpairedToolReplayItems,
  runOneModelCallWithPhase,
  type ExecuteToolCallsResult,
  type OpenAIResponsesRequest,
  type RunOneToolCall,
} from "./modelCall";
import {
  isOpenAIAbortError,
  type ModelCallResult,
  type OpenAILoopEventSink,
} from "./responseStream";

export {
  buildPromptCacheKey,
  CHAT_RUN_MAX_TOOL_CALL_MODEL_CALLS,
};
export type { OpenAILoopEventSink };

/**
 * Maximum estimated tokens of within-run continuation growth (model output plus
 * tool-call replay items accumulated across tool rounds, from the run's latest
 * compaction item onward) before the loop diverts into the tool-limit summary
 * turn instead of scheduling another tool-enabled call.
 */
const MAX_WITHIN_RUN_REPLAY_TOKENS = CHAT_MODEL_OPERATING_CONTEXT_WINDOW_TOKENS
  - CHAT_HISTORY_REPLAY_TOKEN_BUDGET
  - CHAT_MAX_OUTPUT_TOKENS;

/**
 * Tighter history-replay budget used to rebuild the base input when a model
 * call overflows the context window.
 */
const REDUCED_HISTORY_REPLAY_TOKEN_BUDGET = Math.floor(CHAT_HISTORY_REPLAY_TOKEN_BUDGET / 2);

type OpenAILoopDependencies = Readonly<{
  prepareChatFileDerivatives: typeof prepareChatFileDerivatives;
  buildChatCompletionInput: typeof buildChatCompletionInput;
  buildChatCompletionInputWithBudget: typeof buildChatCompletionInputWithBudget;
  getOpenAIClient: typeof getOpenAIClient;
  createUserOpenAIClient: typeof createUserOpenAIClient;
  runOneToolCall: RunOneToolCall;
  appendAiUsageEvent: typeof appendAiUsageEvent;
}>;

export type OpenAILoopCompletion = Readonly<{
  openaiItems: ReadonlyArray<StoredOpenAIReplayItem>;
}> & (Readonly<{
  terminationReason: "completed" | "stopped_before_next_step" | "run_inactive";
}> | Readonly<{
  terminationReason: "provider_incomplete";
  error: ChatProviderIncompleteResponseError;
  hasVerifiedWorkspaceWrite: boolean;
}> | Readonly<{
  terminationReason: "model_call_failed";
  error: unknown;
}>);

export type StartOpenAILoopParams = Readonly<{
  aiConsentId?: string | null;
  requestId: string;
  runId: string;
  claimToken: ChatRunClaimToken;
  userId: string;
  workspaceId: string;
  sessionId: string;
  browserGuestTrial?: BrowserGuestTrialContext;
  generatedImageEligible: boolean;
  keyedSandboxSql: boolean;
  /** The workspace's chat custom instructions, read when the run was claimed. */
  customInstructions: string | null;
  guestInstructionsAuthorization?: GuestChatInstructionsAuthorization;
  beforeResendingModelCall?: (interruptedResponseIndex: number | null, guestInstructionsSessionId: string | null) => Promise<void>;
  workerDeadlineAtMs: number;
  generatedImageOperationDeadlineMs: number;
  clientPlatform: ProductAnalyticsClientReportablePlatform | null;
  clientOsName: ProductAnalyticsOsName | null;
  clientDeviceType: ProductAnalyticsDeviceType | null;
  tierAtCall: EntitlementTier;
  initiatingAuthIsSignedIn: boolean;
  initiatingGuestSessionId: string | null;
  userOpenAIApiKey: UserOpenAIApiKey | null;
  modelId: ChatRuntimeModelId;
  reasoningEffort: ChatRuntimeReasoningEffort;
  timezone: string;
  localMessages: ReadonlyArray<ServerChatMessage>;
  turnInput: ReadonlyArray<ContentPart>;
  signal?: AbortSignal;
  onExecutionPhaseChanged?: (phase: "idle" | "model" | "tool", toolName: string | null) => void;
  shouldStopBeforeNextStep?: () => boolean;
}>;

const DEFAULT_OPENAI_LOOP_DEPENDENCIES: OpenAILoopDependencies = {
  prepareChatFileDerivatives: prepareChatFileDerivativesForDeployment(prepareChatFileDerivatives),
  buildChatCompletionInput,
  buildChatCompletionInputWithBudget,
  getOpenAIClient,
  createUserOpenAIClient,
  runOneToolCall,
  appendAiUsageEvent,
};

/**
 * The main model and web search share attribution because they use the same client and run.
 */
async function recordModelCallUsage(
  params: StartOpenAILoopParams,
  dependencies: OpenAILoopDependencies,
  usage: OpenAIResponsesUsage | null | undefined,
): Promise<void> {
  await dependencies.appendAiUsageEvent({
    userId: params.userId,
    workspaceId: params.workspaceId,
    occurredAt: new Date(),
    surface: "chat",
    provider: "openai",
    modelId: resolveChatModel(params.modelId),
    requestId: params.requestId,
    tierAtCall: params.tierAtCall,
    counters: toOpenAIResponsesUsageCounters(usage),
    imageCount: null,
    imageSize: null,
    imageQuality: null,
    userSuppliedKey: params.userOpenAIApiKey !== null,
  });
}

function createChatLoopObservationScope(params: StartOpenAILoopParams): BackendObservationScope {
  return createBackendObservationScope(
    "chat-worker",
    null,
    null,
    null,
    params.userId,
    params.workspaceId,
    params.requestId,
    params.runId,
    params.sessionId,
    null,
    params.clientPlatform,
  );
}

function resolveRunClientApp(params: StartOpenAILoopParams): ChatClientApp | null {
  return resolveChatClientApp(params.clientPlatform, params.clientOsName, params.clientDeviceType);
}

function setExecutionPhase(
  params: StartOpenAILoopParams,
  phase: "idle" | "model" | "tool",
): void {
  params.onExecutionPhaseChanged?.(phase, null);
}

function shouldStopBeforeNextStep(params: StartOpenAILoopParams): boolean {
  return params.shouldStopBeforeNextStep?.() === true;
}

/**
 * Once the run is stopping, the soft deadline's abort of the model call, or the database deadline
 * that ends with it, ends the current step rather than the run, so earlier steps stay replayable.
 */
function shouldStopForInterruptedStep(params: StartOpenAILoopParams, error: unknown): boolean {
  return shouldStopBeforeNextStep(params)
    && (isOpenAIAbortError(error) || isDatabaseDeadlineExpiry(error));
}

function createStoppedBeforeNextStepCompletion(
  continuationItems: ReadonlyArray<StoredOpenAIReplayItem>,
): OpenAILoopCompletion {
  return {
    openaiItems: pruneUnpairedToolReplayItems(continuationItems),
    terminationReason: "stopped_before_next_step",
  };
}

function redactModelCallError(error: unknown, key: UserOpenAIApiKey | null): unknown {
  if (
    error instanceof OpenAI.OpenAIError
    || error instanceof SyntaxError
    || error instanceof ChatProviderStreamTransportError
    || (error instanceof Error && error.name === CHAT_PROVIDER_TERMINAL_EVENT_ERROR_NAME)
  ) {
    return redactPersonalOpenAIError(error, key);
  }
  return error;
}

function finishFailedModelCall(
  params: StartOpenAILoopParams,
  failure: ModelCallFailure,
  continuationItems: ReadonlyArray<StoredOpenAIReplayItem>,
): OpenAILoopCompletion {
  const { error, retriedTransport } = failure;
  if (shouldStopForInterruptedStep(params, error)) {
    return createStoppedBeforeNextStepCompletion(continuationItems);
  }
  if (retriedTransport || error instanceof ChatProviderStreamTransportError) {
    return {
      openaiItems: pruneUnpairedToolReplayItems(continuationItems),
      terminationReason: "model_call_failed",
      error: redactModelCallError(error, params.userOpenAIApiKey),
    };
  }
  throw error;
}

function getIncompleteResponseCompletion(
  modelCall: ModelCallResult,
  continuationItems: ReadonlyArray<StoredOpenAIReplayItem>,
  hasVerifiedWorkspaceWrite: boolean,
): OpenAILoopCompletion | null {
  if (modelCall.incompleteError === null) {
    return null;
  }

  return {
    openaiItems: [...continuationItems, ...pruneUnpairedToolReplayItems(modelCall.replayItems)],
    terminationReason: "provider_incomplete",
    error: modelCall.incompleteError,
    hasVerifiedWorkspaceWrite,
  };
}

type ModelCallFailure = Readonly<{
  error: unknown;
  retriedTransport: boolean;
}>;

type ModelCallWithOverflowRetryResult = Readonly<{
  baseInput: ReadonlyArray<OpenAI.Responses.ResponseInputItem>;
  modelCall: ModelCallResult;
}> | ModelCallFailure;

type GetNextResponseIndex = (callIndex: number) => number;

type BuildModelCallRequest = (
  baseInput: ReadonlyArray<OpenAI.Responses.ResponseInputItem>,
) => OpenAIResponsesRequest;

type ModelCallInput = Readonly<{
  baseInput: ReadonlyArray<OpenAI.Responses.ResponseInputItem>;
  continuationItems: ReadonlyArray<StoredOpenAIReplayItem>;
}>;

/**
 * A compaction item that a model call of this run returned carries the base input it compacted, current-datetime
 * message included, so the next call replays from that item with only the current system prompt re-added.
 */
function selectModelCallInputFromLatestCompaction(
  baseInput: ReadonlyArray<OpenAI.Responses.ResponseInputItem>,
  continuationItems: ReadonlyArray<StoredOpenAIReplayItem>,
  generatedImageEligible: boolean,
  keyedSandboxSql: boolean,
  clientApp: ChatClientApp | null,
  customInstructions: string | null,
): ModelCallInput {
  const compactedItems = sliceReplayItemsFromLatestCompaction(continuationItems);
  if (compactedItems === null) {
    return { baseInput, continuationItems };
  }

  return {
    baseInput: placeSystemPrompt(
      compactedItems.map(toOpenAIResponseInputItem),
      generatedImageEligible,
      keyedSandboxSql,
      clientApp,
      customInstructions,
    ),
    continuationItems: [],
  };
}

/**
 * Runs exactly one model call and, on a `context_length_exceeded` overflow,
 * rebuilds only the history base input with a tighter history-replay budget and
 * retries the same call once.
 */
async function runModelCallWithOverflowRetry(
  client: OpenAI,
  params: StartOpenAILoopParams,
  onEvent: OpenAILoopEventSink,
  dependencies: OpenAILoopDependencies,
  fileDerivatives: ChatFileDerivativeIndex,
  baseInput: ReadonlyArray<OpenAI.Responses.ResponseInputItem>,
  buildRequest: BuildModelCallRequest,
  callIndex: number,
  getNextResponseIndex: GetNextResponseIndex,
): Promise<ModelCallWithOverflowRetryResult> {
  let retriedTransport = false;
  const callModel = async (
    input: ReadonlyArray<OpenAI.Responses.ResponseInputItem>,
    overflowReplayIndex: 0 | 1,
  ): Promise<ModelCallResult> => {
    const modelCall = await runOneModelCallWithPhase({
      client,
      signal: params.signal,
      shouldStopBeforeNextStep: params.shouldStopBeforeNextStep,
      onExecutionPhaseChanged: params.onExecutionPhaseChanged,
      onEvent,
      request: buildRequest(input),
      callIndex,
      overflowReplayIndex,
      getNextResponseIndex,
      userOpenAIApiKey: params.userOpenAIApiKey,
      observationScope: createChatLoopObservationScope(params),
      aiConsent: { userId: params.userId, eventId: params.aiConsentId ?? null },
      beforeSendingGuestInstructions: params.guestInstructionsAuthorization?.beforeSend,
      admitRetry: (attempt, interruptedResponseIndex) => attempt > 1 || retriedTransport
        ? params.beforeResendingModelCall?.(interruptedResponseIndex, params.guestInstructionsAuthorization?.sessionId ?? null)
        : undefined,
      onTransportRetry: () => { retriedTransport = true; },
    });
    await recordModelCallUsage(params, dependencies, modelCall.finalResponse.usage);
    return modelCall;
  };

  try {
    return { baseInput, modelCall: await callModel(baseInput, 0) };
  } catch (error) {
    if (!isContextLengthExceededError(error)) {
      return { error, retriedTransport };
    }
  }

  try {
    const reducedBaseInput = await dependencies.buildChatCompletionInputWithBudget(
      params.localMessages,
      params.turnInput,
      params.sessionId,
      params.timezone,
      params.generatedImageEligible,
      params.keyedSandboxSql,
      resolveRunClientApp(params),
      params.customInstructions,
      fileDerivatives,
      REDUCED_HISTORY_REPLAY_TOKEN_BUDGET,
    );
    return { baseInput: reducedBaseInput, modelCall: await callModel(reducedBaseInput, 1) };
  } catch (error) {
    return { error, retriedTransport };
  }
}

async function runToolLimitSummaryTurn(
  params: StartOpenAILoopParams,
  onEvent: OpenAILoopEventSink,
  dependencies: OpenAILoopDependencies,
  fileDerivatives: ChatFileDerivativeIndex,
  client: OpenAI,
  baseInput: ReadonlyArray<OpenAI.Responses.ResponseInputItem>,
  continuationItems: ReadonlyArray<StoredOpenAIReplayItem>,
  hasVerifiedWorkspaceWrite: boolean,
  getNextResponseIndex: GetNextResponseIndex,
): Promise<OpenAILoopCompletion> {
  const summaryCallIndex = CHAT_RUN_MAX_TOOL_CALL_MODEL_CALLS + 1;
  const call = await runModelCallWithOverflowRetry(
    client,
    params,
    onEvent,
    dependencies,
    fileDerivatives,
    baseInput,
    (input) => buildOpenAIResponsesRequest({
      ...selectModelCallInputFromLatestCompaction(
        input,
        continuationItems,
        params.generatedImageEligible,
        params.keyedSandboxSql,
        resolveRunClientApp(params),
        params.customInstructions,
      ),
      userId: params.userId,
      sessionId: params.sessionId,
      modelId: params.modelId,
      reasoningEffort: params.reasoningEffort,
      extraInput: [buildToolLimitSummaryInstruction(CHAT_RUN_MAX_TOOL_CALL_MODEL_CALLS)],
      tools: [],
    }),
    summaryCallIndex,
    getNextResponseIndex,
  );
  if ("error" in call) {
    return finishFailedModelCall(params, call, continuationItems);
  }
  const summaryCall = call.modelCall;
  return getIncompleteResponseCompletion(summaryCall, continuationItems, hasVerifiedWorkspaceWrite) ?? {
    openaiItems: await completeToolLimitSummaryTurn(summaryCall, onEvent, continuationItems),
    terminationReason: "completed",
  };
}

async function runLoopWithDeps(
  params: StartOpenAILoopParams,
  eventSink: OpenAILoopEventSink,
  dependencies: OpenAILoopDependencies,
): Promise<OpenAILoopCompletion> {
  // One client for every model call of the run, built from the person's own key when the turn carried one.
  const client = params.userOpenAIApiKey === null
    ? dependencies.getOpenAIClient()
    : dependencies.createUserOpenAIClient(params.userOpenAIApiKey);
  const toolDeadlineAtMs = params.workerDeadlineAtMs - CHAT_WORKER_PRE_TIMEOUT_BUFFER_MS;
  const runWebSearchTool = isChatSandboxAvailable() ? createRunWebSearchTool({
    client,
    model: resolveChatModel(params.modelId),
    reasoningEffort: params.reasoningEffort,
    claim: {
      userId: params.userId,
      workspaceId: params.workspaceId,
      sessionId: params.sessionId,
      runId: params.runId,
      claimToken: params.claimToken,
    },
    aiConsentId: params.aiConsentId ?? null,
    beforeSendingGuestInstructions: params.guestInstructionsAuthorization?.beforeSend,
    deadlineAtMs: toolDeadlineAtMs,
    signal: params.signal,
    observationScope: createChatLoopObservationScope(params),
    userOpenAIApiKey: params.userOpenAIApiKey,
    recordUsage: (usage) => recordModelCallUsage(params, dependencies, usage),
  }) : undefined;
  // The attachment lines of the history name what was derived from each attachment.
  let fileDerivatives: ChatFileDerivativeIndex;
  try {
    fileDerivatives = await dependencies.prepareChatFileDerivatives(
      { userId: params.userId, workspaceId: params.workspaceId },
      params.sessionId,
      toolDeadlineAtMs,
      params.signal ?? null,
      createChatLoopObservationScope(params),
    );
  } catch (error) {
    if (error instanceof ChatSandboxWorkerDeadlineError) {
      return createStoppedBeforeNextStepCompletion([]);
    }
    throw error;
  }
  let baseInput = await dependencies.buildChatCompletionInput(
    params.localMessages,
    params.turnInput,
    params.sessionId,
    params.timezone,
    params.generatedImageEligible,
    params.keyedSandboxSql,
    resolveRunClientApp(params),
    params.customInstructions,
    fileDerivatives,
  );
  const continuationItems: Array<StoredOpenAIReplayItem> = [];
  const tools = buildOpenAIChatTools(params.generatedImageEligible);
  let generatedImageOperationCount = 0;
  let hasVerifiedWorkspaceWrite = false;

  // Order retained parts before the next attempt even when the provider restarts its sequence numbers.
  let lastResponseIndex = -1;
  const getNextResponseIndex: GetNextResponseIndex = (callIndex) =>
    Math.max(callIndex - 1, lastResponseIndex + 1);
  const onEvent: OpenAILoopEventSink = (event) => {
    if ("responseIndex" in event && event.responseIndex !== undefined) {
      lastResponseIndex = event.responseIndex;
    }
    return eventSink(event);
  };

  for (let callIndex = 1; callIndex <= CHAT_RUN_MAX_TOOL_CALL_MODEL_CALLS; callIndex += 1) {
    if (shouldStopBeforeNextStep(params)) {
      return createStoppedBeforeNextStepCompletion(continuationItems);
    }

    const call = await runModelCallWithOverflowRetry(
      client,
      params,
      onEvent,
      dependencies,
      fileDerivatives,
      baseInput,
      (input) => buildOpenAIResponsesRequest({
        ...selectModelCallInputFromLatestCompaction(
          input,
          continuationItems,
          params.generatedImageEligible,
          params.keyedSandboxSql,
          resolveRunClientApp(params),
          params.customInstructions,
        ),
        userId: params.userId,
        sessionId: params.sessionId,
        modelId: params.modelId,
        reasoningEffort: params.reasoningEffort,
        extraInput: [],
        tools,
      }),
      callIndex,
      getNextResponseIndex,
    );
    if ("error" in call) {
      return finishFailedModelCall(params, call, continuationItems);
    }
    baseInput = call.baseInput;
    const modelCall = call.modelCall;

    const incompleteResponse = getIncompleteResponseCompletion(
      modelCall,
      continuationItems,
      hasVerifiedWorkspaceWrite,
    );
    if (incompleteResponse !== null) {
      return incompleteResponse;
    }

    if (modelCall.forceComplete) {
      continuationItems.push(...pruneUnpairedToolReplayItems(modelCall.replayItems));
      await onEvent({ type: "done" });
      return {
        openaiItems: continuationItems,
        terminationReason: "completed",
      };
    }

    continuationItems.push(...modelCall.replayItems);

    if (modelCall.functionCalls.length === 0) {
      await onEvent({ type: "done" });
      return {
        openaiItems: continuationItems,
        terminationReason: "completed",
      };
    }

    if (shouldStopBeforeNextStep(params)) {
      return createStoppedBeforeNextStepCompletion(continuationItems);
    }

    let toolCalls: ExecuteToolCallsResult;
    try {
      toolCalls = await executeToolCalls({
        functionCalls: modelCall.functionCalls,
        toolStates: modelCall.toolStates,
        generatedImageOperationCount,
        runWebSearchTool,
        requestId: params.requestId,
        runId: params.runId,
        sessionId: params.sessionId,
        browserGuestTrial: params.browserGuestTrial,
        generatedImageEligible: params.generatedImageEligible,
        keyedSandboxSql: params.keyedSandboxSql,
        claimToken: params.claimToken,
        userId: params.userId,
        workspaceId: params.workspaceId,
        signal: params.signal,
        workerDeadlineAtMs: params.workerDeadlineAtMs,
        generatedImageOperationDeadlineMs: params.generatedImageOperationDeadlineMs,
        clientPlatform: params.clientPlatform,
        clientOsName: params.clientOsName,
        clientDeviceType: params.clientDeviceType,
        initiatingAuthIsSignedIn: params.initiatingAuthIsSignedIn,
        initiatingGuestSessionId: params.initiatingGuestSessionId,
        userOpenAIApiKey: params.userOpenAIApiKey,
        aiConsentId: params.aiConsentId ?? null,
        onExecutionPhaseChanged: params.onExecutionPhaseChanged,
        shouldStopBeforeNextStep: params.shouldStopBeforeNextStep,
        onEvent,
        runOneToolCall: dependencies.runOneToolCall,
      });
    } catch (error) {
      if (shouldStopForInterruptedStep(params, error)) {
        return createStoppedBeforeNextStepCompletion(continuationItems);
      }

      throw error;
    }
    continuationItems.push(...toolCalls.replayItems);
    generatedImageOperationCount = toolCalls.generatedImageOperationCount;
    hasVerifiedWorkspaceWrite ||= toolCalls.hasVerifiedWorkspaceWrite;
    if (toolCalls.terminationReason !== null) {
      return {
        openaiItems: pruneUnpairedToolReplayItems(continuationItems),
        terminationReason: toolCalls.terminationReason,
      };
    }

    const reachedToolCallLimit = callIndex === CHAT_RUN_MAX_TOOL_CALL_MODEL_CALLS;
    const exceededWithinRunReplayBudget = estimateStoredReplayItemsTokens(
      sliceReplayItemsFromLatestCompaction(continuationItems) ?? continuationItems,
    ) > MAX_WITHIN_RUN_REPLAY_TOKENS;
    if (reachedToolCallLimit || exceededWithinRunReplayBudget) {
      if (shouldStopBeforeNextStep(params) || params.signal?.aborted === true) {
        return createStoppedBeforeNextStepCompletion(continuationItems);
      }

      if (reachedToolCallLimit) {
        // Sentry's local deduplication uses the message, while the action groups runs in Sentry.
        captureBackendWarning({
          action: "chat_worker_tool_enabled_model_call_limit_reached",
          message: "Chat run reached the tool-enabled model call limit.",
          scope: createChatLoopObservationScope(params),
          details: {
            modelId: resolveChatModel(params.modelId),
            toolEnabledModelCallLimit: CHAT_RUN_MAX_TOOL_CALL_MODEL_CALLS,
            userSuppliedKey: params.userOpenAIApiKey !== null,
          },
        }, `Chat run ${params.runId} reached the tool-enabled model call limit.`);
      }

      return runToolLimitSummaryTurn(
        params,
        onEvent,
        dependencies,
        fileDerivatives,
        client,
        baseInput,
        continuationItems,
        hasVerifiedWorkspaceWrite,
        getNextResponseIndex,
      );
    }
  }

  throw new Error("OpenAI chat loop exceeded the expected control flow");
}

/**
 * Runs the OpenAI loop inside one awaited control flow so provider aborts
 * cannot escape through an unobserved background promise.
 */
export async function startOpenAILoopWithDeps(
  params: StartOpenAILoopParams,
  onEvent: OpenAILoopEventSink,
  dependencies: OpenAILoopDependencies,
): Promise<OpenAILoopCompletion> {
  setExecutionPhase(params, "idle");
  const userSuppliedKey = params.userOpenAIApiKey !== null;
  // Opaque history may still contain instructions from an earlier turn.
  const canReplayEncryptedHistory = params.initiatingAuthIsSignedIn || params.guestInstructionsAuthorization !== undefined;
  const history = filterEncryptedHistoryForKey(params.localMessages, canReplayEncryptedHistory ? userSuppliedKey : null);
  if (history.droppedReasoningItems > 0 || history.droppedCompactionItems > 0) {
    addBackendBreadcrumb({
      action: "chat_replay_encrypted_items_dropped",
      scope: createChatLoopObservationScope(params),
      details: {
        droppedReasoningItems: history.droppedReasoningItems,
        droppedCompactionItems: history.droppedCompactionItems,
        userSuppliedKey,
      },
    });
  }
  const guestInstructionsAuthorization = params.customInstructions !== null || history.hasEncryptedItems
    ? params.guestInstructionsAuthorization
    : undefined;
  return runLoopWithDeps({
    ...params,
    localMessages: history.messages,
    guestInstructionsAuthorization,
  }, onEvent, dependencies)
    .then((completion) => ({ ...completion, openaiItems: stripViewedContentFromReplayItems(completion.openaiItems) }))
    .catch((error: unknown) => {
      throw redactModelCallError(error, params.userOpenAIApiKey);
    })
    .finally(() => {
      setExecutionPhase(params, "idle");
    });
}

export async function startOpenAILoop(
  params: StartOpenAILoopParams,
  onEvent: OpenAILoopEventSink,
): Promise<OpenAILoopCompletion> {
  return startOpenAILoopWithDeps(params, onEvent, DEFAULT_OPENAI_LOOP_DEPENDENCIES);
}
