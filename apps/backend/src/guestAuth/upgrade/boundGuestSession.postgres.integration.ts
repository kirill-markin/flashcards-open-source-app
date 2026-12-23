import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { unsafeTransaction } from "../../database/unsafe";
import { applyWorkspaceDatabaseScopeInExecutor, transactionWithUserScope, transactionWithWorkspaceScope, type DatabaseExecutor, type SqlValue } from "../../database";
import { createCards, getCard, updateCard, upsertCardSnapshotInExecutor, submitReview, type CardSnapshotInput } from "../../cards";
import { apply, newSchedule, practiceRating, pull, push, review, studyAction, studyDevice, undo } from "../../testSupport/studyActions";
import { parseSyncPushInput } from "../../sync/contracts/input";
import { buildSystemWorkspaceReplicaId, ensureWorkspaceReplicaInExecutor } from "../../sync/identity/replica";
import { lockWorkspaceSyncMetadataForHotChangesInExecutor } from "../../sync/replication/changes";
import { processSyncPush } from "../../sync/replication/push";
import { processSyncReviewHistoryPull } from "../../sync/replication/reviewHistory";
import { clearReviewDeferralsInExecutor, upsertReviewDeferralInExecutor } from "../../sync/reviewDeferrals";
import { studyScheduleSchema } from "../../sync/studyActions/contract";
import { loadUserProgressSeries, loadUserProgressSummary } from "../../progress";
import { createBrowserGuestSession, loadBrowserGuestSession } from "../browser/session";
import { initializeGuestCardAdditionOnboarding } from "../firstCardAdditionOnboarding";
import { linkProvedCognitoPrincipalInExecutor } from "../../auth/userIdentities";
import { ensureCognitoUserProfile } from "../../auth/ensureUser";
import { createWorkspaceInExecutor } from "../../workspaces/create";
import { lockWorkspaceMembershipLifecyclesInExecutor } from "../../workspaces/accessLocks";
import { loadWorkspaceChatInstructionsForUser, saveWorkspaceChatInstructionsForUser } from "../../chat/customInstructions";
import { createFreshChatSessionWithExecutor } from "../../chat/store/sessionService";
import {
  loadDemoOnlyDestinationWorkspaceIdInExecutor,
  loadGuestDemoOnlyCardInExecutor,
} from "../store/demoOnly";
import { linkGuestAnalyticsIdentityInExecutor } from "../identityLink";
import { reapWebGuestInExecutor } from "../reaper";
import { deleteGuestSessionInExecutor } from "../delete";
import { hashGuestToken } from "../shared";
import { completeBrowserGuestUpgradeInExecutor } from "./index";
import { updateAccountPreferences } from "../../routes/system/account/accountPreferences";
import { parseAccountPreferencesInput } from "../../routes/system/support";
import { createPublicHttpErrorDetails, HttpError } from "../../shared/errors";
import { configureBackendRuntimeObservability, resetBackendRuntimeObservability } from "../../observability/runtime";
import { loadPaywallState, recordPaywallShown, type PaywallShownInput } from "../../paywallState";
import {
  authenticateGuestSession,
  completeGuestUpgrade,
  completeGuestUpgradeInExecutor,
  completeBrowserGuestUpgrade,
  prepareBrowserGuestUpgrade,
  createGuestSession,
  prepareGuestUpgrade,
} from "..";

/**
 * A guest session whose user is already bound to a Cognito subject is that account's, run against
 * real PostgreSQL: the guest transport stops accepting it after the binding's grace period, and the
 * upgrade routes refuse to bind a second subject to it or merge it into another account, while the
 * owning subject's own bound upgrade keeps working.
 */
const UPGRADE_CAPABILITIES = {
  guestWorkspaceSyncedAndOutboxDrained: true,
  requiresGuestWorkspaceSyncedAndOutboxDrained: true,
  supportsDroppedEntities: true,
} as const;

function requireOwnerDatabaseUrl(): string {
  const databaseUrl = process.env.TEST_DATABASE_ADMIN_URL?.trim();
  if (databaseUrl === undefined || databaseUrl === "") {
    throw new Error(
      "TEST_DATABASE_ADMIN_URL is required for the bound guest session PostgreSQL integration test.",
    );
  }

  return databaseUrl;
}

async function bindGuestUser(
  ownerPool: pg.Pool,
  guestUserId: string,
  mappingAge: string,
): Promise<void> {
  await ownerPool.query(
    [
      "INSERT INTO auth.user_identities (provider_type, provider_subject, user_id, created_at)",
      "VALUES ('cognito', $1, $2, now() - $3::interval)",
    ].join(" "),
    [randomUUID(), guestUserId, mappingAge],
  );
}

async function readMappedUserIds(
  ownerPool: pg.Pool,
  providerSubject: string,
): Promise<ReadonlyArray<string>> {
  const result = await ownerPool.query<Readonly<{ user_id: string }>>(
    "SELECT user_id FROM auth.user_identities WHERE provider_type = 'cognito' AND provider_subject = $1",
    [providerSubject],
  );

  return result.rows.map((row) => row.user_id);
}

type GuestAccountState = Readonly<{
  userSettingsRows: number;
  workspaceRows: number;
  liveGuestSessionRows: number;
}>;

async function readGuestAccountState(
  ownerPool: pg.Pool,
  userId: string,
  workspaceId: string,
): Promise<GuestAccountState> {
  const result = await ownerPool.query<Readonly<{
    user_settings_rows: number;
    workspace_rows: number;
    live_guest_session_rows: number;
  }>>(
    [
      "SELECT",
      "(SELECT count(*)::integer FROM org.user_settings WHERE user_id = $1) AS user_settings_rows,",
      "(SELECT count(*)::integer FROM org.workspaces WHERE workspace_id = $2::uuid) AS workspace_rows,",
      "(SELECT count(*)::integer FROM auth.guest_sessions WHERE user_id = $1 AND revoked_at IS NULL)",
      "AS live_guest_session_rows",
    ].join(" "),
    [userId, workspaceId],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error(`Guest account state query returned no row for user ${userId}.`);
  }

  return {
    userSettingsRows: row.user_settings_rows,
    workspaceRows: row.workspace_rows,
    liveGuestSessionRows: row.live_guest_session_rows,
  };
}

async function removeAccounts(
  ownerPool: pg.Pool,
  userIds: ReadonlyArray<string>,
  workspaceIds: ReadonlyArray<string>,
): Promise<void> {
  await ownerPool.query("DELETE FROM org.workspaces WHERE workspace_id = ANY($1::uuid[])", [
    [...workspaceIds],
  ]);
  // auth.guest_sessions and auth.user_identities cascade from here.
  await ownerPool.query("DELETE FROM org.user_settings WHERE user_id = ANY($1::text[])", [
    [...userIds],
  ]);
}

function isGuestAuthInvalid(error: unknown): boolean {
  return error instanceof HttpError && error.statusCode === 401 && error.code === "GUEST_AUTH_INVALID";
}

test("the guest transport refuses a session bound past the grace period and accepts a recent or unbound one", async () => {
  const ownerPool = new pg.Pool({
    connectionString: requireOwnerDatabaseUrl(),
    application_name: "bound-guest-session-integration-owner",
  });
  const userIds: Array<string> = [];
  const workspaceIds: Array<string> = [];

  try {
    const longBound = await createGuestSession("ios", null);
    const recentlyBound = await createGuestSession("android", null);
    const unbound = await createGuestSession("ios", null);
    for (const guest of [longBound, recentlyBound, unbound]) {
      userIds.push(guest.userId);
      workspaceIds.push(guest.workspaceId);
    }
    await bindGuestUser(ownerPool, longBound.userId, "8 days");
    await bindGuestUser(ownerPool, recentlyBound.userId, "1 hour");

    await assert.rejects(authenticateGuestSession(longBound.guestToken), isGuestAuthInvalid);
    assert.equal((await authenticateGuestSession(recentlyBound.guestToken)).userId, recentlyBound.userId);
    assert.equal((await authenticateGuestSession(unbound.guestToken)).userId, unbound.userId);
  } finally {
    try {
      await removeAccounts(ownerPool, userIds, workspaceIds);
    } finally {
      await ownerPool.end();
    }
  }
});

test("a bound guest refuses a second subject and a merge into another account, and still completes for its owner", async () => {
  const ownerPool = new pg.Pool({
    connectionString: requireOwnerDatabaseUrl(),
    application_name: "bound-guest-session-integration-owner",
  });
  const userIds: Array<string> = [];
  const workspaceIds: Array<string> = [];
  const ownerSubject = randomUUID();
  const secondSubject = randomUUID();
  const otherAccountSubject = randomUUID();

  try {
    const guest = await createGuestSession("ios", null);
    userIds.push(guest.userId);
    workspaceIds.push(guest.workspaceId);
    const otherAccount = await ensureCognitoUserProfile(
      otherAccountSubject,
      `bound-guest-other-${randomUUID()}@example.com`,
    );
    userIds.push(otherAccount.userId);
    const otherWorkspaceId = otherAccount.selectedWorkspaceId;
    if (otherWorkspaceId === null) {
      throw new Error(`Account ${otherAccount.userId} was provisioned without a selected workspace.`);
    }
    workspaceIds.push(otherWorkspaceId);

    await updateAccountPreferences(guest.userId, parseAccountPreferencesInput({
      accentColor: "#2dd4bf", accentTextColor: "black", firstCardAdditionOnboardingCompleted: true,
    }));

    const preparation = await prepareGuestUpgrade(
      guest.guestToken,
      ownerSubject,
      `bound-guest-owner-${randomUUID()}@example.com`,
    );
    assert.equal(preparation.mode, "bound");
    const boundState = await readGuestAccountState(ownerPool, guest.userId, guest.workspaceId);
    assert.deepEqual(boundState, { userSettingsRows: 1, workspaceRows: 1, liveGuestSessionRows: 1 });

    // The leftover token must not bind a second email to the account it now is.
    await assert.rejects(
      prepareGuestUpgrade(
        guest.guestToken,
        secondSubject,
        `bound-guest-second-${randomUUID()}@example.com`,
      ),
      isGuestAuthInvalid,
    );
    assert.deepEqual(await readMappedUserIds(ownerPool, secondSubject), []);

    // Nor may a different signed-in account merge it away: the merge ends by deleting the source user.
    await assert.rejects(
      prepareGuestUpgrade(
        guest.guestToken,
        otherAccountSubject,
        `bound-guest-other-${randomUUID()}@example.com`,
      ),
      isGuestAuthInvalid,
    );
    await assert.rejects(
      completeGuestUpgrade(
        guest.guestToken,
        otherAccountSubject,
        { type: "existing", workspaceId: otherWorkspaceId },
        UPGRADE_CAPABILITIES,
      ),
      isGuestAuthInvalid,
    );
    assert.deepEqual(await readGuestAccountState(ownerPool, guest.userId, guest.workspaceId), boundState);
    assert.deepEqual(await readMappedUserIds(ownerPool, ownerSubject), [guest.userId]);

    // The owning subject's own bound upgrade is untouched by both refusals.
    const retriedPreparation = await prepareGuestUpgrade(
      guest.guestToken,
      ownerSubject,
      `bound-guest-owner-${randomUUID()}@example.com`,
    );
    assert.equal(retriedPreparation.mode, "bound");
    const completion = await completeGuestUpgrade(
      guest.guestToken,
      ownerSubject,
      { type: "existing", workspaceId: guest.workspaceId },
      UPGRADE_CAPABILITIES,
    );
    assert.equal(completion.targetUserId, guest.userId);
    assert.equal(completion.targetWorkspaceId, guest.workspaceId);
    const preferences = (await ensureCognitoUserProfile(ownerSubject, null)).preferences;
    assert.equal(preferences.accentColor, "#2DD4BF");
    assert.equal(preferences.accentTextColor, "black");
    assert.equal(preferences.firstCardAdditionOnboardingCompleted, true);
    assert.equal((await authenticateGuestSession(guest.guestToken)).userId, guest.userId);
  } finally {
    try {
      await removeAccounts(ownerPool, userIds, workspaceIds);
    } finally {
      await ownerPool.end();
    }
  }
});

test("guest merge adopts a guest accent and appearance only for a default destination and preserves them on replay", async () => {
  const ownerPool = new pg.Pool({ connectionString: requireOwnerDatabaseUrl() });
  const userIds: Array<string> = [];
  const workspaceIds: Array<string> = [];
  const cases = [
    { targetColor: "#FF6719", targetAppearance: {}, expectedTheme: "light", expectedFollowSystemAppearance: true },
    {
      targetColor: "#4D8DFF",
      targetAppearance: { followSystemAppearance: true },
      expectedTheme: "dark",
      expectedFollowSystemAppearance: true,
    },
    {
      targetColor: "#C44B2D",
      targetAppearance: { theme: "light", aiChatSuggestionsEnabled: true, accentTextColor: "black" },
      expectedTheme: "light",
      expectedFollowSystemAppearance: false,
    },
  ] as const;
  try {
    for (const { targetColor, targetAppearance, expectedTheme, expectedFollowSystemAppearance } of cases) {
      const guest = await createGuestSession("android", null);
      userIds.push(guest.userId);
      workspaceIds.push(guest.workspaceId);
      const subject = randomUUID();
      const target = await ensureCognitoUserProfile(subject, null);
      userIds.push(target.userId);
      const targetWorkspaceId = target.selectedWorkspaceId;
      assert.notEqual(targetWorkspaceId, null);
      if (targetWorkspaceId === null) {
        throw new Error(`Account ${target.userId} has no workspace.`);
      }
      workspaceIds.push(targetWorkspaceId);
      const guestChoice = await updateAccountPreferences(
        guest.userId,
        parseAccountPreferencesInput({
          aiChatSuggestionsEnabled: false, accentColor: "#F472B6", accentTextColor: "white",
          theme: "light", followSystemAppearance: true, firstCardAdditionOnboardingCompleted: true,
        }),
      );
      const targetChoice = await updateAccountPreferences(
        target.userId,
        parseAccountPreferencesInput({ accentColor: targetColor, ...targetAppearance }),
      );
      assert.equal((await prepareGuestUpgrade(guest.guestToken, subject, null)).mode, "merge_required");
      const selection = { type: "existing", workspaceId: targetWorkspaceId } as const;
      await completeGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES);
      const expectedColor = targetColor === "#FF6719" ? "#F472B6" : targetColor;
      const merged = (await ensureCognitoUserProfile(subject, null)).preferences;
      assert.equal(merged.aiChatSuggestionsEnabled, "aiChatSuggestionsEnabled" in targetAppearance);
      assert.equal(merged.aiChatSuggestionsRevision, targetChoice.aiChatSuggestionsRevision ?? guestChoice.aiChatSuggestionsRevision);
      assert.equal(merged.accentColor, expectedColor);
      assert.equal(merged.accentTextColor, "accentTextColor" in targetAppearance ? "black" : "white");
      assert.equal(merged.theme, expectedTheme);
      assert.equal(merged.followSystemAppearance, expectedFollowSystemAppearance);
      assert.equal(merged.firstCardAdditionOnboardingCompleted, true);

      await updateAccountPreferences(
        target.userId,
        parseAccountPreferencesInput({
          accentColor: "#EAB308", accentTextColor: "automatic", theme: "dark", firstCardAdditionOnboardingCompleted: false,
        }),
      );
      const replay = await completeGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES);
      assert.equal(replay.outcome, "idempotent_replay");
      const replayed = (await ensureCognitoUserProfile(subject, null)).preferences;
      assert.equal(replayed.accentColor, "#EAB308");
      assert.equal(replayed.accentTextColor, "automatic");
      assert.equal(replayed.theme, "dark");
      assert.equal(replayed.followSystemAppearance, false);
      assert.equal(replayed.firstCardAdditionOnboardingCompleted, false);
    }
  } finally {
    try {
      await removeAccounts(ownerPool, userIds, workspaceIds);
    } finally {
      await ownerPool.end();
    }
  }
});

