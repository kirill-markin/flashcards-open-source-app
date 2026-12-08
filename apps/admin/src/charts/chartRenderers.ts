import * as d3 from "d3";
import { renderChartNotes, type PlacedChartNote } from "./chartNotes";
import {
  chartMargin,
  chartWidth,
  dailyTotalBarColor,
  simpleChartHeight,
  stackedChartHeight,
  type ChartTooltipHandlers,
  type MatrixChartEntry,
  type PackageColorScale,
  type StackedChartRectEntry,
} from "./chartPrimitives";
import { escapeHtml, formatCompactDateLabel, formatDateRangeLabel } from "./formatting";

type ChartFrameParams = Readonly<{
  chartHeight: number;
  x: d3.ScaleBand<string>;
  y: d3.ScaleLinear<number, number>;
  tickDates: ReadonlyArray<string>;
  formatTickLabel: (date: string) => string;
  yAxisLabel: string;
  xAxisLabel: string;
}>;

type KeyedStackedBarChartParams = Readonly<{
  svgElement: SVGSVGElement;
  dates: ReadonlyArray<string>;
  tickDates: ReadonlyArray<string>;
  matrix: ReadonlyArray<MatrixChartEntry>;
  keys: ReadonlyArray<string>;
  getKeyColor: (key: string) => string;
  getKeyLabel: (key: string) => string;
  peakStackedValue: number;
  yAxisLabel: string;
  xAxisLabel: string;
  formatTickLabel: (date: string) => string;
  formatTitleLabel: (date: string) => string;
  buildTooltipMetricsHtml: (entry: StackedChartRectEntry) => string;
  tooltipHandlers: ChartTooltipHandlers;
}>;

type DailyTotalEntry = Readonly<{
  date: string;
  value: number;
}>;

type DailyTotalBarChartParams = Readonly<{
  svgElement: SVGSVGElement;
  dates: ReadonlyArray<string>;
  tickDates: ReadonlyArray<string>;
  today: string;
  notes: ReadonlyArray<PlacedChartNote>;
  totalsByDate: ReadonlyMap<string, number>;
  peakDailyTotal: number;
  yAxisLabel: string;
  xAxisLabel: string;
  tooltipMetricLabel: string;
  tooltipHandlers: ChartTooltipHandlers;
}>;

type KeyedStackedBarChartFrame = Readonly<{
  group: d3.Selection<SVGGElement, unknown, null, undefined>;
  x: d3.ScaleBand<string>;
  y: d3.ScaleLinear<number, number>;
}>;

export type RenderDailyFriendInvitationsChartParams = Readonly<{
  svgElement: SVGSVGElement;
  dates: ReadonlyArray<string>;
  tickDates: ReadonlyArray<string>;
  today: string;
  notes: ReadonlyArray<PlacedChartNote>;
  friendInvitationsByDate: ReadonlyMap<string, number>;
  peakDailyFriendInvitations: number;
  tooltipHandlers: ChartTooltipHandlers;
}>;

export type RenderDailyFriendConnectionsChartParams = Readonly<{
  svgElement: SVGSVGElement;
  dates: ReadonlyArray<string>;
  tickDates: ReadonlyArray<string>;
  today: string;
  notes: ReadonlyArray<PlacedChartNote>;
  friendConnectionsByDate: ReadonlyMap<string, number>;
  peakDailyFriendConnections: number;
  tooltipHandlers: ChartTooltipHandlers;
}>;

export type RenderCatalogInstallsByPackageChartParams = Readonly<{
  svgElement: SVGSVGElement;
  dates: ReadonlyArray<string>;
  tickDates: ReadonlyArray<string>;
  today: string;
  notes: ReadonlyArray<PlacedChartNote>;
  packageInstallsMatrix: ReadonlyArray<MatrixChartEntry>;
  packageSlugs: ReadonlyArray<string>;
  packageColorScale: PackageColorScale;
  totalInstallsByDate: ReadonlyMap<string, number>;
  /** Cards added per `${date}:${packageSlug}`, which is the granularity of one stack segment. */
  cardCountByDateAndPackageSlug: ReadonlyMap<string, number>;
  peakDailyInstalls: number;
  tooltipHandlers: ChartTooltipHandlers;
}>;

const numberFormatter = d3.format(",");

