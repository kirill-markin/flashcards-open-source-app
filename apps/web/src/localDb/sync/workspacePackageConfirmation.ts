import { createBrowserUuidV4 } from "../../browserUuid";
import { buildClientWorkspaceReplicaId, calculateSha256Hex } from "../../media/mediaCrypto";
import type { WorkspacePackageImportConfirmOptions } from "../../types";
import { closeDatabaseAfter, runReadonly } from "../core/database";
import { runSyncCacheWrite, SyncCacheOwnerChangedError, type SyncCacheOwner } from "./cloudSettings";

export type WorkspaceImportOptions = Pick<WorkspacePackageImportConfirmOptions, "addImportTag" | "importTag" | "removeTags">;

export type WorkspaceImportTagSource = "suggested" | "explicit";

type Confirmation = Readonly<{
  key: string;
  fileName: string;
  tagSource: WorkspaceImportTagSource;
  options: WorkspacePackageImportConfirmOptions;
}>;

type TerminalConfirmation = Confirmation & Readonly<{ retiredAt: number }>;

export type WorkspacePackageImportDraft = Readonly<{
  owner: SyncCacheOwner;
  workspaceId: string;
  replicaId: string;
  revisionKey: string;
  cacheId: string;
  startedAt: number;
  prefix: string;
  bytes: ArrayBuffer;
  fileName: string;
}>;

type ImportRevision = Readonly<{ key: string; cacheId: string; value: number }>;

function requireWorkspacePackageImportCache(draft: WorkspacePackageImportDraft, revision: ImportRevision | undefined): void {
  if (revision?.cacheId !== draft.cacheId) {
    throw new SyncCacheOwnerChangedError("Local sync cache changed. Reload the page.");
  }
}

export async function assertWorkspacePackageImportCurrent(draft: WorkspacePackageImportDraft): Promise<void> {
  await closeDatabaseAfter((database) => runSyncCacheWrite(database, ["meta"], draft.owner, (transaction, next) => {
    next(transaction.objectStore("meta").get(draft.revisionKey) as IDBRequest<ImportRevision | undefined>, (revision) => {
      requireWorkspacePackageImportCache(draft, revision);
    });
  }));
}

export async function captureWorkspacePackageImport(
  owner: SyncCacheOwner,
  workspaceId: string,
  file: File,
  previous: WorkspacePackageImportDraft | null,
): Promise<WorkspacePackageImportDraft> {
  const destination = JSON.stringify([owner.userId, owner.installationId, workspaceId]);
  const revisionKey = `workspace_package_confirmation_revision:${destination}`;
  // This transaction orders draft starts against confirmations retiring, even while the file is unread.
  let revision: ImportRevision | undefined;
  await closeDatabaseAfter((database) => runSyncCacheWrite(database, ["meta"], owner, (transaction, next) => {
    const meta = transaction.objectStore("meta");
    next(meta.get(revisionKey) as IDBRequest<ImportRevision | undefined>, (stored) => {
      revision = stored ?? { key: revisionKey, cacheId: createBrowserUuidV4(), value: 0 };
      if (stored === undefined) meta.add(revision);
    });
  }));
  if (revision === undefined) throw new Error("Workspace import confirmation cache was not initialized.");
  const bytes = await file.arrayBuffer();
  const [digest, replicaId] = await Promise.all([
    calculateSha256Hex(bytes),
    buildClientWorkspaceReplicaId(workspaceId, owner.installationId),
  ]);
  const prefix = `workspace_package_confirmation:${destination.slice(0, -1)},${JSON.stringify(digest)}]:`;
  const existingDraft = previous?.prefix === prefix ? previous : null;
  return { owner, workspaceId, replicaId, revisionKey,
    cacheId: existingDraft?.cacheId ?? revision.cacheId, startedAt: existingDraft?.startedAt ?? revision.value,
    prefix, bytes, fileName: file.name };
}

function terminalKey(key: string, revision: number): string {
  return `${key}:${String(revision).padStart(16, "0")}`;
}

