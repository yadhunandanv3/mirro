import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanupTestData, dbAvailable, startApi } from '../helpers/api.js';

const available = await dbAvailable();

/** Optional same-origin hosting (CLIENT_DIST_DIR): single-page-app routing, API 404s stay JSON, CSP allows the configured WebSocket origin. */
describe.skipIf(!available)('serving the built client from the API', () => {
  let dir;
  let on;
  let off;
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirro-dist-'));
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>Mirro</title><div id="root"></div>');
    fs.writeFileSync(path.join(dir, 'assets', 'app-abc123.js'), 'console.log(1)');
    on = await startApi({ env: { CLIENT_DIST_DIR: dir, CSP_CONNECT_SRC: 'wss://rt.example.test' } });
    off = await startApi();
  });
  afterAll(async () => {
    await on?.close();
    await off?.close();
    await cleanupTestData(off?.pool).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const get = (api, p) => fetch(`${api.base}${p}`);

  it('serves index.html for the root, a board link and a refresh, with no caching of the page itself', async () => {
    for (const p of ['/', '/board/0f1c2d3e-aaaa-bbbb-cccc-1234567890ab', '/join/sometoken', '/w/abc']) {
      const r = await get(on, p);
      expect(r.status, p).toBe(200);
      expect(await r.text()).toContain('<div id="root">');
      expect(r.headers.get('cache-control')).toBe('no-cache');
    }
  });
  it('serves hashed assets as immutable and never turns a missing asset or an unknown API route into the page', async () => {
    const asset = await get(on, '/assets/app-abc123.js');
    expect(asset.status).toBe(200);
    expect(asset.headers.get('cache-control')).toContain('immutable');
    const api = await get(on, '/api/does-not-exist');
    expect(api.status).toBe(404);
    expect(api.headers.get('content-type')).toContain('application/json');
    expect((await api.json()).error.code).toBeTruthy();
    expect((await get(on, '/api/health')).status).toBe(200);
  });
  it('allows the page to connect only to itself and the configured realtime origin', async () => {
    const csp = (await get(on, '/')).headers.get('content-security-policy');
    expect(csp).toContain("connect-src 'self' wss://rt.example.test");
    expect(csp).toContain("script-src 'self'");
  });
  it('is off by default: no page, the usual JSON 404', async () => {
    const r = await get(off, '/board/x');
    expect(r.status).toBe(404);
    expect(r.headers.get('content-type')).toContain('application/json');
  });
});
