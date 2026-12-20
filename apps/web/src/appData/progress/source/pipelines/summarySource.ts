import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { loadProgressSummary } from "../../../../api";
import { ApiError } from "../../../../api/transport/errors";
import { bindReviewModeSyncAccount, loadCloudSettings, SyncCacheOwnerChangedError } from "../../../../localDb/sync/cloudSettings";
import { verifiedSyncAccount } from "../../../session/cloud/workspaceSessionCloud";
import { subscribeToWorkspaceLocalDataChangesFromOtherTabs } from "../../../sync/engine/otherTabWorkspaceChanges";
import { runWithWorkspaceSyncLock } from "../../../sync/engine/workspaceMaintenanceLock";
import { getCachedSessionAccountId } from "../../../../api/transport/transport";
import { parseProgressPractice } from "../../../../apiContracts/progress";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  type IndexedDbOpenRecoveryState,
  type useAppErrorDialog,
} from "../../../../appError/AppErrorContext";
import {
  hasPendingProgressReviewEvents,
  loadLocalPracticeProgress,
  loadProgressOwner,
  loadLocalProgressActiveDates,
  loadLocalProgressSummary,
} from "../../../../localDb/progress/progress";
import type {
  ProgressSeries,
  ProgressPracticePayload,
  ProgressPracticeHistoryWatermark,
  ProgressScopeKey,
  ProgressSourceState,
  ProgressSummaryInput,
  ProgressSummaryPayload,
  ProgressSummarySnapshot,
  ProgressStreakLeaderboardSnapshot,
  ReviewRating,
} from "../../../../types";
import type { AppDataContextValue } from "../../../context/types";
import { buildProgressDateContext, buildProgressSeriesInputForDateContext, formatDateAsLocalDate, shiftLocalDate } from "../../../../progress/progressDates";
import { studyStackLimit } from "../../../../types/studyActions";
import { prepareStreakBadge, projectReportedStreak, reportedYesterdayFrozen } from "../../../../progress/streakFreeze";
import { useProgressTimeContext } from "../../time/progressTimeContext";
import {
  buildProgressScopeKey,
  buildProgressSummaryScopeKey,
  canLoadProgressServerBase,
  collectAccessibleWorkspaceIds,
} from "../../state/progressScope";
import { scheduleDeferredProgressRefresh, subscribeToVisibleProgressRatings } from "../../invalidation/deferredProgressRefresh";
import {
  addLocalReviewTodayToSummarySnapshot,
  buildLocalFallbackSeries,
  createNextSeriesState,
  createNextStreakLeaderboardState,
  createNextSummaryState,
  createProgressRenderedSeriesSummaryContext,
  createProgressSeriesSnapshot,
  createProgressSummarySnapshot,
} from "../../snapshots/progressSnapshots";
import {
  cancellationCoverage, canReuseReportedDay, changesAfter, missingChanges, progressHistorySource, ratingKeys,
  reportCanInclude, reportedPractice, schedulePredatesReviewUndo, survivingReviewDays,
} from "../../snapshots/progressCancellations";
import { areProgressReviewHistoryWatermarksEqual } from "../../snapshots/progressSnapshotEquality";
import { mergePracticeProgress, personalReviewDays } from "../../snapshots/progressSeriesSnapshots";
import { buildRenderedSummary, summaryLowerBoundFromActiveDates } from "../../snapshots/progressSummarySnapshots";
import {
  loadPersistedProgressSeries,
  loadPersistedProgressSummary,
  storePersistedProgressSummary,
} from "../../storage/progressStorage";
import { isRecord, isValidLocalDateValue, parseJsonRecord, readLocalStorageValue } from "../../storage/progressStorageRuntime";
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

type PracticeRead = Readonly<{
  key: string;
  value: Awaited<ReturnType<typeof loadLocalPracticeProgress>> | null;
  error?: Pick<ProgressSourceState["summary"], "errorMessage" | "technicalError">;
}>;

export type ProgressReportOwner = Readonly<{
  key: string;
  userId: string;
  installationId: string;
  canonicalAccountId: string;
  signal: AbortSignal;
  requireCurrent: () => Promise<void>;
  handleOwnerChange: (error: unknown) => boolean;
}>;

export type PersonalProgressInput = Readonly<{
  session: AppDataContextValue["session"];
  requireSyncCacheOwnerReload: ReturnType<typeof useAppErrorDialog>["requireSyncCacheOwnerReload"];
}>;

function progressOwnerKey(userId: string, installationId: string, canonicalAccountId: string | undefined): string {
  return JSON.stringify([userId, installationId, canonicalAccountId]);
}

export function useProgressReportOwner(
  data: Pick<AppDataContextValue, "cloudSettings" | "sessionVerificationState" | "activeWorkspace" | "availableWorkspaces">,
  personal: PersonalProgressInput | undefined,
  recovery: IndexedDbOpenRecoveryState,
  scopeKey: ProgressScopeKey | null,
): ProgressReportOwner | null | undefined {
  const { cloudSettings, sessionVerificationState, activeWorkspace } = data;
  const { session, requireSyncCacheOwnerReload } = personal ?? {};
  const [accepted, setAccepted] = useState<(ProgressReportOwner & { bindingKey: string }) | null>(null);
  const userId = cloudSettings?.linkedUserId;
  const installationId = cloudSettings?.installationId;
  const verified = sessionVerificationState === "verified";
  const canonicalAccountId = verified ? session?.canonicalAccountId ?? session?.userId : undefined;
  const workspaceId = activeWorkspace?.workspaceId ?? null;
  const hasInactiveWorkspace = data.availableWorkspaces.some((workspace) => workspace.workspaceId !== workspaceId);
  const key = userId && installationId && session?.userId === userId
    ? progressOwnerKey(userId, installationId, canonicalAccountId) : null;
  const bindingKey = JSON.stringify([
    key, scopeKey, workspaceId, session?.userId, verified,
    session?.browserGuestCapabilities?.isGuest === true, [...(session?.linkedAccountIds ?? [])].sort(),
  ]);
  const current = accepted?.bindingKey === bindingKey ? accepted : null;
  const activeBinding = useRef<string | null>(null);

  useEffect(() => {
    if (!userId || !installationId || !session || !requireSyncCacheOwnerReload
      || scopeKey === null || recovery.hasFailed()) return;
    let active = true;
    activeBinding.current = bindingKey;
    const owner = { userId, installationId };
    const requireCurrentAccount = (): void => {
      recovery.throwIfFailed();
      if (verified && getCachedSessionAccountId() !== canonicalAccountId) {
        throw new SyncCacheOwnerChangedError("The progress account changed. Reload the page.");
      }
    };
    const requireCurrent = async (): Promise<void> => {
      recovery.throwIfFailed();
      await loadCloudSettings({ ...owner, syncAccount: verified ? verifiedSyncAccount(session) : undefined });
      requireCurrentAccount();
    };
    const handleOwnerChange = (error: unknown): boolean => {
      const changed = (error instanceof ApiError && error.code === "SESSION_ACCOUNT_CHANGED")
        || (verified && getCachedSessionAccountId() !== canonicalAccountId);
      const failure = changed
        ? new SyncCacheOwnerChangedError("The progress account changed. Reload the page.", { cause: error }) : error;
      if (!(failure instanceof SyncCacheOwnerChangedError)) return false;
      if (activeBinding.current === bindingKey && !recovery.hasFailed()) {
        setAccepted(null);
        requireSyncCacheOwnerReload(failure, () => captureProgressLocalLoadError(failure, {
          operation: "progress_summary_local_load", workspaceId, installationId: owner.installationId,
        }));
      }
      return true;
    };
    if (key === null) {
      if (verified) handleOwnerChange(new SyncCacheOwnerChangedError("The signed-in account does not own this local progress. Reload the page."));
      return;
    }
    const verifyOwner = async (): Promise<string> => {
      // Foreground verification can publish an account union before the active sync binds it.
      if (verified && hasInactiveWorkspace && workspaceId !== null && canonicalAccountId !== userId) {
        const scope = { ...owner, workspaceId };
        await runWithWorkspaceSyncLock(scope, () => bindReviewModeSyncAccount(scope, verifiedSyncAccount(session), () => {
          if (!active) throw new DOMException("Progress owner verification stopped.", "AbortError");
          requireCurrentAccount();
        }));
      }
      await requireCurrent();
      return canonicalAccountId ?? (await loadProgressOwner(owner)).canonicalAccountId;
    };
    void verifyOwner().then((accountId) => {
      if (!active) return;
      setAccepted((previous) => {
        if (previous?.bindingKey === bindingKey && previous.signal === recovery.signal) return previous;
        return {
          ...owner, key, bindingKey, canonicalAccountId: accountId,
          signal: recovery.signal, requireCurrent, handleOwnerChange,
        };
      });
    }).catch((error: unknown) => {
      if (!active || markIndexedDbOpenRecoveryFailureAndCheckActive(recovery, error) || handleOwnerChange(error)) return;
      handleOwnerChange(new SyncCacheOwnerChangedError("Cannot verify local progress ownership. Reload the page.", { cause: error }));
    });
    return () => {
      active = false;
      activeBinding.current = null;
    };
  }, [bindingKey, canonicalAccountId, hasInactiveWorkspace, installationId, key, recovery, requireSyncCacheOwnerReload,
    scopeKey, session, userId, verified, workspaceId]);

  return personal === undefined ? undefined : current;
}

