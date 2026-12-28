import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { serve } from "@hono/node-server";
import pg from "pg";
import { ensureCognitoUserProfile } from "../../auth/ensureUser";
import { getSessionCsrfToken } from "../../auth/requestSecurity";
import { createApp } from "../../server/app";
import { ensureWorkspaceReplica } from "../../sync/identity/replica";
import { origin, signIn, waitForRow } from "../background/routeTestSupport";
import { browserGuestCookieName } from "../browser/cookie";
import { createBrowserGuestSession } from "../browser/session";
import { createGuestSession } from "../index";
import type { GuestSessionSnapshot, GuestUpgradeDroppedEntities } from "../types";

type Account = Readonly<{ userId: string; workspaceId: string }>;
type Fixture = Readonly<{
  guest: GuestSessionSnapshot;
  target: Account;
  cards: number;
  duplicates: number;
}>;

async function seed(client: pg.PoolClient, fixture: Fixture): Promise<GuestUpgradeDroppedEntities | undefined> {
  const { guest, target, cards, duplicates } = fixture;
  assert.ok(guest.platform);
  const installation = {
    installationId: randomUUID(), platform: guest.platform, appVersion: "postgres-integration",
    osName: null, deviceType: null, isAutomation: true, isTestDistribution: false,
  };
  const targetReplica = await ensureWorkspaceReplica({ ...target, ...installation });
  const guestReplica = await ensureWorkspaceReplica({
    workspaceId: guest.workspaceId, userId: guest.userId, ...installation,
  });

  // One imported answer per card. Events 1000 and 1001 share an otherwise empty local day.
  await client.query(
    `CREATE TEMP TABLE seed AS
     SELECT n, $2::uuid AS target_replica, gen_random_uuid() AS card_id, gen_random_uuid() AS operation_id,
       gen_random_uuid() AS original_card_id, gen_random_uuid() AS original_review_id,
       gen_random_uuid() AS duplicate_id,
       CASE n WHEN 1000 THEN overlay(gen_random_uuid()::text placing 'f' from 1 for 1)::uuid
              WHEN 1001 THEN overlay(gen_random_uuid()::text placing '0' from 1 for 1)::uuid
              ELSE gen_random_uuid() END AS review_id,
       CASE n WHEN 1000 THEN 'America/New_York' WHEN 1001 THEN 'Europe/Paris' ELSE 'UTC' END AS zone,
       CASE WHEN n IN (1000, 1001) THEN '2025-01-01 12:00Z'::timestamptz
            ELSE '2025-01-02 12:00Z'::timestamptz + n * interval '1 minute' END AS answered,
       'Which term matches definition number ' || n || '?' AS front,
       'Term ' || n || E'\\n\\nExample with **Markdown** and Unicode — café' AS back,
       ARRAY['import', 'chapter-' || (n % 100)] AS tags
     FROM generate_series(1, $1::int) AS n`, [cards, targetReplica],
  );
  for (const [workspace, replica, count] of [
    [target.workspaceId, targetReplica, duplicates], [guest.workspaceId, guestReplica, cards],
  ] as const) {
    if (count === 0) continue;
    const inserted = await client.query(
      `INSERT INTO content.cards (
         workspace_id, card_id, front_text, back_text, tags, metadata, created_at,
         client_updated_at, last_modified_by_replica_id, last_operation_id,
         reps, fsrs_card_state, fsrs_stability, fsrs_difficulty, fsrs_scheduled_days, fsrs_last_reviewed_at, due_at
       )
       SELECT $1, CASE WHEN $1 = $4::uuid THEN card_id ELSE original_card_id END,
         front, back, tags, '{"version":1,"source":null}', '2024-01-01 00:00Z', answered, $2,
         CASE WHEN $1 = $4::uuid THEN operation_id ELSE gen_random_uuid() END::text,
         1, 'review', 3.5, 5, 3, answered, answered + interval '72 hours'
       FROM seed WHERE n <= $3`, [workspace, replica, count, guest.workspaceId],
    );
    assert.equal(inserted.rowCount, count);
    await client.query(
      `INSERT INTO sync.hot_changes (workspace_id, entity_type, entity_id, action, replica_id, operation_id, client_updated_at)
       SELECT workspace_id, 'card', card_id::text, 'upsert', last_modified_by_replica_id, last_operation_id, client_updated_at
       FROM content.cards WHERE workspace_id = $1`, [workspace],
    );
  }
  const inserted = await client.query(
    `INSERT INTO content.review_events (
       workspace_id, replica_id, reviewed_by_user_id, card_id, review_event_id, client_event_id, rating,
       reviewed_at_client, reviewed_at_server, reviewed_time_zone, reviewed_local_date, reviewed_time_zone_source
     )
     SELECT $1, $2, $3, card_id, review_id, review_id::text, n % 4, answered, answered + interval '1 second',
       zone, timezone(zone, answered)::date, 'client' FROM seed ORDER BY n`,
    [guest.workspaceId, guestReplica, guest.userId],
  );
  assert.equal(inserted.rowCount, cards);
  if (duplicates === 0) return undefined;

  // The same installation previously imported these historical client events under different row IDs.
  for (const [account, replica] of [[target, targetReplica], [guest, guestReplica]] as const) {
    const result = await client.query(
      `INSERT INTO content.review_events (
         workspace_id, replica_id, reviewed_by_user_id, card_id, review_event_id, client_event_id, rating,
         reviewed_at_client, reviewed_at_server
       )
       SELECT $1, $2, $3, CASE WHEN $1 = $4::uuid THEN card_id ELSE original_card_id END,
         CASE WHEN $1 = $4::uuid THEN duplicate_id ELSE original_review_id END, original_review_id::text,
         2, answered - interval '100 days', answered - interval '99 days'
       FROM seed WHERE n <= $5 ORDER BY n`,
      [account.workspaceId, replica, account.userId, guest.workspaceId, duplicates],
    );
    assert.equal(result.rowCount, duplicates);
  }
  const ids = await client.query<{ duplicate_id: string }>(
    "SELECT duplicate_id FROM seed WHERE n <= $1 ORDER BY n", [duplicates],
  );
  return { cardIds: [], deckIds: [], mediaAssetIds: [], reviewEventIds: ids.rows.map((row) => row.duplicate_id) };
}

