import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanupTestData, dbAvailable, startApi } from '../helpers/api.js';
import { createBoard, createFixture, startRealtime, waitUntil } from '../helpers/realtime.js';
import { lockAiTests, AI_LOCK_WAIT_MS, makeEngine, sticky, waitDone } from '../helpers/ai.js';

const available = await dbAvailable();
if (!available) console.warn('[api-ai.test] skipped: MySQL is not configured or not reachable.');

describe.skipIf(!available)('AI REST API (permissions, validation, async jobs, undo)', () => {
  let rt;
  let api;
  let apiNoAi;
  let fx;
  let engine;
  const call = (token, method, path, body, base = api.base) =>
    fetch(`${base}${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }).then(async (res) => {
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    });
  const as = (role) => fx.users[role].token;
  const newBoard = () => createBoard(rt.pool, fx);
  const ai = (board, kind) => `/api/boards/${board}/ai/${kind}`;
  const reset = async () => {
    await engine?.engine.stop();
    engine = null;
    await rt.pool.query("UPDATE ai_jobs SET status = 'canceled', active_board_id = NULL WHERE board_id IN (SELECT id FROM boards WHERE workspace_id = ?)", [fx.workspaceId]);
  };

  let unlock;
  beforeAll(async () => {
    rt = await startRealtime();
    unlock = await lockAiTests(rt.pool);
    api = await startApi({ env: { NODE_ENV: 'test', AI_PROVIDER: 'mock', REALTIME_INTERNAL_URL: rt.httpUrl } });
    apiNoAi = await startApi({ env: { NODE_ENV: 'test', AI_PROVIDER: 'gemini', REALTIME_INTERNAL_URL: rt.httpUrl } });
    fx = await createFixture(rt.pool);
  }, AI_LOCK_WAIT_MS);
  afterAll(async () => {
    await engine?.engine.stop();
    await api.close();
    await apiNoAi.close();
    await rt.stop();
    await cleanupTestData(rt.pool);
    await unlock?.();
    await rt.end();
  });

  it('refuses the mock provider outside tests', async () => {
    const { parseServerConfig } = await import('../../server/src/config.js');
    expect(() => parseServerConfig({ NODE_ENV: 'production', AI_PROVIDER: 'mock', JWT_SECRET: 'x'.repeat(48), INTERNAL_SECRET: 'y'.repeat(48) })).toThrow(/mock provider/);
    const { parseWorkerConfig } = await import('../../worker/src/config.js');
    expect(() => parseWorkerConfig({ NODE_ENV: 'production', AI_PROVIDER: 'mock', INTERNAL_SECRET: 'y'.repeat(48) })).toThrow(/mock provider/);
    const { createProvider } = await import('../../worker/src/providers/index.js');
    expect(() => createProvider({ env: 'production', ai: { provider: 'mock' }, aiStatus: { configured: true } })).toThrow(/NODE_ENV=test/);
    const { TestProvider } = await import('../../worker/src/providers/TestProvider.js');
    expect(() => new TestProvider({ env: 'production' })).toThrow(/NODE_ENV=test/);
  });

  describe('who may do what', () => {
    it('owner and editor get 202 with a queued job; viewer and commenter get 403; nobody gets 401', async () => {
      for (const role of ['owner', 'editor']) {
        const board = await newBoard();
        const res = await call(as(role), 'POST', ai(board, 'diagram'), { prompt: 'Draw a URL shortener' });
        expect(res.status, role).toBe(202);
        expect(res.body.job).toMatchObject({ type: 'diagram', status: 'queued', stage: 'queued' });
        expect(res.body.duplicate).toBe(false);
        expect(res.body.job.id).toMatch(/^[0-9a-f-]{36}$/);
      }
      const board = await newBoard();
      await sticky(rt, board, fx.users.owner.id, 'a', 0, 0);
      await sticky(rt, board, fx.users.owner.id, 'b', 200, 0);
      for (const role of ['viewer', 'commenter']) {
        for (const [kind, body] of [['cluster', { selectedIds: ['a', 'b'] }], ['diagram', { prompt: 'Draw a URL shortener' }], ['summary', {}]]) {
          const res = await call(as(role), 'POST', ai(board, kind), body);
          expect(res.status, `${role} ${kind}`).toBe(403);
        }
        expect((await call(as(role), 'GET', `/api/boards/${board}/ai/jobs`)).status).toBe(403);
      }
      expect((await call(null, 'POST', ai(board, 'summary'), {})).status).toBe(401);
      expect((await call(as('outsider'), 'POST', ai(board, 'summary'), {})).status).toBe(403); // same as every other board route: no membership, no role
      const [[{ n }]] = await rt.pool.query('SELECT COUNT(*) AS n FROM ai_jobs WHERE board_id = ?', [board]);
      expect(Number(n)).toBe(0);
    });

    it('a job can only be read, cancelled, undone or redone by someone with access to ITS board', async () => {
      const board = await newBoard();
      const made = await call(as('owner'), 'POST', ai(board, 'summary'), {});
      const id = made.body.job.id;
      expect((await call(as('editor'), 'GET', `/api/ai/jobs/${id}`)).status).toBe(200);
      expect((await call(as('viewer'), 'GET', `/api/ai/jobs/${id}`)).status).toBe(403);
      expect((await call(as('commenter'), 'POST', `/api/ai/jobs/${id}/undo`)).status).toBe(403);
      for (const method of [['GET', ''], ['POST', '/cancel'], ['POST', '/undo'], ['POST', '/redo']]) {
        expect((await call(as('outsider'), method[0], `/api/ai/jobs/${id}${method[1]}`)).status, method.join('')).toBe(404); // another person's board: indistinguishable from "does not exist"
      }
      expect((await call(as('owner'), 'GET', '/api/ai/jobs/not-a-uuid')).status).toBe(404);
      expect((await call(as('owner'), 'GET', '/api/ai/jobs/00000000-0000-4000-8000-000000000000')).status).toBe(404);
    });
  });

  describe('validation and asynchronous behaviour', () => {
    it('validates requests before queueing anything', async () => {
      const board = await newBoard();
      const a = await sticky(rt, board, fx.users.owner.id, 'a', 0, 0);
      const bad = [
        ['cluster', {}],
        ['cluster', { selectedIds: [a.id] }],
        ['cluster', { selectedIds: Array.from({ length: 41 }, (_, i) => `id${i}`) }],
        ['cluster', { selectedIds: [a.id, 'x'], extra: 1 }],
        ['diagram', { prompt: 'x' }],
        ['diagram', { prompt: 'y'.repeat(501) }],
        ['diagram', { prompt: 'fine prompt here', viewport: { x: 'a', y: 1 } }],
        ['summary', { surprise: true }],
      ];
      for (const [kind, body] of bad) {
        const res = await call(as('owner'), 'POST', ai(board, kind), body);
        expect(res.status, `${kind} ${JSON.stringify(body).slice(0, 40)}`).toBe(400);
      }
      // two ids but only one is a sticky note: refused with a precise message
      const rect = await (await import('../helpers/ai.js')).addObject(rt, board, fx.users.owner.id, { type: 'rect', x: 400, y: 0, w: 100, h: 60 });
      const res = await call(as('owner'), 'POST', ai(board, 'cluster'), { selectedIds: [a.id, rect.id] });
      expect(res).toMatchObject({ status: 400, body: { error: { code: 'not_enough_notes' } } });
      const [[{ n }]] = await rt.pool.query('SELECT COUNT(*) AS n FROM ai_jobs WHERE board_id = ?', [board]);
      expect(Number(n)).toBe(0);
    });

    it('answers at once with 202 and the job id; the work happens in the worker and the progress is visible', async () => {
      const board = await newBoard();
      await sticky(rt, board, fx.users.owner.id, 'We decided to ship', 0, 0);
      const started = Date.now();
      const res = await call(as('owner'), 'POST', ai(board, 'summary'), {});
      expect(res.status).toBe(202);
      expect(Date.now() - started).toBeLessThan(1500);
      expect(res.body.job.status).toBe('queued');
      engine = makeEngine(rt);
      engine.engine.start();
      const seen = new Set();
      await waitUntil(async () => {
        const j = (await call(as('editor'), 'GET', `/api/ai/jobs/${res.body.job.id}`)).body.job;
        seen.add(j.stage);
        return j.status === 'succeeded' ? j : null;
      }, { timeout: 10000, interval: 5, label: 'summary job' });
      const done = (await waitDone(rt, res.body.job.id)) && (await call(as('editor'), 'GET', `/api/ai/jobs/${res.body.job.id}`)).body.job;
      expect(done).toMatchObject({ status: 'succeeded', stage: 'done', stageLabel: 'Completed', error: null, requestedBy: { name: 'Test owner' } });
      expect(done.result.counts.created).toBeGreaterThan(3);
      expect(done.result.bounds.w).toBeGreaterThan(100);
      expect(done.operation).toMatchObject({ state: 'applied', canUndo: true, canRedo: false });
      expect(done).not.toHaveProperty('progress'); // no invented percentages
      for (const s of seen) expect(['queued', 'reading', 'generating', 'validating', 'applying', 'done']).toContain(s);
      const list = await call(as('editor'), 'GET', `/api/boards/${board}/ai/jobs`);
      expect(list.body.jobs[0].id).toBe(res.body.job.id);
      expect(list.body.quota).toMatchObject({ perMinuteLimit: 10, dailyLimit: 400 });
      // undo and redo through the public API
      const undo = await call(as('editor'), 'POST', `/api/ai/jobs/${res.body.job.id}/undo`);
      expect(undo).toMatchObject({ status: 200, body: { result: { state: 'undone', changed: true } } });
      expect((await call(as('owner'), 'GET', `/api/ai/jobs/${res.body.job.id}`)).body.job.operation).toMatchObject({ state: 'undone', canUndo: false, canRedo: true });
      expect((await call(as('owner'), 'POST', `/api/ai/jobs/${res.body.job.id}/redo`)).body.result.state).toBe('applied');
      await reset();
    });

    it('an identical active request returns the existing job; a different one is refused with 409; the queue never holds two', async () => {
      const board = await newBoard();
      const first = await call(as('owner'), 'POST', ai(board, 'diagram'), { prompt: 'Draw a URL shortener' });
      const same = await call(as('editor'), 'POST', ai(board, 'diagram'), { prompt: '  draw a   URL shortener ', viewport: { x: 5, y: 5 } });
      expect(same.status).toBe(202);
      expect(same.body).toMatchObject({ duplicate: true });
      expect(same.body.job.id).toBe(first.body.job.id);
      const other = await call(as('owner'), 'POST', ai(board, 'diagram'), { prompt: 'Draw an e-commerce backend' });
      expect(other).toMatchObject({ status: 409, body: { error: { code: 'ai_busy', details: { activeJobId: first.body.job.id } } } });
      const summary = await call(as('owner'), 'POST', ai(board, 'summary'), {});
      expect(summary.status).toBe(409);
      const [[{ n }]] = await rt.pool.query('SELECT COUNT(*) AS n FROM ai_jobs WHERE board_id = ?', [board]);
      expect(Number(n)).toBe(1);
      // concurrent identical requests: still one job
      const board2 = await newBoard();
      const all = await Promise.all(Array.from({ length: 6 }, (_, i) => call(as(i % 2 ? 'editor' : 'owner'), 'POST', ai(board2, 'summary'), {})));
      expect(all.map((r) => r.status)).toEqual([202, 202, 202, 202, 202, 202]);
      expect(new Set(all.map((r) => r.body.job.id)).size).toBe(1);
      expect(all.filter((r) => !r.body.duplicate)).toHaveLength(1);
      // cancelling frees the board
      const cancelled = await call(as('editor'), 'POST', `/api/ai/jobs/${first.body.job.id}/cancel`);
      expect(cancelled.body.job).toMatchObject({ status: 'canceled' });
      expect((await call(as('owner'), 'POST', ai(board, 'diagram'), { prompt: 'Draw an e-commerce backend' })).status).toBe(202);
    });

    it('says 503 ai_unavailable, honestly, when no provider is configured', async () => {
      const board = await newBoard();
      const res = await call(as('owner'), 'POST', ai(board, 'summary'), {}, apiNoAi.base);
      expect(res).toMatchObject({ status: 503, body: { error: { code: 'ai_unavailable' } } });
      const list = await call(as('owner'), 'GET', `/api/boards/${board}/ai/jobs`, undefined, apiNoAi.base);
      expect(list.body.ai.available).toBe(false);
      const [[{ n }]] = await rt.pool.query('SELECT COUNT(*) AS n FROM ai_jobs WHERE board_id = ?', [board]);
      expect(Number(n)).toBe(0);
    });
  });
});
