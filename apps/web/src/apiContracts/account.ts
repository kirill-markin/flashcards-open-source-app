import type {
  AccountPreferences,
  BrowserGuestCapabilities,
  AccountPreferencesEnvelope,
  AgentApiKeyConnection,
  AnalyticsConsentChoice,
  AppTheme,
  CommunityPublicProfile,
  DeleteWorkspaceResponse,
  ResetWorkspaceProgressResponse,
  SessionInfo,
  WorkspaceDeletePreview,
  WorkspaceResetProgressPreview,
  WorkspaceSummary,
} from "../types";
import {
  ApiContractError,
  parseArray,
  parseBoolean,
  parseEnum,
  parseLiteral,
  parseNullableBoolean,
  parseNullableString,
  parseNumber,
  parseObject,
  parseOptionalField,
  parseRequiredField,
  parseString,
  parseStringArray,
} from "./core";

export type WorkspacesEnvelope = Readonly<{
  workspaces: ReadonlyArray<WorkspaceSummary>;
  nextCursor: string | null;
}>;

export type WorkspaceEnvelope = Readonly<{
  workspace: WorkspaceSummary;
}>;

export type AgentApiKeyConnectionsEnvelope = Readonly<{
  connections: ReadonlyArray<AgentApiKeyConnection>;
  instructions: string;
  nextCursor: string | null;
}>;

/** Null is the stored "no decision has been recorded", not a missing field. */
function parseAnalyticsConsent(
  value: unknown,
  endpoint: string,
  path: string,
): AnalyticsConsentChoice | null {
  return value === null ? null : parseEnum<AnalyticsConsentChoice>(value, endpoint, path, ["granted", "declined"]);
}

function parseAccentColor(value: unknown, endpoint: string, path: string): string {
  const color = parseString(value, endpoint, path);
  if (color.length !== 7 || !/^#[0-9A-F]{6}$/.test(color)) {
    throw new ApiContractError(endpoint, path, "uppercase #RRGGBB color");
  }
  return color;
}

function parseTheme(value: unknown, endpoint: string, path: string): AppTheme {
  return parseEnum<AppTheme>(value, endpoint, path, ["dark", "light"]);
}

function parseCardAdditionResetAt(value: unknown, endpoint: string, path: string): string | null {
  if (value === null) return null;
  const timestamp = parseString(value, endpoint, path);
  const milliseconds = Date.parse(timestamp);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(timestamp)
    || !Number.isFinite(milliseconds) || new Date(milliseconds).toISOString().slice(0, 23) !== timestamp.slice(0, 23)) {
    throw new ApiContractError(endpoint, path, "UTC timestamp with six fractional digits or null");
  }
  return timestamp;
}

function parseAccountPreferences(value: unknown, endpoint: string, path: string): AccountPreferences {
  const objectValue = parseObject(value, endpoint, path);
  return {
    accentColor: parseRequiredField(objectValue, "accentColor", endpoint, path, parseAccentColor),
    theme: parseRequiredField(objectValue, "theme", endpoint, path, parseTheme),
    followSystemAppearance: parseRequiredField(objectValue, "followSystemAppearance", endpoint, path, parseBoolean),
    reviewReactionAnimationsEnabled: parseRequiredField(
      objectValue,
      "reviewReactionAnimationsEnabled",
      endpoint,
      path,
      parseBoolean,
    ),
    firstReviewOnboardingCompleted: parseRequiredField(objectValue, "firstReviewOnboardingCompleted", endpoint, path, parseBoolean),
    firstCardAdditionOnboardingCompleted: parseOptionalField(
      objectValue, "firstCardAdditionOnboardingCompleted", endpoint, path, parseBoolean,
    ) ?? null,
    firstCardAdditionOnboardingResetAt: parseOptionalField(
      objectValue, "firstCardAdditionOnboardingResetAt", endpoint, path, parseCardAdditionResetAt,
    ),
    analyticsConsent: parseRequiredField(objectValue, "analyticsConsent", endpoint, path, parseAnalyticsConsent),
    productAnalyticsEnabled: parseRequiredField(
      objectValue,
      "productAnalyticsEnabled",
      endpoint,
      path,
      parseNullableBoolean,
    ),
  };
}

function parseWorkspaceSummary(value: unknown, endpoint: string, path: string): WorkspaceSummary {
  const objectValue = parseObject(value, endpoint, path);
  return {
    workspaceId: parseRequiredField(objectValue, "workspaceId", endpoint, path, parseString),
    name: parseRequiredField(objectValue, "name", endpoint, path, parseString),
    createdAt: parseRequiredField(objectValue, "createdAt", endpoint, path, parseString),
    isSelected: parseRequiredField(objectValue, "isSelected", endpoint, path, parseBoolean),
    isVisible: objectValue.isVisible === undefined ? true : parseRequiredField(objectValue, "isVisible", endpoint, path, parseBoolean),
  };
}

function parseWorkspaceSummaryArray(value: unknown, endpoint: string, path: string): ReadonlyArray<WorkspaceSummary> {
  return parseArray(value, endpoint, path, parseWorkspaceSummary);
}

