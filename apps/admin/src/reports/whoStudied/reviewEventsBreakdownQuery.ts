import type { ProductEventDeviceType, ReviewEventPlatform } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import { buildBreakdownSql, buildBreakdownValueSql, loadBreakdownReport } from "../levelOneMetrics/breakdownQuery";
import { liveSourceBarFreshness, type BreakdownReport } from "../levelOneMetrics/breakdownReport";
import type { ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { assertValidDateRange } from "../reportValues";
import { buildMeasuredReviewAnswersCtesSql } from "./measuredStudyAnswersSql";

const platformReportLabel = "Review events by platform report";

export function loadReviewEventsByPlatformReport(
  config: AdminAppConfig,
  dateRange: AnalyticsDateRange,
  period: ReportPeriod,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>,
  appVersions: ReadonlyArray<string>,
  signal: AbortSignal,
): Promise<BreakdownReport> {
  const range = assertValidDateRange(dateRange, platformReportLabel);
  const sql = buildBreakdownSql(`${buildMeasuredReviewAnswersCtesSql(range, period, eventPlatforms, eventDeviceTypes, appVersions)}, measured_values AS (
  SELECT answer.bucket_date,
    ${buildBreakdownValueSql("answer.platform")} AS dimension_value,
    1 AS value_count
  FROM measured_answers AS answer
)`);
  return loadBreakdownReport(config, sql, period, platformReportLabel, liveSourceBarFreshness, signal);
}
