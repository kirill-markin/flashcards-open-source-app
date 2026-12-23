import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { resetAuthConfigForTests } from "../../../auth/config";
import {
  ensureCognitoUserProfile,
  ensureUserProfile,
  type AccountPreferences,
  type ReviewTimingPreferences,
} from "../../../auth/ensureUser";
import { transactionWithUserScope, transactionWithWorkspaceScope } from "../../../database";
import { createGuestSession } from "../../../guestAuth";
import { HttpError } from "../../../shared/errors";
import { createSystemRoutes } from "../index";
import { parseAccountPreferencesInput } from "../support";
import { updateAccountPreferences } from "./accountPreferences";

const defaultReviewTiming: ReviewTimingPreferences = {
  reviewLaterEnabled: true,
  reviewLaterDelaySeconds: 7200,
  practiceAgainSeconds: 60,
  practiceHardSeconds: 600,
  practiceGoodSeconds: 900,
  practiceEasySeconds: 1200,
  practiceLaterSeconds: 1500,
};

test("accent migration preserves custom colors and accent and appearance persist through account reads and older PATCH bodies", async () => {
  const ownerPool = new pg.Pool({ connectionString: requireOwnerDatabaseUrl() });
  const userId = randomUUID();
  let workspaceId: string | null = null;
  try {
    const migrated = await ownerPool.query<Readonly<{ user_id: string; accent_color: string; accent_text_color: string }>>(
      "SELECT user_id, accent_color, accent_text_color FROM org.user_settings WHERE user_id = ANY($1::text[]) ORDER BY user_id",
      [["accent-migration-default", "accent-migration-old-selection", "accent-migration-custom", "accent-migration-new-selection"]],
    );
    assert.deepEqual(migrated.rows, [
      { user_id: "accent-migration-custom", accent_color: "#4D8DFF", accent_text_color: "automatic" },
      { user_id: "accent-migration-default", accent_color: "#FF6719", accent_text_color: "automatic" },
      { user_id: "accent-migration-new-selection", accent_color: "#FF6719", accent_text_color: "automatic" },
      { user_id: "accent-migration-old-selection", accent_color: "#FF6719", accent_text_color: "automatic" },
    ]);
    const backfilled = await ownerPool.query(
      "SELECT completed FROM org.card_addition_onboarding WHERE user_id = 'accent-migration-default'",
    );
    assert.equal(backfilled.rows[0]?.completed, true);
    const profile = await ensureUserProfile(userId, null);
    assert.equal(profile.preferences.firstCardAdditionOnboardingCompleted, false);
    workspaceId = profile.selectedWorkspaceId;
    assert.equal(profile.preferences.accentColor, "#FF6719");
    assert.equal(profile.preferences.accentTextColor, "automatic");
    assert.equal(profile.preferences.theme, "dark");
    assert.equal(profile.preferences.followSystemAppearance, false);
    const selected = await updateAccountPreferences(
      userId,
      parseAccountPreferencesInput({ accentColor: "#0aB19f", accentTextColor: "white", theme: "light" }),
    );
    assert.equal(selected.accentColor, "#0AB19F");
    assert.equal(selected.accentTextColor, "white");
    assert.equal(selected.theme, "light");
    assert.equal(selected.reviewReactionAnimationsEnabled, true);

    for (const body of [
      { reviewReactionAnimationsEnabled: false },
      { aiChatSuggestionsEnabled: false },
      { analyticsConsent: "declined" },
      { productAnalyticsEnabled: false },
    ]) {
      const updated = await updateAccountPreferences(userId, parseAccountPreferencesInput(body));
      assert.equal(updated.accentColor, "#0AB19F");
      assert.equal(updated.accentTextColor, "white");
      assert.equal(updated.theme, "light");
    }
    const reloaded = await ensureUserProfile(userId, null);
    assert.deepEqual(reloaded.preferences, {
      ...defaultReviewTiming,
      accentColor: "#0AB19F",
      accentTextColor: "white",
      theme: "light",
      followSystemAppearance: false,
      reviewReactionAnimationsEnabled: false,
      aiChatSuggestionsEnabled: false,
      aiChatSuggestionsRevision: reloaded.preferences.aiChatSuggestionsRevision,
      firstReviewOnboardingCompleted: false,
      firstCardAdditionOnboardingCompleted: false,
      firstCardAdditionOnboardingResetAt: null,
      analyticsConsent: "declined",
      productAnalyticsEnabled: false,
    });
    const following = await updateAccountPreferences(
      userId,
      parseAccountPreferencesInput({ followSystemAppearance: true }),
    );
    assert.equal(following.followSystemAppearance, true);
    assert.equal(following.theme, "light");
    const keptFollowing = await updateAccountPreferences(
      userId,
      parseAccountPreferencesInput({ reviewReactionAnimationsEnabled: false }),
    );
    assert.equal(keptFollowing.followSystemAppearance, true);
    assert.equal((await ensureUserProfile(userId, null)).preferences.followSystemAppearance, true);
    // A released client choosing Light sends only `theme`, which stops following the system.
    const manualTheme = await updateAccountPreferences(userId, parseAccountPreferencesInput({ theme: "light" }));
    assert.equal(manualTheme.theme, "light");
    assert.equal(manualTheme.followSystemAppearance, false);
    const bothFields = await updateAccountPreferences(
      userId,
      parseAccountPreferencesInput({ theme: "dark", followSystemAppearance: true }),
    );
    assert.equal(bothFields.theme, "dark");
    assert.equal(bothFields.followSystemAppearance, true);
    const oldOrangeSelection = await updateAccountPreferences(
      userId,
      parseAccountPreferencesInput({ accentColor: "#c44b2d" }),
    );
    assert.equal(oldOrangeSelection.accentColor, "#C44B2D");
    assert.equal(oldOrangeSelection.accentTextColor, "white");
    const automatic = await updateAccountPreferences(userId, parseAccountPreferencesInput({ accentTextColor: "automatic" }));
    assert.deepEqual(automatic, { ...oldOrangeSelection, accentTextColor: "automatic" });
    const preservedOldOrange = await updateAccountPreferences(
      userId,
      parseAccountPreferencesInput({ reviewReactionAnimationsEnabled: true }),
    );
    assert.equal(preservedOldOrange.accentColor, "#C44B2D");
    assert.equal((await ensureUserProfile(userId, null)).preferences.accentColor, "#C44B2D");
    for (const invalid of [null, "#abc", "#12345678", "123456", "#GG0000", "#123456\n"]) {
      await assert.rejects(
        ownerPool.query("UPDATE org.user_settings SET accent_color = $2 WHERE user_id = $1", [userId, invalid]),
        (error: unknown) => error instanceof pg.DatabaseError && (error.code === "23514" || error.code === "23502"),
      );
    }
    for (const invalid of [null, "auto", "Black", ""]) {
      await assert.rejects(
        ownerPool.query("UPDATE org.user_settings SET accent_text_color = $2 WHERE user_id = $1", [userId, invalid]),
        (error: unknown) => error instanceof pg.DatabaseError && (error.code === "23514" || error.code === "23502"),
      );
    }
    for (const invalid of [null, "system", "Dark", ""]) {
      await assert.rejects(
        ownerPool.query("UPDATE org.user_settings SET theme = $2 WHERE user_id = $1", [userId, invalid]),
        (error: unknown) => error instanceof pg.DatabaseError && (error.code === "23514" || error.code === "23502"),
      );
    }
    await assert.rejects(
      ownerPool.query("UPDATE org.user_settings SET follow_system_appearance = NULL WHERE user_id = $1", [userId]),
      (error: unknown) => error instanceof pg.DatabaseError && error.code === "23502",
    );
  } finally {
    try {
      await ownerPool.query("DELETE FROM org.workspaces WHERE workspace_id = $1", [workspaceId]);
      await ownerPool.query("DELETE FROM org.user_settings WHERE user_id = $1", [userId]);
    } finally {
      await ownerPool.end();
    }
  }
});

