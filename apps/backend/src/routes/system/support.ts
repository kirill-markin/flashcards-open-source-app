import { parseFriendInvitationDisplayName } from "../../community/friendInvitations";
import {
  createBackendObservationScope,
  type BackendObservationScope,
} from "../../observability/sentry";
import { productAnalyticsUiLocaleSchema } from "../../productAnalytics/validation";
import { expectBoolean, expectUuidString } from "../../server/requestParsing";
import { HttpError } from "../../shared/errors";
import type { AuthTransport } from "../../auth";
import type { AccentTextColor, AccountTheme, AnalyticsConsentChoice, ReviewTimingPreferences } from "../../auth/ensureUser";
import type {
  AccountPreferencesUpdate,
  AnalyticsPreferenceWriteOrigin,
  ProgressRequestedParameters,
} from "./types";

export function readRequestedProgressParameters(requestUrl: URL): ProgressRequestedParameters {
  return {
    timeZone: requestUrl.searchParams.get("timeZone"),
    from: requestUrl.searchParams.get("from"),
    to: requestUrl.searchParams.get("to"),
  };
}

export function assertProgressHumanTransport(transport: AuthTransport): void {
  if (transport === "api_key") {
    throw new HttpError(
      403,
      "This endpoint requires Guest, Bearer, or Session authentication",
      "PROGRESS_HUMAN_AUTH_REQUIRED",
    );
  }
}

export function assertReviewPlatformSummaryHumanTransport(transport: AuthTransport): void {
  if (transport === "api_key") {
    throw new HttpError(
      403,
      "This endpoint requires Guest, Bearer, or Session authentication",
      "REVIEW_PLATFORM_SUMMARY_HUMAN_AUTH_REQUIRED",
    );
  }
}

export function assertAccountPreferencesHumanTransport(transport: AuthTransport): void {
  if (transport !== "session" && transport !== "bearer" && transport !== "guest") {
    throw new HttpError(
      403,
      "This endpoint requires Guest, Bearer, or Session authentication",
      "ACCOUNT_PREFERENCES_HUMAN_AUTH_REQUIRED",
    );
  }
}

export function assertAiUsageHumanTransport(transport: AuthTransport): void {
  if (transport !== "session" && transport !== "bearer" && transport !== "guest") {
    throw new HttpError(
      403,
      "This endpoint requires Guest, Bearer, or Session authentication",
      "AI_USAGE_HUMAN_AUTH_REQUIRED",
    );
  }
}

export function assertCommunityProfileHumanTransport(transport: AuthTransport): void {
  if (transport !== "session" && transport !== "bearer" && transport !== "guest") {
    throw new HttpError(
      403,
      "This endpoint requires Guest, Bearer, or Session authentication",
      "COMMUNITY_PROFILE_HUMAN_AUTH_REQUIRED",
    );
  }
}

export function assertFriendInvitationHumanTransport(transport: AuthTransport): void {
  if (transport !== "session" && transport !== "bearer" && transport !== "none") {
    throw new HttpError(
      403,
      "This endpoint requires signed-in human authentication",
      "FRIEND_INVITATION_HUMAN_AUTH_REQUIRED",
    );
  }
}

export function assertFriendInvitationPublicPreviewTransport(request: Request): void {
  const authorizationHeader = request.headers.get("authorization");
  if (authorizationHeader !== null && authorizationHeader.startsWith("ApiKey ")) {
    throw new HttpError(
      403,
      "Friend invitation preview does not support ApiKey authentication",
      "FRIEND_INVITATION_API_KEY_AUTH_UNSUPPORTED",
    );
  }
}

const reviewDelayFields = [
  "reviewLaterDelaySeconds",
  "practiceAgainSeconds",
  "practiceHardSeconds",
  "practiceGoodSeconds",
  "practiceEasySeconds",
  "practiceLaterSeconds",
] as const;

const accountPreferenceFieldNames = [
  "accentColor",
  "accentTextColor",
  "theme",
  "followSystemAppearance",
  "reviewReactionAnimationsEnabled",
  "aiChatSuggestionsEnabled",
  "reviewLaterEnabled",
  ...reviewDelayFields,
  "firstReviewOnboardingCompleted",
  "firstCardAdditionOnboardingCompleted",
  "analyticsConsent",
  "productAnalyticsEnabled",
  "locale",
] as const;

const accountPreferencesRequestFieldNames: ReadonlyArray<string> = [
  ...accountPreferenceFieldNames,
  "legacySuggestionsSource",
  "expectedSuggestionsRevision",
  "analyticsConsentOrigin",
  "productAnalyticsEnabledOrigin",
];

