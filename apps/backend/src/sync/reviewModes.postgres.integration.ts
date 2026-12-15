import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { submitReview } from "../cards";
import {
  queryWithUserScope,
  queryWithWorkspaceScope,
  transactionWithUserScope,
  transactionWithWorkspaceScope,
  type WorkspaceDatabaseScope,
} from "../database";
import { transactionWithWorkspaceScopeReportingContentWrites } from "../productAnalytics/serverFacts/contentWrites";
import { createPostCommitAnalyticsBudget } from "../productAnalytics/serverFacts/postCommitBudget";
import { emitCollectedPracticeAnswers } from "../productAnalytics/serverFacts/practiceAnswers";
import { loadUserActiveReviewLocalDatesInExecutor } from "../progress/activeReviewDays/activeReviewDays";
import { withPostgresIntegrationFixture, type PostgresIntegrationFixture } from "../testSupport/postgresIntegration";
import { createWorkspaceForUser, resetWorkspaceProgressConfirmationText, resetWorkspaceProgressForUser } from "../workspaces";
import {
  parseSyncPullInput,
  parseSyncPushInput,
  parseSyncReviewHistoryImportInput,
  parseSyncReviewHistoryPullInput,
  type PracticeAnswerInput,
  type SyncPushInput,
  type SyncPushOperation,
  type SyncReviewHistoryPullInput,
} from "./contracts/input";
import type { SyncPushOperationResult, SyncReviewHistoryPullResult } from "./contracts/types";
import { ensureSystemWorkspaceReplica, ensureWorkspaceReplicaInExecutor } from "./identity/replica";
import { appendPracticeAnswerInExecutor, type PracticeAnswerAppendResult } from "./practiceAnswers";
import { lockWorkspaceSyncMetadataForHotChangesInExecutor } from "./replication/changes";
import { processSyncPull } from "./replication/hotPull";
import { processSyncPush, processSyncPushOperationsInExecutor } from "./replication/push";
import { processSyncReviewHistoryImport, processSyncReviewHistoryPull } from "./replication/reviewHistory";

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

function practiceAttempt(cardId: string, answeredAtClient: string): PracticeAnswerInput {
  return {
    attemptId: randomUUID(), cardId, sessionId: randomUUID(), rating: 0,
    answeredAtClient, timeZone: "Europe/Paris", delaySeconds: 60, shownEarly: false,
  };
}

async function appendPractice(
  writer: WorkspaceDatabaseScope & Readonly<{ replicaId: string }>,
  answer: PracticeAnswerInput,
): Promise<PracticeAnswerAppendResult> {
  return transactionWithWorkspaceScope(writer, async (executor) => {
    const lock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, writer.workspaceId);
    return appendPracticeAnswerInExecutor(executor, writer.userId, lock, writer.replicaId, answer);
  });
}

async function pullHistory(
  scope: WorkspaceDatabaseScope,
  page: Pick<SyncReviewHistoryPullInput, "installationId" | "afterReviewSequenceId" | "afterPracticeSequenceId" | "limit">,
): Promise<SyncReviewHistoryPullResult> {
  const input = parseSyncReviewHistoryPullInput({ platform: "web", isAutomation: true, ...page });
  return processSyncReviewHistoryPull(scope.workspaceId, scope.userId, input);
}

async function importReviews(
  scope: WorkspaceDatabaseScope,
  cardId: string,
  instants: ReadonlyArray<string>,
): Promise<number> {
  const input = parseSyncReviewHistoryImportInput({
    installationId: randomUUID(), platform: "ios", isAutomation: true,
    reviewEvents: instants.map((instant) => ({
      reviewEventId: randomUUID(), workspaceId: scope.workspaceId, cardId, clientEventId: randomUUID(),
      rating: 2, reviewedAtClient: instant, reviewedAtServer: instant, reviewedTimeZone: "UTC",
    })),
  });
  const result = await processSyncReviewHistoryImport(scope.workspaceId, scope.userId, input);
  assert.equal(result.importedCount, instants.length);
  return result.nextReviewSequenceId;
}