test("signed-in accounts keep independent delays and one shared Practice Later interval across partial writes", async () => {
  const ownerPool = new pg.Pool({ connectionString: requireOwnerDatabaseUrl() });
  const subject = randomUUID();
  const profile = await ensureCognitoUserProfile(subject, null);
  const patch = (body: Record<string, unknown>): Promise<AccountPreferences> =>
    updateAccountPreferences(profile.userId, parseAccountPreferencesInput(body));
  try {
    assert.deepEqual(profile.preferences, { ...profile.preferences, ...defaultReviewTiming });
    const delays = {
      reviewLaterDelaySeconds: 3721,
      practiceAgainSeconds: 2_147_483_647,
      practiceHardSeconds: 37,
      practiceGoodSeconds: 1,
      practiceEasySeconds: 59,
      practiceLaterSeconds: 420,
    };
    const saved = await patch(delays);
    assert.deepEqual(saved, { ...profile.preferences, ...delays });
    const hidden = await patch({ reviewLaterEnabled: false });
    assert.deepEqual(hidden, { ...saved, reviewLaterEnabled: false });
    const fromPractice = await patch({ practiceLaterSeconds: 87 });
    assert.deepEqual(fromPractice, { ...hidden, practiceLaterSeconds: 87 });
    const visible = await patch({ reviewLaterEnabled: true });
    assert.deepEqual(visible, { ...fromPractice, reviewLaterEnabled: true });
    const fromLater = await patch({ practiceLaterSeconds: 421 });
    assert.deepEqual(fromLater, { ...visible, practiceLaterSeconds: 421 });

    const legacy = await patch({ reviewReactionAnimationsEnabled: false, analyticsConsent: "declined" });
    assert.deepEqual(legacy, { ...fromLater, reviewReactionAnimationsEnabled: false, analyticsConsent: "declined" });
    const onboarding = await patch({ firstCardAdditionOnboardingCompleted: true });
    assert.deepEqual(onboarding, { ...legacy, firstCardAdditionOnboardingCompleted: true });
    assert.deepEqual((await ensureCognitoUserProfile(subject, null)).preferences, onboarding);
  } finally {
    try {
      await ownerPool.query("DELETE FROM org.workspaces WHERE workspace_id = $1", [profile.selectedWorkspaceId]);
      await ownerPool.query("DELETE FROM org.user_settings WHERE user_id = $1", [profile.userId]);
    } finally {
      await ownerPool.end();
    }
  }
});

