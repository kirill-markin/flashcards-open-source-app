import { useCallback, useMemo, type JSX } from "react";
import { formatGeneratedAt } from "../../charts/formatting";
import { buildPayingAccountsChartRange } from "../../charts/whoPaidUsChart";
import { ExplanationTip } from "../../explanations/ExplanationTip";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import { BreakdownChartSection } from "../levelOneMetrics/BreakdownSection";
import { ReportBucketChart } from "../levelOneMetrics/ReportBucketChart";
import type { BreakdownReport } from "../levelOneMetrics/breakdownReport";
import type { ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { useReportRange, type ReportRangeLoad, type ReportRangeLoadState } from "../levelOneMetrics/useReportRange";
import { PaymentImportStatusSection } from "./PaymentImportStatusSection";
import { SubscriptionEventsSection, type WhoPaidUsSelection } from "./WhoPaidUsSection";
import { buildWhoPaidUsProviderBreakdownReport, formatPaymentProvider } from "./providerBreakdown";
import { loadPayingAccountsReport, loadWhoPaidUsReport, type PayingAccountsReport } from "./query";

export function WhoPaidUsDetailsSections(props: WhoPaidUsSelection): JSX.Element {
  const { config, dateRange, period, eventPlatforms, onTerminalAdminError } = props;
  const loadEventRange = useCallback((range: AnalyticsDateRange, signal: AbortSignal) =>
    loadWhoPaidUsReport(config, range, period, eventPlatforms, signal),
  [config, period, eventPlatforms]);
  const loadPayerRange = useCallback((range: AnalyticsDateRange, signal: AbortSignal) =>
    loadPayingAccountsReport(config, range, period, eventPlatforms, signal),
  [config, period, eventPlatforms]);
  const events = useReportRange(config, dateRange, "Subscription events", loadEventRange, onTerminalAdminError);
  const payingAccounts = useReportRange(config, dateRange, "Paying accounts", loadPayerRange, onTerminalAdminError);
  const { state, retry } = events;
  const providerState = useMemo<ReportRangeLoadState<BreakdownReport>>(() => state.status === "ready"
    ? { status: "ready", report: buildWhoPaidUsProviderBreakdownReport(state.report) }
    : state, [state]);

  return (
    <>
      <SubscriptionEventsSection
        title="Subscription events"
        period={period}
        eventDeviceTypes={props.eventDeviceTypes}
        appVersions={props.appVersions}
        detailsLink={null}
        primary={events}
        comparison={null}
      />
      <BreakdownChartSection
        period={period}
        title="Who paid us by provider"
        testId="who-paid-us-by-provider-section"
        explanationId="who-paid-us-by-provider-explanation"
        explanation={<>
          <li>Trial starts, first payments and recurring payments by provider. Each bar adds up to the Subscription events chart’s positive counts for the same day, week or month.</li>
          <li>These are events, not unique people, revenue or active paying customers.</li>
          <li>The Platform filter keeps only the providers of the selected platforms: Apple for iOS, Google for Android and Stripe for web.</li>
          <li>The Device filter does not narrow these events, because payments carry no device class.</li>
          <li>Apple and Google merchant history is partial. A bar is unavailable when all three corresponding Subscription events counts are unavailable. A verified zero requires excluding both mobile stores and either excluding Web or having complete Stripe scans for every day in the bar.</li>
        </>}
        countLabel="Events"
        unavailableBarText="Unavailable: no classified trial start, first payment or recurring payment is recorded."
        noAvailableBarText="No classified events are available in this range."
        load={{ state: providerState, retry }}
        formatValue={formatPaymentProvider}
        buildExtraNotes={null}
        annotationTarget="who-paid-us"
        keyLink={null}
      />
      <PayingAccountsSection period={period} load={payingAccounts} />
      <PaymentImportStatusSection load={events} />
    </>
  );
}

function PayingAccountsSection(props: Readonly<{
  period: ReportPeriod;
  load: ReportRangeLoad<PayingAccountsReport>;
}>): JSX.Element {
  const { period, load } = props;
  const { state } = load;
  const empty = state.status === "ready" && state.report.payingAccounts.every((entry) => entry.coverage === "unavailable");

  return (
    <section className="dashboard-section" data-testid="paying-accounts-section">
      <header className="dashboard-section-header level-1-metric-section-header">
        <div className="explained-heading-row">
          <h2>Paying accounts</h2>
          <ExplanationTip label="What Paying accounts shows" explanationId="paying-accounts-explanation">
            <ul>
              <li>Each bar counts an account once across the selected stores if it made a verified positive payment during the bar’s UTC dates.</li>
              <li>Apple and Google Play counts cover only charges with enough evidence to identify the payer. A partial count is a lower bound. If coverage is incomplete and no payers can be verified, the count is unavailable.</li>
              <li>The Platform filter chooses Apple for iOS, Google Play for Android and Stripe for web. Payments carry no device class or app version.</li>
              {state.status === "ready" ? <li>Generated {formatGeneratedAt(state.report.generatedAtUtc)}.</li> : null}
            </ul>
          </ExplanationTip>
        </div>
      </header>
      <ReportBucketChart
        primary={load}
        comparison={null}
        buildRange={buildPayingAccountsChartRange}
        annotationTargets={["who-paid-us"]}
        title="Paying accounts"
        period={period}
        yLabel="Paying accounts"
        metaLabel={`Paying accounts per ${period}`}
        colorKey={null}
        showZeroLine={true}
        sharedPeak={null}
        emptyNote={empty ? "No verified payer counts are available for the selected dates." : null}
      />
    </section>
  );
}
