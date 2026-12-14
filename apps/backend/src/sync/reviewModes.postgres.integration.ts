import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  queryWithUserScope,
  queryWithWorkspaceScope,
  transactionWithUserScope,
  type WorkspaceDatabaseScope,
} from "../database";
import { loadUserActiveReviewLocalDatesInExecutor } from "../progress/activeReviewDays/activeReviewDays";
import { withPostgresIntegrationFixture } from "../testSupport/postgresIntegration";
import { ensureSystemWorkspaceReplica } from "./identity/replica";

const insertDeferral = `
  INSERT INTO content.review_deferrals (
    user_id, workspace_id, card_id, last_modified_by_replica_id, last_operation_id,
    client_updated_at, observed_fsrs_last_reviewed_at, observed_maintenance_revision, deferred_until
  ) VALUES ($1, $2, $3, $4, $5, now(), NULL, 0, now() + interval '2 hours')
  RETURNING deferral_id`;

const insertAnswer = `
  INSERT INTO content.practice_answers (
    user_id, workspace_id, card_id, replica_id, attempt_id, session_id, rating,
    answered_at_client, time_zone, local_date, delay_seconds, shown_early
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, '2026-03-01 23:30Z', 'Europe/Paris', '2026-03-02', $8, TRUE)
  RETURNING practice_sequence`;

type VisibleRows = Readonly<{ cards: number; holds: number; answers: number }>;

async function visibleRows(scope: WorkspaceDatabaseScope, cardId: string): Promise<VisibleRows> {
  const result = await queryWithWorkspaceScope<VisibleRows>(
    scope,
    `SELECT (SELECT count(*)::int FROM content.cards WHERE card_id = $1) AS cards,
            (SELECT count(*)::int FROM content.review_deferrals WHERE card_id = $1) AS holds,
            (SELECT count(*)::int FROM content.practice_answers WHERE card_id = $1) AS answers`,
    [cardId],
  );
  return result.rows[0];
}

