import type {
  DailyReviewPoint,
  ProgressChartData,
  ProgressInsights,
  ProgressLeaderboardLocalViewerCounts,
  ProgressLeaderboardMetric,
  ProgressLeaderboardRankingRow,
  ProgressLeaderboardRow,
  ProgressLeaderboardSnapshot,
  ProgressLeaderboardSourceState,
  ProgressLeaderboardViewer,
  ProgressLeaderboardWindow,
  ProgressReviewHistoryWatermark,
  ProgressReviewSchedule,
  ProgressReviewScheduleBucket,
  ProgressReviewScheduleSnapshot,
  ProgressReviewScheduleSourceState,
  ProgressRenderedSeriesSummaryContext,
  ProgressSeries,
  ProgressSeriesSnapshot,
  ProgressSeriesSourceState,
  ProgressSourceState,
  ProgressStreakLeaderboardMetric,
  ProgressStreakLeaderboardRankingRow,
  ProgressStreakLeaderboardRow,
  ProgressStreakLeaderboardSnapshot,
  ProgressStreakLeaderboardSourceState,
  ProgressStreakLeaderboardViewer,
  ProgressSummary,
  ProgressSummaryPayload,
  ProgressSummarySnapshot,
  ProgressSummarySourceState,
  StreakDay,
  StreakFreeze,
} from "../../../types";
import { progressLeaderboardWindowKeys } from "../../../types";

function areDailyReviewsEqual(
  left: ReadonlyArray<DailyReviewPoint>,
  right: ReadonlyArray<DailyReviewPoint>,
): boolean {
  if (left.length !== right.length) {
    return false;
  }

  for (let index = 0; index < left.length; index += 1) {
    const leftDay = left[index];
    const rightDay = right[index];

    if (
      leftDay?.date !== rightDay?.date
      || leftDay?.reviewCount !== rightDay?.reviewCount
      || leftDay?.againCount !== rightDay?.againCount
      || leftDay?.hardCount !== rightDay?.hardCount
      || leftDay?.goodCount !== rightDay?.goodCount
      || leftDay?.easyCount !== rightDay?.easyCount
    ) {
      return false;
    }
  }

  return true;
}

function areProgressChartDataEqual(left: ProgressChartData | null, right: ProgressChartData | null): boolean {
  if (left === right) {
    return true;
  }

  if (left === null || right === null) {
    return false;
  }

  return areDailyReviewsEqual(left.dailyReviews, right.dailyReviews);
}

export function areProgressSummariesEqual(left: ProgressSummary, right: ProgressSummary): boolean {
  return left.currentStreakDays === right.currentStreakDays
    && left.longestStreakDays === right.longestStreakDays
    && left.hasReviewedToday === right.hasReviewedToday
    && left.lastReviewedOn === right.lastReviewedOn
    && left.activeReviewDays === right.activeReviewDays
    && areStreakFreezesEqual(left.streakFreeze, right.streakFreeze);
}

function areStreakFreezesEqual(left: StreakFreeze, right: StreakFreeze): boolean {
  return left.availableCredits === right.availableCredits
    && left.capacity === right.capacity
    && left.balanceUnits === right.balanceUnits
    && left.unitsPerCredit === right.unitsPerCredit
    && left.earnedUnitsPerStreakDay === right.earnedUnitsPerStreakDay
    && left.nextCreditProgressUnits === right.nextCreditProgressUnits
    && left.nextCreditRequiredUnits === right.nextCreditRequiredUnits;
}

function areStreakDaysEqual(
  left: ReadonlyArray<StreakDay>,
  right: ReadonlyArray<StreakDay>,
): boolean {
  if (left.length !== right.length) {
    return false;
  }

  for (let index = 0; index < left.length; index += 1) {
    const leftDay = left[index];
    const rightDay = right[index];

    if (leftDay?.date !== rightDay?.date || leftDay?.state !== rightDay?.state) {
      return false;
    }
  }

  return true;
}

