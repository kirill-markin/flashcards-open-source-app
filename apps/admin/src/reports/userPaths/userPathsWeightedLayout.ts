import ELK, { type ElkExtendedEdge } from "elkjs/lib/elk.bundled.js";
import { arrowLength, lane, routeEdges } from "./userPathsRoutes";

export type GraphNode = Readonly<{ id: string; label: string; count: number }>;
export type GraphEdge = Readonly<{ from: string; to: string; count: number }>;
export type PositionedNode = GraphNode & Readonly<{ x: number; y: number; width: number; height: number }>;
export type RoutedEdge = GraphEdge & Readonly<{
  primary: boolean;
  weight: number;
  path: string;
  x: number;
  y: number;
  targetX: number;
  targetY: number;
}>;
export type GraphLayout = Readonly<{
  arrowLength: number;
  width: number;
  height: number;
  nodes: ReadonlyArray<PositionedNode>;
  edges: ReadonlyArray<RoutedEdge>;
}>;

const elk = new ELK();
const width = 10 * lane;
const height = 6 * lane;
const gap = 8 * lane;
const padding = 6 * lane;
const desktopColumns = 4;

// Keep the busiest transition on the main line. Three hops fit at desktop
// width and let us compare both continuations and predecessors of that pair.
function mainLine(edges: ReadonlyArray<GraphEdge>): ReadonlyArray<GraphEdge> {
  const first = edges.find((edge) => edge.from !== edge.to);
  if (!first) return [];
  let best = [first];
  let maximum = first.count;
  function extend(line: GraphEdge[], count: number): void {
    if (count > maximum) {
      maximum = count;
      best = line;
    }
    if (line.length === desktopColumns - 1) return;
    const start = line[0].from;
    const end = line[line.length - 1].to;
    const used = new Set([start, ...line.map((edge) => edge.to)]);
    for (const edge of edges) {
      if (edge.from === end && !used.has(edge.to)) extend([...line, edge], count + edge.count);
      if (edge.to === start && !used.has(edge.from)) extend([edge, ...line], count + edge.count);
    }
  }
  // Equal scores keep the first sequence in deterministic report order.
  for (const edge of edges) {
    if (edge.count < first.count) break;
    if (edge.from !== edge.to) extend([edge], edge.count);
  }
  return best;
}

// A maximum-weight forest around the main line gives each branch a close
// neighbor without turning every weak cross-link into a rank constraint.
function placementEdges(
  nodes: ReadonlyArray<GraphNode>,
  edges: ReadonlyArray<GraphEdge>,
  line: ReadonlyArray<GraphEdge>,
): ReadonlyArray<GraphEdge> {
  const component = new Map(nodes.map((node) => [node.id, node.id]));
  const forest: GraphEdge[] = [];
  for (const edge of [...line, ...edges]) {
    const source = component.get(edge.from);
    const target = component.get(edge.to);
    if (source === undefined || target === undefined) {
      throw new Error(`Missing event for path ${edge.from} → ${edge.to}.`);
    }
    if (source === target) continue;
    for (const [id, group] of component) {
      if (group === target) component.set(id, source);
    }
    forest.push(edge);
  }
  return forest;
}

