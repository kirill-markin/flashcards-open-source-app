import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { loadLeaderboardProfileInExecutor } from "../community/leaderboard/leaderboardProfile";
import { refreshLeaderboardSnapshotInExecutor } from "../community/leaderboard/progress/leaderboardSnapshots";
import { LEADERBOARD_SNAPSHOT_METRIC_VERSION, truncateToServerHour } from "../community/leaderboard/progress/leaderboardWindows";
import {
  generateStreakLeaderboardSnapshotsWithDependencies,
  listStreakLeaderboardActiveReviewLocalDatesInExecutor,
  listStreakLeaderboardParticipantsInExecutor,
  replaceStreakLeaderboardSnapshotEntriesInExecutor,
  STREAK_LEADERBOARD_SNAPSHOT_METRIC_VERSION,
  upsertStreakLeaderboardSnapshotInExecutor,
} from "../community/leaderboard/streak/streakLeaderboardSnapshots";
import { ensurePublicProfileForUser } from "../community/publicProfiles";
import { type DatabaseExecutor, transactionWithWorkspaceScope, type WorkspaceDatabaseScope } from "../database";
import { loadUserProgressSeries, loadUserProgressSummary, type ProgressSummaryResponse } from "../progress/reports";
import { shiftLocalDate } from "../progress/reports/progressTestSupport";
import { formatDateAsTimeZoneLocalDate } from "../progress/timeZone";
import {
  buildDailyReviewActorPlatformSql,
  buildExcludedActorSqlLines,
  buildReviewAnswersCteSql,
} from "../reviewMetricsSql";
import { parseSyncReviewHistoryImportInput, parseSyncReviewHistoryPullInput, type PracticeAnswerInput } from "../sync/contracts/input";
import { ensureWorkspaceReplica } from "../sync/identity/replica";
import { appendPracticeAnswerInExecutor, type PracticeAnswerAppendResult } from "../sync/practiceAnswers";
import { lockWorkspaceSyncMetadataForHotChangesInExecutor } from "../sync/replication/changes";
import { processSyncReviewHistoryImport, processSyncReviewHistoryPull } from "../sync/replication/reviewHistory";
import { type PostgresIntegrationFixture, withPostgresIntegrationFixture } from "../testSupport/postgresIntegration";

function requireOwnerDatabaseUrl(): string {
  const databaseUrl = process.env.TEST_DATABASE_ADMIN_URL?.trim();
  if (databaseUrl === undefined || databaseUrl === "") {
    throw new Error("TEST_DATABASE_ADMIN_URL is required for review metrics SQL integration.");
  }
  return databaseUrl;
}

async function insertReview(
  client: pg.PoolClient,
  actorId: string,
  occurredAt: string,
  platform: string,
  deviceModel: string,
): Promise<void> {
  await client.query(
    `INSERT INTO analytics.product_events (
       event_id, schema_version, event_name, origin, server_received_at, occurred_at,
       user_id, subject_user_id, trust_level, platform, device_model, os_version, app_version, event_properties
     ) VALUES ($1, 1, 'review_answered', 'server', $2, $2,
       $3, $3, 'server_derived', $4, $5, 'Android 11', '1.40.0', '{}')`,
    [randomUUID(), occurredAt, actorId, platform, deviceModel],
  );
}

