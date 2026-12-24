import { Router } from 'express';

/**
 * GET /api/health: live health of the API and the services it depends on.
 * 200 when the database is reachable, 503 when it is not. Other services being down only degrades the status.
 */
export function createHealthRouter({ config, probes, version = '0.0.0' }) {
  const router = Router();
  router.get('/health', async (_req, res) => {
    const [database, realtime, worker] = await Promise.all([probes.database(), probes.realtime(), probes.worker()]);
    const dbUp = database.status === 'up';
    const allUp = dbUp && realtime.status === 'up' && worker.status === 'up';
    res.status(dbUp ? 200 : 503).json({
      status: !dbUp ? 'down' : allUp ? 'ok' : 'degraded',
      service: 'server',
      version,
      env: config.env,
      evalEnabled: config.evalEnabled,
      uptimeSec: Math.round(process.uptime()),
      time: new Date().toISOString(),
      checks: { database, realtime, worker },
    });
  });
  return router;
}