function parseAgentApiKeyConnection(value: unknown, endpoint: string, path: string): AgentApiKeyConnection {
  const objectValue = parseObject(value, endpoint, path);
  return {
    connectionId: parseRequiredField(objectValue, "connectionId", endpoint, path, parseString),
    label: parseRequiredField(objectValue, "label", endpoint, path, parseString),
    createdAt: parseRequiredField(objectValue, "createdAt", endpoint, path, parseString),
    lastUsedAt: parseRequiredField(objectValue, "lastUsedAt", endpoint, path, parseNullableString),
    revokedAt: parseRequiredField(objectValue, "revokedAt", endpoint, path, parseNullableString),
  };
}

function parseAgentApiKeyConnectionArray(
  value: unknown,
  endpoint: string,
  path: string,
): ReadonlyArray<AgentApiKeyConnection> {
  return parseArray(value, endpoint, path, parseAgentApiKeyConnection);
}

export function parseBrowserGuestCapabilities(value: unknown, endpoint: string, path: string): BrowserGuestCapabilities | null {
  if (value === null) return null;
  const object = parseObject(value, endpoint, path);
  return {
    isGuest: parseLiteral(object.isGuest, endpoint, `${path}.isGuest`, true),
    platformFundedAi: parseBoolean(object.platformFundedAi, endpoint, `${path}.platformFundedAi`),
    ownKeyAi: parseLiteral(object.ownKeyAi, endpoint, `${path}.ownKeyAi`, true),
    requiresAccountLinking: parseLiteral(object.requiresAccountLinking, endpoint, `${path}.requiresAccountLinking`, true),
  };
}

export function parseSessionInfoResponse(value: unknown, endpoint: string): SessionInfo {
  const objectValue = parseObject(value, endpoint, "");
  const profileValue = parseRequiredField(objectValue, "profile", endpoint, "", parseObject);
  const canonicalAccountId = parseOptionalField(objectValue, "canonicalAccountId", endpoint, "", parseString);
  const linkedAccountIds = parseOptionalField(objectValue, "linkedAccountIds", endpoint, "", parseStringArray);

  return {
    userId: parseRequiredField(objectValue, "userId", endpoint, "", parseString),
    ...(canonicalAccountId === undefined ? {} : { canonicalAccountId }),
    ...(linkedAccountIds === undefined ? {} : { linkedAccountIds }),
    selectedWorkspaceId: parseRequiredField(objectValue, "selectedWorkspaceId", endpoint, "", parseNullableString),
    browserGuestCapabilities: parseRequiredField(objectValue, "browserGuestCapabilities", endpoint, "", parseBrowserGuestCapabilities),
    authTransport: parseRequiredField(objectValue, "authTransport", endpoint, "", parseString),
    csrfToken: parseRequiredField(objectValue, "csrfToken", endpoint, "", parseNullableString),
    preferences: parseRequiredField(objectValue, "preferences", endpoint, "", parseAccountPreferences),
    profile: {
      email: parseRequiredField(profileValue, "email", endpoint, "profile", parseNullableString),
      locale: parseRequiredField(profileValue, "locale", endpoint, "profile", parseString),
      createdAt: parseRequiredField(profileValue, "createdAt", endpoint, "profile", parseString),
    },
  };
}

export function parseAccountPreferencesEnvelopeResponse(
  value: unknown,
  endpoint: string,
): AccountPreferencesEnvelope {
  const objectValue = parseObject(value, endpoint, "");
  return {
    preferences: parseRequiredField(objectValue, "preferences", endpoint, "", parseAccountPreferences),
  };
}

export function parseCommunityPublicProfileResponse(
  value: unknown,
  endpoint: string,
): CommunityPublicProfile {
  const objectValue = parseObject(value, endpoint, "");
  return {
    publicProfileId: parseRequiredField(objectValue, "publicProfileId", endpoint, "", parseString),
    anonymousDisplayName: parseRequiredField(objectValue, "anonymousDisplayName", endpoint, "", parseString),
    leaderboardParticipationEnabled: parseRequiredField(
      objectValue,
      "leaderboardParticipationEnabled",
      endpoint,
      "",
      parseBoolean,
    ),
    linkedAccountRequiredForLeaderboard: parseRequiredField(
      objectValue,
      "linkedAccountRequiredForLeaderboard",
      endpoint,
      "",
      parseBoolean,
    ),
  };
}

export function parseWorkspaceEnvelopeResponse(value: unknown, endpoint: string): WorkspaceEnvelope {
  const objectValue = parseObject(value, endpoint, "");
  return {
    workspace: parseRequiredField(objectValue, "workspace", endpoint, "", parseWorkspaceSummary),
  };
}

export function parseWorkspacesEnvelopeResponse(value: unknown, endpoint: string): WorkspacesEnvelope {
  const objectValue = parseObject(value, endpoint, "");
  return {
    workspaces: parseRequiredField(objectValue, "workspaces", endpoint, "", parseWorkspaceSummaryArray),
    nextCursor: parseRequiredField(objectValue, "nextCursor", endpoint, "", parseNullableString),
  };
}

