/**
 * SSE live stream handler for the chat surface.
 * Snapshot/bootstrap remains the source of truth. The live handler only
 * provides a run-scoped overlay for one known run and always terminates with a
 * single run_terminal event.
 */
import type { Writable } from "node:stream";
import {
  buildConversationScopeId,
  createChatLiveEventSerializer,
  type ChatLiveEventPayload,
} from "../contract";
import type { ChatComposerSuggestion } from "../composerSuggestions";
import type { ChatRunResult } from "../history";
import { getErrorLogContext } from "../../server/logging";
import {
  addBackendBreadcrumb,
  captureBackendException,
  captureBackendWarning,
  createBackendObservationScope,
  normalizeCaughtError,
  type BackendObservationScope,
  type ChatLiveLifecycleDetails,
} from "../../observability/sentry";
import {
  claimChatLiveAttachOwnership,
  getChatRunSnapshot,
  getRecoveredChatSessionSnapshot,
  type ChatRunSnapshot,
} from "../runs";
import {
  getAssistantMessageCompletedAt,
  listChatMessagesAfterCursor,
  listChatMessagesLatest,
  type PersistedChatMessageItem,
} from "../store";
import { diffAssistantContent, isReasoningSummaryClosed } from "./diff";
import type { LiveStreamParams } from "./request";
import {
  createLiveConnectionState,
  formatSSEComment,
  formatSSEEvent,
  isStreamWritable,
  waitForNextPollInterval,
} from "./transport";
import type { ContentPart } from "../types";

const LIVE_POLL_INTERVAL_MS = 750;
const KEEPALIVE_INTERVAL_MS = 15_000;
const MAX_CONNECTION_DURATION_MS = 9 * 60 * 1000;

type ChatLiveStreamDependencies = Readonly<{
  getRecoveredChatSessionSnapshot: typeof getRecoveredChatSessionSnapshot;
  getChatRunSnapshot: typeof getChatRunSnapshot;
  claimChatLiveAttachOwnership: typeof claimChatLiveAttachOwnership;
  listChatMessagesAfterCursor: typeof listChatMessagesAfterCursor;
  listChatMessagesLatest: typeof listChatMessagesLatest;
  waitForNextPollInterval: typeof waitForNextPollInterval;
}>;

// The attach this connection owns, present only when the client identified its runtime.
type LiveAttachOwnership = Readonly<{
  clientId: string;
  seq: number;
}>;

export type ChatLiveStreamResult = Readonly<{
  capturedSentryEvent: boolean;
}>;

type AssistantMessageDonePayload = Extract<ChatLiveEventPayload, Readonly<{ type: "assistant_message_done" }>>;
type ComposerSuggestionsUpdatedPayload = Extract<ChatLiveEventPayload, Readonly<{ type: "composer_suggestions_updated" }>>;
type AssistantReasoningDonePayload = Extract<ChatLiveEventPayload, Readonly<{ type: "assistant_reasoning_done" }>>;
type RunTerminalPayload = Extract<ChatLiveEventPayload, Readonly<{ type: "run_terminal" }>>;

type ContentEmissionState = Readonly<{
  lastObservedCursor: number;
  lastDeliveredCursor: number;
  previousAssistantContent: ReadonlyArray<ContentPart>;
  disconnected: boolean;
}>;

type BacklogReplayState = Readonly<{
  lastObservedCursor: number;
  lastDeliveredCursor: number;
  previousAssistantContent: ReadonlyArray<ContentPart>;
  shouldStop: boolean;
  terminationReason: string | null;
  capturedSentryEvent: boolean;
}>;

const defaultChatLiveStreamDependencies: ChatLiveStreamDependencies = {
  getRecoveredChatSessionSnapshot,
  getChatRunSnapshot,
  claimChatLiveAttachOwnership,
  listChatMessagesAfterCursor,
  listChatMessagesLatest,
  waitForNextPollInterval,
};

type ChatLiveLifecycleAction =
  | "chat_live_backlog_failed"
  | "chat_live_write_failed"
  | "chat_live_client_disconnected"
  | "chat_live_stream_closed";

type ChatLiveLifecycleErrorDetails = Readonly<{
  errorClass: string;
  errorMessage: string;
  errorStack: string | null;
  sourceFile: string | null;
  sourceLine: number | null;
  sourceColumn: number | null;
}>;

