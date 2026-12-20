import type { IndexedDbOpenRecoveryState } from "../../../appError/AppErrorContext";
import { hasHydratedHotState } from "../../../localDb/cards/workspace";
import { discardDownloadParts, downloadRangeBytes, readDownloadOffsets } from "../../../localDb/mediaTransfers/offlineMedia";
import { loadMediaUploadTransfersForWorkspaceMediaAssets, type MediaBlobCacheRecord } from "../../../localDb/mediaTransfers";
import { loadCloudSettings, type SyncCacheOwner } from "../../../localDb/sync/cloudSettings";
import { mediaFailure, MediaFileError, type MediaFailure } from "../../../media/offlineMediaErrors";
import {
  loadMediaFile, readVerifiedMediaCache, type MediaDownloadScope,
} from "../../../screens/review/components/card/managedMedia/verifiedBlobLoader";
import type { MediaAsset } from "../../../types";
import { readMediaInventory, type MediaInventory } from "./inventory";

export type OfflineMediaStatus = Readonly<{
  total: number;
  available: number;
  unreadable: number;
  bytes: number;
  failed: number;
  waiting: number;
  unregistered: number;
  pending: number;
  generationFailed: number;
  checking: boolean;
  downloading: boolean;
  ready: boolean;
  error: MediaFailure | null;
}>;

export const initialMediaStatus: OfflineMediaStatus = {
  total: 0, available: 0, unreadable: 0, bytes: 0, failed: 0, waiting: 0, unregistered: 0, pending: 0,
  generationFailed: 0, checking: true, downloading: false, ready: false, error: null,
};

type CacheOutcome = MediaBlobCacheRecord | MediaFileError | null;

type StagingChange = Readonly<{ digest: string; offset: number | null }>;

type Failure = Readonly<{ reason: MediaFailure; attempt: number; retryAt: number }>;

type WorkerOptions = Readonly<{
  workspaceId: string;
  owner: SyncCacheOwner | null;
  recovery: IndexedDbOpenRecoveryState;
  requireCurrent: () => void;
  signal: AbortSignal;
  publish: (status: OfflineMediaStatus) => void;
  reload: (assetIds: ReadonlyArray<string> | null) => void;
}>;

