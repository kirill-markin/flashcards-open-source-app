import { useCallback, useRef, type Dispatch } from "react";
import type { IndexedDbOpenRecoveryState } from "../../../appError/AppErrorContext";
import type { ChatActiveRun, ChatSessionHistoryMessage, ContentPart, ToolCallContentPart } from "../../../types";
import { areContentPartsEqual, areMessagesEqual } from "../support/helpers";
import type { ChatSessionControllerAction } from "../state/state";
import { hasUnexpiredChatTagBadgeOutputs, toolConfirmedCardAddition, type ChatTagBadgeRun } from "./toolCardAddition";

type UseToolRunPostSyncParams = Readonly<{
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState;
  pendingToolRunPostSync: boolean;
  workspaceId: string | null;
  accountId: string | null;
  dispatch: Dispatch<ChatSessionControllerAction>;
  onToolRunPostSyncRequested: (badgeRuns: ReadonlyArray<ChatTagBadgeRun>) => Promise<void>;
  onPossibleCardAddition: () => void;
}>;

export type ToolRunPostSync = Readonly<{
  hasPendingToolRunPostSync: () => boolean;
  observeToolForCardAddition: (tool: ToolCallContentPart) => void;
  markPendingToolRunPostSync: () => void;
  markRunHadToolCallsFromSnapshot: (
    activeRun: ChatActiveRun | null,
    messages: ReadonlyArray<ChatSessionHistoryMessage>,
    previousMessages: ReadonlyArray<ChatSessionHistoryMessage> | null,
    currentTurnContent: ReadonlyArray<ContentPart> | null,
  ) => void;
  restoreToolRunPostSync: (pending: boolean) => void;
  triggerToolRunPostSyncIfNeeded: (tagBadgeRun: ChatTagBadgeRun | null) => void;
}>;

/**
 * Tool-call detection is only safe when it is scoped to the latest run.
 * Inspect assistant messages after the latest user turn so older historical
 * assistant tool calls do not leak into a newer run.
 */
function messageHasToolCalls(message: ChatSessionHistoryMessage): boolean {
  return message.content.some((part) => part.type === "tool_call");
}

function latestRunHasToolCalls(messages: ReadonlyArray<ChatSessionHistoryMessage>): boolean {
  let latestUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") {
      latestUserIndex = index;
      break;
    }
  }

  for (let index = latestUserIndex + 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (message?.role === "assistant" && messageHasToolCalls(message)) {
      return true;
    }
  }

  return false;
}

function trailingAssistantItemHasToolCalls(
  messages: ReadonlyArray<ChatSessionHistoryMessage>,
): boolean {
  const latestMessage = messages[messages.length - 1];
  if (latestMessage?.role !== "assistant") {
    return false;
  }

  const trailingItemId = latestMessage.itemId;
  if (trailingItemId === null) {
    return false;
  }

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined) {
      continue;
    }

    if (message.role === "user" || message.itemId !== trailingItemId) {
      return false;
    }

    if (messageHasToolCalls(message)) {
      return true;
    }
  }

  return false;
}

function terminalRunHasToolCalls(messages: ReadonlyArray<ChatSessionHistoryMessage>): boolean {
  const latestMessage = messages[messages.length - 1];

  if (latestRunHasToolCalls(messages)) {
    if (latestMessage?.role === "assistant" && messageHasToolCalls(latestMessage)) {
      return true;
    }
  }

  if (latestMessage?.role === "assistant" && latestMessage.itemId !== null) {
    return trailingAssistantItemHasToolCalls(messages);
  }

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined) {
      continue;
    }

    if (message.role === "user") {
      return false;
    }

    if (messageHasToolCalls(message)) {
      return true;
    }

    if (message.isStopped) {
      return false;
    }
  }

  return false;
}

