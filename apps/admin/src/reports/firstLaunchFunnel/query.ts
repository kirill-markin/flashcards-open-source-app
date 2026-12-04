import { runAdminQuery } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsFilterState } from "../../filters/analyticsFilters";
import { platformFunnelGroupByDimensionId, unresolvedFunnelGroupKey, type FunnelGroupByDimension } from "../funnels/funnelGroupBy";
import {
  appUiLanguageGroupByDimensionId,
  appVersionGroupByDimensionId,
  buildFirstLaunchFunnelSql as buildSharedFirstLaunchFunnelSql,
  connectionCountryGroupByDimensionId,
  parseFirstLaunchFunnelReport,
  signInStateGroupByDimensionId,
  type FirstLaunchFunnelReport,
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

/**
 * What this funnel offers in its `Group by` field, in picker order.
 *
 * Each expression yields exactly one key per person in the cohort, so the groups partition the
 * funnel and still sum to it. Country and language read the per-actor sources joined beside the
 * cohort, sign-in state and app version the first launch's own row, and any of them can be NULL for
 * somebody it cannot place, which the query folds into the `Unresolved` group.
 */
export const firstLaunchFunnelGroupByDimensions: ReadonlyArray<FunnelGroupByDimension> = [
  {
    id: platformFunnelGroupByDimensionId,
    label: "Platform",
    // The FIRST launch's platform rather than any later one, which is what the funnel is anchored on.
    // A person the cohort kept launched on iOS, Android or web first, so an iOS or Android launch at
    // that same instant names it and anything else means web; two launches at the same microsecond
    // on different platforms read as iOS, then Android, the same tie the cohort itself accepts.
    buildGroupKeySql: () => [
      "CASE",
      "  WHEN cohort.first_ios_launch_at = cohort.first_launch_at THEN 'ios'",
      "  WHEN cohort.first_android_launch_at = cohort.first_launch_at THEN 'android'",
      "  ELSE 'web'",
      "END",
    ].join("\n"),
  },
  {
    id: connectionCountryGroupByDimensionId,
    label: "Connection country",
    buildGroupKeySql: () => "actor_country.country",
  },
  {
    id: appUiLanguageGroupByDimensionId,
    label: "App interface language",
    buildGroupKeySql: () => "actor_language.ui_locale",
  },
  {
    id: signInStateGroupByDimensionId,
    label: "Sign-in state",
    buildGroupKeySql: () => [
      "CASE anchor_launch.trust_level",
      "  WHEN 'guest_client' THEN 'Guest'",
      "  WHEN 'authenticated_client' THEN 'Signed in'",
      "  ELSE anchor_launch.trust_level",
      "END",
    ].join("\n"),
  },
  {
    id: appVersionGroupByDimensionId,
    label: "App version",
    buildGroupKeySql: () => "NULLIF(anchor_launch.app_version, '')",
  },
];

export function buildFirstLaunchFunnelSql(
  filters: AnalyticsFilterState,
  groupByDimension: FunnelGroupByDimension | null,
): string {
  return buildSharedFirstLaunchFunnelSql(filters, groupByDimension === null ? null : {
    id: groupByDimension.id,
    keySql: groupByDimension.buildGroupKeySql(filters),
    unresolvedKey: unresolvedFunnelGroupKey,
  });
}

export async function loadFirstLaunchFunnelReport(
  config: AdminAppConfig,
  filters: AnalyticsFilterState,
  groupByDimension: FunnelGroupByDimension | null,
  signal: AbortSignal,
): Promise<FirstLaunchFunnelReport> {
  const response = await runAdminQuery(
    config,
    buildFirstLaunchFunnelSql(filters, groupByDimension),
    signal,
  );
  return parseFirstLaunchFunnelReport(response);
}