function ownedReportKey(key: ProgressScopeKey, ownerKey: string): ProgressScopeKey {
  return `${key}::${ownerKey}`;
}

export function privateProgressKey(
  key: ProgressScopeKey | null,
  owner: ProgressReportOwner | null | undefined,
): ProgressScopeKey | null {
  return key === null || owner === null ? null : owner === undefined ? key : ownedReportKey(key, owner.key);
}

const privateSummaryRequests = new Map<ProgressScopeKey, Readonly<{
  signal: AbortSignal;
  request: Promise<ProgressSummaryPayload>;
}>>();

function requestPrivateSummary(
  scopeKey: ProgressScopeKey,
  input: ProgressSummaryInput,
  owner: ProgressReportOwner,
): Promise<ProgressSummaryPayload> {
  const pending = privateSummaryRequests.get(scopeKey);
  if (pending && !pending.signal.aborted) return pending.request;
  const request = loadProgressSummary(input, owner).then(async (report) => {
    owner.signal.throwIfAborted();
    await owner.requireCurrent();
    return report;
  }).finally(() => {
    if (privateSummaryRequests.get(scopeKey)?.request === request) privateSummaryRequests.delete(scopeKey);
  });
  privateSummaryRequests.set(scopeKey, { signal: owner.signal, request });
  return request;
}

const privateSummaryConsumers = new Set<Readonly<{
  scopeKey: ProgressScopeKey;
  canLoadServerBaseRef: ProgressCanLoadServerBaseRef;
  dispatch: ProgressSourceDispatch;
}>>();

export type ProgressHistoryMark = ProgressPracticeHistoryWatermark & Readonly<{ cancellationSequenceId: number }>;

function historyMarks(report: ProgressSummaryPayload | ProgressSeries): ReadonlyArray<ProgressHistoryMark> | undefined {
  return report.practiceHistoryWatermarks?.map((mark) => ({
    ...mark,
    cancellationSequenceId: report.reviewHistoryWatermarks.find((row) => row.workspaceId === mark.workspaceId)?.cancellationSequenceId ?? 0,
  }));
}

export async function discoverPracticeHistory(
  workspaceIds: ReadonlyArray<string>,
  owner: ProgressReportOwner,
): Promise<ReadonlyArray<ProgressHistoryMark> | undefined> {
  const input = buildProgressDateContext(new Date());
  const scopeKey = ownedReportKey(buildProgressSummaryScopeKey(workspaceIds, input), owner.key);
  const report = await requestPrivateSummary(scopeKey, input, owner);
  if (owner.signal.aborted) return;
  storePersistedProgressSummary(scopeKey, report);
  publishLeaderboardCoverage(scopeKey, report);
  for (const consumer of privateSummaryConsumers) {
    if (consumer.scopeKey !== scopeKey || !consumer.canLoadServerBaseRef.current) continue;
    consumer.dispatch({
      type: "summary_server_load_succeeded",
      scopeKey,
      serverBase: createProgressSummarySnapshot({ ...report, serverOwner: owner.key }, "server", false),
      canRenderServerBase: true,
    });
  }
  return historyMarks(report);
}

type PracticeReportListener = (
  ownerKey: string,
  marks: ReadonlyArray<ProgressHistoryMark>,
  verifiedSummaryScope: ProgressScopeKey,
) => void;
const practiceReportListeners = new Set<PracticeReportListener>();

export function subscribeToPracticeReports(listener: PracticeReportListener): () => void {
  practiceReportListeners.add(listener);
  return () => { practiceReportListeners.delete(listener); };
}

type CoverageListener = (scope: ProgressScopeKey, marks: ProgressSummaryPayload["reviewHistoryWatermarks"]) => void;
const coverageListeners = new Set<CoverageListener>();

export function subscribeToLeaderboardCoverage(listener: CoverageListener): () => void {
  coverageListeners.add(listener);
  return () => { coverageListeners.delete(listener); };
}

function publishLeaderboardCoverage(scope: ProgressScopeKey, report: ProgressSummaryPayload | ProgressSeries): void {
  for (const listener of coverageListeners) listener(scope, report.reviewHistoryWatermarks);
}

export function publishProgressHistory(
  ownerKey: string,
  summaryScope: ProgressScopeKey,
  report: ProgressSummaryPayload | ProgressSeries,
): void {
  publishLeaderboardCoverage(summaryScope, report);
  const marks = historyMarks(report);
  if (!marks) return;
  for (const listener of practiceReportListeners) listener(ownerKey, marks, summaryScope);
}

