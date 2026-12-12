import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { combineAbortSignals } from "../../abortSignals";
import { bindSessionIdentitySignal } from "../../api";
import {
  getRecentTagBadgeCacheKey,
  loadRecentTagBadges,
  storeRecentTagBadges,
  type RecentTagBadgeBatch,
  type RecentTagBadgeScope,
} from "../../localDb/cards/tags/recentTagBadges";
import { loadCloudSettings, SyncCacheOwnerChangedError } from "../../localDb/sync/cloudSettings";
import { captureAppOperationError } from "../../observability/appOperationObservation";
import {
  announceRecentTagBadgeChangeToOtherTabs,
  subscribeToRecentTagBadgeChangesFromOtherTabs,
  subscribeToWorkspaceLocalDataChanges,
} from "../sync/engine/otherTabWorkspaceChanges";

type RecordRecentTagBadges = (batch: RecentTagBadgeBatch) => void;

type RecentTagBadgeSource = Readonly<{
  scope: RecentTagBadgeScope | null;
  revision: number;
  recordRecentTagBadges: RecordRecentTagBadges;
}>;

type OwnerLifetime = Readonly<{ userId: string; signal: AbortSignal }>;
type BadgeSnapshot = Readonly<{ key: string; expiries: ReadonlyMap<string, number> }>;

const noRecentTags: ReadonlySet<string> = new Set();
const noExpiries: ReadonlyMap<string, number> = new Map();
export const RecentTagBadgeContext = createContext<RecentTagBadgeSource | null>(null);

function reportBadgeCacheFailure(error: unknown, scope: RecentTagBadgeScope, action: "read" | "write"): void {
  const detail = error instanceof Error ? error.message : String(error);
  captureAppOperationError(new Error(`Could not ${action} recent tag badges: ${detail}`, { cause: error }), {
    feature: "settings",
    operation: "tags_load",
    userId: scope.userId,
    workspaceId: scope.workspaceId,
    installationId: null,
    entityId: null,
  });
}

export function useRecentTagBadgeSource(
  userId: string | null,
  workspaceId: string | null,
  storageSignal: AbortSignal,
): RecentTagBadgeSource {
  const scope = useMemo(() => (
    userId === null || workspaceId === null ? null : { userId, workspaceId }
  ), [userId, workspaceId]);
  const [revision, setRevision] = useState(0);
  const lifetimeRef = useRef<OwnerLifetime | null>(null);
  const visibleScopeRef = useRef(scope);
  useLayoutEffect(() => {
    visibleScopeRef.current = scope;
  }, [scope]);
  useLayoutEffect(() => {
    if (userId === null) return;
    const lifetime = new AbortController();
    lifetimeRef.current = { userId, signal: lifetime.signal };
    return () => {
      lifetimeRef.current = null;
      lifetime.abort();
    };
  }, [userId]);

  const invalidate = useCallback((): void => setRevision((value) => value + 1), []);
  useEffect(() => {
    if (scope === null) return;
    return subscribeToRecentTagBadgeChangesFromOtherTabs(scope.userId, scope.workspaceId, invalidate);
  }, [scope, invalidate]);

  const recordRecentTagBadges = useCallback((batch: RecentTagBadgeBatch): void => {
    const lifetime = lifetimeRef.current;
    if (lifetime?.userId !== batch.userId || storageSignal.aborted || batch.cards.length === 0) return;

    const conflictingChange = new AbortController();
    const scopeBinding = combineAbortSignals([lifetime.signal, storageSignal, conflictingChange.signal]);
    const sessionBinding = bindSessionIdentitySignal(scopeBinding.signal);

    async function record(signal: AbortSignal): Promise<void> {
      // The save has already announced its write. A prior write or an invalidation delivered after publication
      // can escape this check, so the detached lookup is best-effort while the workspace is changing.
      const unsubscribe = subscribeToWorkspaceLocalDataChanges(batch.userId, batch.workspaceId, (change) => {
        if (change.didChangeCardTags !== false) conflictingChange.abort();
      });
      try {
        const ownerSettings = await loadCloudSettings();
        if (signal.aborted || ownerSettings?.linkedUserId !== batch.userId) return;
        const didAddBadge = await storeRecentTagBadges(
          batch,
          { userId: batch.userId, installationId: ownerSettings.installationId },
          signal,
        );
        if (didAddBadge && !signal.aborted) {
          const visibleScope = visibleScopeRef.current;
          if (visibleScope?.userId === batch.userId && visibleScope.workspaceId === batch.workspaceId) invalidate();
          announceRecentTagBadgeChangeToOtherTabs(batch.userId, batch.workspaceId);
        }
      } finally {
        unsubscribe();
      }
    }

    void record(sessionBinding.signal).catch((error: unknown) => {
      if (!sessionBinding.signal.aborted && !(error instanceof SyncCacheOwnerChangedError)) {
        reportBadgeCacheFailure(error, batch, "write");
      }
    }).finally(() => {
      sessionBinding.dispose();
      scopeBinding.dispose();
    });
  }, [invalidate, storageSignal]);

  return { scope, revision, recordRecentTagBadges };
}