type ChatLiveLifecyclePayload = Readonly<{
  connectionDurationMs: number | null;
  terminationReason: string | null;
  closeReason: string | null;
  errorDetails: ChatLiveLifecycleErrorDetails | null;
}>;

function getChatLiveLifecycleErrorDetails(error: unknown): ChatLiveLifecycleErrorDetails {
  const errorContext = getErrorLogContext(error);

  return {
    errorClass: errorContext.errorClass,
    errorMessage: errorContext.errorMessage,
    errorStack: errorContext.errorStack,
    sourceFile: errorContext.sourceFile,
    sourceLine: errorContext.sourceLine,
    sourceColumn: errorContext.sourceColumn,
  };
}

function buildChatLiveLifecycleDetails(
  params: LiveStreamParams,
  payload: ChatLiveLifecyclePayload,
): ChatLiveLifecycleDetails {
  if (payload.errorDetails === null) {
    return {
      afterCursor: params.afterCursor ?? null,
      clientRequestId: params.clientRequestId ?? null,
      resumeAttemptId: params.resumeAttemptId ?? null,
      liveAttachClientId: params.liveAttachClientId ?? null,
      clientPlatform: params.clientPlatform ?? null,
      clientVersion: params.clientVersion ?? null,
      connectionDurationMs: payload.connectionDurationMs,
      terminationReason: payload.terminationReason,
      closeReason: payload.closeReason,
      errorClass: null,
      errorMessage: null,
      errorStack: null,
      sourceFile: null,
      sourceLine: null,
      sourceColumn: null,
    };
  }

  return {
    afterCursor: params.afterCursor ?? null,
    clientRequestId: params.clientRequestId ?? null,
    resumeAttemptId: params.resumeAttemptId ?? null,
    liveAttachClientId: params.liveAttachClientId ?? null,
    clientPlatform: params.clientPlatform ?? null,
    clientVersion: params.clientVersion ?? null,
    connectionDurationMs: payload.connectionDurationMs,
    terminationReason: payload.terminationReason,
    closeReason: payload.closeReason,
    errorClass: payload.errorDetails.errorClass,
    errorMessage: payload.errorDetails.errorMessage,
    errorStack: payload.errorDetails.errorStack,
    sourceFile: payload.errorDetails.sourceFile,
    sourceLine: payload.errorDetails.sourceLine,
    sourceColumn: payload.errorDetails.sourceColumn,
  };
}

function createChatLiveObservationScope(
  params: LiveStreamParams,
): BackendObservationScope {
  return createBackendObservationScope(
    "chat-live",
    params.requestId ?? null,
    null,
    "GET",
    params.userId,
    params.workspaceId,
    params.clientRequestId ?? null,
    params.runId,
    params.sessionId,
    params.clientVersion ?? null,
    params.clientPlatform ?? null,
  );
}

function logLiveLifecycleEvent(
  action: ChatLiveLifecycleAction,
  params: LiveStreamParams,
  payload: ChatLiveLifecyclePayload,
): boolean {
  const scope = createChatLiveObservationScope(params);
  const details = buildChatLiveLifecycleDetails(params, payload);

  if (action === "chat_live_backlog_failed" || action === "chat_live_write_failed") {
    captureBackendWarning({
      action,
      message: `${action} warning`,
      scope,
      details,
    });
    return true;
  }

  addBackendBreadcrumb({
    action,
    scope,
    details,
  });
  return false;
}

function cursorOrNull(lastEmittedCursor: number): string | null {
  return lastEmittedCursor > 0 ? String(lastEmittedCursor) : null;
}

function isOpenRunStatus(status: ChatRunSnapshot["status"]): boolean {
  return status === "queued" || status === "running";
}

// Only the same client instance can supersede this attach. Two tabs or two devices on one run would
// otherwise terminate each other and reconnect in a loop.
function isSupersededAttach(
  run: ChatRunSnapshot,
  ownership: LiveAttachOwnership | null,
): boolean {
  return ownership !== null
    && run.liveAttachClientId === ownership.clientId
    && run.liveAttachSeq > ownership.seq;
}

function findAssistantMessageByItemId(
  messages: ReadonlyArray<PersistedChatMessageItem>,
  assistantItemId: string,
): PersistedChatMessageItem | null {
  return messages.find((message) => message.role === "assistant" && message.itemId === assistantItemId) ?? null;
}

