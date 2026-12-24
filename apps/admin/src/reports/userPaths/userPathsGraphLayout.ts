export type GraphNode = Readonly<{ id: string; label: string; count: number }>;
export type GraphEdge = Readonly<{ from: string; to: string; count: number }>;

export type PositionedNode = GraphNode & Readonly<{
  x: number;
  y: number;
  width: number;
  height: number;
}>;

export type Curve = Readonly<{ path: string; x: number; y: number }>;
type Layout = Readonly<{
  height: number;
  nodes: ReadonlyArray<PositionedNode>;
  route: (from: PositionedNode, to: PositionedNode) => Curve;
}>;

const nodeHeight = 94;
const loopSpace = 84;
const inset = 6;

function loop(node: PositionedNode, direction: 1 | -1): Curve {
  const x = node.x;
  const y = node.y + direction * (node.height / 2 + inset);
  const reach = direction * 72;
  return {
    path: `M${x - 24} ${y} c-20 ${reach} 68 ${reach} 48 0`,
    x,
    y: y + reach * 0.75,
  };
}

function horizontal(from: PositionedNode, to: PositionedNode, row: number): Curve {
  const [left, right] = from.x < to.x ? [from, to] : [to, from];
  const direction = from === left ? 1 : -1;
  const x1 = left.x + left.width / 2 + inset;
  const x2 = right.x - right.width / 2 - inset;
  const midX = (x1 + x2) / 2;
  const branch = Math.sign(right.y - row);
  const y1 = row + branch * 22 - direction * (branch === 0 ? 17 : 11);
  const y2 = right.y - direction * 20;
  const bend = -direction * 12;
  const start = `${x1} ${y1}`;
  const end = `${x2} ${y2}`;
  const first = `${midX} ${y1 + bend}`;
  const second = `${midX} ${y2 + bend}`;
  return {
    path: direction === 1 ? `M${start} C${first} ${second} ${end}` : `M${end} C${second} ${first} ${start}`,
    x: midX,
    y: (y1 + y2) / 2 + bend * 0.75,
  };
}

function vertical(from: PositionedNode, to: PositionedNode): Curve {
  const direction = Math.sign(to.y - from.y);
  const x = from.x - direction * 50;
  const start = from.y + direction * (nodeHeight / 2 + inset);
  const end = to.y - direction * (nodeHeight / 2 + inset);
  const controlX = x - direction * 16;
  const midY = (start + end) / 2;
  return {
    path: `M${x} ${start} C${controlX} ${midY} ${controlX} ${midY} ${x} ${end}`,
    x: x - direction * 12,
    y: midY,
  };
}

// On a phone the two outside arcs join the first and last steps around the middle one.
function outside(from: PositionedNode, to: PositionedNode, width: number): Curve {
  const side = Math.sign(to.y - from.y);
  const x = from.x + side * (from.width / 2 + inset);
  const outerX = side === 1 ? width - 34 : 34;
  const offset = side * 72;
  return {
    path: `M${x} ${from.y} Q${outerX} ${from.y} ${outerX} ${from.y + offset} V${to.y - offset} Q${outerX} ${to.y} ${x} ${to.y}`,
    x: outerX,
    y: (from.y + to.y) / 2,
  };
}

export function layoutGraph(
  nodes: ReadonlyArray<GraphNode>,
  focus: GraphNode,
  width: number,
  hasLoops: boolean,
): Layout {
  const top = 24 + (hasLoops ? loopSpace : 0);
  const firstY = top + nodeHeight / 2;
  const margin = width < 360 ? 6 : 12;
  const nodeWidth = Math.min(196, Math.floor((width - 112) / 2) - margin, Math.floor(width * 0.31));
  const leftX = margin + nodeWidth / 2;
  const rightX = width - leftX;
  function place(node: GraphNode, x: number, y: number): PositionedNode {
    return { ...node, x, y, width: nodeWidth, height: nodeHeight };
  }

  if (nodes.length === 1) {
    return {
      height: firstY + nodeHeight / 2 + 24,
      nodes: [{ ...place(focus, width / 2, firstY), width: 196 }],
      route: (node) => loop(node, -1),
    };
  }

  if (nodes.length > 3) {
    const focusIndex = nodes.findIndex((node) => node.id === focus.id);
    const spacing = 114;
    const span = (nodes.length - 2) * spacing;
    return {
      height: firstY + span + nodeHeight / 2 + 24,
      // Keep DOM order stable so selecting a new focus preserves keyboard focus.
      nodes: nodes.map((node, index) => {
        if (index === focusIndex) return { ...place(node, leftX, firstY + span / 2), height: span + nodeHeight };
        const row = index < focusIndex ? index : index - 1;
        return place(node, rightX, firstY + row * spacing);
      }),
      route: (from, to) => {
        if (from === to) return loop(from, -1);
        return horizontal(from, to, from.id === focus.id ? to.y : from.y);
      },
    };
  }

  if (width < 620) {
    const spacing = nodeHeight + 112 + (hasLoops ? loopSpace : 0);
    const lastY = firstY + spacing * (nodes.length - 1);
    return {
      height: lastY + nodeHeight / 2 + 24,
      nodes: nodes.map((node, index) => ({
        ...place(node, width / 2, firstY + index * spacing),
        width: Math.min(196, width - 144),
      })),
      route: (from, to) => {
        if (from === to) return loop(from, -1);
        if (Math.abs(to.y - from.y) > spacing) return outside(from, to, width);
        return vertical(from, to);
      },
    };
  }

  const span = nodes.length === 3 ? 290 : 0;
  return {
    height: firstY + span + nodeHeight / 2 + 24 + (hasLoops && span > 0 ? loopSpace : 0),
    nodes: nodes.map((node, index) => {
      if (index === 0) return place(node, leftX, firstY + span / 2);
      return place(node, rightX, firstY + (index - 1) * span);
    }),
    route: (from, to) => {
      if (from === to) return loop(from, from.y > firstY + span / 2 ? 1 : -1);
      if (from.x === to.x) return vertical(from, to);
      return horizontal(from, to, firstY + span / 2);
    },
  };
}
