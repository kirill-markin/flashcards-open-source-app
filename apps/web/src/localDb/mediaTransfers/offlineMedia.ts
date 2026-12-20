import { MediaFileError } from "../../media/offlineMediaErrors";
import type { MediaAsset } from "../../types";
import { closeDatabaseAfter, closeDatabaseAfterWrite, getFromStore, runReadonly, runReadwrite, type StoredCard } from "../core/database";
import { readPersistentStorageState, withSyncCacheOwner, type SyncCacheOwner } from "../sync/cloudSettings";
import type { MediaBlobCacheRecord, MediaTransferQueueRecord } from "./types";

export async function* workspaceMediaCards(workspaceId: string, signal: AbortSignal): AsyncGenerator<StoredCard> {
  const pageSize = 128;
  let lower = [workspaceId];
  while (!signal.aborted) {
    const range = IDBKeyRange.bound(lower, [workspaceId, []], true);
    const cards: ReadonlyArray<StoredCard> = await closeDatabaseAfter((database) =>
      runReadonly(database, "cards", (store) => store.getAll(range, pageSize)));
    for (const card of cards) {
      signal.throwIfAborted();
      if (card.deletedAt === null) yield card;
    }
    if (cards.length < pageSize) return;
    lower = [workspaceId, cards[cards.length - 1].cardId];
  }
}

export async function workspaceMediaAssets(workspaceId: string): Promise<ReadonlyArray<MediaAsset>> {
  return closeDatabaseAfter((database) => runReadonly(database, "mediaAssets", (store) =>
    store.getAll(IDBKeyRange.bound([workspaceId], [workspaceId, []]))));
}

export type DownloadOwner = Readonly<{
  owner: SyncCacheOwner;
  signal: AbortSignal;
  requireCurrent: () => void;
}>;

export const downloadRangeBytes = 4 * 1024 * 1024;

type DownloadPart = Readonly<{ blob: Blob; checksum: string }>;

function partPrefix(owner: SyncCacheOwner, workspaceId: string): string[] {
  return ["media-range", owner.userId, owner.installationId, workspaceId];
}

function partKeys(prefix: string[]): IDBKeyRange {
  return IDBKeyRange.bound(prefix, [...prefix, []]);
}

function deletedWorkspaceKey(owner: SyncCacheOwner, workspaceId: string): string[] {
  return ["deleted-media-workspace", owner.userId, owner.installationId, workspaceId];
}

export async function deleteWorkspaceDownloadParts(owner: SyncCacheOwner, workspaceId: string): Promise<void> {
  await closeDatabaseAfterWrite((database) => runReadwrite(database, ["meta"], (transaction, next) => {
    withSyncCacheOwner(transaction, next, owner, () => {
      const store = transaction.objectStore("meta");
      // A stale tab may still be fetching with an unexpired signed URL.
      store.put({ key: deletedWorkspaceKey(owner, workspaceId) });
      store.delete(partKeys(partPrefix(owner, workspaceId)));
    });
    return null;
  }));
}

export async function readDownloadPart(
  owner: SyncCacheOwner, asset: MediaAsset, offset: number,
): Promise<DownloadPart | undefined> {
  const key = [...partPrefix(owner, asset.workspaceId), asset.sha256, offset];
  return closeDatabaseAfter((database) => getFromStore<DownloadPart>(database, "meta", key));
}

// Leave room for card edits, outbox records and ratings even when the last range would fit.
const essentialWriteReserve = 16 * 1024 * 1024;

export async function requireDownloadSpace(bytes: number): Promise<void> {
  const { quota, usage, errorName } = await readPersistentStorageState();
  if (errorName !== null) console.warn("Media storage estimate unavailable", { errorName });
  if (quota !== null && usage !== null && quota - usage < bytes + essentialWriteReserve) {
    throw new MediaFileError("space", "Insufficient browser storage for media and offline changes.");
  }
}

function isPendingUpload(row: MediaTransferQueueRecord): boolean {
  return row.kind === "upload" && row.status !== "completed";
}