test("only weekly appearances move the periodic paywall clock, and guest merge keeps the later one", async () => {
  const ownerPool = new pg.Pool({ connectionString: requireOwnerDatabaseUrl() });
  const userIds: Array<string> = [];
  const workspaceIds: Array<string> = [];
  const shown = (shownAt: string, reviewTrigger: PaywallShownInput["reviewTrigger"]): PaywallShownInput => ({
    presentationId: randomUUID(), shownAt, localDate: shownAt.slice(0, 10), timeZone: "UTC", reviewTrigger,
  });
  try {
    const guest = await createGuestSession("android", null);
    userIds.push(guest.userId);
    workspaceIds.push(guest.workspaceId);
    const subject = randomUUID();
    const target = await ensureCognitoUserProfile(subject, null);
    userIds.push(target.userId);
    const targetWorkspaceId = target.selectedWorkspaceId;
    if (targetWorkspaceId === null) {
      throw new Error(`Account ${target.userId} has no workspace.`);
    }
    workspaceIds.push(targetWorkspaceId);
    await recordPaywallShown(target.userId, shown("2026-10-01T00:00:00.000Z", "weekly"));
    const afterDay3 = await recordPaywallShown(target.userId, shown("2026-10-03T00:00:00.000Z", "day3"));
    assert.equal(afterDay3.periodicShownAt, "2026-10-01T00:00:00.000Z");
    assert.equal(afterDay3.lastShownAt, "2026-10-03T00:00:00.000Z");
    await recordPaywallShown(guest.userId, shown("2026-10-02T00:00:00.000Z", "weekly"));

    assert.equal((await prepareGuestUpgrade(guest.guestToken, subject, null)).mode, "merge_required");
    await completeGuestUpgrade(guest.guestToken, subject, { type: "existing", workspaceId: targetWorkspaceId },
      UPGRADE_CAPABILITIES);
    const merged = await loadPaywallState(target.userId);
    assert.equal(merged.periodicShownAt, "2026-10-02T00:00:00.000Z");
    assert.equal(merged.lastShownAt, "2026-10-03T00:00:00.000Z");
  } finally {
    try {
      await removeAccounts(ownerPool, userIds, workspaceIds);
    } finally {
      await ownerPool.end();
    }
  }
});

test("an unprovisioned provider principal binds a legacy native guest without a second account", async () => {
  const ownerPool = new pg.Pool({ connectionString: requireOwnerDatabaseUrl() });
  const subject = randomUUID();
  const userIds: Array<string> = [];
  const workspaceIds: Array<string> = [];
  try {
    await unsafeTransaction(async (executor) => {
      await executor.query("SELECT auth.register_cognito_principal($1, $2)", [subject, subject]);
      await executor.query("SELECT auth.bind_provider_identity('google', $1, $2)", [subject, subject]);
    });
    const before = await ownerPool.query("SELECT user_id FROM org.user_settings WHERE user_id = $1", [subject]);
    assert.equal(before.rowCount, 0);
    assert.deepEqual(await readMappedUserIds(ownerPool, subject), []);
    const guest = await createGuestSession(null, null);
    userIds.push(guest.userId);
    workspaceIds.push(guest.workspaceId);
    assert.equal((await prepareGuestUpgrade(guest.guestToken, subject, null)).mode, "bound");
    const complete = await completeGuestUpgrade(guest.guestToken, subject, { type: "existing", workspaceId: guest.workspaceId }, UPGRADE_CAPABILITIES);
    assert.equal(complete.targetUserId, guest.userId);
    assert.equal((await ensureCognitoUserProfile(subject, null)).userId, guest.userId);
    assert.deepEqual(await readMappedUserIds(ownerPool, subject), [guest.userId]);
  } finally {
    try {
      await removeAccounts(ownerPool, userIds, workspaceIds);
      await ownerPool.query("DELETE FROM auth.cognito_principals WHERE cognito_subject = $1", [subject]);
    } finally { await ownerPool.end(); }
  }
});

test("committed guest merge replays through another proved principal of the same account", async () => {
  const ownerPool = new pg.Pool({ connectionString: requireOwnerDatabaseUrl() });
  const subject = randomUUID();
  const alias = randomUUID();
  const unrelated = randomUUID();
  const userIds: Array<string> = [];
  const workspaceIds: Array<string> = [];
  let guestSessionId: string | null = null;
  try {
    const account = await ensureCognitoUserProfile(subject, null);
    const other = await ensureCognitoUserProfile(unrelated, null);
    userIds.push(account.userId, other.userId);
    if (account.selectedWorkspaceId === null) throw new Error("Expected a target workspace.");
    for (const profile of [account, other]) {
      if (profile.selectedWorkspaceId !== null) workspaceIds.push(profile.selectedWorkspaceId);
    }
    const guest = await createGuestSession("android", null);
    userIds.push(guest.userId);
    workspaceIds.push(guest.workspaceId);
    assert.equal((await prepareGuestUpgrade(guest.guestToken, subject, null)).mode, "merge_required");
    const selection = { type: "existing", workspaceId: account.selectedWorkspaceId } as const;
    const first = await completeGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES);
    guestSessionId = first.guestSessionId;
    await unsafeTransaction(async (executor) => {
      await executor.query("SELECT auth.register_cognito_principal($1, $2)", [alias, alias]);
    });
    await unsafeTransaction(async (executor) => {
      await linkProvedCognitoPrincipalInExecutor(executor, subject, alias);
    });
    const replay = await completeGuestUpgrade(guest.guestToken, alias, selection, UPGRADE_CAPABILITIES);
    assert.equal(replay.outcome, "idempotent_replay");
    assert.equal(replay.targetUserId, first.targetUserId);
    assert.equal(replay.targetWorkspaceId, first.targetWorkspaceId);
    assert.equal(replay.targetSubjectUserId, alias);
    await assert.rejects(completeGuestUpgrade(guest.guestToken, unrelated, selection, UPGRADE_CAPABILITIES), isGuestAuthInvalid);
  } finally {
    try {
      await removeAccounts(ownerPool, userIds, workspaceIds);
      await ownerPool.query("DELETE FROM auth.guest_upgrade_history WHERE source_guest_session_id = $1", [guestSessionId]);
      await ownerPool.query("DELETE FROM auth.cognito_principals WHERE cognito_subject = $1", [alias]);
    } finally { await ownerPool.end(); }
  }
});

type DemoUpgradeFixture = Readonly<{
  ownerPool: pg.Pool;
  guest: Awaited<ReturnType<typeof createGuestSession>>;
  subject: string;
  targetUserId: string;
  targetWorkspaceId: string;
  replicaId: string;
  snapshot: CardSnapshotInput;
  userIds: string[];
  workspaceIds: string[];
}>;

async function withGuestUpgradeFixture(
  createSession: () => Promise<Awaited<ReturnType<typeof createGuestSession>>>,
  callback: (fixture: DemoUpgradeFixture) => Promise<void>,
): Promise<void> {
  const ownerPool = new pg.Pool({ connectionString: requireOwnerDatabaseUrl() });
  const userIds: Array<string> = [];
  const workspaceIds: Array<string> = [];
  try {
    const guest = await createSession();
    userIds.push(guest.userId);
    workspaceIds.push(guest.workspaceId);
    const subject = randomUUID();
    const target = await ensureCognitoUserProfile(subject, null);
    userIds.push(target.userId);
    if (target.selectedWorkspaceId === null) throw new Error("Expected an existing target workspace.");
    workspaceIds.push(target.selectedWorkspaceId);
    if (guest.platform === null) throw new Error("Expected a declared guest platform.");
    const platform = guest.platform;
    const createdAt = new Date().toISOString();
    const snapshot: CardSnapshotInput = {
      cardId: randomUUID(), frontText: "Seed question in its original language", backText: "Seed answer",
      cardType: "basic", tags: ["demo"],
      metadata: {
        version: 1, source: null,
        onboardingDemo: {
          version: 1, frontText: "Seed question in its original language", backText: "Seed answer",
          cardType: "basic", tags: ["demo"], wasEdited: false,
        },
      },
      createdAt, dueAt: null, reps: 0, lapses: 0, fsrsCardState: "new",
      fsrsStepIndex: null, fsrsStability: null, fsrsDifficulty: null,
      fsrsLastReviewedAt: null, fsrsScheduledDays: null, deletedAt: null,
    };
    const replicaId = await unsafeTransaction(async (executor) => {
      const replica = await ensureWorkspaceReplicaInExecutor(executor, {
        workspaceId: guest.workspaceId, userId: guest.userId, installationId: randomUUID(),
        platform, appVersion: "postgres-integration", osName: null, deviceType: null, isAutomation: true,
        isTestDistribution: false,
      });
      await upsertCardSnapshotInExecutor(executor, guest.workspaceId, snapshot, {
        clientUpdatedAt: createdAt, lastModifiedByReplicaId: replica, lastOperationId: randomUUID(),
      });
      return replica;
    });
    await callback({
      ownerPool, guest, subject, targetUserId: target.userId,
      targetWorkspaceId: target.selectedWorkspaceId, replicaId, snapshot, userIds, workspaceIds,
    });
  } finally {
    try {
      await ownerPool.query("DELETE FROM auth.guest_upgrade_history WHERE source_guest_user_id = ANY($1::text[])", [userIds]);
      await removeAccounts(ownerPool, userIds, workspaceIds);
    } finally { await ownerPool.end(); }
  }
}

function withDemoUpgradeFixture(callback: (fixture: DemoUpgradeFixture) => Promise<void>): Promise<void> {
  return withGuestUpgradeFixture(() => createGuestSession("ios", null), callback);
}

async function seedGuestPracticeAndHold({ guest, replicaId, snapshot }: DemoUpgradeFixture) {
  return transactionWithWorkspaceScope(guest, async (executor) => {
    const key = [guest.userId, guest.workspaceId, snapshot.cardId, replicaId];
    const practice = await executor.query<Readonly<{
      attempt_id: string; practice_sequence: string; answered_at_server: Date;
    }>>(
      `INSERT INTO content.practice_answers (user_id, workspace_id, card_id, replica_id, attempt_id,
         session_id, rating, answered_at_client, time_zone, local_date, delay_seconds, shown_early)
       VALUES ($1, $2, $3, $4, gen_random_uuid(), gen_random_uuid(), 0, '2026-03-01T23:30Z', 'Europe/Paris',
         '2026-03-02', 60, true) RETURNING attempt_id, practice_sequence, answered_at_server`, key,
    );
    const hold = await executor.query<{ deferral_id: string }>(
      `INSERT INTO content.review_deferrals (user_id, workspace_id, card_id, last_modified_by_replica_id,
         last_operation_id, observed_fsrs_last_reviewed_at, observed_maintenance_revision, client_updated_at, deferred_until)
       SELECT $1, workspace_id, card_id, $4, gen_random_uuid(), fsrs_last_reviewed_at, maintenance_revision,
         '2040-01-01T01:00Z', '2040-01-01T03:00Z' FROM content.cards WHERE workspace_id=$2 AND card_id=$3
       RETURNING deferral_id`, key,
    );
    return { ...practice.rows[0], ...hold.rows[0] };
  });
}

test("guest merge remaps private practice and holds to a writable destination replica exactly once", async () => {
  await withDemoUpgradeFixture(async (fixture) => {
    const { guest, ownerPool, replicaId, snapshot, subject, targetUserId, targetWorkspaceId } = fixture;
    await ownerPool.query("UPDATE content.cards SET maintenance_revision=4 WHERE card_id=$1", [snapshot.cardId]);
    await ownerPool.query("UPDATE org.user_settings SET practice_again_seconds=120 WHERE user_id=$1", [guest.userId]);
    const saved = await seedGuestPracticeAndHold(fixture);
    const selection = { type: "existing", workspaceId: targetWorkspaceId } as const;
    const completion = await completeGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES);
    assert.equal(completion.workspace.workspaceId, targetWorkspaceId);
    const replay = await completeGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES);
    assert.equal(replay.outcome, "idempotent_replay");
    const aliases = await ownerPool.query<{ replica_id: string }>(
      `SELECT replica.replica_id FROM auth.guest_replica_aliases AS mapping
       JOIN sync.workspace_replicas AS replica ON replica.replica_id = mapping.target_replica_id
       WHERE mapping.source_guest_replica_id = $1 AND replica.user_id = $2 AND replica.workspace_id = $3`,
      [replicaId, targetUserId, targetWorkspaceId],
    );
    assert.equal(aliases.rowCount, 1);
    const mapped = aliases.rows[0].replica_id;
    assert.notEqual(mapped, replicaId);
    assert.equal((await ownerPool.query("SELECT 1 FROM sync.workspace_replicas WHERE replica_id=$1", [replicaId])).rowCount, 0);
    const scope = { userId: targetUserId, workspaceId: targetWorkspaceId };
    await transactionWithWorkspaceScope(scope, async (executor) => {
      const attempts = await executor.query(
        `SELECT attempt_id, replica_id, answered_at_client, answered_at_server, practice_sequence > $1 AS refreshed
         FROM content.practice_answers WHERE card_id=$2`, [saved.practice_sequence, snapshot.cardId],
      );
      assert.deepEqual(attempts.rows, [{
        attempt_id: saved.attempt_id, replica_id: mapped, answered_at_client: new Date("2026-03-01T23:30Z"),
        answered_at_server: saved.answered_at_server, refreshed: true,
      }]);
      const holds = await executor.query(
        `SELECT hold.deferral_id <> $1 AS fresh, hold.deferred_until, hold.last_modified_by_replica_id,
           hold.observed_maintenance_revision = card.maintenance_revision AS valid_basis, change.replica_id
         FROM content.review_deferrals AS hold JOIN content.cards AS card USING (workspace_id, card_id)
         JOIN sync.hot_changes AS change ON change.workspace_id=hold.workspace_id
           AND change.entity_type='review_deferral' AND change.entity_id=hold.deferral_id::text
         WHERE hold.card_id=$2`, [saved.deferral_id, snapshot.cardId],
      );
      assert.deepEqual(holds.rows, [{
        fresh: true, deferred_until: new Date("2040-01-01T03:00Z"), last_modified_by_replica_id: mapped,
        valid_basis: true, replica_id: mapped,
      }]);
      assert.equal((await executor.query(`UPDATE content.review_deferrals SET deferred_until=NULL, deleted_at=now(),
        last_modified_by_replica_id=$1, last_operation_id=gen_random_uuid() WHERE card_id=$2`, [mapped, snapshot.cardId])).rowCount, 1);
    });
    assert.deepEqual((await ownerPool.query(`SELECT reviewed_by_user_id, local_date::text, review_count, practice_count
      FROM progress.user_active_review_days WHERE reviewed_by_user_id = ANY($1::text[])`, [[guest.userId, targetUserId]])).rows,
    [{ reviewed_by_user_id: targetUserId, local_date: "2026-03-02", review_count: 0, practice_count: 1 }]);
    assert.equal((await ownerPool.query("SELECT 1 FROM community.public_review_activity_facts WHERE reviewed_by_user_id=$1",
      [targetUserId])).rowCount, 0);
    assert.equal((await ownerPool.query("SELECT practice_again_seconds FROM org.user_settings WHERE user_id=$1",
      [targetUserId])).rows[0].practice_again_seconds, 60);
  });
});

