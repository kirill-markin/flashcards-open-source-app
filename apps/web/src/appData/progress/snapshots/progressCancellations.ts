import type {
  DailyReviewPoint, LocalPracticeProgress, ProgressCancellationCoverage, ProgressCancellationState,
  ProgressPracticePayload, ProgressSeries, ProgressSummaryPayload,
} from "../../../types";

type Report = Pick<ProgressSummaryPayload, "reviewHistoryWatermarks" | "practice" | "practiceHistoryWatermarks">
  & Partial<Pick<ProgressSeries, "from" | "to">>;

function sequence(report: Report | null, workspaceId: string): number {
  return report?.reviewHistoryWatermarks.find((row) => row.workspaceId === workspaceId)?.cancellationSequenceId ?? 0;
}

export function cancellationCoverage(
  workspaceIds: ReadonlyArray<string>,
  reports: ReadonlyArray<Report>,
): ReadonlyArray<ProgressCancellationCoverage> {
  return workspaceIds.map((workspaceId) => {
    const cursors = reports.map((report) => sequence(report, workspaceId));
    return { workspaceId, oldest: cursors.length ? Math.min(...cursors) : 0, latest: Math.max(0, ...cursors) };
  });
}

export function reportCanInclude(
  report: Report,
  workspaceId: string,
  mode: "review" | "practice",
  minimumAnswerSequenceId: number,
): boolean {
  if (mode === "practice" && report.practice?.answerCount === 0) return false;
  const through = mode === "review"
    ? report.reviewHistoryWatermarks.find((row) => row.workspaceId === workspaceId)?.reviewSequenceId
    : report.practiceHistoryWatermarks?.find((row) => row.workspaceId === workspaceId)?.practiceSequenceId;
  return through === undefined || through >= minimumAnswerSequenceId;
}

export function missingChanges(
  workspace: ProgressCancellationState,
  report: Report,
  otherReports: ReadonlyArray<Report>,
  mode: "review" | "practice",
): boolean {
  if (!reportCanInclude(report, workspace.workspaceId, mode, 1)) return false;
  const through = sequence(report, workspace.workspaceId);
  return through < workspace.reportedThrough || otherReports.some((other) =>
    sequence(other, workspace.workspaceId) > Math.max(through, workspace.cancellationSequenceId));
}

export function changesAfter(workspace: ProgressCancellationState, report: Report): ProgressCancellationState["changes"] {
  const through = sequence(report, workspace.workspaceId);
  return workspace.changes.filter((change) => {
    if (change.sequenceId !== 0 && change.sequenceId <= through) return false;
    if (change.date && ((report.from && change.date < report.from) || (report.to && change.date > report.to))) return false;
    return reportCanInclude(report, workspace.workspaceId, change.mode, change.minimumAnswerSequenceId);
  });
}

export function progressHistorySource(
  local: ReadonlyArray<ProgressCancellationState>,
  report: Report | null,
  otherReports: ReadonlyArray<Report>,
): "local" | "merge" {
  if (report === null || local.some((workspace) =>
    missingChanges(workspace, report, otherReports, "review")
    || missingChanges(workspace, report, otherReports, "practice")
    || changesAfter(workspace, report).length > 0)) return "local";
  return "merge";
}

export function schedulePredatesReviewUndo(local: ReadonlyArray<ProgressCancellationState>, report: Report): boolean {
  return local.some((workspace) => workspace.lastReviewCancellation > sequence(report, workspace.workspaceId));
}

export function canReuseReportedDay(
  local: ReadonlyArray<ProgressCancellationState>,
  report: Report & Partial<Pick<ProgressSeries, "dailyReviews">>,
  otherReports: ReadonlyArray<Report>,
  date: string,
): boolean {
  // A day with no scoped Review ratings survives a scoped Review Undo.
  const independentOfReview = report.dailyReviews?.find((day) => day.date === date)?.reviewCount === 0;
  return local.every((workspace) => {
    if (missingChanges(workspace, report, otherReports, "practice")
      || (!independentOfReview && missingChanges(workspace, report, otherReports, "review"))) return false;
    return changesAfter(workspace, report).every((change) => (independentOfReview && change.mode === "review")
      || (change.date !== null && change.date !== date));
  });
}

export function reportedPractice(
  local: LocalPracticeProgress,
  report: ProgressSummaryPayload | ProgressSeries | null,
  reports: ReadonlyArray<Report>,
): Partial<ProgressPracticePayload> {
  if (!report?.practice) return {};
  const { practiceHistoryWatermarks } = report;
  let { answerCount, distinctCardCount } = report.practice;
  for (const workspace of local.workspaces) {
    const { workspaceId, cancellationSequenceId, reportPrefix } = workspace;
    const through = sequence(report, workspaceId);
    const changes = changesAfter(workspace, report).filter((change) => change.mode === "practice");
    answerCount -= changes.length;
    const affected = new Set<string>();
    for (const { cardId } of changes) {
      if (cardId === null) distinctCardCount -= 1;
      else affected.add(cardId);
    }
    // A repeat may already have been undone inside the report's own cancellation window.
    if (affected.size > 0 && cancellationSequenceId >= through) {
      for (const cardId of reportPrefix?.cardIds ?? []) affected.delete(cardId);
    }
    distinctCardCount -= affected.size;
    if (missingChanges(workspace, report, reports, "practice")) {
      // A gap can contain at most one Undo per sequence position, including other kinds and owners.
      const latest = Math.max(...reports.map((other) => sequence(other, workspaceId)));
      const gap = Math.max(0, latest - Math.max(through, cancellationSequenceId));
      const required = practiceHistoryWatermarks?.find((row) => row.workspaceId === workspaceId)?.practiceSequenceId;
      const prefix = required !== undefined && workspace.practiceSequenceId >= required ? reportPrefix : undefined;
      let otherCards = prefix?.cardIds.length ?? required ?? gap;
      if (prefix && affected.size > 0) {
        for (const cardId of prefix.cardIds) if (affected.has(cardId)) otherCards -= 1;
      }
      answerCount -= Math.min(gap, prefix?.answerCount ?? required ?? gap);
      distinctCardCount -= Math.min(gap, otherCards);
    }
  }
  // A possibly overlapping repeat cannot remove the last answer of a surviving card.
  answerCount = Math.max(0, answerCount, distinctCardCount);
  return {
    practiceHistoryWatermarks,
    practice: {
      answerCount,
      distinctCardCount: answerCount > 0 ? Math.max(1, distinctCardCount) : 0,
    },
  };
}

export const ratingKeys = ["againCount", "hardCount", "goodCount", "easyCount"] as const;

export function survivingReviewDays(
  local: ReadonlyArray<ProgressCancellationState>,
  series: ProgressSeries,
  reports: ReadonlyArray<Report>,
): ReadonlyArray<DailyReviewPoint> | null {
  if (local.some((workspace) => missingChanges(workspace, series, reports, "review"))) return null;
  const changes = local.flatMap((workspace) => changesAfter(workspace, series))
    .filter((change) => change.mode === "review");
  if (changes.some((change) => change.date === null)) return null;
  // A shared cancellation has no reviewer ID. Only the excess in each personal rating bucket is certain.
  const surviving = new Map(series.dailyReviews.map((day) => [day.date, day]));
  for (const { date, rating } of changes) {
    if (date === null || rating === null) continue;
    const day = surviving.get(date);
    const key = ratingKeys[rating];
    if (day && day[key] > 0) surviving.set(date, { ...day, reviewCount: day.reviewCount - 1, [key]: day[key] - 1 });
  }
  return [...surviving.values()].filter((day) => day.reviewCount > 0);
}
