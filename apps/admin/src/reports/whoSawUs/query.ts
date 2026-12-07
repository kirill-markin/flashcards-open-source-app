import { runAdminQuery } from "../../adminApi";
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
  whoSawUsReportLabel as reportLabel,
  type StoreDelivery,
  type WhoSawUsReport,
} from "../../../../backend/src/levelOneReports/whoSawUs";
export * from "../../../../backend/src/levelOneReports/whoSawUs";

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
