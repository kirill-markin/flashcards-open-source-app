// @vitest-environment jsdom

import "../../api/endpoints/endpointsTestSupport";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createJsonResponse, createSessionResponse } from "../../api/ApiTestSupport";
import { resumeVerifiedBrowserSession } from "../../api/transport/transport";
import { parseReviewEvent } from "../../apiContracts/studyData";
import { parseSessionInfoResponse } from "../../apiContracts/account";
import { useProgressSource } from "../../appData/progress/source/useProgressSource";
import { usePracticeProgress } from "../../appData/progress/source/pipelines/summarySource";
import { publishProgressHistory } from "../../appData/progress/source/progressHistoryReports";
import { buildReviewProgressBadgeState } from "../../appData/progress/badge/reviewProgressBadge";
import { buildRenderedLeaderboard } from "../../appData/progress/snapshots/progressLeaderboardSnapshots";
import { buildLocalFallbackSeries } from "../../appData/progress/snapshots/progressSeriesSnapshots";
import { summaryLowerBoundFromActiveDates } from "../../appData/progress/snapshots/progressSummarySnapshots";
import { buildProgressScopeKey, buildProgressSummaryScopeKey } from "../../appData/progress/state/progressScope";
import { resetProgressTimeContextStateForTests } from "../../appData/progress/time/progressTimeContext";
import { useProgressInvalidationState } from "../../appData/progress/invalidation/progressInvalidation";
import { applyRatingToVisibleProgressBadges, publishStudyBadgeChange, useDeferredProgressRefreshWhileShown } from "../../appData/progress/invalidation/deferredProgressRefresh";
import { subscribeToWorkspaceLocalDataChanges } from "../../appData/sync/engine/otherTabWorkspaceChanges";
import { backfillPracticeHistory, pullReviewHistory } from "../../appData/sync/remote/pullReviewHistory";
import { pullHotChanges } from "../../appData/sync/remote/pullHotChanges";
import { buildProgressDateContext, buildProgressSeriesInputForDateContext, shiftLocalDate } from "../../progress/progressDates";
import { loadReviewPromptCounters } from "../../screens/review/prompts/reviewPromptCounters";
import type { ProgressSourceState } from "../../types";
import * as progressDb from "./progress";
import { loadStudyState } from "../reviews/studyState";
import { setTimeout as wait } from "node:timers/promises";
import { BroadcastChannel } from "node:worker_threads";
import { webcrypto } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { defaultWorkspaceSchedulerConfig } from "../../../../backend/src/scheduling/workspaceConfig";
import { ALL_CARDS_REVIEW_FILTER, buildCardUpsertOperation, buildReviewEvent, buildReviewEventAppendOperation } from "../../appData/domain";
import { canReuseReportedDay, progressHistorySource } from "../../appData/progress/snapshots/progressCancellations";
import { loadPersistedProgressSeries, storePersistedProgressSeries, storePersistedProgressSummary } from "../../appData/progress/storage/progressStorage";
import { putCard } from "../cards/cards";
import { applyHotSyncPage, applyReviewHistorySyncPage, loadWorkspaceSyncState, putWorkspaceSettings } from "../cards/workspace";
import { settleOutboxBatch } from "../cards/workspace/cardStatusSync";
import { closeDatabaseAfterWrite, runReadwrite } from "../core/database";
import { clearWebSyncCache } from "../core/cache";
import { beforeFakeIndexedDbCursorContinuation, makeCard, workspaceId } from "../core/testSupport";
import { applyPracticeHistorySyncPage } from "../reviews/practiceHistory";
import { loadReviewEventsForSql, putReviewEvent, replaceReviewEvents } from "../reviews/reviews";
import { commitStudyAction, type StudyTap, type StudyUndo } from "../reviews/studyActions";
import { loadCloudSettings, putCloudSettings } from "../sync/cloudSettings";
import { claimOutboxPushBatch, listOutboxRecords, putOutboxRecord } from "../sync/outbox";
import { settleStudyBatch } from "../sync/studySync";
import {
  countLocalReviewEventsReviewedBetween, loadLocalLeaderboardViewerCounts, loadLocalPracticeCardPage,
  loadLocalPracticeProgress, loadLocalProgressDailyReviews, loadLocalRecentReviewDays, loadPendingProgressDailyReviews,
  type MountedLeaderboardEvidence,
} from "./progress";

const at = "2026-03-10T09:00:00.000Z";
const period = { from: "2026-03-10", to: "2026-03-10", timeZone: "UTC" };
const owner = {
  userId: "user-1", installationId: "installation", workspaceId,
  guest: false, converting: false, requireCurrentWorkspace: () => {},
};
const card = makeCard({
  cardId: "bc3b3606-6b13-46a8-b845-5a47262a49cb", frontText: "question", backText: "answer",
  tags: [], dueAt: null, createdAt: at,
});

beforeEach(async () => {
  Object.defineProperty(crypto, "subtle", { value: webcrypto.subtle, configurable: true });
  await clearWebSyncCache();
  await putCloudSettings({
    installationId: owner.installationId, cloudState: "linked", linkedUserId: owner.userId,
    linkedWorkspaceId: workspaceId, linkedEmail: null, onboardingCompleted: true, updatedAt: at,
  });
  await putCard(workspaceId, card);
});

function mountedReviewCount(workspaces: ReadonlyArray<string>) {
  let previous: MountedLeaderboardEvidence | undefined;
  return async () => {
    const counts = await loadLocalLeaderboardViewerCounts(workspaces, new Date(at), undefined, undefined, undefined, {
      revision: "mounted", previous,
    });
    previous = counts.evidence;
    return counts.all_time;
  };
}

it("keeps raw Review history while undoing a pending grade and restores progress on rejection", async () => {
  await putWorkspaceSettings(workspaceId, {
    ...defaultWorkspaceSchedulerConfig, updatedAt: at, clientUpdatedAt: at,
    lastModifiedByReplicaId: owner.installationId, lastOperationId: "settings",
  });
  const workspaces = [workspaceId];
  const tappedAtMillis = Date.parse(at);
  const ranking = mountedReviewCount(workspaces);
  expect(await ranking()).toBe(0);
  const daily = () => loadLocalProgressDailyReviews(workspaces, period);
  expect(await daily()).toEqual([]);
  const grade = await commitStudyAction(owner, {
    kind: "review_rating", filter: ALL_CARDS_REVIEW_FILTER, card, rating: 2, timeZone: "UTC", tappedAtMillis,
  });
  expect(await ranking()).toBe(1);
  expect(await daily()).toMatchObject([{ reviewCount: 1, goodCount: 1 }]);
  expect(await loadPendingProgressDailyReviews(workspaces, period)).toEqual(await daily());
  await commitStudyAction(owner, { kind: "undo", targetActionId: grade.entry.actionId, tappedAtMillis });
  expect(await daily()).toEqual([]);
  expect(await loadPendingProgressDailyReviews(workspaces, period)).toEqual([]);
  expect(await countLocalReviewEventsReviewedBetween(workspaces, at, "2026-03-11T00:00:00.000Z")).toBe(0);
  expect(await loadLocalRecentReviewDays(workspaces, (event) => event.reviewedAtClient, 1)).toEqual(new Set());
  expect(await ranking()).toBe(0);
  expect(await loadReviewEventsForSql(workspaceId)).toHaveLength(1);
  const undo = (await listOutboxRecords(workspaceId)).find((row) => row.operation.entityType === "study_undo");
  if (!undo) throw new Error("Missing provisional Undo");
  const { operation } = undo;
  const { actionId } = grade.entry;
  await settleStudyBatch(owner, new Map([
    [actionId, { operationId: actionId, entityId: actionId, entityType: "study_action",
      status: "applied", resultingHotChangeId: 1, error: null }],
    [operation.operationId, { operationId: operation.operationId, entityId: operation.entityId, entityType: "study_undo",
      status: "rejected", resultingHotChangeId: null, error: "stale target" }],
  ]), () => {});
  expect(await daily()).toMatchObject([{ reviewCount: 1, goodCount: 1 }]);
  expect(await ranking()).toBe(1);
});

it("filters cancellations before history arrives and invalidates older reports on reopen", async () => {
  expect(await loadLocalProgressDailyReviews([workspaceId], period)).toEqual([]);
  const first = crypto.randomUUID();
  const repeat = crypto.randomUUID();
  const reviewId = crypto.randomUUID();
  const review = buildReviewEvent(workspaceId, card.cardId, "replica", 3, at, "UTC", reviewId, reviewId);
  await applyHotSyncPage(workspaceId, [], {
    owner, lastAppliedHotChangeId: 1, markHotStateHydrated: true,
    study: { generation: 0, final: true, page: {
      version: 1, stack: [], cancellationsHaveMore: false, nextCancellationSequenceId: 12,
      cancellations: [
        { actionId: reviewId, kind: "review_rating", sequenceId: 11 },
        { actionId: repeat, kind: "practice_rating", sequenceId: 12 },
      ],
    } },
  });
  await applyReviewHistorySyncPage(workspaceId, [review], {
    owner, lastAppliedReviewSequenceId: 2, markReviewHistoryHydrated: true,
  });
  expect(await loadLocalProgressDailyReviews([workspaceId], period)).toEqual([]);
  expect(await loadLocalLeaderboardViewerCounts([workspaceId], new Date(at))).toMatchObject({
    all_time: 0, last_24_hours: 0,
  });
  const attempt = {
    workspaceId, cardId: card.cardId, sessionId: crypto.randomUUID(), rating: 0, answeredAtServer: at,
    timeZone: "UTC", localDate: period.from, delaySeconds: 30, shownEarly: false,
  } as const;
  await applyPracticeHistorySyncPage(owner, undefined, {
    practiceAnswers: [
      { ...attempt, attemptId: first, practiceSequenceId: 1, answeredAtClient: at },
      { ...attempt, attemptId: repeat, practiceSequenceId: 2, answeredAtClient: "2026-03-10T10:00:00.000Z" },
    ],
    nextPracticeSequenceId: 2, practiceHasMore: false,
  }, () => {});
  const marks = [{ workspaceId, practiceSequenceId: 2 }];
  const { lifetime, period: range } = await loadLocalPracticeProgress([workspaceId], owner, period, {
    lifetime: marks, period: marks,
  });
  expect(lifetime.totals).toEqual({ answerCount: 1, distinctCardCount: 1 });
  expect(range?.totals).toEqual(lifetime.totals);
  expect(lifetime.cards[0].latest).toBe(at);
  expect(await loadLocalPracticeCardPage(lifetime, 0)).toMatchObject([{ answerCount: 1 }]);
  storePersistedProgressSeries("undo", {
    ...period, generatedAt: at, dailyReviews: [], streakDays: [{ date: period.from, state: "reviewed" }],
    reviewHistoryWatermarks: [{ workspaceId, reviewSequenceId: 2, cancellationSequenceId: 11 }],
  });
  const cached = loadPersistedProgressSeries("undo");
  expect(cached?.reviewHistoryWatermarks[0].cancellationSequenceId).toBe(11);
  expect(progressHistorySource(lifetime.workspaces, cached, [])).toBe("local");
});

it("removes the only Practice answer from its day without losing other cached days", async () => {
  const tappedAtMillis = Date.parse(at);
  const rating = await commitStudyAction(owner, {
    kind: "practice_rating", filter: ALL_CARDS_REVIEW_FILTER, card, rating: 0, timeZone: "UTC", tappedAtMillis,
    sessionId: crypto.randomUUID(), shownEarly: false, delaySeconds: 30,
  });
  const read = () => loadLocalPracticeProgress([workspaceId], owner, period);
  expect((await read()).lifetime.activeDates).toEqual([period.from]);
  await commitStudyAction(owner, { kind: "undo", targetActionId: rating.entry.actionId, tappedAtMillis });
  const result = await read();
  expect(result.lifetime.activeDates).toEqual([]);
  expect(result.lifetime.totals).toEqual({ answerCount: 0, distinctCardCount: 0 });
  expect(result.period?.cards).toEqual([]);
  const report = { reviewHistoryWatermarks: [{ workspaceId, reviewSequenceId: 1, cancellationSequenceId: 0 }] };
  expect(progressHistorySource(result.lifetime.workspaces, report, [])).toBe("local");
  expect(canReuseReportedDay(result.lifetime.workspaces, report, [], period.from)).toBe(false);
  expect(canReuseReportedDay(result.lifetime.workspaces, report, [], "2026-03-09")).toBe(true);
});

const time = buildProgressDateContext(new Date(at));
const chart = buildProgressSeriesInputForDateContext(time);
const inactive = { ...owner, workspaceId: "workspace-2" };
const ids = [workspaceId, inactive.workspaceId];
const key = (scope: string) => `${scope}::${JSON.stringify([owner.userId, owner.installationId, owner.userId])}`;

type MountedProgress = Readonly<{
  render: (localVersion: number, serverVersion: number) => Promise<void>;
  check: (assertions: (state: ProgressSourceState) => void) => Promise<void>;
}>;

