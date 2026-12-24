import crypto from 'node:crypto';
import { defineConfig } from '@playwright/test';

/**
 * End-to-end tests. They start their OWN API, realtime service and client against the isolated database "mirro_test_db"
 * (never your development database) with rate limiting off, and use the installed Microsoft Edge, so no browser
 * download is needed. They refuse to reuse already-running servers so they cannot touch development data.
 * Run:  npm run test:e2e   (stop `npm run dev` first: the ports must be free)
 */
process.env.MIRRO_E2E_RUN ||= crypto.randomBytes(4).toString('hex');

// The run uses its OWN ports so it can run while a development stack (5000, 5001, 5173) is up. Workers inherit these values.
const PORTS = { api: 5100, realtime: 5101, client: 5174, supervisor: 5199, worker: 5102 };
// E2E_PROXY=1 ("public port only" mode): the browser talks ONLY to the API port. The API serves the production client build (built
// without any VITE_* URL, so it uses its own origin) and proxies /ws to the realtime process, which listens on loopback only.
// This is the single-port production topology of docs/DEPLOYMENT.md. E2E_PRODUCTION is implied.
const PROXY = process.env.E2E_PROXY === '1';
process.env.E2E_API_URL ||= `http://localhost:${PORTS.api}`;
process.env.E2E_WS_URL ||= PROXY ? `ws://localhost:${PORTS.api}/ws` : `ws://localhost:${PORTS.realtime}/ws`;
process.env.E2E_SUPERVISOR_URL ||= `http://127.0.0.1:${PORTS.supervisor}`;

const env = {
  ...process.env,
  DB_NAME: 'mirro_test_db',
  RATE_LIMIT_ENABLED: 'false',
  BCRYPT_COST: '4',
  EVAL_ENABLED: 'true', // the evaluation hooks are exercised by specs/eval.spec.js
  SERVER_PORT: String(PORTS.api),
  REALTIME_PORT: String(PORTS.realtime),
  CLIENT_PORT: String(PORTS.client),
  E2E_SUPERVISOR_PORT: String(PORTS.supervisor),
  CORS_ORIGIN: `http://localhost:${PORTS.client},http://127.0.0.1:${PORTS.client}`,
  REALTIME_INTERNAL_URL: `http://127.0.0.1:${PORTS.realtime}`,
  WORKER_PORT: String(PORTS.worker),
  VITE_API_URL: PROXY ? '' : process.env.E2E_API_URL,
  VITE_WS_URL: PROXY ? '' : process.env.E2E_WS_URL,
  ...(PROXY ? { REALTIME_HOST: '127.0.0.1', CLIENT_DIST_DIR: 'client/dist-e2e', WS_PROXY_ENABLED: 'true' } : {}),
};

const aiTestEnv = { NODE_ENV: 'test', AI_PROVIDER: 'mock', AI_POLL_MS: '100', AI_BACKOFF_BASE_MS: '300', AI_BACKOFF_MAX_MS: '2000', AI_RPM_LIMIT: process.env.E2E_AI_RPM ?? '100000', AI_DAILY_LIMIT: process.env.E2E_AI_DAILY ?? '1000000', AI_LEASE_MS: '8000' };

export default defineConfig({
  testDir: './specs',
  globalSetup: './global-setup.js',
  globalTeardown: './global-teardown.js',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  reporter: [['list']],
  use: {
    baseURL: PROXY ? `http://localhost:${PORTS.api}` : `http://localhost:${PORTS.client}`,
    channel: 'msedge',
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: [
    // The real realtime service (port 5001), controllable over HTTP so specs can stop and restart it. See supervisor.mjs.
    { command: 'node tests/e2e/supervisor.mjs', cwd: '../..', url: `http://127.0.0.1:${PORTS.supervisor}/health`, reuseExistingServer: false, timeout: 60_000, env },
    // NODE_ENV=test + AI_PROVIDER=mock: the API and the worker use the deterministic TestProvider. Automated tests NEVER call Gemini.
    // (Only these two processes get NODE_ENV=test; the client dev server and the realtime service keep their normal modes.)
    {
      command: PROXY ? 'node tests/e2e/proxy-api.mjs' : 'npm run dev -w server',
      cwd: '../..',
      url: `http://localhost:${PORTS.api}/api/health`,
      reuseExistingServer: false,
      timeout: PROXY ? 180_000 : 60_000,
      env: { ...env, ...aiTestEnv, ...(PROXY ? { VITE_E2E_HELPERS: 'true' } : {}) },
    },
    // The AI worker: polls MySQL for jobs, answers with the test provider, hands results to the realtime service.
    { command: 'node worker/src/index.js', cwd: '../..', url: `http://127.0.0.1:${PORTS.worker}/health`, reuseExistingServer: false, timeout: 60_000, env: { ...env, ...aiTestEnv } },
    // VITE_E2E_HELPERS exposes read-only inspection hooks (window.__mirro) to the specs; a normal build has none.
    // E2E_PRODUCTION=1 serves a PRODUCTION build (minified React without development checks, no StrictMode double rendering,
    // no on-demand module transforms). Benchmarks use it: the development server is several times slower and says little about
    // what a deployed board feels like. Everything else uses the development server.
    PROXY
      ? null // no separate client server: the API serves the build
      : process.env.E2E_PRODUCTION === '1'
      ? { command: 'npm run build -w client && npm run preview -w client -- --port 5174 --strictPort --host localhost', cwd: '../..', url: `http://localhost:${PORTS.client}`, reuseExistingServer: false, timeout: 120_000, env: { ...env, VITE_E2E_HELPERS: 'true' } }
      : { command: 'npm run dev -w client -- --bypass-lock', cwd: '../..', url: `http://localhost:${PORTS.client}`, reuseExistingServer: false, timeout: 60_000, env: { ...env, VITE_E2E_HELPERS: 'true' } },
  ].filter(Boolean),
});
