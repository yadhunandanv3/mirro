import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { cleanupTestData, dbAvailable } from '../helpers/api.js';
import { TestClient, createBoard, createFixture, sleep, startRealtime, waitUntil } from '../helpers/realtime.js';
import { addObject, jobRow, lockAiTests, AI_LOCK_WAIT_MS, makeEngine, patchOn, queueJob, readObjects, redoJob, removeOn, sticky, undoJob, waitDone, waitTerminal } from '../helpers/ai.js';

const available = await dbAvailable();
if (!available) console.warn('[ai-pipeline.test] skipped: MySQL is not configured or not reachable.');

const NOTES = ['Login API returns errors', 'Database queries are slow', 'Improve button colors', 'Improve mobile navigation', 'Add payment integration', 'Add chatbot support'];

describe.skipIf(!available)('AI pipeline (worker engine + realtime, deterministic TestProvider, mirro_test_db)', () => {
  let rt;
  let fx;
  let worker;
  const clients = [];
  const owner = () => fx.users.owner.id;
  const editor = () => fx.users.editor.id;

  let unlock;
  beforeAll(async () => {
    rt = await startRealtime();
    unlock = await lockAiTests(rt.pool);
    fx = await createFixture(rt.pool);
    await rt.pool.query("DELETE FROM ai_usage_log WHERE model = 'test-model'");
  }, AI_LOCK_WAIT_MS);
  afterEach(async () => {
    await worker?.engine.stop();
    worker = null;
    await Promise.all(clients.splice(0).map((c) => c.close()));
    // A test that claims a job by hand (for example "two workers racing") leaves it `running` with a short lease. With a slow database that lease
    // expires during a LATER test, whose reap() then also requeues it ("requeued: 2"). Close such leftovers here, scoped to THIS file's own fixture
    // boards only (never other rows of ai_jobs, ai_operations or ai_usage_log).
    await rt.pool.query(
      `UPDATE ai_jobs SET status = 'canceled', stage = 'canceled', active_board_id = NULL, locked_by = NULL, lease_expires_at = NULL, finished_at = UTC_TIMESTAMP(3)
        WHERE status IN ('running', 'applying') AND board_id IN (SELECT id FROM boards WHERE workspace_id = ?)`,
      [fx.workspaceId],
    );
  });
  afterAll(async () => {
    await rt.stop();
    await cleanupTestData(rt.pool);
    await unlock?.();
    await rt.end();
  });

  const newBoard = () => createBoard(rt.pool, fx);
  const startWorker = (overrides, opts) => {
    worker = makeEngine(rt, overrides, opts);
    worker.engine.start();
    return worker;
  };
  const join = async (role, boardId) => {
    const c = await TestClient.join(rt.url, fx.users[role].token, boardId);
    clients.push(c);
    return c;
  };
  const run = async (boardId, type, params, userId = owner()) => {
    const id = await queueJob(rt.pool, { boardId, userId, type, params });
    return { id, job: await waitDone(rt, id) };
  };
  async function noteBoard(texts = NOTES) {
    const boardId = await newBoard();
    const notes = [];
    for (const [i, t] of texts.entries()) notes.push(await sticky(rt, boardId, owner(), t, (i % 3) * 200, Math.floor(i / 3) * 200));
    return { boardId, notes };
  }
  const byId = (list) => new Map(list.map((o) => [o.id, o]));
  const asJson = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
  const opRow = async (jobId) => {
    const row = (await rt.pool.query('SELECT * FROM ai_operations WHERE job_id = ?', [jobId]))[0][0];
    if (row) for (const k of ['forward_ops', 'inverse_ops', 'created_hashes', 'created_state', 'skipped']) row[k] = asJson(row[k]);
    return row;
  };

  describe('clustering', () => {
    it('groups the selected notes into labelled frames, keeps ids and text, moves notes into the frames', async () => {
      const { boardId, notes } = await noteBoard();
      const bystander = await sticky(rt, boardId, owner(), 'Not selected', 1500, 0);
      startWorker();
      const { job } = await run(boardId, 'cluster', { selectedIds: notes.map((n) => n.id) });
      expect(job.status).toBe('succeeded');
      expect(job.stage).toBe('done');
      expect(job.active_board_id).toBeNull();
      const objects = await readObjects(rt, boardId, owner());
      const frames = objects.filter((o) => o.type === 'frame');
      expect(frames.map((f) => f.text).sort()).toEqual(['Backend and reliability', 'New features', 'User experience']);
      const all = byId(objects);
      for (const n of notes) {
        const after = all.get(n.id);
        expect(after.text).toBe(n.text); // same id, same text
        expect(after.w).toBe(n.w);
        expect(frames.map((f) => f.id)).toContain(after.parentId);
        const f = all.get(after.parentId);
        expect(after.x).toBeGreaterThanOrEqual(f.x);
        expect(after.y).toBeGreaterThanOrEqual(f.y);
        expect(after.x + after.w).toBeLessThanOrEqual(f.x + f.w);
        expect(after.y + after.h).toBeLessThanOrEqual(f.y + f.h);
      }
      expect(all.get(bystander.id)).toMatchObject({ x: 1500, y: 0 }); // unselected notes are untouched
      expect(all.get(bystander.id).parentId ?? null).toBeNull();
      expect(frames.every((f) => f.aiJobId === job.id)).toBe(true);
      // frames do not overlap each other
      for (const a of frames) for (const b of frames) if (a.id < b.id) expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h, `${a.text} vs ${b.text}`).toBe(false);
      // one operation row, stored with undo data, state applied
      const op = await opRow(job.id);
      expect(op.state).toBe('applied');
      expect(op.forward_ops.modified.length).toBeGreaterThan(0);
      expect(Object.keys(op.created_hashes)).toHaveLength(3);
      expect(job.result.counts).toMatchObject({ created: 3, moved: 6 });
    });

    it('rejects invented note ids and bad JSON without retrying, without changing the board and without a second provider call', async () => {
      const { boardId, notes } = await noteBoard(['alpha api', 'beta design [[invalid-output]]']);
      const before = JSON.stringify(await readObjects(rt, boardId, owner()));
      startWorker();
      const { job } = await run(boardId, 'cluster', { selectedIds: notes.map((n) => n.id) });
      expect(job).toMatchObject({ status: 'failed', error_code: 'invalid_output' });
      expect(job.attempts).toBe(1);
      expect(worker.provider.calls).toHaveLength(1);
      expect(JSON.stringify(await readObjects(rt, boardId, owner()))).toBe(before);
      expect(await opRow(job.id)).toBeUndefined();

      const second = await noteBoard(['one [[bad-json]]', 'two']);
      const r = await run(second.boardId, 'cluster', { selectedIds: second.notes.map((n) => n.id) });
      expect(r.job).toMatchObject({ status: 'failed', error_code: 'invalid_output', attempts: 1 });
    });

    it('fails clearly when fewer than two selected notes still exist', async () => {
      const { boardId, notes } = await noteBoard(['only one']);
      startWorker();
      const { job } = await run(boardId, 'cluster', { selectedIds: [notes[0].id, 'gone-1', 'gone-2'] });
      expect(job).toMatchObject({ status: 'failed', error_code: 'not_enough_notes' });
      expect(worker.provider.calls).toHaveLength(0);
    });

    it('keeps work people do while the model is thinking: a note moved meanwhile is skipped, the rest is clustered', async () => {
      const { boardId, notes } = await noteBoard(['api slow query [[slow:500]]', 'database errors', 'button color', 'navigation design']);
      startWorker();
      const id = await queueJob(rt.pool, { boardId, userId: owner(), type: 'cluster', params: { selectedIds: notes.map((n) => n.id) } });
      await waitUntil(async () => (await jobRow(rt.pool, id)).stage === 'generating', { label: 'generating' });
      // people keep editing: the human is NOT blocked while Gemini works
      expect((await patchOn(rt, boardId, owner(), notes[1].id, { x: 777, y: 888 })).status).toBe(200);
      const extra = await sticky(rt, boardId, editor(), 'added during generation', 2000, 2000);
      const job = await waitDone(rt, id);
      expect(job.status).toBe('succeeded');
      const all = byId(await readObjects(rt, boardId, owner()));
      expect(all.get(notes[1].id)).toMatchObject({ x: 777, y: 888 }); // the person's move wins
      expect(all.get(notes[1].id).parentId ?? null).toBeNull();
      expect(all.get(extra.id)).toBeTruthy();
      expect(job.result.skipped).toEqual([expect.objectContaining({ id: notes[1].id, reason: 'changed_since_read' })]);
      expect(all.get(notes[0].id).parentId).toBeTruthy();
    });

    it('a note whose TEXT is edited while the model is thinking keeps the person\'s text, joins its frame, and survives undo', async () => {
      const { boardId, notes } = await noteBoard(['api slow query [[slow:700]]', 'database errors', 'button color', 'navigation design']);
      startWorker();
      const id = await queueJob(rt.pool, { boardId, userId: owner(), type: 'cluster', params: { selectedIds: notes.map((n) => n.id) } });
      await waitUntil(async () => (await jobRow(rt.pool, id)).stage === 'generating', { label: 'generating' });
      // a person types into two notes through the real WebSocket (Yjs character edits) while Gemini "works"
      const typist = await join('editor', boardId);
      typist.autoSend = true;
      const textOf = (nid) => typist.doc.getMap('objects').get(nid).get('text');
      await waitUntil(() => typist.doc.getMap('objects').has(notes[1].id), { label: 'typist synced' });
      textOf(notes[1].id).insert(textOf(notes[1].id).length, ' (EDITED by a person)');
      textOf(notes[2].id).insert(0, 'URGENT: ');
      await waitUntil(() => typist.pendingIds.size === 0, { label: 'the edits were acknowledged' });
      const job = await waitDone(rt, id);
      expect(job.status).toBe('succeeded');
      const all = byId(await readObjects(rt, boardId, owner()));
      // the AI never writes text: both edits are intact, and the notes were still clustered (a text edit does not touch x, y or the parent)
      expect(all.get(notes[1].id).text).toBe('database errors (EDITED by a person)');
      expect(all.get(notes[2].id).text).toBe('URGENT: button color');
      for (const n of notes) expect(all.get(n.id).parentId, n.text).toBeTruthy();
      expect(job.result.skipped).toEqual([]);
      const op = await opRow(id);
      expect(op.forward_ops.modified.every((m) => ['x', 'y', 'parentId'].includes(m.field))).toBe(true); // the AI only ever changes position and membership
      // undo moves the notes back and leaves the edited texts alone
      const res = await undoJob(rt, boardId, owner(), id);
      expect(res.body.state).toBe('undone');
      const back = byId(await readObjects(rt, boardId, owner()));
      expect(back.get(notes[1].id)).toMatchObject({ text: 'database errors (EDITED by a person)', x: notes[1].x, y: notes[1].y, parentId: null });
      expect(back.get(notes[2].id).text).toBe('URGENT: button color');
    });

    it('a note moved AND rewritten while the model is thinking is skipped (its position wins) and its new text is kept', async () => {
      const { boardId, notes } = await noteBoard(['api slow [[slow:600]]', 'database errors', 'design colors']);
      startWorker();
      const id = await queueJob(rt.pool, { boardId, userId: owner(), type: 'cluster', params: { selectedIds: notes.map((n) => n.id) } });
      await waitUntil(async () => (await jobRow(rt.pool, id)).stage === 'generating', { label: 'generating' });
      await patchOn(rt, boardId, owner(), notes[1].id, { x: 999, y: 999, text: 'database errors, rewritten' });
      const job = await waitDone(rt, id);
      const all = byId(await readObjects(rt, boardId, owner()));
      expect(all.get(notes[1].id)).toMatchObject({ x: 999, y: 999, text: 'database errors, rewritten' });
      expect(all.get(notes[1].id).parentId ?? null).toBeNull();
      expect(job.result.skipped).toEqual([expect.objectContaining({ id: notes[1].id, reason: 'changed_since_read' })]);
    });
  });

  describe('diagram', () => {
    it('creates editable shapes and anchored connectors laid out without overlap', async () => {
      const boardId = await newBoard();
      await sticky(rt, boardId, owner(), 'existing content', 60, 60);
      startWorker();
      const { job } = await run(boardId, 'diagram', { prompt: 'Draw the architecture of a URL shortener including client, API service, cache and database', viewport: { x: 0, y: 0 } });
      expect(job.status).toBe('succeeded');
      const objects = await readObjects(rt, boardId, owner());
      const shapes = objects.filter((o) => o.aiJobId === job.id && o.type !== 'connector');
      const connectors = objects.filter((o) => o.aiJobId === job.id && o.type === 'connector');
      expect(shapes.map((s) => s.text).sort()).toEqual(['API Service', 'Cache', 'Client', 'Database']);
      expect(connectors).toHaveLength(4);
      const ids = new Set(shapes.map((s) => s.id));
      for (const c of connectors) expect(ids.has(c.from.id) && ids.has(c.to.id), 'anchored to generated shapes').toBe(true);
      const boxes = [...shapes, ...objects.filter((o) => o.text === 'existing content')];
      for (const a of boxes) for (const b of boxes) if (a.id < b.id) expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h, `${a.text} / ${b.text}`).toBe(false);
      expect(shapes.find((s) => s.text === 'Database').type).toBe('ellipse');
      // an anchored connector follows its shape when the shape moves (geometry is derived on read)
      const c = connectors.find((x) => x.from.id === shapes.find((s) => s.text === 'Client').id);
      const clientShape = shapes.find((s) => s.text === 'Client');
      await patchOn(rt, boardId, owner(), clientShape.id, { x: clientShape.x + 300, y: clientShape.y + 200 });
      const moved = (await readObjects(rt, boardId, owner())).find((o) => o.id === c.id);
      expect(moved.x !== c.x || moved.y !== c.y).toBe(true);
      // shapes are ordinary objects: resize, relabel, delete all work
      expect((await patchOn(rt, boardId, owner(), clientShape.id, { w: 220, text: 'Browser' })).status).toBe(200);
    });

    it('rejects edges to missing nodes and leaves the board unchanged', async () => {
      const boardId = await newBoard();
      startWorker();
      const { job } = await run(boardId, 'diagram', { prompt: 'a URL shortener [[invalid-edge]]' });
      expect(job).toMatchObject({ status: 'failed', error_code: 'invalid_output', attempts: 1 });
      expect(await readObjects(rt, boardId, owner())).toEqual([]);
    });
  });

  describe('summary', () => {
    it('writes a Board Summary frame with text and one sticky per action item, and keeps the originals', async () => {
      const boardId = await newBoard();
      const originals = [await sticky(rt, boardId, owner(), 'We decided to launch in May', 0, 0), await sticky(rt, boardId, owner(), 'Action: Dana will write the release notes', 200, 0), await sticky(rt, boardId, owner(), 'What about pricing?', 400, 0), await sticky(rt, boardId, owner(), 'Users like the new editor', 600, 0)];
      startWorker();
      const { job } = await run(boardId, 'summary', {});
      expect(job.status).toBe('succeeded');
      const objects = await readObjects(rt, boardId, owner());
      const frame = objects.find((o) => o.type === 'frame' && o.text === 'Board Summary');
      expect(frame.aiJobId).toBe(job.id);
      const kids = objects.filter((o) => o.parentId === frame.id);
      expect(kids.some((k) => k.type === 'text' && /We decided to launch in May/.test(k.text))).toBe(true);
      const stickies = kids.filter((k) => k.type === 'sticky');
      expect(stickies).toHaveLength(1);
      expect(stickies[0].text).toMatch(/release notes/);
      expect(stickies[0].text).not.toMatch(/Owner:|Due:/); // no invented owner or deadline
      for (const k of kids) {
        expect(k.x).toBeGreaterThanOrEqual(frame.x);
        expect(k.x + k.w).toBeLessThanOrEqual(frame.x + frame.w);
        expect(k.y + k.h).toBeLessThanOrEqual(frame.y + frame.h);
      }
      for (const o of originals) expect(objects.find((x) => x.id === o.id)).toMatchObject({ text: o.text, x: o.x, y: o.y });
      expect(job.result.summary.decisions.length).toBe(1);
    });

    it('an empty board is answered without calling the model or changing anything', async () => {
      const boardId = await newBoard();
      startWorker();
      const { job } = await run(boardId, 'summary', {});
      expect(job).toMatchObject({ status: 'succeeded' });
      expect(job.result).toMatchObject({ empty: true });
      expect(worker.provider.calls).toHaveLength(0);
      expect(await readObjects(rt, boardId, owner())).toEqual([]);
      expect(await opRow(job.id)).toBeUndefined();
    });

    it('does not summarise its own earlier summary', async () => {
      const { buildDigest } = await import('../../worker/src/jobs/summaryJob.js');
      const frame = { id: 'f', type: 'frame', text: 'Board Summary', aiJobId: 'job', x: 0, y: 0, w: 1, h: 1 };
      const inside = { id: 'a', type: 'text', text: 'old generated text', parentId: 'f', x: 0, y: 0, w: 1, h: 1 };
      const real = { id: 'b', type: 'sticky', text: 'real note', x: 5, y: 5, w: 1, h: 1 };
      const d = buildDigest([frame, inside, real]);
      expect(d.digest).toContain('real note');
      expect(d.digest).not.toContain('old generated text');
    });
  });

  describe('undo and redo (persisted, protecting human edits)', () => {
    it('undoes and redoes a diagram as ONE action, idempotently, for every connected browser', async () => {
      const boardId = await newBoard();
      startWorker();
      const watcher = await join('viewer', boardId); // a read-only user sees AI results and undo too
      const { job } = await run(boardId, 'diagram', { prompt: 'url shortener' });
      await waitUntil(() => [...watcher.doc.getMap('objects').keys()].length === 8, { label: 'viewer sees 4 shapes and 4 connectors' });
      const undone = await undoJob(rt, boardId, owner(), job.id);
      expect(undone.status).toBe(200);
      expect(undone.body).toMatchObject({ state: 'undone', changed: true, reverted: 8 });
      expect(await readObjects(rt, boardId, owner())).toEqual([]);
      await waitUntil(() => watcher.doc.getMap('objects').size === 0, { label: 'viewer sees the undo' });
      expect((await opRow(job.id)).state).toBe('undone');
      const again = await undoJob(rt, boardId, editor(), job.id);
      expect(again.body).toMatchObject({ state: 'undone', changed: false, idempotent: true });
      const redone = await redoJob(rt, boardId, editor(), job.id);
      expect(redone.body).toMatchObject({ state: 'applied', changed: true });
      expect((await readObjects(rt, boardId, owner())).filter((o) => o.aiJobId === job.id)).toHaveLength(8);
      await waitUntil(() => watcher.doc.getMap('objects').size === 8, { label: 'viewer sees the redo' });
      expect((await redoJob(rt, boardId, owner(), job.id)).body).toMatchObject({ changed: false, idempotent: true });
    });

    it('undoes clustering: notes return to their original place and parent, the frames are removed', async () => {
      const { boardId, notes } = await noteBoard();
      startWorker();
      const { job } = await run(boardId, 'cluster', { selectedIds: notes.map((n) => n.id) });
      const res = await undoJob(rt, boardId, owner(), job.id);
      expect(res.body).toMatchObject({ state: 'undone' });
      const all = byId(await readObjects(rt, boardId, owner()));
      expect([...all.values()].filter((o) => o.type === 'frame')).toHaveLength(0);
      for (const n of notes) expect(all.get(n.id)).toMatchObject({ x: n.x, y: n.y, text: n.text, parentId: null });
      const redo = await redoJob(rt, boardId, owner(), job.id);
      expect(redo.body.state).toBe('applied');
      const again = byId(await readObjects(rt, boardId, owner()));
      expect([...again.values()].filter((o) => o.type === 'frame')).toHaveLength(3);
      expect(notes.every((n) => again.get(n.id).parentId)).toBe(true);
    });

    it('undoes a summary', async () => {
      const boardId = await newBoard();
      await sticky(rt, boardId, owner(), 'Action: Sam will fix the bug', 0, 0);
      startWorker();
      const { job } = await run(boardId, 'summary', {});
      expect((await readObjects(rt, boardId, owner())).length).toBeGreaterThan(5);
      await undoJob(rt, boardId, owner(), job.id);
      expect(await readObjects(rt, boardId, owner())).toHaveLength(1);
    });

    it('keeps objects a person edited after the AI created them, and reports them as skipped', async () => {
      const boardId = await newBoard();
      startWorker();
      const { job } = await run(boardId, 'diagram', { prompt: 'url shortener' });
      const shapes = (await readObjects(rt, boardId, owner())).filter((o) => o.type !== 'connector');
      const edited = shapes.find((s) => s.text === 'Cache');
      await patchOn(rt, boardId, owner(), edited.id, { text: 'Redis cache' }); // a person improved it
      const res = await undoJob(rt, boardId, owner(), job.id);
      expect(res.body.skipped).toEqual([expect.objectContaining({ id: edited.id, reason: 'edited_since' })]);
      const left = await readObjects(rt, boardId, owner());
      expect(left.filter((o) => o.type !== 'connector')).toEqual([expect.objectContaining({ id: edited.id, text: 'Redis cache' })]);
      expect((await opRow(job.id)).created_state[edited.id]).toBe('kept_edited');
    });

    it('never restores a field a person changed later, and never recreates an object a person deleted', async () => {
      const { boardId, notes } = await noteBoard();
      startWorker();
      const { job } = await run(boardId, 'cluster', { selectedIds: notes.map((n) => n.id) });
      const after = byId(await readObjects(rt, boardId, owner()));
      const moved = notes[0];
      await patchOn(rt, boardId, owner(), moved.id, { x: 4242 }); // a person moved note 0 after clustering
      const gone = [...after.values()].find((o) => o.type === 'frame' && o.id !== after.get(moved.id).parentId);
      await removeOn(rt, boardId, owner(), gone.id); // a person deleted another AI frame
      const res = await undoJob(rt, boardId, owner(), job.id);
      expect(res.status).toBe(200);
      const now = byId(await readObjects(rt, boardId, owner()));
      expect(now.get(moved.id).x).toBe(4242); // not overwritten
      expect(res.body.skipped.some((s) => s.id === moved.id && s.field === 'x' && s.reason === 'changed_since')).toBe(true);
      expect((await opRow(job.id)).created_state[gone.id]).toBe('deleted_by_human');
      const redo = await redoJob(rt, boardId, owner(), job.id);
      expect(redo.status).toBe(200);
      expect(byId(await readObjects(rt, boardId, owner())).has(gone.id)).toBe(false); // redo does not resurrect what a person deleted
    });

    it('un-parents objects people put inside an AI frame instead of deleting them', async () => {
      const { boardId, notes } = await noteBoard();
      startWorker();
      const { job } = await run(boardId, 'cluster', { selectedIds: notes.map((n) => n.id) });
      const frame = (await readObjects(rt, boardId, owner())).find((o) => o.type === 'frame');
      const human = await addObject(rt, boardId, owner(), { type: 'rect', x: frame.x + 10, y: frame.y + 10, w: 40, h: 40, text: 'mine', parentId: frame.id });
      await undoJob(rt, boardId, owner(), job.id);
      const mine = (await readObjects(rt, boardId, owner())).find((o) => o.id === human.id);
      expect(mine).toMatchObject({ text: 'mine' });
      expect(mine.parentId ?? null).toBeNull();
    });

    it('serialises two simultaneous undo requests: one changes the board, the other is a harmless repeat', async () => {
      const boardId = await newBoard();
      startWorker();
      const { job } = await run(boardId, 'diagram', { prompt: 'url shortener' });
      const [a, b] = await Promise.all([undoJob(rt, boardId, owner(), job.id), undoJob(rt, boardId, editor(), job.id)]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect([a.body.changed, b.body.changed].sort()).toEqual([false, true]);
      expect(await readObjects(rt, boardId, owner())).toEqual([]);
      const [[{ n }]] = await rt.pool.query("SELECT COUNT(*) AS n FROM board_updates WHERE board_id = ? AND kind = 'ai_undo'", [boardId]);
      expect(Number(n)).toBe(1);
    });

    it('survives a realtime restart: the result, the operation record and undo are all durable', async () => {
      const boardId = await newBoard();
      startWorker();
      const { job } = await run(boardId, 'diagram', { prompt: 'url shortener' });
      const first = await readObjects(rt, boardId, owner());
      await worker.engine.stop();
      const port = rt.port;
      await rt.stop();
      rt = await startRealtime({ port });
      expect(await readObjects(rt, boardId, owner())).toEqual(first);
      const undone = await undoJob(rt, boardId, owner(), job.id);
      expect(undone.body).toMatchObject({ state: 'undone', changed: true });
      await rt.stop();
      rt = await startRealtime({ port });
      expect(await readObjects(rt, boardId, owner())).toEqual([]);
      expect((await redoJob(rt, boardId, owner(), job.id)).body.state).toBe('applied');
    });

    it('refuses undo from a commenter or viewer, and for a job that changed nothing', async () => {
      const boardId = await newBoard();
      startWorker();
      const { job } = await run(boardId, 'diagram', { prompt: 'url shortener' });
      for (const role of ['viewer', 'commenter', 'outsider']) {
        const res = await undoJob(rt, boardId, fx.users[role].id, job.id);
        expect([403, 404], role).toContain(res.status);
      }
      expect(await readObjects(rt, boardId, owner())).toHaveLength(8);
      const empty = await newBoard();
      const r = await run(empty, 'summary', {});
      expect((await undoJob(rt, empty, owner(), r.id)).status).toBe(409);
    });
  });

  describe('atomic application and recovery', () => {
    it('applying the same job twice never duplicates content, rows or broadcasts', async () => {
      const boardId = await newBoard();
      startWorker();
      const { job } = await run(boardId, 'diagram', { prompt: 'url shortener' });
      const objectsBefore = await readObjects(rt, boardId, owner());
      const [[{ cnt: rows }]] = await rt.pool.query('SELECT COUNT(*) AS cnt FROM board_updates WHERE board_id = ?', [boardId]);
      const stored = (await jobRow(rt.pool, job.id)).result;
      // replay the apply request (a retried delivery)
      const res = await fetch(`${rt.httpUrl}/internal/boards/${boardId}/ai/apply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-secret': (await import('../helpers/realtime.js')).INTERNAL_SECRET, 'x-actor-user-id': owner() },
        body: JSON.stringify({ jobId: job.id, workerId: 'someone-else', type: 'diagram', ops: [{ op: 'create', key: 'x', type: 'rect', x: 0, y: 0, w: 10, h: 10, text: 'dup' }] }),
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body).toMatchObject({ applied: true, duplicate: true, jobId: job.id });
      expect(await readObjects(rt, boardId, owner())).toEqual(objectsBefore);
      const [[{ cnt: after }]] = await rt.pool.query('SELECT COUNT(*) AS cnt FROM board_updates WHERE board_id = ?', [boardId]);
      expect(Number(after)).toBe(Number(rows));
      const [[{ n }]] = await rt.pool.query('SELECT COUNT(*) AS n FROM ai_operations WHERE job_id = ?', [job.id]);
      expect(Number(n)).toBe(1);
      expect(stored.createdIds).toHaveLength(8);
    });

    it('a database failure while committing leaves nothing visible; the job is retried and then applied exactly once', async () => {
      const flaky = await startRealtime({ flaky: true });
      try {
        const fx2 = await createFixture(flaky.pool);
        const w = makeEngine(flaky);
        w.engine.start();
        const boardId = fx2.boardId;
        flaky.db.failWhen = (sql) => /INSERT INTO board_updates/.test(sql) && flaky.db.failures < 1; // fails the first attempt only
        const id = await queueJob(flaky.pool, { boardId, userId: fx2.users.owner.id, type: 'diagram', params: { prompt: 'url shortener' } });
        const job = await waitDone(flaky, id, 12000);
        expect(job.status).toBe('succeeded');
        expect(job.attempts).toBeGreaterThanOrEqual(2);
        expect(flaky.db.failures).toBe(1);
        const [[{ n }]] = await flaky.pool.query('SELECT COUNT(*) AS n FROM ai_operations WHERE job_id = ?', [id]);
        expect(Number(n)).toBe(1);
        expect((await readObjects(flaky, boardId, fx2.users.owner.id)).filter((o) => o.aiJobId === id)).toHaveLength(8);
        // the provider was asked only once: the retry reused the stored plan
        expect(w.provider.calls).toHaveLength(1);
        await w.engine.stop();
      } finally {
        await flaky.stop();
        await flaky.end();
      }
    });

    it('recovers a result that was committed but never published (crash between commit and publish)', async () => {
      const boardId = await newBoard();
      const room = await rt.registry.acquire(boardId);
      const real = room.publishCommitted.bind(room);
      let swallowed = 0;
      room.publishCommitted = (update, origin) => {
        if (swallowed++ === 0) throw new Error('simulated crash before publishing');
        return real(update, origin);
      };
      startWorker();
      const id = await queueJob(rt.pool, { boardId, userId: owner(), type: 'diagram', params: { prompt: 'url shortener' } });
      const job = await waitTerminal(rt.pool, id, 10000);
      expect(job.status).toBe('succeeded'); // the transaction committed: job, operation and board row are one unit
      expect(await opRow(id)).toBeTruthy();
      // the live document of THIS room never got it, but the log has it: a restart (or the retry) brings it back
      await worker.engine.stop();
      await rt.registry.closeRoom(room).catch(() => {});
      const objects = await readObjects(rt, boardId, owner());
      expect(objects.filter((o) => o.aiJobId === id)).toHaveLength(8);
      expect((await rt.pool.query('SELECT COUNT(*) AS n FROM ai_operations WHERE job_id = ?', [id]))[0][0].n).toBe(1);
    });
  });

  describe('job lifecycle', () => {
    it('claims a job atomically: two workers racing for one job, exactly one wins', async () => {
      const boardId = await newBoard();
      const id = await queueJob(rt.pool, { boardId, userId: owner(), type: 'summary', params: {} });
      const a = makeEngine(rt, { workerId: 'worker-a' }).engine;
      const b = makeEngine(rt, { workerId: 'worker-b' }).engine;
      const [ja, jb] = await Promise.all([a.store.claim(), b.store.claim()]);
      expect([ja, jb].filter(Boolean)).toHaveLength(1);
      const row = await jobRow(rt.pool, id);
      expect(row).toMatchObject({ status: 'running', attempts: 1 });
      expect(['worker-a', 'worker-b']).toContain(row.locked_by);
    });

    it('recovers an abandoned job when its lease expires, and the old worker cannot apply afterwards', async () => {
      const { boardId, notes } = await noteBoard();
      const id = await queueJob(rt.pool, { boardId, userId: owner(), type: 'cluster', params: { selectedIds: notes.map((n) => n.id) } });
      const dead = makeEngine(rt, { workerId: 'dead-worker' }).engine;
      const claimed = await dead.store.claim();
      expect(claimed.id).toBe(id);
      await rt.pool.query("UPDATE ai_jobs SET lease_expires_at = UTC_TIMESTAMP(3) - INTERVAL 5 SECOND WHERE id = ?", [id]);
      const live = makeEngine(rt, { workerId: 'live-worker' }).engine;
      expect(await live.reap()).toMatchObject({ requeued: 1 });
      expect((await jobRow(rt.pool, id)).status).toBe('queued');
      // the dead worker wakes up and tries to apply its stale result: refused
      const res = await dead.realtime.apply({ boardId, actorUserId: owner(), body: { jobId: id, workerId: 'dead-worker', type: 'cluster', ops: [{ op: 'createFrame', key: 'f', title: 'stale', x: 0, y: 0, w: 100, h: 100 }] } }).catch((e) => e);
      expect(res.status).toBe(409);
      expect((await readObjects(rt, boardId, owner())).filter((o) => o.type === 'frame')).toHaveLength(0);
      // a healthy worker then does the job
      worker = { engine: live };
      live.start();
      expect((await waitDone(rt, id)).status).toBe('succeeded');
    });

    it('fails a job whose worker keeps dying once the attempts are used up', async () => {
      const boardId = await newBoard();
      const id = await queueJob(rt.pool, { boardId, userId: owner(), type: 'summary', params: {} });
      await rt.pool.query("UPDATE ai_jobs SET status = 'running', locked_by = 'x', attempts = 3, lease_expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND WHERE id = ?", [id]);
      const e = makeEngine(rt).engine;
      expect(await e.reap()).toMatchObject({ failed: 1 });
      expect(await jobRow(rt.pool, id)).toMatchObject({ status: 'failed', error_code: 'lease_expired', active_board_id: null });
    });

    it('cancels a queued job at once and a running job before anything is applied', async () => {
      const boardId = await newBoard();
      const queued = await queueJob(rt.pool, { boardId, userId: owner(), type: 'summary', params: {} });
      await rt.pool.query("UPDATE ai_jobs SET status = 'canceled', stage = 'canceled', active_board_id = NULL, cancel_requested = 1 WHERE id = ?", [queued]);
      startWorker();
      await sleep(150);
      expect((await jobRow(rt.pool, queued)).status).toBe('canceled');
      expect(worker.provider.calls).toHaveLength(0);

      const { boardId: b2, notes } = await noteBoard(['api one [[slow:600]]', 'design two']);
      const id = await queueJob(rt.pool, { boardId: b2, userId: owner(), type: 'cluster', params: { selectedIds: notes.map((n) => n.id) } });
      await waitUntil(async () => (await jobRow(rt.pool, id)).stage === 'generating', { label: 'generating' });
      await rt.pool.query('UPDATE ai_jobs SET cancel_requested = 1 WHERE id = ?', [id]);
      const job = await waitTerminal(rt.pool, id);
      expect(job.status).toBe('canceled');
      expect((await readObjects(rt, b2, owner())).filter((o) => o.type === 'frame')).toHaveLength(0);
      expect(await opRow(id)).toBeUndefined();
    });

    it('stops without applying when the requester loses the editor role while the model is thinking', async () => {
      const { boardId, notes } = await noteBoard(['api one [[slow:500]]', 'design two']);
      startWorker();
      const id = await queueJob(rt.pool, { boardId, userId: editor(), type: 'cluster', params: { selectedIds: notes.map((n) => n.id) } });
      await waitUntil(async () => (await jobRow(rt.pool, id)).stage === 'generating', { label: 'generating' });
      await rt.pool.query("UPDATE workspace_members SET role = 'viewer' WHERE workspace_id = ? AND user_id = ?", [fx.workspaceId, editor()]);
      try {
        const job = await waitTerminal(rt.pool, id);
        expect(job).toMatchObject({ status: 'canceled', error_code: 'permission_revoked' });
        expect((await readObjects(rt, boardId, owner())).filter((o) => o.type === 'frame')).toHaveLength(0);
        expect(await opRow(id)).toBeUndefined();
      } finally {
        await rt.pool.query("UPDATE workspace_members SET role = 'editor' WHERE workspace_id = ? AND user_id = ?", [fx.workspaceId, editor()]);
      }
    });
  });

  describe('free-tier safeguards', () => {
    it('never exceeds the per-minute budget: the next job waits (without using up an attempt) until the window opens', async () => {
      await rt.pool.query("DELETE FROM ai_usage_log WHERE model = 'test-model'");
      const { boardId, notes } = await noteBoard();
      startWorker({ rpmLimit: 2 });
      // two requests were already made in the last minute (by this or any other worker)
      for (let i = 0; i < 2; i++) await rt.pool.query("INSERT INTO ai_usage_log (called_at, day_utc, model, outcome) VALUES (UTC_TIMESTAMP(3), UTC_DATE(), 'test-model', 'ok')");
      const id = await queueJob(rt.pool, { boardId, userId: owner(), type: 'cluster', params: { selectedIds: notes.map((n) => n.id) } });
      await waitUntil(async () => (await jobRow(rt.pool, id)).stage === 'waiting_quota', { label: 'waiting for quota' });
      const waiting = await jobRow(rt.pool, id);
      expect(waiting).toMatchObject({ status: 'queued', attempts: 0, error_code: 'rate_limited' });
      expect(worker.provider.calls).toHaveLength(0);
      expect(new Date(waiting.next_run_at).getTime()).toBeGreaterThan(Date.now() + 30_000); // about a minute away
      await rt.pool.query("DELETE FROM ai_usage_log WHERE model = 'test-model'");
      await rt.pool.query('UPDATE ai_jobs SET next_run_at = UTC_TIMESTAMP(3) WHERE id = ?', [id]);
      expect((await waitDone(rt, id)).status).toBe('succeeded');
    });

    it('stops for the day when the daily budget is used up, and says so', async () => {
      await rt.pool.query("DELETE FROM ai_usage_log WHERE model = 'test-model'");
      const boardId = await newBoard();
      await sticky(rt, boardId, owner(), 'something to summarise', 0, 0);
      startWorker({ dailyLimit: 1 });
      await rt.pool.query("INSERT INTO ai_usage_log (called_at, day_utc, model, outcome) VALUES (UTC_TIMESTAMP(3) - INTERVAL 2 HOUR, UTC_DATE(), 'test-model', 'ok')");
      const { job } = await run(boardId, 'summary', {});
      expect(job).toMatchObject({ status: 'failed', error_code: 'quota_exhausted' });
      expect(job.error_message).toMatch(/daily/i);
      expect(worker.provider.calls).toHaveLength(0);
    });

    it('accounts per model: test-provider rows neither count against nor erase the real model\'s usage records', async () => {
      // A record that stands for a manual smoke-test request of the REAL model. Automated cleanup must never touch it, and the
      // test provider's quota must never count it.
      const [ins] = await rt.pool.query("INSERT INTO ai_usage_log (called_at, day_utc, model, outcome, http_status, prompt_tokens, output_tokens, latency_ms) VALUES (UTC_TIMESTAMP(3), UTC_DATE(), 'isolation-probe-model', 'ok', 200, 11, 22, 33)");
      try {
        await rt.pool.query("DELETE FROM ai_usage_log WHERE model = 'test-model'"); // exactly what this file's cleanup does
        const [[kept]] = await rt.pool.query('SELECT outcome, prompt_tokens FROM ai_usage_log WHERE id = ?', [ins.insertId]);
        expect(kept).toMatchObject({ outcome: 'ok', prompt_tokens: 11 });
        // the test provider's budget ignores the other model's rows: with a limit of 1 per minute it can still make its first request
        const { engine } = makeEngine(rt, { rpmLimit: 1, dailyLimit: 1 });
        const reserved = await engine.quota.reserve(null);
        expect(reserved.ok).toBe(true);
        expect((await engine.quota.reserve(null)).ok).toBe(false); // ...and its own rows DO count
        expect(await engine.quota.snapshot()).toMatchObject({ usedLastMinute: 1, usedToday: 1 });
        await rt.pool.query("DELETE FROM ai_usage_log WHERE model = 'test-model'");
      } finally {
        await rt.pool.query('DELETE FROM ai_usage_log WHERE id = ?', [ins.insertId]);
      }
    });

    it('is fenced: no automated test or helper can delete usage rows other than the test provider\'s own', async () => {
      const fs = await import('node:fs');
      const path = await import('node:path');
      const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (['node_modules', 'test-results'].includes(e.name) ? [] : walk(path.join(dir, e.name))) : /\.(js|mjs)$/.test(e.name) ? [path.join(dir, e.name)] : []));
      const statements = [];
      for (const file of walk(path.resolve('tests'))) {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) if (/\.query\(\s*["'`]DELETE FROM ai_usage_log/.test(line)) statements.push(`${path.basename(file)}: ${line.trim()}`);
      }
      expect(statements.length).toBeGreaterThan(0);
      for (const st of statements) expect(st, st).toMatch(/WHERE (model = 'test-model'|id = \?)/);
    });

    it('counts every provider request, including retries and failures, in the persisted log', async () => {
      await rt.pool.query("DELETE FROM ai_usage_log WHERE model = 'test-model'");
      const { boardId, notes } = await noteBoard(['api a [[server-error:1]]', 'design b']);
      startWorker();
      const { job } = await run(boardId, 'cluster', { selectedIds: notes.map((n) => n.id) });
      expect(job.status).toBe('succeeded');
      const [rows] = await rt.pool.query('SELECT outcome FROM ai_usage_log WHERE job_id = ? ORDER BY id', [job.id]);
      expect(rows.map((r) => r.outcome)).toEqual(['server_error', 'ok']);
    });

    it('treats HTTP 429 as a normal event: waits, retries within bounds and then succeeds', async () => {
      await rt.pool.query("DELETE FROM ai_usage_log WHERE model = 'test-model'");
      const { boardId, notes } = await noteBoard(['api a [[rate-limit:2]]', 'design b']);
      startWorker();
      const { job } = await run(boardId, 'cluster', { selectedIds: notes.map((n) => n.id) });
      expect(job.status).toBe('succeeded');
      expect(job.attempts).toBe(3);
      expect(worker.provider.calls).toHaveLength(3);
      const [rows] = await rt.pool.query('SELECT outcome FROM ai_usage_log WHERE job_id = ? ORDER BY id', [job.id]);
      expect(rows.map((r) => r.outcome)).toEqual(['rate_limited', 'rate_limited', 'ok']);
    });

    it('gives up after the bounded number of attempts and reports the real error', async () => {
      const { boardId, notes } = await noteBoard(['api a [[server-error:9]]', 'design b']);
      startWorker();
      const { job } = await run(boardId, 'cluster', { selectedIds: notes.map((n) => n.id) });
      expect(job).toMatchObject({ status: 'failed', error_code: 'provider_error', attempts: 3 });
      expect(job.error_message).toMatch(/server error/i);
      expect(job.error_message).toMatch(/3 attempts/);
      expect(worker.provider.calls).toHaveLength(3);
      expect(job.active_board_id).toBeNull();
    });

    it('answers honestly when AI is not configured instead of inventing a result', async () => {
      const { UnavailableProvider } = await import('../../worker/src/providers/index.js');
      const { boardId, notes } = await noteBoard();
      startWorker({}, { provider: new UnavailableProvider(['GEMINI_API_KEY']) });
      const { job } = await run(boardId, 'cluster', { selectedIds: notes.map((n) => n.id) });
      expect(job).toMatchObject({ status: 'failed', error_code: 'ai_unavailable' });
      expect(job.error_message).toMatch(/not configured/i);
      expect((await readObjects(rt, boardId, owner())).filter((o) => o.type === 'frame')).toHaveLength(0);
    });
  });
});
