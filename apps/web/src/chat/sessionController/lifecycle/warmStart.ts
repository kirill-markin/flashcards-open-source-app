import { parseChatSessionSnapshotResponse } from "../../../apiContracts/chat";
import type { ChatConfig, ChatSessionSnapshot } from "../../../types";
import { loadChatDraftWorkspaceState } from "../../composer/drafts/chatDraftStorage";
import { loadStoredChatConfig } from "../support/config";
import { getLatestLocalUserMessage } from "./freshness";

const CHAT_SESSION_WARM_START_STORAGE_KEY = "flashcards-chat-session-snapshot";
const CHAT_SESSION_HISTORY_ACTIVITY_STORAGE_KEY = "flashcards-chat-session-history-activity";
export const CHAT_SESSION_WARM_START_GENERATION_STORAGE_KEY = "flashcards-chat-session-warm-start-generation";
const CHAT_SESSION_WARM_START_VERSION = 4;

type PersistedChatSessionWarmStartSnapshot = Readonly<{
  version: 3 | 4;
  workspaceId: string;
  snapshot: ChatSessionSnapshot;
  savedAt: string;
  pendingToolRunPostSync?: boolean;
  // Absent when the writer did not know that the server has this chat.
  isSessionOnServer?: boolean;
}>;

export type WarmStartChatSessionSnapshot = Readonly<{
  workspaceId: string;
  sessionId: string;
  updatedAt: number;
  mainContentInvalidationVersion: number;
  chatConfig: ChatConfig;
  messages: ChatSessionSnapshot["conversation"]["messages"];
  latestUserMessageTimestamp: number | null;
  pendingToolRunPostSync: boolean;
  isSessionOnServer: boolean;
}>;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && Array.isArray(value) === false;
}

function parsePendingToolRunPostSync(
  value: unknown,
  version: number,
): boolean | undefined {
  if (version === 3) {
    return undefined;
  }

  return value === true;
}

function getBrowserStorage(): Storage | null {
  const storageValue = window.localStorage;
  if (
    typeof storageValue?.getItem !== "function"
    || typeof storageValue?.setItem !== "function"
    || typeof storageValue?.removeItem !== "function"
  ) {
    return null;
  }

  return storageValue;
}

function isQuotaExceededError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "QuotaExceededError";
}

function toPersistableMessages(
  messages: ChatSessionSnapshot["conversation"]["messages"],
): ChatSessionSnapshot["conversation"]["messages"] {
  return messages.map((message) => ({
    ...message,
    content: message.content.map((part) => (
      part.type === "image" || part.type === "file"
        ? { ...part, base64Data: "" }
        : part
    )),
  }));
}

function parsePersistedChatSessionWarmStartSnapshot(
  rawValue: string | null,
): PersistedChatSessionWarmStartSnapshot | null {
  if (rawValue === null) {
    return null;
  }

  try {
    const parsedValue = JSON.parse(rawValue) as unknown;
    if (
      isRecord(parsedValue) === false
      || (parsedValue.version !== 3 && parsedValue.version !== CHAT_SESSION_WARM_START_VERSION)
      || typeof parsedValue.workspaceId !== "string"
      || parsedValue.workspaceId === ""
      || typeof parsedValue.savedAt !== "string"
      || (
        parsedValue.version === CHAT_SESSION_WARM_START_VERSION
        && typeof parsedValue.pendingToolRunPostSync !== "boolean"
      )
    ) {
      return null;
    }

    const snapshot = parseChatSessionSnapshotResponse(parsedValue.snapshot, "local chat warm start snapshot");
    return {
      version: parsedValue.version,
      workspaceId: parsedValue.workspaceId,
      snapshot,
      savedAt: parsedValue.savedAt,
      pendingToolRunPostSync: parsePendingToolRunPostSync(
        parsedValue.pendingToolRunPostSync,
        parsedValue.version,
      ),
      isSessionOnServer: parsedValue.isSessionOnServer === true,
    };
  } catch {
    return null;
  }
}

function toWarmStartChatSessionSnapshot(
  persistedSnapshot: PersistedChatSessionWarmStartSnapshot,
  historyActivity: number | null,
): WarmStartChatSessionSnapshot {
  const messages = persistedSnapshot.snapshot.conversation.messages;
  const latestUserMessageTimestamp = getLatestLocalUserMessage(messages)?.timestamp ?? null;
  return {
    workspaceId: persistedSnapshot.workspaceId,
    sessionId: persistedSnapshot.snapshot.sessionId,
    updatedAt: persistedSnapshot.snapshot.conversation.updatedAt,
    mainContentInvalidationVersion: persistedSnapshot.snapshot.conversation.mainContentInvalidationVersion,
    chatConfig: persistedSnapshot.snapshot.chatConfig,
    messages,
    latestUserMessageTimestamp: latestUserMessageTimestamp === null || historyActivity === null
      ? latestUserMessageTimestamp ?? historyActivity
      : Math.max(latestUserMessageTimestamp, historyActivity),
    pendingToolRunPostSync: persistedSnapshot.pendingToolRunPostSync === true,
    isSessionOnServer: persistedSnapshot.isSessionOnServer === true,
  };
}

