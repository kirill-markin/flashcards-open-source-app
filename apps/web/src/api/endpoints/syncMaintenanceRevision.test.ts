// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import "./endpointsTestSupport";
import { defaultWorkspaceSchedulerConfig } from "../../../../backend/src/scheduling/workspaceConfig";
import {
  createCardLocally,
  createOnboardingDemoCardLocally,
  deleteCardLocally,
  submitReviewLocally,
  updateCardLocally,
} from "../../appData/sync/local/syncLocalMutations";
import { pullHotChanges } from "../../appData/sync/remote/pullHotChanges";
import { pushOutbox } from "../../appData/sync/remote/pushOutbox";
import { runWorkspaceRemoteSync } from "../../appData/sync/remote/syncRemote";
import type { WorkspaceRemoteSyncInput } from "../../appData/sync/remote/types";
import { loadCardById, putCard } from "../../localDb/cards/cards";
import { applyHotSyncPage, putWorkspaceSettings } from "../../localDb/cards/workspace";
import { clearWebSyncCache } from "../../localDb/core/cache";
import { makeCard, workspaceId } from "../../localDb/core/testSupport";
import { putCloudSettings } from "../../localDb/sync/cloudSettings";
import { listOutboxRecords } from "../../localDb/sync/outbox";
import type { Card, SyncPushOperation, SyncPushResult } from "../../types";
import { parseSessionInfoResponse } from "../../apiContracts/account";
import { createSessionResponse } from "../ApiTestSupport";
import { resumeVerifiedBrowserSession } from "../transport/transport";

const installationId = "device-1";
const userId = "user-1";
const createdAt = "2026-03-10T09:00:00.000Z";

