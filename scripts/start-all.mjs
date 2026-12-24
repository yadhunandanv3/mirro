/**
 * Production-style launcher: runs the API, the realtime service and the AI worker as three separate Node processes (no extra
 * dependencies, so it works after `npm ci --omit=dev`). Each one reads its own settings from the environment (see docs/PRODUCTION_READINESS.md).
 *
 * Ports: the host's single public PORT goes to the API only (bound to 0.0.0.0). Realtime and the worker bind to distinct private
 * loopback ports and PORT is removed from their environment (see scripts/lib-plan.mjs). The API serves the built client and proxies
 * the public /ws path to the private realtime process.
 *
 * It forwards SIGINT and SIGTERM so every service shuts down gracefully, and if one process exits unexpectedly (or cannot start)
 * it stops the others and exits non-zero, so a supervisor (the host, Docker, systemd) restarts the whole group.
 *
 *   node scripts/start-all.mjs          start the three services
 *   node scripts/start-all.mjs --list   print what would be started (ports, no secrets)
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planServices } from './lib-plan.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let plan;
try {
  plan = planServices(process.env, root);
} catch (err) {
  console.error(`[start-all] ${err.message}`);
  process.exit(1);
}

if (process.argv.includes('--list')) {
  for (const s of plan) console.log(`${s.name}: node ${s.entry} (in ${s.cwd}/) on ${s.host}:${s.port}`);
  process.exit(0);
}

const children = new Map();
let stopping = false;
const stopAll = (signal = 'SIGTERM') => {
  stopping = true;
  for (const c of children.values()) c.kill(signal);
  setTimeout(() => process.exit(process.exitCode ?? 1), 30_000).unref(); // the services flush for up to 20 s
};

for (const s of plan) {
  const child = spawn(process.execPath, [s.entry], { cwd: path.join(root, s.cwd), env: s.env, stdio: 'inherit' });
  children.set(s.name, child);
  console.log(`[start-all] started ${s.name} pid=${child.pid} on ${s.host}:${s.port}`);
  child.on('error', (err) => {
    console.error(`[start-all] ${s.name} could not be started: ${err.message}`);
    children.delete(s.name);
    process.exitCode = 1;
    stopAll();
    if (children.size === 0) process.exit(1);
  });
  child.on('exit', (code, signal) => {
    children.delete(s.name);
    if (!stopping) {
      console.error(`[start-all] ${s.name} exited (${signal ?? code}); stopping the others`);
      process.exitCode = code || 1;
      stopAll();
    } else {
      if (code && !process.exitCode) process.exitCode = code;
      if (children.size === 0) process.exit(process.exitCode ?? 0);
    }
  });
}
process.on('SIGINT', () => stopAll('SIGINT'));
process.on('SIGTERM', () => stopAll('SIGTERM'));
