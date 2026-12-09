import type { StoredMessage } from "../../history/useChatHistory";

export const CHAT_SESSION_STALE_AFTER_MS = 6 * 60 * 60 * 1000;

export function getLatestLocalUserMessage(
  messages: ReadonlyArray<StoredMessage>,
): StoredMessage | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "user") {
      return message;
    }
  }

  return null;
}

export function isChatSessionStale(
  latestUserMessageTimestamp: number | null,
  nowMillis: number,
): boolean {
  if (latestUserMessageTimestamp === null) {
    return false;
  }

  return nowMillis - latestUserMessageTimestamp > CHAT_SESSION_STALE_AFTER_MS;
}