test("shared actor exclusions preserve identities, NULL actors and all-history review cohorts", { timeout: 30_000 }, async () => {
  const pool = new pg.Pool({ connectionString: requireOwnerDatabaseUrl() });
  const client = await pool.connect();
  const actors = {
    ordinary: randomUUID(), returning: randomUUID(), testEmail: randomUUID(), plusTest: randomUUID(),
    admin: randomUUID(), listed: randomUUID(), restored: randomUUID(), legacyAudit: randomUUID(),
    legacyManual: randomUUID(), legacyOtherJob: randomUUID(), automated: randomUUID(),
    automationGuest: randomUUID(), automationAccount: randomUUID(), testOwner: randomUUID(),
    testPreviousOwner: randomUUID(), sandbox: randomUUID(), scraper: randomUUID(),
  };
  const burstActors = Array.from({ length: 4 }, () => randomUUID());
  const candidateIds = [...Object.values(actors), ...burstActors];
  const guestId = randomUUID();
  const legacyReason = "android install burst: 4+ short-lived guest installs of one device fingerprint within 24h";
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL statement_timeout = '10s'");
    for (const actorId of Object.values(actors)) {
      await insertReview(client, actorId, "2020-01-02T10:00:00Z", "web", actorId);
    }
    await client.query(
      `INSERT INTO analytics.product_events (
         event_id, schema_version, event_name, origin, server_received_at, occurred_at,
         user_id, subject_user_id, trust_level, platform, event_properties
       ) SELECT gen_random_uuid(), 1, 'practice_answered', 'server', stamp, stamp,
         $1, $1, 'server_derived', 'web', '{"rating":"good","delay_seconds":900,"shown_early":false}'
       FROM unnest(ARRAY['2019-12-30T10:00Z','2020-01-02T11:00Z']::timestamptz[]) AS stamp`,
      [actors.ordinary],
    );
    const burstModel = `burst-${randomUUID()}`;
    for (const actorId of burstActors) {
      await insertReview(client, actorId, "2020-01-02T10:00:00Z", "android", burstModel);
    }
    await client.query(
      `INSERT INTO analytics.identity_links (link_id, anonymous_id, user_id, source)
       VALUES ($1, $2, $3, 'server_derived')`,
      [randomUUID(), guestId, actors.returning],
    );
    await insertReview(client, guestId, "2019-12-31T10:00:00Z", "ios", guestId);
    await client.query(
      `INSERT INTO org.user_settings (user_id, email) VALUES
       ($1, ' Person@EXAMPLE.COM '), ($2, 'person+TEST@real.test'),
       ($3, ' Admin@real.test '), ($4, 'person@real.test'), ($5, 'test-build@real.test')`,
      [actors.testEmail.toUpperCase(), actors.plusTest, actors.admin.toUpperCase(),
        actors.automationAccount.toUpperCase(), actors.testOwner.toUpperCase()],
    );
    await client.query(
      `INSERT INTO auth.admin_users (email, granted_by, source, revoked_at)
       VALUES ('admin@real.test', 'integration', 'manual', now())`,
    );
    await client.query(
      `INSERT INTO auth.user_identities (provider_type, provider_subject, user_id)
       VALUES ('cognito', $1, $2), ('cognito', $3, $4)`,
      [randomUUID(), actors.automationAccount.toUpperCase(), randomUUID(), actors.testOwner.toUpperCase()],
    );
    await client.query(
      `INSERT INTO analytics.excluded_actors (actor_id, source, excluded_by, reason, restored_at, restored_by)
       VALUES ($1, 'manual', 'integration', 'listed', NULL, NULL),
       ($2, 'manual', 'integration', 'restored', now(), 'integration'),
       ($3, 'automatic', 'job:synthetic-actor-detector', $6, NULL, NULL),
       ($4, 'manual', 'job:synthetic-actor-detector', $6, NULL, NULL),
       ($5, 'automatic', 'other-job', $6, NULL, NULL)`,
      [actors.listed, actors.restored, actors.legacyAudit, actors.legacyManual, actors.legacyOtherJob, legacyReason],
    );
    await client.query(
      `INSERT INTO analytics.product_events (
         event_id, schema_version, event_name, origin, server_received_at, occurred_at,
         user_id, anonymous_id, trust_level, platform, automated_client, event_properties
       ) VALUES ($1, 1, 'app_opened', 'client', now(), now(), $2, NULL, 'guest_client', 'web', true, '{}'),
       ($3, 1, 'app_opened', 'client', now(), now(), NULL, NULL, 'anonymous_client', 'web', true, '{}'),
       ($4, 1, 'entitlement_changed', 'server', now(), now(), $5, NULL, 'server_derived', 'ios', NULL,
         '{"environment":"sandbox"}'),
       ($6, 1, 'site_page_viewed', 'client', now(), now(), NULL, $7, 'anonymous_client', 'web', NULL,
         '{"automation":"webdriver"}')`,
      [randomUUID(), actors.automated, randomUUID(), randomUUID(), actors.sandbox, randomUUID(), actors.scraper],
    );
    const testInstallation = randomUUID();
    await client.query(
      `INSERT INTO sync.installations (installation_id, user_id, platform, is_automation, is_test_distribution)
       VALUES ($1, $2, 'web', true, false), ($3, $4, 'web', true, false), ($5, $6, 'ios', false, true)`,
      [randomUUID(), actors.automationGuest.toUpperCase(), randomUUID(), actors.automationAccount.toUpperCase(),
        testInstallation, actors.testOwner.toUpperCase()],
    );
    const workspaceId = randomUUID();
    await client.query(
      `INSERT INTO org.workspaces (workspace_id, name, fsrs_client_updated_at,
         fsrs_last_modified_by_replica_id, fsrs_last_operation_id)
       VALUES ($1, 'Review metrics integration', now(), $2, $3)`,
      [workspaceId, randomUUID(), randomUUID()],
    );
    await client.query(
      `INSERT INTO sync.workspace_replicas (replica_id, workspace_id, user_id, actor_kind, installation_id, platform)
       VALUES ($1, $2, $3, 'client_installation', $4, 'ios')`,
      [randomUUID(), workspaceId, actors.testPreviousOwner.toUpperCase(), testInstallation],
    );
    await client.query("REFRESH MATERIALIZED VIEW analytics.probable_android_burst_actors");
    await client.query("REFRESH MATERIALIZED VIEW analytics.probable_scraper_fleet_visitors");
    await client.query("SET LOCAL ROLE reporting_readonly");
    const expected = [actors.ordinary, actors.returning, actors.restored, actors.legacyAudit, actors.automationAccount].sort();
    const kept = await client.query<Readonly<{ actor_id: string | null }>>(
      `SELECT actor_id FROM unnest($1::text[] || ARRAY[NULL::text]) AS candidates(actor_id)
       WHERE true ${buildExcludedActorSqlLines("actor_id").join("\n")}
       ORDER BY actor_id NULLS LAST`,
      [candidateIds],
    );
    assert.deepEqual(kept.rows.map((row) => row.actor_id), [...expected, null]);
    const reviews = await client.query<Readonly<{
      actor_id: string; platform: string; first_review_date: string; review_event_count: number;
    }>>(
      `WITH ${buildReviewAnswersCteSql("'2020-01-03'::timestamptz", "resolved.actor_id = ANY($1::uuid[])")}
       SELECT actor_id, platform, first_review_date::text, review_event_count FROM (
         ${buildDailyReviewActorPlatformSql("review_answers.review_date = '2020-01-02' AND review_answers.platform = 'web'")}
       ) AS daily ORDER BY actor_id`,
      [candidateIds],
    );
    assert.deepEqual(reviews.rows, expected.map((actorId) => ({
      actor_id: actorId, platform: "web", first_review_date: actorId === actors.returning ? "2019-12-31" : "2020-01-02",
      review_event_count: 1,
    })));
  } finally {
    await client.query("ROLLBACK");
    client.release();
    await pool.end();
  }
});

