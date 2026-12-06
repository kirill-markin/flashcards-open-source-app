import type {
  DatabaseExecutor,
  WorkspaceDatabaseScope,
} from "../../database";
import { isStandaloneDeployment } from "../../deployment/standalone";
import { hasOperatorOpenAIApiKey, readStandaloneAiFunding } from "../deployment";
import { readStandaloneChatRunFundingWithExecutor } from "./standaloneDispatch";
import { finalizePendingToolCallContent } from "../history";
import type { PersistedChatMessageItem } from "../store";
import type { ChatSessionRow } from "../store/repository";
import {
  buildUserStoppedAssistantContent,
  clearActiveChatComposerSuggestionGenerationWithExecutor,
  insertChatItemWithExecutor,
  INTERRUPTED_TOOL_CALL_OUTPUT,
  listChatMessagesWithExecutor,
  updateChatItemWithExecutor,
  updateChatSessionRunStateForActiveRunWithExecutor,
  updateChatSessionRunStateWithExecutor,
  type ChatSessionRunState,
} from "../store";
import type { ChatComposerSuggestionInvalidationReason } from "../composerSuggestions";
import { isChatRunHeartbeatStale } from "../worker/lease";
import { CHAT_RUN_INTERRUPTED_ERROR, type ChatTerminalError } from "../terminalErrors";
import {
  createChatRunStatusUpdateFromRow,
  selectChatRunForUpdateWithExecutor,
  updateChatRunStatusWithExecutor,
  type ChatRunRow,
} from "./repository";
import type { ChatRunDiagnostics, ClaimedChatRun } from "./types";

type ChatRunCostDiagnostics = Pick<
  ChatRunDiagnostics,
  "model" | "aiCostMode" | "chatTurnsLast7d" | "goodReviewDaysLast7d"
>;

function findAssistantItem(
  messages: ReadonlyArray<PersistedChatMessageItem>,
  assistantItemId: string,
): PersistedChatMessageItem | null {
  return messages.find((message) => message.itemId === assistantItemId) ?? null;
}

async function finalizeSessionRunStateForActiveRunWithExecutor(
  executor: DatabaseExecutor,
  scope: WorkspaceDatabaseScope,
  run: ChatRunRow,
  runState: ChatSessionRunState,
  invalidationReason: ChatComposerSuggestionInvalidationReason,
): Promise<void> {
  const updated = await updateChatSessionRunStateForActiveRunWithExecutor(
    executor,
    scope,
    run.session_id,
    runState,
    null,
    null,
    run.run_id,
  );

  if (!updated) {
    return;
  }

  await clearActiveChatComposerSuggestionGenerationWithExecutor(
    executor,
    scope,
    run.session_id,
    invalidationReason,
  );
}

export async function finalizeCancelledRunWithExecutor(
  executor: DatabaseExecutor,
  scope: WorkspaceDatabaseScope,
  run: ChatRunRow,
): Promise<void> {
  const messages = await listChatMessagesWithExecutor(executor, scope, run.session_id);
  const assistantItem = findAssistantItem(messages, run.assistant_item_id);

  if (assistantItem !== null) {
    await updateChatItemWithExecutor(executor, scope, {
      itemId: assistantItem.itemId,
      content: buildUserStoppedAssistantContent(assistantItem.content),
      state: "cancelled",
      assistantOpenAIItems: assistantItem.openaiItems,
    });
  }

  await updateChatRunStatusWithExecutor(
    executor,
    scope,
    createChatRunStatusUpdateFromRow(run, {
      status: "cancelled",
      cancelRequestedAt: run.cancel_requested_at === null ? new Date() : undefined,
      finishedAt: new Date(),
      lastErrorMessage: null,
    }),
  );

  await finalizeSessionRunStateForActiveRunWithExecutor(
    executor,
    scope,
    run,
    "idle",
    "run_cancelled",
  );
}

