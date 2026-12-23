import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { createChatSessionRequestedSessionIdConflictError } from "../../errors";
import { HttpError } from "../../../shared/errors";
import { createChatTranscriptionsRoutes } from "../../../routes/chatTranscriptions";
import type { RequestContext } from "../../../server/requestContext";
import type { EntitlementTier } from "../../../billing/tiers";

const SESSION_ONE = "11111111-1111-4111-8111-111111111111";
const EXPLICIT_WORKSPACE_ID = "33333333-3333-4333-8333-333333333333";
const LEGACY_POSTGRES_WORKSPACE_ID = "35274129-ef97-d366-954c-955b4bb0fbf0";
const LEGACY_WORKSPACE_ID = "workspace-legacy";

// The route meters every call, so these route tests stub the tier read as well as the append rather
// than reach the database.
const aiUsageMeteringTestOptions = {
  resolveAiUsageTierForFactsFn: async (): Promise<EntitlementTier> => "free",
  appendAiUsageEventFn: async (): Promise<void> => undefined,
} as const;

function createRequestContext(): RequestContext {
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

function createRequestContextWithSelectedWorkspace(selectedWorkspaceId: string | null): RequestContext {
  return {
    ...createRequestContext(),
    selectedWorkspaceId,
  };
}

function toHttpErrorLike(error: unknown): { statusCode: number; message: string; code: string | null } | null {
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

test("POST /chat/transcriptions prefers an explicit workspaceId multipart field over the legacy selected-workspace fallback", async () => {
  const requestedWorkspaceIds: string[] = [];
  const app = createChatTranscriptionsRoutes({
    allowedOrigins: [],
    ...aiUsageMeteringTestOptions,
    loadRequestContextFromRequestFn: async () => ({
      requestAuthInputs: {} as never,
      requestContext: createRequestContextWithSelectedWorkspace(LEGACY_WORKSPACE_ID),
    }),
    getRecoveredChatSessionSnapshotFn: async (_userId, workspaceId, sessionId) => {
      requestedWorkspaceIds.push(workspaceId);
      return {
        sessionId: sessionId ?? SESSION_ONE,
        runState: "idle",
        activeRunId: null,
        updatedAt: 1,
        activeRunHeartbeatAt: null,
        composerSuggestions: [],
        mainContentInvalidationVersion: 0,
        messages: [],
        customInstructions: null,
      };
    },
    transcribeAudioFn: async () => ({ text: "hello", usageCounters: null }),
  });

  const formData = new FormData();
  formData.set("file", new File(["audio"], "note.m4a", { type: "audio/m4a" }));
  formData.set("source", "web");
  formData.set("sessionId", SESSION_ONE);
  formData.set("workspaceId", EXPLICIT_WORKSPACE_ID);

  const response = await app.request("http://localhost/chat/transcriptions", {
    method: "POST",
    body: formData,
  });

  assert.equal(response.status, 200);
  assert.deepEqual(requestedWorkspaceIds, [EXPLICIT_WORKSPACE_ID]);
  assert.deepEqual(await response.json(), {
    text: "hello",
    sessionId: SESSION_ONE,
  });
});

test("POST /chat/transcriptions accepts and trims a legacy PostgreSQL workspaceId multipart field", async () => {
  const requestedWorkspaceIds: string[] = [];
  const app = createChatTranscriptionsRoutes({
    allowedOrigins: [],
    ...aiUsageMeteringTestOptions,
    loadRequestContextFromRequestFn: async () => ({
      requestAuthInputs: {} as never,
      requestContext: createRequestContext(),
    }),
    getRecoveredChatSessionSnapshotFn: async (_userId, workspaceId, sessionId) => {
      requestedWorkspaceIds.push(workspaceId);
      return {
        sessionId: sessionId ?? SESSION_ONE,
        runState: "idle",
        activeRunId: null,
        updatedAt: 1,
        activeRunHeartbeatAt: null,
        composerSuggestions: [],
        mainContentInvalidationVersion: 0,
        messages: [],
        customInstructions: null,
      };
    },
    transcribeAudioFn: async () => ({ text: "hello", usageCounters: null }),
  });

  const formData = new FormData();
  formData.set("file", new File(["audio"], "note.m4a", { type: "audio/m4a" }));
  formData.set("source", "web");
  formData.set("sessionId", SESSION_ONE);
  formData.set("workspaceId", ` \n${LEGACY_POSTGRES_WORKSPACE_ID}\t`);

  const response = await app.request("http://localhost/chat/transcriptions", {
    method: "POST",
    body: formData,
  });

  assert.equal(response.status, 200);
  assert.deepEqual(requestedWorkspaceIds, [LEGACY_POSTGRES_WORKSPACE_ID]);
  assert.deepEqual(await response.json(), {
    text: "hello",
    sessionId: SESSION_ONE,
  });
});

test("POST /chat/transcriptions preserves malformed workspaceId validation", async () => {
  let sessionRecoveryRequested = false;
  const routes = createChatTranscriptionsRoutes({
    allowedOrigins: [],
    ...aiUsageMeteringTestOptions,
    loadRequestContextFromRequestFn: async () => ({
      requestAuthInputs: {} as never,
      requestContext: createRequestContext(),
    }),
    getRecoveredChatSessionSnapshotFn: async () => {
      sessionRecoveryRequested = true;
      throw new Error("Malformed workspaceId must stop before session recovery");
    },
    transcribeAudioFn: async () => ({ text: "hello", usageCounters: null }),
  });
  const app = new Hono();
  app.onError((error, context) => {
    const httpError = toHttpErrorLike(error);
    if (httpError === null) {
      throw error;
    }

    context.status(httpError.statusCode as ContentfulStatusCode);
    return context.json({
      error: httpError.message,
      requestId: null,
      code: httpError.code,
    });
  });
  app.route("/", routes);

  const formData = new FormData();
  formData.set("file", new File(["audio"], "note.m4a", { type: "audio/m4a" }));
  formData.set("source", "web");
  formData.set("sessionId", SESSION_ONE);
  formData.set("workspaceId", "not-a-uuid");

  const response = await app.request("http://localhost/chat/transcriptions", {
    method: "POST",
    body: formData,
  });

  assert.equal(sessionRecoveryRequested, false);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: "workspaceId must be a UUID",
    requestId: null,
    code: null,
  });
});