export function useRecordRecentTagBadges(): RecordRecentTagBadges {
  const source = useContext(RecentTagBadgeContext);
  if (source === null) throw new Error("Recent tag badge updates require AppDataProvider.");
  return source.recordRecentTagBadges;
}

export function useRecentTagBadges(visible: boolean): ReadonlySet<string> {
  const source = useContext(RecentTagBadgeContext);
  const scope = source?.scope ?? null;
  const revision = source?.revision ?? 0;
  const key = scope === null ? null : getRecentTagBadgeCacheKey(scope);
  const [snapshot, setSnapshot] = useState<BadgeSnapshot | null>(null);
  const snapshotRef = useRef(snapshot);
  useEffect(() => {
    if (!visible || scope === null || key === null) return;
    const activeScope = scope;
    const cacheKey = key;
    const controller = new AbortController();
    let expiries = snapshotRef.current?.key === cacheKey ? snapshotRef.current.expiries : noExpiries;
    let timeout: number | undefined;
    let loadVersion = 0;

    function clearExpiryTimeout(): void {
      window.clearTimeout(timeout);
      timeout = undefined;
    }

    function applyExpiry(): void {
      clearExpiryTimeout();
      const now = Date.now();
      const active = new Map<string, number>();
      let nextExpiry = Infinity;
      for (const [tagKey, expiresAt] of expiries) {
        if (expiresAt > now) {
          active.set(tagKey, expiresAt);
          nextExpiry = Math.min(nextExpiry, expiresAt);
        }
      }
      expiries = active;
      const next = { key: cacheKey, expiries };
      snapshotRef.current = next;
      setSnapshot(next);
      if (document.visibilityState === "visible" && Number.isFinite(nextExpiry)) {
        timeout = window.setTimeout(applyExpiry, nextExpiry - now);
      }
    }

    function refresh(): void {
      if (document.visibilityState !== "visible") {
        clearExpiryTimeout();
        return;
      }
      applyExpiry();
      const requestVersion = ++loadVersion;
      void loadRecentTagBadges(activeScope, controller.signal).then((loaded) => {
        if (controller.signal.aborted || requestVersion !== loadVersion) return;
        expiries = loaded;
        applyExpiry();
      }).catch((error: unknown) => {
        if (!controller.signal.aborted) reportBadgeCacheFailure(error, activeScope, "read");
      });
    }

    refresh();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("pageshow", refresh);
    return () => {
      controller.abort();
      clearExpiryTimeout();
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("pageshow", refresh);
    };
  }, [key, revision, scope, visible]);

  if (!visible || snapshot === null || snapshot.key !== key) return noRecentTags;
  const now = Date.now();
  return new Set([...snapshot.expiries].filter(([, expiresAt]) => expiresAt > now).map(([tagKey]) => tagKey));
}
