import {
  parseAgentApiKeyConnectionsEnvelopeResponse,
  parseAgentApiKeyCreateResponse,
  parseAgentApiKeyRevokeResponse,
  parseAccountPreferencesEnvelopeResponse,
  parseCommunityPublicProfileResponse,
  parseDeleteAccountResponse,
} from "../../apiContracts/account";
import { DEVICE_CHAT_SUGGESTIONS_STORAGE_KEY } from "../../chat/preferences/deviceChatSuggestions";
import { getAppConfig } from "../../config";
import type {
  AccountPreferencesEnvelope,
  AccountPreferencesUpdate,
  AgentApiKeyConnection,
  AgentApiKeyConnectionsResponse,
  AgentApiKeyCreateResponse,
  AgentApiKeyRevokeResponse,
  CommunityProfilePatch,
  CommunityPublicProfile,
} from "../../types";
import { parseContractResponse } from "../transport/response";
import { allowAuthRecovery, bindSessionIdentitySignal, getCachedSessionAccountId, requestJson } from "../transport/transport";

const collectionPageLimit = 100;

export async function listAgentApiKeys(): Promise<AgentApiKeyConnectionsResponse> {
  const connections: Array<AgentApiKeyConnection> = [];
  let instructions = "";
  let nextCursor: string | null = null;

  do {
    const searchParams = new URLSearchParams({
      limit: String(collectionPageLimit),
    });
    if (nextCursor !== null) {
      searchParams.set("cursor", nextCursor);
    }

    const payload = parseContractResponse(
      await requestJson(`/agent-api-keys?${searchParams.toString()}`, { method: "GET" }, allowAuthRecovery),
      "GET /agent-api-keys",
      parseAgentApiKeyConnectionsEnvelopeResponse,
    );
    connections.push(...payload.connections);
    instructions = payload.instructions;
    nextCursor = payload.nextCursor;
  } while (nextCursor !== null);

  return {
    connections,
    instructions,
  };
}

export async function createAgentApiKey(label: string): Promise<AgentApiKeyCreateResponse> {
  return parseContractResponse(
    await requestJson("/agent-api-keys", {
      method: "POST",
      body: JSON.stringify({ label }),
    }, allowAuthRecovery),
    "POST /agent-api-keys",
    parseAgentApiKeyCreateResponse,
  );
}

export async function revokeAgentApiKey(connectionId: string): Promise<AgentApiKeyRevokeResponse> {
  return parseContractResponse(
    await requestJson(`/agent-api-keys/${connectionId}/revoke`, { method: "POST" }, allowAuthRecovery),
    `POST /agent-api-keys/${connectionId}/revoke`,
    parseAgentApiKeyRevokeResponse,
  );
}

type PreferenceIdentity = Readonly<{ userId: string; signal: AbortSignal; beforeSend?: () => Promise<void> }>;
type SendPreferences = (request: AccountPreferencesUpdate) => Promise<AccountPreferencesEnvelope>;
export type StylePreferenceField = "theme" | "accentColor" | "reviewReactionAnimationsEnabled" | "aiChatSuggestionsEnabled";

export function stylePreferenceScope(userId: string | undefined): string {
  const accountId = getCachedSessionAccountId() ?? userId;
  if (accountId === undefined) throw new Error("Style changes require a verified account.");
  return `flashcards-style-preferences:${JSON.stringify([getAppConfig().apiBaseUrl, accountId])}`;
}

export function stylePreferenceRevisionKey(scope: string, field: StylePreferenceField): string {
  return `${scope}:${field}`;
}

async function sendAccountPreferences(
  request: AccountPreferencesUpdate,
  identity: PreferenceIdentity | undefined,
  signal: AbortSignal | undefined,
): Promise<AccountPreferencesEnvelope> {
  return parseContractResponse(await requestJson("/me/preferences", {
    method: "PATCH",
    body: JSON.stringify(request),
    signal,
  }, {
    ...allowAuthRecovery,
    expectedUserId: identity?.userId ?? null,
    beforeSend: identity?.beforeSend,
  }), "PATCH /me/preferences", parseAccountPreferencesEnvelopeResponse);
}

// Queue confirmation before it awaits the capture lock, so a newer manual PATCH cannot overtake it.
export async function withStylePreferenceWrite<T>(
  identity: PreferenceIdentity | undefined,
  action: (send: SendPreferences, signal: AbortSignal, scope: string) => Promise<T>,
): Promise<T> {
  const lock = stylePreferenceScope(identity?.userId);
  const binding = bindSessionIdentitySignal(identity?.signal ?? new AbortController().signal);
  try {
    return await navigator.locks.request(lock, { signal: binding.signal }, async () =>
      action((request) => sendAccountPreferences(request, identity, binding.signal), binding.signal, lock));
  } finally {
    binding.dispose();
  }
}

export async function updateAccountPreferences(
  request: AccountPreferencesUpdate,
  identity?: PreferenceIdentity,
): Promise<AccountPreferencesEnvelope> {
  if (request.theme !== undefined || request.followSystemAppearance !== undefined
    || request.accentColor !== undefined || request.reviewReactionAnimationsEnabled !== undefined
    || request.aiChatSuggestionsEnabled !== undefined) {
    return withStylePreferenceWrite(identity, async (send, _signal, scope) => {
      const result = await send(request);
      const { preferences } = result;
      const confirmed: Array<StylePreferenceField> = [];
      if (request.followSystemAppearance === true ? preferences.followSystemAppearance
        : request.theme === preferences.theme && !preferences.followSystemAppearance) confirmed.push("theme");
      if (request.accentColor === preferences.accentColor) confirmed.push("accentColor");
      if (request.reviewReactionAnimationsEnabled === preferences.reviewReactionAnimationsEnabled) confirmed.push("reviewReactionAnimationsEnabled");
      if (request.aiChatSuggestionsEnabled === preferences.aiChatSuggestionsEnabled) confirmed.push("aiChatSuggestionsEnabled");
      // A manual save supersedes only captures made before this confirmation, even in another tab.
      try {
        for (const field of confirmed) window.localStorage.removeItem(stylePreferenceRevisionKey(scope, field));
        if (request.aiChatSuggestionsEnabled !== undefined) window.localStorage.removeItem(DEVICE_CHAT_SUGGESTIONS_STORAGE_KEY);
      } catch (error) {
        console.error("Could not record confirmed style edits", { confirmed, error });
      }
      return result;
    });
  }
  return sendAccountPreferences(request, identity, identity?.signal);
}

export async function loadCommunityProfile(): Promise<CommunityPublicProfile> {
  return parseContractResponse(await requestJson("/me/community/profile", {
    method: "GET",
  }, allowAuthRecovery), "GET /me/community/profile", parseCommunityPublicProfileResponse);
}

export async function updateCommunityProfile(
  request: CommunityProfilePatch,
): Promise<CommunityPublicProfile> {
  return parseContractResponse(await requestJson("/me/community/profile", {
    method: "PATCH",
    body: JSON.stringify(request),
  }, allowAuthRecovery), "PATCH /me/community/profile", parseCommunityPublicProfileResponse);
}

export async function deleteMyAccount(confirmationText: string): Promise<Readonly<{ ok: true }>> {
  return parseContractResponse(await requestJson("/me/delete", {
    method: "POST",
    body: JSON.stringify({
      confirmationText,
    }),
  }, allowAuthRecovery), "POST /me/delete", parseDeleteAccountResponse);
}