test("offline practice credits each local date once alongside regular reviews without changing the card or public facts", async () => {
  await withPostgresIntegrationFixture(async (owner) => {
    const { userId, workspaceId, cardId, ownerPool } = owner;
    const cardState = async () => (await ownerPool.query(
      "SELECT * FROM content.cards WHERE card_id = $1", [cardId],
    )).rows;
    const initialCard = await cardState();
    const last = practiceAttempt(cardId, "2026-03-02T22:59:59.999Z");
    const midnight = practiceAttempt(cardId, "2026-03-02T23:00:00.000Z");
    const earliest = practiceAttempt(cardId, "2026-03-01T23:30:00.000Z");
    assert.equal((await appendPractice(owner, last)).status, "applied");
    await importReviews(owner, cardId, ["2026-03-02T00:05:00.000Z"]);
    assert.equal((await appendPractice(owner, midnight)).status, "applied");

    await transactionWithWorkspaceScope(owner, async (executor) => {
      const lock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
      const append = (answer: PracticeAnswerInput) => appendPracticeAnswerInExecutor(executor, userId, lock, owner.replicaId, answer);
      const invalid: ReadonlyArray<Partial<PracticeAnswerInput>> = [
        { attemptId: "" }, { sessionId: "invalid" }, { cardId: "invalid" }, { answeredAtClient: "2026-02-29T12:00:00Z" },
        { timeZone: "Invalid/Zone" }, { timeZone: "+01:00" }, { delaySeconds: 0 }, { delaySeconds: 1.5 },
        { delaySeconds: 2_147_483_648 },
      ];
      for (const change of invalid) {
        assert.equal((await append({ ...earliest, ...change })).status, "rejected");
      }
      assert.equal((await append({ ...earliest, timeZone: "europe/paris" })).status, "applied");
      const conflicts: ReadonlyArray<Partial<PracticeAnswerInput>> = [
        { rating: 3 }, { sessionId: randomUUID() }, { answeredAtClient: midnight.answeredAtClient },
        { timeZone: "UTC" }, { delaySeconds: 120 }, { shownEarly: true }, { cardId: randomUUID() },
      ];
      for (const change of conflicts) {
        assert.equal((await append({ ...earliest, ...change })).status, "rejected");
      }
    });
    const retryReplica = await ensureSystemWorkspaceReplica({
      userId, workspaceId, actorKind: "ai_chat", actorKey: randomUUID(), platform: "system", appVersion: null, signal: null,
    });
    assert.deepEqual(await appendPractice({ userId, workspaceId, replicaId: retryReplica },
      { ...earliest, answeredAtClient: "2026-03-01T23:30:00Z" }), { status: "duplicate" });

    const days = await queryWithUserScope(owner,
      `SELECT to_char(local_date, 'YYYY-MM-DD') AS day, review_count, practice_count,
              first_reviewed_at_client, last_reviewed_at_client, time_zone, time_zone_source
       FROM progress.user_active_review_days WHERE reviewed_by_user_id = $1 ORDER BY local_date`, [userId]);
    assert.deepEqual(days.rows, [
      {
        day: "2026-03-02", review_count: 1, practice_count: 2,
        first_reviewed_at_client: new Date(earliest.answeredAtClient), last_reviewed_at_client: new Date(last.answeredAtClient),
        time_zone: "Europe/Paris", time_zone_source: "client",
      },
      {
        day: "2026-03-03", review_count: 0, practice_count: 1,
        first_reviewed_at_client: new Date(midnight.answeredAtClient), last_reviewed_at_client: new Date(midnight.answeredAtClient),
        time_zone: "Europe/Paris", time_zone_source: "client",
      },
    ]);
    assert.deepEqual(await cardState(), initialCard);
    const activity = await ownerPool.query(
      `SELECT (SELECT count(*)::int FROM content.review_events WHERE workspace_id = $1) AS reviews,
              (SELECT count(*)::int FROM community.public_review_activity_facts WHERE reviewed_by_user_id = $2) AS facts,
              (SELECT count(*)::int FROM sync.hot_changes WHERE workspace_id = $1) AS hot`, [workspaceId, userId]);
    assert.deepEqual(activity.rows, [{ reviews: 1, facts: 1, hot: 0 }]);
  });
});

