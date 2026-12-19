/**
 * Kept free of imports: session recovery reads the key at module load, and importing the
 * preferences context from there would close a cycle through premium and appData.
 */
export const AI_CHAT_COMPOSER_SUGGESTIONS_STORAGE_KEY = "flashcards-ai-chat-composer-suggestions-enabled";

function getBrowserStorage(): Storage {
  const storageValue = window.localStorage;
  if (
    typeof storageValue?.getItem !== "function"
    || typeof storageValue.setItem !== "function"
    || typeof storageValue.removeItem !== "function"
  ) {
    throw new Error("Browser localStorage is required for Web AI chat preferences.");
  }

  return storageValue;
}

function readSuggestions(): Readonly<{ enabled: boolean; revision: string | null }> {
  const storage = getBrowserStorage();
  const storedValue = storage.getItem(AI_CHAT_COMPOSER_SUGGESTIONS_STORAGE_KEY);
  if (storedValue === null || storedValue === "true" || storedValue === "false") {
    return { enabled: storedValue !== "false", revision: storedValue };
  }

  try {
    const stored: unknown = JSON.parse(storedValue);
    if (typeof stored === "object" && stored !== null && "enabled" in stored && typeof stored.enabled === "boolean"
      && "revision" in stored && typeof stored.revision === "string") {
      return { enabled: stored.enabled, revision: stored.revision };
    }
    throw new Error("Expected a boolean and a revision for the saved chat suggestions preference.");
  } catch (error) {
    console.error("Invalid chat suggestions preference", { error });
    storage.removeItem(AI_CHAT_COMPOSER_SUGGESTIONS_STORAGE_KEY);
    return { enabled: true, revision: null };
  }
}

export function readStoredAIChatComposerSuggestionsEnabled(): boolean {
  return readSuggestions().enabled;
}

export function readAIChatComposerSuggestionsRevision(): string | null {
  return readSuggestions().revision;
}

export function persistAIChatComposerSuggestionsEnabled(enabled: boolean, revision: string): void {
  const storage = getBrowserStorage();
  const value = JSON.stringify({ enabled, revision });
  storage.setItem(AI_CHAT_COMPOSER_SUGGESTIONS_STORAGE_KEY, value);
  if (storage.getItem(AI_CHAT_COMPOSER_SUGGESTIONS_STORAGE_KEY) !== value) {
    throw new Error("The browser did not retain the chat suggestions preference.");
  }
}
