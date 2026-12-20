import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { listReviewHistoryPage } from "../cards";
import { transactionWithWorkspaceScope, type WorkspaceDatabaseScope } from "../database";
import { loadUserProgressSeries, loadUserProgressSummary } from "../progress";
import { defaultWorkspaceSchedulerConfig } from "../scheduling/workspaceConfig";
import {
  apply, newSchedule, practiceRating, pull, push, review, studyAction, studyDevice, undo, withPushWorkspace,
} from "../testSupport/studyActions";
import { loadAnkiStudyProgressInExecutor } from "../workspacePackages/export/anki/studyProgress";
import { createWorkspaceForUser } from "../workspaces";
import { parseSyncBootstrapInput, parseSyncPushInput, parseSyncReviewHistoryImportInput, type SyncPushOperation } from "./contracts/input";
import { ensureSystemWorkspaceReplica } from "./identity/replica";
import { processSyncBootstrap } from "./replication/bootstrap";
import { processSyncPushOperationsInExecutor } from "./replication/push";
import { processSyncReviewHistoryImport, processSyncReviewHistoryImportInExecutor, processSyncReviewHistoryPull } from "./replication/reviewHistory";
import { studyScheduleSchema, type StudySchedule } from "./studyActions/contract";

function snapshot(cardId: string, clientUpdatedAt: string, schedule: StudySchedule) {
  return {
    entityType: "card", action: "upsert", operationId: randomUUID(), entityId: cardId, clientUpdatedAt,
    payload: {
      cardId, frontText: "Question", backText: "Answer", tags: ["Travel"], deletedAt: null,
      createdAt: "2020-01-01T00:00:00.000Z", ...schedule,
    },
  } satisfies SyncPushOperation;
}

function legacyGrade(cardId: string, at: string, before: StudySchedule) {
  const eventId = randomUUID();
  const schedule = review(cardId, at, 3, before).payload.afterSchedule;
  const event = {
    entityType: "review_event", action: "append", entityId: eventId, operationId: randomUUID(), clientUpdatedAt: at,
    payload: { cardId, reviewEventId: eventId, clientEventId: randomUUID(), rating: 3, reviewedAtClient: at, reviewedTimeZone: "UTC" },
  } satisfies SyncPushOperation;
  return { eventId, schedule, operations: [snapshot(cardId, at, schedule), event] };
}

function later(cardId: string, occurredAt: string, deferredUntil: string) {
  return studyAction(occurredAt, {
    version: 1, kind: "review_later", cardId, filter: { kind: "deck", deckId: randomUUID() },
    maintenanceRevision: 0, fsrsLastReviewedAt: null, deferredUntil,
  });
}

async function bootstrap(scope: WorkspaceDatabaseScope, device: ReturnType<typeof studyDevice>) {
  const page = await processSyncBootstrap(scope.workspaceId, scope.userId, {
    ...device, mode: "pull", cursor: null, limit: 50, includeReviewDeferrals: true,
  });
  assert.equal(page.mode, "pull");
  const card = page.entries.find((entry) => entry.entityType === "card");
  assert.ok(card);
  return {
    card: card.payload, schedule: studyScheduleSchema.parse(card.payload), cursor: page.bootstrapHotChangeId,
    hold: page.entries.find((entry) => entry.entityType === "review_deferral")?.payload.deferredUntil ?? null,
    settings: page.entries.find((entry) => entry.entityType === "workspace_scheduler_settings")?.payload,
  };
}

