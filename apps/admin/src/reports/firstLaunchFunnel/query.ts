import { runAdminQuery } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsFilterState } from "../../filters/analyticsFilters";
import { unresolvedFunnelGroupKey } from "../funnels/funnelGroupBy";
import {
  buildFirstLaunchCohortSql,
  buildFirstLaunchFunnelSql as buildSharedFirstLaunchFunnelSql,
  parseFirstLaunchCohortReport,
  parseFirstLaunchFunnelReport,
  type FirstLaunchCohortReport,
  type FirstLaunchFunnelGroup,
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
  }, "review-and-practice");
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

export type FirstLaunchBreakdownReport = Readonly<{
  generatedAtUtc: string;
  groups: ReadonlyArray<FirstLaunchFunnelGroup & Readonly<{
    cohort?: Pick<FirstLaunchCohortReport["weeks"][number], "bucket" | "coveredRange">;
  }>>;
}>;

export async function loadFirstLaunchCohortReport(
  config: AdminAppConfig,
  filters: AnalyticsFilterState,
  signal: AbortSignal,
): Promise<FirstLaunchBreakdownReport> {
  const response = await runAdminQuery(config, buildFirstLaunchCohortSql(filters, "review-and-practice"), signal);
  const report = parseFirstLaunchCohortReport(response);
  return {
    generatedAtUtc: report.generatedAtUtc,
    groups: report.weeks.map(({ bucket, coveredRange, ...counts }) => ({
      ...counts,
      key: `${bucket.from} – ${bucket.to}`,
      cohort: { bucket, coveredRange },
    })),
  };
}