function resolveAcceptedResponseMessageDelta(
  messages: ReadonlyArray<ChatSessionHistoryMessage>,
  previousMessages: ReadonlyArray<ChatSessionHistoryMessage> | null,
): ReadonlyArray<ChatSessionHistoryMessage> | null {
  if (previousMessages === null) {
    return null;
  }

  if (messages.length <= previousMessages.length) {
    return null;
  }

  const sharedHistory = messages.slice(0, previousMessages.length);
  if (areMessagesEqual(sharedHistory, previousMessages) === false) {
    return null;
  }

  return messages.slice(previousMessages.length);
}

function resolveMessagesAfterCurrentUser(
  messages: ReadonlyArray<ChatSessionHistoryMessage>,
  currentTurnContent: ReadonlyArray<ContentPart>,
): ReadonlyArray<ChatSessionHistoryMessage> | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "user") {
      continue;
    }

    if (areContentPartsEqual(message.content, currentTurnContent)) {
      return messages.slice(index + 1);
    }

    return null;
  }

  return null;
}

function activeRunHasObservedToolCalls(
  messages: ReadonlyArray<ChatSessionHistoryMessage>,
  previousMessages: ReadonlyArray<ChatSessionHistoryMessage> | null,
  currentTurnContent: ReadonlyArray<ContentPart> | null,
): boolean {
  const acceptedResponseDelta = resolveAcceptedResponseMessageDelta(messages, previousMessages);

  if (currentTurnContent !== null) {
    if (acceptedResponseDelta === null) {
      return false;
    }

    const currentRunMessages = resolveMessagesAfterCurrentUser(
      acceptedResponseDelta,
      currentTurnContent,
    );
    if (currentRunMessages !== null) {
      return latestRunHasToolCalls(currentRunMessages);
    }

    const acceptedResponseIncludesUserMessage = acceptedResponseDelta.some((message) => message.role === "user");
    if (acceptedResponseIncludesUserMessage) {
      return false;
    }

    return latestRunHasToolCalls(acceptedResponseDelta);
  }

  return latestRunHasToolCalls(messages);
}

function snapshotRunHasToolCalls(
  activeRun: ChatActiveRun | null,
  messages: ReadonlyArray<ChatSessionHistoryMessage>,
  previousMessages: ReadonlyArray<ChatSessionHistoryMessage> | null,
  currentTurnContent: ReadonlyArray<ContentPart> | null,
): boolean {
  return activeRun === null
    ? terminalRunHasToolCalls(messages)
    : activeRunHasObservedToolCalls(messages, previousMessages, currentTurnContent);
}

