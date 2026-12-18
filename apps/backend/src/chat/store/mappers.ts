import {
  emptyChatComposerSuggestions,
  parsePersistedChatComposerSuggestions,
} from "../composerSuggestions";
import type { StoredMessage } from "../history";
import type {
  ServerChatMessage,
  StoredOpenAIReplayItem,
} from "../openai/replayItems";
import type { ContentPart } from "../types";
import type { ChatTerminalErrorCode } from "../terminalErrors";
import type {
  ChatSessionSnapshot,
  PersistedChatMessageItem,
} from "./types";
import type {
  ChatItemRow,
  ChatItemPayload,
  ChatSessionRow,
} from "./repository";

export function parseMainContentInvalidationVersion(
  value: string | number,
  operation: string,
): number {
  const parsedValue = typeof value === "number" ? value : Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsedValue) || parsedValue < 0) {
    throw new Error(`Chat session ${operation} returned an invalid main_content_invalidation_version`);
  }

  return parsedValue;
}

export function mapSessionRow(
  row: ChatSessionRow,
): Omit<ChatSessionSnapshot, "messages" | "customInstructions"> {
  if (
    row.active_composer_suggestion_generation_id !== null
    && row.active_generation_suggestions === null
  ) {
    throw new Error(
      `Chat session ${row.session_id} is missing active composer suggestion generation ${row.active_composer_suggestion_generation_id}`,
    );
  }

  return {
    sessionId: row.session_id,
    runState: row.status,
    activeRunId: row.active_run_id,
    updatedAt: new Date(row.updated_at).getTime(),
    activeRunHeartbeatAt: row.active_run_heartbeat_at === null
      ? null
      : new Date(row.active_run_heartbeat_at).getTime(),
    composerSuggestions: row.active_composer_suggestion_generation_id === null
      ? emptyChatComposerSuggestions()
      : parsePersistedChatComposerSuggestions(
        row.active_generation_suggestions,
        `session ${row.session_id} active generation ${row.active_composer_suggestion_generation_id}`,
      ),
    mainContentInvalidationVersion: parseMainContentInvalidationVersion(
      row.main_content_invalidation_version,
      "read",
    ),
  };
}

export function parseItemOrder(value: string | number): number {
  const parsed = typeof value === "number" ? value : Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Chat item has an invalid item_order: ${String(value)}`);
  }
  return parsed;
}

export function mapChatItemRow(row: ChatItemRow): PersistedChatMessageItem {
  return {
    itemId: row.item_id,
    ...(row.payload.runResult === undefined ? {} : { runResult: row.payload.runResult }),
    sessionId: row.session_id,
    itemOrder: parseItemOrder(row.item_order),
    role: row.payload.role,
    content: row.payload.content,
    openaiItems: row.payload.role === "assistant" ? row.payload.openaiItems : undefined,
    state: row.state,
    isError: row.state === "error",
    errorCode: row.payload.errorCode ?? null,
    isStopped: row.state === "cancelled",
    timestamp: new Date(row.created_at).getTime(),
    updatedAt: new Date(row.updated_at).getTime(),
  };
}

/** Nothing writes a terminal assistant item again, so its updated_at is the completion time. */
export function getAssistantMessageCompletedAt(
  message: Pick<PersistedChatMessageItem, "role" | "state" | "updatedAt">,
): number | null {
  return message.role === "assistant" && message.state !== "in_progress"
    ? message.updatedAt
    : null;
}

export function mapPersistedMessagesToStoredMessages(
  messages: ReadonlyArray<PersistedChatMessageItem>,
): ReadonlyArray<StoredMessage> {
  return messages.map((message) => ({
    role: message.role,
    ...(message.runResult === undefined ? {} : { runResult: message.runResult }),
    content: message.content,
    timestamp: message.timestamp,
    isError: message.isError,
    errorCode: message.errorCode,
    isStopped: message.isStopped,
    cursor: String(message.itemOrder),
    itemId: message.role === "assistant" ? message.itemId : null,
    completedAt: getAssistantMessageCompletedAt(message),
  }));
}

export function toChatItemPayload(
  role: "user" | "assistant",
  content: ReadonlyArray<ContentPart>,
  assistantOpenAIItems: ReadonlyArray<StoredOpenAIReplayItem> | undefined,
  errorCode: ChatTerminalErrorCode | null | undefined,
): ChatItemPayload {
  return {
    role,
    content,
    ...(role === "assistant" && assistantOpenAIItems !== undefined
      ? { openaiItems: assistantOpenAIItems }
      : {}),
    ...(errorCode === undefined || errorCode === null ? {} : { errorCode }),
  };
}

export function buildLocalChatMessages(
  messages: ReadonlyArray<PersistedChatMessageItem>,
): ReadonlyArray<ServerChatMessage> {
  return messages.map((message) => ({
    role: message.role,
    content: message.content,
    ...(message.openaiItems !== undefined ? { openaiItems: message.openaiItems } : {}),
    isError: message.isError,
  }));
}
