import { runAdminQuery } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsFilterState } from "../../filters/analyticsFilters";
import { unresolvedFunnelGroupKey } from "../funnels/funnelGroupBy";
import {
  buildFirstLaunchFunnelSql as buildSharedFirstLaunchFunnelSql,
  parseFirstLaunchFunnelReport,
  type FirstLaunchFunnelReport,
  type FirstLaunchGroupByDimensionId,
} from "../../../../backend/src/levelOneReports/firstLaunch";
export {
  firstLaunchFunnelReportLabel,
  firstLaunchFunnelStartDate,
  firstLaunchEngagedReviewThreshold,
  firstLaunchDemoCardAllowanceSeconds,
  type FirstLaunchFunnelCounts,
  type FirstLaunchFunnelGroup,
  type FirstLaunchFunnelReport,
} from "../../../../backend/src/levelOneReports/firstLaunch";

export function buildFirstLaunchFunnelSql(
  filters: AnalyticsFilterState,
  groupByDimensionId: FirstLaunchGroupByDimensionId | null,
): string {
  return buildSharedFirstLaunchFunnelSql(filters, groupByDimensionId === null ? null : {
    id: groupByDimensionId,
    unresolvedKey: unresolvedFunnelGroupKey,
  });
}

export async function loadFirstLaunchFunnelReport(
  config: AdminAppConfig,
  filters: AnalyticsFilterState,
  groupByDimensionId: FirstLaunchGroupByDimensionId | null,
  signal: AbortSignal,
): Promise<FirstLaunchFunnelReport> {
  const response = await runAdminQuery(
    config,
    buildFirstLaunchFunnelSql(filters, groupByDimensionId),
    signal,
  );
  return parseFirstLaunchFunnelReport(response);
}
