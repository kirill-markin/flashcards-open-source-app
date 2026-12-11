import { normalizeTagKey } from "../../../appData/domain";
import { closeDatabaseAfter, describeIndexedDbError, getFromStore, runReadwrite } from "../../core/database";
import { runSyncCacheWrite, type SyncCacheOwner } from "../../sync/cloudSettings";

export const recentTagDurationMs = 10 * 60 * 1_000;
const tagLookupPageSize = 64;

type TagIndexKey = [workspaceId: string, tag: string, cardId: string];
type TagIndexBound = TagIndexKey | [workspaceId: string, tag: string, afterCardIds: []];

export type RecentTagBadgeScope = Readonly<{ userId: string; workspaceId: string }>;

export type CommittedTagChange = Readonly<{
  cardId: string;
  addedTagKeys: ReadonlyArray<string>;
  confirmedAtMs?: number | undefined;
}>;

export type RecentTagBadgeBatch = RecentTagBadgeScope & Readonly<{
  confirmedAtMs: number;
  cards: ReadonlyArray<CommittedTagChange>;
}>;

type TagExpiries = ReadonlyMap<string, number>;

export function getRecentTagBadgeCacheKey(scope: RecentTagBadgeScope): string {
  return `recent_tag_badges:${JSON.stringify([scope.userId, scope.workspaceId])}`;
}

function readTagExpiries(record: unknown, key: string): TagExpiries {
  if (record === undefined) {
    return new Map();
  }
  if (
    typeof record !== "object" || record === null || !("expiresAtByTagKey" in record)
    || !(record.expiresAtByTagKey instanceof Map)
  ) {
    throw new Error(`Invalid recent tag badge cache: ${key}`);
  }
  const expiries: ReadonlyMap<unknown, unknown> = record.expiresAtByTagKey;
  const parsed = new Map<string, number>();
  for (const [tagKey, expiresAt] of expiries) {
    if (typeof tagKey !== "string" || tagKey === "" || typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) {
      throw new Error(`Invalid recent tag badge expiry: ${key}`);
    }
    parsed.set(tagKey, expiresAt);
  }
  return parsed;
}

function pruneTagExpiries(expiries: TagExpiries, now: number): Map<string, number> {
  return new Map([...expiries].filter(([, expiresAt]) => expiresAt > now));
}

function putTagExpiries(store: IDBObjectStore, key: string, expiries: TagExpiries): void {
  if (expiries.size === 0) {
    store.delete(key);
  } else {
    store.put({ key, expiresAtByTagKey: expiries });
  }
}

export async function loadRecentTagBadges(scope: RecentTagBadgeScope, signal: AbortSignal): Promise<TagExpiries> {
  const key = getRecentTagBadgeCacheKey(scope);
  return closeDatabaseAfter(async (database) => {
    const stored = readTagExpiries(await getFromStore<unknown>(database, "meta", key), key);
    let active = pruneTagExpiries(stored, Date.now());
    if (active.size === stored.size || signal.aborted) {
      return active;
    }

    await runReadwrite(database, ["meta"], (transaction, next) => {
      const store = transaction.objectStore("meta");
      next(store.get(key), (record: unknown) => {
        if (signal.aborted) return;
        const latest = readTagExpiries(record, key);
        active = pruneTagExpiries(latest, Date.now());
        if (active.size !== latest.size) putTagExpiries(store, key, active);
      });
      return null;
    });
    return active;
  });
}

