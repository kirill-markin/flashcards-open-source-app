import type { DatabaseExecutor } from "../../../database";
import type {
  ProgressPracticeHistoryWatermark,
  ProgressPracticePayload,
  ProgressPracticeTotals,
  ProgressReviewHistoryWatermark,
  ProgressSeriesInput,
} from "../contracts";

type ReviewHistoryWatermarkRow = Readonly<{
  workspace_id: string;
  review_sequence_id: string | number;
  cancellation_sequence_id: string | number;
}>;

type WorkspacePracticeRow = Readonly<{
  answer_count: string | number;
  distinct_card_count: string | number;
  practice_sequence_id: string | number;
}>;

export type WorkspacePracticeProgress = ProgressPracticeTotals & Readonly<{
  watermark: ProgressPracticeHistoryWatermark;
}>;

export function normalizeNonNegativeIntegerFromQuery(value: string | number, fieldName: string): number {
  const normalizedValue = typeof value === "number" ? value : Number.parseInt(value, 10);
  if (!Number.isInteger(normalizedValue) || normalizedValue < 0) {
    throw new Error(`Invalid non-negative integer returned for ${fieldName}`);
  }

  return normalizedValue;
}

function parseSequenceId(value: string | number): number {
  if (typeof value === "number") {
    return value;
  }

  const trimmedValue = value.trim();
  if (!/^\d+$/.test(trimmedValue)) {
    return Number.NaN;
  }

  return Number.parseInt(trimmedValue, 10);
}

function normalizeSequenceId(
  value: string | number,
  workspaceId: string,
  field: "review_sequence" | "practice_sequence" | "cancellation_sequence",
): number {
  const normalizedValue = parseSequenceId(value);
  if (!Number.isSafeInteger(normalizedValue) || normalizedValue < 0) {
    throw new Error(
      `Invalid ${field} returned for progress watermark: workspaceId=${workspaceId}, value=${String(value)}`,
    );
  }

  return normalizedValue;
}

function mapReviewHistoryWatermarkRow(row: ReviewHistoryWatermarkRow): ProgressReviewHistoryWatermark {
  const workspaceId = row.workspace_id.trim();
  if (workspaceId === "") {
    throw new Error("Invalid workspace_id returned for progress watermark");
  }

  return {
    workspaceId,
    reviewSequenceId: normalizeSequenceId(row.review_sequence_id, workspaceId, "review_sequence"),
    cancellationSequenceId: normalizeSequenceId(row.cancellation_sequence_id, workspaceId, "cancellation_sequence"),
  };
}

function createSortedWorkspaceIds(workspaceIds: ReadonlyArray<string>): ReadonlyArray<string> {
  return [...new Set(workspaceIds)].sort((left, right) => left.localeCompare(right));
}

function assertWatermarkRowsCoverWorkspaceIds(
  workspaceIds: ReadonlyArray<string>,
  rows: ReadonlyArray<ReviewHistoryWatermarkRow>,
): void {
  const expectedWorkspaceIds = createSortedWorkspaceIds(workspaceIds);
  const actualWorkspaceIds = createSortedWorkspaceIds(rows.map((row) => row.workspace_id));
  const hasMismatchedWorkspaceIds = expectedWorkspaceIds.length !== actualWorkspaceIds.length
    || expectedWorkspaceIds.some((workspaceId, index) => workspaceId !== actualWorkspaceIds[index]);

  if (hasMismatchedWorkspaceIds) {
    throw new Error(
      [
        "Review-history watermark query did not return one row per workspace",
        `expectedWorkspaceIds=${expectedWorkspaceIds.join(",")}`,
        `returnedWorkspaceIds=${actualWorkspaceIds.join(",")}`,
      ].join("; "),
    );
  }
}

export function sortReviewHistoryWatermarks(
  watermarks: ReadonlyArray<ProgressReviewHistoryWatermark>,
): ReadonlyArray<ProgressReviewHistoryWatermark> {
  return [...watermarks].sort((left, right) => left.workspaceId.localeCompare(right.workspaceId));
}

