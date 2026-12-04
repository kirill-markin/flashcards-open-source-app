import { runAdminQuery, type ProductEventDeviceType, type ReviewEventPlatform } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import type { ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { buildDailyNewReturningSql, parseDailyNewReturningReport, type DailyActivitySource, type DailyNewReturningReport } from "../../../../backend/src/levelOneReports/dailyNewReturning";
export * from "../../../../backend/src/levelOneReports/dailyNewReturning";

export async function loadDailyNewReturningReport(
  config: AdminAppConfig,
  source: DailyActivitySource,
  dateRange: AnalyticsDateRange,
  period: ReportPeriod,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>,
  appVersions: ReadonlyArray<string>,
  reportLabel: string,
  signal: AbortSignal,
): Promise<DailyNewReturningReport> {
  const response = await runAdminQuery(config, buildDailyNewReturningSql(source, dateRange, period, eventPlatforms, eventDeviceTypes, appVersions, reportLabel), signal);
  return parseDailyNewReturningReport(response, period, reportLabel, { newUsers: "new_users", returningUsers: "returning_users" });
}
