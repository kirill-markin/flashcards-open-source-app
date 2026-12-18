import { useCallback, type JSX } from "react";
import { productEventDeviceTypes, type ProductEventDeviceType, type ReviewEventPlatform } from "../../adminApi";
import { ChartColorKey } from "../../charts/ChartLegends";
import { formatGeneratedAt } from "../../charts/formatting";
import { buildWhoPaidUsChartRange, buildWhoPaidUsComparisonPresentation, paymentColors } from "../../charts/whoPaidUsChart";
import type { AdminAppConfig } from "../../config";
import { ExplanationTip } from "../../explanations/ExplanationTip";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import {
  LevelOneMetricDetailsButton,
  type LevelOneMetricDetailsLink,
} from "../levelOneMetrics/LevelOneMetricDetailsLink";
import { ReportBucketChart, type ReportComparison } from "../levelOneMetrics/ReportBucketChart";
import type { ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { useReportRange, type ReportRangeLoad } from "../levelOneMetrics/useReportRange";
import { cancellationsTrackedFrom } from "./cancellationsSql";
import { getPaymentSeriesTotal, loadWhoPaidUsReport, paymentEventSeries, paymentSeriesLabels, type WhoPaidUsReport } from "./query";

const chartKeys = [...paymentEventSeries, "cancellations"] as const;
const chartKeyLabels = { ...paymentSeriesLabels, cancellations: "Cancellations" } as const;

export type WhoPaidUsSelection = Readonly<{
  config: AdminAppConfig;
  dateRange: AnalyticsDateRange;
  period: ReportPeriod;
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>;
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>;
  appVersions: ReadonlyArray<string>;
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
}>;

export function WhoPaidUsOverviewSection(props: WhoPaidUsSelection & Readonly<{
  comparisonDateRange: AnalyticsDateRange | null;
  detailsLink: LevelOneMetricDetailsLink;
}>): JSX.Element {
  const { config, dateRange, comparisonDateRange, eventPlatforms, onTerminalAdminError, period } = props;
  const loadRange = useCallback((range: AnalyticsDateRange, signal: AbortSignal) =>
    loadWhoPaidUsReport(config, range, period, eventPlatforms, signal),
  [config, period, eventPlatforms]);
  const primary = useReportRange(config, dateRange, "Who paid us", loadRange, onTerminalAdminError);
  const comparison = useReportRange(config, comparisonDateRange, "Who paid us", loadRange, onTerminalAdminError);

  return (
    <PaymentEventsSection
      title="Who paid us"
      period={period}
      eventDeviceTypes={props.eventDeviceTypes}
      appVersions={props.appVersions}
      detailsLink={props.detailsLink}
      primary={primary}
      comparison={comparisonDateRange === null ? null : { primaryDateRange: dateRange, dateRange: comparisonDateRange, load: comparison }}
    />
  );
}

export function PaymentEventsSection(props: Readonly<{
  title: string;
  period: ReportPeriod;
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>;
  appVersions: ReadonlyArray<string>;
  detailsLink: LevelOneMetricDetailsLink | null;
  primary: ReportRangeLoad<WhoPaidUsReport>;
  comparison: ReportComparison<WhoPaidUsReport> | null;
}>): JSX.Element {
  const { primary, comparison, period, title } = props;
  const { state } = primary;
  const reports = [state, comparison?.load.state].flatMap((load) => load?.status === "ready" ? [load.report] : []);
  const empty = reports.length > 0 && reports.every((report) =>
    report.buckets.every((entry) => entry.cancellations === null
      && paymentEventSeries.every((series) => getPaymentSeriesTotal(entry, series) === null)));

  return (
    <section className="dashboard-section" data-testid="who-paid-us-section">
      <header className="dashboard-section-header level-1-metric-section-header">
        <div className="explained-heading-row">
          <h2>{title}</h2>
          <ExplanationTip label={`What ${title} shows`} explanationId="who-paid-us-explanation">
            <ul>
              <li>Each bar counts production events on their UTC dates. One person can contribute multiple events.</li>
              <li>Trial starts require provider evidence. The first positive charge in a verified subscription history counts as the first payment, even if the store calls it a renewal. Later paid periods are recurring.</li>
              <li>New Google order roots and new Stripe subscriptions begin new histories. Apple PURCHASE after an earlier paid period stays recurring. Reactivations are not new globally unique customers.</li>
              <li>One-time purchases count each confirmed positive styles payment once. Restoring access adds no payment. A dash means no amount was observed. Details lists missing prices separately.</li>
              <li>Pink bars below zero count confirmed one-time refunds on the refund date. The original charge stays on its purchase date. Revoking access alone does not confirm a refund.</li>
              <li>Red bars count people turning off subscription renewal during a trial or paid period, even if they later turn it back on. Failed charges are excluded. Tracking starts on {cancellationsTrackedFrom} UTC.</li>
              <li>Multiple Stripe invoice payments count once per paid invoice. Sandbox, gifts and excluded actors are omitted. Unlinked and anonymized payments still count.</li>
              <li>Platform selects Apple for iOS, Google Play for Android and Stripe for web. Device and app version do not apply.</li>
              <li>Mobile history is partial. Known counts stay visible after an import failure. Only complete Stripe scans can establish zero subscription events for a full period.</li>
              {state.status === "ready" ? <li>Generated {formatGeneratedAt(state.report.generatedAtUtc)}.</li> : null}
            </ul>
          </ExplanationTip>
        </div>
        {props.detailsLink !== null ? <LevelOneMetricDetailsButton link={props.detailsLink} /> : null}
      </header>
      {props.eventDeviceTypes.length !== productEventDeviceTypes.length ? <p className="activity-coverage-note" data-testid="who-paid-us-device-note">
        Not filtered by device: payments and cancellations carry no device class.
      </p> : null}
      {props.appVersions.length > 0 ? <p className="activity-coverage-note" data-testid="who-paid-us-app-version-note">
        Not filtered by app version: payments and cancellations carry no app version.
      </p> : null}
      <ReportBucketChart
        primary={primary}
        comparison={comparison}
        buildRange={buildWhoPaidUsChartRange}
        annotationTargets={["who-paid-us"]}
        buildComparisonPresentation={buildWhoPaidUsComparisonPresentation}
        title={title}
        period={period}
        yLabel="Recorded events"
        metaLabel={`Events per ${period} · partial history`}
        colorKey={<ChartColorKey ariaLabel={`${title} color key`} keys={chartKeys}
          getColor={(key) => paymentColors[key]} getLabel={(key) => chartKeyLabels[key]} />}
        showZeroLine={true}
        sharedPeak={null}
        emptyNote={empty ? "No classified events or cancellations are available in the selected dates." : null}
      />
    </section>
  );
}