test("guest transfer excludes obsolete holds before rebasing and keeps tag-only revisions in both workspaces", async () => {
  await withDemoUpgradeFixture(async ({ guest, ownerPool, snapshot, subject, targetUserId, targetWorkspaceId, workspaceIds }) => {
    const retainedId = await unsafeTransaction((executor) =>
      createWorkspaceInExecutor(executor, guest.userId, { name: "Retained holds", cause: "explicit" }));
    workspaceIds.push(retainedId);
    const surviving = new Map<string, string>();
    for (const workspaceId of [guest.workspaceId, retainedId]) {
      const replicaId = buildSystemWorkspaceReplicaId(workspaceId, "workspace_seed", "workspace-seed");
      const reactivated = randomUUID();
      const reset = randomUUID();
      const tagged = randomUUID();
      surviving.set(workspaceId === retainedId ? retainedId : targetWorkspaceId, tagged);
      await transactionWithWorkspaceScope({ userId: guest.userId, workspaceId }, async (executor) => {
        const lock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
        for (const cardId of [reactivated, reset, tagged]) {
          await upsertCardSnapshotInExecutor(executor, workspaceId, {
            ...snapshot, cardId, metadata: { version: 1, source: null }, tags: [],
          }, { clientUpdatedAt: snapshot.createdAt, lastModifiedByReplicaId: replicaId, lastOperationId: randomUUID() });
          const held = await upsertReviewDeferralInExecutor(executor, lock, replicaId, {
            entityId: cardId, operationId: randomUUID(), clientUpdatedAt: "2099-01-01T10:00:00Z",
            payload: { cardId, maintenanceRevision: 0, fsrsLastReviewedAt: null, deferredUntil: "2099-01-01T12:00:00Z" },
          });
          assert.equal(held.status, "applied");
        }
      });
      // The physical guest rows survive changes made outside their owner's RLS scope.
      await ownerPool.query(
        `UPDATE content.cards SET maintenance_revision = 2,
           review_deferral_invalidated_revision = CASE WHEN card_id = $1 THEN 0 ELSE 1 END,
           maintenance_reset_at = CASE WHEN card_id = $2 THEN now() END,
           maintenance_tag_removals = '{"tag":2}'
         WHERE card_id IN ($1, $2, $3)`, [tagged, reset, reactivated],
      );
    }
    await completeGuestUpgrade(guest.guestToken, subject, { type: "existing", workspaceId: targetWorkspaceId }, UPGRADE_CAPABILITIES);
    for (const [workspaceId, cardId] of surviving) {
      await transactionWithWorkspaceScope({ userId: targetUserId, workspaceId }, async (executor) => {
        assert.deepEqual((await executor.query(
          "SELECT card_id FROM content.review_deferrals WHERE workspace_id = $1 AND deleted_at IS NULL", [workspaceId],
        )).rows, [{ card_id: cardId }]);
        assert.equal((await executor.query(
          "SELECT 1 FROM content.cards WHERE workspace_id = $1 AND deleted_at IS NULL", [workspaceId],
        )).rowCount, workspaceId === retainedId ? 3 : 4);
      });
    }
  });
});

for (const scenario of ["selected", "retained", "shared"] as const) {
  test(`guest transfer after an expired Later and grade in a ${scenario} workspace`, async () => {
    await withDemoUpgradeFixture(async ({ guest, ownerPool, subject, targetUserId, targetWorkspaceId, workspaceIds }) => {
      const workspaceId = scenario === "selected" ? guest.workspaceId : await unsafeTransaction((executor) =>
        createWorkspaceInExecutor(executor, guest.userId, { name: "Study history", cause: "explicit" }));
      if (workspaceId !== guest.workspaceId) workspaceIds.push(workspaceId);
      const source = { workspaceId, userId: guest.userId };
      const target = { workspaceId: scenario === "selected" ? targetWorkspaceId : workspaceId, userId: targetUserId };
      const device = studyDevice();
      const destination = studyDevice();
      const cardId = randomUUID();
      const now = Date.now();
      const at = (seconds: number) => new Date(now + seconds * 1000).toISOString();
      const expired = studyAction(at(-600), {
        version: 1, kind: "review_later", cardId, filter: { kind: "allCards" },
        maintenanceRevision: 0, fsrsLastReviewedAt: null, deferredUntil: at(-500),
      });
      const grade = review(cardId, at(-400), 2, newSchedule);
      await apply(source, device, [{
        entityType: "card", action: "upsert", operationId: randomUUID(), entityId: cardId, clientUpdatedAt: at(-700),
        payload: { ...newSchedule, cardId, createdAt: at(-700), frontText: "A", backText: "B", tags: [], deletedAt: null },
      }, expired, grade]);
      const competing = studyAction(at(-300), {
        ...expired.payload, maintenanceRevision: 1, fsrsLastReviewedAt: grade.clientUpdatedAt, deferredUntil: at(3600),
      });
      if (scenario === "shared") {
        await ownerPool.query("INSERT INTO org.workspace_memberships(workspace_id, user_id, role) VALUES ($1, $2, 'member')",
          [workspaceId, targetUserId]);
        await apply(target, destination, [competing]);
      }
      await completeGuestUpgrade(guest.guestToken, subject, { type: "existing", workspaceId: targetWorkspaceId }, UPGRADE_CAPABILITIES);
      const page = await pull(target, destination, 0, 0, 20);
      const hold = page.changes.find((row) => row.entityType === "review_deferral");
      const schedule = async () => studyScheduleSchema.parse(await getCard(targetUserId, target.workspaceId, cardId));
      if (scenario === "shared") {
        assert.deepEqual(page.study.stack.map((row) => row.actionId), [competing.operationId]);
        assert.equal(hold?.payload.lastOperationId, competing.operationId);
        assert.equal(hold.payload.deferredUntil, competing.payload.deferredUntil);
        const [rejected] = await push(target, destination, [undo(grade)]);
        assert.equal(rejected.status, "rejected");
        assert.match(rejected.error!, /invalidated by external_hold/);
        assert.deepEqual(await schedule(), grade.payload.afterSchedule);
        await apply(target, destination, [undo(competing)]);
        return;
      }
      assert.deepEqual(page.study.stack.map((row) => row.actionId), [grade.operationId, expired.operationId]);
      assert.equal(hold?.payload.lastOperationId, grade.operationId);
      assert.equal(hold.payload.fsrsLastReviewedAt, null);
      assert.equal(hold.payload.maintenanceRevision, 0);
      assert.equal(hold.payload.deferredUntil, null);
      await apply(target, destination, [undo(grade)]);
      assert.deepEqual(await schedule(), newSchedule);
      const restored = await pull(target, destination, page.nextHotChangeId, page.study.nextCancellationSequenceId, 20);
      assert.deepEqual(restored.study.cancellations.map((row) => row.actionId), [grade.operationId]);
      assert.equal(restored.changes.find((row) => row.entityType === "review_deferral")?.payload.deferredUntil, null);
      assert.deepEqual(restored.study.stack.map((row) => [row.position, row.actionId]), [[2, expired.operationId]]);
      await apply(target, destination, [undo(expired)]);
      const final = await pull(target, destination, 0, 0, 20);
      assert.deepEqual(final.study.stack, []);
      assert.deepEqual(final.study.cancellations.map((row) => row.actionId), [grade.operationId, expired.operationId]);
      assert.equal((await loadUserProgressSummary({ userId: targetUserId, timeZone: "UTC" })).summary.activeReviewDays, 0);
    });
  });
}

for (const scenario of ["stale clear", "stale hold", "current hold"] as const) {
  test(`account transfer reconciles grades without a personal hold against a destination ${scenario}`, async () => {
    await withDemoUpgradeFixture(async ({ guest, ownerPool, snapshot, subject, targetUserId, targetWorkspaceId, userIds }) => {
      const { cardId } = snapshot;
      const now = Date.now();
      const at = (seconds: number) => new Date(now + seconds * 1000).toISOString();
      const later = studyAction(at(-700), {
        version: 1, kind: "review_later", cardId, filter: { kind: "allCards" },
        maintenanceRevision: 0, fsrsLastReviewedAt: null, deferredUntil: at(scenario === "stale clear" ? -600 : 3600),
      });
      const guestGrade = review(cardId, at(-500), 2, newSchedule);
      await apply(guest, studyDevice(), scenario === "stale clear" ? [later, guestGrade] : [later]);
      await completeGuestUpgrade(guest.guestToken, subject, { type: "existing", workspaceId: targetWorkspaceId }, UPGRADE_CAPABILITIES);

      const target = { workspaceId: targetWorkspaceId, userId: targetUserId };
      const member = { workspaceId: targetWorkspaceId, userId: randomUUID() };
      userIds.push(member.userId);
      await ownerPool.query("INSERT INTO org.user_settings(user_id) VALUES ($1)", [member.userId]);
      await ownerPool.query("INSERT INTO org.workspace_memberships(workspace_id, user_id, role) VALUES ($1, $2, 'member')",
        [targetWorkspaceId, member.userId]);
      const device = studyDevice();
      const destination = studyDevice();
      const schedule = async () => studyScheduleSchema.parse(await getCard(targetUserId, targetWorkspaceId, cardId));
      const before = await schedule();
      const revision = scenario === "stale clear" ? 1 : 0;
      const practice = practiceRating(cardId, at(-400), 2);
      const first = review(cardId, at(-300), 2, before);
      const second = review(cardId, at(-200), 2, first.payload.afterSchedule);
      await apply(member, device, [
        practice, { ...first, payload: { ...first.payload, maintenanceRevision: revision } },
        { ...second, payload: { ...second.payload, maintenanceRevision: revision + 1 } },
      ]);
      const competing = studyAction(at(-100), {
        ...later.payload, maintenanceRevision: revision + 2, fsrsLastReviewedAt: second.clientUpdatedAt, deferredUntil: at(7200),
      });
      if (scenario === "current hold") await apply(target, destination, [competing]);
      const prior = await pull(target, destination, 0, 0, 50);
      const priorHold = prior.changes.find((row) => row.entityType === "review_deferral");
      assert.ok(priorHold);
      await ownerPool.query("SELECT community.transfer_account_community($1, $2)", [member.userId, targetUserId]);
      const page = await pull(target, destination, 0, 0, 50);
      const hold = page.changes.find((row) => row.entityType === "review_deferral");
      assert.equal(hold?.entityId, priorHold.entityId);
      if (scenario === "current hold") {
        assert.deepEqual(page.study.stack.map((row) => row.actionId), [competing.operationId, practice.operationId]);
        assert.equal(hold?.payload.lastOperationId, competing.operationId);
        assert.equal(hold.payload.deferredUntil, competing.payload.deferredUntil);
        const [rejected] = await push(target, destination, [undo(second)]);
        assert.equal(rejected.status, "rejected");
        assert.match(rejected.error!, /invalidated by external_hold/);
        await apply(target, destination, [undo(competing), undo(practice)]);
        assert.deepEqual(await schedule(), second.payload.afterSchedule);
      } else {
        assert.deepEqual(page.study.stack.map((row) => row.actionId), [second.operationId, first.operationId, practice.operationId]);
        assert.equal(hold.payload.lastOperationId, second.operationId);
        assert.equal(hold.payload.deferredUntil, null);
        assert.ok(hold.payload.clientUpdatedAt > priorHold.payload.clientUpdatedAt);
        await apply(target, destination, [undo(second)]);
        assert.deepEqual(await schedule(), first.payload.afterSchedule);
        await apply(target, destination, [undo(first), undo(practice)]);
        assert.deepEqual(await schedule(), before);
      }
      const restored = await pull(target, destination, page.nextHotChangeId, page.study.nextCancellationSequenceId, 50);
      assert.equal(restored.changes.find((row) => row.entityType === "review_deferral")?.payload.deferredUntil, null);
      assert.deepEqual(restored.study.stack, []);
    });
  });
}

test("guest transfers compare holds and clears by current basis and original tap time", async () => {
  await withDemoUpgradeFixture(async (fixture) => {
    const { guest, ownerPool, snapshot, subject, targetUserId, targetWorkspaceId, workspaceIds } = fixture;
    const workspaceId = await unsafeTransaction((executor) =>
      createWorkspaceInExecutor(executor, guest.userId, { name: "Shared holds", cause: "explicit" }));
    workspaceIds.push(workspaceId);
    await ownerPool.query("INSERT INTO org.workspace_memberships(workspace_id, user_id, role) VALUES ($1, $2, 'member')",
      [workspaceId, targetUserId]);
    const selected = { userId: guest.userId, workspaceId: guest.workspaceId, replicaId: fixture.replicaId };
    const retained = {
      userId: guest.userId, workspaceId,
      replicaId: buildSystemWorkspaceReplicaId(workspaceId, "workspace_seed", "workspace-seed"),
    };
    const member = {
      userId: targetUserId, workspaceId,
      replicaId: await unsafeTransaction((executor) => ensureWorkspaceReplicaInExecutor(executor, {
        workspaceId, userId: targetUserId, installationId: randomUUID(), platform: "web", appVersion: null,
        osName: null, deviceType: null, isAutomation: true, isTestDistribution: false,
      })),
    };
    type Actor = Readonly<{ userId: string; workspaceId: string; replicaId: string }>;
    const addCard = async (actor: Actor) => {
      const cardId = randomUUID();
      await transactionWithWorkspaceScope(actor, (executor) => upsertCardSnapshotInExecutor(executor, actor.workspaceId,
        { ...snapshot, cardId, metadata: { version: 1, source: null }, tags: [] },
        { clientUpdatedAt: snapshot.createdAt, lastModifiedByReplicaId: actor.replicaId, lastOperationId: randomUUID() }));
      return cardId;
    };
    const fast = "2099-01-01T10:00:00.000Z";
    const corrected = "2030-01-01T10:00:00.000Z";
    const newer = "2030-01-01T10:01:00.000Z";
    const tap = async (actor: Actor, cardId: string, maintenanceRevision: number, clientUpdatedAt: string) => {
      const operationId = randomUUID();
      const deferredUntil = new Date(Date.parse(clientUpdatedAt) + 7_200_000).toISOString();
      const result = await transactionWithWorkspaceScope(actor, async (executor) => {
        const lock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, actor.workspaceId);
        return upsertReviewDeferralInExecutor(executor, lock, actor.replicaId, {
          entityId: cardId, operationId, clientUpdatedAt,
          payload: { cardId, maintenanceRevision, fsrsLastReviewedAt: null, deferredUntil },
        });
      });
      assert.equal(result.status, "applied");
      return { ...result, operationId };
    };
    const invalidate = async (actor: Actor, cardId: string) => {
      for (const status of ["suspended", "active"] as const) {
        await updateCard(actor.userId, actor.workspaceId, cardId, { status }, {
          clientUpdatedAt: new Date().toISOString(), lastModifiedByReplicaId: actor.replicaId, lastOperationId: randomUUID(),
        });
      }
    };
    const seedCurrentRows = async (actor: Actor) => {
      const held = await addCard(actor);
      await tap(actor, held, 0, fast);
      await invalidate(actor, held);
      const current = await tap(actor, held, 1, corrected);
      const cleared = await addCard(actor);
      await tap(actor, cleared, 0, corrected);
      const clearId = randomUUID();
      await transactionWithWorkspaceScope(actor, async (executor) => {
        const lock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, actor.workspaceId);
        assert.equal(await clearReviewDeferralsInExecutor(executor, lock, [cleared], {
          clientUpdatedAt: newer, lastModifiedByReplicaId: actor.replicaId, lastOperationId: clearId,
        }), 1);
      });
      return { held, current, cleared, clearId };
    };
    const staleSelected = snapshot.cardId;
    await tap(selected, staleSelected, 0, fast);
    await invalidate(selected, staleSelected);
    const selectedRows = await seedCurrentRows(selected);
    const retainedRows = await seedCurrentRows(retained);
    const prior = await tap(member, retainedRows.cleared, 0, corrected);

    const staleGuest = await addCard(retained);
    await tap(retained, staleGuest, 0, fast);
    await invalidate(retained, staleGuest);
    const currentMember = await tap(member, staleGuest, 1, corrected);
    const staleMember = await addCard(retained);
    const oldMember = await tap(member, staleMember, 0, fast);
    await invalidate(member, staleMember);
    const currentGuest = await tap(retained, staleMember, 1, corrected);
    const virtualClear = await addCard(retained);
    const former = await tap(member, virtualClear, 0, fast);
    await invalidate(retained, virtualClear);
    const fresh = await tap(retained, virtualClear, 1, corrected);

    const guestAhead = await addCard(retained);
    await tap(retained, guestAhead, 0, fast);
    await invalidate(retained, guestAhead);
    await tap(retained, guestAhead, 1, corrected);
    const laterMember = await tap(member, guestAhead, 1, newer);
    const memberAhead = await addCard(retained);
    await tap(member, memberAhead, 0, fast);
    await invalidate(member, memberAhead);
    const earlierMember = await tap(member, memberAhead, 1, corrected);
    const laterGuest = await tap(retained, memberAhead, 1, newer);

    await completeGuestUpgrade(guest.guestToken, subject, { type: "existing", workspaceId: targetWorkspaceId }, UPGRADE_CAPABILITIES);
    const read = async (id: string, cardId: string) => transactionWithWorkspaceScope(
      { userId: targetUserId, workspaceId: id }, async (executor) => (await executor.query<{
        deferral_id: string; last_operation_id: string; published: Date; authored: Date; cleared: boolean; change_id: string;
      }>(`SELECT hold.deferral_id, hold.last_operation_id, hold.client_updated_at AS published,
          change.client_updated_at AS authored, hold.deleted_at IS NOT NULL AS cleared, change.change_id
        FROM content.review_deferrals AS hold JOIN sync.hot_changes AS change USING (workspace_id)
        WHERE hold.workspace_id = $1 AND hold.card_id = $2 AND change.entity_type = 'review_deferral'
          AND change.entity_id = hold.deferral_id::text AND change.operation_id = hold.last_operation_id
          AND change.replica_id = hold.last_modified_by_replica_id ORDER BY change.change_id DESC LIMIT 1`,
      [id, cardId])).rows[0],
    );
    const destination = {
      userId: targetUserId, workspaceId: targetWorkspaceId,
      replicaId: buildSystemWorkspaceReplicaId(targetWorkspaceId, "workspace_seed", "workspace-seed"),
    };
    assert.equal(await read(targetWorkspaceId, staleSelected), undefined);
    await tap(destination, staleSelected, 0, corrected);
    for (const [actor, rows, revision] of [[destination, selectedRows, 0], [member, retainedRows, 1]] as const) {
      const transferred = await read(actor.workspaceId, rows.held);
      assert.notEqual(transferred.deferral_id, rows.current.deferralId);
      assert.equal(transferred.last_operation_id, rows.current.operationId);
      assert.equal(transferred.authored.toISOString(), corrected);
      assert.ok(transferred.published > new Date(fast));
      await tap(actor, rows.held, revision, newer);
      assert.ok((await read(actor.workspaceId, rows.held)).published > transferred.published);
      const clear = await read(actor.workspaceId, rows.cleared);
      assert.equal(clear.last_operation_id, rows.clearId);
      assert.equal(clear.cleared, true);
    }
    assert.equal((await read(workspaceId, retainedRows.cleared)).deferral_id, prior.deferralId);

    for (const [cardId, winner] of [[staleGuest, currentMember], [guestAhead, laterMember]] as const) {
      const unchanged = await read(workspaceId, cardId);
      assert.equal(unchanged.last_operation_id, winner.operationId);
      assert.equal(Number(unchanged.change_id), winner.resultingHotChangeId);
    }
    for (const [cardId, previous, winner, authored] of [
      [staleMember, oldMember, currentGuest, corrected], [virtualClear, former, fresh, corrected],
      [memberAhead, earlierMember, laterGuest, newer],
    ] as const) {
      const moved = await read(workspaceId, cardId);
      assert.equal(moved.deferral_id, previous.deferralId);
      assert.equal(moved.last_operation_id, winner.operationId);
      assert.equal(moved.authored.toISOString(), authored);
      assert.equal(moved.cleared, false);
      assert.ok(moved.published.getTime() > Date.parse(fast) + 1);
      assert.ok(Number(moved.change_id) > winner.resultingHotChangeId);
      await tap(member, cardId, 1, "2030-01-01T10:02:00.000Z");
      assert.ok((await read(workspaceId, cardId)).published > moved.published);
    }
  });
});

