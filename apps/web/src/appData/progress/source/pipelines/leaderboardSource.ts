import { useCallback, useEffect, useRef, useState } from "react";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  type IndexedDbOpenRecoveryState,
} from "../../../../appError/AppErrorContext";
import {
  ApiNetworkError,
  loadProgressLeaderboard,
  loadProgressStreakLeaderboard,
} from "../../../../api";
import {
  loadLocalLeaderboardViewerCounts, type MountedLeaderboardEvidence,
} from "../../../../localDb/progress/progress";
import type {
  ProgressCancellationCoverage,
  ProgressLeaderboard,
  ProgressScopeKey,
  ProgressStreakLeaderboard,
} from "../../../../types";
import {
  createProgressLeaderboardSnapshot,
  createProgressStreakLeaderboardSnapshot,
} from "../../snapshots/progressSnapshots";
import {
  loadPersistedProgressLeaderboard,
  loadPersistedProgressStreakLeaderboard,
  storePersistedProgressLeaderboard,
  storePersistedProgressStreakLeaderboard,
} from "../../storage/progressStorage";
import {
  captureProgressLocalLoadError,
  captureProgressServerLoadError,
  getErrorMessage,
  normalizeProgressSourceError,
  runRecoveryGuardedProgressLocalRead,
  type ProgressCanLoadServerBaseRef,
  type ProgressScopeKeyRef,
  type ProgressSourceDispatch,
} from "./progressSourcePipelineHelpers";
import type { ProgressReportOwner } from "../useProgressReportOwner";

export type RefreshProgressLeaderboard = (
  targetScopeKey: ProgressScopeKey,
  nextRefreshKey: string,
  bypassFreshnessGate: boolean,
) => Promise<void>;

export type RefreshProgressStreakLeaderboard = (
  targetScopeKey: ProgressScopeKey,
  nextRefreshKey: string,
  bypassFreshnessGate: boolean,
) => Promise<void>;

export type ProgressLeaderboardSourcePipeline = Readonly<{
  refreshProgressLeaderboard: RefreshProgressLeaderboard;
  refreshProgressStreakLeaderboard: RefreshProgressStreakLeaderboard;
}>;

type ProgressLeaderboardRefreshRequest = Readonly<{
  refreshKey: string;
  bypassFreshnessGate: boolean;
}>;

type ProgressLeaderboardSourcePipelineParams = Readonly<{
  accessibleWorkspaceIds: ReadonlyArray<string>;
  activeWorkspaceId: string | null;
  autoRefreshEnabled: boolean;
  windows: ProgressLeaderboard["windows"] | undefined;
  coverage: ReadonlyArray<ProgressCancellationCoverage> | undefined;
  reportOwner: ProgressReportOwner | null | undefined;
  canLoadServerBase: boolean;
  canLoadServerBaseRef: ProgressCanLoadServerBaseRef;
  canExposeTechnicalErrors: boolean;
  currentScopeKeyRef: ProgressScopeKeyRef;
  dispatch: ProgressSourceDispatch;
  installationId: string | null;
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState;
  manualRefreshVersion: number;
  progressLocalVersion: number;
  refreshKey: string | null;
  scopeKey: ProgressScopeKey | null;
}>;

/**
 * The compact leaderboard snapshot regenerates hourly on the server, so
 * automatic refreshes are skipped while every cached window's
 * `nextRefreshAfter` is still in the future. Manual Progress refreshes bypass
 * this gate, and non-ready payloads (no windows) are never considered fresh so
 * participation changes propagate on the next automatic load.
 */
function isProgressLeaderboardFresh(leaderboard: ProgressLeaderboard | null, nowTimestamp: number): boolean {
  if (leaderboard === null || leaderboard.windows.length === 0) {
    return false;
  }

  return leaderboard.windows.every((window) => {
    const nextRefreshAfterTimestamp = Date.parse(window.nextRefreshAfter);
    return Number.isNaN(nextRefreshAfterTimestamp) === false && nextRefreshAfterTimestamp > nowTimestamp;
  });
}