function buildAssistantMessageDonePayload(
  message: PersistedChatMessageItem,
): AssistantMessageDonePayload {
  return {
    ...message.runResult,
    type: "assistant_message_done",
    cursor: String(message.itemOrder),
    itemId: message.itemId,
    content: message.content,
    isError: message.isError,
    errorCode: message.errorCode,
    isStopped: message.isStopped,
    completedAt: getAssistantMessageCompletedAt(message),
  };
}

function buildReasoningDonePayloads(
  previousContent: ReadonlyArray<ContentPart>,
  content: ReadonlyArray<ContentPart>,
  cursor: string,
  itemId: string,
): ReadonlyArray<AssistantReasoningDonePayload> {
  const payloads: AssistantReasoningDonePayload[] = [];

  const currentReasoningIds = new Set<string>();
  for (const [index, part] of content.entries()) {
    if (part.type !== "reasoning_summary") {
      continue;
    }
    const reasoningId = part.streamPosition.itemId;
    currentReasoningIds.add(reasoningId);
    const previousIndex = previousContent.findIndex((previousPart) =>
      previousPart.type === "reasoning_summary"
      && previousPart.streamPosition.itemId === reasoningId,
    );
    if (!isReasoningSummaryClosed(content, index) && !isReasoningSummaryClosed(previousContent, previousIndex)) {
      payloads.push({
        type: "assistant_reasoning_done",
        reasoningId,
        cursor,
        itemId,
        outputIndex: part.streamPosition.outputIndex,
      });
    }
  }

  for (const [index, part] of previousContent.entries()) {
    if (
      part.type === "reasoning_summary"
      && !currentReasoningIds.has(part.streamPosition.itemId)
      && !isReasoningSummaryClosed(previousContent, index)
    ) {
      payloads.push({
        type: "assistant_reasoning_done",
        reasoningId: part.streamPosition.itemId,
        cursor,
        itemId,
        outputIndex: part.streamPosition.outputIndex,
      });
    }
  }

  return payloads;
}

function mapRunOutcome(run: ChatRunSnapshot): "completed" | "stopped" | "error" {
  switch (run.status) {
    case "completed":
      return "completed";
    case "cancelled":
      return "stopped";
    case "failed":
    case "interrupted":
      return "error";
    case "queued":
    case "running":
      throw new Error(`Run ${run.runId} is not terminal`);
  }
}

function buildRunTerminalPayload(
  run: ChatRunSnapshot,
  lastDeliveredCursor: number,
  runResult: ChatRunResult | undefined,
): RunTerminalPayload {
  const outcome = mapRunOutcome(run);

  return {
    ...(outcome === "completed" ? runResult : undefined),
    type: "run_terminal",
    cursor: cursorOrNull(lastDeliveredCursor),
    outcome,
    assistantItemId: run.assistantItemId,
    ...(run.lastErrorMessage === null ? {} : { message: run.lastErrorMessage }),
    ...(outcome === "error" ? { isError: true } : {}),
    ...(outcome === "stopped" ? { isStopped: true } : {}),
  };
}

function buildResetRequiredPayload(
  lastDeliveredCursor: number,
  assistantItemId?: string,
): RunTerminalPayload {
  return {
    type: "run_terminal",
    cursor: cursorOrNull(lastDeliveredCursor),
    outcome: "reset_required",
    ...(assistantItemId === undefined ? {} : { assistantItemId }),
  };
}

function buildComposerSuggestionsUpdatedPayload(
  suggestions: ReadonlyArray<ChatComposerSuggestion>,
  lastDeliveredCursor: number,
): ComposerSuggestionsUpdatedPayload {
  return {
    type: "composer_suggestions_updated",
    cursor: cursorOrNull(lastDeliveredCursor),
    suggestions,
  };
}

function hasConflictingAssistantMessage(
  messages: ReadonlyArray<PersistedChatMessageItem>,
  assistantItemId: string,
): boolean {
  return messages.some((message) =>
    message.role === "assistant" && message.itemId !== assistantItemId,
  );
}

function hasConflictingInProgressAssistantMessage(
  messages: ReadonlyArray<PersistedChatMessageItem>,
  assistantItemId: string,
): boolean {
  return messages.some((message) =>
    message.role === "assistant"
    && message.state === "in_progress"
    && message.itemId !== assistantItemId,
  );
}

