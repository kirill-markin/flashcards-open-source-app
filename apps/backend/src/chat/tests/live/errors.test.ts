import assert from "node:assert/strict";
import test from "node:test";
import { HttpError } from "../../../shared/errors";
import {
  CHAT_LIVE_RUN_ID_REQUIRED_CODE,
  createChatLiveErrorResponse,
} from "../../live/errors";
import { handleLiveRequest, readOptionalChatRequestIdHeader } from "../../live/request";

const EXPLICIT_WORKSPACE_ID = "33333333-3333-4333-8333-333333333333";

test("readOptionalChatRequestIdHeader accepts UUID-like request ids", () => {
  assert.equal(
    readOptionalChatRequestIdHeader({
      "X-Chat-Request-Id": "11111111-2222-4333-8444-555555555555",
    }),
    "11111111-2222-4333-8444-555555555555",
  );
  assert.equal(
    readOptionalChatRequestIdHeader({
      "X-Chat-Request-Id": "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE",
    }),
    "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE",
  );
  assert.equal(
    readOptionalChatRequestIdHeader({
      "X-Chat-Request-Id": "  11111111-2222-4333-8444-555555555555  ",
    }),
    "11111111-2222-4333-8444-555555555555",
  );
  assert.equal(readOptionalChatRequestIdHeader({}), undefined);
});

test("readOptionalChatRequestIdHeader rejects arbitrary request ids", () => {
  assert.equal(
    readOptionalChatRequestIdHeader({
      "X-Chat-Request-Id": "client-request-1",
    }),
    undefined,
  );
  assert.equal(
    readOptionalChatRequestIdHeader({
      "X-Chat-Request-Id": "  legacy-client-request  ",
    }),
    undefined,
  );
  assert.equal(
    readOptionalChatRequestIdHeader({
      "X-Chat-Request-Id": "11111111-2222-not-valid",
    }),
    undefined,
  );
});

test("handleLiveRequest rejects a live attach request without runId using a stable error code", async () => {
  await assert.rejects(
    async () => handleLiveRequest(
      new URL("https://chat-live.example.com/?sessionId=session-1&afterCursor=5"),
      "Live token",
      {},
    ),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.statusCode, 400);
      assert.equal(error.code, CHAT_LIVE_RUN_ID_REQUIRED_CODE);
      assert.equal(error.message, "AI live stream request is missing runId.");
      return true;
    },
  );
});

test("handleLiveRequest rejects a signed live token when the run is no longer accessible", async () => {
  await assert.rejects(
    async () => handleLiveRequest(
      new URL("https://chat-live.example.com/?sessionId=session-1&runId=run-1"),
      "Live token",
      {},
      {
        authenticateRequestFn: async () => {
          throw new Error("authenticateRequestFn should not run for Live auth");
        },
        ensureCognitoUserProfileFn: async () => {
          throw new Error("ensureCognitoUserProfileFn should not run for Live auth");
        },
        ensureUserProfileFn: async () => {
          throw new Error("ensureUserProfileFn should not run for Live auth");
        },
        verifyChatLiveAuthorizationHeaderFn: async () => ({
          originalUserId: "user-1",
          userId: "user-1",
          workspaceId: "workspace-1",
          sessionId: "session-1",
          runId: "run-1",
        }),
        resolveAccessibleChatWorkspaceIdFn: async () => "workspace-1",
        assertChatLiveRunAccessFn: async () => {
          throw new HttpError(404, "Chat live stream not found.", "CHAT_LIVE_NOT_FOUND");
        },
      },
    ),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.statusCode, 404);
      assert.equal(error.code, "CHAT_LIVE_NOT_FOUND");
      assert.equal(error.message, "Chat live stream not found.");
      return true;
    },
  );
});

test("handleLiveRequest uses the authoritative Cognito profile for downstream access", async () => {
  let assertedWorkspaceId: string | null = null;
  let assertedUserId: string | null = null;

  const result = await handleLiveRequest(
    new URL(`https://chat-live.example.com/?sessionId=session-1&runId=run-1&workspaceId=${EXPLICIT_WORKSPACE_ID}`),
    "Bearer test-token",
    {
      "X-Chat-Resume-Attempt-Id": "resume-1",
      "X-Chat-Request-Id": "11111111-2222-4333-8444-555555555555",
      "X-Chat-Live-Client-Id": "77777777-8888-4999-8aaa-bbbbbbbbbbbb",
      "X-Client-Platform": "web",
      "X-Client-Version": "web-test",
    },
    {
      authenticateRequestFn: async () => ({
        userId: "stale-user",
        email: "user@example.com",
        cognitoUsername: null,
        subjectUserId: "cognito-subject",
        transport: "bearer",
        connectionId: null,
        selectedWorkspaceId: null,
        guestSessionId: null,
        guestPlatform: null,
        guestAnalyticsConsent: null,
        guestProductAnalyticsEnabled: null,
      }),
      ensureCognitoUserProfileFn: async (subjectUserId, email) => {
        assert.equal(subjectUserId, "cognito-subject");
        assert.equal(email, "user@example.com");
        return {
          userId: "authoritative-user",
          selectedWorkspaceId: "workspace-legacy",
          email: "user@example.com",
          locale: "en",
          createdAt: "2026-03-30T00:00:00.000Z",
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
        };
      },
      ensureUserProfileFn: async () => {
        throw new Error("ensureUserProfileFn should not run for Bearer auth");
      },
      verifyChatLiveAuthorizationHeaderFn: async () => {
        throw new Error("verifyChatLiveAuthorizationHeaderFn should not run for Bearer auth");
      },
      resolveAccessibleChatWorkspaceIdFn: async (requestContext, explicitWorkspaceId) => {
        assert.equal(requestContext.userId, "authoritative-user");
        assert.equal(requestContext.selectedWorkspaceId, "workspace-legacy");
        assert.equal(explicitWorkspaceId, EXPLICIT_WORKSPACE_ID);
        if (explicitWorkspaceId === undefined) {
          throw new Error("explicitWorkspaceId should be defined");
        }

        return explicitWorkspaceId;
      },
      assertChatLiveRunAccessFn: async (userId, workspaceId) => {
        assertedUserId = userId;
        assertedWorkspaceId = workspaceId;
      },
    },
  );

  assert.equal(assertedWorkspaceId, EXPLICIT_WORKSPACE_ID);
  assert.equal(assertedUserId, "authoritative-user");
  assert.deepEqual(result, {
    sessionId: "session-1",
    runId: "run-1",
    afterCursor: undefined,
    userId: "authoritative-user",
    workspaceId: EXPLICIT_WORKSPACE_ID,
    clientRequestId: "11111111-2222-4333-8444-555555555555",
    resumeAttemptId: "resume-1",
    liveAttachClientId: "77777777-8888-4999-8aaa-bbbbbbbbbbbb",
    clientPlatform: "web",
    clientVersion: "web-test",
    traceContext: null,
  });
});

test("createChatLiveErrorResponse returns a request id and stable code for HttpError failures", () => {
  const response = createChatLiveErrorResponse(
    new HttpError(400, "AI live stream request is missing runId.", CHAT_LIVE_RUN_ID_REQUIRED_CODE),
    "request-1",
  );

  assert.deepEqual(response, {
    statusCode: 400,
    body: {
      error: "AI live stream request is missing runId.",
      requestId: "request-1",
      code: CHAT_LIVE_RUN_ID_REQUIRED_CODE,
    },
  });
});