test("practice pages resume independently of review history and leave the legacy response unchanged", async () => {
  await withPostgresIntegrationFixture(async (owner) => {
    const reviewEnd = await importReviews(owner, owner.cardId, ["2026-04-04T10:00:00.000Z", "2026-04-04T11:00:00.000Z"]);
    const first = practiceAttempt(owner.cardId, "2026-04-02T10:00:00.000Z");
    const second: PracticeAnswerInput = {
      ...first, attemptId: randomUUID(), answeredAtClient: "2026-04-01T10:00:00.000Z", rating: 3,
      delaySeconds: 1200, shownEarly: true,
    };
    const accepted = await appendPractice(owner, first);
    assert.equal(accepted.status, "applied");
    assert.equal((await appendPractice(owner, second)).status, "applied");

    const legacy = { installationId: randomUUID(), afterReviewSequenceId: 0, limit: 1 };
    for (const afterPracticeSequenceId of [-1, 0.1, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(pullHistory(owner, { ...legacy, afterPracticeSequenceId }), { code: "SYNC_INVALID_INPUT" });
    }
    const reviews = await pullHistory(owner, legacy);
    assert.deepEqual(Object.keys(reviews).sort(), ["hasMore", "nextReviewSequenceId", "reviewEvents"]);
    assert.equal(reviews.reviewEvents.length, 1);
    assert.equal(reviews.hasMore, true);

    const start = { ...legacy, afterReviewSequenceId: reviewEnd, afterPracticeSequenceId: 0 };
    const page = await pullHistory(owner, start);
    assert.ok(page.nextPracticeSequenceId !== undefined && page.nextPracticeSequenceId > 0);
    assert.deepEqual(page, {
      reviewEvents: [], nextReviewSequenceId: reviewEnd, hasMore: false,
      practiceAnswers: [{
        ...first, workspaceId: owner.workspaceId, localDate: "2026-04-02",
        answeredAtServer: accepted.answeredAtServer, practiceSequenceId: page.nextPracticeSequenceId,
      }],
      nextPracticeSequenceId: page.nextPracticeSequenceId, practiceHasMore: true,
    });
    assert.deepEqual(await pullHistory(owner, start), page);
    const resumed = await pullHistory(owner, { ...start, afterPracticeSequenceId: page.nextPracticeSequenceId });
    assert.ok(resumed.nextPracticeSequenceId !== undefined && resumed.nextPracticeSequenceId > page.nextPracticeSequenceId);
    assert.deepEqual(resumed.practiceAnswers.map((answer) => answer.attemptId), [second.attemptId]);
    assert.equal(resumed.practiceAnswers[0].practiceSequenceId, resumed.nextPracticeSequenceId);
    assert.equal(resumed.practiceHasMore, false);
    const practiceEnd = resumed.nextPracticeSequenceId;
    const reviewsOnly = await pullHistory(owner, { ...legacy, afterPracticeSequenceId: practiceEnd });
    assert.deepEqual(reviewsOnly, {
      ...reviews, practiceAnswers: [], nextPracticeSequenceId: practiceEnd, practiceHasMore: false,
    });
    const mixed = await pullHistory(owner, { ...legacy, afterPracticeSequenceId: 0 });
    assert.deepEqual(mixed, {
      ...reviews, practiceAnswers: page.practiceAnswers, nextPracticeSequenceId: page.nextPracticeSequenceId, practiceHasMore: true,
    });
  });
});

test("private attempts stay in the authenticated account and workspace and survive card removal", async () => {
  await withPostgresIntegrationFixture(async (owner) => {
    const answer = practiceAttempt(owner.cardId, "2026-03-01T22:30:00.000Z");
    const start = { installationId: randomUUID(), afterReviewSequenceId: 0, afterPracticeSequenceId: 0, limit: 10 };
    const empty = {
      reviewEvents: [], nextReviewSequenceId: 0, hasMore: false,
      practiceAnswers: [], nextPracticeSequenceId: 0, practiceHasMore: false,
    };
    assert.equal((await appendPractice(owner, answer)).status, "applied");
    const original = await pullHistory(owner, start);
    assert.deepEqual(original.practiceAnswers?.map((row) => row.attemptId), [answer.attemptId]);
    await withPostgresIntegrationFixture(async (other) => {
      const member = { userId: other.userId, workspaceId: owner.workspaceId };
      const otherWorkspace = { userId: owner.userId, workspaceId: other.workspaceId };
      await owner.ownerPool.query(
        `INSERT INTO org.workspace_memberships (user_id, workspace_id, role)
         VALUES ($1, $2, 'member'), ($3, $4, 'member')`,
        [member.userId, member.workspaceId, otherWorkspace.userId, otherWorkspace.workspaceId],
      );
      const memberStart = { ...start, installationId: randomUUID() };
      assert.deepEqual(await pullHistory(member, memberStart), empty);
      assert.deepEqual(await pullHistory(otherWorkspace, start), empty);
      const replicaId = await ensureSystemWorkspaceReplica({
        ...member, actorKind: "ai_chat", actorKey: randomUUID(), platform: "system", appVersion: null, signal: null,
      });
      const writer = { ...member, replicaId };
      assert.equal((await appendPractice(writer, answer)).status, "rejected");
      assert.equal((await appendPractice(writer, { ...answer, attemptId: randomUUID(), cardId: other.cardId })).status, "rejected");
      const memberAnswer = { ...answer, attemptId: randomUUID() };
      assert.equal((await appendPractice(writer, memberAnswer)).status, "applied");
      const memberPage = await pullHistory(member, memberStart);
      assert.deepEqual(memberPage.practiceAnswers?.map((row) => row.attemptId), [memberAnswer.attemptId]);
      assert.deepEqual(await pullHistory(owner, start), original);
    });
    await owner.ownerPool.query("DELETE FROM content.cards WHERE card_id = $1", [owner.cardId]);
    assert.deepEqual(await appendPractice(owner, answer), { status: "duplicate" });
    assert.equal((await appendPractice(owner, { ...answer, attemptId: randomUUID() })).status, "rejected");
    assert.deepEqual(await pullHistory(owner, start), original);
  });
});

test("practice allocation is serialized until commit and a rollback leaves neither history nor an active day", async () => {
  await withPostgresIntegrationFixture(async (owner) => {
    const { workspaceId, userId, cardId, replicaId } = owner;
    const first = practiceAttempt(cardId, "2026-03-05T12:00:00.000Z");
    const second = practiceAttempt(cardId, "2026-03-06T12:00:00.000Z");
    const start = { installationId: randomUUID(), afterReviewSequenceId: 0, afterPracticeSequenceId: 0, limit: 1 };
    await transactionWithWorkspaceScope(owner, async (executor) => {
      const lock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
      const applied = await appendPracticeAnswerInExecutor(executor, userId, lock, replicaId, first);
      assert.equal(applied.status, "applied");
      await assert.rejects(transactionWithWorkspaceScope(owner, async (contender) => {
        await contender.query("SET LOCAL lock_timeout = '100ms'", []);
        const secondLock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(contender, workspaceId);
        return appendPracticeAnswerInExecutor(contender, userId, secondLock, replicaId, second);
      }), { code: "55P03" });
      const beforeCommit = await pullHistory(owner, start);
      assert.deepEqual(beforeCommit.practiceAnswers, []);
      assert.equal(beforeCommit.nextPracticeSequenceId, 0);
    });
    const committed = await pullHistory(owner, start);
    assert.deepEqual(committed.practiceAnswers?.map((row) => row.attemptId), [first.attemptId]);
    await assert.rejects(transactionWithWorkspaceScope(owner, async (executor) => {
      const lock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
      const applied = await appendPracticeAnswerInExecutor(executor, userId, lock, replicaId, second);
      assert.equal(applied.status, "applied");
      throw new Error("Interrupted push");
    }), /Interrupted push/);
    assert.deepEqual(await pullHistory(owner, start), committed);
    assert.deepEqual(await transactionWithUserScope(owner, (executor) =>
      loadUserActiveReviewLocalDatesInExecutor(executor, userId)), ["2026-03-05"]);
    assert.equal((await appendPractice(owner, second)).status, "applied");
    const next = await pullHistory(owner, { ...start, afterPracticeSequenceId: committed.nextPracticeSequenceId });
    assert.deepEqual(next.practiceAnswers?.map((row) => row.attemptId), [second.attemptId]);
  });
});

// Analytics stores UUID actors. Keep the fixture's original workspace for cross-scope references.
async function withPushWorkspace(
  run: (scope: WorkspaceDatabaseScope, other: PostgresIntegrationFixture) => Promise<void>,
): Promise<void> {
  await withPostgresIntegrationFixture(async (other) => {
    const userId = randomUUID();
    const { workspaceId } = await createWorkspaceForUser(userId, "Offline review");
    try {
      await run({ userId, workspaceId }, other);
    } finally {
      await other.ownerPool.query("DELETE FROM analytics.product_events WHERE workspace_id = $1", [workspaceId]);
      await other.ownerPool.query("DELETE FROM org.workspaces WHERE workspace_id = $1", [workspaceId]);
      await other.ownerPool.query("DELETE FROM sync.installations WHERE user_id IN ($1, $2)", [userId, other.userId]);
      await other.ownerPool.query("DELETE FROM org.user_settings WHERE user_id = $1", [userId]);
    }
  });
}

async function push(
  scope: WorkspaceDatabaseScope,
  device: Omit<SyncPushInput, "operations">,
  operations: ReadonlyArray<SyncPushOperation>,
): Promise<ReadonlyArray<SyncPushOperationResult>> {
  const input = parseSyncPushInput({ ...device, operations });
  const result = await processSyncPush(scope.workspaceId, scope.userId, input);
  assert.deepEqual(Object.keys(result), ["operations"]);
  return result.operations;
}

function cardOperation(cardId: string, createdAt: string) {
  return {
    operationId: randomUUID(), entityType: "card", action: "upsert", entityId: cardId, clientUpdatedAt: createdAt,
    payload: {
      cardId, createdAt, frontText: "Question", backText: "Answer", tags: [], deletedAt: null, dueAt: null,
      reps: 0, lapses: 0, fsrsCardState: "new", fsrsStepIndex: null, fsrsStability: null, fsrsDifficulty: null,
      fsrsLastReviewedAt: null, fsrsScheduledDays: null,
    },
  } satisfies SyncPushOperation;
}

function deferralOperation(cardId: string, clientUpdatedAt: string) {
  return {
    operationId: randomUUID(), entityType: "review_deferral", action: "upsert", entityId: cardId, clientUpdatedAt,
    payload: {
      cardId, fsrsLastReviewedAt: null, maintenanceRevision: 0,
      deferredUntil: new Date(Date.parse(clientUpdatedAt) + 7_200_000).toISOString(),
    },
  } satisfies SyncPushOperation;
}

function practiceOperation(answer: PracticeAnswerInput, operationId: string) {
  return {
    operationId, entityType: "practice_answer", action: "append", entityId: answer.attemptId,
    clientUpdatedAt: answer.answeredAtClient, payload: answer,
  } satisfies SyncPushOperation;
}

function receipt(
  { operationId, entityType, entityId }: SyncPushOperation,
  status: SyncPushOperationResult["status"],
  resultingHotChangeId: number | null,
  error: string | null,
): SyncPushOperationResult {
  return { operationId, entityType, entityId, status, resultingHotChangeId, error };
}

test("mixed offline push records each operation, credits one attempt and emits only the two accepted answer facts", async () => {
  await withPushWorkspace(async (scope, { ownerPool }) => {
    const { userId, workspaceId } = scope;
    const device = { installationId: randomUUID(), platform: "android", osName: "android", deviceType: "phone" } as const;
    const at = new Date(Math.floor(Date.now() / 1000) * 1000 - 3_600_000).toISOString();
    const card = cardOperation(randomUUID(), at);
    const answer = { ...practiceAttempt(card.entityId, at), rating: 2, delaySeconds: 900, shownEarly: true } as const;
    const first = { ...practiceOperation(answer, randomUUID()), clientUpdatedAt: at.replace(".000Z", "Z") };
    const again = practiceOperation(answer, answer.attemptId);
    const conflict = practiceOperation({ ...answer, rating: 1 }, randomUUID());
    const mismatched = { ...again, operationId: randomUUID(), entityId: randomUUID() };
    const wrongTime = { ...again, operationId: randomUUID(), clientUpdatedAt: new Date(Date.parse(at) + 1).toISOString() };
    const reviewEventId = randomUUID();
    const review = {
      operationId: randomUUID(), entityType: "review_event", action: "append", entityId: reviewEventId, clientUpdatedAt: at,
      payload: {
        reviewEventId, clientEventId: randomUUID(), cardId: card.entityId,
        rating: 3, reviewedAtClient: at, reviewedTimeZone: answer.timeZone,
      },
    } satisfies SyncPushOperation;
    const badZone = practiceOperation({ ...answer, timeZone: "+01:00" }, first.operationId);
    const canonicalRetry = practiceOperation({
      ...answer, timeZone: "europe/paris", answeredAtClient: first.clientUpdatedAt,
    }, first.operationId);
    const changed = { ...conflict, operationId: first.operationId };
    const otherAttempt = practiceOperation(practiceAttempt(card.entityId, at), first.operationId);
    const legacyCollision = { ...card, operationId: first.operationId };
    const privateCollision = { ...first, operationId: card.operationId };
    const retries = [badZone, changed, otherAttempt, legacyCollision, privateCollision, canonicalRetry];
    const collision = "operationId is already in use for a different sync operation";
    const retryResults = [
      receipt(badZone, "rejected", null, "practice_answer payload.timeZone: timeZone must be a valid IANA timezone"),
      receipt(changed, "rejected", null, "practice_answer receipt does not match the stored answer"),
      receipt(otherAttempt, "rejected", null, collision),
      receipt(legacyCollision, "rejected", null, collision),
      receipt(privateCollision, "rejected", null, collision),
      receipt(canonicalRetry, "duplicate", null, null),
    ];
    const operations = [card, mismatched, wrongTime, first, ...retries, again, again, conflict, review];
    const results = await push(scope, device, operations);
    const cardChange = results[0].resultingHotChangeId;
    assert.ok(cardChange !== null && cardChange > 0);
    assert.deepEqual(results, [
      receipt(card, "applied", cardChange, null),
      receipt(mismatched, "rejected", null, "practice_answer entityId must match payload.attemptId"),
      receipt(wrongTime, "rejected", null, "practice_answer clientUpdatedAt must match payload.answeredAtClient"),
      receipt(first, "applied", null, null),
      ...retryResults,
      receipt(again, "duplicate", null, null),
      receipt(again, "duplicate", null, null),
      receipt(conflict, "rejected", null, "practice_answer attemptId is already in use for a different answer"),
      receipt(review, "applied", null, null),
    ]);
    assert.deepEqual(await push(scope, device, [...retries, first, again, review]), [
      ...retryResults,
      receipt(first, "duplicate", null, null), receipt(again, "duplicate", null, null), receipt(review, "duplicate", null, null),
    ]);
    const web = { installationId: randomUUID(), platform: "web" } as const;
    assert.deepEqual(await push(scope, web, [again]), [receipt(again, "duplicate", null, null)]);
    const ledger = await ownerPool.query(
      `SELECT operation_id, entity_id, resulting_hot_change_id FROM sync.applied_operations_current
       WHERE workspace_id = $1 AND entity_type = 'practice_answer' ORDER BY operation_id`, [workspaceId],
    );
    assert.deepEqual(ledger.rows, [first.operationId, again.operationId, again.operationId].sort().map((operation_id) =>
      ({ operation_id, entity_id: answer.attemptId, resulting_hot_change_id: null })));
    assert.deepEqual((await queryWithUserScope(scope,
      "SELECT review_count, practice_count FROM progress.user_active_review_days WHERE reviewed_by_user_id = $1",
      [userId])).rows, [{ review_count: 1, practice_count: 1 }]);
    assert.deepEqual((await ownerPool.query(
      "SELECT review_event_id FROM community.public_review_activity_facts WHERE reviewed_by_user_id = $1", [userId],
    )).rows, [{ review_event_id: reviewEventId }]);
    const history = await pullHistory(scope, {
      installationId: randomUUID(), afterReviewSequenceId: 0, afterPracticeSequenceId: 0, limit: 10,
    });
    assert.deepEqual(history.practiceAnswers?.map((row) => row.attemptId), [answer.attemptId]);
    const facts = await ownerPool.query(
      `SELECT event_name, event_properties, platform, os_name, device_type, origin, trust_level, user_id,
              subject_user_id, session_id, occurred_at, server_received_at,
              event_id = analytics.derive_server_event_id('practice_answered', ARRAY[$2::text]) AS by_attempt
       FROM analytics.product_events WHERE workspace_id = $1 AND event_name IN ('practice_answered', 'review_answered')
       ORDER BY event_name`, [workspaceId, answer.attemptId],
    );
    assert.deepEqual(facts.rows.map((row) => row.event_name), ["practice_answered", "review_answered"]);
    assert.deepEqual(facts.rows[0], {
      event_name: "practice_answered", event_properties: { rating: "good", delay_seconds: 900, shown_early: true },
      platform: "android", os_name: "android", device_type: "phone", origin: "server", trust_level: "server_derived",
      user_id: userId, subject_user_id: userId, session_id: null, occurred_at: new Date(at),
      server_received_at: new Date(history.practiceAnswers![0].answeredAtServer), by_attempt: true,
    });
    assert.deepEqual(facts.rows[1].event_properties, { rating: "easy", source: "app" });
  });
});

test("a lost Later response replays the original receipt even when the winner and its hot change are gone", async () => {
  await withPushWorkspace(async (scope, { ownerPool }) => {
    const { userId, workspaceId } = scope;
    const client = { installationId: randomUUID(), platform: "ios" } as const;
    const card = cardOperation(randomUUID(), "2026-03-01T10:00:00Z");
    const winner = deferralOperation(card.entityId, "2099-01-01T10:02:00Z");
    const older = deferralOperation(card.entityId, "2099-01-01T10:01:00Z");
    const mismatch = { ...older, entityId: randomUUID(), operationId: randomUUID() };
    const expired = { ...older, operationId: randomUUID(), payload: { ...older.payload, deferredUntil: older.clientUpdatedAt } };
    const malformed = { ...winner, payload: { ...winner.payload, deferredUntil: "invalid" } };
    const results = await push(scope, client, [card, mismatch, expired, malformed, winner, older, older]);
    const changeId = results[4].resultingHotChangeId;
    assert.ok(changeId !== null && changeId > 0);
    assert.deepEqual(results.slice(1), [
      receipt(mismatch, "rejected", null, "review_deferral entityId must match payload.cardId"),
      receipt(expired, "rejected", null, "review_deferral deferredUntil must be after the tap time"),
      receipt(malformed, "rejected", null, "review_deferral payload.deferredUntil: Invalid ISO datetime"),
      receipt(winner, "applied", changeId, null),
      receipt(older, "ignored", changeId, null),
      receipt(older, "duplicate", changeId, null),
    ]);
    const lostReply = [receipt(winner, "duplicate", changeId, null), receipt(older, "duplicate", changeId, null)];
    assert.deepEqual(await push(scope, client, [winner, older]), lostReply);
    const current = async () => (await queryWithWorkspaceScope(scope,
      "SELECT last_operation_id FROM content.review_deferrals WHERE card_id = $1 AND deleted_at IS NULL",
      [card.entityId])).rows;
    assert.deepEqual(await current(), [{ last_operation_id: winner.operationId }]);

    // Account union can retain a different winner and remove the source's change while retaining its receipts.
    const newer = deferralOperation(card.entityId, "2099-01-01T10:03:00Z");
    const [replacement] = await push(scope, { ...client, installationId: randomUUID() }, [newer]);
    assert.equal(replacement.status, "applied");
    assert.notEqual(replacement.resultingHotChangeId, changeId);
    assert.equal((await ownerPool.query(
      "DELETE FROM sync.hot_changes WHERE workspace_id = $1 AND entity_type = 'review_deferral' AND change_id = $2",
      [workspaceId, changeId],
    )).rowCount, 1);
    assert.deepEqual(await push(scope, client, [winner, older]), lostReply);
    assert.deepEqual(await current(), [{ last_operation_id: newer.operationId }]);
    assert.deepEqual((await ownerPool.query(
      `SELECT (SELECT count(*)::int FROM sync.applied_operations_current
                WHERE workspace_id = $1 AND entity_type = 'review_deferral') AS receipts,
              (SELECT count(*)::int FROM progress.user_active_review_days WHERE reviewed_by_user_id = $2) AS days,
              (SELECT count(*)::int FROM community.public_review_activity_facts WHERE reviewed_by_user_id = $2) AS facts,
              (SELECT count(*)::int FROM analytics.product_events
                WHERE workspace_id = $1 AND event_name IN ('practice_answered', 'review_answered')) AS answers`,
      [workspaceId, userId],
    )).rows, [{ receipts: 3, days: 0, facts: 0, answers: 0 }]);
  });
});

test("a fast-clock Later tapped before a grade and reset is terminally rejected without blocking practice", async () => {
  await withPushWorkspace(async (scope, { ownerPool }) => {
    const { userId, workspaceId } = scope;
    const client = { installationId: randomUUID(), platform: "web" } as const;
    const card = cardOperation(randomUUID(), "2026-01-01T00:00:00Z");
    const [created] = await push(scope, client, [card]);
    assert.equal(created.status, "applied");
    assert.deepEqual(await push(scope, client, [card]), [receipt(card, "duplicate", created.resultingHotChangeId, null)]);
    const cardId = card.entityId;
    const syncedCard = async () => {
      const { changes } = await processSyncPull(workspaceId, userId,
        parseSyncPullInput({ ...client, afterHotChangeId: 0, limit: 20 }));
      const entry = changes.find((change) => change.entityType === "card" && change.entityId === cardId);
      assert.ok(entry?.entityType === "card");
      return entry.payload;
    };
    const pending = deferralOperation(cardId, "2099-01-01T12:00:00Z");
    const before = await syncedCard();
    assert.equal(before.fsrsLastReviewedAt, null);
    assert.equal(before.metadata.maintenanceRevision ?? 0, 0);
    const reviewedAtClient = new Date().toISOString();
    const grade = await submitReview(userId, workspaceId, before.lastModifiedByReplicaId,
      { cardId, rating: 2, reviewedAtClient, reviewedTimeZone: "UTC" },
      { clientUpdatedAt: reviewedAtClient, lastModifiedByReplicaId: before.lastModifiedByReplicaId, lastOperationId: randomUUID() });
    assert.equal(grade.card.fsrsLastReviewedAt, reviewedAtClient);
    const reset = await resetWorkspaceProgressForUser(userId, workspaceId, resetWorkspaceProgressConfirmationText);
    assert.equal(reset.cardsResetCount, 1);
    const after = await syncedCard();
    assert.equal(after.fsrsLastReviewedAt, null);
    assert.equal(after.metadata.maintenanceRevision, 1);

    const answer = practiceAttempt(cardId, reviewedAtClient);
    const practice = practiceOperation(answer, answer.attemptId);
    const rejection = receipt(pending, "rejected", null, "review_deferral is stale because the card is inactive, reviewed or reset");
    assert.deepEqual(await push(scope, client, [pending, practice]), [rejection, receipt(practice, "applied", null, null)]);
    assert.deepEqual(await push(scope, client, [pending, practice]), [rejection, receipt(practice, "duplicate", null, null)]);
    assert.deepEqual(await syncedCard(), after);
    assert.deepEqual(await visibleRows(scope, cardId), { cards: 1, holds: 0, answers: 1 });
    const effects = await ownerPool.query(
      `SELECT (SELECT count(*)::int FROM sync.applied_operations_current WHERE workspace_id = $1 AND operation_id = $2) AS receipts,
              (SELECT count(*)::int FROM sync.hot_changes WHERE workspace_id = $1 AND operation_id = $2) AS changes,
              (SELECT count(*)::int FROM community.public_review_activity_facts WHERE reviewed_by_user_id = $3) AS facts,
              (SELECT count(*)::int FROM content.review_events WHERE workspace_id = $1) AS reviews,
              (SELECT count(*)::int FROM analytics.product_events WHERE workspace_id = $1 AND event_name = 'practice_answered') AS practice`,
      [workspaceId, pending.operationId, userId],
    );
    assert.deepEqual(effects.rows, [{ receipts: 0, changes: 0, facts: 1, reviews: 1, practice: 1 }]);
  });
});

test("a workspace fork rolls back the whole push and only rewritten private references can be applied", async () => {
  await withPushWorkspace(async (scope, other) => {
    const { userId, workspaceId } = scope;
    const client = { installationId: randomUUID(), platform: "web" } as const;
    const at = new Date().toISOString();
    const card = cardOperation(randomUUID(), at);
    const attempt = practiceAttempt(card.entityId, at);
    const practice = practiceOperation(attempt, attempt.attemptId);
    const hold = deferralOperation(card.entityId, at);
    const copied = cardOperation(other.cardId, at);
    await assert.rejects(push(scope, client, [card, practice, hold, copied]), { code: "SYNC_WORKSPACE_FORK_REQUIRED" });
    assert.deepEqual(await visibleRows(scope, card.entityId), { cards: 0, holds: 0, answers: 0 });
    const effects = await other.ownerPool.query(
      `SELECT (SELECT count(*)::int FROM sync.applied_operations_current WHERE workspace_id = $1) AS receipts,
              (SELECT count(*)::int FROM progress.user_active_review_days WHERE reviewed_by_user_id = $2) AS days,
              (SELECT count(*)::int FROM analytics.product_events WHERE workspace_id = $1) AS events`,
      [workspaceId, userId],
    );
    assert.deepEqual(effects.rows, [{ receipts: 0, days: 0, events: 0 }]);

    const foreignHold = deferralOperation(other.cardId, at);
    const foreignAnswer = practiceOperation(practiceAttempt(other.cardId, at), randomUUID());
    const forkedCard = cardOperation(randomUUID(), at);
    const forkedHold = deferralOperation(forkedCard.entityId, at);
    const forkedAnswer = practiceOperation({ ...foreignAnswer.payload, cardId: forkedCard.entityId }, randomUUID());
    const resumed = await push(scope, client, [foreignHold, foreignAnswer, card, practice, hold, forkedCard, forkedHold, forkedAnswer]);
    assert.deepEqual(resumed.slice(0, 2), [
      receipt(foreignHold, "rejected", null, "review_deferral must reference a card in the authenticated workspace"),
      receipt(foreignAnswer, "rejected", null, "practice_answer cardId must reference a card in the authenticated workspace"),
    ]);
    assert.deepEqual(resumed.slice(2).map((result) => result.status), Array(6).fill("applied"));
    assert.deepEqual(await visibleRows(scope, card.entityId), { cards: 1, holds: 1, answers: 1 });
    assert.deepEqual(await visibleRows(scope, forkedCard.entityId), { cards: 1, holds: 1, answers: 1 });
    assert.deepEqual(await visibleRows(other, other.cardId), { cards: 1, holds: 0, answers: 0 });
    const facts = await other.ownerPool.query(
      `SELECT event_properties FROM analytics.product_events WHERE workspace_id = $1 AND event_name = 'practice_answered'`,
      [workspaceId],
    );
    assert.deepEqual(facts.rows, Array(2).fill({ event_properties: { rating: "again", delay_seconds: 60, shown_early: false } }));
  });
});

test("stored installation markers govern practice facts without stopping committed learning", async () => {
  await withPushWorkspace(async (scope, { ownerPool }) => {
    const client = { installationId: randomUUID(), platform: "ios" } as const;
    const at = new Date().toISOString();
    const card = cardOperation(randomUUID(), at);
    const next = () => practiceOperation(practiceAttempt(card.entityId, at), randomUUID());
    const first = next();
    const second = next();
    const testBuild = next();
    const testDevice = { ...client, installationId: randomUUID(), isTestDistribution: true };
    assert.deepEqual((await push(scope, { ...client, isAutomation: true }, [card, first])).map((row) => row.status),
      ["applied", "applied"]);
    assert.deepEqual(await push(scope, client, [second]), [receipt(second, "applied", null, null)]);
    assert.deepEqual(await push(scope, testDevice, [testBuild]), [receipt(testBuild, "applied", null, null)]);
    assert.deepEqual(await visibleRows(scope, card.entityId), { cards: 1, holds: 0, answers: 3 });
    const events = await ownerPool.query(
      `SELECT event_id = analytics.derive_server_event_id('practice_answered', ARRAY[$2::text]) AS from_test_build,
              (SELECT is_test_distribution FROM sync.installations WHERE installation_id = $3) AS marked
       FROM analytics.product_events WHERE workspace_id = $1 AND event_name = 'practice_answered'`,
      [scope.workspaceId, testBuild.entityId, testDevice.installationId],
    );
    assert.deepEqual(events.rows, [{ from_test_build: true, marked: true }]);
  });
});

test("practice keeps the claimed device when the installation changes accounts before analytics delivery", async () => {
  await withPushWorkspace(async (scope, other) => {
    const client = { installationId: randomUUID(), platform: "ios" } as const;
    const at = new Date().toISOString();
    const card = cardOperation(randomUUID(), at);
    await push(scope, { ...client, osName: "ipados", deviceType: "tablet" }, [card]);
    const attempt = practiceOperation(practiceAttempt(card.entityId, at), randomUUID());
    const budget = createPostCommitAnalyticsBudget();
    const committed = await transactionWithWorkspaceScopeReportingContentWrites(scope, async (executor) => {
      const replicaId = await ensureWorkspaceReplicaInExecutor(executor, {
        ...scope, ...client, appVersion: null, osName: null, deviceType: null, isAutomation: false, isTestDistribution: false,
      });
      const results = await processSyncPushOperationsInExecutor(executor, scope, replicaId, [attempt], () =>
        assert.fail("Practice appended a card"));
      assert.deepEqual(results, [receipt(attempt, "applied", null, null)]);
      return executor;
    }, budget);

    const claim = await queryWithUserScope(other,
      "SELECT claim_status FROM sync.claim_installation($1, 'ios', $2, NULL, 'ios', 'phone')",
      [client.installationId, other.userId]);
    assert.deepEqual(claim.rows, [{ claim_status: "reassigned" }]);
    assert.equal((await queryWithUserScope(scope,
      "SELECT 1 FROM sync.installations WHERE installation_id = $1", [client.installationId])).rowCount, 0);
    await emitCollectedPracticeAnswers(committed, scope, budget);
    assert.deepEqual(await push(scope, client, [attempt]), [receipt(attempt, "duplicate", null, null)]);
    const facts = await other.ownerPool.query(
      `SELECT user_id, platform, os_name, device_type FROM analytics.product_events
       WHERE workspace_id = $1 AND event_name = 'practice_answered'`, [scope.workspaceId],
    );
    assert.deepEqual(facts.rows, [{ user_id: scope.userId, platform: "ios", os_name: "ipados", device_type: "tablet" }]);
  });
});

test("an analytics writer refusal cannot undo the practice attempt or its receipt", async () => {
  // The shared fixture's text user id is valid for learning and invalid for analytics.product_events.user_id.
  await withPostgresIntegrationFixture(async (scope) => {
    const client = { installationId: randomUUID(), platform: "web" } as const;
    const practice = practiceOperation(practiceAttempt(scope.cardId, new Date().toISOString()), randomUUID());
    assert.deepEqual(await push(scope, client, [practice]), [receipt(practice, "applied", null, null)]);
    assert.deepEqual(await push(scope, client, [practice]), [receipt(practice, "duplicate", null, null)]);
    assert.deepEqual(await visibleRows(scope, scope.cardId), { cards: 1, holds: 0, answers: 1 });
    assert.equal((await scope.ownerPool.query(
      "SELECT event_id FROM analytics.product_events WHERE workspace_id = $1", [scope.workspaceId],
    )).rowCount, 0);
  });
});
