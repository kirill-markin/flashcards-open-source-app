import type { GraphLayout, PositionedNode, RoutedEdge } from "./userPathsWeightedLayout";

type Link = Omit<RoutedEdge, "path" | "x" | "y" | "targetX" | "targetY">;
type Point = Readonly<{ x: number; y: number }>;
type Port = Readonly<{ cell: number; step: number; offset: number }>;
type Grid = Readonly<{ stride: number; blocked: Uint8Array; usage: Uint8Array }>;

// One lane reserves 10px for the SVG marker and 4px clear of the node.
// The second keeps the tangent straight at each end of a rounded path.
export const arrowLength = 10;
export const lane = arrowLength + 4;
const bendCost = 8;
const horizontal = 1;
const vertical = 2;

function ports(node: PositionedNode, stride: number): Port[] {
  const center = (node.y * stride + node.x) / lane;
  const halfWidth = node.width / (2 * lane);
  const halfHeight = node.height / (2 * lane);
  const result: Port[] = [];
  for (const sign of [-1, 1]) {
    for (let x = 1 - halfWidth; x < halfWidth; x++) {
      result.push({ cell: center + x + sign * (halfHeight + 2) * stride, step: sign * stride, offset: Math.abs(x) });
    }
    for (let y = 1 - halfHeight; y < halfHeight; y++) {
      result.push({ cell: center + y * stride + sign * (halfWidth + 2), step: sign, offset: Math.abs(y) });
    }
  }
  return result;
}

function axis(step: number): number {
  return Math.abs(step) === 1 ? horizontal : vertical;
}

function traffic(usage: number, direction: number): number {
  if (usage & direction) return 20;
  return usage === 0 ? 0 : 5;
}

// Multi-source shortest path. Charge for bends, crossings and especially
// shared lanes, routing high-traffic links first. Keep both arrival axes
// because a slightly longer straight approach can save a bend.
function findRoute(grid: Grid, starts: Port[], ends: Port[]): number[] {
  const { stride, blocked, usage } = grid;
  const distance = new Float64Array(2 * blocked.length).fill(Infinity);
  const previous = new Int32Array(distance.length).fill(-1);
  const targets = new Map(ends.map((port) => [port.cell, port]));
  const queue: number[][] = [];
  const steps = [1, -1, stride, -stride];
  function visit(cell: number, direction: number, cost: number, parent: number): void {
    const state = 2 * cell + direction - 1;
    if (cost >= distance[state]) return;
    distance[state] = cost;
    previous[state] = parent;
    (queue[cost] ??= []).push(state);
  }
  for (const port of starts) {
    visit(port.cell, axis(port.step), 2 * port.offset + traffic(usage[port.cell], axis(port.step)), -1);
  }
  let best = Infinity;
  let last = -1;
  for (let cost = 0; cost < queue.length && cost < best; cost++) {
    const bucket = queue[cost];
    if (!bucket) continue;
    for (const state of bucket) {
      if (distance[state] !== cost) continue;
      const cell = Math.floor(state / 2);
      const direction = state % 2 + 1;
      const target = targets.get(cell);
      if (target) {
        const total = cost + 2 * target.offset + (direction === axis(target.step) ? 0 : bendCost + 4);
        if (total < best) {
          best = total;
          last = state;
        }
      }
      for (const step of steps) {
        const next = cell + step;
        if (blocked[next]) continue;
        const turn = direction !== axis(step);
        const extra = turn ? bendCost + traffic(usage[cell], axis(step)) + (previous[state] < 0 ? 4 : 0) : 0;
        visit(next, axis(step), cost + 1 + extra + traffic(usage[next], axis(step)), state);
      }
    }
  }
  if (last < 0) throw new Error("No free route between event ports.");
  const cells: number[] = [];
  for (let state = last; state >= 0; state = previous[state]) cells.push(Math.floor(state / 2));
  return cells.reverse();
}

function toward(start: Point, end: Point, length: number): Point {
  return {
    x: start.x + Math.sign(end.x - start.x) * length,
    y: start.y + Math.sign(end.y - start.y) * length,
  };
}