test("members sharing a card have independent private holds and append-only practice histories", async () => {
  await withPostgresIntegrationFixture(async (owner) => {
    const { userId, workspaceId, cardId, replicaId, ownerPool } = owner;
    const key = [userId, workspaceId, cardId, replicaId];
    const hold = [...key, randomUUID()];
    const sessionId = randomUUID();
    const answer = [...key, randomUUID(), sessionId, 0, 60];
    const { rows: [first] } = await queryWithWorkspaceScope<{ deferral_id: string }>(owner, insertDeferral, hold);
    await assert.rejects(queryWithWorkspaceScope(owner, insertDeferral, hold), { code: "23505" });
    const { rows: [attempt] } = await queryWithWorkspaceScope<{ practice_sequence: string }>(owner, insertAnswer, answer);
    await assert.rejects(queryWithWorkspaceScope(owner, insertAnswer, answer), { code: "23505" });
    for (const [rating, delay] of [[-1, 60], [4, 60], [2, 0]]) {
      await assert.rejects(
        queryWithWorkspaceScope(owner, insertAnswer, [...key, randomUUID(), sessionId, rating, delay]),
        { code: "23514" },
      );
    }
    assert.deepEqual(await visibleRows(owner, cardId), { cards: 1, holds: 1, answers: 1 });
    assert.deepEqual(await visibleRows({ userId, workspaceId: owner.outOfScopeWorkspaceId }, cardId),
      { cards: 0, holds: 0, answers: 0 });

    await withPostgresIntegrationFixture(async (other) => {
      const member = { userId: other.userId, workspaceId };
      await ownerPool.query("INSERT INTO org.workspace_memberships (user_id, workspace_id, role) VALUES ($1, $2, 'member')",
        [member.userId, workspaceId]);
      assert.deepEqual(await visibleRows(member, cardId), { cards: 1, holds: 0, answers: 0 });
      assert.equal((await queryWithWorkspaceScope(member,
        "UPDATE content.review_deferrals SET deferred_until = NULL, deleted_at = now() WHERE deferral_id = $1",
        [first.deferral_id])).rowCount, 0);
      await assert.rejects(queryWithWorkspaceScope(member, insertAnswer, answer), { code: "42501" });

      const memberReplica = await ensureSystemWorkspaceReplica({
        ...member, actorKind: "ai_chat", actorKey: randomUUID(), platform: "system", appVersion: null, signal: null,
      });
      const memberKey = [member.userId, workspaceId, cardId, memberReplica];
      await assert.rejects(queryWithWorkspaceScope(member, insertDeferral,
        [member.userId, workspaceId, other.cardId, memberReplica, randomUUID()]), { code: "42501" });
      for (const invalidReplica of [owner.replicaId, other.replicaId]) {
        const invalidKey = [member.userId, workspaceId, cardId, invalidReplica];
        await assert.rejects(queryWithWorkspaceScope(member, insertDeferral,
          [...invalidKey, randomUUID()]), { code: "42501" });
        await assert.rejects(queryWithWorkspaceScope(member, insertAnswer,
          [...invalidKey, randomUUID(), sessionId, 1, 600]), { code: "42501" });
      }
      const memberHold = await queryWithWorkspaceScope<{ deferral_id: string }>(
        member, insertDeferral, [...memberKey, randomUUID()],
      );
      assert.notEqual(memberHold.rows[0].deferral_id, first.deferral_id);
      await queryWithWorkspaceScope(member, insertAnswer, [...memberKey, randomUUID(), randomUUID(), 3, 1200]);
      assert.deepEqual(await visibleRows(member, cardId), { cards: 1, holds: 1, answers: 1 });
      assert.deepEqual(await visibleRows(owner, cardId), { cards: 1, holds: 1, answers: 1 });
      await ownerPool.query("DELETE FROM org.workspace_memberships WHERE user_id = $1 AND workspace_id = $2",
        [member.userId, workspaceId]);
      assert.deepEqual(await visibleRows(member, cardId), { cards: 0, holds: 0, answers: 0 });
    });

    const cleared = await queryWithWorkspaceScope(owner,
      `UPDATE content.review_deferrals SET deferred_until = NULL, deleted_at = now(), updated_at = now()
       WHERE card_id = $1 RETURNING deferral_id, deferred_until`, [cardId]);
    assert.deepEqual(cleared.rows, [{ deferral_id: first.deferral_id, deferred_until: null }]);
    await assert.rejects(queryWithWorkspaceScope(owner, insertDeferral, hold), { code: "23505" });
    await assert.rejects(queryWithWorkspaceScope(owner,
      "UPDATE content.review_deferrals SET deferral_id = $1", [randomUUID()]), { code: "42501" });
    await assert.rejects(queryWithWorkspaceScope(owner,
      "UPDATE content.practice_answers SET rating = 1", []), { code: "42501" });
    await assert.rejects(queryWithWorkspaceScope(owner,
      "DELETE FROM content.practice_answers", []), { code: "42501" });

    const next = await queryWithWorkspaceScope<{ practice_sequence: string }>(
      owner, insertAnswer, [...key, randomUUID(), sessionId, 2, 900],
    );
    assert.ok(BigInt(next.rows[0].practice_sequence) > BigInt(attempt.practice_sequence));
    await ownerPool.query("DELETE FROM content.cards WHERE card_id = $1", [cardId]);
    assert.deepEqual(await visibleRows(owner, cardId), { cards: 0, holds: 0, answers: 2 });
    await ownerPool.query("DELETE FROM org.user_settings WHERE user_id = $1", [userId]);
    assert.equal((await ownerPool.query("SELECT 1 FROM content.practice_answers WHERE card_id = $1", [cardId])).rowCount, 0);
  });
});