async function positionNodes(
  nodes: ReadonlyArray<GraphNode>,
  forest: ReadonlyArray<GraphEdge>,
  line: ReadonlyArray<GraphEdge>,
  edgeCount: number,
): Promise<ReadonlyArray<PositionedNode>> {
  const ids = nodes.map((node) => node.id);
  const elkId = (id: string): string => `n${ids.indexOf(id)}`;
  const main = new Set(line.flatMap((edge) => [edge.from, edge.to]));
  const links = forest.map((edge, index): ElkExtendedEdge => {
    // Fold returns beside the start of the line for placement only.
    const reverse = line.length === desktopColumns - 1 && edge.to === line[0].from;
    const priority = String(forest.length - index);
    return {
      id: `e${index}`,
      sources: [elkId(reverse ? edge.to : edge.from)],
      targets: [elkId(reverse ? edge.from : edge.to)],
      layoutOptions: {
        "elk.layered.priority.shortness": priority,
        "elk.layered.priority.straightness": priority,
      },
    };
  });
  const result = await elk.layout({
    id: "graph",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "RIGHT",
      "elk.separateConnectedComponents": "false",
      "elk.layered.spacing.nodeNodeBetweenLayers": String(gap),
      "elk.spacing.nodeNode": String(gap),
    },
    children: ids.map((id) => ({ id: elkId(id), width, height })),
    edges: links,
  });
  const positions = nodes.map((node) => {
    const point = result.children?.find((child) => child.id === elkId(node.id));
    if (point?.x === undefined || point.y === undefined) throw new Error(`ELK did not place event ${node.id}.`);
    return { node, x: point.x, y: point.y };
  });
  const ranks = [...new Set(positions.map((point) => point.x))].sort((a, b) => a - b);
  const columns = Math.max(Math.min(desktopColumns, ranks.length), Math.ceil(nodes.length / 3));
  const fold = ranks.length > columns && edgeCount <= 2 * nodes.length;
  const rows = fold ? [0, 1, 2] : [0, -1, 1];
  const first = positions.find((point) => point.node.id === line[0]?.from);
  const offset = first ? Math.min(ranks.indexOf(first.x), Math.max(0, ranks.length - columns)) : 0;
  const slots = Array.from({ length: columns }, (_, column) =>
    rows.map((row) => ({ column, row }))).flat();

  // Snap the line to one baseline. Preserve ELK ranks and branch ordering,
  // spilling crowded ranks into neighboring space instead of a tall stack.
  const importance = (id: string): number => {
    if (main.has(id)) return -1;
    const index = forest.findIndex((edge) => edge.from === id || edge.to === id);
    return index === -1 ? forest.length : index;
  };
  const placed: PositionedNode[] = [];
  const anchors = new Map<string, typeof slots[number]>();
  const ordered = [...positions].sort((a, b) => importance(a.node.id) - importance(b.node.id));
  while (ordered.length > 0) {
    // Grow folded branches outward before starting a disconnected component.
    const next = ordered.findIndex(({ node }) => !fold || main.has(node.id) || anchors.has(node.id));
    const [{ node, x, y }] = ordered.splice(Math.max(0, next), 1);
    const baseline = positions.find((point) => point.x === x && main.has(point.node.id));
    const anchor = anchors.get(node.id);
    const row = anchor?.row ?? (baseline ? Math.sign(y - baseline.y) : 0);
    const column = anchor?.column ?? (ranks.indexOf(x) - offset);
    const cost = (slot: typeof slots[number]): number => 2 * Math.abs(column - slot.column) + Math.abs(row - slot.row);
    const slot = slots.reduce((best, next) => cost(next) < cost(best) ? next : best);
    slots.splice(slots.indexOf(slot), 1);
    if (fold) {
      for (const { from, to } of forest) {
        if (from === node.id && !main.has(to)) anchors.set(to, slot);
        if (to === node.id && !main.has(from)) anchors.set(from, slot);
      }
    }
    placed[ids.indexOf(node.id)] = {
      ...node, x: slot.column * (width + gap), y: slot.row * (height + gap), width, height,
    };
  }
  const top = Math.min(...placed.map((node) => node.y));
  return placed.map((node) => ({
    ...node, x: node.x + padding + width / 2, y: node.y - top + padding + height / 2,
  }));
}

export async function layoutGraph(
  nodes: ReadonlyArray<GraphNode>,
  edges: ReadonlyArray<GraphEdge>,
): Promise<GraphLayout> {
  if (nodes.length === 0 && edges.length === 0) return { width: 0, height: 0, arrowLength, nodes: [], edges: [] };
  const order = nodes.map((node) => node.id);
  if (new Set(order).size !== nodes.length) throw new Error("User paths requires distinct event IDs.");
  const sorted = [...edges].sort((a, b) => b.count - a.count
    || order.indexOf(a.from) - order.indexOf(b.from) || order.indexOf(a.to) - order.indexOf(b.to));
  const line = mainLine(sorted);
  const forest = placementEdges(nodes, sorted, line);
  const positioned = await positionNodes(nodes, forest, line, edges.length);
  const size = {
    width: Math.max(...positioned.map((node) => node.x)) + width / 2 + padding,
    height: Math.max(...positioned.map((node) => node.y)) + height / 2 + padding,
  };
  const maximum = Math.max(1, ...sorted.map((edge) => edge.count));
  return {
    ...size,
    arrowLength,
    nodes: positioned,
    edges: routeEdges(size, positioned, sorted.map((edge) => ({
      ...edge, primary: line.includes(edge), weight: edge.count / maximum,
    }))),
  };
}