function length(a: Point, b: Point): number {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

function roundedPath(points: Point[]): Readonly<{ path: string; x: number; y: number }> {
  let path = `M${points[0].x} ${points[0].y}`;
  let longest = 0;
  let anchor = points[0];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const c = points[i + 1];
    const span = length(a, b);
    if (span > longest) {
      longest = span;
      anchor = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    }
    if (c) {
      const radius = Math.min(32, span / 2, length(b, c) / 2);
      const before = toward(b, a, radius);
      const after = toward(b, c, radius);
      path += ` L${before.x} ${before.y} Q${b.x} ${b.y} ${after.x} ${after.y}`;
    } else {
      path += ` L${b.x} ${b.y}`;
    }
  }
  return { path, ...anchor };
}

export function routeEdges(
  size: Pick<GraphLayout, "width" | "height">,
  nodes: ReadonlyArray<PositionedNode>,
  edges: ReadonlyArray<Link>,
): ReadonlyArray<RoutedEdge> {
  const stride = size.width / lane + 1;
  const blocked = new Uint8Array(stride * (size.height / lane + 1));
  const usage = new Uint8Array(blocked.length);
  const point = (cell: number): Point => ({ x: cell % stride * lane, y: Math.floor(cell / stride) * lane });
  for (let cell = 0; cell < blocked.length; cell++) {
    const { x, y } = point(cell);
    if (x === 0 || y === 0 || x === size.width || y === size.height
      || nodes.some((node) => Math.abs(x - node.x) <= node.width / 2 + lane
        && Math.abs(y - node.y) <= node.height / 2 + lane)) blocked[cell] = 1;
  }
  const available = new Map(nodes.map((node) => [node.id, ports(node, stride)]));
  const routes: RoutedEdge[] = [];
  // Reserve two neighboring ports for a self-loop before other routes fan out.
  const loops = edges.filter((edge) => edge.from === edge.to);
  const main = edges.filter((edge) => edge.primary);
  const others = edges.filter((edge) => !edge.primary && edge.from !== edge.to);
  const returns = others.filter((edge) => main.some((link) => link.from === edge.to && link.to === edge.from));
  const branches = others.filter((edge) => !returns.includes(edge));
  for (const edge of [...loops, ...main, ...returns, ...branches]) {
    const starts = available.get(edge.from);
    const ends = available.get(edge.to);
    if (!starts || !ends) throw new Error(`Missing ports for path ${edge.from} → ${edge.to}.`);
    let cells: number[];
    if (starts === ends) {
      const left = starts.find((port) => port.step === -stride && port.offset === 2);
      if (!left) throw new Error(`No free loop port for event ${edge.from}.`);
      const arch = Array.from({ length: 5 }, (_, i) => left.cell - stride + i);
      cells = [left.cell, ...arch, left.cell + 4];
    } else if (returns.includes(edge)) {
      // Give a direct progression and its reverse distinct silhouettes.
      const outer = (port: Port): boolean => Math.abs(port.step) === stride && port.offset >= 3;
      cells = findRoute({ stride, blocked, usage }, starts.filter(outer), ends.filter(outer));
    } else {
      cells = findRoute({ stride, blocked, usage }, starts, ends);
    }
    const start = starts.find((port) => port.cell === cells[0]);
    const end = ends.find((port) => port.cell === cells[cells.length - 1]);
    if (!start || !end) throw new Error(`Invalid endpoints for path ${edge.from} → ${edge.to}.`);
    starts.splice(starts.indexOf(start), 1);
    ends.splice(ends.indexOf(end), 1);
    cells.unshift(start.cell - start.step);
    cells.push(end.cell - end.step);
    const corners = cells.filter((cell, i) => i === 0 || i === cells.length - 1
      || cell - cells[i - 1] !== cells[i + 1] - cell);
    for (let i = 1; i < cells.length; i++) {
      const direction = axis(cells[i] - cells[i - 1]);
      usage[cells[i - 1]] |= direction;
      usage[cells[i]] |= direction;
    }
    const points = corners.map(point);
    points[0] = toward(points[0], point(start.cell - 2 * start.step), arrowLength);
    const target = toward(points[points.length - 1], point(end.cell - 2 * end.step), arrowLength / 2);
    routes[edges.indexOf(edge)] = { ...edge, ...roundedPath(points), targetX: target.x, targetY: target.y };
  }
  return routes;
}