async function readReopenedProgress(
  view: "badge" | "screen" | "leaderboard",
  verify?: (mounted: MountedProgress) => Promise<void>,
  inspectOffline?: (getState: () => ProgressSourceState, render: MountedProgress["render"]) => Promise<void>,
): Promise<ProgressSourceState> {
  const session = parseSessionInfoResponse(await createSessionResponse(null).json(), "GET /me");
  if (verify) resumeVerifiedBrowserSession(session);
  const availableWorkspaces = ids.map((id) => ({ workspaceId: id, name: id, isSelected: id === workspaceId, createdAt: at }));
  const data = {
    session, activeWorkspace: availableWorkspaces[0], availableWorkspaces,
    cloudSettings: await loadCloudSettings(), sessionVerificationState: verify ? "verified" as const : "unverified" as const,
  };
  const recovery = {
    signal: new AbortController().signal, hasFailed: () => false, isFailed: false,
    markFailed: () => "not_recovery" as const, throwIfFailed: () => {},
  };
  const personalReports = { session, requireSyncCacheOwnerReload: vi.fn() };
  resetProgressTimeContextStateForTests(new Date(at));
  const root = createRoot(document.createElement("div"));
  let latest: ProgressSourceState | undefined;
  function Source({ localVersion: version, serverVersion }: { localVersion: number; serverVersion: number }) {
    useDeferredProgressRefreshWhileShown();
    const localVersion = version + useProgressInvalidationState().progressLocalVersion;
    const source = useProgressSource({
      ...data, personalReports, indexedDbOpenRecoveryState: recovery,
      progressLocalVersion: localVersion, progressScheduleLocalVersion: 0, progressServerInvalidationVersion: serverVersion,
      canExposeTechnicalErrors: true, leaderboardAutoRefreshEnabled: Boolean(verify),
      sections: { includeSummary: view !== "leaderboard", includeSeries: view === "screen", includeLeaderboard: Boolean(verify), includeReviewSchedule: false },
    });
    latest = view === "leaderboard" ? source.progressSourceState
      : usePracticeProgress(source.progressSourceState, data, source.reportOwner, localVersion, 0, recovery, view === "screen");
    return null;
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const render = async (localVersion: number, serverVersion: number) => {
    await act(async () => root.render(createElement(Source, { localVersion, serverVersion })));
  };
  const check: MountedProgress["check"] = async (assertions) => {
    await vi.waitFor(async () => {
      await act(async () => { await wait(5); });
      expect(personalReports.requireSyncCacheOwnerReload).not.toHaveBeenCalled();
      expect(latest?.series.errorMessage).toBe("");
      if (view !== "leaderboard") expect(latest?.summary.renderedSnapshot?.localPractice).toBeDefined();
      if (view === "screen") expect(latest?.series.renderedSnapshot?.localPractice).toBeDefined();
      if (!latest) throw new Error("Missing progress state");
      assertions(latest);
    }, { interval: 1 });
  };
  try {
    await render(0, 0);
    if (inspectOffline) await inspectOffline(() => latest!, render);
    if (verify) await verify({ render, check });
    else await check((state) => expect(state.summary.errorMessage).toBe(""));
    if (!latest) throw new Error("Missing mounted progress");
    return latest;
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
}

it("waits for personal history on a cold open and exposes a failed read without publishing zero", async () => {
  const gate = Promise.withResolvers<Awaited<ReturnType<typeof loadLocalPracticeProgress>>>();
  const read = vi.spyOn(progressDb, "loadLocalPracticeProgress").mockReturnValueOnce(gate.promise);
  const state = await readReopenedProgress("screen", undefined, async (getState, render) => {
    await vi.waitFor(async () => {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
      expect(read).toHaveBeenCalledOnce();
    });
    const check = (loading: boolean, message: string) => {
      const { summary, series } = getState();
      for (const section of [summary, series]) {
        expect(section).toMatchObject({ isLoading: loading, errorMessage: message, renderedSnapshot: null, localFallback: null });
      }
      expect(buildReviewProgressBadgeState(summary).unavailable).toBe(true);
    };
    check(true, "");
    await act(async () => applyRatingToVisibleProgressBadges({ ...owner, localDate: time.today, actionId: crypto.randomUUID(), undone: false }));
    check(true, "");
    await act(async () => gate.reject(new Error("Personal history unavailable")));
    check(false, "Personal history unavailable");
    await render(1, 0);
  });
  expect(buildReviewProgressBadgeState(state.summary).unavailable).not.toBe(true);
  expect(state.summary.renderedSnapshot?.practice?.answerCount).toBe(0);
  expect(state.series.renderedSnapshot?.practice?.answerCount).toBe(0);
});

it("updates the cached badge immediately while personal history is stalled or failed", async () => {
  const gate = Promise.withResolvers<Awaited<ReturnType<typeof loadLocalPracticeProgress>>>();
  const read = vi.spyOn(progressDb, "loadLocalPracticeProgress").mockReturnValue(gate.promise);
  const report = {
    generatedAt: at, timeZone: time.timeZone, insights: null, summary: summaryLowerBoundFromActiveDates([], time.today),
    reviewHistoryWatermarks: ids.map((workspaceId) => ({ workspaceId, reviewSequenceId: 0 })),
  };
  storePersistedProgressSummary(key(buildProgressSummaryScopeKey(ids, time)), report);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => new URL(String(url)).pathname.endsWith("/summary")
    ? createJsonResponse(report) : new Response("unavailable", { status: 400 }));
  await readReopenedProgress("badge", async () => {}, async (getState) => {
    const badge = () => buildReviewProgressBadgeState(getState().summary);
    await vi.waitFor(async () => {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
      expect(read).toHaveBeenCalled();
      expect(badge().unavailable).not.toBe(true);
    });
    const rating = { ...owner, localDate: time.today, actionId: crypto.randomUUID(), undone: false };
    await act(async () => applyRatingToVisibleProgressBadges({ ...rating, userId: "other" }));
    expect(badge().hasReviewedToday).toBe(false);
    const reads = read.mock.calls.length;
    await act(async () => applyRatingToVisibleProgressBadges(rating));
    expect(badge()).toMatchObject({ hasReviewedToday: true, streakDays: 1 });
    expect(read).toHaveBeenCalledTimes(reads);
    await act(async () => gate.reject(new Error("Personal history unavailable")));
    expect(getState().summary.errorMessage).toBe("Personal history unavailable");
    await act(async () => applyRatingToVisibleProgressBadges(rating));
    expect(badge()).toMatchObject({ hasReviewedToday: true, streakDays: 1 });
  });
});

it("updates the mounted badge on Undo before any progress refresh, including after reopening pending grades", async () => {
  await putWorkspaceSettings(workspaceId, {
    ...defaultWorkspaceSchedulerConfig, updatedAt: at, clientUpdatedAt: at,
    lastModifiedByReplicaId: owner.installationId, lastOperationId: "settings",
  });
  const tappedAtMillis = Date.parse(at);
  const common = { filter: ALL_CARDS_REVIEW_FILTER, card, rating: 2, timeZone: time.timeZone, tappedAtMillis } as const;
  const practice = { ...common, kind: "practice_rating", sessionId: crypto.randomUUID(), shownEarly: false, delaySeconds: 30 } as const;
  const review = { ...common, kind: "review_rating" } as const;
  const submit = async (tap: StudyTap | StudyUndo) => {
    const { entry } = await commitStudyAction(owner, tap);
    await act(async () => publishStudyBadgeChange(owner, entry, tap.kind));
    return entry.actionId;
  };
  const cancel = (targetActionId: string) => submit({ kind: "undo", targetActionId, tappedAtMillis });
  const mount = (run: (badge: () => ReturnType<typeof buildReviewProgressBadgeState>) => Promise<void>) =>
    readReopenedProgress("badge", undefined, async (getState) => {
      await vi.waitFor(async () => {
        await act(async () => { await wait(5); });
        expect(getState().summary.renderedSnapshot?.localPractice).toBeDefined();
      });
      const read = vi.spyOn(progressDb, "loadLocalPracticeProgress");
      try {
        await run(() => buildReviewProgressBadgeState(getState().summary));
        expect(read).not.toHaveBeenCalled();
      } finally {
        read.mockRestore();
      }
    });
  let first = "";
  let second = "";
  await mount(async (badge) => {
    const empty = badge();
    expect(empty).toMatchObject({ streakDays: 0, hasReviewedToday: false });
    for (const tap of [review, practice, review]) {
      const id = await submit(tap);
      expect(badge()).toMatchObject({ streakDays: 1, hasReviewedToday: true });
      await cancel(id);
      expect(badge()).toEqual(empty);
    }
    for (const kind of ["practice_later", "review_later"] as const) {
      const later = await submit({ ...practice, kind });
      expect(badge()).toEqual(empty);
      await cancel(later);
      expect(badge()).toEqual(empty);
    }
    first = await submit(practice);
    second = await submit(review);
  });
  await mount(async (badge) => {
    expect(badge()).toMatchObject({ streakDays: 1, hasReviewedToday: true });
    await cancel(second);
    expect(badge()).toMatchObject({ streakDays: 1, hasReviewedToday: true });
    await cancel(first);
    expect(badge()).toMatchObject({ streakDays: 0, hasReviewedToday: false });
  });
  expect(buildReviewProgressBadgeState((await readReopenedProgress("badge")).summary))
    .toMatchObject({ streakDays: 0, hasReviewedToday: false });
});

async function syncPracticeBadgeGrade(offset: number): Promise<string> {
  const actionId = crypto.randomUUID();
  const occurredAt = new Date(Date.parse(at) + offset * 20 * 3_600_000).toISOString();
  const payload = {
    version: 1, kind: "practice_rating", cardId: card.cardId, filter: ALL_CARDS_REVIEW_FILTER,
    sessionId: crypto.randomUUID(), timeZone: time.timeZone, rating: 1, delaySeconds: 30, shownEarly: false,
  } as const;
  await applyHotSyncPage(workspaceId, [], {
    owner, lastAppliedHotChangeId: 1, markHotStateHydrated: true,
    study: { generation: 0, final: true, page: {
      version: 1, stack: [{ position: 1, actionId, occurredAt, payload, previousDeferredUntil: null }],
      cancellationsHaveMore: false, nextCancellationSequenceId: 0, cancellations: [],
    } },
  });
  return actionId;
}

it.each([
  { source: "summary", totalReviews: 2, practiceCount: 1 },
  { source: "series", totalReviews: 2, practiceCount: 1, series: true },
  { source: "summary ahead of a stale series", totalReviews: 1, practiceCount: 1, series: true },
  { source: "summary with one prior Review", totalReviews: 3, practiceCount: 0, priorReviews: 1 },
  { source: "summary after refreshing between Undos", totalReviews: 3, practiceCount: 0, priorReviews: 1, refresh: true },
  { source: "a three-day summary refreshed between Undos", totalReviews: 4, practiceCount: 0,
    priorReviews: 1, threeDays: true, refresh: true },
  { source: "current local history between Undos", totalReviews: 2, practiceCount: 1, refresh: true, caughtUp: true },
  { source: "yesterday's Reviews and another workspace's Practice today", totalReviews: 2, practiceCount: 1,
    priorReviews: 2, undoYesterday: true },
  { source: "summary with a future Review", totalReviews: 2, practiceCount: 0, future: true },
])("counts Reviews across Undo using $source", async ({
  source, totalReviews, practiceCount, priorReviews, threeDays, series, future, undoYesterday, refresh, caughtUp,
}) => {
  await putWorkspaceSettings(workspaceId, {
    ...defaultWorkspaceSchedulerConfig, updatedAt: at, clientUpdatedAt: at,
    lastModifiedByReplicaId: owner.installationId, lastOperationId: "settings",
  });
  const tappedAtMillis = Date.parse(at);
  const targets = undoYesterday || future ? [card] : [card, { ...card, cardId: crypto.randomUUID() }];
  for (const next of targets) {
    await putCard(workspaceId, next);
    await commitStudyAction(owner, {
      kind: "review_rating", filter: ALL_CARDS_REVIEW_FILTER, card: next, rating: 2, timeZone: time.timeZone,
      tappedAtMillis: undoYesterday ? tappedAtMillis - 20 * 3_600_000 : tappedAtMillis,
    });
  }
  const grades = await listOutboxRecords(workspaceId);
  await settleStudyBatch(owner, new Map(grades.map(({ operationId }) => [operationId, {
    operationId, entityId: operationId, entityType: "study_action", status: "applied", resultingHotChangeId: 1, error: null,
  }])), () => {});
  const { stack } = await loadStudyState(owner);
  expect(stack).toHaveLength(targets.length);
  const dates = future ? [time.today, shiftLocalDate(time.today, 1)] : [yesterday, time.today];
  if (threeDays) dates.unshift(shiftLocalDate(time.today, -2));
  const marks = {
    generatedAt: at,
    reviewHistoryWatermarks: [{
      workspaceId, reviewSequenceId: Math.max(targets.length, totalReviews), cancellationSequenceId: caughtUp ? 0 : 1,
    }],
    practiceHistoryWatermarks: [
      { workspaceId, practiceSequenceId: 0 }, { workspaceId: inactive.workspaceId, practiceSequenceId: practiceCount },
    ],
    practice: { answerCount: practiceCount, distinctCardCount: practiceCount },
  };
  storePersistedProgressSummary(key(buildProgressSummaryScopeKey(ids, time)), {
    ...marks, timeZone: time.timeZone, summary: summaryLowerBoundFromActiveDates(dates, time.today),
    insights: source !== "series" ? {
      totalReviews, bestDayBeforeToday: priorReviews ? { date: yesterday, reviewCount: priorReviews } : null,
      bestWeekBeforeToday: null, cardsMetLast7Days: totalReviews,
      relearnedLast7Days: 0, secondsPerDueCard: null, studySecondsByDay: null,
    } : null,
  });
  if (series) {
    const day = { date: time.today, reviewCount: 2, againCount: 0, hardCount: 0, goodCount: 2, easyCount: 0 };
    storePersistedProgressSeries(key(buildProgressScopeKey(ids, chart)), {
      ...buildLocalFallbackSeries(chart, [day], dates), ...marks,
      reviewHistoryWatermarks: [{ workspaceId, reviewSequenceId: 2, cancellationSequenceId: source === "series" ? 1 : 0 }],
    });
  }
  const after = { streakDays: undoYesterday ? 2 : future ? 0 : dates.length - 1, hasReviewedToday: Boolean(undoYesterday) };
  await readReopenedProgress("badge", undefined, async (getState, render) => {
    const badge = () => buildReviewProgressBadgeState(getState().summary);
    await vi.waitFor(async () => {
      await act(async () => { await wait(5); });
      expect(getState().summary.renderedSnapshot?.localPractice).toBeDefined();
      expect(badge().streakDays).toBe(future ? 1 : dates.length);
    });
    for (const [index, target] of stack.entries()) {
      const undo = await commitStudyAction(owner, { kind: "undo", targetActionId: target.actionId, tappedAtMillis });
      await act(async () => publishStudyBadgeChange(owner, undo.entry, "undo"));
      const last = index + 1 === stack.length;
      const expected = !last && totalReviews > 1 ? { streakDays: dates.length, hasReviewedToday: true } : after;
      expect(badge()).toMatchObject(expected);
      if (!last && !refresh) continue;
      await render(index + 1, 0);
      await vi.waitFor(async () => {
        await act(async () => { await wait(5); });
        const local = getState().summary.renderedSnapshot?.localPractice;
        expect(local?.workspaces.find((row) => row.workspaceId === workspaceId)?.changes).toHaveLength(index + 1);
        expect(badge()).toMatchObject(expected);
      });
    }
  });
  expect(buildReviewProgressBadgeState((await readReopenedProgress("badge")).summary)).toMatchObject(after);
});

it.each([
  { name: "only grade with an unrelated Later cancellation", offset: 0, prior: [], legacy: false, delay: false, gap: true },
  { name: "Practice yesterday and another workspace's Review today", offset: -1, prior: [0], legacy: false, delay: false,
    gap: true, otherReview: true },
  { name: "surviving Review during a cancellation gap", offset: 0, prior: [0], legacy: true, delay: false, gap: true },
  { name: "unsent Review replacing yesterday's freeze after multiple grades", offset: 0, prior: [-3, -2],
    legacy: false, delay: false, unsent: true },
  { name: "unsent Review overlapping a reviewed yesterday", offset: 0, prior: [-3, -1], legacy: false, delay: false, unsent: true },
  { name: "unsent Review replacing yesterday's freeze", offset: 0, prior: [-2], legacy: false, delay: false, unsent: true },
  { name: "only grade while history loads", offset: 0, prior: [], legacy: false, delay: true },
  { name: "legacy Review on the same day", offset: 0, prior: [0], legacy: true, delay: false },
  { name: "legacy Review today and Practice yesterday", offset: 0, prior: [-1, 0], legacy: true, delay: false },
  { name: "missing earlier freeze use", offset: 0, prior: [-6, -3, -1], legacy: false, delay: false, local: true },
  { name: "complete capped streak in a partial chart", offset: 0, prior: [-500, -10, -9, -8, -7, -6, -5, -4, -3, -2, -1],
    legacy: false, delay: false, series: true },
  { name: "yesterday with a preceding day", offset: -1, prior: [-2], legacy: false, delay: false },
  { name: "today after a frozen day", offset: 0, prior: [-2], legacy: false, delay: false },
  { name: "yesterday without a remaining freeze", offset: -1, prior: [-4], legacy: false, delay: false },
])("projects a synced Practice Undo with partial history: $name", async ({
  offset, prior, legacy, delay, local, series, gap, unsent, otherReview,
}) => {
  const actionId = await syncPracticeBadgeGrade(offset);
  const date = shiftLocalDate(time.today, offset);
  const earlier = prior.map((days) => shiftLocalDate(time.today, days));
  if (local) {
    await applyPracticeHistorySyncPage(inactive, undefined, {
      practiceAnswers: earlier.slice(1).map((localDate, index) => ({
        workspaceId: inactive.workspaceId, cardId: card.cardId, sessionId: crypto.randomUUID(), attemptId: crypto.randomUUID(),
        answeredAtClient: localDate + "T09:00:00.000Z", answeredAtServer: at, localDate, timeZone: time.timeZone,
        delaySeconds: 30, shownEarly: false, rating: 1 as const, practiceSequenceId: index + 1,
      })),
      nextPracticeSequenceId: 2, practiceHasMore: false,
    }, () => {});
  }
  if (unsent) {
    await putCard(inactive.workspaceId, card);
    await putWorkspaceSettings(inactive.workspaceId, {
      ...defaultWorkspaceSchedulerConfig, updatedAt: at, clientUpdatedAt: at,
      lastModifiedByReplicaId: owner.installationId, lastOperationId: "settings",
    });
    await commitStudyAction(inactive, {
      kind: "review_rating", filter: ALL_CARDS_REVIEW_FILTER, card, rating: 2, timeZone: time.timeZone,
      tappedAtMillis: Date.parse(at) - 86_400_000,
    });
  }
  const priorPractice = local || series || unsent;
  const answerCount = legacy || priorPractice ? 1 + earlier.filter((day) => day !== date).length : 1;
  const report = {
    generatedAt: at, timeZone: time.timeZone,
    summary: summaryLowerBoundFromActiveDates([...earlier, date], time.today),
    insights: legacy || otherReview ? {
      totalReviews: 1, bestDayBeforeToday: null, bestWeekBeforeToday: null, cardsMetLast7Days: 1,
      relearnedLast7Days: 0, secondsPerDueCard: null, studySecondsByDay: null,
    } : null,
    reviewHistoryWatermarks: [{
      workspaceId, reviewSequenceId: legacy ? 1 : priorPractice || otherReview ? 0 : prior.length, cancellationSequenceId: gap ? 1 : 0,
    }, { workspaceId: inactive.workspaceId, reviewSequenceId: otherReview ? 1 : 0, cancellationSequenceId: 0 }],
    practiceHistoryWatermarks: [{ workspaceId, practiceSequenceId: 1 },
      { workspaceId: inactive.workspaceId, practiceSequenceId: answerCount - 1 }],
    practice: { answerCount, distinctCardCount: Math.min(2, answerCount) },
  };
  if (series) storePersistedProgressSeries(key(buildProgressScopeKey(ids, chart)), {
    ...buildLocalFallbackSeries(chart, [], [...earlier.filter((day) => day >= chart.from), date]),
    generatedAt: at, reviewHistoryWatermarks: report.reviewHistoryWatermarks,
    practiceHistoryWatermarks: report.practiceHistoryWatermarks,
    practice: { ...report.practice, answerCount: answerCount - 1 },
  });
  storePersistedProgressSummary(key(buildProgressSummaryScopeKey(ids, time)), report);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => new URL(String(url)).pathname.endsWith("/summary")
    ? createJsonResponse(report) : new Response("unavailable", { status: 400 }));
  const load = progressDb.loadLocalPracticeProgress;
  const gate = Promise.withResolvers<void>();
  const read = vi.spyOn(progressDb, "loadLocalPracticeProgress").mockImplementation(async (...params) => {
    if (delay) await gate.promise;
    return load(...params);
  });
  const remaining = unsent ? [...earlier, shiftLocalDate(time.today, -1)] : earlier;
  const expected = summaryLowerBoundFromActiveDates(remaining, time.today);
  const after = { streakDays: expected.currentStreakDays, hasReviewedToday: expected.hasReviewedToday, streakFreeze: expected.streakFreeze };
  await readReopenedProgress("badge", async () => {}, async (getState) => {
    const badge = () => buildReviewProgressBadgeState(getState().summary);
    await vi.waitFor(async () => {
      await act(async () => { await wait(5); });
      expect(read).toHaveBeenCalled();
      expect(badge().streakDays).toBe(report.summary.currentStreakDays);
      if (!delay) expect(getState().summary.renderedSnapshot?.localPractice).toBeDefined();
      if (unsent) expect(badge().streakFreeze).toEqual(summaryLowerBoundFromActiveDates([...remaining, date], time.today).streakFreeze);
    });
    const calls = read.mock.calls.length;
    const { entry } = await commitStudyAction(owner, { kind: "undo", targetActionId: actionId, tappedAtMillis: Date.parse(at) });
    await act(async () => publishStudyBadgeChange(owner, entry, "undo"));
    if (!delay) expect(badge()).toMatchObject(after);
    expect(read).toHaveBeenCalledTimes(calls);
    gate.resolve();
    await vi.waitFor(async () => {
      await act(async () => { await wait(5); });
      expect(getState().summary.renderedSnapshot?.localPractice).toBeDefined();
      expect(badge()).toMatchObject(after);
    });
  });
  read.mockRestore();
  expect(buildReviewProgressBadgeState((await readReopenedProgress("badge")).summary)).toMatchObject(after);
});

it.each([
  { name: "a remote cancellation ahead of the stack", lagging: true, prior: [-2, -1], offset: 0 },
  { name: "a confirmed grade behind an unrelated cancellation", lagging: true, prior: [0], offset: 0 },
  { name: "an unconfirmed Practice push during the cancellation gap", lagging: true, pending: true, prior: [-2, -1], offset: 0 },
  { name: "yesterday already frozen in the report", lagging: false, prior: [-3], offset: -1 },
  { name: "a partially known streak with two frozen days", lagging: false, prior: [-4, -3], offset: -1 },
])("preserves the reported badge through an unsent Review and Undo with $name", async ({ lagging, pending, prior, offset }) => {
  await putWorkspaceSettings(workspaceId, {
    ...defaultWorkspaceSchedulerConfig, updatedAt: at, clientUpdatedAt: at,
    lastModifiedByReplicaId: owner.installationId, lastOperationId: "settings",
  });
  if (pending) {
    await commitStudyAction(owner, {
      kind: "practice_rating", card, filter: ALL_CARDS_REVIEW_FILTER, sessionId: crypto.randomUUID(),
      timeZone: time.timeZone, rating: 1, delaySeconds: 30, shownEarly: false, tappedAtMillis: Date.parse(at),
    });
    await claimOutboxPushBatch(workspaceId, 10, new Set(), owner, {
      canClaimGuestDemoCleanup: false, canPushReviewModes: true,
    }, () => {});
  } else if (lagging) {
    await syncPracticeBadgeGrade(0);
  }
  const dates = prior.map((days) => shiftLocalDate(time.today, days));
  const summary = summaryLowerBoundFromActiveDates(dates, time.today);
  storePersistedProgressSummary(key(buildProgressSummaryScopeKey(ids, time)), {
    timeZone: time.timeZone, generatedAt: at, insights: null, summary,
    reviewHistoryWatermarks: [{ workspaceId, reviewSequenceId: 0, cancellationSequenceId: Number(lagging) }],
    practiceHistoryWatermarks: [{ workspaceId, practiceSequenceId: dates.length + Number(lagging) }],
    practice: { answerCount: dates.length, distinctCardCount: 1 },
  });
  const expected = { streakDays: summary.currentStreakDays, streakFreeze: summary.streakFreeze, hasReviewedToday: summary.hasReviewedToday };
  expect(buildReviewProgressBadgeState((await readReopenedProgress("badge")).summary)).toMatchObject(expected);
  const { entry } = await commitStudyAction(owner, {
    kind: "review_rating", filter: ALL_CARDS_REVIEW_FILTER, card, rating: 2, timeZone: time.timeZone,
    tappedAtMillis: Date.parse(at) + offset * 20 * 3_600_000,
  });
  const added = summaryLowerBoundFromActiveDates([...dates, shiftLocalDate(time.today, offset)], time.today);
  await readReopenedProgress("badge", undefined, async (getState) => {
    const badge = () => buildReviewProgressBadgeState(getState().summary);
    await vi.waitFor(async () => {
      await act(async () => { await wait(5); });
      expect(getState().summary.renderedSnapshot?.localPractice).toBeDefined();
      expect(badge()).toMatchObject({ streakDays: added.currentStreakDays, streakFreeze: added.streakFreeze,
        hasReviewedToday: added.hasReviewedToday });
    });
    const undo = await commitStudyAction(owner, { kind: "undo", targetActionId: entry.actionId, tappedAtMillis: Date.parse(at) });
    await act(async () => publishStudyBadgeChange(owner, undo.entry, "undo"));
    expect(badge()).toMatchObject(expected);
  });
  expect(buildReviewProgressBadgeState((await readReopenedProgress("badge")).summary)).toMatchObject(expected);
});

