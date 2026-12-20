import assert from "node:assert/strict";
import test from "node:test";
import {
  loadUserProgressReviewScheduleInExecutor,
  loadUserProgressSeriesInExecutor,
  loadUserProgressSummaryInExecutor,
} from "./index";
import {
  createEmptyReviewScheduleCountRow,
  createProgressExecutor,
} from "./progressTestSupport";

test("progress responses include sorted lifetime watermarks for accessible workspaces", async () => {
  const expectedWatermarks = [
    { workspaceId: "workspace-1", reviewSequenceId: 42, cancellationSequenceId: 0 },
    { workspaceId: "workspace-2", reviewSequenceId: 7, cancellationSequenceId: 0 },
  ];
  const expectedPracticeWatermarks = [
    { workspaceId: "workspace-1", practiceSequenceId: 14 },
    { workspaceId: "workspace-2", practiceSequenceId: 29 },
  ];
  const { executor, recordedQueries } = createProgressExecutor({
    workspaceIdsByUser: {
      "user-1": ["workspace-2", "workspace-1"],
    },
    reviewRowsByRequest: {},
    practiceByRequest: {
      "workspace-1|user-1|null|null": { answer_count: "5", distinct_card_count: "3", practice_sequence_id: "14" },
      "workspace-2|user-1|null|null": { answer_count: 4, distinct_card_count: 2, practice_sequence_id: 29 },
      "workspace-1|user-1|2026-04-11|2026-04-12": { answer_count: 2, distinct_card_count: 1, practice_sequence_id: 14 },
      "workspace-2|user-1|2026-04-11|2026-04-12": { answer_count: 0, distinct_card_count: 0, practice_sequence_id: 29 },
    },
    activeReviewDateRowsByUser: {},
    reviewScheduleRowsByRequest: {
      "workspace-1|Europe/Madrid": [
        createEmptyReviewScheduleCountRow(),
      ],
      "workspace-2|Europe/Madrid": [
        createEmptyReviewScheduleCountRow(),
      ],
    },
    reviewSequenceIdsByWorkspaceId: {
      "workspace-1": "42",
      "workspace-2": 7,
    },
  });

  const summary = await loadUserProgressSummaryInExecutor(executor, {
    userId: "user-1",
    timeZone: "Europe/Madrid",
  });
  const series = await loadUserProgressSeriesInExecutor(executor, {
    userId: "user-1",
    timeZone: "Europe/Madrid",
    from: "2026-04-11",
    to: "2026-04-12",
  });
  const reviewSchedule = await loadUserProgressReviewScheduleInExecutor(executor, {
    userId: "user-1",
    timeZone: "Europe/Madrid",
  });

  assert.deepEqual(summary.reviewHistoryWatermarks, expectedWatermarks);
  assert.deepEqual(series.reviewHistoryWatermarks, expectedWatermarks);
  assert.deepEqual(reviewSchedule.reviewHistoryWatermarks, expectedWatermarks);
  assert.deepEqual(summary.practice, { answerCount: 9, distinctCardCount: 5 });
  assert.deepEqual(series.practice, { answerCount: 2, distinctCardCount: 1 });
  assert.deepEqual(summary.practiceHistoryWatermarks, expectedPracticeWatermarks);
  assert.deepEqual(series.practiceHistoryWatermarks, expectedPracticeWatermarks);
  const practiceQueries = recordedQueries.filter((query) => query.text.includes("FROM content.practice_answers"));
  assert.deepEqual(practiceQueries.map((query) => query.params), [
    ["user-1", "workspace-2", null, null],
    ["user-1", "workspace-1", null, null],
    ["user-1", "workspace-2", "2026-04-11", "2026-04-12"],
    ["user-1", "workspace-1", "2026-04-11", "2026-04-12"],
  ]);

  const watermarkQueries = recordedQueries.filter((query) => (
    query.text.includes("AS review_sequence_id")
  ));
  assert.ok(watermarkQueries.length > 0);
  assert.ok(watermarkQueries.every((query) => (
    query.text.includes("WHERE security.current_workspace_access_allowed(requested_workspace_ids.workspace_id)")
  )));
});

test("progress responses return empty watermarks when the user has no workspaces", async () => {
  const { executor } = createProgressExecutor({
    workspaceIdsByUser: {
      "user-1": [],
    },
    reviewRowsByRequest: {},
    activeReviewDateRowsByUser: {},
    reviewScheduleRowsByRequest: {},
    reviewSequenceIdsByWorkspaceId: {},
  });

  const summary = await loadUserProgressSummaryInExecutor(executor, {
    userId: "user-1",
    timeZone: "Europe/Madrid",
  });
  const series = await loadUserProgressSeriesInExecutor(executor, {
    userId: "user-1",
    timeZone: "Europe/Madrid",
    from: "2026-04-11",
    to: "2026-04-12",
  });
  const reviewSchedule = await loadUserProgressReviewScheduleInExecutor(executor, {
    userId: "user-1",
    timeZone: "Europe/Madrid",
  });

  assert.deepEqual(summary.reviewHistoryWatermarks, []);
  assert.deepEqual(series.reviewHistoryWatermarks, []);
  assert.deepEqual(reviewSchedule.reviewHistoryWatermarks, []);
  assert.deepEqual(summary.practice, { answerCount: 0, distinctCardCount: 0 });
  assert.deepEqual(series.practice, { answerCount: 0, distinctCardCount: 0 });
  assert.deepEqual(summary.practiceHistoryWatermarks, []);
  assert.deepEqual(series.practiceHistoryWatermarks, []);
});

test("loadUserProgressSummaryInExecutor raises workspace context for invalid review-history sequence", async () => {
  const { executor } = createProgressExecutor({
    workspaceIdsByUser: {
      "user-1": ["workspace-1"],
    },
    reviewRowsByRequest: {},
    activeReviewDateRowsByUser: {},
    reviewScheduleRowsByRequest: {},
    reviewSequenceIdsByWorkspaceId: {
      "workspace-1": "42-invalid",
    },
  });

  await assert.rejects(
    () => loadUserProgressSummaryInExecutor(executor, {
      userId: "user-1",
      timeZone: "Europe/Madrid",
    }),
    /Invalid review_sequence returned for progress watermark: workspaceId=workspace-1/,
  );
});