test("a second installation unwinds mixed study, pages cancellations after bootstrap and retains raw cursors", async () => {
  await withPushWorkspace(async (scope, { ownerPool }) => {
    const { userId, workspaceId } = scope;
    const a = studyDevice();
    const b = studyDevice();
    const cardId = randomUUID();
    const at = new Date(Date.now() - 3_600_000).toISOString();
    const date = at.slice(0, 10);
    const hold = later(cardId, at, new Date(Date.now() + 3_600_000).toISOString());
    const grade = review(cardId, at, 2, newSchedule);
    const practice = practiceRating(cardId, at, 0);
    const pause = studyAction(at, {
      version: 1, kind: "practice_later", cardId, sessionId: practice.payload.sessionId, delaySeconds: 30,
      filter: { kind: "catalogImport", importId: randomUUID(), title: "Cities" },
    });
    const actions = [hold, grade, practice, pause];
    await apply(scope, a, [snapshot(cardId, at, newSchedule)]);
    const accepted = await apply(scope, a, actions);
    const initial = await bootstrap(scope, b);
    assert.deepEqual(initial.schedule, grade.payload.afterSchedule);
    assert.equal(initial.hold, null);
    const first = await pull(scope, b, initial.cursor, 0, 10);
    assert.deepEqual(first.changes, []);
    const newest = [...actions].reverse();
    assert.deepEqual(first.study.stack.map((row) => row.payload), newest.map((op) => op.payload));
    assert.equal(first.study.stack[2].previousDeferredUntil, hold.payload.deferredUntil);
    const exportProgress = () => transactionWithWorkspaceScope(scope, (executor) =>
      loadAnkiStudyProgressInExecutor(executor, workspaceId, [cardId]));
    const series = () => loadUserProgressSeries({ userId, timeZone: "UTC", from: date, to: date });
    assert.equal((await exportProgress()).reviews.length, 1);
    const totals = await series();
    assert.equal(totals.dailyReviews[0].reviewCount, 1);
    assert.equal(totals.practice?.answerCount, 1);

    const cancellations = newest.map(undo);
    const [stale] = await push(scope, b, [undo(grade)]);
    assert.equal(stale.status, "rejected");
    assert.match(stale.error!, /not the latest/);
    const beforeUndo = await bootstrap(scope, a);
    const reversed = await apply(scope, b, cancellations.slice(0, 3));
    const restored = await pull(scope, a, beforeUndo.cursor, 0, 10);
    assert.ok(restored.nextHotChangeId > beforeUndo.cursor);
    const card = restored.changes.find((row) => row.entityType === "card");
    assert.equal(card?.entityId, cardId);
    assert.deepEqual(studyScheduleSchema.parse(card.payload), newSchedule);
    const active = restored.changes.find((row) => row.entityType === "review_deferral");
    assert.equal(active?.payload.cardId, cardId);
    assert.equal(active.payload.deferredUntil, hold.payload.deferredUntil);
    assert.equal(active.payload.deletedAt, null);
    assert.deepEqual((await exportProgress()).reviews, []);
    assert.deepEqual((await ownerPool.query(
      "SELECT * FROM progress.user_active_review_days WHERE reviewed_by_user_id=$1", [userId],
    )).rows, []);
    const cleared = await apply(scope, b, [cancellations[3]]);
    const removed = await pull(scope, a, restored.nextHotChangeId, restored.study.nextCancellationSequenceId, 10);
    assert.ok(removed.nextHotChangeId > restored.nextHotChangeId);
    const tombstone = removed.changes.find((row) => row.entityType === "review_deferral");
    assert.equal(tombstone?.entityId, active.entityId);
    assert.equal(tombstone.payload.cardId, cardId);
    assert.equal(tombstone.payload.deferredUntil, null);
    assert.ok(tombstone.payload.deletedAt);
    assert.deepEqual(removed.study.cancellations.map((row) => row.actionId), [hold.operationId]);
    const final = await bootstrap(scope, a);
    assert.equal(final.hold, null);
    let cursor = 0;
    for (const [index, op] of newest.entries()) {
      const page = await pull(scope, a, final.cursor, cursor, 1);
      assert.equal(page.hasMore, false);
      assert.deepEqual(page.study.stack, []);
      assert.equal(page.study.cancellationsHaveMore, index < newest.length - 1);
      const next = page.study.nextCancellationSequenceId;
      assert.ok(next > cursor);
      assert.deepEqual(page.study.cancellations, [{ actionId: op.operationId, kind: op.payload.kind, sequenceId: next }]);
      cursor = next;
    }
    const empty = await pull(scope, a, final.cursor, cursor, 1);
    assert.deepEqual(empty.study.cancellations, []);
    assert.equal(empty.study.nextCancellationSequenceId, cursor);
    const history = await processSyncReviewHistoryPull(workspaceId, userId, {
      ...b, afterReviewSequenceId: 0, afterPracticeSequenceId: 0, limit: 10,
    });
    assert.deepEqual(history.reviewEvents.map((e) => e.reviewEventId), [grade.operationId]);
    assert.deepEqual(history.practiceAnswers?.map((e) => e.attemptId), [practice.operationId]);
    const summary = await loadUserProgressSummary({ userId, timeZone: "UTC" });
    assert.equal(summary.summary.activeReviewDays, 0);
    assert.deepEqual(summary.practice, { answerCount: 0, distinctCardCount: 0 });
    assert.deepEqual(summary.reviewHistoryWatermarks, [{
      workspaceId, reviewSequenceId: history.nextReviewSequenceId, cancellationSequenceId: cursor,
    }]);
    assert.deepEqual(summary.practiceHistoryWatermarks, [{ workspaceId, practiceSequenceId: history.nextPracticeSequenceId }]);
    assert.equal((await series()).dailyReviews[0].reviewCount, 0);

    await ownerPool.query("DELETE FROM sync.applied_operations_current WHERE workspace_id=$1", [workspaceId]);
    const retries = [...await push(scope, a, actions), ...await push(scope, b, cancellations)];
    assert.deepEqual(retries, [...accepted, ...reversed, ...cleared].map((row) => ({ ...row, status: "duplicate" })));
    const collisions = await push(scope, a, [
      { ...practice, payload: { ...practice.payload, rating: 1 } }, undo(grade),
    ]);
    assert.deepEqual(collisions.map((r) => r.status), ["rejected", "rejected"]);
    assert.equal((await pull(scope, b, final.cursor, cursor, 10)).study.cancellations.length, 0);
  });
});

