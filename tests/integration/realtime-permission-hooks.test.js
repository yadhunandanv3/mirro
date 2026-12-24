import http from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '@mirro/shared/logger';
import { createObject } from '@mirro/shared/doc';
import { createRealtimeNotifier, noopNotifier } from '../../server/src/clients/realtimeNotifier.js';
import { PASSWORD, cleanupTestData, dbAvailable, startApi } from '../helpers/api.js';
import { INTERNAL_SECRET, TestClient, sleep, startRealtime } from '../helpers/realtime.js';

const available = await dbAvailable();
if (!available) console.warn('[realtime-permission-hooks.test] skipped: MySQL is not configured or not reachable.');

const silent = createLogger({ service: 'hooks-test', silent: true });

describe.skipIf(!available)('Phase 1 operations notify the realtime service', () => {
  let rt; // the periodic sweep is switched off (10 minutes): only notifications can end or downgrade a connection quickly
  let api;
  const clients = [];

  beforeAll(async () => {
    rt = await startRealtime({ env: { REALTIME_ROLE_SWEEP_MS: '600000', REALTIME_ROLE_FRESH_MS: '600000' } });
    api = await startApi({ notifier: createRealtimeNotifier({ config: { internalSecret: INTERNAL_SECRET, realtimeUrl: rt.httpUrl }, logger: silent }) });
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
  });
  afterAll(async () => {
    await api.close();
    await rt.stop();
    await cleanupTestData(rt.pool);
    await rt.end();
  });

  /** An owner with a board, plus a workspace member of the given role who is connected over WebSocket. */
  async function setup(role = 'editor') {
    const owner = api.client();
    const o = await owner.register('hookowner');
    const board = (await owner.post(`/api/workspaces/${o.workspaceId}/boards`, { title: 'Hook board' })).body.board;
    const member = api.client();
    const m = await member.register(`hook${role}`);
    expect((await owner.post(`/api/workspaces/${o.workspaceId}/members`, { email: m.email, role })).status).toBe(201);
    const ws = await TestClient.join(rt.url, member.token, board.id);
    clients.push(ws);
    return { owner, o, board, member, m, ws };
  }

  it('a workspace role downgrade reaches the open connection at once, and its next write is refused', async () => {
    const { owner, o, m, ws } = await setup('editor');
    await ws.editAndAck(() => createObject(ws.doc, { type: 'sticky', text: 'allowed while editor' }));
    expect((await owner.patch(`/api/workspaces/${o.workspaceId}/members/${m.id}`, { role: 'viewer' })).status).toBe(200);
    await ws.waitForText((x) => x.t === 'role' && x.role === 'viewer', 'role downgrade message', 3000);
    createObject(ws.doc, { type: 'sticky', text: 'refused after the downgrade' });
    await ws.waitForText((x) => x.t === 'denied' && x.reason === 'read_only', 'denied', 3000);
  });

  it('removing a member from the workspace closes their connection with 4403', async () => {
    const { owner, o, m, ws } = await setup('editor');
    expect((await owner.del(`/api/workspaces/${o.workspaceId}/members/${m.id}`)).status).toBe(204);
    expect((await ws.waitClosed(3000)).code).toBe(4403);
  });

  it('a member leaving a workspace themselves closes their connection too', async () => {
    const { o, member, m, ws } = await setup('viewer');
    expect((await member.del(`/api/workspaces/${o.workspaceId}/members/${m.id}`)).status).toBe(204);
    expect((await ws.waitClosed(3000)).code).toBe(4403);
  });

  it('a board-level role change is applied at once, and removing the board grant of a link guest ends the connection', async () => {
    const owner = api.client();
    const o = await owner.register('hookboardowner');
    const board = (await owner.post(`/api/workspaces/${o.workspaceId}/boards`, { title: 'Guest board' })).body.board;
    const link = (await owner.post(`/api/boards/${board.id}/share-links`, { role: 'editor' })).body.link;
    const guest = api.client();
    const g = await guest.register('hookguest');
    expect((await guest.post(`/api/share/${link.token}/redeem`)).status).toBe(200);
    const ws = await TestClient.join(rt.url, guest.token, board.id);
    clients.push(ws);
    expect((await owner.put(`/api/boards/${board.id}/members/${g.id}`, { role: 'commenter' })).status).toBe(200);
    await ws.waitForText((x) => x.t === 'role' && x.role === 'commenter', 'role change to commenter', 3000);
    expect((await owner.del(`/api/boards/${board.id}/members/${g.id}`)).status).toBe(204);
    expect((await ws.waitClosed(3000)).code).toBe(4403);
  });

  it('deleting a board disconnects everyone on it with 4404', async () => {
    const { owner, board, ws } = await setup('editor');
    const ownerWs = await TestClient.join(rt.url, owner.token, board.id);
    clients.push(ownerWs);
    expect((await owner.del(`/api/boards/${board.id}`)).status).toBe(204);
    expect((await ws.waitClosed(3000)).code).toBe(4404);
    expect((await ownerWs.waitClosed(3000)).code).toBe(4404);
  });

  it('deleting a workspace disconnects everyone on all of its boards with 4404', async () => {
    const owner = api.client();
    await owner.register('hookwsowner');
    const workspace = (await owner.post('/api/workspaces', { name: 'To be deleted' })).body.workspace;
    const boardA = (await owner.post(`/api/workspaces/${workspace.id}/boards`, { title: 'A' })).body.board;
    const boardB = (await owner.post(`/api/workspaces/${workspace.id}/boards`, { title: 'B' })).body.board;
    const a = await TestClient.join(rt.url, owner.token, boardA.id);
    const b = await TestClient.join(rt.url, owner.token, boardB.id);
    clients.push(a, b);
    expect((await owner.del(`/api/workspaces/${workspace.id}`)).status).toBe(204);
    expect((await a.waitClosed(3000)).code).toBe(4404);
    expect((await b.waitClosed(3000)).code).toBe(4404);
  });

  it('logout closes only the WebSockets of that session, not the same user\'s other sessions', async () => {
    const owner = api.client();
    const o = await owner.register('hooklogout');
    const board = (await owner.post(`/api/workspaces/${o.workspaceId}/boards`, { title: 'Logout board' })).body.board;
    const second = api.client();
    const login = await second.post('/api/auth/login', { email: o.email, password: PASSWORD });
    expect(login.status).toBe(200);
    second.token = login.body.accessToken; // a second, independent browser session of the same user
    const first = await TestClient.join(rt.url, owner.token, board.id);
    const other = await TestClient.join(rt.url, second.token, board.id);
    clients.push(first, other);
    expect((await owner.post('/api/auth/logout')).status).toBe(204);
    const info = await first.waitClosed(3000);
    expect(info.code).toBe(4401);
    expect(first.find((x) => x.t === 'error')?.code).toBe('session_revoked');
    await sleep(300);
    expect(other.closeInfo).toBeNull();
    await other.editAndAck(() => createObject(other.doc, { type: 'rect', text: 'the other session keeps working' }));
  });

  it('an unrelated change does not disturb other users', async () => {
    const { owner, o, ws } = await setup('editor');
    const bystander = api.client();
    const b = await bystander.register('hookbystander');
    await owner.post(`/api/workspaces/${o.workspaceId}/members`, { email: b.email, role: 'viewer' });
    await owner.del(`/api/workspaces/${o.workspaceId}/members/${b.id}`);
    await sleep(400);
    expect(ws.closeInfo).toBeNull();
    await ws.editAndAck(() => createObject(ws.doc, { type: 'ellipse', text: 'untouched' }));
  });

  describe('when the realtime service cannot be reached', () => {
    it('the API request still succeeds, and the periodic sweep catches up', async () => {
      const sweeping = await startRealtime({ env: { REALTIME_ROLE_SWEEP_MS: '200' } });
      const deadNotifier = createRealtimeNotifier({ config: { internalSecret: INTERNAL_SECRET, realtimeUrl: 'http://127.0.0.1:1', realtimeNotifyTimeoutMs: 300 }, logger: silent });
      const isolated = await startApi({ notifier: deadNotifier });
      try {
        const owner = isolated.client();
        const o = await owner.register('hookdead');
        const board = (await owner.post(`/api/workspaces/${o.workspaceId}/boards`, { title: 'Dead notifier' })).body.board;
        const member = isolated.client();
        const m = await member.register('hookdeadmember');
        await owner.post(`/api/workspaces/${o.workspaceId}/members`, { email: m.email, role: 'editor' });
        const ws = await TestClient.join(sweeping.url, member.token, board.id);
        clients.push(ws);
        const started = Date.now();
        expect((await owner.patch(`/api/workspaces/${o.workspaceId}/members/${m.id}`, { role: 'viewer' })).status).toBe(200);
        expect(Date.now() - started).toBeLessThan(1500); // the failed notification never blocks the request
        await ws.waitForText((x) => x.t === 'role' && x.role === 'viewer', 'the sweep noticed the downgrade', 4000);
      } finally {
        await isolated.close();
        await sweeping.stop();
        await sweeping.end();
      }
    });
  });

  describe('the notifier itself', () => {
    it('is disabled without an internal secret, and does nothing', async () => {
      const off = createRealtimeNotifier({ config: { realtimeUrl: 'http://127.0.0.1:1' }, logger: silent });
      expect(off.enabled).toBe(false);
      expect(await off.user('x')).toBe(false);
      expect(noopNotifier.enabled).toBe(false);
    });

    it('sends only an id, the shared secret and an empty body to the documented paths, and never throws', async () => {
      const seen = [];
      const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          seen.push({ method: req.method, url: req.url, secret: req.headers['x-internal-secret'], origin: req.headers.origin ?? null, body });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"refreshed":0}');
        });
      });
      await new Promise((r) => server.listen(0, r));
      try {
        const notifier = createRealtimeNotifier({ config: { internalSecret: 'secret-xyz', realtimeUrl: `http://127.0.0.1:${server.address().port}` }, logger: silent });
        expect(await notifier.board('b-1')).toBe(true);
        expect(await notifier.user('u-1')).toBe(true);
        await notifier.boards(['b-2', 'b-3']);
        expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
          'POST /internal/boards/b-1/permissions/refresh',
          'POST /internal/users/u-1/permissions/refresh',
          'POST /internal/boards/b-2/permissions/refresh',
          'POST /internal/boards/b-3/permissions/refresh',
        ]);
        expect(seen.every((s) => s.secret === 'secret-xyz' && s.body === '{}' && s.origin === null)).toBe(true);
      } finally {
        await new Promise((r) => server.close(r));
      }
      const gone = createRealtimeNotifier({ config: { internalSecret: 's', realtimeUrl: `http://127.0.0.1:${1}` }, logger: silent });
      await expect(gone.user('u')).resolves.toBe(false);
    });
  });

  it('realtime applies the permission refresh endpoints only with the secret', async () => {
    const board = (await (async () => {
      const owner = api.client();
      const o = await owner.register('hooksecret');
      return (await owner.post(`/api/workspaces/${o.workspaceId}/boards`, { title: 'Secret board' })).body.board;
    })());
    const noSecret = await fetch(`${rt.httpUrl}/internal/boards/${board.id}/permissions/refresh`, { method: 'POST' });
    expect(noSecret.status).toBe(401);
    const ok = await fetch(`${rt.httpUrl}/internal/boards/${board.id}/permissions/refresh`, { method: 'POST', headers: { 'x-internal-secret': INTERNAL_SECRET } });
    expect(ok.status).toBe(200);
    expect((await ok.json()).refreshed).toBe(0); // nobody is connected to that board
  });
});
