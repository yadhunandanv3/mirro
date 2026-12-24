import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createLogger } from '@mirro/shared/logger';
import { parseRealtimeConfig } from '../../realtime/src/config.js';
import { createRealtimeServer } from '../../realtime/src/server.js';

const silent = createLogger({ service: 'test', silent: true });
const dbUp = async () => ({ status: 'up', latencyMs: 1 });

async function start(env = {}, probeDatabase = dbUp) {
  const config = parseRealtimeConfig({ CORS_ORIGIN: 'http://localhost:5173', REALTIME_MAX_PAYLOAD_BYTES: '2048', ...env });
  const realtime = createRealtimeServer({ config, logger: silent, probeDatabase, version: '1.2.3' });
  const { port } = await realtime.start(0);
  return { realtime, port, url: `ws://127.0.0.1:${port}/ws`, http: `http://127.0.0.1:${port}` };
}

const open = (url, options) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => reject(Object.assign(new Error('unexpected response'), { status: res.statusCode })));
  });
const nextMessage = (ws) => new Promise((resolve) => ws.once('message', (d) => resolve(JSON.parse(d.toString()))));
const closed = (ws) => new Promise((resolve) => ws.once('close', (code) => resolve(code)));

describe('realtime service', () => {
  let ctx;
  beforeAll(async () => {
    ctx = await start();
  });
  afterAll(() => ctx.realtime.stop({ graceMs: 200 }));

  it('serves GET /health with connection count and database status', async () => {
    const res = await fetch(`${ctx.http}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok', service: 'realtime', version: '1.2.3', devEcho: true, database: { status: 'up' } });
  });

  it('answers dev.ping with a matching dev.pong', async () => {
    const ws = await open(ctx.url);
    const reply = nextMessage(ws);
    ws.send(JSON.stringify({ t: 'dev.ping', nonce: 'abc123' }));
    expect(await reply).toMatchObject({ t: 'dev.pong', nonce: 'abc123' });
    ws.close();
  });

  // Phase 2A: `auth` is now implemented. This server was started WITHOUT a database/JWT secret, so it must say that
  // authentication is unavailable (the full authentication behaviour is tested in realtime-auth.test.js).
  it('refuses everything except the connectivity test and never returns board data', async () => {
    const ws = await open(ctx.url);
    const reply = nextMessage(ws);
    ws.send(JSON.stringify({ t: 'auth', token: 'x', boardId: 'y' }));
    const message = await reply;
    expect(message).toMatchObject({ t: 'error', code: 'auth_unavailable' });
    expect(JSON.stringify(message)).not.toMatch(/board|object/i);
    ws.close();
  });

  it('refuses any other message before authentication', async () => {
    const ws = await open(ctx.url);
    const reply = nextMessage(ws);
    const code = closed(ws);
    ws.send(JSON.stringify({ t: 'something.else' }));
    expect(await reply).toMatchObject({ t: 'error', code: 'unauthenticated' });
    expect(await code).toBe(4401);
  });

  it('answers non-JSON text with an error instead of crashing', async () => {
    const ws = await open(ctx.url);
    const reply = nextMessage(ws);
    ws.send('not json at all');
    expect(await reply).toMatchObject({ t: 'error', code: 'bad_json' });
    ws.close();
  });

  // Phase 2A contract (architecture section 9.5): binary frames before `ready` close with 4401 (was 1003 in Phase 0).
  it('closes the connection on binary frames before authentication', async () => {
    const ws = await open(ctx.url);
    const code = closed(ws);
    ws.send(Buffer.from([0, 1, 2]));
    expect(await code).toBe(4401);
  });

  // Phase 2A contract (section 9.4): a message over the control limit before authentication closes with 4413 (was 1009).
  // The hard frame limit is now the larger synchronisation limit, which applies only after authentication.
  it('closes the connection when the pre-authentication payload limit is exceeded', async () => {
    const ws = await open(ctx.url);
    const code = closed(ws);
    ws.send('x'.repeat(5000));
    expect(await code).toBe(4413);
  });

  it('rejects browsers from origins that are not allowed', async () => {
    await expect(open(ctx.url, { headers: { Origin: 'http://evil.example' } })).rejects.toMatchObject({ status: 403 });
    const ws = await open(ctx.url, { headers: { Origin: 'http://localhost:5173' } });
    ws.close();
  });

  it('only upgrades on /ws', async () => {
    await expect(open(`ws://127.0.0.1:${ctx.realtime.httpServer.address().port}/other`)).rejects.toMatchObject({ status: 404 });
  });

  it('returns the JSON 404 envelope over HTTP', async () => {
    const res = await fetch(`${ctx.http}/nope`);
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe('not_found');
  });
});

describe('realtime lifecycle', () => {
  it('reports degraded (503) when the database is down', async () => {
    const ctx = await start({}, async () => ({ status: 'down', latencyMs: 1, error: 'ECONNREFUSED' }));
    const res = await fetch(`${ctx.http}/health`);
    expect(res.status).toBe(503);
    expect((await res.json()).status).toBe('degraded');
    await ctx.realtime.stop({ graceMs: 100 });
  });

  it('refuses WebSocket upgrades when the dev echo is disabled', async () => {
    const ctx = await start({ REALTIME_DEV_ENABLED: 'false' });
    await expect(open(ctx.url)).rejects.toMatchObject({ status: 503 });
    await ctx.realtime.stop({ graceMs: 100 });
  });

  it('closes connected clients with 1012 on graceful shutdown', async () => {
    const ctx = await start();
    const ws = await open(ctx.url);
    const code = closed(ws);
    await ctx.realtime.stop({ graceMs: 1000 });
    expect(await code).toBe(1012);
  });

  it('drops clients that stop answering heartbeats', async () => {
    const ctx = await start({ REALTIME_HEARTBEAT_MS: '100' });
    const ws = await open(ctx.url, { autoPong: false });
    const code = closed(ws);
    expect(await code).toBe(1006);
    await ctx.realtime.stop({ graceMs: 100 });
  });
});