export function loadReportedProgress(
  workspaceIds: ReadonlyArray<string>,
  ownerKey: string | null,
  input: ProgressSummaryInput,
  summaryBase: ProgressSummaryPayload | null,
  seriesBase: ProgressSeries | null,
) {
  const summaries: Array<ProgressSummaryPayload> = summaryBase ? [summaryBase] : [];
  let series = seriesBase;
  let lifetime = summaryBase;
  const { timeZone } = input;
  const oldest = buildProgressSeriesInputForDateContext(input).from;
  for (let today = input.today; ownerKey && today >= oldest; today = shiftLocalDate(today, -1)) {
    if (series && lifetime?.practice) break;
    const summaryKey = ownedReportKey(buildProgressSummaryScopeKey(workspaceIds, { timeZone, today }), ownerKey);
    const summary = loadPersistedProgressSummary(summaryKey);
    if (summary?.timeZone === timeZone) {
      const saved = { ...summary, ...readCachedPractice("summary", summaryKey, summary.generatedAt) };
      summaries.push(saved);
      if (!lifetime || (!lifetime.practice && saved.practice)) lifetime = saved;
    }
    if (series) continue;
    const period = buildProgressSeriesInputForDateContext({ timeZone, today });
    const key = ownedReportKey(buildProgressScopeKey(workspaceIds, period), ownerKey);
    const saved = loadPersistedProgressSeries(key);
    if (saved?.timeZone === timeZone && saved.from === period.from && saved.to === today) {
      series = { ...saved, ...readCachedPractice("series", key, saved.generatedAt) };
    }
  }
  const reports = series ? [...summaries, series] : summaries;
  // A legacy grade can move up to two calendar dates when its time zone becomes known.
  const reviewPeriod = { timeZone, from: shiftLocalDate(series?.from ?? oldest, -2), to: shiftLocalDate(input.today, 2) };
  const last = lifetime?.summary.lastReviewedOn;
  const summaryWindow = last && isValidLocalDateValue(last)
    ? { from: lifetime?.summary.activeReviewDays === 1 ? last : undefined, to: last } : null;
  const singleDay = summaryWindow?.from ?? null;
  const summaryInPeriod = singleDay !== null && singleDay >= oldest && singleDay <= input.today;
  return {
    summaries, series, lifetime: lifetime && { ...lifetime, ...summaryWindow }, summaryWindow,
    singleDay, summaryInPeriod, oldest, reports, reviewPeriod, coverage: cancellationCoverage(workspaceIds, reports),
  };
}

function selectReportedProgress(
  cached: ReturnType<typeof loadReportedProgress>,
  local: NonNullable<PracticeRead["value"]>,
  today: string,
  ranking: ProgressStreakLeaderboardSnapshot | null,
) {
  const histories = local.lifetime.workspaces;
  const { series, reports } = cached;
  const dates = new Set<string>();
  let reviewSummary: ProgressSummaryPayload | undefined;
  const rankingDates = new Set<string>();
  const cutoff = ranking?.status === "ready" ? Date.parse(ranking.snapshotGeneratedAt ?? "") : -Infinity;
  function addDate(date: string, generatedAt: string | null): void {
    dates.add(date);
    if (Date.parse(generatedAt ?? "") >= cutoff) rankingDates.add(date);
  }
  for (const summary of cached.summaries) {
    const { generatedAt } = summary;
    let reviewedToday: string | null = null;
    if (summary.summary.hasReviewedToday && generatedAt !== null
      && isValidLocalDateValue(generatedAt.slice(0, 10)) && /T.*(?:Z|[+-]\d{2}:\d{2})$/u.test(generatedAt)) {
      const instant = new Date(generatedAt);
      if (Number.isFinite(instant.getTime())) {
        reviewedToday = formatDateAsLocalDate(instant, summary.timeZone);
        if (canReuseReportedDay(histories, summary, reports, reviewedToday)) addDate(reviewedToday, generatedAt);
      }
    }
    const last = summary.summary.lastReviewedOn;
    if (last !== null && isValidLocalDateValue(last)) {
      if (canReuseReportedDay(histories, summary, reports, last)) addDate(last, generatedAt);
      const best = summary.insights?.bestDayBeforeToday;
      const allReviewsOnLastDay = (best?.date === last && best.reviewCount === summary.insights?.totalReviews)
        || (best === null && reviewedToday === last);
      if (summary.insights?.totalReviews
        && (allReviewsOnLastDay || (summary.summary.activeReviewDays === 1 && summary.practice?.answerCount === 0))
        && !histories.some((workspace) => missingChanges(workspace, summary, reports, "review"))) {
        const cancelled = histories.flatMap((workspace) => changesAfter(workspace, summary))
          .filter((change) => change.mode === "review" && (change.date === null || change.date === last));
        const totalReviews = summary.insights.totalReviews - cancelled.length;
        if (totalReviews > 0) {
          addDate(last, generatedAt);
          reviewSummary ??= { ...summary, insights: { ...summary.insights, totalReviews } };
        }
      }
    }
  }
  const lifetime = reportedPractice(local.lifetime, cached.lifetime, reports);
  const seriesPractice = reportedPractice(local.period ?? local.lifetime, series, reports);
  let period = seriesPractice;
  if (cached.singleDay && lifetime.practice?.answerCount) addDate(cached.singleDay, cached.lifetime?.generatedAt ?? null);
  const reviews = series ? survivingReviewDays(histories, series, reports) : null;
  if (series) {
    for (const day of reviews ?? []) addDate(day.date, series.generatedAt);
    const active = series.streakDays.filter((day) => day.state === "reviewed");
    const surviving = active.filter((day) => (active.length === 1 && seriesPractice.practice?.answerCount)
      || canReuseReportedDay(histories, series, reports, day.date));
    for (const day of surviving) addDate(day.date, series.generatedAt);
    // Streak credit includes former workspaces, so it cannot locate scoped Practice after rollover.
    if (series.to < today && (active.length === 0 || active.some((day) => day.date < cached.oldest))) period = {};
  }
  const lifetimeMinimum = seriesPractice.practice && local.period
    ? mergePracticeProgress(seriesPractice, {
      ...local.lifetime,
      workspaces: local.lifetime.workspaces.map((workspace) => ({ ...workspace, additions: workspace.seriesAdditions ?? null })),
    }).practice : undefined;
  const periodMinimum = cached.summaryInPeriod && local.period
    ? mergePracticeProgress(lifetime, {
      ...local.period,
      workspaces: local.period.workspaces.map((workspace) => ({ ...workspace, additions: workspace.summaryAdditions ?? null })),
    }).practice : undefined;
  return {
    dates: [...dates], rankingDates,
    reviews: personalReviewDays(reviews ?? [], reviews === null ? null : series, local.reviews, reviewSummary),
    lifetime, period, lifetimeMinimum, periodMinimum,
  };
}

export function readCachedPractice(
  section: "summary" | "series",
  key: ProgressScopeKey,
  generatedAt: string | null,
): Partial<ProgressPracticePayload> {
  const raw = readLocalStorageValue(`flashcards-progress-server-${section}:${key}`);
  if (raw === null) return {};
  const saved = parseJsonRecord(raw);
  if (saved.status !== "hit" || saved.value.scopeKey !== key || !isRecord(saved.value.serverBase)
    || saved.value.serverBase.generatedAt !== generatedAt) return {};
  try {
    return parseProgressPractice(saved.value.serverBase, "persisted progress");
  } catch {
    return {};
  }
}

