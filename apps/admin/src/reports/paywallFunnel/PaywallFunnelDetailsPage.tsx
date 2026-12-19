import { useId, type JSX } from "react";
import type { FunnelReportProps } from "../funnels/funnelSections";
import { formatPercentage } from "../funnels/FunnelStepsChart";
import {
  paywallContentVersion,
  paywallFirstPaymentWindowDays,
  paywallFunnelStartDate,
  type PaywallFunnelReport,
} from "./query";
import { usePaywallFunnelReports } from "./usePaywallFunnelReports";

function fraction(value: number, total: number): string {
  return total === 0 ? "—" : `${value} / ${total} (${formatPercentage(value, total)})`;
}

function PaywallBreakdown({ report, label }: Readonly<{ report: PaywallFunnelReport; label: string }>): JSX.Element {
  const rangeId = useId();
  const cohortsId = `${rangeId}-cohorts`;
  const sourcesId = `${rangeId}-sources`;
  return (
    <div className="funnel-detail-card">
      <h3 id={rangeId}>{label}</h3>
      <p><strong>First payers by charge date · {report.coverage === "unavailable" ? "Unavailable" : report.payers}</strong>
        {report.coverage === "partial" ? " (partial)" : null}
        {report.payers > 0 ? ` · No linked checkout ${report.unlinked} · Ambiguous source ${report.ambiguous}` : null}</p>
      {report.missingOwner + report.unclassified + report.unpriced > 0 ? (
        <p>Store records before country and language filters · No verified buyer {report.missingOwner} · Unclassified charges {report.unclassified} · Styles sales missing a price {report.unpriced}. These groups can overlap.</p>
      ) : null}
      {report.unknownAccess > 0 ? <p>Access at entry was uncertain for {report.unknownAccess} people. Those starts are excluded.</p> : null}
      <h4 id={cohortsId}>Verified first payments within {paywallFirstPaymentWindowDays} days across all stores</h4>
      <p id={`${cohortsId}-note`}>Counts and rates are partial. Verified payments count even without a linked checkout. New users are split by their first confirmed price view before payment.</p>
      <div className="paywall-table-scroll" role="region" aria-labelledby={`${rangeId} ${cohortsId}`} tabIndex={0}>
        <table className="payment-import-status-table" aria-labelledby={cohortsId} aria-describedby={`${cohortsId}-note`}>
          <thead><tr><th scope="col">Starting point</th><th scope="col">People</th><th scope="col">Paid so far</th>
            <th scope="col">Still open</th><th scope="col">Paid / elapsed</th><th scope="col">Per 1,000</th>
            <th scope="col">Within import dates</th><th scope="col">Unresolved charges in window</th>
            <th scope="col">5+ cards / measured</th><th scope="col">Card count unknown</th><th scope="col">Review ≤ 1h</th>
            <th scope="col">7-day return (lower bound)</th><th scope="col">No follow-up / elapsed</th></tr></thead>
          <tbody>
            {report.cohorts.length === 0 ? <tr><td colSpan={13}>No eligible starts in these dates.</td></tr> : null}
            {report.cohorts.map((group) => (
              <tr key={`${group.segment}/${group.version ?? ""}`}>
                <th scope="row">{group.segment}{group.version === null ? null : <span>↳ {group.version}</span>}</th>
                <td>{group.people}</td><td>{group.paid ?? "—"}</td><td>{group.people - group.mature}</td>
                <td>{group.mature > 0 ? `${group.maturePaid ?? "—"} / ${group.mature}` : "—"}</td>
                <td>{group.maturePaid === null ? "—" : (1000 * group.maturePaid / group.mature).toFixed(1)}</td>
                <td>{fraction(group.imported, group.mature)}</td><td>{fraction(group.uncertain, group.mature)}</td>
                <td>{fraction(group.five, group.measured)}</td><td>{group.cardsUnknown}</td>
                <td>{fraction(group.reviewed, group.reviewClosed)}</td>
                <td>{group.returnObserved === 0 ? "—" : fraction(group.returned, group.returnClosed)}</td>
                <td>{fraction(group.returnClosed - group.returnObserved, group.returnClosed)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {report.sources.length > 0 ? (
        <>
          <h4 id={sourcesId}>Paywall openings by entry point and version</h4>
          <p id={`${sourcesId}-note`}>Older openings do not establish price visibility. Actions can overlap.</p>
          <div className="paywall-table-scroll" role="region" aria-labelledby={`${rangeId} ${sourcesId}`} tabIndex={0}>
            <table className="payment-import-status-table" aria-labelledby={sourcesId} aria-describedby={`${sourcesId}-note`}>
              <thead><tr><th scope="col">Entry point / version</th><th scope="col">Opened</th><th scope="col">Price visible</th>
                <th scope="col">Premium</th><th scope="col">Styles</th><th scope="col">Checkout</th><th scope="col">Linked first payment</th>
                <th scope="col">Free</th><th scope="col">Closed</th><th scope="col">No choice reported</th>
                <th scope="col">Cancelled</th><th scope="col">Failed</th><th scope="col">Pending</th></tr></thead>
              <tbody>{report.sources.map((row) => (
                <tr key={`${row.entry}/${row.version}`}>
                  <th scope="row">{row.entry.replaceAll("_", " ")}<span>{row.version}</span></th>
                  <td>{row.shown}</td><td>{row.prices ?? "—"}</td><td>{row.premium}</td><td>{row.styles}</td><td>{row.checkout}</td><td>{row.paid}</td>
                  <td>{row.free}</td><td>{row.dismissed}</td><td>{row.noChoice}</td>
                  <td>{row.cancelled}</td><td>{row.failed}</td><td>{row.pending}</td></tr>
              ))}</tbody>
            </table>
          </div>
        </>
      ) : <p>No paywall openings match these filters.</p>}
      <p>Apple and Google cover only known records. Styles sales have no completeness guarantee. Stripe subscription coverage (UTC, end exclusive) · {report.covered ?? "unavailable"}. A dash means the result is unknown or has no denominator.</p>
    </div>
  );
}

export function PaywallFunnelDetailsPage(props: FunnelReportProps): JSX.Element {
  const { state, retry } = usePaywallFunnelReports(props);
  if (state.status === "loading") {
    return <div className="report-state" role="status">Loading payment details…</div>;
  }
  if (state.status === "error") {
    return (
      <div className="report-state report-state-error" role="alert">
        <strong>Payment details query failed.</strong>
        <span>{state.message}</span>
        <button className="filter-button" type="button" onClick={retry}>Retry</button>
      </div>
    );
  }

  return (
    <section className="dashboard-section funnel-report journeys-paywall">
      {state.ranges.map((range) => (
        <PaywallBreakdown
          key={range.key}
          report={range.report}
          label={range.seriesLabel ?? `${range.dateRange.from} – ${range.dateRange.to}`}
        />
      ))}
      <details className="funnel-explainer">
        <summary>How it&rsquo;s counted</summary>
        <p>Paywall openings count from {paywallFunnelStartDate}. The source table counts each opening and links actions within seven days to that opening. Only <code>{paywallContentVersion}</code> confirms visible prices. Missing analytics leaves the action unknown.</p>
        <p>Checkout follows a choice of the same product on the same paywall. A unique checkout can establish the choice on older clients. Linking a payment to an opening requires a presentation ID and exactly one matching checkout for that person, product and store in the preceding 14 days. A trial needs a first charge on the same subscription to count as paid. Only a verified positive production charge can establish a first payer.</p>
        <p>New and returning users start at their first app launch in the range. First Launch rules check all earlier trusted activity and allow the demo card. First preview and first platform-funded free chat use their own dates and can overlap. People with prior payments, grants or active access at entry are excluded. Guest merges count once. Country and language filter the person. Platform filters the starting event, or the store for payments by date.</p>
        <p>Per 1,000 uses people with {paywallFirstPaymentWindowDays} days elapsed. Import dates show how many of those windows fit inside all three stores’ latest scans. Unresolved windows overlap an unpriced sale, an unclassified charge or a charge without a verified buyer. A gap can affect anyone in that window.</p>
        <p>A person reaches 5+ cards as soon as one free chat request creates at least five cards within {paywallFirstPaymentWindowDays} days, including imports. Otherwise, any missing result leaves the outcome unknown. People without a free chat are outside both groups. Review counts people who revealed or answered a card within an hour of their first confirmed 5+ result.</p>
        <p>The 7-day return rate counts people who reopened the app between 24 hours and seven days after entry. Everyone with seven days elapsed stays in the denominator, even when no app open or screen view was reported in that interval. That makes the rate a lower bound.</p>
        <p>Compare dates before and after the shared release and check for <code>{paywallContentVersion}</code>. Changes cannot isolate one button’s effect. Reconcile revenue and renewals in Who paid us after 30–60 days.</p>
      </details>
    </section>
  );
}
