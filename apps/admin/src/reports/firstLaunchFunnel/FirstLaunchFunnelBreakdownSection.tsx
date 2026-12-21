import { useMemo, type JSX } from "react";
import { unknownEventDeviceLabels } from "../../../../backend/src/levelOneReports/eventDeviceSql";
import type { FirstLaunchGroupByDimensionId } from "../../../../backend/src/levelOneReports/firstLaunch";
import { buildFunnelComparisonTint, getFunnelGroupColorScale } from "../../charts/chartPrimitives";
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
  type FunnelRangeReport,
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
import { buildFirstLaunchFunnelStages, firstLaunchSteps } from "./FirstLaunchFunnelSection";
import { firstLaunchFunnelTitle } from "./firstLaunchFunnelTitle";
import { firstLaunchFunnelAnchor, type FirstLaunchFunnelStepId } from "./firstLaunchFunnelAnchor";
import {
  firstLaunchFunnelStartDate,
  loadFirstLaunchCohortReport,
  loadFirstLaunchFunnelReport,
  type FirstLaunchBreakdownReport,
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
  loadReport: FunnelReportLoader<FirstLaunchBreakdownReport>;
}>;

const firstLaunchCohortDimensionId = "cohort-week";

export const firstLaunchCohortBreakdown: FirstLaunchFunnelBreakdown = {
  dimension: { id: firstLaunchCohortDimensionId, label: "Cohort" },
  loadReport: loadFirstLaunchCohortReport,
};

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

function buildCohortChartGroups(
  ranges: ReadonlyArray<FunnelRangeReport<FirstLaunchBreakdownReport>>,
): FunnelChartGroups<FirstLaunchFunnelStepId> {
  const [firstRange, secondRange] = ranges;
  const getColor = getFunnelGroupColorScale(ranges.flatMap(({ report }) => report.groups.map(({ key }) => key)));
  const groups = ranges.flatMap((range) => range.report.groups.map((group) => {
    const color = getColor(group.key);
    const coverage = group.cohort?.coveredRange;
    const label = ranges.length === 1 ? group.key : `${group.key} · ${range.key.toUpperCase()}`;
    return {
      key: `${range.key}:${group.key}`,
      label: coverage === null
        ? `${label} · Unavailable`
        : coverage !== undefined && coverage.from !== group.cohort?.bucket.from
          ? `${label} · Measured ${coverage.from} – ${coverage.to}`
          : label,
      color: range.key === "b" ? buildFunnelComparisonTint(color) : color,
      stages: buildFirstLaunchFunnelStages(group),
      unavailable: coverage === null,
    };
  }));
  return {
    kind: "groups",
    groups: groups.sort((left, right) => left.label.localeCompare(right.label)),
    rangeLabels: secondRange === undefined ? undefined : {
      a: formatFunnelRangeSeriesLabel(firstRange.key, firstRange.dateRange),
      b: formatFunnelRangeSeriesLabel(secondRange.key, secondRange.dateRange),
    },
  };
}

export function FirstLaunchFunnelBreakdownSection(
  props: FunnelReportProps & Readonly<{ breakdown: FirstLaunchFunnelBreakdown; showDropoffHeatmap?: boolean }>,
): JSX.Element {
  const dimension = props.breakdown.dimension;
  const isCohort = dimension.id === firstLaunchCohortDimensionId;
  const title = isCohort ? "Cohort funnel" : `${firstLaunchFunnelTitle} by ${dimension.label.toLowerCase()}`;
  const { state: loadState, retry } = useFunnelRangeReports(props, props.breakdown.loadReport, getErrorMessage);
  const chart = useMemo(() => {
    if (loadState.status !== "ready") {
      return null;
    }

    const allRanges = loadState.ranges.map((range) => ({
      ...range, available: range.dateRange.to >= firstLaunchFunnelStartDate,
    }));
    const covered = allRanges.filter((range) => range.available);
    const ranges = isCohort ? loadState.ranges : covered;
    const [firstRange, secondRange] = ranges;
    const noCoverageMessage = `${firstLaunchFunnelTitle} data is available from ${firstLaunchFunnelStartDate}.`;
    if (firstRange === undefined) {
      return { kind: "empty", ranges: allRanges, message: noCoverageMessage } as const;
    }

    const emptyMessage = covered.length === 0
      ? noCoverageMessage
      : covered.every((range) => range.report.groups.every((group) => group.firstLaunchCount === 0))
        ? "No first app launches match in the covered dates."
        : null;
    if (isCohort && ranges.some((range) => range.report.groups.length > 0)) {
      return {
        kind: "ready",
        groups: buildCohortChartGroups(ranges),
        dateRange: firstRange.dateRange,
        singleRangeLabel: null,
        note: emptyMessage,
        emptyRanges: emptyMessage === null ? undefined : allRanges,
      } as const;
    }

    if (emptyMessage !== null) {
      return { kind: "empty", ranges: allRanges, message: emptyMessage } as const;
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
      note: null,
    } as const;
  }, [dimension, isCohort, loadState]);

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
          steps={firstLaunchSteps}
          ranges={chart.ranges}
          note={<strong>{chart.message}</strong>}
        />
      ) : null}

      {chart?.kind === "ready" && chart.note !== null ? (
        <p className="activity-coverage-note">{chart.note}</p>
      ) : null}
      {chart?.kind === "ready" ? (
        <FunnelStepsChart
          anchor={firstLaunchFunnelAnchor}
          stages={noStages}
          groups={chart.groups}
          emptyRanges={chart.emptyRanges}
          countLabel="People"
          dateRange={chart.dateRange}
          dropoffHeatmap={props.showDropoffHeatmap ? { chartTitle: title, singleRangeLabel: chart.singleRangeLabel } : undefined}
        />
      ) : null}
    </section>
  );
}
