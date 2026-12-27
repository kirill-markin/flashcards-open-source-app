import * as d3 from "d3";
import {
  formatReportBucketTick,
  formatReportBucketTitle,
  reportPeriodAxisLabels,
  type ReportBucket,
  type ReportPeriod,
} from "../reports/levelOneMetrics/reportPeriod";
import { renderChartNotes, type PlacedChartNote } from "./chartNotes";
import { chartMargin, stackedChartHeight, type ChartTooltipHandlers } from "./chartPrimitives";
import { escapeHtml } from "./formatting";
import { renderMeaningfulActivityFrame, renderMeaningfulActivityHitTargets } from "./meaningfulActivityFrame";

type BucketValue = Readonly<{ count: number | null; color: string; notFinal: boolean }>;

export type ChartedReportBucket = Readonly<{
  bucket: ReportBucket;
  values: ReadonlyArray<BucketValue>;
  baselineMarker?: boolean;
  description: string;
  tooltipHtml: string;
}>;

export type ReportBucketRange = Readonly<{
  buckets: ReadonlyArray<ChartedReportBucket>;
  notes: ReadonlyArray<PlacedChartNote>;
}>;

export type ReportBucketPair = Readonly<{
  key: string;
  a: ChartedReportBucket | null;
  b: ChartedReportBucket | null;
}>;

type PresentReportBucketComparison = (pair: ReportBucketPair) => Readonly<{ summaryHtml: string; detailsHtml: string }>;

export type ReportBucketComparisonPresenter<Report> = (
  a: Report,
  b: Report,
) => PresentReportBucketComparison;

type ReportBucketComparisonDetails = Readonly<{
  present: PresentReportBucketComparison;
  open: (html: string) => void;
}>;

// Each query returns its full calendar sequence. An unavailable bucket keeps its position.
export function pairReportBuckets(
  a: ReadonlyArray<ChartedReportBucket>,
  b: ReadonlyArray<ChartedReportBucket>,
): ReadonlyArray<ReportBucketPair> {
  return Array.from({ length: Math.max(a.length, b.length) }, (_value, index) => ({
    key: String(index),
    a: a[index] ?? null,
    b: b[index] ?? null,
  }));
}

export function placeComparedReportNotes(
  pairs: ReadonlyArray<ReportBucketPair>,
  a: ReportBucketRange,
  b: ReportBucketRange,
): ReadonlyArray<PlacedChartNote> {
  const projectNotes = (notes: ReadonlyArray<PlacedChartNote>, range: "a" | "b") => {
    const positionByBucket = new Map(pairs.flatMap((pair) => {
      const entry = pair[range];
      return entry === null ? [] : [[entry.bucket.key, pair.key] as const];
    }));
    return notes.map((note) => {
      const key = positionByBucket.get(note.bucketKey);
      if (key === undefined) throw new Error(`Range ${range} chart note has no bucket at ${note.bucketKey}.`);
      return {
        ...note,
        comparisonSide: range,
        bucketKey: key,
        fraction: ((range === "a" ? 0 : 1) + note.fraction) / 2,
        shortText: `${range.toUpperCase()} · ${note.shortText}`,
      };
    });
  };
  return [...projectNotes(a.notes, "a"), ...projectNotes(b.notes, "b")]
    .sort((left, right) => Number(left.bucketKey) - Number(right.bucketKey) || left.fraction - right.fraction)
    .map((note, index) => ({ ...note, number: index + 1 }));
}

type BucketSegment = Readonly<{ color: string; notFinal: boolean; low: number; high: number }>;

function stackBucketValues(values: ReadonlyArray<BucketValue>): ReadonlyArray<BucketSegment> {
  let positive = 0;
  let negative = 0;
  return values.flatMap(({ color, count, notFinal }) => {
    if (count === null) return [];
    if (count < 0) {
      const high = negative;
      negative += count;
      return [{ color, notFinal, low: negative, high }];
    }
    const low = positive;
    positive += count;
    return [{ color, notFinal, low, high: positive }];
  });
}

function buildBucketTitle(period: ReportPeriod, entry: ChartedReportBucket | null, range: string): string {
  const prefix = range === "" ? "" : `${range} · `;
  return `${prefix}${entry === null ? "Outside selected range" : `${formatReportBucketTitle(period, entry.bucket)} UTC`}`;
}