async function prepareRemoteSync(): Promise<WorkspaceRemoteSyncInput> {
  await clearWebSyncCache();
  resumeVerifiedBrowserSession(parseSessionInfoResponse(await createSessionResponse({ userId }).json(), "GET /me"));
  const signal = new AbortController().signal;
  await putCloudSettings({
    installationId,
    cloudState: "linked",
    linkedUserId: userId,
    linkedWorkspaceId: workspaceId,
    linkedEmail: null,
    onboardingCompleted: true,
    updatedAt: createdAt,
  });
  return {
    workspaceId,
    installationId,
    userId,
    syncRunId: "sync-run-1",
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
}

function readPushedOperations(request: RequestInit | undefined): ReadonlyArray<SyncPushOperation> {
  const body = JSON.parse(String(request?.body)) as Readonly<{ operations: ReadonlyArray<SyncPushOperation> }>;
  return body.operations;
}

function acknowledge(operation: SyncPushOperation): SyncPushResult["operations"][number] {
  return {
    operationId: operation.operationId,
    entityId: operation.entityId,
    entityType: operation.entityType,
    status: "applied",
    resultingHotChangeId: operation.entityType === "card" ? 2 : null,
    error: null,
  };
}

function pushResponse(operations: SyncPushResult["operations"]): Response {
  return new Response(JSON.stringify({ operations }), { headers: { "Content-Type": "application/json" } });
}

it("roundtrips a pulled card revision through local writes while preserving a previously queued snapshot", async () => {
  const remoteInput = await prepareRemoteSync();
  const recoveryState = remoteInput.indexedDbOpenRecoveryState;
  const cardId = "maintenance-card";
  await putWorkspaceSettings(workspaceId, {
    ...defaultWorkspaceSchedulerConfig,
    clientUpdatedAt: createdAt,
    lastModifiedByReplicaId: installationId,
    lastOperationId: "initial-settings",
    updatedAt: createdAt,
  });
  const original = makeCard({
    cardId,
    frontText: "Question",
    backText: "Answer",
    tags: ["keep", "removed"],
    dueAt: null,
    createdAt,
  });
  await putCard(workspaceId, original);
  const stale = await updateCardLocally({
    workspaceId,
    cardId,
    input: { frontText: "Queued edit" },
    clientUpdatedAt: "2026-03-10T10:00:00.000Z",
  }, recoveryState);

  const maintenanceRevision = Number.MAX_SAFE_INTEGER;
  const maintainedAt = "2026-03-10T11:00:00.000Z";
  const maintained: Card = {
    ...original,
    metadata: { ...original.metadata, maintenanceRevision, creationKind: "user_added" },
    tags: ["keep"],
    clientUpdatedAt: maintainedAt,
    lastModifiedByReplicaId: "maintenance-replica",
    lastOperationId: "maintenance-operation",
    updatedAt: maintainedAt,
  };
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(JSON.stringify({
    changes: [{ changeId: 1, entityType: "card", entityId: cardId, action: "upsert", payload: maintained }],
    nextHotChangeId: 1,
    hasMore: false,
  }), { headers: { "Content-Type": "application/json" } }));
  vi.stubGlobal("fetch", fetchMock);

  const pull = await pullHotChanges(remoteInput);
  expect(pull.didApplyRemoteChanges).toBe(true);
  expect(await loadCardById(workspaceId, cardId)).toEqual({
    ...stale.card, tags: maintained.tags, metadata: maintained.metadata,
  });
  const rebased = await updateCardLocally({
    workspaceId,
    cardId,
    input: { frontText: "Saved draft", tagEdit: { baseline: original.tags, draft: [...original.tags, "local"] } },
    clientUpdatedAt: "2026-03-10T12:00:00.000Z",
  }, recoveryState);
  const readded = await updateCardLocally({
    workspaceId,
    cardId,
    input: { tagEdit: { baseline: rebased.card.tags, draft: [...rebased.card.tags, "removed"] } },
    clientUpdatedAt: "2026-03-10T13:00:00.000Z",
  }, recoveryState);
  const reviewed = await submitReviewLocally({
    workspaceId,
    cardId,
    rating: 2,
    reviewedAtClient: "2026-03-10T14:00:00.000Z",
    reviewedTimeZone: "Europe/Madrid",
  }, recoveryState);
  const deleted = await deleteCardLocally({
    workspaceId,
    cardId,
    clientUpdatedAt: "2026-03-10T15:00:00.000Z",
  }, recoveryState);
  const demoInput = { frontText: original.frontText, backText: original.backText, tags: ["demo"] };
  const created = await createCardLocally({
    workspaceId,
    input: demoInput,
    clientUpdatedAt: "2026-03-10T16:00:00.000Z",
  }, recoveryState);
  const demo = await createOnboardingDemoCardLocally({
    workspaceId,
    input: demoInput,
    clientUpdatedAt: "2026-03-10T17:00:00.000Z",
  }, recoveryState);

  expect(await loadCardById(workspaceId, created.card.cardId)).toEqual(created.card);
  expect(await loadCardById(workspaceId, demo.card.cardId)).toEqual(demo.card);
  const queued = await listOutboxRecords(workspaceId);
  const review = queued.find(({ operation }) => operation.entityType === "review_event");
  if (review === undefined) throw new Error("Expected a queued review event");
  expect(review.reviewDispatched).toBe(false);
  const missingOperationId = demo.card.lastOperationId;
  const retried = queued.filter(({ operationId }) => operationId === missingOperationId || operationId === review.operationId);
  fetchMock
    .mockResolvedValueOnce(pushResponse(queued
      .filter(({ operationId }) => operationId !== missingOperationId)
      .map(({ operation }) => operation.operationId === review.operationId
        ? { ...acknowledge(operation), status: "rejected", error: "Review could not be saved." }
        : acknowledge(operation))))
    .mockResolvedValueOnce(pushResponse(retried.map(({ operation }) => acknowledge(operation))));

  await expect(pushOutbox(remoteInput)).rejects.toThrow("Review could not be saved.");
  expect(await listOutboxRecords(workspaceId)).toEqual(retried.map((record) => ({
    ...record,
    ...(record.operationId === review.operationId ? { reviewDispatched: true } : {}),
    attemptCount: 1,
    lastError: record.operationId === review.operationId
      ? `Sync push rejected operation ${review.operationId}: Review could not be saved.`
      : `Sync push did not acknowledge operation ${missingOperationId}.`,
  })));
  await expect(pushOutbox(remoteInput)).resolves.toEqual({
    didChangeProgressHistory: true,
    didChangeReviewSchedule: true,
    didApplyRemoteChanges: false,
  });
  expect(readPushedOperations(fetchMock.mock.calls[2]?.[1])).toEqual(retried.map(({ operation }) => operation));

  const cardWrites = readPushedOperations(fetchMock.mock.calls[1]?.[1])
    .filter((operation) => operation.entityType === "card");
  expect(cardWrites.map((operation) => operation.operationId)).toEqual(
    [stale, rebased, readded, reviewed, deleted, created, demo].map(({ card }) => card.lastOperationId),
  );
  expect(cardWrites[0]?.payload).toMatchObject({ frontText: "Queued edit", tags: ["keep", "removed"] });
  expect(cardWrites[0]?.payload.metadata).not.toHaveProperty("maintenanceRevision");
  expect(cardWrites[1]?.payload).toMatchObject({ frontText: "Saved draft", tags: ["keep", "local"] });
  expect(cardWrites[2]?.payload.tags).toEqual(["keep", "local", "removed"]);
  expect(cardWrites.slice(1, 5).map((operation) => operation.payload.metadata?.maintenanceRevision))
    .toEqual([maintenanceRevision, maintenanceRevision, maintenanceRevision, maintenanceRevision]);
  expect(cardWrites[5]?.payload.metadata).not.toHaveProperty("maintenanceRevision");
  expect(cardWrites.map((operation) => operation.payload.metadata?.creationKind))
    .toEqual([undefined, "user_added", "user_added", "user_added", "user_added", "user_added", undefined]);
  expect(cardWrites[6]?.payload.metadata?.onboardingDemo?.wasEdited).toBe(false);
  expect(await listOutboxRecords(workspaceId)).toEqual([]);
});

