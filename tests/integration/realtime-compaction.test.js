import * as Y from 'yjs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createObject, getObjects, snapshotJson } from '@mirro/shared/doc';
import { LoadError, loadBoardState } from '../../realtime/src/persistence/loader.js';
import { cleanupTestData, dbAvailable, remoteTimeout } from '../helpers/api.js';
import { TestClient, createBoard, createFixture, listSeqs, sleep, snapshotMetas, startRealtime, waitUntil } from '../helpers/realtime.js';

const available = await dbAvailable();
if (!available) console.warn('[realtime-compaction.test] skipped: MySQL is not configured or not reachable.');

/** Phase 7A: automatic compaction, its triggers, recovery and failure handling. Real server, real sockets, mirro_test_db. */
describe.skipIf(!available)('snapshot compaction (Phase 7A)', () => {
  let base;
  let fx;
  const clients = [];
  const servers = [];
  const on = { REALTIME_COMPACTION_ENABLED: 'true', REALTIME_FLUSH_MS: '5' };
  const serve = async (options = {}) => {
    const s = await startRealtime({ ...options, env: { ...on, ...(options.env ?? {}) } });
    servers.push(s);
    return s;
  };
  const join = async (server, role, boardId) => {
    const c = await TestClient.join(server.url, fx.users[role].token, boardId);
    clients.push(c);
    return c;
  };
  const commit = (c, text, extra = {}) => c.editAndAck(() => createObject(c.doc, { type: 'sticky', text, ...extra }));
  const versions = async (pool, boardId) => (await pool.query('SELECT id, kind, base_seq, object_count, byte_size, label FROM board_versions WHERE board_id = ? ORDER BY created_at, id', [boardId]))[0];

  beforeAll(async () => {
    base = await startRealtime();
    fx = await createFixture(base.pool);
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
    for (const s of servers.splice(0)) {
      await s.stop().catch(() => {});
      await s.end().catch(() => {});
    }
  });
  afterAll(async () => {
    await base.stop();
    await cleanupTestData(base.pool);
    await base.end();
  });

  describe('automatic triggers', () => {
    it('1. the row-count trigger compacts after the configured number of update rows', async () => {
      const rt = await serve({ env: { REALTIME_COMPACT_ROWS: '4' } });
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      for (let i = 0; i < 3; i++) await commit(c, `n${i}`);
      await sleep(150);
      expect(await snapshotMetas(rt.pool, board)).toHaveLength(0); // not yet: 3 rows
      await commit(c, 'n3');
      await waitUntil(async () => (await snapshotMetas(rt.pool, board)).length === 1, { label: 'row-count compaction' });
      expect((await snapshotMetas(rt.pool, board))[0].upToSeq).toBe(4);
    });

    it('2. the byte-size trigger compacts after enough data', async () => {
      const rt = await serve({ env: { REALTIME_COMPACT_BYTES: '4096' } });
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      await commit(c, 'small');
      await sleep(120);
      expect(await snapshotMetas(rt.pool, board)).toHaveLength(0);
      await commit(c, 'x'.repeat(5000)); // one update larger than the threshold
      await waitUntil(async () => (await snapshotMetas(rt.pool, board)).length === 1, { label: 'byte-size compaction' });
    });

    it('3. the idle trigger compacts when a board has been quiet for the configured time', async () => {
      const rt = await serve({ env: { REALTIME_COMPACT_IDLE_MS: '250', REALTIME_ROOM_IDLE_MS: '600000' } });
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      await commit(c, 'one');
      await commit(c, 'two');
      expect(await snapshotMetas(rt.pool, board)).toHaveLength(0);
      await waitUntil(async () => (await snapshotMetas(rt.pool, board)).length === 1, { label: 'idle compaction' });
      // nothing changed since: no redundant second compaction
      await sleep(700);
      expect(await snapshotMetas(rt.pool, board)).toHaveLength(1);
      expect(rt.registry.get(board).persistence.stats.compactions).toBe(1);
    });

    it('4. closing the room compacts what is new, and only when something is new', async () => {
      const rt = await serve({ env: { REALTIME_ROOM_IDLE_MS: '120' } });
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      await commit(c, 'before closing');
      const expected = snapshotJson(c.doc);
      await c.close();
      await waitUntil(() => rt.registry.size === 0, { label: 'room closed' });
      expect(await snapshotMetas(rt.pool, board)).toHaveLength(1);
      // open and close again without changes: no second snapshot
      const reader = await join(rt, 'viewer', board);
      expect(snapshotJson(reader.doc)).toBe(expected);
      await reader.close();
      await waitUntil(() => rt.registry.size === 0, { label: 'room closed again' });
      expect(await snapshotMetas(rt.pool, board)).toHaveLength(1);
    });
  });

  describe('safety', () => {
    it('6. compactions of one board never overlap: five at once make exactly one snapshot', async () => {
      const rt = await serve();
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      for (let i = 0; i < 4; i++) await commit(c, `n${i}`);
      const room = rt.registry.get(board);
      const results = await Promise.all(Array.from({ length: 5 }, () => room.persistence.compactSafely()));
      expect(results.filter((r) => r && !r.skipped)).toHaveLength(1);
      expect(await snapshotMetas(rt.pool, board)).toHaveLength(1);
      expect(room.persistence.stats.compactions).toBe(1);
    });

    it('9. a failure before the snapshot commit leaves log and board untouched; the next compaction succeeds', async () => {
      const rt = await serve({ flaky: true });
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      for (let i = 0; i < 3; i++) await commit(c, `n${i}`);
      const room = rt.registry.get(board);
      rt.db.failWhen = (sql) => /INSERT INTO board_snapshots/.test(sql);
      await expect(room.persistence.compact()).rejects.toThrow(/simulated/);
      expect(await snapshotMetas(rt.pool, board)).toHaveLength(0);
      expect(await listSeqs(rt.pool, board)).toEqual([1, 2, 3]);
      await commit(c, 'edits keep working after the failure');
      rt.db.failWhen = null;
      expect(await room.persistence.compact()).toMatchObject({ skipped: false, upToSeq: 4 });
      const expected = snapshotJson(c.doc);
      await c.close();
      await rt.stop();
      const rt2 = await serve();
      expect(snapshotJson((await join(rt2, 'viewer', board)).doc)).toBe(expected);
    });

    it('10. a failure while trimming keeps the new snapshot, loses nothing, and the next compaction trims', async () => {
      const rt = await serve({ flaky: true });
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      for (let i = 0; i < 3; i++) await commit(c, `a${i}`);
      const room = rt.registry.get(board);
      await room.persistence.compact(); // snapshot at 3 (nothing to trim yet)
      for (let i = 0; i < 3; i++) await commit(c, `b${i}`);
      rt.db.failWhen = (sql) => /DELETE FROM board_updates/.test(sql);
      await expect(room.persistence.compact()).rejects.toThrow(/simulated/); // snapshot at 6 committed, trim failed
      rt.db.failWhen = null;
      expect((await snapshotMetas(rt.pool, board)).map((s) => s.upToSeq)).toEqual([3, 6]);
      expect(await listSeqs(rt.pool, board)).toEqual([1, 2, 3, 4, 5, 6]); // nothing was deleted
      const expected = snapshotJson(c.doc);
      await commit(c, 'c0');
      expect(await room.persistence.compact()).toMatchObject({ skipped: false, upToSeq: 7, trimmedTo: 6 });
      expect(Math.min(...(await listSeqs(rt.pool, board)))).toBe(7);
      await c.close();
      await rt.stop();
      const rt2 = await serve();
      const reader = await join(rt2, 'viewer', board);
      expect(getObjects(reader.doc).size).toBe(7);
      expect(snapshotJson(reader.doc)).not.toBe(expected); // it also has c0
    });

    it('11. restart after compaction rebuilds exactly the same board and keeps editing', async () => {
      const rt = await serve({ env: { REALTIME_COMPACT_ROWS: '3' } });
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      for (let i = 0; i < 9; i++) await commit(c, `n${i}`);
      await waitUntil(async () => (await snapshotMetas(rt.pool, board)).length >= 2, { label: 'snapshots' });
      const expected = snapshotJson(c.doc);
      await c.close();
      await rt.stop();
      const rt2 = await serve({ env: { REALTIME_COMPACT_ROWS: '3' } });
      const again = await join(rt2, 'editor', board);
      expect(snapshotJson(again.doc)).toBe(expected);
      await commit(again, 'after the restart');
      expect(getObjects(again.doc).size).toBe(10);
    });

    it('12. no acknowledged write is lost when the process dies abruptly right after compactions', async () => {
      const rt = await serve({ env: { REALTIME_COMPACT_ROWS: '3' } });
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      for (let i = 0; i < 8; i++) await commit(c, `ack${i}`);
      const acknowledged = snapshotJson(c.doc);
      rt.registry.abandonAll(); // a crash: nothing is flushed, no goodbye
      await rt.stop().catch(() => {});
      const rt2 = await serve();
      const reader = await join(rt2, 'viewer', board);
      expect(snapshotJson(reader.doc)).toBe(acknowledged);
    });

    it('a snapshot is validated and the log is trimmed only back to the PREVIOUS snapshot', async () => {
      const rt = await serve();
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      const room = rt.registry.get(board);
      const marks = [];
      for (let round = 0; round < 3; round++) {
        for (let i = 0; i < 2; i++) await commit(c, `r${round}-${i}`);
        marks.push((await room.persistence.compact()).upToSeq);
      }
      expect(marks).toEqual([2, 4, 6]);
      const snaps = await snapshotMetas(rt.pool, board);
      expect(snaps.map((s) => s.upToSeq)).toEqual([4, 6]); // the newest two
      expect(Math.min(...(await listSeqs(rt.pool, board)))).toBe(5); // rows 5 and 6 remain: everything after the PREVIOUS snapshot (4)
    });

    it('loading never invents an empty board: a trimmed log without any readable snapshot is a LoadError', async () => {
      const rt = await serve();
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      for (let i = 0; i < 3; i++) await commit(c, `n${i}`);
      const room = rt.registry.get(board);
      await room.persistence.compact();
      for (let i = 0; i < 2; i++) await commit(c, `m${i}`);
      await room.persistence.compact(); // trims rows 1..3
      await c.close();
      await rt.stop();
      await rt.pool.query('DELETE FROM board_snapshots WHERE board_id = ?', [board]);
      await expect(loadBoardState(rt.pool, board)).rejects.toBeInstanceOf(LoadError);
      await expect(loadBoardState(rt.pool, board)).rejects.toThrow(/missing/);
      await rt.pool.query('DELETE FROM board_updates WHERE board_id = ?', [board]); // an empty, never-written board is still fine
      expect((await loadBoardState(rt.pool, board)).doc.getMap('objects').size).toBe(0);
    });
  });

  describe('automatic versions', () => {
    it('19. an automatic version is written at most once per interval, with metadata, independent of the snapshot and log', async () => {
      const rt = await serve({ env: { REALTIME_AUTO_VERSION_INTERVAL_MS: '600000' } });
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      const room = rt.registry.get(board);
      for (let i = 0; i < 3; i++) await commit(c, `v${i}`);
      expect(await room.persistence.compact()).toMatchObject({ autoVersion: true });
      await commit(c, 'v3');
      expect(await room.persistence.compact()).toMatchObject({ autoVersion: false }); // within the interval
      const list = await versions(rt.pool, board);
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ kind: 'auto', base_seq: 3, object_count: 3 });
      expect(list[0].byte_size).toBeGreaterThan(10);
      // the version keeps its own copy: it survives pruning of snapshots and trimming of the log
      for (let i = 0; i < 4; i++) {
        await commit(c, `w${i}`);
        await room.persistence.compact();
      }
      const [[row]] = await rt.pool.query('SELECT state FROM board_versions WHERE id = ?', [list[0].id]);
      const doc = new Y.Doc();
      Y.applyUpdate(doc, new Uint8Array(row.state));
      expect(getObjects(doc).size).toBe(3);
      expect((await snapshotMetas(rt.pool, board)).length).toBe(2);
    });

    it('20. the 20 newest automatic versions are kept', async () => {
      const rt = await serve({ env: { REALTIME_AUTO_VERSION_INTERVAL_MS: '0' } });
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      const room = rt.registry.get(board);
      for (let i = 0; i < 23; i++) {
        await commit(c, `n${i}`);
        await room.persistence.compact();
      }
      const list = await versions(rt.pool, board);
      expect(list).toHaveLength(20);
      expect(list.map((v) => v.base_seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 4)); // 1..3 were pruned
    }, remoteTimeout(20_000));
  });
});