function isProgressStreakLeaderboardFresh(
  leaderboard: ProgressStreakLeaderboard | null,
  nowTimestamp: number,
): boolean {
  if (leaderboard === null || leaderboard.status !== "ready") {
    return false;
  }

  const nextRefreshAfterTimestamp = Date.parse(leaderboard.nextRefreshAfter);
  return Number.isNaN(nextRefreshAfterTimestamp) === false && nextRefreshAfterTimestamp > nowTimestamp;
}

export function useProgressLeaderboardSourcePipeline(
  params: ProgressLeaderboardSourcePipelineParams,
): ProgressLeaderboardSourcePipeline {
  const {
    accessibleWorkspaceIds,
    activeWorkspaceId,
    autoRefreshEnabled,
    windows,
    coverage,
    reportOwner,
    canLoadServerBase,
    canLoadServerBaseRef,
    canExposeTechnicalErrors,
    currentScopeKeyRef,
    dispatch,
    installationId,
    indexedDbOpenRecoveryState,
    manualRefreshVersion,
    progressLocalVersion,
    refreshKey,
    scopeKey,
  } = params;
  const [expiryVersion, setExpiryVersion] = useState(0);
  const mountedEvidence = useRef<MountedLeaderboardEvidence | undefined>(undefined);
  const serverRefreshPromisesRef = useRef<Map<ProgressScopeKey, Promise<void>>>(new Map());
  const requestedRefreshRequestsRef = useRef<Map<ProgressScopeKey, ProgressLeaderboardRefreshRequest>>(new Map());
  const streakServerRefreshPromisesRef = useRef<Map<ProgressScopeKey, Promise<void>>>(new Map());
  const requestedStreakRefreshRequestsRef = useRef<Map<ProgressScopeKey, ProgressLeaderboardRefreshRequest>>(new Map());

  useEffect(() => {
    currentScopeKeyRef.current = scopeKey;

    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    if (scopeKey === null) {
      dispatch({ type: "leaderboard_scope_reset" });
      dispatch({ type: "streak_leaderboard_scope_reset" });
      return;
    }

    const persistedLeaderboard = canLoadServerBase
      ? loadPersistedProgressLeaderboard(scopeKey)
      : null;
    const persistedStreakLeaderboard = canLoadServerBase
      ? loadPersistedProgressStreakLeaderboard(scopeKey)
      : null;

    dispatch({
      type: "leaderboard_scope_initialized",
      scopeKey,
      serverBase: persistedLeaderboard === null ? null : createProgressLeaderboardSnapshot(persistedLeaderboard, false),
      canRenderServerBase: canLoadServerBaseRef.current,
    });
    dispatch({
      type: "streak_leaderboard_scope_initialized",
      scopeKey,
      serverBase: persistedStreakLeaderboard === null
        ? null
        : createProgressStreakLeaderboardSnapshot(persistedStreakLeaderboard, false),
      canRenderServerBase: canLoadServerBaseRef.current,
    });
  }, [canLoadServerBase, canLoadServerBaseRef, currentScopeKeyRef, dispatch, indexedDbOpenRecoveryState, scopeKey]);

  useEffect(() => {
    if (scopeKey === null || indexedDbOpenRecoveryState.hasFailed() || !canLoadServerBase) {
      mountedEvidence.current = undefined;
      return;
    }

    let active = true;
    let expiryTimer: number | undefined;

    void runRecoveryGuardedProgressLocalRead(
      () => loadLocalLeaderboardViewerCounts(accessibleWorkspaceIds, new Date(), windows, reportOwner ?? undefined, coverage, {
        revision: JSON.stringify([scopeKey, reportOwner?.key, progressLocalVersion, manualRefreshVersion]),
        previous: mountedEvidence.current,
      }),
      indexedDbOpenRecoveryState,
    ).then(async ({ evidence, ...localViewerCounts }) => {
      await reportOwner?.requireCurrent();
      if (
        indexedDbOpenRecoveryState.hasFailed()
        || currentScopeKeyRef.current !== scopeKey
        || !active
      ) {
        return;
      }

      mountedEvidence.current = evidence;
      if (localViewerCounts.nextExpiryAt !== undefined) {
        const delay = Math.min(2_147_483_647, Math.max(0, localViewerCounts.nextExpiryAt - Date.now()));
        expiryTimer = window.setTimeout(() => setExpiryVersion((version) => version + 1), delay);
      }
      dispatch({
        type: "leaderboard_local_load_succeeded",
        scopeKey,
        localViewerCounts,
        canRenderServerBase: canLoadServerBaseRef.current,
      });
    }).catch((error: unknown) => {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }

      if (
        currentScopeKeyRef.current !== scopeKey
        || !active
      ) {
        return;
      }

      if (reportOwner?.handleOwnerChange(error)) return;
      const technicalError = normalizeProgressSourceError(error);
      const wasCaptured = canExposeTechnicalErrors
        && captureProgressLocalLoadError(technicalError, {
          operation: "progress_leaderboard_local_load",
          workspaceId: activeWorkspaceId,
          installationId,
        });

      dispatch({
        type: "leaderboard_local_load_failed",
        scopeKey,
        errorMessage: getErrorMessage(technicalError),
        technicalError: wasCaptured ? technicalError : null,
        canRenderServerBase: canLoadServerBaseRef.current,
      });
    });
    return () => {
      active = false;
      window.clearTimeout(expiryTimer);
    };
  }, [
    accessibleWorkspaceIds,
    expiryVersion,
    canLoadServerBase,
    canLoadServerBaseRef,
    canExposeTechnicalErrors,
    currentScopeKeyRef,
    dispatch,
    indexedDbOpenRecoveryState,
    manualRefreshVersion,
    windows,
    coverage,
    reportOwner,
    progressLocalVersion,
    scopeKey,
  ]);

  const refreshProgressLeaderboard = useCallback<RefreshProgressLeaderboard>(async function refreshProgressLeaderboard(
    targetScopeKey: ProgressScopeKey,
    nextRefreshKey: string,
    bypassFreshnessGate: boolean,
  ): Promise<void> {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    requestedRefreshRequestsRef.current.set(targetScopeKey, {
      refreshKey: nextRefreshKey,
      bypassFreshnessGate,
    });

    const inFlightRefresh = serverRefreshPromisesRef.current.get(targetScopeKey);
    if (inFlightRefresh !== undefined) {
      return inFlightRefresh;
    }

    const refreshPromise = (async (): Promise<void> => {
      try {
        while (true) {
          const requestedRefresh = requestedRefreshRequestsRef.current.get(targetScopeKey);

          if (requestedRefresh === undefined) {
            throw new Error(`Missing requested progress leaderboard refresh key for scope ${targetScopeKey}`);
          }

          if (currentScopeKeyRef.current !== targetScopeKey || canLoadServerBaseRef.current === false) {
            requestedRefreshRequestsRef.current.delete(targetScopeKey);
            return;
          }

          if (
            requestedRefresh.bypassFreshnessGate === false
            && isProgressLeaderboardFresh(loadPersistedProgressLeaderboard(targetScopeKey), Date.now())
          ) {
            if (requestedRefreshRequestsRef.current.get(targetScopeKey)?.refreshKey === requestedRefresh.refreshKey) {
              dispatch({
                type: "leaderboard_server_load_skipped",
                scopeKey: targetScopeKey,
                canRenderServerBase: canLoadServerBaseRef.current,
              });
              requestedRefreshRequestsRef.current.delete(targetScopeKey);
              return;
            }

            continue;
          }

          try {
            const serverLeaderboard = await loadProgressLeaderboard(reportOwner ?? undefined);
            await reportOwner?.requireCurrent();
            if (indexedDbOpenRecoveryState.hasFailed()) {
              return;
            }
            const isCurrentRefreshRequest: boolean = requestedRefreshRequestsRef.current
              .get(targetScopeKey)?.refreshKey === requestedRefresh.refreshKey;

            if (
              currentScopeKeyRef.current === targetScopeKey
              && canLoadServerBaseRef.current
              && isCurrentRefreshRequest
            ) {
              storePersistedProgressLeaderboard(targetScopeKey, serverLeaderboard);
              dispatch({
                type: "leaderboard_server_load_succeeded",
                scopeKey: targetScopeKey,
                serverBase: createProgressLeaderboardSnapshot(serverLeaderboard, false),
                canRenderServerBase: canLoadServerBaseRef.current,
              });
            }
          } catch (error: unknown) {
            if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
              return;
            }

            const isCurrentRefreshRequest: boolean = requestedRefreshRequestsRef.current
              .get(targetScopeKey)?.refreshKey === requestedRefresh.refreshKey;

            if (
              currentScopeKeyRef.current === targetScopeKey
              && canLoadServerBaseRef.current
              && isCurrentRefreshRequest
            ) {
              if (reportOwner?.handleOwnerChange(error)) return;
              const technicalError = normalizeProgressSourceError(error);
              const wasCaptured = canExposeTechnicalErrors
                && captureProgressServerLoadError(technicalError, {
                  operation: "progress_leaderboard_server_load",
                  workspaceId: activeWorkspaceId,
                  installationId,
                });

              dispatch({
                type: "leaderboard_server_load_failed",
                scopeKey: targetScopeKey,
                errorMessage: getErrorMessage(technicalError),
                technicalError: wasCaptured ? technicalError : null,
                isNetworkError: technicalError instanceof ApiNetworkError,
                canRenderServerBase: canLoadServerBaseRef.current,
              });
            }
          }

          if (requestedRefreshRequestsRef.current.get(targetScopeKey)?.refreshKey === requestedRefresh.refreshKey) {
            requestedRefreshRequestsRef.current.delete(targetScopeKey);
            return;
          }
        }
      } finally {
        serverRefreshPromisesRef.current.delete(targetScopeKey);
      }
    })();

    serverRefreshPromisesRef.current.set(targetScopeKey, refreshPromise);
    return refreshPromise;
  }, [activeWorkspaceId, canExposeTechnicalErrors, canLoadServerBaseRef, currentScopeKeyRef, dispatch, indexedDbOpenRecoveryState, installationId, reportOwner]);

  const refreshProgressStreakLeaderboard = useCallback<RefreshProgressStreakLeaderboard>(async function refreshProgressStreakLeaderboard(
    targetScopeKey: ProgressScopeKey,
    nextRefreshKey: string,
    bypassFreshnessGate: boolean,
  ): Promise<void> {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    requestedStreakRefreshRequestsRef.current.set(targetScopeKey, {
      refreshKey: nextRefreshKey,
      bypassFreshnessGate,
    });

    const inFlightRefresh = streakServerRefreshPromisesRef.current.get(targetScopeKey);
    if (inFlightRefresh !== undefined) {
      return inFlightRefresh;
    }

    const refreshPromise = (async (): Promise<void> => {
      try {
        while (true) {
          const requestedRefresh = requestedStreakRefreshRequestsRef.current.get(targetScopeKey);

          if (requestedRefresh === undefined) {
            throw new Error(`Missing requested progress streak leaderboard refresh key for scope ${targetScopeKey}`);
          }

          if (currentScopeKeyRef.current !== targetScopeKey || canLoadServerBaseRef.current === false) {
            requestedStreakRefreshRequestsRef.current.delete(targetScopeKey);
            return;
          }

          if (
            requestedRefresh.bypassFreshnessGate === false
            && isProgressStreakLeaderboardFresh(loadPersistedProgressStreakLeaderboard(targetScopeKey), Date.now())
          ) {
            if (requestedStreakRefreshRequestsRef.current.get(targetScopeKey)?.refreshKey === requestedRefresh.refreshKey) {
              dispatch({
                type: "streak_leaderboard_server_load_skipped",
                scopeKey: targetScopeKey,
                canRenderServerBase: canLoadServerBaseRef.current,
              });
              requestedStreakRefreshRequestsRef.current.delete(targetScopeKey);
              return;
            }

            continue;
          }

          try {
            const serverLeaderboard = await loadProgressStreakLeaderboard(reportOwner ?? undefined);
            await reportOwner?.requireCurrent();
            if (indexedDbOpenRecoveryState.hasFailed()) {
              return;
            }
            const isCurrentRefreshRequest: boolean = requestedStreakRefreshRequestsRef.current
              .get(targetScopeKey)?.refreshKey === requestedRefresh.refreshKey;

            if (
              currentScopeKeyRef.current === targetScopeKey
              && canLoadServerBaseRef.current
              && isCurrentRefreshRequest
            ) {
              storePersistedProgressStreakLeaderboard(targetScopeKey, serverLeaderboard);
              dispatch({
                type: "streak_leaderboard_server_load_succeeded",
                scopeKey: targetScopeKey,
                serverBase: createProgressStreakLeaderboardSnapshot(serverLeaderboard, false),
                canRenderServerBase: canLoadServerBaseRef.current,
              });
            }
          } catch (error: unknown) {
            if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
              return;
            }

            const isCurrentRefreshRequest: boolean = requestedStreakRefreshRequestsRef.current
              .get(targetScopeKey)?.refreshKey === requestedRefresh.refreshKey;

            if (
              currentScopeKeyRef.current === targetScopeKey
              && canLoadServerBaseRef.current
              && isCurrentRefreshRequest
            ) {
              if (reportOwner?.handleOwnerChange(error)) return;
              const technicalError = normalizeProgressSourceError(error);
              const wasCaptured = canExposeTechnicalErrors
                && captureProgressServerLoadError(technicalError, {
                  operation: "progress_streak_leaderboard_server_load",
                  workspaceId: activeWorkspaceId,
                  installationId,
                });

              dispatch({
                type: "streak_leaderboard_server_load_failed",
                scopeKey: targetScopeKey,
                errorMessage: getErrorMessage(technicalError),
                technicalError: wasCaptured ? technicalError : null,
                isNetworkError: technicalError instanceof ApiNetworkError,
                canRenderServerBase: canLoadServerBaseRef.current,
              });
            }
          }

          if (requestedStreakRefreshRequestsRef.current.get(targetScopeKey)?.refreshKey === requestedRefresh.refreshKey) {
            requestedStreakRefreshRequestsRef.current.delete(targetScopeKey);
            return;
          }
        }
      } finally {
        streakServerRefreshPromisesRef.current.delete(targetScopeKey);
      }
    })();

    streakServerRefreshPromisesRef.current.set(targetScopeKey, refreshPromise);
    return refreshPromise;
  }, [activeWorkspaceId, canExposeTechnicalErrors, canLoadServerBaseRef, currentScopeKeyRef, dispatch, indexedDbOpenRecoveryState, installationId, reportOwner]);

  useEffect(() => {
    if (autoRefreshEnabled === false) {
      return;
    }

    if (scopeKey === null || refreshKey === null || indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    if (requestedRefreshRequestsRef.current.get(scopeKey)?.refreshKey === refreshKey) {
      if (requestedStreakRefreshRequestsRef.current.get(scopeKey)?.refreshKey === refreshKey) {
        return;
      }
    } else {
      void refreshProgressLeaderboard(scopeKey, refreshKey, false);
    }

    if (requestedStreakRefreshRequestsRef.current.get(scopeKey)?.refreshKey !== refreshKey) {
      void refreshProgressStreakLeaderboard(scopeKey, refreshKey, false);
    }
  }, [
    autoRefreshEnabled,
    indexedDbOpenRecoveryState,
    refreshKey,
    refreshProgressLeaderboard,
    refreshProgressStreakLeaderboard,
    scopeKey,
  ]);

  return {
    refreshProgressLeaderboard,
    refreshProgressStreakLeaderboard,
  };
}