test("bootstrap replays grades before later settings and restores a learned null-due schedule through stale edits", async () => {
  await withPushWorkspace(async (scope, { ownerPool }) => {
    const { workspaceId, userId } = scope;
    const a = studyDevice();
    const b = studyDevice();
    const cardId = randomUUID();
    const at = new Date(Date.now() - 60_000).toISOString();
    const before = {
      dueAt: null, reps: 12, lapses: 3, fsrsCardState: "review", fsrsStepIndex: null,
      fsrsStability: 7.123456789, fsrsDifficulty: 4.875432109, fsrsScheduledDays: 6,
      fsrsLastReviewedAt: "2025-03-01T01:02:03.456Z",
    } as const;
    const card = snapshot(cardId, at, before);
    const upload = await processSyncBootstrap(workspaceId, userId, parseSyncBootstrapInput({
      ...a, mode: "push", entries: [{
        ...card, payload: { ...card.payload, clientUpdatedAt: at, updatedAt: at, lastOperationId: card.operationId },
      }],
    }));
    assert.equal(upload.mode, "push");
    await ownerPool.query("UPDATE content.cards SET fsrs_last_reviewed_at=fsrs_last_reviewed_at+interval '789 microseconds' WHERE card_id=$1", [cardId]);
    const grade = review(cardId, at, 0, before);
    const future = new Date(Date.now() + 60_000).toISOString();
    const stale = snapshot(cardId, future, newSchedule);
    const settings = {
      entityType: "workspace_scheduler_settings", action: "upsert", entityId: workspaceId,
      operationId: randomUUID(), clientUpdatedAt: future,
      payload: { ...defaultWorkspaceSchedulerConfig, learningStepsMinutes: [2], relearningStepsMinutes: [42], desiredRetention: 0.8 },
    } satisfies SyncPushOperation;
    await apply(scope, a, [grade, settings]);
    await apply(scope, b, [{ ...stale, payload: { ...stale.payload, frontText: "Updated", tags: ["New"] } }]);
    assert.deepEqual((await bootstrap(scope, b)).schedule, grade.payload.afterSchedule);
    const page = await pull(scope, b, upload.bootstrapHotChangeId, 0, 10);
    assert.deepEqual(page.study.stack[0].payload, grade.payload);
    await apply(scope, b, [undo(grade)]);
    const restored = await bootstrap(scope, a);
    assert.deepEqual(restored.schedule, before);
    assert.equal(restored.card.frontText, "Updated");
    assert.deepEqual(restored.card.tags, ["New"]);
    const lateSnapshot = snapshot(cardId, new Date(Date.parse(future) + 1_000).toISOString(), grade.payload.afterSchedule);
    await apply(scope, a, [{ ...lateSnapshot, payload: { ...lateSnapshot.payload, frontText: "Updated", tags: ["New"] } }]);
    const result = await bootstrap(scope, a);
    assert.deepEqual(result.schedule, before);
    assert.equal(result.card.frontText, "Updated");
    assert.deepEqual(result.card.tags, ["New"]);
    assert.equal(result.settings?.desiredRetention, 0.8);
    assert.deepEqual((await ownerPool.query(
      "SELECT fsrs_last_reviewed_at = '2025-03-01T01:02:03.456789Z'::timestamptz AS exact FROM content.cards WHERE card_id=$1",
      [cardId],
    )).rows, [{ exact: true }]);
  });
});