test("only uninterrupted single-owner installations can import a pre-migration Off under runtime RLS", async () => {
  const userId = "suggestions-a";
  const other = "suggestions-b";
  const installation = (id: number) => `28900000-0000-4000-8000-00000000000${id}`;
  const claim = (owner: string) => transactionWithUserScope({ userId: owner }, async (executor) => {
    const result = await executor.query("SELECT claim_status FROM sync.claim_installation($1, 'web', $2, NULL, NULL, NULL)",
      [installation(3), owner]);
    assert.equal(result.rows[0].claim_status, "reassigned");
  });
  const migrate = async (id: number) => updateAccountPreferences(userId, parseAccountPreferencesInput({
    aiChatSuggestionsEnabled: false, legacySuggestionsSource: installation(id),
  }));
  assert.equal((await migrate(2)).aiChatSuggestionsRevision, null);
  await claim(other);
  assert.equal((await migrate(3)).aiChatSuggestionsRevision, null);
  await claim(userId);
  assert.equal((await migrate(3)).aiChatSuggestionsRevision, null);

  const workspaceId = (await ensureUserProfile(other, null)).selectedWorkspaceId;
  assert.ok(workspaceId);
  await transactionWithWorkspaceScope({ userId: other, workspaceId }, async (executor) => {
    const hidden = await executor.query("SELECT 1 FROM sync.installations WHERE installation_id = $1", [installation(4)]);
    assert.equal(hidden.rows.length, 0);
    await executor.query(
      `INSERT INTO sync.workspace_replicas(replica_id,workspace_id,user_id,actor_kind,installation_id,platform)
       VALUES (gen_random_uuid(),$1,$2,'client_installation',$3,'web')`, [workspaceId, other, installation(4)],
    );
  });
  assert.equal((await migrate(4)).aiChatSuggestionsRevision, null);
  assert.equal((await migrate(1)).aiChatSuggestionsEnabled, false);
  const explicit = await updateAccountPreferences(userId, parseAccountPreferencesInput({ aiChatSuggestionsEnabled: true }));
  assert.deepEqual(await migrate(1), explicit);
});