it("keeps a frozen day through a stale badge read and restores a rejected Undo from storage", async () => {
  const practice = {
    kind: "practice_rating", filter: ALL_CARDS_REVIEW_FILTER, card, rating: 1, timeZone: time.timeZone,
    sessionId: crypto.randomUUID(), shownEarly: false, delaySeconds: 30,
  } as const;
  const tappedAtMillis = Date.parse(at);
  await commitStudyAction(owner, { ...practice, tappedAtMillis: tappedAtMillis - 2 * 86_400_000 });
  const expected = buildReviewProgressBadgeState((await readReopenedProgress("badge")).summary);
  expect(expected).toMatchObject({ streakDays: 2, hasReviewedToday: false, streakFreeze: { availableCredits: 1 } });
  const { entry } = await commitStudyAction(owner, { ...practice, tappedAtMillis });
  const { actionId } = entry;
  await applyPracticeHistorySyncPage(owner, undefined, {
    practiceAnswers: [{
      workspaceId, cardId: card.cardId, sessionId: practice.sessionId, attemptId: actionId, practiceSequenceId: 1,
      answeredAtClient: at, answeredAtServer: at, localDate: time.today, timeZone: time.timeZone,
      delaySeconds: 30, shownEarly: false, rating: practice.rating,
    }],
    nextPracticeSequenceId: 1, practiceHasMore: false,
  }, () => {});
  storePersistedProgressSummary(key(buildProgressSummaryScopeKey(ids, time)), {
    timeZone: time.timeZone, generatedAt: at, insights: null, summary: summaryLowerBoundFromActiveDates([time.today], time.today),
    reviewHistoryWatermarks: [{ workspaceId, reviewSequenceId: 0, cancellationSequenceId: 0 }],
    practiceHistoryWatermarks: [{ workspaceId, practiceSequenceId: 1 }], practice: { answerCount: 1, distinctCardCount: 1 },
  });
  await readReopenedProgress("badge", undefined, async (getState, render) => {
    const badge = () => buildReviewProgressBadgeState(getState().summary);
    const check = async (count: number) => vi.waitFor(async () => {
      await act(async () => { await wait(5); });
      expect(badge().streakDays).toBe(count);
    });
    await check(3);
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const load = progressDb.loadLocalPracticeProgress;
    const read = vi.spyOn(progressDb, "loadLocalPracticeProgress").mockImplementationOnce(async (...params) => {
      const result = await load(...params);
      started.resolve();
      await gate.promise;
      return result;
    });
    await render(1, 0);
    await started.promise;
    const result = await commitStudyAction(owner, { kind: "undo", targetActionId: actionId, tappedAtMillis });
    await act(async () => publishStudyBadgeChange(owner, result.entry, "undo"));
    expect(badge()).toEqual(expected);
    await act(async () => { gate.resolve(); await wait(20); });
    expect(read).toHaveBeenCalledOnce();
    read.mockRestore();
    expect(badge()).toEqual(expected);
    const undo = (await listOutboxRecords(workspaceId)).find((row) => row.operation.entityType === "study_undo");
    if (!undo) throw new Error("Missing provisional Undo");
    await settleStudyBatch(owner, new Map([
      [actionId, { operationId: actionId, entityId: actionId, entityType: "study_action",
        status: "applied", resultingHotChangeId: 1, error: null }],
      [undo.operationId, { operationId: undo.operationId, entityId: actionId, entityType: "study_undo",
        status: "rejected", resultingHotChangeId: null, error: "stale target" }],
    ]), () => {});
    const rejected = Promise.withResolvers<void>();
    const captured = Promise.withResolvers<void>();
    const refresh = vi.spyOn(progressDb, "loadLocalPracticeProgress").mockImplementationOnce(async (...params) => {
      const result = await load(...params);
      captured.resolve();
      await rejected.promise;
      return result;
    });
    await render(2, 0);
    await captured.promise;
    const newer = await commitStudyAction(owner, { ...practice, tappedAtMillis: tappedAtMillis + 1 });
    await act(async () => publishStudyBadgeChange(owner, newer.entry, practice.kind));
    const undone = await commitStudyAction(owner, {
      kind: "undo", targetActionId: newer.entry.actionId, tappedAtMillis: tappedAtMillis + 2,
    });
    await act(async () => publishStudyBadgeChange(owner, undone.entry, "undo"));
    await act(async () => rejected.resolve());
    await check(3);
    expect(refresh).toHaveBeenCalledOnce();
    refresh.mockRestore();
    expect(badge().hasReviewedToday).toBe(true);
  });
});

function cachePracticeTotals(lifetime: number, period: number | null, through: number): void {
  const marks = {
    generatedAt: at,
    reviewHistoryWatermarks: ids.map((workspaceId) => ({ workspaceId, reviewSequenceId: 0, cancellationSequenceId: 0 })),
    practiceHistoryWatermarks: [{ workspaceId, practiceSequenceId: through }, { workspaceId: inactive.workspaceId, practiceSequenceId: 9 }],
  };
  const dates = period === null || lifetime === period ? [time.today] : [shiftLocalDate(chart.from, -1), chart.from, time.today];
  storePersistedProgressSummary(key(buildProgressSummaryScopeKey(ids, time)), {
    ...marks, timeZone: time.timeZone, insights: null, summary: summaryLowerBoundFromActiveDates(dates, time.today),
    practice: { answerCount: lifetime, distinctCardCount: 4 },
  });
  if (period === null) return;
  storePersistedProgressSeries(key(buildProgressScopeKey(ids, chart)), {
    ...buildLocalFallbackSeries(chart, [], dates), ...marks, practice: { answerCount: period, distinctCardCount: 4 },
  });
}

it.each(["summary", "summary and series"])("keeps inactive answers across Undo, rejection and backfill with cached %s", async (cached) => {
  const tap = {
    kind: "practice_rating", card, filter: ALL_CARDS_REVIEW_FILTER, timeZone: time.timeZone, tappedAtMillis: Date.parse(at),
    rating: 1, sessionId: crypto.randomUUID(), delaySeconds: 30, shownEarly: false,
  } as const;
  const { entry } = await commitStudyAction(owner, tap);
  const attempt = {
    cardId: card.cardId, sessionId: tap.sessionId, answeredAtClient: at, answeredAtServer: at,
    timeZone: time.timeZone, localDate: time.today, delaySeconds: 30, shownEarly: false, rating: tap.rating,
  };
  cachePracticeTotals(7, cached === "summary" ? null : 7, 10);
  const check = async (count: number, distinct: number, ready: boolean) => {
    const { summary, series } = await readReopenedProgress("screen");
    for (const section of [summary, series]) {
      expect(section.renderedSnapshot?.practice).toEqual({ answerCount: count, distinctCardCount: distinct });
      expect(section.renderedSnapshot?.practiceDetailsReady).toBe(ready);
    }
    expect(buildReviewProgressBadgeState(summary).hasReviewedToday).toBe(true);
  };
  await check(7, 4, false);
  await applyPracticeHistorySyncPage(owner, undefined, {
    practiceAnswers: [{ ...attempt, workspaceId, attemptId: entry.actionId, practiceSequenceId: 10 }],
    nextPracticeSequenceId: 10, practiceHasMore: false,
  }, () => {});
  await commitStudyAction(owner, { kind: "undo", targetActionId: entry.actionId, tappedAtMillis: tap.tappedAtMillis });
  await check(6, 3, false);
  expect(buildReviewProgressBadgeState((await readReopenedProgress("badge")).summary).hasReviewedToday).toBe(true);
  const undo = (await listOutboxRecords(workspaceId)).find((row) => row.operation.entityType === "study_undo");
  if (!undo) throw new Error("Missing Practice Undo");
  await commitStudyAction(owner, { ...tap, tappedAtMillis: tap.tappedAtMillis + 1 });
  await check(7, 4, false);
  await settleStudyBatch(owner, new Map([[undo.operationId, {
    operationId: undo.operationId, entityId: entry.actionId, entityType: "study_undo",
    status: "rejected", resultingHotChangeId: null, error: "stale target",
  }]]), () => {});
  await check(7, 4, false);
  const cards = [card.cardId, crypto.randomUUID(), crypto.randomUUID()];
  await applyPracticeHistorySyncPage(inactive, undefined, {
    practiceAnswers: Array.from({ length: 6 }, (_, index) => ({
      ...attempt, workspaceId: inactive.workspaceId, attemptId: crypto.randomUUID(), cardId: cards[index % 3],
      practiceSequenceId: index + 4,
    })),
    nextPracticeSequenceId: 9, practiceHasMore: false,
  }, () => {});
  await check(7, 4, true);
});

it("keeps one answer per surviving card when a dispatched repeat has no sequence yet", async () => {
  await applyPracticeHistorySyncPage(owner, undefined, {
    practiceAnswers: [{
      workspaceId, cardId: card.cardId, attemptId: crypto.randomUUID(), sessionId: crypto.randomUUID(), practiceSequenceId: 1,
      answeredAtClient: at, answeredAtServer: at, localDate: time.today, timeZone: time.timeZone,
      delaySeconds: 30, shownEarly: false, rating: 1,
    }],
    nextPracticeSequenceId: 1, practiceHasMore: true,
  }, () => {});
  const { entry } = await commitStudyAction(owner, {
    kind: "practice_rating", card, filter: ALL_CARDS_REVIEW_FILTER, timeZone: time.timeZone, tappedAtMillis: Date.parse(at),
    rating: 1, sessionId: crypto.randomUUID(), delaySeconds: 30, shownEarly: false,
  });
  const { batch } = await claimOutboxPushBatch(workspaceId, 10, new Set(), owner, {
    canClaimGuestDemoCleanup: false, canPushReviewModes: true,
  }, () => {});
  expect(batch[0].operationId).toBe(entry.actionId);
  await commitStudyAction(owner, { kind: "undo", targetActionId: entry.actionId, tappedAtMillis: Date.parse(at) + 1 });
  const marks = {
    generatedAt: at, practice: { answerCount: 3, distinctCardCount: 3 },
    reviewHistoryWatermarks: ids.map((workspaceId) => ({ workspaceId, reviewSequenceId: 0, cancellationSequenceId: 0 })),
    practiceHistoryWatermarks: [{ workspaceId, practiceSequenceId: 3 }, { workspaceId: inactive.workspaceId, practiceSequenceId: 0 }],
  };
  storePersistedProgressSummary(key(buildProgressSummaryScopeKey(ids, time)), {
    ...marks, timeZone: time.timeZone, insights: null, summary: summaryLowerBoundFromActiveDates([time.today], time.today),
  });
  storePersistedProgressSeries(key(buildProgressScopeKey(ids, chart)), { ...buildLocalFallbackSeries(chart, [], [time.today]), ...marks });
  const { summary, series } = await readReopenedProgress("screen");
  for (const section of [summary, series]) expect(section.renderedSnapshot?.practice).toEqual(marks.practice);
});

it("does not revive a cancelled repeat while an older series awaits cancellation backfill", async () => {
  const tap = {
    kind: "practice_rating", card, filter: ALL_CARDS_REVIEW_FILTER, timeZone: time.timeZone, tappedAtMillis: Date.parse(at),
    rating: 1, sessionId: crypto.randomUUID(), delaySeconds: 30, shownEarly: false,
  } as const;
  const { entry } = await commitStudyAction(owner, tap);
  const first = crypto.randomUUID();
  await applyPracticeHistorySyncPage(owner, undefined, {
    practiceAnswers: [first, entry.actionId].map((attemptId, index) => ({
      workspaceId, cardId: card.cardId, attemptId, sessionId: tap.sessionId, practiceSequenceId: index + 1,
      answeredAtClient: at, answeredAtServer: at, localDate: time.today, timeZone: time.timeZone,
      delaySeconds: 30, shownEarly: false, rating: tap.rating,
    })),
    nextPracticeSequenceId: 2, practiceHasMore: false,
  }, () => {});
  const marks = (cancelled: number) => ({
    generatedAt: at, practice: { answerCount: 1, distinctCardCount: 1 },
    reviewHistoryWatermarks: ids.map((id) => ({ workspaceId: id, reviewSequenceId: 0, cancellationSequenceId: id === workspaceId ? cancelled : 0 })),
    practiceHistoryWatermarks: ids.map((id) => ({ workspaceId: id, practiceSequenceId: id === workspaceId ? cancelled + 1 : 0 })),
  });
  storePersistedProgressSeries(key(buildProgressScopeKey(ids, chart)), {
    ...buildLocalFallbackSeries(chart, [], [time.today]), ...marks(0),
  });
  storePersistedProgressSummary(key(buildProgressSummaryScopeKey(ids, time)), {
    ...marks(1), timeZone: time.timeZone, insights: null, summary: summaryLowerBoundFromActiveDates([time.today], time.today),
  });
  await commitStudyAction(owner, { kind: "undo", targetActionId: entry.actionId, tappedAtMillis: tap.tappedAtMillis + 1 });
  const { summary, series } = await readReopenedProgress("screen");
  for (const section of [summary, series]) {
    expect(section.renderedSnapshot?.practice).toEqual({ answerCount: 0, distinctCardCount: 0 });
  }
});

it.each([
  ["summary", 0], ["multi-day summary", 0], ["multi-day summary", 1], ["series", 0], ["expired series", 0],
] as const)("adds only date-disjoint answers before backfill of yesterday's %s at cancellation cursor %i", async (report, cursor) => {
  const yesterday = shiftLocalDate(time.today, -1);
  const previous = buildProgressSeriesInputForDateContext({ ...time, today: yesterday });
  const date = report === "expired series" ? previous.from : yesterday;
  const multiDay = report === "multi-day summary";
  const lagging = cursor > 0;
  const generatedAt = yesterday + "T09:00:00.000Z";
  const marks = {
    generatedAt, practice: { answerCount: 6, distinctCardCount: 3 },
    reviewHistoryWatermarks: ids.map((id) => ({
      workspaceId: id, reviewSequenceId: 0, cancellationSequenceId: id === workspaceId ? cursor : 0,
    })),
    practiceHistoryWatermarks: ids.map((id) => ({ workspaceId: id, practiceSequenceId: id === workspaceId ? 10 : 0 })),
  };
  if (report === "summary" || multiDay) {
    storePersistedProgressSummary(key(buildProgressSummaryScopeKey(ids, { ...time, today: yesterday })), {
      ...marks, timeZone: time.timeZone, insights: null,
      summary: summaryLowerBoundFromActiveDates(multiDay ? [previous.from, yesterday] : [yesterday], yesterday),
    });
  } else {
    storePersistedProgressSeries(key(buildProgressScopeKey(ids, previous)), {
      ...buildLocalFallbackSeries(previous, [], [date]), ...marks,
    });
  }
  const { checkpoint } = await applyPracticeHistorySyncPage(owner, undefined, {
    practiceAnswers: [{
      workspaceId, cardId: card.cardId, attemptId: crypto.randomUUID(), sessionId: crypto.randomUUID(), practiceSequenceId: 1,
      answeredAtClient: date + "T09:00:00.000Z", answeredAtServer: generatedAt, localDate: date, timeZone: time.timeZone,
      delaySeconds: 30, shownEarly: false, rating: 1,
    }],
    nextPracticeSequenceId: 1, practiceHasMore: true,
  }, () => {});
  expect((await readReopenedProgress("screen")).summary.renderedSnapshot?.practice).toEqual(marks.practice);
  const { entry } = await commitStudyAction(owner, {
    kind: "practice_rating", card, filter: ALL_CARDS_REVIEW_FILTER, timeZone: time.timeZone, tappedAtMillis: Date.parse(at),
    rating: 1, sessionId: crypto.randomUUID(), delaySeconds: 30, shownEarly: false,
  });
  const { summary, series } = await readReopenedProgress("screen");
  expect(summary.renderedSnapshot?.practice).toEqual({ answerCount: 7, distinctCardCount: 3 });
  if (multiDay) {
    expect(series.renderedSnapshot?.practice).toEqual({ answerCount: lagging ? 1 : 2, distinctCardCount: 1 });
  } else {
    expect(series.renderedSnapshot?.practice).toEqual(report === "expired series"
      ? { answerCount: 1, distinctCardCount: 1 } : { answerCount: 7, distinctCardCount: 3 });
  }
  if (report !== "expired series") {
    await commitStudyAction(owner, { kind: "undo", targetActionId: entry.actionId, tappedAtMillis: Date.parse(at) + 1 });
    const undone = await readReopenedProgress("screen");
    expect(undone.summary.renderedSnapshot?.practice).toEqual(marks.practice);
    expect(undone.summary.renderedSnapshot?.summary.hasReviewedToday).toBe(false);
    expect(undone.series.renderedSnapshot?.practice).toEqual(multiDay
      ? { answerCount: lagging ? 0 : 1, distinctCardCount: lagging ? 0 : 1 } : marks.practice);
    return;
  }

  const cards = [card.cardId, crypto.randomUUID(), crypto.randomUUID()];
  await applyPracticeHistorySyncPage(owner, checkpoint, {
    practiceAnswers: [2, 4, 6, 8, 10].map((practiceSequenceId, index) => ({
      workspaceId, cardId: cards[index % 3], attemptId: crypto.randomUUID(), sessionId: crypto.randomUUID(), practiceSequenceId,
      answeredAtClient: date + "T10:00:00.000Z", answeredAtServer: generatedAt, localDate: date, timeZone: time.timeZone,
      delaySeconds: 30, shownEarly: false, rating: 1 as const,
    })),
    nextPracticeSequenceId: 10, practiceHasMore: false,
  }, () => {});
  const backfilled = await readReopenedProgress("screen");
  expect(backfilled.summary.renderedSnapshot?.practice).toEqual({ answerCount: 7, distinctCardCount: 3 });
  expect(backfilled.series.renderedSnapshot?.practice).toEqual({ answerCount: 1, distinctCardCount: 1 });
});

