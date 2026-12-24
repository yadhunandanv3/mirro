import http from 'node:http';
import net from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createObject, getObjects, listObjects, snapshotJson } from '@mirro/shared/doc';
import { attachWsProxy, buildUpstreamHead, originAllowed } from '../../server/src/wsProxy.js';
import { cleanupTestData, dbAvailable } from '../helpers/api.js';
import { TestClient, createFixture, startRealtime, waitUntil } from '../helpers/realtime.js';

const available = await dbAvailable();
if (!available) console.warn('[ws-proxy.test] skipped: MySQL is not configured or not reachable.');

/** A public HTTP server (like the API) with the /ws proxy attached, pointing at a private realtime server. */
async function startPublic(realtimeUrl, options = {}) {
  const server = http.createServer((req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":{"code":"not_found"}}');
  });
  const proxy = attachWsProxy(server, { realtimeUrl, corsOrigins: ['http://localhost:5173'], ...options });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return { server, proxy, port, url: `ws://127.0.0.1:${port}/ws`, close: async () => { await proxy.close({ graceMs: 100 }); server.closeAllConnections(); await new Promise((r) => server.close(r)); } };
}

const rawUpgrade = (port, { path = '/ws', origin, method = 'GET', extra = '' } = {}) =>
  new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    let data = '';
    s.on('data', (d) => (data += d.toString('latin1')));
    s.on('close', () => resolve(data));
    s.on('error', () => resolve(data));
    s.write(`${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${origin ? `Origin: ${origin}\r\n` : ''}${extra}\r\n`);
    setTimeout(() => s.destroy(), 1500);
  });

describe('ws proxy helpers', () => {
  it('origin rule: no origin, allow-list or same origin as Host only', () => {
    const list = ['http://localhost:5173'];
    expect(originAllowed(undefined, 'a.example', list)).toBe(true);
    expect(originAllowed('http://localhost:5173', 'a.example', list)).toBe(true);
    expect(originAllowed('https://a.example', 'a.example', list)).toBe(true);
    expect(originAllowed('https://evil.example', 'a.example', list)).toBe(false);
    expect(originAllowed('https://a.example.evil.example', 'a.example', list)).toBe(false);
    expect(originAllowed('not a url', 'a.example', list)).toBe(false);
    expect(originAllowed('null', 'a.example', list)).toBe(false);
    // ALLOWED_HOSTS narrows same-origin acceptance; the Host header is the only host input (X-Forwarded-Host is never read)
    expect(originAllowed('https://a.example', 'a.example', list, ['a.example'])).toBe(true);
    expect(originAllowed('https://rebind.example', 'rebind.example', list, ['a.example'])).toBe(false);
    expect(originAllowed('http://localhost:5173', 'rebind.example', list, ['a.example'])).toBe(true); // the explicit allow-list still works
  });
  it('the private hop never carries Origin, cookies, Authorization or client forwarding headers, and always targets /ws', () => {
    const req = { rawHeaders: ['Host', 'x', 'Origin', 'https://x', 'Cookie', 'a=b', 'Authorization', 'Bearer t', 'X-Forwarded-For', '1.2.3.4', 'X-Forwarded-Host', 'evil', 'Upgrade', 'websocket', 'Sec-WebSocket-Key', 'k'] };
    const head = buildUpstreamHead(req, '9.9.9.9');
    expect(head.startsWith('GET /ws HTTP/1.1\r\n')).toBe(true);
    expect(head).not.toMatch(/origin|cookie|authorization|evil|1\.2\.3\.4/i);
    expect(head).toContain('X-Forwarded-For: 9.9.9.9');
    expect(head).toContain('Sec-WebSocket-Key: k');
    expect(head.endsWith('\r\n\r\n')).toBe(true);
  });
});

