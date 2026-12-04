import { runAdminQuery, type ReviewEventPlatform } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import type { ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { buildWhoPaidUsStatements, parseWhoPaidUsReport, type WhoPaidUsReport } from "../../../../backend/src/levelOneReports/whoPaidUs";
export * from "../../../../backend/src/levelOneReports/whoPaidUs";

export function buildWhoPaidUsSql(
  dateRange: AnalyticsDateRange,
  period: ReportPeriod,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
): string {
  return buildWhoPaidUsStatements(dateRange, period, eventPlatforms).join(";\n");
}

export async function loadWhoPaidUsReport(
  config: AdminAppConfig,
  dateRange: AnalyticsDateRange,
  period: ReportPeriod,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
  signal: AbortSignal,
): Promise<WhoPaidUsReport> {
  const response = await runAdminQuery(config, buildWhoPaidUsSql(dateRange, period, eventPlatforms), signal);
  return parseWhoPaidUsReport(response, period, eventPlatforms);
}