export async function finalizeInterruptedRunWithExecutor(
  executor: DatabaseExecutor,
  scope: WorkspaceDatabaseScope,
  run: ChatRunRow,
  terminalError: ChatTerminalError,
): Promise<void> {
  const messages = await listChatMessagesWithExecutor(executor, scope, run.session_id);
  const assistantItem = findAssistantItem(messages, run.assistant_item_id);
  const assistantContent = assistantItem === null ? [] : finalizePendingToolCallContent(
    assistantItem.content,
    "incomplete",
    INTERRUPTED_TOOL_CALL_OUTPUT,
  );

  if (assistantItem !== null) {
    if (assistantContent.length === 0) {
      await updateChatItemWithExecutor(executor, scope, {
        itemId: assistantItem.itemId,
        content: [{ type: "text", text: terminalError.message }],
        state: "error",
        assistantOpenAIItems: assistantItem.openaiItems,
        errorCode: terminalError.code,
      });
    } else {
      await updateChatItemWithExecutor(executor, scope, {
        itemId: assistantItem.itemId,
        content: assistantContent,
        state: "completed",
        assistantOpenAIItems: assistantItem.openaiItems,
      });
      await insertChatItemWithExecutor(executor, scope, {
        sessionId: run.session_id,
        role: "assistant",
        state: "error",
        content: [{ type: "text", text: terminalError.message }],
        errorCode: terminalError.code,
      });
    }
  }

  await updateChatRunStatusWithExecutor(
    executor,
    scope,
    createChatRunStatusUpdateFromRow(run, {
      status: "interrupted",
      finishedAt: new Date(),
      lastErrorMessage: terminalError.message,
    }),
  );

  await finalizeSessionRunStateForActiveRunWithExecutor(
    executor,
    scope,
    run,
    "interrupted",
    "run_interrupted",
  );
}

export function getStaleChatSessionRunId(session: ChatSessionRow, now: number): string | null {
  if (session.status !== "running" || session.active_run_id === null) {
    return null;
  }

  const heartbeatAt = session.active_run_heartbeat_at === null
    ? null
    : new Date(session.active_run_heartbeat_at).getTime();
  return isChatRunHeartbeatStale(heartbeatAt, now) ? session.active_run_id : null;
}

/**
 * The caller holds the session lock, so the active run and its session heartbeat cannot change
 * while recovery locks and checks the run.
 */
export async function recoverStaleRunWithExecutor(
  executor: DatabaseExecutor,
  scope: WorkspaceDatabaseScope,
  session: ChatSessionRow,
  purpose: "reconnect" | "replace" | "archive",
): Promise<boolean> {
  const staleRunId = getStaleChatSessionRunId(session, Date.now());
  if (staleRunId === null) {
    return false;
  }

  const run = await selectChatRunForUpdateWithExecutor(executor, scope, staleRunId);

  if (isStandaloneDeployment() && purpose !== "archive" && run?.status === "queued" && run.started_at === null
    && readStandaloneAiFunding() === "operator" && hasOperatorOpenAIApiKey()
    && await readStandaloneChatRunFundingWithExecutor(executor, staleRunId) === "operator") {
    return false;
  }

  if (run === null || (run.status !== "queued" && run.status !== "running")) {
    await updateChatSessionRunStateWithExecutor(executor, scope, session.session_id, "interrupted", null, null);
    await clearActiveChatComposerSuggestionGenerationWithExecutor(
      executor,
      scope,
      session.session_id,
      "run_interrupted",
    );
    return true;
  }

  await finalizeInterruptedRunWithExecutor(
    executor,
    scope,
    run,
    CHAT_RUN_INTERRUPTED_ERROR,
  );
  return true;
}

/**
 * Builds the diagnostic payload that travels with a claimed run into the worker runtime.
 */
export function createDiagnostics(
  scope: WorkspaceDatabaseScope,
  run: ChatRunRow,
  localMessages: ClaimedChatRun["localMessages"],
  costDiagnostics: ChatRunCostDiagnostics,
): ChatRunDiagnostics {
  return {
    requestId: run.request_id,
    userId: scope.userId,
    workspaceId: scope.workspaceId,
    sessionId: run.session_id,
    model: costDiagnostics.model,
    aiCostMode: costDiagnostics.aiCostMode,
    chatTurnsLast7d: costDiagnostics.chatTurnsLast7d,
    goodReviewDaysLast7d: costDiagnostics.goodReviewDaysLast7d,
    messageCount: localMessages.length,
    hasAttachments: run.turn_input.some((part) => part.type !== "text"),
    attachmentFileNames: run.turn_input
      .filter((part): part is Extract<(typeof run.turn_input)[number], { type: "file" }> => part.type === "file")
      .map((part) => part.fileName),
  };
}
