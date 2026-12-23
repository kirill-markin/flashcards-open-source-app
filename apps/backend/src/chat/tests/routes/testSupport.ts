import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { AiUsageAllowance } from "../../../aiUsage";
import { HttpError } from "../../../shared/errors";
import type { ChatSessionSnapshot } from "../../store";
import type { RequestContext } from "../../../server/requestContext";

export const SESSION_ONE = "11111111-1111-4111-8111-111111111111";
export const SESSION_TWO = "22222222-2222-4222-8222-222222222222";
export const EXPLICIT_WORKSPACE_ID = "33333333-3333-4333-8333-333333333333";
export const RUN_ONE = "44444444-4444-4444-8444-444444444444";
export const LEGACY_WORKSPACE_ID = "workspace-legacy";

// Starting a turn resolves the caller's monthly AI allowance, which reads the billing tables, and then
// compares it against the month's usage facts inside the run transaction. These route tests stub both
// halves, with the allowance a free signed-in caller resolves and a refusal that admits every turn,
// and the heavy-spend report that reads the same facts.
export const aiUsageAllowanceTestOptions = {
  resolveAiUsageAllowanceForEnforcementFn: async (): Promise<AiUsageAllowance> => ({
    tier: "free",
    accountKind: "account",
    monthlyMessages: 50,
  }),
  assertAiUsageAllowanceNotReachedFn: async (): Promise<void> => undefined,
  reportHeavyAiUsageWeightedTokensFn: async (): Promise<void> => undefined,
} as const;

export function createRequestContext(): RequestContext {
  return {
    userId: "user-1",
    subjectUserId: "user-1",
    selectedWorkspaceId: "workspace-1",
    email: "user@example.com",
    locale: "en",
    userSettingsCreatedAt: "2026-03-30T00:00:00.000Z",
    preferences: {
      accentColor: "#FF6719",
      accentTextColor: "automatic",
      theme: "dark",
      followSystemAppearance: false,
      reviewReactionAnimationsEnabled: true,
      aiChatSuggestionsEnabled: true,
      firstReviewOnboardingCompleted: false,
      firstCardAdditionOnboardingCompleted: false,
      firstCardAdditionOnboardingResetAt: null,
      analyticsConsent: null,
      productAnalyticsEnabled: null,
    },
    transport: "bearer",
    connectionId: null,
    guestSessionId: null,
    guestPlatform: null,
  };
}

export function createRequestContextWithSelectedWorkspace(selectedWorkspaceId: string | null): RequestContext {
  return {
    ...createRequestContext(),
    selectedWorkspaceId,
  };
}

export const GUEST_SUBJECT_USER_ID = "guest-user-1";
export const GUEST_SESSION_ID = "guest-session-1";

/**
 * A guest-transport request context whose three identity fields are deliberately pairwise distinct
 * from each other and from `createRequestContext()`, so an assertion on a value a route forwarded
 * names the field it was actually read from: a route that substitutes `userId` for `subjectUserId`,
 * or hardcodes `guestSessionId` to null, changes an asserted value instead of passing.
 *
 * A real guest carries the same id in `userId` and `subjectUserId`, so never assert through this
 * fixture that those two differ in production.
 */
export function createGuestRequestContext(): RequestContext {
  return {
    ...createRequestContext(),
    subjectUserId: GUEST_SUBJECT_USER_ID,
    email: null,
    transport: "guest",
    guestSessionId: GUEST_SESSION_ID,
    guestPlatform: "ios",
  };
}

export function createSnapshot(messages: ChatSessionSnapshot["messages"]): ChatSessionSnapshot {
  return {
    sessionId: SESSION_ONE,
    runState: "idle",
    activeRunId: null,
    updatedAt: 1,
    activeRunHeartbeatAt: null,
    composerSuggestions: [],
    mainContentInvalidationVersion: 0,
    messages,
    customInstructions: null,
  };
}

export function createRunningSnapshot(messages: ChatSessionSnapshot["messages"]): ChatSessionSnapshot {
  return {
    sessionId: SESSION_ONE,
    runState: "running",
    activeRunId: "run-1",
    updatedAt: 1,
    activeRunHeartbeatAt: 1,
    composerSuggestions: [],
    mainContentInvalidationVersion: 0,
    messages,
    customInstructions: null,
  };
}

export function createExpectedChatConfig(): Record<string, unknown> {
  return {
    provider: {
      id: "openai",
      label: "OpenAI",
    },
    model: {
      id: "gpt-6.1-sol",
      label: "GPT-6.1 Sol",
      badgeLabel: "GPT-6.1 Sol · Medium",
    },
    reasoning: {
      effort: "medium",
      label: "Medium",
    },
    features: {
      modelPickerEnabled: false,
      dictationEnabled: true,
      attachmentsEnabled: true,
    },
    liveUrl: null,
  };
}

export function toHttpErrorLike(error: unknown): { statusCode: number; message: string; code: string | null } | null {
  if (error instanceof HttpError) {
    return error;
  }

  if (typeof error !== "object" || error === null) {
    return null;
  }

  const statusCode = "statusCode" in error ? error.statusCode : undefined;
  const message = "message" in error ? error.message : undefined;
  const code = "code" in error ? error.code : undefined;
  if (typeof statusCode !== "number" || typeof message !== "string" || (typeof code !== "string" && code !== null)) {
    return null;
  }

  return { statusCode, message, code };
}

export function createRoutesWithHttpErrorJson(): Hono {
  const app = new Hono();
  app.onError((error, context) => {
    const httpError = toHttpErrorLike(error);
    if (httpError !== null) {
      context.status(httpError.statusCode as ContentfulStatusCode);
      return context.json({
        error: httpError.message,
        requestId: null,
        code: httpError.code,
      });
    }

    context.status(500);
    return context.json({
      error: "Request failed. Try again.",
      requestId: null,
      code: "INTERNAL_ERROR",
    });
  });
  return app;
}
