import * as d3 from "d3";
import { chartMargin, neutralChartColor, stackedChartHeight, type ChartTooltipHandlers } from "./chartPrimitives";
import { renderChartNotes, type PlacedChartNote } from "./chartNotes";
import { renderMeaningfulActivityFrame, renderMeaningfulActivityHitTargets } from "./meaningfulActivityFrame";
import { breakdownUnknownValue } from "../../../backend/src/levelOneReports/breakdownValueSql";
export { breakdownUnknownValue } from "../../../backend/src/levelOneReports/breakdownValueSql";

/** The series a breakdown sums every value outside its top values into. */
export const breakdownOtherValue = "Other";

const breakdownUnknownColor = "#bab0ac";

// Keep the Tableau colours first and reserve its grey for Unknown.
const breakdownValuePalette: ReadonlyArray<string> = [...d3.schemeTableau10.slice(0, 9), ...d3.schemeSet2.slice(0, 4)];

/** One bar: its count per value, or null when the bar is unavailable; a not final bar is drawn faded. */
export type StackedBreakdownBar = Readonly<{
  key: string;
  countsByValue: ReadonlyMap<string, number> | null;
  notFinal: boolean;
}>;

type MeasuredBreakdownBar = Readonly<{
  key: string;
  countsByValue: ReadonlyMap<string, number>;
  notFinal: boolean;
}>;

/** Colours by value: Other and Unknown in neutral greys, every other value the next palette colour in stack order. */
export function buildBreakdownValueColors(values: ReadonlyArray<string>): ReadonlyMap<string, string> {
  const coloredValues = values.filter((value) => value !== breakdownOtherValue && value !== breakdownUnknownValue);
  if (coloredValues.length > breakdownValuePalette.length) {
    throw new Error(`A breakdown has ${coloredValues.length} values, but its palette holds ${breakdownValuePalette.length}.`);
  }

  return new Map(values.map((value) => {
    if (value === breakdownOtherValue) return [value, neutralChartColor];
    if (value === breakdownUnknownValue) return [value, breakdownUnknownColor];
    return [value, breakdownValuePalette[coloredValues.indexOf(value)]];
  }));
}

export function sumBreakdownBar(countsByValue: ReadonlyMap<string, number>): number {
  return d3.sum(countsByValue.values());
}

export type BreakdownChart = Readonly<{
  compactSize?: Pick<DOMRectReadOnly, "width" | "height">;
  svgElement: SVGSVGElement;
  bars: ReadonlyArray<StackedBreakdownBar>;
  values: ReadonlyArray<string>;
  getValueColor: (value: string) => string;
  notes: ReadonlyArray<PlacedChartNote>;
  yLabel: string;
  xLabel: string;
  formatTick: (key: string) => string;
  getLabel: (key: string) => string;
  getTooltipHtml: (key: string) => string;
  tooltipHandlers: ChartTooltipHandlers;
}>;

type BreakdownSegment = Readonly<{
  key: string;
  value: string;
  notFinal: boolean;
  low: number;
  high: number;
  offset: number;
  width: number;
}>;

function renderBreakdownChart(
  params: BreakdownChart,
  segments: ReadonlyArray<BreakdownSegment>,
  peak: number,
): void {
  const keys = params.bars.map((bar) => bar.key);
  const y = d3.scaleLinear().domain([0, Math.max(1, peak)]).nice();
  const formatCount = d3.format(",d");
  const compact = params.compactSize === undefined ? undefined : {
    width: params.compactSize.width,
    height: params.compactSize.height,
    margin: {
      top: chartMargin.top, right: 14, bottom: 72,
      // Allow for the rotated first date and roughly 8px per digit beside the y-axis title.
      left: Math.max(64, 36 + 8 * formatCount(y.domain()[1]).length),
    },
  };
  const margin = compact?.margin ?? chartMargin;
  y.range([(compact?.height ?? stackedChartHeight) - margin.top - margin.bottom, 0]);
  const frame = renderMeaningfulActivityFrame(params.svgElement, keys, y, y.ticks(compact ? 4 : 6).filter(Number.isInteger),
    params.yLabel, params.xLabel, formatCount, params.formatTick, compact);
  const bucketWidth = frame.x.bandwidth();
  frame.group.selectAll(".bar-segment").data(segments).join("rect")
    .attr("class", "bar-segment").classed("bar-segment-not-final", (segment) => segment.notFinal)
    .attr("fill", (segment) => params.getValueColor(segment.value))
    .attr("x", (segment) => (frame.x(segment.key) ?? 0) + segment.offset * bucketWidth)
    .attr("width", (segment) => segment.width * bucketWidth)
    .attr("y", (segment) => y(segment.high)).attr("height", (segment) => y(segment.low) - y(segment.high)).attr("rx", 2);
  renderMeaningfulActivityHitTargets(frame, keys, params.getLabel, params.getTooltipHtml, params.tooltipHandlers);
  renderChartNotes(frame.group, frame.x, frame.innerHeight, params.notes, params.tooltipHandlers, compact ? "tag" : undefined);
}

/** Bars stacked in `values` order from the bottom; an unavailable bar draws nothing. */
export function renderStackedBreakdownChart(params: BreakdownChart): void {
  const measuredBars = params.bars.filter((bar): bar is MeasuredBreakdownBar => bar.countsByValue !== null);
  const peak = d3.max(measuredBars, (bar) => sumBreakdownBar(bar.countsByValue)) ?? 0;
  const layers = d3.stack<MeasuredBreakdownBar, string>()
    .keys(params.values)
    .value((bar, value) => bar.countsByValue.get(value) ?? 0)(measuredBars);
  const segments = layers.flatMap((layer) => layer
    .map((point) => ({
      key: point.data.key, value: layer.key, notFinal: point.data.notFinal,
      low: point[0], high: point[1], offset: 0, width: 1,
    }))
    .filter((segment) => segment.high > segment.low));
  renderBreakdownChart(params, segments, peak);
}

export function renderGroupedBreakdownChart(params: BreakdownChart): void {
  const bands = d3.scaleBand<string>().domain(params.values).range([0, 1]).paddingInner(0.12);
  const width = bands.bandwidth();
  const segments = params.bars.flatMap((bar) => params.values.flatMap((value): ReadonlyArray<BreakdownSegment> => {
    const count = bar.countsByValue?.get(value) ?? 0;
    return count > 0
      ? [{ key: bar.key, value, notFinal: bar.notFinal, low: 0, high: count, offset: bands(value) ?? 0, width }]
      : [];
  }));
  renderBreakdownChart(params, segments, d3.max(segments, (segment) => segment.high) ?? 0);
}
