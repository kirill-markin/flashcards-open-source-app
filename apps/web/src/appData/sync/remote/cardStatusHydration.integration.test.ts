// @vitest-environment jsdom

import { Blob as NodeBlob } from "node:buffer";
import { BroadcastChannel as NodeBroadcastChannel, locks } from "node:worker_threads";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultWorkspaceSchedulerConfig } from "../../../../../backend/src/scheduling/workspaceConfig";
import "../../../api/endpoints/endpointsTestSupport";
import { createJsonResponse, createSessionResponse } from "../../../api/ApiTestSupport";
import { getSession, isBrowserGuestSessionVerified, resumeVerifiedBrowserSession } from "../../../api/transport/transport";
import { parseSessionInfoResponse } from "../../../apiContracts/account";
import { loadCardById, putCard, queryLocalCardsPage } from "../../../localDb/cards/cards";
import { loadDeckById, putDeck } from "../../../localDb/cards/decks";
import {
  applyHotSyncPage, applyReviewHistorySyncPage, hasReviewDeferralSnapshot, loadWorkspaceSyncState, putWorkspaceSettings,
} from "../../../localDb/cards/workspace";
import { clearWebSyncCache } from "../../../localDb/core/cache";
import { settleOutboxBatch } from "../../../localDb/cards/workspace/cardStatusSync";
import { closeDatabaseAfter, closeDatabaseAfterWrite, runReadonly, runReadwrite, type StoredCard } from "../../../localDb/core/database";
import { makeCard, makeDeck, workspaceId } from "../../../localDb/core/testSupport";
import { calculatePendingProgressReviewScheduleCardTotalDelta, loadLocalProgressReviewSchedule } from "../../../localDb/reviews/reviewSchedule";
import { loadReviewEventsForSql, loadReviewQueueSnapshot, putLocalReview } from "../../../localDb/reviews/reviews";
import { applyPracticeHistorySyncPage, loadPracticeHistoryCheckpoint } from "../../../localDb/reviews/practiceHistory";
import {
  putPracticeHistoryCheckpointInTransaction,
  requestCardPracticeAnswers,
  requestPracticeHistoryCheckpoint,
  requestReviewDeferral,
  requestReviewDeferralById,
  reviewModeScope,
} from "../../../localDb/reviews/reviewModes";
import { loadMediaAssetRecord } from "../../../localDb/mediaAssets";
import { loadMediaBlobCacheRecord, loadMediaTransferQueueRecord, persistLocalMediaUpload } from "../../../localDb/mediaTransfers";
import { loadCloudSettings, putCloudSettings, runSyncCacheWrite, SyncCacheOwnerChangedError } from "../../../localDb/sync/cloudSettings";
import { loadPendingCardAddition, rememberCardAdditionReset } from "../../../localDb/sync/cardAdditionOnboarding";
import {
  listOutboxRecords, listStatusReceipts, putOutboxRecord, queuePracticeAnswerInTransaction, queueReviewDeferralInTransaction,
  requestWorkspaceOutboxRecords,
} from "../../../localDb/sync/outbox";
import type { Card, MediaAsset, ReviewDeferralPayload, SyncPushOperation } from "../../../types";
import { ALL_CARDS_REVIEW_FILTER, buildCardUpsertOperation, CardSuspendedError } from "../../domain";
import { useDeferredProgressRefreshWhileShown } from "../../progress/invalidation/deferredProgressRefresh";
import { useProgressInvalidationState } from "../../progress/invalidation/progressInvalidation";
import { clearAllLocalBrowserData } from "../../session/browserSessionRecovery";
import { buildLinkedCloudSettings, buildLinkingReadyCloudSettings, verifiedSyncAccount } from "../../session/cloud/workspaceSessionCloud";
import { writeBrowserGuestState } from "../../session/guest/browserGuestStorage";
import { captureGuestDemoCards, queueMergedGuestDemoCleanup } from "../../session/guest/demoCardCleanup";
import {
  subscribeToReviewDeferralChanges, subscribeToWorkspaceLocalDataChanges, type WorkspaceLocalDataChange,
} from "../engine/otherTabWorkspaceChanges";
import { useSyncEngine } from "../engine/useSyncEngine";
import { buildDemoCardText } from "../local/demoCard";
import { createCardLocally, createOnboardingDemoCardLocally, deleteCardLocally, submitReviewLocally, updateCardLocally, updateDeckLocally } from "../local/syncLocalMutations";
import { bootstrapHotState, ensureReviewDeferralSnapshot, rebootstrapHotState, recoverAcknowledgedHotWrites } from "./bootstrapHotState";
import { pullHotChanges } from "./pullHotChanges";
import { pushOutbox } from "./pushOutbox";
import { runWorkspaceRemoteSync, type WorkspaceRemoteSyncInput } from "./syncRemote";
import type { ReviewModeSyncIssue } from "./types";

const createdAt = "2026-03-10T09:00:00.000Z";
const installationId = "web-installation";
const signal = new AbortController().signal;
const input: WorkspaceRemoteSyncInput = {
  userId: "user-1",
  workspaceId,
  installationId,
  syncRunId: "sync-1",
  signal,
  hasFailed: () => false,
  indexedDbOpenRecoveryState: {
    hasFailed: () => false,
    isFailed: false,
    markFailed: () => "not_recovery",
    signal,
    throwIfFailed: () => {},
  },
  isOnlyWorkspaceForUser: true,
  requireWorkspaceSyncNotDiscarded: () => {},
  publishWorkspaceSettings: () => {},
  publishCommittedHotChanges: async () => {},
  refreshWorkspaceView: async () => {},
};

function cardEntry(card: Card) {
  return { entityType: "card", entityId: card.cardId, action: "upsert", payload: card } as const;
}

const scope = reviewModeScope(workspaceId, input);
const hold: ReviewDeferralPayload = {
  deferralId: "opaque", workspaceId, cardId: "held-card", deferredUntil: "2099-03-10T11:00:00.000Z",
  fsrsLastReviewedAt: null, maintenanceRevision: 0, clientUpdatedAt: createdAt, lastModifiedByReplicaId: "replica-1",
  lastOperationId: "remote-", updatedAt: createdAt, deletedAt: null,
};
const localHold = {
  cardId: hold.cardId, deferredUntil: "2099-03-10T12:00:00.000Z", fsrsLastReviewedAt: null,
  clientUpdatedAt: "2026-03-10T10:00:00.000Z", lastModifiedByReplicaId: "local-replica",
  lastOperationId: "d0cf5d8f-0825-4157-b149-4e4656bca019",
};
const answer = {
  attemptId: "c07ce62f-4034-42af-b23e-788540a54d46", cardId: hold.cardId, sessionId: "c32326ec-7d77-4672-b11f-34710754baea",
  rating: 2, answeredAtClient: "2026-03-10T10:01:00.000Z", timeZone: "Europe/Paris",
  localDate: "2026-03-10", delaySeconds: 900, shownEarly: false,
} as const;

const sourceAnswer = { ...answer, workspaceId, practiceSequenceId: 17, answeredAtServer: "2026-03-10T10:01:02.000Z" };
const sourceInput = { ...input, syncAccount: { canonicalAccountId: input.userId, linkedAccountIds: [input.userId] } };

async function linkedSession(canonicalAccountId: string, linkedAccountIds: ReadonlyArray<string>) {
  const session = parseSessionInfoResponse(await createSessionResponse(null).json(), "GET /me");
  return { ...session, canonicalAccountId, linkedAccountIds };
}

function readAttempts() {
  return closeDatabaseAfter((db) => runReadonly(db, "practiceAnswers", (store) =>
    requestCardPracticeAnswers(store.transaction, scope, hold.cardId, null, 10)));
}

function deferralEntry(payload: ReviewDeferralPayload) {
  return { entityType: "review_deferral", entityId: payload.deferralId, action: "upsert", payload } as const;
}

function readHold(cardId: string) {
  return closeDatabaseAfter((database) => runReadonly(database, "reviewDeferrals", (store) =>
    requestReviewDeferral(store.transaction, scope, cardId)));
}

function queueHold(holdInput: typeof localHold) {
  return closeDatabaseAfterWrite((database) => runSyncCacheWrite(database, ["reviewDeferrals", "outbox"], input,
    (transaction, next) => queueReviewDeferralInTransaction(transaction, next, scope, holdInput)));
}

function queueAnswer(attemptId: string) {
  return closeDatabaseAfterWrite((database) => runSyncCacheWrite(database, ["practiceAnswers", "outbox"], input,
    (transaction, next) => queuePracticeAnswerInTransaction(transaction, next, scope, { ...answer, attemptId })));
}

function markDeferralsHydrated() {
  return applyHotSyncPage(workspaceId, [], {
    owner: input, lastAppliedHotChangeId: 42, markHotStateHydrated: true, reviewDeferralSnapshot: "complete",
  });
}

function cardPushReceipt(operation: SyncPushOperation, status: "applied" | "ignored" | "duplicate", hotChangeId: number | null) {
  return { operationId: operation.operationId, entityType: operation.entityType, entityId: operation.entityId,
    status, resultingHotChangeId: hotChangeId, error: null };
}

function putHotCard(card: Card, changeId: number): ReturnType<typeof applyHotSyncPage> {
  return applyHotSyncPage(workspaceId, [{ ...cardEntry(card), changeId }], {
    lastAppliedHotChangeId: changeId, markHotStateHydrated: true,
  });
}

function editStatus(cardId: string, status: Card["status"], minute: string): ReturnType<typeof updateCardLocally> {
  return updateCardLocally({
    workspaceId, cardId, input: { status }, clientUpdatedAt: `2026-03-10T10:${minute}:00.000Z`,
  }, input.indexedDbOpenRecoveryState);
}

async function queueDemoCleanup(cardIds: ReadonlyArray<string>) {
  const seed = await buildDemoCardText();
  const guest = "guest-workspace";
  for (const [index, cardId] of cardIds.entries()) {
    const demo = makeCard({ ...seed, cardId, tags: ["demo"], dueAt: null, createdAt });
    await putCard(guest, demo);
    await putHotCard(demo, 39 + index);
  }
  const capture = await captureGuestDemoCards(guest);
  await putHotCard(makeCard({ ...seed, cardId: "account-card", tags: [], dueAt: null, createdAt }), 42);
  expect(await queueMergedGuestDemoCleanup(workspaceId, capture, "2026-03-10T09:30:00.000Z")).toBe(true);
  return (await listOutboxRecords(workspaceId)).map(({ operation }) => operation);
}

