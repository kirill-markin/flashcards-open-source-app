import { useEffectEvent, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type RefObject } from "react";
import { markIndexedDbOpenRecoveryFailureAndCheckActive, type IndexedDbOpenRecoveryState } from "../../../appError/AppErrorContext";
import { buildProgressDateContext } from "../../../progress/progressDates";
import type { AppDataContextValue } from "../../context/types";
import { progressDeferredRefreshDelayMs } from "../../progress/invalidation/deferredProgressRefresh";
import {
  discoverPracticeHistory,
  privateProgressKey,
  subscribeToPracticeReports,
  type ProgressHistoryMark,
} from "../../progress/source/progressHistoryReports";
import {
  useProgressReportOwner,
  type PersonalProgressInput,
  type ProgressReportOwner,
} from "../../progress/source/useProgressReportOwner";
import {
  buildProgressSummaryScopeKey,
  canLoadProgressServerBase,
  collectAccessibleWorkspaceIds,
} from "../../progress/state/progressScope";
import { readPendingGuestConversion, subscribeToBrowserGuestChanges } from "../../session/guest/browserGuestStorage";
import { backfillPracticeHistory } from "./pullReviewHistory";

type HistorySession = PersonalProgressInput & Pick<AppDataContextValue,
  "activeWorkspace" | "availableWorkspaces" | "cloudSettings" | "sessionLoadState" | "sessionVerificationState"
> & Readonly<{ indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState }>;

type HistoryWork = Readonly<{
  refresh: () => void;
  resume: () => void;
  abort: () => void;
}>;

export function usePracticeHistoryBackfill(data: HistorySession): RefObject<HistoryWork | null> {
  const { session, cloudSettings, sessionVerificationState, indexedDbOpenRecoveryState: recovery } = data;
  const activeId = data.activeWorkspace?.workspaceId ?? null;
  const workspaceIds = useMemo(() => collectAccessibleWorkspaceIds(activeId, data.availableWorkspaces),
    [activeId, data.availableWorkspaces]);
  // The destination is ready for hydration before guest retirement restores the registered transport.
  const conversionPending = useSyncExternalStore(subscribeToBrowserGuestChanges, () => readPendingGuestConversion() !== null);
  const scope = !conversionPending && data.sessionLoadState === "ready" && activeId && session && workspaceIds.length > 1
    && cloudSettings?.linkedUserId === session.userId && canLoadProgressServerBase(sessionVerificationState, cloudSettings)
    ? JSON.stringify(workspaceIds) : null;
  const owner = useProgressReportOwner(data, data, recovery, scope);
  const work = useRef<HistoryWork | null>(null);

  const start = useEffectEvent((current: ProgressReportOwner) => {
    if (!session) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, current.signal]);
    const inactiveMarks = new Map<string, ProgressHistoryMark | undefined>(
      workspaceIds.filter((id) => id !== activeId).map((id) => [id, undefined]),
    );
    const pending = new Map<string, { mark: ProgressHistoryMark; controller: AbortController }>();
    let running = false;
    let lastDiscoveryAt: number | null = null;

    const reportFailure = (error: unknown): void => {
      if (signal.aborted || markIndexedDbOpenRecoveryFailureAndCheckActive(recovery, error)
        || current.handleOwnerChange(error)) return;
      console.warn("Practice history is incomplete. Sync will resume on refresh.", { error });
    };

    const drain = async (): Promise<void> => {
      running = true;
      try {
        while (pending.size > 0 && !signal.aborted && navigator.onLine) {
          const targets = Array.from(pending.values(), (entry) => ({
            ...entry.mark, signal: entry.controller.signal,
          }));
          await backfillPracticeHistory(session, current.installationId, targets, signal);
          for (const target of targets) {
            const mark = pending.get(target.workspaceId)?.mark;
            if (!target.signal.aborted && mark?.practiceSequenceId === target.practiceSequenceId
              && mark.cancellationSequenceId === target.cancellationSequenceId) {
              pending.delete(target.workspaceId);
            }
          }
        }
      } finally {
        running = false;
      }
    };
    const pullPending = (): void => {
      if (!running && pending.size > 0 && !signal.aborted && navigator.onLine) void drain().catch(reportFailure);
    };
    const reconcile = (marks: ReadonlyArray<ProgressHistoryMark>): boolean => {
      const reported = new Map(marks.map((mark) => [mark.workspaceId, mark]));
      let changed = false;
      for (const [workspaceId, previous] of inactiveMarks) {
        const mark = reported.get(workspaceId);
        // Summary and series requests may finish in either order.
        const next = mark && {
          workspaceId,
          practiceSequenceId: Math.max(mark.practiceSequenceId, previous?.practiceSequenceId ?? 0),
          cancellationSequenceId: Math.max(mark.cancellationSequenceId, previous?.cancellationSequenceId ?? 0),
        };
        if (next?.practiceSequenceId === previous?.practiceSequenceId
          && next?.cancellationSequenceId === previous?.cancellationSequenceId) continue;
        inactiveMarks.set(workspaceId, next);
        const entry = pending.get(workspaceId);
        if (next === undefined) {
          entry?.controller.abort();
          pending.delete(workspaceId);
        } else {
          pending.set(workspaceId, { mark: next, controller: entry?.controller ?? new AbortController() });
        }
        changed = true;
      }
      return changed;
    };

    const currentSummaryScope = () => privateProgressKey(
      buildProgressSummaryScopeKey(workspaceIds, buildProgressDateContext(new Date())), current,
    );
    const refresh = (): void => {
      if (signal.aborted || !navigator.onLine) return;
      lastDiscoveryAt = performance.now();
      const requestedScope = currentSummaryScope();
      void discoverPracticeHistory(workspaceIds, { ...current, signal }).then((marks) => {
        if (signal.aborted || !marks || requestedScope !== currentSummaryScope()) return;
        reconcile(marks);
        pullPending();
      }).catch((error: unknown) => {
        lastDiscoveryAt = null;
        reportFailure(error);
      });
    };
    const resume = (): void => {
      if (lastDiscoveryAt === null || performance.now() - lastDiscoveryAt >= progressDeferredRefreshDelayMs) refresh();
      else pullPending();
    };
    const unsubscribe = subscribeToPracticeReports((ownerKey, marks, verifiedSummaryScope) => {
      if (signal.aborted || current.key !== ownerKey) return;
      if (currentSummaryScope() !== verifiedSummaryScope) return;
      lastDiscoveryAt = performance.now();
      if (reconcile(marks)) pullPending();
    });
    work.current = { refresh, resume, abort: () => controller.abort() };
    refresh();
    return () => {
      controller.abort();
      unsubscribe();
      work.current = null;
    };
  });

  useLayoutEffect(() => {
    if (owner && scope !== null) return start(owner);
  }, [owner, scope]);
  return work;
}