function formatDailyTitleLabel(date: string, today: string): string {
  return `${formatDateRangeLabel(date)}${date === today ? " · in progress" : ""}`;
}

/** Call last, after every other hit target, so the notes' hover strips stay on top. */
function markKeyedStackedInProgressDay(
  frame: KeyedStackedBarChartFrame,
  today: string,
  notes: ReadonlyArray<PlacedChartNote>,
  tooltipHandlers: ChartTooltipHandlers,
): void {
  frame.group.selectAll<SVGRectElement, StackedChartRectEntry>(".bar-segment")
    .classed("bar-segment-not-final", (entry) => entry.date === today);
  renderChartNotes(frame.group, frame.x, getInnerHeight(stackedChartHeight), notes, tooltipHandlers);
}

function getInnerWidth(): number {
  return chartWidth - chartMargin.left - chartMargin.right;
}

function getInnerHeight(chartHeight: number): number {
  return chartHeight - chartMargin.top - chartMargin.bottom;
}

function createDateScale(dates: ReadonlyArray<string>): d3.ScaleBand<string> {
  return d3.scaleBand<string>()
    .domain(dates)
    .range([0, getInnerWidth()])
    .paddingInner(0.08)
    .paddingOuter(0.04);
}

function renderChartFrame(
  svg: d3.Selection<SVGSVGElement, unknown, null, undefined>,
  params: ChartFrameParams,
): d3.Selection<SVGGElement, unknown, null, undefined> {
  const innerWidth = getInnerWidth();
  const innerHeight = getInnerHeight(params.chartHeight);

  svg.selectAll("*").remove();
  svg.attr("viewBox", `0 0 ${chartWidth} ${params.chartHeight}`);

  const group = svg.append("g").attr("transform", `translate(${chartMargin.left},${chartMargin.top})`);

  group.append("g")
    .attr("class", "grid")
    .call(
      d3.axisLeft(params.y)
        .ticks(Math.min(8, Math.max(2, Math.round(params.y.domain()[1]) + 1)))
        .tickSize(-innerWidth)
        .tickFormat(() => ""),
    )
    .call((grid) => grid.select(".domain").remove());

  group.append("g")
    .attr("class", "axis")
    .call(
      d3.axisLeft(params.y)
        .ticks(Math.min(8, Math.max(2, Math.round(params.y.domain()[1]) + 1)))
        .tickFormat((value) => numberFormatter(Number(value))),
    );

  group.append("g")
    .attr("class", "axis")
    .attr("transform", `translate(${innerWidth},0)`)
    .call(
      d3.axisRight(params.y)
        .ticks(Math.min(8, Math.max(2, Math.round(params.y.domain()[1]) + 1)))
        .tickFormat((value) => numberFormatter(Number(value))),
    );

  group.append("g")
    .attr("class", "axis")
    .attr("transform", `translate(0,${innerHeight})`)
    .call(
      d3.axisBottom(params.x)
        .tickValues(params.tickDates)
        .tickFormat((value) => params.formatTickLabel(value)),
    )
    .call((axis) => axis.selectAll("text")
      .attr("transform", "rotate(-32)")
      .style("text-anchor", "end")
      .attr("dx", "-0.5em")
      .attr("dy", "0.3em"));

  group.append("text")
    .attr("class", "axis-label")
    .attr("x", -innerHeight / 2)
    .attr("y", -48)
    .attr("transform", "rotate(-90)")
    .attr("text-anchor", "middle")
    .text(params.yAxisLabel);

  group.append("text")
    .attr("class", "axis-label")
    .attr("x", innerWidth / 2)
    .attr("y", innerHeight + 74)
    .attr("text-anchor", "middle")
    .text(params.xAxisLabel);

  return group;
}