export function areProgressReviewHistoryWatermarksEqual(
  left: ReadonlyArray<ProgressReviewHistoryWatermark>,
  right: ReadonlyArray<ProgressReviewHistoryWatermark>,
): boolean {
  if (left.length !== right.length) {
    return false;
  }

  for (let index = 0; index < left.length; index += 1) {
    const leftWatermark = left[index];
    const rightWatermark = right[index];

    if (
      leftWatermark?.workspaceId !== rightWatermark?.workspaceId
      || leftWatermark?.reviewSequenceId !== rightWatermark?.reviewSequenceId
      || leftWatermark?.cancellationSequenceId !== rightWatermark?.cancellationSequenceId
    ) {
      return false;
    }
  }

  return true;
}

function areStringArraysEqual(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  if (left.length !== right.length) {
    return false;
  }

  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }

  return true;
}

// Insights are plain server data with no local overlay, so their JSON is their identity.
function areProgressInsightsEqual(left: ProgressInsights | null, right: ProgressInsights | null): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

function arePracticeReportsEqual(left: ProgressSeries | ProgressSummaryPayload, right: ProgressSeries | ProgressSummaryPayload): boolean {
  return left.practice?.answerCount === right.practice?.answerCount
    && left.practice?.distinctCardCount === right.practice?.distinctCardCount
    && JSON.stringify(left.practiceHistoryWatermarks) === JSON.stringify(right.practiceHistoryWatermarks);
}

function areProgressSummaryPayloadsEqual(
  left: ProgressSummaryPayload | null,
  right: ProgressSummaryPayload | null,
): boolean {
  if (left === right) {
    return true;
  }

  if (left === null || right === null) {
    return false;
  }

  return left.timeZone === right.timeZone
    && left.generatedAt === right.generatedAt
    && areProgressReviewHistoryWatermarksEqual(left.reviewHistoryWatermarks, right.reviewHistoryWatermarks)
    && arePracticeReportsEqual(left, right)
    && areProgressSummariesEqual(left.summary, right.summary)
    && areProgressInsightsEqual(left.insights, right.insights);
}

function areProgressSummarySnapshotsEqual(
  left: ProgressSummarySnapshot | null,
  right: ProgressSummarySnapshot | null,
): boolean {
  if (left === right) {
    return true;
  }

  if (left === null || right === null) {
    return false;
  }

  return areProgressSummaryPayloadsEqual(left, right)
    && left.localStreakDays === right.localStreakDays
    && left.localStreakIncrease === right.localStreakIncrease
    && left.source === right.source
    && left.isApproximate === right.isApproximate;
}

function areProgressRenderedSeriesSummaryContextsEqual(
  left: ProgressRenderedSeriesSummaryContext | null,
  right: ProgressRenderedSeriesSummaryContext | null,
): boolean {
  if (left === right) {
    return true;
  }

  if (left === null || right === null) {
    return false;
  }

  return areProgressSummariesEqual(left.lowerBoundSummary, right.lowerBoundSummary)
    && areStringArraysEqual(left.activeDates, right.activeDates)
    && areStringArraysEqual(left.activeDatesMissingFromServerBase, right.activeDatesMissingFromServerBase);
}

function areProgressSeriesEqual(left: ProgressSeries | null, right: ProgressSeries | null): boolean {
  if (left === right) {
    return true;
  }

  if (left === null || right === null) {
    return false;
  }

  return left.timeZone === right.timeZone
    && left.from === right.from
    && left.to === right.to
    && left.generatedAt === right.generatedAt
    && areProgressReviewHistoryWatermarksEqual(left.reviewHistoryWatermarks, right.reviewHistoryWatermarks)
    && arePracticeReportsEqual(left, right)
    && areDailyReviewsEqual(left.dailyReviews, right.dailyReviews)
    && areStreakDaysEqual(left.streakDays, right.streakDays);
}

function areProgressSeriesSnapshotsEqual(
  left: ProgressSeriesSnapshot | null,
  right: ProgressSeriesSnapshot | null,
): boolean {
  if (left === right) {
    return true;
  }

  if (left === null || right === null) {
    return false;
  }

  return areProgressSeriesEqual(left, right)
    && left.source === right.source
    && left.isApproximate === right.isApproximate;
}

