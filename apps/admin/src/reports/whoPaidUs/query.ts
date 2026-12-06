import { runAdminQuery, type ReviewEventPlatform } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import type { ReportPeriod } from "../levelOneMetrics/reportPeriod";
import {
  buildPayingAccountsSql, parsePayingAccountsBuckets, type PayingAccountsBucket,
} from "../../../../backend/src/levelOneReports/payingAccounts";
import { buildWhoPaidUsStatements, parseWhoPaidUsReport, type WhoPaidUsReport } from "../../../../backend/src/levelOneReports/whoPaidUs";
export * from "../../../../backend/src/levelOneReports/whoPaidUs";

export type WhoPaidUsChartReport = WhoPaidUsReport & Readonly<{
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

export async function loadWhoPaidUsChartReport(
  config: AdminAppConfig,
  dateRange: AnalyticsDateRange,
  period: ReportPeriod,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
  signal: AbortSignal,
): Promise<WhoPaidUsChartReport> {
  const statements = buildWhoPaidUsStatements(dateRange, period, eventPlatforms);
  const response = await runAdminQuery(config,
    [...statements, buildPayingAccountsSql(dateRange, period, eventPlatforms)].join(";\n"), signal);
  const payerResult = response.resultSets[statements.length];
  if (response.resultSets.length !== statements.length + 1 || payerResult === undefined) {
    throw new Error("Who paid us chart must return subscription events and paying accounts.");
  }
  const events = parseWhoPaidUsReport({
    executedAtUtc: response.executedAtUtc,
    resultSets: response.resultSets.slice(0, statements.length),
  }, period, eventPlatforms);
  return { ...events, payingAccounts: parsePayingAccountsBuckets(payerResult) };
}
