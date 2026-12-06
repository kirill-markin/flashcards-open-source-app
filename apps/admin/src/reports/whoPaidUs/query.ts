import { runAdminQuery, type ReviewEventPlatform } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import type { ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { todayUtcCalendarDate } from "../reportValues";
import {
  buildPayingAccountsSql, parsePayingAccountsBuckets, type PayingAccountsBucket,
} from "../../../../backend/src/levelOneReports/payingAccounts";
import { buildWhoPaidUsStatements, parseWhoPaidUsReport, type WhoPaidUsReport } from "../../../../backend/src/levelOneReports/whoPaidUs";
export * from "../../../../backend/src/levelOneReports/whoPaidUs";

export type PayingAccountsReport = Readonly<{
  generatedAtUtc: string;
  today: string;
  payingAccounts: ReadonlyArray<PayingAccountsBucket>;
}>;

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

export async function loadPayingAccountsReport(
  config: AdminAppConfig,
  dateRange: AnalyticsDateRange,
  period: ReportPeriod,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
  signal: AbortSignal,
): Promise<PayingAccountsReport> {
  const response = await runAdminQuery(config, buildPayingAccountsSql(dateRange, period, eventPlatforms), signal);
  const [result] = response.resultSets;
  if (response.resultSets.length !== 1 || result === undefined) {
    throw new Error("Paying accounts query must return one result set.");
  }
  return {
    generatedAtUtc: response.executedAtUtc,
    today: todayUtcCalendarDate(new Date(response.executedAtUtc)),
    payingAccounts: parsePayingAccountsBuckets(result),
  };
}
