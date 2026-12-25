import crypto from 'node:crypto';
import mysql from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getMigrationStatus, loadMigrationFiles } from '../../database/lib/runner.js';
import { planSteps, stepAlreadyApplied } from '../../database/lib/sqlSplit.js';
import { dbAvailable, testDbConfig } from '../helpers/api.js';

const available = await dbAvailable();
if (!available) console.warn('[migration-split.test] skipped: MySQL is not configured or not reachable.');

/** Applies the REAL migration SQL, statement by statement, to scratch copies of the pre-migration tables and compares the result with the real tables. */
describe.skipIf(!available)('statement-by-statement migrations produce the same schema', () => {
  let conn;
  const suffix = crypto.randomBytes(3).toString('hex');
  const scratch = [];
  beforeAll(async () => {
    const db = testDbConfig();
    conn = await mysql.createConnection({ host: db.host, port: db.port, user: db.user, password: db.password, database: db.database, ssl: db.ssl, serverPublicKey: db.serverPublicKey });
  });
  afterAll(async () => {
    for (const t of scratch) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    await conn.end();
  });

  const columns = async (table, names) => {
    const [rows] = await conn.query('SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME IN (?) ORDER BY COLUMN_NAME', [table, names]);
    return rows.map((r) => `${r.name}|${r.type}|${r.nullable}|${r.dflt}`);
  };
  const order = async (table) => (await conn.query('SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION', [table]))[0].map((r) => r.name);
  const indexes = async (table, names) => (await conn.query('SELECT INDEX_NAME AS i, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols, MIN(NON_UNIQUE) AS nu FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME IN (?) GROUP BY INDEX_NAME ORDER BY INDEX_NAME', [table, names]))[0].map((r) => `${r.i}|${r.cols}|${r.nu}`);

  async function apply(version, realTable, preCreate, newColumns, newIndexes) {
    const files = await loadMigrationFiles();
    const file = files.find((f) => f.version === version);
    const copy = `mirro_split_${suffix}_${version}`;
    scratch.push(copy);
    await conn.query(preCreate.replace('$T', copy));
    const steps = planSteps(file.sql, { splitAlter: true }).filter((s) => s.table === realTable);
    expect(steps.length).toBeGreaterThan(1);
    for (const s of steps) {
      const sql = s.sql.replace(`\`${realTable}\``, `\`${copy}\``);
      const step = { ...s, table: copy, sql };
      if (!(await stepAlreadyApplied(conn, step))) await conn.query(sql);
    }
    // repeating the whole run changes nothing and does not fail
    for (const s of steps) {
      const step = { ...s, table: copy, sql: s.sql.replace(`\`${realTable}\``, `\`${copy}\``) };
      expect(await stepAlreadyApplied(conn, step)).toBe(true);
    }
    expect(await columns(copy, newColumns)).toEqual(await columns(realTable, newColumns));
    if (newIndexes.length) expect(await indexes(copy, newIndexes)).toEqual(await indexes(realTable, newIndexes));
    return { copy };
  }

  it('0002: auth_sessions gains prev_token_hash, rotated_at (after it) and an index on prev_token_hash', async () => {
    const { copy } = await apply(2, 'auth_sessions', 'CREATE TABLE `$T` (id CHAR(36) NOT NULL, token_hash CHAR(64) NOT NULL, PRIMARY KEY (id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci', ['prev_token_hash', 'rotated_at'], ['idx_auth_sessions_prev_token']);
    expect(await order(copy)).toEqual(['id', 'token_hash', 'prev_token_hash', 'rotated_at']);
  });

  it('0005: board_versions gains object_count (after base_seq) and byte_size (after object_count)', async () => {
    const { copy } = await apply(5, 'board_versions', 'CREATE TABLE `$T` (id CHAR(36) NOT NULL, base_seq BIGINT UNSIGNED NOT NULL, state LONGBLOB NOT NULL, PRIMARY KEY (id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci', ['object_count', 'byte_size'], []);
    expect(await order(copy)).toEqual(['id', 'base_seq', 'object_count', 'byte_size', 'state']);
  });

  it('0007: comments gains request_key and a unique key (author_id, request_key)', async () => {
    await apply(7, 'comments', 'CREATE TABLE `$T` (id CHAR(36) NOT NULL, author_id CHAR(36) NOT NULL, object_id CHAR(36) NULL, PRIMARY KEY (id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci', ['request_key'], ['uq_comments_request']);
  });

  it('the local database still reports every migration applied with unchanged checksums', async () => {
    const status = await getMigrationStatus({ db: testDbConfig() });
    expect(status.pending).toEqual([]);
    expect(status.drift).toEqual([]);
  });
});
