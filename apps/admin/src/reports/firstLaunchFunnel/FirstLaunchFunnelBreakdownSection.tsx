import { useMemo, type JSX } from "react";
import { unknownEventDeviceLabels } from "../../../../backend/src/levelOneReports/eventDeviceSql";
import type { FirstLaunchGroupByDimensionId } from "../../../../backend/src/levelOneReports/firstLaunch";
import {
  buildFunnelGroupLabel,
  foldComparedFunnelGroups,
  foldFunnelGroups,
  platformFunnelGroupByDimensionId,
  type FunnelGroupByField,
  type FunnelGroupCounts,
} from "../funnels/funnelGroupBy";
import {
  formatFunnelRangeSeriesLabel,
  useFunnelRangeReports,
  type FunnelReportLoader,
} from "../funnels/funnelRangeReports";
import { FunnelSectionHeader } from "../funnels/FunnelSectionHeader";
import type { FunnelReportProps } from "../funnels/funnelSections";
import {
  FunnelStepsChart,
  FunnelStepsEmptyChart,
  FunnelStepsLoadingChart,
  type FunnelChartGroups,
  type FunnelStage,
} from "../funnels/FunnelStepsChart";
import type { FunnelWarning } from "../funnels/funnelWarnings";
import { buildFirstLaunchFunnelStages } from "./FirstLaunchFunnelSection";
import { firstLaunchFunnelTitle } from "./firstLaunchFunnelTitle";
import { firstLaunchFunnelAnchor, type FirstLaunchFunnelStepId } from "./firstLaunchFunnelAnchor";
import {
  firstLaunchFunnelStartDate,
  loadFirstLaunchFunnelReport,
  type FirstLaunchFunnelReport,
} from "./query";

const firstLaunchBreakdownFields: Readonly<Record<FirstLaunchGroupByDimensionId, Omit<FunnelGroupByField, "id">>> = {
  [platformFunnelGroupByDimensionId]: { label: "Platform" },
  device: { label: "Device", pinnedGroupKeys: unknownEventDeviceLabels },
  "app-version": { label: "App version" },
  country: { label: "Connection country" },
  language: { label: "App interface language" },
  "sign-in-state": { label: "Sign-in state" },
};

export type FirstLaunchFunnelBreakdown = Readonly<{
  dimension: FunnelGroupByField;
  loadReport: FunnelReportLoader<FirstLaunchFunnelReport>;
}>;

/** Call once per page definition because a card reloads whenever its loader changes. */
export function buildFirstLaunchFunnelBreakdowns(
  dimensionIds: ReadonlyArray<FirstLaunchGroupByDimensionId>,
): ReadonlyArray<FirstLaunchFunnelBreakdown> {
  return dimensionIds.map((id) => ({
    dimension: { id, ...firstLaunchBreakdownFields[id] },
    loadReport: (config, filters, signal) => loadFirstLaunchFunnelReport(config, filters, id, signal),
  }));
}

/** The groups replace the plain funnel's steps, so the chart is given none; one array, so a render is not a change. */
const noStages: ReadonlyArray<FunnelStage<FirstLaunchFunnelStepId>> = [];

/** The main chart above names the ranges' caveats once for the whole page. */
const noWarnings: ReadonlyArray<FunnelWarning> = [];

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : `Unexpected ${firstLaunchFunnelTitle} breakdown error.`;
}

function buildGroupCounts(
  dimension: FunnelGroupByField,
  report: FirstLaunchFunnelReport,
): ReadonlyArray<FunnelGroupCounts<FirstLaunchFunnelStepId>> {
  return report.groups.map((group) => ({
    key: group.key,
    label: buildFunnelGroupLabel(dimension, group.key),
    stages: buildFirstLaunchFunnelStages(group),
  }));
}

export function FirstLaunchFunnelBreakdownSection(
  props: FunnelReportProps & Readonly<{ breakdown: FirstLaunchFunnelBreakdown; showDropoffHeatmap?: boolean }>,
): JSX.Element {
  const dimension = props.breakdown.dimension;
  const title = `${firstLaunchFunnelTitle} by ${dimension.label.toLowerCase()}`;
  const { state: loadState, retry } = useFunnelRangeReports(props, props.breakdown.loadReport, getErrorMessage);
  const chart = useMemo(() => {
    if (loadState.status !== "ready") {
      return null;
    }

    const covered = loadState.ranges.filter((range) => range.dateRange.to >= firstLaunchFunnelStartDate);
    const [firstRange, secondRange] = covered;
    if (firstRange === undefined) {
      return { kind: "empty", message: `${firstLaunchFunnelTitle} data is available from ${firstLaunchFunnelStartDate}.` } as const;
    }
    if (covered.every((range) => range.report.groups.every((group) => group.firstLaunchCount === 0))) {
      return { kind: "empty", message: "No first app launches match in the covered dates." } as const;
    }

    const firstCounts = buildGroupCounts(dimension, firstRange.report);
    const groups: FunnelChartGroups<FirstLaunchFunnelStepId> = secondRange === undefined
      ? { kind: "groups", groups: foldFunnelGroups(dimension, firstCounts) }
      : {
        kind: "range-pairs",
        rangeLabels: {
          a: formatFunnelRangeSeriesLabel(firstRange.key, firstRange.dateRange),
          b: formatFunnelRangeSeriesLabel(secondRange.key, secondRange.dateRange),
        },
        groups: foldComparedFunnelGroups(dimension, firstCounts, buildGroupCounts(dimension, secondRange.report)),
      };
    return {
      kind: "ready",
      groups,
      dateRange: firstRange.dateRange,
      singleRangeLabel: secondRange === undefined ? firstRange.seriesLabel : null,
    } as const;
  }, [dimension, loadState]);

  return (
    <section className="dashboard-section funnel-report" data-testid={`funnel-first-launch-by-${dimension.id}`}>
      <FunnelSectionHeader funnelId={firstLaunchFunnelAnchor.funnelId} title={title} warnings={noWarnings} onDetailsNavigate={null} />

      {loadState.status === "error" ? <div className="report-state report-state-error"><strong>Funnel query failed.</strong><span>{loadState.message}</span><button className="filter-button" type="button" onClick={retry}>Retry</button></div> : null}

      {loadState.status === "loading" ? (
        <FunnelStepsLoadingChart
          countLabel="People"
          dateRange={props.filters.dateRange}
          isGrouped
          label={`Loading ${title.toLowerCase()}…`}
        />
      ) : null}
      {chart?.kind === "empty" ? (
        <FunnelStepsEmptyChart
          countLabel="People"
          dateRange={props.filters.dateRange}
          isGrouped
          note={<strong>{chart.message}</strong>}
        />
      ) : null}

      {chart?.kind === "ready" ? (
        <FunnelStepsChart
          anchor={firstLaunchFunnelAnchor}
          stages={noStages}
          groups={chart.groups}
          countLabel="People"
          dateRange={chart.dateRange}
          dropoffHeatmap={props.showDropoffHeatmap ? { chartTitle: title, singleRangeLabel: chart.singleRangeLabel } : undefined}
        />
      ) : null}
    </section>
  );
}
