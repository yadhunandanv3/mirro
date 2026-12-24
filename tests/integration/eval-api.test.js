import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { signAccessToken } from '@mirro/shared/auth';
import { createEvalService } from '../../server/src/services/evalService.js';
import { TEST_SECRET, cleanupEvalSessions, cleanupTestData, dbAvailable, startApi, tokenSubject } from '../helpers/api.js';
import { TestClient, sleep, startRealtime, waitUntil } from '../helpers/realtime.js';

const available = await dbAvailable();
if (!available) console.warn('[eval-api.test] skipped: MySQL is not configured or not reachable.');

const TYPES = ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame'];
const KEYS = ['board_id', 'commenter_token', 'editor_token', 'owner_token', 'viewer_token'];

/** The company's contract, exercised over real HTTP against the real Express app, the real realtime service and mirro_test_db. */
describe.skipIf(!available)('evaluation REST API (company contract)', () => {
  let rt;
  let api;
  const boardIds = [];

  const http = (token) => async (method, path, body, extra = {}) => {
    const headers = { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...extra };
    const res = await fetch(`${api.base}${path}`, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, body: json, text };
  };
  const newSession = async () => {
    const res = await fetch(`${api.base}/api/eval/session`, { method: 'POST' });
    const body = await res.json();
    boardIds.push(body.board_id);
    return { status: res.status, body, owner: http(body.owner_token), editor: http(body.editor_token), commenter: http(body.commenter_token), viewer: http(body.viewer_token) };
  };
  const objectsPath = (s) => `/api/boards/${s.body.board_id}/objects`;

  beforeAll(async () => {
    rt = await startRealtime({ env: { EVAL_ENABLED: 'true' } });
    api = await startApi({ env: { EVAL_ENABLED: 'true', REALTIME_INTERNAL_URL: rt.httpUrl } });
  });
  afterAll(async () => {
    await api.close();
    await rt.stop().catch(() => {});
    await cleanupEvalSessions(rt.pool, boardIds);
    await cleanupTestData(rt.pool);
    await rt.end();
  });
  afterEach(() => {});

  describe('POST /api/eval/session', () => {
    it('1. returns HTTP 200 with exactly the five contract keys and nothing else', async () => {
      const s = await newSession();
      expect(s.status).toBe(200);
      expect(Object.keys(s.body).sort()).toEqual(KEYS);
      for (const k of KEYS) expect(typeof s.body[k]).toBe('string');
      expect(s.body.board_id).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('2. creates four distinct users with valid signed tokens and the right memberships', async () => {
      const s = await newSession();
      const tokens = [s.body.owner_token, s.body.editor_token, s.body.commenter_token, s.body.viewer_token];
      expect(new Set(tokens).size).toBe(4);
      const subjects = tokens.map(tokenSubject);
      expect(new Set(subjects).size).toBe(4);
      const [rows] = await rt.pool.query(
        `SELECT wm.role, u.kind, u.password_hash, u.id FROM boards b JOIN workspace_members wm ON wm.workspace_id = b.workspace_id JOIN users u ON u.id = wm.user_id WHERE b.id = ?`,
        [s.body.board_id],
      );
      expect(rows).toHaveLength(4);
      expect(rows.every((r) => r.kind === 'eval' && r.password_hash === null)).toBe(true);
      const byId = Object.fromEntries(rows.map((r) => [r.id, r.role]));
      expect(subjects.map((id) => byId[id])).toEqual(['owner', 'editor', 'commenter', 'viewer']);
      const [[board]] = await rt.pool.query('SELECT is_eval FROM boards WHERE id = ?', [s.body.board_id]);
      expect(Number(board.is_eval)).toBe(1);
      // the session works as a Bearer token on the normal API, too
      const me = await fetch(`${api.base}/api/auth/me`, { headers: { authorization: `Bearer ${s.body.viewer_token}` } });
      expect(me.status).toBe(200);
      expect((await me.json()).user.kind).toBe('eval');
    });

    it('every session gets its own users, workspace and board', async () => {
      const a = await newSession();
      const b = await newSession();
      expect(a.body.board_id).not.toBe(b.body.board_id);
      expect(tokenSubject(a.body.owner_token)).not.toBe(tokenSubject(b.body.owner_token));
      const [[w]] = await rt.pool.query('SELECT COUNT(DISTINCT workspace_id) AS n FROM boards WHERE id IN (?, ?)', [a.body.board_id, b.body.board_id]);
      expect(Number(w.n)).toBe(2);
    });

    it('25. a failure part-way through provisioning leaves no partial records', async () => {
      const seen = [];
      const failing = {
        async getConnection() {
          const conn = await rt.pool.getConnection();
          return new Proxy(conn, {
            get(target, prop) {
              if (prop === 'execute') {
                return async (sql, params) => {
                  if (/INSERT INTO users/.test(sql)) seen.push({ id: params[0], email: params[1] });
                  if (/INSERT INTO boards/.test(sql)) throw new Error('simulated failure after users and workspace were written');
                  return target.execute(sql, params);
                };
              }
              const v = target[prop];
              return typeof v === 'function' ? v.bind(target) : v;
            },
          });
        },
      };
      const service = createEvalService({ db: failing, config: { jwtSecret: TEST_SECRET, evalTokenTtlSeconds: 60 } });
      await expect(service.createSession()).rejects.toThrow('simulated failure');
      expect(seen).toHaveLength(4); // the users WERE written inside the transaction...
      const [rows] = await rt.pool.query('SELECT id FROM users WHERE id IN (?)', [seen.map((u) => u.id)]);
      expect(rows).toHaveLength(0); // ...and rolled back
      const [ws] = await rt.pool.query('SELECT id FROM workspaces WHERE owner_id IN (?)', [seen.map((u) => u.id)]);
      expect(ws).toHaveLength(0);
    });
  });

  describe('objects: empty board, create, read, patch', () => {
    it('3/20. a new board starts empty and answers {"objects": []}', async () => {
      const s = await newSession();
      const res = await s.owner('GET', objectsPath(s));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ objects: [] });
    });

    it('4/5. owner and editor create objects: HTTP 200 and exactly {id}', async () => {
      const s = await newSession();
      for (const who of ['owner', 'editor']) {
        const res = await s[who]('POST', objectsPath(s), { type: 'sticky', x: 100, y: 200, w: 180, h: 180, text: `by ${who}` });
        expect(res.status).toBe(200);
        expect(Object.keys(res.body)).toEqual(['id']);
        expect(typeof res.body.id).toBe('string');
      }
      const list = (await s.viewer('GET', objectsPath(s))).body.objects;
      expect(list.map((o) => o.text).sort()).toEqual(['by editor', 'by owner']);
      expect(new Set(list.map((o) => o.id)).size).toBe(2); // ids are generated by the server, unique
    });

    it('6/7. commenter and viewer cannot create (403) and nothing is written', async () => {
      const s = await newSession();
      for (const who of ['commenter', 'viewer']) {
        const res = await s[who]('POST', objectsPath(s), { type: 'sticky', x: 1, y: 1, text: 'no' });
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('forbidden');
      }
      expect((await s.owner('GET', objectsPath(s))).body.objects).toEqual([]);
    });

    it('8. all four roles can read', async () => {
      const s = await newSession();
      await s.owner('POST', objectsPath(s), { type: 'rect', x: 5, y: 6, w: 70, h: 80, text: 'shared' });
      for (const who of ['owner', 'editor', 'commenter', 'viewer']) {
        const res = await s[who]('GET', objectsPath(s));
        expect(res.status).toBe(200);
        expect(res.body.objects).toHaveLength(1);
        expect(res.body.objects[0]).toMatchObject({ type: 'rect', x: 5, y: 6, w: 70, h: 80, text: 'shared' });
      }
    });

    it('9/10/11/12/19. owner and editor can PATCH; commenter and viewer get 403; a partial PATCH keeps every other field', async () => {
      const s = await newSession();
      const { id } = (await s.owner('POST', objectsPath(s), { type: 'sticky', x: 100, y: 200, w: 180, h: 160, text: 'Hello', fill: '#FEF08A' })).body;
      const path = `${objectsPath(s)}/${id}`;

      const moved = await s.owner('PATCH', path, { x: 500, y: 300 });
      expect(moved.status).toBe(200);
      expect(moved.body).toMatchObject({ id, type: 'sticky', x: 500, y: 300, w: 180, h: 160, text: 'Hello', fill: '#FEF08A' });

      const edited = await s.editor('PATCH', path, { text: 'Updated note' });
      expect(edited.status).toBe(200);
      expect(edited.body).toMatchObject({ id, x: 500, y: 300, w: 180, h: 160, text: 'Updated note' });

      const resized = await s.owner('PATCH', path, { w: 250, h: 180 });
      expect(resized.body).toMatchObject({ x: 500, y: 300, w: 250, h: 180, text: 'Updated note' });

      for (const who of ['viewer', 'commenter']) {
        const res = await s[who]('PATCH', path, { x: 1 });
        expect(res.status).toBe(403);
      }
      const after = (await s.viewer('GET', objectsPath(s))).body.objects[0];
      expect(after).toMatchObject({ id, x: 500, y: 300, w: 250, h: 180, text: 'Updated note' });
    });

    it('PATCH cannot change identity or type, and unknown fields are ignored', async () => {
      const s = await newSession();
      const { id } = (await s.owner('POST', objectsPath(s), { type: 'rect', x: 1, y: 2, w: 3, h: 4, text: 't' })).body;
      const res = await s.owner('PATCH', `${objectsPath(s)}/${id}`, { id: 'hijacked', type: 'frame', board_id: 'other', createdBy: 'x', x: 9 });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id, type: 'rect', x: 9 });
      expect(res.body.createdBy).not.toBe('x');
      expect((await s.owner('GET', objectsPath(s))).body.objects.map((o) => o.id)).toEqual([id]);
    });

    it('18. patching a missing object is 404, as is a malformed object id', async () => {
      const s = await newSession();
      const missing = await s.owner('PATCH', `${objectsPath(s)}/does-not-exist`, { x: 1 });
      expect(missing.status).toBe(404);
      expect(missing.body.error.code).toBe('object_not_found');
      expect((await s.owner('PATCH', `${objectsPath(s)}/${'a'.repeat(100)}`, { x: 1 })).status).toBe(404);
      expect((await s.owner('PATCH', `${objectsPath(s)}/bad%20id`, { x: 1 })).status).toBe(404);
    });
  });

  describe('authentication and isolation', () => {
    it('13/14/15. missing, invalid and expired tokens are 401 with the error envelope', async () => {
      const s = await newSession();
      const anon = http(null);
      for (const [method, body] of [['GET'], ['POST', { type: 'sticky' }], ['PATCH', { x: 1 }]]) {
        const path = method === 'PATCH' ? `${objectsPath(s)}/any` : objectsPath(s);
        const res = await anon(method, path, body);
        expect(res.status).toBe(401);
        expect(res.body.error.code).toBe('unauthenticated');
      }
      expect((await http('not.a.token')('GET', objectsPath(s))).status).toBe(401);
      expect((await http('garbage')('GET', objectsPath(s))).status).toBe(401);
      const forged = signAccessToken({ secret: 'another-secret-that-is-long-enough-123456', userId: tokenSubject(s.body.owner_token), kind: 'eval', ttlSeconds: 600 });
      expect((await http(forged)('GET', objectsPath(s))).status).toBe(401);
      const expired = signAccessToken({ secret: TEST_SECRET, userId: tokenSubject(s.body.owner_token), kind: 'eval', ttlSeconds: 60, now: Math.floor(Date.now() / 1000) - 3600 });
      const res = await http(expired)('GET', objectsPath(s));
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('token_expired');
      const wrongScheme = await fetch(`${api.base}${objectsPath(s)}`, { headers: { authorization: `Basic ${s.body.owner_token}` } });
      expect(wrongScheme.status).toBe(401);
    });

    it('16. one session can never touch another session\'s board', async () => {
      const a = await newSession();
      const b = await newSession();
      await a.owner('POST', objectsPath(a), { type: 'sticky', text: 'a-secret' });
      for (const who of ['owner', 'editor', 'commenter', 'viewer']) {
        for (const [method, body] of [['GET'], ['POST', { type: 'sticky' }]]) {
          const res = await b[who](method, objectsPath(a), body);
          expect(res.status).toBe(403);
          expect(res.text).not.toContain('a-secret');
        }
      }
      const { id } = (await a.owner('GET', objectsPath(a))).body.objects[0];
      expect((await b.owner('PATCH', `${objectsPath(a)}/${id}`, { text: 'pwned' })).status).toBe(403);
      // an object id from board A used on board B is simply not found there
      expect((await b.owner('PATCH', `${objectsPath(b)}/${id}`, { text: 'pwned' })).status).toBe(404);
      expect((await a.owner('GET', objectsPath(a))).body.objects[0].text).toBe('a-secret');
      // unknown board ids
      expect((await a.owner('GET', '/api/boards/00000000-0000-4000-8000-000000000000/objects')).status).toBe(404);
      expect((await a.owner('GET', '/api/boards/not-a-uuid/objects')).status).toBe(404);
    });

    it('a normal user cannot read or write an evaluation board, and an evaluation user cannot reach a normal board', async () => {
      const s = await newSession();
      await s.owner('POST', objectsPath(s), { type: 'sticky', text: 'sandbox' });
      const user = api.client();
      await user.register('outsider');
      expect((await user.get(objectsPath(s))).status).toBe(403);
      expect((await user.post(objectsPath(s), { type: 'sticky' })).status).toBe(403);
      const own = await user.post(`/api/workspaces/${user.user.workspaceId}/boards`, { title: 'Private' });
      const ownPath = `/api/boards/${own.body.board.id}/objects`;
      expect((await s.owner('GET', ownPath)).status).toBe(403);
      expect((await s.owner('POST', ownPath, { type: 'sticky' })).status).toBe(403);
      expect((await s.owner('GET', `/api/workspaces/${user.user.workspaceId}`)).status).toBe(403);
    });

    it('24. evaluation data never appears in normal dashboards', async () => {
      const s = await newSession();
      const user = api.client();
      await user.register('dash');
      await user.post(`/api/workspaces/${user.user.workspaceId}/boards`, { title: 'Real board' });
      const boards = (await user.get('/api/boards')).body.boards;
      expect(boards.map((b) => b.title)).toEqual(['Real board']);
      expect(boards.some((b) => b.id === s.body.board_id)).toBe(false);
      const workspaces = (await user.get('/api/workspaces')).body.workspaces;
      expect(workspaces.every((w) => !w.name.startsWith('Evaluation sandbox'))).toBe(true);
      // not even for the evaluation users themselves
      for (const who of ['owner', 'viewer']) {
        expect((await s[who]('GET', '/api/boards')).body.boards).toEqual([]);
        expect((await s[who]('GET', '/api/workspaces')).body.workspaces).toEqual([]);
      }
      expect((await user.get('/api/boards/recent')).body.boards.some((b) => b.id === s.body.board_id)).toBe(false);
      expect((await user.get('/api/boards/shared')).body.boards.some((b) => b.id === s.body.board_id)).toBe(false);
    });
  });

  describe('object types, numbers and validation', () => {
    it('17. an unknown object type, and other bad input, is 400 with the error envelope', async () => {
      const s = await newSession();
      const bad = [
        { type: 'hexagon', x: 1 },
        {},
        { x: 1, y: 2 },
        { type: 'sticky', x: 'abc' },
        { type: 'sticky', y: {} },
        { type: 'sticky', w: Number.MAX_VALUE * 2 },
        { type: 'sticky', text: 'x'.repeat(10_001) },
        { type: 'sticky', text: 42 },
        { type: 'rect', w: -5 },
        { type: 'sticky', x: 1e12 },
        [],
        'just a string',
      ];
      for (const body of bad) {
        const res = await s.owner('POST', objectsPath(s), typeof body === 'string' ? JSON.stringify(body) : body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(res.body.error.code).toBeTruthy();
        expect(typeof res.body.error.message).toBe('string');
      }
      expect((await s.owner('POST', objectsPath(s), '{broken json')).status).toBe(400);
      const { id } = (await s.owner('POST', objectsPath(s), { type: 'sticky' })).body;
      expect((await s.owner('PATCH', `${objectsPath(s)}/${id}`, { x: 'nope' })).status).toBe(400);
      expect((await s.owner('PATCH', `${objectsPath(s)}/${id}`, { text: 7 })).status).toBe(400);
      expect((await s.owner('GET', objectsPath(s))).body.objects).toHaveLength(1); // nothing from the rejected calls
    });

    it('a viewer posting invalid input still gets 403, not 400 (permission is checked first)', async () => {
      const s = await newSession();
      expect((await s.viewer('POST', objectsPath(s), { type: 'hexagon' })).status).toBe(403);
    });

    it('21/22. all six object types round-trip with id, type, x, y, w, h and text; decimals and negatives survive', async () => {
      const s = await newSession();
      const made = {};
      for (const [i, type] of TYPES.entries()) {
        const input = { type, x: -12.5 - i, y: 0.25 + i, w: 100.75 + i, h: 50.5 + i, text: `hello ${type} \u00e9\u4e2d\u{1F600}` };
        if (type === 'connector') Object.assign(input, { w: -80.5, h: -20.25 });
        const res = await s.owner('POST', objectsPath(s), input);
        expect(res.status, type).toBe(200);
        made[res.body.id] = input;
      }
      const list = (await s.commenter('GET', objectsPath(s))).body.objects;
      expect(list).toHaveLength(6);
      for (const o of list) {
        const input = made[o.id];
        expect(input).toBeTruthy();
        for (const key of ['id', 'type', 'x', 'y', 'w', 'h', 'text']) expect(o, `${o.type}.${key}`).toHaveProperty(key);
        expect(o).toMatchObject({ type: input.type, x: input.x, y: input.y, w: input.w, h: input.h, text: input.text });
        expect(typeof o.text).toBe('string');
        for (const k of ['x', 'y', 'w', 'h']) expect(typeof o[k]).toBe('number');
      }
      expect(new Set(list.map((o) => o.type))).toEqual(new Set(TYPES));
    });

    it('defaults: omitted w, h and text get per-type defaults and an empty string', async () => {
      const s = await newSession();
      for (const type of TYPES) {
        const { id } = (await s.owner('POST', objectsPath(s), { type })).body;
        const o = (await s.owner('GET', objectsPath(s))).body.objects.find((x) => x.id === id);
        expect(o).toMatchObject({ type, x: 0, y: 0, text: '' });
        expect(typeof o.w).toBe('number');
        expect(typeof o.h).toBe('number');
      }
    });

    it('numeric strings are accepted as numbers, and zero is a valid coordinate', async () => {
      const s = await newSession();
      const { id } = (await s.owner('POST', objectsPath(s), { type: 'sticky', x: '10.5', y: 0, w: '30', h: '40' })).body;
      expect((await s.owner('GET', objectsPath(s))).body.objects.find((o) => o.id === id)).toMatchObject({ x: 10.5, y: 0, w: 30, h: 40 });
      const patched = await s.owner('PATCH', `${objectsPath(s)}/${id}`, { x: 0, y: -0.5 });
      expect(patched.body).toMatchObject({ x: 0, y: -0.5, w: 30, h: 40 });
    });

    it('a connector can be attached to other objects and moving it detaches nothing unexpectedly', async () => {
      const s = await newSession();
      const a = (await s.owner('POST', objectsPath(s), { type: 'rect', x: 0, y: 0, w: 100, h: 100 })).body.id;
      const b = (await s.owner('POST', objectsPath(s), { type: 'rect', x: 400, y: 0, w: 100, h: 100 })).body.id;
      const c = await s.owner('POST', objectsPath(s), { type: 'connector', from: { id: a }, to: { id: b } });
      expect(c.status).toBe(200);
      const o = (await s.owner('GET', objectsPath(s))).body.objects.find((x) => x.id === c.body.id);
      expect(o).toMatchObject({ type: 'connector', from: { id: a }, to: { id: b } });
      expect(o.w).toBeGreaterThan(0);
      expect((await s.owner('POST', objectsPath(s), { type: 'connector', from: 'nonsense' })).status).toBe(400);
    });
  });

  describe('feature flag, realtime and durability', () => {
    it('23. with EVAL_ENABLED=false every evaluation hook is 404 and evaluation tokens are refused', async () => {
      const s = await newSession(); // created while the flag was on
      const off = await startApi({ env: { EVAL_ENABLED: 'false', REALTIME_INTERNAL_URL: rt.httpUrl } });
      try {
        const base = off.base;
        const call = (method, path, token, body) =>
          fetch(`${base}${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        expect((await call('POST', '/api/eval/session')).status).toBe(404);
        const id = s.body.board_id;
        expect((await call('GET', `/api/boards/${id}/objects`, s.body.owner_token)).status).toBe(404);
        expect((await call('POST', `/api/boards/${id}/objects`, s.body.owner_token, { type: 'sticky' })).status).toBe(404);
        expect((await call('PATCH', `/api/boards/${id}/objects/x`, s.body.owner_token, { x: 1 })).status).toBe(404);
        expect((await call('GET', `/api/boards/${id}/objects`)).status).toBe(404); // 404 even without a token: the route does not exist
        const body = await (await call('POST', '/api/eval/session')).json();
        expect(body.error.code).toBe('not_found');
        // an evaluation token is worthless on the normal API while the flag is off
        expect((await call('GET', '/api/auth/me', s.body.owner_token)).status).toBe(401);
        expect((await call('GET', `/api/boards/${id}`, s.body.owner_token)).status).toBe(401);
        expect((await (await fetch(`${base}/api/config`)).json()).evalEnabled).toBe(false);
        // normal application authentication keeps working
        const c = off.client();
        await c.register('flagoff');
        expect((await c.get('/api/boards')).status).toBe(200);
      } finally {
        await off.close();
      }
      // and realtime refuses evaluation tokens when ITS flag is off
      const rtOff = await startRealtime({ env: { EVAL_ENABLED: 'false' } });
      try {
        const ws = await TestClient.open(rtOff.url);
        await expect(ws.authenticate(s.body.owner_token, s.body.board_id)).rejects.toMatchObject({ close: { code: 4401 } });
      } finally {
        await rtOff.stop();
        await rtOff.end();
      }
    });

    it('objects created through REST are the same objects a WebSocket client sees (one authoritative document)', async () => {
      const s = await newSession();
      const ws = await TestClient.join(rt.url, s.body.viewer_token, s.body.board_id);
      const { id } = (await s.owner('POST', objectsPath(s), { type: 'sticky', x: 7, y: 8, text: 'over REST' })).body;
      await waitUntil(() => ws.doc.getMap('objects').has(id), { label: 'REST object reached the socket client' });
      await s.owner('PATCH', `${objectsPath(s)}/${id}`, { x: 70 });
      await waitUntil(() => ws.doc.getMap('objects').get(id).get('x') === 70, { label: 'REST patch reached the socket client' });
      expect(rt.registry.rooms.size).toBeGreaterThan(0);
      await ws.close();
      // and every REST write is in MySQL
      const [rows] = await rt.pool.query('SELECT COUNT(*) AS n FROM board_updates WHERE board_id = ?', [s.body.board_id]);
      expect(Number(rows[0].n)).toBeGreaterThanOrEqual(2);
    });

    it('503 when the realtime service cannot be reached, with the error envelope and no duplicate objects afterwards', async () => {
      const s = await newSession();
      const dead = await startApi({ env: { EVAL_ENABLED: 'true', REALTIME_INTERNAL_URL: 'http://127.0.0.1:1' } });
      try {
        const headers = { authorization: `Bearer ${s.body.owner_token}`, 'content-type': 'application/json' };
        const get = await fetch(`${dead.base}${objectsPath(s)}`, { headers });
        expect(get.status).toBe(503);
        expect((await get.json()).error.code).toBe('realtime_unavailable');
        const post = await fetch(`${dead.base}${objectsPath(s)}`, { method: 'POST', headers, body: JSON.stringify({ type: 'sticky' }) });
        expect(post.status).toBe(503);
        // auth and permission still come first
        const viewerPost = await fetch(`${dead.base}${objectsPath(s)}`, { method: 'POST', headers: { ...headers, authorization: `Bearer ${s.body.viewer_token}` }, body: '{"type":"sticky"}' });
        expect(viewerPost.status).toBe(403);
      } finally {
        await dead.close();
      }
      expect((await s.owner('GET', objectsPath(s))).body.objects).toEqual([]);
    });

    it('503 not_durable when MySQL cannot commit: the answer is only sent after a durable commit, and nothing is lost afterwards', async () => {
      const flaky = await startRealtime({ flaky: true, env: { EVAL_ENABLED: 'true', REALTIME_INTERNAL_COMMIT_TIMEOUT_MS: '400' } });
      const apiF = await startApi({ env: { EVAL_ENABLED: 'true', REALTIME_INTERNAL_URL: flaky.httpUrl } });
      try {
        const res = await fetch(`${apiF.base}/api/eval/session`, { method: 'POST' });
        const body = await res.json();
        boardIds.push(body.board_id);
        const h = { authorization: `Bearer ${body.owner_token}`, 'content-type': 'application/json' };
        const first = await fetch(`${apiF.base}/api/boards/${body.board_id}/objects`, { method: 'POST', headers: h, body: JSON.stringify({ type: 'sticky', text: 'before outage' }) });
        expect(first.status).toBe(200);
        flaky.db.failInserts(true);
        const t0 = Date.now();
        const second = await fetch(`${apiF.base}/api/boards/${body.board_id}/objects`, { method: 'POST', headers: h, body: JSON.stringify({ type: 'sticky', text: 'during outage' }) });
        expect(second.status).toBe(503);
        expect((await second.json()).error.code).toBe('not_durable');
        expect(Date.now() - t0).toBeGreaterThanOrEqual(350); // it really waited for the commit instead of answering early
        flaky.db.failInserts(false);
        await waitUntil(async () => {
          const [rows] = await flaky.pool.query('SELECT COUNT(*) AS n FROM board_updates WHERE board_id = ?', [body.board_id]);
          return Number(rows[0].n) >= 2;
        }, { timeout: 8000, label: 'the held write was committed after recovery' });
        const list = await (await fetch(`${apiF.base}/api/boards/${body.board_id}/objects`, { headers: h })).json();
        expect(list.objects.map((o) => o.text).sort()).toEqual(['before outage', 'during outage']);
      } finally {
        await apiF.close();
        await flaky.stop();
        await flaky.end();
      }
      await sleep(1);
    });
  });
});
