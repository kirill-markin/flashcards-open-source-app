import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useAppErrorDialog } from "../../appError/AppErrorContext";
import { isIndexedDbCursorLostError } from "../../localDb/core/database";
import { isIndexedDbUnavailableError } from "../../localDb/core/indexedDbAvailability";
import { loadReviewDeferralCards, reviewScopeForSettings } from "../../localDb/reviews/reviewSchedule";
import { loadReviewDueBadgeSummary, type ReviewDueBadgeSummary } from "../../localDb/reviews/reviews";
import { captureAppOperationError } from "../../observability/appOperationObservation";
import { invalidateReviewLoadingSnapshots } from "../../screens/shared/loadingSnapshots";
import { useAppData } from "../context/provider";
import { subscribeToReviewDeferralChanges } from "../sync/engine/otherTabWorkspaceChanges";
import type { LocalReview } from "../context/types";
import {
  delayUntilNextDueMillis,
  earlierReviewTime,
  reviewDeferralCountPatch,
  nextDueAtMillisAfterLocalReview,
  reviewCountsRepairDelay,
  useReviewDeferralChecks,
} from "./localReviewSchedule";

type WorkspaceReviewDueBadgeSummary = ReviewDueBadgeSummary & Readonly<{ workspaceId: string }>;

export function useReviewDueBadgeCount(): number {
  const { activeWorkspace, cloudSettings, lastLocalReview, localReadVersion } = useAppData();
  const { indexedDbOpenRecoveryState } = useAppErrorDialog();
  const [summary, setSummary] = useState<WorkspaceReviewDueBadgeSummary | null>(null);
  const [refreshVersion, setRefreshVersion] = useState<number>(0);
  const checks = useReviewDeferralChecks();
  const changedIds = checks.batch;
  const deferralVersionRef = useRef(0);
  const userId = cloudSettings?.linkedUserId ?? null;
  const observedLocalReviewRef = useRef<LocalReview | null>(lastLocalReview);
  const isCountsRepairNeededRef = useRef<boolean>(false);
  const countsRepairTimeoutIdRef = useRef<number | null>(null);
  // A past due time whose scan already started; until a scan applies, a dropped scan's repair owns it, so
  // local patches that keep it never rescan once per rating: docs/fsrs-scheduling-logic.md#non-blocking-review
  const scannedPastNextDueAtMillisRef = useRef<number | null>(null);
  const activeWorkspaceId: string | null = activeWorkspace?.workspaceId ?? null;
  const ownerKey = activeWorkspaceId === null || cloudSettings == null
    ? null
    : reviewScopeForSettings(activeWorkspaceId, cloudSettings).ownerKey;
  const activeSummary = summary?.workspaceId === activeWorkspaceId && summary.ownerKey === ownerKey ? summary : null;

  function clearCountsRepairTimer(): void {
    if (countsRepairTimeoutIdRef.current !== null) {
      window.clearTimeout(countsRepairTimeoutIdRef.current);
      countsRepairTimeoutIdRef.current = null;
    }
  }

  // A summary dropped for overlapping a rating is rescanned once ratings pause; each rating restarts the wait.
  function restartCountsRepairTimer(): void {
    clearCountsRepairTimer();
    if (isCountsRepairNeededRef.current === false) {
      return;
    }

    countsRepairTimeoutIdRef.current = window.setTimeout(() => {
      countsRepairTimeoutIdRef.current = null;
      isCountsRepairNeededRef.current = false;
      setRefreshVersion((currentValue) => currentValue + 1);
    }, reviewCountsRepairDelay);
  }

  useEffect(() => {
    setSummary(null);
    isCountsRepairNeededRef.current = false;
    scannedPastNextDueAtMillisRef.current = null;
    return clearCountsRepairTimer;
  }, [activeWorkspaceId, ownerKey]);

  useLayoutEffect(() => {
    checks.clear();
    if (activeWorkspaceId === null || userId === null || ownerKey === null) return;
    return subscribeToReviewDeferralChanges(userId, activeWorkspaceId, (ids) => {
      if (ids.length === 0) return;
      const changed = new Set(ids);
      invalidateReviewLoadingSnapshots(activeWorkspaceId, ownerKey, changed);
      checks.enqueue(changed);
    });
  }, [activeWorkspaceId, ownerKey, userId]);

  useEffect(() => {
    if (changedIds.size === 0 || !checks.isCurrent() || activeSummary === null || indexedDbOpenRecoveryState.hasFailed()) return;
    let cancelled = false;
    void loadReviewDeferralCards(activeSummary.workspaceId, changedIds).then(({ cards, ownerKey: actualOwner }) => {
      if (cancelled || !checks.isCurrent() || actualOwner !== ownerKey || indexedDbOpenRecoveryState.hasFailed()) return;
      const patch = reviewDeferralCountPatch(activeSummary.deferredDueCardIds, cards.filter(checks.isLatest), Date.now());
      deferralVersionRef.current += 1;
      setSummary({
        ...activeSummary,
        deferredDueCardIds: patch.deferredDueCardIds,
        dueCount: Math.max(0, activeSummary.dueCount + patch.dueCountDelta),
        nextDueAtMillis: earlierReviewTime(activeSummary.nextDueAtMillis, patch.nextDueAtMillis),
      });
      checks.advance();
      isCountsRepairNeededRef.current ||= patch.needsRepair;
      restartCountsRepairTimer();
    }).catch((error: unknown) => {
      if (cancelled || !checks.isCurrent()) return;
      indexedDbOpenRecoveryState.markFailed(error);
      if (indexedDbOpenRecoveryState.hasFailed()) return;
      captureAppOperationError(error, {
        feature: "review", operation: "review_due_badge_refresh", userId, workspaceId: activeSummary.workspaceId,
        installationId: cloudSettings?.installationId ?? null, entityId: null,
      });
      checks.advance();
      isCountsRepairNeededRef.current = true;
      restartCountsRepairTimer();
    });
    return () => { cancelled = true; };
  }, [activeSummary, changedIds, cloudSettings?.installationId, indexedDbOpenRecoveryState, ownerKey, userId]);

  useEffect(() => {
    function handleVisibilityChange(): void {
      if (document.visibilityState === "visible") {
        setRefreshVersion((currentValue) => currentValue + 1);
      }
    }

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, []);

  useEffect(() => {
    let isCancelled = false;

    async function refreshDueCount(): Promise<void> {
      if (indexedDbOpenRecoveryState.hasFailed()) {
        return;
      }

      if (activeWorkspaceId === null) {
        return;
      }

      const deferralVersion = deferralVersionRef.current;
      const nextSummary = await loadReviewDueBadgeSummary(activeWorkspaceId, Date.now());
      if (isCancelled || indexedDbOpenRecoveryState.hasFailed() || nextSummary.ownerKey !== ownerKey) {
        return;
      }
      // The in-memory patch keeps the badge right meanwhile: docs/fsrs-scheduling-logic.md#non-blocking-review
      const observedLocalReview = observedLocalReviewRef.current;
      if (
        deferralVersion !== deferralVersionRef.current
        || (observedLocalReview?.workspaceId === activeWorkspaceId
          && nextSummary.localReviewSequence < observedLocalReview.localReviewSequence)
      ) {
        isCountsRepairNeededRef.current = true;
        restartCountsRepairTimer();
        return;
      }

      isCountsRepairNeededRef.current = false;
      clearCountsRepairTimer();
      scannedPastNextDueAtMillisRef.current = null;
      setSummary({ ...nextSummary, workspaceId: activeWorkspaceId });
    }

    void refreshDueCount().catch((error: unknown): void => {
      indexedDbOpenRecoveryState.markFailed(error);
      // A missing IndexedDB factory already shows the storage-unavailable screen, as for the local card count.
      if (indexedDbOpenRecoveryState.hasFailed() || isIndexedDbUnavailableError(error)) {
        return;
      }

      if (isIndexedDbCursorLostError(error)) {
        captureAppOperationError(error, {
          feature: "review",
          operation: "review_due_badge_refresh",
          userId: null,
          workspaceId: activeWorkspaceId,
          installationId: null,
          entityId: null,
        });
        return;
      }

      throw error;
    });

    return () => {
      isCancelled = true;
    };
  }, [activeWorkspaceId, ownerKey, indexedDbOpenRecoveryState, localReadVersion, refreshVersion]);

  useEffect(() => {
    const nextDueAtMillis = activeSummary?.nextDueAtMillis ?? null;
    if (nextDueAtMillis === null || nextDueAtMillis === scannedPastNextDueAtMillisRef.current) {
      return undefined;
    }

    const nextDueTimeoutId = window.setTimeout(() => {
      // A clamped timeout fires before the due time and must re-arm after the scan applies the same value.
      if (nextDueAtMillis <= Date.now()) {
        scannedPastNextDueAtMillisRef.current = nextDueAtMillis;
      }
      setRefreshVersion((currentValue) => currentValue + 1);
    }, delayUntilNextDueMillis(nextDueAtMillis, Date.now()));
    return () => {
      window.clearTimeout(nextDueTimeoutId);
    };
    // Every new summary re-arms, so an unchanged due time after a clamped timeout still gets a timer.
  }, [activeSummary]);

  // Apply the workspace count before paint so the empty pane cannot offer the card just rated.
  useLayoutEffect(() => {
    if (lastLocalReview === observedLocalReviewRef.current) {
      return;
    }

    observedLocalReviewRef.current = lastLocalReview;
    if (lastLocalReview === null || lastLocalReview.workspaceId !== activeWorkspaceId) {
      return;
    }

    if (activeSummary !== null && activeSummary.localReviewSequence + 1 < lastLocalReview.localReviewSequence) {
      isCountsRepairNeededRef.current = true;
    }
    restartCountsRepairTimer();
    const nowTimestamp = Date.now();
    setSummary((currentSummary) => {
      if (
        currentSummary?.workspaceId !== activeWorkspaceId
        || currentSummary.ownerKey !== ownerKey
        || currentSummary.localReviewSequence >= lastLocalReview.localReviewSequence
      ) {
        return currentSummary;
      }

      if (currentSummary.localReviewSequence + 1 < lastLocalReview.localReviewSequence) {
        return null;
      }

      const { reviewedCard, reviewDeferredUntilMillis } = lastLocalReview;
      let deferredDueCardIds = currentSummary.deferredDueCardIds;
      let delta = lastLocalReview.dueCountDelta ?? -1;
      let nextDueAtMillis = delta === 0 ? currentSummary.nextDueAtMillis
        : nextDueAtMillisAfterLocalReview(currentSummary.nextDueAtMillis, reviewedCard, nowTimestamp);
      // The schedule delta alone counts the restored card even when its previous hold is still live.
      if (reviewDeferredUntilMillis !== undefined
        && (reviewDeferredUntilMillis !== null || deferredDueCardIds?.has(reviewedCard.cardId))) {
        const ids = new Set(deferredDueCardIds);
        if (ids.delete(reviewedCard.cardId)) delta += 1;
        if (reviewDeferredUntilMillis !== null && reviewDeferredUntilMillis > nowTimestamp) {
          ids.add(reviewedCard.cardId);
          delta -= 1;
          nextDueAtMillis = earlierReviewTime(nextDueAtMillis, reviewDeferredUntilMillis);
        }
        deferredDueCardIds = ids;
      }
      return {
        ...currentSummary, deferredDueCardIds, nextDueAtMillis,
        localReviewSequence: lastLocalReview.localReviewSequence,
        dueCount: Math.max(0, currentSummary.dueCount + delta),
      };
    });
  }, [activeSummary, activeWorkspaceId, ownerKey, lastLocalReview]);

  return activeSummary?.dueCount ?? 0;
}
