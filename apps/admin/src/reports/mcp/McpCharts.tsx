import { useState, type JSX } from "react";
import { ChartColorKey, type ChartColorKeyLink } from "../../charts/ChartLegends";
import { buildInProgressChartNote, placeChartNotes } from "../../charts/chartNotes";
import { escapeHtml, formatGeneratedAt } from "../../charts/formatting";
import type { ReportBucketRange } from "../../charts/reportBucketChart";
import { breakdownOtherValue, breakdownUnknownValue, buildBreakdownValueColors } from "../../charts/stackedBreakdownChart";
import { ExplanationTip } from "../../explanations/ExplanationTip";
import { formatFunnelRangeSeriesLabel } from "../funnels/funnelRangeReports";
import { ReportBucketChart } from "../levelOneMetrics/ReportBucketChart";
import { formatReportBucketTitle, reportPeriodColumnLabels } from "../levelOneMetrics/reportPeriod";
import type { McpRange } from "./McpArea";
import { formatCount, formatRate, userLabel } from "./McpTables";
import type { McpReport } from "./query";

type Chart = Readonly<{
  field: keyof McpReport["charts"];
  title: string;
  unit: string;
  explanation: string;
  effect?: "Cards" | "Reviews";
}>;

const charts: ReadonlyArray<Chart> = [
  { field: "active", title: "Active people", unit: "Unique people",
    explanation: "Each person counts once per period. New means their first recorded MCP call was in that period, across all tools and clients. The range total counts each person once across all periods." },
  { field: "calls", title: "Tool calls", unit: "Calls",
    explanation: "Each recorded MCP tool invocation counts once. Connections, handshakes and chat messages alone do not count." },
  { field: "repeaters", title: "Repeat users", unit: "Unique people",
    explanation: "People who called again on a later UTC day than their first matching day in this range. Both days can fall in the same week or month." },
  { field: "user", title: "Calls by person", unit: "Calls",
    explanation: "Labels show abbreviated user IDs. Select any user in the filter or the usage table below to see their full series." },
  { field: "tool", title: "Calls by tool", unit: "Calls",
    explanation: "Each call counts under the invoked MCP tool, including calls that failed or were refused." },
  { field: "client", title: "Calls by client family", unit: "Calls",
    explanation: "Request markers and registered client names can identify a family without identifying the exact app. A shared connection can serve multiple clients." },
  { field: "sqlActions", title: "Card and deck actions", unit: "Successful SQL statements",
    explanation: "Each INSERT, UPDATE, DELETE or SELECT counts once, including repeats in detailed batches. A statement can affect any number of rows. Calls without statement details appear separately." },
  { field: "reviewTools", title: "Review tool activity", unit: "Successful calls",
    explanation: "Counts successful next_review_card, reveal_answer and submit_review calls. A submission can repeat a previous rating. See Linked reviews answered for confirmed answers." },
  { field: "outcome", title: "Call outcomes", unit: "Calls",
    explanation: "Success, error, refused and unknown are separate outcomes. Unknown calls are included in call totals." },
  { field: "successRate", title: "Success rate", unit: "Success (%)",
    explanation: "Successful calls divided by all known outcomes, including errors and refusals. The range rate uses the whole range’s counts. A mark on the baseline means 0%. A gap or dash means no known outcomes." },
  { field: "error", title: "Errors and refusals by code", unit: "Calls",
    explanation: "Includes errors, refusals and any other call carrying an error code. Use Outcome to isolate errors, then narrow by tool or client. Unknown means the code is missing." },
  { field: "plugin", title: "Calls by declared plugin", unit: "Calls",
    explanation: "A request may declare a plugin package. Unknown includes calls without a recognized declaration and cannot establish whether a plugin was installed." },
  { field: "operation", title: "SQL operations", unit: "SQL calls",
    explanation: "Each SQL invocation counts once under its recorded operation. Batch status checks are excluded." },
  { field: "resource", title: "SQL resources", unit: "SQL calls",
    explanation: "SQL calls by recorded resource. Unknown includes calls without a recorded resource." },
  { field: "otherSql", title: "Other SQL activity", unit: "Successful SQL statements",
    explanation: "Counts reads of review history and workspace data, DESCRIBE and SHOW TABLES, including repeats in detailed batches." },
  { field: "undetailedSql", title: "SQL calls without statement details", unit: "Successful calls",
    explanation: "Each batch without statement counts appears once. Other calls lack a known operation or required resource. These calls are excluded from both statement charts." },
  { field: "effects", effect: "Cards", title: "Linked cards created", unit: "Cards",
    explanation: "Cards created by the selected calls, by call date. A link needs the same person and a unique request ID. Unlinkable calls cannot contribute." },
  { field: "effects", effect: "Reviews", title: "Linked reviews answered", unit: "Reviews",
    explanation: "Answers linked by person and unique request ID, by call date. Cancelled answers are excluded. Partial linkage can undercount reviews." },
  { field: "origin", title: "Calls by data source", unit: "Calls",
    explanation: "Live calls come from server events. Historical calls come from a partial backfill. Earlier counts can be incomplete, including on the first live day." },
];