async function verify(client: pg.PoolClient, fixture: Fixture): Promise<void> {
  const { guest, target, cards, duplicates } = fixture;
  const counts = await client.query(
    `SELECT
       (SELECT count(*)::int FROM auth.guest_upgrade_history WHERE source_guest_user_id = $1) AS receipts,
       (SELECT count(*)::int FROM auth.guest_transfer_jobs WHERE guest_user_id = $1) AS jobs,
       (SELECT count(*)::int FROM org.workspaces WHERE workspace_id = $2) AS sources,
       (SELECT count(*)::int FROM content.cards WHERE workspace_id = $3) AS cards,
       (SELECT count(*)::int FROM content.review_events WHERE workspace_id = $3) AS reviews,
       (SELECT count(*)::int FROM sync.hot_changes WHERE workspace_id = $3 AND entity_type = 'card') AS changes,
       (SELECT sum(review_count)::int FROM progress.user_active_review_days WHERE reviewed_by_user_id = $4) AS answers`,
    [guest.userId, guest.workspaceId, target.workspaceId, target.userId],
  );
  assert.deepEqual(counts.rows, [{
    receipts: 1, jobs: 0, sources: 0, cards: cards + duplicates, reviews: cards + duplicates,
    changes: cards + duplicates, answers: cards,
  }]);
  const tie = await client.query(
    `SELECT review_count, time_zone, time_zone_source FROM progress.user_active_review_days
     WHERE reviewed_by_user_id = $1 AND local_date = '2025-01-01'`, [target.userId],
  );
  assert.deepEqual(tie.rows, [{ review_count: 2, time_zone: "America/New_York", time_zone_source: "client" }]);
  const missing = await client.query(
    `WITH missing_cards AS (
       SELECT card_id, front, back, tags, operation_id::text, answered, target_replica,
         answered + interval '72 hours', answered, 1, 'review', 3.5::float8, 5::float8, 3 FROM seed
       EXCEPT ALL
       SELECT card_id, front_text, back_text, tags, last_operation_id, client_updated_at, last_modified_by_replica_id,
         due_at, fsrs_last_reviewed_at, reps, fsrs_card_state, fsrs_stability, fsrs_difficulty, fsrs_scheduled_days
       FROM content.cards WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'active'
         AND card_type = 'basic' AND metadata = '{"version":1,"source":null}'::jsonb AND created_at = '2024-01-01 00:00Z'
     ), missing_changes AS (
       SELECT card_id::text, operation_id::text, target_replica, answered FROM seed
       EXCEPT ALL
       SELECT entity_id, operation_id, replica_id, client_updated_at FROM sync.hot_changes
       WHERE workspace_id = $1 AND entity_type = 'card' AND action = 'upsert'
     ), missing_reviews AS (
       SELECT review_id, card_id, review_id::text, n % 4, target_replica, answered,
         answered + interval '1 second', zone, timezone(zone, answered)::date, n + $3::int FROM seed
       EXCEPT ALL
       SELECT review_event_id, card_id, client_event_id, rating, replica_id, reviewed_at_client,
         reviewed_at_server, reviewed_time_zone, reviewed_local_date, row_number() OVER (ORDER BY review_sequence)
       FROM content.review_events WHERE workspace_id = $1 AND reviewed_by_user_id = $2
     ), missing_originals AS (
       SELECT original_review_id, original_card_id, original_review_id::text FROM seed WHERE n <= $3
       EXCEPT ALL
       SELECT review_event_id, card_id, client_event_id FROM content.review_events
       WHERE workspace_id = $1 AND reviewed_by_user_id = $2
     )
     SELECT (SELECT count(*)::int FROM missing_cards) AS cards,
       (SELECT count(*)::int FROM missing_changes) AS changes,
       (SELECT count(*)::int FROM missing_reviews) AS reviews,
       (SELECT count(*)::int FROM missing_originals) AS originals`,
    [target.workspaceId, target.userId, duplicates],
  );
  assert.deepEqual(missing.rows, [{ cards: 0, changes: 0, reviews: 0, originals: 0 }]);
}