function renderDailyTotalBarChart(params: DailyTotalBarChartParams): void {
  const svg = d3.select(params.svgElement);
  const x = createDateScale(params.dates);
  const innerHeight = getInnerHeight(simpleChartHeight);
  const y = d3.scaleLinear()
    .domain([0, Math.max(1, params.peakDailyTotal)])
    .nice()
    .range([innerHeight, 0]);
  const group = renderChartFrame(svg, {
    chartHeight: simpleChartHeight,
    x,
    y,
    tickDates: params.tickDates,
    formatTickLabel: formatCompactDateLabel,
    yAxisLabel: params.yAxisLabel,
    xAxisLabel: params.xAxisLabel,
  });
  const bars: ReadonlyArray<DailyTotalEntry> = params.dates
    .map((date) => ({ date, value: params.totalsByDate.get(date) ?? 0 }))
    .filter((entry) => entry.value > 0);

  group.selectAll<SVGRectElement, DailyTotalEntry>(".bar-segment")
    .data(bars)
    .join("rect")
    .attr("class", "bar-segment")
    .classed("bar-segment-not-final", (entry) => entry.date === params.today)
    .attr("fill", dailyTotalBarColor)
    .attr("x", (entry) => x(entry.date) ?? 0)
    .attr("y", (entry) => y(entry.value))
    .attr("width", x.bandwidth())
    .attr("height", (entry) => Math.max(0, innerHeight - y(entry.value)))
    .attr("rx", 3)
    .on("mousemove", (event, entry: DailyTotalEntry) => {
      params.tooltipHandlers.showTooltip(
        [
          `<p class="tooltip-title">${escapeHtml(formatDailyTitleLabel(entry.date, params.today))}</p>`,
          `<div class="tooltip-metric"><span>${escapeHtml(params.tooltipMetricLabel)}</span><strong>${numberFormatter(entry.value)}</strong></div>`,
        ].join(""),
        event.clientX,
        event.clientY,
      );
    })
    .on("mouseleave", params.tooltipHandlers.hideTooltip);
  renderChartNotes(group, x, innerHeight, params.notes, params.tooltipHandlers);
}

export function renderDailyFriendInvitationsChart(params: RenderDailyFriendInvitationsChartParams): void {
  renderDailyTotalBarChart({
    svgElement: params.svgElement,
    dates: params.dates,
    tickDates: params.tickDates,
    today: params.today,
    notes: params.notes,
    totalsByDate: params.friendInvitationsByDate,
    peakDailyTotal: params.peakDailyFriendInvitations,
    yAxisLabel: "Invite links",
    xAxisLabel: "Date",
    tooltipMetricLabel: "Invite links created",
    tooltipHandlers: params.tooltipHandlers,
  });
}

export function renderDailyFriendConnectionsChart(params: RenderDailyFriendConnectionsChartParams): void {
  renderDailyTotalBarChart({
    svgElement: params.svgElement,
    dates: params.dates,
    tickDates: params.tickDates,
    today: params.today,
    notes: params.notes,
    totalsByDate: params.friendConnectionsByDate,
    peakDailyTotal: params.peakDailyFriendConnections,
    yAxisLabel: "Connections",
    xAxisLabel: "Date",
    tooltipMetricLabel: "Connections at end of day",
    tooltipHandlers: params.tooltipHandlers,
  });
}

function renderKeyedStackedBarChart(params: KeyedStackedBarChartParams): KeyedStackedBarChartFrame {
  const svg = d3.select(params.svgElement);
  const x = createDateScale(params.dates);
  const innerHeight = getInnerHeight(stackedChartHeight);
  const y = d3.scaleLinear()
    .domain([0, Math.max(1, params.peakStackedValue)])
    .nice()
    .range([innerHeight, 0]);
  const group = renderChartFrame(svg, {
    chartHeight: stackedChartHeight,
    x,
    y,
    tickDates: params.tickDates,
    formatTickLabel: params.formatTickLabel,
    yAxisLabel: params.yAxisLabel,
    xAxisLabel: params.xAxisLabel,
  });
  const series = d3.stack<MatrixChartEntry>()
    .keys(params.keys)
    .value((entry, key) => entry.valuesByKey[key] ?? 0)(params.matrix);

  group.selectAll(".series")
    .data(series)
    .join("g")
    .attr("class", "series")
    .attr("fill", (segment) => params.getKeyColor(segment.key))
    .selectAll("rect")
    .data((segment) => segment.map((entry) => ({
      key: segment.key,
      date: entry.data.date,
      y0: entry[0],
      y1: entry[1],
      value: entry.data.valuesByKey[segment.key] ?? 0,
    })).filter((entry) => entry.value > 0))
    .join("rect")
    .attr("class", "bar-segment")
    .attr("x", (entry) => x(entry.date) ?? 0)
    .attr("y", (entry) => y(entry.y1))
    .attr("width", x.bandwidth())
    .attr("height", (entry) => Math.max(0, y(entry.y0) - y(entry.y1)))
    .attr("rx", 2)
    .on("mousemove", (event, entry: StackedChartRectEntry) => {
      params.tooltipHandlers.showTooltip(
        [
          `<p class="tooltip-title">${escapeHtml(params.formatTitleLabel(entry.date))}</p>`,
          `<p class="tooltip-subtitle">${escapeHtml(params.getKeyLabel(entry.key))}</p>`,
          params.buildTooltipMetricsHtml(entry),
        ].join(""),
        event.clientX,
        event.clientY,
      );
    })
    .on("mouseleave", params.tooltipHandlers.hideTooltip);

  return { group, x, y };
}

