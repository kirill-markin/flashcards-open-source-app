import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { nextReviewCard, resolveAgentConnectionReviewReplica, submitAgentReview } from "../../agent/reviews";
import { deleteCard, getCard, summarizeDeckState, updateCard, type Card } from "../../cards";
import { transactionWithWorkspaceScope } from "../../database";
import { createDeck } from "../../decks";
import { loadUserProgressReviewSchedule } from "../../progress/reports";
import { computeReviewSchedule, type ReviewRating } from "../../scheduling";
import { defaultWorkspaceSchedulerConfig } from "../../scheduling/workspaceConfig";
import {
  applyWorkspaceSchedulerSettingsSnapshotInExecutor,
  getWorkspaceSchedulerConfig,
} from "../../scheduling/workspaceSettings";
import {
  loadWorkspaceResetProgressPreviewForUser,
  resetWorkspaceProgressConfirmationText,
  resetWorkspaceProgressForUser,
} from "../../workspaces";
import {
  executeCardMaintenanceForUser,
  parseCardMaintenancePreviewFingerprint,
  previewCardMaintenanceForUser,
  type CardMaintenanceInput,
} from "../../workspaces/cardMaintenance";
import { createWorkspaceForUser } from "../../workspaces/create";
import {
  parseSyncBootstrapInput,
  parseSyncPullInput,
  parseSyncPushInput,
  parseSyncReviewHistoryImportInput,
  parseSyncReviewHistoryPullInput,
} from "../contracts/input";
import type { LegacySyncCardPayload, SyncBootstrapEntry } from "../contracts/types";
import { buildSystemWorkspaceReplicaId, ensureWorkspaceReplicaInExecutor } from "../identity/replica";
import { upsertReviewDeferralInExecutor, type ReviewDeferralUpsert } from "../reviewDeferrals";
import { processSyncBootstrap } from "./bootstrap";
import { lockWorkspaceSyncMetadataForHotChangesInExecutor } from "./changes";
import { processSyncPull } from "./hotPull";
import { processSyncPush } from "./push";
import { processSyncReviewHistoryImport, processSyncReviewHistoryPull } from "./reviewHistory";

function cardFromEntries(entries: ReadonlyArray<SyncBootstrapEntry>, cardId: string): LegacySyncCardPayload {
  for (const entry of entries) {
    if (entry.entityType === "card" && entry.entityId === cardId) {
      return entry.payload;
    }
  }
  assert.fail(`Card ${cardId} missing from sync entries`);
}

function reviewOperation(cardId: string, reviewedAtClient: string, rating: ReviewRating) {
  const reviewEventId = randomUUID();
  return {
    entityType: "review_event",
    entityId: reviewEventId,
    action: "append",
    operationId: randomUUID(),
    clientUpdatedAt: reviewedAtClient,
    payload: { reviewEventId, cardId, clientEventId: randomUUID(), reviewedAtClient, rating },
  } as const;
}

type CardSnapshotWireInput = Omit<LegacySyncCardPayload, "status"> & Partial<Pick<LegacySyncCardPayload, "status">>;

function cardOperation(payload: CardSnapshotWireInput, clientUpdatedAt: string) {
  return {
    entityType: "card",
    entityId: payload.cardId,
    action: "upsert",
    operationId: randomUUID(),
    clientUpdatedAt,
    payload,
  } as const;
}

test("suspension survives winning legacy writes and old-device reviews", async (t) => {
  assert.ok(process.env.TEST_DATABASE_ADMIN_URL, "Run with npm run test:postgres-integration");
  const userId = randomUUID();
  const owner = new pg.Pool({ connectionString: process.env.TEST_DATABASE_ADMIN_URL });
  t.after(async () => {
    try {
      await owner.query(
        "DELETE FROM org.workspaces WHERE workspace_id IN (SELECT workspace_id FROM org.workspace_memberships WHERE user_id = $1)",
        [userId],
      );
      await owner.query("DELETE FROM org.user_settings WHERE user_id = $1", [userId]);
    } finally {
      await owner.end();
    }
  });
  await owner.query("INSERT INTO org.user_settings (user_id) VALUES ($1)", [userId]);
  const { workspaceId } = await createWorkspaceForUser(userId, "Card suspension integration");
  const oldDevice = { installationId: randomUUID(), platform: "ios", isAutomation: true };
  const newDevice = { installationId: randomUUID(), platform: "android", isAutomation: true };
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  const { status: _status, ...legacyCard } = makeNewCard(at(0), []);
  const { cardId } = legacyCard;
  const initialSnapshot = {
    entityType: "card",
    entityId: cardId,
    action: "upsert",
    payload: {
      ...legacyCard,
      lastOperationId: randomUUID(),
    },
  };
  const push = (replica: typeof oldDevice, operations: ReadonlyArray<object>) => processSyncPush(
    workspaceId, userId, parseSyncPushInput({ ...replica, operations }),
  );
  const bootstrap = (replica: typeof oldDevice) => processSyncBootstrap(
    workspaceId, userId, parseSyncBootstrapInput({ ...replica, mode: "pull", cursor: null, limit: 20 }),
  );
  const context = { userId, workspaceId, connectionId: randomUUID() };
  const allCards = { kind: "allCards" } as const;

  const pushed = await processSyncBootstrap(workspaceId, userId, parseSyncBootstrapInput({
    ...oldDevice, mode: "push", entries: [initialSnapshot],
  }));
  assert.equal(pushed.mode, "push");
  const initial = await bootstrap(newDevice);
  assert.equal(initial.mode, "pull");
  assert.equal(cardFromEntries(initial.entries, cardId).status, "active");
  assert.equal((await nextReviewCard(context, allCards)).card?.cardId, cardId);
  const baseline = await owner.query<{ matches: boolean }>(
    `SELECT org.workspace_starter_baseline($1)->>'cards' =
         encode(sha256(convert_to(jsonb_build_array(to_jsonb(card) -
           ARRAY['status', 'status_lww', 'review_deferral_invalidated_revision'])::text, 'UTF8')), 'hex') AS matches
       FROM content.cards AS card WHERE card.card_id = $2`,
    [workspaceId, cardId],
  );
  assert.equal(baseline.rows[0]?.matches, true);

  assert.equal((await push(newDevice, [
    cardOperation({ ...legacyCard, status: "suspended" }, at(1)),
  ])).operations[0]?.status, "applied");
  const suspended = await processSyncPull(
    workspaceId, userId, parseSyncPullInput({ ...oldDevice, afterHotChangeId: initial.bootstrapHotChangeId, limit: 20 }),
  );
  assert.equal(cardFromEntries(suspended.changes, cardId).status, "suspended");
  assert.equal((await nextReviewCard(context, allCards)).card, null);

  const cardBeforeReview = await getCard(userId, workspaceId, cardId);
  await updateCard(userId, workspaceId, cardId, { backText: "Edited without status" }, {
    clientUpdatedAt: at(2),
    lastModifiedByReplicaId: cardBeforeReview.lastModifiedByReplicaId,
    lastOperationId: randomUUID(),
  });
  assert.equal((await getCard(userId, workspaceId, cardId)).status, "suspended");

  const { status: _reviewStatus, ...reviewed } = withSchedule({ ...legacyCard, status: "active" }, at(3), 3);
  const review = reviewOperation(cardId, at(3), 3);
  const legacyPush = await push(oldDevice, [cardOperation(reviewed, at(3)), review]);
  assert.deepEqual(legacyPush.operations.map((operation) => operation.status), ["applied", "applied"]);
  const latest = await bootstrap(newDevice);
  assert.equal(latest.mode, "pull");
  const reviewedCard = cardFromEntries(latest.entries, cardId);
  assert.equal(reviewedCard.status, "suspended");
  assert.equal(reviewedCard.deletedAt, null);
  assertSchedule(reviewedCard, { ...reviewed, status: "suspended" });
  assert.deepEqual(await nextReviewCard(context, allCards), { workspaceId, card: null, nextDueAt: null });
  const suspendedSummary = await summarizeDeckState(userId, workspaceId);
  assert.equal(suspendedSummary.totalCards, 1);
  assert.equal(suspendedSummary.dueCards, 0);
  assert.equal((await loadUserProgressReviewSchedule({ userId, timeZone: "UTC" })).totalCards, 0);
  const history = await processSyncReviewHistoryPull(workspaceId, userId, parseSyncReviewHistoryPullInput({
    ...newDevice, afterReviewSequenceId: 0, limit: 20,
  }));
  assert.deepEqual(history.reviewEvents.map((event) => event.reviewEventId), [review.entityId]);

  assert.equal((await push(newDevice, [
    cardOperation({ ...reviewed, status: "active" }, at(0)),
  ])).operations[0]?.status, "ignored");
  assert.equal((await push(newDevice, [
    cardOperation({ ...reviewed, status: "active" }, at(4)),
  ])).operations[0]?.status, "applied");
  const activeCard = await getCard(userId, workspaceId, cardId);
  assert.equal(activeCard.status, "active");
  assert.equal(activeCard.dueAt, reviewedCard.dueAt);
  assert.equal((await summarizeDeckState(userId, workspaceId)).dueCards, 1);
  assert.equal((await nextReviewCard(context, allCards)).card?.cardId, cardId);
});