test("guest HTTP preferences persist appearance and review timing and reject invalid values without changing settings", async () => {
  const ownerPool = new pg.Pool({ connectionString: requireOwnerDatabaseUrl() });
  const guest = await createGuestSession("ios", null);
  const previousAuthMode = process.env.AUTH_MODE;
  process.env.AUTH_MODE = "cognito";
  resetAuthConfigForTests();
  const app = createSystemRoutes({ allowedOrigins: [] });
  app.onError((error, context) => {
    if (error instanceof HttpError && error.statusCode === 400) {
      return context.json({ error: error.message }, 400);
    }
    throw error;
  });
  const headers = { Authorization: `Guest ${guest.guestToken}`, "Content-Type": "application/json" };
  try {
    const patch = await app.request("http://localhost/me/preferences", {
      method: "PATCH", headers, body: JSON.stringify({ accentColor: "#aBc123" }),
    });
    assert.equal(patch.status, 200);
    const result = await patch.json() as Readonly<{ preferences: AccountPreferences }>;
    assert.equal(result.preferences.accentColor, "#ABC123");
    assert.equal(result.preferences.theme, "dark");
    assert.deepEqual(result.preferences, { ...result.preferences, ...defaultReviewTiming });
    assert.equal(result.preferences.accentTextColor, "automatic");
    const textPatch = await app.request("http://localhost/me/preferences", {
      method: "PATCH", headers, body: JSON.stringify({ accentTextColor: "black" }),
    });
    assert.equal(textPatch.status, 200);
    const textResult = await textPatch.json() as Readonly<{ preferences: AccountPreferences }>;
    assert.deepEqual(textResult.preferences, { ...result.preferences, accentTextColor: "black" });
    const themePatch = await app.request("http://localhost/me/preferences", {
      method: "PATCH", headers, body: JSON.stringify({ theme: "light" }),
    });
    assert.equal(themePatch.status, 200);
    const themeResult = await themePatch.json() as Readonly<{ preferences: AccountPreferences }>;
    assert.deepEqual(themeResult.preferences, { ...textResult.preferences, theme: "light" });
    const followPatch = await app.request("http://localhost/me/preferences", {
      method: "PATCH", headers, body: JSON.stringify({ followSystemAppearance: true }),
    });
    assert.equal(followPatch.status, 200);
    const followResult = await followPatch.json() as Readonly<{ preferences: AccountPreferences }>;
    assert.deepEqual(followResult.preferences, { ...themeResult.preferences, followSystemAppearance: true });

    const timing = {
      reviewLaterEnabled: false,
      reviewLaterDelaySeconds: 3601,
      practiceAgainSeconds: 73,
      practiceHardSeconds: 72,
      practiceGoodSeconds: 72,
      practiceEasySeconds: 71,
      analyticsConsent: "declined",
      productAnalyticsEnabled: false,
    };
    const mixedPatch = await app.request("http://localhost/me/preferences", {
      method: "PATCH", headers, body: JSON.stringify(timing),
    });
    assert.equal(mixedPatch.status, 200);
    assert.deepEqual(await mixedPatch.json(), { preferences: { ...followResult.preferences, ...timing } });
    const laterPatch = await app.request("http://localhost/me/preferences", {
      method: "PATCH", headers, body: JSON.stringify({ practiceLaterSeconds: 420 }),
    });
    assert.equal(laterPatch.status, 200);
    const expected = { ...followResult.preferences, ...timing, practiceLaterSeconds: 420 };
    assert.deepEqual(await laterPatch.json(), { preferences: expected });
    for (const invalid of [
      { accentTextColor: null }, { accentTextColor: 1 }, { accentTextColor: "auto" },
      { accentTextColor: "Black" }, { accentTextColor: " white" },
      { reviewLaterEnabled: null }, { reviewLaterEnabled: 1 }, { reviewLaterEnabled: "false" },
      { reviewLaterDelaySeconds: 0 }, { practiceAgainSeconds: -1 }, { practiceHardSeconds: 1.5 },
      { practiceGoodSeconds: 2_147_483_648 }, { practiceEasySeconds: "60" }, { practiceLaterSeconds: null },
      { practiceLaterSeconds: true }, { reviewMode: "practice" }, { practiceOrder: [] },
    ]) {
      const response = await app.request("http://localhost/me/preferences", {
        method: "PATCH", headers,
        body: JSON.stringify({ ...invalid, productAnalyticsEnabled: true, reviewReactionAnimationsEnabled: false }),
      });
      assert.equal(response.status, 400, JSON.stringify(invalid));
    }
    for (const invalid of [null, 1, "true"]) {
      const response = await app.request("http://localhost/me/preferences", {
        method: "PATCH", headers,
        body: JSON.stringify({ followSystemAppearance: invalid, reviewReactionAnimationsEnabled: false }),
      });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "followSystemAppearance must be a boolean" });
    }

    for (const invalid of [null, 123456, "#abc", "#12345678", "123456", "#GG0000", " #123456", "#123456\n"]) {
      const response = await app.request("http://localhost/me/preferences", {
        method: "PATCH", headers,
        body: JSON.stringify({ accentColor: invalid, reviewReactionAnimationsEnabled: false }),
      });
      assert.equal(response.status, 400);
    }
    for (const invalid of [null, 1, "", "system", "Light", " dark"]) {
      const response = await app.request("http://localhost/me/preferences", {
        method: "PATCH", headers,
        body: JSON.stringify({ theme: invalid, reviewReactionAnimationsEnabled: false }),
      });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: 'theme must be "dark" or "light"' });
    }
    const read = await app.request("http://localhost/me", { headers });
    assert.equal(read.status, 200);
    const loaded = await read.json() as Readonly<{ preferences: AccountPreferences }>;
    assert.deepEqual(loaded.preferences, expected);

    let resetAt = loaded.preferences.firstCardAdditionOnboardingResetAt;
    for (const completed of [true, false, true]) {
      const onboardingPatch = await app.request("http://localhost/me/preferences", {
        method: "PATCH", headers, body: JSON.stringify({ firstCardAdditionOnboardingCompleted: completed }),
      });
      assert.equal(onboardingPatch.status, 200);
      const { preferences } = await onboardingPatch.json() as { preferences: AccountPreferences };
      if (!completed) {
        resetAt = preferences.firstCardAdditionOnboardingResetAt;
        assert.notEqual(resetAt, null);
      }
      assert.deepEqual(preferences, {
        ...expected, firstCardAdditionOnboardingCompleted: completed, firstCardAdditionOnboardingResetAt: resetAt,
      });
    }
    const invalidOnboardingPatch = await app.request("http://localhost/me/preferences", {
      method: "PATCH", headers, body: JSON.stringify({ firstCardAdditionOnboardingCompleted: null }),
    });
    assert.equal(invalidOnboardingPatch.status, 400);

    const oldPatch = await app.request("http://localhost/me/preferences", {
      method: "PATCH", headers, body: JSON.stringify({ reviewReactionAnimationsEnabled: false }),
    });
    assert.equal(oldPatch.status, 200);
    const oldPatchPreferences = (await oldPatch.json() as Readonly<{ preferences: AccountPreferences }>).preferences;
    assert.deepEqual(oldPatchPreferences, {
      ...expected,
      reviewReactionAnimationsEnabled: false,
      aiChatSuggestionsEnabled: true,
      firstCardAdditionOnboardingCompleted: true,
      firstCardAdditionOnboardingResetAt: resetAt,
    });
    const saveSuggestions = async (body: Record<string, boolean | string>): Promise<AccountPreferences> => {
      const response = await app.request("http://localhost/me/preferences", {
        method: "PATCH", headers, body: JSON.stringify(body),
      });
      assert.equal(response.status, 200);
      return (await response.json() as { preferences: AccountPreferences }).preferences;
    };
    const checkout = { aiChatSuggestionsEnabled: false, legacySuggestionsSource: "checkout" };
    assert.deepEqual(await saveSuggestions({ ...checkout, legacySuggestionsSource: randomUUID() }), oldPatchPreferences);
    const imported = await saveSuggestions(checkout);
    assert.equal(imported.aiChatSuggestionsEnabled, false);
    assert.ok(imported.aiChatSuggestionsRevision);
    const earlier = await saveSuggestions({ aiChatSuggestionsEnabled: true });
    assert.ok(earlier.aiChatSuggestionsRevision);
    const current = await saveSuggestions({ aiChatSuggestionsEnabled: true });
    assert.ok(current.aiChatSuggestionsRevision);
    assert.notEqual(current.aiChatSuggestionsRevision, earlier.aiChatSuggestionsRevision);
    assert.deepEqual(await saveSuggestions(checkout), current);
    const stale = await saveSuggestions({ ...checkout, expectedSuggestionsRevision: earlier.aiChatSuggestionsRevision,
      theme: "dark", reviewReactionAnimationsEnabled: true });
    assert.deepEqual(stale, { ...current, theme: "dark", followSystemAppearance: false, reviewReactionAnimationsEnabled: true });
    const purchase = { ...checkout, expectedSuggestionsRevision: current.aiChatSuggestionsRevision };
    const accepted = await saveSuggestions(purchase);
    assert.equal(accepted.aiChatSuggestionsEnabled, false);
    assert.notEqual(accepted.aiChatSuggestionsRevision, current.aiChatSuggestionsRevision);
    assert.deepEqual(await saveSuggestions(purchase), accepted);
    const persisted = (await ensureUserProfile(guest.userId, null)).preferences;
    assert.deepEqual(persisted, { ...accepted, analyticsConsent: null, productAnalyticsEnabled: null });
  } finally {
    try {
      if (previousAuthMode === undefined) {
        delete process.env.AUTH_MODE;
      } else {
        process.env.AUTH_MODE = previousAuthMode;
      }
      resetAuthConfigForTests();
      await ownerPool.query("DELETE FROM org.workspaces WHERE workspace_id = $1", [guest.workspaceId]);
      await ownerPool.query("DELETE FROM org.user_settings WHERE user_id = $1", [guest.userId]);
    } finally {
      await ownerPool.end();
    }
  }
});

