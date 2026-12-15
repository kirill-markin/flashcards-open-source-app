// @vitest-environment jsdom

import { Blob as NodeBlob } from "node:buffer";
import { locks } from "node:worker_threads";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultWorkspaceSchedulerConfig } from "../../../../../backend/src/scheduling/workspaceConfig";
import "../../../api/endpoints/endpointsTestSupport";
import { createJsonResponse, createSessionResponse } from "../../../api/ApiTestSupport";
import { getSession, primeSessionCsrfToken } from "../../../api/transport/transport";
import { loadCardById, putCard, queryLocalCardsPage } from "../../../localDb/cards/cards";
import { loadDeckById, putDeck } from "../../../localDb/cards/decks";
import {
  applyHotSyncPage, applyReviewHistorySyncPage, loadWorkspaceSyncState, putWorkspaceSettings,
} from "../../../localDb/cards/workspace";
import { clearWebSyncCache } from "../../../localDb/core/cache";
import { closeDatabaseAfterWrite, runReadwrite, type StoredCard } from "../../../localDb/core/database";
import { makeCard, makeDeck, workspaceId } from "../../../localDb/core/testSupport";
import { calculatePendingProgressReviewScheduleCardTotalDelta, loadLocalProgressReviewSchedule } from "../../../localDb/reviews/reviewSchedule";
import { loadReviewQueueSnapshot, putLocalReview } from "../../../localDb/reviews/reviews";
import { loadMediaAssetRecord } from "../../../localDb/mediaAssets";
import { loadMediaBlobCacheRecord, loadMediaTransferQueueRecord, persistLocalMediaUpload } from "../../../localDb/mediaTransfers";
import { loadCloudSettings, putCloudSettings, SyncCacheOwnerChangedError } from "../../../localDb/sync/cloudSettings";
import { loadPendingCardAddition, rememberCardAdditionReset } from "../../../localDb/sync/cardAdditionOnboarding";
import { listOutboxRecords, listStatusReceipts, putOutboxRecord } from "../../../localDb/sync/outbox";
import type { Card, MediaAsset, SyncPushOperation } from "../../../types";
import { ALL_CARDS_REVIEW_FILTER, buildCardUpsertOperation, CardSuspendedError } from "../../domain";
import { captureGuestDemoCards, queueMergedGuestDemoCleanup } from "../../session/guest/demoCardCleanup";
import { buildDemoCardText } from "../local/demoCard";
import { createCardLocally, createOnboardingDemoCardLocally, deleteCardLocally, submitReviewLocally, updateCardLocally, updateDeckLocally } from "../local/syncLocalMutations";
import { bootstrapHotState, rebootstrapHotState, recoverAcknowledgedHotWrites } from "./bootstrapHotState";
import { pullHotChanges } from "./pullHotChanges";
import { pushOutbox } from "./pushOutbox";
import { runWorkspaceRemoteSync, type WorkspaceRemoteSyncInput } from "./syncRemote";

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
    primeSessionCsrfToken("test-csrf-token");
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
