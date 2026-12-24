import { readFileSync } from 'node:fs';
import { ConfigError, formatConfigError } from '@mirro/shared/config';
import { closePool, createPool, pingDatabase } from '@mirro/shared/db';
import { createLogger } from '@mirro/shared/logger';
import { loadRealtimeConfig } from './config.js';
import { createRealtimeServer } from './server.js';

const logger = createLogger({ service: 'realtime' });
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

let config;
try {
  config = loadRealtimeConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(formatConfigError(err));
    process.exit(1);
  }
  throw err;
}

const pool = config.db.configured ? createPool(config.db) : null;
if (!pool) logger.warn('database not configured: set DB_USER and DB_PASSWORD in .env');
if (!config.jwtSecret) logger.warn('JWT_SECRET is not set: WebSocket authentication is disabled until it is (see .env.example)');

const realtime = createRealtimeServer({
  config,
  logger,
  version,
  db: pool ?? undefined,
  probeDatabase: () => pingDatabase(pool, config.dbProbeTimeoutMs),
});

const address = await realtime.start();
logger.info('realtime listening', { port: address.port, auth: Boolean(pool && config.jwtSecret), devEcho: config.devEnabled, maxSyncBytes: config.maxSyncBytes });

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('shutting down: flushing rooms to MySQL', { signal });
  // The flush itself is bounded by REALTIME_SHUTDOWN_FLUSH_MS; this is only the outer safety limit.
  const force = setTimeout(() => {
    logger.error('forced exit after timeout');
    process.exit(1);
  }, config.shutdownFlushMs + 10000);
  force.unref();
  await realtime.stop().catch((err) => logger.error('error while stopping', { err }));
  await closePool(pool).catch(() => {});
  logger.info('shutdown complete');
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => logger.error('unhandled rejection', { err }));