function series(chart: Chart, report: McpReport): ReadonlyArray<string> {
  return chart.effect === undefined ? report.charts[chart.field].values : [chart.effect];
}

function label(chart: Chart, report: McpReport, value: string): string {
  if (value === "unknown") return breakdownUnknownValue;
  if (chart.field === "user") return userLabel(value);
  return report.charts[chart.field].valueLabels?.get(value) ?? value;
}

function unavailable(chart: Chart): string {
  if (chart.field === "successRate") return "— No known outcomes";
  if (chart.field === "effects") return "— Linkage unavailable";
  return "— Incomplete history";
}

function noMatches(chart: Chart): string {
  return chart.field === "sqlActions" || chart.field === "otherSql" ? "No recorded statements" : "No matching calls";
}

function chartRange(
  chart: Chart, report: McpReport, legend: ReadonlyArray<string>, color: (value: string) => string,
): ReportBucketRange {
  const data = report.charts[chart.field];
  // Each range has its own top five. A value absent from one may be part of Other there.
  const values = legend.filter((value) => series(chart, report).includes(value));
  const notes = [buildInProgressChartNote(data.today)];
  if (report.liveFrom !== null) {
    notes.push({ at: report.liveFrom, shortText: "First live call", longText: "Coverage up to and including this day is partial." });
  }
  return {
    notes: placeChartNotes(notes, data.buckets.map(({ bucket }) => bucket)),
    buckets: data.buckets.map(({ bucket, countsByValue }, index) => {
      const inProgress = bucket.to === data.today;
      const metrics = report.buckets[index].metrics;
      const rows = countsByValue === null ? [] : values.map((value) => ({
        name: label(chart, report, value), count: countsByValue.get(value) ?? 0, color: color(value),
      }));
      const lines = rows.filter(({ count }) => count > 0 || rows.length === 1).map(({ name, count }) => ({
        name, text: chart.field === "successRate" ? formatRate(count) : formatCount(count),
      }));
      if (countsByValue !== null && rows.length > 1) {
        lines.push({ name: "Total", text: formatCount(rows.reduce((sum, row) => sum + row.count, 0)) });
      }
      const hints: Array<string> = [];
      if (countsByValue === null) hints.push(unavailable(chart));
      else if (rows.length === 0) hints.push(`${noMatches(chart)}.`);
      if (metrics !== null && chart.field === "successRate") {
        hints.push(`${formatCount(metrics.successes)} of ${formatCount(metrics.knownOutcomes)} known outcomes.`);
      }
      if (metrics !== null && chart.field === "effects") {
        hints.push(`${formatCount(metrics.linkable)} of ${formatCount(metrics.calls)} calls linkable.`);
      }
      if (report.liveFrom === null || bucket.from <= report.liveFrom) hints.push("Partial history.");
      if (inProgress) hints.push("In progress.");
      return {
        bucket,
        baselineMarker: chart.field === "successRate" && metrics?.successRate === 0,
        values: rows.map(({ color, count }) => ({ color, count, notFinal: inProgress })),
        description: [...lines.map(({ name, text }) => `${name}: ${text}.`), ...hints].join(" "),
        tooltipHtml: [
          ...lines.map(({ name, text }) => `<div class="tooltip-metric"><span>${escapeHtml(name)}</span><strong>${escapeHtml(text)}</strong></div>`),
          ...hints.map((hint) => `<p class="tooltip-hint">${escapeHtml(hint)}</p>`),
        ].join(""),
      };
    }),
  };
}

