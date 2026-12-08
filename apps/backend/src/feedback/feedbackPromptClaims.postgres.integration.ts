import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import pg from "pg";
import { queryWithUserScope } from "../database";
import { withPostgresIntegrationFixture } from "../testSupport/postgresIntegration";
import { recordFeedbackPromptEventForUser, storeFeedbackSubmissionForUser } from "./store";
import type { FeedbackPromptEventInput } from "./types";

function makeEvent(
  installationId: string | null,
  platform: FeedbackPromptEventInput["platform"],
): FeedbackPromptEventInput {
  return {
    feedbackPromptEventId: randomUUID(),
    workspaceId: null,
    installationId,
    platform,
    appVersion: null,
    locale: null,
    timezone: null,
    eventType: "automatic_prompt_claimed",
    createdAtClient: new Date().toISOString(),
  };
}

test("private feedback claims serialize installations and stay out of account transfers", async () => {
  const ownerUrl = process.env.TEST_DATABASE_ADMIN_URL;
  assert.ok(ownerUrl, "The feedback claim test requires an isolated migrated database.");
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();

  const userId = randomUUID();
  const otherUserId = randomUUID();
  const webInstall = randomUUID();
  const iosInstall = randomUUID();
  const otherInstall = randomUUID();
  const targetWorkspace = randomUUID();
  try {
    await owner.query("INSERT INTO org.user_settings (user_id) VALUES ($1), ($2)", [userId, otherUserId]);
    await owner.query(
      `INSERT INTO sync.installations (installation_id, user_id, platform)
       VALUES ($1, $4, 'web'), ($2, $4, 'ios'), ($3, $5, 'android')`,
      [webInstall, iosInstall, otherInstall, userId, otherUserId],
    );
    const targetReplica = randomUUID();
    await owner.query("BEGIN");
    await owner.query(
      `INSERT INTO org.workspaces (workspace_id, name, fsrs_client_updated_at,
         fsrs_last_modified_by_replica_id, fsrs_last_operation_id)
       VALUES ($1, 'Target workspace', now(), $2, 'seed')`,
      [targetWorkspace, targetReplica],
    );
    await owner.query(
      `INSERT INTO sync.workspace_replicas (replica_id, workspace_id, user_id, actor_kind, actor_key, platform)
       VALUES ($1::uuid, $2, $3, 'ai_chat', $1::uuid::text, 'system')`,
      [targetReplica, targetWorkspace, userId],
    );
    await owner.query(
      "INSERT INTO org.workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')",
      [targetWorkspace, userId],
    );
    await owner.query(
      `INSERT INTO auth.user_identities (provider_type, provider_subject, user_id)
       VALUES ('cognito', $1, $1), ('cognito', $2, $2)`,
      [userId, otherUserId],
    );
    await owner.query("COMMIT");
    const loadUnionFingerprint = async (): Promise<string> => {
      const result = await owner.query<{ fingerprint: string }>(
        "SELECT auth.preview_account_union($1, $2, 1000, 10)->>'fingerprint' AS fingerprint",
        [otherUserId, userId],
      );
      return result.rows[0].fingerprint;
    };
    const transferGuestFeedback = async (): Promise<void> => {
      await queryWithUserScope(
        { userId },
        "SELECT support.transfer_guest_feedback($1, NULL::uuid, $2, $3)",
        [otherUserId, userId, targetWorkspace],
      );
    };
    const fingerprintBeforeClaim = await loadUnionFingerprint();
    const web = makeEvent(webInstall, "web");
    const ios = makeEvent(iosInstall, "ios");
    const outsideAccount = makeEvent(otherInstall, "android");
    const firstResults = await Promise.all([
      recordFeedbackPromptEventForUser(userId, web),
      recordFeedbackPromptEventForUser(userId, ios),
    ]);
    assert.equal(firstResults.filter((state) => state.automaticPromptClaimGranted).length, 1);
    assert.ok(firstResults.every((state) => state.lastAutomaticPromptShownAt === null));
    const [winner, loser] = firstResults[0]?.automaticPromptClaimGranted ? [web, ios] : [ios, web];
    assert.equal((await recordFeedbackPromptEventForUser(userId, winner)).automaticPromptClaimGranted, true);
    assert.equal((await recordFeedbackPromptEventForUser(otherUserId, outsideAccount)).automaticPromptClaimGranted, true);
    assert.equal(await loadUnionFingerprint(), fingerprintBeforeClaim);
    await transferGuestFeedback();
    assert.equal(await loadUnionFingerprint(), fingerprintBeforeClaim);
    await recordFeedbackPromptEventForUser(userId, { ...outsideAccount, eventType: "automatic_prompt_claim_cancelled" });
    assert.equal((await recordFeedbackPromptEventForUser(otherUserId, outsideAccount)).automaticPromptClaimGranted, true);

    await recordFeedbackPromptEventForUser(userId, { ...winner, eventType: "automatic_prompt_claim_cancelled" });
    assert.equal((await recordFeedbackPromptEventForUser(userId, loser)).automaticPromptClaimGranted, true);
    assert.equal(await loadUnionFingerprint(), fingerprintBeforeClaim);
    const showing = { ...loser, eventType: "automatic_prompt_shown" } as const;
    const shown = await recordFeedbackPromptEventForUser(userId, showing);
    assert.ok(shown.lastAutomaticPromptShownAt);
    assert.deepEqual(await recordFeedbackPromptEventForUser(userId, showing), shown);
    assert.notEqual(await loadUnionFingerprint(), fingerprintBeforeClaim);
    await recordFeedbackPromptEventForUser(userId, { ...loser, eventType: "automatic_prompt_claim_cancelled" });

    const nextAttempt = { ...winner, feedbackPromptEventId: randomUUID() };
    assert.equal((await recordFeedbackPromptEventForUser(userId, nextAttempt)).automaticPromptClaimGranted, false);
    await owner.query(
      `UPDATE support.feedback_prompt_events
       SET created_at_server = now() - INTERVAL '30 days' + INTERVAL '1 hour'
       WHERE feedback_prompt_event_id = $1`,
      [loser.feedbackPromptEventId],
    );
    assert.equal((await recordFeedbackPromptEventForUser(userId, nextAttempt)).automaticPromptClaimGranted, false);
    await owner.query(
      `UPDATE support.feedback_prompt_events
       SET created_at_server = now() - INTERVAL '30 days' - INTERVAL '1 hour'
       WHERE feedback_prompt_event_id = $1`,
      [loser.feedbackPromptEventId],
    );
    assert.equal((await recordFeedbackPromptEventForUser(userId, nextAttempt)).automaticPromptClaimGranted, true);

    await owner.query(
      "UPDATE support.feedback_prompt_claims SET claimed_at = now() - INTERVAL '31 days' WHERE user_id = $1",
      [otherUserId],
    );
    assert.equal((await recordFeedbackPromptEventForUser(otherUserId, outsideAccount)).automaticPromptClaimGranted, false);
    const legacyShowing = { ...outsideAccount, feedbackPromptEventId: randomUUID(), eventType: "automatic_prompt_shown" } as const;
    await recordFeedbackPromptEventForUser(otherUserId, legacyShowing);
    await transferGuestFeedback();
    const transferred = await owner.query<{ user_id: string }>(
      "SELECT user_id FROM support.feedback_prompt_events WHERE feedback_prompt_event_id = $1",
      [legacyShowing.feedbackPromptEventId],
    );
    assert.equal(transferred.rows[0]?.user_id, userId);
  } finally {
    await owner.query("ROLLBACK");
    await owner.query("DELETE FROM org.workspaces WHERE workspace_id = $1", [targetWorkspace]);
    await owner.query("DELETE FROM org.user_settings WHERE user_id = ANY($1::text[])", [[userId, otherUserId]]);
    await owner.end();
  }
});

