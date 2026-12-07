import { useCallback, type JSX, type ReactNode } from "react";
import { UniqueUserCohortKey } from "../../charts/ChartLegends";
import { buildNewReturningChartRange } from "../../charts/dailyNewReturningChart";
import { formatGeneratedAt } from "../../charts/formatting";
import { ExplanationTip } from "../../explanations/ExplanationTip";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import {
  LevelOneMetricDetailsButton,
  type LevelOneMetricDetailsLink,
} from "../levelOneMetrics/LevelOneMetricDetailsLink";
import { ReportBucketChart, type ReportComparison } from "../levelOneMetrics/ReportBucketChart";
import type { ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { useReportRange, type ReportRangeLoad } from "../levelOneMetrics/useReportRange";
import {
  loadDailyNewReturningReport,
  type DailyActivitySource,
  type DailyNewReturningReport,
} from "./query";
import {
  useDailyNewReturningRangeLoader,
  type DailyNewReturningReportLoader,
  type DailyNewReturningSelection,
} from "./useDailyNewReturningReport";

function describeEmptyChart(reports: ReadonlyArray<DailyNewReturningReport>): string | null {
  if (reports.length === 0) return null;
  const buckets = reports.flatMap((report) => report.buckets);
  if (buckets.every((entry) => entry.newUsers === null)) return "Retained source history does not cover the selected dates.";
  if (buckets.every((entry) => (entry.newUsers ?? 0) + (entry.returningUsers ?? 0) === 0)) return "No people in the covered days after exclusions and the filters.";
  return null;
}

type DailyNewReturningChartProps = Readonly<{
  period: ReportPeriod;
  title: string;
  testId: string;
  explanationId: string;
  explanation: ReactNode;
  detailsLink: LevelOneMetricDetailsLink | null;
}>;

export function DailyNewReturningSection(
  props: DailyNewReturningChartProps & DailyNewReturningSelection & Readonly<{
    source: DailyActivitySource;
    comparisonDateRange?: AnalyticsDateRange | null;
  }>,
): JSX.Element {
  const { config, dateRange, onTerminalAdminError, source, title } = props;
  const comparisonDateRange = props.comparisonDateRange ?? null;
  const loadReport = useCallback<DailyNewReturningReportLoader<DailyNewReturningReport>>(
    (config, dateRange, period, eventPlatforms, eventDeviceTypes, appVersions, reportLabel, signal) =>
      loadDailyNewReturningReport(config, source, dateRange, period, eventPlatforms, eventDeviceTypes, appVersions, reportLabel, signal),
    [source],
  );
  const loadRange = useDailyNewReturningRangeLoader(props, title, loadReport);
  const primary = useReportRange(config, dateRange, title, loadRange, onTerminalAdminError);
  const comparison = useReportRange(config, comparisonDateRange, title, loadRange, onTerminalAdminError);
  return (
    <DailyNewReturningChartSection
      {...props}
      state={primary.state}
      retry={primary.retry}
      sharedPeak={null}
      comparison={comparisonDateRange === null ? null : { primaryDateRange: dateRange, dateRange: comparisonDateRange, load: comparison }}
    />
  );
}

export function DailyNewReturningChartSection(props: DailyNewReturningChartProps & Readonly<{
  state: ReportRangeLoad<DailyNewReturningReport>["state"];
  retry: () => void;
  sharedPeak: number | null;
  comparison?: ReportComparison<DailyNewReturningReport> | null;
}>): JSX.Element {
  const { state } = props;
  const comparison = props.comparison ?? null;
  const stateB = comparison?.load.state;
  const reports = [state, stateB].flatMap((load) => load?.status === "ready" ? [load.report] : []);
  return (
    <section className="dashboard-section" data-testid={props.testId}>
      <header className="dashboard-section-header level-1-metric-section-header">
        <div className="explained-heading-row">
          <h2>{props.title}</h2>
          <ExplanationTip label={`What ${props.title} shows`} explanationId={props.explanationId}>
            <ul>
              {props.explanation}
              {state.status === "ready" ? <li>Generated {formatGeneratedAt(state.report.generatedAtUtc)}.</li> : null}
            </ul>
          </ExplanationTip>
        </div>
        {props.detailsLink !== null ? <LevelOneMetricDetailsButton link={props.detailsLink} /> : null}
      </header>
      <ReportBucketChart
        primary={{ state, retry: props.retry }}
        comparison={comparison}
        buildRange={buildNewReturningChartRange}
        annotationTargets={["new-and-returning"]}
        title={props.title}
        period={props.period}
        yLabel="Unique people"
        metaLabel={`Unique people per ${props.period} · UTC`}
        colorKey={<UniqueUserCohortKey />}
        showZeroLine={false}
        sharedPeak={props.sharedPeak}
        emptyNote={describeEmptyChart(reports)}
      />
    </section>
  );
}