test("guest linking respects the destination reset and carries the latest genuine addition", async (t) => {
  const cases = [
    { label: "only an addition before reset", reset: true, additions: [-1_000], expected: false },
    { label: "an addition after reset followed by an older sync", reset: true, additions: [1_000, -1_000], expected: true },
    { label: "undated completion after a destination reset", reset: true, additions: [], expected: false },
    { label: "undated completion on a destination without a reset", reset: false, additions: [], expected: true },
  ] as const;
  for (const { label, reset, additions, expected } of cases) {
    await t.test(label, async () => {
      await withDemoUpgradeFixture(async ({ ownerPool, guest, subject, targetUserId, targetWorkspaceId, snapshot }) => {
        const { sessionId } = await authenticateGuestSession(guest.guestToken);
        assert.deepEqual(await initializeGuestCardAdditionOnboarding(
          guest.userId, sessionId, guest.guestToken, { completed: true, resetAt: null },
        ), { firstCardAdditionOnboardingCompleted: true, firstCardAdditionOnboardingResetAt: null });
        if (reset) {
          await updateAccountPreferences(
            targetUserId, parseAccountPreferencesInput({ firstCardAdditionOnboardingCompleted: false }),
          );
        }
        const { rows } = await ownerPool.query<{ reset_at: Date | null }>(
          "SELECT reset_at FROM org.card_addition_onboarding WHERE user_id = $1", [targetUserId],
        );
        const cutoff = rows[0].reset_at;
        const installationId = randomUUID();
        for (const offset of additions) {
          assert.ok(cutoff);
          const cardId = randomUUID();
          const result = await processSyncPush(guest.workspaceId, guest.userId, parseSyncPushInput({
            installationId,
            platform: "ios",
            operations: [{
              operationId: randomUUID(),
              entityType: "card",
              entityId: cardId,
              action: "upsert",
              clientUpdatedAt: new Date(cutoff.getTime() + 2_000).toISOString(),
              payload: {
                ...snapshot,
                cardId,
                createdAt: new Date(cutoff.getTime() + offset).toISOString(),
                metadata: { version: 1, source: null, creationKind: "user_added" },
              },
            }],
          }));
          assert.equal(result.operations[0]?.status, "applied");
        }
        assert.equal((await prepareGuestUpgrade(guest.guestToken, subject, null)).mode, "merge_required");
        await completeGuestUpgrade(
          guest.guestToken, subject, { type: "existing", workspaceId: targetWorkspaceId }, UPGRADE_CAPABILITIES,
        );
        assert.equal((await ensureCognitoUserProfile(subject, null)).preferences.firstCardAdditionOnboardingCompleted, expected);
      });
    });
  }
});

test("guest linking carries the qualifying server addition ahead of an ineligible client timestamp", async () => {
  await withDemoUpgradeFixture(async ({ ownerPool, guest, subject, targetUserId, targetWorkspaceId, replicaId, snapshot }) => {
    const { sessionId } = await authenticateGuestSession(guest.guestToken);
    const offlineReset = Date.now() + 120_000;
    const resetAt = new Date(offlineReset).toISOString();
    const oldCreation = new Date(offlineReset - 1).toISOString();
    assert.deepEqual(await initializeGuestCardAdditionOnboarding(
      guest.userId, sessionId, guest.guestToken, { completed: false, resetAt },
    ), { firstCardAdditionOnboardingCompleted: false, firstCardAdditionOnboardingResetAt: resetAt.replace("Z", "000Z") });
    const cardId = randomUUID();
    const replay = await processSyncPush(guest.workspaceId, guest.userId, parseSyncPushInput({
      installationId: randomUUID(),
      platform: "ios",
      operations: [{
        operationId: randomUUID(), entityType: "card", entityId: cardId, action: "upsert",
        clientUpdatedAt: new Date().toISOString(),
        payload: { ...snapshot, cardId, createdAt: oldCreation, metadata: { version: 1, source: null, creationKind: "user_added" } },
      }],
    }));
    assert.equal(replay.operations[0]?.status, "applied");
    await createCards(guest.userId, guest.workspaceId, [{
      input: { frontText: "New server-authored prompt", backText: "Answer", tags: [] },
      metadata: {
        lastModifiedByReplicaId: replicaId, clientUpdatedAt: new Date().toISOString(), lastOperationId: randomUUID(),
      },
    }], null);
    await updateAccountPreferences(
      targetUserId, parseAccountPreferencesInput({ firstCardAdditionOnboardingCompleted: false }),
    );
    const { rows } = await ownerPool.query(
      `SELECT source.completed, source.last_added_at < target.reset_at AS before_target_reset,
          target.reset_at < $3::timestamptz AS target_precedes_old_creation
       FROM org.card_addition_onboarding AS source, org.card_addition_onboarding AS target
       WHERE source.user_id = $1 AND target.user_id = $2`,
      [guest.userId, targetUserId, oldCreation],
    );
    assert.deepEqual(rows[0], { completed: true, before_target_reset: true, target_precedes_old_creation: true });

    assert.equal((await prepareGuestUpgrade(guest.guestToken, subject, null)).mode, "merge_required");
    await completeGuestUpgrade(
      guest.guestToken, subject, { type: "existing", workspaceId: targetWorkspaceId }, UPGRADE_CAPABILITIES,
    );
    assert.equal((await ensureCognitoUserProfile(subject, null)).preferences.firstCardAdditionOnboardingCompleted, false);
  });
});

function createEmptyChatInFixture(fixture: DemoUpgradeFixture): Promise<string> {
  return unsafeTransaction((executor) => createFreshChatSessionWithExecutor(executor, {
    userId: fixture.guest.userId, workspaceId: fixture.guest.workspaceId,
  }, undefined, null));
}

async function reviewDemoInFixture(fixture: DemoUpgradeFixture): Promise<string> {
  const reviewEventId = randomUUID();
  const reviewedAt = new Date(Date.now() + 1_000).toISOString();
  await submitReview(fixture.guest.userId, fixture.guest.workspaceId, fixture.replicaId, {
    cardId: fixture.snapshot.cardId, rating: 0, reviewedAtClient: reviewedAt,
    reviewedTimeZone: "Europe/Paris", reviewEventId, clientEventId: randomUUID(),
  }, { clientUpdatedAt: reviewedAt, lastModifiedByReplicaId: fixture.replicaId, lastOperationId: randomUUID() });
  return reviewEventId;
}

test("demo-only completion atomically disposes a reviewed demo, preserves the target scheduler and replays its original destination", async () => {
  await withDemoUpgradeFixture(async (fixture) => {
    const { ownerPool, guest, subject, targetWorkspaceId, snapshot } = fixture;
    const reviewEventId = await reviewDemoInFixture(fixture);
    await ownerPool.query(
      "UPDATE org.workspaces SET fsrs_desired_retention = 0.8, fsrs_client_updated_at = '2099-01-01' WHERE workspace_id = $1",
      [guest.workspaceId],
    );
    const schedulerBefore = await ownerPool.query("SELECT row_to_json(workspace) AS workspace FROM org.workspaces workspace WHERE workspace_id = $1", [targetWorkspaceId]);
    const preparation = await prepareGuestUpgrade(guest.guestToken, subject, null);
    assert.deepEqual(preparation, { mode: "merge_required", demoOnlyDestinationWorkspaceId: targetWorkspaceId });
    const selection = { type: "existing", workspaceId: targetWorkspaceId, discardDemoOnly: true } as const;
    const first = await completeGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES);
    assert.deepEqual(first.droppedEntities, {
      cardIds: [snapshot.cardId], deckIds: [], reviewEventIds: [reviewEventId], mediaAssetIds: [],
    });
    assert.deepEqual(await readGuestAccountState(ownerPool, guest.userId, guest.workspaceId), {
      userSettingsRows: 0, workspaceRows: 0, liveGuestSessionRows: 0,
    });
    const remains = await ownerPool.query(
      "SELECT (SELECT count(*)::int FROM content.cards WHERE card_id = $1) AS cards, (SELECT count(*)::int FROM content.review_events WHERE review_event_id = $2) AS reviews, (SELECT count(*)::int FROM community.public_review_activity_facts WHERE review_event_id = $2) AS facts",
      [snapshot.cardId, reviewEventId],
    );
    assert.deepEqual(remains.rows[0], { cards: 0, reviews: 0, facts: 0 });
    assert.deepEqual((await ownerPool.query("SELECT row_to_json(workspace) AS workspace FROM org.workspaces workspace WHERE workspace_id = $1", [targetWorkspaceId])).rows, schedulerBefore.rows);
    await ownerPool.query("UPDATE org.user_settings SET workspace_id = NULL WHERE user_id = $1", [fixture.targetUserId]);
    assert.deepEqual(await prepareGuestUpgrade(guest.guestToken, subject, null), preparation);
    const replay = await completeGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES);
    assert.equal(replay.outcome, "idempotent_replay");
    assert.deepEqual(replay.droppedEntities, first.droppedEntities);
    await assert.rejects(
      completeGuestUpgrade(guest.guestToken, subject, { ...selection, workspaceId: randomUUID() }, UPGRADE_CAPABILITIES),
      (error: unknown) => error instanceof HttpError && error.code === "GUEST_UPGRADE_SELECTION_MISMATCH",
    );
  });
});

test("demo-only runtime eligibility retains the selected suppressed starter beside a visible workspace", async () => {
  await withDemoUpgradeFixture(async (fixture) => {
    const { ownerPool, guest, subject, targetUserId, targetWorkspaceId, snapshot } = fixture;
    await reviewDemoInFixture(fixture);
    const sessionId = await createEmptyChatInFixture(fixture);
    const otherWorkspaceId = await unsafeTransaction((executor) =>
      createWorkspaceInExecutor(executor, targetUserId, { name: "Other workspace", cause: "explicit" }));
    try {
      await ownerPool.query("UPDATE org.workspaces SET starter_suppressed_at = now() WHERE workspace_id = $1", [targetWorkspaceId]);
      const backend = new pg.Client({ connectionString: requireOwnerDatabaseUrl() });
      await backend.connect();
      try {
        await backend.query("BEGIN");
        await backend.query("SET LOCAL ROLE backend_app");
        assert.equal((await backend.query<{ current_user: string }>("SELECT current_user")).rows[0]?.current_user, "backend_app");
        const executor: DatabaseExecutor = { query: (text, params) => backend.query(text, [...params]) };
        await applyWorkspaceDatabaseScopeInExecutor(executor, { userId: guest.userId, workspaceId: guest.workspaceId });
        assert.equal((await loadGuestDemoOnlyCardInExecutor(executor, guest.userId, guest.workspaceId))?.cardId, snapshot.cardId);
        await backend.query(
          `INSERT INTO ai.chat_items (session_id, item_kind, state, payload)
           VALUES ($1, 'message', 'completed', '{"role":"user","content":[{"type":"text","text":"My question"}]}')`,
          [sessionId],
        );
        assert.equal(await loadGuestDemoOnlyCardInExecutor(executor, guest.userId, guest.workspaceId), null);
        assert.equal(await loadDemoOnlyDestinationWorkspaceIdInExecutor(executor, targetUserId), targetWorkspaceId);
        assert.deepEqual((await backend.query<{ workspace_id: string }>("SELECT workspace_id FROM org.visible_workspace_ids(NULL)")).rows,
          [{ workspace_id: otherWorkspaceId }]);
      } finally {
        try { await backend.query("ROLLBACK"); }
        finally { await backend.end(); }
      }
      assert.deepEqual(await prepareGuestUpgrade(guest.guestToken, subject, null), {
        mode: "merge_required", demoOnlyDestinationWorkspaceId: targetWorkspaceId,
      });
      const completed = await completeGuestUpgrade(guest.guestToken, subject, {
        type: "existing", workspaceId: targetWorkspaceId, discardDemoOnly: true,
      }, UPGRADE_CAPABILITIES);
      assert.equal(completed.targetWorkspaceId, targetWorkspaceId);
      assert.equal((await ownerPool.query<{ workspace_id: string }>(
        "SELECT workspace_id FROM org.user_settings WHERE user_id = $1", [targetUserId],
      )).rows[0]?.workspace_id, targetWorkspaceId);
    } finally {
      await ownerPool.query("DELETE FROM org.workspaces WHERE workspace_id = $1", [otherWorkspaceId]);
    }
  });
});