it("drains later batches and fails workspace sync when the first 100 operations have no matching acknowledgements", async () => {
  const remoteInput = await prepareRemoteSync();
  await applyHotSyncPage(workspaceId, [], { lastAppliedHotChangeId: 0, markHotStateHydrated: true });
  await Promise.all(Array.from({ length: 101 }, (_, index) => createCardLocally({
    workspaceId,
    input: { frontText: `Question ${index}`, backText: "Answer", tags: [] },
    clientUpdatedAt: new Date(Date.parse(createdAt) + index).toISOString(),
  }, remoteInput.indexedDbOpenRecoveryState)));
  const queued = await listOutboxRecords(workspaceId);
  expect(queued).toHaveLength(101);
  const firstBatch = queued.slice(0, 100);
  const laterOperations = queued.slice(100).map(({ operation }) => operation);
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(pushResponse([{ ...acknowledge(firstBatch[0].operation), entityId: "different-card" }]))
    .mockResolvedValueOnce(pushResponse(laterOperations.map(acknowledge)));
  vi.stubGlobal("fetch", fetchMock);

  await expect(runWorkspaceRemoteSync(remoteInput)).rejects.toThrow(
    `Sync push did not acknowledge operation ${queued[0]?.operationId}.`,
  );
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(readPushedOperations(fetchMock.mock.calls[0]?.[1])).toEqual(firstBatch.map(({ operation }) => operation));
  expect(readPushedOperations(fetchMock.mock.calls[1]?.[1])).toEqual(laterOperations);
  expect(await listOutboxRecords(workspaceId)).toEqual(firstBatch.map((record) => ({
    ...record,
    attemptCount: 1,
    lastError: `Sync push did not acknowledge operation ${record.operationId}.`,
  })));
});
