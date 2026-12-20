import type {
  DailyReviewPoint,
  LocalPracticeProgress,
  PersonalProgressReview,
  ProgressChartData,
  ProgressPracticePayload,
  ProgressPracticeSnapshot,
  ProgressSeries,
  ProgressSeriesInput,
  ProgressSeriesSnapshot,
  ProgressSummaryPayload,
  StreakDay,
  StreakDayState,
} from "../../../types";
import { ratingKeys } from "./progressCancellations";
import { possibleReviewDates, shiftLocalDate } from "../../../progress/progressDates";
import {
  evaluateProgressStreakFreeze,
} from "../../../progress/streakFreeze";

export function createProgressChartData(dailyReviews: ReadonlyArray<DailyReviewPoint>): ProgressChartData {
  return {
    dailyReviews,
  };
}

export function buildDailyReviewCountMap(
  dailyReviews: ReadonlyArray<DailyReviewPoint>,
): Map<string, number> {
  const counts = new Map<string, number>();

  for (const day of dailyReviews) {
    counts.set(day.date, day.reviewCount);
  }

  return counts;
}

function createEmptyDailyReviewPoint(date: string): DailyReviewPoint {
  return {
    date,
    reviewCount: 0,
    againCount: 0,
    hardCount: 0,
    goodCount: 0,
    easyCount: 0,
  };
}

function buildDailyReviewPointMap(
  dailyReviews: ReadonlyArray<DailyReviewPoint>,
): Map<string, DailyReviewPoint> {
  const dailyReviewsByDate = new Map<string, DailyReviewPoint>();

  for (const day of dailyReviews) {
    dailyReviewsByDate.set(day.date, day);
  }

  return dailyReviewsByDate;
}

function addDailyReviewPoints(left: DailyReviewPoint, right: DailyReviewPoint): DailyReviewPoint {
  if (left.date !== right.date) {
    throw new Error(`Cannot merge progress days with different dates: ${left.date}, ${right.date}`);
  }

  return {
    date: left.date,
    reviewCount: left.reviewCount + right.reviewCount,
    againCount: left.againCount + right.againCount,
    hardCount: left.hardCount + right.hardCount,
    goodCount: left.goodCount + right.goodCount,
    easyCount: left.easyCount + right.easyCount,
  };
}

export function personalReviewDays(
  reported: ReadonlyArray<DailyReviewPoint>,
  series: ProgressSeries | null,
  reviews: ReadonlyArray<PersonalProgressReview>,
  singleDaySummary?: ProgressSummaryPayload,
): ReadonlyArray<DailyReviewPoint> {
  const days = buildDailyReviewPointMap(reported);
  const remaining = new Map(days);
  const seriesThrough = new Map(series?.reviewHistoryWatermarks.map((mark) => [mark.workspaceId, mark.reviewSequenceId]));
  const summaryThrough = new Map(singleDaySummary?.reviewHistoryWatermarks.map((mark) => [mark.workspaceId, mark.reviewSequenceId]));
  const summaryDate = singleDaySummary?.summary.lastReviewedOn;
  const summaryInSeries = series && summaryDate && summaryDate >= series.from && summaryDate <= series.to;
  const reportedCount = summaryDate ? days.get(summaryDate)?.reviewCount ?? 0 : 0;
  let summaryCount = (singleDaySummary?.insights?.totalReviews ?? 0) - reportedCount;
  const nextSeries = new Map<string, number>();
  const nextSummary = new Map<string, number>();

  // Reserve known dates first. Unechoed legacy grades start after the replicated prefix.
  const ordered = [...reviews].sort((a, b) => {
    if (a.unresolvedTimeZone !== b.unresolvedTimeZone) return a.unresolvedTimeZone ? 1 : -1;
    return a.minimumAnswerSequenceId - b.minimumAnswerSequenceId || a.occurredAt - b.occurredAt;
  });
  for (const review of ordered) {
    const { workspaceId, rating, minimumAnswerSequenceId, unsubmitted } = review;
    const key = ratingKeys[rating];
    const candidates = possibleReviewDates(review);
    const through = seriesThrough.get(workspaceId);
    const position = Math.max(minimumAnswerSequenceId, nextSeries.get(workspaceId) ?? 1);
    if (!unsubmitted && series && (through === undefined || position <= through)) {
      const match = candidates.map((date) => remaining.get(date)).find((day) => day && day[key] > 0);
      if (match) {
        remaining.set(match.date, { ...match, [key]: match[key] - 1 });
        nextSeries.set(workspaceId, position + 1);
        continue;
      }
    }

    // A summary has no rating buckets. Never reuse positions already covered by the series.
    let date = review.date;
    const after = summaryInSeries ? through : 0;
    if (!unsubmitted && summaryDate && summaryCount > 0 && after !== undefined && candidates.includes(summaryDate)) {
      const next = Math.max(after + 1, minimumAnswerSequenceId, nextSummary.get(workspaceId) ?? 1);
      if (next <= (summaryThrough.get(workspaceId) ?? 0)) {
        nextSummary.set(workspaceId, next + 1);
        summaryCount -= 1;
        date = summaryDate;
      }
    }
    const day = days.get(date) ?? createEmptyDailyReviewPoint(date);
    days.set(date, { ...day, [key]: day[key] + 1, reviewCount: day.reviewCount + 1 });
  }
  return [...days.values()];
}