export async function loadPendingWorkspacePackageOptions(
  draft: WorkspacePackageImportDraft,
): Promise<Readonly<{ options: WorkspaceImportOptions; tagSource: WorkspaceImportTagSource }> | null> {
  const { prefix, startedAt } = draft;
  const rows = await closeDatabaseAfter((database) => runReadonly(database, "meta", (store) =>
    store.getAll(IDBKeyRange.bound(prefix, `${prefix}\uffff`)) as IDBRequest<Array<Confirmation | TerminalConfirmation>>));
  const attempts = new Map<string, Confirmation | TerminalConfirmation>();
  for (const row of rows) {
    if ("retiredAt" in row && row.retiredAt <= startedAt) continue;
    const key = "retiredAt" in row ? row.key.slice(0, row.key.lastIndexOf(":")) : row.key;
    const existing = attempts.get(key);
    if (existing === undefined || "retiredAt" in row && !("retiredAt" in existing)) attempts.set(key, row);
  }
  let latest: Confirmation | null = null;
  for (const attempt of attempts.values()) {
    if (latest === null || attempt.options.importedAt > latest.options.importedAt) latest = attempt;
  }
  return latest === null ? null : { options: latest.options, tagSource: latest.tagSource };
}

export async function prepareWorkspacePackageConfirmation(
  draft: WorkspacePackageImportDraft,
  input: WorkspaceImportOptions,
  tagSource: WorkspaceImportTagSource,
  signal: AbortSignal,
): Promise<Confirmation & Readonly<{ bytes: ArrayBuffer }>> {
  signal.throwIfAborted();
  const { owner, replicaId, prefix, bytes, fileName, startedAt } = draft;
  const importTag = input.addImportTag ? input.importTag.trim() : "";
  const removeTags = [...new Set(input.removeTags.map((tag) => tag.trim()))].sort();
  const key = `${prefix}${JSON.stringify([
    input.addImportTag,
    input.addImportTag && tagSource === "suggested" ? null : importTag, removeTags,
  ])}`;
  let confirmation: Confirmation | undefined;
  await closeDatabaseAfter((database) => runSyncCacheWrite(database, ["meta"], owner, (transaction, next) => {
    signal.throwIfAborted();
    const meta = transaction.objectStore("meta");
    next(meta.get(draft.revisionKey) as IDBRequest<ImportRevision | undefined>, (revision) => {
      requireWorkspacePackageImportCache(draft, revision);
    });
    const retiredAfterStart = IDBKeyRange.bound(terminalKey(key, startedAt), `${key}:\uffff`, true);
    next(meta.get(retiredAfterStart) as IDBRequest<TerminalConfirmation | undefined>, (retired) => {
      signal.throwIfAborted();
      if (retired !== undefined) {
        confirmation = { key, fileName: retired.fileName, tagSource: retired.tagSource, options: retired.options };
        return;
      }
      next(meta.get(key) as IDBRequest<Confirmation | undefined>, (saved) => {
        signal.throwIfAborted();
        if (saved !== undefined) {
          confirmation = { key, fileName: saved.fileName, tagSource: saved.tagSource, options: saved.options };
          return;
        }
        const importId = createBrowserUuidV4();
        const importedAt = new Date().toISOString();
        confirmation = {
          key, fileName, tagSource, options: {
            addImportTag: input.addImportTag, importTag, removeTags, importedAt, importId, clientUpdatedAt: importedAt,
            lastModifiedByReplicaId: replicaId, operationIdPrefix: importId,
          },
        };
        meta.add(confirmation);
      });
    });
  }));
  if (confirmation === undefined) throw new Error("Workspace import confirmation was not prepared.");
  // The key includes the candidate's ZIP digest and normalized options. Replay uses those same bytes.
  return { ...confirmation, bytes };
}

export async function retireWorkspacePackageConfirmation(
  draft: WorkspacePackageImportDraft,
  confirmation: Confirmation,
  outcome: "confirmed" | "rejected",
): Promise<void> {
  await closeDatabaseAfter((database) => runSyncCacheWrite(database, ["meta"], draft.owner, (transaction, next) => {
    const meta = transaction.objectStore("meta");
    next(meta.get(draft.revisionKey) as IDBRequest<ImportRevision | undefined>, (revision) => {
      if (revision?.cacheId !== draft.cacheId) return;
      next(meta.get(confirmation.key) as IDBRequest<Confirmation | undefined>, (saved) => {
        if (saved?.options.importId !== confirmation.options.importId) return;
        meta.delete(saved.key);
        if (outcome === "rejected") return;
        const retiredAt = revision.value + 1;
        meta.put({ ...revision, value: retiredAt } satisfies ImportRevision);
        meta.add({ key: terminalKey(saved.key, retiredAt), retiredAt, fileName: saved.fileName,
          tagSource: saved.tagSource, options: saved.options } satisfies TerminalConfirmation);
      });
    });
  }));
}
