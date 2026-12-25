import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type JSX } from "react";
import { arrowLength, layoutGraph, route, type GraphEdge, type GraphNode, type PositionedNode } from "./userPathsGraphLayout";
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
  incident: boolean;
  maximum: number;
  selected: boolean;
  onSelect: UserPathsGraphProps["onSelectEdge"];
}>): JSX.Element {
  const marker = useId();
  const countLabel = useRef<HTMLSpanElement>(null);
  const { edge } = props;
  const curve = route(props.from, props.to);
  const count = integer.format(edge.count);
  const label = `${props.from.label} to ${props.to.label}, ${count}`;
  const margin = `calc(${count.length / 2}ch + 12px)`;
  const select = (): void => props.onSelect(edge.from, edge.to);
  return (
    <div className="user-paths-arrow" data-incident={props.incident}>
      <svg aria-hidden="true">
        <defs>
          <marker
            id={marker} markerUnits="userSpaceOnUse" markerWidth={arrowLength} markerHeight="9"
            refX="0" refY="4.5" orient="auto"
          >
            <path d={`M0 0 L${arrowLength} 4.5 L0 9 Z`} fill="currentColor" />
          </marker>
        </defs>
        <path
          d={curve.path}
          fill="none"
          stroke="currentColor"
          strokeWidth={1 + 4 * Math.sqrt(edge.count / props.maximum)}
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
        style={{ left: curve.targetX, top: curve.targetY }}
        onFocus={(event) => {
          if (event.currentTarget.matches(":focus-visible")) {
            countLabel.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
          }
        }}
        onClick={select}
      />
      <span
        ref={countLabel}
        className="user-paths-arrow-count"
        style={{
          "--focus-x": `clamp(${margin}, ${curve.targetX}px, 100% - ${margin})`,
          "--focus-y": `${curve.targetY + Math.sign(curve.targetY - props.to.y) * 32}px`,
          left: `var(--count-x, clamp(${margin}, ${curve.x}px, 100% - ${margin}))`,
          top: `var(--count-y, ${curve.y}px)`,
        } as CSSProperties}
        aria-hidden="true"
      >
        {count}
      </span>
    </div>
  );
}

export function UserPathsGraph(props: UserPathsGraphProps): JSX.Element {
  const { nodes, edges, selectedNodeId, selectedEdge } = props;
  const viewport = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = viewport.current;
    if (element === null) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const maximum = Math.max(1, ...edges.map((edge) => edge.count));
  const layout = layoutGraph(nodes, width);
  const positions = new Map(layout.nodes.map((node) => [node.id, node]));

  return (
    <div className="chart-shell user-paths-graph" data-testid="user-paths-graph" role="group" aria-label="Event paths">
      <div className="user-paths-viewport" ref={viewport}>
        <div
          className="user-paths-canvas"
          data-selected={selectedNodeId !== null || selectedEdge !== null}
          style={{ width: layout.width, height: layout.height }}
        >
          {layout.nodes.map((node) => (
            <GraphNodeButton
              key={node.id}
              node={node}
              selected={selectedEdge === null && node.id === selectedNodeId}
              onSelect={props.onSelectNode}
            />
          ))}
          {edges.map((edge) => {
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
                incident={selectedEdge === null && (edge.from === selectedNodeId || edge.to === selectedNodeId)}
                maximum={maximum}
                selected={edge.from === selectedEdge?.from && edge.to === selectedEdge.to}
                onSelect={props.onSelectEdge}
              />
            );
          })}
        </div>
      </div>
      {edges.length === 0 && (
        <p className="user-paths-empty" role="status">
          {nodes.length === 0 ? "No events to display." : "No visible paths."}
        </p>
      )}
    </div>
  );
}