test("a later legacy grade invalidates Undo without cancelling the accepted grade or changing the newer schedule", async () => {
  await withPushWorkspace(async (scope) => {
    const a = studyDevice();
    const b = studyDevice();
    const cardId = randomUUID();
    const at = new Date(Date.now() - 60_000).toISOString();
    const grade = review(cardId, at, 2, newSchedule);
    await apply(scope, a, [snapshot(cardId, at, newSchedule), grade]);
    const pending = await pull(scope, a, 0, 0, 10);
    assert.equal(pending.study.stack[0].actionId, grade.operationId);

    const { operations, schedule: winner } = legacyGrade(cardId, new Date().toISOString(), grade.payload.afterSchedule);
    await apply(scope, b, operations);
    assert.deepEqual((await bootstrap(scope, b)).schedule, winner);
    const [stale] = await push(scope, a, [undo(grade)]);
    assert.equal(stale.status, "rejected");
    assert.equal(stale.error, `Target ${grade.operationId} is invalidated by external_review`);
    const page = await pull(scope, a, pending.nextHotChangeId, 0, 10);
    assert.deepEqual(page.study.stack, []);
    assert.deepEqual(page.study.cancellations, []);
    assert.deepEqual((await bootstrap(scope, a)).schedule, winner);
  });
});