function practiceAnswer(cardId: string, localDate: string): PracticeAnswerInput {
  return {
    attemptId: randomUUID(), sessionId: randomUUID(), cardId, rating: 0,
    answeredAtClient: `${shiftLocalDate(localDate, -1)}T10:05:00.000Z`,
    timeZone: "Pacific/Kiritimati", delaySeconds: 60, shownEarly: false,
  };
}

async function appendPracticeBatch(
  writer: WorkspaceDatabaseScope & Readonly<{ replicaId: string }>,
  answers: ReadonlyArray<PracticeAnswerInput>,
): Promise<ReadonlyArray<PracticeAnswerAppendResult>> {
  return transactionWithWorkspaceScope(writer, async (executor) => {
    const lock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, writer.workspaceId);
    const results: Array<PracticeAnswerAppendResult> = [];
    for (const answer of answers) {
      results.push(await appendPracticeAnswerInExecutor(executor, writer.userId, lock, writer.replicaId, answer));
    }
    return results;
  });
}

async function pullPracticeHistory(scope: WorkspaceDatabaseScope, afterPracticeSequenceId: number) {
  const page = await processSyncReviewHistoryPull(scope.workspaceId, scope.userId, parseSyncReviewHistoryPullInput({
    installationId: randomUUID(), platform: "web", isAutomation: true,
    afterReviewSequenceId: 0, afterPracticeSequenceId, limit: 500,
  }));
  assert.ok(page.practiceAnswers !== undefined);
  assert.equal(page.practiceHasMore, false);
  return page;
}

