import { closeDatabaseAfter, getAllFromStore, getFromStore } from "../core/database";
import { runSyncCacheWrite, type SyncCacheOwner } from "./cloudSettings";
import { isCardUpsertOutboxRecord, type PersistedOutboxRecord } from "./outbox";

type CardAdditionReset = Readonly<{ key: string; requestedAt: string }>;

function resetKey(userId: string): string {
  return `first_card_addition_reset:${userId}`;
}

async function readLocalCardAdditionReset(database: IDBDatabase, owner: SyncCacheOwner): Promise<string | null> {
  const reset = await getFromStore<CardAdditionReset>(database, "meta", resetKey(owner.userId));
  return reset?.requestedAt ?? null;
}

export function loadLocalCardAdditionReset(owner: SyncCacheOwner): Promise<string | null> {
  return closeDatabaseAfter((database) => readLocalCardAdditionReset(database, owner));
}

export function isCardAdditionAfterReset(createdAt: string, resetAt: string | null | undefined): boolean {
  if (resetAt == null) return true;
  const createdMillis = Date.parse(createdAt);
  const resetMillis = Date.parse(resetAt);
  if (createdMillis !== resetMillis) return createdMillis > resetMillis;
  // Date truncates the sub-millisecond digits. Compare them only within the same millisecond.
  const fraction = (timestamp: string): string => (/\.(\d+)/.exec(timestamp)?.[1] ?? "").slice(3);
  const created = fraction(createdAt);
  const reset = fraction(resetAt);
  const digits = Math.max(created.length, reset.length);
  return created.padEnd(digits, "0") > reset.padEnd(digits, "0");
}

export async function loadPendingCardAddition(
  owner: SyncCacheOwner,
  authoritativeResetAt: string | null | undefined,
): Promise<Readonly<{ exists: boolean; resetAt: string | null }>> {
  return closeDatabaseAfter(async (database) => {
    const [resetAt, outbox] = await Promise.all([
      authoritativeResetAt === undefined ? readLocalCardAdditionReset(database, owner) : authoritativeResetAt,
      getAllFromStore<PersistedOutboxRecord>(database, "outbox"),
    ]);
    const exists = outbox.some((record) => record.cardAdditionUserId === owner.userId
      && record.statusReceipt === undefined
      && isCardUpsertOutboxRecord(record)
      && isCardAdditionAfterReset(record.operation.payload.createdAt, resetAt));
    return { exists, resetAt };
  });
}

export async function rememberCardAdditionReset(owner: SyncCacheOwner, requestedAt: string): Promise<void> {
  await closeDatabaseAfter((database) => runSyncCacheWrite(database, ["meta"], owner, (transaction, continueRequest) => {
    const meta = transaction.objectStore("meta");
    const key = resetKey(owner.userId);
    continueRequest(meta.get(key) as IDBRequest<CardAdditionReset | undefined>, (previous) => {
      if (previous === undefined || previous.requestedAt < requestedAt) {
        meta.put({ key, requestedAt } satisfies CardAdditionReset);
      }
    });
  }));
}
