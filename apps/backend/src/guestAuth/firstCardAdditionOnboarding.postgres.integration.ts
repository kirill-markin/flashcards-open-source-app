import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import pg from "pg";
import { createAgentApiKeyForUser } from "../agent/apiKeys";
import { resetAuthConfigForTests } from "../auth/config";
import { ensureCognitoUserProfile, ensureUserProfile } from "../auth/ensureUser";
import type { CardAdditionOnboardingPreferences } from "../cards/additionOnboarding";
import { createCards } from "../cards/mutations";
import type { CardSnapshotInput } from "../cards/types";
import { claimChatRun, prepareChatRun } from "../chat/runs";
import { runDatabaseOperationsWithPerCallCap } from "../database";
import { createApp } from "../server/app";
import { ensureAIChatSyncReplica } from "../sync/identity/aiChatIdentity";
import { createWorkspaceForUser } from "../workspaces";
import { browserGuestCookieName } from "./browser/cookie";
import { createBrowserGuestSession } from "./browser/session";
import { createGuestSession, prepareGuestUpgrade } from "./index";
import type { GuestSessionSnapshot } from "./types";

type GuideRow = Readonly<{
  completed: boolean;
  reset_at: Date | null;
  last_added_at: Date | null;
  guest_initialization_closed: boolean;
}>;

const origin = "https://app.example.test";
const initializePath = "/v1/guest-auth/first-card-addition-onboarding";
const undatedCompletion = { completed: true, resetAt: null };

function cardAddedAt(createdAt: string): CardSnapshotInput {
  return {
    cardId: randomUUID(),
    frontText: "Prompt",
    backText: "Answer",
    tags: [],
    metadata: { version: 1, source: null, creationKind: "user_added" },
    createdAt,
    deletedAt: null,
    dueAt: null,
    reps: 0,
    lapses: 0,
    fsrsCardState: "new",
    fsrsStepIndex: null,
    fsrsStability: null,
    fsrsDifficulty: null,
    fsrsLastReviewedAt: null,
    fsrsScheduledDays: null,
  };
}

