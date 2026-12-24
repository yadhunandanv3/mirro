import { ConfigError, buildEnvSchema, baseShape, dbShape, formatConfigError, getDbConfig, loadRootEnv, parseConfig } from '@mirro/shared/config';
import { getMigrationStatus } from './lib/runner.js';

loadRootEnv();

const ok = (msg) => console.log(`  [ok]   ${msg}`);
const warn = (msg) => console.log(`  [warn] ${msg}`);
const fail = (msg) => console.log(`  [FAIL] ${msg}`);
let failures = 0;

let config;
try {
  config = getDbConfig(parseConfig(buildEnvSchema({ ...baseShape, ...dbShape }), process.env, 'database'));
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(formatConfigError(err));
    process.exit(1);
  }
  throw err;
}

console.log('Mirro database check (read-only)');
if (!config.configured) {
  fail('DB_USER is not set. Add MySQL credentials to the .env file in the project root (copy from .env.example).');
  process.exit(1);
}
ok(`Target: ${config.host}:${config.port}, database "${config.database}", user "${config.user}", TLS ${config.ssl ? 'on' : 'off'}`);

try {
  const status = await getMigrationStatus({ db: config });
  const major = Number.parseInt(status.serverVersion, 10);
  if (major >= 8) ok(`MySQL ${status.serverVersion}`);
  else {
    fail(`MySQL ${status.serverVersion} is older than 8.0`);
    failures++;
  }
  if (status.maxAllowedPacket >= 16 * 1024 * 1024) ok(`max_allowed_packet ${Math.round(status.maxAllowedPacket / 1048576)} MiB`);
  else warn(`max_allowed_packet is ${Math.round(status.maxAllowedPacket / 1048576)} MiB; boards with large snapshots need at least 16 MiB`);

  if (!status.databaseExists) {
    fail(`Database "${config.database}" does not exist. Run: npm run db:migrate`);
    failures++;
  } else {
    ok(`Database "${config.database}" exists with ${status.tables.length} tables`);
    if (status.drift.length) {
      fail(`Applied migration files were edited after being applied: ${status.drift.join(', ')}`);
      failures++;
    }
    if (status.pending.length) {
      fail(`Pending migrations: ${status.pending.join(', ')}. Run: npm run db:migrate`);
      failures++;
    } else ok(`All ${status.applied.length} migration(s) applied`);
    if (status.missingTables.length && !status.pending.length) {
      fail(`Missing tables: ${status.missingTables.join(', ')}`);
      failures++;
    }
  }
} catch (err) {
  fail(`Cannot connect: ${err.code ?? err.name}`);
  if (err.code === 'ECONNREFUSED') console.log('         MySQL is not reachable. Check DB_HOST / DB_PORT and that MySQL is running.');
  if (err.code === 'ER_ACCESS_DENIED_ERROR') console.log('         Access denied. Check DB_USER / DB_PASSWORD in .env.');
  failures++;
}

console.log(failures === 0 ? 'Result: OK' : `Result: ${failures} problem(s)`);
process.exit(failures === 0 ? 0 : 1);
