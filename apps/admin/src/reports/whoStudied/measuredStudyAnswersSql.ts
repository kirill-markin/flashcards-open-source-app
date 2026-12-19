import type { ProductEventDeviceType, ReviewEventPlatform } from "../../adminApi";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import type { StudyMode } from "../levelOneMetrics/levelOneMetricsUrl";
import {
  buildMeaningfulActivityCtesSql,
  buildMeaningfulRangeReviewsCteSql,
  buildStudyDetailsCtesSql,
} from "../levelOneMetrics/meaningfulActivitySql";
import { buildReportBucketsCteSql, type ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { buildLastAppOpenVersionPeopleCtesSql } from "../whoOpenedTheApp/appOpenActivitySql";

function buildMeasuredAnswersCtesBuilder(
  buildSourceSql: typeof buildMeaningfulRangeReviewsCteSql,
  coverageCte: string,
  rangeAnswersCteName: string,
) {
  return function buildMeasuredAnswersCtesSql(
    range: AnalyticsDateRange,
    period: ReportPeriod,
    eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
    eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>,
    appVersions: ReadonlyArray<string>,
  ): string {
    const isVersionNarrowed = appVersions.length > 0;
    const appVersionPeopleCtesSql = isVersionNarrowed
      ? `, ${buildLastAppOpenVersionPeopleCtesSql(period, range, eventPlatforms, eventDeviceTypes, appVersions)}`
      : "";
    const appVersionPeopleJoinSql = isVersionNarrowed ? "\n  JOIN app_version_people USING (bucket_date, actor_id)" : "";
    return `${buildSourceSql(period, range, eventPlatforms, eventDeviceTypes)}${appVersionPeopleCtesSql}, measured_buckets AS (
  SELECT buckets.bucket_date
  FROM report_buckets AS buckets
  CROSS JOIN ${coverageCte} AS coverage
  WHERE buckets.selected_from >= coverage.history_from
), measured_answers AS (
  SELECT answer.*
  FROM ${rangeAnswersCteName} AS answer
  JOIN measured_buckets USING (bucket_date)${appVersionPeopleJoinSql}
)`;
  };
}

export function measuredStudyAnswersForMode(mode: StudyMode) {
  return buildMeasuredAnswersCtesBuilder(
    buildStudyDetailsCtesSql.bind(null, mode),
    "study_coverage",
    "meaningful_range_study_answers",
  );
}

export const buildMeasuredReviewAnswersCtesSql = buildMeasuredAnswersCtesBuilder(
  (period, range, eventPlatforms, eventDeviceTypes) =>
    `${buildMeaningfulActivityCtesSql()}, ${buildReportBucketsCteSql(period, range)}, ${buildMeaningfulRangeReviewsCteSql(period, range, eventPlatforms, eventDeviceTypes)}`,
  "activity_coverage",
  "meaningful_range_reviews",
);
