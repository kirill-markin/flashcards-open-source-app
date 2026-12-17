import type { ProductEventDeviceType, ReviewEventPlatform } from "../../adminApi";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import {
  buildMeaningfulActivityCtesSql,
  buildMeaningfulRangeReviewsCteSql,
  buildMeaningfulRangeStudyAnswersCteSql,
  buildStudyActivityCtesSql,
} from "../levelOneMetrics/meaningfulActivitySql";
import { buildReportBucketsCteSql, type ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { buildLastAppOpenVersionPeopleCtesSql } from "../whoOpenedTheApp/appOpenActivitySql";

function buildMeasuredAnswersCtesBuilder(
  buildActivityCtesSql: () => string,
  buildRangeAnswersCteSql: typeof buildMeaningfulRangeStudyAnswersCteSql,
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
    return `${buildActivityCtesSql()}, ${buildReportBucketsCteSql(period, range)}, ${buildRangeAnswersCteSql(period, range, eventPlatforms, eventDeviceTypes)}${appVersionPeopleCtesSql}, measured_buckets AS (
  SELECT buckets.bucket_date
  FROM report_buckets AS buckets
  CROSS JOIN activity_coverage AS coverage
  WHERE buckets.selected_from >= coverage.history_from
), measured_answers AS (
  SELECT answer.*
  FROM ${rangeAnswersCteName} AS answer
  JOIN measured_buckets USING (bucket_date)${appVersionPeopleJoinSql}
)`;
  };
}

export const buildMeasuredStudyAnswersCtesSql = buildMeasuredAnswersCtesBuilder(
  buildStudyActivityCtesSql,
  buildMeaningfulRangeStudyAnswersCteSql,
  "meaningful_range_study_answers",
);

export const buildMeasuredReviewAnswersCtesSql = buildMeasuredAnswersCtesBuilder(
  buildMeaningfulActivityCtesSql,
  buildMeaningfulRangeReviewsCteSql,
  "meaningful_range_reviews",
);