test("POST /chat/transcriptions resolves the explicit sessionId exactly once", async () => {
  const requestedSessionIds: Array<string | undefined> = [];
  const app = createChatTranscriptionsRoutes({
    allowedOrigins: [],
    ...aiUsageMeteringTestOptions,
    loadRequestContextFromRequestFn: async () => ({
      requestAuthInputs: {} as never,
      requestContext: createRequestContext(),
    }),
    getRecoveredChatSessionSnapshotFn: async (_userId, _workspaceId, sessionId) => {
      requestedSessionIds.push(sessionId);
      return {
        sessionId: sessionId ?? SESSION_ONE,
        runState: "idle",
        activeRunId: null,
        updatedAt: 1,
        activeRunHeartbeatAt: null,
        composerSuggestions: [],
        mainContentInvalidationVersion: 0,
        messages: [],
        customInstructions: null,
      };
    },
    transcribeAudioFn: async () => ({ text: "hello", usageCounters: null }),
  });

  const formData = new FormData();
  formData.set("file", new File(["audio"], "note.m4a", { type: "audio/m4a" }));
  formData.set("source", "web");
  formData.set("sessionId", SESSION_ONE);

  const response = await app.request("http://localhost/chat/transcriptions", {
    method: "POST",
    body: formData,
  });

  assert.equal(response.status, 200);
  assert.deepEqual(requestedSessionIds, [SESSION_ONE]);
  assert.deepEqual(await response.json(), {
    text: "hello",
    sessionId: SESSION_ONE,
  });
});

test("POST /chat/transcriptions returns a stable conflict when the requested session id is owned by another scope", async () => {
  const routes = createChatTranscriptionsRoutes({
    allowedOrigins: [],
    ...aiUsageMeteringTestOptions,
    loadRequestContextFromRequestFn: async () => ({
      requestAuthInputs: {} as never,
      requestContext: createRequestContext(),
    }),
    getRecoveredChatSessionSnapshotFn: async () => {
      throw createChatSessionRequestedSessionIdConflictError(SESSION_ONE);
    },
    transcribeAudioFn: async () => ({ text: "hello", usageCounters: null }),
  });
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
  app.route("/", routes);

  const formData = new FormData();
  formData.set("file", new File(["audio"], "note.m4a", { type: "audio/m4a" }));
  formData.set("source", "web");
  formData.set("sessionId", SESSION_ONE);

  const response = await app.request("http://localhost/chat/transcriptions", {
    method: "POST",
    body: formData,
  });

  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {
    error: "Requested chat session id is already in use.",
    requestId: null,
    code: "CHAT_SESSION_ID_CONFLICT",
  });
});

test("POST /chat/transcriptions stops before session recovery when the selected workspace is no longer accessible", async () => {
  let sessionRecoveryRequested = false;
  let transcriptionStarted = false;
  const routes = createChatTranscriptionsRoutes({
    allowedOrigins: [],
    ...aiUsageMeteringTestOptions,
    loadRequestContextFromRequestFn: async () => ({
      requestAuthInputs: {} as never,
      requestContext: createRequestContext(),
    }),
    resolveAccessibleAiDictationWorkspaceIdFn: async () => {
      throw new HttpError(404, "Workspace not found", "WORKSPACE_NOT_FOUND");
    },
    getRecoveredChatSessionSnapshotFn: async () => {
      sessionRecoveryRequested = true;
      return {
        sessionId: SESSION_ONE,
        runState: "idle",
        activeRunId: null,
        updatedAt: 1,
        activeRunHeartbeatAt: null,
        composerSuggestions: [],
        mainContentInvalidationVersion: 0,
        messages: [],
        customInstructions: null,
      };
    },
    transcribeAudioFn: async () => {
      transcriptionStarted = true;
      return { text: "hello", usageCounters: null };
    },
  });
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
  app.route("/", routes);

  const formData = new FormData();
  formData.set("file", new File(["audio"], "note.m4a", { type: "audio/m4a" }));
  formData.set("source", "web");
  formData.set("sessionId", SESSION_ONE);

  const response = await app.request("http://localhost/chat/transcriptions", {
    method: "POST",
    body: formData,
  });

  assert.equal(sessionRecoveryRequested, false);
  assert.equal(transcriptionStarted, false);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), {
    error: "Workspace not found",
    requestId: null,
    code: "WORKSPACE_NOT_FOUND",
  });
});
