import type { ProductEventDeviceType, ReviewEventPlatform } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import { buildAppVersionsFilterSql } from "../../filters/filterSql";
import { loadBreakdownReport } from "../levelOneMetrics/breakdownQuery";
import { liveSourceBarFreshness, type BreakdownReport } from "../levelOneMetrics/breakdownReport";
import {
  buildMeaningfulLastStudyAnswersCteSql,
  buildMeaningfulRangeStudyAnswersCteSql,
  buildStudyActivityCtesSql,
} from "../levelOneMetrics/meaningfulActivitySql";
import { buildPeopleBreakdownSql, type PeopleBreakdownDimension } from "../levelOneMetrics/peopleBreakdownQuery";
import { buildReportBucketsCteSql, type ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { assertValidDateRange } from "../reportValues";
import { buildAppOpenActivityCtesSql, buildAppOpenLastOpensCteSql } from "../whoOpenedTheApp/appOpenActivitySql";

// Answer events lack the app context used for these placements. The last app open supplies it.
export function buildWhoStudiedBreakdownSql(
  dimension: PeopleBreakdownDimension,
  dateRange: AnalyticsDateRange,
  period: ReportPeriod,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>,
  appVersions: ReadonlyArray<string>,
  reportLabel: string,
): string {
  const range = assertValidDateRange(dateRange, reportLabel);
  const lastOpenJoinSql = appVersions.length === 0
    ? "LEFT JOIN app_open_last_opens AS last_open USING (bucket_date, actor_id)"
    : `JOIN app_open_last_opens AS last_open USING (bucket_date, actor_id)
  WHERE ${buildAppVersionsFilterSql("last_open.app_version", appVersions)}`;
  return buildPeopleBreakdownSql({
    ctesSql: `${buildStudyActivityCtesSql()}, ${buildAppOpenActivityCtesSql()}, ${buildReportBucketsCteSql(period, range)}, ${buildMeaningfulRangeStudyAnswersCteSql(period, range, eventPlatforms, eventDeviceTypes)}, ${buildMeaningfulLastStudyAnswersCteSql()}, ${buildAppOpenLastOpensCteSql(period, range, eventPlatforms, eventDeviceTypes, [])}, studied_placements AS (
  SELECT last_answer.bucket_date, last_answer.actor_id, last_answer.platform,
    last_open.ui_locale, last_open.trust_level, last_open.app_version
  FROM meaningful_last_study_answers AS last_answer
  ${lastOpenJoinSql}
)`,
    placementsCte: "studied_placements",
    coverageCte: "activity_coverage",
  }, dimension, range);
}

export function loadWhoStudiedBreakdownReport(
  config: AdminAppConfig,
  dimension: PeopleBreakdownDimension,
  dateRange: AnalyticsDateRange,
  period: ReportPeriod,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>,
  appVersions: ReadonlyArray<string>,
  reportLabel: string,
  signal: AbortSignal,
): Promise<BreakdownReport> {
  return loadBreakdownReport(config, buildWhoStudiedBreakdownSql(dimension, dateRange, period, eventPlatforms, eventDeviceTypes, appVersions, reportLabel), period, reportLabel, liveSourceBarFreshness, signal);
}
