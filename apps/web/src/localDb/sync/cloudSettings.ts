import { parsePendingReviewTiming, parseReviewTimingUpdate, parseReviewTimingVersions } from "../../apiContracts/account";
import { requestStudyState, type StudyState } from "../reviews/studyState";
import type { CloudSettings, PendingReviewTiming, ReviewTimingPreferences, ReviewTimingVersions } from "../../types";
import {
  closeDatabaseAfter,
  closeDatabaseAfterWrite,
  type CloudSettingsRecord,
  type ContinueReadwriteRequest,
  type DatabaseStores,
  getFromStore,
  runReadwrite,
} from "../core/database";
import {
  requestPracticeHistoryCheckpoint,
  resetReviewModeCheckpointsInTransaction,
  reviewModeScope,
} from "../reviews/reviewModes";

export type VerifiedSyncAccount = Readonly<{ canonicalAccountId: string; linkedAccountIds: ReadonlyArray<string> }>;
export type SyncCacheOwner = Readonly<{
  userId: string;
  installationId: string;
  syncAccount?: VerifiedSyncAccount;
  signal?: AbortSignal;
}>;

export class SyncCacheOwnerChangedError extends Error {
  override readonly name = "SyncCacheOwnerChangedError";
}

const cloudSettingsKey = "cloud_settings";

export type ReviewTimingState = Readonly<{
  pendingReviewTiming?: PendingReviewTiming;
  confirmedReviewTiming?: Readonly<{ values: Partial<ReviewTimingPreferences>; versions: ReviewTimingVersions }>;
}>;

type StoredCloudSettings = CloudSettingsRecord & ReviewTimingState & Readonly<{ canonicalAccountId?: string }>;

function requireSyncCacheOwner(record: StoredCloudSettings | undefined, owner: SyncCacheOwner): StoredCloudSettings {
  if (record?.settings.linkedUserId !== owner.userId || record.settings.installationId !== owner.installationId
    || (owner.syncAccount !== undefined && (record.canonicalAccountId ?? owner.userId) !== owner.syncAccount.canonicalAccountId)) {
    throw new SyncCacheOwnerChangedError("Local sync cache ownership changed. Reload the page.");
  }
  return record;
}

function requireAccountContinuity(account: VerifiedSyncAccount, previousAccountId: string): void {
  // A pre-merge tab cannot prove that its account includes the new owner.
  if (previousAccountId !== account.canonicalAccountId && !account.linkedAccountIds.includes(previousAccountId)) {
    throw new SyncCacheOwnerChangedError("The verified account changed during sync. Reload the page.");
  }
}

function readReviewTiming(record: StoredCloudSettings): ReviewTimingState {
  const { linkedUserId, installationId } = record.settings;
  const { pendingReviewTiming, confirmedReviewTiming } = record;
  return {
    pendingReviewTiming: pendingReviewTiming === undefined || linkedUserId === null ? undefined
      : parsePendingReviewTiming(pendingReviewTiming, linkedUserId, installationId),
    confirmedReviewTiming: confirmedReviewTiming === undefined ? undefined : {
      values: parseReviewTimingUpdate(confirmedReviewTiming.values, "cached review timing preferences", "values"),
      versions: parseReviewTimingVersions(confirmedReviewTiming.versions),
    },
  };
}

export async function loadReviewTiming(): Promise<(SyncCacheOwner & ReviewTimingState) | null> {
  const record = await closeDatabaseAfter((database) => getFromStore<StoredCloudSettings>(database, "meta", cloudSettingsKey));
  if (record?.settings.linkedUserId == null) return null;
  return { userId: record.settings.linkedUserId, installationId: record.settings.installationId, ...readReviewTiming(record) };
}

export function withSyncCacheOwner(
  transaction: IDBTransaction,
  continueRequest: ContinueReadwriteRequest,
  owner: SyncCacheOwner,
  write: (record: StoredCloudSettings) => void,
): void {
  const request = transaction.objectStore("meta").get(cloudSettingsKey) as IDBRequest<StoredCloudSettings | undefined>;
  continueRequest(request, (record) => write(requireSyncCacheOwner(record, owner)));
}