async function waitForBlockedQuery(owner: pg.Pool, queryPrefix: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  do {
    const { rows } = await owner.query(
      `SELECT pid FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE $1`,
      [`${queryPrefix}%`],
    );
    if (rows.length > 0) return;
    await setTimeout(20);
  } while (Date.now() < deadline);
  throw new Error(`Timed out observing the blocked feedback query: ${queryPrefix}`);
}

test("a reply started while a showing is waiting for the account lock follows the showing", async () => {
  await withPostgresIntegrationFixture(async ({ ownerPool, userId }) => {
    const claim = makeEvent(null, "web");
    assert.equal((await recordFeedbackPromptEventForUser(userId, claim)).automaticPromptClaimGranted, true);
    const owner = await ownerPool.connect();
    const operations: Array<Promise<object>> = [];
    try {
      await owner.query("BEGIN");
      await owner.query("SELECT user_id FROM org.user_settings WHERE user_id = $1 FOR UPDATE", [userId]);
      const showing = recordFeedbackPromptEventForUser(userId, { ...claim, eventType: "automatic_prompt_shown" });
      operations.push(showing);
      await waitForBlockedQuery(ownerPool, "SELECT user_id FROM org.user_settings");
      const reply = storeFeedbackSubmissionForUser(userId, null, {
        feedbackSubmissionId: randomUUID(),
        workspaceId: null,
        installationId: null,
        platform: "web",
        appVersion: null,
        locale: null,
        timezone: null,
        createdAtClient: new Date().toISOString(),
        trigger: "automatic",
        message: "Feedback on the prompt",
      });
      operations.push(reply);
      await waitForBlockedQuery(ownerPool, "INSERT INTO support.feedback_submissions");
      await owner.query("COMMIT");
      const [confirmed, submitted] = await Promise.all([showing, reply]);
      assert.ok(confirmed.lastAutomaticPromptShownAt);
      assert.ok(confirmed.lastAutomaticPromptShownAt <= submitted.createdAtServer);
    } finally {
      await owner.query("ROLLBACK");
      owner.release();
      await Promise.allSettled(operations);
    }
  });
});
