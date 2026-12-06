import { useMemo, type JSX } from "react";
import {
  buildFunnelGroupLabel,
  foldComparedFunnelGroups,
  foldFunnelGroups,
  type FunnelGroupByDimension,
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
  firstLaunchFunnelGroupByDimensions,
  loadFirstLaunchFunnelReport,
  type FirstLaunchFunnelReport,
} from "./query";

type FirstLaunchFunnelBreakdown = Readonly<{
  dimension: FunnelGroupByDimension;
  loadReport: FunnelReportLoader<FirstLaunchFunnelReport>;
}>;

/** One card per dimension, in picker order; built once here, because a card reloads whenever its loader changes. */
export const firstLaunchFunnelBreakdowns: ReadonlyArray<FirstLaunchFunnelBreakdown> = firstLaunchFunnelGroupByDimensions
  .map((dimension): FirstLaunchFunnelBreakdown => ({
    dimension,
    loadReport: (config, filters, signal) => loadFirstLaunchFunnelReport(config, filters, dimension, signal),
  }));

/** The groups replace the plain funnel's steps, so the chart is given none; one array, so a render is not a change. */
const noStages: ReadonlyArray<FunnelStage<FirstLaunchFunnelStepId>> = [];

/** The main chart above names the ranges' caveats once for the whole page. */
const noWarnings: ReadonlyArray<FunnelWarning> = [];

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : `Unexpected ${firstLaunchFunnelTitle} breakdown error.`;
}

function buildGroupCounts(
  dimension: FunnelGroupByDimension,
  report: FirstLaunchFunnelReport,
): ReadonlyArray<FunnelGroupCounts<FirstLaunchFunnelStepId>> {
  return report.groups.map((group) => ({
    key: group.key,
    label: buildFunnelGroupLabel(dimension, group.key),
    stages: buildFirstLaunchFunnelStages(group),
  }));
}

/**
 * The main chart's steps, with one bar per group of the selected dimension,
 * each group measured inside itself. Under a comparison every group draws its A and B bars as a pair.
 */
export function FirstLaunchFunnelBreakdownSection(
  props: FunnelReportProps & Readonly<{ breakdown: FirstLaunchFunnelBreakdown }>,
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
    return { kind: "ready", groups, dateRange: firstRange.dateRange } as const;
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
        />
      ) : null}
    </section>
  );
}