it("retains only in-range Practice evidence after midnight and adds today's answer at the series watermark", async () => {
  const yesterday = shiftLocalDate(time.today, -1);
  const previous = buildProgressSeriesInputForDateContext({ ...time, today: yesterday });
  const marks = {
    generatedAt: yesterday + "T09:00:00.000Z", practice: { answerCount: 6, distinctCardCount: 3 },
    reviewHistoryWatermarks: ids.map((workspaceId) => ({ workspaceId, reviewSequenceId: 0, cancellationSequenceId: 0 })),
    practiceHistoryWatermarks: [{ workspaceId, practiceSequenceId: 0 }, { workspaceId: inactive.workspaceId, practiceSequenceId: 9 }],
  };
  // Yesterday can be a streak day from a workspace the user left.
  storePersistedProgressSeries(key(buildProgressScopeKey(ids, previous)), {
    ...buildLocalFallbackSeries(previous, [], [previous.from, yesterday]), ...marks,
  });
  const reopened = await readReopenedProgress("screen");
  expect(reopened.series.renderedSnapshot?.streakDays).toContainEqual({ date: yesterday, state: "reviewed" });
  expect(reopened.series.renderedSnapshot?.practice).toEqual({ answerCount: 0, distinctCardCount: 0 });
  expect(reopened.summary.renderedSnapshot?.practice).toEqual(marks.practice);
  await commitStudyAction(owner, {
    kind: "practice_rating", card, filter: ALL_CARDS_REVIEW_FILTER, timeZone: time.timeZone, tappedAtMillis: Date.parse(at),
    rating: 1, sessionId: crypto.randomUUID(), delaySeconds: 30, shownEarly: false,
  });
  const check = async (dates: string[], answerCount: number, distinctCardCount: number) => {
    storePersistedProgressSeries(key(buildProgressScopeKey(ids, previous)), {
      ...buildLocalFallbackSeries(previous, [], dates), ...marks,
    });
    const { summary, series } = await readReopenedProgress("screen");
    expect(series.renderedSnapshot?.practice).toEqual({ answerCount, distinctCardCount });
    expect(summary.renderedSnapshot?.practice).toEqual({ answerCount: 7, distinctCardCount: 4 });
  };
  await check([chart.from, yesterday], 7, 4);
  await check([previous.from, yesterday], 1, 1);
  await check([previous.from], 1, 1);
  storePersistedProgressSummary(key(buildProgressSummaryScopeKey(ids, time)), {
    ...marks, generatedAt: at, timeZone: time.timeZone, insights: null,
    summary: summaryLowerBoundFromActiveDates([yesterday, time.today], time.today),
    practiceHistoryWatermarks: [{ workspaceId, practiceSequenceId: 10 }, { workspaceId: inactive.workspaceId, practiceSequenceId: 9 }],
    practice: { answerCount: 7, distinctCardCount: 4 },
  });
  await check([yesterday], 7, 4);
});

it("uses the single-day summary watermark only for additions inside the period", async () => {
  const expired = shiftLocalDate(chart.from, -1);
  const marks = {
    generatedAt: at, reviewHistoryWatermarks: ids.map((workspaceId) => ({ workspaceId, reviewSequenceId: 0 })),
    practiceHistoryWatermarks: [{ workspaceId, practiceSequenceId: 0 }, { workspaceId: inactive.workspaceId, practiceSequenceId: 9 }],
    practice: { answerCount: 6, distinctCardCount: 3 },
  };
  await applyPracticeHistorySyncPage(owner, undefined, {
    practiceAnswers: [expired, chart.from].map((localDate, index) => ({
      workspaceId, cardId: crypto.randomUUID(), attemptId: crypto.randomUUID(), sessionId: crypto.randomUUID(),
      answeredAtClient: localDate + "T09:00:00.000Z", answeredAtServer: at, localDate, timeZone: time.timeZone,
      delaySeconds: 30, shownEarly: false, rating: 1 as const, practiceSequenceId: 10 + index,
    })),
    nextPracticeSequenceId: 11, practiceHasMore: false,
  }, () => {});
  for (const date of [chart.from, expired]) {
    storePersistedProgressSummary(key(buildProgressSummaryScopeKey(ids, time)), {
      ...marks, timeZone: time.timeZone, insights: null, summary: summaryLowerBoundFromActiveDates([date], time.today),
    });
    const { summary, series } = await readReopenedProgress("screen");
    expect(summary.renderedSnapshot?.practice).toEqual({ answerCount: 8, distinctCardCount: 5 });
    expect(series.renderedSnapshot?.practice).toEqual(date === expired
      ? { answerCount: 1, distinctCardCount: 1 } : { answerCount: 7, distinctCardCount: 4 });
  }
});

it("bounds a gap in cancellation sync by the affected workspace's reported Practice prefix", async () => {
  const attemptId = crypto.randomUUID();
  const repeat = crypto.randomUUID();
  await applyPracticeHistorySyncPage(owner, undefined, {
    practiceAnswers: [9, 10].map((practiceSequenceId) => ({
      workspaceId, cardId: card.cardId, attemptId: practiceSequenceId === 10 ? repeat : attemptId, sessionId: crypto.randomUUID(), practiceSequenceId,
      answeredAtClient: at, answeredAtServer: at, localDate: time.today, timeZone: time.timeZone,
      delaySeconds: 30, shownEarly: false, rating: 1 as const,
    })),
    nextPracticeSequenceId: 10, practiceHasMore: false,
  }, () => {});
  cachePracticeTotals(8, 8, 10);
  const practice = { answerCount: 6, distinctCardCount: 3 };
  storePersistedProgressSummary(key(buildProgressSummaryScopeKey(ids, time)), {
    timeZone: time.timeZone, generatedAt: at, summary: summaryLowerBoundFromActiveDates([shiftLocalDate(chart.from, -1), time.today], time.today),
    insights: null, practice,
    reviewHistoryWatermarks: ids.map((id) => ({ workspaceId: id, reviewSequenceId: 0, cancellationSequenceId: id === workspaceId ? 98 : 0 })),
    practiceHistoryWatermarks: [{ workspaceId, practiceSequenceId: 10 }, { workspaceId: inactive.workspaceId, practiceSequenceId: 9 }],
  });
  const check = async () => {
    const { summary, series } = await readReopenedProgress("screen");
    expect(summary.renderedSnapshot?.practice).toEqual(practice);
    expect(series.renderedSnapshot?.practice).toEqual(practice);
    expect(series.renderedSnapshot?.practiceDetailsReady).toBe(false);
  };
  await check();
  await applyHotSyncPage(workspaceId, [], {
    owner, lastAppliedHotChangeId: 1, markHotStateHydrated: false,
    study: { generation: 0, final: false, page: {
      version: 1, stack: [], cancellationsHaveMore: true, nextCancellationSequenceId: 97,
      cancellations: [{ actionId: repeat, kind: "practice_rating", sequenceId: 97 }],
    } },
  });
  await check();
  await applyHotSyncPage(workspaceId, [], {
    owner, lastAppliedHotChangeId: 2, markHotStateHydrated: false,
    study: { generation: (await loadStudyState(owner)).generation, final: true, page: {
      version: 1, stack: [], cancellationsHaveMore: false, nextCancellationSequenceId: 98,
      cancellations: [{ actionId: attemptId, kind: "practice_rating", sequenceId: 98 }],
    } },
  });
  await check();
});

it("bounds a cancellation gap and a known Undo together once the Practice prefix arrives", async () => {
  const tap = {
    kind: "practice_rating", card, filter: ALL_CARDS_REVIEW_FILTER, timeZone: time.timeZone, tappedAtMillis: Date.parse(at),
    rating: 1, sessionId: crypto.randomUUID(), delaySeconds: 30, shownEarly: false,
  } as const;
  const { entry } = await commitStudyAction(owner, tap);
  const answer = {
    workspaceId, cardId: card.cardId, sessionId: tap.sessionId, answeredAtClient: at, answeredAtServer: at,
    timeZone: time.timeZone, localDate: time.today, delaySeconds: 30, shownEarly: false, rating: tap.rating,
  };
  const { checkpoint } = await applyPracticeHistorySyncPage(owner, undefined, {
    practiceAnswers: [{ ...answer, attemptId: crypto.randomUUID(), practiceSequenceId: 9 }],
    nextPracticeSequenceId: 9, practiceHasMore: true,
  }, () => {});
  const marks = (cursor: number) => ({
    generatedAt: at,
    reviewHistoryWatermarks: ids.map((id) => ({
      workspaceId: id, reviewSequenceId: 0, cancellationSequenceId: id === workspaceId ? cursor : 0,
    })),
    practiceHistoryWatermarks: ids.map((id) => ({ workspaceId: id, practiceSequenceId: id === workspaceId ? 10 : 8 })),
  });
  storePersistedProgressSummary(key(buildProgressSummaryScopeKey(ids, time)), {
    ...marks(1), timeZone: time.timeZone, insights: null, practice: { answerCount: 8, distinctCardCount: 4 },
    summary: summaryLowerBoundFromActiveDates([shiftLocalDate(chart.from, -1), time.today], time.today),
  });
  storePersistedProgressSeries(key(buildProgressScopeKey(ids, chart)), {
    ...buildLocalFallbackSeries(chart, [], [time.today]), ...marks(2), practice: { answerCount: 1, distinctCardCount: 1 },
  });
  await commitStudyAction(owner, { kind: "undo", targetActionId: entry.actionId, tappedAtMillis: tap.tappedAtMillis + 1 });
  const check = async (distinctCardCount: number) => {
    const { summary, series } = await readReopenedProgress("screen");
    expect(summary.renderedSnapshot?.practice).toEqual({ answerCount: 6, distinctCardCount });
    expect(series.renderedSnapshot?.practice).toEqual({ answerCount: 0, distinctCardCount: 0 });
  };
  await check(2);
  await applyPracticeHistorySyncPage(owner, checkpoint, {
    practiceAnswers: [{ ...answer, attemptId: entry.actionId, practiceSequenceId: 10 }],
    nextPracticeSequenceId: 10, practiceHasMore: false,
  }, () => {});
  await check(3);
});

it("deduplicates cancelled repeats per card and distinguishes the period from lifetime", async () => {
  const dates = [shiftLocalDate(chart.from, -1), chart.from, chart.to];
  const practiceAnswers = dates.map((localDate, index) => ({
    workspaceId, cardId: card.cardId, attemptId: crypto.randomUUID(), sessionId: crypto.randomUUID(),
    answeredAtClient: localDate + "T09:00:00.000Z", answeredAtServer: at, timeZone: time.timeZone,
    localDate, delaySeconds: 30, shownEarly: false, rating: 3 as const, practiceSequenceId: index + 1,
  }));
  cachePracticeTotals(9, 8, 3);
  await applyPracticeHistorySyncPage(owner, undefined, {
    practiceAnswers, nextPracticeSequenceId: 3, practiceHasMore: false,
  }, () => {});
  for (const count of [1, 2, 3]) {
    const actionId = practiceAnswers[3 - count].attemptId;
    await applyHotSyncPage(workspaceId, [], {
      owner, lastAppliedHotChangeId: count, markHotStateHydrated: false,
      study: { generation: (await loadStudyState(owner)).generation, final: true, page: {
        version: 1, stack: [], cancellationsHaveMore: false, nextCancellationSequenceId: count,
        cancellations: [{ actionId, kind: "practice_rating", sequenceId: count }],
      } },
    });
    const { summary, series } = await readReopenedProgress("screen");
    expect(summary.renderedSnapshot?.practice).toEqual({ answerCount: 9 - count, distinctCardCount: count === 3 ? 3 : 4 });
    expect(series.renderedSnapshot?.practice).toEqual({ answerCount: Math.max(6, 8 - count), distinctCardCount: count === 1 ? 4 : 3 });
  }
});

it("reopens a newer summary than series, keeps pending ratings and backfills only inactive cancellations", async () => {
  const yesterday = shiftLocalDate(time.today, -1);
  const target = crypto.randomUUID();
  await putCard(inactive.workspaceId, card);
  await applyHotSyncPage(inactive.workspaceId, [], {
    owner: inactive, lastAppliedHotChangeId: 7, markHotStateHydrated: true,
  });
  await applyPracticeHistorySyncPage(inactive, undefined, {
    practiceAnswers: [{
      workspaceId: inactive.workspaceId, attemptId: target, cardId: card.cardId, sessionId: crypto.randomUUID(),
      answeredAtClient: new Date(Date.parse(at) - 86_400_000).toISOString(), answeredAtServer: at,
      timeZone: time.timeZone, localDate: yesterday, delaySeconds: 30, shownEarly: false, rating: 1, practiceSequenceId: 8,
    }],
    nextPracticeSequenceId: 8, practiceHasMore: false,
  }, () => {});
  const tap = { filter: ALL_CARDS_REVIEW_FILTER, card, sessionId: crypto.randomUUID(), delaySeconds: 30, tappedAtMillis: Date.parse(at) };
  await commitStudyAction(inactive, { ...tap, kind: "practice_later" });
  await commitStudyAction(owner, { ...tap, kind: "practice_rating", timeZone: time.timeZone, rating: 2, shownEarly: false });
  const practiceHistoryWatermarks = ids.map((id) => ({ workspaceId: id, practiceSequenceId: id === workspaceId ? 0 : 8 }));
  const marks = ids.map((id) => ({ workspaceId: id, reviewSequenceId: 0, cancellationSequenceId: id === workspaceId ? 0 : 12 }));
  storePersistedProgressSummary(key(buildProgressSummaryScopeKey(ids, time)), {
    timeZone: time.timeZone, generatedAt: at, reviewHistoryWatermarks: marks, insights: null,
    summary: summaryLowerBoundFromActiveDates([], time.today), practiceHistoryWatermarks,
    practice: { answerCount: 0, distinctCardCount: 0 },
  });
  storePersistedProgressSeries(key(buildProgressScopeKey(ids, chart)), {
    ...buildLocalFallbackSeries(chart, [], [yesterday]), generatedAt: "2026-03-10T08:00:00.000Z",
    reviewHistoryWatermarks: marks.map((mark) => ({ ...mark, cancellationSequenceId: 0 })),
    practiceHistoryWatermarks, practice: { answerCount: 1, distinctCardCount: 1 },
  });
  const before = await readReopenedProgress("screen");
  expect(before.summary.renderedSnapshot?.summary).toMatchObject({ activeReviewDays: 1, hasReviewedToday: true });
  expect(before.series.renderedSnapshot?.streakDays.filter((day) => day.state === "reviewed")).toEqual([
    { date: time.today, state: "reviewed" },
  ]);
  expect(before.summary.renderedSnapshot?.practice?.answerCount).toBe(1);
  expect(before.series.renderedSnapshot?.practiceDetailsReady).toBe(false);

  const session = resumeVerifiedBrowserSession(parseSessionInfoResponse(await createSessionResponse(null).json(), "GET /me"));
  const outbox = await listOutboxRecords(inactive.workspaceId);
  const stack = (await loadStudyState(inactive)).stack;
  const cursors: Array<number> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    expect(String(url)).toMatch(/workspace-2\/sync\/pull$/);
    const cursor = JSON.parse(String(init?.body)).study.afterCancellationSequenceId;
    cursors.push(cursor);
    const cancellation = cursor === 0
      ? { kind: "practice_later", sequenceId: 10, actionId: crypto.randomUUID() }
      : { kind: "practice_rating", sequenceId: 12, actionId: target };
    return createJsonResponse({
      changes: [], nextHotChangeId: 99, hasMore: false, reviewDeferralsIncluded: true,
      study: { version: 1, stack: [], cancellations: [cancellation], nextCancellationSequenceId: cancellation.sequenceId,
        cancellationsHaveMore: cursor === 0 },
    });
  });
  const signal = new AbortController().signal;
  await backfillPracticeHistory(session, owner.installationId, [{
    workspaceId: inactive.workspaceId, practiceSequenceId: 8, cancellationSequenceId: 12, signal,
  }], signal);
  expect(cursors).toEqual([0, 10]);
  expect(await loadWorkspaceSyncState(inactive.workspaceId)).toMatchObject({ lastAppliedHotChangeId: 7 });
  expect(await loadStudyState(inactive)).toMatchObject({ cursor: 12, stack });
  expect(await listOutboxRecords(inactive.workspaceId)).toEqual(outbox);
  const after = await readReopenedProgress("screen");
  expect(after.series.renderedSnapshot?.practiceDetailsReady).toBe(true);
  expect(after.series.renderedSnapshot?.practice?.answerCount).toBe(1);
  expect(after.summary.renderedSnapshot?.summary.activeReviewDays).toBe(1);
});

async function acknowledgeLegacyReview(instant: string, rating: 1 | 2) {
  const id = crypto.randomUUID();
  const review = buildReviewEvent(workspaceId, card.cardId, owner.installationId, rating, instant, undefined, id, id);
  await putReviewEvent(review);
  await putOutboxRecord({
    workspaceId, operationId: id, operation: buildReviewEventAppendOperation(review), createdAt: instant,
    reviewModeOwnerKey: `user:${owner.userId}`, reviewDispatched: true, attemptCount: 1, lastError: "",
  });
  await settleOutboxBatch(workspaceId, new Map([[id, null]]), owner, () => {});
  return review;
}

it("credits one reported day after a legacy Review acknowledgement while history is offline", async () => {
  const instant = "2026-03-08T12:00:00.000Z";
  const localDate = buildProgressDateContext(new Date(instant)).today;
  const serverDate = localDate === "2026-03-08" ? "2026-03-09" : "2026-03-08";
  await acknowledgeLegacyReview(instant, 2);
  const day = { date: serverDate, reviewCount: 1, againCount: 0, hardCount: 0, goodCount: 1, easyCount: 0 };
  storePersistedProgressSeries(key(buildProgressScopeKey(ids, chart)), {
    ...buildLocalFallbackSeries(chart, [day], [serverDate]), generatedAt: at,
    reviewHistoryWatermarks: [{ workspaceId, reviewSequenceId: 1, cancellationSequenceId: 0 }],
  });
  const screen = await readReopenedProgress("screen");
  expect(screen.series.renderedSnapshot?.dailyReviews.filter((point) => point.reviewCount)).toEqual([day]);
  expect(screen.series.renderedSnapshot?.streakDays.filter((point) => point.state === "reviewed")).toEqual([
    { date: serverDate, state: "reviewed" },
  ]);
  expect((await readReopenedProgress("badge")).summary.renderedSnapshot?.summary).toMatchObject({
    activeReviewDays: 1, lastReviewedOn: serverDate,
  });
});

const legacyTap = new Date(`${time.today}T00:30:00`).toISOString();
const yesterday = shiftLocalDate(time.today, -1);