function emitAssistantMessageEvents(
  message: PersistedChatMessageItem,
  previousAssistantContent: ReadonlyArray<ContentPart>,
  lastDeliveredCursor: number,
  emitPayload: (payload: ChatLiveEventPayload) => boolean,
): ContentEmissionState {
  const nextObservedCursor = message.itemOrder;
  const deltaEvents = diffAssistantContent(
    previousAssistantContent,
    message.content,
    String(message.itemOrder),
    message.itemId,
  );

  for (const event of deltaEvents) {
    if (emitPayload(event) === false) {
      return {
        lastObservedCursor: nextObservedCursor,
        lastDeliveredCursor,
        previousAssistantContent,
        disconnected: true,
      };
    }
  }

  if (message.state === "in_progress") {
    return {
      lastObservedCursor: nextObservedCursor,
      lastDeliveredCursor,
      previousAssistantContent: message.content,
      disconnected: false,
    };
  }

  for (const event of buildReasoningDonePayloads(
    previousAssistantContent,
    message.content,
    String(message.itemOrder),
    message.itemId,
  )) {
    if (emitPayload(event) === false) {
      return {
        lastObservedCursor: nextObservedCursor,
        lastDeliveredCursor,
        previousAssistantContent,
        disconnected: true,
      };
    }
  }

  if (emitPayload(buildAssistantMessageDonePayload(message)) === false) {
    return {
      lastObservedCursor: nextObservedCursor,
      lastDeliveredCursor,
      previousAssistantContent,
      disconnected: true,
    };
  }

  return {
    lastObservedCursor: nextObservedCursor,
    lastDeliveredCursor: nextObservedCursor,
    previousAssistantContent: [],
    disconnected: false,
  };
}

async function replayBacklogEvents(
  params: LiveStreamParams,
  assistantItemId: string,
  lastObservedCursor: number,
  lastDeliveredCursor: number,
  previousAssistantContent: ReadonlyArray<ContentPart>,
  emitPayload: (payload: ChatLiveEventPayload) => boolean,
  emitTerminal: (payload: RunTerminalPayload) => boolean,
  dependencies: ChatLiveStreamDependencies,
): Promise<BacklogReplayState> {
  if (params.afterCursor === undefined) {
    return {
      lastObservedCursor,
      lastDeliveredCursor,
      previousAssistantContent,
      shouldStop: false,
      terminationReason: null,
      capturedSentryEvent: false,
    };
  }

  try {
    const backlogMessages = await dependencies.listChatMessagesAfterCursor(
      params.userId,
      params.workspaceId,
      params.sessionId,
      params.afterCursor,
    );
    const inProgressAssistantMessages = backlogMessages.filter((message) =>
      message.role === "assistant" && message.state === "in_progress",
    );
    if (
      inProgressAssistantMessages.length > 1
      || hasConflictingAssistantMessage(backlogMessages, assistantItemId)
    ) {
      emitTerminal(buildResetRequiredPayload(lastDeliveredCursor, assistantItemId));
      return {
        lastObservedCursor,
        lastDeliveredCursor,
        previousAssistantContent,
        shouldStop: true,
        terminationReason: "backlog_reset_required",
        capturedSentryEvent: false,
      };
    }

    const runMessages = backlogMessages.filter((message) =>
      message.role === "assistant" && message.itemId === assistantItemId,
    );
    let nextObservedCursor = lastObservedCursor;
    let nextDeliveredCursor = lastDeliveredCursor;
    let nextPreviousContent = previousAssistantContent;

    for (const message of runMessages) {
      const emission = emitAssistantMessageEvents(
        message,
        nextPreviousContent,
        nextDeliveredCursor,
        emitPayload,
      );
      nextObservedCursor = emission.lastObservedCursor;
      nextDeliveredCursor = emission.lastDeliveredCursor;
      nextPreviousContent = emission.previousAssistantContent;
      if (emission.disconnected) {
        return {
          lastObservedCursor: nextObservedCursor,
          lastDeliveredCursor: nextDeliveredCursor,
          previousAssistantContent: nextPreviousContent,
          shouldStop: true,
          terminationReason: "client_disconnect",
          capturedSentryEvent: false,
        };
      }
    }

    return {
      lastObservedCursor: nextObservedCursor,
      lastDeliveredCursor: nextDeliveredCursor,
      previousAssistantContent: nextPreviousContent,
      shouldStop: false,
      terminationReason: null,
      capturedSentryEvent: false,
    };
  } catch (error) {
    const capturedSentryEvent = logLiveLifecycleEvent("chat_live_backlog_failed", params, {
      connectionDurationMs: null,
      terminationReason: null,
      closeReason: null,
      errorDetails: getChatLiveLifecycleErrorDetails(error),
    });
    emitTerminal(buildResetRequiredPayload(lastDeliveredCursor, assistantItemId));
    return {
      lastObservedCursor,
      lastDeliveredCursor,
      previousAssistantContent,
      shouldStop: true,
      terminationReason: "backlog_reset_required",
      capturedSentryEvent,
    };
  }
}