test("status-only sync preserves a peer's card snapshot and acknowledges ignored writes", async (t) => {
  assert.ok(process.env.TEST_DATABASE_ADMIN_URL, "Run with npm run test:postgres-integration");
  const owner = new pg.Pool({ connectionString: process.env.TEST_DATABASE_ADMIN_URL });
  const userId = "local";
  const { workspaceId } = await createWorkspaceForUser(userId, "Status-only sync integration");
  t.after(async () => {
    try {
      await owner.query("DELETE FROM org.workspaces WHERE workspace_id = $1", [workspaceId]);
    } finally {
      await owner.end();
    }
  });
  const staleDevice = { installationId: randomUUID(), platform: "ios", isAutomation: true };
  const peer = { installationId: randomUUID(), platform: "android", isAutomation: true };
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  const { status: _status, ...legacyCard } = makeNewCard(at(0), ["Old"]);
  const { cardId } = legacyCard;
  const push = (replica: typeof staleDevice, operations: ReadonlyArray<object>) => processSyncPush(
    workspaceId, userId, parseSyncPushInput({ ...replica, operations }),
  );
  const pull = (replica: typeof staleDevice, afterHotChangeId: number) => processSyncPull(
    workspaceId, userId, parseSyncPullInput({ ...replica, afterHotChangeId, limit: 20 }),
  );

  await push(staleDevice, [cardOperation(legacyCard, at(0))]);
  const initial = await pull(staleDevice, 0);
  const staleCard = cardFromEntries(initial.changes, cardId);
  assert.equal(staleCard.status, "active");
  const peerEdit: LegacySyncCardPayload = {
    ...staleCard,
    frontText: "What did the peer change?",
    backText: `New answer\n\n![Peer image](fcasset:${randomUUID()})`,
    cardType: "cloze",
    tags: ["Peer"],
    metadata: { version: 1, source: {
      label: "Peer notes", author: null, comment: null, createdAt: null, importedAt: null, importId: null,
    } },
  };
  const reviewed = withSchedule(peerEdit, at(2), 3);
  const review = reviewOperation(cardId, at(2), 3);
  const peerWrite = await push(peer, [cardOperation(peerEdit, at(1)), cardOperation(reviewed, at(2)), review]);
  assert.deepEqual(peerWrite.operations.map((operation) => operation.status), ["applied", "applied", "applied"]);
  const afterPeer = await pull(peer, initial.nextHotChangeId);
  const canonical = cardFromEntries(afterPeer.changes, cardId);
  assert.equal(canonical.frontText, peerEdit.frontText);
  assert.equal(canonical.backText, peerEdit.backText);
  assert.equal(canonical.cardType, peerEdit.cardType);
  assert.deepEqual(canonical.tags, peerEdit.tags);
  assert.deepEqual(canonical.metadata, peerEdit.metadata);
  assertSchedule(canonical, reviewed);
  assert.equal(canonical.reps, 1);

  const suspend = { ...cardOperation({ ...staleCard, status: "suspended", effortLevel: "long" }, at(4)), statusOnly: true };
  const suspended = await push(staleDevice, [suspend, suspend]);
  const afterSuspend = await pull(staleDevice, afterPeer.nextHotChangeId);
  assert.deepEqual(afterSuspend.changes.map((change) => change.changeId), [suspended.operations[0]?.resultingHotChangeId]);
  assert.deepEqual(suspended.operations.map((operation) => operation.status), ["applied", "duplicate"]);
  assert.equal(suspended.operations[1]?.resultingHotChangeId, afterSuspend.nextHotChangeId);
  const suspendedCard = cardFromEntries(afterSuspend.changes, cardId);
  assert.deepEqual(suspendedCard, {
    ...canonical,
    metadata: { ...canonical.metadata, maintenanceRevision: 1 },
    status: "suspended",
    clientUpdatedAt: new Date(Date.parse(suspend.clientUpdatedAt) + 1).toISOString(),
    updatedAt: suspendedCard.updatedAt,
  });

  const lateResume = { ...cardOperation({ ...staleCard, status: "active" }, at(3)), statusOnly: true };
  const ignored = await push(peer, [lateResume]);
  assert.equal(ignored.operations[0]?.status, "ignored");
  assert.equal(ignored.operations[0]?.resultingHotChangeId, afterSuspend.nextHotChangeId);
  assert.deepEqual((await pull(peer, afterSuspend.nextHotChangeId)).changes, []);

  const resume = { ...cardOperation({ ...staleCard, status: "active" }, at(5)), statusOnly: true };
  const resumed = await push(staleDevice, [resume]);
  const afterResume = await pull(peer, afterSuspend.nextHotChangeId);
  assert.equal(resumed.operations[0]?.status, "applied");
  assert.equal(resumed.operations[0]?.resultingHotChangeId, afterResume.nextHotChangeId);
  const resumedCard = cardFromEntries(afterResume.changes, cardId);
  assert.deepEqual(resumedCard, {
    ...suspendedCard, status: "active",
    clientUpdatedAt: new Date(Date.parse(resume.clientUpdatedAt) + 1).toISOString(),
    updatedAt: resumedCard.updatedAt,
  });
  for (const [replica, operation] of [[staleDevice, suspend], [peer, lateResume]] as const) {
    const replay = await push(replica, [operation]);
    assert.equal(replay.operations[0]?.status, "duplicate");
    assert.equal(replay.operations[0]?.resultingHotChangeId, afterSuspend.nextHotChangeId);
  }

  const deleteResult = await push(peer, [cardOperation({ ...resumedCard, deletedAt: at(6) }, at(6))]);
  assert.equal(deleteResult.operations[0]?.status, "applied");
  const afterDelete = await pull(staleDevice, afterResume.nextHotChangeId);
  assert.equal(cardFromEntries(afterDelete.changes, cardId).deletedAt, at(6));
  const deleted = { ...cardOperation({ ...staleCard, status: "active" }, at(7)), statusOnly: true };
  const missing = { ...cardOperation({ ...staleCard, cardId: randomUUID(), status: "suspended" }, at(7)), statusOnly: true };
  const mismatched = { ...missing, operationId: randomUUID(), entityId: cardId };
  const unavailable = await push(staleDevice, [deleted, missing, mismatched]);
  assert.deepEqual(unavailable.operations.map((operation) => [operation.status, operation.resultingHotChangeId]), [
    ["ignored", afterDelete.nextHotChangeId], ["ignored", null], ["rejected", null],
  ]);
  assert.equal(unavailable.operations[2]?.error, "card entityId must match payload.cardId");

  const invalidSyncInput = { statusCode: 400, code: "SYNC_INVALID_INPUT" };
  for (const operation of [
    { ...suspend, statusOnly: false },
    { ...suspend, statusOnly: "true" },
    { ...suspend, statusOnly: undefined, payload: { ...suspend.payload, statusOnly: true } },
    { ...suspend, payload: { ...suspend.payload, status: undefined } },
    { ...suspend, payload: { ...suspend.payload, status: "unknown" } },
    { ...suspend, payload: { ...suspend.payload, deletedAt: at(6) } },
    { ...suspend, entityId: "invalid", payload: { ...suspend.payload, cardId: "invalid" } },
    { ...review, statusOnly: true },
  ]) {
    assert.throws(() => parseSyncPushInput({ ...staleDevice, operations: [operation] }), invalidSyncInput);
  }
  assert.throws(() => parseSyncPushInput({ ...staleDevice, statusOnly: true, operations: [suspend] }), invalidSyncInput);
  assert.throws(() => parseSyncBootstrapInput({ ...staleDevice, mode: "push", entries: [suspend] }), invalidSyncInput);
  const afterIgnored = await pull(peer, afterDelete.nextHotChangeId);
  assert.deepEqual(afterIgnored.changes, []);
  const finalState = await pull(peer, 0);
  assert.deepEqual(finalState.changes.filter((change) => change.entityType === "card"), afterDelete.changes);

  await t.test("a same-batch stale tag edit retains the peer's managed image", async () => {
    const initialCard = makeNewCard(at(0), []);
    const image = `![Peer image](fcasset:${randomUUID()})`;
    await push(staleDevice, [cardOperation(initialCard, at(0))]);
    await push(peer, [cardOperation({ ...initialCard, backText: `${initialCard.backText}\n\n${image}` }, at(1))]);

    const { status: _status, ...staleTaggedCard } = { ...initialCard, tags: ["Offline"] };
    const writes = await push(staleDevice, [
      { ...cardOperation({ ...initialCard, status: "suspended" }, at(2)), statusOnly: true },
      cardOperation(staleTaggedCard, at(3)),
    ]);
    assert.deepEqual(writes.operations.map((operation) => operation.status), ["applied", "applied"]);
    const canonical = cardFromEntries((await pull(peer, finalState.nextHotChangeId)).changes, initialCard.cardId);
    assert.equal(canonical.status, "suspended");
    assert.deepEqual(canonical.tags, ["Offline"]);
    assert.equal(canonical.backText, `${initialCard.backText}\n\n${image}`);
  });

  for (const statusFirst of [true, false]) {
    const order = statusFirst ? "before" : "after";
    await t.test(`suspension ${order} the legacy rating keeps its schedule and history`, async () => {
      const initialCard = makeNewCard(at(0), []);
      const { status: _status, ...ratedCard } = withSchedule(initialCard, at(1), 3);
      const review = reviewOperation(initialCard.cardId, at(1), 3);
      const suspend = { ...cardOperation({ ...initialCard, status: "suspended" }, at(2)), statusOnly: true };
      const created = await push(peer, [cardOperation(initialCard, at(0))]);
      const cursor = created.operations[0]?.resultingHotChangeId;
      assert.ok(cursor);

      const sendRating = () => push(peer, [review, cardOperation(ratedCard, at(1))]);
      const results = statusFirst
        ? [await push(staleDevice, [suspend]), await sendRating()]
        : [await sendRating(), await push(staleDevice, [suspend])];
      assert.deepEqual(results.flatMap((result) => result.operations.map((operation) => operation.status)),
        ["applied", "applied", "applied"]);

      const canonical = cardFromEntries((await pull(peer, cursor)).changes, initialCard.cardId);
      assert.equal(canonical.status, "suspended");
      assertSchedule(canonical, { ...ratedCard, status: "suspended" });
      assert.ok(canonical.clientUpdatedAt > suspend.clientUpdatedAt);
      const { reviewEvents } = await processSyncReviewHistoryPull(workspaceId, userId, parseSyncReviewHistoryPullInput({
        ...peer, afterReviewSequenceId: 0, limit: 20,
      }));
      assert.deepEqual(reviewEvents.filter((event) => event.cardId === initialCard.cardId).map((event) => event.reviewEventId),
        [review.entityId]);
    });

    await t.test(`suspension ${order} the legacy deletion leaves a canonical tombstone`, async () => {
      const initialCard = makeNewCard(at(0), []);
      const { status: _status, ...deletedCard } = { ...initialCard, deletedAt: at(1) };
      const remove = cardOperation(deletedCard, at(1));
      const suspend = { ...cardOperation({ ...initialCard, status: "suspended" }, at(2)), statusOnly: true };
      const created = await push(peer, [cardOperation(initialCard, at(0))]);
      const cursor = created.operations[0]?.resultingHotChangeId;
      assert.ok(cursor);

      if (statusFirst) {
        assert.equal((await push(staleDevice, [suspend])).operations[0]?.status, "applied");
      }
      const removed = await push(peer, [remove]);
      assert.equal(removed.operations[0]?.status, "applied");
      if (!statusFirst) {
        const ignored = await push(staleDevice, [suspend]);
        assert.equal(ignored.operations[0]?.status, "ignored");
        assert.equal(ignored.operations[0]?.resultingHotChangeId, removed.operations[0]?.resultingHotChangeId);
      }

      const canonical = cardFromEntries((await pull(peer, cursor)).changes, initialCard.cardId);
      assert.equal(canonical.deletedAt, at(1));
      assert.equal(canonical.lastOperationId, remove.operationId);
      const staleSnapshot = cardOperation(initialCard, at(0));
      assert.equal((await push(peer, [staleSnapshot])).operations[0]?.status, "ignored");

      const { status: _omitted, ...restoredCard } = initialCard;
      assert.equal((await push(peer, [cardOperation(restoredCard, at(3))])).operations[0]?.status, "applied");
      const restored = cardFromEntries((await pull(peer, cursor)).changes, initialCard.cardId);
      assert.equal(restored.deletedAt, null);
      assert.equal(restored.status, statusFirst ? "suspended" : "active");
    });

    await t.test(`suspension ${order} a managed image restore keeps the next millisecond's rating`, async () => {
      const { status: _status, ...initialCard } = makeNewCard(at(0), []);
      const [restoringDevice, reviewingDevice] = staleCard.lastModifiedByReplicaId > canonical.lastModifiedByReplicaId
        ? [staleDevice, peer] : [peer, staleDevice];
      const cardWithImage = { ...initialCard, backText: `${initialCard.backText}\n\n![Peer image](fcasset:${randomUUID()})` };
      const imageWrite = await push(reviewingDevice, [cardOperation(cardWithImage, at(0))]);
      const cursor = imageWrite.operations[0]?.resultingHotChangeId;
      assert.ok(cursor);
      const suspend = { ...cardOperation({ ...initialCard, status: "suspended" }, at(2)), statusOnly: true };
      const suspendCard = async () => {
        assert.equal((await push(reviewingDevice, [suspend])).operations[0]?.status, "applied");
      };
      if (statusFirst) {
        await suspendCard();
      }
      const restore = cardOperation(initialCard, at(1));
      assert.equal((await push(restoringDevice, [restore])).operations[0]?.status, "applied");
      const restored = await getCard(userId, workspaceId, initialCard.cardId);
      assert.equal(restored.backText, cardWithImage.backText);
      assert.ok(restored.clientUpdatedAt > restore.clientUpdatedAt);
      if (!statusFirst) {
        await suspendCard();
      }

      const reviewAt = new Date(Date.parse(restore.clientUpdatedAt) + 1).toISOString();
      const ratedCard = withSchedule({ ...cardWithImage, status: "active" }, reviewAt, 3);
      const { status: _omitted, ...legacyRating } = ratedCard;
      const result = await push(reviewingDevice, [
        reviewOperation(initialCard.cardId, reviewAt, 3),
        cardOperation(legacyRating, reviewAt),
      ]);
      assert.deepEqual(result.operations.map((operation) => operation.status), ["applied", "applied"]);
      const pulled = cardFromEntries((await pull(reviewingDevice, cursor)).changes, initialCard.cardId);
      assert.equal(pulled.status, "suspended");
      assert.equal(pulled.backText, cardWithImage.backText);
      assertSchedule(pulled, ratedCard);
    });
  }

  await t.test("a reset after suspension preserves deletion ordering and publishes the reset schedule", async () => {
    const initialCard = makeNewCard(at(0), []);
    const ratedCard = withSchedule(initialCard, at(1), 3);
    await push(peer, [cardOperation(ratedCard, at(1))]);
    const statusAt = new Date(Date.now() + 60_000).toISOString();
    const suspend = { ...cardOperation({ ...initialCard, status: "suspended" }, statusAt), statusOnly: true };
    assert.equal((await push(staleDevice, [suspend])).operations[0]?.status, "applied");

    const reset = await resetWorkspaceProgressForUser(userId, workspaceId, resetWorkspaceProgressConfirmationText);
    assert.ok(reset.cardsResetCount > 0);
    const corrected = await getCard(userId, workspaceId, initialCard.cardId);
    assert.equal(corrected.status, "suspended");
    assertSchedule(corrected, initialCard);
    assert.ok(corrected.clientUpdatedAt > statusAt);

    const deletedAt = new Date(Date.now() + 1_000).toISOString();
    const remove = cardOperation({ ...initialCard, status: undefined, deletedAt }, deletedAt);
    assert.equal((await push(peer, [remove])).operations[0]?.status, "applied");
  });

  await t.test("explicit status and ordinary snapshot versions resolve independently", async () => {
    const initialCard = makeNewCard(at(0), []);
    const create = cardOperation(initialCard, at(0));
    assert.equal((await push(peer, [create])).operations[0]?.status, "applied");
    const replicaId = (await getCard(userId, workspaceId, initialCard.cardId)).lastModifiedByReplicaId;
    const suspend = { ...cardOperation({ ...initialCard, status: "suspended" }, at(4)), statusOnly: true };
    const olderMixed = cardOperation({ ...initialCard, status: "active", tags: ["Edited"] }, at(2));
    const newerContent = cardOperation({ ...initialCard, status: undefined, tags: ["Later"] }, at(6));
    const middleMixed = cardOperation({ ...initialCard, status: "active", tags: ["Outdated"] }, at(5));
    const middleStatus = { ...cardOperation({ ...initialCard, status: "active" }, at(5)), statusOnly: true };
    assert.deepEqual((await push(staleDevice, [suspend, olderMixed, newerContent, middleMixed, middleStatus]))
      .operations.map((operation) => operation.status), ["applied", "applied", "applied", "ignored", "applied"]);
    const canonical = await getCard(userId, workspaceId, initialCard.cardId);
    assert.equal(canonical.status, "active");
    assert.deepEqual(canonical.tags, ["Later"]);
    assert.equal(canonical.lastOperationId, newerContent.operationId);

    const agent = await updateCard(userId, workspaceId, initialCard.cardId, { status: "suspended" }, {
      clientUpdatedAt: at(8),
      lastModifiedByReplicaId: replicaId,
      lastOperationId: "agent-status",
    });
    assert.equal(agent.status, "suspended");
    assert.equal(agent.lastOperationId, newerContent.operationId);
    const olderResume = { ...cardOperation({ ...initialCard, status: "active" }, at(7)), statusOnly: true };
    assert.equal((await push(staleDevice, [olderResume])).operations[0]?.status, "ignored");

    const resume = { ...cardOperation({ ...initialCard, status: "active" }, at(9)), statusOnly: true, operationId: "a" };
    const tieWinner = { ...resume, payload: { ...resume.payload, status: "suspended" }, operationId: "z" };
    const tieLoser = { ...resume, operationId: "b" };
    assert.deepEqual((await push(peer, [resume, tieWinner, tieLoser])).operations.map((operation) => operation.status),
      ["applied", "applied", "ignored"]);
    assert.equal((await getCard(userId, workspaceId, initialCard.cardId)).status, "suspended");
  });
});

