import { useCallback } from "react";
import type { ProductEventDeviceType, ReviewEventPlatform } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import type { ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { useReportRange, type ReportRangeLoad, type ReportRangeLoadState } from "../levelOneMetrics/useReportRange";

export type DailyNewReturningSelection = Readonly<{
  config: AdminAppConfig;
  dateRange: AnalyticsDateRange;
  period: ReportPeriod;
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>;
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>;
  appVersions: ReadonlyArray<string>;
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
}>;

export type DailyNewReturningLoadState<Report> = ReportRangeLoadState<Report>;

export type DailyNewReturningReportLoader<Report> = (
  config: AdminAppConfig,
  dateRange: AnalyticsDateRange,
  period: ReportPeriod,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>,
  appVersions: ReadonlyArray<string>,
  reportLabel: string,
  signal: AbortSignal,
) => Promise<Report>;

export function useDailyNewReturningReport<Report>(
  selection: DailyNewReturningSelection,
  title: string,
  loadReport: DailyNewReturningReportLoader<Report>,
): ReportRangeLoad<Report> {
  const loadRange = useDailyNewReturningRangeLoader(selection, title, loadReport);
  return useReportRange(selection.config, selection.dateRange, title, loadRange, selection.onTerminalAdminError);
}

export function useDailyNewReturningRangeLoader<Report>(
  selection: DailyNewReturningSelection,
  title: string,
  loadReport: DailyNewReturningReportLoader<Report>,
): (dateRange: AnalyticsDateRange, signal: AbortSignal) => Promise<Report> {
  const { config, period, eventPlatforms, eventDeviceTypes, appVersions } = selection;
  return useCallback((dateRange, signal) =>
    loadReport(config, dateRange, period, eventPlatforms, eventDeviceTypes, appVersions, `${title} report`, signal),
  [config, period, eventPlatforms, eventDeviceTypes, appVersions, title, loadReport]);
}