export async function bindReviewModeSyncAccount(
  owner: SyncCacheOwner & Readonly<{ workspaceId: string }>,
  account: VerifiedSyncAccount,
  requireCurrentSync: () => void,
): Promise<void> {
  const { userId, installationId } = owner;
  const scope = reviewModeScope(owner.workspaceId, owner);
  await closeDatabaseAfterWrite((database) => runReadwrite(database, ["meta", "studyState"], (transaction, next) => {
    withSyncCacheOwner(transaction, next, { userId, installationId }, (record) => {
      requireCurrentSync();
      requireAccountContinuity(account, record.canonicalAccountId ?? userId);
      next(requestPracticeHistoryCheckpoint(transaction, scope), (checkpoint) => {
        requireCurrentSync();
        const previousAccountId = checkpoint?.canonicalAccountId ?? userId;
        if (previousAccountId !== account.canonicalAccountId) {
          requireAccountContinuity(account, previousAccountId);
          next(requestStudyState(transaction, scope), (state) => {
            if (state) transaction.objectStore("studyState").put({
              ...state, stack: [], generation: state.generation + 1, cursor: 0,
            } satisfies StudyState);
          });
          resetReviewModeCheckpointsInTransaction(transaction, scope, account.canonicalAccountId);
        }
        // A foreground revalidation can publish a verified session without rebuilding cloud settings.
        if ((record.canonicalAccountId ?? userId) !== account.canonicalAccountId) {
          transaction.objectStore("meta").put({ ...record, canonicalAccountId: account.canonicalAccountId } satisfies StoredCloudSettings);
        }
      });
    });
    return null;
  }));
}

export async function updateReviewTiming(
  owner: SyncCacheOwner,
  update: (previous: ReviewTimingState) => ReviewTimingState,
): Promise<ReviewTimingState> {
  let result: ReviewTimingState = {};
  await closeDatabaseAfterWrite((database) => runReadwrite(database, ["meta"], (transaction, continueRequest) => {
    withSyncCacheOwner(transaction, continueRequest, owner, (record) => {
      const previous = readReviewTiming(record);
      result = update(previous);
      if (result !== previous) {
        transaction.objectStore("meta").put({ ...record, ...result } satisfies StoredCloudSettings);
      }
    });
    return null;
  }));
  return result;
}

export function runSyncCacheWrite(
  database: IDBDatabase,
  stores: ReadonlyArray<DatabaseStores>,
  owner: SyncCacheOwner | undefined,
  write: (transaction: IDBTransaction, continueRequest: ContinueReadwriteRequest) => void,
): Promise<void> {
  return runReadwrite(database, owner === undefined ? stores : [...new Set([...stores, "meta" as const])], (transaction, continueRequest) => {
    const signal = owner?.signal;
    const next: ContinueReadwriteRequest = signal === undefined ? continueRequest : (request, onSuccess) =>
      continueRequest(request, (result) => {
        signal.throwIfAborted();
        onSuccess(result);
      });
    const writePage = () => write(transaction, next);
    if (owner === undefined) writePage();
    else withSyncCacheOwner(transaction, next, owner, writePage);
    return null;
  });
}

export type PersistentStorageState = Readonly<{
  persisted: boolean | null;
  quota: number | null;
  usage: number | null;
  errorName: string | null;
  persistAttempted: boolean;
  persistGranted: boolean | null;
}>;

function createPersistentStorageState(
  persisted: boolean | null,
  quota: number | null,
  usage: number | null,
  errorName: string | null,
  persistAttempted: boolean,
  persistGranted: boolean | null,
): PersistentStorageState {
  return {
    persisted,
    quota,
    usage,
    errorName,
    persistAttempted,
    persistGranted,
  };
}

function readNamedErrorName(error: unknown): string | null {
  if (typeof error !== "object" || error === null || "name" in error === false) {
    return null;
  }

  const errorName = (error as Readonly<{ name: unknown }>).name;
  return typeof errorName === "string" && errorName.trim() !== "" ? errorName : null;
}

function getStorageErrorName(error: unknown): string {
  return readNamedErrorName(error) ?? "Error";
}

