import type { ProductEventDeviceType, ReviewEventPlatform } from "../../adminApi";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import type { StudyMode } from "../levelOneMetrics/levelOneMetricsUrl";
import { buildStudyDetailsCtesSql } from "../levelOneMetrics/meaningfulActivitySql";
import type { ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { buildLastAppOpenVersionPeopleCtesSql } from "../whoOpenedTheApp/appOpenActivitySql";

export function measuredStudyAnswersForMode(mode: StudyMode) {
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
    return `${buildStudyDetailsCtesSql(mode, period, range, eventPlatforms, eventDeviceTypes)}${appVersionPeopleCtesSql}, measured_buckets AS (
  SELECT buckets.bucket_date
  FROM report_buckets AS buckets
  CROSS JOIN study_coverage AS coverage
  WHERE buckets.selected_from >= coverage.history_from
), measured_answers AS (
  SELECT answer.*
  FROM meaningful_range_study_answers AS answer
  JOIN measured_buckets USING (bucket_date)${appVersionPeopleJoinSql}
)`;
  };
}
