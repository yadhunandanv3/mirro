import { describe, expect, it } from 'vitest';
import { parseRealtimeConfig } from '../../realtime/src/config.js';
import { parseServerConfig } from '../../server/src/config.js';
import { parseWorkerConfig } from '../../worker/src/config.js';
import { planServices } from '../../scripts/lib-plan.mjs';

const root = 'D:/nonexistent-root';
const by = (plan) => Object.fromEntries(plan.map((s) => [s.name, s]));

describe('single-port launcher plan', () => {
  it('gives the host PORT to the API only; realtime and worker keep private loopback ports', () => {
    const p = by(planServices({ PORT: '10000' }, root));
    expect(p.server).toMatchObject({ port: 10000, host: '0.0.0.0' });
    expect(p.server.env.SERVER_PORT).toBe('10000');
    expect(p.realtime).toMatchObject({ port: 5001, host: '127.0.0.1' });
    expect(p.worker).toMatchObject({ port: 5002, host: '127.0.0.1' });
    for (const s of Object.values(p)) expect(s.env.PORT).toBeUndefined();
    expect(p.server.env.REALTIME_INTERNAL_URL).toBe('http://127.0.0.1:5001');
    expect(p.worker.env.REALTIME_INTERNAL_URL).toBe('http://127.0.0.1:5001');
    expect(p.server.env.WORKER_INTERNAL_URL).toBe('http://127.0.0.1:5002');
  });

  it('three real configs parsed from the planned environments bind three different ports', () => {
    const p = by(planServices({ PORT: '10000' }, root));
    const server = parseServerConfig(p.server.env);
    const realtime = parseRealtimeConfig(p.realtime.env);
    const worker = parseWorkerConfig(p.worker.env);
    expect(new Set([server.port, realtime.port, worker.port]).size).toBe(3);
    expect(server.port).toBe(10000);
    expect(realtime.host).toBe('127.0.0.1');
    expect(worker.host).toBe('127.0.0.1');
  });

  it('realtime and worker never read PORT, even when it is set in their own environment', () => {
    expect(parseRealtimeConfig({ PORT: '10000' }).port).toBe(5001);
    expect(parseWorkerConfig({ PORT: '10000' }).port).toBe(5002);
    expect(parseServerConfig({ PORT: '10000' }).port).toBe(10000);
  });

  it('honours custom internal ports and refuses a collision', () => {
    const p = by(planServices({ PORT: '10000', REALTIME_PORT: '6001', WORKER_PORT: '6002' }, root));
    expect(p.realtime.port).toBe(6001);
    expect(p.server.env.REALTIME_INTERNAL_URL).toBe('http://127.0.0.1:6001');
    expect(() => planServices({ PORT: '5001' }, root)).toThrow(/must all be different/);
    expect(() => planServices({ PORT: '10000', REALTIME_PORT: '5002' }, root)).toThrow(/must all be different/);
  });

  it('keeps the local development defaults', () => {
    const p = by(planServices({}, root));
    expect([p.server.port, p.realtime.port, p.worker.port]).toEqual([5000, 5001, 5002]);
    expect(parseServerConfig({}).port).toBe(5000);
    expect(parseServerConfig({}).host).toBeNull(); // npm run dev binds as before
    expect(parseRealtimeConfig({}).host).toBeNull();
  });

  it('turns the WebSocket proxy on exactly when the API serves the client, unless set explicitly', () => {
    expect(parseServerConfig({}).wsProxy.enabled).toBe(false);
    expect(parseServerConfig({ CLIENT_DIST_DIR: 'client/dist' }).wsProxy.enabled).toBe(true);
    expect(parseServerConfig({ CLIENT_DIST_DIR: 'client/dist', WS_PROXY_ENABLED: 'false' }).wsProxy.enabled).toBe(false);
    expect(parseServerConfig({ WS_PROXY_ENABLED: 'true' }).wsProxy.enabled).toBe(true);
  });
});

describe('production client hosting from the launcher', () => {
  it('resolves a relative CLIENT_DIST_DIR against the project root, not the API working directory', () => {
    const p = by(planServices({ CLIENT_DIST_DIR: 'client/dist' }, root));
    expect(p.server.env.CLIENT_DIST_DIR.replace(/\\/g, '/')).toBe(`${root}/client/dist`);
  });
  it('refuses to start in production without a client build, unless SERVE_CLIENT=false', () => {
    expect(() => planServices({ NODE_ENV: 'production' }, root)).toThrow(/npm run build/);
    expect(() => planServices({ NODE_ENV: 'production', SERVE_CLIENT: 'false' }, root)).not.toThrow();
  });
});

import { isSameOrigin } from '../../server/src/middleware/security.js';
describe('same-origin rule for the CSRF guard', () => {
  it('compares the Origin with the Host header only, optionally narrowed by ALLOWED_HOSTS', () => {
    expect(isSameOrigin('https://a.example', 'a.example')).toBe(true);
    expect(isSameOrigin('https://b.example', 'a.example')).toBe(false);
    expect(isSameOrigin('https://a.example', 'a.example', ['a.example'])).toBe(true);
    expect(isSameOrigin('https://b.example', 'b.example', ['a.example'])).toBe(false);
    expect(isSameOrigin(undefined, 'a.example')).toBe(false);
  });
});
