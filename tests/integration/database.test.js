import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import mysql from 'mysql2/promise';
import { afterAll, describe, expect, it } from 'vitest';
import { baseShape, buildEnvSchema, dbShape, getDbConfig, loadRootEnv, parseConfig } from '@mirro/shared/config';
import { createPool, pingDatabase } from '@mirro/shared/db';
import { resolveTestDbName } from '../helpers/api.js';
import { EXPECTED_TABLES, MIGRATIONS_DIR, MigrationError, checksumOf, getMigrationStatus, loadMigrationFiles, runMigrations } from '../../database/lib/runner.js';

// These tests run against a dedicated database called mirro_test_db, never your real mirro_db.
// They never drop anything. They are skipped automatically when MySQL credentials are not configured or MySQL is unreachable.
loadRootEnv();
const TEST_DB = resolveTestDbName();
const db = getDbConfig(parseConfig(buildEnvSchema({ ...baseShape, ...dbShape }), { ...process.env, DB_NAME: TEST_DB }, 'database-test'));

async function reachable() {
  if (!db.configured) return false;
  try {
    const conn = await mysql.createConnection({ host: db.host, port: db.port, user: db.user, password: db.password, ssl: db.ssl, serverPublicKey: db.serverPublicKey, connectTimeout: 3000 });
    await conn.end();
    return true;
  } catch {
    return false;
  }
}

const available = await reachable();
if (!available) console.warn('[database.test] skipped: MySQL is not configured or not reachable (set DB_USER/DB_PASSWORD in .env).');

describe.skipIf(!available)('database migrations (mirro_test_db)', () => {
  const pools = [];
  afterAll(() => Promise.all(pools.map((p) => p.end())));

  it('applies migrations and is repeatable', async () => {
    const first = await runMigrations({ db });
    expect(first.total).toBeGreaterThanOrEqual(1);
    const second = await runMigrations({ db });
    expect(second.applied).toEqual([]);
    expect(second.skipped.length).toBe(first.total);
  });

  it('creates every expected table with InnoDB and utf8mb4', async () => {
    const status = await getMigrationStatus({ db });
    expect(status.databaseExists).toBe(true);
    expect(status.missingTables).toEqual([]);
    expect(status.pending).toEqual([]);
    expect(status.drift).toEqual([]);
    expect(status.tables).toEqual(expect.arrayContaining([...EXPECTED_TABLES, 'schema_migrations']));

    const pool = createPool(db);
    pools.push(pool);
    const [rows] = await pool.query(
      'SELECT TABLE_NAME AS name, ENGINE AS engine, TABLE_COLLATION AS collation FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?',
      [TEST_DB],
    );
    for (const row of rows) {
      expect(row.engine).toBe('InnoDB');
      expect(row.collation).toMatch(/^utf8mb4/);
    }
  });

  it('records a checksum for each applied migration', async () => {
    const pool = createPool(db);
    pools.push(pool);
    const [rows] = await pool.query('SELECT version, checksum FROM schema_migrations ORDER BY version');
    const files = await loadMigrationFiles();
    expect(rows.map((r) => [Number(r.version), r.checksum])).toEqual(files.map((f) => [f.version, f.checksum]));
  });

  it('refuses to continue when an applied migration file was edited', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mirro-mig-'));
    try {
      const original = await fs.readFile(path.join(MIGRATIONS_DIR, '0001_init.sql'), 'utf8');
      await fs.writeFile(path.join(tmp, '0001_init.sql'), `${original}\n-- tampered\n`);
      expect(checksumOf(original)).not.toBe(checksumOf(`${original}\n-- tampered\n`));
      await expect(runMigrations({ db, dir: tmp })).rejects.toBeInstanceOf(MigrationError);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('enforces foreign keys, the one-active-job rule and the update sequence fence (rolled back)', async () => {
    const pool = createPool(db);
    pools.push(pool);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.execute("INSERT INTO users (id, email, display_name) VALUES ('u1', 'a@test.local', 'A')");
      await conn.execute("INSERT INTO workspaces (id, name, owner_id) VALUES ('w1', 'W', 'u1')");
      await conn.execute("INSERT INTO boards (id, workspace_id, title, created_by) VALUES ('b1', 'w1', 'B', 'u1')");

      await expect(conn.execute("INSERT INTO boards (id, workspace_id, title, created_by) VALUES ('b2', 'nope', 'B', 'u1')")).rejects.toMatchObject({
        code: 'ER_NO_REFERENCED_ROW_2',
      });

      await conn.execute("INSERT INTO board_updates (board_id, seq, update_data) VALUES ('b1', 1, ?)", [Buffer.from([1, 2, 3])]);
      await expect(conn.execute("INSERT INTO board_updates (board_id, seq, update_data) VALUES ('b1', 1, ?)", [Buffer.from([9])])).rejects.toMatchObject({
        code: 'ER_DUP_ENTRY',
      });

      const job = "INSERT INTO ai_jobs (id, board_id, requested_by, type, params, active_board_id) VALUES (?, 'b1', 'u1', 'summary', '{}', 'b1')";
      await conn.execute(job, ['j1']);
      await expect(conn.execute(job, ['j2'])).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
    } finally {
      await conn.rollback();
      conn.release();
    }
    const [[count]] = await pool.query("SELECT COUNT(*) AS n FROM users WHERE id = 'u1'");
    expect(Number(count.n)).toBe(0);
  });

  it('pingDatabase reports up with a latency', async () => {
    const pool = createPool(db);
    pools.push(pool);
    const result = await pingDatabase(pool);
    expect(result.status).toBe('up');
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });
});

describe('pingDatabase without a database', () => {
  it('reports NOT_CONFIGURED when there is no pool', async () => {
    expect(await pingDatabase(null)).toEqual({ status: 'down', latencyMs: 0, error: 'NOT_CONFIGURED' });
  });

  it('reports a short error code when MySQL is unreachable', async () => {
    const pool = createPool({ host: '127.0.0.1', port: 1, user: 'x', password: '', database: 'x', poolSize: 1 });
    const result = await pingDatabase(pool, 1500);
    await pool.end().catch(() => {});
    expect(result.status).toBe('down');
    expect(result.error).toMatch(/^[A-Z_]+$/);
  });
});