function areProgressReviewScheduleBucketsEqual(
  left: ReadonlyArray<ProgressReviewScheduleBucket>,
  right: ReadonlyArray<ProgressReviewScheduleBucket>,
): boolean {
  if (left.length !== right.length) {
    return false;
  }

  for (let index = 0; index < left.length; index += 1) {
    const leftBucket = left[index];
    const rightBucket = right[index];

    if (leftBucket?.key !== rightBucket?.key || leftBucket?.count !== rightBucket?.count) {
      return false;
    }
  }

  return true;
}

function areProgressReviewSchedulesEqual(
  left: ProgressReviewSchedule | null,
  right: ProgressReviewSchedule | null,
): boolean {
  if (left === right) {
    return true;
  }

  if (left === null || right === null) {
    return false;
  }

  return left.timeZone === right.timeZone
    && left.generatedAt === right.generatedAt
    && areProgressReviewHistoryWatermarksEqual(left.reviewHistoryWatermarks, right.reviewHistoryWatermarks)
    && left.totalCards === right.totalCards
    && areProgressReviewScheduleBucketsEqual(left.buckets, right.buckets);
}

function areProgressReviewScheduleSnapshotsEqual(
  left: ProgressReviewScheduleSnapshot | null,
  right: ProgressReviewScheduleSnapshot | null,
): boolean {
  if (left === right) {
    return true;
  }

  if (left === null || right === null) {
    return false;
  }

  return areProgressReviewSchedulesEqual(left, right)
    && left.source === right.source
    && left.isApproximate === right.isApproximate;
}

function areProgressLeaderboardMetricsEqual(
  left: ProgressLeaderboardMetric,
  right: ProgressLeaderboardMetric,
): boolean {
  return left.metricVersion === right.metricVersion
    && left.title === right.title
    && left.description === right.description;
}

function areProgressLeaderboardViewersEqual(
  left: ProgressLeaderboardViewer,
  right: ProgressLeaderboardViewer,
): boolean {
  return left.publicProfileId === right.publicProfileId
    && left.displayName === right.displayName
    && left.rank === right.rank
    && left.qualifiedReviewCount === right.qualifiedReviewCount;
}

function areProgressLeaderboardRowsEqual(
  left: ProgressLeaderboardRow,
  right: ProgressLeaderboardRow,
): boolean {
  if (left.kind === "gap" || right.kind === "gap") {
    return left.kind === right.kind;
  }

  return left.kind === right.kind
    && left.publicProfileId === right.publicProfileId
    && left.anonymousDisplayName === right.anonymousDisplayName
    && left.friendDisplayName === right.friendDisplayName
    && left.qualifiedReviewCount === right.qualifiedReviewCount
    && left.rank === right.rank;
}

function areProgressLeaderboardRowArraysEqual(
  left: ReadonlyArray<ProgressLeaderboardRow>,
  right: ReadonlyArray<ProgressLeaderboardRow>,
): boolean {
  if (left.length !== right.length) {
    return false;
  }

  for (let index = 0; index < left.length; index += 1) {
    const leftRow = left[index];
    const rightRow = right[index];

    if (leftRow === undefined || rightRow === undefined || areProgressLeaderboardRowsEqual(leftRow, rightRow) === false) {
      return false;
    }
  }

  return true;
}

function areProgressLeaderboardRankingRowsEqual(
  left: ProgressLeaderboardRankingRow,
  right: ProgressLeaderboardRankingRow,
): boolean {
  return left.kind === right.kind
    && left.publicProfileId === right.publicProfileId
    && left.anonymousDisplayName === right.anonymousDisplayName
    && left.friendDisplayName === right.friendDisplayName
    && left.qualifiedReviewCount === right.qualifiedReviewCount
    && left.rank === right.rank;
}