const pending = { status: "pending", retryAfterMs: 2000 };
type Reply = Readonly<{ status: number; body: string }>;
type Completion = () => Promise<Reply>;

async function overlap(t: TestContext, owner: pg.Pool, fixture: Fixture, complete: Completion): Promise<void> {
  const blocker = await owner.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query("SET LOCAL idle_in_transaction_session_timeout = '15s'");
    await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 1::bigint))", [fixture.guest.workspaceId]);
    const start = performance.now();
    const first = await complete();
    assert.equal(first.status, 202, first.body);
    assert.deepEqual(JSON.parse(first.body), pending);
    const pid = (await blocker.query("SELECT pg_backend_pid()::text AS pid")).rows[0].pid;
    await waitForRow(owner, "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND usename = 'backend_app'", pid);
    await sleep(pending.retryAfterMs);
    const second = await complete();
    assert.equal(second.status, 202, second.body);
    assert.deepEqual(JSON.parse(second.body), pending);
    await blocker.query("COMMIT");
    t.diagnostic(`forced overlap including first POST and retry delay: ${Math.round(performance.now() - start)} ms`);
  } finally { blocker.release(true); }
}

async function untilComplete(complete: Completion, deadline: number): Promise<Reply> {
  do {
    const result = await complete();
    if (result.status === 200) return result;
    assert.equal(result.status, 202, result.body);
    assert.deepEqual(JSON.parse(result.body), pending);
    await sleep(pending.retryAfterMs);
  } while (performance.now() < deadline);
  assert.fail("Guest transfer kept returning pending");
}

