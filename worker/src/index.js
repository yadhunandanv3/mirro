import { readFileSync } from 'node:fs';
import { ConfigError, formatConfigError } from '@mirro/shared/config';
import { closePool, createPool, pingDatabase } from '@mirro/shared/db';
import { createLogger } from '@mirro/shared/logger';
import { loadWorkerConfig } from './config.js';
import { createEngine } from './engine.js';
import { createProvider } from './providers/index.js';
import { createWorkerServer } from './server.js';

const logger = createLogger({ service: 'worker' });
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

let config;
try {
  config = loadWorkerConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(formatConfigError(err));
    process.exit(1);
  }
  throw err;
}

const pool = config.db.configured ? createPool(config.db) : null;
if (!pool) logger.warn('database not configured: set DB_USER and DB_PASSWORD in .env');

if (config.aiStatus.configured) {
  logger.info('AI provider configured', { provider: config.aiStatus.provider, model: config.ai.model });
} else {
  logger.warn(`AI is not configured: missing ${config.aiStatus.missing.join(', ')}. AI jobs will be rejected until it is set.`, {
    provider: config.aiStatus.provider,
  });
}

const dbAtStart = await pingDatabase(pool, config.dbProbeTimeoutMs);
if (dbAtStart.status === 'up') logger.info('database reachable', { latencyMs: dbAtStart.latencyMs });
else logger.warn('database not reachable', { reason: dbAtStart.error });

const provider = createProvider(config);
const engine = pool ? createEngine({ pool, config, provider, logger }) : null;
if (engine) engine.start();
else logger.warn('AI job processing is off: the database is not configured');

const worker = createWorkerServer({ config, version, engine, probeDatabase: () => pingDatabase(pool, config.dbProbeTimeoutMs) });
const address = await worker.start();
logger.info('worker listening', { port: address.port, workerId: config.aiEngine.workerId, provider: provider.name, rpmLimit: config.aiEngine.rpmLimit, dailyLimit: config.aiEngine.dailyLimit });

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
  await engine?.stop().catch(() => {});
  await worker.stop().catch(() => {});
  await closePool(pool).catch(() => {});
  logger.info('shutdown complete');
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => logger.error('unhandled rejection', { err }));