/**
 * The two stickiness guards, run against real PostgreSQL.
 *
 * Each guard is a three-valued `CASE` over a nullable column, and the branch that matters in both
 * is the one that does nothing: `analytics_consent = 'declined'` is unknown rather than false for a
 * stored NULL, and so would `product_analytics_enabled = FALSE` be, so an account nobody has
 * answered on has to fall through to the write while an account that refused has to keep its
 * answer. Neither reading can be checked against a mock of the update function, which is what the
 * route's unit tests hold, so both are checked here at the module boundary where the SQL runs.
 *
 * Every test seeds both columns with a value, never only the one it writes. The branch that leaves
 * an unnamed column alone is what makes this route backward-compatible with every released client -
 * an animations-only `PATCH` names neither analytics column - and against a NULL seed "left alone"
 * and "written back to NULL" are the same row, so an edit that broke it would pass. With both
 * seeded, breaking it erases a recorded `declined` and a stored `FALSE` and the assertions catch it.
 */
function requireOwnerDatabaseUrl(): string {
  const databaseUrl = process.env.TEST_DATABASE_ADMIN_URL?.trim();
  if (databaseUrl === undefined || databaseUrl === "") {
    throw new Error(
      "TEST_DATABASE_ADMIN_URL is required for the account preferences integration test.",
    );
  }

  return databaseUrl;
}

type StoredAnalyticsPreferencesRow = Readonly<{
  analytics_consent: string | null;
  product_analytics_enabled: boolean | null;
}>;

