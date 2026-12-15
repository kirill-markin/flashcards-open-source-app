import { withTransientDatabaseRetry } from "../../database/transient";
import { unsafeRepeatableReadTransaction } from "../../database/unsafe";
import { createBackendRuntimeObservationScope } from "../../observability/sentry";
import type {
  ProgressReviewSchedule,
  ProgressReviewScheduleRequest,
  ProgressSeries,
  ProgressSeriesRequest,
  ProgressSummaryRequest,
  ProgressSummaryResponse,
} from "./contracts";
import {
  loadUserProgressReviewScheduleInExecutor,
  loadUserProgressSeriesInExecutor,
  loadUserProgressSummaryInExecutor,
} from "./loaders";
import { loadPracticeProgressInExecutor } from "./loaders/shared";

export {
  parseProgressReviewScheduleInputFromRequest,
  parseProgressSeriesInputFromRequest,
  parseProgressSummaryInputFromRequest,
  reviewScheduleBucketKeys,
  type DailyReviewPoint,
  type ProgressBestDay,
  type ProgressBestWeek,
  type ProgressInsights,
  type ProgressPracticeHistoryWatermark,
  type ProgressPracticePayload,
  type ProgressPracticeTotals,
  type ProgressReviewHistoryWatermark,
  type ProgressReviewHistoryWatermarkPayload,
  type ProgressReviewSchedule,
  type ProgressReviewScheduleInput,
  type ProgressReviewScheduleRequest,
  type ProgressSeries,
  type ProgressSeriesInput,
  type ProgressSeriesRequest,
  type ProgressStudySecondsDay,
  type ProgressSummary,
  type ProgressSummaryInput,
  type ProgressSummaryRequest,
  type ProgressSummaryResponse,
  type ReviewScheduleBucket,
  type ReviewScheduleBucketKey,
} from "./contracts";
export {
  loadUserProgressReviewScheduleInExecutor,
  loadUserProgressSeriesInExecutor,
  loadUserProgressSummaryInExecutor,
};

export async function loadUserProgressSummary(request: ProgressSummaryRequest): Promise<ProgressSummaryResponse> {
  return withTransientDatabaseRetry(
    () => unsafeRepeatableReadTransaction(async (executor) => {
      const report = await loadUserProgressSummaryInExecutor(executor, request);
      const practice = await loadPracticeProgressInExecutor(executor, request.userId, report.reviewHistoryWatermarks, null);
      return { ...report, ...practice };
    }),
    createBackendRuntimeObservationScope,
  );
}

export async function loadUserProgressReviewSchedule(
  request: ProgressReviewScheduleRequest,
): Promise<ProgressReviewSchedule> {
  return unsafeRepeatableReadTransaction(
    async (executor) => loadUserProgressReviewScheduleInExecutor(executor, request),
  );
}

export async function loadUserProgressSeries(request: ProgressSeriesRequest): Promise<ProgressSeries> {
  return withTransientDatabaseRetry(
    () => unsafeRepeatableReadTransaction(async (executor) => {
      const report = await loadUserProgressSeriesInExecutor(executor, request);
      const practice = await loadPracticeProgressInExecutor(executor, request.userId, report.reviewHistoryWatermarks, request);
      return { ...report, ...practice };
    }),
    createBackendRuntimeObservationScope,
  );
}