function areProgressLeaderboardRankingRowArraysEqual(
  left: ReadonlyArray<ProgressLeaderboardRankingRow>,
  right: ReadonlyArray<ProgressLeaderboardRankingRow>,
): boolean {
  if (left.length !== right.length) {
    return false;
  }

  for (let index = 0; index < left.length; index += 1) {
    const leftRow = left[index];
    const rightRow = right[index];

    if (leftRow === undefined || rightRow === undefined || areProgressLeaderboardRankingRowsEqual(leftRow, rightRow) === false) {
      return false;
    }
  }

  return true;
}

function areProgressLeaderboardWindowsEqual(
  left: ProgressLeaderboardWindow,
  right: ProgressLeaderboardWindow,
): boolean {
  return left.windowKey === right.windowKey
    && left.snapshotId === right.snapshotId
    && left.snapshotGeneratedAt === right.snapshotGeneratedAt
    && left.asOfServerHour === right.asOfServerHour
    && left.nextRefreshAfter === right.nextRefreshAfter
    && left.participantCount === right.participantCount
    && areProgressLeaderboardViewersEqual(left.viewer, right.viewer)
    && areProgressLeaderboardRowArraysEqual(left.rows, right.rows)
    && areProgressLeaderboardRankingRowArraysEqual(left.rankingRows, right.rankingRows);
}

function areProgressLeaderboardWindowArraysEqual(
  left: ReadonlyArray<ProgressLeaderboardWindow>,
  right: ReadonlyArray<ProgressLeaderboardWindow>,
): boolean {
  if (left.length !== right.length) {
    return false;
  }

  for (let index = 0; index < left.length; index += 1) {
    const leftWindow = left[index];
    const rightWindow = right[index];

    if (
      leftWindow === undefined
      || rightWindow === undefined
      || areProgressLeaderboardWindowsEqual(leftWindow, rightWindow) === false
    ) {
      return false;
    }
  }

  return true;
}

function areProgressLeaderboardSnapshotsEqual(
  left: ProgressLeaderboardSnapshot | null,
  right: ProgressLeaderboardSnapshot | null,
): boolean {
  if (left === right) {
    return true;
  }

  if (left === null || right === null) {
    return false;
  }

  return left.status === right.status
    && left.defaultWindowKey === right.defaultWindowKey
    && left.source === right.source
    && left.isApproximate === right.isApproximate
    && areProgressLeaderboardMetricsEqual(left.metric, right.metric)
    && areProgressLeaderboardWindowArraysEqual(left.windows, right.windows);
}

function areProgressLeaderboardLocalViewerCountsEqual(
  left: ProgressLeaderboardLocalViewerCounts | null,
  right: ProgressLeaderboardLocalViewerCounts | null,
): boolean {
  if (left === right) {
    return true;
  }

  if (left === null || right === null) {
    return false;
  }

  if (left.nextExpiryAt !== right.nextExpiryAt) return false;
  return progressLeaderboardWindowKeys.every((key) => left[key] === right[key]
    && left.additions?.[key]?.generation === right.additions?.[key]?.generation
    && left.additions?.[key]?.expired === right.additions?.[key]?.expired
    && left.additions?.[key]?.count === right.additions?.[key]?.count);
}

function areProgressStreakLeaderboardMetricsEqual(
  left: ProgressStreakLeaderboardMetric,
  right: ProgressStreakLeaderboardMetric,
): boolean {
  return left.metricVersion === right.metricVersion
    && left.title === right.title
    && left.description === right.description;
}

function areProgressStreakLeaderboardViewersEqual(
  left: ProgressStreakLeaderboardViewer,
  right: ProgressStreakLeaderboardViewer,
): boolean {
  return left.publicProfileId === right.publicProfileId
    && left.displayName === right.displayName
    && left.rank === right.rank
    && left.streakDays === right.streakDays;
}

function areProgressStreakLeaderboardRowsEqual(
  left: ProgressStreakLeaderboardRow,
  right: ProgressStreakLeaderboardRow,
): boolean {
  if (left.kind === "gap" || right.kind === "gap") {
    return left.kind === right.kind;
  }

  return left.kind === right.kind
    && left.publicProfileId === right.publicProfileId
    && left.anonymousDisplayName === right.anonymousDisplayName
    && left.friendDisplayName === right.friendDisplayName
    && left.streakDays === right.streakDays
    && left.rank === right.rank;
}

