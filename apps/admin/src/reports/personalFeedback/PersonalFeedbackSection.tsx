import { useEffect, useRef, useState, type JSX } from "react";
import { ChartGeneratedAt } from "../../charts/ChartGeneratedAt";
import { ChartColorKey } from "../../charts/ChartLegends";
import { ChartLoadingPlaceholder } from "../../charts/ChartLoadingPlaceholder";
import { ChartTooltip, useChartTooltip } from "../../charts/ChartTooltip";
import { chartWidth, stackedChartHeight } from "../../charts/chartPrimitives";
import { escapeHtml } from "../../charts/formatting";
import { buildBreakdownValueColors, renderStackedBreakdownChart } from "../../charts/stackedBreakdownChart";
import type { AdminAppConfig } from "../../config";
import { ExplanationTip } from "../../explanations/ExplanationTip";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import { formatReportBucketTick, formatReportBucketTitle, reportPeriodAxisLabels } from "../levelOneMetrics/reportPeriod";
import { automaticFeedbackReplyWindow, formatReviewPromptActedWindow } from "../reviewPrompts/reviewPromptDefinitions";
import { loadPersonalFeedbackReport, type PersonalFeedbackReport, type PersonalFeedbackWeek } from "./query";

const feedbackSources = ["automatic", "settings"] as const;
const sourceLabels = { automatic: "Automatic prompt", settings: "Settings" };
const sourceColors = buildBreakdownValueColors(feedbackSources);
const countFormatter = new Intl.NumberFormat("en-US");
const rateFormatter = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });

type ReportState =
  | Readonly<{ status: "loading" }>
  | Readonly<{ status: "error"; message: string }>
  | Readonly<{ status: "ready"; report: PersonalFeedbackReport }>;

function getSourceColor(source: string): string {
  const color = sourceColors.get(source);
  if (color === undefined) throw new Error(`Unsupported feedback source: ${source}`);
  return color;
}

function describeWeek(week: PersonalFeedbackWeek): ReadonlyArray<readonly [string, string]> {
  const rate = week.shownPeople === 0 ? "—" : rateFormatter.format(week.repliedPeople / week.shownPeople);
  return [
    [sourceLabels.automatic, countFormatter.format(week.automaticCount)],
    [sourceLabels.settings, countFormatter.format(week.settingsCount)],
    ["People shown", countFormatter.format(week.shownPeople)],
    ["People who replied", countFormatter.format(week.repliedPeople)],
    ["Prompt reply rate", rate],
  ];
}

export function PersonalFeedbackSection(
  props: Readonly<{
    config: AdminAppConfig;
    dateRange: AnalyticsDateRange;
    isSelectionSettling: boolean;
    onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
  }>,
): JSX.Element {
  const { config, dateRange: { from, to }, onTerminalAdminError } = props;
  const [state, setState] = useState<ReportState>({ status: "loading" });
  const [revision, setRevision] = useState(0);
  const chartRef = useRef<SVGSVGElement>(null);
  const { tooltipState, tooltipHandlers } = useChartTooltip();

  // Each date range mounts a new chart. Once its range settles, other filters leave it alone.
  const [isDateRangeReady, setIsDateRangeReady] = useState(!props.isSelectionSettling);
  if (!isDateRangeReady && !props.isSelectionSettling) {
    setIsDateRangeReady(true);
  }

  useEffect(() => {
    if (!isDateRangeReady) return;

    const controller = new AbortController();
    const { signal } = controller;
    void loadPersonalFeedbackReport(config, { from, to }, signal).then((report) => {
      if (!signal.aborted) setState({ status: "ready", report });
    }).catch((error: unknown) => {
      if (signal.aborted || onTerminalAdminError(error, config)) return;
      setState({
        status: "error",
        message: error instanceof Error ? error.message : "Unexpected Personal feedback query error.",
      });
    });
    return () => controller.abort();
  }, [config, from, to, isDateRangeReady, onTerminalAdminError, revision]);

  const report = state.status === "ready" ? state.report : null;
  useEffect(() => {
    tooltipHandlers.hideTooltip();
    const svgElement = chartRef.current;
    if (report === null || svgElement === null) return;

    const weeksByKey = new Map(report.weeks.map((week) => [week.bucket.key, week]));
    const getWeek = (key: string): PersonalFeedbackWeek => {
      const week = weeksByKey.get(key);
      if (week === undefined) throw new Error(`Missing Personal feedback week: ${key}`);
      return week;
    };

    renderStackedBreakdownChart({
      svgElement,
      bars: report.weeks.map((week) => ({
        key: week.bucket.key,
        countsByValue: new Map([["automatic", week.automaticCount], ["settings", week.settingsCount]]),
        notFinal: false,
      })),
      values: feedbackSources,
      getValueColor: getSourceColor,
      notes: [],
      yLabel: "Messages",
      xLabel: reportPeriodAxisLabels.week,
      formatTick: (key) => formatReportBucketTick("week", key),
      getLabel: (key) => {
        const week = getWeek(key);
        return [
          formatReportBucketTitle("week", week.bucket),
          ...describeWeek(week).map(([label, value]) => `${label}: ${value}`),
        ].join(". ");
      },
      getTooltipHtml: (key) => {
        const week = getWeek(key);
        return [
          `<p class="tooltip-title">${escapeHtml(formatReportBucketTitle("week", week.bucket))}</p>`,
          ...describeWeek(week).map(([label, value]) => (
            `<div class="tooltip-metric"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`
          )),
        ].join("");
      },
      tooltipHandlers,
    });
  }, [report, tooltipHandlers]);

  return (
    <section className="dashboard-section" data-testid="personal-feedback-section">
      <header className="dashboard-section-header">
        <div className="explained-heading-row">
          <h2>Personal feedback</h2>
          <ExplanationTip label="How Personal feedback is counted" explanationId="personal-feedback-explanation">
            <p>Only the date filter applies. Bars count messages on the selected UTC days of each week, dated by submission.</p>
            <p>The reply rate uses unique people shown the automatic prompt on those days. A person counts as having replied if they submitted from the prompt within {formatReviewPromptActedWindow(automaticFeedbackReplyWindow)}, including after the week or selection ends. A week with nobody shown displays &mdash; for the rate.</p>
          </ExplanationTip>
        </div>
      </header>

      {state.status === "error" ? (
        <div className="report-state report-state-error" role="alert">
          <strong>Personal feedback failed to load.</strong>
          <span>{state.message}</span>
          <button className="filter-button" type="button" onClick={() => {
            setState({ status: "loading" });
            setRevision((current) => current + 1);
          }}>Retry</button>
        </div>
      ) : (
        <div className="chart-shell">
          <div className="chart-meta">
            <span>Weekly feedback submissions</span>
            <div className="chart-meta-right">
              <ChartColorKey
                ariaLabel="Feedback source color key"
                keys={feedbackSources}
                getColor={getSourceColor}
                getLabel={(source) => sourceLabels[source]}
              />
              <ChartGeneratedAt generatedAtUtc={report?.generatedAtUtc ?? null} />
            </div>
          </div>
          <div className="chart-scroll">
            {report === null
              ? <ChartLoadingPlaceholder viewBoxWidth={chartWidth} viewBoxHeight={stackedChartHeight} label="Loading…" />
              : <svg ref={chartRef} data-testid="personal-feedback-chart" />}
          </div>
        </div>
      )}
      <ChartTooltip {...tooltipState} />
    </section>
  );
}
