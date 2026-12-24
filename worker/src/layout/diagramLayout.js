import dagre from '@dagrejs/dagre';
import { findFreeSpot, obstaclesOf, wrappedLines } from './text.js';

const NODE_FONT = 16;

/** Size a node so its label fits (rectangles wrap into up to a few lines; ellipses are a little wider). */
export function nodeSize(label, type) {
  const base = type === 'ellipse' ? 1.2 : 1;
  let w = Math.min(260, Math.max(130, Math.round((label.length * NODE_FONT * 0.58 + 44) * base)));
  w = Math.round(w / 10) * 10;
  const lines = wrappedLines(label, w - 28, NODE_FONT);
  const h = Math.max(type === 'ellipse' ? 76 : 64, Math.round((lines * NODE_FONT * 1.25 + 34) / 4) * 4);
  return { w, h };
}

/** Colour by role: stores are green, entry points indigo, sinks amber, everything else neutral. */
function styleFor(node, incoming, outgoing) {
  if (node.type === 'ellipse') return { fill: '#DCFCE7', stroke: '#16A34A' };
  if (incoming === 0 && outgoing > 0) return { fill: '#E0E7FF', stroke: '#4F46E5' };
  if (outgoing === 0 && incoming > 0) return { fill: '#FEF3C7', stroke: '#D97706' };
  return { fill: '#F1F5F9', stroke: '#475569' };
}

/**
 * Dagre layout of a validated diagram. Deterministic for the same input (nodes and edges are added in input order).
 * @param diagram   {nodes:[{key,label,type}], edges:[{from,to,label?}]}
 * @param viewport  {x,y} preferred top-left in world coordinates (the requester's view), or undefined
 * @param others    objects already on the board (kept clear)
 * @returns {{nodes, edges, bounds, moved}}
 */
export function planDiagramLayout({ diagram, viewport, others }) {
  const g = new dagre.graphlib.Graph({ multigraph: false });
  const sizes = new Map(diagram.nodes.map((n) => [n.key, nodeSize(n.label, n.type)]));
  const incoming = new Map(diagram.nodes.map((n) => [n.key, 0]));
  const outgoing = new Map(diagram.nodes.map((n) => [n.key, 0]));
  const seen = new Set();
  const edges = [];
  for (const e of diagram.edges) {
    const id = `${e.from}\u0000${e.to}`;
    if (e.from === e.to || seen.has(id)) continue; // self loops and duplicates are dropped, not drawn
    seen.add(id);
    edges.push(e);
    outgoing.set(e.from, outgoing.get(e.from) + 1);
    incoming.set(e.to, incoming.get(e.to) + 1);
  }
  const rankdir = diagram.nodes.length > 8 ? 'TB' : 'LR';
  g.setGraph({ rankdir, nodesep: 48, ranksep: 90, marginx: 0, marginy: 0, ranker: 'network-simplex' });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of diagram.nodes) g.setNode(n.key, { width: sizes.get(n.key).w, height: sizes.get(n.key).h });
  for (const e of edges) g.setEdge(e.from, e.to);
  dagre.layout(g);

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const placed = diagram.nodes.map((n) => {
    const p = g.node(n.key);
    const { w, h } = sizes.get(n.key);
    const box = { x: Math.round(p.x - w / 2), y: Math.round(p.y - h / 2), w, h };
    minX = Math.min(minX, box.x);
    minY = Math.min(minY, box.y);
    maxX = Math.max(maxX, box.x + w);
    maxY = Math.max(maxY, box.y + h);
    return { ...n, ...box, ...styleFor(n, incoming.get(n.key), outgoing.get(n.key)) };
  });
  const size = { w: maxX - minX, h: maxY - minY };
  const preferred = viewport ? { x: Math.round(viewport.x) + 60, y: Math.round(viewport.y) + 60 } : { x: 80, y: 80 };
  const spot = findFreeSpot(preferred, size, obstaclesOf(others), { margin: 50 });
  const dx = Math.round(spot.x - minX);
  const dy = Math.round(spot.y - minY);
  for (const n of placed) {
    n.x += dx;
    n.y += dy;
  }
  return { nodes: placed, edges, bounds: { x: spot.x, y: spot.y, w: size.w, h: size.h }, moved: spot.moved, rankdir };
}

export function diagramOps(plan) {
  return [
    ...plan.nodes.map((n) => ({ op: 'create', key: n.key, type: n.type, x: n.x, y: n.y, w: n.w, h: n.h, text: n.label, fill: n.fill, stroke: n.stroke, fontSize: NODE_FONT, align: 'center' })),
    ...plan.edges.map((e, i) => ({ op: 'connect', key: `e${i}`, fromKey: e.from, toKey: e.to, stroke: '#475569', ...(e.label ? { text: e.label } : {}) })),
  ];
}