function makeNewCard(createdAt: string, tags: ReadonlyArray<string>): LegacySyncCardPayload {
  return {
    cardId: randomUUID(),
    frontText: "Original question?",
    backText: "Original answer",
    tags,
    cardType: "basic",
    status: "active",
    metadata: { version: 1, source: null },
    effortLevel: "fast",
    createdAt,
    deletedAt: null,
    clientUpdatedAt: createdAt,
    lastModifiedByReplicaId: "",
    lastOperationId: "",
    updatedAt: createdAt,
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

function withSchedule(card: LegacySyncCardPayload, reviewedAtClient: string, rating: ReviewRating): LegacySyncCardPayload {
  const schedule = computeReviewSchedule(
    {
      ...card,
      fsrsLastReviewedAt: card.fsrsLastReviewedAt === null ? null : new Date(card.fsrsLastReviewedAt),
    },
    defaultWorkspaceSchedulerConfig,
    rating,
    new Date(reviewedAtClient),
  );
  return {
    ...card,
    ...schedule,
    dueAt: schedule.dueAt.toISOString(),
    fsrsLastReviewedAt: schedule.fsrsLastReviewedAt.toISOString(),
  };
}

function assertSchedule(card: Card, expected: Card): void {
  for (const field of [
    "dueAt", "reps", "lapses", "fsrsCardState", "fsrsStepIndex", "fsrsStability", "fsrsDifficulty",
    "fsrsLastReviewedAt", "fsrsScheduledDays",
  ] as const) {
    assert.equal(card[field], expected[field], field);
  }
}

function laterTap(card: Card): ReviewDeferralUpsert {
  return {
    entityId: card.cardId, operationId: randomUUID(), clientUpdatedAt: "2099-01-01T10:00:00.000Z",
    payload: {
      cardId: card.cardId, deferredUntil: "2099-01-01T12:00:00.000Z",
      fsrsLastReviewedAt: card.fsrsLastReviewedAt, maintenanceRevision: card.metadata.maintenanceRevision ?? 0,
    },
  };
}

function defer(userId: string, workspaceId: string, replicaId: string, tap: ReviewDeferralUpsert) {
  return transactionWithWorkspaceScope({ userId, workspaceId }, async (executor) => {
    const lock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
    return upsertReviewDeferralInExecutor(executor, lock, replicaId, tap);
  });
}

test("a fast offline clock cannot restore a hold after grading and resetting a new card", async (t) => {
  assert.ok(process.env.TEST_DATABASE_ADMIN_URL, "Run with npm run test:postgres-integration");
  const owner = new pg.Pool({ connectionString: process.env.TEST_DATABASE_ADMIN_URL });
  const userId = "local";
  const { workspaceId } = await createWorkspaceForUser(userId, "Delayed Later");
  t.after(async () => {
    try { await owner.query("DELETE FROM org.workspaces WHERE workspace_id = $1", [workspaceId]); }
    finally { await owner.end(); }
  });
  const first = { installationId: randomUUID(), platform: "web", isAutomation: true };
  const other = { ...first, installationId: randomUUID() };
  const push = (device: typeof first, operations: ReadonlyArray<object>) =>
    processSyncPush(workspaceId, userId, parseSyncPushInput({ ...device, operations }));
  const pull = (afterHotChangeId: number) => processSyncPull(workspaceId, userId, parseSyncPullInput({
    ...first, afterHotChangeId, limit: 20, includeReviewDeferrals: true,
  }));
  const context = { workspaceId, userId, connectionId: randomUUID() };
  const queue = () => nextReviewCard(context, { kind: "allCards" });
  const initial = makeNewCard("2025-01-01T00:00:00.000Z", ["Topic"]);
  const { cardId } = initial;
  const maintain = async (input: CardMaintenanceInput) => {
    const preview = await previewCardMaintenanceForUser(userId, workspaceId, input);
    assert.equal(preview.affectedCardsCount, 1);
    assert.deepEqual(await executeCardMaintenanceForUser(userId, workspaceId, {
      ...input, confirmationText: preview.confirmationText,
      previewFingerprint: parseCardMaintenancePreviewFingerprint(preview.previewFingerprint),
    }), { affectedCardsCount: 1 });
  };
  await push(first, [cardOperation(initial, initial.createdAt)]);
  const original = cardFromEntries((await pull(0)).changes, cardId);
  const later = (tap: ReviewDeferralUpsert) => defer(userId, workspaceId, original.lastModifiedByReplicaId, tap);
  const offline = laterTap(original);
  const gradeAt = "2025-01-02T00:00:00.000Z";
  const grade = reviewOperation(cardId, gradeAt, 0);
  const graded = withSchedule(original, gradeAt, 0);
  await push(other, [grade, cardOperation(graded, gradeAt)]);
  assert.equal((await later(offline)).status, "rejected");
  assert.equal((await queue()).card?.cardId, cardId);
  await maintain({ kind: "resetCard", target: cardId });
  const reset = await pull(0);
  const fresh = cardFromEntries(reset.changes, cardId);
  assert.equal(fresh.metadata.maintenanceRevision, 1);
  assertSchedule(fresh, initial);
  assert.equal((await later(offline)).status, "rejected");
  assert.deepEqual((await owner.query(
    `SELECT maintenance_reset_at < $2 AND maintenance_reset_at < clock_timestamp() AS both_later,
       review_deferral_invalidated_revision = 1 AS fenced,
       NOT EXISTS (SELECT 1 FROM content.review_deferrals WHERE card_id = $1) AS no_hold
     FROM content.cards WHERE card_id = $1`, [cardId, offline.clientUpdatedAt],
  )).rows, [{ both_later: true, fenced: true, no_hold: true }]);
  assert.deepEqual((await pull(reset.nextHotChangeId)).changes, []);
  assert.equal((await summarizeDeckState(userId, workspaceId)).dueCards, 1);
  assert.equal((await queue()).card?.cardId, cardId);

  const current = laterTap(fresh);
  const held = await later(current);
  assert.equal(held.status, "applied");
  assert.deepEqual(await later(current), { ...held, status: "ignored" });
  await maintain({ kind: "removeTag", target: "Topic" });
  await updateCard(userId, workspaceId, cardId, { frontText: "Spelling fix", tags: ["TOPIC"] }, {
    clientUpdatedAt: new Date().toISOString(), lastModifiedByReplicaId: original.lastModifiedByReplicaId,
    lastOperationId: randomUUID(),
  });
  await maintain({ kind: "removeTag", target: "topic" });
  assert.deepEqual(await queue(), { workspaceId, card: null, nextDueAt: current.payload.deferredUntil });
  assert.equal((await summarizeDeckState(userId, workspaceId)).dueCards, 0);
  assert.equal((await later(offline)).status, "rejected");
  const renewed = await later({ ...current, operationId: randomUUID(), clientUpdatedAt: "2099-01-01T10:01:00Z" });
  assert.equal(renewed.status, "applied");
  const before = cardFromEntries((await pull(0)).changes, cardId);
  assert.equal(before.metadata.maintenanceRevision, 3);
  assert.notEqual(before.lastModifiedByReplicaId, original.lastModifiedByReplicaId);
  const event = reviewOperation(cardId, new Date(Date.now() + 1_000).toISOString(), 0);
  const result = await push(first, [event, event]);
  assert.deepEqual(result.operations.map((op) => op.status), ["applied", "duplicate"]);
  const page = await pull(renewed.resultingHotChangeId);
  const after = cardFromEntries(page.changes, cardId);
  assert.equal(after.lastModifiedByReplicaId, before.lastModifiedByReplicaId);
  assert.equal(after.lastOperationId, before.lastOperationId);
  const clears = page.changes.filter((change) => change.entityType === "review_deferral");
  assert.equal(clears.length, 1);
  assert.equal(clears[0].entityId, held.deferralId);
  assert.equal(clears[0].payload.lastModifiedByReplicaId, original.lastModifiedByReplicaId);
  assert.equal(clears[0].payload.lastOperationId, event.operationId);
  assert.equal(clears[0].payload.deferredUntil, null);
  assert.ok(clears[0].payload.deletedAt);
  assert.equal((await queue()).nextDueAt, after.dueAt);
  assert.equal((await later(current)).status, "rejected");
  const next = await later(laterTap(after));
  assert.equal(next.status, "applied");
  const imported = reviewOperation(cardId, gradeAt, 1);
  await processSyncReviewHistoryImport(workspaceId, userId, parseSyncReviewHistoryImportInput({
    ...first, reviewEvents: [{ ...imported.payload, workspaceId, reviewedAtServer: gradeAt }],
  }));
  assert.equal((await push(first, [{ ...event, operationId: randomUUID() }])).operations[0].status, "ignored");
  assert.deepEqual((await pull(next.resultingHotChangeId)).changes, []);
  assert.equal((await queue()).nextDueAt, current.payload.deferredUntil);
});

test("shared grades, suspensions and deletions invalidate each owner's private hold exactly once", async (t) => {
  assert.ok(process.env.TEST_DATABASE_ADMIN_URL, "Run with npm run test:postgres-integration");
  const owner = new pg.Pool({ connectionString: process.env.TEST_DATABASE_ADMIN_URL });
  const userId = "local";
  const memberId = randomUUID();
  const { workspaceId } = await createWorkspaceForUser(userId, "Shared Later");
  t.after(async () => {
    try {
      await owner.query("DELETE FROM org.workspaces WHERE workspace_id = $1", [workspaceId]);
      await owner.query("DELETE FROM org.user_settings WHERE user_id = $1", [memberId]);
    } finally { await owner.end(); }
  });
  await owner.query("INSERT INTO org.user_settings (user_id) VALUES ($1)", [memberId]);
  await owner.query(
    "INSERT INTO org.workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'member')", [workspaceId, memberId],
  );
  const author = { userId, workspaceId, connectionId: randomUUID() };
  const member = { ...author, userId: memberId, connectionId: randomUUID() };
  const authorReplica = await resolveAgentConnectionReviewReplica(author);
  const memberReplica = await resolveAgentConnectionReviewReplica(member);
  const device = { installationId: randomUUID(), platform: "ios", isAutomation: true };
  const push = (operations: ReadonlyArray<object>) =>
    processSyncPush(workspaceId, memberId, parseSyncPushInput({ ...device, operations }));
  const pull = (reader: string, afterHotChangeId: number) => processSyncPull(workspaceId, reader,
    parseSyncPullInput({ ...device, installationId: randomUUID(), afterHotChangeId, limit: 20, includeReviewDeferrals: true }));
  const at = (minute: number) => new Date(Date.UTC(2025, 0, 1, 0, minute)).toISOString();
  const original = makeNewCard(at(0), []);
  const { cardId } = original;
  const queue = () => nextReviewCard(author, { kind: "allCards" });
  const canonical = async () => cardFromEntries((await pull(userId, 0)).changes, cardId);
  const hold = async (card: Card) => {
    const tap = laterTap(card);
    const own = await defer(userId, workspaceId, authorReplica, tap);
    const peer = await defer(memberId, workspaceId, memberReplica, { ...tap, operationId: randomUUID() });
    assert.equal(own.status, "applied");
    assert.equal(peer.status, "applied");
    assert.notEqual(own.deferralId, peer.deferralId);
    assert.equal((await queue()).card, null);
    return { tap, own, peer };
  };
  const assertCleared = async ({ tap, own, peer }: Awaited<ReturnType<typeof hold>>) => {
    assert.equal((await defer(userId, workspaceId, authorReplica, tap)).status, "rejected");
    for (const [reader, held] of [[userId, own], [memberId, peer]] as const) {
      const { changes } = await pull(reader, peer.resultingHotChangeId);
      const clears = changes.filter((change) => change.entityType === "review_deferral");
      assert.equal(clears.length, 1);
      assert.equal(clears[0].entityId, held.deferralId);
      assert.equal(clears[0].payload.deferredUntil, null);
      assert.ok(clears[0].payload.deletedAt);
      assert.ok(clears[0].payload.clientUpdatedAt > tap.clientUpdatedAt);
    }
  };
  await push([cardOperation(original, at(0))]);
  const first = await hold(original);
  const suspended = { ...cardOperation({ ...original, status: "suspended" }, at(1)), statusOnly: true };
  const resume = { ...cardOperation(original, at(2)), statusOnly: true };
  await push([suspended, suspended]);
  assert.equal((await defer(userId, workspaceId, authorReplica, laterTap(await canonical()))).status, "rejected");
  assert.equal((await queue()).card, null);
  await push([resume]);
  await assertCleared(first);
  assert.equal((await canonical()).metadata.maintenanceRevision, 1);
  assert.equal((await queue()).card?.cardId, cardId);
  assert.equal((await summarizeDeckState(userId, workspaceId)).dueCards, 1);

  const active = await canonical();
  const second = await hold(active);
  const reviewed = withSchedule(active, at(3), 0);
  const snapshot = cardOperation(reviewed, at(3));
  const event = reviewOperation(cardId, at(3), 0);
  await push([snapshot, event, snapshot, event]);
  await assertCleared(second);
  assert.equal((await queue()).card?.cardId, cardId);
  const third = await hold(await canonical());
  const metadata = (minute: number) => ({
    clientUpdatedAt: at(minute), lastModifiedByReplicaId: memberReplica, lastOperationId: randomUUID(),
  });
  await updateCard(memberId, workspaceId, cardId, { status: "suspended", frontText: "Mixed edit" }, metadata(4));
  await updateCard(memberId, workspaceId, cardId, { status: "active" }, metadata(5));
  await assertCleared(third);
  assert.equal((await queue()).card?.cardId, cardId);
  const beforeDelete = await canonical();
  const fourth = await hold(beforeDelete);
  await deleteCard(memberId, workspaceId, cardId, metadata(6));
  assert.equal((await queue()).card, null);
  await push([cardOperation(beforeDelete, at(7))]);
  await assertCleared(fourth);
  assert.equal((await queue()).card?.cardId, cardId);
  const fifth = await hold(await canonical());
  const request = { cardId, reviewId: randomUUID(), rating: "Again", reviewedTimeZone: "UTC" } as const;
  const answer = await submitAgentReview(member, request, resolveAgentConnectionReviewReplica, null);
  await assertCleared(fifth);
  assert.equal((await queue()).nextDueAt, answer.dueAt);
  const latest = await hold(await canonical());
  await assert.rejects(submitAgentReview(member, request, resolveAgentConnectionReviewReplica, null),
    { code: "REVIEW_EVENT_CONFLICT" });
  assert.deepEqual((await pull(userId, latest.peer.resultingHotChangeId)).changes, []);
  assert.equal((await queue()).nextDueAt, latest.tap.payload.deferredUntil);
});

test("two replicas preserve maintenance through snapshot sync and append-only review history", async () => {
  assert.ok(process.env.TEST_DATABASE_ADMIN_URL, "Run with npm run test:postgres-integration");
  const owner = new pg.Pool({ connectionString: process.env.TEST_DATABASE_ADMIN_URL });
  const userId = "local";
  const { workspaceId } = await createWorkspaceForUser(userId, "Maintenance sync integration");
  const replicaA = { installationId: randomUUID(), platform: "web", isAutomation: true };
  const replicaB = { installationId: randomUUID(), platform: "web", isAutomation: true };
  const createdAt = new Date(Date.now() - 60_000).toISOString();
  const newCard = makeNewCard(createdAt, [" CAFE\u0301 ", "Café", "Keep"]);
  const { cardId } = newCard;
  const push = (replica: typeof replicaA, operations: ReadonlyArray<object>) => processSyncPush(
    workspaceId, userId, parseSyncPushInput({ ...replica, operations }),
  );
  const pull = async (replica: typeof replicaA) => {
    const result = await processSyncPull(
      workspaceId, userId, parseSyncPullInput({ ...replica, afterHotChangeId: 0, limit: 30 }),
    );
    return { card: cardFromEntries(result.changes, cardId), cursor: result.nextHotChangeId };
  };
  const maintain = async (input: CardMaintenanceInput) => {
    const preview = await previewCardMaintenanceForUser(userId, workspaceId, input);
    assert.deepEqual(await executeCardMaintenanceForUser(userId, workspaceId, {
      ...input,
      confirmationText: preview.confirmationText,
      previewFingerprint: parseCardMaintenancePreviewFingerprint(preview.previewFingerprint),
    }), { affectedCardsCount: 1 });
  };

  try {
    const firstTime = new Date(Date.now() - 45_000).toISOString();
    const oldTime = new Date(Date.now() - 15_000).toISOString();
    const beforeReset = withSchedule(newCard, firstTime, 3);
    const oldReview = reviewOperation(cardId, oldTime, 3);
    const oldSchedule = withSchedule(beforeReset, oldTime, 3);
    await push(replicaA, [cardOperation(newCard, createdAt), reviewOperation(cardId, firstTime, 3),
      cardOperation(beforeReset, firstTime)]);
    const { card: original } = await pull(replicaA);
    assertSchedule(original, beforeReset);
    assert.equal(original.metadata.maintenanceRevision, undefined);

    await maintain({ kind: "resetCard", target: cardId });
    await maintain({ kind: "removeTag", target: "CAFÉ" });
    const { card: maintained } = await pull(replicaB);
    assertSchedule(maintained, newCard);
    assert.deepEqual(maintained.tags, ["Keep"]);
    assert.equal(maintained.metadata.maintenanceRevision, 2);

    const bootstrap = await processSyncBootstrap(workspaceId, userId, parseSyncBootstrapInput({
      ...replicaB, mode: "pull", cursor: null, limit: 30,
    }));
    assert.equal(bootstrap.mode, "pull");
    assert.equal(cardFromEntries(bootstrap.entries, cardId).metadata.maintenanceRevision, 2);

    const baseTime = Date.parse(maintained.clientUpdatedAt) + 5_000;
    const at = (offset: number) => new Date(baseTime + offset).toISOString();
    const edited = cardOperation({ ...oldSchedule, frontText: "Edited offline?", tags: [...oldSchedule.tags, "New"] }, at(0));
    const result = await push(replicaA, [oldReview, edited]);
    assert.deepEqual(result.operations.map((op) => op.status), ["applied", "applied"]);
    assert.equal(result.operations[0]?.resultingHotChangeId, null);
    const { card: corrected } = await pull(replicaA);
    assert.equal(corrected.frontText, "Edited offline?");
    assert.deepEqual(corrected.tags, ["Keep", "New"]);
    assertSchedule(corrected, newCard);
    assert.ok(corrected.clientUpdatedAt > edited.clientUpdatedAt);
    assert.equal(corrected.metadata.maintenanceRevision, 2);

    const readd = cardOperation({ ...corrected, tags: [...corrected.tags, "CAFÉ"] }, at(1));
    await push(replicaB, [readd]);
    const { card: readded } = await pull(replicaB);
    assert.ok(readded.tags.includes("CAFÉ"));
    assert.notEqual(readded.lastModifiedByReplicaId, corrected.lastModifiedByReplicaId);

    const stale = cardOperation({
      ...oldSchedule,
      frontText: "Another edit?",
      metadata: { ...oldSchedule.metadata, maintenanceRevision: 1 },
      tags: ["Cafe\u0301", "Keep", "Other"],
    }, at(2));
    await push(replicaA, [stale]);
    const { card: protectedTag } = await pull(replicaA);
    assert.deepEqual(protectedTag.tags, ["Keep", "Other", "CAFÉ"]);
    assert.equal(protectedTag.frontText, "Another edit?");

    // The review event can arrive first in a separate request and publish a newer pull stamp.
    // Its companion snapshot still wins authored LWW at the original device timestamp.
    const review = reviewOperation(cardId, at(3), 2);
    const fromOldBase = cardOperation({
      ...withSchedule(oldSchedule, at(3), 2), frontText: "Companion snapshot edit?",
    }, at(3));
    const eventResult = await push(replicaA, [review]);
    assert.ok(eventResult.operations[0]?.resultingHotChangeId);
    const { card: reviewed } = await pull(replicaB);
    const expectedFirstReview = withSchedule(newCard, at(3), 2);
    assertSchedule(reviewed, expectedFirstReview);
    assert.ok(reviewed.clientUpdatedAt > at(3));
    assert.equal((await push(replicaA, [fromOldBase])).operations[0]?.status, "applied");
    const { card: companion } = await pull(replicaA);
    assert.equal(companion.frontText, "Companion snapshot edit?");
    assertSchedule(companion, expectedFirstReview);
    assert.ok(companion.clientUpdatedAt > reviewed.clientUpdatedAt);
    assert.ok(companion.tags.includes("CAFÉ"));

    const secondReview = reviewOperation(cardId, at(4), 3);
    const secondSnapshot = cardOperation(withSchedule(companion, at(4), 3), at(4));
    assert.equal((await push(replicaB, [secondSnapshot])).operations[0]?.status, "applied");
    assertSchedule((await pull(replicaA)).card, expectedFirstReview);
    const secondResult = await push(replicaB, [secondReview]);
    const expectedSecondReview = withSchedule(expectedFirstReview, at(4), 3);
    const { card: twiceReviewed, cursor } = await pull(replicaB);
    assertSchedule(twiceReviewed, expectedSecondReview);
    assert.equal(twiceReviewed.reps, 2);

    assert.deepEqual((await push(replicaB, [secondSnapshot, secondReview])).operations.map((op) => op.status),
      ["duplicate", "duplicate"]);
    assert.equal((await push(replicaB, [secondReview])).operations[0]?.resultingHotChangeId,
      secondResult.operations[0]?.resultingHotChangeId);
    assert.equal((await push(replicaB, [{ ...secondReview, operationId: randomUUID() }])).operations[0]?.status,
      "ignored");

    const imported = reviewOperation(cardId, at(5), 0);
    await processSyncReviewHistoryImport(workspaceId, userId, parseSyncReviewHistoryImportInput({
      ...replicaA,
      reviewEvents: [{ ...imported.payload, workspaceId, reviewedAtServer: at(5) }],
    }));
    assert.equal((await pull(replicaA)).cursor, cursor);
    assertSchedule((await pull(replicaA)).card, expectedSecondReview);

    const legacyEdit = cardOperation({ ...oldSchedule, frontText: "Legacy edit after both reviews?" }, at(6));
    await push(replicaA, [legacyEdit]);
    const { card: latest } = await pull(replicaB);
    assert.equal(latest.frontText, "Legacy edit after both reviews?");
    assertSchedule(latest, expectedSecondReview);
    assert.ok(latest.tags.includes("CAFÉ"));

    await updateCard(userId, workspaceId, cardId, { tags: ["Café", "Explicit patch"] }, {
      clientUpdatedAt: at(7),
      lastModifiedByReplicaId: latest.lastModifiedByReplicaId,
      lastOperationId: randomUUID(),
    });
    const staleAfterPatch = cardOperation({ ...oldSchedule, tags: ["Unrelated"] }, at(10));
    await push(replicaA, [staleAfterPatch]);
    assert.deepEqual((await pull(replicaB)).card.tags, ["Unrelated", "Café"]);

    // SQL writers such as managed-media revocation can publish their own version directly.
    await owner.query(
      "UPDATE content.cards SET client_updated_at = $1, last_operation_id = $2 WHERE card_id = $3",
      [at(15), randomUUID(), cardId],
    );
    const olderThanServerWrite = cardOperation({ ...oldSchedule, frontText: "Stale after server write?" }, at(11));
    assert.equal((await push(replicaA, [olderThanServerWrite])).operations[0]?.status, "ignored");

    const legacyReset = await resetWorkspaceProgressForUser(userId, workspaceId, resetWorkspaceProgressConfirmationText);
    assert.equal(legacyReset.cardsResetCount, 1);
    const { card: resetAgain } = await pull(replicaA);
    assert.equal(resetAgain.metadata.maintenanceRevision, 3);
    assertSchedule(resetAgain, newCard);

    const { reviewEvents } = await processSyncReviewHistoryPull(workspaceId, userId, parseSyncReviewHistoryPullInput({
      ...replicaB, afterReviewSequenceId: 0, limit: 30,
    }));
    assert.equal(reviewEvents.filter((event) => event.cardId === cardId).length, 5);
    assert.ok(reviewEvents.some((event) => event.reviewEventId === oldReview.entityId));

    const copiedCardId = randomUUID();
    await push(replicaB, [cardOperation({ ...resetAgain, cardId: copiedCardId }, at(11))]);
    const copied = await processSyncPull(
      workspaceId, userId, parseSyncPullInput({ ...replicaB, afterHotChangeId: 0, limit: 30 }),
    );
    assert.equal(cardFromEntries(copied.changes, copiedCardId).metadata.maintenanceRevision, undefined);
    const storage = await owner.query(
      "SELECT card_id FROM content.cards WHERE workspace_id = $1 AND metadata ? 'maintenanceRevision'",
      [workspaceId],
    );
    assert.equal(storage.rowCount, 0);

    const afterResetAt = new Date(Date.parse(resetAgain.clientUpdatedAt) + 1_000).toISOString();
    const staleAfterReset = cardOperation({ ...oldSchedule, frontText: "Edited after reset?" }, afterResetAt);
    assert.equal((await push(replicaA, [staleAfterReset])).operations[0]?.status, "applied");
    const { card: resetCorrection } = await pull(replicaA);
    assert.ok(resetCorrection.clientUpdatedAt > afterResetAt);
    const suspend = {
      ...cardOperation({ ...oldSchedule, status: "suspended" }, resetCorrection.clientUpdatedAt),
      operationId: "0",
      statusOnly: true,
    };
    assert.equal((await push(replicaA, [suspend])).operations[0]?.status, "applied");
    const { card: suspended } = await pull(replicaB);
    assert.deepEqual(suspended, {
      ...resetCorrection,
      metadata: { ...resetCorrection.metadata, maintenanceRevision: 4 },
      status: "suspended",
      clientUpdatedAt: new Date(Date.parse(resetCorrection.clientUpdatedAt) + 1).toISOString(),
      updatedAt: suspended.updatedAt,
    });
  } finally {
    try {
      await owner.query("DELETE FROM org.workspaces WHERE workspace_id = $1", [workspaceId]);
    } finally {
      await owner.end();
    }
  }
});

test("nonzero scoped resets fence late first reviews and offline taps without changing new card authorship", async (t) => {
  assert.ok(process.env.TEST_DATABASE_ADMIN_URL, "Run with npm run test:postgres-integration");
  const owner = new pg.Pool({ connectionString: process.env.TEST_DATABASE_ADMIN_URL });
  const userId = "local";

  try {
    for (const scope of ["tag", "filtered deck", "unfiltered deck", "legacy workspace"] as const) {
      await t.test(scope, async () => {
        const { workspaceId } = await createWorkspaceForUser(userId, "First review reset integration");
        try {
          const replicaA = { installationId: randomUUID(), platform: "web", isAutomation: true };
          const replicaB = { installationId: randomUUID(), platform: "web", isAutomation: true };
          const createdAt = new Date(Date.now() - 60_000).toISOString();
          const reviewedAt = new Date(Date.now() - 30_000).toISOString();
          const newCard = makeNewCard(createdAt, [" İSTANBUL "]);
          const heldCard = makeNewCard(createdAt, newCard.tags);
          const reviewedCard = makeNewCard(createdAt, [scope === "filtered deck" ? "Alternate" : "İstanbul"]);
          const otherCard = makeNewCard(createdAt, ["istanbul"]);
          const tombstone = { ...makeNewCard(createdAt, ["İstanbul"]), deletedAt: createdAt };
          const push = (replica: typeof replicaA, operations: ReadonlyArray<object>) => processSyncPush(
            workspaceId, userId, parseSyncPushInput({ ...replica, operations }),
          );
          const pull = (afterHotChangeId: number) => processSyncPull(workspaceId, userId, parseSyncPullInput({
            ...replicaB, afterHotChangeId, limit: 30,
          }));
          const loadBoundaries = async () => (await owner.query<Readonly<{ card_id: string; maintenance_reset_at: Date }>>(
            "SELECT card_id, maintenance_reset_at FROM content.cards WHERE workspace_id = $1 AND maintenance_reset_at IS NOT NULL",
            [workspaceId],
          )).rows;

          let input: CardMaintenanceInput | null = null;
          if (scope === "tag") {
            input = { kind: "resetTag", target: "İstanbul" };
          } else if (scope === "filtered deck" || scope === "unfiltered deck") {
            const deck = await createDeck(userId, workspaceId, {
              name: "Reset deck",
              filterDefinition: { version: 2, tags: scope === "filtered deck" ? ["İstanbul", "Alternate"] : [] },
            }, {
              clientUpdatedAt: createdAt,
              lastModifiedByReplicaId: buildSystemWorkspaceReplicaId(workspaceId, "workspace_seed", "workspace-seed"),
              lastOperationId: randomUUID(),
            });
            input = { kind: "resetDeck", target: deck.deckId };
          }

          const reset = async (expectedCount: number) => {
            if (input === null) {
              assert.equal((await loadWorkspaceResetProgressPreviewForUser(userId, workspaceId)).cardsToResetCount, expectedCount);
              const result = await resetWorkspaceProgressForUser(userId, workspaceId, resetWorkspaceProgressConfirmationText);
              assert.equal(result.cardsResetCount, expectedCount);
            } else {
              const preview = await previewCardMaintenanceForUser(userId, workspaceId, input);
              assert.equal(preview.affectedCardsCount, expectedCount);
              const result = await executeCardMaintenanceForUser(userId, workspaceId, {
                ...input,
                confirmationText: preview.confirmationText,
                previewFingerprint: parseCardMaintenancePreviewFingerprint(preview.previewFingerprint),
              });
              assert.equal(result.affectedCardsCount, expectedCount);
            }
          };

          await push(replicaA, [newCard, heldCard, reviewedCard, otherCard, tombstone].map((card) => cardOperation(card, createdAt)));
          await reset(0);
          assert.deepEqual(await loadBoundaries(), []);

          await push(replicaA, [
            reviewOperation(reviewedCard.cardId, reviewedAt, 3),
            cardOperation(withSchedule(reviewedCard, reviewedAt, 3), reviewedAt),
          ]);
          const before = await pull(0);
          const held = cardFromEntries(before.changes, heldCard.cardId);
          const spelling = cardOperation({ ...held, frontText: "Corrected offline" }, reviewedAt);
          assert.equal((await defer(userId, workspaceId, held.lastModifiedByReplicaId, laterTap(held))).status, "applied");
          await reset(2);
          const resetChanges = await pull(before.nextHotChangeId);
          const boundaries = await loadBoundaries();
          const expectedIds = [newCard.cardId, held.cardId, reviewedCard.cardId];
          if (scope === "unfiltered deck" || scope === "legacy workspace") {
            expectedIds.push(otherCard.cardId);
          }
          assert.deepEqual(boundaries.map((row) => row.card_id).sort(), expectedIds.sort());
          assert.deepEqual(resetChanges.changes.map((change) => change.entityId).sort(), expectedIds);
          const untouched = cardFromEntries(before.changes, newCard.cardId);
          const fenced = cardFromEntries(resetChanges.changes, newCard.cardId);
          assert.equal(fenced.lastModifiedByReplicaId, untouched.lastModifiedByReplicaId);
          assert.equal(fenced.lastOperationId, untouched.lastOperationId);
          assert.equal(fenced.metadata.maintenanceRevision, 1);
          assert.ok(fenced.clientUpdatedAt > untouched.clientUpdatedAt);
          assertSchedule(fenced, untouched);
          assert.equal((await defer(userId, workspaceId, untouched.lastModifiedByReplicaId, laterTap(untouched))).status, "rejected");
          const resetAt = boundaries.find((row) => row.card_id === newCard.cardId)?.maintenance_reset_at;
          assert.ok(resetAt);
          assert.ok(boundaries.every((row) => row.maintenance_reset_at.getTime() === resetAt.getTime()));

          const released = cardFromEntries(resetChanges.changes, held.cardId);
          assert.equal(released.lastModifiedByReplicaId, held.lastModifiedByReplicaId);
          assert.equal(released.lastOperationId, held.lastOperationId);
          assert.ok(released.clientUpdatedAt > held.clientUpdatedAt);
          assert.ok(Date.parse(spelling.clientUpdatedAt) < resetAt.getTime());
          assert.equal((await push(replicaB, [spelling])).operations[0].status, "applied");
          const edited = cardFromEntries((await pull(resetChanges.nextHotChangeId)).changes, held.cardId);
          assert.equal(edited.frontText, spelling.payload.frontText);
          assert.equal(edited.lastOperationId, spelling.operationId);
          assert.equal(edited.metadata.maintenanceRevision, 1);
          assert.ok(edited.clientUpdatedAt > released.clientUpdatedAt);
          assertSchedule(edited, held);

          const staleReview = reviewOperation(newCard.cardId, reviewedAt, 3);
          const staleSnapshot = cardOperation({
            ...withSchedule(newCard, reviewedAt, 3), frontText: "Edited offline before reset?",
          }, reviewedAt);
          const staleResult = await push(replicaA, [staleSnapshot, staleReview]);
          assert.deepEqual(staleResult.operations.map((op) => op.status), ["applied", "applied"]);
          assert.equal(staleResult.operations[1]?.resultingHotChangeId, null);
          const afterStale = await pull(resetChanges.nextHotChangeId);
          const corrected = cardFromEntries(afterStale.changes, newCard.cardId);
          assert.equal(corrected.frontText, staleSnapshot.payload.frontText);
          assert.equal(corrected.metadata.maintenanceRevision, 1);
          assert.ok(corrected.clientUpdatedAt > staleSnapshot.clientUpdatedAt);
          assertSchedule(corrected, newCard);

          const laterTime = new Date(resetAt.getTime() + 1_000).toISOString();
          const laterReview = reviewOperation(newCard.cardId, laterTime, 2);
          const laterResult = await push(replicaA, [laterReview]);
          assert.ok(laterResult.operations[0]?.resultingHotChangeId);
          const afterLater = await pull(afterStale.nextHotChangeId);
          const laterCard = cardFromEntries(afterLater.changes, newCard.cardId);
          assertSchedule(laterCard, withSchedule(newCard, laterTime, 2));
          assert.equal(laterCard.metadata.maintenanceRevision, 1);

          const { reviewEvents } = await processSyncReviewHistoryPull(workspaceId, userId, parseSyncReviewHistoryPullInput({
            ...replicaB, afterReviewSequenceId: 0, limit: 30,
          }));
          assert.deepEqual(reviewEvents.filter((event) => event.cardId === newCard.cardId).map((event) => event.reviewEventId),
            [staleReview.entityId, laterReview.entityId]);
        } finally {
          await owner.query("DELETE FROM org.workspaces WHERE workspace_id = $1", [workspaceId]);
        }
      });
    }
  } finally {
    await owner.end();
  }
});

test("scheduler reads and writes complete while a registered replica waits for the hot lock", async () => {
  assert.ok(process.env.TEST_DATABASE_ADMIN_URL, "Run with npm run test:postgres-integration");
  const owner = new pg.Pool({ connectionString: process.env.TEST_DATABASE_ADMIN_URL });
  const userId = "local";
  const { workspaceId } = await createWorkspaceForUser(userId, "Scheduler locking integration");
  const scope = { workspaceId, userId };
  let reportRegisteredReplicaPid!: (pid: number) => void;
  const registeredReplicaPid = new Promise<number>((resolve) => { reportRegisteredReplicaPid = resolve; });
  let pendingSync: Promise<void> = Promise.resolve();

  try {
    await transactionWithWorkspaceScope(scope, async (executor) => {
      await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
      const holder = await executor.query<Readonly<{ pid: number }>>("SELECT pg_backend_pid() AS pid", []);
      const holderPid = holder.rows[0]?.pid;
      assert.ok(holderPid);

      pendingSync = transactionWithWorkspaceScope(scope, async (syncExecutor) => {
        await syncExecutor.query("SET LOCAL lock_timeout = '5s'", []);
        await ensureWorkspaceReplicaInExecutor(syncExecutor, {
          ...scope,
          installationId: randomUUID(),
          platform: "web",
          appVersion: null,
          osName: null,
          deviceType: null,
          isAutomation: true,
          isTestDistribution: true,
        });
        const contender = await syncExecutor.query<Readonly<{ pid: number }>>("SELECT pg_backend_pid() AS pid", []);
        const contenderPid = contender.rows[0]?.pid;
        assert.ok(contenderPid);
        reportRegisteredReplicaPid(contenderPid);
        await lockWorkspaceSyncMetadataForHotChangesInExecutor(syncExecutor, workspaceId);
      });
      const contenderPid = await Promise.race([
        registeredReplicaPid,
        pendingSync.then(() => assert.fail("Sync transaction finished before the scheduler released its hot lock")),
      ]);

      let waiting = false;
      for (let attempt = 0; attempt < 100 && !waiting; attempt += 1) {
        const result = await executor.query<Readonly<{ waiting: boolean }>>(
          "SELECT $1 = ANY(pg_blocking_pids($2)) AS waiting",
          [holderPid, contenderPid],
        );
        waiting = result.rows[0]?.waiting === true;
        if (!waiting) await delay(10);
      }
      assert.ok(waiting, "Registered replica should be waiting for the scheduler transaction's hot lock");

      await executor.query("SET LOCAL lock_timeout = '1s'", []);
      assert.deepEqual(await getWorkspaceSchedulerConfig(executor, workspaceId), defaultWorkspaceSchedulerConfig);
      const updated = await applyWorkspaceSchedulerSettingsSnapshotInExecutor(
        executor,
        workspaceId,
        { ...defaultWorkspaceSchedulerConfig, desiredRetention: 0.85 },
        {
          clientUpdatedAt: new Date(Date.now() + 1_000).toISOString(),
          lastModifiedByReplicaId: buildSystemWorkspaceReplicaId(workspaceId, "workspace_seed", "workspace-seed"),
          lastOperationId: randomUUID(),
        },
      );
      assert.ok(updated.applied);
      assert.equal(updated.settings.desiredRetention, 0.85);
    });
  } finally {
    try {
      await pendingSync;
    } finally {
      try {
        await owner.query("DELETE FROM org.workspaces WHERE workspace_id = $1", [workspaceId]);
      } finally {
        await owner.end();
      }
    }
  }
});
