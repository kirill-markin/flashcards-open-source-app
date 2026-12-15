import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  loadLocalProgressActiveDates,
  loadLocalProgressSummary,
  loadPendingProgressActiveDates,
} from "../../../../localDb/progress/progress";
import type {
  ProgressPracticePayload,
  ProgressScopeKey,
  ProgressSourceState,
  ProgressSummaryInput,
  ProgressSummaryPayload,
} from "../../../../types";
import type { AppDataContextValue } from "../../../context/types";
import { buildProgressDateContext, buildProgressSeriesInputForDateContext, formatDateAsLocalDate, shiftLocalDate } from "../../../../progress/progressDates";
import { useProgressTimeContext } from "../../time/progressTimeContext";
import {
  buildProgressScopeKey,
  buildProgressSummaryScopeKey,
  canLoadProgressServerBase,
  collectAccessibleWorkspaceIds,
} from "../../state/progressScope";
import { scheduleDeferredProgressRefresh, subscribeToVisibleProgressRatings } from "../../invalidation/deferredProgressRefresh";
import {
  buildLocalFallbackSeries,
  createNextSeriesState,
  createNextStreakLeaderboardState,
  createNextSummaryState,
  createProgressRenderedSeriesSummaryContext,
  createProgressSeriesSnapshot,
  createProgressSummarySnapshot,
} from "../../snapshots/progressSnapshots";
import { mergePracticeProgress } from "../../snapshots/progressSeriesSnapshots";
import { summaryLowerBoundFromActiveDates } from "../../snapshots/progressSummarySnapshots";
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
    const verifyOwner = async (): Promise<void> => {
      // Foreground verification can publish an account union before the active sync binds it.
      if (verified && hasInactiveWorkspace && workspaceId !== null && canonicalAccountId !== userId) {
        const scope = { ...owner, workspaceId };
        await runWithWorkspaceSyncLock(scope, () => bindReviewModeSyncAccount(scope, verifiedSyncAccount(session), () => {
          if (!active) throw new DOMException("Progress owner verification stopped.", "AbortError");
          requireCurrentAccount();
        }));
      }
      await requireCurrent();
    };
    void verifyOwner().then(() => {
      if (!active) return;
      setAccepted((previous) => {
        if (previous?.bindingKey === bindingKey && previous.signal === recovery.signal) return previous;
        return {
          ...owner, key, bindingKey, canonicalAccountId: canonicalAccountId ?? userId,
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

export async function discoverPracticeHistory(
  workspaceIds: ReadonlyArray<string>,
  owner: ProgressReportOwner,
): Promise<ProgressPracticePayload["practiceHistoryWatermarks"] | undefined> {
  const input = buildProgressDateContext(new Date());
  const scopeKey = ownedReportKey(buildProgressSummaryScopeKey(workspaceIds, input), owner.key);
  const report = await requestPrivateSummary(scopeKey, input, owner);
  if (owner.signal.aborted) return;
  storePersistedProgressSummary(scopeKey, report);
  for (const consumer of privateSummaryConsumers) {
    if (consumer.scopeKey !== scopeKey || !consumer.canLoadServerBaseRef.current) continue;
    consumer.dispatch({
      type: "summary_server_load_succeeded",
      scopeKey,
      serverBase: createProgressSummarySnapshot({ ...report, serverOwner: owner.key }, "server", false),
      canRenderServerBase: true,
    });
  }
  return report.practiceHistoryWatermarks;
}

type PracticeReportListener = (
  ownerKey: string,
  marks: ProgressPracticePayload["practiceHistoryWatermarks"],
  verifiedSummaryScope?: ProgressScopeKey,
) => void;
const practiceReportListeners = new Set<PracticeReportListener>();

export function subscribeToPracticeReports(listener: PracticeReportListener): () => void {
  practiceReportListeners.add(listener);
  return () => { practiceReportListeners.delete(listener); };
}

function loadReportedProgress(
  workspaceIds: ReadonlyArray<string>,
  ownerKey: string,
  input: ProgressSummaryInput,
): Readonly<{ dates: ReadonlyArray<string> }> & Partial<ProgressPracticePayload> {
  const dates = new Set<string>();
  let lifetime: Partial<ProgressPracticePayload> = {};
  let foundSeries = false;
  const { timeZone } = input;
  const oldest = buildProgressSeriesInputForDateContext(input).from;
  for (let today = input.today; today >= oldest; today = shiftLocalDate(today, -1)) {
    if (foundSeries && lifetime.practice !== undefined) break;
    const summaryKey = ownedReportKey(buildProgressSummaryScopeKey(workspaceIds, { timeZone, today }), ownerKey);
    const summary = loadPersistedProgressSummary(summaryKey);
    if (summary?.timeZone === timeZone && lifetime.practice === undefined) {
      lifetime = readCachedPractice("summary", summaryKey, summary.generatedAt);
    }
    if (foundSeries) continue;
    if (summary?.timeZone === timeZone) {
      const { generatedAt } = summary;
      if (summary.summary.hasReviewedToday && generatedAt !== null
        && isValidLocalDateValue(generatedAt.slice(0, 10)) && /T.*(?:Z|[+-]\d{2}:\d{2})$/u.test(generatedAt)) {
        const instant = new Date(generatedAt);
        if (Number.isFinite(instant.getTime())) dates.add(formatDateAsLocalDate(instant, summary.timeZone));
      }
      const last = summary.summary.lastReviewedOn;
      if (last !== null && isValidLocalDateValue(last)) dates.add(last);
    }
    const period = buildProgressSeriesInputForDateContext({ timeZone, today });
    const series = loadPersistedProgressSeries(ownedReportKey(buildProgressScopeKey(workspaceIds, period), ownerKey));
    if (series?.timeZone === timeZone && series.from === period.from && series.to === today) {
      for (const day of series.streakDays) if (day.state === "reviewed") dates.add(day.date);
      foundSeries = true;
    }
  }
  return { dates: [...dates], ...lifetime };
}

// The v4 summary and v3 series readers validate the original report fields and discard extensions.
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

// Keep the private revision separate: another answer on the same day changes neither the review chart nor the streak.
export function usePracticeProgress(
  state: ProgressSourceState,
  data: AppDataContextValue,
  reportOwner: ProgressReportOwner | null | undefined,
  progressLocalVersion: number,
  manualRefreshVersion: number,
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState,
  includePeriod: boolean,
): ProgressSourceState {
  const { activeWorkspace, availableWorkspaces, session, cloudSettings, sessionVerificationState } = data;
  const userId = reportOwner?.userId;
  const installationId = reportOwner?.installationId;
  const canonicalAccountId = sessionVerificationState === "verified" ? reportOwner?.canonicalAccountId : undefined;
  const activeWorkspaceId = activeWorkspace?.workspaceId ?? null;
  const workspaceIds = useMemo(() => collectAccessibleWorkspaceIds(activeWorkspaceId, availableWorkspaces),
    [activeWorkspaceId, availableWorkspaces]);
  const time = useProgressTimeContext();
  const period = useMemo(() => includePeriod ? buildProgressSeriesInputForDateContext(time) : null, [includePeriod, time]);
  const key = userId && userId === session?.userId && installationId && workspaceIds.length > 0
    ? JSON.stringify([userId, installationId, canonicalAccountId, workspaceIds, time, includePeriod])
    : null;
  const [read, setRead] = useState<PracticeRead | null>(null);
  const current = read?.key === key ? read : null;
  const local = current?.value;
  const owner = local?.lifetime.owner;
  const ownerKey = owner && progressOwnerKey(owner.userId, owner.installationId, owner.canonicalAccountId);
  const cached = useMemo(() => ownerKey ? loadReportedProgress(workspaceIds, ownerKey, time) : { dates: [] },
    [ownerKey, time, workspaceIds]);
  const canRender = canLoadProgressServerBase(sessionVerificationState, cloudSettings);
  const summaryWatermarks = state.summary.serverBase?.practiceHistoryWatermarks;
  const lifetimeWatermarks = summaryWatermarks ?? cached.practiceHistoryWatermarks;
  const periodWatermarks = state.series.serverBase?.practiceHistoryWatermarks;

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
    if (!canRender || !reportOwner || (!summaryWatermarks && !periodWatermarks)) return;
    const marks = [...(summaryWatermarks ?? []), ...(periodWatermarks ?? [])];
    for (const listener of practiceReportListeners) listener(reportOwner.key, marks);
  }, [canRender, periodWatermarks, reportOwner, summaryWatermarks]);

  useEffect(() => {
    if (key === null || !userId || !installationId || indexedDbOpenRecoveryState.hasFailed()) return;
    let active = true;
    void runRecoveryGuardedProgressLocalRead(
      () => loadLocalPracticeProgress(workspaceIds, { userId, installationId, canonicalAccountId }, period, {
        lifetime: lifetimeWatermarks, period: periodWatermarks,
      }),
      indexedDbOpenRecoveryState,
    ).then(async (value) => {
      await reportOwner?.requireCurrent();
      if (!active) return;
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
    return () => { active = false; };
  }, [activeWorkspaceId, canonicalAccountId, includePeriod, indexedDbOpenRecoveryState, installationId, key, period,
    lifetimeWatermarks, manualRefreshVersion, periodWatermarks, progressLocalVersion, reportOwner, userId, workspaceIds]);

  const dates = useMemo(() => [...new Set([
    ...state.summary.localFallbackActiveDates, ...state.series.localFallbackActiveDates,
    ...cached.dates, ...(local?.lifetime.activeDates ?? []),
  ])].sort(), [cached, local, state.summary.localFallbackActiveDates, state.series.localFallbackActiveDates]);
  const series = useMemo(() => {
    const fallback = state.series.localFallback;
    if (!local?.period || !fallback || fallback.from !== period?.from || fallback.to !== period.to) return state.series;
    return createNextSeriesState(state.series, {
      localFallbackActiveDates: dates,
      localFallback: createProgressSeriesSnapshot({
        ...buildLocalFallbackSeries(period, fallback.dailyReviews, dates),
        ...mergePracticeProgress({ practiceHistoryWatermarks: cached.practiceHistoryWatermarks }, local.period),
      }, "local_only", true),
    }, canRender);
  }, [cached, canRender, dates, local, period, state.series]);

  return useMemo(() => {
    const fallback = state.summary.localFallback;
    if (current?.error) return { ...state, series, summary: { ...state.summary, ...current.error } };
    if (!local || !fallback || state.summary.referenceLocalDate !== time.today) return { ...state, series };
    const summary = createNextSummaryState(state.summary, {
      localFallbackActiveDates: dates,
      localFallback: {
        ...fallback,
        ...mergePracticeProgress(cached, local.lifetime),
        reportedActiveDates: [...cached.dates, ...local.reportedDates],
        summary: summaryLowerBoundFromActiveDates(dates, time.today),
      },
      renderedSeriesContext: series.serverBase === null ? null
        : createProgressRenderedSeriesSummaryContext(series.serverBase, series.renderedSnapshot),
    }, canRender);
    const streakLeaderboard = createNextStreakLeaderboardState(state.streakLeaderboard, {
      currentSummary: summary.renderedSnapshot,
    }, canRender);
    return { ...state, series, summary, streakLeaderboard };
  }, [cached, canRender, current, dates, local, series, state, time.today]);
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
    if (scopeKey === null || indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    const currentSequence = localLoadSequenceRef.current + 1;
    localLoadSequenceRef.current = currentSequence;
    const ratingSequenceAtLoadStart = localRatingSequenceRef.current;

    const localRead = reportOwner
      ? runRecoveryGuardedProgressLocalRead(
        () => loadPendingProgressActiveDates(accessibleWorkspaceIds, input.timeZone),
        indexedDbOpenRecoveryState,
      ).then((dates) => [summaryLowerBoundFromActiveDates(dates, input.today), dates, dates.length > 0] as const)
      : Promise.all([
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
    void localRead.then(async ([localSummary, localFallbackActiveDates, hasPendingLocalReviews]) => {
      await reportOwner?.requireCurrent();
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

      if (reportOwner?.handleOwnerChange(error)) return;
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
    if (rating !== undefined && (rating.userId !== reportOwner?.userId || rating.installationId !== installationId
      || !accessibleWorkspaceIds.includes(rating.workspaceId) || rating.localDate !== input.today)) return;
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
  }), [accessibleWorkspaceIds, canLoadServerBaseRef, currentScopeKeyRef, dispatch, input.today, installationId, reportOwner]);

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
              if (owner !== undefined && serverSummary.practiceHistoryWatermarks) {
                for (const listener of practiceReportListeners) {
                  listener(owner, serverSummary.practiceHistoryWatermarks, targetScopeKey);
                }
              }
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
