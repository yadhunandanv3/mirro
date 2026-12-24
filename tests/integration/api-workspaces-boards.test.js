import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanupTestData, dbAvailable, startApi, uniqueEmail } from '../helpers/api.js';

const available = await dbAvailable();
if (!available) console.warn('[api-workspaces-boards.test] skipped: MySQL is not configured or not reachable.');

describe.skipIf(!available)('workspaces and boards API', () => {
  let api;
  beforeAll(async () => {
    api = await startApi();
  });
  afterAll(async () => {
    await cleanupTestData(api.pool);
    await api.close();
  });

  /** Owner with a second workspace member for each role, all in the owner's personal workspace. */
  async function team() {
    const owner = api.client();
    const o = await owner.register('owner');
    const members = {};
    for (const role of ['editor', 'commenter', 'viewer']) {
      const c = api.client();
      const u = await c.register(role);
      const add = await owner.post(`/api/workspaces/${o.workspaceId}/members`, { email: u.email, role });
      expect(add.status).toBe(201);
      members[role] = { client: c, user: u };
    }
    return { owner, o, members, workspaceId: o.workspaceId };
  }

  describe('workspaces', () => {
    it('lists the personal workspace created at registration, with role and counts', async () => {
      const c = api.client();
      const u = await c.register('wslist');
      const res = await c.get('/api/workspaces');
      expect(res.status).toBe(200);
      expect(res.body.workspaces).toHaveLength(1);
      expect(res.body.workspaces[0]).toMatchObject({ id: u.workspaceId, role: 'owner', ownerId: u.id, boardCount: 0, memberCount: 1 });
    });

    it('creates a workspace with the creator as owner member (transactionally) and lists it', async () => {
      const c = api.client();
      const u = await c.register('wscreate');
      const res = await c.post('/api/workspaces', { name: '  Design team  ' });
      expect(res.status).toBe(201);
      expect(res.body.workspace).toMatchObject({ name: 'Design team', role: 'owner', ownerId: u.id });
      const [[m]] = await api.pool.query('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?', [res.body.workspace.id, u.id]);
      expect(m.role).toBe('owner');
      expect((await c.get('/api/workspaces')).body.workspaces).toHaveLength(2);
      expect((await c.post('/api/workspaces', { name: '   ' })).status).toBe(400);
    });

    it('keeps private workspaces isolated between users', async () => {
      const a = api.client();
      const b = api.client();
      const ua = await a.register('private-a');
      await b.register('private-b');
      expect((await b.get('/api/workspaces')).body.workspaces.map((w) => w.id)).not.toContain(ua.workspaceId);
      expect((await b.get(`/api/workspaces/${ua.workspaceId}`)).status).toBe(403);
      expect((await b.get(`/api/workspaces/${ua.workspaceId}/members`)).status).toBe(403);
      expect((await b.get(`/api/workspaces/${ua.workspaceId}/boards`)).status).toBe(403);
      expect((await b.post(`/api/workspaces/${ua.workspaceId}/boards`, { title: 'Sneaky' })).status).toBe(403);
    });

    it('rejects rename and delete from non-owners and answers 404 for unknown or malformed ids', async () => {
      const { owner, members, workspaceId } = await team();
      for (const role of ['editor', 'commenter', 'viewer']) {
        const c = members[role].client;
        expect((await c.patch(`/api/workspaces/${workspaceId}`, { name: 'Hijacked' })).status).toBe(403);
        expect((await c.del(`/api/workspaces/${workspaceId}`)).status).toBe(403);
        expect((await c.post(`/api/workspaces/${workspaceId}/members`, { email: 'x@y.zz', role: 'viewer' })).status).toBe(403);
      }
      const ok = await owner.patch(`/api/workspaces/${workspaceId}`, { name: 'Renamed' });
      expect(ok.status).toBe(200);
      expect(ok.body.workspace.name).toBe('Renamed');
      expect((await owner.get(`/api/workspaces/${crypto.randomUUID()}`)).status).toBe(404);
      expect((await owner.get('/api/workspaces/not-a-uuid')).status).toBe(404);
    });

    it('refuses to delete the only workspace, and deleting another one removes its boards', async () => {
      const c = api.client();
      const u = await c.register('wsdelete');
      expect((await c.del(`/api/workspaces/${u.workspaceId}`)).status).toBe(409);
      const second = (await c.post('/api/workspaces', { name: 'Temp' })).body.workspace;
      const board = (await c.post(`/api/workspaces/${second.id}/boards`, { title: 'Doomed' })).body.board;
      expect((await c.del(`/api/workspaces/${second.id}`)).status).toBe(204);
      expect((await c.get(`/api/boards/${board.id}`)).status).toBe(404);
      expect((await c.get('/api/workspaces')).body.workspaces).toHaveLength(1);
    });

    it('manages membership: add, duplicate, unknown user, change role, protect the owner, remove, leave', async () => {
      const owner = api.client();
      const o = await owner.register('mgr');
      const guest = api.client();
      const g = await guest.register('guest');
      const add = await owner.post(`/api/workspaces/${o.workspaceId}/members`, { email: g.email.toUpperCase(), role: 'viewer' });
      expect(add.status).toBe(201);
      expect(add.body.member).toMatchObject({ userId: g.id, role: 'viewer', isOwner: false });
      expect((await owner.post(`/api/workspaces/${o.workspaceId}/members`, { email: g.email, role: 'editor' })).status).toBe(409);
      const unknown = await owner.post(`/api/workspaces/${o.workspaceId}/members`, { email: uniqueEmail('ghost'), role: 'viewer' });
      expect(unknown.status).toBe(404);
      expect((await owner.post(`/api/workspaces/${o.workspaceId}/members`, { email: g.email, role: 'owner' })).status).toBe(400);

      expect((await guest.get(`/api/workspaces/${o.workspaceId}`)).status).toBe(200);
      const promoted = await owner.patch(`/api/workspaces/${o.workspaceId}/members/${g.id}`, { role: 'editor' });
      expect(promoted.body.member.role).toBe('editor');
      expect((await owner.patch(`/api/workspaces/${o.workspaceId}/members/${g.id}`, { role: 'owner' })).status).toBe(400);
      expect((await owner.patch(`/api/workspaces/${o.workspaceId}/members/${o.id}`, { role: 'viewer' })).status).toBe(400);
      expect((await owner.del(`/api/workspaces/${o.workspaceId}/members/${o.id}`)).status).toBe(400); // last owner

      const members = (await owner.get(`/api/workspaces/${o.workspaceId}/members`)).body.members;
      expect(members.map((m) => m.role)).toEqual(['owner', 'editor']);

      expect((await guest.del(`/api/workspaces/${o.workspaceId}/members/${o.id}`)).status).toBe(400); // cannot remove the owner
      expect((await guest.del(`/api/workspaces/${o.workspaceId}/members/${g.id}`)).status).toBe(204); // leaving is allowed
      expect((await guest.get(`/api/workspaces/${o.workspaceId}`)).status).toBe(403);
    });

    it('removing a workspace member also removes their board-level grants in that workspace', async () => {
      const { owner, o, members } = await team();
      const board = (await owner.post(`/api/workspaces/${o.workspaceId}/boards`, { title: 'Grants' })).body.board;
      const v = members.viewer;
      expect((await owner.put(`/api/boards/${board.id}/members/${v.user.id}`, { role: 'editor' })).status).toBe(200);
      expect((await v.client.get(`/api/boards/${board.id}`)).body.board.role).toBe('editor');
      expect((await owner.del(`/api/workspaces/${o.workspaceId}/members/${v.user.id}`)).status).toBe(204);
      expect((await v.client.get(`/api/boards/${board.id}`)).status).toBe(403);
    });
  });

  describe('boards', () => {
    it('creates a board in a workspace, listing it with the creator as owner', async () => {
      const c = api.client();
      const u = await c.register('bcreate');
      const res = await c.post(`/api/workspaces/${u.workspaceId}/boards`, { title: '  Sprint retro  ' });
      expect(res.status).toBe(201);
      expect(res.body.board).toMatchObject({ title: 'Sprint retro', workspaceId: u.workspaceId, role: 'owner', createdBy: u.id });
      const list = (await c.get('/api/boards')).body.boards;
      expect(list.map((b) => b.id)).toContain(res.body.board.id);
      expect((await c.get(`/api/workspaces/${u.workspaceId}`)).body.workspace.boardCount).toBe(1);
      expect((await c.post(`/api/workspaces/${u.workspaceId}/boards`, { title: '' })).status).toBe(400);
    });

    it('applies the membership model on creation: editors and owners may create; commenters and viewers may not', async () => {
      const { owner, members, workspaceId } = await team();
      expect((await members.viewer.client.post(`/api/workspaces/${workspaceId}/boards`, { title: 'Nope' })).status).toBe(403);
      expect((await members.commenter.client.post(`/api/workspaces/${workspaceId}/boards`, { title: 'Nope' })).status).toBe(403);
      const made = await members.editor.client.post(`/api/workspaces/${workspaceId}/boards`, { title: 'By editor', role: 'owner' });
      expect(made.status).toBe(201);
      expect(made.body.board.role).toBe('owner'); // the creator owns what they create
      // ...and the workspace owner is still an owner too
      expect((await owner.get(`/api/boards/${made.body.board.id}`)).body.board.role).toBe('owner');
      // A role in the request body is ignored: the viewer's role still comes from the database.
      expect((await members.viewer.client.get(`/api/boards/${made.body.board.id}`)).body.board.role).toBe('viewer');
    });

    it('returns metadata and a permission summary that matches the role', async () => {
      const { owner, members, workspaceId } = await team();
      const board = (await owner.post(`/api/workspaces/${workspaceId}/boards`, { title: 'Meta' })).body.board;
      const expected = {
        editor: { edit: true, comment: true, rename: true, share: false, delete: false },
        commenter: { edit: false, comment: true, rename: false, share: false, delete: false },
        viewer: { edit: false, comment: false, rename: false, share: false, delete: false },
      };
      for (const [role, perms] of Object.entries(expected)) {
        const res = await members[role].client.get(`/api/boards/${board.id}`);
        expect(res.body.board).toMatchObject({ title: 'Meta', workspaceId, role, permissions: perms });
        expect(res.body.board.workspaceName).toMatch(/workspace/);
      }
      expect((await owner.get(`/api/boards/${board.id}`)).body.board.permissions).toEqual({ edit: true, comment: true, rename: true, share: true, delete: true });
    });

    it('renames: editors and owners yes, commenters and viewers no', async () => {
      const { owner, members, workspaceId } = await team();
      const board = (await owner.post(`/api/workspaces/${workspaceId}/boards`, { title: 'Before' })).body.board;
      expect((await members.viewer.client.patch(`/api/boards/${board.id}`, { title: 'Hacked' })).status).toBe(403);
      expect((await members.commenter.client.patch(`/api/boards/${board.id}`, { title: 'Hacked' })).status).toBe(403);
      const ed = await members.editor.client.patch(`/api/boards/${board.id}`, { title: 'By editor' });
      expect(ed.status).toBe(200);
      expect(ed.body.board.title).toBe('By editor');
      expect((await owner.patch(`/api/boards/${board.id}`, { title: 'By owner' })).body.board.title).toBe('By owner');
      expect((await owner.patch(`/api/boards/${board.id}`, { title: '' })).status).toBe(400);
    });

    it('deletes (soft) only for owners and the board disappears everywhere', async () => {
      const { owner, members, workspaceId } = await team();
      const board = (await owner.post(`/api/workspaces/${workspaceId}/boards`, { title: 'Delete me' })).body.board;
      for (const role of ['editor', 'commenter', 'viewer']) expect((await members[role].client.del(`/api/boards/${board.id}`)).status).toBe(403);
      expect((await owner.del(`/api/boards/${board.id}`)).status).toBe(204);
      expect((await owner.get(`/api/boards/${board.id}`)).status).toBe(404);
      expect((await members.editor.client.get(`/api/boards/${board.id}`)).status).toBe(404);
      expect((await owner.get('/api/boards')).body.boards.map((b) => b.id)).not.toContain(board.id);
      const [[row]] = await api.pool.query('SELECT deleted_at FROM boards WHERE id = ?', [board.id]);
      expect(row.deleted_at).not.toBeNull(); // soft delete keeps the data
    });

    it('rejects cross-workspace access: another user cannot read, change, delete or list the board', async () => {
      const a = api.client();
      const ua = await a.register('xa');
      const b = api.client();
      await b.register('xb');
      const board = (await a.post(`/api/workspaces/${ua.workspaceId}/boards`, { title: 'Private' })).body.board;
      expect((await b.get(`/api/boards/${board.id}`)).status).toBe(403);
      expect((await b.patch(`/api/boards/${board.id}`, { title: 'x' })).status).toBe(403);
      expect((await b.del(`/api/boards/${board.id}`)).status).toBe(403);
      expect((await b.get(`/api/boards/${board.id}/members`)).status).toBe(403);
      expect((await b.get(`/api/boards/${board.id}/share-links`)).status).toBe(403);
      expect((await b.post(`/api/boards/${board.id}/visit`)).status).toBe(403);
      expect((await b.get('/api/boards')).body.boards.map((x) => x.id)).not.toContain(board.id);
      expect((await b.get(`/api/boards?workspaceId=${ua.workspaceId}`)).body.boards).toEqual([]);
    });

    it('requires authentication for every board and workspace route', async () => {
      const anon = api.client();
      for (const [method, path] of [
        ['GET', '/api/workspaces'],
        ['POST', '/api/workspaces'],
        ['GET', '/api/boards'],
        ['GET', '/api/boards/recent'],
        ['GET', `/api/boards/${crypto.randomUUID()}`],
        ['POST', `/api/share/${'a'.repeat(43)}/redeem`],
      ]) {
        expect((await anon.request(method, path, { body: method === 'POST' ? {} : undefined })).status, `${method} ${path}`).toBe(401);
      }
    });

    it('searches accessible boards, matching wildcard characters literally', async () => {
      const c = api.client();
      const u = await c.register('search');
      for (const title of ['Quarterly planning', 'Retro 100%', 'Retro 1000', 'Under_score']) {
        await c.post(`/api/workspaces/${u.workspaceId}/boards`, { title });
      }
      const titles = async (q) => (await c.get(`/api/boards?q=${encodeURIComponent(q)}`)).body.boards.map((b) => b.title).sort();
      expect(await titles('plan')).toEqual(['Quarterly planning']);
      expect(await titles('100%')).toEqual(['Retro 100%']); // % is not a wildcard
      expect(await titles('_')).toEqual(['Under_score']); // _ is not a wildcard
      expect(await titles('zzz')).toEqual([]);
      expect(await titles('')).toHaveLength(4);
    });

    it('records recently opened boards per user, newest first, excluding deleted boards', async () => {
      const c = api.client();
      const u = await c.register('recent');
      const mk = async (title) => (await c.post(`/api/workspaces/${u.workspaceId}/boards`, { title })).body.board;
      const [one, two, three] = [await mk('One'), await mk('Two'), await mk('Three')];
      expect((await c.get('/api/boards/recent')).body.boards).toEqual([]);
      for (const b of [one, two, three]) {
        expect((await c.post(`/api/boards/${b.id}/visit`)).status).toBe(204);
        await new Promise((r) => setTimeout(r, 15));
      }
      await c.post(`/api/boards/${one.id}/visit`);
      expect((await c.get('/api/boards/recent')).body.boards.map((b) => b.title)).toEqual(['One', 'Three', 'Two']);
      await c.del(`/api/boards/${two.id}`);
      expect((await c.get('/api/boards/recent')).body.boards.map((b) => b.title)).toEqual(['One', 'Three']);
      const other = api.client();
      await other.register('recent-other');
      expect((await other.get('/api/boards/recent')).body.boards).toEqual([]);
    });

    it('keeps evaluation sandbox boards and workspaces out of every normal listing', async () => {
      const c = api.client();
      const u = await c.register('evalisolation');
      // 1) a board flagged is_eval inside the user's own workspace
      const hidden = (await c.post(`/api/workspaces/${u.workspaceId}/boards`, { title: 'Hidden eval board' })).body.board;
      await api.pool.query('UPDATE boards SET is_eval = 1 WHERE id = ?', [hidden.id]);
      // 2) a whole evaluation workspace that the user was somehow made a member of
      const evalUser = crypto.randomUUID();
      const evalWs = crypto.randomUUID();
      const evalBoard = crypto.randomUUID();
      await api.pool.query("INSERT INTO users (id, email, display_name, kind) VALUES (?, ?, 'Eval Owner', 'eval')", [evalUser, uniqueEmail('evalowner')]);
      await api.pool.query('INSERT INTO workspaces (id, name, owner_id) VALUES (?, ?, ?)', [evalWs, 'Eval Workspace', evalUser]);
      await api.pool.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'owner'), (?, ?, 'viewer')", [evalWs, evalUser, evalWs, u.id]);
      await api.pool.query('INSERT INTO boards (id, workspace_id, title, created_by, is_eval) VALUES (?, ?, ?, ?, 1)', [evalBoard, evalWs, 'Eval sandbox', evalUser]);

      expect((await c.get('/api/boards')).body.boards.map((b) => b.id)).not.toContain(hidden.id);
      expect((await c.get('/api/boards')).body.boards.map((b) => b.id)).not.toContain(evalBoard);
      expect((await c.get('/api/boards?q=Eval')).body.boards).toEqual([]);
      expect((await c.get('/api/workspaces')).body.workspaces.map((w) => w.id)).not.toContain(evalWs);
      expect((await c.get('/api/boards/shared')).body.boards).toEqual([]);
      expect((await c.get(`/api/workspaces/${u.workspaceId}`)).body.workspace.boardCount).toBe(0);
    });
  });
});