async function readStoredPreferences(
  ownerPool: pg.Pool,
  userIds: ReadonlyArray<string>,
): Promise<ReadonlyArray<StoredAnalyticsPreferencesRow>> {
  const rows: Array<StoredAnalyticsPreferencesRow> = [];
  for (const userId of userIds) {
    const result = await ownerPool.query<StoredAnalyticsPreferencesRow>(
      "SELECT analytics_consent, product_analytics_enabled FROM org.user_settings WHERE user_id = $1",
      [userId],
    );
    rows.push(result.rows[0] ?? { analytics_consent: null, product_analytics_enabled: null });
  }

  return rows;
}

test("a reconciliation grant cannot overwrite a stored declined and a stored null still takes one", async () => {
  const ownerPool = new pg.Pool({
    connectionString: requireOwnerDatabaseUrl(),
    application_name: "account-preferences-integration-owner",
  });
  const declinedUserId = randomUUID();
  const unansweredUserId = randomUUID();
  const reversedUserId = randomUUID();

  try {
    // The other column is seeded with a value on every row, and a different one per row. Every
    // write below leaves it out, so an implementation that wrote it back as NULL instead of leaving
    // it alone would be indistinguishable from a correct one if it were seeded NULL - and that
    // absent-field branch is the whole backward compatibility of this route: an animations-only
    // PATCH from a released client names neither analytics column.
    await ownerPool.query(
      "INSERT INTO org.user_settings (user_id, analytics_consent, product_analytics_enabled)"
      + " VALUES ($1, 'declined', FALSE), ($2, NULL, TRUE), ($3, 'declined', FALSE)",
      [declinedUserId, unansweredUserId, reversedUserId],
    );

    // A device carrying an answer it read before the withdrawal. Refused, and told so by the row it
    // gets back rather than by a later read.
    const afterReconciliation = await updateAccountPreferences(declinedUserId, {
      accentColor: null,
      accentTextColor: null,
      theme: null,
      followSystemAppearance: null,
      reviewReactionAnimationsEnabled: null,
      aiChatSuggestionsEnabled: null,
      firstReviewOnboardingCompleted: null,
      firstCardAdditionOnboardingCompleted: null,
      analyticsConsent: "granted",
      analyticsConsentOrigin: "reconciliation",
      productAnalyticsEnabled: null,
      productAnalyticsEnabledOrigin: "user_action",
      locale: null,
    });
    assert.equal(afterReconciliation.analyticsConsent, "declined");

    // The person pressing the control. A withdrawal stays reversible by the thing that took it.
    const afterUserAction = await updateAccountPreferences(reversedUserId, {
      accentColor: null,
      accentTextColor: null,
      theme: null,
      followSystemAppearance: null,
      reviewReactionAnimationsEnabled: null,
      aiChatSuggestionsEnabled: null,
      firstReviewOnboardingCompleted: null,
      firstCardAdditionOnboardingCompleted: null,
      analyticsConsent: "granted",
      analyticsConsentOrigin: "user_action",
      productAnalyticsEnabled: null,
      productAnalyticsEnabledOrigin: "user_action",
      locale: null,
    });
    assert.equal(afterUserAction.analyticsConsent, "granted");

    // The three-valued case: nobody has answered on this account, so `analytics_consent = 'declined'`
    // is unknown and the guard must not fire. A reconciliation is the only way a device that answered
    // before signing in gets its answer onto an account, so refusing here would lose it silently.
    const afterUnanswered = await updateAccountPreferences(unansweredUserId, {
      accentColor: null,
      accentTextColor: null,
      theme: null,
      followSystemAppearance: null,
      reviewReactionAnimationsEnabled: null,
      aiChatSuggestionsEnabled: null,
      firstReviewOnboardingCompleted: null,
      firstCardAdditionOnboardingCompleted: null,
      analyticsConsent: "granted",
      analyticsConsentOrigin: "reconciliation",
      productAnalyticsEnabled: null,
      productAnalyticsEnabledOrigin: "user_action",
      locale: null,
    });
    assert.equal(afterUnanswered.analyticsConsent, "granted");

    // Read back through the owner connection too, so the assertions above are about the column and
    // not only about what the route chose to answer with.
    const stored = await readStoredPreferences(
      ownerPool,
      [declinedUserId, reversedUserId, unansweredUserId],
    );
    assert.deepEqual(stored.map((row) => row.analytics_consent), ["declined", "granted", "granted"]);
    // The other column was named by none of those writes and must still hold what it was seeded
    // with, including the stored FALSE that an accidental write-back would have switched to NULL,
    // which reads as on.
    assert.deepEqual(stored.map((row) => row.product_analytics_enabled), [false, false, true]);
  } finally {
    await ownerPool.query("DELETE FROM org.user_settings WHERE user_id = ANY($1::text[])", [
      [declinedUserId, unansweredUserId, reversedUserId],
    ]);
    await ownerPool.end();
  }
});

