import { ApiError } from "../api/transport/errors";
import { IndexedDbStorageFullError, isNativeIndexedDbStorageFull } from "../localDb/core/indexedDbStorageFull";

export type MediaFailure = "offline" | "temporary" | "missing" | "space" | "corrupt" | "syncing";

export class MediaFileError extends Error {
  constructor(readonly reason: MediaFailure, message: string) {
    super(message);
  }
}

export function mediaFailure(error: unknown): MediaFailure {
  if (error instanceof MediaFileError) return error.reason;
  if (error instanceof IndexedDbStorageFullError || isNativeIndexedDbStorageFull(error)) return "space";
  if (error instanceof ApiError && error.statusCode === 404
    && (error.code === null || error.code === "MEDIA_ASSET_NOT_FOUND")) return "missing";
  return navigator.onLine === false ? "offline" : "temporary";
}