function loadHistoryActivity(storage: Storage, workspaceId: string, sessionId: string): number | null {
  const rawActivity = storage.getItem(CHAT_SESSION_HISTORY_ACTIVITY_STORAGE_KEY);
  if (rawActivity === null) return null;

  try {
    const activity: unknown = JSON.parse(rawActivity);
    if (isRecord(activity) && activity.workspaceId === workspaceId && activity.sessionId === sessionId
      && typeof activity.timestamp === "number" && Number.isFinite(activity.timestamp)) {
      return activity.timestamp;
    }
  } catch {
    return null;
  }
  return null;
}

export function loadChatSessionWarmStartSnapshot(
  workspaceId: string | null,
  checkoutSessionId: string | null = null,
): WarmStartChatSessionSnapshot | null {
  if (workspaceId === null) {
    return null;
  }

  const browserStorage = getBrowserStorage();
  if (browserStorage === null) {
    return null;
  }

  const persistedSnapshot = parsePersistedChatSessionWarmStartSnapshot(
    browserStorage.getItem(CHAT_SESSION_WARM_START_STORAGE_KEY),
  );
  if (persistedSnapshot === null || persistedSnapshot.workspaceId !== workspaceId
    || (checkoutSessionId !== null && checkoutSessionId !== persistedSnapshot.snapshot.sessionId
      && !persistedSnapshot.pendingToolRunPostSync
      && loadChatDraftWorkspaceState(workspaceId)[persistedSnapshot.snapshot.sessionId] === undefined)) {
    // The verified draft may have been saved before /chat/new or the first transcript.
    return checkoutSessionId === null ? null : {
      workspaceId,
      sessionId: checkoutSessionId,
      updatedAt: 0,
      mainContentInvalidationVersion: 0,
      chatConfig: loadStoredChatConfig(),
      messages: [],
      latestUserMessageTimestamp: null,
      pendingToolRunPostSync: false,
      isSessionOnServer: false,
    };
  }

  return toWarmStartChatSessionSnapshot(
    persistedSnapshot,
    loadHistoryActivity(browserStorage, workspaceId, persistedSnapshot.snapshot.sessionId),
  );
}

export function readChatSessionWarmStartGeneration(): string | null {
  return getBrowserStorage()?.getItem(CHAT_SESSION_WARM_START_GENERATION_STORAGE_KEY) ?? null;
}

export async function withChatSessionWarmStartLock<Result>(action: () => Result): Promise<Result> {
  if (typeof navigator.locks?.request !== "function") return action();
  return navigator.locks.request(CHAT_SESSION_HISTORY_ACTIVITY_STORAGE_KEY, action);
}

export async function refreshChatSessionWarmStartActivity(
  workspaceId: string,
  sessionId: string,
  timestamp: number,
): Promise<void> {
  if (typeof navigator.locks?.request !== "function") return;

  // History may only advance the clock. The default writer owns the transcript and pending sync.
  try {
    await withChatSessionWarmStartLock(() => {
      const storage = getBrowserStorage();
      if (storage === null) return;

      const saved = loadChatSessionWarmStartSnapshot(workspaceId);
      if (saved?.sessionId === sessionId
        && (saved.latestUserMessageTimestamp === null || timestamp > saved.latestUserMessageTimestamp)) {
        storage.setItem(CHAT_SESSION_HISTORY_ACTIVITY_STORAGE_KEY, JSON.stringify({ workspaceId, sessionId, timestamp }));
      }
    });
  } catch (error) {
    console.error("Could not save chat History activity", { workspaceId, sessionId, error });
  }
}

export function storeChatSessionWarmStartSnapshot(
  workspaceId: string,
  snapshot: ChatSessionSnapshot,
  pendingToolRunPostSync: boolean,
  isSessionOnServer: boolean,
  canStore?: () => boolean,
): Promise<void> {
  const persistedSnapshot: PersistedChatSessionWarmStartSnapshot = {
    version: 4,
    workspaceId,
    savedAt: new Date().toISOString(),
    pendingToolRunPostSync,
    isSessionOnServer,
    snapshot: {
      ...snapshot,
      conversation: {
        ...snapshot.conversation,
        messages: toPersistableMessages(snapshot.conversation.messages),
      },
      composerSuggestions: [],
      activeRun: null,
    },
  };

  const serializedSnapshot = JSON.stringify(persistedSnapshot);
  return withChatSessionWarmStartLock(() => {
    if (canStore?.() === false) return;
    const browserStorage = getBrowserStorage();
    if (browserStorage === null) return;

    try {
      browserStorage.setItem(CHAT_SESSION_WARM_START_STORAGE_KEY, serializedSnapshot);
    } catch (error) {
      if (isQuotaExceededError(error) === false) throw error;
      browserStorage.removeItem(CHAT_SESSION_WARM_START_STORAGE_KEY);
      browserStorage.removeItem(CHAT_SESSION_HISTORY_ACTIVITY_STORAGE_KEY);
    }
  });
}
