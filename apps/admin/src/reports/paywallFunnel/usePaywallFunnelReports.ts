import type { AdminAppConfig } from "../../config";
import type { AnalyticsFilterState } from "../../filters/analyticsFilters";
import { useFunnelRangeReports } from "../funnels/funnelRangeReports";
import type { FunnelReportProps } from "../funnels/funnelSections";
import { loadPaywallFunnelReport, type PaywallFunnelReport } from "./query";

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected paywall funnel error.";
}

function loadReport(
  config: AdminAppConfig,
  filters: AnalyticsFilterState,
  signal: AbortSignal,
): Promise<PaywallFunnelReport> {
  return loadPaywallFunnelReport(config, filters, null, signal);
}

export function usePaywallFunnelReports(props: FunnelReportProps): ReturnType<typeof useFunnelRangeReports<PaywallFunnelReport>> {
  return useFunnelRangeReports(props, loadReport, getErrorMessage);
}