test("the first offline grade loses to a legacy snapshot without losing the following text edit", async () => {
  await withPushWorkspace(async (scope, { ownerPool }) => {
    const a = studyDevice();
    const b = studyDevice();
    const cardId = randomUUID();
    const now = Date.now();
    const time = (seconds: number) => new Date(now + seconds * 1000).toISOString();
    await apply(scope, a, [snapshot(cardId, time(-90), newSchedule)]);
    const offline = review(cardId, time(-80), 1, newSchedule);
    const at = time(-60);
    const { operations, schedule: winner, eventId } = legacyGrade(cardId, at, newSchedule);
    await apply(scope, b, operations);
    const edit = snapshot(cardId, time(-30), offline.payload.afterSchedule);
    assert.throws(() => parseSyncPushInput({
      ...a, operations: [{ ...edit, payload: { ...edit.payload, contentOnly: true } }],
    }), { code: "SYNC_INVALID_INPUT" });
    const child = { ...undo(offline), dependsOnOperationId: offline.operationId };
    const results = await push(scope, a, [offline, child, {
      ...edit, contentOnly: true, payload: { ...edit.payload, frontText: "Edited offline" },
    }]);
    assert.deepEqual(results.map((row) => row.status), ["rejected", "rejected", "applied"]);
    assert.match(results[0].error!, /beforeSchedule mismatch/);
    assert.match(results[1].error!, new RegExp(offline.operationId));
    const backward = review(cardId, at, 2, winner);
    const earlier = time(-70);
    const [rejected, accepted] = await push(scope, a, [{
      ...backward, clientUpdatedAt: earlier,
      payload: { ...backward.payload, afterSchedule: { ...backward.payload.afterSchedule, fsrsLastReviewedAt: earlier } },
    }, practiceRating(cardId, at, 1)]);
    assert.match(rejected.error!, /precedes last review/);
    assert.equal(accepted.status, "applied");
    const result = await bootstrap(scope, b);
    assert.deepEqual(result.schedule, winner);
    assert.equal(result.card.frontText, "Edited offline");
    assert.equal((await ownerPool.query("SELECT 1 FROM content.study_card_fences WHERE card_id=$1", [cardId])).rowCount, 0);
    assert.deepEqual((await ownerPool.query("SELECT review_event_id FROM content.review_events WHERE card_id=$1", [cardId])).rows,
      [{ review_event_id: eventId }]);
    const [blocked] = await push(scope, a, [{ ...practiceRating(cardId, at, 2), dependsOnOperationId: child.operationId }]);
    assert.equal(blocked.status, "rejected");
    assert.match(blocked.error!, new RegExp(child.operationId));
  });
});

test("repeated Later and grade restores follow the same card lineage without reviving an expired hold", async () => {
  await withPushWorkspace(async (scope) => {
    const a = studyDevice();
    const b = studyDevice();
    const cardId = randomUUID();
    const now = Date.now();
    const at = (seconds: number) => new Date(now + seconds * 1000).toISOString();
    const expired = later(cardId, at(-600), at(-500));
    const first = later(cardId, at(-400), at(3600));
    const second = later(cardId, at(-300), at(7200));
    const grade = review(cardId, at(-200), 1, newSchedule);
    const repeat = { ...review(cardId, at(-100), 3, grade.payload.afterSchedule), dependsOnOperationId: grade.operationId };
    await apply(scope, a, [snapshot(cardId, at(-700), newSchedule), expired, first, second, grade, repeat]);
    await apply(scope, b, [undo(repeat)]);
    assert.deepEqual((await bootstrap(scope, a)).schedule, grade.payload.afterSchedule);
    await apply(scope, b, [undo(grade)]);
    assert.equal((await bootstrap(scope, a)).hold, second.payload.deferredUntil);
    await apply(scope, b, [undo(second)]);
    assert.equal((await bootstrap(scope, a)).hold, first.payload.deferredUntil);
    await apply(scope, b, [undo(first)]);
    assert.equal((await bootstrap(scope, a)).hold, null);
    await apply(scope, b, [undo(expired)]);
    const restored = await bootstrap(scope, a);
    assert.deepEqual(restored.schedule, newSchedule);
    assert.equal(restored.hold, null);
  });
});

test("the stack ages by occurrence, includes a fast clock immediately and never backfills cancelled slots", async () => {
  await withPushWorkspace(async (scope) => {
    const a = studyDevice();
    const b = studyDevice();
    const cardId = randomUUID();
    const now = Date.now();
    const tap = (seconds: number) => studyAction(new Date(now + seconds * 1000).toISOString(), {
      version: 1, kind: "practice_later", cardId, sessionId: randomUUID(), delaySeconds: 30, filter: { kind: "allCards" },
    });
    const fast = tap(290);
    const expired = tap(-86_410);
    const eligible = tap(-86_340);
    const actions = [...Array.from({ length: 18 }, () => tap(-10)), eligible, expired, fast];
    await apply(scope, a, [snapshot(cardId, new Date(now - 90_000_000).toISOString(), newSchedule), ...actions]);
    const read = async () => (await pull(scope, b, 0, 0, 1)).study.stack;
    const stack = await read();
    assert.deepEqual(stack.map((entry) => entry.actionId),
      actions.slice(1).reverse().filter((op) => op !== expired).map((op) => op.operationId));
    assert.equal(stack.at(-1)?.position, 20);
    const results = await push(scope, b, [tap(310), undo(expired), undo(fast)]);
    assert.deepEqual(results.map((row) => row.status), ["rejected", "rejected", "applied"]);
    assert.match(results[0].error!, /five minutes/);
    assert.match(results[1].error!, /expired/);
    assert.deepEqual(await read(), stack.slice(1));
    await apply(scope, b, [undo(eligible)]);
    assert.deepEqual(await read(), stack.slice(2));
  });
});

