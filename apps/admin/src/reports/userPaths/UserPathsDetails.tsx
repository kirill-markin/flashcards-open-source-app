import type { JSX, ReactNode } from "react";
import { formatPercentage } from "../funnels/FunnelStepsChart";
import { userPathEvents, type UserPathEventId } from "./events";
import type { UserPathCounts, UserPathEdge, UserPathNode } from "./query";
import { userPathMetrics, type UserPathsControls } from "./userPathsUrl";

const integer = new Intl.NumberFormat("en-US");
const seconds = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 3 });

export function stepLabel(id: UserPathEventId): string {
  const event = userPathEvents.find((item) => item.id === id);
  if (!event) throw new Error(`Unknown User paths step: ${id}.`);
  return event.label;
}

function unit(metric: keyof UserPathCounts, count: number): string {
  if (count !== 1) return metric;
  return { people: "person", sessions: "session", occurrences: "occurrence" }[metric];
}

export function PathCounts({ counts }: Readonly<{ counts: UserPathCounts }>): JSX.Element {
  return (
    <span className="user-paths-counts">
      {userPathMetrics.map((metric) => (
        <span key={metric}><strong>{integer.format(counts[metric])}</strong> {unit(metric, counts[metric])}</span>
      ))}
    </span>
  );
}

type BreakdownRow = Readonly<{ label: ReactNode; count: number; key: string }>;

function Breakdown(props: Readonly<{
  testId: string;
  title: string;
  metric: UserPathsControls["metric"];
  total: number;
  rows: ReadonlyArray<BreakdownRow>;
}>): JSX.Element {
  return (
    <table aria-label={props.title} data-testid={props.testId}>
      <thead>
        <tr><th>{props.title}</th><th>{props.metric}</th><th>Share</th></tr>
      </thead>
      <tbody>
        {props.rows.length === 0 && <tr><td colSpan={3}>None</td></tr>}
        {props.rows.map(({ key, label, count }) => (
          <tr key={key}>
            <td>{label}</td>
            <td>{integer.format(count)}</td>
            <td>{formatPercentage(count, props.total)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function UserPathsDetails(props: Readonly<{
  node: UserPathNode;
  edge: UserPathEdge | null;
  edges: ReadonlyArray<UserPathEdge>;
  metric: UserPathsControls["metric"];
  minimum: number;
  onSelectNode: (id: UserPathEventId) => void;
  onSelectEdge: (from: UserPathEventId, to: UserPathEventId) => void;
}>): JSX.Element {
  const { node, edge, edges, metric } = props;

  function linkRow(path: UserPathEdge, direction: "incoming" | "outgoing"): BreakdownRow {
    const other = direction === "incoming" ? path.from : path.to;
    return {
      key: other,
      count: path[metric],
      label: (
        <button
          type="button" data-testid={`user-paths-${direction}-${other}`}
          onClick={() => props.onSelectEdge(path.from, path.to)}
        >{stepLabel(other)}</button>
      ),
    };
  }

  const sorted = edges.filter((item) => item.from === node.id || item.to === node.id)
    .sort((a, b) => b[metric] - a[metric]);
  const incoming = sorted.filter((item) => item.to === node.id).map((item) => linkRow(item, "incoming"));
  const outgoing = sorted.filter((item) => item.from === node.id).map((item) => linkRow(item, "outgoing"));
  const base = `${integer.format(node[metric])} ${unit(metric, node[metric])} at ${stepLabel(node.id)}`;

  return (
    <section className="user-paths-details" data-testid="user-paths-details" aria-live="polite">
      {edge === null ? (
        <h3 data-testid="user-paths-node-title">{stepLabel(node.id)}</h3>
      ) : (
        <h3 data-testid="user-paths-edge-title">
          <button type="button" data-testid="user-paths-source" onClick={() => props.onSelectNode(edge.from)}>
            {stepLabel(edge.from)}
          </button>
          {" → "}
          <button type="button" data-testid="user-paths-destination" onClick={() => props.onSelectNode(edge.to)}>
            {stepLabel(edge.to)}
          </button>
        </h3>
      )}
      <PathCounts counts={edge ?? node} />
      {edge === null ? (
        <>
          <p>Shares of {base}.</p>
          <Breakdown testId="user-paths-incoming" title="Incoming from" rows={incoming} metric={metric} total={node[metric]} />
          <Breakdown
            testId="user-paths-outgoing" title="Outgoing to" metric={metric} total={node[metric]}
            rows={[...outgoing, { key: "last", label: "Last selected step", count: node.lastVisible[metric] }]}
          />
        </>
      ) : (
        <>
          <p>{formatPercentage(edge[metric], node[metric])} of {base}.</p>
          <p data-testid="user-paths-median">
            Median time between steps <strong>{seconds.format(edge.medianSeconds)} s</strong>
          </p>
          {edge[metric] < props.minimum && <p>This arrow is below the display minimum.</p>}
          <p>Shares of {integer.format(edge[metric])} {unit(metric, edge[metric])} on this arrow.</p>
          <Breakdown
            testId="user-paths-next" title={`After ${stepLabel(edge.from)} → ${stepLabel(edge.to)}`}
            metric={metric} total={edge[metric]}
            rows={edge.nextSteps.map((step) => ({
              key: step.id ?? "last",
              label: step.id === null ? "No next selected step" : stepLabel(step.id),
              count: step[metric],
            })).sort((a, b) => b.count - a.count)}
          />
        </>
      )}
      {metric !== "occurrences" && (
        <p>People and sessions can appear in several rows. Shares may add up to more than 100%.</p>
      )}
      <p>The last selected step only ends the visible path. An app exit cannot be inferred.</p>
    </section>
  );
}