async function assertPublicProgress(
  learner: PostgresIntegrationFixture,
  viewerId: string,
  report: ProgressSummaryResponse,
  expectedReviews: ReadonlyArray<Readonly<{ date: string; reviewCount: number }>>,
): Promise<void> {
  const { publicProfileId } = await ensurePublicProfileForUser(learner.userId, "en");
  const cutoff = new Date(report.generatedAt);
  const client = await learner.runtimePool.connect();
  const executor: DatabaseExecutor = { query: (text, params) => client.query(text, [...params]) };
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    const snapshot = await generateStreakLeaderboardSnapshotsWithDependencies({
      metricVersion: STREAK_LEADERBOARD_SNAPSHOT_METRIC_VERSION,
      batchSize: 1,
      now: () => cutoff,
      withTransactionFn: async (run) => run(executor),
      listParticipantsFn: listStreakLeaderboardParticipantsInExecutor,
      listActiveReviewLocalDatesFn: listStreakLeaderboardActiveReviewLocalDatesInExecutor,
      upsertSnapshotFn: upsertStreakLeaderboardSnapshotInExecutor,
      replaceSnapshotEntriesFn: replaceStreakLeaderboardSnapshotEntriesInExecutor,
    });
    const streak = await client.query(
      `SELECT streak_days FROM community.streak_leaderboard_snapshot_entries
       WHERE snapshot_id = $1 AND public_profile_id = $2`,
      [snapshot.snapshotId, publicProfileId],
    );
    assert.deepEqual(streak.rows, [{ streak_days: report.summary.currentStreakDays }]);

    const reviewsSnapshotId = await refreshLeaderboardSnapshotInExecutor(executor, {
      metricVersion: LEADERBOARD_SNAPSHOT_METRIC_VERSION,
      window: { windowKey: "all_time", lowerBoundHours: null },
      asOfServerHour: truncateToServerHour(cutoff).toISOString(),
      generatedAt: report.generatedAt,
    });
    const points = await client.query(
      `SELECT qualified_review_count FROM community.leaderboard_snapshot_entries
       WHERE snapshot_id = $1 AND public_profile_id = $2`,
      [reviewsSnapshotId, publicProfileId],
    );
    const reviewCount = expectedReviews.reduce((sum, day) => sum + day.reviewCount, 0);
    assert.deepEqual(points.rows, reviewCount === 0 ? [] : [{ qualified_review_count: reviewCount }]);

    const profile = await loadLeaderboardProfileInExecutor(executor, {
      userId: viewerId, transport: "session", localeHint: "en", publicProfileId,
    }, cutoff);
    assert.equal(profile.status, "ready");
    assert.equal(profile.metrics.currentStreakDays, report.summary.currentStreakDays);
    assert.deepEqual(profile.reviewActivity.days.filter((day) => day.reviewCount > 0), expectedReviews);
    assert.equal("practice" in profile, false);
    assert.equal("practiceHistoryWatermarks" in profile, false);
  } finally {
    try { await client.query("ROLLBACK"); } finally { client.release(); }
  }
}

