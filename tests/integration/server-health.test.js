import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '@mirro/shared/logger';
import { createApp } from '../../server/src/app.js';
import { parseServerConfig } from '../../server/src/config.js';

const up = { status: 'up', latencyMs: 2 };
const silent = createLogger({ service: 'test', silent: true });

async function startApp(probeOverrides = {}) {
  const config = parseServerConfig({ CORS_ORIGIN: 'http://localhost:5173' });
  const probes = { database: async () => up, realtime: async () => up, worker: async () => up, ...probeOverrides };
  const app = createApp({ config, probes, logger: silent, version: '9.9.9' });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

describe('GET /api/health', () => {
  let ctx;
  beforeAll(async () => {
    ctx = await startApp();
  });
  afterAll(() => ctx.server.close());

  it('reports ok with the real probe results and no secrets', async () => {
    const res = await fetch(`${ctx.base}/api/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: 'ok', service: 'server', version: '9.9.9', evalEnabled: false });
    expect(body.checks.database.status).toBe('up');
    expect(JSON.stringify(body)).not.toMatch(/password|secret|127\.0\.0\.1|localhost/i);
  });

  it('sends security headers and hides the framework', async () => {
    const res = await fetch(`${ctx.base}/api/health`);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-powered-by')).toBeNull();
    expect(res.headers.get('x-request-id')).toBeTruthy();
  });

  it('allows the configured origin and refuses others in CORS', async () => {
    const allowed = await fetch(`${ctx.base}/api/health`, { headers: { Origin: 'http://localhost:5173' } });
    expect(allowed.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    expect(allowed.headers.get('access-control-allow-credentials')).toBe('true');
    const denied = await fetch(`${ctx.base}/api/health`, { headers: { Origin: 'http://evil.example' } });
    expect(denied.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('returns the JSON 404 envelope for unknown routes', async () => {
    const res = await fetch(`${ctx.base}/api/nope`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { code: 'not_found', message: 'Route not found' } });
  });

  it('returns a 400 envelope for malformed JSON', async () => {
    const res = await fetch(`${ctx.base}/api/anything`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{ not json',
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('bad_request');
  });
});

describe('limited mode (no database or JWT secret configured)', () => {
  it('keeps /api/health working and answers 503 with an explanation on application routes', async () => {
    const { server, base } = await startApp();
    try {
      expect((await fetch(`${base}/api/health`)).status).toBe(200);
      for (const path of ['/api/auth/me', '/api/workspaces', '/api/boards', '/api/config']) {
        const res = await fetch(`${base}${path}`);
        expect(res.status, path).toBe(503);
        expect((await res.json()).error.code).toBe('service_unavailable');
      }
      expect((await fetch(`${base}/api/does-not-exist`)).status).toBe(404);
    } finally {
      server.close();
    }
  });
});

describe('health status mapping', () => {
  it('returns 503 and status "down" when the database is down', async () => {
    const { server, base } = await startApp({ database: async () => ({ status: 'down', latencyMs: 1, error: 'ECONNREFUSED' }) });
    const res = await fetch(`${base}/api/health`);
    expect(res.status).toBe(503);
    expect((await res.json()).status).toBe('down');
    server.close();
  });

  it('returns 200 "degraded" when only another service is down', async () => {
    const { server, base } = await startApp({ worker: async () => ({ status: 'down', latencyMs: 1, error: 'ECONNREFUSED' }) });
    const res = await fetch(`${base}/api/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('degraded');
    expect(body.checks.worker.status).toBe('down');
    server.close();
  });
});