test("demo-only qualification preserves chat content, files, authored history and active work", async () => {
  const sessionChanges = [
    ["running", "status = 'running'"], ["interrupted", "status = 'interrupted'"],
    ["active run", "active_run_id = gen_random_uuid()"], ["heartbeat", "active_run_heartbeat_at = now()"],
    ["title", "title = 'My chat'"], ["archived", "archived_at = now()"],
    ["invalidated content", "main_content_invalidation_version = 1"],
  ] as const;
  for (const variant of [...sessionChanges.map(([label]) => label), "message", "file", "queued run", "completed run"]) {
    await withDemoUpgradeFixture(async (fixture) => {
      const { ownerPool, guest, subject, targetWorkspaceId } = fixture;
      const sessionId = await createEmptyChatInFixture(fixture);
      const selection = { type: "existing", workspaceId: targetWorkspaceId, discardDemoOnly: true } as const;
      assert.equal((await prepareGuestUpgrade(guest.guestToken, subject, null)).demoOnlyDestinationWorkspaceId, targetWorkspaceId);
      const sessionChange = sessionChanges.find(([label]) => label === variant);
      if (sessionChange !== undefined) {
        await ownerPool.query(`UPDATE ai.chat_sessions SET ${sessionChange[1]} WHERE session_id = $1`, [sessionId]);
      } else if (variant === "file") {
        await ownerPool.query(
          `INSERT INTO ai.chat_files (file_id, session_id, user_id, workspace_id, path, origin, media_type, size_bytes, sha256, s3_key)
           VALUES ($1, $2, $3, $4, '/files/notes.txt', 'attachment', 'text/plain', 1, repeat('a', 64), $5)`,
          [randomUUID(), sessionId, guest.userId, guest.workspaceId, `postgres-integration/${randomUUID()}`],
        );
      } else {
        const itemId = randomUUID();
        await ownerPool.query(
          `INSERT INTO ai.chat_items (item_id, session_id, item_kind, state, payload)
           VALUES ($1, $2, 'message', $3, $4::jsonb)`,
          [itemId, sessionId, variant === "queued run" ? "in_progress" : "completed", JSON.stringify({
            role: variant === "message" ? "user" : "assistant",
            content: variant === "queued run" ? [] : [{ type: "text", text: "Saved chat content" }],
          })],
        );
        if (variant !== "message") {
          await ownerPool.query(
            `INSERT INTO ai.chat_runs (session_id, assistant_item_id, status, request_id, model_id, reasoning_effort, timezone, turn_input)
             VALUES ($1, $2, $3, $4, 'gpt-5.6-terra', 'xhigh', 'Europe/Paris', '[]')`,
            [sessionId, itemId, variant === "queued run" ? "queued" : "completed", randomUUID()],
          );
        }
      }
      assert.deepEqual(await prepareGuestUpgrade(guest.guestToken, subject, null), { mode: "merge_required" }, variant);
      await assert.rejects(completeGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES),
        (error: unknown) => error instanceof HttpError && error.code === "GUEST_UPGRADE_DEMO_ONLY_NOT_ELIGIBLE", variant);
      assert.equal((await readGuestAccountState(ownerPool, guest.userId, guest.workspaceId)).liveGuestSessionRows, 1, variant);
      assert.equal((await ownerPool.query("SELECT session_id FROM ai.chat_sessions WHERE session_id = $1", [sessionId])).rowCount, 1, variant);
    });
  }
});

test("demo-only qualification preserves edited, ordinary, invalid, deleted and multiple-card guest content", async () => {
  for (const variant of ["edited", "reverted", "ordinary", "invalid", "deleted", "multiple", "source", "type", "deck"]) {
    await withDemoUpgradeFixture(async ({ ownerPool, guest, subject, targetWorkspaceId, snapshot, replicaId }) => {
      if (variant === "edited") {
        await ownerPool.query("UPDATE content.cards SET back_text = 'Authored answer' WHERE card_id = $1", [snapshot.cardId]);
      } else if (variant === "reverted") {
        await ownerPool.query("UPDATE content.cards SET metadata = jsonb_set(metadata, '{onboardingDemo,wasEdited}', 'true') WHERE card_id = $1", [snapshot.cardId]);
      } else if (variant === "ordinary") {
        await ownerPool.query("UPDATE content.cards SET metadata = metadata - 'onboardingDemo' WHERE card_id = $1", [snapshot.cardId]);
      } else if (variant === "invalid") {
        await ownerPool.query("UPDATE content.cards SET metadata = jsonb_set(metadata, '{onboardingDemo,version}', '2') WHERE card_id = $1", [snapshot.cardId]);
      } else if (variant === "deleted") {
        await ownerPool.query("UPDATE content.cards SET deleted_at = now() WHERE card_id = $1", [snapshot.cardId]);
      } else if (variant === "multiple") {
        await unsafeTransaction(async (executor) => {
          await applyWorkspaceDatabaseScopeInExecutor(executor, { userId: guest.userId, workspaceId: guest.workspaceId });
          await upsertCardSnapshotInExecutor(executor, guest.workspaceId, {
            ...snapshot, cardId: randomUUID(), metadata: { version: 1, source: null },
          }, { clientUpdatedAt: snapshot.createdAt, lastModifiedByReplicaId: replicaId, lastOperationId: randomUUID() });
        });
      } else if (variant === "source") {
        await ownerPool.query("UPDATE content.cards SET metadata = jsonb_set(metadata, '{source}', $2::jsonb) WHERE card_id = $1", [
          snapshot.cardId, JSON.stringify({ label: "Authored source", author: null, comment: null, createdAt: null, importedAt: null, importId: null }),
        ]);
      } else if (variant === "type") {
        await ownerPool.query("UPDATE content.cards SET card_type = 'other' WHERE card_id = $1", [snapshot.cardId]);
      } else {
        await ownerPool.query(
          "INSERT INTO content.decks (deck_id, workspace_id, name, filter_definition, client_updated_at, last_modified_by_replica_id, last_operation_id) VALUES ($1, $2, 'Authored deck', '{}', now(), $3, $4)",
          [randomUUID(), guest.workspaceId, replicaId, randomUUID()],
        );
      }
      assert.deepEqual(await prepareGuestUpgrade(guest.guestToken, subject, null), { mode: "merge_required" }, variant);
      await assert.rejects(
        completeGuestUpgrade(guest.guestToken, subject, { type: "existing", workspaceId: targetWorkspaceId, discardDemoOnly: true }, UPGRADE_CAPABILITIES),
        (error: unknown) => error instanceof HttpError && error.code === "GUEST_UPGRADE_DEMO_ONLY_NOT_ELIGIBLE",
      );
      assert.equal((await readGuestAccountState(ownerPool, guest.userId, guest.workspaceId)).workspaceRows, 1);
      assert.equal((await ownerPool.query("SELECT card_id FROM content.cards WHERE card_id = $1 AND workspace_id = $2", [snapshot.cardId, guest.workspaceId])).rowCount, 1);
    });
  }
});

test("demo-only completion retries a short guest scope, but preserves a busy or edited guest", { timeout: 10_000 }, async () => {
  const retries: Array<Readonly<{ attempt: number; delayMs: number }>> = [];
  let notifyFirstRetry!: () => void;
  const firstRetry = new Promise<void>((resolve) => { notifyFirstRetry = resolve; });
  configureBackendRuntimeObservability("backend-api", {
    addBreadcrumb: () => undefined,
    captureException: (event) => { throw event.error; },
    captureWarning: (event) => {
      if (event.action === "guest_upgrade_guest_busy_retry") {
        retries.push({ attempt: event.details.attempt, delayMs: event.details.delayMs });
        notifyFirstRetry();
      }
    },
  });
  try {
    await withDemoUpgradeFixture(async (fixture) => {
      const { ownerPool, guest, subject, targetUserId, targetWorkspaceId, snapshot } = fixture;
      const reviewEventId = await reviewDemoInFixture(fixture);
      assert.equal((await prepareGuestUpgrade(guest.guestToken, subject, null)).demoOnlyDestinationWorkspaceId, targetWorkspaceId);
      const selection = { type: "existing", workspaceId: targetWorkspaceId, discardDemoOnly: true } as const;
      const { completion } = await unsafeTransaction(async (executor) => {
        await applyWorkspaceDatabaseScopeInExecutor(executor, { userId: guest.userId, workspaceId: guest.workspaceId });
        const completion = completeGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES);
        await Promise.race([firstRetry, completion.then(() => assert.fail("Completion must first refuse the held guest scope."))]);
        const subjectLock = await ownerPool.query<Readonly<{ locked: boolean }>>(
          "SELECT pg_try_advisory_xact_lock(hashtextextended('auth.cognito_identity:' || $1::text, 2::bigint)) AS locked",
          [subject],
        );
        assert.equal(subjectLock.rows[0]?.locked, true);
        return { completion };
      });
      const completed = await completion;
      assert.equal(completed.outcome, "fresh_completion");
      assert.equal(completed.targetWorkspaceId, targetWorkspaceId);
      assert.deepEqual(completed.droppedEntities, {
        cardIds: [snapshot.cardId], deckIds: [], reviewEventIds: [reviewEventId], mediaAssetIds: [],
      });
      assert.deepEqual(retries, [{ attempt: 1, delayMs: 100 }]);
      assert.deepEqual(await readGuestAccountState(ownerPool, guest.userId, guest.workspaceId), {
        userSettingsRows: 0, workspaceRows: 0, liveGuestSessionRows: 0,
      });
      const replay = await completeGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES);
      assert.equal(replay.outcome, "idempotent_replay");
      assert.equal(replay.targetWorkspaceId, targetWorkspaceId);
      assert.deepEqual(replay.droppedEntities, completed.droppedEntities);
      assert.deepEqual((await ownerPool.query(
        "SELECT target_user_id, target_workspace_id FROM auth.guest_upgrade_history WHERE source_guest_user_id = $1",
        [guest.userId],
      )).rows, [{ target_user_id: targetUserId, target_workspace_id: targetWorkspaceId }]);
      assert.equal((await ownerPool.query(
        "SELECT event_id FROM analytics.product_events WHERE event_name = 'guest_upgrade_completed' AND guest_session_id = $1",
        [completed.guestSessionId],
      )).rowCount, 1);
      assert.equal((await ownerPool.query(
        "SELECT link_id FROM analytics.identity_links WHERE anonymous_id = $1 AND user_id = $2",
        [guest.userId, targetUserId],
      )).rowCount, 1);
    });
    retries.length = 0;
    await withDemoUpgradeFixture(async ({ ownerPool, guest, subject, targetWorkspaceId, snapshot }) => {
      assert.equal((await prepareGuestUpgrade(guest.guestToken, subject, null)).demoOnlyDestinationWorkspaceId, targetWorkspaceId);
      const selection = { type: "existing", workspaceId: targetWorkspaceId, discardDemoOnly: true } as const;
      await unsafeTransaction(async (executor) => {
        await applyWorkspaceDatabaseScopeInExecutor(executor, { userId: guest.userId, workspaceId: guest.workspaceId });
        await assert.rejects(
          completeGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES),
          (error: unknown) => error instanceof HttpError && error.statusCode === 409 && error.code === "GUEST_UPGRADE_GUEST_BUSY",
        );
      });
      assert.deepEqual(retries, [{ attempt: 1, delayMs: 100 }, { attempt: 2, delayMs: 200 }]);
      assert.deepEqual(await readGuestAccountState(ownerPool, guest.userId, guest.workspaceId), {
        userSettingsRows: 1, workspaceRows: 1, liveGuestSessionRows: 1,
      });
      assert.equal((await ownerPool.query(
        "SELECT upgrade_id FROM auth.guest_upgrade_history WHERE source_guest_user_id = $1", [guest.userId],
      )).rowCount, 0);
      assert.equal((await ownerPool.query(
        "SELECT event_id FROM analytics.product_events WHERE event_name = 'guest_upgrade_completed' AND subject_user_id = $1", [guest.userId],
      )).rowCount, 0);
      await ownerPool.query("UPDATE content.cards SET front_text = 'New authored question' WHERE card_id = $1", [snapshot.cardId]);
      await assert.rejects(
        completeGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES),
        (error: unknown) => error instanceof HttpError && error.code === "GUEST_UPGRADE_DEMO_ONLY_NOT_ELIGIBLE",
      );
      assert.deepEqual(retries, [{ attempt: 1, delayMs: 100 }, { attempt: 2, delayMs: 200 }]);
      assert.equal((await readGuestAccountState(ownerPool, guest.userId, guest.workspaceId)).liveGuestSessionRows, 1);
    });
  } finally {
    resetBackendRuntimeObservability();
  }
});

test("new-account binding and legacy explicit merge retain the demo and its reviews", async () => {
  await withDemoUpgradeFixture(async (fixture) => {
    const { guest, snapshot, subject, targetWorkspaceId, ownerPool } = fixture;
    const reviewEventId = await reviewDemoInFixture(fixture);
    const selection = { type: "existing", workspaceId: targetWorkspaceId } as const;
    await completeGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES);
    assert.equal((await ownerPool.query("SELECT card_id FROM content.cards WHERE workspace_id = $1 AND card_id = $2", [targetWorkspaceId, snapshot.cardId])).rowCount, 1);
    assert.equal((await ownerPool.query("SELECT review_event_id FROM content.review_events WHERE workspace_id = $1 AND review_event_id = $2", [targetWorkspaceId, reviewEventId])).rowCount, 1);
  });
  await withDemoUpgradeFixture(async (fixture) => {
    const { guest, snapshot, ownerPool } = fixture;
    const reviewEventId = await reviewDemoInFixture(fixture);
    const saved = await seedGuestPracticeAndHold(fixture);
    const newSubject = randomUUID();
    assert.deepEqual(await prepareGuestUpgrade(guest.guestToken, newSubject, null), { mode: "bound" });
    const completed = await completeGuestUpgrade(guest.guestToken, newSubject, {
      type: "existing", workspaceId: guest.workspaceId,
    }, UPGRADE_CAPABILITIES);
    assert.equal(completed.droppedEntities, undefined);
    assert.deepEqual((await ownerPool.query(`SELECT attempt_id, practice_sequence, answered_at_server, deferral_id
      FROM content.practice_answers JOIN content.review_deferrals USING (user_id, workspace_id, card_id)
      WHERE user_id=$1 AND workspace_id=$2`, [guest.userId, guest.workspaceId])).rows, [saved]);
    assert.equal((await ownerPool.query("SELECT card_id FROM content.cards WHERE workspace_id = $1 AND card_id = $2", [guest.workspaceId, snapshot.cardId])).rowCount, 1);
    assert.equal((await ownerPool.query("SELECT review_event_id FROM content.review_events WHERE workspace_id = $1 AND review_event_id = $2", [guest.workspaceId, reviewEventId])).rowCount, 1);
  });
});

test("guest merge retains an explicit status order separately from the published card", async () => {
  await withDemoUpgradeFixture(async ({ guest, replicaId, snapshot, subject, targetUserId, targetWorkspaceId }) => {
    const before = await getCard(guest.userId, guest.workspaceId, snapshot.cardId);
    const authoredAt = Date.parse(before.clientUpdatedAt);
    const statusAt = new Date(authoredAt + 3000).toISOString();
    const suspended = await updateCard(guest.userId, guest.workspaceId, snapshot.cardId, { status: "suspended" }, {
      clientUpdatedAt: statusAt, lastModifiedByReplicaId: replicaId, lastOperationId: randomUUID(),
    });
    await completeGuestUpgrade(
      guest.guestToken, subject, { type: "existing", workspaceId: targetWorkspaceId }, UPGRADE_CAPABILITIES,
    );
    const transferred = await getCard(targetUserId, targetWorkspaceId, snapshot.cardId);
    assert.equal(transferred.status, "suspended");
    assert.equal(transferred.clientUpdatedAt, suspended.clientUpdatedAt);
    assert.equal(transferred.lastOperationId, before.lastOperationId);

    const intermediateAt = new Date(authoredAt + 2000).toISOString();
    const updated = await transactionWithWorkspaceScope(
      { userId: targetUserId, workspaceId: targetWorkspaceId },
      (executor) => upsertCardSnapshotInExecutor(executor, targetWorkspaceId, {
        ...snapshot, tags: ["Guest edits"], status: "active",
      }, {
        clientUpdatedAt: intermediateAt,
        lastModifiedByReplicaId: transferred.lastModifiedByReplicaId,
        lastOperationId: randomUUID(),
      }),
    );
    assert.equal(updated.applied, true);
    assert.equal(updated.card.status, "suspended");
    assert.deepEqual(updated.card.tags, ["Guest edits"]);
    assert.ok(updated.card.clientUpdatedAt > transferred.clientUpdatedAt);
  });
});

