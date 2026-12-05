import type { CloudSettings } from "../../types";
import {
  closeDatabaseAfter,
  closeDatabaseAfterWrite,
  type CloudSettingsRecord,
  type ContinueReadwriteRequest,
  type DatabaseStores,
  getFromStore,
  runReadwrite,
} from "../core/database";

export type SyncCacheOwner = Readonly<{ userId: string; installationId: string }>;

export class SyncCacheOwnerChangedError extends Error {
  override readonly name = "SyncCacheOwnerChangedError";
}

const cloudSettingsKey = "cloud_settings";

export function withSyncCacheOwner(
  transaction: IDBTransaction,
  continueRequest: ContinueReadwriteRequest,
  owner: SyncCacheOwner,
  write: () => void,
): void {
  const request = transaction.objectStore("meta").get(cloudSettingsKey) as IDBRequest<CloudSettingsRecord | undefined>;
  continueRequest(request, (record) => {
    if (record?.settings.linkedUserId !== owner.userId || record.settings.installationId !== owner.installationId) {
      throw new SyncCacheOwnerChangedError("Local sync cache ownership changed. Reload the page.");
    }
    write();
  });
}

export function runSyncCacheWrite(
  database: IDBDatabase,
  stores: ReadonlyArray<DatabaseStores>,
  owner: SyncCacheOwner | undefined,
  write: (transaction: IDBTransaction, continueRequest: ContinueReadwriteRequest) => void,
): Promise<void> {
  return runReadwrite(database, owner === undefined ? stores : [...new Set([...stores, "meta" as const])], (transaction, continueRequest) => {
    const writePage = () => write(transaction, continueRequest);
    if (owner === undefined) writePage();
    else withSyncCacheOwner(transaction, continueRequest, owner, writePage);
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

export async function loadCloudSettings(): Promise<CloudSettings | null> {
  const cloudSettingsRecord = await closeDatabaseAfter((database) => getFromStore<CloudSettingsRecord>(database, "meta", cloudSettingsKey));
  return cloudSettingsRecord?.settings ?? null;
}

export async function putCloudSettings(settings: CloudSettings): Promise<void> {
  await closeDatabaseAfterWrite(async (database) => {
    await runReadwrite(database, ["meta"], (transaction) => transaction.objectStore("meta").put({
      key: cloudSettingsKey,
      settings,
    } satisfies CloudSettingsRecord));
  });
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
