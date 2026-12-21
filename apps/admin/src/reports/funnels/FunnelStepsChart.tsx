import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore, type JSX } from "react";
import { ChartAreaWithNote } from "../../charts/ChartAreaWithNote";
import { ChartColorKeyPlaceholder } from "../../charts/ChartLegends";
import { ChartTooltip, useChartTooltip } from "../../charts/ChartTooltip";
import { buildFunnelComparisonTint, chartWidth, neutralChartColor } from "../../charts/chartPrimitives";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import {
  parseFunnelAnchorStepId,
  subscribeToFunnelAnchorChanges,
  writeFunnelAnchorToUrl,
  type FunnelAnchor,
} from "./funnelAnchorUrl";
import { formatFunnelRangeSeriesLabel, type FunnelRangeKey } from "./funnelRangeReports";
import { FunnelDropoffHeatmap } from "./FunnelDropoffHeatmap";
import type { FunnelComparedGroup, FunnelGroup } from "./funnelGroupBy";
import {
  funnelChartHeight,
  renderEmptyFunnelStepsChart,
  renderFunnelStepsChart,
  type FunnelStepBar,
  type FunnelStepGroupBars,
} from "./funnelStepsRenderer";

/** A main-path step; its `id` is what the URL stores as the anchor, so a label can change freely. */
export type FunnelStage<StepId extends string> = Readonly<{
  id: StepId;
  label: string;
  count: number;
}>;

type FunnelComparisonLabels = Readonly<{ a: string; b: string }>;

/**
 * What a grouped chart draws: one coloured series per group, such as the A/B date range comparison,
 * or a date range comparison of groups, each drawn as a pair of bars in its own colour, range A solid
 * and range B a lighter tint of it, named by `rangeLabels` in the key.
 */
export type FunnelChartGroups<StepId extends string> =
  | Readonly<{
    kind: "groups";
    groups: ReadonlyArray<FunnelGroup<StepId>>;
    rangeLabels?: FunnelComparisonLabels;
  }>
  | Readonly<{
    kind: "range-pairs";
    rangeLabels: FunnelComparisonLabels;
    groups: ReadonlyArray<FunnelComparedGroup<StepId>>;
  }>;

/** The single series an ungrouped funnel draws; its key is never shown and never collides with a group key. */
const ungroupedFunnelGroupKey = "ungrouped";

export function formatPercentage(numerator: number, denominator: number): string {
  if (denominator === 0) {
    return "—";
  }

  return `${((numerator / denominator) * 100).toFixed(1)}%`;
}

/**
 * Every share is a plain ratio of two step counts. A funnel whose steps are counted on their own
 * rather than nested can therefore show a share above 100%, which is written as computed rather than capped.
 *
 * It is called once per group, so a grouped chart measures every group against that group's own
 * first step and its own anchor step rather than against the funnel as a whole.
 */
function buildFunnelStepBars<StepId extends string>(
  stages: ReadonlyArray<FunnelStage<StepId>>,
  anchorIndex: number,
): ReadonlyArray<FunnelStepBar> {
  const firstCount = stages[0]?.count ?? 0;
  const anchorCount = stages[anchorIndex]?.count ?? 0;
  return stages.map((stage, index) => {
    const previousStage = index === 0 ? undefined : stages[index - 1];
    return {
      label: stage.label,
      count: stage.count,
      shareOfFirstLabel: formatPercentage(stage.count, firstCount),
      shareOfAnchorLabel: index < anchorIndex ? "—" : formatPercentage(stage.count, anchorCount),
      shareOfPreviousLabel: previousStage === undefined ? "—" : formatPercentage(stage.count, previousStage.count),
    };
  });
}

type EmptyFunnelRange = Readonly<{
  key: FunnelRangeKey;
  dateRange: AnalyticsDateRange;
  available: boolean;
}>;

type EmptyFunnelSteps = ReadonlyArray<Readonly<{ label: string }>>;

