/**
 * Hosted MySQL / TiDB compatibility check. Run it against a DEDICATED, EMPTY candidate database BEFORE deploying:
 *
 *   npm run db:compat                       # uses DB_* from the environment / .env
 *   npm run db:compat -- --json             # machine readable report
 *   npm run db:compat -- --skip-migrations  # do not apply Mirro's migrations
 *   npm run db:compat -- --expect-db=NAME   # refuse to run unless DB_NAME is exactly NAME (checked before connecting and again after)
 *   npm run db:compat -- --dry-run          # validate the configuration and guards only; never connects
 *   npm run db:compat -- --remote-only      # refuse a loopback / localhost host (for hosted candidates)
 *
 * It checks only what Mirro really uses: a verified TLS connection, the selected database, version and limits, a 5 MiB binary round
 * trip, a real Yjs document in LONGBLOB, commit and rollback, row-lock blocking between connections, GET_LOCK exclusion, JSON,
 * foreign keys, unique constraints (INSERT IGNORE, ON DUPLICATE KEY), case-insensitive collation, DATETIME(3) round trips and the
 * seven migrations. It never weakens Mirro's SQL to make a database pass: an incompatibility is REPORTED as FAIL.
 *
 * Safety: every scratch table has the unique prefix mirro_compat_<run>_ and only those tables are created and dropped. It refuses to
 * run against the application database `mirro_db`. It prints no passwords, hosts or tokens (only the database NAME and server version).
 * Exit code 0 = no FAIL, 1 = at least one FAIL.
 */
import crypto from 'node:crypto';
import mysql from 'mysql2/promise';
import * as Y from 'yjs';
import { baseShape, buildEnvSchema, dbShape, ConfigError, formatConfigError, getDbConfig, loadRootEnv, parseConfig } from '@mirro/shared/config';
import { createObject, listObjects, snapshotJson } from '@mirro/shared/doc';
import { getMigrationStatus, runMigrations } from './lib/runner.js';
import { planSteps, stepAlreadyApplied } from './lib/sqlSplit.js';

const args = new Set(process.argv.slice(2));
const asJson = args.has('--json');
const results = [];
const record = (name, status, detail = '') => {
  results.push({ name, status, detail });
  if (!asJson) console.log(`  [${status.padEnd(4)}] ${name}${detail ? `: ${detail}` : ''}`);
};
const step = async (name, fn) => {
  try {
    const detail = await fn();
    if (detail !== undefined && detail !== null && typeof detail === 'object' && detail.status) record(name, detail.status, detail.detail);
    else record(name, 'PASS', detail ?? '');
  } catch (err) {
    record(name, 'FAIL', `${err.code ?? err.name ?? 'error'}${err.errno ? ` (${err.errno})` : ''}: ${String(err.message).slice(0, 160)}`);
  }
};

loadRootEnv();
let db;
try {
  db = getDbConfig(parseConfig(buildEnvSchema({ ...baseShape, ...dbShape }), process.env, 'database'));
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(formatConfigError(err));
    process.exit(1);
  }
  throw err;
}
if (!db.configured) {
  console.error('DB_USER is not set; configure DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME, DB_SSL=true first.');
  process.exit(1);
}
if (db.database === 'mirro_db') {
  console.error('Refusing to run against mirro_db (the application database). Use a dedicated candidate database.');
  process.exit(1);
}
const isLoopback = ['127.0.0.1', 'localhost', '::1', '0.0.0.0'].includes(String(db.host).toLowerCase()) || /^127\./.test(db.host);
const expectArg = process.argv.find((a) => a.startsWith('--expect-db='));
const expectDb = expectArg ? expectArg.slice('--expect-db='.length) : null;
if (expectDb && db.database !== expectDb) {
  console.error(`Refusing to run: DB_NAME is "${db.database}" but --expect-db requires "${expectDb}".`);
  process.exit(1);
}
if (args.has('--remote-only') && isLoopback) {
  console.error('Refusing to run: --remote-only was given but the database host is a loopback address.');
  process.exit(1);
}
const RUN = crypto.randomBytes(3).toString('hex');
const P = `mirro_compat_${RUN}_`;
const t = (n) => `\`${P}${n}\``;