async function writeDownload(
  context: DownloadOwner,
  asset: MediaAsset,
  bytes: number,
  write: (transaction: IDBTransaction) => void,
): Promise<void> {
  const { owner, signal, requireCurrent } = context;
  async function commit(): Promise<void> {
    await requireDownloadSpace(bytes);
    signal.throwIfAborted();
    await closeDatabaseAfterWrite((database) => runReadwrite(database,
      ["meta", "mediaAssets", "mediaTransferQueue", "mediaBlobCache"], (transaction, next) => {
        withSyncCacheOwner(transaction, next, owner, () => {
          next(transaction.objectStore("meta").getKey(deletedWorkspaceKey(owner, asset.workspaceId)), (deleted) => {
            if (deleted !== undefined) throw new MediaFileError("missing", "Media workspace was deleted.");
          });
          const key = [asset.workspaceId, asset.mediaAssetId];
          next(transaction.objectStore("mediaAssets").get(key), (current: MediaAsset | undefined) => {
            if (current?.deletedAt !== null || current.sha256 !== asset.sha256 || current.sizeBytes !== asset.sizeBytes) {
              throw new MediaFileError("syncing", "Media metadata changed during download.");
            }
            // The cache is shared across workspaces. Never replace a pending upload's original, even during repair.
            const transfers = transaction.objectStore("mediaTransferQueue").index("sha256");
            next(transfers.getAll(asset.sha256), (rows: MediaTransferQueueRecord[]) => {
              signal.throwIfAborted();
              requireCurrent();
              if (rows.some(isPendingUpload)) {
                throw new MediaFileError("syncing", "Media is still being uploaded.");
              }
              write(transaction);
            });
          });
        });
        return null;
      }));
  }
  // Serialize the estimate and commit across tabs, including downloads of different digests.
  if (navigator.locks?.request) await navigator.locks.request("flashcards-media-storage", { signal }, commit);
  else await commit();
}

export async function storeDownloadPart(
  context: DownloadOwner, asset: MediaAsset, offset: number, part: DownloadPart,
): Promise<void> {
  const key = [...partPrefix(context.owner, asset.workspaceId), asset.sha256, offset];
  await writeDownload(context, asset, part.blob.size, (transaction) => {
    transaction.objectStore("meta").put({ key, ...part });
  });
}

export async function publishMediaDownload(
  context: DownloadOwner, asset: MediaAsset, record: MediaBlobCacheRecord, stagedBytes: number,
): Promise<void> {
  await writeDownload(context, asset, record.sizeBytes - stagedBytes, (transaction) => {
    transaction.objectStore("mediaBlobCache").put(record);
    transaction.objectStore("meta").delete(partKeys([...partPrefix(context.owner, asset.workspaceId), asset.sha256]));
  });
}

export async function discardDownloadParts(
  context: DownloadOwner, workspaceId: string, digests: ReadonlySet<string>,
): Promise<ReadonlySet<string>> {
  const removed = new Set<string>();
  if (digests.size === 0) return removed;
  await closeDatabaseAfterWrite((database) => runReadwrite(database, ["meta", "mediaTransferQueue"], (transaction, next) => {
    withSyncCacheOwner(transaction, next, context.owner, () => {
      const prefix = partPrefix(context.owner, workspaceId);
      const transfers = transaction.objectStore("mediaTransferQueue").index("sha256");
      for (const digest of digests) {
        next(transfers.getAll(digest), (rows: MediaTransferQueueRecord[]) => {
          context.signal.throwIfAborted();
          context.requireCurrent();
          if (rows.some(isPendingUpload)) return;
          transaction.objectStore("meta").delete(partKeys([...prefix, digest]));
          removed.add(digest);
        });
      }
    });
    return null;
  }));
  return removed;
}

export async function readDownloadOffsets(owner: SyncCacheOwner, workspaceId: string): Promise<Map<string, Set<number>>> {
  const prefix = partPrefix(owner, workspaceId);
  const keys = await closeDatabaseAfter((database) => runReadonly(database, "meta", (store) =>
    store.getAllKeys(partKeys(prefix))));
  const parts = new Map<string, Set<number>>();
  for (const key of keys) {
    if (!Array.isArray(key)) continue;
    const [digest, offset] = key.slice(prefix.length);
    if (typeof digest !== "string" || typeof offset !== "number") continue;
    const offsets = parts.get(digest) ?? new Set<number>();
    offsets.add(offset);
    parts.set(digest, offsets);
  }
  return parts;
}