async function findFirstUseTagExpiries(
  database: IDBDatabase,
  batch: RecentTagBadgeBatch,
  expiresAt: number,
  signal: AbortSignal,
): Promise<TagExpiries> {
  const attributedCardsByTag = new Map<string, Set<string>>();
  const expiryByTag = new Map<string, number>();
  for (const { cardId, addedTagKeys, confirmedAtMs } of batch.cards) {
    const cardExpiry = (confirmedAtMs ?? batch.confirmedAtMs) + recentTagDurationMs;
    for (const tagKey of addedTagKeys) {
      const cardIds = attributedCardsByTag.get(tagKey) ?? new Set<string>();
      cardIds.add(cardId);
      attributedCardsByTag.set(tagKey, cardIds);
      expiryByTag.set(tagKey, Math.min(expiryByTag.get(tagKey) ?? Infinity, cardExpiry));
    }
  }

  const { workspaceId } = batch;
  const seenOnAttributedCard = new Set<string>();

  function shouldStopLookup(): boolean {
    return signal.aborted || expiresAt <= Date.now();
  }

  function scanPage(after: TagIndexBound | null): Promise<TagIndexBound | null> {
    return new Promise((resolve, reject) => {
      const transaction = database.transaction("cardTags", "readonly");
      const range = IDBKeyRange.bound(after ?? [workspaceId], [workspaceId, []], after !== null, true);
      const request = transaction.objectStore("cardTags").index("workspaceId_tag_cardId").openKeyCursor(range);
      let remaining = tagLookupPageSize;
      let nextPageAfter: TagIndexBound | null = null;
      transaction.onabort = () => reject(describeIndexedDbError("Recent tag badge lookup aborted", transaction.error));
      transaction.oncomplete = () => resolve(nextPageAfter);
      request.onerror = () => reject(describeIndexedDbError("Recent tag badge lookup failed", request.error));
      request.onsuccess = () => {
        try {
          const cursor = request.result;
          if (cursor === null || shouldStopLookup()) return;

          const key = cursor.key as TagIndexKey;
          const [, tag, cardId] = key;
          const tagKey = normalizeTagKey(tag);
          const isAttributed = attributedCardsByTag.get(tagKey)?.has(cardId) === true;
          if (isAttributed) {
            seenOnAttributedCard.add(tagKey);
          } else {
            attributedCardsByTag.delete(tagKey);
            seenOnAttributedCard.delete(tagKey);
            if (attributedCardsByTag.size === 0) return;
          }

          // An unrelated spelling or one that already disqualified a tag has no more useful rows.
          const nextSpelling: TagIndexBound = [workspaceId, tag, []];
          remaining -= 1;
          if (remaining === 0) {
            nextPageAfter = isAttributed ? key : nextSpelling;
            return;
          }
          if (isAttributed) cursor.continue();
          else cursor.continue(nextSpelling);
        } catch (error) {
          reject(error);
        }
      };
    });
  }

  let after: TagIndexBound | null = null;
  while (attributedCardsByTag.size > 0 && !shouldStopLookup()) {
    after = await scanPage(after);
    // Let queued writers and workspace invalidation messages run before taking another snapshot or publishing.
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    if (after === null) {
      return shouldStopLookup() ? new Map() : new Map([...expiryByTag].filter(([key]) => seenOnAttributedCard.has(key)));
    }
  }
  return new Map();
}

export async function storeRecentTagBadges(
  batch: RecentTagBadgeBatch,
  owner: SyncCacheOwner,
  signal: AbortSignal,
): Promise<boolean> {
  const expiresAt = batch.confirmedAtMs + recentTagDurationMs;
  if (signal.aborted || expiresAt <= Date.now()) return false;

  return closeDatabaseAfter(async (database) => {
    const firstUseExpiries = await findFirstUseTagExpiries(database, batch, expiresAt, signal);
    if (firstUseExpiries.size === 0 || signal.aborted || expiresAt <= Date.now()) return false;

    const key = getRecentTagBadgeCacheKey(batch);
    let addedBadge = false;
    await runSyncCacheWrite(database, ["meta"], owner, (transaction, next) => {
      const store = transaction.objectStore("meta");
      next(store.get(key), (record: unknown) => {
        const now = Date.now();
        if (signal.aborted || expiresAt <= now) return;
        const stored = readTagExpiries(record, key);
        const active = pruneTagExpiries(stored, now);
        const needsPruning = active.size !== stored.size;
        for (const [tagKey, tagExpiry] of firstUseExpiries) {
          if (tagExpiry > now && active.has(tagKey) === false) {
            active.set(tagKey, tagExpiry);
            addedBadge = true;
          }
        }
        if (addedBadge || needsPruning) putTagExpiries(store, key, active);
      });
    });
    return addedBadge;
  });
}
