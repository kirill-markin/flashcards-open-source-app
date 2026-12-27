import { useState, type JSX } from "react";
import { AdminLink } from "../../navigation/AdminLink";
import { getEventPath, getUserPath } from "../../routing";
import { DataTable } from "../../table/DataTable";
import { emptyDataTableState, type DataTableColumn } from "../../table/dataTableModel";
import { formatInstant } from "../../users/userPage/formatInstant";
import { withAgentControlSearchParams, type AgentControls, type Breakdown } from "./agentActivityUrl";
import type { AgentCoverage, AgentMetric, AgentPerson } from "./query";

const format = new Intl.NumberFormat("en-US").format;

export const breakdownTitles: Readonly<Record<Breakdown, string>> = {
  tool: "Tool",
  client: "Client family",
  plugin: "Declared package",
  outcome: "Outcome",
  error: "Error code",
  sql: "SQL operation · resource",
  guide: "Guide topic",
};

export function MetricsTable(props: Readonly<{
  field: Breakdown | "surface";
  rows: ReadonlyArray<AgentMetric>;
  onDrilldown: (drilldown: AgentControls["drilldown"]) => void;
}>): JSX.Element | null {
  const { field, rows } = props;
  if (rows.length === 0) return null;
  const title = field === "surface" ? "Surface" : breakdownTitles[field];
  return (
    <div className="funnel-group-table-shell agent-table" role="region" aria-label={title} tabIndex={0}>
      <table className="funnel-group-table" data-testid={`agent-${field}-table`}>
        <thead>
          <tr>
            <th scope="col">{title}</th>
            <th scope="col">People</th>
            <th scope="col">2+ days</th>
            <th scope="col">Repeat days</th>
            <th scope="col">Calls</th>
            <th scope="col">SQL calls</th>
            <th scope="col">Success</th>
            <th scope="col">Error</th>
            <th scope="col">Refused</th>
            <th scope="col">Unknown</th>
            <th scope="col">Backfilled</th>
            <th scope="col">Cards</th>
            <th scope="col">Reviews</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label}>
              <th scope="row">
                {field === "surface" ? row.label : (
                  <button
                    className="agent-drilldown"
                    type="button"
                    data-testid={`agent-filter-${field}-${row.label}`}
                    onClick={() => props.onDrilldown({ field, value: row.label })}
                  >{row.label}</button>
                )}
              </th>
              <td>{format(row.people)}</td>
              <td>{format(row.repeaters)}</td>
              <td>{format(row.repeatDays)}</td>
              <td>{format(row.calls)}</td>
              <td>{format(row.sqlCalls)}</td>
              <td>{format(row.successes)}</td>
              <td>{format(row.errors)}</td>
              <td>{format(row.refused)}</td>
              <td>{format(row.unknown)}</td>
              <td>{format(row.historical)}</td>
              <td>{format(row.cards)}</td>
              <td>{format(row.reviews)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function CoverageTable(props: Readonly<{ rows: ReadonlyArray<AgentCoverage> }>): JSX.Element {
  return (
    <section className="dashboard-section" data-testid="agent-coverage">
      <h2>Action coverage</h2>
      <p className="activity-coverage-note">
        All recorded external agent and in-app AI actions by action date and platform, across all call filters.
        A link requires one call with the same person and request ID on any date.
        Actions without a link cannot be assigned to a specific tool or client.
      </p>
      {props.rows.length === 0 ? <p>No agent cards or reviews recorded for these filters.</p> : (
        <div className="funnel-group-table-shell agent-table" role="region" aria-label="Action coverage" tabIndex={0}>
          <table className="funnel-group-table">
            <thead>
              <tr>
                <th scope="col">Source and action</th>
                <th scope="col">Total</th>
                <th scope="col">Linked to a call</th>
                <th scope="col">Unlinked</th>
              </tr>
            </thead>
            <tbody>
              {props.rows.map((row) => (
                <tr key={`${row.channel}-${row.event}`}>
                  <th scope="row">
                    {row.channel === "agent" ? "External agent" : "In-app AI"} · {row.event === "card_created" ? "Cards created" : "Reviews answered"}
                  </th>
                  <td>{format(row.total)}</td>
                  <td>{format(row.linked)}</td>
                  <td>{format(row.total - row.linked)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function PeopleTable(props: Readonly<{
  people: ReadonlyArray<AgentPerson>;
  controls: AgentControls;
  onNavigate: (path: string) => void;
}>): JSX.Element {
  const [state, setState] = useState(emptyDataTableState);
  const surface = props.controls.surface;
  const search = surface === null ? "" : `?${withAgentControlSearchParams(new URLSearchParams(), { surface, origin: null, drilldown: null })}`;
  const columns: ReadonlyArray<DataTableColumn<AgentPerson>> = [
    {
      id: "person", label: "Person", kind: "text", value: (row) => row.actorId,
      renderCell: (row) => (
        <AdminLink className="data-table-link" path={getUserPath(row.actorId, "activity") + search} onNavigate={props.onNavigate}>
          <span title={row.email ?? undefined}>{row.actorId}</span>
        </AdminLink>
      ),
    },
    { id: "calls", label: "Calls", kind: "number", value: (row) => row.calls, renderCell: null },
    { id: "days", label: "Active days", kind: "number", value: (row) => row.days, renderCell: null },
    { id: "errors", label: "Errors", kind: "number", value: (row) => row.errors, renderCell: null },
    { id: "refused", label: "Refused", kind: "number", value: (row) => row.refused, renderCell: null },
    { id: "cards", label: "Cards", kind: "number", value: (row) => row.cards, renderCell: null },
    { id: "reviews", label: "Reviews", kind: "number", value: (row) => row.reviews, renderCell: null },
    {
      id: "last-call", label: "Last matching call", kind: "date", value: (row) => row.lastCall,
      renderCell: (row) => (
        <AdminLink className="data-table-link" path={getEventPath(row.eventId)} onNavigate={props.onNavigate}>
          {formatInstant(row.lastCall)}
        </AdminLink>
      ),
    },
  ];
  return (
    <section className="dashboard-section">
      <h2>Matching people</h2>
      <p className="activity-coverage-note">Open a person’s activity or select the time to inspect their last matching call.</p>
      <DataTable
        testId="agent-people-table"
        server={null}
        columns={columns}
        rows={props.people}
        rowKey={(row) => row.actorId}
        rowClassName={() => ""}
        state={state}
        onStateChange={setState}
      />
    </section>
  );
}
