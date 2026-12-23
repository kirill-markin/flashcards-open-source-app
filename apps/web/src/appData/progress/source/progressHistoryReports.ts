import { loadProgressSummary } from "../../../api";
import { parseProgressPractice } from "../../../apiContracts/progress";
import { buildProgressDateContext } from "../../../progress/progressDates";
import type {
  ProgressPracticeHistoryWatermark,
  ProgressPracticePayload,
  ProgressScopeKey,
  ProgressSeries,
  ProgressSummaryInput,
  ProgressSummaryPayload,
} from "../../../types";
import { buildProgressSummaryScopeKey } from "../state/progressScope";
import { isRecord, parseJsonRecord, readLocalStorageValue } from "../storage/progressStorageRuntime";
import { storePersistedProgressSummary } from "../storage/summaryStorage";
import type { ProgressReportOwner } from "./useProgressReportOwner";

export function ownedReportKey(key: ProgressScopeKey, ownerKey: string): ProgressScopeKey {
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

export function requestPrivateSummary(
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

type SummaryDiscoveryListener = (report: ProgressSummaryPayload, ownerKey: string) => void;
const summaryDiscoverySubscriptions = new Set<Readonly<{
  scopeKey: ProgressScopeKey;
  listener: SummaryDiscoveryListener;
}>>();

export function subscribeToDiscoveredSummaries(
  scopeKey: ProgressScopeKey,
  listener: SummaryDiscoveryListener,
): () => void {
  const subscription = { scopeKey, listener };
  summaryDiscoverySubscriptions.add(subscription);
  return () => { summaryDiscoverySubscriptions.delete(subscription); };
}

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
  for (const subscription of summaryDiscoverySubscriptions) {
    if (subscription.scopeKey === scopeKey) subscription.listener(report, owner.key);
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