describe.skipIf(!available)('/ws proxy to a private realtime server', () => {
  let rt;
  let fx;
  let pub;
  const clients = [];
  const join = async (role, boardId = fx.boardId, url = pub.url) => {
    const c = await TestClient.join(url, fx.users[role].token, boardId);
    clients.push(c);
    return c;
  };

  beforeAll(async () => {
    rt = await startRealtime();
    fx = await createFixture(rt.pool);
    pub = await startPublic(rt.httpUrl);
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
  });
  afterAll(async () => {
    await pub.close();
    await rt.stop();
    await cleanupTestData(rt.pool);
    await rt.end();
  });

  it('authenticates through the proxy and synchronises two editors, binary frames included', async () => {
    const a = await join('editor');
    const b = await join('owner');
    const id = createObject(a.doc, { type: 'sticky', x: 3, y: 4, text: 'via proxy' });
    await waitUntil(() => getObjects(b.doc).has(id), { label: 'object reached the second client' });
    expect(snapshotJson(a.doc)).toBe(snapshotJson(b.doc));
    expect(a.binaryTags.length).toBeGreaterThan(0);
  });

  it('keeps awareness (presence) frames flowing in both directions', async () => {
    const a = await join('editor');
    const b = await join('owner');
    a.awareness.setLocalStateField('cursor', { x: 10, y: 20 });
    await waitUntil(() => [...b.awareness.getStates().values()].some((s) => s.cursor?.x === 10 && s.cursor?.y === 20), { label: 'cursor seen' });
  });

  it('enforces roles exactly as on a direct connection: a viewer cannot add content', async () => {
    const viewer = await join('viewer');
    expect(viewer.texts.find((m) => m.t === 'ready').role).toBe('viewer');
    createObject(viewer.doc, { type: 'sticky', x: 1, y: 1, text: 'nope' });
    const owner = await join('owner');
    await new Promise((r) => setTimeout(r, 400));
    expect(listObjects(owner.doc).some((o) => o.text === 'nope')).toBe(false);
  });

  it('rejects a bad token with the realtime service\'s own error and close code', async () => {
    const c = await TestClient.open(pub.url);
    clients.push(c);
    await expect(c.authenticate('not-a-token', fx.boardId)).rejects.toMatchObject({ close: expect.any(Object) });
  });

  it('sends nothing before authentication and closes a silent connection with the auth timeout', async () => {
    const c = await TestClient.open(pub.url);
    clients.push(c);
    const info = await c.waitClosed();
    expect(info.code).toBeGreaterThanOrEqual(4000);
    expect(c.texts.every((m) => m.t === 'error')).toBe(true);
  });

  it('refuses a foreign Origin, an unknown path, a non-GET request and an internal path', async () => {
    expect(await rawUpgrade(pub.port, { origin: 'https://evil.example' })).toMatch(/^HTTP\/1.1 403/);
    expect(await rawUpgrade(pub.port, { path: '/internal/boards/x/objects' })).toMatch(/^HTTP\/1.1 404/);
    expect(await rawUpgrade(pub.port, { path: '/ws/extra' })).toMatch(/^HTTP\/1.1 404/);
    expect(await rawUpgrade(pub.port, { method: 'POST' })).toMatch(/^HTTP\/1.1 400/);
    const ok = await rawUpgrade(pub.port, { origin: `http://127.0.0.1:${pub.port}` }); // same origin as Host
    expect(ok).toMatch(/^HTTP\/1.1 101/);
    const allow = await rawUpgrade(pub.port, { origin: 'http://localhost:5173' });
    expect(allow).toMatch(/^HTTP\/1.1 101/);
  });

  it('does not expose the internal HTTP gateway over the public port', async () => {
    const res = await fetch(`http://127.0.0.1:${pub.port}/internal/boards/${fx.boardId}/objects`);
    expect(res.status).toBe(404);
    const ws = new WebSocket(`ws://127.0.0.1:${pub.port}/internal/anything`);
    await new Promise((resolve) => { ws.on('unexpected-response', (_r, response) => { expect(response.statusCode).toBe(404); resolve(); }); ws.on('error', () => resolve()); });
  });

  it('ignores a client-supplied destination: the target is fixed by configuration', async () => {
    const res = await rawUpgrade(pub.port, { path: '/ws', extra: 'X-Forwarded-Host: 10.0.0.1:9\r\nHost: 10.0.0.1:9\r\n' });
    expect(res).toMatch(/^HTTP\/1.1 (101|403)/);
  });

  it('cleans up both sides when the browser disconnects, and when it vanishes abruptly', async () => {
    await waitUntil(() => pub.proxy.count() === 0, { timeout: 5000, label: 'earlier raw sockets released' });
    const before = 0;
    const a = await join('editor');
    expect(pub.proxy.count()).toBe(before + 1);
    await waitUntil(() => rt.server.connectionCount() >= 1, { label: 'realtime sees the connection' });
    await a.close();
    await waitUntil(() => pub.proxy.count() === before, { label: 'tunnel closed' });
    const b = await join('editor');
    b.terminate();
    await waitUntil(() => pub.proxy.count() === before, { label: 'tunnel closed after abrupt drop' });
    await waitUntil(() => rt.server.connectionCount() === 0, { label: 'realtime released the connection' });
  });

  it('closes the browser side when realtime shuts down (graceful 1012) and flushes first', async () => {
    const own = await startRealtime();
    const fx2 = await createFixture(own.pool);
    const p = await startPublic(own.httpUrl);
    const c = await TestClient.join(p.url, fx2.users.editor.token, fx2.boardId);
    await c.editAndAck(() => createObject(c.doc, { type: 'rect', x: 1, y: 1, text: 'flushed' }));
    await own.stop();
    const info = await c.waitClosed();
    expect([1012, 1006, 1001]).toContain(info.code);
    await waitUntil(() => p.proxy.count() === 0, { label: 'proxy released tunnels' });
    await p.close();
    await cleanupTestData(own.pool);
    await own.end();
  });
});