test("a shared grade cannot overtake an uncommitted import and concurrent Undo has one winner", async () => {
  await withPushWorkspace(async (scope, other) => {
    const { workspaceId, userId } = scope;
    const { ownerPool } = other;
    const member = { workspaceId, userId: other.userId };
    await ownerPool.query("INSERT INTO org.workspace_memberships(workspace_id,user_id,role) VALUES ($1,$2,'member')",
      [workspaceId, member.userId]);
    const replica = await ensureSystemWorkspaceReplica({
      ...member, actorKind: "ai_chat", actorKey: randomUUID(), platform: "system", appVersion: null, signal: null,
    });
    const a = studyDevice();
    const b = studyDevice();
    const cardId = randomUUID();
    const at = new Date().toISOString();
    await apply(scope, a, [snapshot(cardId, at, newSchedule)]);
    const grade = review(cardId, at, 3, newSchedule);
    const imported = {
      reviewEventId: randomUUID(), workspaceId, cardId, clientEventId: randomUUID(), rating: 1,
      reviewedAtClient: at, reviewedAtServer: at, reviewedTimeZone: "UTC",
    } as const;
    const reader = studyDevice();
    const history = (afterReviewSequenceId: number) => processSyncReviewHistoryPull(workspaceId, userId, {
      ...reader, afterReviewSequenceId, limit: 1,
    });
    await transactionWithWorkspaceScope(member, async (executor) => {
      const result = await processSyncReviewHistoryImportInExecutor(executor, workspaceId, replica, {
        ...reader, reviewEvents: [imported],
      });
      assert.equal(result.importedCount, 1);
      await assert.rejects(transactionWithWorkspaceScope(scope, async (writer) => {
        await writer.query("SET LOCAL lock_timeout='100ms'", []);
        const own = await writer.query<{ replica_id: string }>(
          "SELECT replica_id FROM sync.workspace_replicas WHERE workspace_id=$1 AND installation_id=$2", [workspaceId, a.installationId],
        );
        await processSyncPushOperationsInExecutor(writer, scope, own.rows[0].replica_id, [grade], () => assert.fail());
      }), { code: "55P03" });
      assert.deepEqual((await history(0)).reviewEvents, []);
    });
    await apply(scope, a, [grade]);
    const first = await history(0);
    assert.equal(first.reviewEvents[0].reviewEventId, imported.reviewEventId);
    assert.equal(first.hasMore, true);
    assert.equal((await history(first.nextReviewSequenceId)).reviewEvents[0].reviewEventId, grade.operationId);
    const race = await Promise.all([push(scope, a, [undo(grade)]), push(scope, b, [undo(grade)])]);
    assert.deepEqual(race.flat().map((row) => row.status).sort(), ["applied", "rejected"]);
    assert.deepEqual((await pull(scope, reader, 0, 0, 10)).study.cancellations.map((row) => row.actionId), [grade.operationId]);
    assert.deepEqual((await bootstrap(scope, b)).schedule, newSchedule);
    assert.deepEqual((await ownerPool.query(
      "SELECT reviewed_by_user_id FROM content.effective_review_events WHERE workspace_id=$1", [workspaceId],
    )).rows, [{ reviewed_by_user_id: member.userId }]);
  });
});