/**
 * Runs the live SSE orchestration loop for one attached client.
 */
export async function runLiveStream(
  stream: Writable,
  params: LiveStreamParams,
): Promise<ChatLiveStreamResult> {
  return runLiveStreamWithDependencies(stream, params, defaultChatLiveStreamDependencies);
}

export async function runLiveStreamWithDependencies(
  stream: Writable,
  params: LiveStreamParams,
  dependencies: ChatLiveStreamDependencies,
): Promise<ChatLiveStreamResult> {
  const connectionState = createLiveConnectionState(stream);
  const serialize = createChatLiveEventSerializer({
    sessionId: params.sessionId,
    conversationScopeId: buildConversationScopeId(params.sessionId),
    runId: params.runId,
    streamEpoch: params.runId,
  });
  const connectionStart = Date.now();
  let lastKeepalive = Date.now();
  let lastObservedCursor = params.afterCursor ?? 0;
  let lastDeliveredCursor = params.afterCursor ?? 0;
  let previousAssistantContent: ReadonlyArray<ContentPart> = [];
  let terminationReason = "completed";
  let terminalEventEmitted = false;
  let capturedSentryEvent = false;

  const buildLiveStreamResult = (): ChatLiveStreamResult => ({
    capturedSentryEvent,
  });

  const emit = (data: string): boolean => {
    if (isStreamWritable(stream, connectionState) === false) {
      return false;
    }

    try {
      stream.write(data);
      return true;
    } catch (error) {
      capturedSentryEvent = logLiveLifecycleEvent("chat_live_write_failed", params, {
        connectionDurationMs: Date.now() - connectionStart,
        terminationReason: null,
        closeReason: "write_error",
        errorDetails: getChatLiveLifecycleErrorDetails(error),
      }) || capturedSentryEvent;
      return false;
    }
  };

  const emitPayload = (payload: ChatLiveEventPayload): boolean =>
    emit(formatSSEEvent(serialize(payload)));

  const emitTerminal = (payload: RunTerminalPayload): boolean => {
    if (terminalEventEmitted) {
      return false;
    }

    const didEmit = emitPayload(payload);
    if (didEmit) {
      terminalEventEmitted = true;
    }
    return didEmit;
  };

  try {
    const initialRun = await dependencies.getChatRunSnapshot(
      params.userId,
      params.workspaceId,
      params.runId,
    );
    if (initialRun === null || initialRun.sessionId !== params.sessionId) {
      emitTerminal(buildResetRequiredPayload(lastDeliveredCursor));
      terminationReason = "missing_run";
      return buildLiveStreamResult();
    }

    const liveAttachClientId = params.liveAttachClientId;
    const liveAttachOwnership: LiveAttachOwnership | null = liveAttachClientId === undefined
      ? null
      : {
        clientId: liveAttachClientId,
        seq: await dependencies.claimChatLiveAttachOwnership(
          params.userId,
          params.workspaceId,
          params.runId,
          liveAttachClientId,
        ),
      };

    const backlogState = await replayBacklogEvents(
      params,
      initialRun.assistantItemId,
      lastObservedCursor,
      lastDeliveredCursor,
      previousAssistantContent,
      emitPayload,
      emitTerminal,
      dependencies,
    );
    lastObservedCursor = backlogState.lastObservedCursor;
    lastDeliveredCursor = backlogState.lastDeliveredCursor;
    previousAssistantContent = backlogState.previousAssistantContent;
    capturedSentryEvent = capturedSentryEvent || backlogState.capturedSentryEvent;
    if (backlogState.shouldStop) {
      terminationReason = backlogState.terminationReason ?? terminationReason;
      return buildLiveStreamResult();
    }

    while (isStreamWritable(stream, connectionState)) {
      if (Date.now() - connectionStart >= MAX_CONNECTION_DURATION_MS) {
        emitTerminal(buildResetRequiredPayload(lastDeliveredCursor, initialRun.assistantItemId));
        terminationReason = "max_duration_reset_required";
        break;
      }

      if (Date.now() - lastKeepalive >= KEEPALIVE_INTERVAL_MS) {
        if (emit(formatSSEComment("keepalive")) === false) {
          terminationReason = "client_disconnect";
          break;
        }
        lastKeepalive = Date.now();
      }

      let run = await dependencies.getChatRunSnapshot(
        params.userId,
        params.workspaceId,
        params.runId,
      );
      if (run === null || run.sessionId !== params.sessionId) {
        emitTerminal(buildResetRequiredPayload(lastDeliveredCursor, initialRun.assistantItemId));
        terminationReason = "missing_run";
        break;
      }

      // The same client instance attached again, so this container is redundant and released here.
      // A client that already abandoned this connection locally simply ignores the reset.
      if (isSupersededAttach(run, liveAttachOwnership)) {
        emitTerminal(buildResetRequiredPayload(lastDeliveredCursor, run.assistantItemId));
        terminationReason = "superseded_attach";
        break;
      }

      if (isOpenRunStatus(run.status)) {
        const snapshot = await dependencies.getRecoveredChatSessionSnapshot(
          params.userId,
          params.workspaceId,
          params.sessionId,
        );
        if (snapshot.activeRunId !== params.runId || snapshot.runState !== "running") {
          const refreshedRun = await dependencies.getChatRunSnapshot(
            params.userId,
            params.workspaceId,
            params.runId,
          );
          if (refreshedRun === null || refreshedRun.sessionId !== params.sessionId) {
            emitTerminal(buildResetRequiredPayload(lastDeliveredCursor, run.assistantItemId));
            terminationReason = "missing_run";
            break;
          }

          run = refreshedRun;
          if (isOpenRunStatus(run.status)) {
            emitTerminal(buildResetRequiredPayload(lastDeliveredCursor, run.assistantItemId));
            terminationReason = "stale_run_attach";
            break;
          }
        }
      }

      if (isOpenRunStatus(run.status)) {
        const newMessages = await dependencies.listChatMessagesAfterCursor(
          params.userId,
          params.workspaceId,
          params.sessionId,
          lastObservedCursor,
        );
        if (hasConflictingInProgressAssistantMessage(newMessages, run.assistantItemId)) {
          emitTerminal(buildResetRequiredPayload(lastDeliveredCursor, run.assistantItemId));
          terminationReason = "conflicting_in_progress_item";
          break;
        }

        const runMessages = newMessages.filter((message) =>
          message.role === "assistant" && message.itemId === run.assistantItemId,
        );
        for (const message of runMessages) {
          const emission = emitAssistantMessageEvents(
            message,
            previousAssistantContent,
            lastDeliveredCursor,
            emitPayload,
          );
          previousAssistantContent = emission.previousAssistantContent;
          lastObservedCursor = emission.lastObservedCursor;
          lastDeliveredCursor = emission.lastDeliveredCursor;
          if (emission.disconnected) {
            terminationReason = "client_disconnect";
            break;
          }
        }
        if (terminationReason === "client_disconnect") {
          break;
        }

        if (runMessages.length === 0) {
          const latestMessagesPage = await dependencies.listChatMessagesLatest(
            params.userId,
            params.workspaceId,
            params.sessionId,
            4,
          );
          const inProgressMessage = findAssistantMessageByItemId(
            latestMessagesPage.messages,
            run.assistantItemId,
          );
          if (inProgressMessage !== null && inProgressMessage.state === "in_progress") {
            const emission = emitAssistantMessageEvents(
              inProgressMessage,
              previousAssistantContent,
              lastDeliveredCursor,
              emitPayload,
            );
            previousAssistantContent = emission.previousAssistantContent;
            lastObservedCursor = emission.lastObservedCursor;
            lastDeliveredCursor = emission.lastDeliveredCursor;
            if (emission.disconnected) {
              terminationReason = "client_disconnect";
              break;
            }
          }
        }
      } else {
        const terminalMessages = await dependencies.listChatMessagesAfterCursor(
          params.userId,
          params.workspaceId,
          params.sessionId,
          lastDeliveredCursor,
        );
        if (hasConflictingAssistantMessage(terminalMessages, run.assistantItemId)) {
          emitTerminal(buildResetRequiredPayload(lastDeliveredCursor, run.assistantItemId));
          terminationReason = "terminal_reset_required";
          break;
        }

        const terminalAssistantMessage = terminalMessages.find((message) =>
          message.role === "assistant" && message.itemId === run.assistantItemId,
        ) ?? null;
        if (terminalAssistantMessage !== null) {
          const emission = emitAssistantMessageEvents(
            terminalAssistantMessage,
            previousAssistantContent,
            lastDeliveredCursor,
            emitPayload,
          );
          previousAssistantContent = emission.previousAssistantContent;
          lastObservedCursor = emission.lastObservedCursor;
          lastDeliveredCursor = emission.lastDeliveredCursor;
          if (emission.disconnected) {
            terminationReason = "client_disconnect";
            break;
          }
        } else if (previousAssistantContent.length > 0) {
          emitTerminal(buildResetRequiredPayload(lastDeliveredCursor, run.assistantItemId));
          terminationReason = "terminal_reset_required";
          break;
        }

        const sessionSnapshot = await dependencies.getRecoveredChatSessionSnapshot(
          params.userId,
          params.workspaceId,
          params.sessionId,
        );
        const composerSuggestions = Array.isArray(sessionSnapshot.composerSuggestions)
          ? sessionSnapshot.composerSuggestions
          : [];
        if (composerSuggestions.length > 0 && !emitPayload(buildComposerSuggestionsUpdatedPayload(
          composerSuggestions,
          lastDeliveredCursor,
        ))) {
          terminationReason = "client_disconnect";
          break;
        }

        // A reconnect past the final message cursor still receives this run's result.
        const runResult = sessionSnapshot.messages.find((message) =>
          message.itemId === run.assistantItemId && message.runResult?.runId === run.runId
          && message.runResult.workspaceId === params.workspaceId,
        )?.runResult;
        emitTerminal(buildRunTerminalPayload(run, lastDeliveredCursor, runResult));
        terminationReason = "run_complete";
        break;
      }

      const shouldContinue = await dependencies.waitForNextPollInterval(connectionState, LIVE_POLL_INTERVAL_MS);
      if (shouldContinue === false) {
        terminationReason = "client_disconnect";
        break;
      }
    }
  } catch (error) {
    terminationReason = "poll_error";
    captureBackendException({
      action: "chat_live_poll_failed",
      error: normalizeCaughtError(error),
      scope: createChatLiveObservationScope(params),
      details: buildChatLiveLifecycleDetails(params, {
        connectionDurationMs: Date.now() - connectionStart,
        terminationReason: "poll_error",
        closeReason: null,
        errorDetails: getChatLiveLifecycleErrorDetails(error),
      }),
    });
    capturedSentryEvent = true;
    emitTerminal({
      type: "run_terminal",
      cursor: cursorOrNull(lastDeliveredCursor),
      outcome: "error",
      assistantItemId: undefined,
      message: "Failed to poll session state",
      isError: true,
    });
  } finally {
    const connectionDurationMs = Date.now() - connectionStart;
    const closeReason = connectionState.closeReason();
    const closeError = connectionState.closeError();

    if (isStreamWritable(stream, connectionState)) {
      stream.end();
    }
    connectionState.dispose();

    if (terminationReason === "client_disconnect") {
      logLiveLifecycleEvent("chat_live_client_disconnected", params, {
        connectionDurationMs,
        terminationReason: null,
        closeReason,
        errorDetails: closeError === null ? null : getChatLiveLifecycleErrorDetails(closeError),
      });
    } else {
      logLiveLifecycleEvent("chat_live_stream_closed", params, {
        connectionDurationMs,
        terminationReason,
        closeReason,
        errorDetails: closeError === null ? null : getChatLiveLifecycleErrorDetails(closeError),
      });
    }
  }

  return buildLiveStreamResult();
}