function FunnelChartMeta(
  props: Readonly<{
    countLabel: string;
    dateRange: AnalyticsDateRange;
    rangeLabels?: FunnelComparisonLabels;
    emptyRanges?: ReadonlyArray<EmptyFunnelRange>;
  }>,
): JSX.Element {
  return (
    <div className="chart-meta">
      <div className="funnel-chart-heading">
        <span>{props.countLabel} reaching each step</span>
        {props.emptyRanges === undefined
          ? <span>Click a step to measure from it</span>
          : props.emptyRanges.some((range) => !range.available) ? <span>— means counts are unavailable</span> : null}
      </div>
      <div className="chart-meta-right">
        {props.rangeLabels === undefined
          ? <span>{props.dateRange.from} to {props.dateRange.to}, inclusive</span>
          : <><span>{props.rangeLabels.a}</span><span>{props.rangeLabels.b}</span></>}
      </div>
    </div>
  );
}

export function FunnelStepsLoadingChart(
  props: Readonly<{
    countLabel: string;
    dateRange: AnalyticsDateRange;
    isGrouped: boolean;
    label: string;
  }>,
): JSX.Element {
  return (
    <section className="chart-column funnel-chart-column">
      <div className="chart-shell">
        <FunnelChartMeta countLabel={props.countLabel} dateRange={props.dateRange} />
        {props.isGrouped ? <div className="funnel-group-key"><ChartColorKeyPlaceholder /></div> : null}
        <div className="funnel-chart-area">
          <div className="chart-scroll">
            {/* The ready chart's class, so the area keeps its minimum width in the same scroll container. */}
            <div className="funnel-steps-chart">
              <ChartAreaWithNote
                viewBoxWidth={chartWidth}
                viewBoxHeight={funnelChartHeight}
                note={null}
              >
                {null}
              </ChartAreaWithNote>
            </div>
          </div>
          {/* Outside the scroller, so it centers in the visible part rather than in the wider area. */}
          <p className="chart-area-note" aria-live="polite"><span>{props.label}</span></p>
        </div>
      </div>
    </section>
  );
}

function emptyFunnelValue(ranges: ReadonlyArray<EmptyFunnelRange>): string {
  return ranges.map((range) => {
    const value = range.available ? "0" : "—";
    return ranges.length === 1 ? value : `${range.key.toUpperCase()} ${value}`;
  }).join(" · ");
}

function EmptyFunnelPlot(props: Readonly<{
  steps: EmptyFunnelSteps;
  countLabel: string;
  ranges: ReadonlyArray<EmptyFunnelRange>;
}>): JSX.Element {
  const chartRef = useRef<SVGSVGElement | null>(null);
  const { steps, countLabel, ranges } = props;
  const value = emptyFunnelValue(ranges);
  useEffect(() => {
    if (chartRef.current !== null) {
      renderEmptyFunnelStepsChart(chartRef.current, steps.map((step) => step.label), countLabel, value);
    }
  }, [steps, countLabel, value]);

  return (
    <div className="chart-scroll">
      <div className="funnel-steps-chart funnel-steps-empty">
        <ChartAreaWithNote viewBoxWidth={chartWidth} viewBoxHeight={funnelChartHeight} note={null}>
          <svg
            ref={chartRef}
            role="img"
            aria-label={`${countLabel} at each step: ${value.replaceAll("—", "unavailable")}. ${steps.map((step) => step.label).join(", ")}`}
          />
        </ChartAreaWithNote>
      </div>
    </div>
  );
}

export function FunnelStepsEmptyChart(props: Readonly<{
  countLabel: string;
  steps: EmptyFunnelSteps;
  ranges: ReadonlyArray<EmptyFunnelRange>;
  note: JSX.Element;
}>): JSX.Element {
  const [first, second] = props.ranges;
  if (first === undefined) {
    throw new Error("An empty funnel chart needs its selected date range.");
  }

  return (
    <section className="chart-column funnel-chart-column">
      <div className="chart-shell">
        <FunnelChartMeta
          countLabel={props.countLabel}
          dateRange={first.dateRange}
          rangeLabels={second === undefined ? undefined : {
            a: formatFunnelRangeSeriesLabel(first.key, first.dateRange),
            b: formatFunnelRangeSeriesLabel(second.key, second.dateRange),
          }}
          emptyRanges={props.ranges}
        />
        <EmptyFunnelPlot steps={props.steps} countLabel={props.countLabel} ranges={props.ranges} />
        <p className="chart-notes-key funnel-empty-note">{props.note}</p>
      </div>
    </section>
  );
}

