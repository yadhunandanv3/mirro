import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { createObject } from '@mirro/shared/doc';
import { createLogger } from '@mirro/shared/logger';
import { parseRealtimeConfig } from '../../realtime/src/config.js';
import { RoomRegistry, RoomUnavailable } from '../../realtime/src/rooms/roomRegistry.js';

const log = createLogger({ service: 'test', silent: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const config = parseRealtimeConfig({ REALTIME_ROOM_IDLE_MS: '50', REALTIME_ROOM_RETRY_MS: '60', REALTIME_FLUSH_MS: '5', REALTIME_RETRY_MIN_MS: '5', REALTIME_RETRY_MAX_MS: '10', REALTIME_SHUTDOWN_FLUSH_MS: '300' });
const loaded = () => ({ doc: new Y.Doc({ gc: true }), lastSeq: 0, snapshotSeq: 0, rowsSince: 0, bytesSince: 0 });

/** A database whose commits take `delayMs` (so rooms have unflushed data for a while). */
function slowDb(delayMs) {
  const rows = [];
  return {
    rows,
    async getConnection() {
      let staged = null;
      return {
        async beginTransaction() {},
        async rollback() {},
        release() {},
        async execute(sql, params) {
          if (/INSERT INTO board_updates/.test(sql)) staged = params[1];
          return [{ affectedRows: 1 }];
        },
        async commit() {
          await sleep(delayMs);
          if (staged !== null) rows.push(staged);
        },
      };
    },
    async execute() {
      return [[]];
    },
  };
}

function make({ loadFn, db } = {}) {
  let loads = 0;
  const registry = new RoomRegistry({
    db: db ?? slowDb(0),
    config,
    log,
    refreshConnection: async () => true,
    loadFn: async (...args) => {
      loads++;
      return (loadFn ?? (async () => loaded()))(...args);
    },
  });
  return { registry, loads: () => loads };
}

describe('single-flight room registry', () => {
  it('creates exactly one room and one Y.Doc however many callers ask at once', async () => {
    const { registry, loads } = make({
      loadFn: async () => {
        await sleep(40);
        return loaded();
      },
    });
    const rooms = await Promise.all(Array.from({ length: 25 }, () => registry.acquire('board-a')));
    expect(loads()).toBe(1);
    expect(new Set(rooms).size).toBe(1);
    expect(new Set(rooms.map((r) => r.doc)).size).toBe(1);
    expect(rooms[0].state).toBe('active');
    expect(registry.size).toBe(1);
    await registry.shutdown();
  });

  it('keeps different boards in different rooms', async () => {
    const { registry, loads } = make();
    const [a, b] = await Promise.all([registry.acquire('a'), registry.acquire('b')]);
    expect(a).not.toBe(b);
    expect(a.doc).not.toBe(b.doc);
    expect(loads()).toBe(2);
    await registry.shutdown();
  });

  it('reuses an active room without loading again', async () => {
    const { registry, loads } = make();
    const first = await registry.acquire('a');
    const second = await registry.acquire('a');
    expect(second).toBe(first);
    expect(loads()).toBe(1);
    await registry.shutdown();
  });

  it('a failed load rejects every waiter, fails fast during the cooldown, then retries', async () => {
    let attempt = 0;
    const { registry, loads } = make({
      loadFn: async () => {
        attempt++;
        await sleep(15);
        if (attempt === 1) throw new Error('database exploded');
        return loaded();
      },
    });
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => registry.acquire('a')));
    expect(results.every((r) => r.status === 'rejected' && r.reason instanceof RoomUnavailable)).toBe(true);
    expect(loads()).toBe(1); // all five shared the one failed attempt
    await expect(registry.acquire('a')).rejects.toBeInstanceOf(RoomUnavailable);
    expect(loads()).toBe(1); // still cooling down: the loader was not called again
    await sleep(80); // cooldown (60 ms) over
    const room = await registry.acquire('a');
    expect(room.state).toBe('active');
    expect(loads()).toBe(2);
    await registry.shutdown();
  });

  it('doubles the cooldown after repeated failures', async () => {
    const { registry } = make({
      loadFn: async () => {
        throw new Error('still broken');
      },
    });
    await expect(registry.acquire('a')).rejects.toBeInstanceOf(RoomUnavailable);
    const first = registry.get('a').retryAt - Date.now();
    await sleep(70);
    await expect(registry.acquire('a')).rejects.toBeInstanceOf(RoomUnavailable);
    const second = registry.get('a').retryAt - Date.now();
    expect(second).toBeGreaterThan(first * 1.5);
  });
});

describe('closing rooms', () => {
  it('a caller that arrives while a room is closing waits for the flush, then gets a FRESH room', async () => {
    const db = slowDb(120);
    const { registry, loads } = make({ db });
    const room = await registry.acquire('a');
    createObject(room.doc, { type: 'sticky', text: 'unflushed' }); // enqueues an update; commit takes 120 ms
    const closing = registry.closeRoom(room);
    expect(room.state).toBe('closing');
    const started = Date.now();
    const next = await registry.acquire('a'); // must NOT hand out the closing room
    expect(Date.now() - started).toBeGreaterThanOrEqual(80);
    await closing;
    expect(next).not.toBe(room);
    expect(next.state).toBe('active');
    expect(db.rows).toHaveLength(1); // the unflushed data reached the database before the room was released
    expect(loads()).toBe(2);
    await registry.shutdown();
  });

  it('an idle room (no connections) flushes and unloads itself', async () => {
    const db = slowDb(5);
    const { registry } = make({ db });
    const room = await registry.acquire('a');
    createObject(room.doc, { type: 'rect' });
    await sleep(250); // idle timeout is 50 ms
    expect(room.state).toBe('closed');
    expect(registry.size).toBe(0);
    expect(db.rows).toHaveLength(1);
  });

  it('shutdown flushes every room in parallel', async () => {
    const db = slowDb(60);
    const { registry } = make({ db });
    const rooms = await Promise.all(['a', 'b', 'c'].map((id) => registry.acquire(id)));
    for (const r of rooms) createObject(r.doc, { type: 'sticky' });
    const started = Date.now();
    await registry.shutdown();
    expect(db.rows).toHaveLength(3);
    expect(Date.now() - started).toBeLessThan(170); // parallel: about one commit time, not three
  });
});