function areProgressStreakLeaderboardRowArraysEqual(
  left: ReadonlyArray<ProgressStreakLeaderboardRow>,
  right: ReadonlyArray<ProgressStreakLeaderboardRow>,
): boolean {
  if (left.length !== right.length) {
    return false;
  }

  for (let index = 0; index < left.length; index += 1) {
    const leftRow = left[index];
    const rightRow = right[index];

    if (leftRow === undefined || rightRow === undefined || areProgressStreakLeaderboardRowsEqual(leftRow, rightRow) === false) {
      return false;
    }
  }

  return true;
}

function areProgressStreakLeaderboardRankingRowsEqual(
  left: ProgressStreakLeaderboardRankingRow,
  right: ProgressStreakLeaderboardRankingRow,
): boolean {
  return left.kind === right.kind
    && left.publicProfileId === right.publicProfileId
    && left.anonymousDisplayName === right.anonymousDisplayName
    && left.friendDisplayName === right.friendDisplayName
    && left.streakDays === right.streakDays
    && left.rank === right.rank;
}

function areProgressStreakLeaderboardRankingRowArraysEqual(
  left: ReadonlyArray<ProgressStreakLeaderboardRankingRow>,
  right: ReadonlyArray<ProgressStreakLeaderboardRankingRow>,
): boolean {
  if (left.length !== right.length) {
    return false;
  }

  for (let index = 0; index < left.length; index += 1) {
    const leftRow = left[index];
    const rightRow = right[index];

    if (
      leftRow === undefined
      || rightRow === undefined
      || areProgressStreakLeaderboardRankingRowsEqual(leftRow, rightRow) === false
    ) {
      return false;
    }
  }

  return true;
}

function areProgressStreakLeaderboardSnapshotsEqual(
  left: ProgressStreakLeaderboardSnapshot | null,
  right: ProgressStreakLeaderboardSnapshot | null,
): boolean {
  if (left === right) {
    return true;
  }

  if (left === null || right === null) {
    return false;
  }

  if (
    left.status !== right.status
    || left.source !== right.source
    || left.isApproximate !== right.isApproximate
    || areProgressStreakLeaderboardMetricsEqual(left.metric, right.metric) === false
  ) {
    return false;
  }

  if (left.status !== "ready" || right.status !== "ready") {
    return true;
  }

  return left.snapshotId === right.snapshotId
    && left.snapshotGeneratedAt === right.snapshotGeneratedAt
    && left.asOfUtcDate === right.asOfUtcDate
    && left.nextRefreshAfter === right.nextRefreshAfter
    && left.participantCount === right.participantCount
    && areProgressStreakLeaderboardViewersEqual(left.viewer, right.viewer)
    && areProgressStreakLeaderboardRowArraysEqual(left.rows, right.rows)
    && areProgressStreakLeaderboardRankingRowArraysEqual(left.rankingRows, right.rankingRows);
}

function areProgressLeaderboardSourceStatesEqual(
  left: ProgressLeaderboardSourceState,
  right: ProgressLeaderboardSourceState,
): boolean {
  return left.scopeKey === right.scopeKey
    && left.isLoading === right.isLoading
    && left.errorMessage === right.errorMessage
    && left.technicalError === right.technicalError
    && left.isNetworkError === right.isNetworkError
    && left.localViewerCountsErrorMessage === right.localViewerCountsErrorMessage
    && left.localViewerCountsTechnicalError === right.localViewerCountsTechnicalError
    && areProgressLeaderboardSnapshotsEqual(left.serverBase, right.serverBase)
    && areProgressLeaderboardLocalViewerCountsEqual(left.localViewerCounts, right.localViewerCounts)
    && areProgressLeaderboardSnapshotsEqual(left.renderedSnapshot, right.renderedSnapshot);
}

