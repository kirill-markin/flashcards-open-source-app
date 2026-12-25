import type { JSX, MouseEventHandler, ReactNode } from "react";
import { formatPercentage } from "../funnels/FunnelStepsChart";
import { userPathEvents, type UserPathEventId } from "./events";
import type { UserPathCounts, UserPathEdge, UserPathNode } from "./query";
import { userPathMetrics, type UserPathsControls } from "./userPathsUrl";

const integer = new Intl.NumberFormat("en-US");
const seconds = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 3 });

export function stepLabel(id: UserPathEventId, inactiveMinutes: number): string {
  if (id === "inactive") return `Inactive after ${inactiveMinutes}m`;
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
  total: number | null;
  rows: ReadonlyArray<BreakdownRow>;
}>): JSX.Element {
  return (
    <table aria-label={props.title} data-testid={props.testId}>
      <thead>
        <tr><th>{props.title}</th><th>{props.metric}</th>{props.total !== null && <th>Share</th>}</tr>
      </thead>
      <tbody>
        {props.rows.length === 0 && <tr><td colSpan={props.total === null ? 2 : 3}>None</td></tr>}
        {props.rows.map(({ key, label, count }) => (
          <tr key={key}>
            <td>{label}</td>
            <td>{integer.format(count)}</td>
            {props.total !== null && <td>{formatPercentage(count, props.total)}</td>}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

type TransitionProps = Readonly<{
  metric: UserPathsControls["metric"];
  options: UserPathsControls["options"];
  onSelectEdge: (from: UserPathEventId, to: UserPathEventId) => void;
}>;

export function UserPathsOverview(props: TransitionProps & Readonly<{
  visible: ReadonlyArray<UserPathEdge>;
  hiddenCount: number;
  onMouseDown: MouseEventHandler<HTMLButtonElement>;
}>): JSX.Element {
  const { visible, metric, options, onSelectEdge } = props;
  if (visible.length === 0) {
    return (
      <p role="status">
        {props.hiddenCount > 0 ? "No arrows meet the minimum. Try a lower count." : "No consecutive selected steps in these paths."}
      </p>
    );
  }
  const rows = [...visible].sort((a, b) => b[metric] - a[metric]).map(({ from, to, [metric]: count }) => ({
    key: `${from}>${to}`,
    count,
    label: (
      <button
        type="button" data-testid={`user-paths-transition-${from}-to-${to}`}
        onMouseDown={props.onMouseDown} onClick={() => onSelectEdge(from, to)}
      >{stepLabel(from, options.inactiveMinutes)} → {stepLabel(to, options.inactiveMinutes)}</button>
    ),
  }));
  return (
    <>
      <h3>Transitions ({integer.format(rows.length)})</h3>
      {options.crossSessions && metric === "sessions" && <p>Each arrow counts sessions at its starting step.</p>}
      <div className="user-paths-ranking">
        <Breakdown testId="user-paths-transitions" title="From → To" metric={metric} total={null} rows={rows} />
      </div>
    </>
  );
}

export function UserPathsDetails(props: TransitionProps & Readonly<{
  node: UserPathNode;
  edge: UserPathEdge | null;
  edges: ReadonlyArray<UserPathEdge>;
  minimum: number;
  onSelectNode: (id: UserPathEventId) => void;
}>): JSX.Element {
  const { node, edge, edges, metric, options } = props;
  const label = (id: UserPathEventId): string => stepLabel(id, options.inactiveMinutes);
  const sourceSessions = options.crossSessions && metric === "sessions";

  function linkRow(path: UserPathEdge, direction: "incoming" | "outgoing"): BreakdownRow {
    const other = direction === "incoming" ? path.from : path.to;
    return {
      key: other,
      count: path[metric],
      label: (
        <button
          type="button" data-testid={`user-paths-${direction}-${other}`}
          onClick={() => props.onSelectEdge(path.from, path.to)}
        >{label(other)}</button>
      ),
    };
  }

  const sorted = edges.filter((item) => item.from === node.id || item.to === node.id)
    .sort((a, b) => b[metric] - a[metric]);
  const incoming = sorted.filter((item) => item.to === node.id).map((item) => linkRow(item, "incoming"));
  const outgoing = sorted.filter((item) => item.from === node.id).map((item) => linkRow(item, "outgoing"));
  const base = `${integer.format(node[metric])} ${unit(metric, node[metric])} at ${label(node.id)}`;

  return (
    <>
      {edge === null ? (
        <h3 data-testid="user-paths-node-title">{label(node.id)}</h3>
      ) : (
        <h3 data-testid="user-paths-edge-title">
          <button type="button" data-testid="user-paths-source" onClick={() => props.onSelectNode(edge.from)}>
            {label(edge.from)}
          </button>
          {" → "}
          <button type="button" data-testid="user-paths-destination" onClick={() => props.onSelectNode(edge.to)}>
            {label(edge.to)}
          </button>
        </h3>
      )}
      <PathCounts counts={edge ?? node} />
      {edge === null ? (
        <>
          <p>{sourceSessions ? "Outgoing shares" : "Shares"} of {base}.</p>
          <Breakdown
            testId="user-paths-outgoing" title="Outgoing to" metric={metric} total={node[metric]}
            rows={[...outgoing, { key: "last", label: "End of segment", count: node.lastVisible[metric] }]}
          />
          <Breakdown
            testId="user-paths-incoming" title="Incoming from" rows={incoming} metric={metric}
            total={sourceSessions ? null : node[metric]}
          />
        </>
      ) : (
        <>
          {(!sourceSessions || edge.from === node.id) && <p>{formatPercentage(edge[metric], node[metric])} of {base}.</p>}
          <p data-testid="user-paths-median">
            Median time between steps <strong>{seconds.format(edge.medianSeconds)} s</strong>
          </p>
          {edge[metric] < props.minimum && <p>This arrow is below the display minimum.</p>}
          <p>Shares of {integer.format(edge[metric])} {unit(metric, edge[metric])} on this arrow.</p>
          <Breakdown
            testId="user-paths-next" title={`After ${label(edge.from)} → ${label(edge.to)}`}
            metric={metric} total={edge[metric]}
            rows={edge.nextSteps.map((step) => ({
              key: step.id ?? "last",
              label: step.id === null ? "End of segment" : label(step.id),
              count: step[metric],
            })).sort((a, b) => b.count - a.count)}
          />
        </>
      )}
      {sourceSessions && <p>Each arrow counts sessions at its starting step. The destination can be in another session.</p>}
      {metric !== "occurrences" && (
        <p>People and sessions can appear in several rows. Shares may add up to more than 100%.</p>
      )}
      <p>A segment ends at the last visible step or a timestamp tie. Activity may continue afterward.</p>
    </>
  );
}
