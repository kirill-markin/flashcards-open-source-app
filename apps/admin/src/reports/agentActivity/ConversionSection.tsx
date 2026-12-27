import { useCallback, useState, type JSX } from "react";
import type { AdminAppConfig } from "../../config";
import { AdminLink } from "../../navigation/AdminLink";
import { getEventPath, getUserPath } from "../../routing";
import { DataTable } from "../../table/DataTable";
import { emptyDataTableState, type DataTableColumn } from "../../table/dataTableModel";
import { formatInstant } from "../../users/userPage/formatInstant";
import { useReportRange } from "../levelOneMetrics/useReportRange";
import type { AgentSelection } from "./activitySql";
import { agentSurfaces, surfaceLabels } from "./agentActivityUrl";
import { loadConversion, paymentDays, reviewDays, type ConversionPerson, type ConversionReport } from "./conversionQuery";

const eligibilityLabels = { eligible: "Eligible", prior: "Already paid", unknown: "Unknown" } as const;

const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });

function rate(count: number, eligible: number): string {
  return eligible === 0 ? "—" : `${count} / ${eligible} (${percent.format(count / eligible)})`;
}

function ConversionSummary(props: Readonly<{ people: ReadonlyArray<ConversionPerson> }>): JSX.Element {
  return (
    <div className="funnel-group-table-shell agent-table" role="region" aria-label="Conversion by surface" tabIndex={0}>
      <table className="funnel-group-table" data-testid="agent-conversion-table">
        <thead>
          <tr>
            <th scope="col">Surface</th>
            <th scope="col">People</th>
            <th scope="col">Reviewed later</th>
            <th scope="col">{reviewDays}d review rate</th>
            <th scope="col">Under {reviewDays}d</th>
            <th scope="col">Started a trial</th>
            <th scope="col">Already paid</th>
            <th scope="col">Unknown eligibility</th>
            <th scope="col">First subscription payment after use</th>
            <th scope="col">{paymentDays}d paid rate</th>
            <th scope="col">Under {paymentDays}d, eligible</th>
          </tr>
        </thead>
        <tbody>
          {agentSurfaces.map((surface) => {
            const people = props.people.filter((row) => row.surface === surface);
            if (people.length === 0) return null;
            const reviews = people.filter((row) => row.reviewMature);
            const eligible = people.filter((row) => row.paymentEligibility === "eligible");
            const payments = eligible.filter((row) => row.paymentMature);
            const paid = payments.filter((row) => row.paidInWindow).length;
            return (
              <tr key={surface}>
                <th scope="row">{surfaceLabels[surface]}</th>
                <td>{people.length}</td>
                <td>{people.filter((row) => row.reviewAt !== null).length}</td>
                <td>{rate(reviews.filter((row) => row.reviewedInWindow).length, reviews.length)}</td>
                <td>{people.length - reviews.length}</td>
                <td>{people.filter((row) => row.trialAt !== null).length}</td>
                <td>{people.filter((row) => row.paymentEligibility === "prior").length || "—"}</td>
                <td>{people.filter((row) => row.paymentEligibility === "unknown").length}</td>
                <td>{people.filter((row) => row.subscriptionAt !== null).length || "—"}</td>
                <td>{paid === 0 && payments.length > 0 ? `— / ${payments.length}` : rate(paid, payments.length)}</td>
                <td>{eligible.length - payments.length}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ConversionPeople(props: Readonly<{
  people: ReadonlyArray<ConversionPerson>;
  onNavigate: (path: string) => void;
}>): JSX.Element {
  const [state, setState] = useState(emptyDataTableState);
  const columns: ReadonlyArray<DataTableColumn<ConversionPerson>> = [
    {
      id: "person", label: "Person", kind: "text", value: (row) => row.actorId,
      renderCell: (row) => (
        <AdminLink className="data-table-link" path={`${getUserPath(row.actorId, "activity")}?agent-surface=${row.surface}`}
          onNavigate={props.onNavigate}>{row.actorId}</AdminLink>
      ),
    },
    { id: "surface", label: "Surface", kind: "enum", value: (row) => surfaceLabels[row.surface], renderCell: null },
    {
      id: "first", label: "First success", kind: "date", value: (row) => row.firstAt,
      renderCell: (row) => (
        <AdminLink className="data-table-link" path={getEventPath(row.eventId)} onNavigate={props.onNavigate}>
          {formatInstant(row.firstAt)}
        </AdminLink>
      ),
    },
    {
      id: "review", label: "Next app review", kind: "date", value: (row) => row.reviewAt,
      renderCell: (row) => row.reviewId === null || row.reviewAt === null ? null : (
        <AdminLink className="data-table-link" path={getEventPath(row.reviewId)} onNavigate={props.onNavigate}>
          {formatInstant(row.reviewAt)}
        </AdminLink>
      ),
    },
    { id: "trial", label: "Next trial", kind: "date", value: (row) => row.trialAt, renderCell: null },
    { id: "eligibility", label: "Paid rate eligibility", kind: "enum", value: (row) => eligibilityLabels[row.paymentEligibility], renderCell: null },
    { id: "existing", label: "Prior payment", kind: "date", value: (row) => row.priorPaymentAt, renderCell: null },
    { id: "paid", label: "First subscription payment", kind: "date", value: (row) => row.subscriptionAt, renderCell: null },
    { id: "review-window", label: `${reviewDays}d elapsed`, kind: "boolean", value: (row) => row.reviewMature, renderCell: null },
    { id: "paid-window", label: `${paymentDays}d elapsed`, kind: "boolean", value: (row) => row.paymentMature, renderCell: null },
  ];
  return (
    <details className="activity-chart-table">
      <summary>Inspect people and dates (UTC)</summary>
      <DataTable testId="agent-conversion-people" server={null} columns={columns} rows={props.people}
        rowKey={(row) => row.eventId} rowClassName={() => ""} state={state} onStateChange={setState} />
    </details>
  );
}

function PaymentCoverage(props: Readonly<{ sources: ConversionReport["sources"] }>): JSX.Element {
  return (
    <details className="activity-chart-table" data-testid="agent-payment-coverage">
      <summary>Payment coverage is partial. View latest production imports</summary>
      <ul>
        {props.sources.map((row) => (
          <li key={row.source}>
            {row.source} · {row.status} · {row.from === null || row.to === null
              ? "No recorded coverage interval" : `${formatInstant(row.from)} to ${formatInstant(row.to)}`}
          </li>
        ))}
      </ul>
    </details>
  );
}

export function ConversionSection(props: Readonly<{
  config: AdminAppConfig;
  selection: AgentSelection | null;
  onNavigate: (path: string) => void;
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
}>): JSX.Element {
  const { config, selection, onTerminalAdminError } = props;
  const load = useCallback((input: AgentSelection, signal: AbortSignal) => loadConversion(config, input, signal), [config]);
  const { state, retry } = useReportRange(config, selection, "Agent conversion", load, onTerminalAdminError);
  return (
    <section className="dashboard-section" data-testid="agent-conversion">
      <h2>Study and subscriptions after first use</h2>
      <p className="activity-coverage-note">
        The date and call filters apply to each person’s first observed successful call on each surface.
        Follow-up runs through now, across platforms and beyond the selected dates. People can appear on multiple surfaces.
        The sequence does not establish cause.
      </p>
      {state.status === "loading" ? <p role="status">Loading conversion…</p> : null}
      {state.status === "error" ? (
        <div className="report-state report-state-error" role="alert">
          <strong>Agent conversion query failed.</strong><span>{state.message}</span>
          <button className="filter-button" type="button" onClick={retry}>Retry</button>
        </div>
      ) : null}
      {state.status === "ready" && state.report.people.length === 0 ? <p>No first successes match these filters.</p> : null}
      {state.status === "ready" && state.report.people.length > 0 ? (
        <>
          <ConversionSummary people={state.report.people} />
          <p className="activity-coverage-note">
            Rates include only people with the full time window. Reviews require an uncancelled answer recorded as app study.
            Trials count separately. First subscription payments count across stores, even after a Styles purchase.
            The paid rate excludes anyone who paid for either product at or before first use.
            It also excludes people with erased or unlinked accounts, uncertain prior payments or
            an unverified first subscription charge in the {paymentDays}-day window.
          </p>
          <p className="activity-coverage-note">
            Mobile history and account matching are incomplete. Missing earlier charges can change who appears new.
            Paid rates show observed conversions only. A dash means there is no eligible group or no verified payment count.
          </p>
          <PaymentCoverage sources={state.report.sources} />
          <ConversionPeople people={state.report.people} onNavigate={props.onNavigate} />
        </>
      ) : null}
    </section>
  );
}
