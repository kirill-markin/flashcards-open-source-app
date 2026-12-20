/**
 * Decoded review images kept ready before their card side mounts, so the card shown after a rating
 * and a revealed answer paint their images on the first frame: docs/fsrs-scheduling-logic.md#non-blocking-review
 */
import { OfflineMediaContext } from "../../../../../appData/sync/mediaDownloads/offlineMedia";
import { useContext, useEffect, useInsertionEffect, useRef } from "react";
import type { AnalyticsReviewMode } from "../../../../../analytics/events";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  type IndexedDbOpenRecoveryState,
} from "../../../../../appError/AppErrorContext";
import { collectManagedMediaReferences, parseManagedImageMarkdownReferences } from "../../../../../media/managedMediaMarkdown";
import { MediaFileError } from "../../../../../media/offlineMediaErrors";
import type { Card, MediaAsset } from "../../../../../types";
import {
  acquireManagedMediaObjectUrl,
  releaseManagedMediaObjectUrl,
  type ManagedMediaObjectUrlLease,
} from "./objectUrlLease";
import {
  type MediaDownloadScope,
  loadManagedMediaBlob,
  readErrorMessage,
  readErrorName,
  waitForRecoveryGuardedManagedMediaPhase,
} from "./verifiedBlobLoader";

export type ManagedMediaImageDimensions = Readonly<{
  height: number;
  width: number;
}>;
export type PreparedReviewImage = Readonly<{
  blob: Blob;
  cacheCreatedAt: string;
  // Held so the browser keeps the decoded pixels for the card side's <img> with the same object URL.
  decodedImage: HTMLImageElement;
  imageDimensions: ManagedMediaImageDimensions | null;
  mediaAsset: MediaAsset;
  objectUrlLease: ManagedMediaObjectUrlLease;
}>;

// Keyed by workspace and media asset id because a card side knows only those before any async read.
const preparedReviewImages = new Map<string, PreparedReviewImage>();

function createPreparedReviewImageKey(workspaceId: string, mediaAssetId: string): string {
  return JSON.stringify([workspaceId, mediaAssetId]);
}

export function readManagedImageDimensions(image: HTMLImageElement): ManagedMediaImageDimensions | null {
  if (image.naturalWidth > 0 && image.naturalHeight > 0) {
    return {
      height: image.naturalHeight,
      width: image.naturalWidth,
    };
  }

  return null;
}

export async function loadManagedImageObjectUrl(
  url: string,
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState,
): Promise<HTMLImageElement> {
  indexedDbOpenRecoveryState.throwIfFailed();
  const image = new Image();
  const loadPromise = new Promise<HTMLImageElement>((resolve, reject) => {
    image.onload = (): void => resolve(image);
    image.onerror = (): void => {
      // A broken element always rejects decode(). Confirm with a fresh request for the leased local URL.
      if (typeof image.decode !== "function") {
        reject(new Error(`Managed media image load failed: objectUrl=${url}`));
        return;
      }
      const retry = new Image();
      retry.src = url;
      resolve(retry);
    };
  });
  image.src = url;

  try {
    return await waitForRecoveryGuardedManagedMediaPhase(() => loadPromise, indexedDbOpenRecoveryState);
  } catch (error) {
    indexedDbOpenRecoveryState.throwIfFailed();
    throw new Error(`Managed media image load failed: objectUrl=${url}, error=${readErrorMessage(error)}`);
  }
}

export async function decodeLoadedManagedImage(
  image: HTMLImageElement,
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState,
): Promise<void> {
  if (typeof image.decode !== "function") {
    return;
  }

  try {
    await waitForRecoveryGuardedManagedMediaPhase(() => image.decode(), indexedDbOpenRecoveryState);
    indexedDbOpenRecoveryState.throwIfFailed();
  } catch (error) {
    indexedDbOpenRecoveryState.throwIfFailed();
    const message = `Managed media image decode failed: objectUrl=${image.src}, error=${readErrorMessage(error)}`;
    if (error instanceof DOMException && error.name === "EncodingError") throw new MediaFileError("corrupt", message);
    throw new Error(message);
  }
}

/** Ready image media asset ids referenced by the given card side texts, in first-seen order. */
export function collectReviewImageMediaAssetIds(texts: ReadonlyArray<string>): ReadonlyArray<string> {
  const mediaAssetIds = new Set<string>();
  for (const text of texts) {
    for (const reference of parseManagedImageMarkdownReferences(text)) {
      if (reference.state === "ready") {
        mediaAssetIds.add(reference.mediaAssetId);
      }
    }
  }

  return [...mediaAssetIds];
}

export function getPreparedReviewImage(workspaceId: string, mediaAssetId: string): PreparedReviewImage | null {
  return preparedReviewImages.get(createPreparedReviewImageKey(workspaceId, mediaAssetId)) ?? null;
}

/** Releases every prepared image except the kept ids of `workspaceId`; a null workspace keeps nothing. */
export function releasePreparedImagesExcept(
  workspaceId: string | null,
  keptMediaAssetIds: ReadonlyArray<string>,
): void {
  const keptKeys = new Set(workspaceId === null
    ? []
    : keptMediaAssetIds.map((mediaAssetId) => createPreparedReviewImageKey(workspaceId, mediaAssetId)));
  for (const [key, preparedImage] of [...preparedReviewImages]) {
    if (keptKeys.has(key) === false) {
      preparedReviewImages.delete(key);
      releaseManagedMediaObjectUrl(preparedImage.objectUrlLease);
    }
  }
}