it("reserves both confirmed ratings before matching a legacy Good on the badge and chart", async () => {
  await putWorkspaceSettings(workspaceId, {
    ...defaultWorkspaceSchedulerConfig, updatedAt: at, clientUpdatedAt: at,
    lastModifiedByReplicaId: owner.installationId, lastOperationId: "settings",
  });
  for (const rating of [1, 2] as const) {
    const next = { ...card, cardId: crypto.randomUUID() };
    await putCard(workspaceId, next);
    await commitStudyAction(owner, {
      kind: "review_rating", filter: ALL_CARDS_REVIEW_FILTER, card: next, rating, timeZone: time.timeZone,
      tappedAtMillis: Date.parse(legacyTap) - 3_600_000 + rating * 1000,
    });
  }
  const grades = await listOutboxRecords(workspaceId);
  await settleStudyBatch(owner, new Map(grades.map(({ operationId }) => [operationId, {
    operationId, entityId: operationId, entityType: "study_action", status: "applied", resultingHotChangeId: 1, error: null,
  }])), () => {});
  const day = { date: yesterday, reviewCount: 2, againCount: 0, hardCount: 1, goodCount: 1, easyCount: 0 };
  storePersistedProgressSeries(key(buildProgressScopeKey(ids, chart)), {
    ...buildLocalFallbackSeries(chart, [day], [yesterday]), generatedAt: at,
    reviewHistoryWatermarks: [{ workspaceId, reviewSequenceId: 2, cancellationSequenceId: 0 }],
  });
  let visited = 0;
  const bulkReads = vi.spyOn(IDBIndex.prototype, "getAll");
  const restore = beforeFakeIndexedDbCursorContinuation(({ source }) => {
    if (source instanceof IDBIndex && source.name === "personalReviewDay") visited++;
  });
  try {
    const badge = await loadLocalPracticeProgress(ids, owner, null, { reviewPeriod: chart, lifetime: undefined, period: undefined });
    expect(badge.reviews.map((row) => row.rating)).toEqual([1]);
    expect(visited).toBe(1);
    expect(bulkReads.mock.contexts.filter((index) => index.name === "personalReviewDay")).toHaveLength(0);
  } finally {
    bulkReads.mockRestore();
    restore();
  }
  await acknowledgeLegacyReview(legacyTap, 2);
  const screen = await readReopenedProgress("screen");
  expect(screen.series.renderedSnapshot?.dailyReviews.slice(-2)).toEqual([
    day, { ...day, date: time.today, reviewCount: 1, hardCount: 0 },
  ]);
  expect((await readReopenedProgress("badge")).summary.renderedSnapshot?.summary)
    .toMatchObject({ activeReviewDays: 2, hasReviewedToday: true });
});

it("reopens a mixed Review and Practice summary with only today active on both views", async () => {
  await acknowledgeLegacyReview(new Date(`${yesterday}T23:30:00`).toISOString(), 2);
  storePersistedProgressSummary(key(buildProgressSummaryScopeKey(ids, time)), {
    generatedAt: at, timeZone: time.timeZone, summary: summaryLowerBoundFromActiveDates([time.today], time.today),
    insights: {
      totalReviews: 1, bestDayBeforeToday: null, bestWeekBeforeToday: null,
      cardsMetLast7Days: 1, relearnedLast7Days: 0, secondsPerDueCard: null, studySecondsByDay: null,
    },
    practiceHistoryWatermarks: [{ workspaceId, practiceSequenceId: 1 }],
    practice: { answerCount: 1, distinctCardCount: 1 },
    reviewHistoryWatermarks: [{ workspaceId, reviewSequenceId: 1, cancellationSequenceId: 0 }],
  });
  const screen = await readReopenedProgress("screen");
  expect(screen.series.renderedSnapshot?.dailyReviews.filter((point) => point.reviewCount))
    .toMatchObject([{ date: time.today, goodCount: 1, reviewCount: 1 }]);
  expect((await readReopenedProgress("badge")).summary.renderedSnapshot?.summary)
    .toMatchObject({ activeReviewDays: 1, lastReviewedOn: time.today, hasReviewedToday: true });
});

it("uses the only reported Review date on reopen with a summary alone or an older series", async () => {
  const review = await acknowledgeLegacyReview(legacyTap, 2);
  const summary = {
    generatedAt: at, timeZone: time.timeZone, summary: summaryLowerBoundFromActiveDates([yesterday], time.today),
    insights: {
      totalReviews: 1, bestDayBeforeToday: { date: yesterday, reviewCount: 1 }, bestWeekBeforeToday: null,
      cardsMetLast7Days: 1, relearnedLast7Days: 0, secondsPerDueCard: null, studySecondsByDay: null,
    },
    practiceHistoryWatermarks: [{ workspaceId, practiceSequenceId: 0 }],
    practice: { answerCount: 0, distinctCardCount: 0 },
    reviewHistoryWatermarks: [{ workspaceId, reviewSequenceId: 1, cancellationSequenceId: 0 }],
  };
  const summaryKey = key(buildProgressSummaryScopeKey(ids, time));
  storePersistedProgressSummary(summaryKey, {
    ...summary, reviewHistoryWatermarks: [
      { workspaceId, reviewSequenceId: 0, cancellationSequenceId: 0 },
      { workspaceId: inactive.workspaceId, reviewSequenceId: 1, cancellationSequenceId: 0 },
    ],
  });
  expect((await readReopenedProgress("badge")).summary.renderedSnapshot?.summary)
    .toMatchObject({ activeReviewDays: 2, hasReviewedToday: true });
  storePersistedProgressSummary(summaryKey, summary);
  const checkDate = async () => {
    const screen = await readReopenedProgress("screen");
    expect(screen.series.renderedSnapshot?.dailyReviews.filter((point) => point.reviewCount))
      .toMatchObject([{ date: yesterday, goodCount: 1 }]);
    expect((await readReopenedProgress("badge")).summary.renderedSnapshot?.summary)
      .toMatchObject({ activeReviewDays: 1, lastReviewedOn: yesterday, hasReviewedToday: false });
  };
  await checkDate();
  storePersistedProgressSummary(summaryKey, {
    ...summary, practice: { answerCount: 1, distinctCardCount: 1 },
    practiceHistoryWatermarks: [{ workspaceId, practiceSequenceId: 1 }],
  });
  await checkDate();
  storePersistedProgressSummary(summaryKey, summary);
  storePersistedProgressSeries(key(buildProgressScopeKey(ids, chart)), {
    ...buildLocalFallbackSeries(chart, [], []), generatedAt: "2026-03-09T08:00:00.000Z",
    reviewHistoryWatermarks: [{ workspaceId, reviewSequenceId: 0, cancellationSequenceId: 0 }],
  });
  await checkDate();
  const day = { date: yesterday, reviewCount: 1, againCount: 0, hardCount: 0, goodCount: 1, easyCount: 0 };
  storePersistedProgressSeries(key(buildProgressScopeKey(ids, chart)), {
    ...buildLocalFallbackSeries(chart, [day], [yesterday]), generatedAt: "2026-03-09T08:00:00.000Z",
    reviewHistoryWatermarks: summary.reviewHistoryWatermarks,
  });
  storePersistedProgressSummary(summaryKey, {
    ...summary, reviewHistoryWatermarks: [{ workspaceId, reviewSequenceId: 1, cancellationSequenceId: 1 }],
  });
  await checkDate();
  await applyReviewHistorySyncPage(workspaceId, [{ ...review, reviewedTimeZone: time.timeZone }], {
    owner, lastAppliedReviewSequenceId: 2, markReviewHistoryHydrated: true,
  });
  expect((await readReopenedProgress("badge")).summary.renderedSnapshot?.summary)
    .toMatchObject({ activeReviewDays: 2, hasReviewedToday: true });
});

it.each([
  { rating: 1, reported: 1, through: 83 },
  { rating: 2, reported: 2, through: 82 },
] as const)("keeps a disjoint legacy grade on both views after acknowledgement through $through", async ({ rating, reported, through }) => {
  await applyReviewHistorySyncPage(workspaceId, [], {
    owner, lastAppliedReviewSequenceId: 81, markReviewHistoryHydrated: true,
  });
  await acknowledgeLegacyReview(legacyTap, 2);
  await acknowledgeLegacyReview(new Date(Date.parse(legacyTap) + 1000).toISOString(), rating);
  const day = { date: yesterday, reviewCount: reported, againCount: 0, hardCount: 0, goodCount: reported, easyCount: 0 };
  storePersistedProgressSeries(key(buildProgressScopeKey(ids, chart)), {
    ...buildLocalFallbackSeries(chart, [day], [yesterday]), generatedAt: at,
    reviewHistoryWatermarks: [{ workspaceId, reviewSequenceId: through, cancellationSequenceId: 0 }],
  });
  const screen = await readReopenedProgress("screen");
  expect(screen.series.renderedSnapshot?.dailyReviews.filter((point) => point.reviewCount)).toEqual([
    day, { ...day, date: time.today, reviewCount: 1, hardCount: Number(rating === 1), goodCount: Number(rating === 2) },
  ]);
  expect(screen.series.renderedSnapshot?.streakDays.slice(-2).map((day) => day.state)).toEqual(["reviewed", "reviewed"]);
  expect((await readReopenedProgress("badge")).summary.renderedSnapshot?.summary)
    .toMatchObject({ activeReviewDays: 2, hasReviewedToday: true });
});

it("retains a personal Review on a Practice Undo day without crediting a workspace member", async () => {
  const shared = buildReviewEvent(workspaceId, card.cardId, "other-replica", 3, at, time.timeZone, crypto.randomUUID(), crypto.randomUUID());
  await applyReviewHistorySyncPage(workspaceId, [shared], {
    owner, lastAppliedReviewSequenceId: 3, markReviewHistoryHydrated: true,
  });
  const tappedAtMillis = Date.parse(at);
  const rating = await commitStudyAction(owner, {
    kind: "practice_rating", filter: ALL_CARDS_REVIEW_FILTER, card, rating: 0, timeZone: time.timeZone, tappedAtMillis,
    sessionId: crypto.randomUUID(), shownEarly: false, delaySeconds: 30,
  });
  await commitStudyAction(owner, { kind: "undo", targetActionId: rating.entry.actionId, tappedAtMillis });
  const personal = { date: time.today, reviewCount: 1, againCount: 0, hardCount: 0, goodCount: 1, easyCount: 0 };
  storePersistedProgressSeries(key(buildProgressScopeKey(ids, chart)), {
    ...buildLocalFallbackSeries(chart, [personal], [time.today]), generatedAt: at,
    reviewHistoryWatermarks: [{ workspaceId, reviewSequenceId: 3, cancellationSequenceId: 0 }],
  });
  const progress = await readReopenedProgress("screen");
  expect(progress.summary.renderedSnapshot?.summary.hasReviewedToday).toBe(true);
  expect(progress.series.renderedSnapshot?.dailyReviews.at(-1)).toEqual(personal);
  expect(await loadLocalProgressDailyReviews(ids, chart)).toMatchObject([{ easyCount: 1 }]);
  expect((await loadLocalLeaderboardViewerCounts(ids, new Date(at))).all_time).toBe(0);
});

it("keeps Practice credit after a Review Undo and clears the badge after all twenty cancellations", async () => {
  const reviews = Array.from({ length: 10 }, () => {
    const id = crypto.randomUUID();
    return buildReviewEvent(workspaceId, card.cardId, "replica", 2, at, time.timeZone, id, id);
  });
  const practiceAnswers = Array.from({ length: 10 }, (_, index) => ({
    workspaceId, attemptId: crypto.randomUUID(), cardId: card.cardId, sessionId: crypto.randomUUID(),
    rating: 1 as const, answeredAtServer: at, answeredAtClient: at, localDate: time.today,
    practiceSequenceId: index + 1, timeZone: time.timeZone, shownEarly: false, delaySeconds: 30,
  }));
  await applyReviewHistorySyncPage(workspaceId, reviews, {
    owner, lastAppliedReviewSequenceId: 10, markReviewHistoryHydrated: true,
  });
  await applyPracticeHistorySyncPage(owner, undefined, {
    practiceAnswers, nextPracticeSequenceId: 10, practiceHasMore: false,
  }, () => {});
  const marks = [{ workspaceId, reviewSequenceId: 10, cancellationSequenceId: 0 }];
  const day = { date: time.today, reviewCount: 10, againCount: 0, hardCount: 0, goodCount: 10, easyCount: 0 };
  storePersistedProgressSeries(key(buildProgressScopeKey(ids, chart)), {
    ...buildLocalFallbackSeries(chart, [day], [time.today]), generatedAt: at, reviewHistoryWatermarks: marks,
  });
  storePersistedProgressSummary(key(buildProgressSummaryScopeKey(ids, time)), {
    timeZone: time.timeZone, generatedAt: at, reviewHistoryWatermarks: marks, insights: null,
    summary: summaryLowerBoundFromActiveDates([time.today], time.today),
  });
  const cancellations = reviews.map((review, index) => ({
    actionId: review.reviewEventId, kind: "review_rating" as const, sequenceId: index + 1,
  }));
  await applyHotSyncPage(workspaceId, [], {
    owner, lastAppliedHotChangeId: 1, markHotStateHydrated: false,
    study: { generation: 0, final: true, page: {
      version: 1, stack: [], cancellationsHaveMore: false, nextCancellationSequenceId: 1, cancellations: cancellations.slice(0, 1),
    } },
  });
  const viewer = { publicProfileId: "viewer", rank: 1, qualifiedReviewCount: 10 };
  const ranking = buildRenderedLeaderboard({
    source: "server", status: "ready", isApproximate: false, defaultWindowKey: "all_time",
    metric: { metricVersion: "qualified_reviews_v1", title: "Reviews", description: "" },
    windows: [{
      windowKey: "all_time", viewer: { ...viewer, displayName: "You" }, participantCount: 1, rows: [],
      snapshotId: "snapshot", snapshotGeneratedAt: at, asOfServerHour: at, nextRefreshAfter: at,
      rankingRows: [{ ...viewer, anonymousDisplayName: "You", kind: "viewer" }],
    }],
  }, await loadLocalLeaderboardViewerCounts(ids, new Date(at)), true);
  expect(ranking?.windows[0].viewer.qualifiedReviewCount).toBe(10);
  await applyHotSyncPage(workspaceId, [], {
    owner, lastAppliedHotChangeId: 2, markHotStateHydrated: false,
    study: { generation: 1, final: true, page: {
      version: 1, stack: [], cancellationsHaveMore: false, nextCancellationSequenceId: 10, cancellations: cancellations.slice(1),
    } },
  });
  expect(buildReviewProgressBadgeState((await readReopenedProgress("badge")).summary).hasReviewedToday).toBe(true);
  await applyHotSyncPage(workspaceId, [], {
    owner, lastAppliedHotChangeId: 3, markHotStateHydrated: false,
    study: { generation: 2, final: true, page: {
      version: 1, stack: [], cancellationsHaveMore: false, nextCancellationSequenceId: 20,
      cancellations: practiceAnswers.map(({ attemptId }, index) => ({
        actionId: attemptId, kind: "practice_rating", sequenceId: 11 + index,
      })),
    } },
  });
  const badge = buildReviewProgressBadgeState((await readReopenedProgress("badge")).summary);
  expect(badge).toMatchObject({ streakDays: 0, hasReviewedToday: false });
});

it("keeps other workspaces' cached grades and Practice totals across offline Undo", async () => {
  const personal = { date: time.today, reviewCount: 1, againCount: 0, hardCount: 0, goodCount: 1, easyCount: 0 };
  const reviewHistoryWatermarks = ids.map((id) => ({
    workspaceId: id, reviewSequenceId: id === workspaceId ? 0 : 4, cancellationSequenceId: 0,
  }));
  const practiceHistoryWatermarks = ids.map((id) => ({ workspaceId: id, practiceSequenceId: 0 }));
  const summary = {
    generatedAt: at, timeZone: time.timeZone, summary: summaryLowerBoundFromActiveDates([time.today], time.today),
    reviewHistoryWatermarks, insights: null, practiceHistoryWatermarks, practice: { answerCount: 0, distinctCardCount: 0 },
  };
  storePersistedProgressSummary(key(buildProgressSummaryScopeKey(ids, time)), summary);
  const tap = { filter: ALL_CARDS_REVIEW_FILTER, card, rating: 2, timeZone: time.timeZone, tappedAtMillis: Date.parse(at) } as const;
  const practice = await commitStudyAction(owner, {
    ...tap, kind: "practice_rating", sessionId: crypto.randomUUID(), shownEarly: false, delaySeconds: 30,
  });
  await commitStudyAction(owner, { kind: "undo", targetActionId: practice.entry.actionId, tappedAtMillis: tap.tappedAtMillis });
  expect(buildReviewProgressBadgeState((await readReopenedProgress("badge")).summary).hasReviewedToday).toBe(true);
  await putWorkspaceSettings(workspaceId, {
    ...defaultWorkspaceSchedulerConfig, updatedAt: at, clientUpdatedAt: at,
    lastModifiedByReplicaId: owner.installationId, lastOperationId: "settings",
  });
  const grade = await commitStudyAction(owner, { ...tap, kind: "review_rating" });
  await commitStudyAction(owner, { kind: "undo", targetActionId: grade.entry.actionId, tappedAtMillis: tap.tappedAtMillis });
  const totals = {
    reviewHistoryWatermarks, generatedAt: at, practice: { answerCount: 6, distinctCardCount: 3 },
    practiceHistoryWatermarks: [{ workspaceId, practiceSequenceId: 0 }, { workspaceId: inactive.workspaceId, practiceSequenceId: 9 }],
  };
  storePersistedProgressSummary(key(buildProgressSummaryScopeKey(ids, time)), { ...summary, ...totals });
  storePersistedProgressSeries(key(buildProgressScopeKey(ids, chart)), {
    ...buildLocalFallbackSeries(chart, [personal], [time.today]), ...totals,
  });
  const state = await readReopenedProgress("screen");
  expect(state.series.renderedSnapshot?.dailyReviews.at(-1)).toEqual(personal);
  expect(state.summary.renderedSnapshot?.practice).toEqual(totals.practice);
  expect(state.series.renderedSnapshot?.practice).toEqual(totals.practice);
  expect(buildReviewProgressBadgeState(state.summary).hasReviewedToday).toBe(true);
});

