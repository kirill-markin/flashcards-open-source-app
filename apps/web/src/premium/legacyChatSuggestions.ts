import { withStylePreferenceWrite } from "../api/endpoints/account";
import type { AppDataContextValue } from "../appData/context/types";
import {
  beginAccountPreferenceRead, beginAccountPreferenceWrite, finishAccountPreferenceWrite, isCurrentAccountPreferenceWrite,
} from "../appData/session/accentColorWrite";
import { INSTALLATION_ID_STORAGE_KEY } from "../clientIdentity";

const legacyKey = "flashcards-ai-chat-composer-suggestions-enabled";

function readLegacySuggestions(): Readonly<{ pendingOff: boolean; revision: string | null }> {
  const raw = window.localStorage.getItem(legacyKey);
  if (raw === null || raw === "true" || raw === "false") return { pendingOff: raw === "false", revision: raw };
  const value: unknown = JSON.parse(raw);
  if (typeof value !== "object" || value === null || !("enabled" in value) || typeof value.enabled !== "boolean"
    || !("revision" in value) || typeof value.revision !== "string") {
    throw new Error("Invalid saved AI chat suggestions preference.");
  }
  return { pendingOff: !value.enabled && !("migrated" in value && value.migrated === true), revision: value.revision };
}

export function legacySuggestionsUnchanged(revision: string | null): boolean {
  return readLegacySuggestions().revision === revision;
}

export async function migrateLegacySuggestions(
  identity: Readonly<{ userId: string; signal: AbortSignal }>,
  installationId: string,
  setAccountPreferences: AppDataContextValue["setAccountPreferences"],
): Promise<void> {
  const storage = window.localStorage;
  if (!readLegacySuggestions().pendingOff) return;
  await withStylePreferenceWrite(identity, async (send, signal) => {
    const saved = readLegacySuggestions();
    if (!saved.pendingOff || storage.getItem(INSTALLATION_ID_STORAGE_KEY) !== installationId) return;
    const field = "aiChatSuggestionsEnabled";
    if (beginAccountPreferenceRead().pending.some((write) => write.field === field && write.userId === identity.userId)) return;
    const write = beginAccountPreferenceWrite(identity.userId, field);
    try {
      const { preferences } = await send({ aiChatSuggestionsEnabled: false, legacySuggestionsSource: installationId });
      signal.throwIfAborted();
      if (isCurrentAccountPreferenceWrite(write)) setAccountPreferences(identity.userId, { [field]: preferences[field] });
      // Keep the original revision for checkouts that are still awaiting confirmation.
      if (legacySuggestionsUnchanged(saved.revision)) {
        storage.setItem(legacyKey, JSON.stringify({ enabled: false, revision: saved.revision, migrated: true }));
      }
    } finally {
      finishAccountPreferenceWrite(write);
    }
  });
}