function streakRankingSummary(
  rendered: ProgressSummarySnapshot | null,
  base: ProgressSummarySnapshot | null,
  ranking: ProgressStreakLeaderboardSnapshot | null,
  local: NonNullable<PracticeRead["value"]>,
  cached: Pick<ReturnType<typeof selectReportedProgress>, "dates" | "rankingDates">,
  today: string,
): ProgressSummarySnapshot | null {
  if (!rendered) return null;
  const reported = new Set([...cached.dates, ...local.reportedDates]);
  const active = new Set(local.reviews.filter((review) => !review.unresolvedTimeZone).map((review) => review.date));
  // A pending Practice answer has no dispatch marker. It may already have been undone remotely.
  for (const day of local.practiceDays) if (!day.behind) active.add(day.date);

  // A partial history proves consecutive personal dates, but cannot prove a freeze balance.
  const known = new Set([...active, ...cached.rankingDates]);
  let localStreakDays = 0;
  let date = known.has(today) ? today : shiftLocalDate(today, -1);
  while (known.has(date)) {
    localStreakDays++;
    date = shiftLocalDate(date, -1);
  }
  let verified = rendered;
  if (local.practiceDays.some((day) => day.behind && !active.has(day.date) && !reported.has(day.date))) {
    const dates = [...new Set([...reported, ...active])];
    const fallback = {
      ...rendered, reportedActiveDates: [...reported], summary: summaryLowerBoundFromActiveDates(dates, today),
    };
    verified = buildRenderedSummary(base, fallback, dates, true, null, today, true) ?? fallback;
  }
  if (!base || ranking?.status !== "ready") return { ...verified, localStreakDays };

  const cutoff = Date.parse(ranking.snapshotGeneratedAt ?? "");
  const additions = new Set([...active].filter((day) => day <= today && !reported.has(day)
    && (day !== today || !base.summary.hasReviewedToday)));
  for (const review of local.reviews) {
    if (review.occurredAt <= cutoff) additions.delete(review.date);
  }
  for (const day of local.practiceDays) {
    if (!day.behind && day.occurredAt <= cutoff) additions.delete(day.date);
  }
  return {
    ...verified, localStreakDays,
    localStreakIncrease: Math.min(additions.size, Math.max(0, verified.summary.currentStreakDays - base.summary.currentStreakDays)),
  };
}

function reportedBadgeDay(
  report: ProgressSummaryPayload,
  series: ProgressSeries | null,
  date: string,
  today: string,
) {
  const { summary, insights } = report;
  const best = insights?.bestDayBeforeToday;
  // A streak starts on an answered day. Its interior can contain freezes.
  const start = shiftLocalDate(today, Number(summary.hasReviewedToday) - summary.currentStreakDays);
  const chartDay = series?.dailyReviews.find((day) => day.date === date);
  const chartCredit = chartDay?.reviewCount || (series?.streakDays.some((day) => day.date === date && day.state === "reviewed")
    && JSON.stringify(report.practiceHistoryWatermarks) === JSON.stringify(series.practiceHistoryWatermarks));
  const reviewedToday = date === today && summary.hasReviewedToday;
  if (!reviewedToday && date !== summary.lastReviewedOn && date !== start && date !== best?.date && !chartCredit) return null;

  const onlyDay = summary.activeReviewDays === 1 && summary.lastReviewedOn === date;
  let review = chartDay?.reviewCount;
  if (review === undefined && insights) {
    if (best?.date === date) review = best.reviewCount;
    else if (onlyDay) review = insights.totalReviews;
    else if (reviewedToday && summary.lastReviewedOn === today) {
      if (best === null) review = insights.totalReviews;
      else if (best) {
        // Each earlier active day accounts for at most the best day's count.
        const minimumToday = insights.totalReviews - (summary.activeReviewDays - 1) * best.reviewCount;
        if (minimumToday > 0) review = minimumToday;
      }
    } else if (best === null && date < today) review = 0;
    if (review === undefined && (best?.reviewCount === insights.totalReviews || insights.totalReviews === 0)) review = 0;
  }
  const practice = onlyDay ? report.practice?.answerCount : undefined;
  return { review, practice, chartDay, cancelled: false };
}

type ReportedBadgeDay = NonNullable<ReturnType<typeof reportedBadgeDay>>;

function canCountBadgeRating(day: ReportedBadgeDay, mode: "review" | "practice", rating: ReviewRating | null): boolean {
  return day[mode] !== 0 && (mode !== "review" || rating === null || day.chartDay?.[ratingKeys[rating]] !== 0);
}

function deductBadgeRating(day: ReportedBadgeDay, mode: "review" | "practice"): ReportedBadgeDay {
  const count = day[mode];
  return { ...day, [mode]: count === undefined ? undefined : Math.max(0, count - 1), cancelled: true };
}

