import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type JSX } from "react";
import type { GraphEdge, GraphLayout, GraphNode, PositionedNode, RoutedEdge } from "./userPathsWeightedLayout";
import "./userPathsGraph.css";

type GraphInput = Readonly<{
  nodes: ReadonlyArray<GraphNode>;
  edges: ReadonlyArray<GraphEdge>;
}>;

export type UserPathsGraphProps = Readonly<{
  graph: GraphInput;
  minimum: number;
  selectedNodeId: string | null;
  selectedEdge: Pick<GraphEdge, "from" | "to"> | null;
  onSelectNode: (id: string) => void;
  onSelectEdge: (from: string, to: string) => void;
}>;

const integer = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 3 });

function GraphNodeButton(props: Readonly<{
  node: PositionedNode;
  primary: boolean;
  selected: boolean;
  onSelect: (id: string) => void;
}>): JSX.Element {
  const { node } = props;
  const label = `${node.label}, ${integer.format(node.count)}`;
  return (
    <button
      type="button"
      className="user-paths-node"
      data-primary={props.primary}
      data-testid={`user-paths-node-${node.id}`}
      aria-pressed={props.selected}
      aria-label={label}
      title={label}
      style={{ left: node.x - node.width / 2, top: node.y - node.height / 2, width: node.width, height: node.height }}
      onClick={() => props.onSelect(node.id)}
    >
      <span className="user-paths-node-content">
        <span className="user-paths-node-label">{node.label}</span>
        <strong>{node.count >= 1_000_000_000 ? compact.format(node.count) : integer.format(node.count)}</strong>
      </span>
    </button>
  );
}

function GraphArrow(props: Readonly<{
  edge: RoutedEdge;
  from: PositionedNode;
  to: PositionedNode;
  incident: boolean;
  arrowLength: number;
  layer: number;
  selected: boolean;
  onSelect: UserPathsGraphProps["onSelectEdge"];
}>): JSX.Element {
  const marker = useId();
  const countLabel = useRef<HTMLSpanElement>(null);
  const { edge, arrowLength, to } = props;
  const horizontal = Math.abs(edge.targetX - to.x) > to.width / 2;
  const side = horizontal ? Math.sign(edge.targetX - to.x) : Math.sign(edge.targetY - to.y);
  const count = integer.format(edge.count);
  const label = `${props.from.label} to ${props.to.label}, ${count}`;
  const margin = `calc(${count.length / 2}ch + 12px)`;
  const strength = edge.weight ** 0.6;
  const width = 1 + 9 * edge.weight ** 1.2;
  const headHeight = Math.max(9, width + 3);
  const headCenter = headHeight / 2;
  const select = (): void => props.onSelect(edge.from, edge.to);
  return (
    <div
      className="user-paths-arrow"
      data-primary={edge.primary}
      data-incident={props.incident}
      style={{
        "--path-layer": props.layer,
        "--path-width": `${width}px`,
        "--path-strength": `${44 + 56 * strength}%`,
      } as CSSProperties}
    >
      <svg aria-hidden="true">
        <defs>
          <marker
            id={marker} markerUnits="userSpaceOnUse" markerWidth={arrowLength} markerHeight={headHeight}
            refX="0" refY={headCenter} orient="auto"
          >
            <path d={`M0 0 L${arrowLength} ${headCenter} L0 ${headHeight} Z`} fill="currentColor" />
          </marker>
        </defs>
        <path className="user-paths-arrow-gap" d={edge.path} />
        <path className="user-paths-arrow-line" d={edge.path} markerEnd={`url(#${marker})`} />
        <path className="user-paths-arrow-hit" d={edge.path} onClick={select}>
          <title>{label}</title>
        </path>
      </svg>
      <button
        type="button"
        data-testid={`user-paths-edge-${edge.from}-to-${edge.to}`}
        aria-pressed={props.selected}
        aria-label={label}
        title={label}
        style={{ left: edge.targetX, top: edge.targetY, width: horizontal ? 18 : 14, height: horizontal ? 14 : 24 }}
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
          "--margin": margin,
          "--focus-x": horizontal ? `calc(${edge.targetX}px + ${side} * (var(--margin) + 18px))` : `${edge.targetX}px`,
          "--focus-y": `${edge.targetY + (horizontal ? 0 : side * 32)}px`,
          "--anchor-x": `${edge.x}px`,
          "--anchor-y": `${edge.y}px`,
        } as CSSProperties}
        aria-hidden="true"
      >
        {count}
      </span>
    </div>
  );
}