test("demo-only preparation recovers the ordinary existing workspace without creating one, and requires reconciliation capabilities", async () => {
  await withDemoUpgradeFixture(async ({ ownerPool, guest, subject, targetUserId, targetWorkspaceId }) => {
    await ownerPool.query("UPDATE org.user_settings SET workspace_id = NULL WHERE user_id = $1", [targetUserId]);
    assert.deepEqual(await prepareGuestUpgrade(guest.guestToken, subject, null), {
      mode: "merge_required", demoOnlyDestinationWorkspaceId: targetWorkspaceId,
    });
    assert.equal((await ownerPool.query("SELECT workspace_id FROM org.workspace_memberships WHERE user_id = $1", [targetUserId])).rowCount, 1);
    const selection = { type: "existing", workspaceId: targetWorkspaceId, discardDemoOnly: true } as const;
    await assert.rejects(
      completeGuestUpgrade(guest.guestToken, subject, selection, {
        ...UPGRADE_CAPABILITIES, guestWorkspaceSyncedAndOutboxDrained: false,
      }),
      (error: unknown) => error instanceof HttpError && error.code === "GUEST_UPGRADE_GUEST_SYNC_NOT_DRAINED",
    );
    await assert.rejects(
      completeGuestUpgrade(guest.guestToken, subject, selection, {
        ...UPGRADE_CAPABILITIES, supportsDroppedEntities: false,
      }),
      (error: unknown) => error instanceof HttpError && error.code === "GUEST_UPGRADE_DROPPED_ENTITIES_UNSUPPORTED",
    );
    assert.equal((await readGuestAccountState(ownerPool, guest.userId, guest.workspaceId)).liveGuestSessionRows, 1);
  });
});

test("a missing native destination leaves the guest transferable and a missing replay result cannot be reselected", async () => {
  await withGuestUpgradeFixture(() => createGuestSession("android", null), async ({ guest, subject, targetWorkspaceId, snapshot, ownerPool }) => {
    const preparation = await prepareGuestUpgrade(guest.guestToken, subject, null);
    assert.equal(preparation.mode, "merge_required");

    await assert.rejects(
      completeGuestUpgrade(guest.guestToken, subject, { type: "existing", workspaceId: randomUUID() }, UPGRADE_CAPABILITIES),
      (error: unknown) => {
        assert.ok(error instanceof HttpError);
        assert.equal(error.statusCode, 404);
        assert.equal(error.code, "WORKSPACE_NOT_FOUND");
        assert.deepEqual(createPublicHttpErrorDetails(error.details), { guestUpgradeDestinationUnavailable: true });
        return true;
      },
    );
    assert.equal((await authenticateGuestSession(guest.guestToken)).userId, guest.userId);
    assert.deepEqual(await readGuestAccountState(ownerPool, guest.userId, guest.workspaceId), {
      userSettingsRows: 1, workspaceRows: 1, liveGuestSessionRows: 1,
    });
    assert.equal((await ownerPool.query("SELECT 1 FROM auth.guest_upgrade_history WHERE source_guest_user_id = $1", [guest.userId])).rowCount, 0);

    const selection = { type: "existing", workspaceId: targetWorkspaceId } as const;
    const completed = await completeGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES);
    assert.equal(completed.outcome, "fresh_completion");
    assert.deepEqual((await ownerPool.query("SELECT workspace_id FROM content.cards WHERE card_id = $1", [snapshot.cardId])).rows, [
      { workspace_id: targetWorkspaceId },
    ]);

    await ownerPool.query("DELETE FROM org.workspaces WHERE workspace_id = $1", [targetWorkspaceId]);
    await assert.rejects(
      completeGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES),
      { statusCode: 404, code: "WORKSPACE_NOT_FOUND", details: null },
    );
  });
});

test("browser demo-only disposal and lost-response preparation replay the same stored destination", async () => {
  await withGuestUpgradeFixture(() => createBrowserGuestSession(randomUUID(), null), async (fixture) => {
    const { guest, subject, snapshot, targetWorkspaceId, ownerPool } = fixture;
    const reviewEventId = await reviewDemoInFixture(fixture);
    const sessionId = await createEmptyChatInFixture(fixture);
    const preparation = await prepareBrowserGuestUpgrade(guest.guestToken, subject, null);
    assert.deepEqual(preparation, { mode: "merge_required", demoOnlyDestinationWorkspaceId: targetWorkspaceId });
    const selection = { type: "existing", workspaceId: targetWorkspaceId, discardDemoOnly: true } as const;
    await assert.rejects(
      completeBrowserGuestUpgrade(guest.guestToken, subject, { ...selection, workspaceId: randomUUID() }, UPGRADE_CAPABILITIES),
      { statusCode: 404, code: "WORKSPACE_NOT_FOUND", details: null },
    );
    const first = await completeBrowserGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES);
    assert.deepEqual(first.droppedEntities?.cardIds, [snapshot.cardId]);
    assert.deepEqual(first.droppedEntities?.reviewEventIds, [reviewEventId]);
    assert.deepEqual(await readGuestAccountState(ownerPool, guest.userId, guest.workspaceId), {
      userSettingsRows: 0, workspaceRows: 0, liveGuestSessionRows: 0,
    });
    assert.equal((await ownerPool.query("SELECT session_id FROM ai.chat_sessions WHERE session_id = $1", [sessionId])).rowCount, 0);
    assert.deepEqual(await prepareBrowserGuestUpgrade(guest.guestToken, subject, null), preparation);
    const replay = await completeBrowserGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES);
    assert.equal(replay.outcome, "idempotent_replay");
    assert.deepEqual(replay.droppedEntities, first.droppedEntities);
    await assert.rejects(
      completeBrowserGuestUpgrade(guest.guestToken, subject, { ...selection, workspaceId: randomUUID() }, UPGRADE_CAPABILITIES),
      (error: unknown) => error instanceof HttpError && error.code === "GUEST_UPGRADE_SELECTION_MISMATCH",
    );
  });
});

test("conflicting instructions preserve both destinations and transfer additional workspace access, sync, and progress", async () => {
  await withGuestUpgradeFixture(() => createBrowserGuestSession(randomUUID(), null), async (fixture) => {
    const { ownerPool, guest, subject, targetUserId, targetWorkspaceId, userIds, workspaceIds } = fixture;
    const additionalId = await unsafeTransaction((executor) =>
      createWorkspaceInExecutor(executor, guest.userId, { name: "Guest archive", cause: "explicit" }));
    const privateId = await unsafeTransaction((executor) =>
      createWorkspaceInExecutor(executor, guest.userId, { name: "Solo guest workspace", cause: "explicit" }));
    workspaceIds.push(additionalId, privateId);
    await saveWorkspaceChatInstructionsForUser(guest.userId, privateId, "A private workspace rule.");
    const other = await ensureCognitoUserProfile(randomUUID(), null);
    userIds.push(other.userId);
    assert.ok(other.selectedWorkspaceId);
    workspaceIds.push(other.selectedWorkspaceId);
    await ownerPool.query(
      "INSERT INTO org.workspace_memberships(workspace_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')",
      [additionalId, targetUserId, other.userId],
    );
    const installation = {
      workspaceId: additionalId, installationId: randomUUID(), platform: "web", appVersion: null,
      osName: null, deviceType: null, isAutomation: true, isTestDistribution: false,
    } as const;
    const card = { ...fixture.snapshot, cardId: randomUUID() };
    const replicaId = await unsafeTransaction(async (executor) => {
      const replica = await ensureWorkspaceReplicaInExecutor(executor, { ...installation, userId: guest.userId });
      await upsertCardSnapshotInExecutor(executor, additionalId, card, {
        clientUpdatedAt: card.createdAt, lastModifiedByReplicaId: replica, lastOperationId: randomUUID(),
      });
      return replica;
    });
    const timeZone = "UTC";
    const reviewDay = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    async function addReview(userId: string, reviewReplicaId: string, rating: 0 | 1 | 2, reviewedAtClient: string): Promise<string> {
      const reviewEventId = randomUUID();
      await submitReview(userId, additionalId, reviewReplicaId, {
        cardId: card.cardId, rating, reviewedAtClient, reviewedTimeZone: timeZone,
        reviewEventId, clientEventId: randomUUID(),
      }, { clientUpdatedAt: reviewedAtClient, lastModifiedByReplicaId: reviewReplicaId, lastOperationId: randomUUID() });
      return reviewEventId;
    }
    const reviewId = await addReview(guest.userId, replicaId, 2, reviewDay + "T12:00:00.000Z");
    const targetReplicaId = await unsafeTransaction((executor) => ensureWorkspaceReplicaInExecutor(
      executor, { ...installation, userId: targetUserId, installationId: randomUUID() },
    ));
    const targetReviewId = await addReview(targetUserId, targetReplicaId, 1, reviewDay + "T13:00:00.000Z");
    const otherReplicaId = await unsafeTransaction((executor) => ensureWorkspaceReplicaInExecutor(
      executor, { ...installation, userId: other.userId, installationId: randomUUID() },
    ));
    const otherReviewId = await addReview(other.userId, otherReplicaId, 0, reviewDay + "T14:00:00.000Z");
    const practice = async (userId: string, replica: string) => transactionWithWorkspaceScope(
      { userId, workspaceId: additionalId },
      async (executor) => (await executor.query<{ attempt_id: string; practice_sequence: string }>(
        `INSERT INTO content.practice_answers (user_id, workspace_id, card_id, replica_id, attempt_id,
           session_id, rating, answered_at_client, time_zone, local_date, delay_seconds, shown_early)
         VALUES ($1, $2, $3, $4, gen_random_uuid(), gen_random_uuid(), 1, $5, 'UTC', $6, 600, false)
         RETURNING attempt_id, practice_sequence`,
        [userId, additionalId, card.cardId, replica, reviewDay + "T15:00:00.000Z", reviewDay],
      )).rows[0],
    );
    const guestAttempt = await practice(guest.userId, replicaId);
    const priorCursor = await practice(targetUserId, targetReplicaId);
    const cleared = await ownerPool.query<{ deferral_id: string }>(
      `INSERT INTO content.review_deferrals (user_id, workspace_id, card_id, last_modified_by_replica_id,
         last_operation_id, observed_maintenance_revision, client_updated_at, deleted_at, deferred_until, observed_fsrs_last_reviewed_at)
       VALUES ($1, $2, $3, $4, 'clear', 0, '2040-01-02', '2040-01-02', NULL, $7),
              ($5, $2, $3, $6, 'older', 0, '2040-01-01', NULL, '2040-01-03', $7)
       RETURNING deferral_id`,
      [targetUserId, additionalId, card.cardId, targetReplicaId, guest.userId, replicaId, reviewDay + "T14:00:00.000Z"],
    );
    await saveWorkspaceChatInstructionsForUser(guest.userId, guest.workspaceId, "Answer in Spanish.");
    await saveWorkspaceChatInstructionsForUser(guest.userId, additionalId, "Answer in French.");
    await saveWorkspaceChatInstructionsForUser(targetUserId, targetWorkspaceId, "Answer in German.");

    assert.deepEqual(await prepareBrowserGuestUpgrade(guest.guestToken, subject, null), { mode: "merge_required" });
    const selection = { type: "existing", workspaceId: targetWorkspaceId.toUpperCase() } as const;
    for (const userId of [guest.userId, targetUserId]) {
      await transactionWithWorkspaceScope({ userId, workspaceId: additionalId }, async (writer) => {
        await lockWorkspaceSyncMetadataForHotChangesInExecutor(writer, additionalId);
        await assert.rejects(unsafeTransaction(async (executor) => {
          await executor.query("SET LOCAL lock_timeout='1s'", []);
          return completeBrowserGuestUpgradeInExecutor(executor, guest.guestToken, subject, selection, UPGRADE_CAPABILITIES);
        }), { statusCode: 409, code: "GUEST_UPGRADE_GUEST_BUSY" });
        assert.equal((await writer.query("SELECT user_id FROM org.user_settings WHERE user_id=$1 FOR KEY SHARE NOWAIT", [userId])).rowCount, 1);
      });
      assert.equal((await ownerPool.query("SELECT 1 FROM auth.guest_upgrade_history WHERE source_guest_user_id=$1", [guest.userId])).rowCount, 0);
    }
    const completion = await completeBrowserGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES);
    const resolvedId = completion.workspace.workspaceId;
    workspaceIds.push(resolvedId);
    assert.notEqual(resolvedId, targetWorkspaceId);
    assert.notEqual(resolvedId, guest.workspaceId);
    assert.equal((await ensureCognitoUserProfile(subject, null)).selectedWorkspaceId, resolvedId);
    const durable = await ownerPool.query(
      "SELECT selection_type, requested_existing_workspace_id, target_workspace_id FROM auth.guest_upgrade_history WHERE source_guest_user_id = $1",
      [guest.userId],
    );
    assert.deepEqual(durable.rows, [{
      selection_type: "existing", requested_existing_workspace_id: targetWorkspaceId, target_workspace_id: resolvedId,
    }]);
    assert.deepEqual(await prepareBrowserGuestUpgrade(guest.guestToken, subject, null), {
      mode: "merge_required", demoOnlyDestinationWorkspaceId: targetWorkspaceId,
    });
    const replay = await completeBrowserGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES);
    assert.equal(replay.outcome, "idempotent_replay");
    assert.deepEqual(replay.workspace, completion.workspace);
    const canonicalReplay = await completeBrowserGuestUpgrade(
      guest.guestToken, subject, { ...selection, workspaceId: targetWorkspaceId }, UPGRADE_CAPABILITIES,
    );
    assert.deepEqual(canonicalReplay, replay);
    await assert.rejects(
      completeBrowserGuestUpgrade(guest.guestToken, subject, { ...selection, workspaceId: resolvedId }, UPGRADE_CAPABILITIES),
      (error: unknown) => error instanceof HttpError && error.code === "GUEST_UPGRADE_SELECTION_MISMATCH",
    );
    await assert.rejects(
      completeBrowserGuestUpgrade(guest.guestToken, subject, { type: "create_new" }, UPGRADE_CAPABILITIES),
      (error: unknown) => error instanceof HttpError && error.code === "GUEST_UPGRADE_SELECTION_MISMATCH",
    );
    assert.equal((await loadWorkspaceChatInstructionsForUser(targetUserId, targetWorkspaceId)).customInstructions, "Answer in German.");
    assert.equal((await loadWorkspaceChatInstructionsForUser(targetUserId, resolvedId)).customInstructions, "Answer in Spanish.");
    assert.deepEqual(await loadWorkspaceChatInstructionsForUser(targetUserId, additionalId), {
      customInstructions: "Answer in French.", maxLength: 1500, canEdit: true,
    });
    assert.equal((await loadWorkspaceChatInstructionsForUser(targetUserId, privateId)).canEdit, true);
    assert.equal((await loadWorkspaceChatInstructionsForUser(targetUserId, privateId)).customInstructions, "A private workspace rule.");
    await assert.rejects(authenticateGuestSession(guest.guestToken), isGuestAuthInvalid);
    await assert.rejects(loadWorkspaceChatInstructionsForUser(guest.userId, additionalId), { code: "WORKSPACE_NOT_FOUND" });
    const activeCard = await transactionWithWorkspaceScope({ userId: targetUserId, workspaceId: resolvedId },
      async (executor) => executor.query("SELECT card_id FROM content.cards WHERE card_id = $1", [fixture.snapshot.cardId]));
    assert.deepEqual(activeCard.rows, [{ card_id: fixture.snapshot.cardId }]);
    await transactionWithWorkspaceScope({ userId: targetUserId, workspaceId: additionalId }, async (executor) => {
      assert.equal(await ensureWorkspaceReplicaInExecutor(executor, { ...installation, userId: targetUserId }), replicaId);
      assert.deepEqual((await executor.query(
        "SELECT attempt_id, replica_id FROM content.practice_answers WHERE practice_sequence > $1",
        [priorCursor.practice_sequence],
      )).rows, [{ attempt_id: guestAttempt.attempt_id, replica_id: replicaId }]);
      assert.deepEqual((await executor.query(
        "SELECT deferral_id, deferred_until, last_operation_id FROM content.review_deferrals", [],
      )).rows, [{ deferral_id: cleared.rows[0].deferral_id, deferred_until: null, last_operation_id: "clear" }]);
      assert.equal((await executor.query(
        "SELECT 1 FROM sync.hot_changes WHERE workspace_id=$1 AND entity_type='review_deferral' AND entity_id NOT LIKE 'card:%'",
        [additionalId],
      )).rowCount, 0);
      const cards = await executor.query("SELECT card_id FROM content.cards WHERE card_id = $1", [card.cardId]);
      const reviews = await executor.query(
        "SELECT review_event_id, reviewed_by_user_id FROM content.review_events WHERE card_id = $1 ORDER BY reviewed_at_client",
        [card.cardId],
      );
      assert.deepEqual(cards.rows, [{ card_id: card.cardId }]);
      assert.deepEqual(reviews.rows, [
        { review_event_id: reviewId, reviewed_by_user_id: targetUserId },
        { review_event_id: targetReviewId, reviewed_by_user_id: targetUserId },
        { review_event_id: otherReviewId, reviewed_by_user_id: other.userId },
      ]);
    });
    const facts = await ownerPool.query(
      [
        "SELECT facts.review_event_id, facts.reviewed_by_user_id, profiles.user_id AS profile_owner,",
        "facts.is_countable, facts.exclusion_reason FROM community.public_review_activity_facts AS facts",
        "JOIN community.public_profiles AS profiles USING (public_profile_id)",
        "WHERE facts.review_event_id = ANY($1::uuid[]) ORDER BY facts.reviewed_at_client",
      ].join(" "),
      [[reviewId, targetReviewId, otherReviewId]],
    );
    assert.deepEqual(facts.rows, [
      { review_event_id: reviewId, reviewed_by_user_id: targetUserId, profile_owner: targetUserId, is_countable: true, exclusion_reason: null },
      { review_event_id: targetReviewId, reviewed_by_user_id: targetUserId, profile_owner: targetUserId, is_countable: true, exclusion_reason: null },
      { review_event_id: otherReviewId, reviewed_by_user_id: other.userId, profile_owner: other.userId, is_countable: false, exclusion_reason: "again" },
    ]);
    const activeDays = await ownerPool.query<Readonly<{ reviewed_by_user_id: string; review_count: number; practice_count: number }>>(
      "SELECT reviewed_by_user_id, review_count, practice_count FROM progress.user_active_review_days WHERE reviewed_by_user_id = ANY($1::text[]) AND local_date = $2",
      [[guest.userId, targetUserId, other.userId], reviewDay],
    );
    assert.deepEqual(new Map(activeDays.rows.map((row) => [row.reviewed_by_user_id, [row.review_count, row.practice_count]])), new Map([
      [targetUserId, [2, 2]],
      [other.userId, [1, 0]],
    ]));
    await transactionWithWorkspaceScope({ userId: other.userId, workspaceId: additionalId }, async (executor) => {
      assert.equal((await executor.query("SELECT 1 FROM content.practice_answers", [])).rowCount, 0);
      assert.equal((await executor.query("SELECT 1 FROM content.review_deferrals", [])).rowCount, 0);
    });
    const { summary } = await loadUserProgressSummary({ userId: targetUserId, timeZone });
    assert.equal(summary.activeReviewDays, 1);
    assert.equal(summary.lastReviewedOn, reviewDay);
    const series = await loadUserProgressSeries({ userId: targetUserId, timeZone, from: reviewDay, to: reviewDay });
    assert.deepEqual(series.dailyReviews, [
      { date: reviewDay, reviewCount: 2, againCount: 0, hardCount: 1, goodCount: 1, easyCount: 0 },
    ]);
    assert.deepEqual(series.streakDays, [{ date: reviewDay, state: "reviewed" }]);
  });
});