export function startMediaWorker(options: WorkerOptions) {
  const { workspaceId, owner, recovery, signal, requireCurrent, publish, reload } = options;
  const channel = typeof BroadcastChannel === "undefined" ? null
    : new BroadcastChannel(`flashcards-media-stored:${JSON.stringify([owner?.userId, owner?.installationId, workspaceId])}`);
  let staged = new Map<string, Set<number>>();
  let status = initialMediaStatus;
  let inventory: MediaInventory | null = null;
  const available = new Map<string, string>();
  const cacheReads = new Map<string, { pending: number; published: number; outcome: CacheOutcome }>();
  let cacheSequence = 0;
  const imageDecodes = new Map<string, { createdAt: string; lastResult: number; unreadable: boolean }>();
  let decodeSequence = 0;
  const failures = new Map<string, Failure>();
  const remaining = new Set<string>();
  const digestById = new Map<string, string>();
  let priority: ReadonlyArray<string> = [];
  let storageFull = false;
  let checking = false;
  let hydrated = false;
  let active: { asset: MediaAsset; controller: AbortController } | null = null;
  let verifying: AbortController | null = null;
  let scanRequested = true;
  let verifyAll = true;
  let scanError: MediaFailure | null = null;
  let retryTimer: number | undefined;
  let publishTimer: number | undefined;

  function report(): void {
    window.clearTimeout(publishTimer);
    publishTimer = undefined;
    if (signal.aborted) return;
    if (inventory === null) {
      publish({ ...initialMediaStatus, checking: checking || scanRequested, error: scanError });
      return;
    }
    const { files, pending, generationFailed, unregistered, invalid } = inventory;
    const total = files.size + pending + generationFailed + unregistered + invalid;
    let bytes = 0;
    let count = 0;
    let unreadable = 0;
    let failed = generationFailed + invalid;
    let error: MediaFailure | null = scanError;
    if (invalid > 0) error ??= "corrupt";
    for (const [digest, assets] of files) {
      if (available.has(digest)) {
        bytes += assets[0].sizeBytes;
        count += 1;
        if (imageDecodes.get(digest)?.unreadable) unreadable += 1;
      } else {
        const offsets = staged.get(digest);
        if (offsets) {
          const size = assets[0].sizeBytes;
          const tail = size % downloadRangeBytes;
          bytes += offsets.size * downloadRangeBytes;
          if (tail > 0 && offsets.has(size - tail)) bytes -= downloadRangeBytes - tail;
        }
        const reason = failures.get(digest)?.reason;
        if (reason === "syncing") error ??= reason;
        if (reason !== undefined && reason !== "offline" && reason !== "syncing") {
          error ??= reason;
          failed += 1;
        }
      }
    }
    if (files.size > count && storageFull) error = "space";
    if (files.size > count && navigator.onLine === false) error ??= "offline";
    if (!hydrated || pending + unregistered > 0 || (owner === null && files.size > count)) error ??= "syncing";
    const busy = checking || scanRequested;
    status = {
      total, available: count - unreadable, unreadable, bytes, failed, waiting: total - count - failed, unregistered, pending,
      generationFailed, checking: busy, downloading: active !== null, error,
      ready: hydrated && !busy && unreadable === 0 && count === total && error === null,
    };
    publish(status);
  }

  function progress(): void {
    publishTimer ??= window.setTimeout(report, 100);
  }

  function updateStaging({ digest, offset }: StagingChange): void {
    if (offset === null) staged.delete(digest);
    else {
      const offsets = staged.get(digest) ?? new Set<number>();
      if (offsets.has(offset)) return;
      offsets.add(offset);
      staged.set(digest, offsets);
      const asset = inventory?.files.get(digest)?.[0];
      if (!asset || available.has(digest)) return;
      // A committed range changes only the byte count between inventory updates.
      if (!checking && !scanRequested && publishTimer === undefined) {
        status = { ...status, bytes: status.bytes + Math.min(downloadRangeBytes, asset.sizeBytes - offset) };
        publish(status);
        return;
      }
    }
    progress();
  }

  function markAvailable(asset: MediaAsset, createdAt: string): void {
    if (signal.aborted) return;
    const aliases = inventory?.files.get(asset.sha256);
    if (!aliases || aliases[0].sizeBytes !== asset.sizeBytes || available.get(asset.sha256) === createdAt) return;
    if (imageDecodes.get(asset.sha256)?.createdAt !== createdAt) imageDecodes.delete(asset.sha256);
    remaining.delete(asset.sha256);
    available.set(asset.sha256, createdAt);
    failures.delete(asset.sha256);
    reload(aliases.map((item) => item.mediaAssetId));
    progress();
  }

  function publishCache(asset: MediaAsset, outcome: CacheOutcome, sequence: number): void {
    const reads = cacheReads.get(asset.sha256);
    if (reads) {
      reads.published = sequence;
      reads.outcome = outcome;
    }
    if (outcome !== null && !(outcome instanceof MediaFileError)) {
      markAvailable(asset, outcome.createdAt);
      return;
    }
    imageDecodes.delete(asset.sha256);
    if (available.delete(asset.sha256)) {
      remaining.add(asset.sha256);
      progress();
      wake();
    }
  }

  function fail(asset: MediaAsset, error: unknown): void {
    if (signal.aborted || available.has(asset.sha256)) return;
    recovery.markFailed(error);
    const reason = mediaFailure(error);
    const attempt = (failures.get(asset.sha256)?.attempt ?? 0) + 1;
    const retryAt = reason === "temporary" || reason === "syncing"
      ? Date.now() + Math.min(300_000, 5_000 * 2 ** (attempt - 1))
      : Infinity;
    if (inventory?.files.has(asset.sha256)) remaining.add(asset.sha256);
    failures.set(asset.sha256, { reason, attempt, retryAt });
    if (reason === "space") storageFull = true;
    console.warn("Offline media transfer failed", { workspaceId, mediaAssetId: asset.mediaAssetId, reason, attempt, retryAt });
    progress();
  }

  const scope: MediaDownloadScope = {
    owner, signal, requireCurrent,
    async requireNetwork(asset) {
      if (owner === null || asset.workspaceId !== workspaceId) throw new MediaFileError("syncing", "Waiting for a verified workspace.");
      const [, uploads] = await Promise.all([
        loadCloudSettings(owner),
        loadMediaUploadTransfersForWorkspaceMediaAssets(workspaceId, [asset.mediaAssetId]),
      ]);
      signal.throwIfAborted();
      requireCurrent();
      if (uploads.some(({ transfer }) => transfer.status !== "completed")) {
        throw new MediaFileError("syncing", "Waiting for this media upload.");
      }
    },
    async readCache(asset, checkSignal) {
      // Verification can finish out of order. Share the latest result only while reads overlap.
      const reads = cacheReads.get(asset.sha256) ?? { pending: 0, published: 0, outcome: null };
      cacheReads.set(asset.sha256, reads);
      reads.pending += 1;
      const sequence = ++cacheSequence;
      try {
        const result = await readVerifiedMediaCache(asset, checkSignal).catch((error: unknown) => {
          if (error instanceof MediaFileError && error.reason === "corrupt") return error;
          throw error;
        });
        checkSignal.throwIfAborted();
        if (sequence > reads.published) publishCache(asset, result, sequence);
        if (reads.outcome instanceof MediaFileError) throw reads.outcome;
        return reads.outcome;
      } finally {
        reads.pending -= 1;
        if (reads.pending === 0) cacheReads.delete(asset.sha256);
      }
    },
    hasReplacement(asset, createdAt) {
      const current = available.get(asset.sha256);
      return current !== undefined && current !== createdAt;
    },
    trackImageDecode(asset, createdAt) {
      const digest = asset.sha256;
      if (signal.aborted || asset.workspaceId !== workspaceId) return undefined;
      // Review can beat the inventory scan. Only verified cache records contribute to the counts.
      if (scope.hasReplacement(asset, createdAt)) return undefined;
      if (!checking && !scanRequested && digestById.get(asset.mediaAssetId) !== digest) return undefined;
      const sequence = ++decodeSequence;
      const current = imageDecodes.get(digest);
      const state = current?.createdAt === createdAt ? current : { createdAt, lastResult: 0, unreadable: false };
      imageDecodes.set(digest, state);
      return (result) => {
        if (signal.aborted || imageDecodes.get(digest) !== state || sequence <= state.lastResult) return;
        state.lastResult = sequence;
        const unreadable = result === "unreadable";
        if (state.unreadable === unreadable) return;
        state.unreadable = unreadable;
        report();
      };
    },
    onStaged(digest, offset) {
      if (signal.aborted) return;
      updateStaging({ digest, offset });
      channel?.postMessage({ digest, offset });
    },
    onStored(asset, record) {
      if (signal.aborted) return;
      staged.delete(asset.sha256);
      publishCache(asset, record, ++cacheSequence);
      channel?.postMessage(asset.sha256);
    },
    storageFull: () => storageFull,
    onStorageFull(asset) {
      fail(asset, new MediaFileError("space", "Could not store downloaded media."));
    },
  };

  async function checkCache(asset: MediaAsset, checkSignal: AbortSignal): Promise<void> {
    try {
      await scope.readCache(asset, checkSignal);
    } catch (error) {
      if (checkSignal.aborted) return;
      if (mediaFailure(error) === "corrupt" && navigator.onLine !== false && !storageFull) return;
      fail(asset, error);
    }
  }

  async function scan(): Promise<void> {
    scanRequested = false;
    checking = true;
    report();
    if (owner !== null) await loadCloudSettings(owner);
    signal.throwIfAborted();
    const initialized = await hasHydratedHotState(workspaceId);
    const next = await readMediaInventory(workspaceId, signal);
    signal.throwIfAborted();
    const previous = inventory;
    inventory = next;
    hydrated = initialized;
    scanError = null;
    if (verifyAll) available.clear();
    verifyAll = false;
    for (const digest of imageDecodes.keys()) {
      if (!next.files.get(digest)?.some((asset) => asset.mimeType.toLowerCase().startsWith("image/"))) imageDecodes.delete(digest);
    }
    for (const digest of available.keys()) {
      if (next.files.get(digest)?.[0].sizeBytes !== previous?.files.get(digest)?.[0].sizeBytes) available.delete(digest);
    }
    for (const digest of failures.keys()) {
      const current = next.files.get(digest);
      const oldIds = new Set(previous?.files.get(digest)?.map((asset) => asset.mediaAssetId));
      if (!current || current.some((asset) => !oldIds.has(asset.mediaAssetId))) failures.delete(digest);
    }
    remaining.clear();
    digestById.clear();
    for (const [digest, assets] of next.files) {
      for (const asset of assets) digestById.set(asset.mediaAssetId, digest);
    }
    reconsiderActive();
    if (owner) staged = await readDownloadOffsets(owner, workspaceId);
    signal.throwIfAborted();
    report();
    verifying = new AbortController();
    const checkSignal = AbortSignal.any([signal, verifying.signal]);
    for (const [digest, assets] of next.files) {
      if (scanRequested) break;
      if (available.has(digest)) continue;
      await checkCache(assets[0], checkSignal);
      signal.throwIfAborted();
      if (!checkSignal.aborted && !available.has(digest)) {
        remaining.add(digest);
        reconsiderActive();
      }
    }
    verifying = null;
    if (owner && hydrated && !scanRequested) {
      const obsolete = new Set([...staged.keys()].filter((digest) => !remaining.has(digest)));
      const removed = await discardDownloadParts({ owner, signal, requireCurrent }, workspaceId, obsolete);
      for (const digest of removed) scope.onStaged(digest, null);
    }
  }

  function canDownload(): boolean {
    return owner !== null && navigator.onLine !== false && !storageFull && !signal.aborted;
  }

  function priorityDigest(before: string | null): string | undefined {
    for (const id of priority) {
      const digest = digestById.get(id);
      // A scan may not have reached the active digest yet.
      if (digest === before) break;
      if (digest && remaining.has(digest) && (failures.get(digest)?.retryAt ?? 0) <= Date.now()) return digest;
    }
    return undefined;
  }

  function reconsiderActive(): void {
    if (!active || !inventory) return;
    const { asset, controller } = active;
    const current = inventory.files.get(asset.sha256);
    const preferred = canDownload() ? priorityDigest(asset.sha256) : undefined;
    if (!current?.some((item) => item.mediaAssetId === asset.mediaAssetId && item.sizeBytes === asset.sizeBytes)
      || preferred !== undefined) {
      controller.abort();
    }
  }

  async function download(assets: ReadonlyArray<MediaAsset>): Promise<void> {
    for (const asset of assets) {
      const controller = new AbortController();
      active = { asset, controller };
      try {
        await loadMediaFile(asset, recovery, scope, { signal: controller.signal, priority: "bulk" });
        return;
      } catch (error) {
        if (controller.signal.aborted || signal.aborted) return;
        const reason = mediaFailure(error);
        if (reason === "space" && storageFull) return;
        if (asset !== assets.at(-1) && (reason === "missing" || reason === "corrupt" || reason === "temporary")) {
          console.warn("Trying another reference for the same file", { workspaceId, mediaAssetId: asset.mediaAssetId, reason });
          continue;
        }
        fail(asset, error);
        return;
      } finally {
        active = null;
      }
    }
  }

  function wake(): void {
    if (signal.aborted || checking) return;
    window.clearTimeout(retryTimer);
    if (scanRequested) {
      void scan().catch((error: unknown) => {
        if (signal.aborted) return;
        recovery.markFailed(error);
        scanError = mediaFailure(error);
        console.warn("Offline media reconciliation failed", { workspaceId, error });
      }).finally(() => {
        checking = false;
        report();
        wake();
      });
      return;
    }
    if (scanError === "temporary") retryTimer = window.setTimeout(refresh, 30_000);
    if (scanError || !inventory || active || !canDownload()) return;
    let digest = priorityDigest(null);
    let retryAt = Infinity;
    if (!digest) {
      for (const candidate of remaining) {
        const due = failures.get(candidate)?.retryAt ?? 0;
        if (due <= Date.now()) {
          digest = candidate;
          break;
        }
        retryAt = Math.min(retryAt, due);
      }
    }
    const selected = digest && inventory.files.get(digest);
    if (selected) {
      void download(selected).finally(() => {
        progress();
        wake();
      });
      progress();
    } else if (Number.isFinite(retryAt)) {
      retryTimer = window.setTimeout(wake, Math.max(0, retryAt - Date.now()));
    }
  }

  function reconcile(): void {
    scanRequested = true;
    verifying?.abort();
    wake();
  }

  function refresh(): void {
    verifyAll = true;
    reconcile();
  }

  function retry(): void {
    storageFull = false;
    failures.clear();
    refresh();
    reload(null);
  }

  function reconnect(): void {
    for (const [digest, failure] of failures) {
      if (failure.reason === "offline" || failure.reason === "temporary" || failure.reason === "corrupt") failures.delete(digest);
    }
    refresh();
    reload(null);
  }

  function onVisible(): void {
    if (document.visibilityState === "visible") refresh();
  }

  if (channel) {
    let incoming = Promise.resolve();
    channel.onmessage = ({ data }: MessageEvent<string | StagingChange>) => {
      if (signal.aborted) return;
      if (typeof data !== "string") {
        updateStaging(data);
        return;
      }
      staged.delete(data);
      incoming = incoming.then(async () => {
        const asset = inventory?.files.get(data)?.[0];
        if (!signal.aborted && asset && (!available.has(data) || imageDecodes.has(data))) await checkCache(asset, signal);
      });
    };
  }
  window.addEventListener("online", reconnect);
  window.addEventListener("offline", report);
  document.addEventListener("visibilitychange", onVisible);
  signal.addEventListener("abort", () => {
    window.clearTimeout(retryTimer);
    window.clearTimeout(publishTimer);
    channel?.close();
    window.removeEventListener("online", reconnect);
    window.removeEventListener("offline", report);
    document.removeEventListener("visibilitychange", onVisible);
  }, { once: true });
  wake();
  return {
    scope, reconcile, refresh, retry,
    wake() {
      if (!hydrated || scanError !== null) reconcile();
      else if (!inventory || inventory.files.size !== available.size) wake();
    },
    prioritize(ids: ReadonlyArray<string>) {
      priority = ids;
      reconsiderActive();
      wake();
    },
  };
}