const open = () =>
  mysql.createConnection({
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.database,
    ssl: db.ssl,
    serverPublicKey: db.serverPublicKey,
    charset: 'utf8mb4',
    timezone: 'Z',
    connectTimeout: 10_000,
    supportBigNumbers: true,
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errnoOf = async (promise) => {
  try {
    await promise;
    return null;
  } catch (err) {
    return err.errno ?? err.code ?? 'error';
  }
};

if (!asJson) {
  // The host is shown only as its last two labels; no user name, password or connection string is ever printed.
  const hostHint = isLoopback ? 'loopback' : `...${String(db.host).split('.').slice(-2).join('.')}`;
  console.log(`Mirro hosted-database compatibility check (database "${db.database}", port ${db.port}, host ${hostHint}, TLS ${db.ssl ? (db.ssl.rejectUnauthorized === false ? 'ON WITHOUT VERIFICATION' : 'verified') : 'off'}, scratch prefix ${P})`);
}

if (args.has('--dry-run')) {
  // Validates the configuration and the target guards above, then stops: no connection is opened and nothing is written.
  if (!asJson) console.log('Dry run: the configuration and target guards passed; no connection was attempted.');
  process.exit(0);
}

const conns = [];
const track = async () => {
  const c = await open();
  await c.query("SET time_zone = '+00:00'");
  conns.push(c);
  return c;
};

let a;
let b;
let aborted = false; // set when the connected database is not the expected one: nothing is created or written
const created = [];
try {
  await step('connect', async () => {
    a = await track();
    b = await track();
    return 'two sessions open';
  });
  if (!a) throw new Error('cannot continue without a connection');

  await step('TLS is on and the certificate is verified', async () => {
    const stream = a.connection.stream;
    const encrypted = Boolean(stream?.encrypted);
    const authorized = stream?.authorized === true;
    if (!db.ssl) {
      if (isLoopback) return { status: 'WARN', detail: 'no TLS on a loopback address (acceptable locally only)' };
      throw new Error('DB_SSL is off for a non-local host: set DB_SSL=true');
    }
    if (db.ssl.rejectUnauthorized === false) throw new Error('DB_SSL_REJECT_UNAUTHORIZED=false: certificates are not verified, set it to true');
    if (!encrypted || !authorized) throw new Error(`encrypted=${encrypted} authorized=${authorized}`);
    const cipher = stream.getCipher?.();
    return `${stream.getProtocol?.() ?? 'TLS'} ${cipher?.name ?? ''}, certificate verified`;
  });

  let isTidb = false;
  await step('selected database and server identity', async () => {
    const [[row]] = await a.query('SELECT DATABASE() AS db, VERSION() AS version, @@version_comment AS comment');
    if (row.db !== db.database) {
      aborted = true;
      throw new Error(`selected database is "${row.db}", expected "${db.database}"`);
    }
    isTidb = /tidb/i.test(`${row.version} ${row.comment}`);
    const major = Number.parseInt(String(row.version).replace(/^5\.7\.25-TiDB-v/i, '8.'), 10);
    return `${isTidb ? 'TiDB-compatible' : 'MySQL'} ${row.version}${major < 8 && !isTidb ? ' (older than 8.0!)' : ''}`;
  });

  if (aborted) throw new Error('connected database differs from the configured one; aborting before any write');
  await step('limits and defaults', async () => {
    const want = ['max_allowed_packet', 'max_connections', 'character_set_server', 'collation_server', 'sql_mode', 'transaction_isolation', 'time_zone', 'innodb_lock_wait_timeout'];
    const [rows] = await a.query('SHOW VARIABLES WHERE Variable_name IN (?)', [want]);
    const v = Object.fromEntries(rows.map((r) => [r.Variable_name, r.Value]));
    const packet = Number(v.max_allowed_packet);
    const parts = [`max_allowed_packet=${Math.round(packet / 1048576)}MiB`, `max_connections=${v.max_connections ?? 'n/a'}`, `isolation=${v.transaction_isolation ?? 'n/a'}`, `charset=${v.character_set_server ?? 'n/a'}`];
    if (packet < 8 * 1048576) return { status: 'FAIL', detail: `${parts.join(', ')}; at least 8 MiB is needed for a 5 MiB row (16 MiB recommended)` };
    if (packet < 16 * 1048576) return { status: 'WARN', detail: `${parts.join(', ')}; 16 MiB recommended` };
    const conn = Number(v.max_connections);
    if (conn && conn < 20) return { status: 'WARN', detail: `${parts.join(', ')}; Mirro uses up to DB_POOL_SIZE x 3 processes plus 1 migration connection` };
    return parts.join(', ');
  });

  // ---- scratch tables (own prefix only) ----
  await step('create scratch tables (InnoDB, utf8mb4_unicode_ci, FK, UNIQUE, JSON, LONGBLOB, DATETIME(3), AUTO_INCREMENT)', async () => {
    const q = async (sql) => a.query(sql);
    await q(`CREATE TABLE ${t('parent')} (id CHAR(36) NOT NULL, email VARCHAR(190) NOT NULL, n INT NOT NULL DEFAULT 0, PRIMARY KEY (id), UNIQUE KEY uq_email (email)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    created.push('parent');
    await q(`CREATE TABLE ${t('child')} (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, parent_id CHAR(36) NOT NULL, slot CHAR(36) NULL, kind ENUM('a','b') NOT NULL DEFAULT 'a', doc JSON NULL, at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), upd DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3), PRIMARY KEY (id), UNIQUE KEY uq_slot (slot), CONSTRAINT fk_child_parent FOREIGN KEY (parent_id) REFERENCES ${t('parent')} (id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    created.push('child');
    await q(`CREATE TABLE ${t('restrict_child')} (id CHAR(36) NOT NULL, parent_id CHAR(36) NOT NULL, PRIMARY KEY (id), CONSTRAINT fk_rc_parent FOREIGN KEY (parent_id) REFERENCES ${t('parent')} (id) ON DELETE RESTRICT) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    created.push('restrict_child');
    await q(`CREATE TABLE ${t('blob')} (id INT NOT NULL, seq BIGINT UNSIGNED NOT NULL, data LONGBLOB NOT NULL, PRIMARY KEY (id, seq)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    created.push('blob');
  });

  await step('5 MiB binary round trip (LONGBLOB, byte-exact)', async () => {
    const data = crypto.randomBytes(5 * 1024 * 1024);
    await a.execute(`INSERT INTO ${t('blob')} (id, seq, data) VALUES (1, 1, ?)`, [data]);
    const [[row]] = await b.execute(`SELECT data, LENGTH(data) AS n FROM ${t('blob')} WHERE id = 1 AND seq = 1`);
    const same = Buffer.compare(row.data, data) === 0 && Number(row.n) === data.length;
    if (!same) throw new Error('bytes differ after the round trip');
    return `${data.length} bytes, sha256 equal, read through a second session`;
  });

  await step('Yjs document (2,000 objects) stored in LONGBLOB and restored', async () => {
    const doc = new Y.Doc();
    doc.transact(() => {
      for (let i = 0; i < 2000; i++) createObject(doc, { type: 'sticky', x: i * 3, y: i % 50, w: 120, h: 80, text: `note ${i} ✓` });
    });
    const state = Buffer.from(Y.encodeStateAsUpdate(doc));
    await a.execute(`INSERT INTO ${t('blob')} (id, seq, data) VALUES (2, 1, ?)`, [state]);
    const [[row]] = await b.execute(`SELECT data FROM ${t('blob')} WHERE id = 2 AND seq = 1`);
    const restored = new Y.Doc();
    Y.applyUpdate(restored, new Uint8Array(row.data));
    if (listObjects(restored).length !== 2000 || snapshotJson(restored) !== snapshotJson(doc)) throw new Error('restored document differs');
    return `${(state.length / 1024).toFixed(0)} KiB state, 2000 objects identical`;
  });

  await step('transaction COMMIT is visible to another session; ROLLBACK is not', async () => {
    await a.beginTransaction();
    await a.execute(`INSERT INTO ${t('parent')} (id, email) VALUES ('c1', 'commit@x.test')`);
    const [before] = await b.execute(`SELECT id FROM ${t('parent')} WHERE id = 'c1'`);
    await a.commit();
    const [after] = await b.execute(`SELECT id FROM ${t('parent')} WHERE id = 'c1'`);
    await a.beginTransaction();
    await a.execute(`INSERT INTO ${t('parent')} (id, email) VALUES ('r1', 'rollback@x.test')`);
    await a.rollback();
    const [rolled] = await b.execute(`SELECT id FROM ${t('parent')} WHERE id = 'r1'`);
    if (before.length !== 0 || after.length !== 1 || rolled.length !== 0) throw new Error(`before=${before.length} after=${after.length} rolledBack=${rolled.length}`);
  });

  await step('SELECT ... FOR UPDATE blocks a second session until the first commits', async () => {
    await a.execute(`INSERT INTO ${t('parent')} (id, email, n) VALUES ('lock1', 'lock@x.test', 0)`);
    await a.beginTransaction();
    await a.execute(`SELECT n FROM ${t('parent')} WHERE id = 'lock1' FOR UPDATE`);
    await b.query('SET SESSION innodb_lock_wait_timeout = 10').catch(() => {});
    const started = Date.now();
    let finishedAt = 0;
    const blocked = b.execute(`UPDATE ${t('parent')} SET n = n + 10 WHERE id = 'lock1'`).then(() => { finishedAt = Date.now(); });
    await sleep(1200);
    const stillWaiting = finishedAt === 0;
    await a.execute(`UPDATE ${t('parent')} SET n = n + 1 WHERE id = 'lock1'`);
    await a.commit();
    await blocked;
    const [[row]] = await a.execute(`SELECT n FROM ${t('parent')} WHERE id = 'lock1'`);
    if (!stillWaiting) throw new Error('the second session was NOT blocked: row locks do not exclude writers');
    if (Number(row.n) !== 11) throw new Error(`lost update: n=${row.n}, expected 11`);
    return `second session waited ${finishedAt - started} ms, final value 11 (no lost update)`;
  });

  await step('GET_LOCK / RELEASE_LOCK exclude across sessions (migration runner, AI quota)', async () => {
    const name = `${P}lock`;
    const [[g1]] = await a.query('SELECT GET_LOCK(?, 2) AS got', [name]);
    const [[g2]] = await b.query('SELECT GET_LOCK(?, 1) AS got', [name]);
    const [[rel]] = await a.query('SELECT RELEASE_LOCK(?) AS r', [name]);
    const [[g3]] = await b.query('SELECT GET_LOCK(?, 2) AS got', [name]);
    await b.query('SELECT RELEASE_LOCK(?)', [name]).catch(() => {});
    if (Number(g1.got) !== 1) throw new Error('first GET_LOCK did not return 1');
    if (Number(g2.got) !== 0) throw new Error(`second session got the same lock (GET_LOCK returned ${g2.got}): advisory locks do not exclude`);
    if (Number(rel.r) !== 1 || Number(g3.got) !== 1) throw new Error('lock was not released or re-acquired');
    return 'exclusive, released and re-acquired';
  });

  await step('JSON columns round trip (unicode, nesting, numbers) and JSON functions', async () => {
    await a.execute(`INSERT INTO ${t('parent')} (id, email) VALUES ('j1', 'json@x.test')`);
    const doc = { a: [1, 2.5, { b: 'héllo ✓ 😀' }], big: 9007199254740991, nested: { empty: [], nul: null, t: true } };
    const [ins] = await a.execute(`INSERT INTO ${t('child')} (parent_id, doc) VALUES ('j1', ?)`, [JSON.stringify(doc)]);
    const [[row]] = await b.execute(`SELECT doc, JSON_EXTRACT(doc, '$.a[2].b') AS b FROM ${t('child')} WHERE id = ?`, [ins.insertId]);
    const back = typeof row.doc === 'string' ? JSON.parse(row.doc) : row.doc;
    if (JSON.stringify(back) !== JSON.stringify(doc) && JSON.stringify(Object.keys(back).sort()) !== JSON.stringify(Object.keys(doc).sort())) throw new Error('JSON differs after the round trip');
    if (back.a[2].b !== 'héllo ✓ 😀' || back.big !== doc.big) throw new Error('JSON content differs');
    if (String(row.b).replace(/"/g, '') !== 'héllo ✓ 😀') throw new Error('JSON_EXTRACT differs');
  });

  await step('AUTO_INCREMENT BIGINT UNSIGNED ids are returned and increase', async () => {
    const [r1] = await a.execute(`INSERT INTO ${t('child')} (parent_id) VALUES ('j1')`);
    const [r2] = await a.execute(`INSERT INTO ${t('child')} (parent_id) VALUES ('j1')`);
    if (!(BigInt(r2.insertId) > BigInt(r1.insertId))) throw new Error(`ids not increasing: ${r1.insertId}, ${r2.insertId}`);
    return `ids ${r1.insertId} then ${r2.insertId} (TiDB ids may jump; Mirro only needs them to increase)`;
  });

  await step('foreign keys are enforced (missing parent, RESTRICT, CASCADE)', async () => {
    const missing = await errnoOf(a.execute(`INSERT INTO ${t('child')} (parent_id) VALUES ('does-not-exist')`));
    await a.execute(`INSERT INTO ${t('parent')} (id, email) VALUES ('fk1', 'fk@x.test')`);
    await a.execute(`INSERT INTO ${t('restrict_child')} (id, parent_id) VALUES ('rc1', 'fk1')`);
    const restricted = await errnoOf(a.execute(`DELETE FROM ${t('parent')} WHERE id = 'fk1'`));
    await a.execute(`INSERT INTO ${t('child')} (parent_id) VALUES ('j1')`);
    await a.execute(`DELETE FROM ${t('parent')} WHERE id = 'j1'`);
    const [orphans] = await a.execute(`SELECT id FROM ${t('child')} WHERE parent_id = 'j1'`);
    const fails = [];
    if (missing !== 1452) fails.push(`insert with a missing parent was not refused (${missing})`);
    if (restricted !== 1451) fails.push(`delete of a referenced parent was not refused (${restricted})`);
    if (orphans.length !== 0) fails.push(`ON DELETE CASCADE left ${orphans.length} rows`);
    if (fails.length) throw new Error(fails.join('; '));
    return 'errors 1452 and 1451 raised, CASCADE removed children';
  });

  await step('UNIQUE constraints: duplicate error, INSERT IGNORE, ON DUPLICATE KEY UPDATE, multiple NULLs, case-insensitive email', async () => {
    await a.execute(`INSERT INTO ${t('parent')} (id, email) VALUES ('u1', 'Case@x.test')`);
    const dup = await errnoOf(a.execute(`INSERT INTO ${t('parent')} (id, email) VALUES ('u2', 'case@X.test')`));
    const [ig] = await a.execute(`INSERT IGNORE INTO ${t('parent')} (id, email) VALUES ('u3', 'CASE@x.test')`);
    const [od] = await a.execute(`INSERT INTO ${t('parent')} (id, email, n) VALUES ('u1', 'other@x.test', 5) ON DUPLICATE KEY UPDATE n = VALUES(n)`);
    const [[row]] = await a.execute(`SELECT n FROM ${t('parent')} WHERE id = 'u1'`);
    await a.execute(`INSERT INTO ${t('parent')} (id, email) VALUES ('u4', 'nulls@x.test')`);
    await a.execute(`INSERT INTO ${t('child')} (parent_id, slot) VALUES ('u4', NULL)`);
    await a.execute(`INSERT INTO ${t('child')} (parent_id, slot) VALUES ('u4', NULL)`); // several NULLs allowed (ai_jobs.active_board_id)
    await a.execute(`INSERT INTO ${t('child')} (parent_id, slot) VALUES ('u4', 'slot-1')`);
    const slotDup = await errnoOf(a.execute(`INSERT INTO ${t('child')} (parent_id, slot) VALUES ('u4', 'slot-1')`));
    const fails = [];
    if (dup !== 1062) fails.push(`case-different e-mail was accepted (${dup}); the collation is not case-insensitive`);
    if (Number(ig.affectedRows) !== 0) fails.push('INSERT IGNORE inserted a duplicate');
    if (Number(row.n) !== 5 || ![1, 2].includes(Number(od.affectedRows))) fails.push('ON DUPLICATE KEY UPDATE did not update');
    if (slotDup !== 1062) fails.push(`duplicate non-NULL unique value accepted (${slotDup})`);
    if (fails.length) throw new Error(fails.join('; '));
  });

  await step('DATETIME(3) keeps milliseconds in UTC; ON UPDATE CURRENT_TIMESTAMP(3) works', async () => {
    const when = new Date('2026-12-24T10:11:12.345Z');
    await a.execute(`INSERT INTO ${t('parent')} (id, email) VALUES ('d1', 'date@x.test')`);
    const [ins] = await a.execute(`INSERT INTO ${t('child')} (parent_id, at) VALUES ('d1', ?)`, [when]);
    const [[row]] = await b.execute(`SELECT at, upd FROM ${t('child')} WHERE id = ?`, [ins.insertId]);
    if (new Date(row.at).getTime() !== when.getTime()) throw new Error(`stored ${new Date(row.at).toISOString()} instead of ${when.toISOString()}`);
    await sleep(30);
    await a.execute(`UPDATE ${t('child')} SET kind = 'b' WHERE id = ?`, [ins.insertId]);
    const [[after]] = await b.execute(`SELECT upd FROM ${t('child')} WHERE id = ?`, [ins.insertId]);
    if (new Date(after.upd).getTime() <= new Date(row.upd).getTime()) throw new Error('ON UPDATE CURRENT_TIMESTAMP(3) did not change the value');
  });

  // ---- the ALTER TABLE shape that migrations 0002, 0005 and 0007 use ----
  await step('dependent multi-clause ALTER TABLE: one statement is informational, statement-by-statement (what the runner uses on TiDB) must work', async () => {
    await a.query(`CREATE TABLE ${t('alt')} (id INT NOT NULL, base INT NULL, PRIMARY KEY (id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    created.push('alt');
    const one = `ALTER TABLE ${t('alt')} ADD COLUMN c1 INT NULL AFTER base, ADD COLUMN c2 INT NULL AFTER c1, ADD KEY k_c1 (c1), ADD UNIQUE KEY u_c1c2 (c1, c2)`;
    const oneErr = await errnoOf(a.query(one));
    if (oneErr === null) await a.query(`ALTER TABLE ${t('alt')} DROP INDEX u_c1c2, DROP INDEX k_c1, DROP COLUMN c2, DROP COLUMN c1`);
    // the exact statements the runner would send
    const steps = planSteps(one, { splitAlter: true });
    for (const s of steps) {
      if (await stepAlreadyApplied(a, s)) continue;
      await a.query(s.sql);
    }
    const [cols] = await a.query(`SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [`${P}alt`]);
    const [idx] = await a.query(`SELECT DISTINCT INDEX_NAME AS i FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [`${P}alt`]);
    const names = cols.map((r) => r.c).join(',');
    const indexes = idx.map((r) => r.i).sort().join(',');
    if (names !== 'id,base,c1,c2') throw new Error(`columns after the statement-by-statement form: ${names}`);
    if (indexes !== 'PRIMARY,k_c1,u_c1c2') throw new Error(`indexes after the statement-by-statement form: ${indexes}`);
    // resuming must be harmless
    for (const s of steps) if (!(await stepAlreadyApplied(a, s))) throw new Error('a completed step is not recognised as already applied');
    if (oneErr !== null) return { status: 'WARN', detail: `a single multi-clause statement is refused here (error ${oneErr}); the runner therefore sends the clauses one at a time, which works (${steps.length} steps, columns and indexes correct)` };
    return `both forms work; the runner uses statement-by-statement on TiDB only (${steps.length} steps)`;
  });

  // ---- Mirro's migrations ----
  if (args.has('--skip-migrations')) record('Mirro migrations (0001..0007)', 'SKIP', '--skip-migrations given');
  else {
    await step('Mirro migrations (0001..0007) apply and match the expected tables', async () => {
      const before = await getMigrationStatus({ db });
      if (before.applied.length > 0 || before.tables.includes('schema_migrations')) {
        if (before.pending.length || before.drift.length || before.missingTables.length) throw new Error(`database has an incomplete or edited migration history (pending ${before.pending.length}, drift ${before.drift.length}, missing tables ${before.missingTables.length})`);
        return { status: 'SKIP', detail: `already migrated (${before.applied.length} files); use npm run db:check` };
      }
      const foreign = before.tables.filter((n) => !n.startsWith(P));
      if (foreign.length) throw new Error(`the database is not empty (${foreign.length} unrelated tables); use a dedicated empty candidate database`);
      const r = await runMigrations({ db, createDatabase: false });
      const after = await getMigrationStatus({ db });
      if (after.pending.length || after.missingTables.length) throw new Error(`after migrating: pending ${after.pending.join(',') || 'none'}, missing tables ${after.missingTables.join(',') || 'none'}`);
      return `applied ${r.applied.length} files (${r.splitAlter ? 'ALTER TABLE sent clause by clause' : 'files sent whole'}), ${after.tables.filter((n) => !n.startsWith(P)).length} Mirro tables present`;
    });
  }
} catch (err) {
  record('check aborted', 'FAIL', String(err.message).slice(0, 160));
} finally {
  // Drop ONLY the scratch tables this run created (children first).
  for (const name of [...created].reverse()) {
    if (!/^[a-z_]+$/.test(name)) continue;
    await (conns[0] ?? null)?.query(`DROP TABLE IF EXISTS ${t(name)}`).catch(() => {});
  }
  for (const c of conns) await c.end().catch(() => {});
}

const failed = results.filter((r) => r.status === 'FAIL').length;
const warned = results.filter((r) => r.status === 'WARN').length;
if (asJson) console.log(JSON.stringify({ database: db.database, prefix: P, failed, warned, results }, null, 2));
else console.log(`\n${failed === 0 ? 'No incompatibilities found' : `${failed} FAILED`}${warned ? `, ${warned} warning(s)` : ''}. ${results.length} checks. Scratch tables dropped.`);
process.exit(failed ? 1 : 0);