test("retained workspace transfer requires the source guest scope and live receipt credential", async () => {
  await withDemoUpgradeFixture(async ({ ownerPool, guest, subject, targetUserId, targetWorkspaceId, workspaceIds }) => {
    const additionalId = await unsafeTransaction((executor) =>
      createWorkspaceInExecutor(executor, guest.userId, { name: "Guest archive", cause: "explicit" }));
    workspaceIds.push(additionalId);
    const upgradeId = randomUUID();
    const secretHash = hashGuestToken(guest.guestToken);
    const receipt = await ownerPool.query(
      [
        "INSERT INTO auth.guest_upgrade_history (upgrade_id, source_guest_user_id, source_guest_workspace_id,",
        "source_guest_session_id, source_guest_session_secret_hash, target_subject_user_id, target_user_id,",
        "target_workspace_id, selection_type)",
        "SELECT $1, user_id, $2, session_id, session_secret_hash, $3, $4, $5, 'existing'",
        "FROM auth.guest_sessions WHERE user_id = $6",
      ].join(" "),
      [upgradeId, guest.workspaceId, subject, targetUserId, targetWorkspaceId, guest.userId],
    );
    assert.equal(receipt.rowCount, 1);
    const transfer = (userId: string, receiptHash: string) => transactionWithUserScope({ userId }, (executor) =>
      executor.query("SELECT auth.transfer_guest_owned_workspaces($1, $2)", [upgradeId, receiptHash]));
    await assert.rejects(transfer(targetUserId, secretHash), { code: "42501" });
    await assert.rejects(transfer(guest.userId, hashGuestToken(randomUUID())), { code: "42501" });
    await ownerPool.query("UPDATE auth.guest_sessions SET revoked_at = now() WHERE user_id = $1", [guest.userId]);
    await assert.rejects(transfer(guest.userId, secretHash), { code: "42501" });
    await assert.rejects(loadWorkspaceChatInstructionsForUser(targetUserId, additionalId), { code: "WORKSPACE_NOT_FOUND" });
  });
});

test("guest instruction transfer observes target ownership, empty settings, and identical values", async (t) => {
  const scenarios = [
    { title: "owner fills empty target", role: "owner", source: "Guest rule.", destination: null, separate: false },
    { title: "owner merges identical text", role: "owner", source: "Same rule.", destination: "Same rule.", separate: false },
    { title: "member preserves existing target", role: "member", source: null, destination: "Account rule.", separate: false },
    { title: "member merges identical text", role: "member", source: "Same rule.", destination: "Same rule.", separate: false },
    { title: "member cannot fill empty target", role: "member", source: "Guest rule.", destination: null, separate: true },
    { title: "explicit new workspace preserves guest text", role: "new", source: "Guest rule.", destination: null, separate: true },
  ] as const;
  for (const scenario of scenarios) {
    await t.test(scenario.title, async () => withDemoUpgradeFixture(async (fixture) => {
      const { ownerPool, guest, subject, targetUserId, targetWorkspaceId, workspaceIds } = fixture;
      if (scenario.source !== null) await saveWorkspaceChatInstructionsForUser(guest.userId, guest.workspaceId, scenario.source);
      if (scenario.destination !== null) await saveWorkspaceChatInstructionsForUser(targetUserId, targetWorkspaceId, scenario.destination);
      if (scenario.role === "member") {
        await ownerPool.query("UPDATE org.workspace_memberships SET role = 'member' WHERE workspace_id = $1 AND user_id = $2",
          [targetWorkspaceId, targetUserId]);
      }
      const selection = scenario.role === "new"
        ? { type: "create_new", name: "Guest study" } as const
        : { type: "existing", workspaceId: targetWorkspaceId } as const;
      const first = await completeGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES);
      const resolvedId = first.workspace.workspaceId;
      workspaceIds.push(resolvedId);
      assert.equal(resolvedId !== targetWorkspaceId, scenario.separate);
      if (scenario.role === "new") assert.equal(first.workspace.name, "Guest study");
      assert.deepEqual(await loadWorkspaceChatInstructionsForUser(targetUserId, resolvedId), {
        customInstructions: scenario.source ?? scenario.destination,
        maxLength: 1500,
        canEdit: scenario.separate || scenario.role === "owner",
      });
      if (scenario.separate) {
        assert.equal((await loadWorkspaceChatInstructionsForUser(targetUserId, targetWorkspaceId)).customInstructions, scenario.destination);
      }
      if (scenario.role === "owner" && scenario.destination === null) {
        await ownerPool.query("UPDATE auth.guest_upgrade_history SET requested_existing_workspace_id = NULL WHERE source_guest_user_id = $1", [guest.userId]);
      }
      assert.deepEqual((await completeGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES)).workspace, first.workspace);
      if (scenario.separate && scenario.role === "member") {
        await assert.rejects(
          completeGuestUpgrade(guest.guestToken, subject, { type: "existing", workspaceId: resolvedId }, UPGRADE_CAPABILITIES),
          { code: "GUEST_UPGRADE_SELECTION_MISMATCH" },
        );
      }
    }));
  }
});

test("a stale demo-only shortcut aborts and leaves guest and target access intact", async () => {
  await withDemoUpgradeFixture(async ({ guest, subject, targetUserId, targetWorkspaceId, ownerPool }) => {
    assert.deepEqual(await prepareGuestUpgrade(guest.guestToken, subject, null), {
      mode: "merge_required", demoOnlyDestinationWorkspaceId: targetWorkspaceId,
    });
    await saveWorkspaceChatInstructionsForUser(guest.userId, guest.workspaceId, "Keep this text.");
    assert.deepEqual(await prepareGuestUpgrade(guest.guestToken, subject, null), { mode: "merge_required" });
    await assert.rejects(
      completeGuestUpgrade(guest.guestToken, subject, {
        type: "existing", workspaceId: targetWorkspaceId, discardDemoOnly: true,
      }, UPGRADE_CAPABILITIES),
      { code: "GUEST_UPGRADE_DEMO_ONLY_NOT_ELIGIBLE" },
    );
    assert.equal((await authenticateGuestSession(guest.guestToken)).userId, guest.userId);
    assert.equal((await loadWorkspaceChatInstructionsForUser(guest.userId, guest.workspaceId)).customInstructions, "Keep this text.");
    assert.equal((await loadWorkspaceChatInstructionsForUser(targetUserId, targetWorkspaceId)).customInstructions, null);
    assert.equal((await ensureCognitoUserProfile(subject, null)).selectedWorkspaceId, targetWorkspaceId);
    assert.equal((await ownerPool.query("SELECT 1 FROM auth.guest_upgrade_history WHERE source_guest_user_id = $1", [guest.userId])).rowCount, 0);
  });
});

test("first sign-in keeps the same workspace owner and instructions", async () => {
  await withDemoUpgradeFixture(async ({ ownerPool, guest, workspaceIds }) => {
    const other = await unsafeTransaction((executor) =>
      createWorkspaceInExecutor(executor, guest.userId, { name: "Guest archive", cause: "explicit" }));
    workspaceIds.push(other);
    for (const id of [guest.workspaceId, other]) await saveWorkspaceChatInstructionsForUser(guest.userId, id, "Keep both.");
    const subject = randomUUID();
    assert.deepEqual(await prepareGuestUpgrade(guest.guestToken, subject, null), { mode: "bound" });
    const completion = await completeGuestUpgrade(guest.guestToken, subject, { type: "existing", workspaceId: guest.workspaceId }, UPGRADE_CAPABILITIES);
    assert.equal(completion.targetUserId, guest.userId);
    assert.equal(completion.workspace.workspaceId, guest.workspaceId);
    assert.equal((await ownerPool.query("SELECT count(*)::int AS count FROM org.workspace_memberships WHERE user_id = $1 AND role = 'owner'", [guest.userId])).rows[0].count, 2);
    for (const id of [guest.workspaceId, other]) {
      assert.equal((await loadWorkspaceChatInstructionsForUser(guest.userId, id)).customInstructions, "Keep both.");
    }
  });
});

test("analytics retirement and reaping protect instructions on an additional guest workspace during a save", async () => {
  const ownerPool = new pg.Pool({ connectionString: requireOwnerDatabaseUrl() });
  const userIds: string[] = [];
  const workspaceIds: string[] = [];
  try {
    const guest = await createGuestSession("web", null);
    const emptyGuest = await createGuestSession("web", null);
    const subject = randomUUID();
    const target = await ensureCognitoUserProfile(subject, null);
    assert.ok(target.selectedWorkspaceId);
    userIds.push(guest.userId, emptyGuest.userId, target.userId);
    workspaceIds.push(guest.workspaceId, emptyGuest.workspaceId, target.selectedWorkspaceId);
    const other = await unsafeTransaction((executor) =>
      createWorkspaceInExecutor(executor, guest.userId, { name: "Guest archive", cause: "explicit" }));
    workspaceIds.push(other);
    await ownerPool.query("UPDATE auth.guest_sessions SET created_at = now() - interval '120 days' WHERE user_id = ANY($1)", [
      [guest.userId, emptyGuest.userId],
    ]);
    const reap = (userId: string) => unsafeTransaction((executor) => reapWebGuestInExecutor(executor, {
      guestUserId: userId, analyticsUserId: userId, latestSessionCreatedAt: new Date(0).toISOString(),
      lastActiveAt: new Date(0).toISOString(),
    }, new Date(Date.now() - 90 * 86_400_000)));
    const link = () => unsafeTransaction((executor) => linkGuestAnalyticsIdentityInExecutor(executor, guest.guestToken, subject));
    await transactionWithWorkspaceScope({ userId: guest.userId, workspaceId: other }, async (executor) => {
      await executor.query("INSERT INTO ai.workspace_chat_instructions (workspace_id, custom_instructions) VALUES ($1, $2)", [
        other, "Keep this while saving.",
      ]);
      await assert.rejects(link(), { code: "GUEST_IDENTITY_LINK_GUEST_BUSY" });
      assert.deepEqual(await reap(guest.userId), { outcome: "skipped", workspaceId: null, reason: "no_longer_a_candidate" });
    });
    await assert.rejects(link(), { code: "GUEST_IDENTITY_LINK_UPGRADE_REQUIRED" });
    assert.deepEqual(await reap(guest.userId), { outcome: "skipped", workspaceId: guest.workspaceId, reason: "workspace_has_content" });
    assert.equal((await loadWorkspaceChatInstructionsForUser(guest.userId, other)).customInstructions, "Keep this while saving.");
    assert.equal((await readGuestAccountState(ownerPool, guest.userId, guest.workspaceId)).liveGuestSessionRows, 1);
    assert.deepEqual(await reap(emptyGuest.userId), { outcome: "deleted", workspaceId: emptyGuest.workspaceId });
    await saveWorkspaceChatInstructionsForUser(guest.userId, guest.workspaceId, "Remove with explicit deletion.");
    await unsafeTransaction((executor) => deleteGuestSessionInExecutor(executor, guest.guestToken));
    assert.equal((await ownerPool.query("SELECT 1 FROM ai.workspace_chat_instructions WHERE workspace_id = $1", [guest.workspaceId])).rowCount, 0);
  } finally {
    try { await removeAccounts(ownerPool, userIds, workspaceIds); } finally { await ownerPool.end(); }
  }
});

test("a failed source cleanup rolls back the target instruction and additional membership writes", async () => {
  await withDemoUpgradeFixture(async ({ ownerPool, guest, subject, targetUserId, targetWorkspaceId, workspaceIds, snapshot }) => {
    const additionalId = await unsafeTransaction((executor) =>
      createWorkspaceInExecutor(executor, guest.userId, { name: "Guest archive", cause: "explicit" }));
    workspaceIds.push(additionalId);
    await ownerPool.query(
      "INSERT INTO org.workspace_memberships(workspace_id, user_id, role) VALUES ($1, $2, 'member')",
      [guest.workspaceId, targetUserId],
    );
    await saveWorkspaceChatInstructionsForUser(guest.userId, guest.workspaceId, "Restore on rollback.");
    await saveWorkspaceChatInstructionsForUser(guest.userId, additionalId, "Keep guest ownership.");
    await assert.rejects(
      completeGuestUpgrade(guest.guestToken, subject, { type: "existing", workspaceId: targetWorkspaceId }, UPGRADE_CAPABILITIES),
      { code: "WORKSPACE_DELETE_SHARED" },
    );
    assert.equal((await loadWorkspaceChatInstructionsForUser(targetUserId, targetWorkspaceId)).customInstructions, null);
    assert.equal((await ensureCognitoUserProfile(subject, null)).selectedWorkspaceId, targetWorkspaceId);
    assert.equal((await loadWorkspaceChatInstructionsForUser(guest.userId, guest.workspaceId)).customInstructions, "Restore on rollback.");
    assert.equal((await loadWorkspaceChatInstructionsForUser(guest.userId, additionalId)).customInstructions, "Keep guest ownership.");
    await assert.rejects(loadWorkspaceChatInstructionsForUser(targetUserId, additionalId), { code: "WORKSPACE_NOT_FOUND" });
    assert.equal((await authenticateGuestSession(guest.guestToken)).userId, guest.userId);
    assert.deepEqual((await ownerPool.query("SELECT workspace_id FROM content.cards WHERE card_id = $1", [snapshot.cardId])).rows, [
      { workspace_id: guest.workspaceId },
    ]);
    assert.equal((await ownerPool.query("SELECT 1 FROM auth.guest_upgrade_history WHERE source_guest_user_id = $1", [guest.userId])).rowCount, 0);
  });
});

