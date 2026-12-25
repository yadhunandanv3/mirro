import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, withTransaction } from '@mirro/shared/db';
import { REMOTE_TEST, dbAvailable, testDbConfig } from '../helpers/api.js';

const available = await dbAvailable();
if (!available) console.warn('[db-pool.test] skipped: MySQL is not configured or not reachable.');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000, label = 'condition') => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${label}`);
};
const sizes = (pool) => ({ all: pool.pool._allConnections.length, free: pool.pool._freeConnections.length });

/**
 * How the REAL application pool (createPool) behaves when connections go away, against the local test database. Server-side closure is
 * produced deterministically with a per-session wait_timeout or KILL CONNECTION (neither touches any global MySQL setting).
 * Scratch table: mirro_pooltest_<run>, dropped at the end.
 */
describe.skipIf(!available)('application database pool: idle eviction, dead connections, limits, shutdown', () => {
  const db = testDbConfig();
  const table = `mirro_pooltest_${crypto.randomBytes(3).toString('hex')}`;
  let admin;
  const pools = [];
  const make = (extra = {}) => {
    const pool = createPool({ ...db, ...extra });
    pools.push(pool);
    return pool;
  };

  beforeAll(async () => {
    admin = make({ poolSize: 2 });
    await admin.query(`CREATE TABLE \`${table}\` (id INT NOT NULL AUTO_INCREMENT, token VARCHAR(40) NOT NULL, data LONGBLOB NULL, PRIMARY KEY (id), UNIQUE KEY uq_token (token)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  });
  afterAll(async () => {
    await admin.query(`DROP TABLE IF EXISTS \`${table}\``).catch(() => {});
    for (const p of pools) await p.end().catch(() => {});
  });

  it('evicts idle connections after the idle timeout and opens a fresh one on the next request', async () => {
    const pool = make({ poolSize: 3, poolIdleTimeoutMs: 1200 });
    const [a, b] = await Promise.all([pool.getConnection(), pool.getConnection()]);
    a.release();
    b.release();
    expect(sizes(pool)).toEqual({ all: 2, free: 2 });
    await until(() => sizes(pool).all === 0, 6000, 'idle connections to be closed');
    const [[row]] = await pool.query('SELECT 1 AS one');
    expect(row.one).toBe(1);
    expect(sizes(pool).all).toBe(1);
  });

  it('keeps a connection that is still within the idle timeout', async () => {
    const pool = make({ poolSize: 3, poolIdleTimeoutMs: 60_000 });
    const c = await pool.getConnection();
    c.release();
    await sleep(2300); // two eviction ticks, far below 60 s
    expect(sizes(pool)).toEqual({ all: 1, free: 1 });
  });

  it('with eviction disabled (0) a pool keeps its idle connections, as before', async () => {
    const pool = make({ poolSize: 3, poolIdleTimeoutMs: 0 });
    const [a, b, c] = await Promise.all([pool.getConnection(), pool.getConnection(), pool.getConnection()]);
    a.release();
    b.release();
    c.release();
    await sleep(2300);
    expect(sizes(pool)).toEqual({ all: 3, free: 3 });
  });

  // MySQL only. A session `wait_timeout` is how this test makes the SERVER close an idle connection. TiDB Cloud reports wait_timeout = 28800 s and,
  // in the Phase 9D run, did not visibly close a session after SET SESSION wait_timeout = 2 within 8 s (the pool never noticed), so the premise
  // "the pool is told about the close" cannot be tested that way there. The next test covers the hosted case with a mechanism that works on both.
  it.skipIf(REMOTE_TEST)('recovers on the first request after the SERVER closed an idle connection and the pool was told (session wait_timeout, MySQL)', async () => {
    const pool = make({ poolSize: 3, poolIdleTimeoutMs: 0 }); // eviction off: the pool itself must cope with a connection that died while free
    const c = await pool.getConnection();
    await c.query('SET SESSION wait_timeout = 2');
    c.release();
    await until(() => sizes(pool).all === 0, 8000, 'the pool to notice the closed connection');
    const [[row]] = await pool.query('SELECT 7 AS seven');
    expect(row.seven).toBe(7);
    // and a transaction works on the replacement
    await withTransaction(pool, async (conn) => {
      await conn.execute(`INSERT INTO \`${table}\` (token) VALUES (?)`, ['after-idle-close']);
    });
    expect((await admin.query(`SELECT COUNT(*) AS n FROM \`${table}\` WHERE token = 'after-idle-close'`))[0][0].n).toBe(1);
  });

  // Works on MySQL and TiDB. Whether the pool is TOLD about the close depends on the network path: locally it is (no failure at all); behind a
  // hosted gateway the close can be invisible, and then the first request on that connection may fail with a connection error (the hosted
  // idle probe measured exactly this for a pool without eviction: ECONNRESET). So the guarantee is: at most one request fails, only with a
  // connection-class error, nothing is retried behind the caller's back, and the pool then serves queries and transactions normally.
  it('after the server ends an idle connection, at most one request fails (with a connection error) and the pool then works normally', async () => {
    const pool = make({ poolSize: 3, poolIdleTimeoutMs: 0 });
    const c = await pool.getConnection();
    const id = c.threadId;
    await c.query('SELECT 1');
    c.release();
    await admin.query(`KILL CONNECTION ${Number(id)}`); // the server ends the idle session
    await sleep(1500);
    const failures = [];
    for (let i = 0; i < 2; i++) {
      try {
        await pool.query('SELECT 1');
      } catch (err) {
        failures.push(`${err.code ?? ''} ${err.message}`);
      }
    }
    expect(failures.length, JSON.stringify(failures)).toBeLessThanOrEqual(1);
    for (const f of failures) expect(f).toMatch(/ECONNRESET|PROTOCOL_CONNECTION_LOST|EPIPE|ETIMEDOUT|closed state|Connection lost|Unknown thread|ER_QUERY_INTERRUPTED|ER_CONNECTION_KILLED/i);
    const [[row]] = await pool.query('SELECT 8 AS eight');
    expect(row.eight).toBe(8);
    await withTransaction(pool, async (conn) => {
      await conn.execute(`INSERT INTO \`${table}\` (token) VALUES (?)`, ['after-kill']);
    });
    expect((await admin.query(`SELECT COUNT(*) AS n FROM \`${table}\` WHERE token = 'after-kill'`))[0][0].n).toBe(1);
    expect(sizes(pool).all).toBe(sizes(pool).free); // nothing leaked
  });

  it('a transaction whose connection is killed fails visibly, commits nothing, is NOT retried, and the pool keeps working', async () => {
    const pool = make({ poolSize: 3, poolIdleTimeoutMs: 0 });
    let attempts = 0;
    await expect(
      withTransaction(pool, async (conn) => {
        attempts++;
        await conn.execute(`INSERT INTO \`${table}\` (token) VALUES (?)`, ['killed-tx']);
        const [[{ id }]] = await conn.query('SELECT CONNECTION_ID() AS id');
        await admin.query(`KILL CONNECTION ${Number(id)}`); // the server ends this session mid-transaction
        await sleep(100);
        await conn.execute(`INSERT INTO \`${table}\` (token) VALUES (?)`, ['never-reached']);
      }),
    ).rejects.toBeTruthy();
    expect(attempts).toBe(1); // no hidden retry
    const [rows] = await admin.query(`SELECT token FROM \`${table}\` WHERE token IN ('killed-tx', 'never-reached')`);
    expect(rows).toEqual([]); // the server rolled the open transaction back: no half-written data, no duplicate
    const [[ok]] = await pool.query('SELECT 1 AS one');
    expect(ok.one).toBe(1);
    expect(sizes(pool).all).toBe(sizes(pool).free); // nothing leaked
  });

  it('a write is applied exactly once: a unique key turns an accidental second attempt into a visible conflict', async () => {
    const pool = make({ poolSize: 2 });
    const token = `once-${crypto.randomBytes(3).toString('hex')}`;
    await pool.execute(`INSERT INTO \`${table}\` (token) VALUES (?)`, [token]);
    await expect(pool.execute(`INSERT INTO \`${table}\` (token) VALUES (?)`, [token])).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
    expect((await pool.query(`SELECT COUNT(*) AS n FROM \`${table}\` WHERE token = ?`, [token]))[0][0].n).toBe(1);
  });

  it('persistence-style binary write and read round-trips through the pool', async () => {
    const pool = make({ poolSize: 2 });
    const data = crypto.randomBytes(300 * 1024);
    await withTransaction(pool, (conn) => conn.execute(`INSERT INTO \`${table}\` (token, data) VALUES (?, ?)`, ['blob-1', data]));
    const [[row]] = await pool.execute(`SELECT data FROM \`${table}\` WHERE token = ?`, ['blob-1']);
    expect(Buffer.compare(row.data, data)).toBe(0);
  });

  it('never opens more connections than the limit, and queues the rest', async () => {
    const pool = make({ poolSize: 2, poolIdleTimeoutMs: 0 });
    let peak = 0;
    const timer = setInterval(() => (peak = Math.max(peak, sizes(pool).all)), 10);
    const started = Date.now();
    await Promise.all(Array.from({ length: 6 }, () => pool.query('SELECT SLEEP(0.25)')));
    clearInterval(timer);
    expect(peak).toBeLessThanOrEqual(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(700); // 6 x 0.25 s on 2 connections cannot finish faster than 3 rounds
  });

  it('shuts down cleanly: pool.end() closes every connection and later use fails clearly', async () => {
    const pool = createPool({ ...db, poolSize: 3 });
    const cs = await Promise.all([pool.getConnection(), pool.getConnection(), pool.getConnection()]);
    const ids = cs.map((c) => c.threadId);
    cs.forEach((c) => c.release());
    await pool.end();
    const open = async () => Number((await admin.query('SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE ID IN (?)', [ids]))[0][0].n);
    await until(async () => (await open()) === 0, 5000, 'the server to see all three connections closed'); // checked on the SERVER, not in the driver's bookkeeping
    await expect(pool.query('SELECT 1')).rejects.toThrow(/closed/i);
  });
});