function expectAnalyticsPreferenceWriteOrigin(
  value: unknown,
  fieldName: string,
): AnalyticsPreferenceWriteOrigin {
  if (value === "user_action" || value === "reconciliation") {
    return value;
  }

  throw new HttpError(400, `${fieldName} must be "user_action" or "reconciliation"`);
}

/** Null is refused rather than accepted as an erasure: a withdrawn consent is "declined". */
function expectAnalyticsConsentChoice(value: unknown, fieldName: string): AnalyticsConsentChoice {
  if (value === "granted" || value === "declined") {
    return value;
  }

  throw new HttpError(400, `${fieldName} must be "granted" or "declined"`);
}

function expectAccentColor(value: unknown): string {
  if (typeof value !== "string" || value.length !== 7 || !/^#[0-9a-fA-F]{6}$/.test(value)) {
    throw new HttpError(400, "accentColor must be an opaque RGB color in #RRGGBB format");
  }

  return value.toUpperCase();
}

function expectAccentTextColor(value: unknown): AccentTextColor {
  if (value === "automatic" || value === "black" || value === "white") {
    return value;
  }

  throw new HttpError(400, 'accentTextColor must be "automatic", "black" or "white"');
}

function expectTheme(value: unknown): AccountTheme {
  if (value === "dark" || value === "light") {
    return value;
  }

  throw new HttpError(400, 'theme must be "dark" or "light"');
}

function parseReviewTimingInput(body: Record<string, unknown>): Partial<ReviewTimingPreferences> {
  const delays: Partial<Record<typeof reviewDelayFields[number], number>> = {};
  for (const field of reviewDelayFields) {
    if (!Object.hasOwn(body, field)) continue;
    const value = body[field];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
      throw new HttpError(400, `${field} must be an integer from 1 to 2147483647`);
    }
    delays[field] = value;
  }
  return Object.hasOwn(body, "reviewLaterEnabled")
    ? { ...delays, reviewLaterEnabled: expectBoolean(body.reviewLaterEnabled, "reviewLaterEnabled") }
    : delays;
}

export function hasAccountPreferenceUpdate(update: AccountPreferencesUpdate): boolean {
  return accountPreferenceFieldNames.some((field) => update[field] !== null && update[field] !== undefined);
}

/** The interface language a client displays, in the same shape as the analytics `uiLocale`. */
function expectLocale(value: unknown): string {
  const parsed = productAnalyticsUiLocaleSchema.safeParse(value);
  if (!parsed.success) {
    throw new HttpError(400, "locale must be a BCP 47 language tag of at most 64 characters");
  }

  return parsed.data;
}

export function parseAccountPreferencesInput(body: Record<string, unknown>): AccountPreferencesUpdate {
  const unexpectedKey = Object.keys(body).find(
    (key) => !accountPreferencesRequestFieldNames.includes(key),
  );
  if (unexpectedKey !== undefined) {
    throw new HttpError(
      400,
      `Unexpected preference field: ${unexpectedKey}`,
      "ACCOUNT_PREFERENCES_FIELD_UNKNOWN",
    );
  }

  if ("legacySuggestionsSource" in body && body.aiChatSuggestionsEnabled !== false) {
    throw new HttpError(400, "legacySuggestionsSource requires aiChatSuggestionsEnabled=false");
  }
  if ("expectedSuggestionsRevision" in body && body.legacySuggestionsSource !== "checkout") {
    throw new HttpError(400, "expectedSuggestionsRevision requires a suggestions checkout");
  }
  const update: AccountPreferencesUpdate = {
    ...("expectedSuggestionsRevision" in body ? {
      expectedSuggestionsRevision: expectUuidString(body.expectedSuggestionsRevision, "expectedSuggestionsRevision"),
    } : {}),
    ...("legacySuggestionsSource" in body ? {
      legacySuggestionsSource: body.legacySuggestionsSource === "checkout"
        ? "checkout"
        : expectUuidString(body.legacySuggestionsSource, "legacySuggestionsSource"),
    } : {}),
    accentColor: "accentColor" in body ? expectAccentColor(body.accentColor) : null,
    accentTextColor: "accentTextColor" in body ? expectAccentTextColor(body.accentTextColor) : null,
    theme: "theme" in body ? expectTheme(body.theme) : null,
    followSystemAppearance: "followSystemAppearance" in body
      ? expectBoolean(body.followSystemAppearance, "followSystemAppearance")
      : null,
    reviewReactionAnimationsEnabled: "reviewReactionAnimationsEnabled" in body
      ? expectBoolean(body.reviewReactionAnimationsEnabled, "reviewReactionAnimationsEnabled")
      : null,
    aiChatSuggestionsEnabled: "aiChatSuggestionsEnabled" in body
      ? expectBoolean(body.aiChatSuggestionsEnabled, "aiChatSuggestionsEnabled")
      : null,
    ...parseReviewTimingInput(body),
    firstReviewOnboardingCompleted: "firstReviewOnboardingCompleted" in body
      ? expectBoolean(body.firstReviewOnboardingCompleted, "firstReviewOnboardingCompleted")
      : null,
    firstCardAdditionOnboardingCompleted: "firstCardAdditionOnboardingCompleted" in body
      ? expectBoolean(body.firstCardAdditionOnboardingCompleted, "firstCardAdditionOnboardingCompleted")
      : null,
    analyticsConsent: "analyticsConsent" in body
      ? expectAnalyticsConsentChoice(body.analyticsConsent, "analyticsConsent")
      : null,
    // Defaulted rather than required, so a client that never heard of the field keeps the behaviour
    // it was written against: its write is the person's and overwrites whatever is stored.
    analyticsConsentOrigin: "analyticsConsentOrigin" in body
      ? expectAnalyticsPreferenceWriteOrigin(body.analyticsConsentOrigin, "analyticsConsentOrigin")
      : "user_action",
    // expectBoolean refuses an explicit null, so switching the collection off is `false` and never
    // an erasure back to "never answered". A separate field from analyticsConsent on purpose: the
    // cookie decision and the analytics off switch are two different questions.
    productAnalyticsEnabled: "productAnalyticsEnabled" in body
      ? expectBoolean(body.productAnalyticsEnabled, "productAnalyticsEnabled")
      : null,
    productAnalyticsEnabledOrigin: "productAnalyticsEnabledOrigin" in body
      ? expectAnalyticsPreferenceWriteOrigin(
        body.productAnalyticsEnabledOrigin,
        "productAnalyticsEnabledOrigin",
      )
      : "user_action",
    locale: "locale" in body ? expectLocale(body.locale) : null,
  };

  if (!hasAccountPreferenceUpdate(update)) {
    throw new HttpError(
      400,
      `At least one preference field is required: ${accountPreferenceFieldNames.join(", ")}`,
      "ACCOUNT_PREFERENCES_FIELD_REQUIRED",
    );
  }

  return update;
}

