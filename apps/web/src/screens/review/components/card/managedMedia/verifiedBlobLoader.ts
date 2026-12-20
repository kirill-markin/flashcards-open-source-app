import { bindSessionIdentitySignal } from "../../../../../api/transport/transport";
import { calculateSha256Hex as digestMediaBytes } from "../../../../../media/mediaCrypto";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { requestMedia, type DeferBackground, type MediaDemand } from "./mediaDemand";
import {
  discardDownloadParts, downloadRangeBytes, publishMediaDownload, readDownloadPart, requireDownloadSpace,
  storeDownloadPart, type DownloadOwner,
} from "../../../../../localDb/mediaTransfers/offlineMedia";
import type { SyncCacheOwner } from "../../../../../localDb/sync/cloudSettings";
import { MediaFileError, mediaFailure } from "../../../../../media/offlineMediaErrors";
import { loadMediaAssetDownloadUrl } from "../../../../../api";
import type { IndexedDbOpenRecoveryState } from "../../../../../appError/AppErrorContext";
import { loadMediaAssetRecord } from "../../../../../localDb/mediaAssets";
import {
  loadMediaBlobCacheRecord,
  writeMediaBlobCacheRecord,
  type MediaBlobCacheRecord,
} from "../../../../../localDb/mediaTransfers";
import type { MediaAsset, PresignedMediaAssetDownload } from "../../../../../types";

const MANAGED_MEDIA_DOWNLOAD_ATTEMPT_COUNT = 2;
const inMemoryBytes = 2 * downloadRangeBytes;

export type ManagedMediaBlobLoadResult = Readonly<{
  mediaAsset: MediaAsset;
  cacheRecord: MediaBlobCacheRecord;
}>;
type ManagedMediaDownloadRange = Readonly<{
  startByte: number;
  endByte: number;
}>;
export type ReportImageDecode = (result: "decoded" | "unreadable") => void;

export type MediaDownloadScope = Readonly<{
  signal: AbortSignal;
  owner: SyncCacheOwner | null;
  requireCurrent: () => void;
  requireNetwork: (asset: MediaAsset) => Promise<void>;
  readCache: (asset: MediaAsset, signal: AbortSignal) => Promise<MediaBlobCacheRecord | null>;
  onStored: (asset: MediaAsset, record: MediaBlobCacheRecord) => void;
  hasReplacement: (asset: MediaAsset, createdAt: string) => boolean;
  trackImageDecode: (asset: MediaAsset, createdAt: string) => ReportImageDecode | undefined;
  onStaged: (digest: string, offset: number | null) => void;
  storageFull: () => boolean;
  onStorageFull: (asset: MediaAsset) => void;
}>;

export async function waitForRecoveryGuardedManagedMediaPhase<ResultType>(
  createPhase: () => Promise<ResultType>,
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState,
): Promise<ResultType> {
  try {
    indexedDbOpenRecoveryState.throwIfFailed();
    const result = await createPhase();
    indexedDbOpenRecoveryState.throwIfFailed();
    return result;
  } catch (error) {
    indexedDbOpenRecoveryState.throwIfFailed();
    indexedDbOpenRecoveryState.markFailed(error);
    indexedDbOpenRecoveryState.throwIfFailed();
    throw error;
  }
}

export function readErrorName(error: unknown): string {
  if (error instanceof Error && error.name.trim() !== "") {
    return error.name;
  }

  return typeof error;
}

export function readErrorMessage(error: unknown): string {
  const message = error instanceof Error && error.message.trim() !== "" ? error.message : String(error);
  return message.replace(/https?:\/\/[^\s]+/gi, "[URL]");
}

function warnManagedMediaDownloadRetry(
  workspaceId: string,
  mediaAssetId: string,
  sha256: string,
  attemptNumber: number,
  error: unknown,
): void {
  console.warn("Managed media signed URL download retrying", {
    workspaceId,
    mediaAssetId,
    sha256,
    attemptNumber,
    errorName: readErrorName(error),
    errorMessage: readErrorMessage(error),
  });
}