type GraphResult = Readonly<{ graph: GraphInput } & (
  | { layout: GraphLayout; error: null }
  | { layout: null; error: string }
)>;

function useGraphLayout(graph: GraphInput): GraphResult | null {
  const [result, setResult] = useState<GraphResult | null>(null);
  useEffect(() => {
    let cancelled = false;
    async function load(): Promise<void> {
      try {
        const { layoutGraph } = await import("./userPathsWeightedLayout");
        if (cancelled) return;
        const layout = await layoutGraph(graph.nodes, graph.edges);
        if (!cancelled) setResult({ graph, layout, error: null });
      } catch (error) {
        if (!cancelled) setResult({ graph, layout: null, error: error instanceof Error ? error.message : String(error) });
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [graph]);
  return result;
}

function GraphCanvas(props: UserPathsGraphProps & Readonly<{ layout: GraphLayout }>): JSX.Element {
  const { layout, selectedNodeId, selectedEdge } = props;
  const positions = new Map(layout.nodes.map((node) => [node.id, node]));
  const visible = layout.edges.filter((edge) => edge.count >= props.minimum);
  const primary = new Set(visible.filter((edge) => edge.primary).flatMap((edge) => [edge.from, edge.to]));
  return (
    <>
      {layout.nodes.map((node) => (
        <GraphNodeButton
          key={node.id}
          node={node}
          primary={primary.has(node.id)}
          selected={selectedEdge === null && node.id === selectedNodeId}
          onSelect={props.onSelectNode}
        />
      ))}
      {visible.map((edge, index) => {
        const from = positions.get(edge.from);
        const to = positions.get(edge.to);
        if (from === undefined || to === undefined) {
          throw new Error(`Missing event for path ${edge.from} → ${edge.to}`);
        }
        const incident = selectedEdge === null && (edge.from === selectedNodeId || edge.to === selectedNodeId);
        return (
          <GraphArrow
            key={JSON.stringify([edge.from, edge.to])}
            edge={edge}
            from={from}
            to={to}
            incident={incident}
            arrowLength={layout.arrowLength}
            layer={-index - (incident ? 0 : visible.length)}
            selected={edge.from === selectedEdge?.from && edge.to === selectedEdge.to}
            onSelect={props.onSelectEdge}
          />
        );
      })}
    </>
  );
}

export function UserPathsGraph(props: UserPathsGraphProps): JSX.Element {
  const result = useGraphLayout(props.graph);
  const pending = result?.graph !== props.graph;
  // Reserve the previous canvas while changing metrics so panning survives the async layout.
  const layout = result?.layout;
  const viewport = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const frame = viewport.current;
    const surface = canvas.current;
    if (!frame || !surface || !layout) return;
    const updateBounds = (): void => {
      const { scrollLeft, scrollTop, clientWidth, clientHeight } = frame;
      const fit = Math.min(1, clientWidth / layout.width);
      const scale = fit >= 0.85 ? fit : 1;
      surface.style.zoom = String(scale);
      surface.style.setProperty("--left", `${scrollLeft / scale}px`);
      surface.style.setProperty("--top", `${scrollTop / scale}px`);
      surface.style.setProperty("--right", `${(scrollLeft + clientWidth) / scale}px`);
      surface.style.setProperty("--bottom", `${(scrollTop + clientHeight) / scale}px`);
    };
    updateBounds();
    let resizeFrame: number;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(updateBounds);
    });
    observer.observe(frame);
    frame.addEventListener("scroll", updateBounds);
    return () => {
      cancelAnimationFrame(resizeFrame);
      observer.disconnect();
      frame.removeEventListener("scroll", updateBounds);
    };
  }, [layout]);

  return (
    <div className="chart-shell user-paths-graph" data-testid="user-paths-graph" role="group" aria-label="Event paths">
      {pending && <p className="user-paths-empty user-paths-pending" role="status">Drawing paths…</p>}
      {!pending && result.error !== null && (
        <p className="user-paths-empty" role="alert">Could not draw paths. {result.error}</p>
      )}
      <div className="user-paths-viewport" ref={viewport}>
        <div
          className="user-paths-canvas"
          ref={canvas}
          data-selected={props.selectedNodeId !== null || props.selectedEdge !== null}
          style={{ width: layout?.width, height: layout?.height }}
        >
          {!pending && layout && <GraphCanvas {...props} layout={layout} />}
        </div>
      </div>
      {!pending && layout && !layout.edges.some((edge) => edge.count >= props.minimum) && (
        <p className="user-paths-empty" role="status">No visible paths.</p>
      )}
    </div>
  );
}
