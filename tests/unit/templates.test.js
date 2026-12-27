import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { OBJECT_TYPES } from '@mirro/shared';
import { getObjects, validateObjectFields } from '@mirro/shared/doc';
import { BoardView } from '../../client/src/canvas/boardView.js';
import { createObject } from '@mirro/shared/doc';
import { findFreeSpot, insertTemplate, occupiedRects } from '../../client/src/templates/insertTemplate.js';
import { TEMPLATES, templateBounds, templateById } from '../../client/src/templates/templates.js';
import { buildSvg, wrapText, LINE_HEIGHT, PADDING } from '../../client/src/export/svgBuilder.js';

const VP = { x: 0, y: 0, scale: 1 }; const SIZE = { width: 1200, height: 700 };
const M = (t, fs) => [...t].length * fs * 0.6; // generous: 0.6 em per character, wider than real text
const ins = (doc, id, extra = {}) => { const v = new BoardView(doc); const r = insertTemplate(doc, v, templateById(id), { viewport: VP, canvasSize: SIZE, userId: 'u1', ...extra }); return { r, view: new BoardView(doc) }; };
const overlap = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

describe.each(TEMPLATES)('$name template data', (t) => {
  const items = t.build();
  it('uses only native object types with valid fields and unique keys', () => {
    expect(new Set(items.map((i) => i.key)).size).toBe(items.length);
    for (const it of items) { expect(OBJECT_TYPES).toContain(it.type); const { key, parent, from, to, ...f } = it; void key; void parent; void from; void to; expect(validateObjectFields({ ...f, x: it.x, y: it.y }).ok, `${it.key}: ${JSON.stringify(validateObjectFields(f).errors)}`).toBe(true); }
  });
  it('every child lies inside its frame (the frame-membership rule) and references resolve', () => {
    const by = new Map(items.map((i) => [i.key, i]));
    for (const it of items.filter((i) => i.parent)) { const f = by.get(it.parent); expect(f?.type).toBe('frame'); const cx = it.x + it.w / 2; const cy = it.y + it.h / 2; expect(cx > f.x && cx < f.x + f.w && cy > f.y && cy < f.y + f.h, it.key).toBe(true); }
    for (const c of items.filter((i) => i.type === 'connector')) { expect(by.has(c.from) && by.has(c.to)).toBe(true); }
  });
  it('no two items overlap except children inside their frame, and nothing is clipped: every text fits its box', () => {
    const solid = items.filter((i) => i.type !== 'connector');
    for (let a = 0; a < solid.length; a++) for (let b = a + 1; b < solid.length; b++) {
      const A = solid[a]; const B = solid[b];
      if (A.parent === B.key || B.parent === A.key) continue;
      expect(overlap(A, B), `${A.key} overlaps ${B.key}`).toBe(false);
    }
    for (const it of items.filter((i) => i.text && ['sticky', 'rect'].includes(i.type))) {
      const fs = it.fontSize ?? 16; const iw = it.w - PADDING * 2; const ih = it.h - PADDING * 2;
      const lines = wrapText(it.text, iw, fs, M, 1000);
      expect(lines.length * fs * LINE_HEIGHT <= ih, `${it.key} "${it.text}" needs ${lines.length} lines`).toBe(true);
    }
    for (const it of items.filter((i) => i.type === 'text')) expect(wrapText(it.text, it.w, it.fontSize, M, 1000)).toHaveLength(1);
  });
  it('is a well-formed export (the same builder the PNG, SVG and PDF use)', () => {
    const objs = items.map((i) => ({ ...i, id: i.key, ...(i.type === 'connector' ? { x: 0, y: 0, w: 30, h: 0 } : {}) }));
    expect(buildSvg(objs, {}).objects).toBe(items.length);
  });
});

