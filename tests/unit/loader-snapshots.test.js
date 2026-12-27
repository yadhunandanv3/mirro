import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { createObject, getObjects, listObjects } from '@mirro/shared/doc';
import { LoadError, loadBoardState, replayBoard } from '../../realtime/src/persistence/loader.js';

/** A database stand-in that answers only the statements the loader issues and counts them. */
function fakeDb({ snapshots = [], rows = [] }) {
  const calls = { snapshot: 0, updates: 0, max: 0, offsets: [] };
  const snaps = [...snapshots].sort((a, b) => b.up_to_seq - a.up_to_seq);
  return {
    calls,
    async execute(sql, params) {
      if (sql.includes('FROM board_snapshots') && sql.includes('OFFSET')) {
        calls.snapshot++; const off = Number(/OFFSET (\d+)/.exec(sql)[1]); calls.offsets.push(off);
        const s = snaps[off]; return [s ? [{ id: `s${off}`, up_to_seq: s.up_to_seq, state: s.state }] : []];
      }
      if (sql.includes('FROM board_updates') && sql.includes('seq >')) {
        calls.updates++; const [, after, upTo] = params; const limit = Number(/LIMIT (\d+)/.exec(sql)[1]);
        return [rows.filter((r) => r.seq > after && r.seq <= upTo).sort((a, b) => a.seq - b.seq).slice(0, limit).map((r) => ({ seq: r.seq, update_data: r.data }))];
      }
      if (sql.includes('MAX(seq)')) { calls.max++; return [[{ n: rows.reduce((m, r) => Math.max(m, r.seq), 0) }]]; }
      throw new Error(`unexpected statement ${sql}`);
    },
  };
}

/** A board history: object k is added by update k; snapshots can be taken after any update. */
function history(n) {
  const doc = new Y.Doc(); const updates = []; const states = new Map();
  doc.on('update', (u) => updates.push(u));
  for (let k = 1; k <= n; k++) { createObject(doc, { type: 'sticky', x: k, y: 0, w: 10, h: 10, text: `t${k}` }, { id: `o${k}` }); states.set(k, Y.encodeStateAsUpdate(doc)); }
  return { updates, state: (k) => states.get(k), rows: (from = 1, to = n) => updates.slice(from - 1, to).map((data, i) => ({ seq: from + i, data })), ids: (d) => [...getObjects(d).keys()].sort() };
}
const BAD = Buffer.from('not a yjs document');

describe('replayBoard: snapshot selection and log replay', () => {
  const h = history(1200);
  const all = Array.from({ length: 1200 }, (_, i) => `o${i + 1}`).sort();

  it('reads only the newest snapshot when it is readable, then applies EVERY row after it', async () => {
    const db = fakeDb({ snapshots: [{ up_to_seq: 100, state: h.state(100) }, { up_to_seq: 50, state: h.state(50) }], rows: h.rows(51, 1200) });
    const r = await replayBoard(db, 'b');
    expect(db.calls.offsets).toEqual([0]); // the older snapshot was never fetched
    expect(r.baseSeq).toBe(100);
    expect(h.ids(r.doc)).toEqual(all);
    expect(r.lastRowSeq).toBe(1200); expect(r.rows).toBe(1100); expect(r.gap).toBe(false);
  });
  it('row batches of exactly 500, 501 and 1000 rows are all applied (no row lost at a batch edge)', async () => {
    for (const total of [499, 500, 501, 1000]) {
      const db = fakeDb({ snapshots: [], rows: h.rows(1, total) });
      const r = await replayBoard(db, 'b');
      expect(r.rows).toBe(total); expect(r.lastRowSeq).toBe(total); expect(getObjects(r.doc).size).toBe(total);
    }
  });
  it('an unreadable newest snapshot falls back to the previous one PLUS the log after it: nothing is lost, and it is reported', async () => {
    const logged = [];
    const db = fakeDb({ snapshots: [{ up_to_seq: 100, state: BAD }, { up_to_seq: 50, state: h.state(50) }], rows: h.rows(51, 300) });
    const r = await replayBoard(db, 'b', { log: { error: (m) => logged.push(m) } });
    expect(r.baseSeq).toBe(50); expect(r.skippedSnapshots).toBe(1);
    expect(getObjects(r.doc).size).toBe(300);
    expect(logged.join()).toMatch(/unreadable/);
    expect(db.calls.offsets).toEqual([0, 1]);
  });
  it('when every snapshot is unreadable it FAILS instead of serving a partial or empty board', async () => {
    const db = fakeDb({ snapshots: [{ up_to_seq: 100, state: BAD }, { up_to_seq: 50, state: BAD }], rows: h.rows(51, 300) });
    await expect(replayBoard(db, 'b')).rejects.toBeInstanceOf(LoadError);
  });
  it('a trimmed log with no readable snapshot behind it fails (missing rows right after the base)', async () => {
    const db = fakeDb({ snapshots: [], rows: h.rows(40, 300) }); // rows 1..39 gone
    await expect(replayBoard(db, 'b')).rejects.toBeInstanceOf(LoadError);
    const db2 = fakeDb({ snapshots: [{ up_to_seq: 100, state: BAD }], rows: h.rows(101, 300) });
    await expect(replayBoard(db2, 'b')).rejects.toBeInstanceOf(LoadError);
  });
  it('an unreadable update row fails the load', async () => {
    const rows = h.rows(1, 10); rows[4] = { seq: 5, data: BAD };
    await expect(replayBoard(fakeDb({ rows }), 'b')).rejects.toBeInstanceOf(LoadError);
  });
  it('a watermark skips snapshots above it WITHOUT counting them as unreadable, and replays up to it only', async () => {
    const db = fakeDb({ snapshots: [{ up_to_seq: 200, state: h.state(200) }, { up_to_seq: 100, state: h.state(100) }], rows: h.rows(101, 400) });
    const r = await replayBoard(db, 'b', { upToSeq: 150 });
    expect(r.baseSeq).toBe(100); expect(r.skippedSnapshots).toBe(0); expect(r.lastRowSeq).toBe(150);
    expect(getObjects(r.doc).size).toBe(150);
  });
  it('loadBoardState reports the highest stored sequence (rows or snapshot) so new writes never reuse a number', async () => {
    const db = fakeDb({ snapshots: [{ up_to_seq: 100, state: h.state(100) }], rows: h.rows(101, 130) });
    const s = await loadBoardState(db, 'b');
    expect(s.lastSeq).toBe(130); expect(s.snapshotSeq).toBe(100); expect(s.rowsSince).toBe(30);
    const onlySnapshot = await loadBoardState(fakeDb({ snapshots: [{ up_to_seq: 100, state: h.state(100) }], rows: [] }), 'b');
    expect(onlySnapshot.lastSeq).toBe(100);
    expect(listObjects(onlySnapshot.doc)).toHaveLength(100);
  });
});
