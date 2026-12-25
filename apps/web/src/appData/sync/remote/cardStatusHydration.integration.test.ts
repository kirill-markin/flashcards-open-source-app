// @vitest-environment jsdom

import { webcrypto } from "node:crypto";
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
import { loadCardById, putCard } from "../../../localDb/cards/cards";
import { queryLocalCardsPage } from "../../../localDb/cards/cards/queryPage";
import { loadDeckById, putDeck } from "../../../localDb/cards/decks";
import {
  applyHotSyncPage, applyReviewHistorySyncPage, hasReviewDeferralSnapshot, loadWorkspaceSyncState, putWorkspaceSettings,
} from "../../../localDb/cards/workspace";
import { clearWebSyncCache } from "../../../localDb/core/cache";
import { settleOutboxBatch } from "../../../localDb/cards/workspace/cardStatusSync";
import { closeDatabaseAfter, closeDatabaseAfterWrite, runReadonly, runReadwrite, type StoredCard } from "../../../localDb/core/database";
import { makeCard, makeDeck, workspaceId } from "../../../localDb/core/testSupport";
import { calculatePendingProgressReviewScheduleCardTotalDelta, loadLocalProgressReviewSchedule } from "../../../localDb/reviews/reviewSchedule";
import { applyProgressCancellations } from "../../../localDb/progress/effectiveHistory";
import { commitStudyAction } from "../../../localDb/reviews/studyActions";
import { bootstrapStudyBasis, settleStudyBatch } from "../../../localDb/sync/studySync";
import { loadStudyState, requestStudyCancellations, topStudyAction } from "../../../localDb/reviews/studyState";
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
  claimOutboxPushBatch, recheckOutboxBatchAfterSessionRefusal, recordOutboxSessionRefusal, requestWorkspaceOutboxRecords,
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
import { bootstrapHotState, rebootstrapHotState, recoverAcknowledgedHotWrites } from "./bootstrapHotState";
import { pullHotChanges } from "./pullHotChanges";
import { pushOutbox } from "./pushOutbox";
import { ensureReviewDeferralSnapshot } from "./reviewDeferralSnapshot";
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

  describe("study transactions", () => {
    const owner = { ...input, guest: false, converting: false, requireCurrentWorkspace: () => {} };
    const card = makeCard({
      cardId: "bc3b3606-6b13-46a8-b845-5a47262a49cb", frontText: "question", backText: "answer",
      tags: [], dueAt: null, createdAt,
    });
    const tap = { card, filter: ALL_CARDS_REVIEW_FILTER, tappedAtMillis: Date.parse(createdAt) };
    const grade = { ...tap, kind: "review_rating", rating: 2, timeZone: "Europe/Paris" } as const;
    const cancellations = () => closeDatabaseAfter((database) => runReadonly(database, "studyCancellations",
      (store) => requestStudyCancellations(store.transaction, scope)));

    beforeEach(async () => {
      Object.defineProperty(crypto, "subtle", { value: webcrypto.subtle, configurable: true });
      await markDeferralsHydrated();
      await putCard(workspaceId, card);
      await putWorkspaceSettings(workspaceId, {
        ...defaultWorkspaceSchedulerConfig, updatedAt: createdAt, clientUpdatedAt: createdAt,
        lastModifiedByReplicaId: installationId, lastOperationId: "settings",
      });
    });

    const otherCard = { ...card, cardId: "ba9f1fb4-f27f-4606-9450-eb0932b99b80" };
    const practiceLater = { ...tap, kind: "practice_later", sessionId: answer.sessionId, delaySeconds: 30 } as const;

    async function queueStudyDemo() {
      const demo = { ...card, ...await buildDemoCardText(), tags: ["demo"] };
      await putCard("guest-workspace", demo);
      const capture = await captureGuestDemoCards("guest-workspace");
      await putCard(workspaceId, demo);
      await putCard(workspaceId, otherCard);
      expect(await queueMergedGuestDemoCleanup(workspaceId, capture, createdAt)).toBe(true);
      return (await listOutboxRecords(workspaceId))[0].operation;
    }

    const claimCleanup = (onlyOperationIds?: ReadonlySet<string>) => claimOutboxPushBatch(workspaceId, 1, new Set(), owner, {
      canClaimGuestDemoCleanup: true, canPushReviewModes: true, onlyOperationIds,
    }, owner.requireCurrentWorkspace);

    it.each([
      grade, { ...tap, kind: "review_later", delaySeconds: 30 }, practiceLater,
      { ...practiceLater, kind: "practice_rating", rating: 2, timeZone: "UTC", shownEarly: false },
    ] as const)("drops queued demo cleanup before the first claim with a pending $kind", async (action) => {
      const cleanup = await queueStudyDemo();
      const studied = await commitStudyAction(owner, action);
      const [first, second] = await listOutboxRecords(workspaceId);
      expect(first.operation).toEqual(cleanup);
      expect(second.operationId).toBe(studied.entry.actionId);
      expect((await claimCleanup()).batch.map(({ operation }) => operation)).toEqual([second.operation]);
      expect((await listOutboxRecords(workspaceId)).map(({ operation }) => operation)).toEqual([second.operation]);
      expect(await loadCardById(workspaceId, card.cardId)).toEqual(studied.card);
    });

    it.each(["supported", "unsupported", "interrupted", "untouched"])("defers demo cleanup during the edit probe (%s)", async (probe) => {
      const cleanup = await queueStudyDemo();
      const { entry } = await commitStudyAction(owner, { ...grade, card: otherCard });
      const [, rating] = await listOutboxRecords(workspaceId);
      await settleStudyBatch(owner, new Map([[entry.actionId, cardPushReceipt(rating.operation, "applied", 43)]]), owner.requireCurrentWorkspace);
      await editFront(otherCard.cardId);
      const [, edit] = await listOutboxRecords(workspaceId);
      expect(edit.requiresStudySupport).toBe(true);

      const sent: Array<SyncPushOperation> = [];
      let probes = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        if (String(url).endsWith("/sync/pull")) {
          const [pending] = await listOutboxRecords(workspaceId);
          expect(pending.operation).toEqual(cleanup);
          expect(pending.guestDemoCleanupDispatched).toBeUndefined();
          probes += 1;
          if (probe !== "untouched") await commitStudyAction(owner, practiceLater);
          if (probe === "interrupted") return new Response(null, { status: 503 });
          return createJsonResponse({
            changes: [], nextHotChangeId: 42, hasMore: false, reviewDeferralsIncluded: true,
            study: probe === "unsupported" ? undefined : {
              version: 1, stack: [], cancellations: [], nextCancellationSequenceId: 0, cancellationsHaveMore: false,
            },
          });
        }
        expect(String(url)).toMatch(/\/sync\/push$/);
        const { operations } = JSON.parse(String(init?.body)) as { operations: Array<SyncPushOperation> };
        sent.push(...operations);
        return createJsonResponse({ operations: operations.map((op) => cardPushReceipt(op, "applied", op.entityType === "card" ? 44 : null)) });
      });
      if (probe === "interrupted") {
        await expect(pushOutbox(input)).rejects.toMatchObject({ statusCode: 503 });
        expect(sent).toEqual([]);
      } else if (probe === "unsupported") {
        await expect(pushOutbox(input)).rejects.toThrow("Study sync unavailable");
      } else {
        await pushOutbox(input);
      }
      if (probe === "interrupted") await pushOutbox(input);
      expect(probes).toBe(1);
      const later = { entityType: "study_action", payload: { kind: "practice_later", cardId: card.cardId } };
      if (probe === "untouched") expect(sent).toEqual([cleanup, edit.operation]);
      else expect(sent).toMatchObject(probe === "unsupported" ? [later] : [edit.operation, later]);
      expect((await listOutboxRecords(workspaceId)).map((row) => row.operation)).toEqual(probe === "unsupported" ? [edit.operation] : []);
    });

    it("protects the demo from a split cleanup retry when only its Undo is pending", async () => {
      const cleanup = await queueStudyDemo();
      const { entry } = await commitStudyAction(owner, practiceLater);
      const [, action] = await listOutboxRecords(workspaceId);
      await settleStudyBatch(owner, new Map([[entry.actionId, cardPushReceipt(action.operation, "applied", null)]]), owner.requireCurrentWorkspace);
      await commitStudyAction(owner, { kind: "undo", tappedAtMillis: tap.tappedAtMillis, targetActionId: entry.actionId });
      expect((await claimCleanup(new Set([cleanup.operationId]))).batch).toEqual([]);
      expect(await listOutboxRecords(workspaceId)).toMatchObject([{ operation: { entityType: "study_undo", entityId: entry.actionId } }]);
    });

    it("allows demo cleanup for study on another card, owner or workspace", async () => {
      const cleanup = await queueStudyDemo();
      await commitStudyAction(owner, practiceLater);
      const [, action] = await listOutboxRecords(workspaceId);
      await putOutboxRecord({ ...action, workspaceId: "another-workspace" });
      await putOutboxRecord({ ...action, reviewModeOwnerKey: "user:another-user" });
      await commitStudyAction(owner, { ...practiceLater, card: otherCard });
      expect((await claimCleanup()).batch).toMatchObject([{ operation: cleanup, guestDemoCleanupDispatched: "first_attempt" }]);
    });

    it.each(["refused", "unknown"])("handles pending demo study when the cleanup outcome is %s", async (outcome) => {
      const cleanup = await queueStudyDemo();
      const { batch } = await claimCleanup();
      expect(batch).toMatchObject([{ operation: cleanup, guestDemoCleanupDispatched: "first_attempt" }]);
      if (outcome === "refused") await recordOutboxSessionRefusal(workspaceId, batch, owner);
      const { entry } = await commitStudyAction(owner, practiceLater);
      if (outcome === "refused") {
        expect(await recheckOutboxBatchAfterSessionRefusal(workspaceId, batch, owner, owner.requireCurrentWorkspace)).toEqual([]);
        expect((await claimCleanup()).batch).toMatchObject([{ operationId: entry.actionId }]);
      } else {
        expect((await claimCleanup()).batch).toMatchObject([{ operation: cleanup, guestDemoCleanupDispatched: true }]);
      }
    });

    it("undoes an expired Later after undoing the following grade without reviving the hold", async () => {
      const later = await commitStudyAction(owner, { ...tap, kind: "review_later", delaySeconds: 30 });
      const tappedAtMillis = tap.tappedAtMillis + 30_000;
      const rated = await commitStudyAction(owner, { ...grade, tappedAtMillis });
      const undo = { kind: "undo", tappedAtMillis: tappedAtMillis - 10_000 } as const;
      const restored = await commitStudyAction(owner, { ...undo, targetActionId: rated.entry.actionId });
      expect(restored.top?.actionId).toBe(later.entry.actionId);
      expect(await readHold(card.cardId)).toMatchObject({ activeUntilMillis: null, deferredUntil: null });
      expect((await commitStudyAction(owner, { ...undo, targetActionId: later.entry.actionId })).top).toBeNull();
      expect(await readHold(card.cardId)).toMatchObject({ activeUntilMillis: null, deferredUntil: null });
    });

    it.each(["applied", "duplicate"] as const)("blocks older targets after reopening between %s and pull", async (status) => {
      const deadline = Date.now() + 30_000;
      const tappedAtMillis = deadline - 86_400_000;
      const older = await commitStudyAction(owner, { ...practiceLater, tappedAtMillis: tappedAtMillis + 60_000 });
      const latest = await commitStudyAction(owner, { ...practiceLater, tappedAtMillis });
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => createJsonResponse({
        operations: JSON.parse(String(init?.body)).operations.map((op: SyncPushOperation) => cardPushReceipt(op, status, null)),
      }));
      await pushOutbox(input);
      const reopened = await loadStudyState(input);
      expect(topStudyAction(reopened, deadline - 1)).toEqual(latest.entry);
      expect(topStudyAction(reopened, deadline)).toBeNull();
      await expect(commitStudyAction(owner, { kind: "undo", tappedAtMillis: deadline, targetActionId: older.entry.actionId }))
        .rejects.toThrow("Undo target changed");
      const remaining = { ...older.entry, position: 2 };
      await applyHotSyncPage(workspaceId, [], {
        owner: input, lastAppliedHotChangeId: 42, markHotStateHydrated: false,
        study: { generation: reopened.generation, final: true, page: {
          version: 1, stack: [remaining], cancellations: [], nextCancellationSequenceId: 0, cancellationsHaveMore: false,
        } },
      });
      expect(topStudyAction(await loadStudyState(input), deadline)).toEqual(remaining);
    });

    const deadlines = [[-30_000, 120_000], [30_000, 120_000], [30_000, -30_000]];
    it.each(deadlines)("preserves confirmed order at local deadlines %i and %i ms", async (offset, olderOffset) => {
      const now = Date.now();
      const occurredAt = new Date(now - 86_400_000 + offset).toISOString();
      const actionId = answer.attemptId;
      const row = { ...hold, cardId: card.cardId, deferredUntil: null, deletedAt: createdAt, lastOperationId: "undo" };
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => createJsonResponse({
        changes: [{ ...deferralEntry(row), changeId: 43 }], nextHotChangeId: 43, hasMore: false, reviewDeferralsIncluded: true,
        study: {
          version: 1, stack: [{ position: 1, actionId, occurredAt, previousDeferredUntil: null, payload: {
            version: 1, cardId: card.cardId, kind: "review_later", filter: tap.filter, maintenanceRevision: 0,
            fsrsLastReviewedAt: null, deferredUntil: new Date(Date.parse(occurredAt) + 30_000).toISOString(),
          } }, {
            position: 2, actionId: localHold.lastOperationId, occurredAt: new Date(now - 86_400_000 + olderOffset).toISOString(),
            previousDeferredUntil: null, payload: {
              version: 1, cardId: card.cardId, kind: "practice_later", filter: tap.filter, sessionId: answer.sessionId, delaySeconds: 30,
            },
          }], cancellations: [], nextCancellationSequenceId: 0, cancellationsHaveMore: false,
        },
      }));
      await pullHotChanges(input);
      const state = await loadStudyState(input);
      const tappedAtMillis = now + 60_000;
      expect(topStudyAction(state, now + 360_000)).toBeNull();
      if (offset > 0) {
        expect(topStudyAction(state, now + offset - 1)?.actionId).toBe(actionId);
        expect(topStudyAction(state, now + offset)).toBeNull();
        for (const targetActionId of [actionId, localHold.lastOperationId]) {
          await expect(commitStudyAction(owner, { kind: "undo", tappedAtMillis, targetActionId }))
            .rejects.toThrow("Undo target changed");
        }
        expect(await cancellations()).toEqual([]);
        expect((await loadStudyState(input)).stack).toEqual(state.stack);
        const clock = vi.spyOn(Date, "now").mockReturnValue(tappedAtMillis);
        try {
          expect((await pullHotChanges(input)).didApplyRemoteChanges).toBe(true);
          expect(topStudyAction(await loadStudyState(input), tappedAtMillis)?.actionId).toBe(actionId);
        } finally {
          clock.mockRestore();
        }
        return;
      }
      expect(topStudyAction(state, tappedAtMillis)?.actionId).toBe(actionId);
      await commitStudyAction(owner, { kind: "undo", tappedAtMillis, targetActionId: actionId });
      expect((await readHold(card.cardId))?.activeUntilMillis).toBeNull();
    });

    it.each(["suspend", "delete"])("invalidates only the inactive card on offline %s and keeps its slot", async (action) => {
      await putCard(workspaceId, otherCard);
      const older = await commitStudyAction(owner, { ...practiceLater, card: otherCard });
      const latest = await commitStudyAction(owner, { ...tap, kind: "review_later", delaySeconds: 30 });
      if (action === "suspend") await editStatus(card.cardId, "suspended", "15");
      else await deleteCardLocally({ workspaceId, cardId: card.cardId, clientUpdatedAt: createdAt }, input.indexedDbOpenRecoveryState);
      if (action === "suspend") await editStatus(card.cardId, "active", "16");
      expect(await readHold(card.cardId)).toBeUndefined();
      await applyHotSyncPage(workspaceId, [deferralEntry({ ...hold, cardId: card.cardId, lastOperationId: latest.entry.actionId })], {
        owner: input, lastAppliedHotChangeId: 43, markHotStateHydrated: false,
        study: { generation: (await loadStudyState(input)).generation, final: true, page: {
          version: 1, stack: [], cancellations: [], nextCancellationSequenceId: 0, cancellationsHaveMore: false,
        } },
      });
      expect(await readHold(card.cardId)).toBeUndefined();
      expect((await loadStudyState(input)).stack).toEqual([{ ...older.entry, position: 2 }]);
      const undo = { kind: "undo", tappedAtMillis: tap.tappedAtMillis } as const;
      await expect(commitStudyAction(owner, { ...undo, targetActionId: latest.entry.actionId })).rejects.toThrow("Undo target changed");
      expect((await commitStudyAction(owner, { ...undo, targetActionId: older.entry.actionId })).top).toBeNull();
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => createJsonResponse({
        operations: JSON.parse(String(init?.body)).operations.map((op: SyncPushOperation) => cardPushReceipt(op, "applied", 44)),
      }));
      await pushOutbox(input);
      await applyHotSyncPage(workspaceId, [deferralEntry({ ...hold, cardId: card.cardId, deletedAt: createdAt, deferredUntil: null })], {
        owner: input, lastAppliedHotChangeId: 44, markHotStateHydrated: false,
      });
      expect((await readHold(card.cardId))?.activeUntilMillis).toBeNull();
      if (action === "suspend") await commitStudyAction(owner, grade);
    });

    it("restarts a scan superseded by rejection after its first page overlaid the grade", async () => {
      await commitStudyAction(owner, grade);
      const canonical = { ...card, reps: 3, lastOperationId: "canonical" };
      const cursors: Array<string | null> = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const body = JSON.parse(String(init?.body));
        if (String(url).endsWith("/sync/push")) return createJsonResponse({
          operations: [{ ...cardPushReceipt(body.operations[0], "applied", null), status: "rejected", error: "reset" }],
        });
        cursors.push(body.cursor);
        if (body.cursor !== null) {
          expect((await loadCardById(workspaceId, card.cardId))?.reps).toBe(1);
          await pushOutbox(input);
          expect((await loadCardById(workspaceId, card.cardId))?.reps).toBe(0);
          await expect(commitStudyAction(owner, grade)).rejects.toThrow("needs sync");
        }
        const hasMore = cursors.length === 1;
        return createJsonResponse({
          mode: "pull", entries: body.cursor === null ? [cardEntry(canonical)] : [], hasMore,
          nextCursor: hasMore ? "next" : null, reviewDeferralsIncluded: true, bootstrapHotChangeId: 43, remoteIsEmpty: false,
        });
      });
      await rebootstrapHotState(input);
      expect(cursors).toEqual([null, "next", null]);
      expect(await loadCardById(workspaceId, card.cardId)).toEqual(canonical);
      expect((await loadStudyState(input)).needsBootstrap).toBe(false);
    });

    it.each([false, true])("reconciles an acknowledged grade without hiding coalesced edits (edited: %s)", async (edited) => {
      const authored = { ...card, metadata: { ...card.metadata, creationKind: "user_added" as const } };
      await putCard(workspaceId, authored);
      const rated = await commitStudyAction(owner, { ...grade, card: authored, tappedAtMillis: Date.now() });
      const canonical = {
        ...rated.card, lastOperationId: rated.entry.actionId, metadata: { ...authored.metadata, maintenanceRevision: 1 },
        frontText: edited ? "remote edit" : card.frontText,
      };
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        if (String(url).endsWith("/sync/push")) return createJsonResponse({
          operations: [cardPushReceipt(JSON.parse(String(init?.body)).operations[0], "applied", 43)],
        });
        return createJsonResponse({
          changes: [{ ...cardEntry(canonical), changeId: 43 }], nextHotChangeId: 43, hasMore: false, reviewDeferralsIncluded: true,
          study: { version: 1, stack: [rated.entry], cancellations: [], nextCancellationSequenceId: 0, cancellationsHaveMore: false },
        });
      });
      await pushOutbox(input);
      expect((await pullHotChanges(input)).didApplyRemoteChanges).toBe(edited);
      expect(await loadCardById(workspaceId, card.cardId)).toEqual(canonical);
    });

    it.each(["together", "separate", "after Later"])("regrades after %s echoes but refuses a reset", async (flow) => {
      const later = flow === "after Later" ? await commitStudyAction(owner, { ...tap, kind: "review_later", delaySeconds: 30 }) : null;
      const tappedAtMillis = tap.tappedAtMillis + 30_000;
      const rated = await commitStudyAction(owner, { ...grade, tappedAtMillis });
      let changeId = 42;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => createJsonResponse({
        operations: JSON.parse(String(init?.body)).operations.map((op: SyncPushOperation) => cardPushReceipt(op, "applied", ++changeId)),
      }));
      if (flow === "separate") await pushOutbox(input);
      const undo = { kind: "undo", tappedAtMillis } as const;
      const restored = await commitStudyAction(owner, { ...undo, targetActionId: rated.entry.actionId });
      const receipt = (await listOutboxRecords(workspaceId)).at(-1)!;
      const pinned = later ? await commitStudyAction(owner, { ...undo, targetActionId: later.entry.actionId }) : restored;
      if (flow === "separate") {
        const graded = { ...rated.card, lastOperationId: rated.entry.actionId, metadata: { ...card.metadata, maintenanceRevision: 1 } };
        await applyHotSyncPage(workspaceId, [{ ...cardEntry(graded), changeId }], {
          owner: input, lastAppliedHotChangeId: changeId, markHotStateHydrated: false,
          study: { generation: (await loadStudyState(input)).generation, final: true, page: {
            version: 1, stack: [rated.entry], cancellations: [], nextCancellationSequenceId: 0, cancellationsHaveMore: false,
          } },
        });
        expect(await loadCardById(workspaceId, card.cardId)).toMatchObject({ reps: 0, metadata: { maintenanceRevision: 1 } });
      }
      await pushOutbox(input);
      const canonical = { ...restored.card, lastOperationId: receipt.operationId, metadata: { ...card.metadata, maintenanceRevision: 2 } };
      const cancelled = [rated.entry, ...(later ? [later.entry] : [])];
      vi.mocked(fetch).mockResolvedValueOnce(createJsonResponse({
        changes: [{ ...cardEntry(canonical), changeId: later ? changeId - 1 : changeId }], nextHotChangeId: changeId,
        hasMore: false, reviewDeferralsIncluded: true,
        study: { version: 1, stack: [], cancellations: cancelled.map((entry, i) => ({
          sequenceId: i + 1, kind: entry.payload.kind, actionId: entry.actionId,
        })), nextCancellationSequenceId: cancelled.length, cancellationsHaveMore: false },
      }));
      expect((await pullHotChanges(input)).didApplyRemoteChanges).toBe(false);
      const regrade = {
        ...grade, tappedAtMillis, card: pinned.card, reviewPin: { cardId: pinned.card.cardId, operationId: pinned.operationId },
      };
      const next = await commitStudyAction(owner, regrade);
      expect(next.entry.payload).toMatchObject({ maintenanceRevision: 2, beforeSchedule: { reps: 0 } });
      await commitStudyAction(owner, { ...undo, targetActionId: next.entry.actionId });
      await applyHotSyncPage(workspaceId, [{ ...cardEntry({ ...canonical, metadata: { ...card.metadata, maintenanceRevision: 3 } }), changeId: ++changeId }], {
        owner: input, lastAppliedHotChangeId: changeId, markHotStateHydrated: false,
      });
      await expect(commitStudyAction(owner, regrade)).rejects.toThrow("Maintenance revision changed");
    });

    const editFront = (cardId: string) => updateCardLocally({
      workspaceId, cardId, input: { frontText: "edited" }, clientUpdatedAt: createdAt,
    }, input.indexedDbOpenRecoveryState);

    it("keeps pending edits across remote grades, tag maintenance and Undo", async () => {
      const tagged = { ...card, tags: ["removed"] };
      await putCard(workspaceId, tagged);
      await editFront(card.cardId);
      await updateCardLocally({
        workspaceId, cardId: card.cardId, input: { tagEdit: { baseline: tagged.tags, draft: [...tagged.tags, "local"] } },
        clientUpdatedAt: createdAt,
      }, input.indexedDbOpenRecoveryState);
      const graded = { ...card, reps: 1, dueAt: createdAt, metadata: { ...card.metadata, maintenanceRevision: 2 } };
      await putHotCard(graded, 43);
      const edited = await updateCardLocally({
        workspaceId, cardId: card.cardId, input: { backText: "updated" }, clientUpdatedAt: createdAt,
      }, input.indexedDbOpenRecoveryState);
      expect(edited.card).toMatchObject({ frontText: "edited", tags: ["local"], reps: 1, dueAt: createdAt });
      await deleteCardLocally({ workspaceId, cardId: card.cardId, clientUpdatedAt: createdAt }, input.indexedDbOpenRecoveryState);
      await putHotCard({ ...card, metadata: { ...card.metadata, maintenanceRevision: 3 } }, 44);
      expect(await loadCardById(workspaceId, card.cardId)).toBeNull();
    });

    it.each([
      ["suspend", "ignored"], ["suspend", "duplicate"], ["delete", "ignored"],
    ] as const)("rehydrates a personal hold behind the cursor after %s (%s)", async (action, status) => {
      const active = { ...hold, cardId: card.cardId };
      await applyHotSyncPage(workspaceId, [cardEntry(card), deferralEntry(active)], {
        owner: input, lastAppliedHotChangeId: 43, markHotStateHydrated: false,
      });
      if (action === "suspend") await editStatus(card.cardId, "suspended", "15");
      else await deleteCardLocally({ workspaceId, cardId: card.cardId, clientUpdatedAt: createdAt }, input.indexedDbOpenRecoveryState);
      const [pending] = await listOutboxRecords(workspaceId);
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        if (String(url).endsWith("/sync/push")) return createJsonResponse({ operations: [cardPushReceipt(pending.operation, status, 43)] });
        if (String(url).endsWith("/sync/bootstrap")) return createJsonResponse({
          mode: "pull", entries: JSON.parse(String(init?.body)).reviewDeferralsOnly ? [deferralEntry(active)] : [cardEntry(card)],
          hasMore: false, nextCursor: null, reviewDeferralsIncluded: true, bootstrapHotChangeId: 43, remoteIsEmpty: false,
        });
        return createJsonResponse({ changes: [], nextHotChangeId: 43, hasMore: false, reviewDeferralsIncluded: true });
      });
      await pushOutbox(input);
      if (action === "suspend") {
        expect(await loadCardById(workspaceId, card.cardId)).toMatchObject({ status: "active" });
        await expect(commitStudyAction(owner, grade)).rejects.toThrow("needs sync");
      }
      await pullHotChanges(input);
      expect(await loadCardById(workspaceId, card.cardId)).toMatchObject({ status: "active" });
      expect(await readHold(card.cardId)).toMatchObject(active);
      await expect(commitStudyAction(owner, grade)).rejects.toThrow("no longer due");
    });

    it.each([
      ["applied", "together"], ["duplicate", "together"], ["applied", "split"], ["duplicate", "split"],
      ["applied", "expired"], ["ignored", "expired"], ["duplicate", "expired"],
    ] as const)("protects a newer Later across reopen after a delayed %s suspension (%s)", async (status, pages) => {
      const split = pages !== "together";
      const revision = status === "ignored" ? 0 : 1;
      await putCard(workspaceId, otherCard);
      await applyHotSyncPage(workspaceId, [deferralEntry({ ...hold, cardId: card.cardId })], {
        owner: input, lastAppliedHotChangeId: 42, markHotStateHydrated: false,
      });
      await editStatus(card.cardId, "suspended", "15");
      const reactivated = {
        ...card, lastOperationId: "reactivation",
        metadata: revision === 0 ? card.metadata : { ...card.metadata, maintenanceRevision: revision },
      };
      const now = Date.now();
      const expired = {
        ...hold, cardId: card.cardId, maintenanceRevision: revision, lastOperationId: "old-remote-hold",
        clientUpdatedAt: new Date(now - 90_000).toISOString(), deferredUntil: new Date(now - 1000).toISOString(),
      };
      if (pages === "expired") {
        await applyHotSyncPage(workspaceId, [{ ...deferralEntry(expired), changeId: 43 }], {
          owner: input, lastAppliedHotChangeId: 43, markHotStateHydrated: false,
        });
      }
      const newer = {
        ...hold, cardId: card.cardId, maintenanceRevision: revision, clientUpdatedAt: new Date(now).toISOString(),
        deferredUntil: new Date(now + 60_000).toISOString(), lastOperationId: localHold.lastOperationId,
      };
      const latest = {
        position: 1, actionId: newer.lastOperationId, occurredAt: newer.clientUpdatedAt, previousDeferredUntil: null,
        payload: { version: 1, kind: "review_later", cardId: card.cardId, filter: tap.filter,
          maintenanceRevision: revision, fsrsLastReviewedAt: null, deferredUntil: newer.deferredUntil },
      } as const;
      const older = {
        position: 2, actionId: answer.attemptId, occurredAt: new Date(now - 1000).toISOString(), previousDeferredUntil: null,
        payload: { version: 1, kind: "practice_later", cardId: otherCard.cardId, filter: tap.filter,
          sessionId: answer.sessionId, delaySeconds: 30 },
      } as const;
      const study = {
        version: 1, stack: [latest, older], cancellations: [], nextCancellationSequenceId: 0, cancellationsHaveMore: false,
      } as const;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const body = JSON.parse(String(init?.body));
        if (String(url).endsWith("/sync/push")) {
          expect(body.operations[0].statusOnly).toBe(true);
          await applyHotSyncPage(workspaceId, [
            { ...cardEntry(reactivated), changeId: 44 }, ...(split ? [] : [{ ...deferralEntry(newer), changeId: 45 }]),
          ], {
            owner: input, lastAppliedHotChangeId: split ? 44 : 45, markHotStateHydrated: false,
            study: { generation: (await loadStudyState(input)).generation, final: !split, page: study },
          });
          return createJsonResponse({ operations: [cardPushReceipt(body.operations[0], status, 43)] });
        }
        if (String(url).endsWith("/sync/bootstrap")) {
          expect(body.reviewDeferralsOnly).toBe(true);
          return createJsonResponse({
            mode: "pull", entries: [deferralEntry(newer)], hasMore: false, nextCursor: null,
            reviewDeferralsIncluded: true, bootstrapHotChangeId: 45, remoteIsEmpty: false,
          });
        }
        expect(body.afterHotChangeId).toBe(split ? 44 : 45);
        const changes = split ? [{ ...deferralEntry(newer), changeId: 45 }] : [];
        return createJsonResponse({ changes, nextHotChangeId: 45, hasMore: false, reviewDeferralsIncluded: true, study });
      });
      await pushOutbox(input);
      const reopened = await loadCardById(workspaceId, card.cardId);
      expect(reopened).toEqual(reactivated);
      if (pages === "expired") expect(await readHold(card.cardId)).toMatchObject(expired);
      else if (split) expect(await readHold(card.cardId)).toBeUndefined();
      else expect(await readHold(card.cardId)).toMatchObject({ ...newer, lastSyncHotChangeId: 45 });
      const rating = { ...grade, card: reopened!, tappedAtMillis: now + 1000 };
      await expect(commitStudyAction(owner, rating)).rejects.toThrow(split ? "needs sync" : "no longer due");
      if (split) {
        await expect(commitStudyAction(owner, { ...tap, card: reopened!, kind: "review_later", tappedAtMillis: now, delaySeconds: 30 }))
          .rejects.toThrow("needs sync");
      }
      expect(topStudyAction(await loadStudyState(input), now)).toBeNull();
      await expect(commitStudyAction(owner, { kind: "undo", tappedAtMillis: now, targetActionId: older.actionId }))
        .rejects.toThrow("Undo target changed");
      expect(await listOutboxRecords(workspaceId)).toEqual([]);
      const unrelated = await commitStudyAction(owner, { ...rating, card: otherCard });
      const undo = await commitStudyAction(owner, {
        kind: "undo", tappedAtMillis: now + 2000, targetActionId: unrelated.entry.actionId,
      });
      expect(undo.top).toBeNull();
      await pullHotChanges(input);
      expect(await readHold(card.cardId)).toMatchObject(newer);
      expect(topStudyAction(await loadStudyState(input), now + 2000)).toEqual({ ...latest, position: 2 });
      await expect(commitStudyAction(owner, rating)).rejects.toThrow("no longer due");
    });

    function laterPage(row: ReviewDeferralPayload & { deferredUntil: string }) {
      return {
        version: 1, cancellations: [], nextCancellationSequenceId: 0, cancellationsHaveMore: false,
        stack: [{
          position: 1, actionId: row.lastOperationId, occurredAt: row.clientUpdatedAt, previousDeferredUntil: null,
          payload: { version: 1, kind: "review_later", cardId: row.cardId, filter: tap.filter,
            maintenanceRevision: row.maintenanceRevision, fsrsLastReviewedAt: row.fsrsLastReviewedAt, deferredUntil: row.deferredUntil },
        }],
      } as const;
    }

    async function prepareDelayedSuspension() {
      await editStatus(card.cardId, "suspended", "15");
      const [pending] = await listOutboxRecords(workspaceId);
      const now = Date.now();
      const reactivated = { ...card, lastOperationId: "reactivation", metadata: { ...card.metadata, maintenanceRevision: 1 } };
      const first = {
        ...hold, cardId: card.cardId, maintenanceRevision: 1, lastOperationId: answer.attemptId,
        clientUpdatedAt: new Date(now - 1000).toISOString(), deferredUntil: new Date(now + 30_000).toISOString(),
      };
      const second = {
        ...first, lastOperationId: localHold.lastOperationId, clientUpdatedAt: new Date(now).toISOString(),
        deferredUntil: new Date(now + 60_000).toISOString(),
      };
      const page = { owner: input, markHotStateHydrated: false, lastAppliedHotChangeId: 45 };
      const settle = () => settleOutboxBatch(workspaceId, new Map([[pending.operationId, {
        hotChangeId: 43, checkDeferredSnapshot: false,
      }]]), input, () => {});
      return { now, reactivated, first, second, page, settle };
    }

    async function hydrateReceiptCard(reactivated: Card, bootstrapHotChangeId: number): Promise<void> {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(createJsonResponse({
        mode: "pull", entries: [cardEntry(reactivated)], hasMore: false, nextCursor: null,
        reviewDeferralsIncluded: true, bootstrapHotChangeId, remoteIsEmpty: false,
      }));
      await recoverAcknowledgedHotWrites(input);
      expect(await loadCardById(workspaceId, card.cardId)).toEqual(reactivated);
    }

    it.each([
      "confirmed", "superseded", "stale page", "superseded after receipt", "external Later", "replaced during scan",
      "snapshot before receipt", "cancelled by backfill", "outside stack", "restored", "restored then external Later", "restored then newer action",
    ])(
      "requires the specific confirmed hold before receipt hydration releases Review (%s)", async (flow) => {
        const { now, reactivated, first, second, page, settle } = await prepareDelayedSuspension();
        const restored = flow.startsWith("restored");
        const initial = laterPage(first);
        const initialStack = restored ? [{
          ...initial.stack[0], position: 2, actionId: crypto.randomUUID(), occurredAt: new Date(now - 3000).toISOString(),
        }] : flow === "outside stack" ? [] : initial.stack;
        await applyHotSyncPage(workspaceId, [{ ...deferralEntry(first), changeId: 45 }], {
          ...page, study: { generation: 0, final: false, page: { ...initial, stack: initialStack } },
        });
        if (flow === "confirmed") {
          await applyHotSyncPage(workspaceId, [], {
            ...page, study: { generation: 1, final: false, page: initial },
          });
          expect((await loadStudyState(input)).generation).toBe(1);
        } else if (flow === "superseded" || flow === "stale page") {
          await applyHotSyncPage(workspaceId, [], {
            ...page, study: { generation: 1, final: false, page: laterPage(second) },
          });
        } else if (flow === "snapshot before receipt") {
          await applyHotSyncPage(workspaceId, [deferralEntry(first)], {
            ...page, advanceCursor: false, deferralGeneration: 0, reviewDeferralSnapshot: "complete",
          });
        }
        await settle();
        expect(topStudyAction(await loadStudyState(input), now)).toBeNull();
        if (flow === "stale page") {
          await expect(applyHotSyncPage(workspaceId, [deferralEntry(second)], {
            ...page, owner: { ...input, userId: "another-user" }, reviewDeferralSnapshot: "complete",
          })).rejects.toThrow(SyncCacheOwnerChangedError);
          await applyHotSyncPage(workspaceId, [deferralEntry({ ...hold, cardId: card.cardId })], {
            ...page, lastAppliedHotChangeId: 44, advanceCursor: false,
          });
          expect(await readHold(card.cardId)).toMatchObject(first);
        } else if (restored || flow === "outside stack") {
          expect((await loadStudyState(input)).stack).toEqual([]);
          await applyHotSyncPage(workspaceId, [deferralEntry(first)], {
            ...page, advanceCursor: false, deferralGeneration: 1, reviewDeferralSnapshot: "complete",
          });
        }
        if (restored) {
          const reopened = await loadStudyState(input);
          const stack = flow === "restored" ? initialStack : flow === "restored then external Later" ? []
            : [...laterPage(second).stack, { ...initialStack[0], position: 3 }];
          await applyHotSyncPage(workspaceId, [], {
            ...page, study: { generation: reopened.generation, final: false, page: { ...initial, stack } },
          });
        } else if (flow === "outside stack") {
          const stack = Array.from({ length: 20 }, (_, i) => ({
            position: i + 1, actionId: crypto.randomUUID(), occurredAt: second.clientUpdatedAt, previousDeferredUntil: null,
            payload: { version: 1, kind: "practice_later", cardId: otherCard.cardId, filter: tap.filter,
              sessionId: answer.sessionId, delaySeconds: 30 } as const,
          }));
          await applyHotSyncPage(workspaceId, [], {
            ...page, study: { generation: 1, final: false, page: { ...laterPage(second), stack } },
          });
        } else if (flow === "superseded after receipt" || flow === "external Later") {
          const newer = laterPage(second);
          await applyHotSyncPage(workspaceId, [], {
            ...page, study: { generation: 1, final: false, page: flow === "external Later" ? { ...newer, stack: [] } : newer },
          });
        } else if (flow === "cancelled by backfill") {
          expect((await loadStudyState(input)).awaitingCardHolds?.get(card.cardId)).toBe(first.lastOperationId);
          await applyProgressCancellations(input, 0, {
            ...initial, stack: [], nextCancellationSequenceId: 1,
            cancellations: [{ sequenceId: 1, actionId: first.lastOperationId, kind: "review_later" }],
          }, () => {});
        } else if (flow === "replaced during scan") {
          await applyHotSyncPage(workspaceId, [deferralEntry(second)], {
            ...page, lastAppliedHotChangeId: 46, advanceCursor: false, deferralGeneration: 1,
          });
        }
        await hydrateReceiptCard(reactivated, 46);
        const rating = { ...grade, card: reactivated, tappedAtMillis: now + 31_000 };
        if (flow === "confirmed" || flow === "snapshot before receipt" || flow === "outside stack" || flow === "restored") {
          await expect(commitStudyAction(owner, { ...rating, tappedAtMillis: now })).rejects.toThrow("no longer due");
          await commitStudyAction(owner, rating);
          return;
        }
        await expect(commitStudyAction(owner, rating)).rejects.toThrow("needs sync");
        await expect(commitStudyAction(owner, { ...rating, kind: "review_later", delaySeconds: 30 })).rejects.toThrow("needs sync");
        await applyHotSyncPage(workspaceId, [deferralEntry(second)], {
          ...page, lastAppliedHotChangeId: 46, advanceCursor: false, deferralGeneration: 1, reviewDeferralSnapshot: "complete",
        });
        await expect(commitStudyAction(owner, rating)).rejects.toThrow("no longer due");
        await commitStudyAction(owner, { ...rating, tappedAtMillis: now + 60_000 });
      },
    );

    it.each(["same Later", "newer Later", "missing Later"])(
      "checks the surviving hold when backfill cancels Practice before a delayed receipt (%s)", async (flow) => {
        const { now, reactivated, first, second, page, settle } = await prepareDelayedSuspension();
        const initial = laterPage(first);
        const practice = {
          position: 1, actionId: crypto.randomUUID(), occurredAt: second.clientUpdatedAt, previousDeferredUntil: null,
          payload: { version: 1, kind: "practice_later", cardId: otherCard.cardId, filter: tap.filter,
            sessionId: answer.sessionId, delaySeconds: 30 },
        } as const;
        const older = { ...initial.stack[0], position: 2 };
        await applyHotSyncPage(workspaceId, [{ ...deferralEntry(first), changeId: 45 }], {
          ...page, study: { generation: 0, final: false, page: { ...initial, stack: [practice, older] } },
        });
        const stack = flow === "missing Later" ? [] : flow === "same Later" ? [older] : [
          { ...laterPage(second).stack[0], previousDeferredUntil: first.deferredUntil }, { ...older, position: 3 },
        ];
        const backfill = {
          ...initial, stack, nextCancellationSequenceId: 1,
          cancellations: [{ sequenceId: 1, actionId: practice.actionId, kind: "practice_later" } as const],
        };
        expect(await applyProgressCancellations(input, 0, backfill, () => {})).toBe(1);
        await settle();
        await hydrateReceiptCard(reactivated, 46);
        const rating = { ...grade, card: reactivated, tappedAtMillis: now + 31_000 };
        if (flow === "same Later") {
          await expect(commitStudyAction(owner, { ...rating, tappedAtMillis: now })).rejects.toThrow("no longer due");
          await commitStudyAction(owner, rating);
          return;
        }
        await expect(commitStudyAction(owner, rating)).rejects.toThrow("needs sync");
        await applyHotSyncPage(workspaceId, [{ ...deferralEntry(second), changeId: 46 }], {
          ...page, lastAppliedHotChangeId: 46, study: { generation: 2, final: true, page: { ...backfill, cancellations: [] } },
        });
        await expect(commitStudyAction(owner, rating)).rejects.toThrow("no longer due");
        await commitStudyAction(owner, { ...rating, tappedAtMillis: now + 60_000 });
      },
    );

    it("keeps a restored legacy hold through Practice Undo after backfill empties the confirmed stack", async () => {
      const { now, reactivated, first, second: restored, page, settle } = await prepareDelayedSuspension();
      const initial = laterPage(first);
      await applyHotSyncPage(workspaceId, [{ ...deferralEntry(first), changeId: 45 }], {
        ...page, study: { generation: 0, final: false, page: {
          ...initial, stack: [{ ...initial.stack[0], previousDeferredUntil: restored.deferredUntil }],
        } },
      });
      await settle();
      const empty = { ...initial, stack: [], nextCancellationSequenceId: 1 };
      await applyProgressCancellations(input, 0, {
        ...empty, cancellations: [{ sequenceId: 1, actionId: first.lastOperationId, kind: "review_later" }],
      }, () => {});
      await applyHotSyncPage(workspaceId, [], {
        ...page, study: { generation: 2, final: false, page: empty },
      });
      const refreshed = await loadStudyState(input);
      expect(refreshed.confirmedReviewActionByCard?.size).toBe(0);
      await applyHotSyncPage(workspaceId, [], {
        ...page, study: { generation: refreshed.generation, final: false, page: empty },
      });
      expect((await loadStudyState(input)).generation).toBe(refreshed.generation);
      await applyHotSyncPage(workspaceId, [deferralEntry(restored)], {
        ...page, lastAppliedHotChangeId: 46, advanceCursor: false, deferralGeneration: 1, reviewDeferralSnapshot: "complete",
      });
      await applyProgressCancellations(input, 1, {
        ...empty, nextCancellationSequenceId: 2,
        cancellations: [{ sequenceId: 2, actionId: crypto.randomUUID(), kind: "practice_later" }],
      }, () => {});
      await hydrateReceiptCard(reactivated, 47);
      const rating = { ...grade, card: reactivated, tappedAtMillis: Date.parse(restored.deferredUntil) };
      await expect(commitStudyAction(owner, { ...rating, tappedAtMillis: now })).rejects.toThrow("no longer due");
      await commitStudyAction(owner, rating);
    });

    it.each([
      "cancelled", "cancelled at same deadline", "cancellation pending", "cancellation pending over legacy hold",
      "repeated Undo over legacy hold", "Practice Undo over legacy hold",
      "exact match", "exact match with cancellation pending", "replacement", "missing", "restored",
    ].flatMap((flow) => [["hot pull", flow], ["backfill", flow]]))(
      "checks a snapshot hold before card-only receipt hydration (%s, %s)", async (source, flow) => {
        const { now, reactivated, first, second, page, settle } = await prepareDelayedSuspension();
        const original = { ...first, deferredUntil: second.deferredUntil };
        const intervening = {
          ...second, deferredUntil: flow === "cancelled at same deadline" || flow === "restored" ? second.deferredUntil : first.deferredUntil,
        };
        const exactMatch = flow.startsWith("exact match");
        const legacy = flow.endsWith("over legacy hold");
        const originalPage = laterPage(original);
        const initial = legacy ? { ...originalPage, stack: [] } : originalPage;
        await applyHotSyncPage(workspaceId, [{ ...deferralEntry(original), changeId: 45 }], {
          ...page, study: { generation: 0, final: false, page: initial },
        });
        expect((await loadStudyState(input)).stack).toEqual([]);
        await settle();
        await applyHotSyncPage(workspaceId, [deferralEntry(intervening)], {
          ...page, lastAppliedHotChangeId: 46, advanceCursor: false, deferralGeneration: 1, reviewDeferralSnapshot: "complete",
        });
        const survivors = initial.stack.map((entry) => ({ ...entry, position: 2 }));
        const latest = { ...laterPage(intervening).stack[0], previousDeferredUntil: original.deferredUntil };
        const cancelled = { sequenceId: 1, actionId: intervening.lastOperationId, kind: "review_later" } as const;
        const replacement = { ...latest, actionId: crypto.randomUUID(), payload: { ...latest.payload, deferredUntil: second.deferredUntil } };
        const stack = flow === "missing" ? [] : flow === "replacement" ? [replacement, ...survivors]
          : exactMatch ? [latest, ...survivors] : survivors;
        // Each Undo writes a fresh hold ID. The cancellation rows name Later B and A, never the restore.
        const pageCancellations = flow === "repeated Undo over legacy hold"
          ? [1, 2].map((sequenceId) => ({ ...cancelled, sequenceId, actionId: crypto.randomUUID() }))
          : flow === "Practice Undo over legacy hold" ? [{ ...cancelled, kind: "practice_later" as const, actionId: crypto.randomUUID() }]
          : [flow.startsWith("cancelled") ? cancelled : { ...cancelled, actionId: crypto.randomUUID() }];
        const partial = {
          ...initial, stack, cancellations: pageCancellations,
          nextCancellationSequenceId: pageCancellations.length, cancellationsHaveMore: flow.includes("cancellation pending"),
        };
        if (source === "backfill") {
          expect(await applyProgressCancellations(input, 0, partial, () => {})).toBe(pageCancellations.length);
        } else {
          await applyHotSyncPage(workspaceId, [], {
            ...page, study: { generation: 1, final: false, page: partial },
          });
        }
        const reopened = await loadStudyState(input);
        const verified = exactMatch || flow === "restored" || flow === "Practice Undo over legacy hold";
        expect(reopened.cursor).toBe(pageCancellations.length);
        expect(reopened.recoveryCardIds).toContain(card.cardId);
        expect(reopened.awaitingCardHolds?.get(card.cardId)).toBe(verified ? intervening.lastOperationId : undefined);
        await hydrateReceiptCard(reactivated, 47);
        const rating = { ...grade, card: reactivated, tappedAtMillis: now + 31_000 };
        if (verified) {
          await expect(commitStudyAction(owner, { ...rating, tappedAtMillis: now })).rejects.toThrow("no longer due");
          await commitStudyAction(owner, { ...rating, tappedAtMillis: Date.parse(intervening.deferredUntil) });
          return;
        }
        await expect(commitStudyAction(owner, rating)).rejects.toThrow("needs sync");
        const restored = { ...original, lastOperationId: crypto.randomUUID(), clientUpdatedAt: new Date(now + 1000).toISOString() };
        const final = {
          ...initial, stack: survivors, cancellations: partial.cancellationsHaveMore ? [{ ...cancelled, sequenceId: 2 }] : [],
          nextCancellationSequenceId: partial.cancellationsHaveMore ? 2 : pageCancellations.length,
        };
        await applyHotSyncPage(workspaceId, [{ ...deferralEntry(restored), changeId: 47 }], {
          ...page, lastAppliedHotChangeId: 47, study: { generation: 2, final: true, page: final },
        });
        expect(await readHold(card.cardId)).toMatchObject(restored);
        await expect(commitStudyAction(owner, rating)).rejects.toThrow("no longer due");
        await commitStudyAction(owner, { ...rating, tappedAtMillis: now + 60_000 });
      },
    );

    it.each(["same basis", "new basis", "card first", "second conflict"])(
      "rejects a private scan overtaken by a partial study pull (%s)", async (flow) => {
        const { now, reactivated, first, second: replacement, page, settle } = await prepareDelayedSuspension();
        const second = { ...replacement, maintenanceRevision: flow === "new basis" ? 2 : 1 };
        await applyHotSyncPage(workspaceId, [{ ...deferralEntry(first), changeId: 45 }], {
          ...page, study: { generation: 0, final: false, page: laterPage(first) },
        });
        await settle();
        const rating = { ...grade, card: reactivated, tappedAtMillis: now + 31_000 };
        const cursors: Array<string | null> = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
          const body = JSON.parse(String(init?.body));
          const response = {
            mode: "pull", hasMore: false, nextCursor: null, reviewDeferralsIncluded: true,
            bootstrapHotChangeId: 46, remoteIsEmpty: false,
          };
          if (!body.reviewDeferralsOnly) return createJsonResponse({ ...response, entries: [cardEntry(reactivated)] });
          cursors.push(body.cursor);
          if (cursors.length === 1) return createJsonResponse({
            ...response, entries: [deferralEntry(first)], hasMore: true, nextCursor: "next",
          });
          if (body.cursor === "next") {
            await applyHotSyncPage(workspaceId, [], {
              ...page, study: { generation: 1, final: false, page: laterPage(second) },
            });
            if (flow === "card first") await recoverAcknowledgedHotWrites(input);
            return createJsonResponse({ ...response, entries: [] });
          }
          expect(await hasReviewDeferralSnapshot(workspaceId, input)).toBe(false);
          await recoverAcknowledgedHotWrites(input);
          await expect(commitStudyAction(owner, rating)).rejects.toThrow("needs sync");
          if (flow === "second conflict") await applyHotSyncPage(workspaceId, [], {
            ...page, study: { generation: 2, final: false, page: { ...laterPage(second), stack: [] } },
          });
          return createJsonResponse({ ...response, bootstrapHotChangeId: 47, entries: [deferralEntry(second)] });
        });
        if (flow === "second conflict") {
          await expect(ensureReviewDeferralSnapshot(input)).rejects.toThrow("superseded");
          expect(await hasReviewDeferralSnapshot(workspaceId, input)).toBe(false);
          expect(await readHold(card.cardId)).toMatchObject(first);
          await expect(commitStudyAction(owner, rating)).rejects.toThrow("needs sync");
        } else {
          expect(await ensureReviewDeferralSnapshot(input)).toBe("hydrated");
          expect(await readHold(card.cardId)).toMatchObject(second);
          if (flow === "new basis") {
            await expect(commitStudyAction(owner, rating)).rejects.toThrow("needs sync");
            const updated = { ...reactivated, metadata: { ...card.metadata, maintenanceRevision: 2 } };
            await applyHotSyncPage(workspaceId, [cardEntry(updated)], { ...page, lastAppliedHotChangeId: 47 });
          }
          const current = { ...rating, card: (await loadCardById(workspaceId, card.cardId))! };
          await expect(commitStudyAction(owner, current)).rejects.toThrow("no longer due");
          await commitStudyAction(owner, { ...current, tappedAtMillis: now + 60_000 });
        }
        expect(cursors).toEqual([null, "next", null]);
      },
    );

    it.each(["private", "incremental", "bootstrap", "together", "receipt hydration", "paged pull", "expires"])(
      "waits for the card revision that can honor a remote Later (%s)", async (flow) => {
        await editStatus(card.cardId, "suspended", "15");
        await editStatus(card.cardId, "active", "16");
        const reactivated = { ...card, lastOperationId: "reactivation", metadata: { ...card.metadata, maintenanceRevision: 1 } };
        const now = Date.now();
        const active = {
          ...hold, cardId: card.cardId, maintenanceRevision: 1, lastOperationId: localHold.lastOperationId,
          deferredUntil: new Date(now + 60_000).toISOString(),
        };
        const rating = { ...grade, tappedAtMillis: now };
        const later = { ...tap, kind: "review_later", delaySeconds: 30, tappedAtMillis: now } as const;
        const page = { owner: input, markHotStateHydrated: false, lastAppliedHotChangeId: 45 };
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
          const body = JSON.parse(String(init?.body));
          if (String(url).endsWith("/sync/push")) return createJsonResponse({
            operations: body.operations.map((op: SyncPushOperation, i: number) => cardPushReceipt(op, "applied", 43 + i)),
          });
          return createJsonResponse({
            mode: "pull", entries: [cardEntry(reactivated)], hasMore: false, nextCursor: null,
            reviewDeferralsIncluded: true, bootstrapHotChangeId: 46, remoteIsEmpty: false,
          });
        });
        await pushOutbox(input);
        await expect(commitStudyAction(owner, rating)).rejects.toThrow("needs sync");
        if (["private", "bootstrap", "paged pull", "expires"].includes(flow)) {
          const scan = { ...page, deferralGeneration: 1 };
          await applyHotSyncPage(workspaceId, [deferralEntry(active)], { ...scan, advanceCursor: false });
          await expect(commitStudyAction(owner, later)).rejects.toThrow("needs sync");
          await applyHotSyncPage(workspaceId, [], {
            ...scan, reviewDeferralSnapshot: "complete", markHotStateHydrated: flow === "bootstrap",
            ...(flow === "bootstrap" ? {} : { advanceCursor: false }),
          });
        } else {
          await applyHotSyncPage(workspaceId, [
            ...(flow === "together" ? [{ ...cardEntry(reactivated), changeId: 44 }] : []),
            { ...deferralEntry(active), changeId: 45 },
          ], page);
        }
        expect(await readHold(card.cardId)).toMatchObject(active);
        if (flow !== "together") {
          await expect(commitStudyAction(owner, rating)).rejects.toThrow("needs sync");
          await expect(commitStudyAction(owner, later)).rejects.toThrow("needs sync");
          if (flow === "receipt hydration") await recoverAcknowledgedHotWrites(input);
          else if (flow === "paged pull" || flow === "expires") {
            const study = laterPage({ ...active, clientUpdatedAt: new Date(now).toISOString() });
            await applyHotSyncPage(workspaceId, [{ ...cardEntry(reactivated), changeId: 46 }], {
              ...page, lastAppliedHotChangeId: 46, study: { generation: 0, page: study, final: false },
            });
            const clock = vi.spyOn(Date, "now").mockReturnValue(flow === "expires" ? now + 60_000 : now);
            try {
              expect(topStudyAction(await loadStudyState(input), Date.now())).toBeNull();
              const final = await applyHotSyncPage(workspaceId, [], {
                ...page, lastAppliedHotChangeId: 46, study: { generation: 1, page: study, final: true },
              });
              expect(final.didChangeStudy).toBe(true);
              expect(final.changedDeferralCardIds).toEqual([card.cardId]);
              expect(topStudyAction(await loadStudyState(input), Date.now())).toEqual(study.stack[0]);
              const replay = await applyHotSyncPage(workspaceId, [], {
                ...page, lastAppliedHotChangeId: 46, study: { generation: 1, page: study, final: true },
              });
              expect(replay.didChangeStudy).toBe(false);
              if (flow === "expires") {
                await commitStudyAction(owner, { ...rating, card: reactivated, tappedAtMillis: Date.now() });
                return;
              }
            } finally {
              clock.mockRestore();
            }
          } else await applyHotSyncPage(workspaceId, [{ ...cardEntry(reactivated), changeId: 46 }], {
            ...page, lastAppliedHotChangeId: 46,
          });
        }
        expect(await loadCardById(workspaceId, card.cardId)).toEqual(reactivated);
        await expect(commitStudyAction(owner, { ...rating, card: reactivated })).rejects.toThrow("no longer due");
        await expect(commitStudyAction(owner, { ...later, card: reactivated })).rejects.toThrow("no longer due");
      },
    );

    it.each(["missing", "tombstoned"])("allows Review after a complete snapshot with a %s hold", async (row) => {
      await editStatus(card.cardId, "suspended", "15");
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const body = JSON.parse(String(init?.body));
        if (String(url).endsWith("/sync/push")) {
          await applyHotSyncPage(workspaceId, [{ ...cardEntry(card), changeId: 44 }], {
            owner: input, lastAppliedHotChangeId: 44, markHotStateHydrated: false,
          });
          return createJsonResponse({ operations: [cardPushReceipt(body.operations[0], "applied", 43)] });
        }
        expect(body.reviewDeferralsOnly).toBe(true);
        const cleared = { ...hold, cardId: card.cardId, deferredUntil: null, deletedAt: createdAt };
        return createJsonResponse({
          mode: "pull", entries: row === "missing" ? [] : [deferralEntry(cleared)], hasMore: false, nextCursor: null,
          reviewDeferralsIncluded: true, bootstrapHotChangeId: 44, remoteIsEmpty: false,
        });
      });
      await pushOutbox(input);
      await expect(commitStudyAction(owner, grade)).rejects.toThrow("needs sync");
      expect(await ensureReviewDeferralSnapshot(input)).toBe("hydrated");
      const rated = await commitStudyAction(owner, grade);
      await commitStudyAction(owner, { kind: "undo", tappedAtMillis: tap.tappedAtMillis, targetActionId: rated.entry.actionId });
    });

    it.each(["deferrals", "full", "ignored"])("restarts a paged scan after a lost suspension (%s)", async (scan) => {
      const active = { ...hold, cardId: card.cardId };
      await applyHotSyncPage(workspaceId, [cardEntry(card), deferralEntry(active)], {
        owner: input, lastAppliedHotChangeId: 43, markHotStateHydrated: false,
        reviewDeferralSnapshot: scan === "full" ? "complete" : "unsupported",
      });
      await updateCardLocally({
        workspaceId, cardId: card.cardId, input: { frontText: "edited", status: "suspended" }, clientUpdatedAt: createdAt,
      }, input.indexedDbOpenRecoveryState);
      const [pending] = await listOutboxRecords(workspaceId);
      const canonical = scan === "ignored" ? card : { ...card, frontText: "edited", lastOperationId: pending.operationId };
      const cursors: Array<string | null> = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        if (String(url).endsWith("/sync/push")) return createJsonResponse({
          operations: [cardPushReceipt(pending.operation, scan === "ignored" ? "ignored" : "applied", 44)],
        });
        const { cursor } = JSON.parse(String(init?.body));
        cursors.push(cursor);
        if (cursor !== null) {
          expect(await readHold(card.cardId)).toBeUndefined();
          await pushOutbox(input);
          expect(await hasReviewDeferralSnapshot(workspaceId, input)).toBe(false);
        }
        const hasMore = cursors.length === 1;
        const entries = cursor === null ? [deferralEntry(active)] : [];
        return createJsonResponse({
          mode: "pull", entries, hasMore, nextCursor: hasMore ? "next" : null, reviewDeferralsIncluded: true,
          bootstrapHotChangeId: cursors.length > 2 ? 44 : 43, remoteIsEmpty: false,
        });
      });
      if (scan === "full") await rebootstrapHotState(input);
      else await ensureReviewDeferralSnapshot(input);
      expect(cursors).toEqual([null, "next", null]);
      expect(await hasReviewDeferralSnapshot(workspaceId, input)).toBe(true);
      const restored = {
        actionId: answer.attemptId, position: 1, occurredAt: new Date().toISOString(), previousDeferredUntil: null,
        payload: { version: 1, kind: "practice_later", cardId: card.cardId, filter: tap.filter, sessionId: answer.sessionId, delaySeconds: 30 },
      } as const;
      await applyHotSyncPage(workspaceId, [], {
        owner: input, lastAppliedHotChangeId: 43, markHotStateHydrated: false,
        study: { generation: (await loadStudyState(input)).generation, final: true, page: {
          version: 1, stack: [restored], cancellations: [], nextCancellationSequenceId: 0, cancellationsHaveMore: false,
        } },
      });
      const edited = await updateCardLocally({
        workspaceId, cardId: card.cardId, input: { frontText: "second edit" }, clientUpdatedAt: localHold.clientUpdatedAt,
      }, input.indexedDbOpenRecoveryState);
      expect(edited.card.status).toBe("suspended");
      await putHotCard(canonical, 45);
      expect(await loadCardById(workspaceId, card.cardId)).toMatchObject({ status: "active", frontText: "second edit" });
      expect(topStudyAction(await loadStudyState(input), Date.now())).toEqual(restored);
      expect(await readHold(card.cardId)).toMatchObject(active);
      await expect(commitStudyAction(owner, grade)).rejects.toThrow("no longer due");
    });

    it("keeps a grade and its edit queued after a lost reply and legacy envelope split", async () => {
      await putCard(workspaceId, otherCard);
      await commitStudyAction(owner, grade);
      await editFront(card.cardId);
      await editFront(otherCard.cardId);
      const original = (await listOutboxRecords(workspaceId)).map((row) => row.operation);
      expect(original[1]).toMatchObject({ contentOnly: true, payload: { reps: 0, dueAt: null } });
      const accepted: Array<SyncPushOperation> = [];
      const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockImplementation(async (_url, init) => {
          const { operations } = JSON.parse(String(init?.body)) as { operations: Array<SyncPushOperation> };
          if (operations.some((op) => op.entityType === "study_action")) {
            return Response.json({ code: "SYNC_INVALID_INPUT", error: "unsupported" }, { status: 400 });
          }
          accepted.push(...operations);
          return createJsonResponse({ operations: operations.map((op) => cardPushReceipt(op, "applied", 43)) });
        });
      await expect(pushOutbox(input)).rejects.toMatchObject({ statusCode: 503 });
      await expect(pushOutbox(input)).rejects.toThrow("unsupported");
      expect(accepted).toEqual([original[2]]);
      expect((await listOutboxRecords(workspaceId)).map((row) => row.operation)).toEqual(original.slice(0, 2));
      fetch.mockResolvedValueOnce(createJsonResponse({ operations: original.slice(0, 2).map((op) => cardPushReceipt(op, "duplicate", 44)) }));
      await pushOutbox(input);
      expect(await listOutboxRecords(workspaceId)).toHaveLength(0);
    });

    it("checks support again for a separate edit batch after a grade receipt and downgrade", async () => {
      const accepted: Array<string> = [];
      let supported = false;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        if (String(url).endsWith("/sync/pull")) return createJsonResponse({
          changes: [], nextHotChangeId: 42, hasMore: false, reviewDeferralsIncluded: true,
          study: supported ? { version: 1, stack: [], cancellations: [], nextCancellationSequenceId: 0, cancellationsHaveMore: false } : undefined,
        });
        const { operations } = JSON.parse(String(init?.body)) as { operations: Array<SyncPushOperation> };
        for (const op of operations) if (op.entityType === "card") accepted.push(op.entityId);
        return createJsonResponse({ operations: operations.map((op) => cardPushReceipt(op, "applied", 43)) });
      });
      await commitStudyAction(owner, grade);
      await pushOutbox(input);
      await editFront(card.cardId);
      await putCard(workspaceId, otherCard);
      await editFront(otherCard.cardId);
      await expect(pushOutbox(input)).rejects.toThrow("Study sync unavailable");
      expect(accepted).toEqual([otherCard.cardId]);
      supported = true;
      await pushOutbox(input);
      expect(accepted).toEqual([otherCard.cardId, card.cardId]);
    });

    it("keeps a failed Undo ahead of other cards through split groups and the next batch", async () => {
      const third = { ...card, cardId: "668b12f1-59ec-4814-857b-ecbab4d1f6c2" };
      const independent = { ...card, cardId: "b5a55cc3-e03b-42ba-9714-91d1db9cd482" };
      for (const row of [otherCard, third, independent]) await putCard(workspaceId, row);
      const first = await commitStudyAction(owner, practiceLater);
      const last = await commitStudyAction(owner, { ...practiceLater, card: otherCard });
      const undo = { kind: "undo", tappedAtMillis: tap.tappedAtMillis } as const;
      await commitStudyAction(owner, { ...undo, targetActionId: last.entry.actionId });
      await commitStudyAction(owner, { ...undo, targetActionId: first.entry.actionId });
      for (let i = 0; i < 96; i += 1) await editFront(independent.cardId);
      const later = await commitStudyAction(owner, { ...practiceLater, card: third });
      await editFront(independent.cardId);
      const accepted: Array<SyncPushOperation> = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        const { operations } = JSON.parse(String(init?.body)) as { operations: Array<SyncPushOperation> };
        if (operations.some((op) => op.entityType === "study_undo" && op.entityId === last.entry.actionId)) {
          return Response.json({ code: "SYNC_INVALID_INPUT", error: "invalid undo" }, { status: 400 });
        }
        accepted.push(...operations);
        return createJsonResponse({ operations: operations.map((op) => cardPushReceipt(op, "applied", op.entityType === "card" ? 43 : null)) });
      });
      await expect(pushOutbox(input)).rejects.toThrow("invalid undo");
      expect(accepted.filter((op) => op.entityType === "card")).toHaveLength(97);
      expect((await listOutboxRecords(workspaceId)).map((row) => row.operation.entityId))
        .toEqual([last.entry.actionId, first.entry.actionId, later.entry.actionId]);
    });

    it.each(["practice_answer", "study_action"])("isolates malformed %s without splitting unresolved dependencies", async (bad) => {
      await putCard(workspaceId, otherCard);
      await queueAnswer(answer.attemptId);
      const first = await commitStudyAction(owner, practiceLater);
      await commitStudyAction(owner, { kind: "undo", tappedAtMillis: tap.tappedAtMillis, targetActionId: first.entry.actionId });
      await editFront(card.cardId);
      if (bad === "study_action") {
        await commitStudyAction(owner, grade);
        await editFront(card.cardId);
      }
      await updateCardLocally({
        workspaceId, cardId: otherCard.cardId, input: { frontText: "independent" }, clientUpdatedAt: createdAt,
      }, input.indexedDbOpenRecoveryState);
      const accepted: Array<string> = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        if (String(url).endsWith("/sync/bootstrap")) return createJsonResponse({
          mode: "pull", entries: [], hasMore: false, nextCursor: null, reviewDeferralsIncluded: true,
          bootstrapHotChangeId: 42, remoteIsEmpty: false,
        });
        const { operations } = JSON.parse(String(init?.body)) as { operations: Array<SyncPushOperation> };
        if (operations.some((op) => op.entityType === bad)) {
          return Response.json({ code: "SYNC_INVALID_INPUT", error: "malformed" }, { status: 400 });
        }
        accepted.push(...operations.map((op) => op.entityType));
        return createJsonResponse({ operations: operations.map((op) => cardPushReceipt(op, "applied", op.entityType === "card" ? 43 : null)) });
      });
      if (bad === "study_action") await expect(pushOutbox(input)).rejects.toThrow("malformed");
      else await pushOutbox(input);
      expect(accepted).toEqual(bad === "study_action" ? ["practice_answer", "card", "card"] : ["study_action", "study_undo", "card", "card"]);
      expect((await listOutboxRecords(workspaceId)).map((row) => row.operation.entityType))
        .toEqual(bad === "study_action" ? ["study_action", "study_undo", "study_action", "card"] : ["practice_answer"]);
    });

    it.each(["mixed", "delete"])("keeps later snapshots behind a blocked %s write after Practice", async (action) => {
      await putCard(workspaceId, otherCard);
      const first = await commitStudyAction(owner, practiceLater);
      await editFront(card.cardId);
      if (action === "mixed") {
        await updateCardLocally({
          workspaceId, cardId: card.cardId, input: { frontText: "mixed", status: "suspended" }, clientUpdatedAt: createdAt,
        }, input.indexedDbOpenRecoveryState);
      } else {
        await deleteCardLocally({ workspaceId, cardId: card.cardId, clientUpdatedAt: createdAt }, input.indexedDbOpenRecoveryState);
        await putCard(workspaceId, card);
      }
      await editFront(card.cardId);
      await commitStudyAction(owner, { ...practiceLater, card: otherCard });
      await editFront(otherCard.cardId);
      const queued = (await listOutboxRecords(workspaceId)).map((row) => row.operation);
      const accepted: Array<SyncPushOperation> = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        const { operations } = JSON.parse(String(init?.body)) as { operations: Array<SyncPushOperation> };
        if (operations.some((op) => op.operationId === first.entry.actionId)) {
          return Response.json({ code: "SYNC_INVALID_INPUT", error: "malformed" }, { status: 400 });
        }
        accepted.push(...operations);
        return createJsonResponse({ operations: operations.map((op) => cardPushReceipt(op, "applied", 43)) });
      });
      await expect(pushOutbox(input)).rejects.toThrow("malformed");
      expect(accepted).toEqual([queued[1], queued[5]]);
      expect((await listOutboxRecords(workspaceId)).map((row) => row.operation)).toEqual([queued[0], ...queued.slice(2, 5)]);
    });

    it("keeps raw answers, same-timestamp dependencies and independent cancellation pages across sync", async () => {
      const first = await commitStudyAction(owner, grade);
      const undo = { kind: "undo", tappedAtMillis: tap.tappedAtMillis, targetActionId: first.entry.actionId } as const;
      expect((await commitStudyAction(owner, undo)).card).toEqual(card);
      const later = await commitStudyAction(owner, { ...tap, kind: "review_later", delaySeconds: 100 });
      expect((await readHold(card.cardId))?.activeUntilMillis).toBe(tap.tappedAtMillis + 100000);
      const practice = { ...tap, sessionId: answer.sessionId, delaySeconds: 5 };
      const attempt = await commitStudyAction(owner, { ...practice, kind: "practice_rating", rating: 0, timeZone: "UTC", shownEarly: false });
      const last = await commitStudyAction(owner, { ...practice, kind: "practice_later" });
      await expect(commitStudyAction(owner, undo)).rejects.toThrow("Undo target changed");
      expect((await commitStudyAction(owner, { ...undo, targetActionId: last.entry.actionId })).top?.actionId).toBe(attempt.entry.actionId);
      const pending = await listOutboxRecords(workspaceId);
      expect(pending).toHaveLength(6);
      expect(pending.map(({ operation }) => "dependsOnOperationId" in operation && operation.dependsOnOperationId))
        .toEqual([null, ...pending.slice(0, -1).map((row) => row.operationId)]);
      expect(await loadReviewEventsForSql(workspaceId)).toMatchObject([{
        reviewEventId: first.entry.actionId, clientEventId: first.entry.actionId,
      }]);
      const cursors: Array<number> = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const body = JSON.parse(String(init?.body));
        if (String(url).endsWith("/sync/push")) {
          expect(body.operations).toEqual(pending.map((row) => row.operation));
          return createJsonResponse({ operations: body.operations.map((op: SyncPushOperation) => cardPushReceipt(op, "duplicate", null)) });
        }
        const cursor = body.study.afterCancellationSequenceId;
        cursors.push(cursor);
        const entry = cursor === 0 ? first.entry : last.entry;
        const sequenceId = cursor === 0 ? 11 : 17;
        return createJsonResponse({
          changes: [], nextHotChangeId: 42, hasMore: false, reviewDeferralsIncluded: true,
          study: {
            version: 1, stack: [{ ...attempt.entry, position: 2 }, { ...later.entry, position: 3 }],
            cancellations: [{ actionId: entry.actionId, kind: entry.payload.kind, sequenceId }],
            nextCancellationSequenceId: sequenceId, cancellationsHaveMore: cursor === 0,
          },
        });
      });
      await pushOutbox(input);
      await pullHotChanges(input);
      expect(cursors).toEqual([0, 11]);
      expect((await cancellations()).map((row) => row.sequenceId).sort()).toEqual([11, 17]);
      expect((await loadStudyState(input)).cursor).toBe(17);
      await expect(pullHotChanges(input)).rejects.toThrow("sequence order");
      expect((await loadStudyState(input)).cursor).toBe(17);
      expect(await listOutboxRecords(workspaceId)).toEqual([]);
    });

    it("retries the original operation when a receipt is missing, without replaying an independent rejection", async () => {
      const first = await commitStudyAction(owner, grade);
      const other = { ...card, cardId: "ba9f1fb4-f27f-4606-9450-eb0932b99b80" };
      await putCard(workspaceId, other);
      await commitStudyAction(owner, { ...tap, card: other, kind: "practice_later", sessionId: answer.sessionId, delaySeconds: 30 });
      const batches: Array<Array<SyncPushOperation>> = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        const { operations } = JSON.parse(String(init?.body));
        batches.push(operations);
        return createJsonResponse({ operations: batches.length === 1
          ? [{ ...cardPushReceipt(operations[1], "applied", null), status: "rejected", error: "deleted" }]
          : [cardPushReceipt(operations[0], "duplicate", 43)] });
      });
      await expect(pushOutbox(input)).rejects.toThrow("missing receipt");
      expect(await listOutboxRecords(workspaceId)).toMatchObject([{ operationId: first.entry.actionId }]);
      await pushOutbox(input);
      expect(batches[1]).toEqual([batches[0][0]]);
      expect(await listOutboxRecords(workspaceId)).toEqual([]);
      const state = await loadStudyState(input);
      expect(state.needsBootstrap).toBe(true);
      expect(topStudyAction(state, tap.tappedAtMillis)?.actionId).toBe(first.entry.actionId);
      const restored = await commitStudyAction(owner, {
        kind: "undo", tappedAtMillis: tap.tappedAtMillis, targetActionId: first.entry.actionId,
      });
      await commitStudyAction(owner, { ...grade, card: restored.card });
    });

    it("keeps a later independent tap usable without skipping a refused Undo to reach an older target", async () => {
      await putCard(workspaceId, otherCard);
      const older = await commitStudyAction(owner, { ...practiceLater, card: otherCard });
      const refused = await commitStudyAction(owner, practiceLater);
      const undo = { kind: "undo", tappedAtMillis: tap.tappedAtMillis } as const;
      await commitStudyAction(owner, { ...undo, targetActionId: refused.entry.actionId });
      const newer = await commitStudyAction(owner, { ...practiceLater, card: otherCard });
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        const { operations } = JSON.parse(String(init?.body)) as { operations: Array<SyncPushOperation> };
        return createJsonResponse({ operations: operations.map((op) => op.entityType === "study_undo"
          ? { ...cardPushReceipt(op, "applied", null), status: "rejected", error: `Target ${op.entityId} is already cancelled` }
          : cardPushReceipt(op, "applied", null)) });
      });
      const issue = vi.fn();
      await pushOutbox({ ...input, onReviewModeSyncUnavailable: issue });
      expect(issue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        kind: "study", reason: "rejected", studyRejection: "undo_conflict", message: expect.stringContaining(refused.entry.actionId),
      }));
      const restored = await commitStudyAction(owner, { ...undo, targetActionId: newer.entry.actionId });
      expect(restored.top).toBeNull();
      expect((await loadStudyState(input)).stack).toEqual([{ ...older.entry, position: 3 }]);
      await expect(commitStudyAction(owner, { ...undo, targetActionId: older.entry.actionId })).rejects.toThrow("Undo target changed");
    });

    it("reports an older Undo conflict separately from a rejected grade, its Undo and a clock error", async () => {
      await putCard(workspaceId, otherCard);
      const older = await commitStudyAction(owner, practiceLater);
      const rating = await commitStudyAction(owner, grade);
      const undo = { kind: "undo", tappedAtMillis: tap.tappedAtMillis } as const;
      await commitStudyAction(owner, { ...undo, targetActionId: rating.entry.actionId });
      await commitStudyAction(owner, { ...undo, targetActionId: older.entry.actionId });
      const future = await commitStudyAction(owner, { ...practiceLater, card: otherCard, tappedAtMillis: tap.tappedAtMillis + 360_000 });
      const cancelled = `Target ${older.entry.actionId} is already cancelled`;
      const unavailable = `Target ${rating.entry.actionId} is unavailable for this user and workspace`;
      const clock = "Study tap exceeds server time by more than five minutes";
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        const { operations } = JSON.parse(String(init?.body)) as { operations: Array<SyncPushOperation> };
        return createJsonResponse({ operations: operations.map((op) => {
          const receipt = cardPushReceipt(op, "applied", null);
          if (op.operationId === older.entry.actionId) return receipt;
          const error = op.operationId === future.entry.actionId ? clock : op.entityType !== "study_undo" ? "stale grade"
            : op.entityId === rating.entry.actionId ? unavailable : cancelled;
          return { ...receipt, status: "rejected", error };
        }) });
      });
      const issues: Array<ReviewModeSyncIssue> = [];
      await pushOutbox({ ...input, onReviewModeSyncUnavailable: (...batch) => issues.push(...batch) });
      expect(issues).toHaveLength(3);
      expect(issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ studyRejection: "other", message: expect.stringContaining(unavailable) }),
        expect.objectContaining({ studyRejection: "undo_conflict", message: expect.stringContaining(cancelled) }),
        expect.objectContaining({ studyRejection: "clock_skew", message: expect.stringContaining(clock) }),
      ]));
      expect(await loadReviewEventsForSql(workspaceId)).toEqual([]);
      expect(await cancellations()).toEqual([]);
      expect((await loadStudyState(input)).needsBootstrap).toBe(true);
    });

    it("keeps a confirmed Practice tap blocked behind a masked Later when an independent Undo is refused", async () => {
      const third = { ...card, cardId: "73ad8a8b-00ff-42b0-8900-8311f42cfd15" };
      await putCard(workspaceId, otherCard);
      await putCard(workspaceId, third);
      const now = Date.now();
      const refused = await commitStudyAction(owner, { ...practiceLater, card: third, tappedAtMillis: now });
      const undo = { kind: "undo", tappedAtMillis: now } as const;
      await commitStudyAction(owner, { ...undo, targetActionId: refused.entry.actionId });
      const accepted = await commitStudyAction(owner, { ...practiceLater, card: otherCard, tappedAtMillis: now });
      await editStatus(card.cardId, "suspended", "15");
      const latest = {
        position: 1, actionId: localHold.lastOperationId, occurredAt: new Date(now).toISOString(), previousDeferredUntil: null,
        payload: { version: 1, kind: "review_later", cardId: card.cardId, filter: tap.filter,
          maintenanceRevision: 0, fsrsLastReviewedAt: null, deferredUntil: new Date(now + 60_000).toISOString() },
      } as const;
      const stack = [latest, { ...accepted.entry, position: 2 }, { ...refused.entry, position: 3 }];
      const page = { version: 1, stack, cancellations: [], nextCancellationSequenceId: 0, cancellationsHaveMore: false } as const;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        if (String(url).endsWith("/sync/bootstrap")) return createJsonResponse({
          mode: "pull", entries: [cardEntry(card), deferralEntry({
            ...hold, cardId: card.cardId, lastOperationId: latest.actionId,
            clientUpdatedAt: latest.occurredAt, deferredUntil: latest.payload.deferredUntil,
          })], hasMore: false, nextCursor: null, reviewDeferralsIncluded: true, bootstrapHotChangeId: 45, remoteIsEmpty: false,
        });
        if (String(url).endsWith("/sync/pull")) return createJsonResponse({
          changes: [], nextHotChangeId: 45, hasMore: false, reviewDeferralsIncluded: true, study: page,
        });
        const { operations } = JSON.parse(String(init?.body)) as { operations: Array<SyncPushOperation> };
        await applyHotSyncPage(workspaceId, [{ ...cardEntry(card), changeId: 44 }], {
          owner: input, lastAppliedHotChangeId: 44, markHotStateHydrated: false,
          study: { generation: (await loadStudyState(input)).generation, final: false, page },
        });
        expect(topStudyAction(await loadStudyState(input), now)).toBeNull();
        return createJsonResponse({ operations: operations.map((op) => op.entityType === "study_undo"
          ? { ...cardPushReceipt(op, "applied", null), status: "rejected", error: "stale target" }
          : cardPushReceipt(op, "applied", op.entityType === "card" ? 43 : null)) });
      });
      await pushOutbox(input);
      const reopened = await loadStudyState(input);
      expect(reopened.needsBootstrap).toBe(true);
      expect(reopened.stack).toEqual([stack[1]]);
      expect(topStudyAction(reopened, now)).toBeNull();
      await expect(commitStudyAction(owner, { ...undo, targetActionId: accepted.entry.actionId })).rejects.toThrow("Undo target changed");
      await expect(commitStudyAction(owner, { ...grade, tappedAtMillis: now })).rejects.toThrow("needs sync");
      await pullHotChanges(input);
      expect(topStudyAction(await loadStudyState(input), now)).toEqual(latest);
      const restored = await commitStudyAction(owner, { ...undo, targetActionId: latest.actionId });
      expect(restored.top?.actionId).toBe(accepted.entry.actionId);
    });

    it("keeps the original bounded positions across reopen, cancellation and clock skew", async () => {
      const later = { ...tap, kind: "practice_later", sessionId: answer.sessionId, delaySeconds: 30 } as const;
      const oldest = await commitStudyAction(owner, later);
      for (let index = 0; index < 20; index += 1) await commitStudyAction(owner, later);
      const full = await loadStudyState(input);
      expect(full.stack).toHaveLength(20);
      expect(full.stack.some((entry) => entry.actionId === oldest.entry.actionId)).toBe(false);
      const target = full.stack[0].actionId;
      await commitStudyAction(owner, { kind: "undo", tappedAtMillis: tap.tappedAtMillis, targetActionId: target });
      const remaining = await loadStudyState(input);
      expect(remaining.stack).toEqual(full.stack.slice(1));
      expect(topStudyAction(remaining, tap.tappedAtMillis - 60_000)).toEqual(full.stack[1]);
      expect(topStudyAction(remaining, tap.tappedAtMillis + 86_400_000)).toBeNull();
      await expect(loadStudyState({ ...input, userId: "another" })).rejects.toThrow(SyncCacheOwnerChangedError);
    });

    it("uses the pre-grade upload basis and preserves pending content and schedule through a fresh bootstrap", async () => {
      const learned = { ...card, fsrsCardState: "review", fsrsLastReviewedAt: "2026-03-08T09:00:00.000Z",
        fsrsStability: 2, fsrsDifficulty: 5, reps: 1, fsrsScheduledDays: 2 } as const;
      await putCard(workspaceId, learned);
      const first = await commitStudyAction(owner, { ...grade, card: learned });
      const edit = await updateCardLocally({
        workspaceId, cardId: card.cardId, input: { frontText: "local" }, clientUpdatedAt: createdAt,
      }, input.indexedDbOpenRecoveryState);
      expect(await bootstrapStudyBasis(input, [cardEntry(edit.card)])).toEqual([cardEntry({ ...edit.card,
        ...learned, frontText: "local", lastModifiedByReplicaId: edit.card.lastModifiedByReplicaId,
        lastOperationId: edit.card.lastOperationId, metadata: edit.card.metadata,
      })]);
      await applyHotSyncPage(workspaceId, [cardEntry(learned)], {
        owner: input, lastAppliedHotChangeId: 50, markHotStateHydrated: true, expiredCursorRecovery: new Map(),
      });
      expect(await loadCardById(workspaceId, card.cardId)).toMatchObject({ frontText: "local", dueAt: first.card.dueAt });
      const restored = await commitStudyAction(owner, {
        kind: "undo", targetActionId: first.entry.actionId, tappedAtMillis: tap.tappedAtMillis,
      });
      expect(restored.card).toMatchObject({ frontText: "local", dueAt: null, fsrsStability: 2, reps: 1 });
    });

    it("retires a failed grade and its descendants while keeping a same-batch edit and restoring canonical progress", async () => {
      const first = await commitStudyAction(owner, grade);
      const edited = await updateCardLocally({
        workspaceId, cardId: card.cardId, input: { frontText: "edited" }, clientUpdatedAt: createdAt,
      }, input.indexedDbOpenRecoveryState);
      const undo = await commitStudyAction(owner, { kind: "undo", targetActionId: first.entry.actionId, tappedAtMillis: tap.tappedAtMillis });
      expect(undo.card.frontText).toBe("edited");
      await commitStudyAction(owner, { ...grade, card: undo.card });
      const canonical = { ...card, frontText: "edited", lastOperationId: edited.card.lastOperationId };
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const body = JSON.parse(String(init?.body));
        if (String(url).endsWith("/sync/push")) {
          expect(body.operations[1]).toMatchObject({ entityType: "card", contentOnly: true });
          return createJsonResponse({ operations: body.operations.map((op: SyncPushOperation) => op.entityType === "card"
            ? cardPushReceipt(op, "applied", 43) : { ...cardPushReceipt(op, "applied", null), status: "rejected", error: "reset" }) });
        }
        if (String(url).endsWith("/sync/bootstrap")) return createJsonResponse({
          mode: "pull", entries: [cardEntry(canonical)], hasMore: false, nextCursor: null,
          reviewDeferralsIncluded: true, bootstrapHotChangeId: 43, remoteIsEmpty: false,
        });
        expect(body.study.afterCancellationSequenceId).toBe(0);
        return createJsonResponse({
          changes: [], nextHotChangeId: 43, hasMore: false, reviewDeferralsIncluded: true,
          study: { version: 1, stack: [], cancellations: [], nextCancellationSequenceId: 0, cancellationsHaveMore: false },
        });
      });
      const issue = vi.fn();
      await pushOutbox({ ...input, onReviewModeSyncUnavailable: issue });
      expect(issue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        kind: "study", reason: "rejected", studyRejection: "other", message: expect.stringContaining("depends on rejected"),
      }));
      expect(await loadReviewEventsForSql(workspaceId)).toEqual([]);
      expect(await cancellations()).toEqual([]);
      await pullHotChanges(input);
      expect(await loadCardById(workspaceId, card.cardId)).toEqual(canonical);
      expect(await listOutboxRecords(workspaceId)).toEqual([]);
    });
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
    let suspensionScans = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith("/sync/bootstrap")) {
        expect(body.reviewDeferralsOnly).toBe(true);
        if (!accept && sent.some((operation) => operation.entityType === "card")) {
          suspensionScans += 1;
        } else if (!accept) {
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
    expect(suspensionScans).toBe(supported ? 1 : 0);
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