function prepareBadgeUndo(
  reports: ReturnType<typeof loadReportedProgress>,
  local: NonNullable<PracticeRead["value"]>,
  cached: Pick<ReturnType<typeof selectReportedProgress>, "dates" | "reviews">,
  fallback: ProgressSummarySnapshot | null,
  workspaceId: string,
  today: string,
) {
  const yesterday = shiftLocalDate(today, -1);
  const histories = local.lifetime.workspaces;
  const report = reports.summaries[0];
  const current = report?.generatedAt && Number.isFinite(Date.parse(report.generatedAt))
    && formatDateAsLocalDate(new Date(report.generatedAt), report.timeZone) === today
    && !histories.some((workspace) => missingChanges(workspace, report, reports.reports, "review")
      || missingChanges(workspace, report, reports.reports, "practice"));
  const cancellations = current ? histories.flatMap((workspace) => changesAfter(workspace, report)) : [];
  const recent = current && report.summary.currentStreakDays > 0
    && cancellations.every(({ date }) => date === yesterday || date === today);
  const ratings = new Map<string, { date: string; mode: "review" | "practice"; requiresReport: boolean }>();
  const reportDays = new Map<string, ReportedBadgeDay>();
  const series = reports.series;
  // Only combine counts from the same history prefixes. Older charts still contribute via retained dates.
  const matchingSeries = recent && series
    && areProgressReviewHistoryWatermarksEqual(report.reviewHistoryWatermarks, series.reviewHistoryWatermarks) ? series : null;
  // An undone target leaves the stack before its cancellation reaches the report.
  if (recent) {
    for (const { date, mode, rating } of cancellations) {
      if (date === null) continue;
      const day = reportDays.get(date) ?? reportedBadgeDay(report, matchingSeries, date, today);
      if (!day) continue;
      reportDays.set(date, canCountBadgeRating(day, mode, rating) ? deductBadgeRating(day, mode) : day);
    }
  }
  const unsent = new Set(local.reviews.filter((row) => row.workspaceId === workspaceId && row.unsubmitted).map((row) => row.actionId));
  let first = today;
  for (const { actionId, date, mode, rating, minimumAnswerSequenceId, requiresReport } of local.badgeRatings) {
    if (date === null || date > today) continue;
    const covered = recent && !unsent.has(actionId) && reportCanInclude(report, workspaceId, mode, minimumAnswerSequenceId)
      && (mode === "review" ? report.reviewHistoryWatermarks.some((mark) => mark.workspaceId === workspaceId)
        : report.practice && report.practiceHistoryWatermarks?.some((mark) => mark.workspaceId === workspaceId));
    const day = covered ? reportDays.get(date) ?? reportedBadgeDay(report, matchingSeries, date, today) : null;
    if (day && canCountBadgeRating(day, mode, rating)) {
      // A locally proven grade contributes its own date. Reserve its possible share of the report once.
      reportDays.set(date, requiresReport ? day : deductBadgeRating(day, mode));
    } else if (requiresReport) continue;
    ratings.set(actionId, { date, mode, requiresReport });
    if (date < first) first = date;
  }
  if (!ratings.size && !recent) return null;

  // Separate days that survive the entire stack from those supported by individual actions.
  const changes = local.badgeRatings.filter((row) => ratings.has(row.actionId) && !unsent.has(row.actionId));
  const workspaces = local.lifetime.workspaces.map((workspace) => workspace.workspaceId !== workspaceId ? workspace : {
    ...workspace, changes: [...workspace.changes, ...changes],
  });
  const retained = !ratings.size ? cached : selectReportedProgress(reports, {
    ...local,
    lifetime: { ...local.lifetime, workspaces },
    reviews: local.reviews.filter((row) => row.workspaceId !== workspaceId || !ratings.has(row.actionId)),
  }, today, null);
  const practiceDates = ratings.size ? local.otherPracticeDates : local.lifetime.activeDates;
  const dates = new Set([...practiceDates, ...retained.dates, ...retained.reviews.map((row) => row.date)]);
  const evaluate = !ratings.size && !cancellations.length && fallback ? () => fallback.summary
    : prepareStreakBadge([...dates].sort(), recent && yesterday < first ? yesterday : first, today);
  if (recent) {
    const cancelled = new Set(cancellations.flatMap(({ date }) => date ? [date] : []));
    const reported = report.summary;
    // Compare the report before Undo, excluding grades outside its watermarks and unsent Reviews.
    const affected = new Set(workspaces.flatMap((workspace) => changesAfter(workspace, report))
      .flatMap(({ date }) => date && reported.lastReviewedOn && date <= reported.lastReviewedOn ? [date] : []));
    const before = evaluate([...affected]);
    const days = before.currentStreakDays - Number(dates.has(today) || affected.has(today));
    const reportedDays = reported.currentStreakDays - Number(reported.hasReviewedToday);
    const reportedCount = reported.activeReviewDays - Number(reported.hasReviewedToday);
    const completed = new Set([...dates, ...affected].filter((date) => date < today));
    // Missing earlier spending can let a partial replay bridge a real break with fresh credits.
    const extendsReport = completed.size > reportedCount && days > reportedDays;
    // A fully evidenced run proves the balance before capped earnings even without older history.
    const start = shiftLocalDate(today, -reportedDays);
    const fullRun = [...completed].filter((date) => date >= start).length === reportedDays;
    const matchesReport = days === reportedDays && before.streakFreeze.balanceUnits === reported.streakFreeze.balanceUnits
      && (completed.size === reportedCount || fullRun);
    if (!extendsReport && !matchesReport) {
      return { ratings, reportDays, dates, evaluate, cancelled, reported, affected };
    }
  }
  return { ratings, reportDays, dates, evaluate, cancelled: undefined, reported: null };
}

type BadgeHistory = Readonly<{
  snapshot: ProgressSummarySnapshot;
  undo: ReturnType<typeof prepareBadgeUndo>;
}>;

type LiveBadge = Readonly<{
  scope: string;
  history: BadgeHistory | null;
  added: ReadonlySet<string>;
  removed: ReadonlySet<string>;
}>;

function applyBadgeRating(
  prior: LiveBadge | null,
  scope: string,
  history: BadgeHistory | null,
  rating: Readonly<{ actionId: string; undone: boolean }>,
): LiveBadge {
  const previous = prior?.scope === scope ? prior : null;
  const added = new Set(previous?.added);
  const removed = new Set(previous?.removed);
  const basis = previous?.history ?? history;
  if (rating.undone) {
    const wasAdded = added.delete(rating.actionId);
    // An outstanding read may have captured the grade between its commit and Undo.
    if ((!wasAdded || !basis || basis.undo?.ratings.has(rating.actionId)) && removed.size < studyStackLimit) {
      removed.add(rating.actionId);
    }
  } else if (added.size <= studyStackLimit) {
    // One more grade than can be undone guarantees a surviving day.
    added.add(rating.actionId);
  }
  return { scope, added, removed, history: basis };
}

function liveBadgeSnapshot(
  live: LiveBadge | null,
  history: BadgeHistory | null,
  today: string,
): ProgressSummarySnapshot | null {
  const basis = live?.history ?? history;
  if (!basis) return null;
  const { snapshot, undo } = basis;
  const unchanged = live?.added.size ? addLocalReviewTodayToSummarySnapshot(snapshot, today) : snapshot;
  if (!undo) return unchanged;
  const active = new Set<string>();
  if (live?.added.size) active.add(today);
  const removed = new Set(undo.cancelled);
  const remaining = new Map(undo.reportDays);
  for (const [id, { date, mode, requiresReport }] of undo.ratings) {
    if (live?.removed.has(id)) {
      removed.add(date);
      const day = remaining.get(date);
      if (requiresReport && day) remaining.set(date, deductBadgeRating(day, mode));
    } else if (!requiresReport) active.add(date);
  }
  // An undated total cannot prove another answer survived on this day.
  for (const [date, day] of remaining) {
    if (!day.cancelled || (day.review ?? 0) > 0 || (day.practice ?? 0) > 0) active.add(date);
  }
  const lost = [...removed].filter((date) => !active.has(date) && !undo.dates.has(date));
  if (!lost.length && !undo.reported && !undo.reportDays.size) return unchanged;
  const hasReviewedToday = active.has(today) || undo.dates.has(today);
  const yesterday = shiftLocalDate(today, -1);
  const frozen = undo.reported && reportedYesterdayFrozen(undo.reported, yesterday);
  const replacedFreeze = frozen && (active.has(yesterday) || undo.dates.has(yesterday));
  const lostYesterday = !frozen && undo.affected?.has(yesterday) && lost.includes(yesterday);
  const yesterdayChange = replacedFreeze ? "reviewed" : lostYesterday ? "removed" : null;
  const streak = undo.reported && lost.every((date) => date >= yesterday)
    ? projectReportedStreak(undo.reported, yesterdayChange, hasReviewedToday)
    : undo.evaluate([...active]);
  return { ...snapshot, isApproximate: true, summary: { ...snapshot.summary, ...streak, hasReviewedToday } };
}

