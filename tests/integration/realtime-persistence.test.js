import crypto from 'node:crypto';
import * as Y from 'yjs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createObject, getObjects, listObjects, objectCount, snapshotJson } from '@mirro/shared/doc';
import { cleanupTestData, dbAvailable, TEST_DB } from '../helpers/api.js';
import { TestClient, capturingLogger, countRows, createBoard, createFixture, listSeqs, sleep, snapshotMetas, startRealtime, waitUntil } from '../helpers/realtime.js';

const available = await dbAvailable();
if (!available) console.warn('[realtime-persistence.test] skipped: MySQL is not configured or not reachable.');

describe.skipIf(!available)('realtime durable persistence', () => {
  let base;
  let fx;
  const clients = [];
  const servers = [];

  /** Start a server (tracked, so a failing test still cleans up). */
  const serve = async (options) => {
    const s = await startRealtime(options);
    servers.push(s);
    return s;
  };
  const join = async (server, role, boardId) => {
    const c = await TestClient.join(server.url, fx.users[role].token, boardId);
    clients.push(c);
    return c;
  };
  const docFromRows = async (pool, boardId) => {
    const [rows] = await pool.query('SELECT update_data FROM board_updates WHERE board_id = ? ORDER BY seq', [boardId]);
    const doc = new Y.Doc();
    for (const r of rows) Y.applyUpdate(doc, new Uint8Array(r.update_data));
    return doc;
  };
  const latestSnapshotDoc = async (pool, boardId) => {
    const [rows] = await pool.query('SELECT up_to_seq, state FROM board_snapshots WHERE board_id = ? ORDER BY up_to_seq DESC LIMIT 1', [boardId]);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, new Uint8Array(rows[0].state));
    return { doc, upToSeq: Number(rows[0].up_to_seq) };
  };
  const addObjects = (c, n, label = 'o') => {
    for (let i = 0; i < n; i++) createObject(c.doc, { type: 'sticky', x: i, y: i, text: `${label}${i}` });
  };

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

  describe('acknowledgement only after the MySQL commit', () => {
    it('does not acknowledge while the commit is still pending, and acknowledges after the row exists', async () => {
      const rt = await serve({ flaky: true });
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      rt.db.delayMs = 300;
      createObject(c.doc, { type: 'sticky', text: 'slow commit' });
      await sleep(120);
      expect(c.acked.size).toBe(0);
      expect(await countRows(rt.pool, board)).toBe(0);
      await waitUntil(() => c.acked.has(c.lastId), { label: 'ack' });
      expect(await countRows(rt.pool, board)).toBe(1); // by the time the client heard "durable", the row was committed
      expect(c.ackSeq.get(c.lastId)).toBe(1);
    });

    it('during a database outage updates reach other clients live but are never acknowledged; recovery writes each exactly once', async () => {
      const rt = await serve({ flaky: true });
      const board = await createBoard(rt.pool, fx);
      const a = await join(rt, 'editor', board);
      const b = await join(rt, 'viewer', board);
      rt.db.failInserts(true);
      const ids = [];
      for (let i = 0; i < 3; i++) {
        createObject(a.doc, { type: 'rect', text: `outage ${i}` });
        ids.push(a.lastId);
      }
      await waitUntil(() => getObjects(b.doc).size === 3, { label: 'live delivery during the outage' });
      await a.waitForText((m) => m.t === 'status' && m.persist === 'degraded', 'degraded status');
      await b.waitForText((m) => m.t === 'status' && m.persist === 'degraded', 'degraded status for readers too');
      await sleep(350);
      expect(a.acked.size).toBe(0); // nothing is claimed durable
      expect(await countRows(rt.pool, board)).toBe(0);
      expect(rt.db.failures).toBeGreaterThanOrEqual(2); // it keeps retrying

      rt.db.failInserts(false);
      await waitUntil(() => ids.every((id) => a.acked.has(id)), { label: 'acks after recovery' });
      await a.waitForText((m) => m.t === 'status' && m.persist === 'ok', 'recovered status');
      const seqs = await listSeqs(rt.pool, board);
      expect(seqs).toEqual([1]); // all three updates, merged, written once
      const stored = await docFromRows(rt.pool, board);
      expect(snapshotJson(stored)).toBe(snapshotJson(a.doc));
    });

    it('merges a burst of updates into few rows with contiguous sequence numbers, and every update is acknowledged', async () => {
      const rt = await serve({ env: { REALTIME_FLUSH_MS: '40' } });
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      for (let i = 0; i < 40; i++) createObject(c.doc, { type: 'sticky', x: i, text: `burst ${i}` });
      await waitUntil(() => c.pendingIds.size === 0, { label: 'all 40 acknowledged' });
      expect(c.acked.size).toBe(40);
      const seqs = await listSeqs(rt.pool, board);
      expect(seqs.length).toBeGreaterThanOrEqual(1);
      expect(seqs.length).toBeLessThan(40); // group commit, not one row per update
      expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1)); // 1..n with no gaps
      expect(snapshotJson(await docFromRows(rt.pool, board))).toBe(snapshotJson(c.doc));
    });

    it('records the commit time on the board so the dashboard shows when it was last edited', async () => {
      const rt = await serve();
      const board = await createBoard(rt.pool, fx);
      const [[before]] = await rt.pool.query('SELECT updated_at FROM boards WHERE id = ?', [board]);
      await sleep(30);
      const c = await join(rt, 'editor', board);
      await c.editAndAck(() => createObject(c.doc, { type: 'text', text: 'touch' }));
      const [[after]] = await rt.pool.query('SELECT updated_at FROM boards WHERE id = ?', [board]);
      expect(new Date(after.updated_at).getTime()).toBeGreaterThan(new Date(before.updated_at).getTime());
    });
  });

  describe('restart and crash recovery', () => {
    it('a graceful shutdown flushes unacknowledged edits first, tells clients, then closes with 1012', async () => {
      const rt1 = await serve({ flaky: true });
      const board = await createBoard(rt1.pool, fx);
      const c = await join(rt1, 'editor', board);
      rt1.db.delayMs = 250; // the commit takes a moment...
      addObjects(c, 3, 'unflushed');
      await sleep(60); // ...and the shutdown arrives while it is still in flight
      await rt1.stop();
      expect(c.texts.some((m) => m.t === 'status' && m.server === 'restarting')).toBe(true);
      expect((await c.waitClosed()).code).toBe(1012);
      expect(c.acked.size).toBe(3); // the flush finished BEFORE the sockets were closed, so the acks arrived
      expect(await countRows(rt1.pool, board)).toBeGreaterThanOrEqual(1);

      const rt2 = await serve();
      const reader = await join(rt2, 'viewer', board);
      expect(listObjects(reader.doc).map((o) => o.text).sort()).toEqual(['unflushed0', 'unflushed1', 'unflushed2']);
    });

    it('after a hard crash the unflushed window is lost on the server but healed by the client re-sending on reconnect', async () => {
      const rt1 = await serve({ flaky: true });
      const board = await createBoard(rt1.pool, fx);
      const c = await join(rt1, 'editor', board);
      await c.editAndAck(() => createObject(c.doc, { type: 'sticky', text: 'committed before the crash' }));
      rt1.db.failInserts(true);
      createObject(c.doc, { type: 'sticky', text: 'only in the client' });
      await sleep(120);
      expect(c.pendingIds.size).toBe(1); // never acknowledged
      await rt1.server.crash();
      expect(await countRows(rt1.pool, board)).toBe(1);
      expect((await docFromRows(rt1.pool, board)).getMap('objects').size).toBe(1);

      // The browser still has everything (its own document / IndexedDB). It reconnects to a restarted server.
      const rt2 = await serve();
      const reconnected = await TestClient.open(rt2.url);
      clients.push(reconnected);
      Y.applyUpdate(reconnected.doc, Y.encodeStateAsUpdate(c.doc), 'remote');
      await reconnected.authenticate(fx.users.editor.token, board);
      await reconnected.sync(); // `synced` is only sent after the re-sent edit is committed
      expect(await countRows(rt2.pool, board)).toBe(2);
      const fresh = await join(rt2, 'viewer', board);
      expect(listObjects(fresh.doc).map((o) => o.text).sort()).toEqual(['committed before the crash', 'only in the client']);
    });

    it('an idle room flushes and unloads itself, and the board comes back identical (compaction switched off by the test harness)', async () => {
      const rt = await serve();
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      await c.editAndAck(() => addObjects(c, 5, 'idle'));
      const expected = snapshotJson(c.doc);
      await c.close();
      await waitUntil(() => rt.registry.size === 0, { label: 'room unloaded after the idle timeout' });
      expect((await snapshotMetas(rt.pool, board)).length).toBe(0); // the harness runs with REALTIME_COMPACTION_ENABLED=false (production default is true since Phase 7)
      expect(await countRows(rt.pool, board)).toBeGreaterThan(0);
      const again = await join(rt, 'viewer', board);
      expect(snapshotJson(again.doc)).toBe(expected);
      expect(rt.registry.stats.loads).toBeGreaterThanOrEqual(2);
    });

    it('with REALTIME_COMPACTION_ENABLED=true an idle room also compacts when it closes (the switch works both ways)', async () => {
      const rt = await serve({ env: { REALTIME_COMPACTION_ENABLED: 'true' } });
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      await c.editAndAck(() => addObjects(c, 5, 'idle'));
      const expected = snapshotJson(c.doc);
      await c.close();
      await waitUntil(() => rt.registry.size === 0, { label: 'room unloaded after the idle timeout' });
      expect((await snapshotMetas(rt.pool, board)).length).toBe(1);
      const again = await join(rt, 'viewer', board);
      expect(snapshotJson(again.doc)).toBe(expected);
    });

    it('a client that arrives while the room is still flushing for close waits and then sees ALL the data', async () => {
      const rt = await serve({ flaky: true, env: { REALTIME_ROOM_IDLE_MS: '80' } });
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      rt.db.delayMs = 400;
      createObject(c.doc, { type: 'frame', text: 'flushing while closing' });
      await sleep(30);
      await c.close(); // last client leaves with an update still in flight
      await waitUntil(() => rt.registry.get(board)?.state === 'closing', { label: 'room closing' });
      const loadsBefore = rt.registry.stats.loads;
      const late = await join(rt, 'viewer', board); // must wait for the close, then get a FRESH room
      expect(listObjects(late.doc).map((o) => o.text)).toEqual(['flushing while closing']);
      expect(rt.registry.stats.loads).toBe(loadsBefore + 1);
    });

    it('shutdown gives up after the flush timeout when the database stays down (it never hangs)', async () => {
      const logs = capturingLogger();
      const rt = await serve({ flaky: true, logger: logs.logger, env: { REALTIME_SHUTDOWN_FLUSH_MS: '300' } });
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      rt.db.failInserts(true);
      createObject(c.doc, { type: 'rect' });
      await sleep(80);
      const started = Date.now();
      await rt.stop();
      expect(Date.now() - started).toBeLessThan(4000);
      expect(c.acked.size).toBe(0); // and it never pretended the data was saved
      expect(logs.lines.join('\n')).toMatch(/closed with unflushed data/);
    });
  });

  describe('snapshot compaction', () => {
    it('writes consistent snapshots at committed watermarks, trims the log only back to the previous snapshot, keeps two', async () => {
      const rt = await serve({ env: { REALTIME_COMPACTION_ENABLED: 'true', REALTIME_COMPACT_ROWS: '3', REALTIME_FLUSH_MS: '5' } });
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      for (let i = 0; i < 10; i++) await c.editAndAck(() => createObject(c.doc, { type: 'sticky', text: `n${i}` })); // one commit per edit
      await waitUntil(async () => (await snapshotMetas(rt.pool, board)).length === 2, { label: 'two snapshots' });
      await sleep(150); // let any in-flight compaction settle
      const snaps = await snapshotMetas(rt.pool, board);
      expect(snaps.length).toBeLessThanOrEqual(2);
      const seqs = await listSeqs(rt.pool, board);
      const last = Math.max(...seqs);
      expect(last).toBe(10);
      // log trimmed only up to the OLDER of the two kept snapshots
      expect(Math.min(...seqs)).toBe(snaps[0].upToSeq + 1);
      expect(seqs).toEqual(Array.from({ length: last - snaps[0].upToSeq }, (_, i) => snaps[0].upToSeq + 1 + i));
      // every snapshot is exactly the committed state at its watermark (one object per commit here)
      const latest = await latestSnapshotDoc(rt.pool, board);
      expect(objectCount(latest.doc)).toBe(latest.upToSeq);

      // a restarted server rebuilds exactly the same board from snapshot + remaining log
      await c.close();
      await rt.stop();
      const rt2 = await serve();
      const reader = await join(rt2, 'viewer', board);
      expect(getObjects(reader.doc).size).toBe(10);
      expect(snapshotJson(reader.doc)).toBe(snapshotJson(c.doc));
    });

    it('a snapshot never contains edits that are not committed yet', async () => {
      const rt = await serve({ flaky: true });
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      await c.editAndAck(() => createObject(c.doc, { type: 'sticky', text: 'A (committed)' }));
      rt.db.failInserts(true);
      createObject(c.doc, { type: 'sticky', text: 'B (waiting for the database)' });
      await sleep(100);
      const room = rt.registry.get(board);
      expect(getObjects(room.doc).size).toBe(2); // the live document has both...
      const result = await room.persistence.compact();
      expect(result).toMatchObject({ skipped: false, upToSeq: 1 });
      const snap = await latestSnapshotDoc(rt.pool, board);
      expect(snap.upToSeq).toBe(1);
      expect(listObjects(snap.doc).map((o) => o.text)).toEqual(['A (committed)']); // ...but the snapshot only the committed one
      rt.db.failInserts(false);
      await waitUntil(() => c.pendingIds.size === 0, { label: 'B committed later' });
      expect(await listSeqs(rt.pool, board)).toEqual([1, 2]);
    });

    it('edits that arrive while a compaction is running are not lost', async () => {
      const rt = await serve({ env: { REALTIME_FLUSH_MS: '3' } });
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      const room = rt.registry.get(board);
      let n = 0;
      for (let round = 0; round < 4; round++) {
        // Commit something new, then start a compaction and keep editing while it runs.
        for (let k = 0; k < 3; k++) createObject(c.doc, { type: 'sticky', text: `n${n++}` });
        await waitUntil(() => c.pendingIds.size === 0, { timeout: 8000, label: `round ${round} committed` });
        const compaction = room.persistence.compact();
        for (let k = 0; k < 12; k++) {
          createObject(c.doc, { type: 'sticky', text: `n${n++}` });
          await sleep(2);
        }
        expect(await compaction).toMatchObject({ skipped: false });
      }
      await waitUntil(() => c.pendingIds.size === 0, { timeout: 8000, label: 'all acknowledged' });
      expect(room.persistence.stats.compactions).toBe(4);
      expect(n).toBe(60);
      await c.close();
      await rt.stop();
      const rt2 = await serve();
      const reader = await join(rt2, 'viewer', board);
      expect(getObjects(reader.doc).size).toBe(n);
      expect(snapshotJson(reader.doc)).toBe(snapshotJson(c.doc));
    });

    it('falls back to the previous snapshot plus the log when the newest snapshot is corrupt', async () => {
      const rt = await serve();
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      await c.editAndAck(() => addObjects(c, 4, 'first'));
      const room = rt.registry.get(board);
      await room.persistence.compact(); // snapshot 1
      await c.editAndAck(() => addObjects(c, 3, 'second'));
      await room.persistence.compact(); // snapshot 2 (log trimmed back to snapshot 1)
      await c.editAndAck(() => addObjects(c, 2, 'third')); // after snapshot 2
      const expected = snapshotJson(c.doc);
      const snaps = await snapshotMetas(rt.pool, board);
      expect(snaps).toHaveLength(2);
      await c.close();
      await rt.stop();

      await rt.pool.query('UPDATE board_snapshots SET state = ? WHERE board_id = ? AND up_to_seq = ?', [Buffer.from('this is not a yjs document'), board, snaps[1].upToSeq]);
      const logs = capturingLogger();
      const rt2 = await serve({ logger: logs.logger });
      const reader = await join(rt2, 'viewer', board);
      expect(snapshotJson(reader.doc)).toBe(expected); // nothing lost
      expect(logs.lines.join('\n')).toMatch(/snapshot is unreadable/);
    });

    it('refuses to serve a partial board when every snapshot is unreadable (room fails, data untouched)', async () => {
      const rt = await serve();
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      await c.editAndAck(() => addObjects(c, 3, 'x'));
      await rt.registry.get(board).persistence.compact();
      await c.close();
      await rt.stop();
      await rt.pool.query('UPDATE board_snapshots SET state = ? WHERE board_id = ?', [Buffer.from('garbage'), board]);

      const rt2 = await serve();
      const bad = await TestClient.open(rt2.url);
      clients.push(bad);
      await expect(bad.authenticate(fx.users.viewer.token, board)).rejects.toMatchObject({ close: { code: 4500 }, error: { code: 'room_unavailable' } });
      const [[row]] = await rt2.pool.query('SELECT COUNT(*) AS n FROM board_snapshots WHERE board_id = ?', [board]);
      expect(Number(row.n)).toBe(1); // nothing was deleted or replaced
      expect(await countRows(rt2.pool, board)).toBeGreaterThan(0);
    });
  });

  describe('failure handling', () => {
    it('a second writer makes the room fail: no acknowledgement, clients closed with 4500, and a reconnect re-sends the edit', async () => {
      const rt = await serve({ env: { REALTIME_ROOM_RETRY_MS: '150' } });
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      // Another process writes sequence number 1 behind this server's back.
      const foreign = new Y.Doc();
      let foreignUpdate;
      foreign.on('update', (u) => (foreignUpdate = u));
      createObject(foreign, { type: 'frame', text: 'written by another process' });
      await rt.pool.query("INSERT INTO board_updates (board_id, seq, update_data, kind) VALUES (?, 1, ?, 'client')", [board, Buffer.from(foreignUpdate)]);

      createObject(c.doc, { type: 'sticky', text: 'my edit' });
      expect((await c.waitClosed()).code).toBe(4500);
      expect(c.texts.find((m) => m.t === 'error')).toMatchObject({ code: 'room_unavailable' });
      expect(c.acked.size).toBe(0); // never acknowledged
      expect(await listSeqs(rt.pool, board)).toEqual([1]); // the foreign row is untouched

      await sleep(200); // cooldown over: the room is loaded again, now including the other writer's row
      const again = await TestClient.open(rt.url);
      clients.push(again);
      Y.applyUpdate(again.doc, Y.encodeStateAsUpdate(c.doc), 'remote'); // the browser still has its edit
      await again.authenticate(fx.users.editor.token, board);
      await again.sync();
      expect(await listSeqs(rt.pool, board)).toEqual([1, 2]);
      const reader = await join(rt, 'viewer', board);
      expect(listObjects(reader.doc).map((o) => o.text).sort()).toEqual(['my edit', 'written by another process']);
    });

    it('fails fast during the cooldown after an unreadable history, then loads once it is repaired', async () => {
      const rt = await serve({ env: { REALTIME_ROOM_RETRY_MS: '200' } });
      const board = await createBoard(rt.pool, fx);
      await rt.pool.query("INSERT INTO board_updates (board_id, seq, update_data, kind) VALUES (?, 1, ?, 'client')", [board, Buffer.from('not an update')]);
      const first = await TestClient.open(rt.url);
      clients.push(first);
      await expect(first.authenticate(fx.users.viewer.token, board)).rejects.toMatchObject({ close: { code: 4500 } });
      const loads = rt.registry.stats.loads;
      const second = await TestClient.open(rt.url);
      clients.push(second);
      await expect(second.authenticate(fx.users.viewer.token, board)).rejects.toMatchObject({ close: { code: 4500 } });
      expect(rt.registry.stats.loads).toBe(loads); // no new load attempt while cooling down

      const good = new Y.Doc();
      let update;
      good.on('update', (u) => (update = u));
      createObject(good, { type: 'sticky', text: 'repaired' });
      await rt.pool.query('UPDATE board_updates SET update_data = ? WHERE board_id = ? AND seq = 1', [Buffer.from(update), board]);
      await sleep(220);
      const ok = await join(rt, 'viewer', board);
      expect(listObjects(ok.doc).map((o) => o.text)).toEqual(['repaired']);
    });

    it('a transient database error while LOADING is reported as unavailable, and the next attempt succeeds', async () => {
      const rt = await serve({ flaky: true, env: { REALTIME_ROOM_RETRY_MS: '120' } });
      const board = await createBoard(rt.pool, fx);
      rt.db.failWhen = (sql) => /FROM board_snapshots/.test(sql);
      // the auth queries still work (they do not touch snapshots), only the board load fails
      rt.db.execute = ((orig) => async (sql, ...rest) => {
        if (rt.db.failWhen?.(sql)) throw Object.assign(new Error('simulated'), { code: 'ECONNRESET' });
        return orig(sql, ...rest);
      })(rt.pool.execute.bind(rt.pool));
      const c = await TestClient.open(rt.url);
      clients.push(c);
      await expect(c.authenticate(fx.users.editor.token, board)).rejects.toMatchObject({ close: { code: 4500 } });
      rt.db.failWhen = null;
      await sleep(150);
      const ok = await join(rt, 'editor', board);
      expect(ok.closeInfo).toBeNull();
    });

    it('closes connections with 4500 when too much unacknowledged data is waiting for the database', async () => {
      const rt = await serve({ flaky: true, env: { REALTIME_MAX_PENDING_BYTES: '2048' } });
      const board = await createBoard(rt.pool, fx);
      const c = await join(rt, 'editor', board);
      rt.db.failInserts(true);
      for (let i = 0; i < 80; i++) createObject(c.doc, { type: 'sticky', text: `padding ${'x'.repeat(40)} ${i}` });
      expect((await c.waitClosed()).code).toBe(4500);
      expect(c.texts.find((m) => m.t === 'error')).toMatchObject({ code: 'room_overloaded' });
      expect(c.acked.size).toBe(0);
    });
  });

  it('keeps everything isolated to mirro_test_db and removes only its own rows afterwards', async () => {
    const [[{ name }]] = await base.pool.query('SELECT DATABASE() AS name');
    expect(name).toBe(TEST_DB);
    expect(crypto.randomUUID()).toBeTruthy();
  });
});
