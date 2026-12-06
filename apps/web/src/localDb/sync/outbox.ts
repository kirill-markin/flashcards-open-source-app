import type { SyncPushOperation } from "../../types";
import {
  closeDatabaseAfter,
  closeDatabaseAfterWrite,
  getAllFromStore,
  runReadonly,
  runReadwrite,
  type StoredCard,
} from "../core/database";

import { withSyncCacheOwner, type SyncCacheOwner } from "./cloudSettings";

export type PersistedOutboxRecord = Readonly<{
  operationId: string;
  workspaceId: string;
  createdAt: string;
  attemptCount: number;
  lastError: string;
  cardAdditionUserId?: string;
  affectsReviewSchedule?: boolean;
  wasReviewEligible?: boolean;
  // The receipt retires transport while the local edit waits for its canonical row.
  statusReceipt?: Readonly<{ hotChangeId: number | null; snapshot?: true }>;
  canonicalCardDeleted?: boolean;
  recoverySnapshotPending?: true;
  guestDemoCleanupDispatched?: "first_attempt" | "refused" | true;
  operation: SyncPushOperation;
}>;

type CardUpsertOutboxOperation = Extract<
  SyncPushOperation,
  Readonly<{ entityType: "card"; action: "upsert" }>
>;

type GuestDemoCleanupOperation = Extract<SyncPushOperation, Readonly<{ action: "delete_guest_demo" }>>;

function isGuestDemoCleanupEligible(
  operation: GuestDemoCleanupOperation,
  card: StoredCard | undefined,
  records: ReadonlyArray<PersistedOutboxRecord>,
): boolean {
  return card?.status === "active" && card.deletedAt === null
    && card.metadata.onboardingDemo?.wasEdited !== true
    && card.lastOperationId === operation.payload.expectedLastOperationId
    && card.clientUpdatedAt === operation.payload.expectedClientUpdatedAt
    && !records.some((pending) => isCardUpsertOutboxRecord(pending)
      && pending.operation.entityId === operation.entityId
      && pending.operationId !== operation.payload.expectedLastOperationId);
}

export type CardUpsertOutboxRecord = PersistedOutboxRecord & Readonly<{
  operation: CardUpsertOutboxOperation;
}>;

export function isCardUpsertOutboxRecord(record: PersistedOutboxRecord): record is CardUpsertOutboxRecord {
  return record.operation.entityType === "card" && record.operation.action === "upsert";
}

export function isScheduleRelevantCardOutboxRecord(record: PersistedOutboxRecord): record is CardUpsertOutboxRecord {
  return isCardUpsertOutboxRecord(record)
    && (record.operation.payload.status !== undefined
      || record.operation.payload.deletedAt !== null
      || (record.affectsReviewSchedule ?? true));
}

export function compareCardOutboxRecords(left: CardUpsertOutboxRecord, right: CardUpsertOutboxRecord): number {
  const leftTime = left.operation.clientUpdatedAt;
  const rightTime = right.operation.clientUpdatedAt;
  if (leftTime !== rightTime) {
    return leftTime < rightTime ? -1 : 1;
  }
  return left.operationId.localeCompare(right.operationId);
}

export function requestWorkspaceOutboxRecords(store: IDBObjectStore, workspaceId: string): IDBRequest<Array<PersistedOutboxRecord>> {
  return store.index("workspaceId_createdAt").getAll(IDBKeyRange.bound([workspaceId], [workspaceId, []]));
}

export async function putOutboxRecord(record: PersistedOutboxRecord): Promise<void> {
  await closeDatabaseAfterWrite(async (database) => {
    await runReadwrite(database, ["outbox"], (transaction) => transaction.objectStore("outbox").put(record));
  });
}

export async function listOutboxRecords(workspaceId: string): Promise<ReadonlyArray<PersistedOutboxRecord>> {
  return closeDatabaseAfter(async (database) => {
    const records = await runReadonly(database, "outbox", (store) => requestWorkspaceOutboxRecords(store, workspaceId));
    return records.filter((record) => record.statusReceipt === undefined);
  });
}

export async function listOutboxRecordsForWorkspaces(
  workspaceIds: ReadonlyArray<string>,
): Promise<ReadonlyArray<PersistedOutboxRecord>> {
  if (workspaceIds.length === 0) {
    return [];
  }

  return closeDatabaseAfter(async (database) => {
    const rows = await getAllFromStore<PersistedOutboxRecord>(database, "outbox");
    const allowedWorkspaceIds = new Set<string>(workspaceIds);

    return rows.filter((row) => allowedWorkspaceIds.has(row.workspaceId));
  });
}

export async function listStatusReceipts(workspaceId: string): Promise<ReadonlyArray<PersistedOutboxRecord>> {
  return closeDatabaseAfter(async (database) => {
    const records = await runReadonly(database, "outbox", (store) => requestWorkspaceOutboxRecords(store, workspaceId));
    return records.filter((record) => record.statusReceipt !== undefined);
  });
}