export function parseCommunityProfileInput(body: Record<string, unknown>): Readonly<{
  leaderboardParticipationEnabled: boolean;
}> {
  const unexpectedKey = Object.keys(body).find((key) => key !== "leaderboardParticipationEnabled");
  if (unexpectedKey !== undefined) {
    throw new HttpError(
      400,
      `Unexpected community profile field: ${unexpectedKey}`,
      "COMMUNITY_PROFILE_FIELD_UNKNOWN",
    );
  }

  return {
    leaderboardParticipationEnabled: expectBoolean(
      body.leaderboardParticipationEnabled,
      "leaderboardParticipationEnabled",
    ),
  };
}

export function parseFriendInvitationCreateInput(body: Record<string, unknown>): Readonly<{
  inviteeDisplayName: string;
}> {
  const unexpectedKey = Object.keys(body).find((key) => key !== "inviteeDisplayName");
  if (unexpectedKey !== undefined) {
    throw new HttpError(
      400,
      `Unexpected friend invitation field: ${unexpectedKey}`,
      "FRIEND_INVITATION_FIELD_UNKNOWN",
    );
  }

  return {
    inviteeDisplayName: parseFriendInvitationDisplayName(body.inviteeDisplayName, "inviteeDisplayName"),
  };
}

export function parseFriendInvitationAcceptInput(body: Record<string, unknown>): Readonly<{
  inviterDisplayName: string;
}> {
  const unexpectedKey = Object.keys(body).find((key) => key !== "inviterDisplayName");
  if (unexpectedKey !== undefined) {
    throw new HttpError(
      400,
      `Unexpected friend invitation field: ${unexpectedKey}`,
      "FRIEND_INVITATION_FIELD_UNKNOWN",
    );
  }

  return {
    inviterDisplayName: parseFriendInvitationDisplayName(body.inviterDisplayName, "inviterDisplayName"),
  };
}

export function parseInviteTokenParam(value: string | undefined): string {
  if (value === undefined || value.trim() === "") {
    throw new HttpError(
      400,
      "inviteToken is required",
      "FRIEND_INVITATION_TOKEN_REQUIRED",
    );
  }

  return value;
}

export function createSystemScope(
  requestId: string,
  route: string,
  method: string,
  userId: string,
  clientAppVersion: string | null,
  clientPlatform: string | null,
): BackendObservationScope {
  return createBackendObservationScope(
    "backend-api",
    requestId,
    route,
    method,
    userId,
    null,
    null,
    null,
    null,
    clientAppVersion,
    clientPlatform,
  );
}
