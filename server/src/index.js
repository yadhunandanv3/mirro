import { readFileSync } from 'node:fs';
import { ConfigError, formatConfigError } from '@mirro/shared/config';
import { closePool, createPool, pingDatabase } from '@mirro/shared/db';
import { createLogger } from '@mirro/shared/logger';
import { createApp } from './app.js';
import { loadServerConfig } from './config.js';
import { attachWsProxy } from './wsProxy.js';
import { pickRealtime, pickWorker, probeHttpHealth } from './services/probes.js';

const logger = createLogger({ service: 'server' });
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

let config;
try {
  config = loadServerConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(formatConfigError(err));
    process.exit(1);
  }
  throw err;
}

const pool = config.db.configured ? createPool(config.db) : null;
if (!pool) logger.warn('database not configured: set DB_USER and DB_PASSWORD in .env');
if (!config.jwtSecret) logger.warn('JWT_SECRET is not set: the application API is disabled until it is (see .env.example)');
// Feature routes need both a database and a signing secret; health is always available.
const appDb = pool && config.jwtSecret ? pool : undefined;
if (appDb) {
  const status = await pingDatabase(pool, config.probeTimeoutMs);
  if (status.status !== 'up') logger.warn('database is not reachable yet; API requests will fail until it is', { reason: status.error });
}

const probes = {
  database: () => pingDatabase(pool, config.probeTimeoutMs),
  realtime: () => probeHttpHealth(config.realtimeUrl, { timeoutMs: config.probeTimeoutMs, pick: pickRealtime }),
  worker: () => probeHttpHealth(config.workerUrl, { timeoutMs: config.probeTimeoutMs, pick: pickWorker }),
};

const app = createApp({ config, probes, logger, version, db: appDb });
const onListening = () => {
  logger.info('server listening', { host: config.host ?? 'all interfaces', port: config.port, env: config.env, evalEnabled: config.evalEnabled, wsProxy: config.wsProxy.enabled });
};
const server = config.host ? app.listen(config.port, config.host, onListening) : app.listen(config.port, onListening);
server.on('error', (err) => {
  logger.error('server could not start', { code: err?.code, port: config.port });
  process.exit(1);
});
const wsProxy = config.wsProxy.enabled
  ? attachWsProxy(server, { realtimeUrl: config.realtimeUrl, corsOrigins: config.corsOrigins, allowedHosts: config.allowedHosts, maxConnections: config.wsProxy.maxConnections, connectTimeoutMs: config.wsProxy.connectTimeoutMs }, logger)
  : null;

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('shutting down', { signal });
  const force = setTimeout(() => {
    logger.error('forced exit after timeout');
    process.exit(1);
  }, 10000);
  force.unref();
  // New WebSocket tunnels stop at once; the realtime service closes the existing ones itself (it flushes, then sends 1012).
  await wsProxy?.close({ graceMs: 4000 }).catch(() => {});
  server.close(async () => {
    await closePool(pool).catch(() => {});
    logger.info('shutdown complete');
    process.exit(0);
  });
  server.closeIdleConnections();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => logger.error('unhandled rejection', { err }));
