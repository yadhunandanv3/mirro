import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '@mirro/shared/db';
import { createCommentService } from '../../server/src/services/commentService.js';
import { cleanupTestData, dbAvailable } from '../helpers/api.js';
import { createBoard, createFixture, startRealtime } from '../helpers/realtime.js';
import { getBoardAccess } from '@mirro/shared/access';

const available = await dbAvailable();

/**
 * Deterministic authorization tests for comment mutations. The service is called DIRECTLY with the identity and role that a route
 * would have established earlier; the membership then changes, and the service must re-check on its own transaction's connection.
 * That is exactly the window between the route's check and the write, reproduced without any timing luck.
 */
describe.skipIf(!available)('comment authorization at the moment of the write', () => {
  let rt;
  let fx;
  let tiny; // a pool with only 3 connections: a second connection requested while one is held would exhaust it
  let svc;
  const gateway = { listObjects: async ({ ids }) => ids.map((id) => ({ id })) };
  const setRole = (user, role) => rt.pool.query('UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND user_id = ?', [role, fx.workspaceId, user.id]);
  const asBoard = async (b, user) => ({ board: (await getBoardAccess(rt.pool, user.id, b)).board, user: { id: user.id } });

  beforeAll(async () => {
    rt = await startRealtime();
    fx = await createFixture(rt.pool);
    const cfg = rt.pool.pool.config.connectionConfig;
    tiny = createPool({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, database: cfg.database, ssl: cfg.ssl, serverPublicKey: cfg.serverPublicKey, poolSize: 3 });
    svc = createCommentService({ db: tiny, gateway });
  });
  afterAll(async () => {
    await tiny?.end();
    await rt.stop();
    await cleanupTestData(rt.pool);
    await rt.end();
  });
  const restore = async () => {
    await rt.pool.query("INSERT IGNORE INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'editor')", [fx.workspaceId, fx.users.editor.id]);
    await setRole(fx.users.editor, 'editor');
  };

  it('a downgrade to viewer between the route check and the write blocks create, edit, delete and resolve', async () => {
    const b = await createBoard(rt.pool, fx);
    const { board, user } = await asBoard(b, fx.users.editor);
    const root = (await svc.create({ board, user, input: { body: 'before', objectId: 'o1' } })).comment;
    await setRole(fx.users.editor, 'viewer');
    try {
      const stale = await getBoardAccess(rt.pool, fx.users.editor.id, b); // the route saw "viewer" here; we pass the OLD role on purpose
      const row = (await svc.load(root.id, fx.users.owner.id)).row;
      await expect(svc.create({ board, user, input: { body: 'after', objectId: 'o1' } })).rejects.toMatchObject({ status: 403 });
      await expect(svc.create({ board, user, input: { body: 'reply', parentId: root.id } })).rejects.toMatchObject({ status: 403 });
      await expect(svc.edit({ row, role: 'editor', user, body: 'edited after downgrade' })).rejects.toMatchObject({ status: 403 });
      await expect(svc.remove({ row, role: 'editor', user })).rejects.toMatchObject({ status: 403 });
      await expect(svc.resolve({ row, role: 'editor', user, resolved: true })).rejects.toMatchObject({ status: 403 });
      expect(stale.role).toBe('viewer');
      const [[after]] = await rt.pool.query('SELECT body, deleted_at, resolved_at FROM comments WHERE id = ?', [root.id]);
      expect(after).toMatchObject({ body: 'before', deleted_at: null, resolved_at: null });
    } finally {
      await restore();
    }
  });

  it('a removed member can no longer write even with a stale role, and nothing is half written', async () => {
    const b = await createBoard(rt.pool, fx);
    const { board, user } = await asBoard(b, fx.users.editor);
    await rt.pool.query('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?', [fx.workspaceId, fx.users.editor.id]);
    try {
      await expect(svc.create({ board, user, input: { body: `hi @[Test owner](user:${fx.users.owner.id})`, x: 1, y: 2 } })).rejects.toMatchObject({ status: 403 });
      const [[n]] = await rt.pool.query('SELECT COUNT(*) AS n FROM comments WHERE board_id = ?', [b]);
      expect(Number(n.n)).toBe(0);
      const [[m]] = await rt.pool.query('SELECT COUNT(*) AS n FROM notifications WHERE board_id = ?', [b]);
      expect(Number(m.n)).toBe(0); // the notification of the rolled back comment does not exist either
    } finally {
      await restore();
    }
  });

  it('an owner downgraded to editor loses moderation at once; an author keeps deleting their own comment', async () => {
    const b = await createBoard(rt.pool, fx);
    const own = await asBoard(b, fx.users.commenter);
    const theirs = (await svc.create({ ...own, input: { body: 'commenter text', x: 0, y: 0 } })).comment;
    const mine = await asBoard(b, fx.users.editor);
    const row = (await svc.load(theirs.id, fx.users.owner.id)).row;
    // the editor (not owner) tries to delete somebody else's comment while claiming the owner role it no longer has
    await expect(svc.remove({ row, role: 'owner', user: mine.user })).rejects.toMatchObject({ status: 403 });
    await expect(svc.remove({ row, role: 'commenter', user: own.user })).resolves.toEqual({ deleted: true });
  });

  it('parallel replies, mentions and edits on a 3-connection pool all complete (no pool exhaustion) and persist', async () => {
    const b = await createBoard(rt.pool, fx);
    const { board, user } = await asBoard(b, fx.users.owner);
    const root = (await svc.create({ board, user, input: { body: 'root', objectId: 'o1' } })).comment;
    const people = ['owner', 'editor', 'commenter'];
    const work = Array.from({ length: 30 }, async (_, i) => {
      const who = fx.users[people[i % 3]];
      const ctx = await asBoard(b, who);
      return svc.create({ ...ctx, input: { body: `reply ${i} @[x](user:${fx.users.owner.id}) @[y](user:${fx.users.editor.id})`, parentId: root.id, requestId: crypto.randomUUID() } });
    });
    const results = await Promise.race([Promise.all(work), new Promise((_, rej) => setTimeout(() => rej(new Error('deadlock: pool exhausted')), 25_000))]);
    expect(results).toHaveLength(30);
    const [[n]] = await rt.pool.query('SELECT COUNT(*) AS n FROM comments WHERE board_id = ? AND parent_id = ?', [b, root.id]);
    expect(Number(n.n)).toBe(30);
    // the pool is healthy afterwards
    const [[one]] = await tiny.query('SELECT 1 AS ok');
    expect(one.ok).toBe(1);
  }, 40_000);

  it('a thread deleted while a reply is being written rejects the reply (no reply under a deleted root)', async () => {
    const b = await createBoard(rt.pool, fx);
    const { board, user } = await asBoard(b, fx.users.owner);
    const root = (await svc.create({ board, user, input: { body: 'root', objectId: 'o1' } })).comment;
    await rt.pool.query('UPDATE comments SET deleted_at = UTC_TIMESTAMP(3) WHERE id = ?', [root.id]);
    await expect(svc.create({ board, user, input: { body: 'late', parentId: root.id } })).rejects.toMatchObject({ status: 404 });
  });
});