export async function claimOutboxPushBatch(
  workspaceId: string,
  limit: number,
  unresolvedOperationIds: ReadonlySet<string>,
  owner: SyncCacheOwner,
  canClaimGuestDemoCleanup: boolean,
  requireCurrentSync: () => void,
): Promise<ReadonlyArray<PersistedOutboxRecord>> {
  return closeDatabaseAfter(async (database) => {
    const batch: Array<PersistedOutboxRecord> = [];
    await runReadwrite(database, ["cards", "outbox", "meta"], (transaction, continueRequest) => {
      requireCurrentSync();
      const outbox = transaction.objectStore("outbox");
      const cards = transaction.objectStore("cards");

      function addToBatch(records: ReadonlyArray<PersistedOutboxRecord>, startIndex: number): void {
        requireCurrentSync();
        for (let index = startIndex; index < records.length && batch.length < limit; index += 1) {
          const record = records[index];
          if (record.statusReceipt !== undefined || unresolvedOperationIds.has(record.operationId)) continue;
          const { operation } = record;
          if (operation.action !== "delete_guest_demo") {
            batch.push(record);
            continue;
          }
          if (!canClaimGuestDemoCleanup) continue;
          const dispatch = record.guestDemoCleanupDispatched;
          if (dispatch === true || dispatch === "first_attempt" || (dispatch === undefined && record.attemptCount > 0)) {
            // A previous dispatch may have reached the server. Replay its original operation.
            const replay = { ...record, guestDemoCleanupDispatched: true } as const;
            if (dispatch !== true) outbox.put(replay);
            batch.push(replay);
            continue;
          }

          const request = cards.get([workspaceId, operation.entityId]) as IDBRequest<StoredCard | undefined>;
          continueRequest(request, (card) => {
            requireCurrentSync();
            if (isGuestDemoCleanupEligible(operation, card, records)) {
              const dispatched = { ...record, guestDemoCleanupDispatched: "first_attempt" } as const;
              outbox.put(dispatched);
              batch.push(dispatched);
            } else {
              outbox.delete([workspaceId, record.operationId]);
            }
            addToBatch(records, index + 1);
          });
          return;
        }
      }

      withSyncCacheOwner(transaction, continueRequest, owner, () => {
        continueRequest(requestWorkspaceOutboxRecords(outbox, workspaceId), (records) => addToBatch(records, 0));
      });
      return null;
    });
    return batch;
  });
}

export async function recordOutboxSessionRefusal(
  workspaceId: string,
  batch: ReadonlyArray<PersistedOutboxRecord>,
  owner: SyncCacheOwner,
): Promise<void> {
  await closeDatabaseAfter((database) => runReadwrite(database, ["outbox", "meta"], (transaction, continueRequest) => {
    const outbox = transaction.objectStore("outbox");
    withSyncCacheOwner(transaction, continueRequest, owner, () => {
      for (const record of batch) {
        if (record.guestDemoCleanupDispatched !== "first_attempt") continue;
        continueRequest(outbox.get([workspaceId, record.operationId]) as IDBRequest<PersistedOutboxRecord | undefined>, (current) => {
          if (current?.guestDemoCleanupDispatched === "first_attempt") {
            outbox.put({ ...current, guestDemoCleanupDispatched: "refused" } satisfies PersistedOutboxRecord);
          }
        });
      }
    });
    return null;
  }));
}

export async function recheckOutboxBatchAfterSessionRefusal(
  workspaceId: string,
  batch: ReadonlyArray<PersistedOutboxRecord>,
  owner: SyncCacheOwner,
  requireCurrentSync: () => void,
): Promise<ReadonlyArray<PersistedOutboxRecord>> {
  return closeDatabaseAfter(async (database) => {
    const discarded = new Set<string>();
    await runReadwrite(database, ["cards", "outbox", "meta"], (transaction, continueRequest) => {
      requireCurrentSync();
      const outbox = transaction.objectStore("outbox");
      const cards = transaction.objectStore("cards");
      withSyncCacheOwner(transaction, continueRequest, owner, () => {
        continueRequest(requestWorkspaceOutboxRecords(outbox, workspaceId), recheck);
      });
      function recheck(records: ReadonlyArray<PersistedOutboxRecord>): void {
        requireCurrentSync();
        const byId = new Map(records.map((record) => [record.operationId, record]));
        for (const { operation, guestDemoCleanupDispatched } of batch) {
          if (operation.action !== "delete_guest_demo" || guestDemoCleanupDispatched !== "first_attempt") continue;
          const current = byId.get(operation.operationId);
          if (current === undefined) {
            discarded.add(operation.operationId);
          } else if (current.guestDemoCleanupDispatched === "refused") {
            continueRequest(cards.get([workspaceId, operation.entityId]) as IDBRequest<StoredCard | undefined>, (card) => {
              requireCurrentSync();
              if (isGuestDemoCleanupEligible(operation, card, records)) {
                outbox.put({ ...current, guestDemoCleanupDispatched: "first_attempt" } satisfies PersistedOutboxRecord);
              } else {
                outbox.delete([workspaceId, operation.operationId]);
                discarded.add(operation.operationId);
              }
            });
          }
        }
      }
      return null;
    });
    return batch.filter((record) => !discarded.has(record.operationId));
  });
}