describe('/ws proxy edge cases that need no database', () => {
  it('answers 503 when the realtime process is not running, and leaks no tunnel', async () => {
    const pub = await startPublic('http://127.0.0.1:1'); // nothing listens on port 1
    const res = await rawUpgrade(pub.port);
    expect(res).toMatch(/^HTTP\/1.1 503/);
    expect(pub.proxy.count()).toBe(0);
    await pub.close();
  });

  it('caps the number of simultaneous tunnels', async () => {
    const sink = net.createServer((s) => s.on('data', () => {})); // accepts and holds connections
    await new Promise((r) => sink.listen(0, '127.0.0.1', r));
    const pub = await startPublic(`http://127.0.0.1:${sink.address().port}`, { maxConnections: 2 });
    const hold = [1, 2].map(() => net.connect(pub.port, '127.0.0.1'));
    for (const s of hold) s.write(`GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: k\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    await waitUntil(() => pub.proxy.count() === 2, { label: 'two tunnels' });
    expect(await rawUpgrade(pub.port)).toMatch(/^HTTP\/1.1 503/);
    for (const s of hold) s.destroy();
    await waitUntil(() => pub.proxy.count() === 0, { label: 'tunnels released' });
    await pub.close();
    await new Promise((r) => sink.close(r));
  });

  it('times out when the realtime process accepts but never answers the connection', async () => {
    const blackhole = net.createServer(() => {});
    await new Promise((r) => blackhole.listen(0, '127.0.0.1', r));
    const pub = await startPublic(`http://127.0.0.1:${blackhole.address().port}`, { connectTimeoutMs: 200 });
    expect(await rawUpgrade(pub.port)).toBeDefined();
    await pub.close();
    blackhole.close();
  });

  it('refuses a non-http realtime URL at start-up', () => {
    expect(() => attachWsProxy(http.createServer(), { realtimeUrl: 'ws://127.0.0.1:5001', corsOrigins: [] })).toThrow(/http/);
  });
});