export async function loadReviewHistoryWatermarksInExecutor(
  executor: DatabaseExecutor,
  workspaceIds: ReadonlyArray<string>,
): Promise<ReadonlyArray<ProgressReviewHistoryWatermark>> {
  if (workspaceIds.length === 0) {
    return [];
  }

  const result = await executor.query<ReviewHistoryWatermarkRow>(
    [
      "WITH requested_workspaces AS (",
      "SELECT DISTINCT requested_workspace_ids.workspace_id",
      "FROM unnest($1::uuid[]) AS requested_workspace_ids(workspace_id)",
      "WHERE security.current_workspace_access_allowed(requested_workspace_ids.workspace_id)",
      ")",
      "SELECT",
      "requested_workspaces.workspace_id::text AS workspace_id,",
      // Raw replication cursors never move backwards when the latest answer is undone.
      "COALESCE((",
      "SELECT MAX(review_events.review_sequence)",
      "FROM content.review_events AS review_events",
      "WHERE review_events.workspace_id = requested_workspaces.workspace_id",
      "), 0) AS review_sequence_id,",
      "COALESCE((",
      "SELECT MAX(cancellation_sequence) FROM content.study_cancellations",
      "WHERE workspace_id = requested_workspaces.workspace_id",
      "), 0) AS cancellation_sequence_id",
      "FROM requested_workspaces",
      "ORDER BY requested_workspaces.workspace_id ASC",
    ].join(" "),
    [workspaceIds],
  );

  assertWatermarkRowsCoverWorkspaceIds(workspaceIds, result.rows);
  return result.rows.map(mapReviewHistoryWatermarkRow);
}

export async function loadWorkspacePracticeProgressInExecutor(
  executor: DatabaseExecutor,
  userId: string,
  workspaceId: string,
  period: Pick<ProgressSeriesInput, "from" | "to"> | null,
): Promise<WorkspacePracticeProgress> {
  // The cursor covers the entire private stream, even for an empty date range.
  const result = await executor.query<WorkspacePracticeRow>(
    `SELECT COUNT(*) AS answer_count, COUNT(DISTINCT card_id) AS distinct_card_count,
            COALESCE((SELECT MAX(practice_sequence) FROM content.practice_answers
                      WHERE user_id = $1 AND workspace_id = $2), 0) AS practice_sequence_id
     FROM content.effective_practice_answers
     WHERE user_id = $1 AND workspace_id = $2 AND local_date <@ daterange($3, $4, '[]')`,
    [userId, workspaceId, period?.from ?? null, period?.to ?? null],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error(`Practice progress returned no row for workspaceId=${workspaceId}`);
  }

  return {
    answerCount: normalizeNonNegativeIntegerFromQuery(row.answer_count, "answer_count"),
    distinctCardCount: normalizeNonNegativeIntegerFromQuery(row.distinct_card_count, "distinct_card_count"),
    watermark: {
      workspaceId,
      practiceSequenceId: normalizeSequenceId(row.practice_sequence_id, workspaceId, "practice_sequence"),
    },
  };
}

export function createPracticeProgress(workspaces: ReadonlyArray<WorkspacePracticeProgress>): ProgressPracticePayload {
  const practiceHistoryWatermarks: Array<ProgressPracticeHistoryWatermark> = [];
  let answerCount = 0;
  let distinctCardCount = 0;
  for (const workspace of workspaces) {
    answerCount += workspace.answerCount;
    distinctCardCount += workspace.distinctCardCount;
    practiceHistoryWatermarks.push(workspace.watermark);
  }
  practiceHistoryWatermarks.sort((left, right) => left.workspaceId.localeCompare(right.workspaceId));
  return { practice: { answerCount, distinctCardCount }, practiceHistoryWatermarks };
}
