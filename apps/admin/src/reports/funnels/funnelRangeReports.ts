import { useCallback, useMemo } from "react";
import { dailyTotalBarColor } from "../../charts/chartPrimitives";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange, AnalyticsFilterState } from "../../filters/analyticsFilters";
import { normalizeAnalyticsFilterState } from "../../filters/analyticsFiltersUrl";
import { useReportQuery, useSettledReportSelection, type ReportRangeLoadState } from "../levelOneMetrics/useReportRange";
import type { FunnelReportProps } from "./funnelSections";
import type { FunnelChartGroups, FunnelStage } from "./FunnelStepsChart";

// A funnel card counts its report on the main range A and, when the Journeys bar sets a comparison
// range, once more on range B with every other filter unchanged; the chart then draws the two as
// series side by side, each measured from its own first step.

export type FunnelRangeKey = "a" | "b";

/** One range a funnel card counted. */
export type FunnelRangeReport<Report> = Readonly<{
  key: FunnelRangeKey;
  /** `null` without a comparison, so a single-range card reads as it always has. */
  seriesLabel: string | null;
  dateRange: AnalyticsDateRange;
  report: Report;
}>;

/** Ready holds A first, then B when a comparison range is set. */
export type FunnelRangeReportsState<Report> =
  | Readonly<{ status: "loading" }>
  | Readonly<{ status: "error"; message: string }>
  | Readonly<{ status: "ready"; ranges: ReadonlyArray<FunnelRangeReport<Report>> }>;

/** Must be stable across renders, as a module-level function is, because the load reruns when it changes. */
export type FunnelReportLoader<Report> = (
  config: AdminAppConfig,
  filters: AnalyticsFilterState,
  signal: AbortSignal,
) => Promise<Report>;

// A takes the accent the single-range chart draws in, so the main range keeps its colour when a
// comparison is added.
const funnelRangeColors: Readonly<Record<FunnelRangeKey, string>> = {
  a: dailyTotalBarColor,
  b: "#4e79a7",
};

const loadingState = { status: "loading" } as const;

export function formatFunnelRangeSeriesLabel(key: FunnelRangeKey, dateRange: AnalyticsDateRange): string {
  return `${key.toUpperCase()} · ${dateRange.from} – ${dateRange.to}`;
}

/** What one range queries: the shared selection on that range's dates, without the comparison. */
function buildFunnelRangeRequest(
  filters: AnalyticsFilterState,
  dateRange: AnalyticsDateRange,
): AnalyticsFilterState {
  return normalizeAnalyticsFilterState({ ...filters, dateRange, comparisonDateRange: null });
}

export function useFunnelRangeReports<Report>(
  props: FunnelReportProps,
  loadReport: FunnelReportLoader<Report>,
  getErrorMessage: (error: unknown) => string,
): Readonly<{
  state: FunnelRangeReportsState<Report>;
  primary: FunnelRangeReport<Report> | null;
  retry: () => void;
}> {
  const { config, filters, isRangeLoading, onTerminalAdminError } = props;
  const { dateRange, comparisonDateRange } = filters;
  const selectionA = useSettledReportSelection(buildFunnelRangeRequest(filters, dateRange), isRangeLoading);
  const selectionB = useSettledReportSelection(
    comparisonDateRange === null ? null : buildFunnelRangeRequest(filters, comparisonDateRange),
    isRangeLoading,
  );
  const load = useCallback((selection: AnalyticsFilterState, signal: AbortSignal) =>
    loadReport(config, selection, signal), [config, loadReport]);
  const { state: rangeA, retry: retryA } = useReportQuery(config, selectionA, load, getErrorMessage, onTerminalAdminError);
  const { state: rangeB, retry: retryB } = useReportQuery(config, selectionB, load, getErrorMessage, onTerminalAdminError);
  const retry = rangeA.status === "error" ? retryA : retryB;
  const state = useMemo(
    () => combineRanges(dateRange, comparisonDateRange, rangeA, rangeB),
    [dateRange, comparisonDateRange, rangeA, rangeB],
  );
  const primary: FunnelRangeReport<Report> | null = rangeA.status === "ready" ? {
    key: "a",
    seriesLabel: comparisonDateRange === null ? null : formatFunnelRangeSeriesLabel("a", filters.dateRange),
    dateRange: filters.dateRange,
    report: rangeA.report,
  } : null;

  return { state, primary, retry };
}

function combineRanges<Report>(
  dateRange: AnalyticsDateRange,
  comparisonDateRange: AnalyticsDateRange | null,
  rangeA: ReportRangeLoadState<Report>,
  rangeB: ReportRangeLoadState<Report>,
): FunnelRangeReportsState<Report> {
  if (rangeA.status === "error") return rangeA;
  if (comparisonDateRange !== null && rangeB.status === "error") return rangeB;
  if (rangeA.status !== "ready") return loadingState;
  if (comparisonDateRange === null) {
    return { status: "ready", ranges: [{ key: "a", seriesLabel: null, dateRange, report: rangeA.report }] };
  }
  if (rangeB.status !== "ready") return loadingState;
  return {
    status: "ready",
    ranges: [
      { key: "a", seriesLabel: formatFunnelRangeSeriesLabel("a", dateRange), dateRange, report: rangeA.report },
      { key: "b", seriesLabel: formatFunnelRangeSeriesLabel("b", comparisonDateRange), dateRange: comparisonDateRange, report: rangeB.report },
    ],
  };
}

/**
 * The series `FunnelStepsChart` draws for a comparison, one per range in its own colour and named
 * with its dates, or `undefined` for a single range, which keeps the plain chart.
 */
export function buildFunnelRangeGroups<StepId extends string>(
  ranges: ReadonlyArray<Readonly<{
    key: FunnelRangeKey;
    seriesLabel: string | null;
    stages: ReadonlyArray<FunnelStage<StepId>>;
  }>>,
): FunnelChartGroups<StepId> | undefined {
  const groups = ranges.flatMap((range) => (range.seriesLabel === null ? [] : [{
    key: range.key,
    label: range.seriesLabel,
    color: funnelRangeColors[range.key],
    stages: range.stages,
  }]));

  return groups.length === 0 ? undefined : { kind: "groups", groups };
}

/** A note about one range, named by its series once two ranges share the card. */
export function formatFunnelRangeNote(seriesLabel: string | null, note: string): string {
  return seriesLabel === null ? note : `${seriesLabel}: ${note}`;
}