function McpDataTable(props: Readonly<{
  chart: Chart;
  range: McpRange;
  testId: string;
}>): JSX.Element {
  const { chart, range } = props;
  const { report } = range;
  const data = report.charts[chart.field];
  const values = series(chart, report);
  const rate = chart.field === "successRate";
  const columns = Math.max(1, values.length) + (rate ? 2 : 0);
  return (
    <div className="funnel-group-table-shell" role="region" aria-label={`${chart.title} data for range ${range.key}`} tabIndex={0}>
      <table className="funnel-group-table" data-testid={props.testId}>
        <caption>{formatFunnelRangeSeriesLabel(range.key, range.dateRange)}</caption>
        <thead>
          <tr>
            <th scope="col">{reportPeriodColumnLabels[data.period]} (UTC)</th>
            {values.map((value) => <th key={value} scope="col">{label(chart, report, value)}</th>)}
            {values.length === 0 ? <th scope="col">Status</th> : null}
            {rate ? <><th scope="col">Successes</th><th scope="col">Known outcomes</th></> : null}
          </tr>
        </thead>
        <tbody>
          {data.buckets.map(({ bucket, countsByValue }, index) => {
            const metrics = report.buckets[index].metrics;
            return (
              <tr key={bucket.key}>
                <th scope="row">{formatReportBucketTitle(data.period, bucket)}{bucket.to === data.today ? " · in progress" : ""}</th>
                {countsByValue === null ? <td colSpan={columns}>{unavailable(chart)}</td>
                  : values.length === 0 ? <td>{noMatches(chart)}</td>
                  : values.map((value) => {
                    const count = countsByValue.get(value) ?? 0;
                    return <td key={value}>{rate ? formatRate(count) : formatCount(count)}</td>;
                  })}
                {rate && metrics !== null && countsByValue !== null ? (
                  <><td>{formatCount(metrics.successes)}</td><td>{formatCount(metrics.knownOutcomes)}</td></>
                ) : null}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const noTargets: ReadonlyArray<never> = [];

type McpChartsProps = Readonly<{
  ranges: ReadonlyArray<McpRange>;
  legendLink: (dimension: Chart["field"]) => ChartColorKeyLink<string> | undefined;
}>;

function McpChart(props: McpChartsProps & Readonly<{ chart: Chart }>): JSX.Element {
  const { chart, ranges } = props;
  const [expanded, setExpanded] = useState(false);
  const [primary, comparison] = ranges;
  const id = `mcp-${chart.effect?.toLowerCase() ?? chart.field}`;
  const period = primary.report.charts[chart.field].period;
  const values = [...new Set(ranges.flatMap(({ report }) => series(chart, report)))];
  const colors = buildBreakdownValueColors(values.map((value) => value === "unknown" ? breakdownUnknownValue : value));
  function color(value: string): string {
    const result = colors.get(value === "unknown" ? breakdownUnknownValue : value);
    if (result === undefined) throw new Error(`Missing MCP chart color for ${value}.`);
    return result;
  }

  const empty = ranges.every(({ report }) => report.charts[chart.field].buckets.every(({ countsByValue }) => countsByValue === null));
  return (
    <section className="dashboard-section" data-testid={id}>
      <header className="dashboard-section-header level-1-metric-section-header">
        <div className="explained-heading-row">
          <h2>{chart.title}</h2>
          <ExplanationTip label={`What ${chart.title} shows`} explanationId={`${id}-explanation`}>
            <ul>
              <li>{chart.explanation}</li>
              <li>Generated {formatGeneratedAt(primary.report.charts[chart.field].generatedAtUtc)}.</li>
            </ul>
          </ExplanationTip>
        </div>
      </header>
      <ReportBucketChart
        primary={primary.load}
        comparison={comparison === undefined ? null : {
          primaryDateRange: primary.dateRange, dateRange: comparison.dateRange, load: comparison.load,
        }}
        buildRange={(report) => chartRange(chart, report, values, color)}
        annotationTargets={noTargets}
        title={chart.title}
        period={period}
        yLabel={chart.unit}
        metaLabel={`${chart.unit} per ${period} · UTC`}
        colorKey={<ChartColorKey ariaLabel={`${chart.title} color key`} keys={values} getColor={color} link={props.legendLink(chart.field)}
          getLabel={(value) => label(chart, series(chart, primary.report).includes(value)
            ? primary.report : comparison.report, value)} />}
        showZeroLine={false}
        sharedPeak={chart.field === "successRate" ? 100 : null}
        emptyNote={empty ? unavailable(chart) : values.length === 0 ? `${noMatches(chart)}.` : null}
      />
      {(chart.field === "sqlActions" || chart.field === "otherSql") && ranges.some(({ report }) => report.charts.undetailedSql.values.length > 0) ? (
        <p className="activity-coverage-note">Statement counts are partial. See “SQL calls without statement details” for the excluded calls.</p>
      ) : null}
      {values.includes(breakdownOtherValue) ? (
        <p className="activity-coverage-note">Each range ranks its own top five. Other groups the rest, except Unknown. Filter for an exact value.</p>
      ) : null}
      <details className="activity-chart-table" onToggle={(event) => setExpanded(event.currentTarget.open)}>
        <summary>Data table</summary>
        {expanded ? ranges.map((range) => (
          <McpDataTable key={range.key} chart={chart} range={range}
            testId={range.key === "a" ? `${id}-table` : `${id}-comparison-table`} />
        )) : null}
      </details>
    </section>
  );
}

export function McpCharts(props: McpChartsProps): JSX.Element {
  return (
    <div className="level-1-metrics-grid journeys-overview-grid">
      {charts.map((chart) => <McpChart key={chart.effect ?? chart.field} chart={chart} {...props} />)}
    </div>
  );
}