export function parseWorkspaceDeletePreviewResponse(value: unknown, endpoint: string): WorkspaceDeletePreview {
  const objectValue = parseObject(value, endpoint, "");
  return {
    workspaceId: parseRequiredField(objectValue, "workspaceId", endpoint, "", parseString),
    workspaceName: parseRequiredField(objectValue, "workspaceName", endpoint, "", parseString),
    activeCardCount: parseRequiredField(objectValue, "activeCardCount", endpoint, "", parseNumber),
    confirmationText: parseRequiredField(objectValue, "confirmationText", endpoint, "", parseString),
    isLastAccessibleWorkspace: parseRequiredField(objectValue, "isLastAccessibleWorkspace", endpoint, "", parseBoolean),
  };
}

export function parseDeleteWorkspaceResponse(value: unknown, endpoint: string): DeleteWorkspaceResponse {
  const objectValue = parseObject(value, endpoint, "");
  return {
    ok: parseLiteral(parseRequiredField(objectValue, "ok", endpoint, "", parseBoolean), endpoint, "ok", true),
    deletedWorkspaceId: parseRequiredField(objectValue, "deletedWorkspaceId", endpoint, "", parseString),
    deletedCardsCount: parseRequiredField(objectValue, "deletedCardsCount", endpoint, "", parseNumber),
    workspace: parseRequiredField(objectValue, "workspace", endpoint, "", parseWorkspaceSummary),
  };
}

export function parseWorkspaceResetProgressPreviewResponse(
  value: unknown,
  endpoint: string,
): WorkspaceResetProgressPreview {
  const objectValue = parseObject(value, endpoint, "");
  return {
    workspaceId: parseRequiredField(objectValue, "workspaceId", endpoint, "", parseString),
    workspaceName: parseRequiredField(objectValue, "workspaceName", endpoint, "", parseString),
    cardsToResetCount: parseRequiredField(objectValue, "cardsToResetCount", endpoint, "", parseNumber),
    confirmationText: parseRequiredField(objectValue, "confirmationText", endpoint, "", parseString),
  };
}

export function parseResetWorkspaceProgressResponse(
  value: unknown,
  endpoint: string,
): ResetWorkspaceProgressResponse {
  const objectValue = parseObject(value, endpoint, "");
  return {
    ok: parseLiteral(parseRequiredField(objectValue, "ok", endpoint, "", parseBoolean), endpoint, "ok", true),
    workspaceId: parseRequiredField(objectValue, "workspaceId", endpoint, "", parseString),
    cardsResetCount: parseRequiredField(objectValue, "cardsResetCount", endpoint, "", parseNumber),
  };
}

export function parseAgentApiKeyConnectionsEnvelopeResponse(
  value: unknown,
  endpoint: string,
): AgentApiKeyConnectionsEnvelope {
  const objectValue = parseObject(value, endpoint, "");
  return {
    connections: parseRequiredField(objectValue, "connections", endpoint, "", parseAgentApiKeyConnectionArray),
    instructions: parseRequiredField(objectValue, "instructions", endpoint, "", parseString),
    nextCursor: parseRequiredField(objectValue, "nextCursor", endpoint, "", parseNullableString),
  };
}

export function parseAgentApiKeyRevokeResponse(value: unknown, endpoint: string): Readonly<{
  ok: true;
  connection: AgentApiKeyConnection;
  instructions: string;
}> {
  const objectValue = parseObject(value, endpoint, "");
  return {
    ok: parseLiteral(parseRequiredField(objectValue, "ok", endpoint, "", parseBoolean), endpoint, "ok", true),
    connection: parseRequiredField(objectValue, "connection", endpoint, "", parseAgentApiKeyConnection),
    instructions: parseRequiredField(objectValue, "instructions", endpoint, "", parseString),
  };
}

export function parseAgentApiKeyCreateResponse(value: unknown, endpoint: string): Readonly<{
  ok: true;
  apiKey: string;
  connection: AgentApiKeyConnection;
  instructions: string;
}> {
  const objectValue = parseObject(value, endpoint, "");
  return {
    ok: parseLiteral(parseRequiredField(objectValue, "ok", endpoint, "", parseBoolean), endpoint, "ok", true),
    apiKey: parseRequiredField(objectValue, "apiKey", endpoint, "", parseString),
    connection: parseRequiredField(objectValue, "connection", endpoint, "", parseAgentApiKeyConnection),
    instructions: parseRequiredField(objectValue, "instructions", endpoint, "", parseString),
  };
}

export function parseDeleteAccountResponse(value: unknown, endpoint: string): Readonly<{ ok: true }> {
  const objectValue = parseObject(value, endpoint, "");
  return {
    ok: parseLiteral(parseRequiredField(objectValue, "ok", endpoint, "", parseBoolean), endpoint, "ok", true),
  };
}