async function prepareReviewImage(
  workspaceId: string,
  mediaAssetId: string,
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState,
  signal: AbortSignal,
  scope: MediaDownloadScope | null,
): Promise<void> {
  const loadResult = await loadManagedMediaBlob(workspaceId, mediaAssetId, indexedDbOpenRecoveryState, scope,
    { signal, priority: "prepare" });
  if (
    signal.aborted
    || loadResult === null
    || loadResult.mediaAsset.mimeType.toLowerCase().startsWith("image/") === false
  ) {
    return;
  }

  const objectUrlLease = acquireManagedMediaObjectUrl(
    loadResult.mediaAsset, loadResult.cacheRecord.blob, loadResult.cacheRecord.createdAt,
  );
  let decodedImage: HTMLImageElement;
  try {
    decodedImage = await loadManagedImageObjectUrl(objectUrlLease.url, indexedDbOpenRecoveryState);
    await decodeLoadedManagedImage(decodedImage, indexedDbOpenRecoveryState);
  } catch (error) {
    releaseManagedMediaObjectUrl(objectUrlLease);
    throw error;
  }

  const key = createPreparedReviewImageKey(workspaceId, mediaAssetId);
  if (signal.aborted || preparedReviewImages.has(key)) {
    releaseManagedMediaObjectUrl(objectUrlLease);
    return;
  }

  preparedReviewImages.set(key, {
    blob: loadResult.cacheRecord.blob,
    cacheCreatedAt: loadResult.cacheRecord.createdAt,
    decodedImage,
    imageDimensions: readManagedImageDimensions(decodedImage),
    mediaAsset: loadResult.mediaAsset,
    objectUrlLease,
  });
}

export function usePreparedReviewImages(
  workspaceId: string | null,
  ownerKey: string,
  mode: AnalyticsReviewMode,
  review: ReadonlyArray<Card>,
  practice: ReadonlyArray<Card>,
  recovery: IndexedDbOpenRecoveryState,
): void {
  const offlineMedia = useContext(OfflineMediaContext);
  const pending = useRef(new Map<string, AbortController>());
  const pump = useRef<(() => void) | null>(null);
  // Activity detaches effects during settings navigation. Keep both modes warm until actual exit.
  useInsertionEffect(() => () => {
    pump.current = null;
    for (const controller of pending.current.values()) controller.abort();
    pending.current.clear();
    releasePreparedImagesExcept(null, []);
  }, [workspaceId, ownerKey, offlineMedia]);

  const [shown, next] = review;
  const [question, upcoming] = practice;
  useEffect(() => {
    if (workspaceId === null || offlineMedia?.isActive(workspaceId) === false) return;
    const pair = mode === "practice" ? [question, upcoming] : [shown, next];
    offlineMedia?.prioritize(pair.flatMap((card) => card ? [card.frontText, card.backText] : [])
      .flatMap(collectManagedMediaReferences).filter((ref) => ref.state === "ready").map((ref) => ref.mediaAssetId));
    const reviewTexts = [shown?.backText ?? "", next?.frontText ?? "", next?.backText ?? ""];
    const practiceTexts = [question?.frontText ?? "", question?.backText ?? "", upcoming?.frontText ?? "", upcoming?.backText ?? ""];
    const ids = collectReviewImageMediaAssetIds(mode === "practice"
      ? [...practiceTexts, shown?.frontText ?? "", ...reviewTexts]
      : [...reviewTexts, ...practiceTexts]);
    const kept = new Set([...ids, ...collectReviewImageMediaAssetIds([shown?.frontText ?? ""])]);
    releasePreparedImagesExcept(workspaceId, [...kept]);
    // Promotion must not abort a decode that is still needed on the new card.
    for (const [id, controller] of pending.current) {
      if (!kept.has(id)) {
        controller.abort();
        pending.current.delete(id);
      }
    }
    const queue = new Set(ids.filter((id) => !pending.current.has(id)));
    const scope = offlineMedia?.scope(workspaceId) ?? null;
    pump.current = () => {
      for (const id of queue) {
        if (scope?.signal.aborted || pending.current.size >= 2) return;
        if (pending.current.has(id)) continue;
        queue.delete(id);
        if (getPreparedReviewImage(workspaceId, id)) continue;
        const controller = new AbortController();
        pending.current.set(id, controller);
        void prepareReviewImage(workspaceId, id, recovery, controller.signal, scope).catch((error: unknown) => {
          if (controller.signal.aborted || scope?.signal.aborted || markIndexedDbOpenRecoveryFailureAndCheckActive(recovery, error)) return;
          console.warn("Review image preparation failed", {
            workspaceId, mediaAssetId: id, errorName: readErrorName(error), errorMessage: readErrorMessage(error),
          });
        }).finally(() => {
          if (pending.current.get(id) !== controller) return;
          pending.current.delete(id);
          pump.current?.();
        });
      }
    };
    pump.current();
    const unsubscribe = offlineMedia?.subscribeReload((changed) => {
      for (const id of ids) {
        if ((changed === null || changed.includes(id)) && !getPreparedReviewImage(workspaceId, id)) queue.add(id);
      }
      pump.current?.();
    });
    return () => {
      unsubscribe?.();
      pump.current = null;
    };
  }, [
    workspaceId, ownerKey, mode, recovery, offlineMedia, shown?.frontText, shown?.backText, next?.frontText, next?.backText,
    question?.frontText, question?.backText, upcoming?.frontText, upcoming?.backText,
  ]);
}