export function renderReportBucketChart(params: Readonly<{
  svgElement: SVGSVGElement;
  plotWidth?: number;
  primary: ReportBucketRange;
  comparison: ReportBucketRange | null;
  comparisonDetails: ReportBucketComparisonDetails | null;
  period: ReportPeriod;
  yLabel: string;
  showZeroLine: boolean;
  sharedPeak: number | null;
  notes: ReadonlyArray<PlacedChartNote>;
  tooltipHandlers: ChartTooltipHandlers;
}>): void {
  const { comparison, comparisonDetails, period, primary } = params;
  const pairs = comparison === null
    ? primary.buckets.map((entry) => ({ key: entry.bucket.key, a: entry, b: null }))
    : pairReportBuckets(primary.buckets, comparison.buckets);
  const keys = pairs.map(({ key }) => key);
  const pairsByKey = new Map(pairs.map((pair) => [pair.key, pair]));
  const getPair = (key: string): ReportBucketPair => {
    const pair = pairsByKey.get(key);
    if (pair === undefined) throw new Error(`Report chart has no bucket position ${key}.`);
    return pair;
  };

  const bars = pairs.flatMap(({ key, a, b }) => [
    { key, entry: a, range: "a" as const },
    { key, entry: b, range: "b" as const },
  ].flatMap(({ entry, range }) => entry === null ? [] : stackBucketValues(entry.values).map((segment) => ({
    ...segment,
    baselineMarker: entry.baselineMarker,
    key,
    range,
  }))));
  const peak = d3.max(bars, (entry) => entry.high) ?? 0;
  const trough = d3.min(bars, (entry) => entry.low) ?? 0;
  const tickCount = 6;
  const y = d3.scaleLinear()
    .domain([Math.min(0, trough), Math.max(1, params.sharedPeak ?? peak)])
    .nice(tickCount)
    .range([stackedChartHeight - chartMargin.top - chartMargin.bottom, 0]);
  const formatCount = d3.format(",d");
  const frame = renderMeaningfulActivityFrame(
    params.svgElement,
    keys,
    y,
    y.ticks(tickCount).filter(Number.isInteger),
    params.yLabel,
    reportPeriodAxisLabels[period],
    (value) => formatCount(Math.abs(value)),
    (key) => {
      const pair = getPair(key);
      if (comparison === null) return formatReportBucketTick(period, key);
      return [
        `A ${pair.a === null ? "—" : formatReportBucketTick(period, pair.a.bucket.from)}`,
        `B ${pair.b === null ? "—" : formatReportBucketTick(period, pair.b.bucket.from)}`,
      ].join("\n");
    },
    params.plotWidth === undefined ? undefined : { width: params.plotWidth, height: stackedChartHeight, margin: chartMargin },
  );
  const barWidth = comparison === null ? frame.x.bandwidth() : frame.x.bandwidth() / 2;
  frame.group.selectAll(".bar-segment").data(bars).join("rect")
    .attr("class", "bar-segment")
    .classed("bar-segment-not-final", (segment) => segment.notFinal)
    .attr("fill", (segment) => segment.range === "a" ? segment.color : `color-mix(in srgb, ${segment.color}, var(--text))`)
    .attr("x", (segment) => (frame.x(segment.key) ?? 0) + (segment.range === "a" ? 0 : barWidth))
    .attr("width", barWidth)
    .attr("y", (segment) => segment.baselineMarker ? y(0) - 3 : y(segment.high))
    .attr("height", (segment) => segment.baselineMarker ? 6 : y(segment.low) - y(segment.high))
    .attr("rx", 2);

  if (params.showZeroLine) {
    frame.group.append("line").attr("class", "chart-zero-line")
      .attr("x1", 0).attr("x2", frame.x.range()[1]).attr("y1", y(0)).attr("y2", y(0));
  }

  const getEntries = (key: string) => {
    const { a, b } = getPair(key);
    return comparison === null ? [{ entry: a, range: "" }] : [{ entry: a, range: "A" }, { entry: b, range: "B" }];
  };
  const presentations = new Map(comparisonDetails === null ? [] : pairs.map((pair) => [pair.key, comparisonDetails.present(pair)] as const));
  const hits = renderMeaningfulActivityHitTargets(frame, keys, (key) => getEntries(key).map(({ entry, range }) =>
    `${buildBucketTitle(period, entry, range)}.${entry === null ? "" : ` ${entry.description}`}`).join(" "),
  (key) => presentations.get(key)?.summaryHtml ?? getEntries(key).map(({ entry, range }) =>
    `<div class="report-bucket-tooltip-range"><p class="tooltip-title">${escapeHtml(buildBucketTitle(period, entry, range))}</p>${entry?.tooltipHtml ?? ""}</div>`).join(""),
  params.tooltipHandlers);
  if (comparisonDetails !== null) {
    const openDetails = (key: string): void => {
      const presentation = presentations.get(key);
      if (presentation === undefined) throw new Error(`Report comparison has no details for bucket ${key}.`);
      comparisonDetails.open(presentation.detailsHtml);
    };
    hits.attr("role", "button").attr("aria-haspopup", "dialog")
      .on("click", function(_event: MouseEvent, key: string) {
        this.focus();
        openDetails(key);
      })
      .on("keydown", (event: KeyboardEvent, key: string) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        if (event.key === "Enter" && !event.repeat) openDetails(key);
      })
      .on("keyup", (event: KeyboardEvent, key: string) => {
        if (event.key !== " ") return;
        openDetails(key);
      });
  }
  renderChartNotes(frame.group, frame.x, frame.innerHeight, params.notes, params.tooltipHandlers, "tag");
}
