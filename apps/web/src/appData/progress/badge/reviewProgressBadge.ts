import { useMemo } from "react";
import type { ProgressSummarySnapshot, ProgressSummarySourceState, ReviewProgressBadgeState } from "../../../types";
import { createDefaultStreakFreeze } from "../../../progress/streakFreeze";
import { useProgressInvalidationState } from "../invalidation/progressInvalidation";
import { useProgressSource } from "../progressSource";
import { usePracticeProgress } from "../source/pipelines/summarySource";
import { useAppData } from "../../context/provider";
import { useAppErrorDialog } from "../../../appError/AppErrorContext";

const EMPTY_REVIEW_PROGRESS_BADGE_STATE: ReviewProgressBadgeState = {
  unavailable: true,
  streakDays: 0,
  hasReviewedToday: false,
  streakFreeze: createDefaultStreakFreeze(),
  isInteractive: true,
};

const REVIEW_PROGRESS_BADGE_SECTIONS = {
  includeSummary: true,
  includeSeries: false,
  includeReviewSchedule: false,
  includeLeaderboard: false,
} as const;

export function buildReviewProgressBadgeStateFromSummarySnapshot(
  summarySnapshot: ProgressSummarySnapshot | null,
): ReviewProgressBadgeState {
  if (summarySnapshot === null) {
    return EMPTY_REVIEW_PROGRESS_BADGE_STATE;
  }

  return {
    streakDays: summarySnapshot.summary.currentStreakDays,
    hasReviewedToday: summarySnapshot.summary.hasReviewedToday,
    streakFreeze: summarySnapshot.summary.streakFreeze,
    isInteractive: true,
  };
}

export function buildReviewProgressBadgeState(
  progressSummarySourceState: ProgressSummarySourceState,
): ReviewProgressBadgeState {
  return buildReviewProgressBadgeStateFromSummarySnapshot(progressSummarySourceState.renderedSnapshot);
}

const REVIEW_PROGRESS_BADGE_OVERFLOW_THRESHOLD = 99;

export function formatReviewProgressBadgeValue(streakDays: number): string {
  if (streakDays > REVIEW_PROGRESS_BADGE_OVERFLOW_THRESHOLD) {
    return `${REVIEW_PROGRESS_BADGE_OVERFLOW_THRESHOLD}+`;
  }

  return streakDays.toString();
}

export function formatReviewProgressFreezeValue(
  streakFreeze: ReviewProgressBadgeState["streakFreeze"],
  formatNumber: (value: number) => string,
): string {
  return `${formatNumber(streakFreeze.availableCredits)}/${formatNumber(streakFreeze.capacity)}`;
}

export function useReviewProgressBadge(): ReviewProgressBadgeState {
  const data = useAppData();
  const {
    activeWorkspace,
    availableWorkspaces,
    cloudSettings,
    sessionVerificationState,
  } = data;
  const { requireSyncCacheOwnerReload, indexedDbOpenRecoveryState } = useAppErrorDialog();
  const { progressLocalVersion, progressServerInvalidationVersion } = useProgressInvalidationState();
  const { progressSourceState: base, manualRefreshVersion, reportOwner } = useProgressSource({
    personalReports: { session: data.session, requireSyncCacheOwnerReload },
    activeWorkspace,
    availableWorkspaces,
    cloudSettings,
    sessionVerificationState,
    progressLocalVersion,
    progressScheduleLocalVersion: 0,
    progressServerInvalidationVersion,
    leaderboardAutoRefreshEnabled: true,
    canExposeTechnicalErrors: false,
    indexedDbOpenRecoveryState,
    sections: REVIEW_PROGRESS_BADGE_SECTIONS,
  });
  const progressSourceState = usePracticeProgress(base, data, reportOwner, progressLocalVersion, manualRefreshVersion, indexedDbOpenRecoveryState, false);

  return useMemo(
    () => buildReviewProgressBadgeState(progressSourceState.summary),
    [progressSourceState.summary],
  );
}
