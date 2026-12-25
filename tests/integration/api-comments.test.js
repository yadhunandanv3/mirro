import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanupTestData, dbAvailable, startApi } from '../helpers/api.js';
import { AI_LOCK_WAIT_MS, addObject, lockAiTests, makeEngine, patchOn, queueJob, readObjects, removeOn, waitTerminal } from '../helpers/ai.js';
import { createBoard, createFixture, startRealtime, waitUntil } from '../helpers/realtime.js';

const available = await dbAvailable();
if (!available) console.warn('[api-comments.test] skipped: MySQL is not configured or not reachable.');

const mention = (u) => `@[${u.label === 'owner' ? 'Test owner' : `Test ${u.label}`}](user:${u.id})`;

/** Phase 8: comments, permissions, threads, mentions, notifications. The real Express app, the real realtime service, mirro_test_db. */
describe.skipIf(!available)('comments and notifications API', () => {
  let rt;
  let api;
  let fx;
  const call = (role, method, path, body, token) =>
    fetch(`${api.base}${path}`, { method, headers: { authorization: `Bearer ${token ?? fx.users[role].token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }).then(async (r) => {
      const t = await r.text();
      return { status: r.status, body: t ? JSON.parse(t) : null };
    });
  /** Fails with the real HTTP status and error code/message (never a token) instead of a TypeError on a missing property. */
  const expectStatus = (res, status = 200, label = 'request') => {
    if (res.status !== status) throw new Error(`${label}: expected HTTP ${status} but got ${res.status}: ${JSON.stringify(res.body?.error ?? res.body).slice(0, 300)}`);
    return res;
  };
  const board = () => createBoard(rt.pool, fx);
  const post = (role, b, data) => call(role, 'POST', `/api/boards/${b}/comments`, data);
  const list = (role, b, q = '') => call(role, 'GET', `/api/boards/${b}/comments${q}`);
  const notes = (role, q = '') => call(role, 'GET', `/api/notifications${q}`);
  const sticky = (b, text = 'a note') => addObject(rt, b, fx.users.owner.id, { type: 'sticky', x: 0, y: 0, w: 180, h: 180, text });

  beforeAll(async () => {
    rt = await startRealtime();
    api = await startApi({ env: { NODE_ENV: 'test', AI_PROVIDER: 'mock', REALTIME_INTERNAL_URL: rt.httpUrl } });
    fx = await createFixture(rt.pool);
  });
  afterAll(async () => {
    await api.close();
    await rt.stop();
    await cleanupTestData(rt.pool);
    await rt.end();
  });

  describe('permissions', () => {
    it('1-5. owner, editor and commenter can comment; a viewer cannot create but can read', async () => {
      const b = await board();
      const o = await sticky(b);
      for (const role of ['owner', 'editor', 'commenter']) {
        const res = await post(role, b, { body: `hello from ${role}`, objectId: o.id });
        expect(res.status, role).toBe(201);
        expect(res.body.comment).toMatchObject({ deleted: false, objectId: o.id, edited: false, resolved: null });
        expect(res.body.comment.author.id).toBe(fx.users[role].id);
      }
      expect((await post('viewer', b, { body: 'nope', objectId: o.id })).status).toBe(403);
      expect((await call('viewer', 'POST', `/api/boards/${b}/comments`, { body: 'x', parentId: crypto.randomUUID() })).status).toBe(403);
      const read = await list('viewer', b);
      expect(read.status).toBe(200);
      expect(read.body.threads.map((t) => t.author.id)).toEqual([fx.users.owner.id, fx.users.editor.id, fx.users.commenter.id]); // stable chronological order
      expect((await call('outsider', 'GET', `/api/boards/${b}/comments`)).status).toBe(403);
      expect((await fetch(`${api.base}/api/boards/${b}/comments`)).status).toBe(401);
    });

    it('7-9. you can edit and delete your own comment, not another person\'s; only an owner moderates', async () => {
      const b = await board();
      const o = await sticky(b);
      const mine = (await post('commenter', b, { body: 'original', objectId: o.id })).body.comment;
      const edited = await call('commenter', 'PATCH', `/api/comments/${mine.id}`, { body: 'changed' });
      expect(edited.body.comment).toMatchObject({ edited: true });
      expect((await list('viewer', b)).body.threads[0].body).toBe('changed');
      expect((await call('editor', 'PATCH', `/api/comments/${mine.id}`, { body: 'hijack' })).status).toBe(403);
      expect((await call('editor', 'DELETE', `/api/comments/${mine.id}`)).status).toBe(403);
      expect((await call('owner', 'PATCH', `/api/comments/${mine.id}`, { body: 'hijack' })).status).toBe(403); // moderation is deletion, not rewriting
      const theirs = (await post('editor', b, { body: 'editor comment', objectId: o.id })).body.comment;
      expect((await call('commenter', 'DELETE', `/api/comments/${theirs.id}`)).status).toBe(403);
      expect((await call('owner', 'DELETE', `/api/comments/${theirs.id}`)).status).toBe(200); // the owner moderates
      expect((await call('commenter', 'DELETE', `/api/comments/${mine.id}`)).status).toBe(200);
      expect((await list('owner', b)).body.threads).toEqual([]);
    });

    it('6. a commenter has no way to change canvas objects (the canvas stays read-only for them)', async () => {
      const b = await board();
      const o = await sticky(b);
      const res = await fetch(`${rt.httpUrl}/internal/boards/${b}/objects/${o.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-internal-secret': (await import('../helpers/realtime.js')).INTERNAL_SECRET, 'x-actor-user-id': fx.users.commenter.id }, body: JSON.stringify({ x: 500 }) });
      expect(res.status).toBe(403);
      expect((await readObjects(rt, b, fx.users.owner.id))[0].x).toBe(0);
    });

    it('10. a comment, a thread or a notification of another board is not reachable', async () => {
      const a = await board();
      const other = await board();
      const oa = await sticky(a);
      const mine = (await post('owner', a, { body: 'secret plans', objectId: oa.id })).body.comment;
      // an outsider who is a member of NO board cannot see or change it
      expect((await call('outsider', 'PATCH', `/api/comments/${mine.id}`, { body: 'x' })).status).toBe(404);
      expect((await call('outsider', 'DELETE', `/api/comments/${mine.id}`)).status).toBe(404);
      expect((await call('outsider', 'POST', `/api/comments/${mine.id}/resolve`, { resolved: true })).status).toBe(404);
      // a reply can not point at a comment of a different board
      const cross = await post('owner', other, { body: 'reply', parentId: mine.id });
      expect(cross.status).toBe(404);
      // an object of another board cannot be commented on through this board
      const foreign = await post('owner', other, { body: 'about it', objectId: oa.id });
      expect(foreign.status).toBe(400);
      expect(foreign.body.error.code).toBe('object_not_found');
    });

    it('11-12. a removed member loses access at once and a downgraded editor loses the right to comment', async () => {
      const b = await board();
      const o = await sticky(b);
      const root = (await post('editor', b, { body: 'before', objectId: o.id })).body.comment;
      await rt.pool.query("UPDATE workspace_members SET role = 'viewer' WHERE workspace_id = ? AND user_id = ?", [fx.workspaceId, fx.users.editor.id]);
      try {
        expect((await post('editor', b, { body: 'after downgrade', objectId: o.id })).status).toBe(403);
        expect((await call('editor', 'PATCH', `/api/comments/${root.id}`, { body: 'edit after downgrade' })).status).toBe(403);
        expect((await call('editor', 'DELETE', `/api/comments/${root.id}`)).status).toBe(403);
        expect((await list('editor', b)).status).toBe(200); // a viewer still reads
        await rt.pool.query('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?', [fx.workspaceId, fx.users.editor.id]);
        expect((await list('editor', b)).status).toBe(403);
        expect((await call('editor', 'PATCH', `/api/comments/${root.id}`, { body: 'x' })).status).toBe(404);
      } finally {
        await rt.pool.query("INSERT IGNORE INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'editor')", [fx.workspaceId, fx.users.editor.id]);
        await rt.pool.query("UPDATE workspace_members SET role = 'editor' WHERE workspace_id = ? AND user_id = ?", [fx.workspaceId, fx.users.editor.id]);
      }
    });
  });

  describe('threads and replies', () => {
    it('13-14. an object thread and a point thread; replies attach to the thread and replies to replies stay one level deep', async () => {
      const b = await board();
      const o = await sticky(b);
      const root = (await post('owner', b, { body: 'about the note', objectId: o.id })).body.comment;
      const point = (await post('commenter', b, { body: 'about this spot', x: 120.5, y: -40 })).body.comment;
      expect(point).toMatchObject({ objectId: null, point: { x: 120.5, y: -40 } });
      const r1 = (await post('editor', b, { body: 'first reply', parentId: root.id })).body.comment;
      const r2 = (await post('commenter', b, { body: 'reply to a reply', parentId: r1.id })).body.comment;
      expect(r1).toMatchObject({ threadId: root.id, parentId: root.id });
      expect(r2).toMatchObject({ threadId: root.id, parentId: root.id }); // flattened to the thread
      const threads = (await list('viewer', b)).body.threads;
      expect(threads.map((t) => t.id)).toEqual([root.id, point.id]);
      expect(threads[0].replies.map((r) => r.body)).toEqual(['first reply', 'reply to a reply']);
      // validation
      for (const bad of [{ body: 'x' }, { body: 'x', objectId: o.id, x: 1, y: 2 }, { body: 'x', x: 1 }, { body: '   ', objectId: o.id }, { body: 'a'.repeat(2001), objectId: o.id }, { body: 'x', objectId: 'bad id!' }, { body: 'x', parentId: root.id, objectId: o.id }, { body: 'x', x: 1e9, y: 0 }, { body: 'x', objectId: o.id, extra: 1 }])
        expect((await post('owner', b, bad)).status, JSON.stringify(bad).slice(0, 60)).toBe(400);
      expect((await post('owner', b, { body: 'x', objectId: 'does-not-exist' })).body.error.code).toBe('object_not_found');
    });

    it('15. several people replying at the same moment all persist', async () => {
      const b = await board();
      const o = await sticky(b);
      const root = (await post('owner', b, { body: 'discuss', objectId: o.id })).body.comment;
      const roles = ['owner', 'editor', 'commenter'];
      const results = await Promise.all(Array.from({ length: 12 }, (_, i) => post(roles[i % 3], b, { body: `reply ${i}`, parentId: root.id })));
      expect(results.map((r) => r.status)).toEqual(Array(12).fill(201));
      const t = (await list('viewer', b)).body.threads[0];
      expect(t.replies.map((r) => r.body).sort()).toEqual(Array.from({ length: 12 }, (_, i) => `reply ${i}`).sort());
    });

    it('16-17. deleting a reply removes only that reply; deleting the root keeps the replies under a placeholder', async () => {
      const b = await board();
      const o = await sticky(b);
      const root = (await post('owner', b, { body: 'root text', objectId: o.id })).body.comment;
      const a = (await post('editor', b, { body: 'reply a', parentId: root.id })).body.comment;
      const c = (await post('editor', b, { body: 'reply b', parentId: root.id })).body.comment;
      expect((await call('editor', 'DELETE', `/api/comments/${a.id}`)).status).toBe(200);
      let t = (await list('viewer', b)).body.threads[0];
      expect(t.replies.map((r) => r.body)).toEqual(['reply b']);
      expect((await call('owner', 'DELETE', `/api/comments/${root.id}`)).status).toBe(200);
      t = (await list('viewer', b)).body.threads[0];
      expect(t).toMatchObject({ deleted: true, body: null });
      expect(t.replies.map((r) => r.id)).toEqual([c.id]);
      expect((await post('owner', b, { body: 'late reply', parentId: root.id })).status).toBe(404); // nobody replies into a deleted root
      await call('editor', 'DELETE', `/api/comments/${c.id}`);
      expect((await list('viewer', b)).body.threads).toEqual([]); // nothing left to show
    });

    it('18-20. resolve and reopen (editors and owners only); resolved threads are hidden by default, filters show them', async () => {
      const b = await board();
      const o = await sticky(b);
      const t1 = (await post('commenter', b, { body: 'open one', objectId: o.id })).body.comment;
      const t2 = (await post('commenter', b, { body: 'to resolve', objectId: o.id })).body.comment;
      const reply = (await post('commenter', b, { body: 'a reply', parentId: t2.id })).body.comment;
      expect((await call('commenter', 'POST', `/api/comments/${t2.id}/resolve`, { resolved: true })).status).toBe(403);
      expect((await call('viewer', 'POST', `/api/comments/${t2.id}/resolve`, { resolved: true })).status).toBe(403);
      expect((await call('editor', 'POST', `/api/comments/${reply.id}/resolve`, { resolved: true })).body.error.code).toBe('not_a_thread');
      const done = await call('editor', 'POST', `/api/comments/${t2.id}/resolve`, { resolved: true });
      expect(done.body.comment.resolved).toMatchObject({ by: { id: fx.users.editor.id } });
      expect((await call('editor', 'POST', `/api/comments/${t2.id}/resolve`, { resolved: true })).status).toBe(200); // idempotent
      const open = (await list('viewer', b)).body;
      expect(open.threads.map((t) => t.id)).toEqual([t1.id]);
      expect(open.counts).toEqual({ open: 1, resolved: 1 });
      expect((await list('viewer', b, '?status=resolved')).body.threads.map((t) => t.id)).toEqual([t2.id]);
      expect((await list('viewer', b, '?status=all')).body.threads.map((t) => t.id)).toEqual([t1.id, t2.id]);
      const reopened = await call('owner', 'POST', `/api/comments/${t2.id}/resolve`, { resolved: false });
      expect(reopened.body.comment.resolved).toBe(null);
      expect((await list('viewer', b)).body.threads).toHaveLength(2);
      expect((await call('owner', 'POST', `/api/comments/${t2.id}/resolve`, { resolved: 'yes' })).status).toBe(400);
    });

    it('21-22. a reload shows the same data, and a repeated submission with the same requestId creates one comment', async () => {
      const b = await board();
      const o = await sticky(b);
      const requestId = crypto.randomUUID();
      const first = await post('commenter', b, { body: 'only once', objectId: o.id, requestId });
      const second = await post('commenter', b, { body: 'only once', objectId: o.id, requestId });
      const parallel = await Promise.all(Array.from({ length: 5 }, () => post('commenter', b, { body: 'only once', objectId: o.id, requestId })));
      expect([first.status, second.status]).toEqual([201, 200]);
      expect(new Set([first, second, ...parallel].map((r) => r.body.comment.id)).size).toBe(1);
      expect((await list('viewer', b)).body.threads).toHaveLength(1);
      expect((await list('viewer', b)).body.threads[0].body).toBe('only once');
      // the same submission id cannot be reused to write on another board
      const other = await board();
      const o2 = await sticky(other);
      expect((await post('commenter', other, { body: 'x', objectId: o2.id, requestId })).status).toBe(409);
    });

    it('pages through many threads in a stable order', async () => {
      const b = await board();
      const o = await sticky(b);
      for (let i = 0; i < 7; i++) await post('owner', b, { body: `thread ${i}`, objectId: o.id });
      const first = (await list('viewer', b, '?limit=3')).body;
      expect(first.threads.map((t) => t.body)).toEqual(['thread 0', 'thread 1', 'thread 2']);
      const second = (await list('viewer', b, `?limit=3&cursor=${encodeURIComponent(first.nextCursor)}`)).body;
      expect(second.threads.map((t) => t.body)).toEqual(['thread 3', 'thread 4', 'thread 5']);
      const third = (await list('viewer', b, `?limit=3&cursor=${encodeURIComponent(second.nextCursor)}`)).body;
      expect(third.threads.map((t) => t.body)).toEqual(['thread 6']);
      expect(third.nextCursor).toBe(null);
      expect((await list('viewer', b, '?cursor=garbage')).status).toBe(400);
    });

    it('stores text safely: markup is kept as plain text and never interpreted by the API', async () => {
      const b = await board();
      const o = await sticky(b);
      const evil = '<img src=x onerror=alert(1)> <script>alert(2)</script> [link](javascript:alert(3))';
      const res = await post('owner', b, { body: evil, objectId: o.id });
      expect(res.body.comment.body).toBe(evil);
      expect((await list('viewer', b)).body.threads[0].body).toBe(evil);
    });
  });

  describe('comments are independent of the canvas', () => {
    it('46 and 50. deleting the object keeps the discussion; comments never change the objects the REST API sees', async () => {
      const b = await board();
      const o = await sticky(b, 'to be deleted');
      await post('commenter', b, { body: 'keep this discussion', objectId: o.id });
      const before = await readObjects(rt, b, fx.users.owner.id);
      expect(before).toHaveLength(1);
      await removeOn(rt, b, fx.users.owner.id, o.id);
      const t = (await list('viewer', b)).body.threads[0];
      expect(t).toMatchObject({ body: 'keep this discussion', objectId: o.id }); // still readable, still points at the same id
      await post('editor', b, { body: 'more talk', parentId: t.id });
      expect(await readObjects(rt, b, fx.users.owner.id)).toEqual([]); // comments created no objects, objects deleted no comments
    });
  });

  describe('mentions', () => {
    it('23-24. mentioning members notifies each once; names are taken from the server, not the client', async () => {
      const b = await board();
      const o = await sticky(b);
      const res = await post('owner', b, { body: `hi ${mention(fx.users.editor)} and @[Totally Fake Name](user:${fx.users.commenter.id}) and ${mention(fx.users.editor)} again`, objectId: o.id });
      expect(res.status).toBe(201);
      expect(res.body.comment.body).toBe(`hi ${mention(fx.users.editor)} and ${mention(fx.users.commenter)} and ${mention(fx.users.editor)} again`);
      expect(res.body.users[fx.users.editor.id].name).toBe('Test editor');
      const ed = (await notes('editor')).body.notifications.filter((n) => n.commentId === res.body.comment.id);
      const co = (await notes('commenter')).body.notifications.filter((n) => n.commentId === res.body.comment.id);
      expect(ed).toHaveLength(1); // 25: mentioned twice, notified once
      expect(co).toHaveLength(1);
      expect(ed[0]).toMatchObject({ type: 'mention', read: false, boardTitle: expect.any(String), actor: { name: 'Test owner' }, threadId: res.body.comment.id, objectId: o.id });
      expect(ed[0].excerpt).toBe('hi @Test editor and @Test commenter and @Test editor again');
    });

    it('26-28. self mentions notify nobody; non-members and malformed tokens are safe and never grant access', async () => {
      const b = await board();
      const o = await sticky(b);
      const before = (await notes('owner')).body.notifications.length;
      const res = await post('owner', b, { body: `note to self ${mention(fx.users.owner)}`, objectId: o.id });
      expect((await notes('owner')).body.notifications.length).toBe(before); // 26
      const odd = await post('owner', b, { body: `@[Outsider](user:${fx.users.outsider.id}) @[x](user:not-a-uuid) @[](user:${fx.users.editor.id}) @[Name](user:${crypto.randomUUID()}) plain @text`, objectId: o.id });
      expect(odd.status).toBe(201);
      expect(odd.body.comment.body).toContain('@Outsider'); // the token of a non-member became plain text
      expect(odd.body.comment.body).not.toContain(`user:${fx.users.outsider.id}`);
      expect(odd.body.comment.body).toContain('@[x](user:not-a-uuid)'); // malformed: left as plain text, untouched
      expect((await notes('outsider')).body.notifications.filter((n) => n.commentId === odd.body.comment.id)).toEqual([]);
      expect((await list('outsider', b)).status).toBe(403); // a mention grants no access
      expect(res.status).toBe(201);
    });

    it('29. editing a comment to add a mention notifies the new person once and not the old ones again', async () => {
      const b = await board();
      const o = await sticky(b);
      const c = (await post('owner', b, { body: `first ${mention(fx.users.editor)}`, objectId: o.id })).body.comment;
      await call('editor', 'POST', '/api/notifications/read', { all: true });
      await call('owner', 'PATCH', `/api/comments/${c.id}`, { body: `first ${mention(fx.users.editor)} and now ${mention(fx.users.commenter)}` });
      await call('owner', 'PATCH', `/api/comments/${c.id}`, { body: `first ${mention(fx.users.editor)} and now ${mention(fx.users.commenter)} !` });
      const ed = (await notes('editor')).body.notifications.filter((n) => n.commentId === c.id);
      const co = (await notes('commenter')).body.notifications.filter((n) => n.commentId === c.id);
      expect(ed).toHaveLength(1);
      expect(ed[0].read).toBe(true); // not "resent": still the old, already read notification
      expect(co).toHaveLength(1);
    });

    it('30. renaming a user does not break a mention: it shows the current name', async () => {
      const b = await board();
      const o = await sticky(b);
      const c = (await post('owner', b, { body: `ping ${mention(fx.users.commenter)}`, objectId: o.id })).body.comment;
      await rt.pool.query("UPDATE users SET display_name = 'Renamed Person' WHERE id = ?", [fx.users.commenter.id]);
      try {
        const got = (await list('viewer', b)).body;
        expect(got.threads.find((t) => t.id === c.id).body).toContain(`user:${fx.users.commenter.id}`);
        expect(got.users[fx.users.commenter.id].name).toBe('Renamed Person');
        expect((await notes('commenter')).body.notifications.filter((n) => n.commentId === c.id)).toHaveLength(1);
      } finally {
        await rt.pool.query("UPDATE users SET display_name = 'Test commenter' WHERE id = ?", [fx.users.commenter.id]);
      }
    });
  });

  describe('notifications', () => {
    it('31-35. mention and reply notifications, unread counts, marking one and all as read', async () => {
      const b = await board();
      const o = await sticky(b);
      await call('owner', 'POST', '/api/notifications/read', { all: true });
      const root = (await post('owner', b, { body: 'start', objectId: o.id })).body.comment;
      await post('editor', b, { body: 'plain reply', parentId: root.id }); // -> reply notification for the owner
      await post('commenter', b, { body: `reply ${mention(fx.users.owner)}`, parentId: root.id }); // mention AND reply: only the mention is sent
      const list1 = (await notes('owner')).body;
      const mine = list1.notifications.filter((n) => n.boardId === b);
      expect(mine.map((n) => n.type).sort()).toEqual(['mention', 'reply']);
      expect(list1.unreadCount).toBe(2);
      expect(list1.notifications[0].createdAt >= list1.notifications.at(-1).createdAt).toBe(true); // newest first
      const one = await call('owner', 'POST', '/api/notifications/read', { ids: [mine[0].id] });
      expect(one.body).toMatchObject({ updated: 1, unreadCount: 1 });
      expect((await call('owner', 'POST', '/api/notifications/read', { ids: [mine[0].id] })).body.updated).toBe(0);
      expect((await notes('owner', '?unread=1')).body.notifications).toHaveLength(1);
      expect((await call('owner', 'POST', '/api/notifications/read', { all: true })).body).toMatchObject({ updated: 1, unreadCount: 0 });
      expect((await call('owner', 'POST', '/api/notifications/read', {})).status).toBe(400);
      expect((await call('owner', 'POST', '/api/notifications/read', { ids: ['nope'] })).status).toBe(400);
    });

    it('36. nobody can read or change another user\'s notifications', async () => {
      const b = await board();
      const o = await sticky(b);
      const c = (await post('owner', b, { body: `for you ${mention(fx.users.editor)}`, objectId: o.id })).body.comment;
      const theirs = (await notes('editor')).body.notifications.find((n) => n.commentId === c.id);
      expect((await notes('commenter')).body.notifications.some((n) => n.id === theirs.id)).toBe(false);
      const attempt = await call('commenter', 'POST', '/api/notifications/read', { ids: [theirs.id] });
      expect(attempt.body.updated).toBe(0);
      expect((await notes('editor')).body.notifications.find((n) => n.id === theirs.id).read).toBe(false);
      expect((await fetch(`${api.base}/api/notifications`)).status).toBe(401);
    });

    it('38. when access is removed the notification stays but reveals nothing about the board, and stops counting as unread', async () => {
      const b = await board();
      const o = await sticky(b);
      const c = (await post('owner', b, { body: `secret ${mention(fx.users.editor)}`, objectId: o.id })).body.comment;
      const before = await notes('editor');
      expect(before.body.notifications.find((n) => n.commentId === c.id)).toMatchObject({ boardTitle: expect.any(String), excerpt: expect.stringContaining('secret') });
      await rt.pool.query('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?', [fx.workspaceId, fx.users.editor.id]);
      try {
        const after = await notes('editor');
        const n = after.body.notifications.find((x) => x.id === before.body.notifications.find((y) => y.commentId === c.id).id);
        expect(n).toMatchObject({ inaccessible: true, boardId: null });
        expect(JSON.stringify(n)).not.toMatch(/secret|boardTitle|excerpt/);
        expect(after.body.unreadCount).toBe(0);
      } finally {
        await rt.pool.query("INSERT IGNORE INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'editor')", [fx.workspaceId, fx.users.editor.id]);
      }
    });

    it('a deleted comment is shown as deleted in the notification, without its text', async () => {
      const b = await board();
      const o = await sticky(b);
      const c = (await post('owner', b, { body: `oops ${mention(fx.users.editor)}`, objectId: o.id })).body.comment;
      await call('owner', 'DELETE', `/api/comments/${c.id}`);
      const n = expectStatus(await notes('editor'), 200, 'editor notifications').body.notifications.find((x) => x.boardId === b);
      expect(n).toMatchObject({ commentDeleted: true, excerpt: null, commentId: null });
    });

    // Only this test runs an AI worker (which claims ANY queued job in the database), so only this describe takes the cross-file AI lock.
    // Waiting for it can take minutes while other files hold it, so the wait happens in a HOOK with the long timeout; the test itself then
    // starts with the lock already held and keeps its own, much shorter, limit.
    describe('AI notifications (hold the cross-file AI lock)', () => {
      let unlock;
      beforeAll(async () => {
        unlock = await lockAiTests(rt.pool);
      }, AI_LOCK_WAIT_MS);
      afterAll(async () => {
        await unlock?.();
      });

      it('39-41. an AI job notifies its requester once when it succeeds and once when it terminally fails, never on a retry', async () => {
        const b = await board();
        const owner = fx.users.owner.id;
        await sticky(b, 'We decided to launch');
        const engine = makeEngine(rt, { maxAttempts: 3 });
        engine.engine.start();
        try {
          const countFor = async (jobId) => (await rt.pool.query('SELECT type FROM notifications WHERE ai_job_id = ? ORDER BY type', [jobId]))[0].map((r) => r.type);
          // success after one retried failure: exactly one ai_done, nothing for the retry
          const ok = await queueJob(rt.pool, { boardId: b, userId: owner, type: 'diagram', params: { prompt: 'url shortener [[server-error:1]]' } });
          const job = await waitTerminal(rt.pool, ok);
          expect(job.status).toBe('succeeded');
          expect(job.attempts).toBe(2);
          expect(await countFor(ok)).toEqual(['ai_done']);
          // terminal failure after the retries: one ai_failed, no raw provider text
          const bad = await queueJob(rt.pool, { boardId: await board(), userId: owner, type: 'diagram', params: { prompt: 'x thing [[server-error:9]]' } });
          const failed = await waitTerminal(rt.pool, bad);
          expect(failed.status).toBe('failed');
          expect(await countFor(bad)).toEqual(['ai_failed']);
          // finalising again (a recovered or replayed job) never adds another
          await rt.pool.query("INSERT IGNORE INTO notifications (id, user_id, type, board_id, ai_job_id) SELECT UUID(), requested_by, 'ai_failed', board_id, id FROM ai_jobs WHERE id = ?", [bad]);
          expect(await countFor(bad)).toEqual(['ai_failed']);
          // an empty-board summary completes without changing anything and is still announced once
          const empty = await queueJob(rt.pool, { boardId: await board(), userId: owner, type: 'summary', params: {} });
          expect((await waitTerminal(rt.pool, empty)).status).toBe('succeeded');
          expect(await countFor(empty)).toEqual(['ai_done']);
          const mine = expectStatus(await notes('owner'), 200, 'owner notifications').body.notifications;
          const doneN = mine.find((n) => n.job?.id === ok);
          const failN = mine.find((n) => n.job?.id === bad);
          expect(doneN).toMatchObject({ type: 'ai_done', job: { type: 'diagram', status: 'succeeded' }, boardTitle: expect.any(String) });
          expect(failN.type).toBe('ai_failed');
          expect(failN.text).toMatch(/could not generate your diagram/);
          expect(JSON.stringify(failN)).not.toMatch(/server error|503|provider|key/i);
          // nobody else was notified
          expect(expectStatus(await notes('editor'), 200, 'editor notifications').body.notifications.some((n) => n.job?.id === ok)).toBe(false);
        } finally {
          await engine.engine.stop();
        }
      }, 300_000);
    });
  });

  describe('Phase 9A correctness checks', () => {
    it('reusing a requestId on another board returns a bare conflict and never another board\'s comment', async () => {
      const a = await board();
      const other = await board();
      const oa = await sticky(a, 'private board A note');
      const o2 = await sticky(other);
      const requestId = crypto.randomUUID();
      const first = await post('owner', a, { body: 'confidential text of board A', objectId: oa.id, requestId });
      expect(first.status).toBe(201);
      const probe = await post('owner', other, { body: 'probe', objectId: o2.id, requestId });
      expect(probe.status).toBe(409);
      expect(JSON.stringify(probe.body)).not.toMatch(/confidential|board A|comment"?:/);
      expect(probe.body.error.code).toBe('request_reused');
      // another user reusing someone else's id is simply a different submission (keys are per author)
      const cross = await post('editor', a, { body: 'editor text', objectId: oa.id, requestId });
      expect(cross.status).toBe(201);
      expect(cross.body.comment.id).not.toBe(first.body.comment.id);
    });

    it('removing a member from the board takes protected notification data away at once (list and unread count)', async () => {
      const b = await board();
      const o = await sticky(b);
      await post('owner', b, { body: `private ${mention(fx.users.commenter)}`, objectId: o.id });
      expect(expectStatus(await notes('commenter'), 200, 'commenter notifications before removal').body.unreadCount).toBeGreaterThan(0);
      await rt.pool.query('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?', [fx.workspaceId, fx.users.commenter.id]);
      try {
        const res = expectStatus(await notes('commenter'), 200, 'commenter notifications after removal');
        expect(res.body.unreadCount).toBe(0);
        expect(JSON.stringify(res.body)).not.toMatch(/private|Comments board|boardTitle/);
        expect((await list('commenter', b)).status).toBe(403);
      } finally {
        await rt.pool.query("INSERT IGNORE INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'commenter')", [fx.workspaceId, fx.users.commenter.id]);
        await rt.pool.query("UPDATE workspace_members SET role = 'commenter' WHERE workspace_id = ? AND user_id = ?", [fx.workspaceId, fx.users.commenter.id]);
      }
    });

    it('the mention list contains only people with access to this board, with no e-mail addresses, and is readable by viewers only through comment.read', async () => {
      const b = await board();
      const res = await call('viewer', 'GET', `/api/boards/${b}/comments/mentionable`);
      expect(res.status).toBe(200);
      const ids = res.body.members.map((m) => m.userId);
      expect(ids).toEqual(expect.arrayContaining([fx.users.owner.id, fx.users.editor.id, fx.users.commenter.id, fx.users.viewer.id]));
      expect(ids).not.toContain(fx.users.outsider.id);
      for (const m of res.body.members) expect(Object.keys(m).sort()).toEqual(['color', 'name', 'role', 'userId']);
      expect((await call('outsider', 'GET', `/api/boards/${b}/comments/mentionable`)).status).toBe(403);
    });

    it('comments survive a version restore; markers reconnect by object id; a restore to a version without the object keeps the thread', async () => {
      const b = await board();
      const o = await sticky(b, 'will come and go');
      const v1 = expectStatus(await call('owner', 'POST', `/api/boards/${b}/versions`, { name: 'with the note' }), 201, 'save version 1').body.version;
      const c = (await post('commenter', b, { body: 'about the note', objectId: o.id })).body.comment;
      await post('editor', b, { body: 'a reply', parentId: c.id });
      await removeOn(rt, b, fx.users.owner.id, o.id);
      const v2 = expectStatus(await call('owner', 'POST', `/api/boards/${b}/versions`, { name: 'empty' }), 201, 'save version 2').body.version;
      // restore the version that HAS the note: the same object id is back and the thread points at it again
      expect((await call('owner', 'POST', `/api/boards/${b}/versions/${v1.id}/restore`)).status).toBe(200);
      expect((await readObjects(rt, b, fx.users.owner.id)).map((x) => x.id)).toEqual([o.id]);
      let t = (await list('viewer', b)).body.threads;
      expect(t).toHaveLength(1);
      expect(t[0]).toMatchObject({ id: c.id, objectId: o.id });
      expect(t[0].replies).toHaveLength(1);
      // restore the empty version: the object is gone, the thread and its replies are still there
      expect((await call('owner', 'POST', `/api/boards/${b}/versions/${v2.id}/restore`)).status).toBe(200);
      expect(await readObjects(rt, b, fx.users.owner.id)).toEqual([]);
      t = (await list('viewer', b)).body.threads;
      expect(t[0]).toMatchObject({ id: c.id, body: 'about the note' });
      expect(t[0].replies).toHaveLength(1);
    });

    it('deleting a comment removes its markers from lists and keeps notifications from showing its text', async () => {
      const b = await board();
      const o = await sticky(b);
      const c = (await post('owner', b, { body: `delete me ${mention(fx.users.editor)}`, objectId: o.id })).body.comment;
      await call('owner', 'DELETE', `/api/comments/${c.id}`);
      expect((await list('viewer', b)).body.threads).toEqual([]);
      expect((await call('owner', 'DELETE', `/api/comments/${c.id}`)).status).toBe(200); // idempotent
      const n = (await notes('editor')).body.notifications.find((x) => x.boardId === b);
      expect(JSON.stringify(n)).not.toMatch(/delete me/);
    });
  });

  it('59. the evaluation contract is untouched by Phase 8 (routes, shapes and counts)', async () => {
    const b = await board();
    await sticky(b);
    await post('owner', b, { body: 'no effect on objects', x: 1, y: 2 });
    const objects = await readObjects(rt, b, fx.users.owner.id);
    expect(objects).toHaveLength(1);
    expect(Object.keys(objects[0]).sort()).not.toContain('comment');
    await patchOn(rt, b, fx.users.owner.id, objects[0].id, { x: 5 });
    await waitUntil(async () => (await readObjects(rt, b, fx.users.owner.id))[0].x === 5, { label: 'patched' });
  });
});