it("keeps offline Review and Practice credit on unchanged rankings across settlement and reopen", async () => {
  await putWorkspaceSettings(workspaceId, {
    ...defaultWorkspaceSchedulerConfig, updatedAt: at, clientUpdatedAt: at,
    lastModifiedByReplicaId: owner.installationId, lastOperationId: "settings",
  });
  const tap = { filter: ALL_CARDS_REVIEW_FILTER, card, timeZone: time.timeZone, tappedAtMillis: Date.parse(at) };
  const sessionId = crypto.randomUUID();
  const practice = await commitStudyAction(owner, {
    ...tap, kind: "practice_rating", rating: 0, sessionId, shownEarly: false, delaySeconds: 30,
  });
  const grade = await commitStudyAction(owner, { ...tap, kind: "review_rating", rating: 2 });
  const cutoff = "2026-03-10T10:00:00.000Z";
  const viewer = { publicProfileId: "viewer", rank: 1 };
  const snapshot = { snapshotId: "fixed", snapshotGeneratedAt: cutoff, nextRefreshAfter: cutoff, participantCount: 1 };
  let interrupted = false;
  const earlier = "2026-03-10T08:00:00.000Z";
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const path = new URL(String(url)).pathname;
    const report = {
      generatedAt: interrupted ? "2026-03-10T10:15:00.000Z" : earlier,
      reviewHistoryWatermarks: ids.map((id) => ({
        workspaceId: id, reviewSequenceId: interrupted && id === workspaceId ? 1 : 0,
        cancellationSequenceId: interrupted && id === workspaceId ? 3 : 0,
      })),
    };
    if (path.endsWith("/me")) return createSessionResponse(null);
    if (path.endsWith("/summary")) return createJsonResponse({
      ...report, timeZone: time.timeZone, summary: summaryLowerBoundFromActiveDates([], time.today),
    });
    if (path.endsWith("/series")) return createJsonResponse({ ...buildLocalFallbackSeries(chart, [], []), ...report });
    if (path.endsWith("/leaderboards/streak")) {
      const row = { ...viewer, streakDays: 0 };
      return createJsonResponse({
        ...snapshot, status: "ready", metric: { metricVersion: "streak_days_v1", title: "Days", description: "" },
        asOfUtcDate: time.today, viewer: { ...row, displayName: "You" }, rows: [],
        rankingRows: [{ ...row, anonymousDisplayName: "You", kind: "viewer" }],
      });
    }
    const row = { ...viewer, qualifiedReviewCount: 10 };
    return createJsonResponse({
      status: "ready", defaultWindowKey: "all_time", metric: { metricVersion: "qualified_reviews_v1", title: "Reviews", description: "" },
      windows: ["all_time", "last_24_hours"].map((windowKey) => ({
        ...snapshot, asOfServerHour: windowKey === "all_time" ? cutoff : earlier, windowKey,
        viewer: { ...row, displayName: "You" }, rows: [], rankingRows: [{ ...row, anonymousDisplayName: "You", kind: "viewer" }],
      })),
    });
  });
  const reopen = async (reviews: number, days: number) => readReopenedProgress("screen", async ({ check }) => {
    await check((state) => {
      expect(state.summary.serverBase?.generatedAt).toBe(interrupted ? "2026-03-10T10:15:00.000Z" : earlier);
      expect(state.leaderboard.localViewerCounts?.all_time).toBe(reviews);
      expect(state.leaderboard.renderedSnapshot?.windows[0].viewer.qualifiedReviewCount).toBe(10 + reviews);
      expect(state.streakLeaderboard.renderedSnapshot).toMatchObject({ snapshotId: "fixed", viewer: { streakDays: days } });
    });
  });
  await reopen(1, 1);
  const { batch } = await claimOutboxPushBatch(workspaceId, 10, new Set(), owner, {
    canClaimGuestDemoCleanup: false, canPushReviewModes: true,
  }, () => {});
  expect(batch).toHaveLength(2);
  await reopen(1, 1);
  const stack = [grade.entry, practice.entry];
  await settleStudyBatch(owner, new Map(stack.map(({ actionId }) => [actionId, {
    operationId: actionId, entityId: actionId, entityType: "study_action", status: "applied",
    resultingHotChangeId: actionId === grade.entry.actionId ? 1 : null, error: null,
  }])), () => {});
  await reopen(1, 1);
  await applyHotSyncPage(workspaceId, [], {
    owner, lastAppliedHotChangeId: 1, markHotStateHydrated: false,
    study: { generation: (await loadStudyState(owner)).generation, final: true, page: {
      version: 1, stack: [], cancellationsHaveMore: false, nextCancellationSequenceId: 0, cancellations: [],
    } },
  });
  expect(await listOutboxRecords(workspaceId)).toHaveLength(0);
  await reopen(1, 1);
  const received = "2026-03-10T10:10:00.000Z";
  const { actionId } = grade.entry;
  const event = buildReviewEvent(workspaceId, card.cardId, "replica", 2, at, time.timeZone, actionId, actionId);
  await applyReviewHistorySyncPage(workspaceId, [{ ...event, reviewedAtServer: received }], {
    owner, lastAppliedReviewSequenceId: 1, markReviewHistoryHydrated: true,
  });
  await applyPracticeHistorySyncPage(owner, undefined, {
    practiceAnswers: [{
      workspaceId, attemptId: practice.entry.actionId, cardId: card.cardId, sessionId, rating: 0,
      answeredAtClient: at, answeredAtServer: received, localDate: time.today, timeZone: time.timeZone,
      delaySeconds: 30, shownEarly: false, practiceSequenceId: 1,
    }],
    nextPracticeSequenceId: 1, practiceHasMore: false,
  }, () => {});
  await reopen(1, 1);
  const expires = Date.parse(earlier) + 86_400_000;
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: expires - 60_000 });
  try {
    await readReopenedProgress("leaderboard", async ({ check }) => {
      const checkRolling = (count: number) => check((state) => {
        expect(state.leaderboard.renderedSnapshot?.windows[1].viewer.qualifiedReviewCount).toBe(count);
        expect(state.leaderboard.renderedSnapshot?.windows[0].viewer.qualifiedReviewCount).toBe(11);
      });
      await checkRolling(11);
      const requests = vi.mocked(fetch).mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(expires - Date.now()); });
      await checkRolling(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(tap.tappedAtMillis + 86_400_000 - Date.now()); });
      await checkRolling(0);
      expect(fetch).toHaveBeenCalledTimes(requests);
    });
  } finally {
    vi.useRealTimers();
  }
  const windows = [
    { ...snapshot, windowKey: "last_24_hours", asOfServerHour: earlier },
    { ...snapshot, windowKey: "last_3_days", asOfServerHour: at },
    { ...snapshot, windowKey: "all_time", asOfServerHour: cutoff },
  ] as const;
  const counts = (elapsed: number) => loadLocalLeaderboardViewerCounts(ids, new Date(tap.tappedAtMillis + elapsed), windows, owner);
  expect(await counts(86_399_999)).toMatchObject({
    last_24_hours: 1, last_3_days: 1, all_time: 1,
    additions: { last_24_hours: { count: 1 }, last_3_days: { count: 0 }, all_time: { count: 1 } },
  });
  expect(await counts(86_400_000)).toMatchObject({
    last_24_hours: 0, last_3_days: 1, all_time: 1, additions: { last_24_hours: { count: 0 } },
  });
  const row = { ...viewer, qualifiedReviewCount: 10 };
  const ranking = {
    status: "ready", source: "server", isApproximate: false, defaultWindowKey: "last_24_hours",
    metric: { metricVersion: "qualified_reviews_v1", title: "Reviews", description: "" },
    windows: windows.map((window) => ({
      ...window, viewer: { ...row, displayName: "You" }, rows: [],
      rankingRows: [{ ...row, anonymousDisplayName: "You", kind: "viewer" as const }],
    })),
  } as const;
  const beforeExpiry = await counts(86_399_999);
  const projected = buildRenderedLeaderboard(ranking, beforeExpiry, true);
  expect(projected?.windows[0].viewer.qualifiedReviewCount).toBe(1);
  expect(projected?.windows[0].rankingRows[0].qualifiedReviewCount).toBe(1);
  expect(projected?.windows[2].viewer.qualifiedReviewCount).toBe(11);
  const regenerated = { ...ranking, windows: [{ ...ranking.windows[2], snapshotGeneratedAt: received,
    viewer: { ...row, displayName: "You", qualifiedReviewCount: 11 },
    rankingRows: [{ ...row, anonymousDisplayName: "You", kind: "viewer" as const, qualifiedReviewCount: 11 }],
  }] };
  expect(buildRenderedLeaderboard(regenerated, beforeExpiry, true)?.windows[0].viewer.qualifiedReviewCount).toBe(11);
  const refreshed = await loadLocalLeaderboardViewerCounts(ids, new Date(received), regenerated.windows, owner);
  expect(buildRenderedLeaderboard(regenerated, refreshed, true)?.windows[0].viewer.qualifiedReviewCount).toBe(11);

  await readReopenedProgress("leaderboard", async ({ check }) => {
    const checkViewer = (count: number) => check((state) => {
      expect(state.leaderboard.localViewerCounts?.all_time).toBe(count);
      expect(state.leaderboard.renderedSnapshot?.windows[0].viewer.qualifiedReviewCount).toBe(10 + count);
    });
    await checkViewer(1);
    const report = {
      timeZone: time.timeZone, generatedAt: received, insights: null,
      summary: summaryLowerBoundFromActiveDates([], time.today),
      reviewHistoryWatermarks: [{ workspaceId, reviewSequenceId: 1, cancellationSequenceId: 1 }],
    };
    const scope = buildProgressSummaryScopeKey(ids, time);
    const sibling = { ...report, reviewHistoryWatermarks: [{ ...report.reviewHistoryWatermarks[0], workspaceId: inactive.workspaceId }] };
    const reads = vi.spyOn(IDBObjectStore.prototype, "get");
    const scans = vi.spyOn(IDBIndex.prototype, "getAll");
    try {
      await act(async () => publishProgressHistory(JSON.stringify([owner.userId, owner.installationId, owner.userId]), key(scope), sibling));
      await check((state) => {
        expect(scans.mock.calls.flatMap(([range], i) => scans.mock.contexts[i].objectStore.name === "outbox"
          && range instanceof IDBKeyRange ? [range.lower[0]] : [])).toEqual([inactive.workspaceId]);
        expect(state.leaderboard.localViewerCounts?.all_time).toBe(1);
      });
      expect(reads.mock.contexts.filter((store) => store.name === "reviewEvents")).toHaveLength(0);
    } finally {
      reads.mockRestore();
      scans.mockRestore();
    }
    await act(async () => publishProgressHistory("other", scope + "::other", report));
    await checkViewer(1);
    await act(async () => {
      storePersistedProgressSummary(key(scope), report);
      publishProgressHistory(JSON.stringify([owner.userId, owner.installationId, owner.userId]), key(scope), report);
    });
    await checkViewer(0);
  });
  for (const [index, entry] of stack.entries()) {
    await applyHotSyncPage(workspaceId, [], {
      owner, lastAppliedHotChangeId: index + 2, markHotStateHydrated: false,
      study: { generation: (await loadStudyState(owner)).generation, final: true, page: {
        version: 1, stack: [], cancellationsHaveMore: false, nextCancellationSequenceId: index + 1,
        cancellations: [{ actionId: entry.actionId, kind: entry.payload.kind, sequenceId: index + 1 }],
      } },
    });
    await reopen(0, 1 - index);
  }
  await commitStudyAction(owner, {
    ...tap, kind: "practice_rating", rating: 1, sessionId: crypto.randomUUID(), shownEarly: false, delaySeconds: 30,
  });
  await claimOutboxPushBatch(workspaceId, 10, new Set(), owner, {
    canClaimGuestDemoCleanup: false, canPushReviewModes: true,
  }, () => {});
  interrupted = true;
  await reopen(0, 0);
});

it("keeps mounted additions through pruning, settlement and staggered expiries", { timeout: 30_000 }, async () => {
  await putWorkspaceSettings(workspaceId, {
    ...defaultWorkspaceSchedulerConfig, updatedAt: at, clientUpdatedAt: at,
    lastModifiedByReplicaId: owner.installationId, lastOperationId: "settings",
  });
  const grade = await commitStudyAction(owner, {
    kind: "review_rating", filter: ALL_CARDS_REVIEW_FILTER, card, rating: 2, timeZone: time.timeZone, tappedAtMillis: Date.parse(at),
  });
  const [record] = await listOutboxRecords(workspaceId);
  const backlog = Array.from({ length: 1_000 }, () => crypto.randomUUID());
  await closeDatabaseAfterWrite((database) => runReadwrite(database, ["outbox", "reviewEvents"], (transaction) => {
    for (const [index, actionId] of backlog.entries()) {
      const occurredAt = new Date(Date.parse(at) + (index + 1) * 1_000).toISOString();
      transaction.objectStore("outbox").add({
        ...record, createdAt: occurredAt, operationId: actionId, studyEntry: { ...grade.entry, actionId, occurredAt },
        operation: { ...record.operation, clientUpdatedAt: occurredAt, operationId: actionId, entityId: actionId },
      });
      transaction.objectStore("reviewEvents").add({
        ...buildReviewEvent(workspaceId, card.cardId, "replica", 2, occurredAt, time.timeZone, actionId, actionId), provisionalStudy: true,
      });
    }
    return null;
  }));
  const actions = [grade.entry.actionId, ...backlog];
  const read = (hour: number) => {
    const cutoff = new Date(Date.parse(at) + hour * 3_600_000);
    return loadLocalLeaderboardViewerCounts(ids, cutoff, [{
      windowKey: "all_time", snapshotId: String(hour), snapshotGeneratedAt: cutoff.toISOString(), asOfServerHour: cutoff.toISOString(),
    }], owner);
  };
  const checkBoth = async () => {
    for (const counts of await Promise.all([read(1), read(2)])) {
      expect(counts.all_time).toBe(actions.length);
      expect(counts.additions?.all_time?.count).toBe(actions.length);
    }
  };
  const cutoff = new Date(Date.parse(at) + 1_800_000).toISOString();
  const viewer = { publicProfileId: "viewer", rank: 1, qualifiedReviewCount: 10 };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/me")) return createSessionResponse(null);
    if (path.endsWith("/leaderboards/streak")) return createJsonResponse({
      status: "snapshot_unavailable", metric: { metricVersion: "streak_days_v1", title: "Days", description: "" },
    });
    return createJsonResponse({
      status: "ready", defaultWindowKey: "all_time", metric: { metricVersion: "qualified_reviews_v1", title: "Reviews", description: "" },
      windows: ["all_time", "last_24_hours"].map((windowKey) => ({
        windowKey, snapshotId: "0.5", snapshotGeneratedAt: cutoff, asOfServerHour: cutoff, nextRefreshAfter: cutoff, participantCount: 1,
        viewer: { ...viewer, displayName: "You" }, rows: [], rankingRows: [{ ...viewer, anonymousDisplayName: "You", kind: "viewer" }],
      })),
    });
  });
  const firstExpiry = Date.parse(at) + 86_400_000;
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: firstExpiry - 1_000 });
  try {
    await readReopenedProgress("leaderboard", async ({ render, check }) => {
      const checkCounts = (total: number, rolling: number) => check(({ leaderboard }) => {
        expect(leaderboard.errorMessage).toBe("");
        expect(leaderboard.renderedSnapshot?.windows.map((row) => row.viewer.qualifiedReviewCount)).toEqual([10 + total, 10 + rolling]);
        expect(leaderboard.localViewerCounts).toMatchObject({ last_24_hours: rolling, last_3_days: total, all_time: total });
      });
      const firstSettledExpiry = Math.ceil(actions.length / 2);
      const dispatchExpiry = Math.floor(firstSettledExpiry / 2);
      const checkExpiries = async (start: number, end: number) => {
        const reads = vi.spyOn(IDBObjectStore.prototype, "get");
        const scans = vi.spyOn(IDBIndex.prototype, "getAll");
        try {
          for (let expired = start; expired <= end; expired++) {
            await act(async () => { await vi.advanceTimersByTimeAsync(firstExpiry + (expired - 1) * 1_000 - Date.now()); });
            await checkCounts(actions.length, actions.length - expired);
            const refresh = expired === dispatchExpiry || expired === firstSettledExpiry;
            expect(reads.mock.contexts.filter((store) => store.name === "reviewEvents")).toHaveLength(refresh ? actions.length : 0);
            expect(scans.mock.contexts.filter((index) => index.objectStore.name === "outbox")).toHaveLength(refresh ? 1 : 0);
            reads.mockClear();
            scans.mockClear();
          }
        } finally {
          reads.mockRestore();
          scans.mockRestore();
        }
      };
      await checkCounts(actions.length, actions.length);
      const operation = buildCardUpsertOperation(card, undefined);
      await putOutboxRecord({ workspaceId, operationId: operation.operationId, operation, createdAt: at, attemptCount: 0, lastError: "" });
      await settleOutboxBatch(workspaceId, new Map([[operation.operationId, null]]), owner, () => {});
      await checkExpiries(1, dispatchExpiry - 1);
      await checkBoth();
      const { batch } = await claimOutboxPushBatch(workspaceId, 1, new Set(), owner, {
        canClaimGuestDemoCleanup: false, canPushReviewModes: true,
      }, () => {});
      expect(batch[0].operationId).toBe(grade.entry.actionId);
      await checkExpiries(dispatchExpiry, dispatchExpiry);
      const failures = new Map([[grade.entry.actionId, "Network unavailable"]]);
      await settleOutboxBatch(workspaceId, failures, owner, () => {});
      await settleOutboxBatch(workspaceId, failures, owner, () => {});
      await checkExpiries(dispatchExpiry + 1, firstSettledExpiry - 1);
      await Promise.all([read(3), read(4)]);
      await act(async () => {
        await settleStudyBatch(owner, new Map(actions.map((operationId, index) => [operationId, {
          operationId, entityId: operationId, entityType: "study_action", status: "applied", resultingHotChangeId: index + 1, error: null,
        }])), () => {});
        await applyHotSyncPage(workspaceId, [], {
          owner, lastAppliedHotChangeId: actions.length, markHotStateHydrated: false,
          study: { generation: (await loadStudyState(owner)).generation, final: true, page: {
            version: 1, stack: [], cancellationsHaveMore: false, nextCancellationSequenceId: 0, cancellations: [],
          } },
        });
        expect(await listOutboxRecords(workspaceId)).toHaveLength(0);
      });
      await checkBoth();
      expect((await read(0.5)).additions?.all_time?.count).toBe(0);
      expect((await read(5)).additions?.all_time?.count).toBe(0);
      await checkExpiries(firstSettledExpiry, actions.length);
      await act(async () => {
        await applyHotSyncPage(workspaceId, [], {
          owner, lastAppliedHotChangeId: actions.length + 1, markHotStateHydrated: false,
          study: { generation: (await loadStudyState(owner)).generation, final: true, page: {
            version: 1, stack: [], cancellationsHaveMore: false, nextCancellationSequenceId: 1,
            cancellations: [{ actionId: actions[0], kind: "review_rating", sequenceId: 1 }],
          } },
        });
      });
      await render(1, 0);
      await checkCounts(actions.length - 1, 0);
    });
  } finally {
    vi.useRealTimers();
  }
});

it("keeps two reported streak dates and a local day despite unrelated uncertain Practice", async () => {
  await putCard(inactive.workspaceId, card);
  const tap = {
    kind: "practice_rating", filter: ALL_CARDS_REVIEW_FILTER, card, rating: 1, timeZone: time.timeZone,
    sessionId: crypto.randomUUID(), shownEarly: false, delaySeconds: 30,
  } as const;
  await commitStudyAction(owner, { ...tap, tappedAtMillis: Date.parse(at) - 2 * 86_400_000 });
  await commitStudyAction(inactive, { ...tap, tappedAtMillis: Date.parse(at) - 3 * 86_400_000 });
  const dates = [shiftLocalDate(time.today, -1), time.today];
  const report = {
    generatedAt: at, timeZone: time.timeZone, reviewHistoryWatermarks: ids.map((id) => ({
      workspaceId: id, reviewSequenceId: 0, cancellationSequenceId: id === inactive.workspaceId ? 1 : 0,
    })),
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/me")) return createSessionResponse(null);
    if (path.endsWith("/summary")) return createJsonResponse({
      ...report, summary: summaryLowerBoundFromActiveDates([shiftLocalDate(chart.from, -1), ...dates], time.today),
    });
    if (path.endsWith("/series")) return createJsonResponse({ ...buildLocalFallbackSeries(chart, [], dates), ...report });
    if (path.endsWith("/leaderboards/streak")) {
      const row = { publicProfileId: "viewer", rank: 1, streakDays: 2 };
      return createJsonResponse({
        snapshotId: "fixed", snapshotGeneratedAt: at, nextRefreshAfter: at, participantCount: 1,
        status: "ready", metric: { metricVersion: "streak_days_v1", title: "Days", description: "" },
        asOfUtcDate: time.today, viewer: { ...row, displayName: "You" }, rows: [],
        rankingRows: [{ ...row, anonymousDisplayName: "You", kind: "viewer" }],
      });
    }
    return createJsonResponse({
      status: "snapshot_unavailable", defaultWindowKey: "all_time", windows: [],
      metric: { metricVersion: "qualified_reviews_v1", title: "Reviews", description: "" },
    });
  });
  await readReopenedProgress("screen", async ({ check }) => {
    await check((state) => {
      expect(state.leaderboard.errorMessage).toBe("");
      expect(state.summary.serverBase?.summary).toMatchObject({ currentStreakDays: 2, activeReviewDays: 3 });
      expect(state.summary.renderedSnapshot?.localPractice?.activeDates).toContain(shiftLocalDate(time.today, -3));
      expect(state.streakLeaderboard.renderedSnapshot).toMatchObject({ snapshotId: "fixed", viewer: { streakDays: 3 } });
    });
  });
});

