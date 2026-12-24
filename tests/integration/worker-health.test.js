import { afterAll, describe, expect, it } from 'vitest';
import { parseWorkerConfig } from '../../worker/src/config.js';
import { createWorkerServer } from '../../worker/src/server.js';

const servers = [];
async function start(env, probeDatabase) {
  const config = parseWorkerConfig(env);
  const worker = createWorkerServer({ config, probeDatabase, version: '0.0.1' });
  const { port } = await worker.start(0);
  servers.push(worker);
  return `http://127.0.0.1:${port}`;
}
afterAll(() => Promise.all(servers.map((s) => s.stop())));

describe('worker /health', () => {
  it('reports missing AI configuration by variable name only', async () => {
    const base = await start({}, async () => ({ status: 'up', latencyMs: 1 }));
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: 'ok', service: 'worker', ai: { provider: 'gemini', configured: false, missing: ['GEMINI_API_KEY', 'GEMINI_MODEL'] } });
    expect(body.queue.processing).toBe(false);
  });

  it('never leaks the API key', async () => {
    const base = await start({ GEMINI_API_KEY: 'super-secret-key', GEMINI_MODEL: 'm' }, async () => ({ status: 'up', latencyMs: 1 }));
    const text = await (await fetch(`${base}/health`)).text();
    expect(text).not.toContain('super-secret-key');
    expect(JSON.parse(text).ai.configured).toBe(true);
  });

  it('returns 503 when the database is down', async () => {
    const base = await start({}, async () => ({ status: 'down', latencyMs: 1, error: 'NOT_CONFIGURED' }));
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(503);
    expect((await res.json()).database.error).toBe('NOT_CONFIGURED');
  });

  it('returns a JSON 404 for other routes', async () => {
    const base = await start({}, async () => ({ status: 'up', latencyMs: 1 }));
    expect((await fetch(`${base}/jobs`)).status).toBe(404);
  });
});
