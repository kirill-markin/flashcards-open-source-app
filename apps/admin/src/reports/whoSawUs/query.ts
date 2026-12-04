import { runAdminQuery } from "../../adminApi";
import type { ChartNote } from "../../charts/chartNotes";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange, SiteVisitorFilterState } from "../../filters/analyticsFilters";
import type { ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { assertIsString, assertValidDateRange } from "../reportValues";
import {
  buildStoreDeliverySql,
  buildWhoSawUsAvailableRangeSql,
  buildWhoSawUsSql,
  getSingleResultSet,
  parseStoreDelivery,
  parseWhoSawUsReport,
  webDataStartedAtUtc,
  whoSawUsReportLabel as reportLabel,
  type StoreDelivery,
  type WhoSawUsReport,
} from "../../../../backend/src/levelOneReports/whoSawUs";
export * from "../../../../backend/src/levelOneReports/whoSawUs";

export const webDataStartChartNote: ChartNote = {
  // Approximate: production's first `site_page_viewed` is 2026-09-22 15:43:57 UTC, read on 2026-10-20.
  at: webDataStartedAtUtc,
  shortText: "Web data starts",
  longText: "We started collecting website visits in our analytics around 15:44 UTC on 2026-09-22. That day is partial, and there is no web data before it.",
};

export async function loadStoreDelivery(config: AdminAppConfig, signal: AbortSignal): Promise<StoreDelivery> {
  const response = await runAdminQuery(config, buildStoreDeliverySql(), signal);
  return parseStoreDelivery(response);
}

export async function loadWhoSawUsAvailableRange(config: AdminAppConfig, signal: AbortSignal): Promise<AnalyticsDateRange> {
  const response = await runAdminQuery(config, buildWhoSawUsAvailableRangeSql(), signal);
  const resultSet = getSingleResultSet(response.resultSets, `${reportLabel} available range`);
  const row = resultSet.rows[0];
  if (resultSet.rows.length !== 1 || row === undefined) {
    throw new Error(`${reportLabel} available range must return exactly one row. Got ${resultSet.rows.length}.`);
  }

  return assertValidDateRange({
    from: assertIsString(row.from_date ?? null, reportLabel, "from_date"),
    to: assertIsString(row.to_date ?? null, reportLabel, "to_date"),
  }, reportLabel);
}

export async function loadWhoSawUsReport(
  config: AdminAppConfig,
  dateRange: AnalyticsDateRange,
  period: ReportPeriod,
  siteFilters: SiteVisitorFilterState,
  signal: AbortSignal,
): Promise<WhoSawUsReport> {
  const [response, storeDelivery] = await Promise.all([
    runAdminQuery(config, buildWhoSawUsSql(dateRange, period, siteFilters), signal),
    loadStoreDelivery(config, signal),
  ]);
  return parseWhoSawUsReport(response, dateRange, period, storeDelivery);
}
