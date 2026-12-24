// Test-only process supervisor for the end-to-end run. It starts the real realtime service (against mirro_test_db) and lets
// the Playwright specs stop and restart it over HTTP, which is how the "realtime restart" scenarios are exercised for real.
// It listens only on 127.0.0.1 and exposes nothing but start/stop/restart.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const RT_PORT = Number(process.env.REALTIME_PORT) || 5001;
const CONTROL_PORT = Number(process.env.E2E_SUPERVISOR_PORT) || 5099;
let child = null;

const portOpen = () =>
  new Promise((resolve) => {
    const s = net.connect({ port: RT_PORT, host: '127.0.0.1' });
    s.once('connect', () => (s.destroy(), resolve(true)));
    s.once('error', () => resolve(false));
  });

const waitFor = async (want, ms = 20_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if ((await portOpen()) === want) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};

function start() {
  if (child) return;
  // E2E_REALTIME_LOG=<file> keeps the realtime service's output for debugging a failing run (it contains no secrets: the shared logger redacts).
  const logFd = process.env.E2E_REALTIME_LOG ? fs.openSync(process.env.E2E_REALTIME_LOG, 'a') : null;
  const started = spawn(process.execPath, ['realtime/src/index.js'], {
    cwd: root,
    env: { ...process.env, DB_NAME: 'mirro_test_db', REALTIME_PORT: String(RT_PORT) }, // REALTIME_HOST (loopback) is inherited in E2E_PROXY mode
    stdio: logFd === null ? 'ignore' : ['ignore', logFd, logFd],
    windowsHide: true,
  });
  child = started;
  // Only forget THIS process: the exit event of an old, killed child must not erase the reference to a newer one.
  started.once('exit', () => {
    if (child === started) child = null;
  });
}

function stop() {
  if (!child) return;
  const pid = child.pid;
  child = null;
  // /T kills the whole tree; this is a hard kill (a crash), the harshest restart there is.
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  else process.kill(pid, 'SIGKILL');
}

process.on('exit', stop);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => (stop(), process.exit(0)));

const server = http.createServer(async (req, res) => {
  const send = (code, body) => (res.writeHead(code, { 'content-type': 'application/json' }), res.end(JSON.stringify(body)));
  if (req.url === '/health') return (await portOpen()) ? send(200, { ok: true }) : send(503, { ok: false });
  if (req.method !== 'POST') return send(405, {});
  if (req.url === '/realtime/stop') {
    stop();
    return send(200, { stopped: await waitFor(false) });
  }
  if (req.url === '/realtime/start' || req.url === '/realtime/restart') {
    if (req.url === '/realtime/restart') {
      stop();
      await waitFor(false);
    }
    start();
    return send(200, { running: await waitFor(true) });
  }
  return send(404, {});
});

start();
server.listen(CONTROL_PORT, '127.0.0.1');