describe("card status hydration and sync", () => {
  beforeEach(async () => {
    Object.defineProperty(navigator, "locks", { configurable: true, value: locks });
    await clearWebSyncCache();
    await putCloudSettings({
      installationId, cloudState: "linked", linkedUserId: input.userId, linkedWorkspaceId: workspaceId,
      linkedEmail: null, onboardingCompleted: true, updatedAt: createdAt,
    });
    resumeVerifiedBrowserSession(parseSessionInfoResponse(await createSessionResponse({ userId: input.userId }).json(), "GET /me"));
  });

  it("resumes a verified union from its private page while preserving pending answers, diagnostics and the Review head", async () => {
    const card = makeCard({ cardId: hold.cardId, createdAt, frontText: "Question", backText: "Answer", dueAt: null, tags: [] });
    await applyHotSyncPage(workspaceId, [cardEntry(card), deferralEntry(hold)], {
      owner: sourceInput, lastAppliedHotChangeId: 42, observedHotChangeId: 71,
      markHotStateHydrated: true, reviewDeferralSnapshot: "complete",
    });
    await applyReviewHistorySyncPage(workspaceId, [], { lastAppliedReviewSequenceId: 12, markReviewHistoryHydrated: true });
    const originalCard = await loadCardById(workspaceId, card.cardId);
    const oldPage = { practiceAnswers: [sourceAnswer], nextPracticeSequenceId: 17, practiceHasMore: false };
    const old = await applyPracticeHistorySyncPage(sourceInput, undefined, oldPage, () => {});
    const unseen = { ...sourceInput, workspaceId: "other-workspace" };
    await applyHotSyncPage(unseen.workspaceId, [], {
      owner: unseen, lastAppliedHotChangeId: 33, markHotStateHydrated: true, reviewDeferralSnapshot: "complete",
    });
    const pending = "e07ce62f-4034-42af-b23e-788540a54d46";
    const rejected = "f07ce62f-4034-42af-b23e-788540a54d46";
    await queueAnswer(pending);
    await queueAnswer(rejected);
    await settleOutboxBatch(workspaceId, new Map([[rejected, { rejectedPracticeError: "Invalid attempt" }]]), input, () => {});
    const earlier = { ...sourceAnswer, attemptId: "b07ce62f-4034-42af-b23e-788540a54d46", practiceSequenceId: 4 };
    const moved = { ...sourceAnswer, practiceSequenceId: 31 };
    const winner = { ...hold, deferralId: "destination", lastOperationId: "peer", clientUpdatedAt: localHold.clientUpdatedAt,
      deferredUntil: localHold.deferredUntil };
    const cursors: Array<number> = [];
    const snapshots: Array<string | null> = [];
    const issue = vi.fn();
    const refresh = vi.fn(async () => {});
    const controller = new AbortController();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url).endsWith("/me")) {
        const session = await createSessionResponse({ userId: "destination" }).json();
        return createJsonResponse({ ...session, canonicalAccountId: "destination", linkedAccountIds: [input.userId, "destination"] });
      }
      const body = JSON.parse(String(init?.body));
      expect(body).not.toHaveProperty("syncAccount");
      expect(body).not.toHaveProperty("canonicalAccountId");
      expect(body).not.toHaveProperty("expectedUserId");
      if (String(url).endsWith("/sync/bootstrap")) {
        expect(body.reviewDeferralsOnly).toBe(true);
        snapshots.push(body.cursor);
        return createJsonResponse({ mode: "pull", entries: [deferralEntry(winner)], bootstrapHotChangeId: 40,
          reviewDeferralsIncluded: true, remoteIsEmpty: false, nextCursor: null, hasMore: false });
      }
      if (String(url).endsWith("/sync/push")) {
        expect(body.operations).toMatchObject([{ operationId: pending }]);
        return createJsonResponse({ operations: [] });
      }
      if (String(url).endsWith("/sync/pull")) {
        expect(body.afterHotChangeId).toBe(42);
        return createJsonResponse({ changes: [], nextHotChangeId: 42, hasMore: false, reviewDeferralsIncluded: true });
      }
      expect(String(url)).toMatch(/\/review-history\/pull$/);
      expect(body.afterReviewSequenceId).toBe(12);
      cursors.push(body.afterPracticeSequenceId);
      if (cursors.length === 2) controller.abort();
      const first = body.afterPracticeSequenceId === 0;
      return createJsonResponse({
        reviewEvents: [], nextReviewSequenceId: 12, hasMore: false, practiceHasMore: first,
        practiceAnswers: first ? [earlier] : body.afterPracticeSequenceId === 4 ? [moved] : [],
        nextPracticeSequenceId: first ? 4 : 31,
      });
    });

    const session = await getSession();
    expect(session.userId).toBe(input.userId);
    await putCloudSettings(buildLinkingReadyCloudSettings(session, await loadCloudSettings()));
    const merged = { ...input, syncAccount: verifiedSyncAccount(session), onReviewModeSyncUnavailable: issue, refreshWorkspaceView: refresh };
    await expect(runWorkspaceRemoteSync({ ...merged, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(await loadPracticeHistoryCheckpoint(merged)).toMatchObject({ lastAppliedPracticeSequenceId: 4, hasHydratedPracticeHistory: false });
    expect(await readAttempts()).toMatchObject([earlier, sourceAnswer, { attemptId: pending }, { attemptId: rejected }]);
    expect(await readHold(hold.cardId)).toMatchObject(winner);
    expect(await hasReviewDeferralSnapshot(unseen.workspaceId, unseen)).toBe(true);
    await expect(applyPracticeHistorySyncPage(sourceInput, old.checkpoint, {
      practiceAnswers: [{ ...sourceAnswer, practiceSequenceId: 55 }], nextPracticeSequenceId: 55, practiceHasMore: false,
    }, () => {})).rejects.toBeInstanceOf(SyncCacheOwnerChangedError);
    await expect(applyHotSyncPage(workspaceId, [deferralEntry(hold)], {
      owner: sourceInput, lastAppliedHotChangeId: 55, markHotStateHydrated: false, reviewDeferralSnapshot: "unsupported",
    })).rejects.toBeInstanceOf(SyncCacheOwnerChangedError);

    for (const didChangeProgressHistory of [true, false]) {
      const verified = await getSession();
      await putCloudSettings(buildLinkedCloudSettings(verified, workspaceId, await loadCloudSettings()));
      expect(await runWorkspaceRemoteSync(merged)).toEqual({
        didChangeProgressHistory, didChangeReviewSchedule: false, didApplyRemoteChanges: false,
      });
    }
    expect(cursors).toEqual([0, 4, 4, 31]);
    expect(snapshots).toEqual([null]);
    expect(await readAttempts()).toMatchObject([earlier, moved, { attemptId: pending }, { attemptId: rejected }]);
    expect(await listOutboxRecords(workspaceId)).toMatchObject([{ operationId: pending }]);
    expect(issue).toHaveBeenCalledWith({ kind: "practice_answer", reason: "saved", message: "Invalid attempt" });
    expect(await loadCloudSettings()).toMatchObject({ linkedUserId: input.userId, installationId });
    expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({ lastAppliedHotChangeId: 42, lastAppliedReviewSequenceId: 12 });
    expect(await loadCardById(workspaceId, card.cardId)).toEqual(originalCard);
    expect(await loadReviewEventsForSql(workspaceId)).toEqual([]);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("recovers a hold from a retired account's unfinished bootstrap without raising the shared hot cursor", async () => {
    const clientUpdatedAt = new Date(Date.parse(hold.clientUpdatedAt) + 1).toISOString();
    const retired = { ...hold, clientUpdatedAt, deferredUntil: null, deletedAt: clientUpdatedAt };
    await applyHotSyncPage(workspaceId, [deferralEntry(retired)], {
      owner: sourceInput, lastAppliedHotChangeId: 71, markHotStateHydrated: false, advanceCursor: false,
    });
    const merged = { ...input, syncAccount: verifiedSyncAccount(await linkedSession("merged", [input.userId, "merged"])) };
    const winner = { ...hold, deferralId: "destination", clientUpdatedAt, lastModifiedByReplicaId: "replica-0" };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url).endsWith("/sync/bootstrap")) return createJsonResponse({
        mode: "pull", entries: [deferralEntry(winner)], bootstrapHotChangeId: 40,
        reviewDeferralsIncluded: true, remoteIsEmpty: false, nextCursor: null, hasMore: false,
      });
      if (String(url).endsWith("/sync/pull")) {
        expect(JSON.parse(String(init?.body)).afterHotChangeId).toBe(40);
        return createJsonResponse({ changes: [], nextHotChangeId: 40, hasMore: false, reviewDeferralsIncluded: true });
      }
      expect(String(url)).toMatch(/\/review-history\/pull$/);
      return createJsonResponse({ reviewEvents: [], nextReviewSequenceId: 0, hasMore: false });
    });
    const changed = vi.fn();
    const stop = subscribeToReviewDeferralChanges(input.userId, workspaceId, changed);
    try {
      await runWorkspaceRemoteSync(merged);
    } finally {
      stop();
    }
    expect(changed).toHaveBeenCalledExactlyOnceWith([hold.cardId]);
    expect(await readHold(hold.cardId)).toMatchObject({ ...winner, lastSyncHotChangeId: 40 });
    expect(await hasReviewDeferralSnapshot(workspaceId, merged)).toBe(true);
    expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({ lastAppliedHotChangeId: 40 });
  });

  it.each(["applied", "ignored"])("restores the union winner after a lost %s hold response and a retired hot ID", async (original) => {
    await markDeferralsHydrated();
    await queueHold(localHold);
    const winner = { ...hold, deferralId: "destination", lastOperationId: "other-operation",
      clientUpdatedAt: original === "applied" ? "2026-03-10T10:02:00.000Z" : hold.clientUpdatedAt };
    const pushes: Array<ReadonlyArray<SyncPushOperation>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith("/sync/push")) {
        pushes.push(body.operations);
        if (pushes.length === 1) return new Response('{"operations":[', { headers: { "Content-Type": "application/json" } });
        return createJsonResponse({ operations: [cardPushReceipt(body.operations[0], "duplicate", 71)] });
      }
      if (String(url).endsWith("/sync/bootstrap")) {
        expect(body.reviewDeferralsOnly).toBe(true);
        return createJsonResponse({ mode: "pull", entries: [deferralEntry(winner)], bootstrapHotChangeId: 42,
          reviewDeferralsIncluded: true, remoteIsEmpty: false, nextCursor: null, hasMore: false });
      }
      if (String(url).endsWith("/sync/pull")) {
        expect(body.afterHotChangeId).toBe(42);
        return createJsonResponse({ changes: [], nextHotChangeId: 42, hasMore: false, reviewDeferralsIncluded: true });
      }
      expect(String(url)).toMatch(/\/review-history\/pull$/);
      return createJsonResponse({ reviewEvents: [], nextReviewSequenceId: 0, hasMore: false,
        practiceAnswers: [], nextPracticeSequenceId: 0, practiceHasMore: false });
    });
    await expect(pushOutbox(sourceInput)).rejects.toMatchObject({ name: "ApiContractError" });
    expect(await readHold(hold.cardId)).toMatchObject(localHold);
    const session = await linkedSession("destination", [input.userId, "destination"]);
    resumeVerifiedBrowserSession(session);
    const merged = { ...input, syncAccount: verifiedSyncAccount(session) };
    await runWorkspaceRemoteSync(merged);
    expect(pushes).toHaveLength(2);
    expect(pushes[1]).toEqual(pushes[0]);
    expect(await listOutboxRecords(workspaceId)).toEqual([]);
    expect(await readHold(hold.cardId)).toMatchObject(winner);
    expect(await hasReviewDeferralSnapshot(workspaceId, merged)).toBe(true);
    expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({ lastAppliedHotChangeId: 42 });
  });

  it("requires a fresh chain of verified owners for repeated sequence changes, including during an unfinished replay", async () => {
    await markDeferralsHydrated();
    const page = (practiceSequenceId: number) => ({
      practiceAnswers: [{ ...sourceAnswer, practiceSequenceId }], nextPracticeSequenceId: practiceSequenceId, practiceHasMore: false,
    });
    await applyPracticeHistorySyncPage(sourceInput, undefined, page(17), () => {});
    const second = await linkedSession("second", [input.userId, "second"]);
    const third = await linkedSession("third", [input.userId, "second", "third"]);
    const middle = { ...input, syncAccount: verifiedSyncAccount(second) };
    const latest = { ...input, syncAccount: verifiedSyncAccount(third) };
    await bootstrapHotState(middle);
    const partial = await applyPracticeHistorySyncPage(middle, await loadPracticeHistoryCheckpoint(middle),
      { ...page(25), practiceHasMore: true }, () => {});
    await expect(applyPracticeHistorySyncPage(middle, partial.checkpoint, page(26), () => {}))
      .rejects.toThrow("Conflicting practice answer");
    const missingPrevious = await linkedSession("third", [input.userId, "third"]);
    await expect(bootstrapHotState({ ...input, syncAccount: verifiedSyncAccount(missingPrevious) }))
      .rejects.toBeInstanceOf(SyncCacheOwnerChangedError);
    expect(await loadPracticeHistoryCheckpoint(middle)).toMatchObject(partial.checkpoint);
    await bootstrapHotState(latest);
    await expect(bootstrapHotState(middle)).rejects.toBeInstanceOf(SyncCacheOwnerChangedError);
    await expect(putCloudSettings(buildLinkedCloudSettings(second, workspaceId, await loadCloudSettings())))
      .rejects.toBeInstanceOf(SyncCacheOwnerChangedError);
    const reset = await loadPracticeHistoryCheckpoint(latest);
    expect(reset).toMatchObject({ lastAppliedPracticeSequenceId: 0, hasHydratedPracticeHistory: false });
    await expect(applyPracticeHistorySyncPage(latest, reset, {
      ...page(42), practiceAnswers: [{ ...sourceAnswer, practiceSequenceId: 42, rating: 1 }],
    }, () => {})).rejects.toThrow("Conflicting practice answer");
    const cancellation = new AbortController();
    let checks = 0;
    await expect(applyPracticeHistorySyncPage(latest, reset, {
      ...page(43), practiceAnswers: [page(42).practiceAnswers[0], {
        ...sourceAnswer, attemptId: "e07ce62f-4034-42af-b23e-788540a54d46", practiceSequenceId: 43,
      }],
    }, () => {
      if (++checks === 3) cancellation.abort();
      cancellation.signal.throwIfAborted();
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(await loadPracticeHistoryCheckpoint(latest)).toEqual(reset);
    expect(await readAttempts()).toMatchObject([{ ...sourceAnswer, practiceSequenceId: 25 }]);
    await applyPracticeHistorySyncPage(latest, reset, page(42), () => {});
    expect(await readAttempts()).toMatchObject([{ ...sourceAnswer, practiceSequenceId: 42 }]);
    const unrelated = { ...third, userId: "unrelated", canonicalAccountId: "unrelated", linkedAccountIds: ["unrelated"] };
    const delayed = buildLinkedCloudSettings(third, workspaceId, await loadCloudSettings());
    await expect(putCloudSettings(buildLinkedCloudSettings(unrelated, workspaceId, await loadCloudSettings())))
      .rejects.toBeInstanceOf(SyncCacheOwnerChangedError);
    await clearAllLocalBrowserData("confirmed_account_switch", input.indexedDbOpenRecoveryState.throwIfFailed);
    await expect(putCloudSettings(delayed)).rejects.toBeInstanceOf(SyncCacheOwnerChangedError);
    const duringCleanup = buildLinkedCloudSettings(third, workspaceId, await loadCloudSettings());
    await expect(putCloudSettings(duringCleanup)).rejects.toBeInstanceOf(SyncCacheOwnerChangedError);
    expect(await loadCloudSettings()).toBeNull();
    await putCloudSettings(buildLinkingReadyCloudSettings(unrelated, null), {
      creation: "initialization", requireCurrent: input.requireWorkspaceSyncNotDiscarded,
    });
    await expect(putCloudSettings(delayed)).rejects.toBeInstanceOf(SyncCacheOwnerChangedError);
    await expect(putCloudSettings(duringCleanup)).rejects.toBeInstanceOf(SyncCacheOwnerChangedError);
    await putCloudSettings(buildLinkedCloudSettings(unrelated, workspaceId, await loadCloudSettings()));
    expect(await loadCloudSettings()).toMatchObject({ linkedUserId: unrelated.userId, linkedWorkspaceId: workspaceId });
    await expect(bootstrapHotState(latest)).rejects.toBeInstanceOf(SyncCacheOwnerChangedError);
    expect(await loadPracticeHistoryCheckpoint({ ...input, userId: unrelated.userId })).toBeUndefined();

    await clearAllLocalBrowserData("confirmed_account_switch", input.indexedDbOpenRecoveryState.throwIfFailed);
    const reinstalled = { ...delayed, installationId: "replacement-installation", linkedWorkspaceId: "another-workspace" };
    await putCloudSettings(reinstalled, { creation: "recovery", requireCurrent: input.requireWorkspaceSyncNotDiscarded });
    await expect(putCloudSettings(delayed)).rejects.toBeInstanceOf(SyncCacheOwnerChangedError);
    expect(await loadCloudSettings()).toMatchObject({
      installationId: reinstalled.installationId, linkedWorkspaceId: reinstalled.linkedWorkspaceId,
    });
  });

  it("waits for verification and runs the new owner's sync when a retiring tab request is still in flight", async () => {
    await markDeferralsHydrated();
    const original = await linkedSession(input.userId, [input.userId]);
    const merged = await linkedSession("merged", [input.userId, "merged"]);
    const workspace = { workspaceId, name: "Study", isSelected: true, createdAt };
    const started = Promise.withResolvers<void>();
    const delayed = Promise.withResolvers<Response>();
    const pull = { changes: [], nextHotChangeId: 42, hasMore: false, reviewDeferralsIncluded: true };
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => {
      started.resolve();
      return delayed.promise;
    }).mockImplementation(async (url) => {
      if (String(url).endsWith("/sync/pull")) return createJsonResponse(pull);
      if (String(url).endsWith("/sync/bootstrap")) return createJsonResponse({
        mode: "pull", entries: [deferralEntry(hold)], bootstrapHotChangeId: 42,
        reviewDeferralsIncluded: true, remoteIsEmpty: false, nextCursor: null, hasMore: false,
      });
      expect(String(url)).toMatch(/\/review-history\/pull$/);
      return createJsonResponse({ reviewEvents: [], nextReviewSequenceId: 0, hasMore: false,
        practiceAnswers: [sourceAnswer], nextPracticeSequenceId: 17, practiceHasMore: false });
    });
    let engine: ReturnType<typeof useSyncEngine>;
    function Harness({ session, verified }: { session: typeof merged; verified: boolean }): null {
      engine = useSyncEngine({
        onReviewSaved: vi.fn(), onCardAdditionSyncSettled: vi.fn(),
        maintenanceSyncFailureMessage: "Sync failed", maintenanceOutcomeUnknownMessage: "Unknown",
        sessionLoadState: "ready", sessionVerificationState: verified ? "verified" : "unverified", session,
        activeWorkspace: null, availableWorkspaces: [workspace],
        setWorkspaceSettings: vi.fn(), setCloudSettings: vi.fn(), setLocalReadVersion: vi.fn(),
        setSyncAppliedRemoteChangesVersion: vi.fn(), setLocalReviewSchedule: vi.fn(), setIsSyncing: vi.fn(),
        setErrorMessage: vi.fn(), setTechnicalError: vi.fn(), indexedDbOpenRecoveryState: input.indexedDbOpenRecoveryState,
        requireSyncCacheOwnerReload: vi.fn(),
      });
      return null;
    }
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(document.createElement("div"));
    try {
      act(() => root.render(createElement(Harness, { session: merged, verified: false })));
      await act(async () => engine.runSyncForWorkspaceOnStartup(workspace));
      expect(fetch).not.toHaveBeenCalled();
      expect(await hasReviewDeferralSnapshot(workspaceId, input)).toBe(true);
      act(() => root.render(createElement(Harness, { session: original, verified: true })));
      const old = engine!.runSyncForWorkspaceOnStartup(workspace);
      await started.promise;
      resumeVerifiedBrowserSession(merged);
      act(() => root.render(createElement(Harness, { session: merged, verified: true })));
      await act(async () => {
        const fresh = engine.runSyncForWorkspaceOnStartup(workspace);
        delayed.resolve(createJsonResponse(pull));
        await Promise.all([old, fresh]);
      });
      expect(await readHold(hold.cardId)).toMatchObject(hold);
      expect(await readAttempts()).toMatchObject([sourceAnswer]);
    } finally {
      act(() => root.unmount());
    }
  });

  it("resumes a scoped snapshot behind an upgraded cursor, then applies intervening holds and removals", async () => {
    await applyHotSyncPage(workspaceId, [], { lastAppliedHotChangeId: 42, markHotStateHydrated: true });
    await applyReviewHistorySyncPage(workspaceId, [], { lastAppliedReviewSequenceId: 12, markReviewHistoryHydrated: true });
    const other = { ...hold, cardId: "other-card", deferralId: "other-key" };
    const expired = { ...hold, cardId: "expired", deferralId: "expired-key", deferredUntil: createdAt };
    const tombstone = {
      ...hold, clientUpdatedAt: "2026-03-10T10:00:00+01:00", lastOperationId: "remote_",
      deferredUntil: null, deletedAt: "2026-03-10T10:01:00.000Z",
    };
    const cursors: Array<string | null> = [];
    const pulls: Array<number> = [];
    let interrupted = true;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body.includeReviewDeferrals).toBe(true);
      if (String(url).endsWith("/sync/bootstrap")) {
        expect(body).toMatchObject({ mode: "pull", reviewDeferralsOnly: true, limit: 1000, includeMediaAssets: false });
        cursors.push(body.cursor);
        const hasMore = body.cursor === null;
        if (!hasMore) {
          expect(await readHold(hold.cardId)).toMatchObject(hold);
          expect(await hasReviewDeferralSnapshot(workspaceId, input)).toBe(false);
          if (interrupted) return new Response(null, { status: 400 });
        }
        return createJsonResponse({
          mode: "pull", entries: hasMore ? [deferralEntry(hold), deferralEntry(expired)] : [deferralEntry(other)],
          bootstrapHotChangeId: 50, reviewDeferralsIncluded: true,
          remoteIsEmpty: false, nextCursor: hasMore ? "next" : null, hasMore,
        });
      }
      expect(String(url)).toMatch(/\/sync\/pull$/);
      expect(body).not.toHaveProperty("reviewDeferralsOnly");
      pulls.push(body.afterHotChangeId);
      const hydrated = await hasReviewDeferralSnapshot(workspaceId, input);
      if (!hydrated) return createJsonResponse({ changes: [], nextHotChangeId: 49, hasMore: false, reviewDeferralsIncluded: true });
      if (body.afterHotChangeId === 42) {
        return createJsonResponse({
          changes: [{ ...deferralEntry(tombstone), changeId: 51 }], nextHotChangeId: 51, hasMore: true, reviewDeferralsIncluded: true,
        });
      }
      return createJsonResponse({
        changes: body.afterHotChangeId === 51 ? [{ ...deferralEntry(hold), changeId: 52 }] : [],
        nextHotChangeId: 52, hasMore: false, reviewDeferralsIncluded: true,
      });
    });

    vi.stubGlobal("BroadcastChannel", NodeBroadcastChannel);
    const notice = Promise.withResolvers<WorkspaceLocalDataChange>();
    const unsubscribe = subscribeToWorkspaceLocalDataChanges(input.userId, workspaceId, (change) => notice.resolve(change));
    const refresh = vi.fn(async () => {});
    const changed = vi.fn();
    const wrongOwner = vi.fn();
    const stop = subscribeToReviewDeferralChanges(input.userId, workspaceId, changed);
    const stopOther = subscribeToReviewDeferralChanges("another-owner", workspaceId, wrongOwner);
    const remote = { ...input, refreshWorkspaceView: refresh };
    try {
      await expect(pullHotChanges(remote)).rejects.toMatchObject({ statusCode: 400 });
      expect(await notice.promise).toEqual({
        reviewDeferralCardIds: [hold.cardId], didChangeCardTags: false,
        didChangeReviewSchedule: true, didChangeLocalProgress: false, didChangeServerProgress: false,
      });
      expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({ lastAppliedHotChangeId: 42, hasHydratedCardStatuses: true });
      interrupted = false;
      expect(await pullHotChanges(remote)).toEqual({
        didApplyRemoteChanges: false, didChangeReviewSchedule: false, didChangeProgressHistory: false,
      });
      expect(await pullHotChanges(remote)).toMatchObject({ didChangeReviewSchedule: false });
    } finally {
      unsubscribe();
      stop();
      stopOther();
      vi.unstubAllGlobals();
    }
    expect(cursors).toEqual([null, "next", null, "next"]);
    expect(pulls).toEqual([42, 42, 42, 51, 52]);
    expect(refresh).not.toHaveBeenCalled();
    expect(changed.mock.calls).toEqual([[[hold.cardId]], [[other.cardId]], [[hold.cardId]]]);
    expect(wrongOwner).not.toHaveBeenCalled();
    expect(await readHold(expired.cardId)).toMatchObject(expired);
    expect(await readHold(other.cardId)).toMatchObject(other);
    const mapped = await closeDatabaseAfter((database) => runReadonly(database, "reviewDeferrals", (store) =>
      requestReviewDeferralById(store.transaction, scope, hold.deferralId)));
    expect(mapped).toMatchObject({ cardId: hold.cardId, activeUntilMillis: null, deletedAt: tombstone.deletedAt });
    expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({ lastAppliedHotChangeId: 52, lastAppliedReviewSequenceId: 12 });
    expect(await hasReviewDeferralSnapshot(workspaceId, { ...input, userId: "someone-else" })).toBe(false);
  });

  it.each([input.userId, "another-user"])("pins personal sync across session recovery to %s and a fresh run", async (userId) => {
    await markDeferralsHydrated();
    await queueAnswer(answer.attemptId);
    const pushes: Array<ReadonlyArray<SyncPushOperation>> = [];
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const { pathname, search } = new URL(String(url));
      if (pathname.endsWith("/me")) return createSessionResponse({ userId, csrfToken: "fresh-token" });
      expect(search).toBe("");
      const body = JSON.parse(String(init?.body));
      expect(body).not.toHaveProperty("userId");
      expect(body).not.toHaveProperty("expectedUserId");
      if (pathname.endsWith("/sync/push")) {
        pushes.push(body.operations);
        if (pushes.length === 1) return Response.json({ code: "SESSION_CSRF_TOKEN_INVALID" }, { status: 403 });
        expect(new Headers(init?.headers).get("X-CSRF-Token")).toBe("fresh-token");
        return createJsonResponse({ operations: [cardPushReceipt(body.operations[0], "applied", null)] });
      }
      if (pathname.endsWith("/sync/pull")) {
        return createJsonResponse({
          changes: [{ ...deferralEntry(hold), changeId: 43 }], nextHotChangeId: 43, hasMore: false, reviewDeferralsIncluded: true,
        });
      }
      expect(pathname).toMatch(/\/sync\/review-history\/pull$/);
      return createJsonResponse({ reviewEvents: [], nextReviewSequenceId: 0, hasMore: false });
    });
    if (userId === input.userId) {
      await runWorkspaceRemoteSync(input);
      expect(pushes).toHaveLength(2);
      expect(pushes[1]).toEqual(pushes[0]);
      expect(await readHold(hold.cardId)).toMatchObject(hold);
      expect(await listOutboxRecords(workspaceId)).toEqual([]);
      return;
    }

    await expect(runWorkspaceRemoteSync(input)).rejects.toMatchObject({ name: "AbortError" });
    const retry = { ...input, signal: new AbortController().signal, syncRunId: "fresh-run" };
    const mismatch = { code: "SESSION_ACCOUNT_CHANGED" };
    await expect(runWorkspaceRemoteSync(retry)).rejects.toMatchObject(mismatch);
    await expect(pullHotChanges(retry)).rejects.toMatchObject(mismatch);
    await expect(rebootstrapHotState(retry)).rejects.toMatchObject(mismatch);
    await applyHotSyncPage(workspaceId, [], {
      owner: input, lastAppliedHotChangeId: 42, markHotStateHydrated: false, reviewDeferralSnapshot: "unsupported",
    });
    await expect(ensureReviewDeferralSnapshot(retry)).rejects.toMatchObject(mismatch);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await readHold(hold.cardId)).toBeUndefined();
    expect(await listOutboxRecords(workspaceId)).toMatchObject([{ operationId: answer.attemptId, attemptCount: 0 }]);
    expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({ lastAppliedHotChangeId: 42 });
  });

  it("keeps a rejected Practice answer local while retrying a missing receipt and finishing both pulls", async () => {
    await markDeferralsHydrated();
    const missing = "e07ce62f-4034-42af-b23e-788540a54d46";
    await queueAnswer(answer.attemptId);
    await queueAnswer(missing);
    await queueHold(localHold);
    const batches: Array<ReadonlyArray<string>> = [];
    const pulls: Array<number> = [];
    const histories: Array<number> = [];
    const issues: Array<ReadonlyArray<ReviewModeSyncIssue>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith("/sync/push")) {
        const operations: Array<SyncPushOperation> = body.operations;
        batches.push(operations.map((operation) => operation.operationId));
        return createJsonResponse({ operations: operations.map((operation) => {
          const receipt = cardPushReceipt(operation, "applied", null);
          if (operation.operationId === answer.attemptId) {
            return { ...receipt, status: "rejected", error: "Invalid attempt. Authorization: Bearer private-token-value" };
          }
          if (operation.operationId === missing && batches.length === 1) {
            return { ...receipt, status: "rejected", entityId: "wrong-attempt", error: "Unrelated rejection" };
          }
          return receipt;
        }) });
      }
      if (String(url).endsWith("/sync/pull")) {
        pulls.push(body.afterHotChangeId);
        if (pulls.length === 1) return Response.json({ error: "Pull failed" }, { status: 400 });
        return createJsonResponse({
          changes: [], nextHotChangeId: body.afterHotChangeId + 1, hasMore: false, reviewDeferralsIncluded: true,
        });
      }
      expect(String(url)).toMatch(/\/sync\/review-history\/pull$/);
      histories.push(body.afterReviewSequenceId);
      return createJsonResponse({ reviewEvents: [], nextReviewSequenceId: body.afterReviewSequenceId + 1, hasMore: false });
    });

    for (const syncRunId of ["initial", "retry", "later"]) {
      const sync = runWorkspaceRemoteSync({ ...input, syncRunId, onReviewModeSyncUnavailable: (...reported) => {
        expect(pulls).toHaveLength(issues.length);
        issues.push(reported);
      } });
      if (syncRunId === "initial") await expect(sync).rejects.toMatchObject({ statusCode: 400 });
      else await sync;
    }
    expect(batches).toEqual([[localHold.lastOperationId, answer.attemptId, missing], [missing]]);
    expect(pulls).toEqual([42, 42, 43]);
    expect(histories).toEqual([0, 1]);
    const saved = { kind: "practice_answer", reason: "saved", message: expect.stringContaining("Invalid attempt") };
    expect(issues).toEqual([
      [
        { ...saved, reason: "rejected" },
        { kind: "practice_answer", reason: "missing_receipt", message: expect.stringContaining(missing) },
      ],
      [saved],
      [saved],
    ]);
    expect(await listOutboxRecords(workspaceId)).toEqual([]);
    const diagnostics = await closeDatabaseAfter((db) => runReadonly(db, "outbox", (store) =>
      requestWorkspaceOutboxRecords(store, workspaceId)));
    expect(diagnostics).toMatchObject([{
      operationId: answer.attemptId, attemptCount: 1, practiceAnswerRejected: true, lastError: issues[0][0].message,
    }]);
    expect(diagnostics[0].lastError).not.toContain("private-token-value");
    expect(await closeDatabaseAfter((db) => runReadonly(db, "practiceAnswers", (store) =>
      requestCardPracticeAnswers(store.transaction, scope, hold.cardId, null, 10)))).toMatchObject([
      answer, { ...answer, attemptId: missing },
    ]);
  });

  it("replays distinct attempts and a newer pending hold without importing grades or moving history cursors", async () => {
    await applyHotSyncPage(workspaceId, [], { lastAppliedHotChangeId: 42, markHotStateHydrated: true });
    await applyReviewHistorySyncPage(workspaceId, [], { lastAppliedReviewSequenceId: 12, markReviewHistoryHydrated: true });
    const checkpoint = { lastAppliedPracticeSequenceId: 17, hasHydratedPracticeHistory: true };
    const repeated = { ...answer, attemptId: "d07ce62f-4034-42af-b23e-788540a54d46", rating: 0, shownEarly: true } as const;
    await closeDatabaseAfterWrite((database) => runSyncCacheWrite(
      database, ["reviewDeferrals", "practiceAnswers", "outbox"], input, (transaction, next) => {
        putPracticeHistoryCheckpointInTransaction(transaction, scope, checkpoint);
        queueReviewDeferralInTransaction(transaction, next, scope, localHold);
        queuePracticeAnswerInTransaction(transaction, next, scope, answer);
        queuePracticeAnswerInTransaction(transaction, next, scope, repeated);
      },
    ));

    const requests: Array<ReadonlyArray<SyncPushOperation>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith("/bootstrap")) {
        expect(body.reviewDeferralsOnly).toBe(true);
        return createJsonResponse({
          mode: "pull", entries: [deferralEntry(hold)], bootstrapHotChangeId: 44, reviewDeferralsIncluded: true,
          remoteIsEmpty: false, nextCursor: null, hasMore: false,
        });
      }
      expect(String(url)).toMatch(/\/sync\/push$/);
      expect(body).not.toHaveProperty("userId");
      requests.push(body.operations);
      if (requests.length === 1) return new Response(null, { status: 409 });
      return createJsonResponse({ operations: requests[1].map((operation) => cardPushReceipt(operation, "duplicate", null)) });
    });

    await expect(pushOutbox(input)).rejects.toMatchObject({ statusCode: 409 });
    expect((await listOutboxRecords(workspaceId)).map((row) => row.attemptCount)).toEqual([1, 1, 1]);
    expect(await readHold(hold.cardId)).toMatchObject({ ...localHold, deferralId: hold.deferralId, maintenanceRevision: 0 });
    expect(await pushOutbox({ ...input, syncRunId: "retry" })).toEqual({
      didChangeReviewSchedule: false, didChangeProgressHistory: false, didApplyRemoteChanges: false,
    });
    expect(requests[1]).toEqual(requests[0]);
    expect(requests[0]).toEqual([{
      operationId: localHold.lastOperationId, entityType: "review_deferral", entityId: hold.cardId, action: "upsert",
      clientUpdatedAt: localHold.clientUpdatedAt,
      payload: { cardId: hold.cardId, deferredUntil: localHold.deferredUntil, fsrsLastReviewedAt: null, maintenanceRevision: 0 },
    }, ...[answer, repeated].map(({ localDate: _date, ...payload }) => ({
      operationId: payload.attemptId, entityType: "practice_answer", entityId: payload.attemptId,
      action: "append", clientUpdatedAt: payload.answeredAtClient, payload,
    }))]);
    expect(await listOutboxRecords(workspaceId)).toEqual([]);
    expect(await listStatusReceipts(workspaceId)).toEqual([]);
    expect(await loadReviewEventsForSql(workspaceId)).toEqual([]);
    expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({ lastAppliedHotChangeId: 42, lastAppliedReviewSequenceId: 12 });
    expect(await closeDatabaseAfter((db) => runReadonly(db, "meta", (store) =>
      requestPracticeHistoryCheckpoint(store.transaction, scope)))).toMatchObject(checkpoint);
    expect(await closeDatabaseAfter((db) => runReadonly(db, "practiceAnswers", (store) =>
      requestCardPracticeAnswers(store.transaction, scope, hold.cardId, null, 10)))).toMatchObject([answer, repeated]);
  });

  it("commits fresh private pages and rolls back a mixed hot page for an invalid owner scope or opaque key", async () => {
    const card = makeCard({ cardId: hold.cardId, createdAt, frontText: "Question", backText: "Answer", dueAt: null, tags: [] });
    const first = { mode: "pull", bootstrapHotChangeId: 10, reviewDeferralsIncluded: true, remoteIsEmpty: false };
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ includeReviewDeferrals: true, includeMediaAssets: true });
      expect(body).not.toHaveProperty("reviewDeferralsOnly");
      return createJsonResponse({
        ...first, entries: [cardEntry(card), deferralEntry(hold)], nextCursor: "finish", hasMore: true,
      });
    }).mockImplementationOnce(async () => {
      expect(await hasReviewDeferralSnapshot(workspaceId, input)).toBe(false);
      expect(await readHold(hold.cardId)).toMatchObject(hold);
      return createJsonResponse({ ...first, entries: [], nextCursor: null, hasMore: false });
    });
    await bootstrapHotState(input);
    expect(await hasReviewDeferralSnapshot(workspaceId, input)).toBe(true);

    const refresh = vi.fn(async () => {});
    for (const invalid of [
      deferralEntry({ ...hold, workspaceId: "another-workspace" }),
      { ...deferralEntry(hold), entityId: "wrong-key" },
      deferralEntry({ ...hold, deferredUntil: null }),
      deferralEntry({ ...hold, clientUpdatedAt: "invalid" }),
    ]) {
      fetch.mockResolvedValueOnce(createJsonResponse({
        reviewDeferralsIncluded: true, nextHotChangeId: 12, hasMore: false, changes: [
          { ...cardEntry({ ...card, frontText: "Incorrectly committed" }), changeId: 11 },
          { ...invalid, changeId: 12 },
        ],
      }));
      await expect(pullHotChanges({ ...input, refreshWorkspaceView: refresh })).rejects.toThrow();
      expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({ lastAppliedHotChangeId: 10 });
      expect(await loadCardById(workspaceId, card.cardId)).toEqual(card);
    }
    expect(refresh).not.toHaveBeenCalled();
  });

  it("keeps the engine warning until support returns and coalesces sibling holds without a workspace refresh", async () => {
    await applyHotSyncPage(workspaceId, [], { lastAppliedHotChangeId: 42, markHotStateHydrated: true });
    const workspace = { workspaceId, name: "Study", isSelected: true, createdAt };
    const session = parseSessionInfoResponse(await createSessionResponse(null).json(), "GET /me");
    const globalRead = vi.fn();
    const settings = vi.fn();
    const changed = vi.fn();
    const stop = subscribeToReviewDeferralChanges(input.userId, workspaceId, changed);
    let supported = false;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (String(url).endsWith("/sync/bootstrap")) {
        return createJsonResponse({
          mode: "pull", entries: [deferralEntry(hold)], bootstrapHotChangeId: 42, reviewDeferralsIncluded: true,
          remoteIsEmpty: false, nextCursor: null, hasMore: false,
        });
      }
      if (String(url).endsWith("/sync/pull")) {
        return createJsonResponse({
          changes: [], nextHotChangeId: 42, hasMore: false, ...(supported ? { reviewDeferralsIncluded: true } : {}),
        });
      }
      expect(String(url)).toMatch(/\/sync\/review-history\/pull$/);
      return createJsonResponse({ reviewEvents: [], nextReviewSequenceId: 0, hasMore: false });
    });

    const params: Parameters<typeof useSyncEngine>[0] = {
      onReviewSaved: vi.fn(), onCardAdditionSyncSettled: vi.fn(),
      maintenanceSyncFailureMessage: "Sync failed", maintenanceOutcomeUnknownMessage: "Unknown",
      sessionLoadState: "ready", sessionVerificationState: "verified", session,
      activeWorkspace: workspace, availableWorkspaces: [workspace],
      setWorkspaceSettings: settings, setCloudSettings: vi.fn(), setLocalReadVersion: globalRead,
      setSyncAppliedRemoteChangesVersion: vi.fn(), setLocalReviewSchedule: vi.fn(), setIsSyncing: vi.fn(),
      setErrorMessage: vi.fn(), setTechnicalError: vi.fn(), indexedDbOpenRecoveryState: input.indexedDbOpenRecoveryState,
      requireSyncCacheOwnerReload: vi.fn(),
    };
    let engine: ReturnType<typeof useSyncEngine>;
    let progress: ReturnType<typeof useProgressInvalidationState>;
    function Harness(): null {
      engine = useSyncEngine(params);
      useDeferredProgressRefreshWhileShown();
      progress = useProgressInvalidationState();
      return null;
    }

    vi.stubGlobal("BroadcastChannel", NodeBroadcastChannel);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(document.createElement("div"));
    const sibling = new NodeBroadcastChannel(`flashcards-workspace-local-data:${JSON.stringify([input.userId, workspaceId])}`);
    async function sendChanges(changes: ReadonlyArray<WorkspaceLocalDataChange>) {
      const delivered = Promise.withResolvers<void>();
      let count = 0;
      const unsubscribe = subscribeToWorkspaceLocalDataChanges(input.userId, workspaceId, (_change, fromThisTab) => {
        if (!fromThisTab && ++count === changes.length) delivered.resolve();
      });
      try {
        for (const progressRefresh of changes) sibling.postMessage({ senderTabId: "sibling", progressRefresh });
        await delivered.promise;
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
          await closeDatabaseAfterWrite((db) => runReadwrite(db, ["meta", "workspaceSettings"], () => null));
        });
      } finally {
        unsubscribe();
      }
    }
    try {
      act(() => root.render(createElement(Harness)));
      await act(async () => engine.runSyncForWorkspaceOnStartup(workspace));
      expect(engine!.reviewModeSyncIssues).toMatchObject([{ kind: "unsupported" }]);
      await act(async () => engine.runSync());
      expect(engine!.reviewModeSyncIssues).toMatchObject([{ kind: "unsupported" }]);
      supported = true;
      await act(async () => engine.runSync());
      expect(engine!.reviewModeSyncIssues).toEqual([]);
      expect(changed).toHaveBeenCalledExactlyOnceWith([hold.cardId]);
      const ordinary = { didChangeReviewSchedule: true, didChangeLocalProgress: false, didChangeServerProgress: false };
      settings.mockClear();
      await sendChanges([
        { ...ordinary, reviewDeferralCardIds: ["a", "b"] }, { ...ordinary, reviewDeferralCardIds: ["b", "c"] },
      ]);
      expect(changed).toHaveBeenLastCalledWith(["a", "b", "c"]);
      expect(settings).not.toHaveBeenCalled();
      expect(globalRead).not.toHaveBeenCalled();
      const history = { didChangeReviewSchedule: false, didChangeLocalProgress: true, didChangeServerProgress: true, progressOnly: true };
      for (const changes of [
        [history, { ...ordinary, reviewDeferralCardIds: ["history-card"] }],
        [{ ...history, reviewDeferralCardIds: ["history-card"] }],
      ]) {
        const before = progress!;
        changed.mockClear();
        await sendChanges(changes);
        expect(progress!).toEqual({
          progressLocalVersion: before.progressLocalVersion + 1,
          progressServerInvalidationVersion: before.progressServerInvalidationVersion + 1,
          progressScheduleLocalVersion: before.progressScheduleLocalVersion,
        });
        expect(changed).toHaveBeenCalledExactlyOnceWith(["history-card"]);
        expect(settings).not.toHaveBeenCalled();
        expect(globalRead).not.toHaveBeenCalled();
      }
      await sendChanges([ordinary, history, { ...ordinary, reviewDeferralCardIds: ["d"] }]);
      await vi.waitFor(() => expect(globalRead).toHaveBeenCalledOnce());
      expect(changed).toHaveBeenLastCalledWith(["d"]);

      await queueHold(localHold);
      const pulling = Promise.withResolvers<void>();
      const pull = Promise.withResolvers<Response>();
      fetch.mockImplementationOnce(async (url, init) => {
        expect(String(url)).toMatch(/\/sync\/push$/);
        const [operation] = JSON.parse(String(init?.body)).operations;
        return createJsonResponse({ operations: [{
          ...cardPushReceipt(operation, "ignored", null), status: "rejected",
          error: "Stale scheduling basis. Authorization: Bearer private-token-value",
        }] });
      }).mockImplementationOnce(async (url) => {
        expect(String(url)).toMatch(/\/sync\/pull$/);
        pulling.resolve();
        return pull.promise;
      });
      let sync: Promise<void>;
      await act(async () => {
        sync = engine.runSync();
        await pulling.promise;
      });
      const issues = engine!.reviewModeSyncIssues;
      expect(issues).toMatchObject([{ kind: "review_deferral", message: expect.stringContaining("Stale scheduling basis") }]);
      expect(issues[0].message).not.toContain("private-token-value");
      expect(await readHold(hold.cardId)).toBeUndefined();
      await act(async () => {
        pull.resolve(Response.json({ error: "Pull failed" }, { status: 400 }));
        await expect(sync!).rejects.toMatchObject({ statusCode: 400 });
      });
      expect(engine!.reviewModeSyncIssues).toEqual(issues);
      await act(async () => engine.runSync());
      expect(engine!.reviewModeSyncIssues).toEqual(issues);
      engine!.markReviewModeSyncIssuesDisplayed();
      await act(async () => engine.runSync());
      expect(engine!.reviewModeSyncIssues).toEqual([]);
    } finally {
      act(() => root.unmount());
      stop();
      sibling.close();
      vi.unstubAllGlobals();
    }
  });

  it("keeps guest writes pending and continues ordinary sync when a host ignores the opt-in", async () => {
    const settings = await loadCloudSettings();
    if (settings === null) throw new Error("Missing guest settings");
    await putCloudSettings({ ...settings, cloudState: "guest" });
    writeBrowserGuestState({ status: "owned", owner: {
      userId: input.userId, workspaceId, initialSeedAllowed: false, pending: null,
    } });
    resumeVerifiedBrowserSession(parseSessionInfoResponse({
      ...await createSessionResponse({ userId: input.userId, selectedWorkspaceId: workspaceId, profile: { email: null }, csrfToken: "guest-csrf" }).json(),
      authTransport: "guest",
      browserGuestCapabilities: { isGuest: true, platformFundedAi: true, ownKeyAi: true, requiresAccountLinking: true },
    }, "GET /me"));
    expect(isBrowserGuestSessionVerified(input.userId, workspaceId)).toBe(true);
    const card = makeCard({ cardId: hold.cardId, createdAt, frontText: "Question", backText: "Answer", dueAt: null, tags: [] });
    await putHotCard(card, 42);
    await queueHold(localHold);
    await queueAnswer(answer.attemptId);
    const edited = await updateCardLocally({
      workspaceId, cardId: card.cardId, input: { frontText: "Edited" }, clientUpdatedAt: "2026-03-10T10:03:00.000Z",
    }, input.indexedDbOpenRecoveryState);
    const unavailable = vi.fn();
    const pushed: Array<SyncPushOperation> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(new Headers(init?.headers).get("X-CSRF-Token")).toBe("guest-csrf");
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith("/bootstrap")) {
        expect(body).toMatchObject({ includeReviewDeferrals: true, reviewDeferralsOnly: true });
        return createJsonResponse({
          mode: "pull", entries: [cardEntry(card)], bootstrapHotChangeId: 500, remoteIsEmpty: false, nextCursor: "legacy", hasMore: true,
        });
      }
      if (String(url).endsWith("/sync/push")) {
        pushed.push(...body.operations);
        return createJsonResponse({ operations: pushed.map((op) => cardPushReceipt(op, "applied", 43)) });
      }
      if (String(url).endsWith("/sync/pull")) {
        expect(body.afterHotChangeId).toBe(42);
        return createJsonResponse({ changes: [{ ...cardEntry(edited.card), changeId: 43 }], nextHotChangeId: 43, hasMore: false });
      }
      expect(String(url)).toMatch(/\/review-history\/pull$/);
      return createJsonResponse({ reviewEvents: [], nextReviewSequenceId: 12, hasMore: false });
    });
    await runWorkspaceRemoteSync({ ...input, onReviewModeSyncUnavailable: unavailable });
    expect(unavailable).toHaveBeenCalledWith({
      kind: "unsupported", reason: "unsupported", message: expect.stringContaining("does not support"),
    });
    expect(pushed).toMatchObject([{ entityType: "card", operationId: edited.card.lastOperationId }]);
    expect(await listOutboxRecords(workspaceId)).toMatchObject([
      { operationId: localHold.lastOperationId, lastError: expect.stringContaining("does not support") },
      { operationId: answer.attemptId, lastError: expect.stringContaining("does not support") },
    ]);
    expect(await hasReviewDeferralSnapshot(workspaceId, input)).toBe(false);
    expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({ lastAppliedHotChangeId: 43, lastAppliedReviewSequenceId: 12 });
    expect(await readHold(hold.cardId)).toMatchObject(localHold);
    await putCloudSettings({ ...settings, linkedUserId: "different-owner" });
    await pushOutbox({ ...input, userId: "different-owner" });
    expect(pushed).toHaveLength(1);
    expect(await listOutboxRecords(workspaceId)).toHaveLength(2);
    await clearWebSyncCache();
    expect(await listOutboxRecords(workspaceId)).toEqual([]);
    expect(await readHold(hold.cardId)).toBeUndefined();
  });

  it("retires only the rejected hold, preserving a newer tap during push and the other acknowledgements", async () => {
    await markDeferralsHydrated();
    const second = { ...localHold, cardId: "second", lastOperationId: "4e89dc70-2ab4-45fa-b288-cc459befe7a4" };
    const newer = { ...second, clientUpdatedAt: "2026-03-10T10:10:00.000Z", lastOperationId: "03c3cf8f-9f4f-4efb-9ba9-7674e2ae58ac" };
    await queueHold(localHold);
    await queueHold(second);
    await queueAnswer(answer.attemptId);
    const refresh = vi.fn(async () => {});
    const issue = vi.fn();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (_url, init) => {
      const { operations } = JSON.parse(String(init?.body)) as { operations: Array<SyncPushOperation> };
      await queueHold(newer);
      return createJsonResponse({ operations: operations.map((operation) => operation.entityType === "practice_answer"
        ? cardPushReceipt(operation, "applied", null)
        : operation.entityId === second.cardId ? cardPushReceipt(operation, "duplicate", null)
        : { ...cardPushReceipt(operation, "ignored", null), status: "rejected", error: "Stale scheduling basis" }) });
    }).mockImplementationOnce(async (_url, init) => {
      const { operations } = JSON.parse(String(init?.body)) as { operations: Array<SyncPushOperation> };
      expect(await readHold(hold.cardId)).toBeUndefined();
      expect(await readHold(second.cardId)).toMatchObject(newer);
      expect(operations).toMatchObject([{ operationId: newer.lastOperationId }]);
      return createJsonResponse({ operations: [cardPushReceipt(operations[0], "applied", 43)] });
    }).mockImplementation(async (url, init) => {
      expect(issue).toHaveBeenCalledOnce();
      if (String(url).endsWith("/sync/bootstrap")) {
        expect(JSON.parse(String(init?.body)).reviewDeferralsOnly).toBe(true);
        return createJsonResponse({
          mode: "pull", entries: [deferralEntry(hold)], bootstrapHotChangeId: 42, reviewDeferralsIncluded: true,
          remoteIsEmpty: false, nextCursor: null, hasMore: false,
        });
      }
      if (String(url).endsWith("/sync/pull")) {
        return createJsonResponse({ changes: [], nextHotChangeId: 42, hasMore: false, reviewDeferralsIncluded: true });
      }
      expect(String(url)).toMatch(/\/review-history\/pull$/);
      return createJsonResponse({ reviewEvents: [], nextReviewSequenceId: 12, hasMore: false });
    });
    await runWorkspaceRemoteSync({ ...input, refreshWorkspaceView: refresh, onReviewModeSyncUnavailable: issue });
    expect(issue).toHaveBeenCalledExactlyOnceWith({
      kind: "review_deferral", reason: "rejected", message: expect.stringContaining("Stale scheduling basis"),
    });
    expect(refresh).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(await listOutboxRecords(workspaceId)).toEqual([]);
    expect(await hasReviewDeferralSnapshot(workspaceId, input)).toBe(true);
    expect(await readHold(hold.cardId)).toMatchObject(hold);
    expect(await readHold(second.cardId)).toMatchObject(newer);
  });

  it("keeps an applied duplicate hold visible across an interrupted canonical scan without false invalidations", async () => {
    await markDeferralsHydrated();
    await queueHold(localHold);
    const canonical = { ...hold, ...localHold, updatedAt: localHold.clientUpdatedAt };
    let interrupted = true;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith("/sync/push")) {
        expect(body.operations).toMatchObject([{ operationId: localHold.lastOperationId }]);
        return createJsonResponse({ operations: [cardPushReceipt(body.operations[0], "duplicate", 40)] });
      }
      expect(body.reviewDeferralsOnly).toBe(true);
      if (interrupted) return new Response(null, { status: 503 });
      return createJsonResponse({
        mode: "pull", entries: [deferralEntry(canonical)], bootstrapHotChangeId: 42, reviewDeferralsIncluded: true,
        remoteIsEmpty: false, nextCursor: null, hasMore: false,
      });
    });
    const changed = vi.fn();
    const stop = subscribeToReviewDeferralChanges(input.userId, workspaceId, changed);
    try {
      await expect(pushOutbox(input)).rejects.toMatchObject({ statusCode: 503 });
      expect(await readHold(hold.cardId)).toMatchObject(localHold);
      interrupted = false;
      await pushOutbox(input);
      expect(await readHold(hold.cardId)).toMatchObject({ ...canonical, lastSyncHotChangeId: 42 });
      expect(await listOutboxRecords(workspaceId)).toEqual([]);
      expect(changed).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it.each(["ignored", "duplicate"] as const)("restores a winner behind the cursor after a %s hold receipt", async (status) => {
    await markDeferralsHydrated();
    await queueHold(localHold);
    const winner = { ...hold, lastOperationId: "peer", clientUpdatedAt: "2026-03-10T10:01:00.000Z" };
    const snapshotCursors: Array<string | null> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith("/sync/push")) {
        return createJsonResponse({ operations: [cardPushReceipt(body.operations[0], status, 40)] });
      }
      if (String(url).endsWith("/sync/bootstrap")) {
        expect(body.reviewDeferralsOnly).toBe(true);
        snapshotCursors.push(body.cursor);
        return createJsonResponse({
          mode: "pull", entries: [deferralEntry(winner)], bootstrapHotChangeId: 42, reviewDeferralsIncluded: true,
          remoteIsEmpty: false, nextCursor: null, hasMore: false,
        });
      }
      expect(String(url)).toMatch(/\/sync\/pull$/);
      expect(body.afterHotChangeId).toBe(42);
      return createJsonResponse({ changes: [], nextHotChangeId: 42, hasMore: false, reviewDeferralsIncluded: true });
    });
    await pushOutbox(input);
    expect(await listOutboxRecords(workspaceId)).toEqual([]);
    await pullHotChanges(input);
    expect(snapshotCursors).toEqual([null]);
    expect(await readHold(hold.cardId)).toMatchObject(winner);
    expect(await hasReviewDeferralSnapshot(workspaceId, input)).toBe(true);
  });

  it("persists only the owner's manual addition until its exact push receipt and respects a later reset", async () => {
    const cardInput = { frontText: "Question", backText: "Answer", tags: [] };
    const createInput = { workspaceId, userId: input.userId, clientUpdatedAt: createdAt, input: cardInput };
    await createOnboardingDemoCardLocally(createInput, input.indexedDbOpenRecoveryState);
    expect((await loadPendingCardAddition(input, undefined)).exists).toBe(false);
    const { card: first } = await createCardLocally(createInput, input.indexedDbOpenRecoveryState);
    await updateCardLocally({
      workspaceId, cardId: first.cardId, input: { frontText: "Edited question" }, clientUpdatedAt: "2026-03-10T09:02:00.000Z",
    }, input.indexedDbOpenRecoveryState);

    expect((await loadPendingCardAddition(input, undefined)).exists).toBe(true);
    expect((await loadPendingCardAddition({ ...input, userId: "another-user" }, undefined)).exists).toBe(false);
    await rememberCardAdditionReset(input, "2026-03-10T09:01:00.000Z");
    expect((await loadPendingCardAddition(input, undefined)).exists).toBe(false);
    expect((await loadPendingCardAddition(input, null)).exists).toBe(true);
    expect((await loadPendingCardAddition(input, "2026-03-10T08:59:59.999999Z")).exists).toBe(true);
    expect((await loadPendingCardAddition(input, "2026-03-10T09:00:00.000001Z")).exists).toBe(false);
    const { card: second } = await createCardLocally({ ...createInput, clientUpdatedAt: "2026-03-10T09:03:00.000Z" },
      input.indexedDbOpenRecoveryState);
    expect((await loadPendingCardAddition(input, undefined)).exists).toBe(true);

    const acknowledged = vi.fn();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (url, request) => {
      expect(String(url)).toMatch(/\/sync\/push$/);
      const { operations } = JSON.parse(String(request?.body)) as { operations: Array<SyncPushOperation> };
      const firstWrites = operations.filter((operation) => operation.entityId === first.cardId);
      expect(firstWrites).toHaveLength(2);
      expect(firstWrites.map((operation) => operation.payload)).toEqual([
        expect.objectContaining({ createdAt, metadata: expect.objectContaining({ creationKind: "user_added" }) }),
        expect.objectContaining({ createdAt, metadata: expect.objectContaining({ creationKind: "user_added" }) }),
      ]);
      expect(operations.some((operation) => operation.operationId === second.lastOperationId)).toBe(true);
      return createJsonResponse({ operations: operations.map((operation) => operation.operationId === second.lastOperationId
        ? { ...cardPushReceipt(operation, "applied", null), status: "rejected", error: "Cannot apply this creation yet" }
        : cardPushReceipt(operation, "applied", 10)) });
    });
    await expect(pushOutbox({ ...input, onCardAdditionAcknowledged: acknowledged })).rejects.toThrow("Cannot apply this creation yet");
    expect((await loadPendingCardAddition(input, undefined)).exists).toBe(true);

    fetch.mockImplementationOnce(async (_url, request) => {
      const { operations } = JSON.parse(String(request?.body)) as { operations: Array<SyncPushOperation> };
      expect(operations.map((operation) => operation.operationId)).toEqual([second.lastOperationId]);
      return createJsonResponse({ operations: [cardPushReceipt(operations[0], "applied", 11)] });
    });
    await pushOutbox({ ...input, onCardAdditionAcknowledged: acknowledged });
    expect(acknowledged.mock.calls).toEqual([[createdAt], ["2026-03-10T09:03:00.000Z"]]);
    expect((await loadPendingCardAddition(input, undefined)).exists).toBe(false);
  });

  it("hydrates a suspension behind the saved cursor and preserves a queued legacy edit through its sync echo", async () => {
    const suspended: Card = {
      ...makeCard({
        cardId: "card-1",
        frontText: "Question",
        backText: "Answer",
        tags: ["grammar"],
        dueAt: null,
        createdAt,
        updatedAt: "2026-03-10T10:00:00.000Z",
      }),
      status: "suspended",
    };
    const localEdit: Card = {
      ...suspended,
      status: "active",
      frontText: "Edited offline",
      clientUpdatedAt: "2026-03-10T11:00:00.000Z",
      lastModifiedByReplicaId: installationId,
      lastOperationId: "offline-edit",
    };
    const legacyOperation = buildCardUpsertOperation(localEdit, undefined);
    await putCard(workspaceId, localEdit);
    await putOutboxRecord({
      workspaceId,
      operationId: legacyOperation.operationId,
      operation: legacyOperation,
      createdAt: localEdit.clientUpdatedAt,
      attemptCount: 0,
      lastError: "",
    });
    await closeDatabaseAfterWrite((database) => runReadwrite(
      database,
      ["cards", "workspaceSyncState"],
      (transaction, continueRequest) => {
        const cards = transaction.objectStore("cards");
        continueRequest(cards.get([workspaceId, localEdit.cardId]) as IDBRequest<StoredCard>, ({ status: _status, ...legacy }) => {
          cards.put(legacy);
        });
        return transaction.objectStore("workspaceSyncState").put({
          workspaceId,
          hasHydratedHotState: true,
          hasHydratedReviewHistory: true,
          lastAppliedHotChangeId: 42,
          lastAppliedReviewSequenceId: 12,
          hotStateHydratedAt: createdAt,
          reviewHistoryHydratedAt: createdAt,
          updatedAt: localEdit.clientUpdatedAt,
        });
      },
    ));

    expect((await loadCardById(workspaceId, localEdit.cardId))?.status).toBe("active");
    expect((await loadReviewQueueSnapshot(workspaceId, ALL_CARDS_REVIEW_FILTER, 8)).reviewCounts.dueCount).toBe(1);

    const syncedCard: Card = { ...localEdit, status: "suspended", lastModifiedByReplicaId: "server-replica" };
    const bootstrapRequests: Array<string | null> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/me")) return createSessionResponse({ userId: input.userId });
      const body = JSON.parse(String(init?.body));
      if (path.endsWith("/sync/bootstrap")) {
        bootstrapRequests.push(body.cursor);
        expect(body.includeMediaAssets).toBe(false);
        return createJsonResponse({
          mode: "pull",
          entries: body.cursor === null ? [cardEntry(suspended)] : [],
          bootstrapHotChangeId: 42,
          remoteIsEmpty: false,
          nextCursor: body.cursor === null ? "next-page" : null,
          hasMore: body.cursor === null,
        });
      }
      if (path.endsWith("/sync/push")) {
        expect(body.operations).toEqual([legacyOperation]);
        expect(body.operations[0]).not.toHaveProperty("statusOnly");
        expect(body.operations[0].payload).not.toHaveProperty("status");
        expect((await listOutboxRecords(workspaceId)).map((record) => record.operation)).toEqual([legacyOperation]);
        expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({
          lastAppliedHotChangeId: 42,
          lastAppliedReviewSequenceId: 12,
          hasHydratedCardStatuses: true,
        });
        expect(await loadCardById(workspaceId, localEdit.cardId)).toMatchObject({
          frontText: localEdit.frontText,
          status: "suspended",
          lastOperationId: localEdit.lastOperationId,
        });
        return createJsonResponse({
          operations: [{
            operationId: localEdit.lastOperationId,
            entityId: localEdit.cardId,
            entityType: "card",
            status: "applied",
            resultingHotChangeId: 43,
            error: null,
          }],
        });
      }
      if (path.endsWith("/sync/pull")) {
        expect([42, 43]).toContain(body.afterHotChangeId);
        return createJsonResponse({
          changes: body.afterHotChangeId === 42 ? [{ ...cardEntry(syncedCard), changeId: 43 }] : [],
          nextHotChangeId: 43,
          hasMore: false,
        });
      }
      if (path.endsWith("/sync/review-history/pull")) {
        expect(body.afterReviewSequenceId).toBe(12);
        return createJsonResponse({ reviewEvents: [], nextReviewSequenceId: 12, hasMore: false });
      }
      throw new Error(`Unexpected sync request: ${path}`);
    });

    expect(await runWorkspaceRemoteSync(input)).toMatchObject({ didApplyRemoteChanges: true, didChangeReviewSchedule: true });
    expect(await listOutboxRecords(workspaceId)).toEqual([]);
    expect(await loadCardById(workspaceId, localEdit.cardId)).toEqual(syncedCard);
    expect(await loadReviewQueueSnapshot(workspaceId, ALL_CARDS_REVIEW_FILTER, 8)).toMatchObject({
      cards: [],
      reviewCounts: { dueCount: 0, totalCount: 0 },
    });
    expect(await queryLocalCardsPage(workspaceId, {
      searchText: null, filter: null, cursor: null, limit: 8, sorts: [{ key: "updatedAt", direction: "desc" }],
    })).toMatchObject({ cards: [syncedCard], totalCount: 1 });

    fetchSpy.mockClear();
    await runWorkspaceRemoteSync(input);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(bootstrapRequests).toEqual([null, "next-page"]);
  });

  it("updates review eligibility and pending schedule totals while preserving the card schedule", async () => {
    const active = makeCard({
      cardId: "due-card", frontText: "Question", backText: "Answer", tags: [],
      dueAt: "2026-03-10T09:00:00.000Z", createdAt,
    });
    await putCard(workspaceId, active);
    const update = (fields: Parameters<typeof updateCardLocally>[0]["input"], minute: string) => updateCardLocally({
      workspaceId, cardId: active.cardId, input: fields, clientUpdatedAt: `2026-03-10T10:${minute}:00.000Z`,
    }, input.indexedDbOpenRecoveryState);

    const suspended = await update({ status: "suspended" }, "00");
    expect(suspended).toMatchObject({
      card: { status: "suspended", dueAt: active.dueAt, fsrsCardState: active.fsrsCardState },
      didChangeReviewSchedule: true,
    });
    expect(await calculatePendingProgressReviewScheduleCardTotalDelta([workspaceId])).toBe(-1);
    expect((await loadLocalProgressReviewSchedule([workspaceId], { today: "2026-03-10", timeZone: "UTC" })).totalCards).toBe(0);
    const saveReview = vi.fn(() => { throw new Error("The scheduler should not see a suspended card"); });
    await expect(putLocalReview(workspaceId, active.cardId, saveReview)).rejects.toThrow(CardSuspendedError);
    expect(saveReview).not.toHaveBeenCalled();

    const edited = await update({ backText: "Partial edit" }, "01");
    expect(edited.card.status).toBe("suspended");

    const resumed = await update({ status: "active" }, "02");
    expect(resumed.card).toMatchObject({ status: "active", dueAt: active.dueAt, backText: "Partial edit" });
    expect(await calculatePendingProgressReviewScheduleCardTotalDelta([workspaceId])).toBe(0);
    expect((await loadReviewQueueSnapshot(workspaceId, ALL_CARDS_REVIEW_FILTER, 8)).cards).toEqual([resumed.card]);

    await putWorkspaceSettings(workspaceId, {
      ...defaultWorkspaceSchedulerConfig,
      updatedAt: createdAt,
      clientUpdatedAt: createdAt,
      lastModifiedByReplicaId: installationId,
      lastOperationId: "scheduler-settings",
    });
    const reviewed = await submitReviewLocally({
      workspaceId, cardId: active.cardId, rating: 2, reviewedAtClient: "2026-03-10T10:03:00.000Z", reviewedTimeZone: "UTC",
    }, input.indexedDbOpenRecoveryState);
    const mixed = await update({ status: "suspended", tagEdit: { baseline: [], draft: ["grammar"] } }, "04");
    const deleted = await deleteCardLocally({
      workspaceId, cardId: active.cardId, clientUpdatedAt: "2026-03-10T10:05:00.000Z",
    }, input.indexedDbOpenRecoveryState);

    const operations = new Map((await listOutboxRecords(workspaceId)).map(({ operation }) => [operation.operationId, operation]));
    expect(operations.get(suspended.card.lastOperationId)).toMatchObject({ statusOnly: true, payload: { status: "suspended" } });
    expect(operations.get(resumed.card.lastOperationId)).toMatchObject({ statusOnly: true, payload: { status: "active" } });
    expect(operations.get(mixed.card.lastOperationId)).toMatchObject({ payload: { status: "suspended", tags: ["grammar"] } });
    expect(operations.get(mixed.card.lastOperationId)).not.toHaveProperty("statusOnly");
    for (const { card } of [edited, reviewed, deleted]) {
      const operation = operations.get(card.lastOperationId);
      expect(operation).toMatchObject({ action: "upsert", payload: { cardId: card.cardId, deletedAt: card.deletedAt } });
      expect(operation).not.toHaveProperty("statusOnly");
      expect(operation).not.toHaveProperty("payload.status");
    }
  });

  it("serializes the saved status-only operation and restores a pulled status on an ignored push", async () => {
    const stale = makeCard({ cardId: "card-1", frontText: "Old question", backText: "Old answer", tags: [], dueAt: null, createdAt });
    const canonical = makeCard({
      cardId: stale.cardId, frontText: "Updated question", backText: "Updated answer", tags: ["grammar"],
      dueAt: "2026-03-11T09:00:00.000Z", reps: 1, createdAt, updatedAt: "2026-03-10T11:00:00.000Z",
    });
    await applyHotSyncPage(workspaceId, [cardEntry(stale)], { lastAppliedHotChangeId: 42, markHotStateHydrated: true });
    const { card } = await updateCardLocally({
      workspaceId, cardId: stale.cardId, input: { status: "suspended" }, clientUpdatedAt: "2026-03-10T10:00:00.000Z",
    }, input.indexedDbOpenRecoveryState);
    const [pending] = await listOutboxRecords(workspaceId);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(new URL(String(url)).pathname).toMatch(/\/sync\/push$/);
      const body = JSON.parse(String(init?.body));
      expect(body.operations).toEqual([pending.operation]);
      expect(body.operations[0]).toMatchObject({
        operationId: card.lastOperationId,
        clientUpdatedAt: card.clientUpdatedAt,
        entityType: "card",
        entityId: stale.cardId,
        action: "upsert",
        statusOnly: true,
        payload: { cardId: stale.cardId, status: "suspended", frontText: stale.frontText, dueAt: null },
      });

      await applyHotSyncPage(workspaceId, [{ ...cardEntry(canonical), changeId: 43 }], {
        lastAppliedHotChangeId: 43, markHotStateHydrated: true,
      });
      expect(await loadCardById(workspaceId, card.cardId)).toEqual({ ...canonical, status: "suspended" });
      expect(await listOutboxRecords(workspaceId)).toMatchObject([{ operation: pending.operation }]);
      return createJsonResponse({
        operations: [{
          operationId: card.lastOperationId, entityId: card.cardId, entityType: "card",
          status: "ignored", resultingHotChangeId: 43, error: null,
        }],
      });
    });

    expect(await pushOutbox(input)).toMatchObject({ didApplyRemoteChanges: true, didChangeReviewSchedule: true });
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(await listOutboxRecords(workspaceId)).toEqual([]);
    expect(await loadCardById(workspaceId, card.cardId)).toEqual(canonical);
  });

  it("reconciles an ignored reactivation against the canonical suspension observed before the local edit", async () => {
    const canonical = { ...makeCard({
      cardId: "prior-winner", frontText: "Question", backText: "Answer", tags: [], dueAt: null, createdAt,
    }), status: "suspended" } as const;
    await putHotCard(canonical, 42);
    await editStatus(canonical.cardId, "active", "00");
    const [record] = await listOutboxRecords(workspaceId);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(createJsonResponse({
      operations: [cardPushReceipt(record.operation, "ignored", 42)],
    }));

    expect(await pushOutbox(input)).toMatchObject({ didApplyRemoteChanges: true, didChangeReviewSchedule: true });
    expect(await loadCardById(workspaceId, canonical.cardId)).toMatchObject({ status: "suspended" });
    expect(await listStatusReceipts(workspaceId)).toEqual([]);
    expect(await listOutboxRecords(workspaceId)).toEqual([]);
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it.each([42, null])("recovers a missing canonical baseline for receipt %s without resetting the cursor", async (winningChangeId) => {
    const cached = makeCard({
      cardId: "no-known-canonical", frontText: "Existing text", backText: "Answer", tags: [], dueAt: null, createdAt,
    });
    await putCard(workspaceId, cached);
    await applyHotSyncPage(workspaceId, [], { lastAppliedHotChangeId: 42, markHotStateHydrated: true });
    await editStatus(cached.cardId, "suspended", "00");
    const [record] = await listOutboxRecords(workspaceId);
    const canonical = {
      ...cached, frontText: "Remote text", tags: ["peer"], dueAt: "2026-03-12T09:00:00.000Z",
      clientUpdatedAt: "2026-03-10T11:00:00.000Z", lastOperationId: "peer-write",
    };
    const paths: Array<string> = [];
    const publishCommittedHotChanges = vi.fn(async () => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname.split("/").pop()!;
      paths.push(path);
      if (path === "push") return createJsonResponse({ operations: [cardPushReceipt(record.operation, "ignored", winningChangeId)] });
      expect(path).toBe("bootstrap");
      expect(JSON.parse(String(init?.body))).toMatchObject({ cursor: null, includeMediaAssets: false });
      expect(await listOutboxRecords(workspaceId)).toEqual([]);
      expect(await loadCardById(workspaceId, cached.cardId)).toMatchObject({ status: "suspended" });
      return createJsonResponse({
        mode: "pull", entries: [cardEntry(canonical)], bootstrapHotChangeId: 43, observedHotChangeId: 44,
        remoteIsEmpty: false, nextCursor: null, hasMore: false,
      });
    });

    const remoteInput = { ...input, publishCommittedHotChanges };
    await pushOutbox(remoteInput);
    await pushOutbox(remoteInput);
    expect(paths).toEqual(["push", "bootstrap"]);
    expect(await loadCardById(workspaceId, cached.cardId)).toEqual(canonical);
    expect(publishCommittedHotChanges).toHaveBeenCalledWith(workspaceId, {
      didApplyRemoteChanges: true, didChangeReviewSchedule: true,
    });
    expect(await listStatusReceipts(workspaceId)).toEqual([]);
    expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({ lastAppliedHotChangeId: 42 });
    await putHotCard(cached, 43);
    expect(await loadCardById(workspaceId, cached.cardId)).toEqual(canonical);
  });

  it.each(["applied", "duplicate"] as const)("keeps a %s suspension across an older pull and a failed follow-up", async (receiptStatus) => {
    const active = makeCard({ cardId: "race-card", frontText: "Question", backText: "Answer", tags: [], dueAt: null, createdAt });
    await putHotCard(active, 42);
    await editStatus(active.cardId, "suspended", "00");
    const [record] = await listOutboxRecords(workspaceId);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(createJsonResponse({
      operations: [cardPushReceipt(record.operation, receiptStatus, 44)],
    })).mockResolvedValueOnce(new Response(null, { status: 400 }));

    await pushOutbox(input);
    await pushOutbox(input);
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(await listOutboxRecords(workspaceId)).toEqual([]);
    expect(await listStatusReceipts(workspaceId)).toMatchObject([{ statusReceipt: { hotChangeId: 44 } }]);

    await putHotCard({ ...active, frontText: "Older peer text" }, 43);
    await expect(pullHotChanges(input)).rejects.toThrow();
    expect(await loadCardById(workspaceId, active.cardId)).toMatchObject({ status: "suspended", frontText: "Older peer text" });
    await expect(putLocalReview(workspaceId, active.cardId, () => { throw new Error("Reviewed suspended card"); }))
      .rejects.toThrow(CardSuspendedError);

    const canonical = { ...active, status: "suspended", frontText: "Winning peer text", tags: ["new"] } as const;
    await putHotCard(canonical, 46);
    expect(await listStatusReceipts(workspaceId)).toEqual([]);
    expect(await loadCardById(workspaceId, active.cardId)).toEqual(canonical);
  });

  it("rebases pending Progress eligibility when the first of three status writes is ignored and the retry fails", async () => {
    const active = makeCard({ cardId: "pending-chain", frontText: "Question", backText: "Answer", tags: [], dueAt: null, createdAt });
    await putHotCard(active, 42);
    const first = await editStatus(active.cardId, "suspended", "00");
    const second = await editStatus(active.cardId, "active", "01");
    const third = await editStatus(active.cardId, "suspended", "02");
    const operations = (await listOutboxRecords(workspaceId)).map((record) => record.operation);
    const dispatches: Array<ReadonlyArray<string>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const { operations: pushed } = JSON.parse(String(init?.body)) as { operations: Array<SyncPushOperation> };
      dispatches.push(pushed.map((operation) => operation.operationId));
      if (dispatches.length === 1) return createJsonResponse({ operations: [cardPushReceipt(operations[0], "ignored", 42)] });
      return new Response(null, { status: 400 });
    });

    await expect(pushOutbox(input)).rejects.toThrow(`Sync push did not acknowledge operation ${second.card.lastOperationId}.`);
    expect(dispatches).toHaveLength(1);
    await expect(pushOutbox(input)).rejects.toThrow();
    expect(dispatches).toEqual([
      [first.card.lastOperationId, second.card.lastOperationId, third.card.lastOperationId],
      [second.card.lastOperationId, third.card.lastOperationId],
    ]);
    expect(await listOutboxRecords(workspaceId)).toMatchObject([
      { operationId: second.card.lastOperationId, attemptCount: 2, wasReviewEligible: true },
      { operationId: third.card.lastOperationId, attemptCount: 2 },
    ]);
    expect(await loadCardById(workspaceId, active.cardId)).toMatchObject({ status: "suspended" });
    expect(await calculatePendingProgressReviewScheduleCardTotalDelta([workspaceId])).toBe(-1);
  });

  it("counts a pending delete against canonical eligibility after an ignored suspension", async () => {
    const active = makeCard({ cardId: "pending-delete", frontText: "Question", backText: "Answer", tags: [], dueAt: null, createdAt });
    await putHotCard(active, 42);
    const suspended = await editStatus(active.cardId, "suspended", "00");
    const deleted = await deleteCardLocally({
      workspaceId, cardId: active.cardId, clientUpdatedAt: "2026-03-10T10:01:00.000Z",
    }, input.indexedDbOpenRecoveryState);
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (_url, init) => {
      const { operations } = JSON.parse(String(init?.body)) as { operations: Array<SyncPushOperation> };
      expect(operations[0]?.operationId).toBe(suspended.card.lastOperationId);
      return createJsonResponse({ operations: [cardPushReceipt(operations[0], "ignored", 42)] });
    }).mockResolvedValueOnce(new Response(null, { status: 400 }));

    await expect(pushOutbox(input)).rejects.toThrow();
    expect(await listOutboxRecords(workspaceId)).toMatchObject([
      { operationId: deleted.card.lastOperationId, wasReviewEligible: true },
    ]);
    expect(await calculatePendingProgressReviewScheduleCardTotalDelta([workspaceId])).toBe(-1);
  });

  it("publishes an active card's canonical tombstone without waiting for later sync phases", async () => {
    const active = makeCard({ cardId: "deleted-demo", frontText: "Question", backText: "Answer", tags: [], dueAt: null, createdAt });
    await putHotCard(active, 42);

    const applied = await putHotCard({ ...active, deletedAt: "2026-03-10T10:00:00.000Z", lastOperationId: "cleanup" }, 43);
    expect(applied.cardStatusChanges).toEqual({ didApplyRemoteChanges: true, didChangeReviewSchedule: true });
    expect((await loadReviewQueueSnapshot(workspaceId, ALL_CARDS_REVIEW_FILTER, 8)).cards).toEqual([]);
  });

  it.each(["bootstrap", "push", "review-history"] as const)("publishes committed upgrade status before %s fails", async (failedPhase) => {
    const legacy = makeCard({ cardId: "shown-card", frontText: "Review prompt", backText: "Answer", tags: [], dueAt: null, createdAt });
    await putCard(workspaceId, legacy);
    await closeDatabaseAfterWrite((database) => runReadwrite(database, ["workspaceSyncState"], (transaction) => (
      transaction.objectStore("workspaceSyncState").put({
        workspaceId, hasHydratedHotState: true, hasHydratedReviewHistory: true,
        lastAppliedHotChangeId: 42, lastAppliedReviewSequenceId: 12,
        hotStateHydratedAt: createdAt, reviewHistoryHydratedAt: createdAt, updatedAt: createdAt,
      })
    )));
    const publish = vi.fn(async () => {
      expect((await loadReviewQueueSnapshot(workspaceId, ALL_CARDS_REVIEW_FILTER, 8)).cards).toEqual([]);
      expect(await loadCardById(workspaceId, legacy.cardId)).toMatchObject({ status: "suspended" });
    });
    if (failedPhase === "push") {
      const operation = buildCardUpsertOperation(legacy, undefined);
      await putOutboxRecord({ operationId: operation.operationId, workspaceId, operation, createdAt, attemptCount: 0, lastError: "" });
    }
    let didFailExpectedPhase = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/me")) return createSessionResponse({ userId: input.userId });
      if (path.endsWith("/bootstrap") && JSON.parse(String(init?.body)).cursor === null) {
        const hasMore = failedPhase === "bootstrap";
        return createJsonResponse({
          mode: "pull", entries: [cardEntry({ ...legacy, status: "suspended" })], bootstrapHotChangeId: 42,
          remoteIsEmpty: false, nextCursor: hasMore ? "next" : null, hasMore,
        });
      }
      if (path.endsWith("/sync/pull")) return createJsonResponse({ changes: [], nextHotChangeId: 42, hasMore: false });
      expect(path).toMatch(new RegExp(failedPhase === "review-history" ? "/review-history/pull$" : `/${failedPhase}$`));
      expect(publish).toHaveBeenCalledOnce();
      didFailExpectedPhase = true;
      return new Response(null, { status: 400 });
    });

    await expect(runWorkspaceRemoteSync({ ...input, publishCommittedHotChanges: publish })).rejects.toThrow();
    expect(didFailExpectedPhase).toBe(true);
    expect(publish).toHaveBeenCalledExactlyOnceWith(workspaceId, { didApplyRemoteChanges: true, didChangeReviewSchedule: true });
  });

  it.each(["full", "upgrade", "receipt"] as const)("orders delayed hot changes behind %s bootstrap pages without advancing the cursor", async (mode) => {
    const card = makeCard({ cardId: "hydration-ahead", frontText: "Old text", backText: "Answer", tags: [], dueAt: null, createdAt });
    if (mode !== "full") {
      await putCard(workspaceId, card);
      await applyHotSyncPage(workspaceId, [], { lastAppliedHotChangeId: 50, markHotStateHydrated: true });
    }
    if (mode === "upgrade") {
      const state = await loadWorkspaceSyncState(workspaceId);
      await closeDatabaseAfterWrite((database) => runReadwrite(database, ["workspaceSyncState"], (transaction) =>
        transaction.objectStore("workspaceSyncState").put({ ...state, hasHydratedCardStatuses: false })));
    }
    if (mode === "receipt") {
      await editStatus(card.cardId, "suspended", "00");
      const [record] = await listOutboxRecords(workspaceId);
      await putOutboxRecord({ ...record, statusReceipt: { hotChangeId: 50 } });
    }
    const olderActive = { ...card, frontText: "Peer content", tags: ["peer"], lastOperationId: "older-edit" };
    const suspended = {
      ...(mode === "upgrade" ? card : olderActive),
      status: "suspended",
      lastOperationId: "suspension",
    } as const;
    const firstPage = {
      mode: "pull", entries: [], bootstrapHotChangeId: 50, observedHotChangeId: 50,
      remoteIsEmpty: false, nextCursor: "second-page", hasMore: true,
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/sync/bootstrap")) {
        return createJsonResponse(JSON.parse(String(init?.body)).cursor === null ? firstPage : {
          ...firstPage, entries: [cardEntry(suspended)], observedHotChangeId: 52, nextCursor: null, hasMore: false,
        });
      }
      expect(path).toMatch(/\/sync\/pull$/u);
      expect(JSON.parse(String(init?.body)).afterHotChangeId).toBe(50);
      return createJsonResponse({
        changes: [{ ...cardEntry(olderActive), changeId: 51 }], nextHotChangeId: 51, observedHotChangeId: 51, hasMore: false,
      });
    });

    if (mode === "receipt") {
      await recoverAcknowledgedHotWrites(input);
      expect(await listStatusReceipts(workspaceId)).toEqual([]);
    } else {
      await bootstrapHotState(input);
    }
    expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({ lastAppliedHotChangeId: 50 });
    expect(await loadCardById(workspaceId, card.cardId)).toMatchObject({ status: "suspended" });

    await pullHotChanges(input);
    expect(await loadCardById(workspaceId, card.cardId)).toEqual(mode !== "upgrade" ? suspended : {
      ...olderActive, status: "suspended",
    });
    expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({ lastAppliedHotChangeId: 51 });
    await expect(putLocalReview(workspaceId, card.cardId, () => { throw new Error("Reviewed suspended card"); }))
      .rejects.toThrow(CardSuspendedError);
  });

  it("orders a delayed bootstrap by the hot payload observation rather than the page cursor", async () => {
    const card = makeCard({ cardId: "observed-card", frontText: "Question", backText: "Answer", tags: [], dueAt: null, createdAt });
    await putHotCard(card, 49);
    const requestedBootstrap = Promise.withResolvers<void>();
    const delayedBootstrap = Promise.withResolvers<Response>();
    const suspended = { ...card, status: "suspended", lastOperationId: "suspend-at-51" } as const;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (new URL(String(url)).pathname.endsWith("/sync/bootstrap")) {
        requestedBootstrap.resolve();
        return delayedBootstrap.promise;
      }
      const { afterHotChangeId } = JSON.parse(String(init?.body));
      return afterHotChangeId === 49 ? createJsonResponse({
        changes: [{ ...cardEntry(suspended), changeId: 50 }], nextHotChangeId: 50,
        observedHotChangeId: 51, hasMore: true,
      }) : new Response(null, { status: 400 });
    });

    const recovery = rebootstrapHotState(input);
    await requestedBootstrap.promise;
    await expect(pullHotChanges(input)).rejects.toMatchObject({ statusCode: 400 });
    delayedBootstrap.resolve(createJsonResponse({
      mode: "pull", entries: [cardEntry(card)], bootstrapHotChangeId: 50, observedHotChangeId: 50,
      remoteIsEmpty: false, nextCursor: null, hasMore: false,
    }));
    await recovery;

    expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({ lastAppliedHotChangeId: 50 });
    expect(await loadCardById(workspaceId, card.cardId)).toEqual(suspended);
    await expect(putLocalReview(workspaceId, card.cardId, () => { throw new Error("Reviewed suspended card"); }))
      .rejects.toThrow(CardSuspendedError);
  });

  it.each([false, true])("restores deferred card and deck edits after ignored and replayed receipts (hot pull: %s)", async (pullCard) => {
    const card = makeCard({ cardId: "edited-card", frontText: "Question", backText: "Answer", tags: [], dueAt: null,
      createdAt, status: "suspended" });
    const deck = makeDeck({ deckId: "edited-deck", name: "Deck", tags: [], createdAt });
    await putHotCard(card, 42);
    await putDeck(deck);
    await updateCardLocally({
      workspaceId, cardId: card.cardId, input: { frontText: "Offline question", status: "active" }, clientUpdatedAt: "2026-03-10T10:00:00.000Z",
    }, input.indexedDbOpenRecoveryState);
    await updateDeckLocally({
      workspaceId, deckId: deck.deckId, input: { name: "Offline deck", filterDefinition: deck.filterDefinition },
      clientUpdatedAt: "2026-03-10T10:00:00.000Z",
    }, input.indexedDbOpenRecoveryState);
    const canonicalCard = { ...card, frontText: "Peer question", lastOperationId: "peer-card" };
    const canonicalDeck = { ...deck, name: "Peer deck", lastOperationId: "peer-deck" };
    let failReceiptScan = true;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      const body = JSON.parse(String(init?.body));
      if (path.endsWith("/sync/push")) {
        const operations: ReadonlyArray<SyncPushOperation> = body.operations;
        expect(operations.map((operation) => operation.entityType).sort()).toEqual(["card", "deck"]);
        return createJsonResponse({ operations: operations.map((operation) =>
          cardPushReceipt(operation, operation.entityType === "card" ? "ignored" : "duplicate", 49)) });
      }
      expect(path).toMatch(/\/sync\/bootstrap$/u);
      if (!body.includeMediaAssets && failReceiptScan) return new Response(null, { status: 400 });
      return createJsonResponse({
        mode: "pull", entries: [cardEntry(canonicalCard), {
          entityType: "deck", entityId: deck.deckId, action: "upsert", payload: canonicalDeck,
        }], bootstrapHotChangeId: 50, observedHotChangeId: 50, remoteIsEmpty: false, nextCursor: null, hasMore: false,
      });
    });

    await rebootstrapHotState(input);
    expect(await loadCardById(workspaceId, card.cardId)).toMatchObject({ frontText: "Offline question" });
    expect(await loadDeckById(workspaceId, deck.deckId)).toMatchObject({ name: "Offline deck" });
    await expect(pushOutbox(input)).rejects.toMatchObject({ statusCode: 400 });
    expect(await listOutboxRecords(workspaceId)).toHaveLength(0);
    expect(await listStatusReceipts(workspaceId)).toHaveLength(2);

    if (pullCard) {
      await putHotCard(canonicalCard, 51);
      expect(await loadCardById(workspaceId, card.cardId)).toEqual(canonicalCard);
      expect(await listStatusReceipts(workspaceId)).toMatchObject([{ operation: { entityType: "deck" } }]);
    }

    failReceiptScan = false;
    const publish = vi.fn(async () => {});
    await expect(recoverAcknowledgedHotWrites({ ...input, publishCommittedHotChanges: publish }))
      .resolves.toMatchObject({ didApplyRemoteChanges: true });
    expect(publish).toHaveBeenCalledOnce();
    expect(await loadCardById(workspaceId, card.cardId)).toEqual(canonicalCard);
    expect(await loadDeckById(workspaceId, deck.deckId)).toEqual(canonicalDeck);
    expect(await listStatusReceipts(workspaceId)).toHaveLength(0);
    expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({ lastAppliedHotChangeId: pullCard ? 51 : 50 });
  });

  it("rejects delayed recovery writes after another tab replaces the cache owner", async () => {
    const oldCard = makeCard({ cardId: "old-owner", frontText: "Old account", backText: "Answer", tags: [], dueAt: null, createdAt });
    const newCard = { ...oldCard, cardId: "new-owner", frontText: "New account" };
    await putHotCard(oldCard, 42);
    const publish = vi.fn(async () => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (new URL(String(url)).pathname.endsWith("/sync/pull")) {
        return Response.json({ error: "Expired", code: "SYNC_BOOTSTRAP_REQUIRED" }, { status: 409 });
      }
      const settings = await loadCloudSettings();
      if (settings === null) throw new Error("Expected linked cloud settings");
      await clearWebSyncCache();
      await putCloudSettings({ ...settings, linkedUserId: "next-user", installationId: "next-installation" });
      await putHotCard(newCard, 7);
      return createJsonResponse({
        mode: "pull", entries: [cardEntry(oldCard)], bootstrapHotChangeId: 50, observedHotChangeId: 50,
        remoteIsEmpty: false, nextCursor: null, hasMore: false,
      });
    });

    await expect(pullHotChanges({ ...input, publishCommittedHotChanges: publish }))
      .rejects.toBeInstanceOf(SyncCacheOwnerChangedError);
    expect(publish).not.toHaveBeenCalled();
    expect(await loadCardById(workspaceId, oldCard.cardId)).toBeNull();
    expect(await loadCardById(workspaceId, newCard.cardId)).toEqual(newCard);
    expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({ lastAppliedHotChangeId: 7 });
  });

  it.each([false, true])("keeps a reactivation behind a tombstone out of Progress (text edit: %s)", async (editText) => {
    const suspended = {
      ...makeCard({ cardId: "removed-card", frontText: "Question", backText: "Answer", tags: [], dueAt: null, createdAt }),
      status: "suspended",
    } as const;
    await putHotCard(suspended, 42);
    await updateCardLocally({
      workspaceId, cardId: suspended.cardId,
      input: { status: "active", ...(editText ? { frontText: "Edited question" } : {}) },
      clientUpdatedAt: "2026-03-10T10:00:00.000Z",
    }, input.indexedDbOpenRecoveryState);
    await createCardLocally({
      workspaceId, input: { frontText: "New card", backText: "Answer", tags: [] }, clientUpdatedAt: "2026-03-10T10:01:00.000Z",
    }, input.indexedDbOpenRecoveryState);
    await putHotCard({ ...suspended, deletedAt: "2026-03-10T10:02:00.000Z", lastOperationId: "peer-delete" }, 43);

    expect(await loadCardById(workspaceId, suspended.cardId)).toBeNull();
    expect(await listOutboxRecords(workspaceId)).toHaveLength(2);
    expect(await calculatePendingProgressReviewScheduleCardTotalDelta([workspaceId])).toBe(1);
    expect((await loadLocalProgressReviewSchedule([workspaceId], { today: "2026-03-10", timeZone: "UTC" })).totalCards).toBe(1);
  });

  it("bootstraps expired hot state and resumes with the saved review cursor and local writes", async () => {
    const [card, missing, deleted, editing] = ["card", "missing", "deleted", "editing"].map((cardId) =>
      makeCard({ cardId, frontText: "Question", backText: "Answer", tags: ["old"], dueAt: null, createdAt }));
    await applyHotSyncPage(workspaceId, [card, missing, deleted, editing].map(cardEntry), {
      lastAppliedHotChangeId: 42, markHotStateHydrated: true,
    });
    await applyReviewHistorySyncPage(workspaceId, [], { lastAppliedReviewSequenceId: 12, markReviewHistoryHydrated: true });
    for (const target of [card, missing, deleted]) await editStatus(target.cardId, "suspended", "00");
    for (const record of await listOutboxRecords(workspaceId)) {
      await putOutboxRecord({ ...record, statusReceipt: { hotChangeId: record.operation.entityId === missing.cardId ? null : 45 } });
    }

    const blob = new NodeBlob(["image"], { type: "image/png" }) as unknown as Blob;
    const media: MediaAsset = {
      workspaceId, mediaAssetId: "local-image", sha256: "a".repeat(64), mimeType: "image/png", sizeBytes: blob.size,
      sourceUrl: null, createdAt, clientUpdatedAt: createdAt, updatedAt: createdAt, deletedAt: null,
      lastModifiedByReplicaId: installationId, lastOperationId: "local-upload",
    };
    const peerMedia: MediaAsset = { ...media, mediaAssetId: "peer-image", lastOperationId: "peer-upload" };
    const markdown = "Question with ![Image](fcasset:local-image)";
    const peerCard = { ...card, frontText: "Peer text", tags: ["peer"], lastOperationId: "peer-write" };
    const tombstone = { ...deleted, deletedAt: "2026-03-10T10:01:00.000Z", lastOperationId: "peer-delete" };
    const afterBootstrap = { ...peerCard, frontText: "After bootstrap", lastOperationId: "after-bootstrap" };
    const requests: Array<readonly [string, number | string | null]> = [];
    const cloudSettings = await loadCloudSettings();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/me")) return createSessionResponse({ userId: input.userId });
      const body = JSON.parse(String(init?.body));
      expect(body.installationId).toBe(installationId);
      if (path.endsWith("/sync/pull")) {
        requests.push(["pull", body.afterHotChangeId]);
        if (body.afterHotChangeId === 42) {
          return Response.json({ error: "Cloud sync requires a fresh bootstrap.", code: "SYNC_BOOTSTRAP_REQUIRED" }, { status: 409 });
        }
        expect(await listStatusReceipts(workspaceId)).toEqual([]);
        expect(await loadCardById(workspaceId, card.cardId)).toEqual(peerCard);
        return createJsonResponse({
          changes: [
            { ...cardEntry(afterBootstrap), changeId: 51 },
            { ...cardEntry({ ...editing, frontText: "Other tab's edit", lastOperationId: "peer-edit" }), changeId: 52 },
          ],
          nextHotChangeId: 52, hasMore: false,
        });
      }
      if (path.endsWith("/sync/bootstrap")) {
        requests.push(["bootstrap", body.cursor]);
        expect(body.includeMediaAssets).toBe(true);
        expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({ lastAppliedHotChangeId: 42 });
        const hasMore = body.cursor === null;
        if (hasMore) {
          await persistLocalMediaUpload({
            mediaAsset: media,
            cacheRecord: {
              sha256: media.sha256, mimeType: media.mimeType, sizeBytes: media.sizeBytes, blob,
              createdAt, lastAccessedAt: createdAt, sourceMediaAssetId: media.mediaAssetId,
            },
            upload: {
              workspaceId, transferId: media.lastOperationId, mediaAssetId: media.mediaAssetId, sha256: media.sha256,
              mimeType: media.mimeType, sizeBytes: media.sizeBytes, sourceBlobCacheKey: media.sha256,
              createdAt, nextAttemptAt: createdAt,
            },
          });
          await updateCardLocally({
            workspaceId, cardId: editing.cardId, clientUpdatedAt: "2026-03-10T10:10:00.000Z", input: { frontText: markdown },
          }, input.indexedDbOpenRecoveryState);
          await editStatus(editing.cardId, "suspended", "11");
          await editStatus(deleted.cardId, "active", "11");
          await editStatus(missing.cardId, "active", "11");
        }
        return createJsonResponse({
          mode: "pull", entries: hasMore ? [cardEntry(peerCard), cardEntry(editing)] : [
            cardEntry(tombstone), { entityType: "media_asset", entityId: peerMedia.mediaAssetId, action: "upsert", payload: peerMedia },
          ],
          bootstrapHotChangeId: 50, observedHotChangeId: 50, remoteIsEmpty: false,
          nextCursor: hasMore ? "second-page" : null, hasMore,
        });
      }
      expect(path).toMatch(/\/sync\/review-history\/pull$/u);
      requests.push(["review-history", body.afterReviewSequenceId]);
      return createJsonResponse({ reviewEvents: [], nextReviewSequenceId: 12, hasMore: false });
    });

    const flags = await runWorkspaceRemoteSync(input);
    expect(requests).toEqual([["pull", 42], ["bootstrap", null], ["bootstrap", "second-page"], ["pull", 50], ["review-history", 12]]);
    expect(flags).toMatchObject({ didApplyRemoteChanges: true, didChangeReviewSchedule: true });
    expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({
      lastAppliedHotChangeId: 52, lastAppliedReviewSequenceId: 12, hasHydratedHotState: true, hasHydratedReviewHistory: true,
    });
    expect(await loadCloudSettings()).toEqual(cloudSettings);
    expect(await loadCardById(workspaceId, card.cardId)).toEqual(afterBootstrap);
    expect(await loadCardById(workspaceId, missing.cardId)).toBeNull();
    expect(await loadCardById(workspaceId, deleted.cardId)).toBeNull();
    expect(await loadCardById(workspaceId, editing.cardId)).toMatchObject({ frontText: markdown, status: "suspended" });
    const pending = await listOutboxRecords(workspaceId);
    expect(pending).toHaveLength(4);
    expect(pending.map(({ operation }) => operation)).toEqual(expect.arrayContaining([
      expect.objectContaining({ entityId: editing.cardId, clientUpdatedAt: "2026-03-10T10:10:00.000Z", payload: expect.objectContaining({ frontText: markdown }) }),
      expect.objectContaining({ entityId: deleted.cardId, statusOnly: true, payload: expect.objectContaining({ status: "active" }) }),
      expect.objectContaining({ entityId: missing.cardId, statusOnly: true, payload: expect.objectContaining({ status: "active" }) }),
      expect.objectContaining({ entityId: editing.cardId, statusOnly: true, payload: expect.objectContaining({ status: "suspended" }) }),
    ]));
    expect(await loadMediaAssetRecord(workspaceId, peerMedia.mediaAssetId)).toEqual(peerMedia);
    expect(await loadMediaAssetRecord(workspaceId, media.mediaAssetId)).toEqual(media);
    expect(await loadMediaTransferQueueRecord(media.lastOperationId)).toMatchObject({ status: "queued" });
    expect(await loadMediaBlobCacheRecord(media.sha256)).toMatchObject({ sizeBytes: blob.size });
  });

  it("keeps a newer tab's bootstrap page and cursor when an expired pull is recovering", async () => {
    const card = makeCard({ cardId: "racing-card", frontText: "Old text", backText: "Answer", tags: [], dueAt: null, createdAt });
    const deck = makeDeck({ deckId: "racing-deck", name: "Old name", tags: [], createdAt });
    const deckEntry = { entityType: "deck", entityId: deck.deckId, action: "upsert", payload: deck } as const;
    await putHotCard(card, 42);

    const newCard = { ...card, frontText: "Newer text", lastOperationId: "newer-card" };
    const newDeck = { ...deck, name: "Newer name", lastOperationId: "newer-deck" };
    const pulls: Array<number> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      const body = JSON.parse(String(init?.body));
      if (path.endsWith("/sync/pull")) {
        pulls.push(body.afterHotChangeId);
        if (pulls.length === 1) {
          return Response.json({ error: "Cursor expired", code: "SYNC_BOOTSTRAP_REQUIRED" }, { status: 409 });
        }
        return createJsonResponse({ changes: [], nextHotChangeId: body.afterHotChangeId, hasMore: false });
      }

      expect(path).toMatch(/\/sync\/bootstrap$/u);
      const hasMore = body.cursor === null;
      await applyHotSyncPage(workspaceId, hasMore ? [cardEntry(newCard), { ...deckEntry, payload: newDeck }] : [], {
        lastAppliedHotChangeId: 60,
        observedHotChangeId: 60,
        markHotStateHydrated: !hasMore,
        ...(hasMore ? { advanceCursor: false } : {}),
        expiredCursorRecovery: new Map(),
      });
      return createJsonResponse({
        mode: "pull", entries: hasMore ? [cardEntry(card), deckEntry] : [],
        bootstrapHotChangeId: 50, observedHotChangeId: 50, remoteIsEmpty: false,
        nextCursor: hasMore ? "final-page" : null, hasMore,
      });
    });

    await pullHotChanges(input);
    expect(pulls).toEqual([42, 60]);
    expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({ lastAppliedHotChangeId: 60 });
    expect(await loadCardById(workspaceId, card.cardId)).toEqual(newCard);
    expect(await loadDeckById(workspaceId, deck.deckId)).toEqual(newDeck);
  });

  it.each([
    { status: 409, code: "SYNC_BOOTSTRAP_REQUIRED", expectedPulls: [42, 50] },
    { status: 409, code: "SYNC_BOOTSTRAP_NOT_EMPTY", expectedPulls: [42] },
    { status: 400, code: "SYNC_BOOTSTRAP_REQUIRED", expectedPulls: [42] },
  ])("bounds recovery for HTTP $status $code", async ({ status, code, expectedPulls }) => {
    await applyHotSyncPage(workspaceId, [], { lastAppliedHotChangeId: 42, markHotStateHydrated: true });
    const pulls: Array<number> = [];
    const bootstraps: Array<string | null> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (new URL(String(url)).pathname.endsWith("/sync/pull")) {
        pulls.push(body.afterHotChangeId);
        return Response.json({ error: "Sync failed", code }, { status });
      }
      bootstraps.push(body.cursor);
      return createJsonResponse({
        mode: "pull", entries: [], bootstrapHotChangeId: 50, remoteIsEmpty: true, nextCursor: null, hasMore: false,
      });
    });

    await expect(pullHotChanges(input)).rejects.toMatchObject({ statusCode: status, code });
    expect(pulls).toEqual(expectedPulls);
    expect(bootstraps).toEqual(expectedPulls.length === 2 ? [null] : []);
    expect(await listOutboxRecords(workspaceId)).toEqual([]);
    expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({ lastAppliedHotChangeId: expectedPulls.at(-1) });
  });

  it("uses the initial watermark when a receipt recovery scan misses a card observed after the scan began", async () => {
    const card = makeCard({ cardId: "newer-than-scan", frontText: "Question", backText: "Answer", tags: [], dueAt: null, createdAt });
    await putCard(workspaceId, card);
    await applyHotSyncPage(workspaceId, [], { lastAppliedHotChangeId: 50, markHotStateHydrated: true });
    await editStatus(card.cardId, "suspended", "00");
    const [record] = await listOutboxRecords(workspaceId);
    await putOutboxRecord({ ...record, statusReceipt: { hotChangeId: null } });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const { cursor } = JSON.parse(String(init?.body));
      const hasMore = cursor === null;
      if (!hasMore) await putHotCard(card, 51);
      return createJsonResponse({
        mode: "pull", entries: [], bootstrapHotChangeId: 50, observedHotChangeId: hasMore ? 50 : 52,
        remoteIsEmpty: false, nextCursor: hasMore ? "next-page" : null, hasMore,
      });
    });

    await recoverAcknowledgedHotWrites(input);
    expect(await listStatusReceipts(workspaceId)).toEqual([]);
    expect(await loadCardById(workspaceId, card.cardId)).toEqual(card);
    expect(await loadWorkspaceSyncState(workspaceId)).toMatchObject({ lastAppliedHotChangeId: 51 });
  });

  it.each([{status: "suspended"}, {backText: "Local edit"}] as const)("drops undispatched cleanup superseded by a demo edit %j", async (fields) => {
    const seed = await buildDemoCardText();
    const guest = "guest-workspace";
    const demo = makeCard({ ...seed, cardId: "edited-demo", tags: ["demo"], dueAt: null, createdAt });
    await putCard(guest, demo);
    const capture = await captureGuestDemoCards(guest);
    await putHotCard(demo, 42);
    await putHotCard({ ...demo, cardId: "other-card", tags: [] }, 43);
    expect(await queueMergedGuestDemoCleanup(workspaceId, capture, "2026-03-10T09:30:00.000Z")).toBe(true);
    const edited = await updateCardLocally({
      workspaceId, cardId: demo.cardId, input: fields, clientUpdatedAt: "2026-03-10T10:00:00.000Z",
    }, input.indexedDbOpenRecoveryState);
    await putHotCard(demo, 44);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const { operations } = JSON.parse(String(init?.body)) as { operations: Array<SyncPushOperation> };
      expect(operations).toMatchObject([{ operationId: edited.card.lastOperationId, action: "upsert" }]);
      return createJsonResponse({ operations: [cardPushReceipt(operations[0], "applied", 45)] });
    });
    await pushOutbox(input);
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(await listOutboxRecords(workspaceId)).toEqual([]);
    expect(await loadCardById(workspaceId, demo.cardId)).toMatchObject({ status: edited.card.status, deletedAt: null });
  });

  it.each(["cancelled", "invalid header"])("rechecks a demo deletion after an unsent %s claim", async (failure) => {
    const [cleanup] = await queueDemoCleanup(["keep-demo"]);
    const controller = new AbortController();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const { operations } = JSON.parse(String(init?.body)) as { operations: Array<SyncPushOperation> };
      expect(operations).toMatchObject([{ entityId: "keep-demo", action: "upsert", statusOnly: true }]);
      return createJsonResponse({ operations: [cardPushReceipt(operations[0], "applied", 43)] });
    });
    if (failure === "cancelled") {
      const put = IDBObjectStore.prototype.put;
      vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args) {
        const request = put.apply(this, args);
        if (this.name === "outbox" && args[0].guestDemoCleanupDispatched === "first_attempt") {
          this.transaction.addEventListener("complete", () => controller.abort(), { once: true });
        }
        return request;
      });
    } else {
      const invalid = createSessionResponse({ userId: input.userId, csrfToken: "invalid\nheader" });
      resumeVerifiedBrowserSession(parseSessionInfoResponse(await invalid.json(), "GET /me"));
    }
    await expect(pushOutbox({ ...input, signal: controller.signal })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    expect(await listOutboxRecords(workspaceId)).toMatchObject([{
      operation: cleanup, guestDemoCleanupDispatched: "refused", attemptCount: 0,
    }]);
    resumeVerifiedBrowserSession(parseSessionInfoResponse(await createSessionResponse({ userId: input.userId }).json(), "GET /me"));
    await editStatus("keep-demo", "suspended", "15");
    await pushOutbox(input);
    expect(fetch).toHaveBeenCalledOnce();
    expect(await listOutboxRecords(workspaceId)).toEqual([]);
  });

  it("does not claim guest cleanup until the private snapshot succeeds", async () => {
    const [cleanup] = await queueDemoCleanup(["keep-demo"]);
    await queueAnswer(answer.attemptId);
    const sent: Array<SyncPushOperation> = [];
    let snapshotFailed = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith("/sync/bootstrap")) {
        expect(body.reviewDeferralsOnly).toBe(true);
        expect((await listOutboxRecords(workspaceId)).find((row) =>
          row.operationId === cleanup.operationId)?.guestDemoCleanupDispatched).toBeUndefined();
        if (!snapshotFailed) {
          snapshotFailed = true;
          return new Response(null, { status: 503 });
        }
        return createJsonResponse({
          mode: "pull", entries: [], bootstrapHotChangeId: 42, reviewDeferralsIncluded: true,
          remoteIsEmpty: false, nextCursor: null, hasMore: false,
        });
      }
      expect(String(url)).toMatch(/\/sync\/push$/);
      sent.push(...body.operations);
      return createJsonResponse({ operations: sent.map((operation) => cardPushReceipt(operation, "applied", 43)) });
    });
    await expect(pushOutbox(input)).rejects.toMatchObject({ statusCode: 503 });
    expect(sent).toHaveLength(0);
    await editStatus("keep-demo", "suspended", "15");
    await pushOutbox(input);
    expect(sent).toMatchObject([
      { entityType: "practice_answer", operationId: answer.attemptId }, { entityId: "keep-demo", statusOnly: true },
    ]);
    expect(await listOutboxRecords(workspaceId)).toEqual([]);
  });

  it("keeps an isolated malformed card blocking ordinary sync while settling its Practice sibling", async () => {
    await putHotCard(makeCard({ cardId: hold.cardId, createdAt, frontText: "Question", backText: "Answer", dueAt: null, tags: [] }), 42);
    await markDeferralsHydrated();
    await editStatus(hold.cardId, "suspended", "15");
    await queueAnswer(answer.attemptId);
    const issues = vi.fn();
    const batches: Array<ReadonlyArray<string>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url).endsWith("/sync/bootstrap")) return createJsonResponse({
        mode: "pull", entries: [], bootstrapHotChangeId: 42, remoteIsEmpty: false, nextCursor: null, hasMore: false,
        reviewDeferralsIncluded: true,
      });
      expect(String(url)).toMatch(/\/sync\/push$/);
      const { operations } = JSON.parse(String(init?.body)) as { operations: Array<SyncPushOperation> };
      batches.push(operations.map((operation) => operation.entityType));
      if (operations.some(({ entityType }) => entityType === "card")) {
        return Response.json({ code: "SYNC_INVALID_INPUT", error: "Malformed card" }, { status: 400 });
      }
      return createJsonResponse({ operations: [cardPushReceipt(operations[0], "applied", null)] });
    });
    await expect(runWorkspaceRemoteSync({ ...input, onReviewModeSyncUnavailable: issues })).rejects.toThrow("Malformed card");
    expect(batches).toEqual([["practice_answer", "card"], ["practice_answer"], ["card"]]);
    expect(issues).not.toHaveBeenCalled();
    expect(await listOutboxRecords(workspaceId)).toMatchObject([{
      operation: { entityType: "card" }, attemptCount: 1, lastError: expect.stringContaining("Malformed card"),
    }]);
  });

  it.each([true, false])("rechecks cleanup and isolates a rejected mixed envelope (opt-in supported: %s)", async (supported) => {
    const [cleanup] = await queueDemoCleanup(["keep-demo"]);
    await markDeferralsHydrated();
    await queueHold(localHold);
    await queueAnswer(answer.attemptId);
    const sent: Array<SyncPushOperation> = [];
    const issues = vi.fn();
    let accept = false;
    let probes = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith("/sync/bootstrap")) {
        expect(body.reviewDeferralsOnly).toBe(true);
        if (!accept) {
          probes += 1;
          expect(await listOutboxRecords(workspaceId)).toContainEqual(expect.objectContaining({
            operationId: cleanup.operationId, guestDemoCleanupDispatched: "refused",
          }));
          await editStatus("keep-demo", "suspended", "15");
        }
        return createJsonResponse({
          mode: "pull", entries: [], bootstrapHotChangeId: 42, remoteIsEmpty: false, nextCursor: null, hasMore: false,
          ...(supported || accept ? { reviewDeferralsIncluded: true } : {}),
        });
      }
      if (String(url).endsWith("/sync/push")) {
        const operations: Array<SyncPushOperation> = body.operations;
        if (!accept && operations.some((operation) => operation.entityType === "practice_answer")) {
          if (probes === 0) expect(operations).toContainEqual(cleanup);
          return Response.json({ code: "SYNC_INVALID_INPUT", error: "Malformed attempt" }, { status: 400 });
        }
        sent.push(...operations);
        return createJsonResponse({ operations: operations.map((operation) => cardPushReceipt(operation, "applied", 43)) });
      }
      if (String(url).endsWith("/sync/pull")) {
        return createJsonResponse({
          changes: [], nextHotChangeId: 42, hasMore: false, ...(supported || accept ? { reviewDeferralsIncluded: true } : {}),
        });
      }
      expect(String(url)).toMatch(/\/sync\/review-history\/pull$/);
      return createJsonResponse({ reviewEvents: [], nextReviewSequenceId: 0, hasMore: false });
    });
    await runWorkspaceRemoteSync({ ...input, onReviewModeSyncUnavailable: issues });
    expect(probes).toBe(1);
    expect(sent.map((operation) => operation.entityType)).toEqual(supported ? ["review_deferral", "card"] : ["card"]);
    expect(sent.find((operation) => operation.entityType === "card")).toMatchObject({ entityId: "keep-demo", statusOnly: true });
    const pending = await listOutboxRecords(workspaceId);
    expect(pending.map((record) => record.operationId)).toEqual(supported
      ? [answer.attemptId] : [localHold.lastOperationId, answer.attemptId]);
    const reason = expect.stringContaining(supported ? "Malformed attempt" : "does not support");
    expect(pending.at(-1)?.lastError).toEqual(reason);
    expect(issues).toHaveBeenCalledWith({
      kind: supported ? "practice_answer" : "unsupported", reason: supported ? "invalid_input" : "unsupported", message: reason,
    });
    accept = true;
    issues.mockClear();
    await runWorkspaceRemoteSync({ ...input, onReviewModeSyncUnavailable: issues });
    expect(issues).not.toHaveBeenCalled();
    expect(sent.at(-1)?.operationId).toBe(answer.attemptId);
    expect(await listOutboxRecords(workspaceId)).toEqual([]);
    expect(await loadCardById(workspaceId, "keep-demo")).toMatchObject({ status: "suspended", deletedAt: null });
  });

  it.each([401, 403])("rechecks guarded cleanup after a definitive %s while session recovery runs", async (refusal) => {
    const keepOtherCleanup = refusal === 403;
    const original = await queueDemoCleanup(keepOtherCleanup ? ["editing-demo", "untouched-demo"] : ["editing-demo"]);
    expect(original).toHaveLength(keepOtherCleanup ? 2 : 1);
    const attempts: Array<ReadonlyArray<SyncPushOperation>> = [];
    const recoveredOperations = original.filter((operation) => operation.entityId !== "editing-demo");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/refresh-session")) return new Response(null, { status: 200 });
      if (path.endsWith("/me")) {
        await editStatus("editing-demo", "suspended", "00");
        return createSessionResponse({ userId: input.userId, csrfToken: "refreshed-token" });
      }
      expect(path).toMatch(/\/sync\/push$/u);
      const { operations } = JSON.parse(String(init?.body)) as { operations: Array<SyncPushOperation> };
      attempts.push(operations);
      if (attempts.length === 1) {
        return refusal === 401 ? new Response(null, { status: 401 }) : Response.json({
          error: "Invalid X-CSRF-Token header", code: "SESSION_CSRF_TOKEN_INVALID",
        }, { status: 403 });
      }
      expect(new Headers(init?.headers).get("X-CSRF-Token")).toBe("refreshed-token");
      return createJsonResponse({ operations: operations.map((operation) => cardPushReceipt(operation, "applied", 43)) });
    });

    await pushOutbox(input);

    const suspension = expect.objectContaining({ entityId: "editing-demo", action: "upsert", statusOnly: true });
    expect(attempts).toEqual(keepOtherCleanup ? [original, recoveredOperations, [suspension]] : [original, [suspension]]);
    expect(fetchSpy.mock.calls.map(([url]) => new URL(String(url)).pathname.split("/").pop()))
      .toEqual(keepOtherCleanup ? ["push", "me", "push", "push"] : ["push", "refresh-session", "me", "push"]);
    expect(await listOutboxRecords(workspaceId)).toEqual([]);
    expect(await loadCardById(workspaceId, "editing-demo")).toMatchObject({ status: "suspended", deletedAt: null });
  });

  it("syncs other operations and retains guarded cleanup when Web Locks are unavailable", async () => {
    const [cleanup] = await queueDemoCleanup(["keep-demo"]);
    Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
    await updateCardLocally({
      workspaceId, cardId: "account-card", input: { frontText: "Updated question" },
      clientUpdatedAt: "2026-03-10T10:00:00.000Z",
    }, input.indexedDbOpenRecoveryState);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(new URL(String(url)).pathname).toMatch(/\/sync\/push$/u);
      const { operations } = JSON.parse(String(init?.body)) as { operations: ReadonlyArray<SyncPushOperation> };
      expect(operations).toMatchObject([{ action: "upsert", entityId: "account-card" }]);
      return createJsonResponse({ operations: operations.map((operation) => cardPushReceipt(operation, "applied", 43)) });
    });

    await pushOutbox(input);
    expect(fetch).toHaveBeenCalledOnce();
    expect(await listOutboxRecords(workspaceId)).toMatchObject([{ operation: cleanup }]);
    expect(await loadCardById(workspaceId, "keep-demo")).not.toBeNull();
  });

  it("records a pre-write 401 before a failed refresh and fences a competing tab's claim", async () => {
    const [cleanup] = await queueDemoCleanup(["editing-demo"]);
    const refreshStarted = Promise.withResolvers<void>();
    const refreshResponse = Promise.withResolvers<Response>();
    const attempts: Array<ReadonlyArray<SyncPushOperation>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/refresh-session")) {
        refreshStarted.resolve();
        return refreshResponse.promise;
      }
      expect(path).toMatch(/\/sync\/push$/u);
      const { operations } = JSON.parse(String(init?.body)) as { operations: Array<SyncPushOperation> };
      attempts.push(operations);
      return attempts.length === 1 ? new Response(null, { status: 401 }) : createJsonResponse({
        operations: operations.map((operation) => cardPushReceipt(operation, "applied", 43)),
      });
    });

    const firstTab = pushOutbox(input);
    await refreshStarted.promise;
    expect(await listOutboxRecords(workspaceId)).toMatchObject([{ operation: cleanup, guestDemoCleanupDispatched: "refused" }]);
    const secondTab = pushOutbox({ ...input, signal: new AbortController().signal });
    await editStatus("editing-demo", "suspended", "00");
    expect((await locks.query()).pending).toHaveLength(1);
    expect(attempts).toEqual([[cleanup]]);
    refreshResponse.resolve(new Response(null, { status: 400 }));

    await expect(firstTab).rejects.toThrow();
    await secondTab;
    expect(attempts).toEqual([[cleanup], [expect.objectContaining({
      entityId: "editing-demo", action: "upsert", statusOnly: true,
    })]]);
    expect(await listOutboxRecords(workspaceId)).toEqual([]);
    expect(await loadCardById(workspaceId, "editing-demo")).toMatchObject({ status: "suspended", deletedAt: null });
  });

  it("replays an unknown cleanup outcome under the original operation ID after session recovery", async () => {
    const original = await queueDemoCleanup(["editing-demo"]);
    const attempts: Array<ReadonlyArray<SyncPushOperation>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/refresh-session")) return new Response(null, { status: 200 });
      if (path.endsWith("/me")) {
        await editStatus("editing-demo", "suspended", "00");
        return createSessionResponse({ userId: input.userId, csrfToken: "refreshed-token" });
      }
      expect(path).toMatch(/\/sync\/push$/u);
      const { operations } = JSON.parse(String(init?.body)) as { operations: Array<SyncPushOperation> };
      attempts.push(operations);
      if (attempts.length === 1) throw new TypeError("Connection closed after send");
      if (attempts.length === 2) return new Response(null, { status: 401 });
      return createJsonResponse({
        operations: operations.map((operation) => cardPushReceipt(operation, attempts.length === 3 ? "duplicate" : "applied", 43)),
      });
    });

    await pushOutbox(input);

    expect(attempts).toEqual([original, original, original, [expect.objectContaining({
      entityId: "editing-demo", action: "upsert", statusOnly: true,
    })]]);
    expect(await listOutboxRecords(workspaceId)).toEqual([]);
  });

  it("leaves a claimed cleanup queued if session recovery loads a different account", async () => {
    const original = await queueDemoCleanup(["editing-demo"]);
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(createSessionResponse({ userId: input.userId }))
      .mockResolvedValueOnce(Response.json({ code: "SESSION_CSRF_TOKEN_INVALID" }, { status: 403 }))
      .mockImplementationOnce(async () => {
        await editStatus("editing-demo", "suspended", "00");
        return createSessionResponse({ userId: "different-user", csrfToken: "different-token" });
      });

    await getSession();
    await expect(pushOutbox(input)).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchSpy.mock.calls.map(([url]) => new URL(String(url)).pathname.split("/").pop())).toEqual(["me", "push", "me"]);
    expect(await listOutboxRecords(workspaceId)).toMatchObject([
      { operation: original[0], attemptCount: 0 },
      { operation: { entityId: "editing-demo", action: "upsert", statusOnly: true }, attemptCount: 0 },
    ]);
  });

  it("preserves a suspended demo discovered during merge hydration and still cleans up an untouched active demo", async () => {
    const seed = await buildDemoCardText();
    const guest = "guest-workspace";
    const demo = makeCard({ ...seed, cardId: "demo-card", tags: ["demo"], dueAt: null, createdAt });
    const suspendedDemo: Card = { ...demo, cardId: "suspended-demo", status: "suspended" };
    const untouchedDemo: Card = { ...demo, cardId: "active-demo" };
    await Promise.all([putCard(guest, demo), putCard(guest, suspendedDemo), putCard(guest, untouchedDemo)]);
    const capture = await captureGuestDemoCards(guest);
    expect(capture.demoCardIds).toEqual(expect.arrayContaining([demo.cardId, untouchedDemo.cardId]));
    expect(capture.demoCardIds).not.toContain(suspendedDemo.cardId);

    const mergedDemo: Card = { ...demo, status: "suspended" };
    const accountCard: Card = { ...demo, cardId: "account-card", tags: [] };
    await applyHotSyncPage(workspaceId, [
      cardEntry(mergedDemo),
      cardEntry(suspendedDemo),
      cardEntry(untouchedDemo),
      cardEntry(accountCard),
    ], { lastAppliedHotChangeId: 42, markHotStateHydrated: true });
    expect(await queueMergedGuestDemoCleanup(workspaceId, capture, "2026-03-10T10:00:00.000Z")).toBe(true);
    expect((await listOutboxRecords(workspaceId)).map(({ operation }) => operation)).toMatchObject([{
      entityId: untouchedDemo.cardId, entityType: "card", action: "delete_guest_demo",
    }]);
    expect(await loadCardById(workspaceId, demo.cardId)).toEqual(mergedDemo);
    expect(await loadCardById(workspaceId, suspendedDemo.cardId)).toEqual(suspendedDemo);
    expect(await loadCardById(workspaceId, untouchedDemo.cardId)).toEqual(untouchedDemo);

    const explicitlyDeleted = (await deleteCardLocally({
      workspaceId, cardId: suspendedDemo.cardId, clientUpdatedAt: "2026-03-10T10:00:00.000Z",
    }, input.indexedDbOpenRecoveryState)).card;
    expect(explicitlyDeleted.status).toBe("suspended");
    expect(explicitlyDeleted.deletedAt).not.toBeNull();
  });
});