// Keep the private revision separate: another answer on the same day changes neither the review chart nor the streak.
export function usePracticeProgress(
  state: ProgressSourceState,
  data: Pick<AppDataContextValue, "activeWorkspace" | "availableWorkspaces" | "session" | "cloudSettings" | "sessionVerificationState">,
  reportOwner: ProgressReportOwner | null | undefined,
  progressLocalVersion: number,
  manualRefreshVersion: number,
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState,
  includePeriod: boolean,
): ProgressSourceState {
  const { activeWorkspace, availableWorkspaces, session, cloudSettings, sessionVerificationState } = data;
  const userId = reportOwner?.userId;
  const installationId = reportOwner?.installationId;
  const canonicalAccountId = reportOwner?.canonicalAccountId;
  const activeWorkspaceId = activeWorkspace?.workspaceId ?? null;
  const workspaceIds = useMemo(() => collectAccessibleWorkspaceIds(activeWorkspaceId, availableWorkspaces),
    [activeWorkspaceId, availableWorkspaces]);
  const time = useProgressTimeContext();
  const period = useMemo(() => includePeriod ? buildProgressSeriesInputForDateContext(time) : null, [includePeriod, time]);
  const ownerKey = userId && userId === session?.userId && installationId && workspaceIds.length > 0
    ? progressOwnerKey(userId, installationId, canonicalAccountId) : null;
  const summaryBase = state.summary.serverBase;
  const seriesBase = state.series.serverBase;
  const reports = useMemo(() => loadReportedProgress(workspaceIds, ownerKey, time, summaryBase, seriesBase),
    [ownerKey, progressLocalVersion, seriesBase, summaryBase, time, workspaceIds]);
  const key = ownerKey && JSON.stringify([
    ownerKey, workspaceIds, activeWorkspaceId, time, includePeriod, reports.coverage, reports.summaryWindow, reports.series?.generatedAt,
    reports.series?.from, reports.series?.to, reports.series?.reviewHistoryWatermarks,
    reports.lifetime?.practiceHistoryWatermarks, reports.series?.practiceHistoryWatermarks,
  ]);
  const [liveRating, setLiveRating] = useState<LiveBadge | null>(null);
  const pendingRead = useRef<{ ratings: LiveBadge | null } | null>(null);
  const scope = state.summary.scopeKey && JSON.stringify([state.summary.scopeKey, activeWorkspaceId]);
  const [read, setRead] = useState<PracticeRead | null>(null);
  const current = read?.key === key ? read : null;
  const local = current?.value;
  const histories = local?.lifetime.workspaces;
  const ranking = state.streakLeaderboard.serverBase;
  const cached = useMemo(() => local ? selectReportedProgress(reports, local, time.today, ranking)
    : { dates: [], rankingDates: new Set<string>(), reviews: [], lifetime: {}, period: {}, lifetimeMinimum: undefined, periodMinimum: undefined },
    [local, ranking, reports, time.today]);
  const canRender = canLoadProgressServerBase(sessionVerificationState, cloudSettings);

  useEffect(() => {
    if (!reportOwner) return;
    // The sync engine already subscribes to the active workspace.
    const subscriptions = availableWorkspaces.filter((workspace) => workspace.workspaceId !== activeWorkspaceId).map((workspace) =>
      subscribeToWorkspaceLocalDataChangesFromOtherTabs(reportOwner.userId, workspace.workspaceId, (change) => {
        if (change.didChangeLocalProgress || change.didChangeServerProgress) {
          scheduleDeferredProgressRefresh({ ...change, didChangeReviewSchedule: false });
        }
      }));
    return () => subscriptions.forEach((unsubscribe) => unsubscribe());
  }, [activeWorkspaceId, availableWorkspaces, reportOwner]);

  useEffect(() => {
    if (key === null || !userId || !installationId || indexedDbOpenRecoveryState.hasFailed()) return;
    let active = true;
    pendingRead.current = { ratings: null };
    setRead((previous) => previous?.error ? null : previous);
    void runRecoveryGuardedProgressLocalRead(
      () => loadLocalPracticeProgress(workspaceIds, { userId, installationId, canonicalAccountId }, period, {
        badge: !includePeriod && activeWorkspaceId ? { workspaceId: activeWorkspaceId, today: time.today } : undefined,
        lifetime: reports.lifetime?.practiceHistoryWatermarks,
        summaryWindow: reports.summaryWindow,
        period: reports.series?.practiceHistoryWatermarks,
        series: reports.series ?? undefined,
        coverage: reports.coverage,
        reviewPeriod: reports.reviewPeriod,
      }),
      indexedDbOpenRecoveryState,
    ).then(async (value) => {
      await reportOwner?.requireCurrent();
      if (!active) return;
      // Rebase only concurrent taps. The transaction already includes earlier writes and any rejections.
      setLiveRating(pendingRead.current?.ratings ?? null);
      pendingRead.current = null;
      setRead((previous) => previous?.key === key && previous.value?.lifetime.revision === value.lifetime.revision
        && previous.value.period?.revision === value.period?.revision ? previous : { key, value });
    }).catch((error: unknown) => {
      if (!active || reportOwner?.handleOwnerChange(error)
        || markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) return;
      const failure = normalizeProgressSourceError(error);
      const captured = includePeriod && captureProgressLocalLoadError(failure, {
        operation: "progress_summary_local_load", workspaceId: activeWorkspaceId, installationId,
      });
      setRead({ key, value: null, error: { errorMessage: getErrorMessage(failure), technicalError: captured ? failure : null } });
    });
    return () => {
      active = false;
      pendingRead.current = null;
    };
  }, [activeWorkspaceId, canonicalAccountId, includePeriod, indexedDbOpenRecoveryState, installationId, key, period,
    manualRefreshVersion, progressLocalVersion, reportOwner, reports, time.today, userId, workspaceIds]);

  const summarySource = useMemo(() => progressHistorySource(histories ?? [], summaryBase, reports.reports),
    [histories, reports, summaryBase]);
  const seriesSource = useMemo(() => progressHistorySource(histories ?? [], seriesBase, reports.reports),
    [histories, reports, seriesBase]);
  const ratedToday = includePeriod && liveRating?.scope === scope && liveRating.added.size > 0;
  const dates = useMemo(() => [...new Set([
    ...(ratedToday ? [time.today] : []), ...cached.dates,
    ...(local?.lifetime.activeDates ?? []), ...cached.reviews.map((day) => day.date),
  ])].sort(), [cached, local, ratedToday, time.today]);
  const series = useMemo(() => {
    if (!period || !state.series.scopeKey) return state.series;
    if (!local?.period) return { ...state.series, isLoading: !current?.error && !state.series.renderedSnapshot, ...current?.error };
    return createNextSeriesState(state.series, {
      isLoading: false,
      localFallbackActiveDates: dates,
      pendingLocalOverlay: null,
      localFallback: createProgressSeriesSnapshot({
        ...buildLocalFallbackSeries(period, cached.reviews, dates),
        ...mergePracticeProgress(cached.period, local.period, cached.periodMinimum),
      }, "local_only", true),
    }, canRender && seriesSource === "merge");
  }, [cached, canRender, current, dates, local, period, seriesSource, state.series]);

  const progress = useMemo(() => {
    if (state.summary.referenceLocalDate !== time.today) return { ...state, series };
    if (!local) {
      const snapshot = state.summary.renderedSnapshot;
      const summary = {
        ...state.summary,
        renderedSnapshot: ratedToday && snapshot ? addLocalReviewTodayToSummarySnapshot(snapshot, time.today) : snapshot,
        isLoading: !current?.error && !snapshot,
        ...current?.error,
      };
      return { ...state, series, summary };
    }
    const summary = createNextSummaryState(state.summary, {
      isLoading: false,
      hasPendingLocalReviews: ratedToday || local.reviews.some((review) => review.pending),
      localFallbackActiveDates: dates,
      localFallback: {
        timeZone: time.timeZone, generatedAt: null, reviewHistoryWatermarks: [], insights: null,
        source: "local_only", isApproximate: true,
        ...mergePracticeProgress(cached.lifetime, local.lifetime, cached.lifetimeMinimum, series.renderedSnapshot?.practice),
        reportedActiveDates: [...cached.dates, ...local.reportedDates],
        summary: summaryLowerBoundFromActiveDates(dates, time.today),
      },
      renderedSeriesContext: series.serverBase === null ? null
        : createProgressRenderedSeriesSummaryContext(series.serverBase, series.renderedSnapshot),
    }, canRender && summarySource === "merge");
    const streakLeaderboard = createNextStreakLeaderboardState(state.streakLeaderboard, {
      currentSummary: state.streakLeaderboard.scopeKey === null ? null : streakRankingSummary(
        summary.renderedSnapshot, summarySource === "merge" ? summary.serverBase : null,
        state.streakLeaderboard.serverBase, local, cached, time.today,
      ),
    }, canRender);
    const schedule = state.reviewSchedule;
    const reviewSchedule = schedule.serverBase && schedule.localFallback && schedule.hasCompleteLocalCardState
      && schedulePredatesReviewUndo(local.lifetime.workspaces, schedule.serverBase)
      ? { ...schedule, renderedSnapshot: schedule.localFallback } : schedule;
    return { ...state, series, summary, streakLeaderboard, reviewSchedule };
  }, [cached, canRender, current, dates, local, ratedToday, series, state, summarySource, time]);

  const snapshot = progress.summary.renderedSnapshot;
  const undo = useMemo(() => local && activeWorkspaceId && !includePeriod
    ? prepareBadgeUndo(reports, local, cached, progress.summary.localFallback, activeWorkspaceId, time.today) : null,
    [activeWorkspaceId, cached, includePeriod, local, progress.summary.localFallback, reports, time.today]);
  const history = useMemo(() => snapshot && { snapshot, undo }, [snapshot, undo]);
  useLayoutEffect(() => {
    if (!scope || !reportOwner) return;
    return subscribeToVisibleProgressRatings((rating) => {
      if (!rating || rating.userId !== userId || rating.installationId !== installationId
        || rating.workspaceId !== activeWorkspaceId || rating.localDate > time.today
        || (!rating.undone && rating.localDate !== time.today)) return;
      const read = pendingRead.current;
      if (read) read.ratings = applyBadgeRating(read.ratings, scope, null, rating);
      setLiveRating((prior) => applyBadgeRating(prior, scope, history, rating));
    });
  }, [activeWorkspaceId, history, installationId, reportOwner, scope, time.today, userId]);

  if (includePeriod || (liveRating?.scope !== scope && !undo?.reported && !undo?.reportDays.size)) return progress;
  const renderedSnapshot = liveBadgeSnapshot(liveRating?.scope === scope ? liveRating : null, history, time.today);
  return { ...progress, summary: { ...progress.summary, renderedSnapshot } };
}