test("a reconciliation cannot switch product analytics back on and a stored null still takes one", async () => {
  const ownerPool = new pg.Pool({
    connectionString: requireOwnerDatabaseUrl(),
    application_name: "account-preferences-integration-owner",
  });
  const optedOutUserId = randomUUID();
  const unansweredUserId = randomUUID();
  const reversedUserId = randomUUID();

  try {
    // Seeded on the other column too, for the reason given in the first test: a NULL there would
    // let "left alone" and "written back to NULL" look the same.
    await ownerPool.query(
      "INSERT INTO org.user_settings (user_id, analytics_consent, product_analytics_enabled)"
      + " VALUES ($1, 'declined', FALSE), ($2, 'granted', NULL), ($3, 'declined', FALSE)",
      [optedOutUserId, unansweredUserId, reversedUserId],
    );

    // The case this guard exists for: a device carrying a remembered `true` that predates the
    // opt-out. Refused, so collection stays stopped for the credential at ingest.
    const afterReconciliation = await updateAccountPreferences(optedOutUserId, {
      accentColor: null,
      accentTextColor: null,
      theme: null,
      followSystemAppearance: null,
      reviewReactionAnimationsEnabled: null,
      aiChatSuggestionsEnabled: null,
      firstReviewOnboardingCompleted: null,
      firstCardAdditionOnboardingCompleted: null,
      analyticsConsent: null,
      analyticsConsentOrigin: "user_action",
      productAnalyticsEnabled: true,
      productAnalyticsEnabledOrigin: "reconciliation",
      locale: null,
    });
    assert.equal(afterReconciliation.productAnalyticsEnabled, false);

    // The person moving the switch back. An opt-out stays reversible by the control that took it.
    const afterUserAction = await updateAccountPreferences(reversedUserId, {
      accentColor: null,
      accentTextColor: null,
      theme: null,
      followSystemAppearance: null,
      reviewReactionAnimationsEnabled: null,
      aiChatSuggestionsEnabled: null,
      firstReviewOnboardingCompleted: null,
      firstCardAdditionOnboardingCompleted: null,
      analyticsConsent: null,
      analyticsConsentOrigin: "user_action",
      productAnalyticsEnabled: true,
      productAnalyticsEnabledOrigin: "user_action",
      locale: null,
    });
    assert.equal(afterUserAction.productAnalyticsEnabled, true);

    // The three-valued case again, on the column where NULL already reads as on: nobody has
    // answered here, so the guard must not fire and the reconciled `true` is stored as the answer
    // it is. Refusing it would leave "never answered" and "answered yes" indistinguishable, which
    // migration 0149 keeps apart on purpose.
    const afterUnanswered = await updateAccountPreferences(unansweredUserId, {
      accentColor: null,
      accentTextColor: null,
      theme: null,
      followSystemAppearance: null,
      reviewReactionAnimationsEnabled: null,
      aiChatSuggestionsEnabled: null,
      firstReviewOnboardingCompleted: null,
      firstCardAdditionOnboardingCompleted: null,
      analyticsConsent: null,
      analyticsConsentOrigin: "user_action",
      productAnalyticsEnabled: true,
      productAnalyticsEnabledOrigin: "reconciliation",
      locale: null,
    });
    assert.equal(afterUnanswered.productAnalyticsEnabled, true);

    const stored = await readStoredPreferences(
      ownerPool,
      [optedOutUserId, reversedUserId, unansweredUserId],
    );
    assert.deepEqual(stored.map((row) => row.product_analytics_enabled), [false, true, true]);
    // Named by none of those writes, so the recorded cookie answers stand - a write-back to NULL
    // would erase a withdrawal nobody asked to reverse.
    assert.deepEqual(
      stored.map((row) => row.analytics_consent),
      ["declined", "declined", "granted"],
    );
  } finally {
    await ownerPool.query("DELETE FROM org.user_settings WHERE user_id = ANY($1::text[])", [
      [optedOutUserId, unansweredUserId, reversedUserId],
    ]);
    await ownerPool.end();
  }
});