describe('the two templates', () => {
  it('have the required content and counts', () => {
    const r = templateById('retrospective').build(); const j = templateById('user-journey').build();
    expect(r.find((i) => i.key === 'title').text).toBe('Team Retrospective');
    expect(r.filter((i) => i.type === 'frame').map((f) => f.text)).toEqual(['What went well?', 'What could improve?', 'Action items']);
    expect(r.filter((i) => i.type === 'sticky')).toHaveLength(12); expect(r).toHaveLength(17);
    expect(j.find((i) => i.key === 'title').text).toBe('User Journey Map');
    expect(j.filter((i) => i.type === 'rect').map((s) => s.text)).toEqual(['Discovery', 'Registration', 'First use', 'Engagement', 'Retention']);
    expect(j.filter((i) => i.type === 'frame').map((f) => f.text)).toEqual(['User actions', 'Thoughts and feelings', 'Pain points', 'Opportunities']);
    expect(j.filter((i) => i.type === 'sticky')).toHaveLength(20); expect(j.filter((i) => i.type === 'connector')).toHaveLength(4); expect(j).toHaveLength(35);
  });
});

describe('insertTemplate', () => {
  it('inserts every object with a new id, parents rewired, connectors attached, as ONE transaction and one update', () => {
    const doc = new Y.Doc(); let updates = 0; let transactions = 0; doc.on('update', () => { updates++; }); doc.on('afterTransaction', () => { transactions++; });
    const { r, view } = ins(doc, 'user-journey');
    expect(updates).toBe(1); expect(transactions).toBe(1);
    expect(new Set(r.ids).size).toBe(35); expect(getObjects(doc).size).toBe(35);
    const frames = r.ids.filter((id) => view.get(id).type === 'frame');
    expect(frames.map((f) => view.childrenOf(f).length)).toEqual([5, 5, 5, 5]);
    const conns = r.ids.map((id) => view.get(id)).filter((o) => o.type === 'connector');
    expect(conns).toHaveLength(4); for (const c of conns) { expect(view.get(c.from.id)?.type).toBe('rect'); expect(view.get(c.to.id)?.type).toBe('rect'); expect(Math.abs(c.w)).toBeGreaterThan(5); }
    for (const id of r.ids) expect(view.get(id).createdBy).toBe('u1');
  });
  it('twice gives different ids and non-overlapping copies; existing objects are untouched and never overlapped', () => {
    const doc = new Y.Doc();
    const mine = createObject(doc, { type: 'sticky', x: 300, y: 250, text: 'existing work' }, { id: 'mine' });
    const before = JSON.stringify(new BoardView(doc).get(mine));
    const a = ins(doc, 'retrospective'); const b = ins(doc, 'retrospective');
    expect(a.r.ids.filter((id) => b.r.ids.includes(id))).toEqual([]);
    expect(JSON.stringify(b.view.get(mine))).toBe(before);
    const mineRect = { x: 300, y: 250, w: 180, h: 150 };
    expect(overlap(a.r.bounds, mineRect)).toBe(false); expect(overlap(b.r.bounds, mineRect)).toBe(false); expect(overlap(a.r.bounds, b.r.bounds)).toBe(false);
    expect(getObjects(doc).size).toBe(1 + 17 + 17);
  });
  it('an empty board gets the template in the middle of the visible area; a free visible area is used, a busy one is avoided', () => {
    const doc = new Y.Doc(); const { r } = ins(doc, 'retrospective', { viewport: { x: -2000, y: -1000, scale: 1 } });
    const cx = r.bounds.x + r.bounds.w / 2; const cy = r.bounds.y + r.bounds.h / 2;
    expect(Math.abs(cx - (2000 + 600))).toBeLessThanOrEqual(1); expect(Math.abs(cy - (1000 + 350))).toBeLessThanOrEqual(1);
    const spot = findFreeSpot([{ x: 0, y: 0, w: 5000, h: 3000 }], { w: 1300, h: 800 }, VP, SIZE);
    expect(spot.x >= 5000 + 80 || spot.y >= 3000 + 80).toBe(true);
  });
  it('occupiedRects counts frame titles and connector extents', () => {
    const doc = new Y.Doc(); createObject(doc, { type: 'frame', x: 0, y: 100, w: 50, h: 50 }, { id: 'f' });
    expect(occupiedRects(new BoardView(doc))[0].y).toBeLessThan(100);
  });
  it('templateBounds covers frame titles above frames', () => { expect(templateBounds([{ type: 'frame', x: 0, y: 100, w: 10, h: 10 }]).y).toBe(74); });
});
