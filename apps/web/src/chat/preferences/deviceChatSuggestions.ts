/**
 * AI Chat Suggestions was kept in this browser before the account stored it. An Off still found here
 * is uploaded once (`DeviceChatSuggestionsUpload`), and any confirmed save removes it.
 *
 * Kept free of imports: session recovery reads the key at module load, and importing the
 * upload from there would close a cycle through premium and appData.
 */
export const DEVICE_CHAT_SUGGESTIONS_STORAGE_KEY = "flashcards-ai-chat-composer-suggestions-enabled";

export function isDeviceChatSuggestionsOff(): boolean {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(DEVICE_CHAT_SUGGESTIONS_STORAGE_KEY) ?? "null");
    return stored === false
      || (typeof stored === "object" && stored !== null && "enabled" in stored && stored.enabled === false);
  } catch (error) {
    console.error("Could not read the chat suggestions choice kept in this browser", { error });
    return false;
  }
}