test("conversion with an uppercase destination waits for another owner's workspace lock", async () => {
  await withDemoUpgradeFixture(async ({ ownerPool, guest, subject, targetUserId, targetWorkspaceId, userIds, workspaceIds }) => {
    await saveWorkspaceChatInstructionsForUser(guest.userId, guest.workspaceId, "Guest rule.");
    await assert.rejects(completeGuestUpgrade(
      guest.guestToken, subject, { type: "existing", workspaceId: guest.workspaceId.toUpperCase() }, UPGRADE_CAPABILITIES,
    ), { code: "GUEST_UPGRADE_TARGET_SAME_AS_SOURCE" });
    await assert.rejects(completeGuestUpgrade(
      guest.guestToken, subject, { type: "existing", workspaceId: targetWorkspaceId.replaceAll("-", "") }, UPGRADE_CAPABILITIES,
    ), { code: "WORKSPACE_NOT_FOUND" });
    const otherOwner = randomUUID();
    userIds.push(otherOwner);
    await ownerPool.query("INSERT INTO org.user_settings(user_id) VALUES ($1)", [otherOwner]);
    await ownerPool.query("INSERT INTO org.workspace_memberships(workspace_id,user_id,role) VALUES ($1,$2,'owner')",
      [targetWorkspaceId, otherOwner]);
    let notifyTargetLock = (): void => {};
    const reachedTargetLock = new Promise<void>((resolve) => { notifyTargetLock = resolve; });
    const { completion } = await transactionWithWorkspaceScope({ userId: otherOwner, workspaceId: targetWorkspaceId }, async (writer) => {
      await lockWorkspaceMembershipLifecyclesInExecutor(writer, [targetWorkspaceId]);
      const completion = unsafeTransaction((executor) => completeGuestUpgradeInExecutor({
        query<Row extends pg.QueryResultRow>(sql: string, params: ReadonlyArray<SqlValue>): Promise<pg.QueryResult<Row>> {
          const result = executor.query<Row>(sql, params);
          if (sql === "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 1::bigint))" && params[0] === targetWorkspaceId) {
            notifyTargetLock();
          }
          return result;
        },
      }, guest.guestToken, subject, { type: "existing", workspaceId: targetWorkspaceId.toUpperCase() }, UPGRADE_CAPABILITIES));
      await Promise.race([reachedTargetLock, completion.then(() => assert.fail("Completion did not wait for the target lock."))]);
      await writer.query("INSERT INTO ai.workspace_chat_instructions (workspace_id, custom_instructions) VALUES ($1, $2)", [
        targetWorkspaceId, "Concurrent owner rule.",
      ]);
      return { completion };
    });
    const result = await completion;
    workspaceIds.push(result.targetWorkspaceId);
    assert.notEqual(result.targetWorkspaceId, targetWorkspaceId);
    assert.equal((await loadWorkspaceChatInstructionsForUser(targetUserId, targetWorkspaceId)).customInstructions, "Concurrent owner rule.");
    assert.equal((await loadWorkspaceChatInstructionsForUser(targetUserId, result.targetWorkspaceId)).customInstructions, "Guest rule.");
  });
});

test("revoked-session replay uses the original requested workspace and the durable resolved workspace", async () => {
  await withGuestUpgradeFixture(() => createBrowserGuestSession(randomUUID(), null), async ({ ownerPool, guest, subject, targetUserId, targetWorkspaceId, workspaceIds }) => {
    const resolvedId = await unsafeTransaction((executor) =>
      createWorkspaceInExecutor(executor, targetUserId, { name: "Recovered guest", cause: "explicit" }));
    workspaceIds.push(resolvedId);
    const session = await ownerPool.query<Readonly<{ session_id: string }>>(
      "UPDATE auth.guest_sessions SET revoked_at = now() WHERE user_id = $1 RETURNING session_id",
      [guest.userId],
    );
    const sessionId = session.rows[0]?.session_id;
    assert.ok(sessionId);
    await ownerPool.query(
      "INSERT INTO auth.guest_upgrade_history (upgrade_id, source_guest_user_id, source_guest_workspace_id, source_guest_session_id, source_guest_session_secret_hash, target_subject_user_id, target_user_id, target_workspace_id, selection_type, requested_existing_workspace_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'existing',$9)",
      [randomUUID(), guest.userId, guest.workspaceId, sessionId, hashGuestToken(guest.guestToken), subject, targetUserId, resolvedId, targetWorkspaceId],
    );
    assert.deepEqual(await loadBrowserGuestSession(guest.guestToken), {
      status: "pending_upgrade", sessionId, userId: guest.userId, workspaceId: null, purpose: null, platform: null, replayOnly: true,
    });
    assert.deepEqual(await prepareBrowserGuestUpgrade(guest.guestToken, subject, null), {
      mode: "merge_required", demoOnlyDestinationWorkspaceId: targetWorkspaceId,
    });
    const selection = { type: "existing", workspaceId: targetWorkspaceId } as const;
    const replay = await completeBrowserGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES);
    assert.equal(replay.outcome, "idempotent_replay");
    assert.equal(replay.workspace.workspaceId, resolvedId);
    await assert.rejects(
      completeBrowserGuestUpgrade(guest.guestToken, subject, { ...selection, workspaceId: resolvedId }, UPGRADE_CAPABILITIES),
      { code: "GUEST_UPGRADE_SELECTION_MISMATCH" },
    );
  });
});

test("a studied demo requires transfer and replays its cancellations once beyond the destination cursor", async () => {
  await withDemoUpgradeFixture(async ({ guest, subject, targetUserId, targetWorkspaceId, snapshot, ownerPool }) => {
    const source = studyDevice();
    const destination = studyDevice();
    const target = { workspaceId: targetWorkspaceId, userId: targetUserId };
    const at = new Date().toISOString();
    const grade = review(snapshot.cardId, at, 3, newSchedule);
    const attempt = practiceRating(snapshot.cardId, at, 2);
    const kept = practiceRating(snapshot.cardId, at, 1);
    const operations = [grade, attempt, undo(attempt), undo(grade), kept];
    await apply(guest, source, operations);
    assert.deepEqual(await prepareGuestUpgrade(guest.guestToken, subject, null), { mode: "merge_required" });
    const selection = { type: "existing", workspaceId: targetWorkspaceId } as const;
    await assert.rejects(completeGuestUpgrade(guest.guestToken, subject, { ...selection, discardDemoOnly: true },
      UPGRADE_CAPABILITIES), { code: "GUEST_UPGRADE_DEMO_ONLY_NOT_ELIGIBLE" });
    const targetCard = randomUUID();
    const targetGrade = review(targetCard, at, 2, newSchedule);
    await apply(target, destination, [{
      entityType: "card", action: "upsert", operationId: randomUUID(), entityId: targetCard, clientUpdatedAt: at,
      payload: { ...newSchedule, cardId: targetCard, createdAt: at, frontText: "A", backText: "B", tags: [], deletedAt: null },
    }, targetGrade, undo(targetGrade)]);
    const history = (afterReviewSequenceId: number) => processSyncReviewHistoryPull(targetWorkspaceId, targetUserId, {
      ...destination, afterReviewSequenceId, limit: 20,
    });
    const hydrated = await history(0);
    assert.deepEqual(hydrated.reviewEvents.map((row) => row.reviewEventId), [targetGrade.operationId]);
    const before = await pull(target, destination, 0, 0, 20);
    assert.deepEqual(before.study.cancellations.map((row) => row.actionId), [targetGrade.operationId]);
    const merge = () => completeGuestUpgrade(guest.guestToken, subject, selection, UPGRADE_CAPABILITIES);
    const result = await merge();
    assert.equal(result.droppedEntities, undefined);
    assert.equal((await merge()).outcome, "idempotent_replay");
    assert.deepEqual((await push(target, source, operations)).map((row) => row.status), operations.map(() => "duplicate"));
    const transferred = await history(hydrated.nextReviewSequenceId);
    assert.ok(transferred.nextReviewSequenceId > hydrated.nextReviewSequenceId);
    assert.deepEqual(transferred.reviewEvents.map((row) => [row.reviewEventId, row.cardId]), [[grade.operationId, snapshot.cardId]]);
    const page = await pull(target, destination, before.nextHotChangeId, before.study.nextCancellationSequenceId, 20);
    assert.ok(page.study.nextCancellationSequenceId > before.study.nextCancellationSequenceId);
    assert.deepEqual(page.study.stack.map((entry) => entry.actionId), [kept.operationId]);
    assert.deepEqual(page.study.cancellations.map((entry) => entry.actionId).sort(),
      [attempt.operationId, grade.operationId].sort());
    assert.deepEqual((await ownerPool.query(
      "SELECT review_count, practice_count FROM progress.user_active_review_days WHERE reviewed_by_user_id=$1",
      [targetUserId],
    )).rows, [{ review_count: 0, practice_count: 1 }]);
    await apply(target, destination, [undo(kept)]);
    assert.equal((await loadUserProgressSummary({ userId: targetUserId, timeZone: "UTC" })).summary.activeReviewDays, 0);
  });
});

test("conditional demo cleanup after transfer preserves study history outside the Undo stack", async () => {
  await withDemoUpgradeFixture(async (fixture) => {
    const { guest, ownerPool, replicaId, snapshot, subject, targetUserId, targetWorkspaceId } = fixture;
    const legacy = snapshot.cardId;
    await reviewDemoInFixture(fixture);
    const expired = randomUUID();
    const cancelled = randomUUID();
    const invalidated = randomUUID();
    const fenced = randomUUID();
    const shared = randomUUID();
    const protectedIds = [expired, cancelled, invalidated, fenced, shared];
    await transactionWithWorkspaceScope(guest, async (executor) => {
      for (const cardId of protectedIds) {
        await upsertCardSnapshotInExecutor(executor, guest.workspaceId, { ...snapshot, cardId }, {
          clientUpdatedAt: snapshot.createdAt, lastModifiedByReplicaId: replicaId, lastOperationId: randomUUID(),
        });
      }
    });
    const at = new Date().toISOString();
    const later = (cardId: string, time: string) => studyAction(time, {
      version: 1, kind: "practice_later", cardId, filter: { kind: "allCards" }, sessionId: randomUUID(), delaySeconds: 60,
    });
    const skipped = later(cancelled, at);
    const grade = review(shared, at, 2, newSchedule);
    await apply(guest, studyDevice(), [
      later(expired, new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()), skipped, undo(skipped),
      later(invalidated, at), review(fenced, at, 2, newSchedule), grade, undo(grade),
    ]);
    await transactionWithWorkspaceScope(guest, (executor) =>
      executor.query("SELECT content.invalidate_study_actions($1, $2, 'reset')", [guest.workspaceId, invalidated]));
    // Isolate each shared signal from the private ledger and from the other signal.
    await ownerPool.query("DELETE FROM content.study_actions WHERE card_id IN ($1, $2)", [fenced, shared]);
    await ownerPool.query("DELETE FROM content.study_card_fences WHERE card_id = $1", [shared]);

    await completeGuestUpgrade(guest.guestToken, subject, { type: "existing", workspaceId: targetWorkspaceId },
      UPGRADE_CAPABILITIES);
    const target = { userId: targetUserId, workspaceId: targetWorkspaceId };
    const device = studyDevice();
    assert.deepEqual((await pull(target, device, 0, 0, 20)).study.stack, []);
    const readCard = (id: string) => getCard(targetUserId, targetWorkspaceId, id);
    const cards = await Promise.all([...protectedIds, legacy].map(readCard));
    const cleanup = cards.map((card) => ({
      entityType: "card", action: "delete_guest_demo", entityId: card.cardId, operationId: randomUUID(),
      clientUpdatedAt: new Date(Date.parse(card.clientUpdatedAt) + 10_000).toISOString(),
      payload: { expectedLastOperationId: card.lastOperationId, expectedClientUpdatedAt: card.clientUpdatedAt },
    } as const));
    const results = await push(target, device, cleanup);
    assert.deepEqual(results.map((result) => result.status), [...protectedIds.map(() => "ignored"), "applied"]);
    assert.ok(results.slice(0, -1).every((result) => result.resultingHotChangeId === null));
    assert.ok(results.at(-1)?.resultingHotChangeId);
    assert.deepEqual(await push(target, device, cleanup), results.map((result) => ({ ...result, status: "duplicate" })));
    assert.deepEqual(await Promise.all(protectedIds.map(readCard)), cards.slice(0, -1));
    await assert.rejects(readCard(legacy), { statusCode: 404 });
    await transactionWithWorkspaceScope(target, async (executor) => {
      const actions = await executor.query<{ card_id: string }>(
        "SELECT card_id FROM content.study_actions WHERE workspace_id = $1", [targetWorkspaceId]);
      assert.deepEqual(actions.rows.map((row) => row.card_id).sort(), [expired, cancelled, invalidated].sort());
      assert.deepEqual((await executor.query("SELECT card_id FROM content.study_card_fences WHERE workspace_id = $1",
        [targetWorkspaceId])).rows, [{ card_id: fenced }]);
    });
    const page = await pull(target, device, 0, 0, 20);
    assert.deepEqual(page.study.cancellations.map((row) => row.actionId).sort(),
      [skipped.operationId, grade.operationId].sort());

    const member = await ensureCognitoUserProfile(randomUUID(), null);
    assert.ok(member.selectedWorkspaceId);
    fixture.userIds.push(member.userId);
    fixture.workspaceIds.push(member.selectedWorkspaceId);
    await ownerPool.query("INSERT INTO org.workspace_memberships(workspace_id, user_id, role) VALUES ($1, $2, 'member')",
      [targetWorkspaceId, member.userId]);
    const memberScope = { userId: member.userId, workspaceId: targetWorkspaceId };
    const memberPage = await pull(memberScope, studyDevice(), 0, 0, 20);
    assert.deepEqual(memberPage.study.cancellations.map((row) => row.actionId), [grade.operationId]);
    await transactionWithWorkspaceScope(memberScope, async (executor) => {
      assert.equal((await executor.query("SELECT 1 FROM content.study_actions WHERE workspace_id = $1",
        [targetWorkspaceId])).rowCount, 0);
    });
    const other = { userId: member.userId, workspaceId: member.selectedWorkspaceId };
    assert.deepEqual((await pull(other, studyDevice(), 0, 0, 20)).study.cancellations, []);
  });
});

test("guest transfer retains private history after physical card removal without exposing a restore", async () => {
  await withDemoUpgradeFixture(async ({ guest, subject, targetUserId, targetWorkspaceId, snapshot, ownerPool }) => {
    const at = new Date().toISOString();
    const cancelled = practiceRating(snapshot.cardId, at, 0);
    const kept = practiceRating(snapshot.cardId, at, 3);
    await apply(guest, studyDevice(), [cancelled, undo(cancelled), kept]);
    await ownerPool.query("DELETE FROM content.cards WHERE card_id=$1", [snapshot.cardId]);
    await completeGuestUpgrade(guest.guestToken, subject, { type: "existing", workspaceId: targetWorkspaceId },
      UPGRADE_CAPABILITIES);
    const page = await pull({ userId: targetUserId, workspaceId: targetWorkspaceId }, studyDevice(), 0, 0, 20);
    assert.deepEqual(page.study.stack, []);
    assert.deepEqual(page.study.cancellations.map((entry) => entry.actionId), [cancelled.operationId]);
    assert.deepEqual((await ownerPool.query(
      "SELECT attempt_id FROM content.effective_practice_answers WHERE user_id=$1 AND workspace_id=$2",
      [targetUserId, targetWorkspaceId],
    )).rows, [{ attempt_id: kept.operationId }]);
  });
});
