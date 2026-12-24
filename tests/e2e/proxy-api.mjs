// Test-only entry for E2E_PROXY=1: builds the production client (NODE_ENV=production, no VITE_* URLs, so it uses its own origin),
// then starts the real API in THIS process (NODE_ENV=test with the mock AI provider, as in the other modes). The API serves the build
// and proxies /ws to the private realtime service.
import { spawnSync } from 'node:child_process';

const build = spawnSync('npm', ['run', 'build', '-w', 'client', '--', '--outDir', 'dist-e2e', '--emptyOutDir'], {
  env: { ...process.env, NODE_ENV: 'production' },
  stdio: 'inherit',
  shell: true,
});
if (build.status !== 0) process.exit(build.status ?? 1);
await import('../../server/src/index.js');