function areProgressStreakLeaderboardSourceStatesEqual(
  left: ProgressStreakLeaderboardSourceState,
  right: ProgressStreakLeaderboardSourceState,
): boolean {
  return left.scopeKey === right.scopeKey
    && left.isLoading === right.isLoading
    && left.errorMessage === right.errorMessage
    && left.technicalError === right.technicalError
    && left.isNetworkError === right.isNetworkError
    && areProgressStreakLeaderboardSnapshotsEqual(left.serverBase, right.serverBase)
    && areProgressSummarySnapshotsEqual(left.currentSummary, right.currentSummary)
    && areProgressStreakLeaderboardSnapshotsEqual(left.renderedSnapshot, right.renderedSnapshot);
}

function areProgressSummarySourceStatesEqual(
  left: ProgressSummarySourceState,
  right: ProgressSummarySourceState,
): boolean {
  return left.scopeKey === right.scopeKey
    && left.referenceLocalDate === right.referenceLocalDate
    && left.hasPendingLocalReviews === right.hasPendingLocalReviews
    && left.isLoading === right.isLoading
    && left.errorMessage === right.errorMessage
    && left.technicalError === right.technicalError
    && areStringArraysEqual(left.localFallbackActiveDates, right.localFallbackActiveDates)
    && areProgressRenderedSeriesSummaryContextsEqual(left.renderedSeriesContext, right.renderedSeriesContext)
    && areProgressSummarySnapshotsEqual(left.localFallback, right.localFallback)
    && areProgressSummarySnapshotsEqual(left.serverBase, right.serverBase)
    && areProgressSummarySnapshotsEqual(left.renderedSnapshot, right.renderedSnapshot);
}

function areProgressSeriesSourceStatesEqual(
  left: ProgressSeriesSourceState,
  right: ProgressSeriesSourceState,
): boolean {
  return left.scopeKey === right.scopeKey
    && left.isLoading === right.isLoading
    && left.errorMessage === right.errorMessage
    && left.technicalError === right.technicalError
    && areStringArraysEqual(left.localFallbackActiveDates, right.localFallbackActiveDates)
    && areProgressSeriesSnapshotsEqual(left.localFallback, right.localFallback)
    && areProgressSeriesSnapshotsEqual(left.serverBase, right.serverBase)
    && areProgressChartDataEqual(left.pendingLocalOverlay, right.pendingLocalOverlay)
    && areProgressSeriesSnapshotsEqual(left.renderedSnapshot, right.renderedSnapshot);
}

function areProgressReviewScheduleSourceStatesEqual(
  left: ProgressReviewScheduleSourceState,
  right: ProgressReviewScheduleSourceState,
): boolean {
  return left.scopeKey === right.scopeKey
    && left.progressScheduleLocalVersion === right.progressScheduleLocalVersion
    && left.serverBaseProgressScheduleLocalVersion === right.serverBaseProgressScheduleLocalVersion
    && left.serverBaseLocalCardTotalDelta === right.serverBaseLocalCardTotalDelta
    && left.hasPendingLocalCardChanges === right.hasPendingLocalCardChanges
    && left.hasCompleteLocalCardState === right.hasCompleteLocalCardState
    && left.pendingLocalCardTotalDelta === right.pendingLocalCardTotalDelta
    && left.isLoading === right.isLoading
    && left.errorMessage === right.errorMessage
    && left.technicalError === right.technicalError
    && areProgressReviewScheduleSnapshotsEqual(left.localFallback, right.localFallback)
    && areProgressReviewScheduleSnapshotsEqual(left.serverBase, right.serverBase)
    && areProgressReviewScheduleSnapshotsEqual(left.renderedSnapshot, right.renderedSnapshot);
}

export function areProgressSourceStatesEqual(left: ProgressSourceState, right: ProgressSourceState): boolean {
  return areProgressSummarySourceStatesEqual(left.summary, right.summary)
    && areProgressSeriesSourceStatesEqual(left.series, right.series)
    && areProgressReviewScheduleSourceStatesEqual(left.reviewSchedule, right.reviewSchedule)
    && areProgressLeaderboardSourceStatesEqual(left.leaderboard, right.leaderboard)
    && areProgressStreakLeaderboardSourceStatesEqual(left.streakLeaderboard, right.streakLeaderboard);
}
