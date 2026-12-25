export type GraphNode = Readonly<{ id: string; label: string; count: number }>;
export type GraphEdge = Readonly<{ from: string; to: string; count: number }>;

export type PositionedNode = GraphNode & Readonly<{
  x: number;
  y: number;
  width: number;
  height: number;
  column: number;
  rowSize: number;
  outward: 1 | -1;
}>;

type Curve = Readonly<{
  path: string;
  x: number;
  y: number;
  targetX: number;
  targetY: number;
}>;

type Layout = Readonly<{
  width: number;
  height: number;
  nodes: ReadonlyArray<PositionedNode>;
}>;

const nodeHeight = 78;
const portSpacing = 9;
const loopWidth = 30;
const inset = 4;
export const arrowLength = 10;
const laneGap = 12;
const outerPadding = inset + arrowLength + laneGap + 20;

// Each peer has two adjacent ports, one per direction. Reserve the middle
// pair in the outside fan for a loop, even when that edge is filtered out.
function outerPort(node: PositionedNode, peer: PositionedNode, offset: number): number {
  const side = Math.sign(peer.column - node.column);
  const span = (node.rowSize - 1) * portSpacing + loopWidth / 2;
  const nearer = Math.abs(peer.column - node.column) - 1;
  return node.x + side * (span - (2 * nearer + offset) * portSpacing);
}

function innerPort(node: PositionedNode, peer: PositionedNode, offset: number): number {
  const spacing = Math.min(20, (node.width - 22) / (2 * peer.rowSize - 1));
  return node.x + (2 * peer.column - peer.rowSize + 1 + offset) * spacing;
}

function archHeight(distance: number): number {
  return 24 + 21 * distance;
}

export function route(from: PositionedNode, to: PositionedNode): Curve {
  const sameRow = from.outward === to.outward;
  const direction = sameRow ? from.outward : -from.outward;
  const targetDirection = sameRow ? to.outward : -to.outward;
  const distance = Math.abs(to.column - from.column);
  // Longer arches leave vertically before bending over their shorter neighbors.
  const stem = sameRow ? 4 + distance * laneGap : 4;
  const startY = from.y + direction * (nodeHeight / 2 + inset);
  const y1 = startY + direction * (arrowLength + stem);
  const targetY = to.y + targetDirection * (nodeHeight / 2 + inset);
  const endY = targetY + targetDirection * arrowLength;
  const y2 = endY + targetDirection * stem;
  let x1: number;
  let x2: number;
  let control1: number;
  let control2: number;

  if (sameRow) {
    const outer = to.column > from.column;
    if (distance === 0) {
      const center = from.x + (2 * from.column - from.rowSize + 1) * portSpacing;
      x1 = center - loopWidth / 2;
      x2 = center + loopWidth / 2;
    } else {
      x1 = outerPort(from, to, outer ? 1 : 0);
      x2 = outerPort(to, from, outer ? 1 : 0);
    }
    const reach = archHeight(distance) + (outer ? laneGap : 0) - stem;
    control1 = y1 + direction * reach * 4 / 3;
    control2 = control1;
  } else {
    x1 = innerPort(from, to, direction / 2);
    x2 = innerPort(to, from, direction / 2);
    // Keep reciprocal diagonals apart even where their slope is shallow.
    const bend = Math.sign(from.x - to.x) * 7;
    control1 = y1 + (y2 - y1) / 3 + bend;
    control2 = y2 - (y2 - y1) / 3 + bend;
  }

  return {
    path: `M${x1} ${startY} V${y1} C${x1} ${control1} ${x2} ${control2} ${x2} ${y2} V${endY}`,
    x: (x1 + x2) / 2,
    y: (y1 + 3 * (control1 + control2) + y2) / 8,
    targetX: x2,
    targetY: (targetY + endY) / 2,
  };
}

export function layoutGraph(nodes: ReadonlyArray<GraphNode>, availableWidth: number): Layout {
  if (nodes.length === 0) return { width: 0, height: 0, nodes: [] };
  const columns = Math.ceil(nodes.length / 2);
  const bottomSize = nodes.length - columns;
  const minimum = Math.max(122, (columns - 1) * 2 * portSpacing + loopWidth + 22);
  const pitch = Math.max(minimum + 16, Math.min(210, availableWidth / columns));
  const width = pitch * columns;
  const nodeWidth = Math.min(164, pitch - 16);
  const top = archHeight(columns - 1) + outerPadding + nodeHeight / 2;
  const bottom = top + nodeHeight + 98 + 17 * columns;
  const height = bottomSize === 0
    ? top + nodeHeight / 2 + 16
    : bottom + nodeHeight / 2 + archHeight(bottomSize - 1) + outerPadding;
  return {
    width,
    height,
    // Wrap in report order so consecutive steps stay close at both ends.
    nodes: nodes.map((node, index) => {
      const upper = index < columns;
      const column = upper ? index : nodes.length - index - 1;
      const rowSize = upper ? columns : bottomSize;
      return {
        ...node,
        column,
        rowSize,
        outward: upper ? -1 : 1,
        x: width / 2 + (column - (rowSize - 1) / 2) * pitch,
        y: upper ? top : bottom,
        width: nodeWidth,
        height: nodeHeight,
      };
    }),
  };
}