function expandProgressDailyReviews(
  input: ProgressSeriesInput,
  dailyReviews: ReadonlyArray<DailyReviewPoint>,
): ReadonlyArray<DailyReviewPoint> {
  const dailyReviewPointMap = buildDailyReviewPointMap(dailyReviews);
  const expandedDailyReviews: Array<DailyReviewPoint> = [];

  for (let currentDate = input.from; currentDate <= input.to; currentDate = shiftLocalDate(currentDate, 1)) {
    expandedDailyReviews.push(dailyReviewPointMap.get(currentDate) ?? createEmptyDailyReviewPoint(currentDate));
  }

  return expandedDailyReviews;
}

function createProgressSeriesDateRange(input: ProgressSeriesInput): ReadonlyArray<string> {
  const dates: Array<string> = [];

  for (let currentDate = input.from; currentDate <= input.to; currentDate = shiftLocalDate(currentDate, 1)) {
    dates.push(currentDate);
  }

  return dates;
}

function createStreakDayStateMap(streakDays: ReadonlyArray<StreakDay>): ReadonlyMap<string, StreakDayState> {
  const stateMap = new Map<string, StreakDayState>();

  for (const streakDay of streakDays) {
    if (stateMap.has(streakDay.date)) {
      throw new Error(`Progress series streakDays must not contain duplicate date: ${streakDay.date}`);
    }

    stateMap.set(streakDay.date, streakDay.state);
  }

  return stateMap;
}

function expandProgressStreakDays(
  input: ProgressSeriesInput,
  streakDays: ReadonlyArray<StreakDay>,
): ReadonlyArray<StreakDay> {
  const streakDayStateMap = createStreakDayStateMap(streakDays);

  return createProgressSeriesDateRange(input).map((date): StreakDay => {
    const state = streakDayStateMap.get(date);
    if (state === undefined) {
      throw new Error(`Progress series streakDays must include date: ${date}`);
    }

    return {
      date,
      state,
    };
  });
}

function uniqueSortedLocalDates(localDates: ReadonlyArray<string>): ReadonlyArray<string> {
  return [...new Set(localDates)]
    .sort((leftDate, rightDate) => leftDate.localeCompare(rightDate));
}

