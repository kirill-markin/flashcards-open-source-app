import { runAdminQuery, type ProductEventDeviceType, type ReviewEventPlatform } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import { parseDailyNewReturningReport, type DailyNewReturningReport } from "../dailyNewReturning/query";
import type { StudyMode } from "../levelOneMetrics/levelOneMetricsUrl";
import { buildReportBucketColumnsSql, type ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { assertValidDateRange } from "../reportValues";
import { measuredStudyAnswersForMode } from "./measuredStudyAnswersSql";

export const studyAnswerThresholds = [1, 2, 9] as const;
export type StudyAnswerThreshold = (typeof studyAnswerThresholds)[number];

const thresholdColumns = studyAnswerThresholds.map((threshold) => ({
  threshold,
  newUsers: `new_users_${threshold}`,
  returningUsers: `returning_users_${threshold}`,
}));

export function buildWhoStudiedThresholdsSql(
  mode: StudyMode,
  dateRange: AnalyticsDateRange,
  period: ReportPeriod,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>,
  appVersions: ReadonlyArray<string>,
  reportLabel: string,
): string {
  const range = assertValidDateRange(dateRange, reportLabel);
  const buildAnswers = measuredStudyAnswersForMode(mode);
  const thresholdCountsSql = thresholdColumns.map(({ threshold, newUsers, returningUsers }) => `CASE WHEN measured_buckets.bucket_date IS NOT NULL THEN
    COUNT(*) FILTER (WHERE first_use.first_use_date >= buckets.selected_from AND people.max_daily_answers >= ${threshold}) END AS ${newUsers},
  CASE WHEN measured_buckets.bucket_date IS NOT NULL THEN
    COUNT(*) FILTER (WHERE first_use.first_use_date < buckets.selected_from AND people.max_daily_answers >= ${threshold}) END AS ${returningUsers}`).join(",\n  ");
  return `WITH ${buildAnswers(range, period, eventPlatforms, eventDeviceTypes, appVersions)}, daily_answer_counts AS (
  SELECT bucket_date, actor_id, COUNT(*) AS answer_count
  FROM measured_answers
  GROUP BY bucket_date, actor_id, activity_date
), bucket_people AS (
  SELECT bucket_date, actor_id, MAX(answer_count) AS max_daily_answers
  FROM daily_answer_counts
  GROUP BY bucket_date, actor_id
)
SELECT ${buildReportBucketColumnsSql("buckets")},
  to_char((now() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS today,
  ${thresholdCountsSql}
FROM report_buckets AS buckets
LEFT JOIN measured_buckets USING (bucket_date)
LEFT JOIN bucket_people AS people USING (bucket_date)
LEFT JOIN actor_first_use AS first_use USING (actor_id)
GROUP BY buckets.bucket_date, buckets.selected_from, buckets.selected_to, measured_buckets.bucket_date
ORDER BY buckets.bucket_date`;
}

export async function loadWhoStudiedThresholdReports(
  mode: StudyMode,
  config: AdminAppConfig,
  dateRange: AnalyticsDateRange,
  period: ReportPeriod,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>,
  appVersions: ReadonlyArray<string>,
  reportLabel: string,
  signal: AbortSignal,
): Promise<ReadonlyArray<Readonly<{ threshold: StudyAnswerThreshold; report: DailyNewReturningReport }>>> {
  const sql = buildWhoStudiedThresholdsSql(mode, dateRange, period, eventPlatforms, eventDeviceTypes, appVersions, reportLabel);
  const response = await runAdminQuery(config, sql, signal);
  return thresholdColumns.map(({ threshold, ...countColumns }) => ({
    threshold,
    report: parseDailyNewReturningReport(response, period, `${reportLabel} (${threshold}+ answers per day)`, countColumns),
  }));
}