for (const scenario of [
  { admission: "browser", cards: 20_000, duplicates: 0 },
  { admission: "legacy", cards: 20_000, duplicates: 0 },
  { admission: "native", cards: 100_000, duplicates: 100_000 },
] as const) {
  const { admission, cards, duplicates } = scenario;
  test(`${admission}: transfer ${cards} cards, ${cards} reviews and ${duplicates} duplicate client events`,
    { timeout: 360_000 }, async (t) => {
      assert.equal(process.env.POSTGRES_INTEGRATION_GUEST_SCALE, "1");
      assert.ok(process.env.POSTGRES_INTEGRATION_EXPECTED_DATABASE_OID);
      assert.ok(process.env.TEST_DATABASE_ADMIN_URL);
      assert.equal(process.env.NIBOMO_DEPLOYMENT, "standalone");
      assert.equal(process.env.AWS_LAMBDA_FUNCTION_NAME, undefined);
      const owner = new pg.Pool({ connectionString: process.env.TEST_DATABASE_ADMIN_URL });
      t.after(() => owner.end());
      const subject = randomUUID();
      const token = await signIn(t, owner, subject);
      const account = await ensureCognitoUserProfile(subject, null);
      assert.ok(account.selectedWorkspaceId);
      const target = { workspaceId: account.selectedWorkspaceId, userId: account.userId };
      const browser = admission === "browser";
      const guest = browser
        ? await createBrowserGuestSession(randomBytes(32).toString("hex"), null)
        : await createGuestSession("android", null);
      const fixture = { guest, target, cards, duplicates };
      const client = await owner.connect();
      try {
        const droppedEntities = await seed(client, fixture);
        const server = serve({ fetch: createApp("/v1").fetch, hostname: "127.0.0.1", port: 0 });
        t.after(async () => { await server[Symbol.asyncDispose](); });
        await once(server, "listening");
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        const url = `http://127.0.0.1:${address.port}/v1/guest-auth/${browser ? "browser/" : ""}upgrade`;
        const headers: Record<string, string> = browser
          ? { origin, cookie: `session=${token}; ${browserGuestCookieName}=${guest.guestToken}`, "x-csrf-token": await getSessionCsrfToken(token) }
          : { authorization: `Bearer ${token}` };
        const post = (action: string, body: string) => fetch(`${url}/${action}`, {
          method: "POST", headers: { ...headers, "content-type": "application/json" }, body,
          signal: AbortSignal.any([t.signal, AbortSignal.timeout(admission === "legacy" ? 120_000 : 20_000)]),
        });
        const proof = { ...(browser ? {} : { guestToken: guest.guestToken }), guestWorkspaceSyncedAndOutboxDrained: true };
        const prepare = await post("prepare", JSON.stringify(proof));
        assert.equal(prepare.status, 200, await prepare.clone().text());
        assert.deepEqual(await prepare.json(), { mode: "merge_required" });
        const request = JSON.stringify({
          ...proof, selection: { type: "existing", workspaceId: target.workspaceId }, supportsDroppedEntities: true,
          ...(admission === "legacy" ? {} : { supportsBackgroundTransfer: true }),
        });
        const complete: Completion = async () => {
          const start = performance.now();
          const response = await post("complete", request);
          const body = await response.text();
          t.diagnostic(`HTTP ${response.status} in ${Math.round(performance.now() - start)} ms, ${Buffer.byteLength(body)} bytes`);
          return { status: response.status, body };
        };
        if (admission !== "legacy") await overlap(t, owner, fixture, complete);
        const start = performance.now();
        if (admission !== "legacy") await sleep(pending.retryAfterMs);
        const first = admission === "legacy" ? await complete() : await untilComplete(complete, start + 270_000);
        assert.equal(first.status, 200, first.body);
        t.diagnostic(`time to 200 including polling, excluding forced overlap: ${Math.round(performance.now() - start)} ms`);
        const result = JSON.parse(first.body);
        assert.deepEqual(Object.keys(result).sort(), droppedEntities ? ["droppedEntities", "workspace"] : ["workspace"]);
        assert.equal(result.workspace.workspaceId, target.workspaceId);
        assert.equal(result.workspace.isSelected, true);
        assert.deepEqual(result.droppedEntities, droppedEntities);
        await verify(client, fixture);

        // A client that lost the success response has only the original authenticated POST.
        const replayStart = performance.now();
        const replay = admission === "legacy" ? await complete() : await untilComplete(complete, replayStart + 15_000);
        assert.equal(replay.status, 200, replay.body);
        t.diagnostic(`committed replay including any retries: ${Math.round(performance.now() - replayStart)} ms`);
        assert.deepEqual(JSON.parse(replay.body), result);
        await verify(client, fixture);
        t.diagnostic(`verified one receipt, source cleanup, cards, hot changes, review order, active days and replay`);
      } finally { client.release(true); }
    });
}