export type RefreshProgressSummary = (
  targetScopeKey: ProgressScopeKey,
  input: ProgressSummaryInput,
  nextRefreshKey: string,
) => Promise<void>;

export type ProgressSummarySourcePipeline = Readonly<{
  refreshProgressSummary: RefreshProgressSummary;
}>;

type ProgressSummarySourcePipelineParams = Readonly<{
  accessibleWorkspaceIds: ReadonlyArray<string>;
  activeWorkspaceId: string | null;
  canLoadServerBase: boolean;
  canLoadServerBaseRef: ProgressCanLoadServerBaseRef;
  canExposeTechnicalErrors: boolean;
  currentScopeKeyRef: ProgressScopeKeyRef;
  dispatch: ProgressSourceDispatch;
  input: ProgressSummaryInput;
  installationId: string | null;
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState;
  manualRefreshVersion: number;
  progressLocalVersion: number;
  reportOwner: ProgressReportOwner | null | undefined;
  refreshKey: string | null;
  scopeKey: ProgressScopeKey | null;
}>;

export function useProgressSummarySourcePipeline(
  params: ProgressSummarySourcePipelineParams,
): ProgressSummarySourcePipeline {
  const {
    accessibleWorkspaceIds,
    activeWorkspaceId,
    canLoadServerBase,
    canLoadServerBaseRef,
    canExposeTechnicalErrors,
    currentScopeKeyRef,
    dispatch,
    input,
    installationId,
    indexedDbOpenRecoveryState,
    manualRefreshVersion,
    progressLocalVersion,
    reportOwner,
    refreshKey,
    scopeKey,
  } = params;
  const localLoadSequenceRef = useRef<number>(0);
  const owner = reportOwner?.key;
  const localRatingSequenceRef = useRef<number>(0);
  const serverRefreshPromisesRef = useRef<Map<ProgressScopeKey, Promise<void>>>(new Map());
  const requestedRefreshKeysRef = useRef<Map<ProgressScopeKey, string>>(new Map());

  useEffect(() => {
    currentScopeKeyRef.current = scopeKey;

    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    if (scopeKey === null) {
      dispatch({
        type: "summary_scope_reset",
        canRenderServerBase: canLoadServerBaseRef.current,
      });
      return;
    }

    const persistedSummary = canLoadServerBase
      ? loadPersistedProgressSummary(scopeKey)
      : null;

    dispatch({
      type: "summary_scope_initialized",
      scopeKey,
      referenceLocalDate: input.today,
      serverBase: persistedSummary === null ? null : createProgressSummarySnapshot({
        ...persistedSummary,
        ...(owner === undefined ? {} : readCachedPractice("summary", scopeKey, persistedSummary.generatedAt)),
        serverOwner: owner,
      }, "server", false),
      canRenderServerBase: canLoadServerBaseRef.current,
    });
    const consumer = { scopeKey, canLoadServerBaseRef, dispatch };
    if (owner !== undefined && canLoadServerBase) privateSummaryConsumers.add(consumer);
    return () => {
      privateSummaryConsumers.delete(consumer);
      currentScopeKeyRef.current = null;
    };
  }, [canLoadServerBase, canLoadServerBaseRef, currentScopeKeyRef, dispatch, indexedDbOpenRecoveryState, input.today, owner, scopeKey]);

  useEffect(() => {
    if (reportOwner || scopeKey === null || indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    const currentSequence = localLoadSequenceRef.current + 1;
    localLoadSequenceRef.current = currentSequence;
    const ratingSequenceAtLoadStart = localRatingSequenceRef.current;

    const localRead = Promise.all([
      runRecoveryGuardedProgressLocalRead(
        () => loadLocalProgressSummary(accessibleWorkspaceIds, input), indexedDbOpenRecoveryState,
      ),
      runRecoveryGuardedProgressLocalRead(
        () => loadLocalProgressActiveDates(accessibleWorkspaceIds, input.timeZone), indexedDbOpenRecoveryState,
      ),
      runRecoveryGuardedProgressLocalRead(
        () => hasPendingProgressReviewEvents(accessibleWorkspaceIds), indexedDbOpenRecoveryState,
      ),
    ]);
    void localRead.then(([localSummary, localFallbackActiveDates, hasPendingLocalReviews]) => {
      if (
        indexedDbOpenRecoveryState.hasFailed()
        || currentScopeKeyRef.current !== scopeKey
        || localLoadSequenceRef.current !== currentSequence
      ) {
        return;
      }

      dispatch({
        type: "summary_local_load_succeeded",
        scopeKey,
        localFallback: createProgressSummarySnapshot({
          timeZone: input.timeZone,
          generatedAt: null,
          reviewHistoryWatermarks: [],
          summary: localSummary,
          insights: null,
        }, "local_only", true),
        localFallbackActiveDates,
        hasPendingLocalReviews,
        didApplyLocalRatingDuringLoad: localRatingSequenceRef.current !== ratingSequenceAtLoadStart,
        canRenderServerBase: canLoadServerBaseRef.current,
      });
    }).catch((error: unknown) => {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }

      if (currentScopeKeyRef.current !== scopeKey || localLoadSequenceRef.current !== currentSequence) {
        return;
      }

      const technicalError = normalizeProgressSourceError(error);
      const wasCaptured = canExposeTechnicalErrors
        && captureProgressLocalLoadError(technicalError, {
          operation: "progress_summary_local_load",
          workspaceId: activeWorkspaceId,
          installationId,
        });

      dispatch({
        type: "summary_local_load_failed",
        scopeKey,
        errorMessage: getErrorMessage(technicalError),
        technicalError: wasCaptured ? technicalError : null,
        canRenderServerBase: canLoadServerBaseRef.current,
      });
    });
  }, [
    accessibleWorkspaceIds,
    canLoadServerBase,
    canLoadServerBaseRef,
    canExposeTechnicalErrors,
    currentScopeKeyRef,
    dispatch,
    input,
    indexedDbOpenRecoveryState,
    manualRefreshVersion,
    progressLocalVersion,
    reportOwner,
    scopeKey,
  ]);

  useEffect(() => subscribeToVisibleProgressRatings((rating) => {
    if (reportOwner || rating !== undefined) return;
    localRatingSequenceRef.current += 1;
    const currentScopeKey = currentScopeKeyRef.current;
    if (currentScopeKey === null) {
      return;
    }

    dispatch({
      type: "summary_local_rating_applied",
      scopeKey: currentScopeKey,
      canRenderServerBase: canLoadServerBaseRef.current,
    });
  }), [canLoadServerBaseRef, currentScopeKeyRef, dispatch, reportOwner]);

  const refreshProgressSummary = useCallback<RefreshProgressSummary>(async function refreshProgressSummary(
    targetScopeKey: ProgressScopeKey,
    refreshInput: ProgressSummaryInput,
    nextRefreshKey: string,
  ): Promise<void> {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    requestedRefreshKeysRef.current.set(targetScopeKey, nextRefreshKey);

    const inFlightRefresh = serverRefreshPromisesRef.current.get(targetScopeKey);
    if (inFlightRefresh !== undefined) {
      return inFlightRefresh;
    }

    const refreshPromise = (async (): Promise<void> => {
      try {
        while (true) {
          const requestedRefreshKey = requestedRefreshKeysRef.current.get(targetScopeKey);

          if (requestedRefreshKey === undefined) {
            throw new Error(`Missing requested progress summary refresh key for scope ${targetScopeKey}`);
          }

          if (currentScopeKeyRef.current !== targetScopeKey || canLoadServerBaseRef.current === false) {
            requestedRefreshKeysRef.current.delete(targetScopeKey);
            return;
          }

          try {
            const serverSummary = reportOwner
              ? await requestPrivateSummary(targetScopeKey, refreshInput, reportOwner)
              : await loadProgressSummary(refreshInput);
            if (indexedDbOpenRecoveryState.hasFailed()) {
              return;
            }
            const isCurrentRefreshRequest: boolean = requestedRefreshKeysRef.current.get(targetScopeKey)
              === requestedRefreshKey;

            if (
              currentScopeKeyRef.current === targetScopeKey
              && canLoadServerBaseRef.current
              && isCurrentRefreshRequest
            ) {
              if (owner === undefined && serverSummary.practice !== undefined) {
                throw new Error("Personal progress requires a verified report owner.");
              }
              storePersistedProgressSummary(targetScopeKey, serverSummary);
              dispatch({
                type: "summary_server_load_succeeded",
                scopeKey: targetScopeKey,
                serverBase: createProgressSummarySnapshot({ ...serverSummary, serverOwner: owner }, "server", false),
                canRenderServerBase: canLoadServerBaseRef.current,
              });
              if (owner !== undefined) publishProgressHistory(owner, targetScopeKey, serverSummary);
            }
          } catch (error: unknown) {
            if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
              return;
            }

            const isCurrentRefreshRequest: boolean = requestedRefreshKeysRef.current.get(targetScopeKey)
              === requestedRefreshKey;

            if (
              currentScopeKeyRef.current === targetScopeKey
              && canLoadServerBaseRef.current
              && isCurrentRefreshRequest
            ) {
              if (reportOwner?.handleOwnerChange(error)) return;
              const technicalError = normalizeProgressSourceError(error);
              const wasCaptured = canExposeTechnicalErrors
                && captureProgressServerLoadError(technicalError, {
                  operation: "progress_summary_server_load",
                  workspaceId: activeWorkspaceId,
                  installationId,
                });

              dispatch({
                type: "summary_server_load_failed",
                scopeKey: targetScopeKey,
                errorMessage: getErrorMessage(technicalError),
                technicalError: wasCaptured ? technicalError : null,
                canRenderServerBase: canLoadServerBaseRef.current,
              });
            }
          }

          if (requestedRefreshKeysRef.current.get(targetScopeKey) === requestedRefreshKey) {
            requestedRefreshKeysRef.current.delete(targetScopeKey);
            return;
          }
        }
      } finally {
        serverRefreshPromisesRef.current.delete(targetScopeKey);
      }
    })();

    serverRefreshPromisesRef.current.set(targetScopeKey, refreshPromise);
    return refreshPromise;
  }, [activeWorkspaceId, canExposeTechnicalErrors, canLoadServerBaseRef, currentScopeKeyRef, dispatch, indexedDbOpenRecoveryState, installationId, owner, reportOwner]);

  useEffect(() => {
    if (scopeKey === null || refreshKey === null || indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    if (requestedRefreshKeysRef.current.get(scopeKey) === refreshKey) {
      return;
    }

    void refreshProgressSummary(scopeKey, input, refreshKey);
  }, [indexedDbOpenRecoveryState, input, owner, refreshKey, refreshProgressSummary, scopeKey]);

  return {
    refreshProgressSummary,
  };
}
