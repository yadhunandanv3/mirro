import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashToken } from '@mirro/shared/auth';
import { cleanupTestData, dbAvailable, startApi } from '../helpers/api.js';

const available = await dbAvailable();
if (!available) console.warn('[api-sharing.test] skipped: MySQL is not configured or not reachable.');

describe.skipIf(!available)('share links and board permissions API', () => {
  let api;
  beforeAll(async () => {
    api = await startApi();
  });
  afterAll(async () => {
    await cleanupTestData(api.pool);
    await api.close();
  });

  async function setup() {
    const owner = api.client();
    const o = await owner.register('sowner');
    const board = (await owner.post(`/api/workspaces/${o.workspaceId}/boards`, { title: 'Shared board' })).body.board;
    const link = async (role, expiresInHours) => (await owner.post(`/api/boards/${board.id}/share-links`, { role, expiresInHours })).body.link;
    return { owner, o, board, link };
  }

  describe('generating links', () => {
    it('creates a link whose token is random, returned once, and stored only as a SHA-256 hash', async () => {
      const { owner, board } = await setup();
      const res = await owner.post(`/api/boards/${board.id}/share-links`, { role: 'viewer' });
      expect(res.status).toBe(201);
      const { token, id, role } = res.body.link;
      expect(role).toBe('viewer');
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/); // 256 bits, base64url
      const [[row]] = await api.pool.query('SELECT token_hash, board_id FROM share_links WHERE id = ?', [id]);
      expect(row.token_hash).toBe(hashToken(token));
      expect(row.token_hash).not.toBe(token);
      expect(row.board_id).toBe(board.id);
      const other = await owner.post(`/api/boards/${board.id}/share-links`, { role: 'viewer' });
      expect(other.body.link.token).not.toBe(token); // never reused
    });

    it('lists only active links and never reveals tokens', async () => {
      const { owner, board, link } = await setup();
      const active = await link('editor');
      const expired = await link('viewer', 1);
      const revoked = await link('commenter');
      await api.pool.query('UPDATE share_links SET expires_at = ? WHERE id = ?', [new Date(Date.now() - 1000), expired.id]);
      expect((await owner.del(`/api/boards/${board.id}/share-links/${revoked.id}`)).status).toBe(204);
      const res = await owner.get(`/api/boards/${board.id}/share-links`);
      expect(res.body.links.map((l) => l.id)).toEqual([active.id]);
      expect(res.text).not.toContain(active.token);
      expect(res.text).not.toMatch(/token/i);
      expect((await owner.del(`/api/boards/${board.id}/share-links/${revoked.id}`)).status).toBe(404); // already revoked
    });

    it('supports optional expiry', async () => {
      const { link } = await setup();
      const timed = await link('viewer', 24);
      const forever = await link('viewer');
      expect(new Date(timed.expiresAt).getTime() - Date.now()).toBeGreaterThan(23 * 3_600_000);
      expect(forever.expiresAt).toBeNull();
    });

    it('never allows an owner link or any invalid role', async () => {
      const { owner, board } = await setup();
      for (const role of ['owner', 'admin', '', undefined, 'EDITOR', 42]) {
        const res = await owner.post(`/api/boards/${board.id}/share-links`, { role });
        expect(res.status, String(role)).toBe(400);
      }
      expect((await owner.post(`/api/boards/${board.id}/share-links`, { role: 'viewer', expiresInHours: 0 })).status).toBe(400);
      const [[n]] = await api.pool.query('SELECT COUNT(*) AS n FROM share_links WHERE board_id = ?', [board.id]);
      expect(Number(n.n)).toBe(0);
    });

    it('lets only owners manage links: editors, commenters, viewers and strangers get 403', async () => {
      const { owner, o, board, link } = await setup();
      const existing = await link('viewer');
      for (const role of ['editor', 'commenter', 'viewer']) {
        const c = api.client();
        const u = await c.register(`share-${role}`);
        await owner.post(`/api/workspaces/${o.workspaceId}/members`, { email: u.email, role });
        expect((await c.post(`/api/boards/${board.id}/share-links`, { role: 'viewer' })).status, role).toBe(403);
        expect((await c.get(`/api/boards/${board.id}/share-links`)).status, role).toBe(403);
        expect((await c.del(`/api/boards/${board.id}/share-links/${existing.id}`)).status, role).toBe(403);
      }
      const stranger = api.client();
      await stranger.register('stranger');
      expect((await stranger.post(`/api/boards/${board.id}/share-links`, { role: 'viewer' })).status).toBe(403);
    });
  });

  describe('redeeming links', () => {
    it('requires authentication', async () => {
      const { link } = await setup();
      const l = await link('viewer');
      expect((await api.client().post(`/api/share/${l.token}/redeem`)).status).toBe(401);
    });

    it('grants the link role, lists the board under "shared with me", and enforces that role', async () => {
      const { board, link } = await setup();
      for (const role of ['viewer', 'commenter', 'editor']) {
        const guest = api.client();
        await guest.register(`join-${role}`);
        const l = await link(role);
        const res = await guest.post(`/api/share/${l.token}/redeem`);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ boardId: board.id, boardTitle: 'Shared board', role, changed: true });
        const got = await guest.get(`/api/boards/${board.id}`);
        expect(got.body.board.role).toBe(role);
        expect((await guest.get('/api/boards/shared')).body.boards.map((b) => b.id)).toEqual([board.id]);
        expect((await guest.get('/api/boards?scope=x')).body.boards.map((b) => b.id)).toContain(board.id);
        // what the role may and may not do
        expect((await guest.patch(`/api/boards/${board.id}`, { title: 'Renamed by guest' })).status).toBe(role === 'editor' ? 200 : 403);
        expect((await guest.del(`/api/boards/${board.id}`)).status).toBe(403);
        expect((await guest.post(`/api/boards/${board.id}/share-links`, { role: 'viewer' })).status).toBe(403);
      }
    });

    it('does not make a board-only guest a workspace member', async () => {
      const { o, link } = await setup();
      const guest = api.client();
      await guest.register('guestws');
      await guest.post(`/api/share/${(await link('editor')).token}/redeem`);
      expect((await guest.get(`/api/workspaces/${o.workspaceId}`)).status).toBe(403);
      expect((await guest.post(`/api/workspaces/${o.workspaceId}/boards`, { title: 'x' })).status).toBe(403);
    });

    it('never downgrades: a weaker link leaves a stronger existing permission unchanged', async () => {
      const { board, link, owner, o } = await setup();
      const editorGuest = api.client();
      await editorGuest.register('nodowngrade');
      await editorGuest.post(`/api/share/${(await link('editor')).token}/redeem`);
      const weaker = await editorGuest.post(`/api/share/${(await link('viewer')).token}/redeem`);
      expect(weaker.body).toMatchObject({ role: 'editor', changed: false });
      expect((await editorGuest.get(`/api/boards/${board.id}`)).body.board.role).toBe('editor');

      // a workspace editor redeeming a viewer link keeps editor; the workspace owner stays owner
      const member = api.client();
      const m = await member.register('wsmember');
      await owner.post(`/api/workspaces/${o.workspaceId}/members`, { email: m.email, role: 'editor' });
      const res = await member.post(`/api/share/${(await link('viewer')).token}/redeem`);
      expect(res.body).toMatchObject({ role: 'editor', changed: false });
      const [rows] = await api.pool.query('SELECT 1 FROM board_members WHERE board_id = ? AND user_id = ?', [board.id, m.id]);
      expect(rows).toHaveLength(0); // no redundant grant was created
      const ownerRes = await owner.post(`/api/share/${(await link('editor')).token}/redeem`);
      expect(ownerRes.body).toMatchObject({ role: 'owner', changed: false });
    });

    it('upgrades when the link is stronger than the current permission', async () => {
      const { board, link } = await setup();
      const guest = api.client();
      await guest.register('upgrade');
      await guest.post(`/api/share/${(await link('viewer')).token}/redeem`);
      const res = await guest.post(`/api/share/${(await link('editor')).token}/redeem`);
      expect(res.body).toMatchObject({ role: 'editor', changed: true });
      expect((await guest.get(`/api/boards/${board.id}`)).body.board.role).toBe('editor');
    });

    it('is idempotent when the same link is redeemed twice', async () => {
      const { link, board } = await setup();
      const guest = api.client();
      const g = await guest.register('twice');
      const l = await link('commenter');
      expect((await guest.post(`/api/share/${l.token}/redeem`)).body.changed).toBe(true);
      expect((await guest.post(`/api/share/${l.token}/redeem`)).body.changed).toBe(false);
      const [rows] = await api.pool.query('SELECT role FROM board_members WHERE board_id = ? AND user_id = ?', [board.id, g.id]);
      expect(rows).toEqual([{ role: 'commenter' }]);
    });

    it('rejects expired links with 410', async () => {
      const { link } = await setup();
      const l = await link('viewer', 1);
      await api.pool.query('UPDATE share_links SET expires_at = ? WHERE id = ?', [new Date(Date.now() - 60_000), l.id]);
      const guest = api.client();
      await guest.register('expiredlink');
      const res = await guest.post(`/api/share/${l.token}/redeem`);
      expect(res.status).toBe(410);
      expect(res.body.error.code).toBe('link_expired');
    });

    it('rejects revoked links with 410 but leaves already-redeemed memberships intact', async () => {
      const { owner, board, link } = await setup();
      const l = await link('viewer');
      const early = api.client();
      await early.register('early');
      expect((await early.post(`/api/share/${l.token}/redeem`)).status).toBe(200);
      expect((await owner.del(`/api/boards/${board.id}/share-links/${l.id}`)).status).toBe(204);

      const late = api.client();
      await late.register('late');
      const res = await late.post(`/api/share/${l.token}/redeem`);
      expect(res.status).toBe(410);
      expect(res.body.error.code).toBe('link_revoked');
      expect((await late.get(`/api/boards/${board.id}`)).status).toBe(403);
      expect((await early.get(`/api/boards/${board.id}`)).status).toBe(200); // documented: revoking a link does not remove people already in
    });

    it('answers 404 for unknown and malformed tokens, and for deleted boards', async () => {
      const { owner, board, link } = await setup();
      const guest = api.client();
      await guest.register('badtoken');
      expect((await guest.post(`/api/share/${crypto.randomBytes(32).toString('base64url')}/redeem`)).status).toBe(404);
      expect((await guest.post('/api/share/short/redeem')).status).toBe(404);
      const l = await link('viewer');
      await owner.del(`/api/boards/${board.id}`);
      expect((await guest.post(`/api/share/${l.token}/redeem`)).status).toBe(404);
    });

    it('refuses to open evaluation sandbox boards through a link', async () => {
      const { board, link } = await setup();
      const l = await link('viewer');
      await api.pool.query('UPDATE boards SET is_eval = 1 WHERE id = ?', [board.id]);
      const guest = api.client();
      await guest.register('evallink');
      expect((await guest.post(`/api/share/${l.token}/redeem`)).status).toBe(404);
    });

    it('rate limits token guessing', async () => {
      const limited = await startApi({ rateLimit: true, limits: { redeem: { limit: 3, windowMs: 60_000 } } });
      try {
        const c = limited.client();
        await c.register('guesser');
        for (let i = 0; i < 3; i++) expect((await c.post(`/api/share/${crypto.randomBytes(32).toString('base64url')}/redeem`)).status).toBe(404);
        expect((await c.post(`/api/share/${crypto.randomBytes(32).toString('base64url')}/redeem`)).status).toBe(429);
      } finally {
        await cleanupTestData(limited.pool);
        await limited.close();
      }
    });
  });

  describe('managing people with access', () => {
    it('shows workspace owner, workspace members and link guests with their effective roles', async () => {
      const { owner, o, board, link } = await setup();
      const wsMember = api.client();
      const m = await wsMember.register('listws');
      await owner.post(`/api/workspaces/${o.workspaceId}/members`, { email: m.email, role: 'commenter' });
      const guest = api.client();
      const g = await guest.register('listguest');
      await guest.post(`/api/share/${(await link('editor')).token}/redeem`);

      const people = (await owner.get(`/api/boards/${board.id}/members`)).body.members;
      expect(people.find((p) => p.userId === o.id)).toMatchObject({ role: 'owner', source: 'owner', locked: true });
      expect(people.find((p) => p.userId === m.id)).toMatchObject({ role: 'commenter', source: 'workspace', locked: false });
      expect(people.find((p) => p.userId === g.id)).toMatchObject({ role: 'editor', source: 'board', locked: false });
      expect(people[0].userId).toBe(o.id); // owner first
      expect(JSON.stringify(people)).not.toMatch(/password|hash/i);
      // every person with access can see who else has access
      expect((await guest.get(`/api/boards/${board.id}/members`)).status).toBe(200);
      expect((await api.client().get(`/api/boards/${board.id}/members`)).status).toBe(401);
    });

    it('lets the owner change a board-level role, taking effect immediately, in both directions', async () => {
      const { owner, o, board, link } = await setup();
      const guest = api.client();
      const g = await guest.register('changeme');
      await guest.post(`/api/share/${(await link('viewer')).token}/redeem`);
      expect((await owner.put(`/api/boards/${board.id}/members/${g.id}`, { role: 'editor' })).body.member).toMatchObject({ role: 'editor', source: 'board' });
      expect((await guest.get(`/api/boards/${board.id}`)).body.board.role).toBe('editor');
      expect((await owner.put(`/api/boards/${board.id}/members/${g.id}`, { role: 'commenter' })).body.member.role).toBe('commenter');
      expect((await guest.patch(`/api/boards/${board.id}`, { title: 'nope' })).status).toBe(403);

      // a workspace member can be restricted on one board without changing the workspace role
      const wsMember = api.client();
      const m = await wsMember.register('restrict');
      await owner.post(`/api/workspaces/${o.workspaceId}/members`, { email: m.email, role: 'editor' });
      await owner.put(`/api/boards/${board.id}/members/${m.id}`, { role: 'viewer' });
      expect((await wsMember.get(`/api/boards/${board.id}`)).body.board.role).toBe('viewer');
      const other = (await owner.post(`/api/workspaces/${o.workspaceId}/boards`, { title: 'Other board' })).body.board;
      expect((await wsMember.get(`/api/boards/${other.id}`)).body.board.role).toBe('editor');
    });

    it('prevents owner privilege escalation in every way', async () => {
      const { owner, o, board, link } = await setup();
      const editor = api.client();
      const e = await editor.register('escalate');
      await owner.post(`/api/workspaces/${o.workspaceId}/members`, { email: e.email, role: 'editor' });
      const viewerGuest = api.client();
      const v = await viewerGuest.register('escalate-v');
      await viewerGuest.post(`/api/share/${(await link('viewer')).token}/redeem`);

      // nobody can be promoted to owner through the API
      expect((await owner.put(`/api/boards/${board.id}/members/${e.id}`, { role: 'owner' })).status).toBe(400);
      expect((await owner.patch(`/api/workspaces/${o.workspaceId}/members/${e.id}`, { role: 'owner' })).status).toBe(400);
      // non-owners cannot change anyone's role, including their own
      expect((await editor.put(`/api/boards/${board.id}/members/${e.id}`, { role: 'editor' })).status).toBe(403);
      expect((await viewerGuest.put(`/api/boards/${board.id}/members/${v.id}`, { role: 'editor' })).status).toBe(403);
      expect((await viewerGuest.put(`/api/boards/${board.id}/members/${o.id}`, { role: 'viewer' })).status).toBe(403);
      expect((await editor.del(`/api/boards/${board.id}/members/${v.id}`)).status).toBe(403);
      // sending a role in the request body does nothing
      expect((await viewerGuest.patch(`/api/boards/${board.id}`, { title: 'x', role: 'owner' })).status).toBe(403);
      expect((await viewerGuest.get(`/api/boards/${board.id}`)).body.board.role).toBe('viewer');
      // an unrelated user cannot grant themselves anything
      const stranger = api.client();
      const s = await stranger.register('escalate-s');
      expect((await stranger.put(`/api/boards/${board.id}/members/${s.id}`, { role: 'editor' })).status).toBe(403);
      // and a role cannot be set for a person who has no access at all
      expect((await owner.put(`/api/boards/${board.id}/members/${s.id}`, { role: 'editor' })).status).toBe(404);
    });

    it('protects the last owner: the workspace owner cannot be demoted or removed from a board', async () => {
      const { owner, o, board } = await setup();
      expect((await owner.put(`/api/boards/${board.id}/members/${o.id}`, { role: 'viewer' })).status).toBe(400);
      const res = await owner.del(`/api/boards/${board.id}/members/${o.id}`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('last_owner');
      expect((await owner.get(`/api/boards/${board.id}`)).body.board.role).toBe('owner');
    });

    it('removes a board member (access ends at once) and explains how to remove workspace members', async () => {
      const { owner, o, board, link } = await setup();
      const guest = api.client();
      const g = await guest.register('removeme');
      await guest.post(`/api/share/${(await link('editor')).token}/redeem`);
      expect((await owner.del(`/api/boards/${board.id}/members/${g.id}`)).status).toBe(204);
      expect((await guest.get(`/api/boards/${board.id}`)).status).toBe(403);
      expect((await guest.get('/api/boards/shared')).body.boards).toEqual([]);

      const wsMember = api.client();
      const m = await wsMember.register('removews');
      await owner.post(`/api/workspaces/${o.workspaceId}/members`, { email: m.email, role: 'viewer' });
      const res = await owner.del(`/api/boards/${board.id}/members/${m.id}`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('workspace_member');
      expect((await wsMember.get(`/api/boards/${board.id}`)).status).toBe(200);
    });

    it('lets a person with a board grant rejoin after removal only through a new, valid link', async () => {
      const { owner, board, link } = await setup();
      const guest = api.client();
      const g = await guest.register('rejoin');
      const l = await link('viewer');
      await guest.post(`/api/share/${l.token}/redeem`);
      await owner.del(`/api/boards/${board.id}/members/${g.id}`);
      expect((await guest.get(`/api/boards/${board.id}`)).status).toBe(403);
      expect((await guest.post(`/api/share/${l.token}/redeem`)).body).toMatchObject({ role: 'viewer', changed: true });
      expect((await guest.get(`/api/boards/${board.id}`)).status).toBe(200);
    });

    it('does not expose accounts of unrelated users', async () => {
      const { owner, board } = await setup();
      const outsider = api.client();
      const out = await outsider.register('outsider');
      const people = (await owner.get(`/api/boards/${board.id}/members`)).body.members;
      expect(people.map((p) => p.userId)).not.toContain(out.id);
    });
  });
});
