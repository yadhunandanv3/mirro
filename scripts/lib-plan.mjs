import fs from 'node:fs';
import path from 'node:path';

/**
 * Decide the ports, bind addresses and internal URLs of the three production processes from the launcher's environment.
 * Pure function (no side effects) so it can be unit-tested.
 *
 * The host injects ONE public port in PORT. It belongs to the API only. The realtime service and the worker get their own private
 * loopback ports (REALTIME_PORT / WORKER_PORT, default 5001 / 5002) and PORT is removed from their environment, so a shared PORT can
 * never make two processes bind the same port. The API reaches realtime and the worker through those loopback URLs.
 */
export function planServices(env, root) {
  const num = (v, d) => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 && n < 65536 ? n : d;
  };
  const publicPort = num(env.PORT || env.SERVER_PORT, 5000);
  const realtimePort = num(env.REALTIME_PORT, 5001);
  const workerPort = num(env.WORKER_PORT, 5002);
  if (new Set([publicPort, realtimePort, workerPort]).size !== 3) {
    throw new Error(`The API (${publicPort}), realtime (${realtimePort}) and worker (${workerPort}) ports must all be different; set REALTIME_PORT / WORKER_PORT`);
  }
  const base = { ...env };
  delete base.PORT;
  const realtimeUrl = `http://127.0.0.1:${realtimePort}`;
  const workerUrl = `http://127.0.0.1:${workerPort}`;
  const dist = path.join(root, 'client', 'dist');
  // A relative CLIENT_DIST_DIR is relative to the project root (the API runs in server/, so it must be resolved here).
  const clientDist = env.CLIENT_DIST_DIR ? path.resolve(root, env.CLIENT_DIST_DIR) : fs.existsSync(path.join(dist, 'index.html')) ? dist : undefined;
  if (!clientDist && env.NODE_ENV === 'production' && env.SERVE_CLIENT !== 'false') {
    throw new Error('client/dist/index.html not found: run `npm run build` before `npm start` (or set SERVE_CLIENT=false to run the API without the web client and the /ws proxy)');
  }

  const server = {
    ...base,
    SERVER_PORT: String(publicPort),
    SERVER_HOST: env.SERVER_HOST || '0.0.0.0',
    REALTIME_INTERNAL_URL: realtimeUrl,
    WORKER_INTERNAL_URL: workerUrl,
    ...(clientDist ? { CLIENT_DIST_DIR: clientDist } : {}),
  };
  const realtime = { ...base, REALTIME_PORT: String(realtimePort), REALTIME_HOST: '127.0.0.1' };
  const worker = { ...base, WORKER_PORT: String(workerPort), WORKER_HOST: '127.0.0.1', REALTIME_INTERNAL_URL: realtimeUrl };
  return [
    { name: 'server', cwd: 'server', entry: 'src/index.js', env: server, port: publicPort, host: server.SERVER_HOST },
    { name: 'realtime', cwd: 'realtime', entry: 'src/index.js', env: realtime, port: realtimePort, host: '127.0.0.1' },
    { name: 'worker', cwd: 'worker', entry: 'src/index.js', env: worker, port: workerPort, host: '127.0.0.1' },
  ];
}