test("only the last answer removes the day and rewritten effective history credits one answer on import", async () => {
  await withPushWorkspace(async (scope, { ownerPool }) => {
    const { userId, workspaceId } = scope;
    const other = await createWorkspaceForUser(userId, "Second");
    const second = { userId, workspaceId: other.workspaceId };
    const device = studyDevice();
    const at = new Date().toISOString();
    const card = randomUUID();
    const copy = randomUUID();
    const grade = review(card, at, 2, newSchedule);
    const cancel = { ...undo(grade), dependsOnOperationId: grade.operationId };
    const regrade = { ...review(card, at, 1, newSchedule), dependsOnOperationId: cancel.operationId };
    const practice = practiceRating(copy, at, 2);
    const days = async () => (await ownerPool.query(
      "SELECT review_count, practice_count FROM progress.user_active_review_days WHERE reviewed_by_user_id=$1", [userId],
    )).rows;
    try {
      await apply(scope, device, [snapshot(card, at, newSchedule), grade, cancel, regrade]);
      await apply(second, device, [snapshot(copy, at, newSchedule), practice]);
      assert.deepEqual(await days(), [{ review_count: 1, practice_count: 1 }]);
      const raw = await processSyncReviewHistoryPull(workspaceId, userId, { ...device, afterReviewSequenceId: 0, limit: 2 });
      const cancelled = raw.reviewEvents[0];
      assert.equal(cancelled.reviewEventId, grade.operationId);
      await assert.rejects(processSyncReviewHistoryImport(second.workspaceId, userId, parseSyncReviewHistoryImportInput({
        ...device, reviewEvents: [{ ...cancelled, cardId: copy, workspaceId: second.workspaceId }],
      })), { code: "SYNC_WORKSPACE_FORK_REQUIRED" });
      assert.deepEqual((await processSyncReviewHistoryPull(second.workspaceId, userId, {
        ...device, afterReviewSequenceId: 0, limit: 10,
      })).reviewEvents, []);
      const revert = undo(regrade);
      await apply(scope, device, [revert]);
      assert.deepEqual(await days(), [{ review_count: 0, practice_count: 1 }]);
      await apply(second, device, [undo(practice)]);
      assert.deepEqual(await days(), []);

      const kept = { ...review(card, at, 3, newSchedule), dependsOnOperationId: revert.operationId };
      await apply(scope, device, [kept]);
      assert.deepEqual(await days(), [{ review_count: 1, practice_count: 0 }]);
      const effective = await listReviewHistoryPage(userId, workspaceId, { cardId: card, cursor: null, limit: 10 });
      assert.deepEqual(effective.history.map((row) => row.reviewEventId), [kept.operationId]);
      const rewritten = effective.history.map((row) => ({
        ...row, workspaceId: second.workspaceId, cardId: copy, reviewEventId: randomUUID(), clientEventId: randomUUID(),
      }));
      const imported = await processSyncReviewHistoryImport(second.workspaceId, userId,
        parseSyncReviewHistoryImportInput({ ...device, reviewEvents: rewritten }));
      assert.equal(imported.importedCount, 1);
      const destination = await processSyncReviewHistoryPull(second.workspaceId, userId, {
        ...device, afterReviewSequenceId: 0, limit: 10,
      });
      assert.deepEqual(destination.reviewEvents.map((row) => [row.reviewEventId, row.cardId, row.rating]),
        [[rewritten[0].reviewEventId, copy, kept.payload.rating]]);
      const credited = await listReviewHistoryPage(userId, second.workspaceId, { cardId: copy, cursor: null, limit: 10 });
      assert.deepEqual(credited.history.map((row) => row.reviewEventId), [rewritten[0].reviewEventId]);
      assert.deepEqual(await days(), [{ review_count: 2, practice_count: 0 }]);
    } finally {
      await ownerPool.query("DELETE FROM org.workspaces WHERE workspace_id=$1", [second.workspaceId]);
    }
  });
});
