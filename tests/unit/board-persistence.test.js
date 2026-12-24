import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { createLogger } from '@mirro/shared/logger';
import { BoardPersistence } from '../../realtime/src/persistence/boardPersistence.js';
import { createObject } from '@mirro/shared/doc';

const log = createLogger({ service: 'test', silent: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CFG = { flushMs: 15, flushBytes: 1 << 20, retryMinMs: 5, retryMaxMs: 20, maxPendingBytes: 1 << 30, compactRows: 1e9, compactBytes: 1e12, compactIdleMs: 1e9 };

/** A fake MySQL that models transactions: rows become visible only when COMMIT succeeds. */
function fakeDb({ failCommits = 0, commitThenFail = 0, commitDelayMs = 0 } = {}) {
  const state = { committed: new Map(), commits: 0, failedCommits: 0, rejectedInserts: 0 };
  let toFail = failCommits;
  let ambiguous = commitThenFail;
  const db = {
    state,
    async getConnection() {
      let staged = null;
      return {
        async beginTransaction() {},
        async rollback() {
          staged = null;
        },
        release() {},
        async execute(sql, params) {
          if (/INSERT INTO board_updates/.test(sql)) {
            const [, seq, data] = params;
            if (state.committed.has(seq)) {
              state.rejectedInserts++;
              throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' });
            }
            staged = { seq, data: Buffer.from(data) };
          }
          return [{ affectedRows: 1 }];
        },
        async commit() {
          if (commitDelayMs) await sleep(commitDelayMs);
          if (toFail > 0) {
            toFail--;
            state.failedCommits++;
            throw Object.assign(new Error('connection lost before commit'), { code: 'ECONNRESET' });
          }
          if (staged) state.committed.set(staged.seq, staged.data);
          if (ambiguous > 0) {
            ambiguous--;
            state.failedCommits++;
            throw Object.assign(new Error('connection lost during commit'), { code: 'ECONNRESET' }); // it DID commit, the client just never heard
          }
          state.commits++;
        },
      };
    },
    async execute(sql, params) {
      if (/FROM board_updates WHERE board_id = \? AND seq = \?/.test(sql)) {
        const row = state.committed.get(params[1]);
        return [row ? [{ seq: params[1], update_data: row }] : []];
      }
      return [[]];
    },
  };
  return db;
}

/** Real Yjs updates, produced by editing a document. */
function updates(n) {
  const doc = new Y.Doc();
  const list = [];
  doc.on('update', (u) => list.push(u));
  for (let i = 0; i < n; i++) createObject(doc, { type: 'sticky', x: i, y: i, text: `n${i}` });
  return list;
}

function make(db, extra = {}) {
  const events = { status: [], fatal: [], overload: 0 };
  const p = new BoardPersistence({
    db,
    boardId: 'board-1',
    lastSeq: 0,
    snapshotSeq: 0,
    rowsSince: 0,
    bytesSince: 0,
    config: { ...CFG, ...extra },
    log,
    onStatus: (s) => events.status.push(s),
    onFatal: (e) => events.fatal.push(e),
    onOverload: () => events.overload++,
  });
  return { p, events };
}

describe('group commit', () => {
  it('merges updates queued together into ONE committed row and acknowledges only after the commit', async () => {
    const db = fakeDb({ commitDelayMs: 40 });
    const { p } = make(db);
    const acks = [];
    for (const u of updates(5)) {
      p.enqueue(u);
      p.onCommit((seq) => acks.push({ seq, committedRows: db.state.committed.size }));
    }
    await sleep(25); // the flush window has passed and the commit is in progress, but has not finished
    expect(acks).toEqual([]); // NOT acknowledged yet
    expect(db.state.committed.size).toBe(0);
    await p.flush();
    expect(db.state.committed.size).toBe(1); // one merged row
    expect(acks).toHaveLength(5);
    expect(acks.every((a) => a.seq === 1 && a.committedRows === 1)).toBe(true); // every ack ran after the row existed
    const merged = new Y.Doc();
    Y.applyUpdate(merged, new Uint8Array(db.state.committed.get(1)));
    expect(merged.getMap('objects').size).toBe(5);
    p.stop();
  });

  it('assigns contiguous, increasing sequence numbers across batches', async () => {
    const db = fakeDb();
    const { p } = make(db);
    const seqs = [];
    for (const u of updates(3)) {
      p.enqueue(u);
      p.onCommit((s) => seqs.push(s));
      await p.flush();
    }
    expect(seqs).toEqual([1, 2, 3]);
    expect([...db.state.committed.keys()]).toEqual([1, 2, 3]);
    p.stop();
  });

  it('runs onCommit immediately when nothing is queued, and waits for a write that is in flight', async () => {
    const db = fakeDb({ commitDelayMs: 40 });
    const { p } = make(db);
    const order = [];
    p.onCommit((s) => order.push(`idle:${s}`));
    expect(order).toEqual(['idle:0']);
    const [u] = updates(1);
    p.enqueue(u);
    await sleep(25); // in flight now
    p.onCommit((s) => order.push(`inflight:${s}`)); // e.g. a duplicate of an update that is being written
    expect(order).toEqual(['idle:0']);
    await p.flush();
    expect(order).toEqual(['idle:0', 'inflight:1']);
    p.stop();
  });

  it('flushes at once when the byte threshold is reached', async () => {
    const db = fakeDb();
    const { p } = make(db, { flushMs: 60_000, flushBytes: 10 });
    const [u] = updates(1);
    p.enqueue(u);
    const seq = await new Promise((resolve) => p.onCommit(resolve));
    expect(seq).toBe(1);
    p.stop();
  });
});

describe('database failures', () => {
  it('acknowledges NOTHING while the commit fails, reports degraded, retries, then acknowledges once', async () => {
    const db = fakeDb({ failCommits: 3 });
    const { p, events } = make(db);
    const acks = [];
    for (const u of updates(2)) {
      p.enqueue(u);
      p.onCommit((s) => acks.push(s));
    }
    await sleep(60);
    expect(db.state.failedCommits).toBeGreaterThanOrEqual(1);
    expect(acks).toEqual([]);
    expect(db.state.committed.size).toBe(0);
    expect(events.status).toContain('degraded');
    await p.flush();
    expect(acks).toEqual([1, 1]); // exactly one acknowledgement per update, after the successful commit
    expect(db.state.committed.size).toBe(1);
    expect(events.status).toEqual(['degraded', 'ok']);
    p.stop();
  });

  it('keeps data that arrives during an outage and writes it afterwards (nothing lost, order kept)', async () => {
    const db = fakeDb({ failCommits: 4 });
    const { p } = make(db);
    const list = updates(4);
    p.enqueue(list[0]);
    await sleep(30);
    p.enqueue(list[1]);
    p.enqueue(list[2]);
    p.enqueue(list[3]);
    await p.flush();
    const doc = new Y.Doc();
    for (const row of db.state.committed.values()) Y.applyUpdate(doc, new Uint8Array(row));
    expect(doc.getMap('objects').size).toBe(4);
    p.stop();
  });

  it('treats an ambiguous commit (connection lost AFTER the commit) as success without writing twice', async () => {
    const db = fakeDb({ commitThenFail: 1 });
    const { p } = make(db);
    const [u] = updates(1);
    const acks = [];
    p.enqueue(u);
    p.onCommit((s) => acks.push(s));
    await p.flush();
    expect(acks).toEqual([1]);
    expect(db.state.committed.size).toBe(1);
    expect(db.state.rejectedInserts).toBe(1); // the retry hit the duplicate key and recognised its own identical row
    expect(p.lastCommittedSeq).toBe(1);
    p.stop();
  });

  it('an ambiguous commit followed by NEWER updates during the retry back-off is recognised exactly (never mistaken for a second writer)', async () => {
    const db = fakeDb({ commitThenFail: 1 });
    const { p, events } = make(db, { retryMinMs: 120, retryMaxMs: 120 });
    const [u1, u2, u3] = updates(3);
    const acks = [];
    p.enqueue(u1);
    p.onCommit((s) => acks.push(['first', s]));
    const started = Date.now();
    while (p.status !== 'degraded' && Date.now() - started < 3000) await sleep(5);
    expect(p.status).toBe('degraded'); // the first commit really happened, but the writer never heard about it
    p.enqueue(u2); // arrives while the writer sleeps before retrying
    p.onCommit((s) => acks.push(['second', s]));
    p.enqueue(u3);
    p.onCommit((s) => acks.push(['third', s]));
    await p.flush(5000);
    expect(events.fatal).toEqual([]);
    expect(acks.map((a) => a[0])).toEqual(['first', 'second', 'third']);
    expect(acks[0][1]).toBe(1); // recognised as already committed at seq 1
    expect(db.state.committed.size).toBeGreaterThanOrEqual(2);
    expect(p.lastCommittedSeq).toBe(db.state.committed.size);
    // Every update is in the log exactly once (merging all rows reproduces the same document as the three updates).
    const fromRows = new Y.Doc();
    for (const [, data] of [...db.state.committed].sort((a, b) => a[0] - b[0])) Y.applyUpdate(fromRows, new Uint8Array(data));
    const expected = new Y.Doc();
    for (const u of [u1, u2, u3]) Y.applyUpdate(expected, u);
    expect(Buffer.from(Y.encodeStateAsUpdate(fromRows)).equals(Buffer.from(Y.encodeStateAsUpdate(expected)))).toBe(true);
    p.stop();
  });

  it('does not acknowledge a later update early while an earlier batch is waiting to be retried', async () => {
    const db = fakeDb({ failCommits: 1 });
    const { p } = make(db, { retryMinMs: 100, retryMaxMs: 100 });
    const [u1, u2] = updates(2);
    const acks = [];
    p.enqueue(u1);
    const started = Date.now();
    while (p.status !== 'degraded' && Date.now() - started < 3000) await sleep(5);
    p.onCommit((s) => acks.push(s)); // registered while the failed batch is parked for its retry
    await sleep(20);
    expect(acks).toEqual([]); // u1 is NOT committed yet, so nothing may be acknowledged
    await p.flush(5000);
    expect(acks).toEqual([1]);
    expect(p.pendingBytes).toBe(0);
    void u2;
    p.stop();
  });

  it('stops for good, acknowledges nothing and reports it when another writer owns the sequence number', async () => {
    const db = fakeDb();
    db.state.committed.set(1, Buffer.from('written by someone else'));
    const { p, events } = make(db);
    const [u] = updates(1);
    const acks = [];
    p.enqueue(u);
    p.onCommit((s) => acks.push(s));
    await expect(p.flush()).rejects.toThrow(/second writer/);
    expect(events.fatal).toHaveLength(1);
    expect(events.fatal[0].name).toBe('DualWriterError');
    expect(acks).toEqual([]);
    expect(db.state.committed.get(1).toString()).toBe('written by someone else'); // untouched
    p.enqueue(updates(1)[0]); // further writes are refused
    await sleep(40);
    expect(db.state.committed.size).toBe(1);
  });

  it('flush() with a timeout rejects while the database stays down', async () => {
    const db = fakeDb({ failCommits: 1_000_000 });
    const { p } = make(db);
    p.enqueue(updates(1)[0]);
    await expect(p.flush(120)).rejects.toThrow(/did not finish/);
    expect(p.pendingBytes).toBeGreaterThan(0); // still held, not dropped
    p.stop();
  });

  it('signals overload when too much unacknowledged data is waiting', async () => {
    const db = fakeDb({ failCommits: 1_000_000 });
    const { p, events } = make(db, { maxPendingBytes: 50 });
    for (const u of updates(6)) p.enqueue(u);
    expect(events.overload).toBeGreaterThan(0);
    p.stop();
  });

  it('stop() ends a pump that is waiting in its retry back-off', async () => {
    const db = fakeDb({ failCommits: 1_000_000 });
    const { p } = make(db, { retryMinMs: 10_000, retryMaxMs: 10_000 });
    p.enqueue(updates(1)[0]);
    await sleep(60); // now sleeping 10 s
    p.stop();
    await sleep(30);
    expect(p._pumping).toBe(false);
  });
});