// Stacked by deck rather than by person: the section answers which decks were installed, and who
// installed them is the shared user filter's job.
export function renderCatalogInstallsByPackageChart(params: RenderCatalogInstallsByPackageChartParams): void {
  const frame = renderKeyedStackedBarChart({
    svgElement: params.svgElement,
    dates: params.dates,
    tickDates: params.tickDates,
    matrix: params.packageInstallsMatrix,
    keys: params.packageSlugs,
    getKeyColor: params.packageColorScale,
    // The deck dimension is the package slug: no catalog table is read, so no deck title exists here.
    getKeyLabel: (key) => key,
    peakStackedValue: params.peakDailyInstalls,
    yAxisLabel: "Installs",
    xAxisLabel: "Install date",
    formatTickLabel: formatCompactDateLabel,
    formatTitleLabel: (date) => formatDailyTitleLabel(date, params.today),
    buildTooltipMetricsHtml: (entry) => [
      `<div class="tooltip-metric"><span>Installs of this deck</span><strong>${numberFormatter(entry.value)}</strong></div>`,
      `<div class="tooltip-metric"><span>All decks on this date</span><strong>${numberFormatter(params.totalInstallsByDate.get(entry.date) ?? 0)}</strong></div>`,
      `<div class="tooltip-metric"><span>Cards added</span><strong>${numberFormatter(params.cardCountByDateAndPackageSlug.get(`${entry.date}:${entry.key}`) ?? 0)}</strong></div>`,
    ].join(""),
    tooltipHandlers: params.tooltipHandlers,
  });
  markKeyedStackedInProgressDay(frame, params.today, params.notes, params.tooltipHandlers);
}

export type RenderWhoSawUsChartParams = Readonly<{
  svgElement: SVGSVGElement;
  dates: ReadonlyArray<string>;
  tickDates: ReadonlyArray<string>;
  matrix: ReadonlyArray<MatrixChartEntry>;
  keys: ReadonlyArray<string>;
  getKeyColor: (key: string) => string;
  getKeyLabel: (key: string) => string;
  peakDailyTotal: number;
  xAxisLabel: string;
  /** Whether a series' segment in a bar can still change, drawn faded. */
  isNotFinalSegment: (key: string, date: string) => boolean;
  /** Placed against the buckets keyed by `dates`. */
  notes: ReadonlyArray<PlacedChartNote>;
  formatTickLabel: (date: string) => string;
  formatTitleLabel: (date: string) => string;
  buildTooltipMetricsHtml: (entry: StackedChartRectEntry) => string;
  tooltipHandlers: ChartTooltipHandlers;
}>;

export function renderWhoSawUsChart(params: RenderWhoSawUsChartParams): void {
  const frame = renderKeyedStackedBarChart({
    svgElement: params.svgElement,
    dates: params.dates,
    tickDates: params.tickDates,
    matrix: params.matrix,
    keys: params.keys,
    getKeyColor: params.getKeyColor,
    getKeyLabel: params.getKeyLabel,
    peakStackedValue: params.peakDailyTotal,
    yAxisLabel: "Visitors",
    xAxisLabel: params.xAxisLabel,
    formatTickLabel: params.formatTickLabel,
    formatTitleLabel: params.formatTitleLabel,
    buildTooltipMetricsHtml: params.buildTooltipMetricsHtml,
    tooltipHandlers: params.tooltipHandlers,
  });
  frame.group.selectAll<SVGRectElement, StackedChartRectEntry>(".bar-segment")
    .classed("bar-segment-not-final", (entry) => params.isNotFinalSegment(entry.key, entry.date));
  renderChartNotes(frame.group, frame.x, getInnerHeight(stackedChartHeight), params.notes, params.tooltipHandlers);
}
