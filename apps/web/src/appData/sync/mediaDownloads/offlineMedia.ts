import { createContext, useContext, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { getCachedSessionAccountId } from "../../../api/transport/transport";
import { verifiedSyncAccount } from "../../session/cloud/workspaceSessionCloud";
import type { IndexedDbOpenRecoveryState } from "../../../appError/AppErrorContext";
import { MediaFileError } from "../../../media/offlineMediaErrors";
import type { MediaDownloadScope } from "../../../screens/review/components/card/managedMedia/verifiedBlobLoader";
import type { CloudSettings, SessionInfo } from "../../../types";
import { readBrowserGuestVerificationGeneration, requireBrowserGuestVerificationGeneration } from "../../session/guest/browserGuestSession";
import { requireBrowserGuestSyncReady, subscribeToBrowserGuestChanges } from "../../session/guest/browserGuestStorage";
import { initialMediaStatus, startMediaWorker, type OfflineMediaStatus } from "./worker";

type ReloadListener = (assetIds: ReadonlyArray<string> | null) => void;

function createSource(workspaceId: string | null) {
  let worker: ReturnType<typeof startMediaWorker> | null = null;
  let controller: AbortController | null = null;
  let status = initialMediaStatus;
  const listeners = new Set<() => void>();
  const reloadListeners = new Set<ReloadListener>();

  function stop(): void {
    controller?.abort();
    worker = null;
  }

  return {
    workspaceId,
    stop,
    start(owner: MediaDownloadScope["owner"], recovery: IndexedDbOpenRecoveryState, requireCurrent: () => void) {
      if (workspaceId === null || recovery.signal.aborted) return;
      controller = new AbortController();
      worker = startMediaWorker({
        workspaceId, owner, recovery, requireCurrent,
        signal: AbortSignal.any([controller.signal, recovery.signal]),
        publish(next) {
          status = next;
          for (const listener of listeners) listener();
        },
        reload(ids) {
          for (const listener of reloadListeners) listener(ids);
        },
      });
    },
    isActive: (id: string) => worker !== null && !worker.scope.signal.aborted && workspaceId === id,
    scope(id: string): MediaDownloadScope {
      if (!worker || id !== workspaceId) throw new MediaFileError("syncing", "The media workspace is inactive.");
      return worker.scope;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    subscribeReload(listener: ReloadListener) {
      reloadListeners.add(listener);
      return () => { reloadListeners.delete(listener); };
    },
    getStatus: () => status,
    prioritize: (ids: ReadonlyArray<string>) => worker?.prioritize(ids),
    reconcile: () => worker?.reconcile(),
    wake: () => worker?.wake(),
    refresh: () => worker?.refresh(),
    retry: () => worker?.retry(),
  };
}

export const OfflineMediaContext = createContext<ReturnType<typeof createSource> | null>(null);

export function useOfflineMedia() {
  const source = useContext(OfflineMediaContext);
  if (!source) throw new Error("Offline media requires an AppDataProvider.");
  const status: OfflineMediaStatus = useSyncExternalStore(source.subscribe, source.getStatus);
  return { status, refresh: source.refresh, downloadAll: source.retry, retry: source.retry };
}

export function useMediaDownloads(
  workspaceId: string | null,
  session: SessionInfo | null,
  settings: CloudSettings | null,
  verified: boolean,
  recovery: IndexedDbOpenRecoveryState,
) {
  const userId = session?.userId ?? null;
  const guest = session?.browserGuestCapabilities?.isGuest === true;
  const generation = guest && verified && userId !== null ? readBrowserGuestVerificationGeneration(userId) : null;
  const installationId = verified && workspaceId !== null && settings?.linkedUserId === userId
    && (guest ? settings.cloudState === "guest" && generation !== null : settings.cloudState === "linked")
    ? settings.installationId : null;
  const owner = useMemo(() => session && installationId
    ? { userId: session.userId, installationId, syncAccount: verifiedSyncAccount(session) }
    : null, [userId, session?.canonicalAccountId, installationId]);
  const source = useMemo(() => createSource(workspaceId), [
    workspaceId, userId, session?.canonicalAccountId, installationId, guest, generation, recovery,
  ]);
  const current = useRef(source);
  useLayoutEffect(() => {
    current.current = source;
    source.start(owner, recovery, () => {
      if (owner && getCachedSessionAccountId() !== owner.syncAccount.canonicalAccountId) {
        throw new MediaFileError("syncing", "Waiting for the active media account.");
      }
      if (guest && owner) {
        requireBrowserGuestVerificationGeneration(owner.userId, generation);
        requireBrowserGuestSyncReady(owner.userId);
      }
    });
    const unsubscribe = guest && owner ? subscribeToBrowserGuestChanges(() => {
      if (readBrowserGuestVerificationGeneration(owner.userId) !== generation) source.stop();
    }) : null;
    return () => {
      unsubscribe?.();
      source.stop();
    };
  }, [source, owner, recovery, guest, generation]);

  // A sync can outlive the render that started it, including the first hydration of a workspace.
  const lifecycle = useMemo(() => ({
    discard(id?: string) {
      if (id === undefined || id === current.current.workspaceId) current.current.stop();
    },
    reconcile(id: string) {
      if (id === current.current.workspaceId) current.current.reconcile();
    },
    wake(id: string) {
      if (id === current.current.workspaceId) current.current.wake();
    },
  }), []);
  return { source, lifecycle };
}