export async function loadCloudSettings(owner?: SyncCacheOwner): Promise<CloudSettings | null> {
  const cloudSettingsRecord = await closeDatabaseAfter((database) => getFromStore<StoredCloudSettings>(database, "meta", cloudSettingsKey));
  if (owner !== undefined) requireSyncCacheOwner(cloudSettingsRecord, owner);
  return cloudSettingsRecord?.settings ?? null;
}

export async function putCloudSettings(
  { syncAccount, ...settings }: CloudSettings & Readonly<{ syncAccount?: VerifiedSyncAccount }>,
  verification?: Readonly<{
    requireCurrent: () => void;
    creation?: "initialization" | "guest_conversion" | "recovery";
  }>,
): Promise<void> {
  await closeDatabaseAfterWrite((database) => runReadwrite(database, ["meta"], (transaction, continueRequest) => {
    const store = transaction.objectStore("meta");
    const request = store.get(cloudSettingsKey) as IDBRequest<StoredCloudSettings | undefined>;
    continueRequest(request, (previous) => {
      verification?.requireCurrent();
      const sameOwner = previous?.settings.linkedUserId === settings.linkedUserId
        && previous.settings.installationId === settings.installationId;
      if (syncAccount !== undefined) {
        const canCreate = verification?.creation !== undefined && previous?.settings.linkedUserId == null;
        if (settings.linkedUserId === null || (!sameOwner && !canCreate)) {
          throw new SyncCacheOwnerChangedError("Local sync cache ownership changed. Reload the page.");
        }
        requireAccountContinuity(syncAccount, previous?.canonicalAccountId ?? settings.linkedUserId);
      }
      const write = store.put({
        key: cloudSettingsKey,
        settings,
        canonicalAccountId: syncAccount?.canonicalAccountId ?? (sameOwner ? previous.canonicalAccountId : undefined)
          ?? settings.linkedUserId ?? undefined,
        ...(sameOwner ? { pendingReviewTiming: previous.pendingReviewTiming, confirmedReviewTiming: previous.confirmedReviewTiming } : {}),
      } satisfies StoredCloudSettings);
      if (verification !== undefined) continueRequest(write, verification.requireCurrent);
    });
    return request;
  }));
}

export async function clearCloudSettings(): Promise<void> {
  await closeDatabaseAfterWrite(async (database) => {
    await runReadwrite(database, ["meta"], (transaction) => transaction.objectStore("meta").delete(cloudSettingsKey));
  });
}

export async function ensurePersistentStorage(): Promise<PersistentStorageState> {
  const storageManager = navigator.storage;
  if (storageManager === undefined) {
    return createPersistentStorageState(null, null, null, null, false, null);
  }

  let persisted: boolean | null = null;
  let quota: number | null = null;
  let usage: number | null = null;
  let persistAttempted = false;
  let persistGranted: boolean | null = null;
  try {
    persisted = typeof storageManager.persisted === "function"
      ? await storageManager.persisted()
      : null;
    if (persisted !== true && typeof storageManager.persist === "function") {
      persistAttempted = true;
      persistGranted = await storageManager.persist();
    }

    const storageState = await readPersistentStorageState();
    return createPersistentStorageState(
      storageState.persisted,
      storageState.quota,
      storageState.usage,
      storageState.errorName,
      persistAttempted,
      persistGranted,
    );
  } catch (error) {
    return createPersistentStorageState(
      persisted,
      quota,
      usage,
      getStorageErrorName(error),
      persistAttempted,
      persistGranted,
    );
  }
}

export async function readPersistentStorageState(): Promise<PersistentStorageState> {
  const storageManager = navigator.storage;
  if (storageManager === undefined) {
    return createPersistentStorageState(null, null, null, null, false, null);
  }

  let persisted: boolean | null = null;
  let quota: number | null = null;
  let usage: number | null = null;
  try {
    persisted = typeof storageManager.persisted === "function"
      ? await storageManager.persisted()
      : null;
    const estimate = typeof storageManager.estimate === "function"
      ? await storageManager.estimate()
      : null;
    quota = estimate?.quota ?? null;
    usage = estimate?.usage ?? null;
  } catch (error) {
    return createPersistentStorageState(persisted, quota, usage, getStorageErrorName(error), false, null);
  }

  return createPersistentStorageState(persisted, quota, usage, null, false, null);
}
