import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { planSteps, stepAlreadyApplied } from './sqlSplit.js';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));
const FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const LOCK_NAME = 'mirro_migrations';

/** Tables the migrations must create (used by db:check and tests). */
export const EXPECTED_TABLES = Object.freeze([
  'users',
  'auth_sessions',
  'workspaces',
  'workspace_members',
  'boards',
  'board_members',
  'share_links',
  'board_updates',
  'board_snapshots',
  'board_versions',
  'comments',
  'ai_jobs',
  'ai_operations',
  'ai_usage_log',
  'notifications',
  'board_visits',
]);

export class MigrationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MigrationError';
  }
}

/** SHA-256 of the SQL with normalised line endings, so Windows and Linux checkouts agree. */
export function checksumOf(sql) {
  return crypto.createHash('sha256').update(sql.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

export async function loadMigrationFiles(dir = MIGRATIONS_DIR) {
  const names = (await fs.readdir(dir)).filter((n) => n.endsWith('.sql')).sort();
  const files = [];
  const seen = new Set();
  for (const file of names) {
    const match = FILE_PATTERN.exec(file);
    if (!match) throw new MigrationError(`Migration file "${file}" must be named NNNN_description.sql`);
    const version = Number(match[1]);
    if (seen.has(version)) throw new MigrationError(`Duplicate migration version ${match[1]}`);
    seen.add(version);
    const sql = await fs.readFile(path.join(dir, file), 'utf8');
    files.push({ version, name: match[2], file, sql, checksum: checksumOf(sql) });
  }
  return files;
}

function assertSafeDatabaseName(name) {
  if (!/^[A-Za-z0-9_]{1,64}$/.test(name)) throw new MigrationError('Database name may only contain letters, digits and underscores');
}

function connectionOptions(db) {
  return {
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    ssl: db.ssl,
    serverPublicKey: db.serverPublicKey,
    charset: 'utf8mb4',
    connectTimeout: 5000,
    multipleStatements: true,
  };
}

/**
 * Apply every pending migration, in order. Safe to run repeatedly.
 * - Creates the database if it does not exist (never drops anything).
 * - Records each applied file in schema_migrations with its checksum.
 * - Refuses to continue if an already-applied file has been edited.
 * - Uses a MySQL advisory lock so two runners cannot race.
 * - `splitAlter`: true, false or 'auto' (default: on when the server identifies itself as TiDB). When on, a multi-clause ALTER TABLE is sent
 *   one clause at a time (same order, same final schema; TiDB refuses clauses that use a column added in the same statement) and a clause
 *   whose column or index already exists is skipped, so an interrupted run can be repeated. Migration files and checksums are untouched.
 */
export async function runMigrations({ db, log = () => {}, createDatabase = true, dir = MIGRATIONS_DIR, splitAlter = 'auto' }) {
  assertSafeDatabaseName(db.database);
  const files = await loadMigrationFiles(dir);
  const conn = await mysql.createConnection(connectionOptions(db));
  const result = { applied: [], skipped: [], total: files.length };
  let locked = false;
  try {
    const [existing] = await conn.query('SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [db.database]);
    if (createDatabase && existing.length === 0) {
      await conn.query(
        `CREATE DATABASE IF NOT EXISTS \`${db.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
      );
    }
    await conn.query(`USE \`${db.database}\``);

    const [[lock]] = await conn.query('SELECT GET_LOCK(?, 15) AS got', [LOCK_NAME]);
    if (Number(lock.got) !== 1) throw new MigrationError('Could not obtain the migration lock (another run in progress?)');
    locked = true;

    await conn.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INT UNSIGNED NOT NULL,
      name       VARCHAR(120) NOT NULL,
      checksum   CHAR(64)     NOT NULL,
      applied_at DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY (version)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    const [[ver]] = await conn.query('SELECT VERSION() AS v');
    const split = splitAlter === 'auto' ? /tidb/i.test(String(ver.v)) : Boolean(splitAlter);
    result.splitAlter = split;
    if (split) log('mode   statement-by-statement ALTER TABLE (TiDB-compatible)');

    const [rows] = await conn.query('SELECT version, name, checksum FROM schema_migrations ORDER BY version');
    const applied = new Map(rows.map((r) => [Number(r.version), r]));

    for (const file of files) {
      const existing = applied.get(file.version);
      if (existing) {
        if (existing.checksum !== file.checksum) {
          throw new MigrationError(
            `Migration ${file.file} was changed after it was applied (checksum mismatch). Add a new migration instead of editing an old one.`,
          );
        }
        result.skipped.push(file.file);
        log(`skip   ${file.file} (already applied)`);
        continue;
      }
      log(`apply  ${file.file}`);
      if (split) {
        for (const step of planSteps(file.sql, { splitAlter: true })) {
          if (await stepAlreadyApplied(conn, step)) continue;
          await conn.query(step.sql);
        }
      } else {
        await conn.query(file.sql);
      }
      await conn.query('INSERT INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)', [
        file.version,
        file.name,
        file.checksum,
      ]);
      result.applied.push(file.file);
    }
    return result;
  } finally {
    if (locked) await conn.query('SELECT RELEASE_LOCK(?)', [LOCK_NAME]).catch(() => {});
    await conn.end().catch(() => {});
  }
}

/** Read-only status used by db:check. Never creates or changes anything. */
export async function getMigrationStatus({ db, dir = MIGRATIONS_DIR }) {
  assertSafeDatabaseName(db.database);
  const files = await loadMigrationFiles(dir);
  const conn = await mysql.createConnection(connectionOptions(db));
  try {
    const [[info]] = await conn.query('SELECT VERSION() AS version, @@max_allowed_packet AS max_allowed_packet');
    const [dbs] = await conn.query('SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [
      db.database,
    ]);
    const status = {
      serverVersion: info.version,
      maxAllowedPacket: Number(info.max_allowed_packet),
      databaseExists: dbs.length === 1,
      tables: [],
      missingTables: [...EXPECTED_TABLES],
      applied: [],
      pending: files.map((f) => f.file),
      drift: [],
    };
    if (!status.databaseExists) return status;

    await conn.query(`USE \`${db.database}\``);
    const [tables] = await conn.query(
      'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
      [db.database],
    );
    status.tables = tables.map((t) => t.name);
    status.missingTables = EXPECTED_TABLES.filter((t) => !status.tables.includes(t));

    if (status.tables.includes('schema_migrations')) {
      const [rows] = await conn.query('SELECT version, checksum FROM schema_migrations ORDER BY version');
      const applied = new Map(rows.map((r) => [Number(r.version), r.checksum]));
      status.applied = files.filter((f) => applied.has(f.version)).map((f) => f.file);
      status.pending = files.filter((f) => !applied.has(f.version)).map((f) => f.file);
      status.drift = files.filter((f) => applied.has(f.version) && applied.get(f.version) !== f.checksum).map((f) => f.file);
    }
    return status;
  } finally {
    await conn.end().catch(() => {});
  }
}
