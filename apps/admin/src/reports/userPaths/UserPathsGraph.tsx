import { useId, useLayoutEffect, useRef, useState, type JSX } from "react";
import { layoutGraph, type Curve, type GraphEdge, type GraphNode, type PositionedNode } from "./userPathsGraphLayout";
import "./userPathsGraph.css";

export type UserPathsGraphProps = Readonly<{
  nodes: ReadonlyArray<GraphNode>;
  edges: ReadonlyArray<GraphEdge>;
  selectedNodeId: string | null;
  selectedEdge: Pick<GraphEdge, "from" | "to"> | null;
  onSelectNode: (id: string) => void;
  onSelectEdge: (from: string, to: string) => void;
}>;

const integer = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 3 });

function GraphNodeButton(props: Readonly<{
  node: PositionedNode;
  selected: boolean;
  onSelect: (id: string) => void;
}>): JSX.Element {
  const { node } = props;
  const label = `${node.label}, ${integer.format(node.count)}`;
  return (
    <button
      type="button"
      className="user-paths-node"
      data-testid={`user-paths-node-${node.id}`}
      aria-pressed={props.selected}
      aria-label={label}
      title={label}
      style={{ left: node.x - node.width / 2, top: node.y - node.height / 2, width: node.width, height: node.height }}
      onClick={() => props.onSelect(node.id)}
    >
      <span className="user-paths-node-content">
        <span className="user-paths-node-label">{node.label}</span>
        <strong>{node.count >= 100000 && node.width < 130 ? compact.format(node.count) : integer.format(node.count)}</strong>
      </span>
    </button>
  );
}

function GraphArrow(props: Readonly<{
  edge: GraphEdge;
  from: PositionedNode;
  to: PositionedNode;
  curve: Curve;
  maximum: number;
  selected: boolean;
  onSelect: UserPathsGraphProps["onSelectEdge"];
}>): JSX.Element {
  const marker = useId();
  const { edge, curve } = props;
  const label = `${props.from.label} to ${props.to.label}, ${integer.format(edge.count)}`;
  const select = (): void => props.onSelect(edge.from, edge.to);
  return (
    <div className="user-paths-arrow">
      <svg aria-hidden="true">
        <defs>
          <marker id={marker} markerUnits="userSpaceOnUse" markerWidth="12" markerHeight="14" refX="11" refY="7" orient="auto">
            <path d="M0 0 L12 7 L0 14 Z" fill="currentColor" />
          </marker>
        </defs>
        <path
          d={curve.path}
          fill="none"
          stroke="currentColor"
          strokeWidth={2 + 5 * Math.sqrt(edge.count / props.maximum)}
          markerEnd={`url(#${marker})`}
        />
        <path className="user-paths-arrow-hit" d={curve.path} onClick={select}>
          <title>{label}</title>
        </path>
      </svg>
      <button
        type="button"
        data-testid={`user-paths-edge-${edge.from}-to-${edge.to}`}
        aria-pressed={props.selected}
        aria-label={label}
        title={label}
        style={{ left: curve.x, top: curve.y }}
        onClick={select}
      >
        {edge.count >= 10000 ? compact.format(edge.count) : integer.format(edge.count)}
      </button>
    </div>
  );
}

export function UserPathsGraph(props: UserPathsGraphProps): JSX.Element {
  const { nodes, edges, selectedNodeId, selectedEdge } = props;
  const viewport = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = canvas.current;
    if (element === null) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Selecting an incoming arrow should leave its destination in focus.
  const activeNode = nodes.find((node) => node.id === selectedNodeId) ?? nodes[0];
  const focus = selectedEdge === null || selectedEdge.to === activeNode?.id
    ? activeNode
    : nodes.find((node) => node.id === selectedEdge.from) ?? activeNode;
  const focused = nodes.length > 3;
  useLayoutEffect(() => {
    if (focused && viewport.current !== null) viewport.current.scrollTop = 0;
  }, [focused, focus?.id]);
  const visible = focused ? edges.filter((edge) => edge.from === focus.id || edge.to === focus.id) : edges;
  const maximum = Math.max(1, ...edges.map((edge) => edge.count));
  const layout = focus === undefined || width === 0
    ? null
    : layoutGraph(nodes, focus, width, edges.some((edge) => edge.from === edge.to));
  const positions = new Map(layout?.nodes.map((node) => [node.id, node]));

  return (
    <div className="chart-shell user-paths-graph" data-testid="user-paths-graph" role="group" aria-label="Event paths">
      {focused && (
        <p className="user-paths-focus" aria-live="polite">
          Paths to and from <strong>{focus.label}</strong>. Select another event to refocus.
        </p>
      )}
      <div className="user-paths-viewport" ref={viewport}>
        <div className="user-paths-canvas" ref={canvas} style={{ height: layout?.height }}>
          {layout?.nodes.map((node) => (
            <GraphNodeButton
              key={node.id}
              node={node}
              selected={selectedEdge === null && node.id === (focused ? focus.id : selectedNodeId)}
              onSelect={props.onSelectNode}
            />
          ))}
          {layout !== null && visible.map((edge) => {
            const from = positions.get(edge.from);
            const to = positions.get(edge.to);
            if (from === undefined || to === undefined) {
              throw new Error(`Missing event for path ${edge.from} → ${edge.to}`);
            }
            return (
              <GraphArrow
                key={JSON.stringify([edge.from, edge.to])}
                edge={edge}
                from={from}
                to={to}
                curve={layout.route(from, to)}
                maximum={maximum}
                selected={edge.from === selectedEdge?.from && edge.to === selectedEdge.to}
                onSelect={props.onSelectEdge}
              />
            );
          })}
        </div>
      </div>
      {visible.length === 0 && (
        <p className="user-paths-empty" role="status">
          {nodes.length === 0 ? "No events to display." : focused ? "No visible paths for this event." : "No visible paths."}
        </p>
      )}
    </div>
  );
}