it("keeps verified personal additions through settlement and replaces stale reports and rankings in place", async () => {
  await putWorkspaceSettings(workspaceId, {
    ...defaultWorkspaceSchedulerConfig, updatedAt: at, clientUpdatedAt: at,
    lastModifiedByReplicaId: owner.installationId, lastOperationId: "settings",
  });
  const grade = await commitStudyAction(owner, {
    kind: "review_rating", filter: ALL_CARDS_REVIEW_FILTER, card, rating: 3, timeZone: time.timeZone, tappedAtMillis: Date.parse(at),
  });
  const { actionId } = grade.entry;
  await putCard(inactive.workspaceId, card);
  const olderTap = Date.parse(at) - 2 * 86_400_000;
  const uncertain = await commitStudyAction(inactive, {
    kind: "practice_rating", filter: ALL_CARDS_REVIEW_FILTER, card, rating: 1, timeZone: time.timeZone,
    tappedAtMillis: olderTap, sessionId: crypto.randomUUID(), shownEarly: false, delaySeconds: 30,
  });
  const earlier = "2026-03-10T08:00:00.000Z";
  const later = "2026-03-10T10:00:00.000Z";
  const dates = [shiftLocalDate(time.today, -1), time.today];
  const viewer = { publicProfileId: "viewer", rank: 1 };
  let version = -2;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const path = new URL(String(url)).pathname;
    const generatedAt = version >= 2 ? later : earlier;
    const reviewHistoryWatermarks = ids.map((id) => ({
      workspaceId: id, reviewSequenceId: id === workspaceId ? (version >= 2 ? 6 : 5) : 0,
      cancellationSequenceId: id === inactive.workspaceId || version === 3 ? 1 : 0,
    }));
    if (path.endsWith("/me")) return createSessionResponse(null);
    if (path.endsWith("/summary")) {
      if (version === 1 || version === -1) return new Response("refresh unavailable", { status: 400 });
      return createJsonResponse({
        generatedAt, timeZone: time.timeZone, reviewHistoryWatermarks,
        summary: summaryLowerBoundFromActiveDates(version < 0 ? dates.slice(0, 1) : version >= 2 ? [time.today] : dates, time.today),
      });
    }
    if (path.endsWith("/series")) {
      const day = { date: time.today, reviewCount: version === 2 ? 2 : 1, againCount: 0, hardCount: 0,
        goodCount: 1, easyCount: version === 2 ? 1 : 0 };
      const series = version < 0
        ? buildLocalFallbackSeries(chart, [], dates.slice(0, 1))
        : buildLocalFallbackSeries(chart, [day], [time.today]);
      return createJsonResponse({ ...series, generatedAt, reviewHistoryWatermarks });
    }
    const snapshot = {
      snapshotId: String(version), snapshotGeneratedAt: version === -2 ? "2026-03-10T08:30:00.000Z" : version === 0 ? earlier : later,
      nextRefreshAfter: later, participantCount: 1,
    };
    if (path.endsWith("/leaderboards/streak")) {
      const row = { ...viewer, streakDays: version === 0 ? 2 : 1 };
      return createJsonResponse({
        ...snapshot, status: "ready", metric: { metricVersion: "streak_days_v1", title: "Days", description: "" },
        asOfUtcDate: time.today, viewer: { ...row, displayName: "You" }, rows: [],
        rankingRows: [{ ...row, anonymousDisplayName: "You", kind: "viewer" }],
      });
    }
    expect(path).toMatch(/\/leaderboard$/);
    const row = { ...viewer, qualifiedReviewCount: version === 2 ? 11 : 10 };
    return createJsonResponse({
      status: "ready", defaultWindowKey: "all_time", metric: { metricVersion: "qualified_reviews_v1", title: "Reviews", description: "" },
      windows: [{ ...snapshot, asOfServerHour: generatedAt, windowKey: "all_time", viewer: { ...row, displayName: "You" },
        rows: [], rankingRows: [{ ...row, anonymousDisplayName: "You", kind: "viewer" }] }],
    });
  });
  await readReopenedProgress("screen", async ({ render, check }) => {
    const counts = (state: ProgressSourceState) => {
      expect(state.leaderboard.errorMessage).toBe("");
      expect(state.streakLeaderboard.errorMessage).toBe("");
      expect(state.leaderboard.renderedSnapshot?.windows[0].viewer.qualifiedReviewCount).toBe(11);
      expect(state.series.renderedSnapshot?.dailyReviews.at(-1)).toMatchObject({ reviewCount: 2, goodCount: 1, easyCount: 1 });
    };
    await check((state) => {
      expect(state.summary.serverBase?.summary.hasReviewedToday).toBe(false);
      expect(state.summary.renderedSnapshot?.localPractice?.activeDates).toContain(shiftLocalDate(time.today, -2));
      expect(state.streakLeaderboard.serverBase).toMatchObject({ viewer: { streakDays: 1 } });
      expect(state.streakLeaderboard.renderedSnapshot).toMatchObject({ viewer: { streakDays: 2 } });
    });
    await act(async () => {
      const attemptId = uncertain.entry.actionId;
      await settleStudyBatch(inactive, new Map([[attemptId, {
        operationId: attemptId, entityId: attemptId, entityType: "study_action", status: "rejected",
        resultingHotChangeId: null, error: "inactive",
      }]]), () => {});
      await settleStudyBatch(owner, new Map([[actionId, {
        operationId: actionId, entityId: actionId, entityType: "study_action", status: "applied", resultingHotChangeId: 1, error: null,
      }]]), () => {});
    });
    await render(1, 0);
    await check((state) => {
      expect(state.summary.hasPendingLocalReviews).toBe(false);
      expect(state.streakLeaderboard.renderedSnapshot).toMatchObject({ snapshotId: "-2", viewer: { streakDays: 2 } });
    });
    version = -1;
    await render(1, 10);
    await check((state) => {
      expect(state.summary.errorMessage).not.toBe("");
      expect(state.summary.serverBase?.summary.hasReviewedToday).toBe(false);
      expect(state.streakLeaderboard.renderedSnapshot).toMatchObject({ snapshotId: "-1", viewer: { streakDays: 1 } });
    });
    version = 0;
    await render(1, version + 1);
    await check((state) => {
      counts(state);
      expect(state.summary.serverBase?.summary.currentStreakDays).toBe(2);
      expect(state.summary.hasPendingLocalReviews).toBe(false);
    });
    await act(async () => {
      await applyHotSyncPage(workspaceId, [], {
        owner, lastAppliedHotChangeId: 1, markHotStateHydrated: false,
        study: { generation: (await loadStudyState(owner)).generation, final: true, page: {
          version: 1, stack: [grade.entry], cancellationsHaveMore: false, nextCancellationSequenceId: 0, cancellations: [],
        } },
      });
    });
    version = 1;
    await render(1, version + 1);
    await check((state) => {
      counts(state);
      expect(state.summary.hasPendingLocalReviews).toBe(false);
      expect(state.summary.errorMessage).not.toBe("");
      expect(state.summary.serverBase?.summary.currentStreakDays).toBe(2);
      expect(state.streakLeaderboard.renderedSnapshot).toMatchObject({ snapshotId: "1", viewer: { streakDays: 1 } });
    });
    version = 2;
    await render(2, version + 1);
    await check((state) => {
      counts(state);
      expect(state.summary.errorMessage).toBe("");
      expect(state.summary.renderedSnapshot?.summary.currentStreakDays).toBe(1);
      expect(state.series.serverBase?.generatedAt).toBe(later);
      expect(state.leaderboard.serverBase?.windows[0].asOfServerHour).toBe(later);
    });
    await act(async () => {
      await applyHotSyncPage(workspaceId, [], {
        owner, lastAppliedHotChangeId: 2, markHotStateHydrated: false,
        study: { generation: (await loadStudyState(owner)).generation, final: true, page: {
          version: 1, stack: [], cancellationsHaveMore: false, nextCancellationSequenceId: 1,
          cancellations: [{ actionId, kind: "review_rating", sequenceId: 1 }],
        } },
      });
    });
    await render(3, version + 1);
    await check((state) => {
      expect(state.series.renderedSnapshot?.dailyReviews.at(-1)).toMatchObject({ reviewCount: 1, goodCount: 1, easyCount: 0 });
      expect(state.leaderboard.renderedSnapshot?.windows[0].viewer.qualifiedReviewCount).toBe(11);
    });
    version = 3;
    await render(3, version + 1);
    await check((state) => {
      expect(state.series.renderedSnapshot?.source).toBe("server");
      expect(state.series.renderedSnapshot?.reviewHistoryWatermarks[0].cancellationSequenceId).toBe(1);
      expect(state.series.renderedSnapshot?.dailyReviews.at(-1)).toMatchObject({ reviewCount: 1, goodCount: 1, easyCount: 0 });
      expect(state.leaderboard.renderedSnapshot?.windows[0].viewer.qualifiedReviewCount).toBe(10);
      expect(buildReviewProgressBadgeState(state.summary).hasReviewedToday).toBe(true);
    });
  });
});

it("continues a superseded cancellation backfill after another tab drains hot pages", async () => {
  const session = resumeVerifiedBrowserSession(parseSessionInfoResponse(await createSessionResponse(null).json(), "GET /me"));
  const signal = new AbortController().signal;
  const remote = {
    ...inactive, signal, syncRunId: "active", hasFailed: () => false, isOnlyWorkspaceForUser: false,
    requireWorkspaceSyncNotDiscarded: () => {}, publishWorkspaceSettings: () => {},
    publishCommittedHotChanges: async () => {}, refreshWorkspaceView: async () => {},
    indexedDbOpenRecoveryState: {
      signal, hasFailed: () => false, isFailed: false, markFailed: () => "not_recovery" as const, throwIfFailed: () => {},
    },
  };
  const cancellations = [1, 2, 3, 4, 5].map((sequenceId) => ({ kind: "review_rating", actionId: crypto.randomUUID(), sequenceId }));
  const requests: Array<string> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const { study, afterHotChangeId } = JSON.parse(String(init?.body));
    const cursor = study.afterCancellationSequenceId;
    const background = afterHotChangeId === Number.MAX_SAFE_INTEGER;
    const second = String(url).includes("/workspace-3/");
    requests.push(`${second ? "next" : background ? "backfill" : "hot"}:${cursor}`);
    if (background && !second && cursor === 0) await pullHotChanges(remote);
    if (!background && (cursor === 3 || cursor === 4)) {
      await backfillPracticeHistory(session, owner.installationId, [{
        workspaceId: inactive.workspaceId, practiceSequenceId: 0, cancellationSequenceId: cursor + 1, signal,
      }], signal);
    }
    const cancellation = cancellations[cursor];
    return createJsonResponse({
      changes: [], nextHotChangeId: background ? 99 : 7, hasMore: false, reviewDeferralsIncluded: false,
      study: { version: 1, stack: [], cancellations: cancellation ? [cancellation] : [], nextCancellationSequenceId: cancellation?.sequenceId ?? cursor,
        cancellationsHaveMore: !second && cursor < (background ? 2 : 1) },
    });
  });
  await backfillPracticeHistory(session, owner.installationId, [
    { workspaceId: inactive.workspaceId, practiceSequenceId: 0, cancellationSequenceId: 3, signal },
    { workspaceId: "workspace-3", practiceSequenceId: 0, cancellationSequenceId: 1, signal },
  ], signal);
  expect(requests).toEqual(["backfill:0", "hot:0", "hot:1", "backfill:2", "next:0"]);
  expect((await loadStudyState(inactive)).cursor).toBe(3);
  // jsdom has no Web Locks. Let two background commits win in succession.
  requests.length = 0;
  await pullHotChanges(remote);
  expect(requests).toEqual(["hot:3", "backfill:3", "hot:4", "backfill:4", "hot:5"]);
  expect((await loadStudyState(inactive)).cursor).toBe(5);
  expect((await loadWorkspaceSyncState(inactive.workspaceId))?.lastAppliedHotChangeId).toBe(7);
});

it("excludes cancelled answers sequenced after a nonempty personal report", async () => {
  const reviewId = crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  const marks = {
    generatedAt: at, reviewHistoryWatermarks: [{ workspaceId, reviewSequenceId: 5, cancellationSequenceId: 0 }],
    practiceHistoryWatermarks: [{ workspaceId, practiceSequenceId: 6 }, { workspaceId: inactive.workspaceId, practiceSequenceId: 9 }],
    practice: { answerCount: 2, distinctCardCount: 2 },
  };
  const day = { date: time.today, reviewCount: 1, againCount: 0, hardCount: 0, goodCount: 1, easyCount: 0 };
  storePersistedProgressSeries(key(buildProgressScopeKey(ids, chart)), {
    ...buildLocalFallbackSeries(chart, [day], [time.today]), ...marks,
  });
  const review = buildReviewEvent(workspaceId, card.cardId, "replica", 2, at, time.timeZone, reviewId, reviewId);
  const earlier = { ...review, reviewEventId: crypto.randomUUID() };
  const last = { ...review, reviewEventId: crypto.randomUUID() };
  for (const [cursor, events] of [[5, [review, last]], [0, [earlier, review, last]]] as const) {
    await applyReviewHistorySyncPage(workspaceId, events, {
      owner, afterReviewSequenceId: cursor, lastAppliedReviewSequenceId: 10, markReviewHistoryHydrated: true,
    });
  }
  await applyPracticeHistorySyncPage(owner, undefined, {
    practiceAnswers: [6, 14].map((practiceSequenceId) => ({
      workspaceId, attemptId: practiceSequenceId === 6 ? crypto.randomUUID() : attemptId,
      cardId: card.cardId, sessionId: crypto.randomUUID(), answeredAtClient: at, answeredAtServer: at,
      timeZone: time.timeZone, localDate: time.today, delaySeconds: 30, shownEarly: false, rating: 1 as const, practiceSequenceId,
    })),
    nextPracticeSequenceId: 14, practiceHasMore: false,
  }, () => {});
  await applyHotSyncPage(workspaceId, [], {
    owner, lastAppliedHotChangeId: 1, markHotStateHydrated: false,
    study: { generation: 0, final: true, page: {
      version: 1, stack: [], cancellationsHaveMore: false, nextCancellationSequenceId: 2,
      cancellations: [
        { actionId: reviewId, kind: "review_rating", sequenceId: 1 },
        { actionId: attemptId, kind: "practice_rating", sequenceId: 2 },
      ],
    } },
  });
  const state = await readReopenedProgress("screen");
  expect(state.series.renderedSnapshot?.dailyReviews.at(-1)).toEqual(day);
  expect(state.series.renderedSnapshot?.practice).toEqual(marks.practice);
  expect(state.summary.renderedSnapshot?.practice).toEqual(marks.practice);
});

it("retains scoped confirmed grades across eviction, rejected Undo, expiry and replication", async () => {
  await putWorkspaceSettings(workspaceId, {
    ...defaultWorkspaceSchedulerConfig, updatedAt: at, clientUpdatedAt: at,
    lastModifiedByReplicaId: owner.installationId, lastOperationId: "settings",
  });
  const tappedAtMillis = Date.parse(at);
  const filter = ALL_CARDS_REVIEW_FILTER;
  for (let index = 0; index < 21; index++) {
    const next = { ...card, cardId: crypto.randomUUID() };
    await putCard(workspaceId, next);
    await commitStudyAction(owner, { kind: "review_rating", filter, card: next, rating: 2, timeZone: time.timeZone, tappedAtMillis });
  }
  const grades = await listOutboxRecords(workspaceId);
  await settleStudyBatch(owner, new Map(grades.map(({ operationId }) => [operationId, {
    operationId, entityId: operationId, entityType: "study_action", status: "applied", resultingHotChangeId: 1, error: null,
  }])), () => {});
  const hot = async (stack: Awaited<ReturnType<typeof loadStudyState>>["stack"]) => {
    await applyHotSyncPage(workspaceId, [], {
      owner, lastAppliedHotChangeId: 1, markHotStateHydrated: false,
      study: { generation: (await loadStudyState(owner)).generation, final: true, page: {
        version: 1, stack: [...stack], cancellationsHaveMore: false, nextCancellationSequenceId: 0, cancellations: [],
      } },
    });
  };
  const daily = () => loadLocalProgressDailyReviews([workspaceId], chart);
  expect(await daily()).toMatchObject([{ goodCount: 21 }]);
  const stack = (await loadStudyState(owner)).stack;
  expect(stack).toHaveLength(20);
  await hot(stack);
  expect(await listOutboxRecords(workspaceId)).toHaveLength(0);
  const count = mountedReviewCount(ids);
  const later = await commitStudyAction(owner, { kind: "review_later", filter, card, delaySeconds: 60, tappedAtMillis });
  expect(await count()).toBe(21);
  await commitStudyAction(owner, { kind: "undo", targetActionId: later.entry.actionId, tappedAtMillis });
  expect(await count()).toBe(21);
  await commitStudyAction(owner, { kind: "undo", targetActionId: stack[0].actionId, tappedAtMillis });
  expect(await count()).toBe(20);
  const undo = (await listOutboxRecords(workspaceId)).find((row) => row.operation.entityId === stack[0].actionId);
  if (!undo) throw new Error("Missing grade Undo");
  await settleStudyBatch(owner, new Map([[undo.operationId, {
    operationId: undo.operationId, entityId: stack[0].actionId, entityType: "study_undo",
    status: "rejected", resultingHotChangeId: null, error: "expired",
  }]]), () => {});
  expect(await count()).toBe(21);
  await applyHotSyncPage(workspaceId, [], {
    owner, lastAppliedHotChangeId: 2, markHotStateHydrated: true, bootstrapStudyGeneration: (await loadStudyState(owner)).generation,
  });
  const remote = { ...stack[0], actionId: crypto.randomUUID() };
  await hot([remote]);
  await hot([]);
  expect(await count()).toBe(22);
  const events = (await loadReviewEventsForSql(workspaceId)).map((event) => parseReviewEvent(event, "history", "reviewEvents"));
  expect(events).toHaveLength(21);
  events.push(buildReviewEvent(workspaceId, remote.payload.cardId, "remote", 2, at, time.timeZone, remote.actionId, remote.actionId));
  await applyReviewHistorySyncPage(workspaceId, events, {
    owner, lastAppliedReviewSequenceId: 22, markReviewHistoryHydrated: true,
  });
  expect(await count()).toBe(22);
  expect(await daily()).toMatchObject([{ goodCount: 22 }]);
  await applyHotSyncPage(workspaceId, [], {
    owner, lastAppliedHotChangeId: 3, markHotStateHydrated: false,
    study: { generation: (await loadStudyState(owner)).generation, final: true, page: {
      version: 1, stack: [], cancellationsHaveMore: false, nextCancellationSequenceId: 1,
      cancellations: [{ actionId: remote.actionId, kind: "review_rating", sequenceId: 1 }],
    } },
  });
  expect(await count()).toBe(21);
  expect((await readReopenedProgress("screen")).series.renderedSnapshot?.dailyReviews.at(-1)?.goodCount).toBe(21);
  const interrupted = await loadLocalPracticeProgress(ids, owner, chart, {
    coverage: [{ workspaceId, oldest: 1, latest: 2 }], lifetime: undefined, period: undefined,
  });
  expect(interrupted.reviews).toEqual([]);
  const settings = await loadCloudSettings(owner);
  if (!settings) throw new Error("Missing cloud settings");
  expect(await daily()).toMatchObject([{ goodCount: 21 }]);
  await putCloudSettings({ ...settings, linkedUserId: "other" });
  expect(await daily()).toMatchObject([{ goodCount: 22 }]);
  expect(await count()).toBe(0);
  expect((await loadLocalPracticeProgress(ids, { ...owner, userId: "other" }, chart)).reviews).toEqual([]);
  await expect(loadLocalPracticeProgress(ids, owner, chart)).rejects.toThrow(/ownership/);
  await putCloudSettings(settings);
  expect(await daily()).toMatchObject([{ goodCount: 21 }]);
  expect(await count()).toBe(21);
});

