import { useCallback, useState, type JSX } from "react";
import { productEventDeviceTypes, type ProductEventDeviceType, type ReviewEventPlatform } from "../../adminApi";
import { ChartColorKey } from "../../charts/ChartLegends";
import { formatGeneratedAt } from "../../charts/formatting";
import {
  buildPayingAccountsChartRange, buildPayingAccountsComparisonPresentation,
  buildWhoPaidUsChartRange, buildWhoPaidUsComparisonPresentation, paymentColors,
} from "../../charts/whoPaidUsChart";
import type { AdminAppConfig } from "../../config";
import { ExplanationTip } from "../../explanations/ExplanationTip";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import {
  LevelOneMetricDetailsButton,
  type LevelOneMetricDetailsLink,
} from "../levelOneMetrics/LevelOneMetricDetailsLink";
import { ReportBucketChart } from "../levelOneMetrics/ReportBucketChart";
import type { ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { useReportRange } from "../levelOneMetrics/useReportRange";
import { cancellationsTrackedFrom } from "./cancellationsSql";
import { getPaymentSeriesTotal, loadWhoPaidUsChartReport, paymentSeries, paymentSeriesLabels } from "./query";

const chartKeys = [...paymentSeries, "cancellations"] as const;
const chartKeyLabels = { ...paymentSeriesLabels, cancellations: "Cancellations" } as const;
const paymentViews = ["accounts", "events"] as const;
const paymentViewLabels = { accounts: "Paying accounts", events: "Subscription events" } as const;

export function WhoPaidUsSection(props: Readonly<{
  config: AdminAppConfig;
  dateRange: AnalyticsDateRange;
  comparisonDateRange?: AnalyticsDateRange | null;
  period: ReportPeriod;
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>;
  /** Never narrows the chart; a narrowed selection only shows that it does not. */
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>;
  /** Never narrows the chart; a non-empty selection only shows that it does not. */
  appVersions: ReadonlyArray<string>;
  detailsLink: LevelOneMetricDetailsLink | null;
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
}>): JSX.Element {
  const { config, dateRange, eventPlatforms, onTerminalAdminError, period } = props;
  const [view, setView] = useState<(typeof paymentViews)[number]>("accounts");
  const showAccounts = view === "accounts";
  const comparisonDateRange = props.comparisonDateRange ?? null;
  const loadRange = useCallback((range: AnalyticsDateRange, signal: AbortSignal) =>
    loadWhoPaidUsChartReport(config, range, period, eventPlatforms, signal),
  [config, period, eventPlatforms]);
  const primary = useReportRange(config, dateRange, "Who paid us", loadRange, onTerminalAdminError);
  const comparison = useReportRange(config, comparisonDateRange, "Who paid us", loadRange, onTerminalAdminError);
  const { state } = primary;
  const reports = [state, comparison.state].flatMap((load) => load.status === "ready" ? [load.report] : []);
  const empty = reports.length > 0 && reports.every((report) => showAccounts
    ? report.payingAccounts.every((entry) => entry.coverage === "unavailable")
    : report.buckets.every((entry) => entry.cancellations === null
      && paymentSeries.every((series) => getPaymentSeriesTotal(entry, series) === null)));
  const emptyMessage = showAccounts ? "No verified payer counts are available for the selected dates."
    : "No classified events or cancellations are available in the selected dates.";
  return (
    <section className="dashboard-section" data-testid="who-paid-us-section">
      <header className="dashboard-section-header level-1-metric-section-header"><div className="explained-heading-row">
        <h2>Who paid us</h2>
        <ExplanationTip label="What Who paid us shows" explanationId="who-paid-us-explanation">
          <ul>
            <li>Paying accounts counts each account once per UTC day, week or month with a verified positive payment. Apple and Google Play counts cover only charges with enough evidence to identify the payer.</li>
            <li>Subscription events counts production events by their actual UTC time and sums them over the bar’s days. These are events, not unique people, revenue or active paying customers.</li>
            <li>Trial starts require native free-trial evidence. First payment is the first successful positive paid period in verified original subscription history; later successful periods are recurring, even when a provider labels the first charge a renewal.</li>
            <li>New Google order roots and new Stripe subscriptions begin new histories. Apple PURCHASE after an earlier paid period stays recurring. Reactivations are not new globally unique customers.</li>
            <li>Refunds do not erase historical charges. Multiple Stripe invoice payments count once per paid invoice. Sandbox and gifts are excluded, and so are the people every Level 1 chart excludes; payments with no linked account still count, and erasure alone never drops one.</li>
            <li>Red bars below zero are cancellations: subscriptions whose auto-renewal the person turned off with Apple, Google Play or Stripe, during a trial or a paid period, counted on the UTC day of the provider’s own time for the change and excluding the same people as payments. Renewals a provider stopped after a failed charge are left out; a cancellation later undone still counts. Tracking starts on {cancellationsTrackedFrom} UTC, so a bar wholly before it is unavailable.</li>
            <li>The Platform filter keeps the payments and cancellations of the selected platforms’ stores: Apple for iOS, Google Play for Android and Stripe for web. A store left out counts 0, and Agent API and Unresolved have no store.</li>
            <li>The Device filter does not narrow these events, because payments and cancellations carry no device class.</li>
            <li>The App version filter does not narrow these events, because payments and cancellations carry no app version.</li>
            <li>Apple notification discovery and Google discoverable orders are partial merchant inventories. Known counts remain visible after an import failure; absent or unclassified history is unavailable. Stripe completed production catalog scans can prove zero only for a bar whose every day lies inside their covered window.</li>
            {state.status === "ready" ? <li>Generated {formatGeneratedAt(state.report.generatedAtUtc)}.</li> : null}
          </ul>
        </ExplanationTip>
      </div>
        {props.detailsLink !== null ? <LevelOneMetricDetailsButton link={props.detailsLink} /> : null}
      </header>
      <div className="payment-chart-views" role="group" aria-label="Who paid us chart view">
        {paymentViews.map((option) => (
          <button key={option} className="filter-button filter-button-compact" type="button"
            data-testid={`who-paid-us-view-${option}`} aria-pressed={view === option}
            onClick={() => setView(option)}>{paymentViewLabels[option]}</button>
        ))}
      </div>
      {showAccounts ? <p className="activity-coverage-note">
        One count per account with a verified positive payment in the period. Some payments lack reliable account records.
      </p> : null}
      {props.eventDeviceTypes.length !== productEventDeviceTypes.length ? <p className="activity-coverage-note" data-testid="who-paid-us-device-note">
        Not filtered by device: payments and cancellations carry no device class.
      </p> : null}
      {props.appVersions.length > 0 ? <p className="activity-coverage-note" data-testid="who-paid-us-app-version-note">
        Not filtered by app version: payments and cancellations carry no app version.
      </p> : null}
      <ReportBucketChart
        primary={primary}
        comparison={comparisonDateRange === null ? null : { primaryDateRange: dateRange, dateRange: comparisonDateRange, load: comparison }}
        buildRange={showAccounts ? buildPayingAccountsChartRange : buildWhoPaidUsChartRange}
        buildComparisonPresentation={showAccounts ? buildPayingAccountsComparisonPresentation : buildWhoPaidUsComparisonPresentation}
        title="Who paid us"
        period={period}
        yLabel={showAccounts ? "Paying accounts" : "Recorded subscription events"}
        metaLabel={showAccounts ? `Paying accounts per ${period}` : `Events per ${period} · partial history`}
        colorKey={showAccounts ? null : <ChartColorKey ariaLabel="Who paid us color key" keys={chartKeys}
          getColor={(key) => paymentColors[key]} getLabel={(key) => chartKeyLabels[key]} />}
        showZeroLine={true}
        sharedPeak={null}
        emptyNote={empty ? emptyMessage : null}
      />
    </section>
  );
}