function assertUsableMediaBlobCacheRecord(
  mediaAsset: MediaAsset,
  cacheRecord: MediaBlobCacheRecord,
): void {
  if (cacheRecord.sha256 !== mediaAsset.sha256) {
    throw new MediaFileError("corrupt", `Managed media cache sha256 mismatch: workspaceId=${mediaAsset.workspaceId}, mediaAssetId=${mediaAsset.mediaAssetId}, expectedSha256=${mediaAsset.sha256}, actualSha256=${cacheRecord.sha256}`);
  }

  if (cacheRecord.sizeBytes !== mediaAsset.sizeBytes) {
    throw new MediaFileError("corrupt", `Managed media cache size metadata mismatch: workspaceId=${mediaAsset.workspaceId}, mediaAssetId=${mediaAsset.mediaAssetId}, sha256=${mediaAsset.sha256}, expectedSizeBytes=${mediaAsset.sizeBytes}, actualSizeBytes=${cacheRecord.sizeBytes}`);
  }

  if (cacheRecord.blob?.size !== mediaAsset.sizeBytes) {
    throw new MediaFileError("corrupt", `Managed media cache blob size mismatch: workspaceId=${mediaAsset.workspaceId}, mediaAssetId=${mediaAsset.mediaAssetId}, sha256=${mediaAsset.sha256}, expectedSizeBytes=${mediaAsset.sizeBytes}, actualSizeBytes=${cacheRecord.blob?.size}`);
  }
}

function assertDownloadMediaAssetMatchesLocal(localMediaAsset: MediaAsset, downloadMediaAsset: MediaAsset): void {
  if (downloadMediaAsset.workspaceId !== localMediaAsset.workspaceId) {
    throw new MediaFileError("corrupt", `Managed media download asset workspace mismatch: expectedWorkspaceId=${localMediaAsset.workspaceId}, actualWorkspaceId=${downloadMediaAsset.workspaceId}, mediaAssetId=${localMediaAsset.mediaAssetId}`);
  }

  if (downloadMediaAsset.mediaAssetId !== localMediaAsset.mediaAssetId) {
    throw new MediaFileError("corrupt", `Managed media download asset id mismatch: workspaceId=${localMediaAsset.workspaceId}, expectedMediaAssetId=${localMediaAsset.mediaAssetId}, actualMediaAssetId=${downloadMediaAsset.mediaAssetId}`);
  }

  if (downloadMediaAsset.sha256 !== localMediaAsset.sha256) {
    throw new MediaFileError("corrupt", `Managed media download asset sha256 mismatch: workspaceId=${localMediaAsset.workspaceId}, mediaAssetId=${localMediaAsset.mediaAssetId}, expectedSha256=${localMediaAsset.sha256}, actualSha256=${downloadMediaAsset.sha256}`);
  }

  if (downloadMediaAsset.sizeBytes !== localMediaAsset.sizeBytes) {
    throw new MediaFileError("corrupt", `Managed media download asset size mismatch: workspaceId=${localMediaAsset.workspaceId}, mediaAssetId=${localMediaAsset.mediaAssetId}, expectedSizeBytes=${localMediaAsset.sizeBytes}, actualSizeBytes=${downloadMediaAsset.sizeBytes}`);
  }

  if (downloadMediaAsset.deletedAt !== null) {
    throw new Error(`Managed media download asset is deleted: workspaceId=${localMediaAsset.workspaceId}, mediaAssetId=${localMediaAsset.mediaAssetId}, deletedAt=${downloadMediaAsset.deletedAt}`);
  }
}

async function readRepairableCache(
  asset: MediaAsset, signal: AbortSignal, scope: MediaDownloadScope | null,
): Promise<MediaBlobCacheRecord | null> {
  try {
    return await (scope ? scope.readCache(asset, signal) : readVerifiedMediaCache(asset, signal));
  } catch (error) {
    if (mediaFailure(error) !== "corrupt" || navigator.onLine === false) throw error;
    console.warn("Repairing invalid cached media", { workspaceId: asset.workspaceId, mediaAssetId: asset.mediaAssetId });
    return null;
  }
}

