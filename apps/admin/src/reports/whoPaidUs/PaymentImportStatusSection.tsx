import type { JSX } from "react";
import { formatGeneratedAt } from "../../charts/formatting";
import type { ReportRangeLoad } from "../levelOneMetrics/useReportRange";
import type { PaymentSourceCoverage, WhoPaidUsReport } from "./query";

const sourceLabels: Readonly<Record<PaymentSourceCoverage["source"], string>> = {
  apple_transactions: "Apple retained notification discovery",
  google_orders: "Google discoverable orders",
  stripe_subscriptions: "Stripe catalog subscriptions",
  stripe_invoices: "Stripe catalog invoices",
  stripe_payments: "Stripe catalog payments",
};

function describeLastAttempt(source: PaymentSourceCoverage): string {
  if (source.finishedAt !== null) return `Finished ${formatGeneratedAt(source.finishedAt)}`;
  if (source.startedAt !== null) return `Started ${formatGeneratedAt(source.startedAt)}`;
  return "No import recorded";
}

function formatNullableTime(value: string | null): string {
  return value === null ? "Unavailable" : formatGeneratedAt(value);
}

/** The latest production import attempt of every payment source behind Who paid us, whatever platforms are selected. */
export function PaymentImportStatusSection(props: Readonly<{
  load: ReportRangeLoad<WhoPaidUsReport>;
}>): JSX.Element {
  const { state, retry } = props.load;
  return (
    <section className="dashboard-section payment-import-status" data-testid="payment-import-status-section">
      <header className="dashboard-section-header"><h2>Payment import status</h2></header>
      {state.status === "loading" ? <p className="report-state" aria-live="polite">Loading Payment import status…</p> : null}
      {state.status === "error" ? <div className="report-state report-state-error">
        <strong>Payment import status query failed.</strong><span>{state.message}</span>
        <button className="filter-button" type="button" onClick={retry}>Retry</button>
      </div> : null}
      {state.status === "ready" ? <div className="chart-scroll"><table className="payment-import-status-table">
        <caption>Latest production attempt per source, UTC. Generated {formatGeneratedAt(state.report.generatedAtUtc)}.</caption>
        <thead><tr><th scope="col">Source</th><th scope="col">Status</th><th scope="col">Last attempt</th>
          <th scope="col">Requested through</th><th scope="col">Covered window (end exclusive)</th></tr></thead>
        <tbody>{state.report.sources.map((source) => <tr key={source.source}>
          <th scope="row">{sourceLabels[source.source]}</th>
          <td>{source.status}
            {source.failureCode === "GOOGLE_HISTORY_SALES_INVENTORY_INCOMPLETE" ? ". Sales export discovery failed; verified native orders remain included" : null}
            {source.failureCode !== null ? `. Failure: ${source.failureCode}` : null}
          </td>
          <td>{describeLastAttempt(source)}</td>
          <td>{formatNullableTime(source.requestedTo)}</td>
          <td>{source.coveredFrom === null && source.coveredTo === null ? "Unavailable" : `${formatNullableTime(source.coveredFrom)} – ${formatNullableTime(source.coveredTo)}`}</td>
        </tr>)}</tbody>
      </table></div> : null}
    </section>
  );
}
