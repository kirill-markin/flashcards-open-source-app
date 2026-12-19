import type { ProductEventDeviceType, ReviewEventPlatform } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import { loadBreakdownReport } from "../levelOneMetrics/breakdownQuery";
import { liveSourceBarFreshness, type BreakdownReport } from "../levelOneMetrics/breakdownReport";
import { buildDeviceBreakdownSql, buildEventDeviceSql } from "../levelOneMetrics/deviceBreakdownQuery";
import type { StudyMode } from "../levelOneMetrics/levelOneMetricsUrl";
import type { ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { assertValidDateRange } from "../reportValues";
import { buildMeasuredReviewAnswersCtesSql, measuredStudyAnswersForMode } from "./measuredStudyAnswersSql";

function buildStudyDeviceBreakdownLoader(
  valueCountSql: string,
  buildMeasuredCtesSql: typeof buildMeasuredReviewAnswersCtesSql,
  reportLabel: string,
) {
  return function load(
    config: AdminAppConfig,
    dateRange: AnalyticsDateRange,
    period: ReportPeriod,
    eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
    eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>,
    appVersions: ReadonlyArray<string>,
    signal: AbortSignal,
  ): Promise<BreakdownReport> {
    const range = assertValidDateRange(dateRange, reportLabel);
    const sql = buildDeviceBreakdownSql(`${buildMeasuredCtesSql(range, period, eventPlatforms, eventDeviceTypes, appVersions)}, answer_devices AS (
  SELECT answer.bucket_date, answer.actor_id, ${buildEventDeviceSql("answer", "NULL")} AS device
  FROM measured_answers AS answer
), measured_values AS (
  SELECT bucket_date, device AS dimension_value, ${valueCountSql} AS value_count
  FROM answer_devices
  WHERE device IS NOT NULL
  GROUP BY bucket_date, device
)`);
    return loadBreakdownReport(
      config,
      sql,
      period,
      reportLabel,
      liveSourceBarFreshness,
      signal,
    );
  };
}

export function buildWhoStudiedByDeviceLoader(mode: StudyMode) {
  return buildStudyDeviceBreakdownLoader("COUNT(DISTINCT actor_id)", measuredStudyAnswersForMode(mode), "Who studied by device report");
}

export const loadReviewEventsByDeviceReport = buildStudyDeviceBreakdownLoader("COUNT(*)", buildMeasuredReviewAnswersCtesSql, "Review events by device report");
