import http from 'node:http';

/**
 * The worker's HTTP surface is a health endpoint only. Job polling and processing run in the AI engine (engine.js); when one is
 * passed in, the health body reports its state. It also reports whether AI is configured (names only, never keys).
 */
export function createWorkerServer({ config, probeDatabase, version = '0.0.0', engine = null }) {
  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (req.method === 'GET' && path === '/health') {
      const database = await probeDatabase();
      const dbUp = database.status === 'up';
      const quota = engine && dbUp ? await engine.quota.snapshot().catch(() => null) : null;
      res.writeHead(dbUp ? 200 : 503, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          status: dbUp ? 'ok' : 'degraded',
          service: 'worker',
          version,
          uptimeSec: Math.round(process.uptime()),
          database,
          ai: config.aiStatus,
          queue: engine
            ? { processing: true, workerId: engine.workerId, activeJobs: engine.activeJobs, provider: engine.provider.name, quota }
            : { processing: false },
        }),
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'not_found', message: 'Route not found' } }));
  });

  return {
    server,
    start(port = config.port) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        const onListening = () => {
          server.off('error', reject);
          resolve(server.address());
        };
        if (config.host) server.listen(port, config.host, onListening);
        else server.listen(port, onListening);
      });
    },
    stop() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