/** Owns the one-shot sync lifecycle for tool-backed chat runs. */
export function useToolRunPostSync(
  params: UseToolRunPostSyncParams,
): ToolRunPostSync {
  const {
    indexedDbOpenRecoveryState,
    pendingToolRunPostSync,
    workspaceId,
    accountId,
    dispatch,
    onToolRunPostSyncRequested,
    onPossibleCardAddition,
  } = params;
  const pendingToolRunPostSyncRef = useRef<boolean>(pendingToolRunPostSync);
  const activeToolRunPostSyncPromiseRef = useRef<Promise<void> | null>(null);

  const pendingBadgeRuns = useRef(new Map<string, ChatTagBadgeRun>());
  const scope = useRef({ workspaceId, accountId });
  if (scope.current.workspaceId !== workspaceId || scope.current.accountId !== accountId) {
    scope.current = { workspaceId, accountId };
    pendingBadgeRuns.current.clear();
  }
  pendingToolRunPostSyncRef.current = pendingToolRunPostSync;
  const observedAdditions = useRef(new Set<string>());
  const observeToolForCardAddition = useCallback((tool: ToolCallContentPart): void => {
    if (!toolConfirmedCardAddition(tool)) return;
    const id = tool.id ?? tool.streamPosition?.itemId;
    if (id !== undefined) {
      if (observedAdditions.current.has(id)) return;
      observedAdditions.current.add(id);
    }
    onPossibleCardAddition();
  }, [onPossibleCardAddition]);

  const requestToolRunPostSyncIfNeeded = useCallback((tagBadgeRun: ChatTagBadgeRun | null): Promise<void> => {
    if (indexedDbOpenRecoveryState.hasFailed() || pendingToolRunPostSyncRef.current === false) {
      return Promise.resolve();
    }

    if (tagBadgeRun !== null) pendingBadgeRuns.current.set(tagBadgeRun.runId, tagBadgeRun);
    for (const [runId, run] of pendingBadgeRuns.current) {
      if (!hasUnexpiredChatTagBadgeOutputs(run)) pendingBadgeRuns.current.delete(runId);
    }
    const badgeRuns = [...pendingBadgeRuns.current.values()];
    const activePostSyncRequest = activeToolRunPostSyncPromiseRef.current;
    if (activePostSyncRequest !== null) {
      return activePostSyncRequest;
    }

    // Web intentionally follows the same AI sync contract as iOS and Android:
    // one explicit sync after a terminal tool-backed run, with no extra
    // invalidation-driven chat refresh on top of it.
    let postSyncRequestPromise: Promise<void> | null = null;
    postSyncRequestPromise = (async (): Promise<void> => {
      try {
        indexedDbOpenRecoveryState.throwIfFailed();
        await onToolRunPostSyncRequested(badgeRuns);
        for (const run of badgeRuns) {
          if (pendingBadgeRuns.current.get(run.runId) === run) pendingBadgeRuns.current.delete(run.runId);
        }
        indexedDbOpenRecoveryState.throwIfFailed();
        if (activeToolRunPostSyncPromiseRef.current === postSyncRequestPromise && pendingBadgeRuns.current.size === 0) {
          pendingToolRunPostSyncRef.current = false;
          dispatch({ type: "tool_run_post_sync_consumed" });
        }
      } finally {
        if (activeToolRunPostSyncPromiseRef.current === postSyncRequestPromise) {
          activeToolRunPostSyncPromiseRef.current = null;
        }
      }
    })();

    activeToolRunPostSyncPromiseRef.current = postSyncRequestPromise;
    return postSyncRequestPromise;
  }, [dispatch, indexedDbOpenRecoveryState, onToolRunPostSyncRequested]);

  const triggerToolRunPostSyncIfNeeded = useCallback((tagBadgeRun: ChatTagBadgeRun | null): void => {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }
    void requestToolRunPostSyncIfNeeded(tagBadgeRun).catch(() => undefined);
  }, [indexedDbOpenRecoveryState, requestToolRunPostSyncIfNeeded]);

  const hasPendingToolRunPostSync = useCallback((): boolean => pendingToolRunPostSyncRef.current, []);

  const markPendingToolRunPostSync = useCallback((): void => {
    if (indexedDbOpenRecoveryState.hasFailed() || pendingToolRunPostSyncRef.current) {
      return;
    }

    pendingToolRunPostSyncRef.current = true;
    dispatch({ type: "tool_run_post_sync_marked" });
  }, [dispatch, indexedDbOpenRecoveryState]);

  const markRunHadToolCallsFromSnapshot = useCallback((
    activeRun: ChatActiveRun | null,
    messages: ReadonlyArray<ChatSessionHistoryMessage>,
    previousMessages: ReadonlyArray<ChatSessionHistoryMessage> | null,
    currentTurnContent: ReadonlyArray<ContentPart> | null,
  ): void => {
    if (snapshotRunHasToolCalls(
      activeRun,
      messages,
      previousMessages,
      currentTurnContent,
    ) === false) {
      return;
    }

    markPendingToolRunPostSync();
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message.role === "user") break;
      if (message.role === "assistant") {
        for (const part of message.content) {
          if (part.type === "tool_call") observeToolForCardAddition(part);
        }
      }
    }
  }, [markPendingToolRunPostSync, observeToolForCardAddition]);

  const restoreToolRunPostSync = useCallback((pending: boolean): void => {
    pendingToolRunPostSyncRef.current = pending;
    activeToolRunPostSyncPromiseRef.current = null;
  }, []);

  return {
    hasPendingToolRunPostSync,
    markPendingToolRunPostSync,
    markRunHadToolCallsFromSnapshot,
    observeToolForCardAddition,
    restoreToolRunPostSync,
    triggerToolRunPostSyncIfNeeded,
  };
}
