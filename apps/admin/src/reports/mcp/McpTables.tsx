import { useState, type JSX } from "react";
import { AdminLink } from "../../navigation/AdminLink";
import { getUserPath } from "../../routing";
import { DataTable } from "../../table/DataTable";
import { emptyDataTableState, type DataTableColumn } from "../../table/dataTableModel";
import { formatFunnelRangeSeriesLabel } from "../funnels/funnelRangeReports";
import type { McpRange } from "./McpArea";
import type { McpPerson } from "./query";

export function userLabel(actorId: string): string {
  return actorId.length <= 12 ? actorId : `${actorId.slice(0, 6)}…${actorId.slice(-4)}`;
}

export const formatCount = new Intl.NumberFormat("en-US").format;
const formatDecimal = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format;

export function formatRate(rate: number | null): string {
  if (rate === null) return "—";
  if (rate > 0 && rate < 0.01) return "<0.01%";
  if (rate > 99.99 && rate < 100) return ">99.99%";
  return `${formatDecimal(rate)}%`;
}

function RangeSummary({ range }: Readonly<{ range: McpRange }>): JSX.Element {
  const { totals, buckets } = range.report;
  const live = buckets.reduce((sum, entry) => sum + (entry.series.origin.get("server") ?? 0), 0);
  const linksUnavailable = totals.linkable === 0 && totals.calls > 0;
  const tiles = [
    { label: "Active people", value: formatCount(totals.people),
      detail: `${formatCount(totals.newUsers)} new · ${formatCount(totals.returningUsers)} returning` },
    { label: "Repeat users", value: formatCount(totals.repeaters), detail: "Active on 2+ UTC days" },
    { label: "Tool calls", value: formatCount(totals.calls),
      detail: `${formatCount(live)} live · ${formatCount(totals.calls - live)} historical` },
    { label: "Success rate", value: formatRate(totals.successRate),
      detail: `${formatCount(totals.successes)} of ${formatCount(totals.knownOutcomes)} known outcomes` },
    { label: "Errors", value: formatCount(totals.errors),
      detail: `${formatCount(totals.refused)} refused · ${formatCount(totals.unknown)} unknown` },
    { label: "Linked cards / reviews", value: linksUnavailable ? "—" : `${formatCount(totals.cards)} / ${formatCount(totals.reviews)}`,
      detail: `${formatCount(totals.linkable)} of ${formatCount(totals.calls)} calls linkable` },
  ];
  return (
    <section data-testid={`mcp-summary-${range.key}`} aria-label={`MCP totals for range ${range.key.toUpperCase()}`}>
      <h3>{formatFunnelRangeSeriesLabel(range.key, range.dateRange)} UTC</h3>
      {buckets.every((entry) => entry.metrics === null)
        ? <p>No matching calls recorded. Coverage is incomplete for this range.</p>
        : <div className="summary-grid">
          {tiles.map(({ label, value, detail }) => (
            <article key={label} className="metric-card">
              <p className="metric-label">{label}</p>
              <p className="metric-value">{value}</p>
              <p className="metric-detail">{detail}</p>
            </article>
          ))}
        </div>}
    </section>
  );
}

export function McpSummary({ ranges }: Readonly<{ ranges: ReadonlyArray<McpRange> }>): JSX.Element {
  const { historyFrom, liveFrom } = ranges[0].report;
  return (
    <>
      {ranges.map((range) => <RangeSummary key={range.key} range={range} />)}
      <p className="activity-coverage-note" data-testid="mcp-coverage">
        First recorded MCP call {historyFrom ?? "unavailable"} · First live call {liveFrom ?? "unavailable"} (UTC).
        {" "}Historical backfill and the first live day may be incomplete. Gaps can mean missing records.
        {" "}Only calls with a unique request ID for that person can be linked to cards and reviews.
        {" "}Client family is inferred from requests or registration. Plugin is the declared package.
        {" "}Unknown means the value was missing or unrecognized. Select a linked chart label to filter both ranges.
      </p>
    </>
  );
}

export function McpPeople(props: Readonly<{
  range: McpRange;
  comparing: boolean;
  onSelect: (user: string) => void;
  onNavigate: (path: string) => void;
}>): JSX.Element {
  const { range } = props;
  const [state, setState] = useState(emptyDataTableState);
  const id = range.key === "a" ? "mcp-people" : "mcp-comparison-people";
  const columns: ReadonlyArray<DataTableColumn<McpPerson>> = [
    {
      id: "person", label: "User ID", kind: "text", value: (row) => row.actorId,
      renderCell: (row) => (
        <>
          <AdminLink className="data-table-link" path={getUserPath(row.actorId, "profile")}
            testId={`${id}-profile`} onNavigate={props.onNavigate}>
            <span title={row.email === null ? row.actorId : `${row.email} · ${row.actorId}`}>{userLabel(row.actorId)}</span>
          </AdminLink>
          {" "}
          <button type="button" className="filter-button filter-button-compact" data-testid={`${id}-select`}
            aria-label={`Filter by user ${row.actorId}`} onClick={() => props.onSelect(row.actorId)}>Filter</button>
        </>
      ),
    },
    { id: "calls", label: "Calls", kind: "number", value: (row) => row.calls, renderCell: null },
    { id: "days", label: "Active days", kind: "number", value: (row) => row.days, renderCell: null },
    { id: "successes", label: "Success", kind: "number", value: (row) => row.successes, renderCell: null },
    { id: "errors", label: "Errors", kind: "number", value: (row) => row.errors, renderCell: null },
    { id: "refused", label: "Refused", kind: "number", value: (row) => row.refused, renderCell: null },
    { id: "unknown", label: "Unknown", kind: "number", value: (row) => row.unknown, renderCell: null },
    { id: "linkable", label: "Linkable", kind: "number", value: (row) => row.linkable, renderCell: null },
    ...(["cards", "reviews"] as const).map((field): DataTableColumn<McpPerson> => ({
      id: field, label: field === "cards" ? "Cards" : "Reviews", kind: "number",
      value: (row) => row.linkable === 0 ? null : row[field],
      renderCell: (row) => row.linkable === 0 ? "—" : formatCount(row[field]),
    })),
    { id: "first", label: "First MCP day (UTC)", kind: "date", value: (row) => row.firstDay, renderCell: null },
  ];
  return (
    <section className="dashboard-section">
      <h2>Usage by person{props.comparing ? ` · ${formatFunnelRangeSeriesLabel(range.key, range.dateRange)}` : ""}</h2>
      <p className="activity-coverage-note">
        Select an ID to open the profile or Filter to see that person’s charts. First MCP day uses all recorded calls.
      </p>
      <DataTable testId={`${id}-table`} server={null} columns={columns} rows={range.report.people}
        rowKey={(row) => row.actorId} rowClassName={() => ""} state={state} onStateChange={setState} />
    </section>
  );
}