test("offline card guide initialization through the backend HTTP routes", async (t) => {
  assert.ok(process.env.TEST_DATABASE_ADMIN_URL, "Run with npm run test:postgres-integration");
  const owner = new pg.Pool({ connectionString: process.env.TEST_DATABASE_ADMIN_URL });
  const originalEnvironment = {
    AUTH_MODE: process.env.AUTH_MODE,
    PUBLIC_APP_BASE_URL: process.env.PUBLIC_APP_BASE_URL,
    BACKEND_ALLOWED_ORIGINS: process.env.BACKEND_ALLOWED_ORIGINS,
    BACKEND_CSRF_SECRET_ARN: process.env.BACKEND_CSRF_SECRET_ARN,
  };
  t.after(async () => {
    for (const [name, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetAuthConfigForTests();
    await owner.end();
  });
  process.env.AUTH_MODE = "cognito";
  process.env.PUBLIC_APP_BASE_URL = origin;
  process.env.BACKEND_ALLOWED_ORIGINS = origin;
  resetAuthConfigForTests();
  const app = createApp("/v1");

  const request = (path: string, method: "POST" | "PATCH", body: object, headers: Readonly<Record<string, string>>) =>
    app.request(path, { method, headers: new Headers({ "Content-Type": "application/json", ...headers }), body: JSON.stringify(body) });
  const asGuest = (guest: GuestSessionSnapshot) => ({ Authorization: `Guest ${guest.guestToken}` });
  const initialize = (guest: GuestSessionSnapshot, body: object) =>
    request(initializePath, "POST", body, asGuest(guest));
  const readInitialization = async (response: Response): Promise<CardAdditionOnboardingPreferences> => {
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    return await response.json() as CardAdditionOnboardingPreferences;
  };
  const expectInitialized = async (response: Response, completed: boolean, resetAt: string | null): Promise<void> => {
    assert.deepEqual(await readInitialization(response), {
      firstCardAdditionOnboardingCompleted: completed,
      firstCardAdditionOnboardingResetAt: resetAt,
    });
  };
  const expectError = async (response: Response, status: number, code: string): Promise<void> => {
    assert.equal(response.status, status, await response.clone().text());
    assert.equal((await response.json() as { code: string }).code, code);
  };
  const readGuide = async (guest: GuestSessionSnapshot): Promise<GuideRow> => {
    const { rows } = await owner.query<GuideRow>(
      "SELECT completed, reset_at, last_added_at, guest_initialization_closed FROM org.card_addition_onboarding WHERE user_id = $1",
      [guest.userId],
    );
    assert.ok(rows[0]);
    return rows[0];
  };
  const patchPreferences = async (guest: GuestSessionSnapshot, body: object): Promise<Response> => {
    const response = await request("/v1/me/preferences", "PATCH", body, asGuest(guest));
    assert.equal(response.status, 200, await response.clone().text());
    return response;
  };
  const expectExactStoredReset = async (guest: GuestSessionSnapshot, resetAt: string | null): Promise<void> => {
    assert.match(resetAt ?? "", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    const { rows } = await owner.query<{ matches: boolean }>(
      "SELECT reset_at = $2::timestamptz AS matches FROM org.card_addition_onboarding WHERE user_id = $1",
      [guest.userId, resetAt],
    );
    assert.equal(rows[0]?.matches, true);
  };
  const readPreferencesResponse = async (response: Response): Promise<CardAdditionOnboardingPreferences> => {
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json() as { preferences: CardAdditionOnboardingPreferences }).preferences;
  };
  const readMe = async (guest: GuestSessionSnapshot): Promise<CardAdditionOnboardingPreferences> => {
    return readPreferencesResponse(await app.request("/v1/me", { headers: asGuest(guest) }));
  };

  const installationId = randomUUID();
  const push = async (guest: GuestSessionSnapshot, createdAts: ReadonlyArray<string>, uploadedAt: string): Promise<void> => {
    const response = await request(`/v1/workspaces/${guest.workspaceId}/sync/push`, "POST", {
      installationId, platform: "ios",
      operations: createdAts.map(cardAddedAt).map((payload) => ({
        entityType: "card", action: "upsert", operationId: randomUUID(), entityId: payload.cardId,
        clientUpdatedAt: uploadedAt, payload,
      })),
    }, asGuest(guest));
    assert.equal(response.status, 200, await response.clone().text());
    assert.partialDeepStrictEqual(await response.json(), { operations: createdAts.map(() => ({ status: "applied" })) });
  };

  await t.test("undated completion follows the guest and a retry observes a later Settings reset", async () => {
    const guest = await createGuestSession("ios", null);
    const otherGuest = await createGuestSession("android", null);
    await expectInitialized(await initialize(guest, { ...undatedCompletion, completed: false }), false, null);
    await patchPreferences(guest, { productAnalyticsEnabled: false });
    await expectInitialized(await initialize(guest, { ...undatedCompletion, userId: otherGuest.userId }), true, null);
    assert.deepEqual(await readGuide(guest), {
      completed: true, reset_at: null, last_added_at: null, guest_initialization_closed: true,
    });
    assert.equal((await readGuide(otherGuest)).completed, false);
    const reset = await readPreferencesResponse(await patchPreferences(guest, { firstCardAdditionOnboardingCompleted: false }));
    assert.equal(reset.firstCardAdditionOnboardingCompleted, false);
    await expectExactStoredReset(guest, reset.firstCardAdditionOnboardingResetAt);
    await patchPreferences(guest, { firstCardAdditionOnboardingCompleted: false }); // Simulate losing the response body.
    const recovered = await readMe(guest);
    assert.equal(recovered.firstCardAdditionOnboardingCompleted, false);
    await expectExactStoredReset(guest, recovered.firstCardAdditionOnboardingResetAt);
    const resetState = await readGuide(guest);
    await expectInitialized(await initialize(guest, undatedCompletion), false, recovered.firstCardAdditionOnboardingResetAt);
    assert.deepEqual(await readGuide(guest), resetState);

    await expectInitialized(await initialize(otherGuest, undatedCompletion), true, null);
    const subject = randomUUID();
    assert.equal((await prepareGuestUpgrade(otherGuest.guestToken, subject, null)).mode, "bound");
    assert.equal((await ensureCognitoUserProfile(subject, null)).preferences.firstCardAdditionOnboardingCompleted, true);
    assert.equal((await readGuide(otherGuest)).last_added_at, null);
    await expectError(await initialize(otherGuest, undatedCompletion), 401, "GUEST_AUTH_INVALID");
  });

  await t.test("rotating a credential after authentication prevents it from initializing the guide", async (rotationTest) => {
    const creationKey = randomBytes(32).toString("hex");
    const guest = await createGuestSession("ios", creationKey);
    const input = new Request(`https://api.example.test${initializePath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...asGuest(guest) },
      body: JSON.stringify(undatedCompletion),
    });
    const readBody = input.json.bind(input);
    let rotatedGuest: GuestSessionSnapshot | null = null;
    rotationTest.mock.method(input, "json", async () => {
      const body = await readBody();
      rotatedGuest = await createGuestSession("ios", creationKey);
      return body;
    });

    await expectError(await app.request(input), 401, "GUEST_AUTH_INVALID");
    assert.ok(rotatedGuest);
    const currentGuest: GuestSessionSnapshot = rotatedGuest;
    assert.equal(currentGuest.userId, guest.userId);
    assert.notEqual(currentGuest.guestToken, guest.guestToken);
    assert.equal((await readGuide(currentGuest)).guest_initialization_closed, false);
    await expectInitialized(await initialize(currentGuest, undatedCompletion), true, null);
  });

  for (const mode of ["push", "bootstrap"] as const) {
    await t.test(`${mode} compares precise creation times to the original cutoff`, async () => {
      const guest = await createGuestSession("ios", null);
      const cutoff = new Date(Date.now() - 10_000);
      const second = cutoff.toISOString().slice(0, -5);
      const fraction = mode === "push" ? "123431" : "999999";
      const resetAt = `${second}.${fraction}Z`;
      const justBeforeReset = `${second}.${Number(fraction) - 1}9Z`;
      const justAfterReset = `${second}.${fraction}1Z`;
      const uploadAt = new Date(Date.now() - 1_000).toISOString();
      await expectInitialized(await initialize(guest, { completed: false, resetAt }), false, resetAt);
      await expectExactStoredReset(guest, resetAt);
      assert.equal((await readMe(guest)).firstCardAdditionOnboardingResetAt, resetAt);

      const addCard = async (createdAt: string): Promise<string> => {
        if (mode === "push") {
          await push(guest, [createdAt], uploadAt);
          return guest.workspaceId;
        }
        const { workspaceId } = await createWorkspaceForUser(guest.userId, "Offline import");
        const payload = cardAddedAt(createdAt);
        const response = await request(`/v1/workspaces/${workspaceId}/sync/bootstrap`, "POST", {
          mode: "push", installationId, platform: "ios",
          entries: [{
            entityType: "card", action: "upsert", entityId: payload.cardId, pendingUserAddition: true,
            payload: { ...payload, clientUpdatedAt: uploadAt, updatedAt: uploadAt, lastOperationId: randomUUID() },
          }],
        }, asGuest(guest));
        assert.equal(response.status, 200, await response.clone().text());
        assert.partialDeepStrictEqual(await response.json(), { mode: "push", appliedEntriesCount: 1 });
        return workspaceId;
      };

      await addCard(justBeforeReset);
      assert.equal((await readGuide(guest)).completed, false);
      await addCard(resetAt);
      assert.equal((await readGuide(guest)).completed, false);
      const workspaceId = await addCard(justAfterReset);
      await expectInitialized(await initialize(guest, { completed: false, resetAt }), true, resetAt);
      const { rows } = await owner.query<{ next_microsecond: boolean; card_canonical: boolean }>(
        `SELECT state.last_added_at = state.reset_at + interval '1 microsecond' AS next_microsecond,
           (SELECT max(created_at) FROM content.cards WHERE workspace_id = $2 AND front_text = 'Prompt')
             = date_trunc('milliseconds', state.reset_at) AS card_canonical
         FROM org.card_addition_onboarding AS state WHERE user_id = $1`,
        [guest.userId, workspaceId],
      );
      assert.deepEqual(rows[0], { next_microsecond: true, card_canonical: true });
    });
  }

  await t.test("a future offline cutoff applies to client writes while fresh server additions complete the guide", async () => {
    const guest = await createGuestSession("ios", null);
    const replicaId = await ensureAIChatSyncReplica(guest.workspaceId, guest.userId, "ios", null);
    const addServerCard = (frontText: string) => createCards(guest.userId, guest.workspaceId, [{
      input: { frontText, backText: "Answer", tags: [] },
      metadata: {
        lastModifiedByReplicaId: replicaId, clientUpdatedAt: new Date().toISOString(), lastOperationId: randomUUID(),
      },
    }], null);

    await addServerCard("Historical addition");
    const historical = await readGuide(guest);
    assert.equal(historical.completed, true);
    assert.ok(historical.last_added_at);
    const future = Date.now() + 2 * 60_000;
    const resetAt = new Date(future).toISOString().replace("Z", "123Z");
    const input = { completed: false, resetAt };
    await expectInitialized(await initialize(guest, input), false, resetAt);
    assert.equal((await readGuide(guest)).last_added_at, null);
    await push(guest, [new Date(future - 1).toISOString()], new Date().toISOString());
    const afterOlderPush = await readGuide(guest);
    assert.equal(afterOlderPush.completed, false);
    assert.equal(afterOlderPush.last_added_at, null);

    await addServerCard("Fresh addition");
    await expectInitialized(await initialize(guest, input), true, resetAt);
    const boundary = await owner.query<{ server_fenced: boolean }>(
      "SELECT server_reset_at < reset_at AS server_fenced FROM org.card_addition_onboarding WHERE user_id = $1",
      [guest.userId],
    );
    assert.equal(boundary.rows[0]?.server_fenced, true);

    const settings = await readPreferencesResponse(await patchPreferences(guest, { firstCardAdditionOnboardingCompleted: false }));
    await expectInitialized(await initialize(guest, input), false, settings.firstCardAdditionOnboardingResetAt);
    const cleared = await owner.query<{ cleared: boolean }>(
      "SELECT server_reset_at IS NULL AS cleared FROM org.card_addition_onboarding WHERE user_id = $1", [guest.userId],
    );
    assert.equal(cleared.rows[0]?.cleared, true);
    await addServerCard("Addition after Settings reset");
    await expectInitialized(await initialize(guest, input), true, settings.firstCardAdditionOnboardingResetAt);
  });

  await t.test("guide row contention returns busy and Chat Stop records cancellation while the row is held", async () => {
    const guest = await createGuestSession("ios", null);
    const sessionId = randomUUID();
    const { runId } = await prepareChatRun(
      guest.userId, guest.workspaceId, sessionId, [{ type: "text", text: "Create a study card." }],
      randomUUID(), "UTC", null, false, "ios", "ios", "phone", async () => undefined,
    );
    assert.ok(await claimChatRun(guest.userId, guest.workspaceId, runId));
    const blocker = await owner.connect();
    try {
      await blocker.query("BEGIN");
      assert.equal((await blocker.query(
        "SELECT 1 FROM org.card_addition_onboarding WHERE user_id = $1 FOR NO KEY UPDATE", [guest.userId],
      )).rowCount, 1);

      const busy = await runDatabaseOperationsWithPerCallCap(1_500, async () => initialize(guest, undatedCompletion));
      await expectError(busy, 409, "GUEST_CARD_ADDITION_ONBOARDING_BUSY");
      assert.equal((await readGuide(guest)).guest_initialization_closed, false);
      const stopped = await runDatabaseOperationsWithPerCallCap(1_500, async () => request("/v1/chat/stop", "POST", {
        workspaceId: guest.workspaceId, sessionId, runId,
      }, asGuest(guest)));
      assert.equal(stopped.status, 200, await stopped.clone().text());
      assert.partialDeepStrictEqual(await stopped.json(), { stopped: true, stillRunning: true, runId });
      const { rows } = await owner.query<{ cancelled: boolean }>(
        "SELECT cancel_requested_at IS NOT NULL AS cancelled FROM ai.chat_runs WHERE run_id = $1", [runId],
      );
      assert.equal(rows[0]?.cancelled, true);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    await expectInitialized(await initialize(guest, undatedCompletion), true, null);
  });

  await t.test("a first adoption preserves newer cloud additions and existing Settings decisions", async () => {
    const guest = await createGuestSession("ios", null);
    const resetAt = new Date(Date.now() - 10_000).toISOString();
    const createdAt = new Date(Date.now() - 1_000).toISOString();
    await push(guest, [createdAt], createdAt);
    await expectInitialized(await initialize(guest, { completed: false, resetAt }), true, resetAt.replace("Z", "000Z"));
    assert.equal((await readGuide(guest)).reset_at?.toISOString(), resetAt);
    assert.equal((await readGuide(guest)).last_added_at?.toISOString(), createdAt);

    const olderAdditionGuest = await createGuestSession("ios", null);
    await push(olderAdditionGuest, [resetAt], createdAt);
    await expectInitialized(await initialize(olderAdditionGuest, { completed: false, resetAt }), false, resetAt.replace("Z", "000Z"));
    assert.equal((await readGuide(olderAdditionGuest)).last_added_at, null);

    for (const completed of [true, false]) {
      const settingsGuest = await createGuestSession("android", null);
      const { firstCardAdditionOnboardingResetAt } = await readPreferencesResponse(await patchPreferences(
        settingsGuest, { firstCardAdditionOnboardingCompleted: completed },
      ));
      const state = await readGuide(settingsGuest);
      await expectInitialized(await initialize(settingsGuest, { completed: !completed, resetAt }),
        completed, firstCardAdditionOnboardingResetAt);
      assert.deepEqual(await readGuide(settingsGuest), state);
    }

    const concurrentGuest = await createGuestSession("ios", null);
    const inputs = [undatedCompletion, { completed: false, resetAt }];
    const replies = await Promise.all(inputs.map((input) => initialize(concurrentGuest, input)));
    const winner = await readGuide(concurrentGuest);
    assert.equal(winner.guest_initialization_closed, true);
    assert.equal(winner.reset_at?.toISOString() ?? null, winner.completed ? null : resetAt);
    for (let index = 0; index < replies.length; index += 1) {
      let reply = replies[index];
      if (reply.status === 409) {
        await expectError(reply, 409, "GUEST_CARD_ADDITION_ONBOARDING_BUSY");
        reply = await initialize(concurrentGuest, inputs[index]);
      }
      await expectInitialized(reply, winner.completed, winner.completed ? null : resetAt.replace("Z", "000Z"));
    }
  });

  await t.test("input and guest authentication are checked before adoption", async (authTest) => {
    const guest = await createGuestSession("android", null);
    for (const body of [
      { completed: "true", resetAt: null },
      { completed: true },
      { completed: false, resetAt: "2026-02-29T10:00:00Z" },
      { completed: false, resetAt: "2026-01-01T10:00:00" },
      { completed: false, resetAt: "0000-01-01T10:00:00Z" },
      { completed: false, resetAt: "0001-01-01T00:00:00+01:00" },
      { completed: false, resetAt: "2026-01-01T10:00:00+16:00" },
      { completed: false, resetAt: "2026-01-01T10:00:00.1234567Z" },
    ]) {
      await expectError(await initialize(guest, body), 400, "GUEST_CARD_ADDITION_ONBOARDING_INVALID");
    }
    await expectError(await initialize(guest, {
      completed: false, resetAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    }), 400, "GUEST_CARD_ADDITION_ONBOARDING_CLOCK_SKEW");
    assert.equal((await readGuide(guest)).guest_initialization_closed, false);
    await expectError(await request("/v1/me/preferences", "PATCH", {
      firstCardAdditionOnboardingResetAt: "2026-01-01T10:00:00Z",
    }, asGuest(guest)), 400, "ACCOUNT_PREFERENCES_FIELD_UNKNOWN");
    await expectError(await request(initializePath, "POST", undatedCompletion, {}), 401, "AUTH_UNAUTHORIZED");
    await expectError(await request(initializePath, "POST", undatedCompletion, { Authorization: "Guest invalid" }),
      401, "GUEST_AUTH_INVALID");

    const subject = randomUUID();
    const registered = await ensureCognitoUserProfile(subject, `${subject}@example.com`);
    const { apiKey } = await createAgentApiKeyForUser(registered.userId, "Guest onboarding integration");
    const registeredResponse = await request(initializePath, "POST", undatedCompletion, {
      Authorization: `ApiKey ${apiKey}`,
    });
    assert.equal(registeredResponse.status, 403, await registeredResponse.clone().text());
    assert.partialDeepStrictEqual(await registeredResponse.json(), {
      error: { code: "GUEST_CARD_ADDITION_ONBOARDING_GUEST_AUTH_REQUIRED" },
    });
    assert.equal((await ensureUserProfile(registered.userId, null)).preferences.firstCardAdditionOnboardingCompleted, false);

    const analyticsGuest = await createGuestSession("web", null);
    await expectError(await initialize(analyticsGuest, undatedCompletion), 403, "GUEST_WEB_PLATFORM_UNSUPPORTED");
    const browserGuest = await createBrowserGuestSession(randomBytes(32).toString("hex"), null);
    const cookieHeaders = { Cookie: `${browserGuestCookieName}=${browserGuest.guestToken}`, Origin: origin };
    assert.equal((await request(initializePath, "POST", undatedCompletion, cookieHeaders)).status, 403);
    process.env.BACKEND_CSRF_SECRET_ARN = "guest-onboarding-integration-csrf";
    authTest.mock.method(SecretsManagerClient.prototype, "send", async (command: GetSecretValueCommand) => {
      assert.equal(command.input.SecretId, "guest-onboarding-integration-csrf");
      return { SecretString: "guest-onboarding-integration-csrf-key" };
    });
    const probe = await app.request("/v1/guest-auth/browser/session", { headers: cookieHeaders });
    assert.equal(probe.status, 200, await probe.clone().text());
    const { guestSession } = await probe.json() as { guestSession: { csrfToken: string | null } };
    assert.ok(guestSession.csrfToken);
    const csrfHeaders = { ...cookieHeaders, "X-CSRF-Token": guestSession.csrfToken };
    assert.equal((await request(initializePath, "POST", undatedCompletion, {
      ...csrfHeaders, Origin: "https://disallowed.example.test",
    })).status, 403);
    assert.equal((await readGuide(browserGuest)).guest_initialization_closed, false);
    await expectInitialized(await request(initializePath, "POST", undatedCompletion, csrfHeaders), true, null);
  });
});