function createProgressStreakDays(
  input: ProgressSeriesInput,
  activeReviewLocalDates: ReadonlyArray<string>,
): ReadonlyArray<StreakDay> {
  const activeDates = uniqueSortedLocalDates(activeReviewLocalDates);
  const activeDateSet = new Set(activeDates);
  const evaluatedStreakDayStates = createStreakDayStateMap(
    evaluateProgressStreakFreeze(activeDates, input.to).streakDays,
  );

  return createProgressSeriesDateRange(input).map((date): StreakDay => {
    const state: StreakDayState = activeDateSet.has(date)
      ? "reviewed"
      : evaluatedStreakDayStates.get(date) ?? (date >= input.to ? "pending" : "missed");

    return {
      date,
      state,
    };
  });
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

export function normalizeProgressSeries(series: ProgressSeries): ProgressSeries {
  const input: ProgressSeriesInput = {
    timeZone: series.timeZone,
    from: series.from,
    to: series.to,
  };

  return {
    ...series,
    dailyReviews: expandProgressDailyReviews(input, series.dailyReviews),
    streakDays: expandProgressStreakDays(input, series.streakDays),
  };
}

export function coversPracticeHistory(
  local: LocalPracticeProgress,
  watermarks: ProgressPracticePayload["practiceHistoryWatermarks"] | undefined,
): boolean {
  return watermarks === undefined
    ? local.workspaces.every((workspace) => workspace.hydrated === true)
    : watermarks.length === local.workspaces.length && local.workspaces.every((workspace) => {
      const required = watermarks.find((row) => row.workspaceId === workspace.workspaceId)?.practiceSequenceId;
      if (workspace.hydrated === null) return required === 0;
      return required !== undefined && workspace.hydrated && workspace.practiceSequenceId >= required;
    });
}

export function mergePracticeProgress(
  base: Partial<ProgressPracticePayload> | null,
  local: LocalPracticeProgress | undefined,
  ...minimums: ReadonlyArray<ProgressPracticePayload["practice"] | undefined>
): ProgressPracticeSnapshot & Pick<Partial<ProgressPracticePayload>, "practice"> {
  if (local === undefined) return {};
  if (local.totals === null) return { localPractice: local };
  // A receipt can predate the history page that sequences its UUID. Add only proven disjoint rows.
  let answerCount = base?.practice?.answerCount ?? 0;
  let distinctCardCount = base?.practice?.distinctCardCount ?? 0;
  for (const { workspaceId, additions } of local.workspaces) {
    const required = base?.practiceHistoryWatermarks?.find((row) => row.workspaceId === workspaceId)?.practiceSequenceId;
    if (additions === null || required === undefined) continue;
    if (additions.afterSequenceId === required) {
      answerCount += additions.answerCount;
      distinctCardCount += additions.distinctCardCount;
    } else {
      answerCount += additions.dateDisjointAnswerCount;
    }
  }
  const practice = {
    answerCount: Math.max(answerCount, local.totals.answerCount, ...minimums.map((minimum) => minimum?.answerCount ?? 0)),
    distinctCardCount: Math.max(distinctCardCount, local.totals.distinctCardCount, ...minimums.map((minimum) => minimum?.distinctCardCount ?? 0)),
  };
  return {
    practice,
    localPractice: local,
    practiceDetailsReady: coversPracticeHistory(local, base?.practiceHistoryWatermarks)
      && practice.answerCount === local.totals.answerCount
      && practice.distinctCardCount === local.totals.distinctCardCount,
  };
}

export function createProgressSeriesSnapshot(
  series: ProgressSeries & ProgressPracticeSnapshot,
  source: ProgressSeriesSnapshot["source"],
  isApproximate: boolean,
): ProgressSeriesSnapshot {
  const normalizedSeries = normalizeProgressSeries(series);

  return {
    ...normalizedSeries,
    chartData: createProgressChartData(normalizedSeries.dailyReviews),
    source,
    isApproximate,
  };
}

export function buildLocalFallbackSeries(
  input: ProgressSeriesInput,
  dailyReviews: ReadonlyArray<DailyReviewPoint>,
  activeReviewLocalDates: ReadonlyArray<string>,
): ProgressSeries {
  return {
    timeZone: input.timeZone,
    from: input.from,
    to: input.to,
    generatedAt: null,
    reviewHistoryWatermarks: [],
    dailyReviews: expandProgressDailyReviews(input, dailyReviews),
    streakDays: createProgressStreakDays(input, activeReviewLocalDates),
  };
}

type ProgressSeriesMergeResult = Readonly<{
  series: ProgressSeries;
  hasOverlay: boolean;
}>;

function mergeProgressSeriesWithOverlay(
  serverBase: ProgressSeriesSnapshot,
  overlay: ProgressChartData | null,
  localFallback: ProgressSeriesSnapshot | null,
  localFallbackActiveDates: ReadonlyArray<string>,
): ProgressSeriesMergeResult {
  const pendingReviewCounts = buildDailyReviewPointMap(overlay?.dailyReviews ?? []);
  const localFallbackReviewCounts = localFallback === null
    ? new Map<string, DailyReviewPoint>()
    : buildDailyReviewPointMap(localFallback.dailyReviews);
  const normalizedServerBase = normalizeProgressSeries(serverBase);
  let hasOverlay = false;
  const reviewedOverlayDates = new Set<string>();
  const dailyReviews = normalizedServerBase.dailyReviews.map((day) => {
    const pendingReviewCount = pendingReviewCounts.get(day.date) ?? createEmptyDailyReviewPoint(day.date);
    const localFallbackReviewCount = localFallbackReviewCounts.get(day.date) ?? createEmptyDailyReviewPoint(day.date);
    const dayWithPendingOverlay = addDailyReviewPoints(day, pendingReviewCount);
    const reviewCount = Math.max(dayWithPendingOverlay.reviewCount, localFallbackReviewCount.reviewCount);

    if (reviewCount === day.reviewCount) {
      return day;
    }

    if (pendingReviewCount.reviewCount > 0 || (serverBase.serverOwner === undefined && localFallback?.localPractice === undefined)) {
      reviewedOverlayDates.add(day.date);
    }

    hasOverlay = true;
    return localFallbackReviewCount.reviewCount > dayWithPendingOverlay.reviewCount
      ? localFallbackReviewCount
      : dayWithPendingOverlay;
  });

  const mergedStreakDays = mergeProgressStreakDaysWithOverlay(
    normalizedServerBase,
    localFallbackActiveDates,
    reviewedOverlayDates,
    localFallback?.localPractice,
  );
  const hasStreakDayOverlay = areStreakDaysEqual(mergedStreakDays, normalizedServerBase.streakDays) === false;

  if (hasOverlay === false && hasStreakDayOverlay === false) {
    return {
      series: normalizedServerBase,
      hasOverlay: false,
    };
  }

  return {
    series: {
      ...normalizedServerBase,
      dailyReviews,
      streakDays: mergedStreakDays,
    },
    hasOverlay: hasOverlay || hasStreakDayOverlay,
  };
}

function mergeProgressStreakDaysWithOverlay(
  normalizedServerBase: ProgressSeries,
  localFallbackActiveDates: ReadonlyArray<string>,
  reviewedOverlayDates: ReadonlySet<string>,
  practice: LocalPracticeProgress | undefined,
): ReadonlyArray<StreakDay> {
  const referenceLocalDate = normalizedServerBase.to;
  const hasLocalReviewOnReferenceDate = reviewedOverlayDates.has(referenceLocalDate)
    || localFallbackActiveDates.includes(referenceLocalDate);
  const personalDates = new Set(practice === undefined ? [] : localFallbackActiveDates);
  const firstAddedDate = normalizedServerBase.streakDays.find((day) => (
    day.state !== "reviewed" && day.date < referenceLocalDate && personalDates.has(day.date)
  ))?.date;
  if (firstAddedDate !== undefined) {
    const activeDates = normalizedServerBase.streakDays.filter((day) => day.state === "reviewed").map((day) => day.date);
    const evaluated = createProgressStreakDays(normalizedServerBase, [
      ...activeDates, ...localFallbackActiveDates, ...reviewedOverlayDates,
    ]);
    return evaluated.map((day, index) => day.date < firstAddedDate ? normalizedServerBase.streakDays[index] : day);
  }

  return normalizedServerBase.streakDays.map((day): StreakDay => {
    if (day.date !== referenceLocalDate || hasLocalReviewOnReferenceDate === false) {
      return day;
    }

    return {
      date: day.date,
      state: "reviewed",
    };
  });
}

export function buildRenderedSeries(
  serverBase: ProgressSeriesSnapshot | null,
  localFallback: ProgressSeriesSnapshot | null,
  localFallbackActiveDates: ReadonlyArray<string>,
  pendingLocalOverlay: ProgressChartData | null,
  canRenderServerBase: boolean,
): ProgressSeriesSnapshot | null {
  if (canRenderServerBase && serverBase !== null) {
    const mergeResult = mergeProgressSeriesWithOverlay(
      serverBase,
      pendingLocalOverlay,
      localFallback,
      localFallbackActiveDates,
    );
    const practice = mergePracticeProgress(serverBase, localFallback?.localPractice, localFallback?.practice);
    return createProgressSeriesSnapshot(
      { ...mergeResult.series, ...practice },
      "server",
      mergeResult.hasOverlay || (practice.practice !== undefined
        && practice.practice.answerCount > (serverBase.practice?.answerCount ?? 0)),
    );
  }

  return localFallback;
}
