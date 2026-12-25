/**
 * Connection pre-flight for the hosted test database: one TLS connection, `SELECT DATABASE()`, nothing written.
 *   node database/ping.js --expect-db=NAME --remote-only [--dry-run]
 * Gives a plain explanation for the common failures (wrong user name or password) without printing any credential.
 */
import mysql from 'mysql2/promise';
import { baseShape, buildEnvSchema, dbShape, ConfigError, formatConfigError, getDbConfig, loadRootEnv, parseConfig } from '@mirro/shared/config';

const args = process.argv.slice(2);
loadRootEnv();
let db;
try {
  db = getDbConfig(parseConfig(buildEnvSchema({ ...baseShape, ...dbShape }), process.env, 'database'));
} catch (err) {
  if (err instanceof ConfigError) (console.error(formatConfigError(err)), process.exit(1));
  throw err;
}
const refuse = (m) => (console.error(`Refusing to run: ${m}`), process.exit(1));
const expected = (args.find((a) => a.startsWith('--expect-db=')) ?? '').slice('--expect-db='.length);
const loopback = ['127.0.0.1', 'localhost', '::1', '0.0.0.0'].includes(String(db.host).toLowerCase()) || /^127\./.test(db.host);
if (!db.configured) refuse('DB_USER is not set.');
if (!/^mirro_[a-z0-9_]*(test|compat)[a-z0-9_]*$/.test(db.database)) refuse(`database "${db.database}" is not an allowed test/candidate database.`);
if (expected && expected !== db.database) refuse(`DB_NAME is "${db.database}" but --expect-db requires "${expected}".`);
if (args.includes('--remote-only') && loopback) refuse('--remote-only was given but the host is a loopback address.');
if (db.ssl && db.ssl.rejectUnauthorized === false) refuse('certificate verification is disabled.');
if (args.includes('--dry-run')) (console.log('Dry run: the guards passed; no connection was attempted.'), process.exit(0));

try {
  const conn = await mysql.createConnection({ host: db.host, port: db.port, user: db.user, password: db.password, database: db.database, ssl: db.ssl, serverPublicKey: db.serverPublicKey, connectTimeout: 15_000 });
  const [[row]] = await conn.query('SELECT DATABASE() AS name');
  const tls = conn.connection.stream?.encrypted ? `TLS ${conn.connection.stream.authorized ? 'verified' : 'NOT verified'}` : 'no TLS';
  await conn.end();
  console.log(`Connection OK: database "${row.name}", ${tls}.`);
} catch (err) {
  if (err.code === 'ER_ACCESS_DENIED_ERROR') console.error('The database refused the user name or password (error 1045). Check what was typed (each run asks again) and run the command again. Nothing was written.');
  else if (err.code === 'ENOTFOUND' || err.code === 'ECONNREFUSED' || err.code === 'ETIMEDOUT') console.error(`Cannot reach the database host (${err.code}). Check the host name and your network. Nothing was written.`);
  else console.error(`Cannot connect: ${err.code ?? err.name}: ${String(err.message).slice(0, 140)}`);
  process.exit(1);
}
