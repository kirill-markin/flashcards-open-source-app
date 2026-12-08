import { runAdminQuery } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsFilterState } from "../../filters/analyticsFilters";
import { platformFunnelGroupByDimensionId, unresolvedFunnelGroupKey, type FunnelGroupByField } from "../funnels/funnelGroupBy";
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

export type FirstLaunchFunnelDimension = FunnelGroupByField & Readonly<{ id: FirstLaunchGroupByDimensionId }>;

export const firstLaunchFunnelGroupByDimensions: ReadonlyArray<FirstLaunchFunnelDimension> = [
  { id: platformFunnelGroupByDimensionId, label: "Platform" },
  { id: "country", label: "Connection country" },
  { id: "language", label: "App interface language" },
  { id: "sign-in-state", label: "Sign-in state" },
  { id: "app-version", label: "App version" },
];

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