/**
 * One funnel's step chart with its click-to-anchor state. Mount it only once the funnel has something
 * to draw. The anchor is read from the URL and written back on every click, so a reload reopens the
 * same anchor and every chart of the funnel on the page follows the click; only a click moves it, and
 * `null` is the default view, measured from the first step. The anchor is one choice for the whole
 * chart: clicking a step re-bases every group on its own count at that step.
 */
export function FunnelStepsChart<StepId extends string>(
  props: Readonly<{
    anchor: FunnelAnchor<StepId>;
    /** The main path in chart order. */
    stages: ReadonlyArray<FunnelStage<StepId>>;
    /**
     * The groups, which replace `stages`; each carries the funnel's full step list in the same order.
     * `undefined` is the ungrouped chart: `stages` becomes the single group everything below draws, so
     * there is one rendering path either way.
     */
    groups: FunnelChartGroups<StepId> | undefined;
    /** What one counted row is, plural: the chart heading. */
    countLabel: string;
    dateRange: AnalyticsDateRange;
    /** Cohort weeks keep their legend and heatmap even when nobody entered. */
    emptyRanges?: ReadonlyArray<EmptyFunnelRange>;
    dropoffHeatmap?: Readonly<{ chartTitle: string; singleRangeLabel: string | null }>;
  }>,
): JSX.Element {
  const anchorStepId = useSyncExternalStore(
    subscribeToFunnelAnchorChanges,
    () => parseFunnelAnchorStepId(new URLSearchParams(window.location.search), props.anchor),
  );
  const { tooltipState, tooltipHandlers } = useChartTooltip();
  const propsGroups = props.groups;
  const hasDropoffHeatmap = props.dropoffHeatmap !== undefined;
  // PASSED GROUPS ARE WHAT MAKE THE CHART GROUPED, not how many there are: a passed series is always
  // drawn in its own colour and named in the key, so it can never read as the plain funnel.
  const isGrouped = propsGroups !== undefined;
  // Every group carries the same steps in the same order, so the first one names the funnel's steps.
  const chartStages = useMemo<ReadonlyArray<FunnelStage<StepId>>>(() => {
    if (propsGroups === undefined) {
      return props.stages;
    }

    return (propsGroups.kind === "groups" ? propsGroups.groups[0]?.stages : propsGroups.groups[0]?.aStages) ?? [];
  }, [propsGroups, props.stages]);
  const anchorIndex = Math.max(0, chartStages.findIndex((stage) => stage.id === anchorStepId));
  const groupBars = useMemo<ReadonlyArray<FunnelStepGroupBars>>(() => {
    if (propsGroups === undefined) {
      return [{
        key: ungroupedFunnelGroupKey,
        label: props.countLabel,
        color: "var(--accent)",
        pairKey: ungroupedFunnelGroupKey,
        pairedRange: null,
        steps: buildFunnelStepBars(props.stages, anchorIndex),
      }];
    }

    if (propsGroups.kind === "groups") {
      return propsGroups.groups.map((group) => ({
        key: group.key,
        label: group.label,
        color: group.color,
        pairKey: group.key,
        pairedRange: null,
        steps: buildFunnelStepBars(group.stages, anchorIndex),
        unavailable: group.unavailable,
      }));
    }

    // The range is a prefix of the bar's key, so a group key can never collide with another bar's.
    return propsGroups.groups.flatMap((group): ReadonlyArray<FunnelStepGroupBars> => [
      {
        key: `a:${group.key}`,
        label: group.label,
        color: group.color,
        pairKey: group.key,
        pairedRange: "a",
        steps: buildFunnelStepBars(group.aStages, anchorIndex),
      },
      {
        key: `b:${group.key}`,
        label: group.label,
        color: buildFunnelComparisonTint(group.color),
        pairKey: group.key,
        pairedRange: "b",
        steps: buildFunnelStepBars(group.bStages, anchorIndex),
      },
    ]);
  }, [propsGroups, props.countLabel, props.stages, anchorIndex]);
  /** Selecting the current anchor or the first step returns to the default view and clears the URL. */
  const selectAnchorStep = useCallback((stepIndex: number): void => {
    const selectedStepId = chartStages[stepIndex]?.id ?? null;
    const nextStepId = stepIndex === 0 || selectedStepId === anchorStepId ? null : selectedStepId;
    writeFunnelAnchorToUrl(props.anchor, nextStepId);
  }, [anchorStepId, chartStages, props.anchor]);

  const chartRef = useRef<SVGSVGElement | null>(null);
  useEffect(() => {
    const svgElement = chartRef.current;
    if (svgElement === null || props.emptyRanges !== undefined) {
      return;
    }

    renderFunnelStepsChart({
      svgElement,
      groups: groupBars,
      isGrouped,
      hasDropoffHeatmap,
      countLabel: props.countLabel,
      anchorIndex,
      onSelectStep: selectAnchorStep,
      tooltipHandlers,
    });
  }, [anchorIndex, groupBars, hasDropoffHeatmap, isGrouped, props.countLabel, props.emptyRanges, selectAnchorStep, tooltipHandlers]);

  return (
    <section className="chart-column funnel-chart-column">
      <div className="chart-shell">
        <FunnelChartMeta
          countLabel={props.countLabel}
          dateRange={props.dateRange}
          emptyRanges={props.emptyRanges}
          rangeLabels={propsGroups?.kind === "groups" ? propsGroups.rangeLabels : undefined}
        />
        {/* The same key markup the platform charts use, so a colour key reads the same everywhere. */}
        {propsGroups?.kind === "groups" ? (
          <div className="platform-key funnel-group-key" aria-label="Funnel group color key">
            {groupBars.map((group) => (
              <span key={group.key} className="platform-key-item">
                <span className="platform-key-swatch" style={{ backgroundColor: group.color }} />
                <span>{group.label}</span>
              </span>
            ))}
          </div>
        ) : null}
        {/* Each group's swatch shows both of its tints; the last two entries say which tint is which range. */}
        {propsGroups?.kind === "range-pairs" ? (
          <div className="platform-key funnel-group-key" aria-label="Funnel group color key">
            {propsGroups.groups.map((group) => (
              <span key={group.key} className="platform-key-item">
                <span
                  className="platform-key-swatch"
                  style={{ background: `linear-gradient(90deg, ${group.color} 50%, ${buildFunnelComparisonTint(group.color)} 50%)` }}
                />
                <span>{group.label}</span>
              </span>
            ))}
            <span className="platform-key-item">
              <span className="platform-key-swatch" style={{ backgroundColor: neutralChartColor }} />
              <span>Solid: {propsGroups.rangeLabels.a}</span>
            </span>
            <span className="platform-key-item">
              <span className="platform-key-swatch" style={{ backgroundColor: buildFunnelComparisonTint(neutralChartColor) }} />
              <span>Light: {propsGroups.rangeLabels.b}</span>
            </span>
          </div>
        ) : null}
        {props.emptyRanges === undefined ? (
          <div className="chart-scroll">
            <div className="funnel-steps-chart">
              <ChartAreaWithNote
                viewBoxWidth={chartWidth}
                viewBoxHeight={funnelChartHeight}
                note={null}
              >
                <svg ref={chartRef} role="group" aria-label="Funnel steps; select a step to measure later steps from it" />
              </ChartAreaWithNote>
            </div>
          </div>
        ) : (
          <EmptyFunnelPlot steps={chartStages} countLabel={props.countLabel} ranges={props.emptyRanges} />
        )}
        {props.dropoffHeatmap === undefined ? null : (
          <FunnelDropoffHeatmap
            {...props.dropoffHeatmap}
            groups={groupBars}
            isGrouped={isGrouped}
            rangeLabels={propsGroups?.kind === "range-pairs" ? propsGroups.rangeLabels : undefined}
          />
        )}
      </div>
      <ChartTooltip {...tooltipState} />
    </section>
  );
}