it("reopens after interrupted cancellation sync without restoring a dispatched grade or hiding an unsent one", async () => {
  const { workspaceId } = inactive;
  await putCard(workspaceId, card);
  await putWorkspaceSettings(workspaceId, {
    ...defaultWorkspaceSchedulerConfig, updatedAt: at, clientUpdatedAt: at,
    lastModifiedByReplicaId: owner.installationId, lastOperationId: "settings",
  });
  const tap = { kind: "review_rating", filter: ALL_CARDS_REVIEW_FILTER, rating: 2, timeZone: time.timeZone, tappedAtMillis: Date.parse(at) } as const;
  const grade = await commitStudyAction(inactive, { ...tap, card });
  const { batch } = await claimOutboxPushBatch(workspaceId, 10, new Set(), inactive, {
    canClaimGuestDemoCleanup: false, canPushReviewModes: true,
  }, () => {});
  expect(batch[0].operationId).toBe(grade.entry.actionId);
  const reviewHistoryWatermarks = [{ workspaceId, reviewSequenceId: 1, cancellationSequenceId: 2 }];
  storePersistedProgressSummary(key(buildProgressSummaryScopeKey(ids, time)), {
    timeZone: time.timeZone, generatedAt: at, reviewHistoryWatermarks, insights: null,
    summary: summaryLowerBoundFromActiveDates([], time.today),
  });
  storePersistedProgressSeries(key(buildProgressScopeKey(ids, chart)), {
    ...buildLocalFallbackSeries(chart, [], []), generatedAt: at, reviewHistoryWatermarks,
  });
  const session = resumeVerifiedBrowserSession(parseSessionInfoResponse(await createSessionResponse(null).json(), "GET /me"));
  const signal = new AbortController().signal;
  const backfill = () => backfillPracticeHistory(session, owner.installationId, [{
    workspaceId, practiceSequenceId: 0, cancellationSequenceId: 2, signal,
  }], signal);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    const cursor = JSON.parse(String(init?.body)).study.afterCancellationSequenceId;
    if (cursor === 1) return new Response("interrupted", { status: 400 });
    return createJsonResponse({
      changes: [], nextHotChangeId: 1, hasMore: false, reviewDeferralsIncluded: false,
      study: { version: 1, stack: [], cancellationsHaveMore: true, nextCancellationSequenceId: 1,
        cancellations: [{ kind: "practice_later", sequenceId: 1, actionId: crypto.randomUUID() }] },
    });
  });
  await expect(backfill()).rejects.toThrow(/interrupted/);
  expect((await loadStudyState(inactive)).cursor).toBe(1);
  const check = async (count: number) => {
    const screen = await readReopenedProgress("screen");
    const coverage = [{ workspaceId, oldest: 2, latest: 2 }];
    expect((await loadLocalLeaderboardViewerCounts(ids, new Date(at), undefined, owner, coverage)).all_time).toBe(count);
    expect(screen.series.renderedSnapshot?.dailyReviews.at(-1)?.reviewCount).toBe(count);
    expect(screen.series.renderedSnapshot?.streakDays.filter((day) => day.state === "reviewed")).toHaveLength(count);
    expect(screen.summary.localFallbackActiveDates).toEqual(count === 1 ? [time.today] : []);
    expect(screen.summary.hasPendingLocalReviews).toBe(count === 1);
    expect(screen.summary.renderedSnapshot?.summary.activeReviewDays).toBe(count);
    expect(buildReviewProgressBadgeState((await readReopenedProgress("badge")).summary))
      .toMatchObject({ streakDays: count, hasReviewedToday: count === 1 });
  };
  await check(0);
  const next = { ...card, cardId: crypto.randomUUID() };
  await putCard(workspaceId, next);
  await commitStudyAction(inactive, { ...tap, card: next });
  await check(1);
  vi.mocked(globalThis.fetch).mockResolvedValueOnce(createJsonResponse({
    changes: [], nextHotChangeId: 1, hasMore: false, reviewDeferralsIncluded: false,
    study: { version: 1, stack: [], cancellationsHaveMore: false, nextCancellationSequenceId: 2,
      cancellations: [{ kind: "review_rating", sequenceId: 2, actionId: grade.entry.actionId }] },
  }));
  await backfill();
  await check(1);
});

it("merges a lost push reply with a fresh report and adds a separate unsent grade", async () => {
  await putWorkspaceSettings(workspaceId, {
    ...defaultWorkspaceSchedulerConfig, updatedAt: at, clientUpdatedAt: at,
    lastModifiedByReplicaId: owner.installationId, lastOperationId: "settings",
  });
  const tap = { kind: "review_rating", filter: ALL_CARDS_REVIEW_FILTER, rating: 2, timeZone: time.timeZone, tappedAtMillis: Date.parse(at) } as const;
  const grade = await commitStudyAction(owner, { ...tap, card });
  let previous: MountedLeaderboardEvidence | undefined;
  const ranking = async (snapshotId: string, latest: number) => {
    const counts = await loadLocalLeaderboardViewerCounts(ids, new Date(at), [{
      windowKey: "all_time", snapshotId, snapshotGeneratedAt: at, asOfServerHour: at,
    }], owner, [{ workspaceId, oldest: latest, latest }], { revision: "mounted", previous });
    previous = counts.evidence;
    return counts;
  };
  expect(await ranking("old", 1)).toMatchObject({ all_time: 1, additions: { all_time: { count: 1 } } });
  const { batch } = await claimOutboxPushBatch(workspaceId, 10, new Set(), owner, {
    canClaimGuestDemoCleanup: false, canPushReviewModes: true,
  }, () => {});
  expect(batch[0].operationId).toBe(grade.entry.actionId);
  expect(await ranking("old", 1)).toMatchObject({ all_time: 0, additions: { all_time: { count: 0 } } });
  expect(await ranking("old", 0)).toMatchObject({ all_time: 1, additions: { all_time: { count: 1 } } });
  expect(await ranking("new", 0)).toMatchObject({ all_time: 1, additions: { all_time: { count: 0 } } });
  const next = { ...card, cardId: crypto.randomUUID() };
  await putCard(workspaceId, next);
  const unsent = await commitStudyAction(owner, { ...tap, card: next });
  expect(await ranking("new", 0)).toMatchObject({ all_time: 2, additions: { all_time: { count: 1 } } });
  const day = { date: time.today, reviewCount: 1, againCount: 0, hardCount: 0, goodCount: 1, easyCount: 0 };
  const report = (reviewSequenceId: number) => storePersistedProgressSeries(key(buildProgressScopeKey(ids, chart)), {
    ...buildLocalFallbackSeries(chart, [day], [time.today]), generatedAt: at,
    reviewHistoryWatermarks: [{ workspaceId, reviewSequenceId, cancellationSequenceId: 0 }],
  });
  report(6);
  const count = async () => (await readReopenedProgress("screen")).series.renderedSnapshot?.dailyReviews.at(-1)?.goodCount;
  expect(await count()).toBe(2);
  const event = (await loadReviewEventsForSql(workspaceId)).find((row) => row.reviewEventId === grade.entry.actionId);
  if (!event) throw new Error("Missing Review");
  await applyReviewHistorySyncPage(workspaceId, [parseReviewEvent(event, "history", "reviewEvents")], {
    owner, lastAppliedReviewSequenceId: 6, markReviewHistoryHydrated: true,
  });
  expect(await count()).toBe(2);
  report(5);
  expect(await count()).toBe(3);
  const daily = () => loadLocalProgressDailyReviews([workspaceId], chart);
  expect(await daily()).toMatchObject([{ goodCount: 2 }]);
  const actionId = unsent.entry.actionId;
  await commitStudyAction(owner, { kind: "undo", targetActionId: actionId, tappedAtMillis: tap.tappedAtMillis });
  expect(await count()).toBe(2);
  expect(await daily()).toMatchObject([{ goodCount: 1 }]);
  const retry = await claimOutboxPushBatch(workspaceId, 10, new Set(), owner, {
    canClaimGuestDemoCleanup: false, canPushReviewModes: true,
  }, () => {});
  expect(retry.batch.some((row) => row.operation.entityType === "study_undo")).toBe(true);
  await applyHotSyncPage(workspaceId, [], {
    owner, lastAppliedHotChangeId: 3, markHotStateHydrated: false,
    study: { generation: (await loadStudyState(owner)).generation, final: true, page: {
      version: 1, stack: [], cancellationsHaveMore: false, nextCancellationSequenceId: 1,
      cancellations: [{ actionId, kind: "review_rating", sequenceId: 1 }],
    } },
  });
  expect(await daily()).toMatchObject([{ goodCount: 1 }]);
  await settleStudyBatch(owner, new Map(retry.batch.map(({ operation }) => [operation.operationId, {
    operationId: operation.operationId, entityId: operation.entityId, entityType: operation.entityType,
    status: "duplicate", resultingHotChangeId: 3, error: null,
  }])), () => {});
  expect(await daily()).toMatchObject([{ goodCount: 1 }]);
});

it("refreshes mounted progress and other tabs after a Review-only page commits before an interruption", async () => {
  const actionId = crypto.randomUUID();
  await applyHotSyncPage(workspaceId, [], {
    owner, lastAppliedHotChangeId: 1, markHotStateHydrated: false,
    study: { generation: 0, final: true, page: {
      version: 1, stack: [], cancellationsHaveMore: false, nextCancellationSequenceId: 1,
      cancellations: [{ actionId, kind: "review_rating", sequenceId: 1 }],
    } },
  });
  const day = { date: time.today, reviewCount: 1, againCount: 0, hardCount: 0, goodCount: 1, easyCount: 0 };
  const event = buildReviewEvent(workspaceId, card.cardId, "replica", 2, at, time.timeZone, actionId, actionId);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).endsWith("/me")) return createSessionResponse(null);
    if (String(url).includes("/series?")) return createJsonResponse({
      ...buildLocalFallbackSeries(chart, [day], [time.today]), generatedAt: at,
      reviewHistoryWatermarks: [{ workspaceId, reviewSequenceId: 5, cancellationSequenceId: 0 }],
    });
    if (String(url).endsWith("/review-history/pull") && JSON.parse(String(init?.body)).afterReviewSequenceId === 0) {
      return createJsonResponse({ reviewEvents: [event], nextReviewSequenceId: 9, hasMore: true });
    }
    return new Response("interrupted", { status: 400 });
  });
  await readReopenedProgress("screen", async ({ check }) => {
    await check((state) => {
      expect(state.series.serverBase?.generatedAt).toBe(at);
      expect(state.series.renderedSnapshot?.dailyReviews.at(-1)?.goodCount).toBe(0);
    });
    vi.stubGlobal("BroadcastChannel", BroadcastChannel);
    const changed = vi.fn();
    const unsubscribe = subscribeToWorkspaceLocalDataChanges(owner.userId, workspaceId, changed);
    const signal = new AbortController().signal;
    try {
      await act(async () => {
        await expect(pullReviewHistory({
          ...owner, signal, syncRunId: "interrupted", hasFailed: () => false, isOnlyWorkspaceForUser: false,
          requireWorkspaceSyncNotDiscarded: () => {}, publishWorkspaceSettings: () => {},
          publishCommittedHotChanges: async () => {}, refreshWorkspaceView: async () => {},
          indexedDbOpenRecoveryState: {
            signal, hasFailed: () => false, isFailed: false, markFailed: () => "not_recovery" as const, throwIfFailed: () => {},
          },
        })).rejects.toThrow(/interrupted/);
      });
      await check((state) => {
        expect(changed).toHaveBeenCalledWith(expect.objectContaining({ didChangeLocalProgress: true }), true);
        expect(state.series.renderedSnapshot?.dailyReviews.at(-1)?.goodCount).toBe(1);
      });
    } finally {
      unsubscribe();
    }
  });
});

it("keeps daily buckets and prompt reads bounded across Undo, regrade and rejected dependent writes", async () => {
  await putWorkspaceSettings(workspaceId, {
    ...defaultWorkspaceSchedulerConfig, updatedAt: at, clientUpdatedAt: at,
    lastModifiedByReplicaId: owner.installationId, lastOperationId: "settings",
  });
  const old = Array.from({ length: 2048 }, (_, index) => {
    const id = crypto.randomUUID();
    const date = new Date(Date.UTC(2026, 2, index < 150 ? 9 : 8, 12, 0, index)).toISOString();
    return buildReviewEvent(workspaceId, card.cardId, "remote", 1, date, "UTC", id, id);
  });
  await replaceReviewEvents(workspaceId, old);
  const daily = () => loadLocalProgressDailyReviews([workspaceId], { ...period, from: "2026-03-08" });
  const oldDays = [{ hardCount: old.length - 150 }, { hardCount: 150 }];
  expect(await daily()).toMatchObject(oldDays);
  const tappedAtMillis = Date.parse(at);
  const tap = { filter: ALL_CARDS_REVIEW_FILTER, card, tappedAtMillis };
  const grade = { ...tap, kind: "review_rating", rating: 2, timeZone: "UTC" } as const;
  const undo = (targetActionId: string) => commitStudyAction(owner, { kind: "undo", targetActionId, tappedAtMillis });
  const reads = vi.spyOn(IDBObjectStore.prototype, "getAll");
  const gets = vi.spyOn(IDBObjectStore.prototype, "get");
  try {
    const later = await commitStudyAction(owner, { ...tap, kind: "review_later", delaySeconds: 30 });
    await undo(later.entry.actionId);
    const practice = await commitStudyAction(owner, {
      ...tap, kind: "practice_rating", sessionId: crypto.randomUUID(), timeZone: "UTC",
      rating: 1, shownEarly: false, delaySeconds: 10,
    });
    await undo(practice.entry.actionId);
    const first = await commitStudyAction(owner, grade);
    await undo(first.entry.actionId);
    await commitStudyAction(owner, { ...grade, rating: 3 });
    const limits = { totalReviews: 10, reviewsToday: 5, reviewDays: 3 };
    expect(await loadReviewPromptCounters([workspaceId], new Date(at), limits)).toEqual({
      totalReviews: 10, reviewsToday: 1, reviewDays: 3,
    });
    const pages = new Map<IDBTransaction, number>();
    for (const { name, transaction } of gets.mock.contexts) {
      if (name !== "studyCancellations" || transaction.mode !== "readonly") continue;
      pages.set(transaction, (pages.get(transaction) ?? 0) + 1);
    }
    expect(pages.size).toBeGreaterThan(0);
    expect(Math.max(...pages.values())).toBeLessThan(150);
    expect(await daily()).toMatchObject([...oldDays, { reviewCount: 1, easyCount: 1 }]);
    const id = first.entry.actionId;
    const errors = await settleStudyBatch(owner, new Map([[id, {
      operationId: id, entityId: id, entityType: "study_action", status: "rejected",
      resultingHotChangeId: null, error: "stale schedule",
    }]]), () => {});
    expect(errors).toHaveLength(3);
    expect(await daily()).toMatchObject(oldDays);
    expect(reads.mock.contexts.map((store) => store.name)).not.toContain("reviewEvents");
    expect(reads.mock.contexts.map((store) => store.name)).not.toContain("studyCancellations");
  } finally {
    reads.mockRestore();
    gets.mockRestore();
  }
});

it("applies same-day cancellations once across repeated pulls and a timezone correction", async () => {
  const daily = () => loadLocalProgressDailyReviews([workspaceId], { ...period, from: "2026-03-09" });
  expect(await daily()).toEqual([]);
  const events = ([0, 1, 2, 3] as const).map((rating) => {
    const id = crypto.randomUUID();
    return buildReviewEvent(workspaceId, card.cardId, "remote", rating, at, "UTC", id, id);
  });
  const history = { owner, lastAppliedReviewSequenceId: 4, markReviewHistoryHydrated: true };
  await applyReviewHistorySyncPage(workspaceId, events, history);
  expect(await daily()).toMatchObject([{ reviewCount: 4 }]);
  const cancellations = events.slice(0, 2).map(({ reviewEventId }, index) => ({
    actionId: reviewEventId, kind: "review_rating" as const, sequenceId: index + 1,
  }));
  for (let replay = 0; replay < 2; replay++) {
    await applyHotSyncPage(workspaceId, [], {
      owner, lastAppliedHotChangeId: 1, markHotStateHydrated: false,
      study: { generation: (await loadStudyState(owner)).generation, final: true, page: {
        version: 1, stack: [], cancellationsHaveMore: false, nextCancellationSequenceId: 2, cancellations,
      } },
    });
    await applyReviewHistorySyncPage(workspaceId, events, history);
    expect(await daily()).toMatchObject([{ reviewCount: 2, againCount: 0, hardCount: 0, goodCount: 1, easyCount: 1 }]);
  }
  await applyReviewHistorySyncPage(workspaceId, [{ ...events[3], reviewedTimeZone: "Pacific/Honolulu" }], history);
  expect(await daily()).toMatchObject([
    { date: "2026-03-09", reviewCount: 1, easyCount: 1 },
    { date: "2026-03-10", reviewCount: 1, goodCount: 1 },
  ]);
});
