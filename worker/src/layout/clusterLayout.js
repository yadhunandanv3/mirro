import { boundsOf, findFreeSpot, obstaclesOf } from './text.js';

/** Pastel frame colours (fill, border), cycled so neighbouring themes differ. */
export const PASTELS = Object.freeze([
  ['#EEF2FF', '#818CF8'],
  ['#ECFDF5', '#34D399'],
  ['#FEF3C7', '#FBBF24'],
  ['#FCE7F3', '#F472B6'],
  ['#E0F2FE', '#38BDF8'],
  ['#F3E8FF', '#C084FC'],
  ['#FFEDD5', '#FB923C'],
  ['#CCFBF1', '#2DD4BF'],
]);

const PADDING = 24;
const GAP = 24;
const FRAME_GAP = 80; // between neighbouring frames (leaves room for the title above each)
const MAX_ROW_WIDTH = 2600;

/**
 * Deterministic layout for AI clustering. One labelled frame per theme, laid out in rows, each sized exactly as
 * layoutFrameChildren() (shared/doc) will arrange its notes, so the realtime service's own layout call does not have to
 * grow or shift anything.
 *
 * @param notes     [{id,x,y,w,h}] the eligible selected notes as read from the board
 * @param clusters  [{label, noteIds}] validated model output (every note exactly once)
 * @param others    every other object of the board (obstacles)
 * @returns {{frames, adopts, bounds, moved}}
 */
export function planClusterLayout({ notes, clusters, others }) {
  const byId = new Map(notes.map((n) => [n.id, n]));
  const sized = clusters.map((c, i) => {
    const kids = c.noteIds.map((id) => byId.get(id));
    const columns = Math.min(3, Math.max(1, Math.ceil(Math.sqrt(kids.length))));
    const rows = Math.ceil(kids.length / columns);
    const cellW = Math.max(...kids.map((k) => k.w));
    const cellH = Math.max(...kids.map((k) => k.h));
    return {
      key: `f${i}`,
      title: c.label,
      noteIds: c.noteIds,
      columns,
      w: PADDING * 2 + columns * cellW + (columns - 1) * GAP,
      h: PADDING * 2 + rows * cellH + (rows - 1) * GAP,
      fill: PASTELS[i % PASTELS.length][0],
      stroke: PASTELS[i % PASTELS.length][1],
    };
  });

  // rows of frames
  const rowsOfFrames = [];
  let row = [];
  let rowW = 0;
  for (const f of sized) {
    if (row.length && rowW + FRAME_GAP + f.w > MAX_ROW_WIDTH) {
      rowsOfFrames.push(row);
      row = [];
      rowW = 0;
    }
    row.push(f);
    rowW += (row.length > 1 ? FRAME_GAP : 0) + f.w;
  }
  if (row.length) rowsOfFrames.push(row);
  const totalW = Math.max(...rowsOfFrames.map((r) => r.reduce((s, f) => s + f.w, 0) + FRAME_GAP * (r.length - 1)));
  const totalH = rowsOfFrames.reduce((s, r) => s + Math.max(...r.map((f) => f.h)), 0) + FRAME_GAP * (rowsOfFrames.length - 1);

  const selected = boundsOf(notes);
  const spot = findFreeSpot({ x: selected.x, y: selected.y }, { w: totalW, h: totalH }, obstaclesOf(others), { margin: 50 });
  let y = spot.y;
  const frames = [];
  for (const r of rowsOfFrames) {
    let x = spot.x;
    for (const f of r) {
      frames.push({ ...f, x, y });
      x += f.w + FRAME_GAP;
    }
    y += Math.max(...r.map((f) => f.h)) + FRAME_GAP;
  }

  const adopts = [];
  for (const f of frames) {
    for (const id of f.noteIds) {
      const n = byId.get(id);
      adopts.push({ op: 'adopt', id, frameKey: f.key, expected: { x: n.x, y: n.y, parentId: n.parentId ?? null } });
    }
  }
  return {
    frames,
    adopts,
    bounds: { x: spot.x, y: spot.y, w: totalW, h: totalH },
    moved: spot.moved,
  };
}

export const clusterOps = (plan) => [
  ...plan.frames.map((f) => ({
    op: 'createFrame',
    key: f.key,
    title: f.title,
    x: f.x,
    y: f.y,
    w: f.w,
    h: f.h,
    fill: f.fill,
    stroke: f.stroke,
    layout: { columns: f.columns, gap: GAP, padding: PADDING, titleSpace: 0 },
  })),
  ...plan.adopts,
];