export async function loadManagedMediaBlob(
  workspaceId: string,
  mediaAssetId: string,
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState,
  scope: MediaDownloadScope | null,
  demand: MediaDemand,
): Promise<ManagedMediaBlobLoadResult | null> {
  scope?.signal.throwIfAborted();
  indexedDbOpenRecoveryState.throwIfFailed();
  const mediaAsset = await waitForRecoveryGuardedManagedMediaPhase(
    () => loadMediaAssetRecord(workspaceId, mediaAssetId),
    indexedDbOpenRecoveryState,
  );
  indexedDbOpenRecoveryState.throwIfFailed();
  if (mediaAsset === null || mediaAsset.deletedAt !== null) {
    return null;
  }

  indexedDbOpenRecoveryState.throwIfFailed();
  const cacheRecord = await waitForRecoveryGuardedManagedMediaPhase(
    () => loadMediaFile(mediaAsset, indexedDbOpenRecoveryState, scope, demand),
    indexedDbOpenRecoveryState,
  );
  indexedDbOpenRecoveryState.throwIfFailed();
  scope?.signal.throwIfAborted();
  const { blob } = cacheRecord;
  return {
    mediaAsset,
    cacheRecord: blob.type === mediaAsset.mimeType ? cacheRecord : {
      ...cacheRecord, mimeType: mediaAsset.mimeType, blob: blob.slice(0, blob.size, mediaAsset.mimeType),
    },
  };
}

async function fetchRange(
  asset: MediaAsset, download: PresignedMediaAssetDownload, range: ManagedMediaDownloadRange, signal: AbortSignal,
): Promise<ArrayBuffer> {
  const header = `bytes=${range.startByte}-${range.endByte}`;
  const length = range.endByte - range.startByte + 1;
  const details = `workspaceId=${asset.workspaceId}, mediaAssetId=${asset.mediaAssetId}, range=${header}`;
  try {
    const response = await fetch(download.url, {
      method: download.method, headers: { Range: header },
      signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
    });
    if (response.status !== 206 && !(response.status === 200 && length === asset.sizeBytes)) {
      await response.body?.cancel();
      throw new MediaFileError(response.status === 404 ? "missing" : "temporary",
        `Managed media ranged download failed: ${details}, status=${response.status}`);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new MediaFileError("temporary", `Empty media response: ${details}`);
    const bytes = new Uint8Array(length);
    let offset = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > length) {
        await reader.cancel();
        throw new MediaFileError("corrupt", `Oversized media response: ${details}`);
      }
      bytes.set(value, offset);
      offset += value.length;
    }
    if (offset !== length) throw new MediaFileError("temporary", `Truncated media response: ${details}, received=${offset}`);
    return bytes.buffer;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof MediaFileError) throw error;
    throw new MediaFileError("temporary", `Managed media request failed: ${details}, error=${readErrorName(error)}`);
  }
}