test("private Practice credits one local streak day across workspaces without scoring Reviews", { timeout: 30_000 }, async () => {
  await withPostgresIntegrationFixture(async (learner) => withPostgresIntegrationFixture(async (other) => {
    const { userId, workspaceId, cardId, ownerPool } = learner;
    const member = { userId, workspaceId: other.workspaceId };
    await ownerPool.query("INSERT INTO org.workspace_memberships (user_id, workspace_id, role) VALUES ($1, $2, 'member')",
      [userId, member.workspaceId]);
    // Keep the report clock well away from midnight. The answers crossed midnight in Kiritimati.
    const now = new Date();
    const timeZone = now.getUTCHours() < 12 ? "Australia/Brisbane" : "Pacific/Honolulu";
    const today = formatDateAsTimeZoneLocalDate(now, timeZone);
    const yesterday = shiftLocalDate(today, -1);
    const mixedDate = shiftLocalDate(today, -2);
    const firstDate = shiftLocalDate(today, -3);
    const summaryRequest = { userId, timeZone };
    const seriesRequest = { ...summaryRequest, from: firstDate, to: today };
    const initial = await loadUserProgressSummary(summaryRequest);
    const workspaceIds = [workspaceId, member.workspaceId].sort();
    assert.deepEqual(initial.practice, { answerCount: 0, distinctCardCount: 0 });
    assert.deepEqual(initial.practiceHistoryWatermarks, workspaceIds.map((id) => ({ workspaceId: id, practiceSequenceId: 0 })));

    const webInstallation = {
      installationId: randomUUID(), platform: "web", appVersion: null, osName: null, deviceType: null,
      isAutomation: true, isTestDistribution: false,
    } as const;
    const writer = {
      userId, workspaceId,
      replicaId: await ensureWorkspaceReplica({ userId, workspaceId, ...webInstallation }),
    };
    const again = practiceAnswer(cardId, today);
    const [ack] = await appendPracticeBatch(writer, [again]);
    assert.equal(ack.status, "applied");
    const first = await loadUserProgressSummary(summaryRequest);
    assert.deepEqual(first.practice, { answerCount: 1, distinctCardCount: 1 });
    assert.equal(first.summary.hasReviewedToday, true);
    assert.equal(first.summary.currentStreakDays, 1);
    assert.equal(first.summary.lastReviewedOn, today);
    assert.deepEqual(first.insights, initial.insights);
    assert.deepEqual(first.reviewHistoryWatermarks, initial.reviewHistoryWatermarks);
    assert.deepEqual(await appendPracticeBatch(writer, [again]), [{ status: "duplicate" }]);
    const pulled = await pullPracticeHistory(learner, 0);
    assert.deepEqual(pulled.practiceAnswers, [{
      ...again, workspaceId, answeredAtServer: ack.answeredAtServer, localDate: today,
      practiceSequenceId: pulled.nextPracticeSequenceId,
    }]);
    assert.deepEqual(first.practiceHistoryWatermarks, workspaceIds.map((id) => ({
      workspaceId: id, practiceSequenceId: id === workspaceId ? pulled.nextPracticeSequenceId : 0,
    })));
    const afterPull = await loadUserProgressSummary(summaryRequest);
    assert.deepEqual(afterPull.practice, first.practice);
    assert.deepEqual(afterPull.practiceHistoryWatermarks, first.practiceHistoryWatermarks);

    const repeats = Array.from({ length: 99 }, () => ({ ...again, attemptId: randomUUID(), rating: 3 as const }));
    assert.ok((await appendPracticeBatch(writer, repeats)).every((result) => result.status === "applied"));
    const hundred = await loadUserProgressSummary(summaryRequest);
    assert.deepEqual(hundred.practice, { answerCount: 100, distinctCardCount: 1 });
    assert.deepEqual(hundred.summary, first.summary);
    assert.deepEqual(hundred.insights, initial.insights);
    assert.deepEqual(hundred.reviewHistoryWatermarks, initial.reviewHistoryWatermarks);
    assert.notDeepEqual(hundred.practiceHistoryWatermarks, first.practiceHistoryWatermarks);
    const practiceOnly = await loadUserProgressSeries(seriesRequest);
    assert.deepEqual(practiceOnly.practice, hundred.practice);
    assert.deepEqual(practiceOnly.practiceHistoryWatermarks, hundred.practiceHistoryWatermarks);
    assert.deepEqual(practiceOnly.streakDays.at(-1), { date: today, state: "reviewed" });
    assert.deepEqual(practiceOnly.dailyReviews.at(-1), {
      date: today, reviewCount: 0, againCount: 0, hardCount: 0, goodCount: 0, easyCount: 0,
    });
    await assertPublicProgress(learner, other.userId, hundred, []);

    const replicaId = await ensureWorkspaceReplica({ ...member, ...webInstallation });
    const shared = practiceAnswer(other.cardId, mixedDate);
    assert.equal((await appendPracticeBatch({ ...member, replicaId }, [shared]))[0].status, "applied");
    assert.equal((await appendPracticeBatch(other, [practiceAnswer(other.cardId, yesterday)]))[0].status, "applied");
    const reviewedAt = `${mixedDate}T12:00:00.000Z`;
    const reviewEventId = randomUUID();
    const review = await processSyncReviewHistoryImport(member.workspaceId, userId, parseSyncReviewHistoryImportInput({
      ...webInstallation,
      reviewEvents: [{
        reviewEventId, workspaceId: member.workspaceId, cardId: other.cardId, clientEventId: randomUUID(),
        rating: 2, reviewedAtClient: reviewedAt, reviewedAtServer: reviewedAt, reviewedTimeZone: "UTC",
      }],
    }));
    assert.equal(review.importedCount, 1);
    const backdated = [practiceAnswer(cardId, mixedDate), practiceAnswer(cardId, firstDate)];
    assert.ok((await appendPracticeBatch(writer, backdated)).every((result) => result.status === "applied"));
    await ownerPool.query("DELETE FROM content.cards WHERE card_id = $1", [cardId]);
    const remaining = await pullPracticeHistory(learner, pulled.nextPracticeSequenceId);
    assert.equal(remaining.practiceAnswers.length, 101);
    const sharedPage = await pullPracticeHistory(member, 0);
    assert.deepEqual(sharedPage.practiceAnswers.map((answer) => answer.attemptId), [shared.attemptId]);
    const watermarks = workspaceIds.map((id) => ({
      workspaceId: id,
      practiceSequenceId: id === workspaceId ? remaining.nextPracticeSequenceId : sharedPage.nextPracticeSequenceId,
    }));
    const summary = await loadUserProgressSummary(summaryRequest);
    assert.deepEqual(summary.practice, { answerCount: 103, distinctCardCount: 2 });
    assert.deepEqual(summary.practiceHistoryWatermarks, watermarks);
    assert.deepEqual(summary.reviewHistoryWatermarks, workspaceIds.map((id) => ({
      workspaceId: id,
      reviewSequenceId: id === member.workspaceId ? review.nextReviewSequenceId : 0,
      cancellationSequenceId: 0,
    })));
    assert.equal(summary.insights.totalReviews, 1);
    assert.equal(summary.summary.activeReviewDays, 3);
    assert.equal(summary.summary.currentStreakDays, 4);
    assert.equal(summary.summary.longestStreakDays, 4);
    assert.equal(summary.summary.streakFreeze.balanceUnits, 12);
    const series = await loadUserProgressSeries(seriesRequest);
    assert.deepEqual(series.practice, summary.practice);
    assert.deepEqual(series.practiceHistoryWatermarks, watermarks);
    assert.deepEqual(series.streakDays, [
      { date: firstDate, state: "reviewed" }, { date: mixedDate, state: "reviewed" },
      { date: yesterday, state: "frozen" }, { date: today, state: "reviewed" },
    ]);
    assert.deepEqual(series.dailyReviews.map((day) => day.reviewCount), [0, 1, 0, 0]);
    assert.equal(series.dailyReviews[1].goodCount, 1);
    const partial = await loadUserProgressSeries({ ...seriesRequest, from: mixedDate });
    assert.deepEqual(partial.practice, { answerCount: 102, distinctCardCount: 2 });
    assert.deepEqual(partial.practiceHistoryWatermarks, watermarks);
    const frozen = await loadUserProgressSeries({ ...summaryRequest, from: yesterday, to: yesterday });
    assert.deepEqual(frozen.practice, { answerCount: 0, distinctCardCount: 0 });
    assert.deepEqual(frozen.practiceHistoryWatermarks, watermarks);
    const facts = await ownerPool.query(
      "SELECT review_event_id, is_countable FROM community.public_review_activity_facts WHERE reviewed_by_user_id = $1",
      [userId],
    );
    assert.deepEqual(facts.rows, [{ review_event_id: reviewEventId, is_countable: true }]);
    await assertPublicProgress(learner, other.userId, summary, [{ date: mixedDate, reviewCount: 1 }]);
  }));
});