test("legacy review writes and practice-only days share one active date per account", async () => {
  await withPostgresIntegrationFixture(async ({ userId }) => {
    const scope = { userId };
    const review = `
      INSERT INTO progress.user_active_review_days AS day (
        reviewed_by_user_id, local_date, review_count, first_reviewed_at_client,
        last_reviewed_at_client, time_zone, time_zone_source
      ) VALUES ($1, $2, 1, $2::date, $2::date, 'UTC', 'client')
      ON CONFLICT (reviewed_by_user_id, local_date) DO UPDATE SET review_count = day.review_count + 1
      RETURNING review_count, practice_count`;
    const practice = `
      INSERT INTO progress.user_active_review_days AS day (
        reviewed_by_user_id, local_date, review_count, practice_count,
        first_reviewed_at_client, last_reviewed_at_client, time_zone, time_zone_source
      ) VALUES ($1, $2, 0, 1, $2::date, $2::date, 'UTC', 'client')
      ON CONFLICT (reviewed_by_user_id, local_date) DO UPDATE SET practice_count = day.practice_count + 1
      RETURNING review_count, practice_count`;
    const first = [userId, "2026-03-01"];
    const second = [userId, "2026-03-02"];
    assert.deepEqual((await queryWithUserScope(scope, review, first)).rows, [{ review_count: 1, practice_count: 0 }]);
    assert.deepEqual((await queryWithUserScope(scope, practice, second)).rows, [{ review_count: 0, practice_count: 1 }]);
    assert.deepEqual((await queryWithUserScope(scope, practice, first)).rows, [{ review_count: 1, practice_count: 1 }]);
    assert.deepEqual(await transactionWithUserScope(scope, (executor) =>
      loadUserActiveReviewLocalDatesInExecutor(executor, userId)), ["2026-03-01", "2026-03-02"]);
    assert.deepEqual((await queryWithUserScope(scope, review, second)).rows, [{ review_count: 1, practice_count: 1 }]);
    for (const counts of [[0, 0], [-1, 2], [2, -1]]) {
      await assert.rejects(
        queryWithUserScope(scope, "UPDATE progress.user_active_review_days SET review_count = $1, practice_count = $2", counts),
        { code: "23514" },
      );
    }
  });
});

test("review settings have positive defaults for preexisting accounts and legacy inserts", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    for (const userId of ["local", fixture.userId]) {
      const settings = await queryWithUserScope({ userId },
        `SELECT review_later_enabled, review_later_delay_seconds, practice_again_seconds,
                practice_hard_seconds, practice_good_seconds, practice_easy_seconds, practice_later_seconds
         FROM org.user_settings WHERE user_id = $1`, [userId]);
      assert.deepEqual(settings.rows, [{
        review_later_enabled: true, review_later_delay_seconds: 7200,
        practice_again_seconds: 60, practice_hard_seconds: 600, practice_good_seconds: 900,
        practice_easy_seconds: 1200, practice_later_seconds: 1500,
      }]);
    }
    await assert.rejects(queryWithUserScope(fixture,
      "UPDATE org.user_settings SET review_later_delay_seconds = 0", []), { code: "23514" });
    await assert.rejects(queryWithUserScope(fixture,
      "UPDATE org.user_settings SET practice_later_seconds = -1", []), { code: "23514" });
  });
});

test("sync partitions accept both operation kinds and keep practice out of hot changes", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const stamps = ["2026-01-02", "2027-01-02", "2028-01-02"];
    const operations = await queryWithWorkspaceScope(fixture,
      `INSERT INTO sync.applied_operations_current (
         workspace_id, replica_id, operation_id, operation_type, entity_type, entity_id, client_updated_at, applied_at
       ) SELECT $1, $2, gen_random_uuid(), action, entity, gen_random_uuid(), now(), stamp
         FROM unnest($3::timestamptz[]) AS stamp
         CROSS JOIN (VALUES ('card', 'upsert'), ('review_event', 'append'),
                            ('review_deferral', 'upsert'), ('practice_answer', 'append')) AS kind(entity, action)`,
      [fixture.workspaceId, fixture.replicaId, stamps]);
    assert.equal(operations.rowCount, stamps.length * 4);
    const hot = (entityType: string) => queryWithWorkspaceScope(fixture,
      `INSERT INTO sync.hot_changes (
         workspace_id, replica_id, operation_id, action, entity_type, entity_id, client_updated_at, recorded_at
       ) SELECT $1, $2, gen_random_uuid(), 'upsert', $3, gen_random_uuid(), now(), stamp
         FROM unnest($4::timestamptz[]) AS stamp`,
      [fixture.workspaceId, fixture.replicaId, entityType, stamps]);
    assert.equal((await hot("media_asset")).rowCount, stamps.length);
    assert.equal((await hot("review_deferral")).rowCount, stamps.length);
    await assert.rejects(hot("practice_answer"), { code: "23514" });
  });
});