test("a reconciliation still switches product analytics off, and one PATCH carries two origins", async () => {
  const ownerPool = new pg.Pool({
    connectionString: requireOwnerDatabaseUrl(),
    application_name: "account-preferences-integration-owner",
  });
  const optedInUserId = randomUUID();
  const mixedOriginUserId = randomUUID();

  try {
    await ownerPool.query(
      "INSERT INTO org.user_settings (user_id, analytics_consent, product_analytics_enabled)"
      + " VALUES ($1, 'granted', TRUE), ($2, 'declined', TRUE)",
      [optedInUserId, mixedOriginUserId],
    );

    // Only the direction that resumes collection is guarded. A reconciled `false` is the
    // under-collecting direction and is stored, because a stale opt-out costs rows rather than
    // collecting rows nobody allowed.
    const afterReconciledOptOut = await updateAccountPreferences(optedInUserId, {
      accentColor: null,
      accentTextColor: null,
      theme: null,
      followSystemAppearance: null,
      reviewReactionAnimationsEnabled: null,
      aiChatSuggestionsEnabled: null,
      firstReviewOnboardingCompleted: null,
      firstCardAdditionOnboardingCompleted: null,
      analyticsConsent: null,
      analyticsConsentOrigin: "user_action",
      productAnalyticsEnabled: false,
      productAnalyticsEnabledOrigin: "reconciliation",
      locale: null,
    });
    assert.equal(afterReconciledOptOut.productAnalyticsEnabled, false);

    // Why the origin is per column rather than per body: one PATCH carries a person's press on the
    // switch and a reconciled consent, and each is decided on its own origin. A single shared
    // origin would have to refuse one of the two.
    const afterMixedOrigins = await updateAccountPreferences(mixedOriginUserId, {
      accentColor: null,
      accentTextColor: null,
      theme: null,
      followSystemAppearance: null,
      reviewReactionAnimationsEnabled: null,
      aiChatSuggestionsEnabled: null,
      firstReviewOnboardingCompleted: null,
      firstCardAdditionOnboardingCompleted: null,
      analyticsConsent: "granted",
      analyticsConsentOrigin: "reconciliation",
      productAnalyticsEnabled: true,
      productAnalyticsEnabledOrigin: "user_action",
      locale: null,
    });
    assert.equal(afterMixedOrigins.analyticsConsent, "declined");
    assert.equal(afterMixedOrigins.productAnalyticsEnabled, true);

    const stored = await readStoredPreferences(ownerPool, [optedInUserId, mixedOriginUserId]);
    assert.deepEqual(stored, [
      // The consent column is named by neither write on this row and keeps its stored answer.
      { analytics_consent: "granted", product_analytics_enabled: false },
      { analytics_consent: "declined", product_analytics_enabled: true },
    ]);
  } finally {
    await ownerPool.query("DELETE FROM org.user_settings WHERE user_id = ANY($1::text[])", [
      [optedInUserId, mixedOriginUserId],
    ]);
    await ownerPool.end();
  }
});

/**
 * The two bodies a mobile client can put on the wire for one owed answer, parsed from raw JSON and
 * run through the same write, because the pair is what both clients' new refusal branches rest on.
 *
 * `parseAccountPreferencesInput` is in the path rather than a hand-built update: the origin default
 * lives there, and the whole backward-compatibility claim is that a body which names no origin
 * writes as a person's. A check that passed the field explicitly would never touch that default.
 */
test("the mobile bodies for one owed answer: refused as a reconciliation, stored without an origin", async () => {
  const ownerPool = new pg.Pool({
    connectionString: requireOwnerDatabaseUrl(),
    application_name: "account-preferences-integration-owner",
  });
  const refusedUserId = randomUUID();
  const originlessUserId = randomUUID();

  try {
    await ownerPool.query(
      "INSERT INTO org.user_settings (user_id, analytics_consent, product_analytics_enabled)"
      + " VALUES ($1, 'granted', FALSE), ($2, 'granted', FALSE)",
      [refusedUserId, originlessUserId],
    );

    // Exactly what a retry of an owed opt-in sends: the one column and its origin, nothing else.
    // The response has to repeat the stored FALSE explicitly, because that is the only signal
    // either client has that the guard fired - both read the refusal off `productAnalyticsEnabled`
    // being an explicit `false` beside an owed `true`, and neither can tell an absent field from a
    // refusal.
    const afterRefusedReconciliation = await updateAccountPreferences(
      refusedUserId,
      parseAccountPreferencesInput({
        productAnalyticsEnabled: true,
        productAnalyticsEnabledOrigin: "reconciliation",
      }),
    );
    assert.equal(afterRefusedReconciliation.productAnalyticsEnabled, false);

    // The same body with the origin dropped, which is what every already-released client sends. It
    // must be written as the person's answer, or this route would start refusing presses that were
    // stored before the field existed.
    const afterOriginlessBody = await updateAccountPreferences(
      originlessUserId,
      parseAccountPreferencesInput({ productAnalyticsEnabled: true }),
    );
    assert.equal(afterOriginlessBody.productAnalyticsEnabled, true);

    const stored = await readStoredPreferences(ownerPool, [refusedUserId, originlessUserId]);
    assert.deepEqual(stored, [
      // Neither body named the cookie column, so both rows keep the answer they were seeded with.
      { analytics_consent: "granted", product_analytics_enabled: false },
      { analytics_consent: "granted", product_analytics_enabled: true },
    ]);
  } finally {
    await ownerPool.query("DELETE FROM org.user_settings WHERE user_id = ANY($1::text[])", [
      [refusedUserId, originlessUserId],
    ]);
    await ownerPool.end();
  }
});