function createRangeReader(asset: MediaAsset, scope: MediaDownloadScope | null, signal: AbortSignal) {
  let download: PresignedMediaAssetDownload | null = null;
  return async (range: ManagedMediaDownloadRange): Promise<ArrayBuffer> => {
    for (let attempt = 1; ; attempt += 1) {
      signal.throwIfAborted();
      await scope?.requireNetwork(asset);
      signal.throwIfAborted();
      if (!download || !(Date.parse(download.expiresAt) > Date.now() + 120_000)) {
        const result = await loadMediaAssetDownloadUrl(asset.workspaceId, asset.mediaAssetId,
          AbortSignal.any([signal, AbortSignal.timeout(60_000)]));
        assertDownloadMediaAssetMatchesLocal(asset, result.mediaAsset);
        download = result.download;
      }
      signal.throwIfAborted();
      try {
        return await fetchRange(asset, download, range, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (mediaFailure(error) !== "temporary" || attempt >= MANAGED_MEDIA_DOWNLOAD_ATTEMPT_COUNT) throw error;
        warnManagedMediaDownloadRetry(asset.workspaceId, asset.mediaAssetId, asset.sha256, attempt, error);
        download = null;
      }
    }
  };
}

async function verifyBlob(asset: MediaAsset, blob: Blob, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const chunkSize = 1024 * 1024;
  let actual: string;
  try {
    if (blob.size <= inMemoryBytes) {
      actual = await digestMediaBytes(await blob.arrayBuffer());
    } else {
      const hash = sha256.create();
      for (let offset = 0; offset < blob.size; offset += chunkSize) {
        const bytes = await blob.slice(offset, offset + chunkSize).arrayBuffer();
        signal.throwIfAborted();
        hash.update(new Uint8Array(bytes));
      }
      actual = bytesToHex(hash.digest());
    }
  } catch (error) {
    signal.throwIfAborted();
    throw new MediaFileError("corrupt", `Unreadable media: sha256=${asset.sha256}, error=${readErrorName(error)}`);
  }
  signal.throwIfAborted();
  if (actual !== asset.sha256) {
    throw new MediaFileError("corrupt", `Managed media sha256 mismatch: expected=${asset.sha256}, actual=${actual}`);
  }
}

export async function readVerifiedMediaCache(
  asset: MediaAsset, signal: AbortSignal,
): Promise<MediaBlobCacheRecord | null> {
  const cached = await loadMediaBlobCacheRecord(asset.sha256);
  signal.throwIfAborted();
  if (cached === null) return null;
  assertUsableMediaBlobCacheRecord(asset, cached);
  await verifyBlob(asset, cached.blob, signal);
  return cached;
}

async function resumePart(
  context: DownloadOwner, asset: MediaAsset, offset: number, length: number,
): Promise<Blob | null> {
  const part = await readDownloadPart(context.owner, asset, offset);
  if (!part) return null;
  if (part.blob?.size === length) {
    try {
      if (await digestMediaBytes(await part.blob.arrayBuffer()) === part.checksum) return part.blob;
    } catch (error) {
      context.signal.throwIfAborted();
      console.warn("Unreadable media range", { offset, errorName: readErrorName(error) });
    }
  }
  console.warn("Replacing invalid media range", { mediaAssetId: asset.mediaAssetId, offset });
  return null;
}

async function downloadVerifiedMediaBlob(
  asset: MediaAsset, scope: MediaDownloadScope | null, context: DownloadOwner | null, signal: AbortSignal,
  visible: () => boolean,
): Promise<Readonly<{ blob: Blob; stagedBytes: number }>> {
  if (!Number.isSafeInteger(asset.sizeBytes) || asset.sizeBytes < 0) {
    throw new MediaFileError("corrupt", `Invalid media size: ${asset.sizeBytes}`);
  }
  const readRange = createRangeReader(asset, scope, signal);
  const parts: Blob[] = [];
  let stagedBytes = 0;
  const size = downloadRangeBytes;
  for (let offset = 0; offset < asset.sizeBytes; offset += size) {
    signal.throwIfAborted();
    const length = Math.min(size, asset.sizeBytes - offset);
    if (context && asset.sizeBytes > size) {
      const stored = await resumePart(context, asset, offset, length);
      if (stored) {
        parts.push(stored);
        stagedBytes += length;
        continue;
      }
    }
    if (scope && !visible()) {
      if (scope.storageFull()) throw new MediaFileError("space", "Media downloads paused for storage.");
      try {
        await requireDownloadSpace(asset.sizeBytes - offset);
      } catch (error) {
        // A visible consumer can join the shared task while the estimate is pending.
        if (mediaFailure(error) !== "space" || !visible()) throw error;
      }
    }
    const bytes = await readRange({ startByte: offset, endByte: offset + length - 1 });
    signal.throwIfAborted();
    const blob = new Blob([bytes]);
    // Once a range stays in memory, keep the rest there so staged bytes remain a prefix.
    if (context && asset.sizeBytes > size && stagedBytes === offset) {
      try {
        await storeDownloadPart(context, asset, offset, { blob, checksum: await digestMediaBytes(bytes) });
      } catch (error) {
        signal.throwIfAborted();
        // Visible Review can finish the tail within the same memory budget as small-file verification.
        if (mediaFailure(error) !== "space" || !visible() || asset.sizeBytes - offset > inMemoryBytes) throw error;
        parts.push(blob);
        continue;
      }
      scope?.onStaged(asset.sha256, offset);
      // Keep database-backed handles, never the received buffers, through final assembly.
      const stored = await readDownloadPart(context.owner, asset, offset);
      if (!stored || stored.blob.size !== length) throw new MediaFileError("temporary", "Stored media range disappeared.");
      parts.push(stored.blob);
      stagedBytes += length;
    } else {
      parts.push(blob);
    }
  }
  const blob = new Blob(parts, { type: asset.mimeType });
  try {
    await verifyBlob(asset, blob, signal);
  } catch (error) {
    if (context && mediaFailure(error) === "corrupt") {
      const removed = await discardDownloadParts(context, asset.workspaceId, new Set([asset.sha256]));
      if (removed.has(asset.sha256)) scope?.onStaged(asset.sha256, null);
    }
    throw error;
  }
  return { blob, stagedBytes };
}

async function downloadMediaBlobCacheRecord(
  asset: MediaAsset, recovery: IndexedDbOpenRecoveryState, scope: MediaDownloadScope | null, signal: AbortSignal,
  visible: () => boolean, deferBackground: DeferBackground,
): Promise<MediaBlobCacheRecord> {
  async function download(): Promise<MediaBlobCacheRecord> {
    signal.throwIfAborted();
    recovery.throwIfFailed();
    await scope?.requireNetwork(asset);
    const context = scope?.owner ? { owner: scope.owner, signal, requireCurrent: scope.requireCurrent } : null;
    const { blob, stagedBytes } = await downloadVerifiedMediaBlob(asset, scope, context, signal, visible);
    signal.throwIfAborted();
    recovery.throwIfFailed();
    const now = new Date().toISOString();
    const record = {
      sha256: asset.sha256, mimeType: asset.mimeType, sizeBytes: asset.sizeBytes, blob,
      createdAt: now, lastAccessedAt: now, sourceMediaAssetId: asset.mediaAssetId,
    };
    if (scope === null) {
      await writeMediaBlobCacheRecord(record);
    } else {
      if (!context) throw new MediaFileError("syncing", "Media owner is unverified.");
      if (scope.storageFull() && !visible()) return record;
      try {
        await publishMediaDownload(context, asset, record, stagedBytes);
      } catch (error) {
        if (mediaFailure(error) !== "space") throw error;
        scope.onStorageFull(asset);
        return record;
      }
      signal.throwIfAborted();
      scope.onStored(asset, record);
    }
    return record;
  }
  if (!navigator.locks?.request) return download();
  const name = `flashcards-media:${asset.sha256}`;
  async function underLock(): Promise<MediaBlobCacheRecord> {
    signal.throwIfAborted();
    const cached = await readRepairableCache(asset, signal, scope);
    if (cached !== null) return cached;
    return download();
  }
  if (!scope) return navigator.locks.request(name, { signal }, underLock);
  const result = await navigator.locks.request(name, { ifAvailable: true }, (lock) => lock ? underLock() : null);
  if (result !== null) return result;
  signal.throwIfAborted();
  const resumeBackground = deferBackground(new MediaFileError("syncing", "Another tab is downloading this file."));
  return navigator.locks.request(name, { signal }, () => {
    resumeBackground();
    return underLock();
  });
}

export async function loadMediaFile(
  asset: MediaAsset, recovery: IndexedDbOpenRecoveryState, scope: MediaDownloadScope | null, request: MediaDemand,
): Promise<MediaBlobCacheRecord> {
  const lifetime = scope?.signal ?? recovery.signal;
  const signal = AbortSignal.any([request.signal, lifetime]);
  signal.throwIfAborted();
  if (!scope) {
    const cached = await loadMediaBlobCacheRecord(asset.sha256);
    recovery.throwIfFailed();
    signal.throwIfAborted();
    if (cached) {
      assertUsableMediaBlobCacheRecord(asset, cached);
      await writeMediaBlobCacheRecord({ ...cached, lastAccessedAt: new Date().toISOString() });
      return cached;
    }
  }

  const record = await requestMedia(lifetime, asset, { ...request, signal }, async (taskSignal, visible, deferBackground) => {
    const binding = bindSessionIdentitySignal(taskSignal);
    try {
      if (scope) {
        const cached = await readRepairableCache(asset, binding.signal, scope);
        if (cached) return cached;
      }
      if (navigator.onLine === false) throw new MediaFileError("offline", "Media is unavailable offline.");
      return await downloadMediaBlobCacheRecord(asset, recovery, scope, binding.signal, visible, deferBackground);
    } catch (error) {
      binding.signal.throwIfAborted();
      if (mediaFailure(error) === "space") scope?.onStorageFull(asset);
      throw error;
    } finally {
      binding.dispose();
    }
  });
  signal.throwIfAborted();
  assertUsableMediaBlobCacheRecord(asset, record);
  return record;
}
