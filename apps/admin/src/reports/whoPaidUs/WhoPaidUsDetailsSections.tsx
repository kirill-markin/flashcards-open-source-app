import { useCallback, useMemo, type JSX } from "react";
import { ChartColorKey } from "../../charts/ChartLegends";
import { formatGeneratedAt } from "../../charts/formatting";
import { buildPayingAccountsChartRange, payerColors, payerLabels, payerSeries } from "../../charts/whoPaidUsChart";
import { ExplanationTip } from "../../explanations/ExplanationTip";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import { BreakdownChartSection } from "../levelOneMetrics/BreakdownSection";
import { ReportBucketChart } from "../levelOneMetrics/ReportBucketChart";
import type { BreakdownReport } from "../levelOneMetrics/breakdownReport";
import type { ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { useReportRange, type ReportRangeLoad, type ReportRangeLoadState } from "../levelOneMetrics/useReportRange";
import { PaymentImportStatusSection } from "./PaymentImportStatusSection";
import { PaymentEventsSection, type WhoPaidUsSelection } from "./WhoPaidUsSection";
import { oneTimeSalesPossibleFrom } from "./paymentHistorySql";
import { buildWhoPaidUsProviderBreakdownReport, formatPaymentProvider } from "./providerBreakdown";
import { loadPayingAccountsReport, loadWhoPaidUsReport, type PayingAccountsReport, type WhoPaidUsReport } from "./query";

export function WhoPaidUsDetailsSections(props: WhoPaidUsSelection): JSX.Element {
  const { config, dateRange, period, eventPlatforms, onTerminalAdminError } = props;
  const loadEventRange = useCallback((range: AnalyticsDateRange, signal: AbortSignal) =>
    loadWhoPaidUsReport(config, range, period, eventPlatforms, signal),
  [config, period, eventPlatforms]);
  const loadPayerRange = useCallback((range: AnalyticsDateRange, signal: AbortSignal) =>
    loadPayingAccountsReport(config, range, period, eventPlatforms, signal),
  [config, period, eventPlatforms]);
  const events = useReportRange(config, dateRange, "Payment events", loadEventRange, onTerminalAdminError);
  const payingAccounts = useReportRange(config, dateRange, "Paying accounts", loadPayerRange, onTerminalAdminError);
  const { state, retry } = events;
  const providerState = useMemo<ReportRangeLoadState<BreakdownReport>>(() => state.status === "ready"
    ? { status: "ready", report: buildWhoPaidUsProviderBreakdownReport(state.report) }
    : state, [state]);

  return (
    <>
      <PaymentEventsSection
        title="Payment events"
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
          <li>Each bar adds up to the trial starts, first and recurring subscription payments and one-time purchases above zero in the Payment events chart.</li>
          <li>One person can contribute several events. Refunds and cancellations appear separately in Payment events.</li>
          <li>Platform selects Apple for iOS, Google for Android and Stripe for web.</li>
          <li>The Device filter does not narrow these events, because payments carry no device class.</li>
          <li>Apple and Google history is partial. A bar is unavailable when no positive series has an observed count.</li>
        </>}
        countLabel="Events"
        unavailableBarText="No trial starts or classified purchases were observed."
        noAvailableBarText="No classified events are available in this range."
        load={{ state: providerState, retry }}
        formatValue={formatPaymentProvider}
        buildExtraNotes={null}
        annotationTarget="who-paid-us"
        keyLink={null}
      />
      <PayingAccountsSection period={period} load={payingAccounts} />
      {state.status === "ready" ? <OneTimeAmountsSection report={state.report} /> : null}
      <PaymentImportStatusSection load={events} />
    </>
  );
}

function OneTimeAmountsSection({ report }: Readonly<{ report: WhoPaidUsReport }>): JSX.Element {
  const rows = report.buckets.flatMap(({ bucket, providers }) => report.providers.flatMap((provider) =>
    (providers[provider].oneTime ?? []).map((amounts) => ({ bucket, provider, amounts }))));
  return (
    <section className="dashboard-section" data-testid="one-time-amounts-section">
      <header className="dashboard-section-header"><h2>One-time purchases and refunds</h2></header>
      {rows.length === 0 ? <p className="report-state">No one-time purchase or revocation records for these dates and stores.</p> :
        <div className="chart-scroll"><table className="payment-import-status-table">
          <caption>
            Charges and confirmed refunds use their own UTC dates and original currencies. The two “Later refunded” columns
            show outcomes through the selected end date for paid and missing-price orders separately. A dash means data is unavailable.
            Check provider statements for net proceeds after fees.
          </caption>
          <thead><tr>
            <th scope="col">UTC dates</th><th scope="col">Store</th><th scope="col">Currency</th>
            <th scope="col">Purchases</th><th scope="col">Charged</th><th scope="col">Later refunded</th>
            <th scope="col">Refunds</th><th scope="col">Refunded</th>
            <th scope="col">Missing price</th><th scope="col">Later refunded (price missing)</th>
            <th scope="col">Revoked without confirmed refund</th>
          </tr></thead>
          <tbody>{rows.map(({ bucket, provider, amounts }) =>
            <tr key={`${bucket.key}:${provider}:${amounts.currency}`}>
              <th scope="row">{bucket.from === bucket.to ? bucket.from : `${bucket.from} – ${bucket.to}`}</th>
              <td>{formatPaymentProvider(provider)}</td><td>{amounts.currency ?? "Unknown"}</td>
              <td>{amounts.purchases}</td><td>{amounts.charged ?? "—"}</td><td>{amounts.refundedPurchases}</td>
              <td>{amounts.refunds}</td><td>{amounts.refunded ?? "—"}</td>
              <td>{amounts.unpriced}</td><td>{amounts.refundedUnpriced ?? "—"}</td><td>{amounts.revokedWithoutRefund}</td>
            </tr>)}</tbody>
        </table></div>}
    </section>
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
              <li>First observed payments are split by purchase type. Each account can have only one first payment across all stores and dates, including those outside the filters. Other payers paid before or have uncertain history.</li>
              <li>Only verified one-time payments and classified first subscription payments qualify as first. Earlier unclassified charges and renewals rule out a later first payment. Gaps in history can hide earlier payments.</li>
              <li>Only charges with enough evidence to identify the payer count. A partial payer count is a lower bound. If coverage is incomplete and no payers can be verified, the count is unavailable.</li>
              <li>One-time sales have partial coverage from {oneTimeSalesPossibleFrom} UTC. A complete Stripe subscription scan covers subscriptions only.</li>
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
        colorKey={<ChartColorKey ariaLabel="Paying accounts color key" keys={payerSeries}
          getColor={(key) => payerColors[key]} getLabel={(key) => payerLabels[key]} />}
        showZeroLine={true}
        sharedPeak={null}
        emptyNote={empty ? "No verified payer counts are available for the selected dates." : null}
      />
    </section>
  );
}
