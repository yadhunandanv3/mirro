import { ConfigError, buildEnvSchema, baseShape, dbShape, formatConfigError, getDbConfig, loadRootEnv, parseConfig } from '@mirro/shared/config';
import { runMigrations } from './lib/runner.js';

loadRootEnv();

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

if (!config.configured) {
  console.error('DB_USER is not set. Add your MySQL credentials to the .env file in the project root (see .env.example), then run again.');
  process.exit(1);
}

console.log(`Migrating database "${config.database}" on ${config.host}:${config.port} as ${config.user}`);
try {
  // --no-create-db: a hosted database user often cannot run CREATE DATABASE; the (empty) database must then already exist.
  const result = await runMigrations({ db: config, createDatabase: !process.argv.includes('--no-create-db'), splitAlter: process.argv.includes('--split-alter') ? true : process.argv.includes('--no-split-alter') ? false : 'auto', log: (line) => console.log(`  ${line}`) });
  console.log(`Done. Applied ${result.applied.length}, already applied ${result.skipped.length}, total ${result.total}.`);
} catch (err) {
  console.error(`Migration failed: ${err.code ? `[${err.code}] ` : ''}${err.message}`);
  if (err.code === 'ER_ACCESS_DENIED_ERROR') console.error('Check DB_USER / DB_PASSWORD in .env.');
  if (err.code === 'ECONNREFUSED') console.error('MySQL is not reachable. Check DB_HOST / DB_PORT and that MySQL is running.');
  process.exit(1);
}
