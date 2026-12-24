import crypto from 'node:crypto';
import * as encoding from 'lib0/encoding';
import * as Y from 'yjs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { signAccessToken } from '@mirro/shared/auth';
import { createObject, getObjects } from '@mirro/shared/doc';
import { TEST_SECRET, cleanupTestData, dbAvailable, uniqueEmail } from '../helpers/api.js';
import { TAG, TestClient, capturingLogger, countRows, createFixture, sleep, startRealtime, waitUntil } from '../helpers/realtime.js';

const available = await dbAvailable();
if (!available) console.warn('[realtime-auth.test] skipped: MySQL is not configured or not reachable.');

describe.skipIf(!available)('realtime authentication and authorization', () => {
  const captured = capturingLogger();
  let rt;
  let fx;
  const clients = [];
  const open = async (options) => {
    const c = await TestClient.open(rt.url, options);
    clients.push(c);
    return c;
  };

  beforeAll(async () => {
    rt = await startRealtime({ logger: captured.logger });
    fx = await createFixture(rt.pool);
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
  });
  afterAll(async () => {
    await rt.stop();
    await cleanupTestData(rt.pool);
    await rt.end();
  });

  const expectRejected = async (client, token, boardId, closeCode, errorCode) => {
    const err = await client.authenticate(token, boardId).then(
      () => null,
      (e) => e,
    );
    expect(err, 'authentication should have been rejected').not.toBeNull();
    expect(err.close.code).toBe(closeCode);
    expect(err.error).toMatchObject({ t: 'error', code: errorCode });
    expect(client.binaryTags).toEqual([]); // no board data of any kind
    expect(client.texts.filter((m) => m.t !== 'error')).toEqual([]);
  };

  describe('before authentication', () => {
    it('sends nothing to a client that has not authenticated', async () => {
      const c = await open();
      await sleep(200);
      expect(c.rawFrames).toBe(0);
      expect(c.closeInfo).toBeNull();
    });

    it('closes with 4408 when no auth message arrives in time', async () => {
      const c = await open();
      const info = await c.waitClosed();
      expect(info.code).toBe(4408);
      expect(c.texts[0]).toMatchObject({ t: 'error', code: 'auth_timeout' });
    });

    it('closes with 4401 on a binary frame, including a well-formed sync message', async () => {
      const c = await open();
      c.sendBinary(TAG.SYNC, new Uint8Array([0, 0]));
      expect((await c.waitClosed()).code).toBe(4401);
      expect(c.binaryTags).toEqual([]);
    });

    it('closes with 4401 on any text message other than auth', async () => {
      const c = await open();
      c.sendJson({ t: 'ping' });
      expect((await c.waitClosed()).code).toBe(4401);
    });

    it('closes with 4413 on an oversized message', async () => {
      const c = await open();
      c.sendText(JSON.stringify({ t: 'auth', token: 'x'.repeat(100_000), boardId: fx.boardId }));
      expect((await c.waitClosed()).code).toBe(4413);
    });

    it('rejects a browser origin that is not allowed', async () => {
      await expect(TestClient.open(rt.url, { origin: 'http://evil.example' })).rejects.toMatchObject({ status: 403 });
    });
  });

  describe('first-message authentication', () => {
    it('lets every role in with its own role, and sends ready before anything else', async () => {
      for (const role of ['owner', 'editor', 'commenter', 'viewer']) {
        const c = await open();
        const ready = await c.authenticate(fx.users[role].token, fx.boardId);
        expect(ready).toMatchObject({ t: 'ready', role, userId: fx.users[role].id });
        expect(typeof ready.color).toBe('string');
        expect(c.texts[0].t).toBe('ready');
        expect(c.binaryTags).toEqual([]); // nothing but the ready message until the client starts syncing
      }
    });

    it('rejects garbage, empty, non-string and malformed credentials with 4401', async () => {
      for (const token of ['garbage', '', 12345, null, undefined, 'a.b.c']) {
        const c = await open();
        await expectRejected(c, token, fx.boardId, 4401, 'unauthenticated');
      }
      const c = await open();
      c.sendJson({ t: 'auth', token: fx.users.editor.token }); // no boardId
      expect((await c.waitClosed()).code).toBe(4401);
    });

    it('rejects an expired access token with the code token_expired', async () => {
      const c = await open();
      const past = Math.floor(Date.now() / 1000) - 3600;
      const expired = signAccessToken({ secret: TEST_SECRET, userId: fx.users.editor.id, sid: fx.users.editor.sid, ttlSeconds: 60, now: past });
      await expectRejected(c, expired, fx.boardId, 4401, 'token_expired');
    });

    it('rejects tokens that are forged, signed with another secret, or unsigned', async () => {
      const wrongSecret = signAccessToken({ secret: 'another-secret-that-is-long-enough-123456', userId: fx.users.owner.id, sid: fx.users.owner.sid, ttlSeconds: 600 });
      await expectRejected(await open(), wrongSecret, fx.boardId, 4401, 'unauthenticated');
      const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const none = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: fx.users.owner.id, kind: 'user', sid: fx.users.owner.sid, exp: Math.floor(Date.now() / 1000) + 600 })}.`;
      await expectRejected(await open(), none, fx.boardId, 4401, 'unauthenticated');
      const tampered = `${fx.users.viewer.token.slice(0, -4)}AAAA`;
      await expectRejected(await open(), tampered, fx.boardId, 4401, 'unauthenticated');
    });

    it('rejects a valid token whose session was revoked, or that has no session', async () => {
      const u = await fx.mk('revoked');
      await rt.pool.query('UPDATE auth_sessions SET revoked_at = UTC_TIMESTAMP(3) WHERE id = ?', [u.sid]);
      await expectRejected(await open(), u.token, fx.boardId, 4401, 'session_revoked');
      const noSession = signAccessToken({ secret: TEST_SECRET, userId: fx.users.owner.id, ttlSeconds: 600 }); // kind user without sid
      await expectRejected(await open(), noSession, fx.boardId, 4401, 'unauthenticated');
      const ghost = signAccessToken({ secret: TEST_SECRET, userId: fx.users.owner.id, sid: crypto.randomUUID(), ttlSeconds: 600 });
      await expectRejected(await open(), ghost, fx.boardId, 4401, 'session_revoked');
    });

    it('rejects an expired session', async () => {
      const u = await fx.mk('sessionexpired');
      await rt.pool.query('UPDATE auth_sessions SET expires_at = ? WHERE id = ?', [new Date(Date.now() - 1000), u.sid]);
      await expectRejected(await open(), u.token, fx.boardId, 4401, 'session_revoked');
    });

    it('rejects a user with no role on the board (4403) without revealing anything about it', async () => {
      const c = await open();
      await expectRejected(c, fx.users.outsider.token, fx.boardId, 4403, 'forbidden');
      expect(JSON.stringify(c.texts)).not.toMatch(/RT test|workspace|objects/i);
    });

    it('answers 4404 for unknown, malformed and deleted boards', async () => {
      await expectRejected(await open(), fx.users.owner.token, crypto.randomUUID(), 4404, 'board_not_found');
      await expectRejected(await open(), fx.users.owner.token, 'not-a-uuid', 4404, 'board_not_found');
      await expectRejected(await open(), fx.users.owner.token, 42, 4401, 'unauthenticated');
      const gone = crypto.randomUUID();
      await rt.pool.query('INSERT INTO boards (id, workspace_id, title, created_by, deleted_at) VALUES (?, ?, ?, ?, UTC_TIMESTAMP(3))', [gone, fx.workspaceId, 'deleted', fx.users.owner.id]);
      await expectRejected(await open(), fx.users.owner.token, gone, 4404, 'board_not_found');
    });

    it('does not accept a second auth message after ready', async () => {
      const c = await open();
      await c.authenticate(fx.users.editor.token, fx.boardId);
      c.sendJson({ t: 'auth', token: fx.users.owner.token, boardId: fx.boardId });
      await c.waitForText((m) => m.t === 'denied' && m.reason === 'invalid');
      expect(c.texts.filter((m) => m.t === 'ready')).toHaveLength(1);
      expect(c.closeInfo).toBeNull();
    });

    it('never writes tokens, secrets or the Authorization material into its logs', async () => {
      const c = await open();
      await c.authenticate(fx.users.viewer.token, fx.boardId);
      await expectRejected(await open(), 'secret-looking-garbage-token-value', fx.boardId, 4401, 'unauthenticated');
      await expectRejected(await open(), `${fx.users.editor.token.slice(0, -3)}xyz`, fx.boardId, 4401, 'unauthenticated');
      const all = captured.lines.join('\n');
      expect(all.length).toBeGreaterThan(0);
      expect(all).not.toContain(fx.users.viewer.token);
      expect(all).not.toContain(fx.users.editor.token.slice(0, 40));
      expect(all).not.toContain('secret-looking-garbage-token-value');
      expect(all).not.toContain(TEST_SECRET);
      expect(all).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}/);
    });
  });

  describe('evaluation tokens', () => {
    it('are rejected unless EVAL_ENABLED=true, and accepted (for sandbox users with a role) when it is', async () => {
      const evalId = crypto.randomUUID();
      await rt.pool.query("INSERT INTO users (id, email, display_name, kind) VALUES (?, ?, 'Eval', 'eval')", [evalId, uniqueEmail('evalws')]);
      await rt.pool.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'editor')", [fx.workspaceId, evalId]);
      const token = signAccessToken({ secret: TEST_SECRET, userId: evalId, kind: 'eval', ttlSeconds: 600 });
      await expectRejected(await open(), token, fx.boardId, 4401, 'unauthenticated');

      const on = await startRealtime({ env: { EVAL_ENABLED: 'true' } });
      try {
        const c = await TestClient.open(on.url);
        clients.push(c);
        expect(await c.authenticate(token, fx.boardId)).toMatchObject({ t: 'ready', role: 'editor' });
      } finally {
        await on.stop();
        await on.end();
      }
    });
  });

  describe('write permissions are enforced on every write-capable message', () => {
    it.each(['viewer', 'commenter'])('a %s cannot change the board with CLIENT_UPDATE, sync update or sync step 2', async (role) => {
      const editor = await TestClient.join(rt.url, fx.users.editor.token, fx.boardId);
      clients.push(editor);
      const c = await open();
      await c.authenticate(fx.users[role].token, fx.boardId);
      await c.sync();
      const before = await countRows(rt.pool, fx.boardId);

      // craft a real, valid update that a writer would be allowed to send
      const forger = new Y.Doc();
      let update;
      forger.on('update', (u) => (update = u));
      createObject(forger, { type: 'sticky', text: `forged by ${role}` });

      const id = c.sendClientUpdate(update, 99);
      const denied = await c.waitForText((m) => m.t === 'denied' && m.clientUpdateId === id);
      expect(denied.reason).toBe('read_only');

      // A y-protocols sync message: varUint message type, then the update as a length-prefixed byte array.
      const wrapped = (type) => {
        const e = encoding.createEncoder();
        encoding.writeVarUint(e, type);
        encoding.writeVarUint8Array(e, update);
        return encoding.toUint8Array(e);
      };
      c.sendBinary(TAG.SYNC, wrapped(2)); // sync "update"
      c.sendBinary(TAG.SYNC, wrapped(1)); // sync "step 2"
      await waitUntil(() => c.texts.filter((m) => m.t === 'denied' && m.reason === 'read_only').length >= 3, { label: '3 denials' });

      await sleep(120);
      expect(getObjects(editor.doc).size).toBe(0); // nobody else ever saw it
      expect(await countRows(rt.pool, fx.boardId)).toBe(before); // and nothing was persisted
      expect(c.acked.size).toBe(0); // and it was never acknowledged
      expect(c.closeInfo).toBeNull(); // the connection stays usable for reading
    });

    it('lets an editor and an owner write, and acknowledges after the commit', async () => {
      for (const role of ['editor', 'owner']) {
        const c = await TestClient.join(rt.url, fx.users[role].token, fx.boardId);
        clients.push(c);
        const seq = await c.editAndAck(() => createObject(c.doc, { type: 'rect', text: `by ${role}` }));
        expect(seq).toBeGreaterThan(0);
      }
    });
  });

  describe('malformed protocol messages', () => {
    it('answers invalid input with denied/invalid, keeps the connection, and leaves the board untouched', async () => {
      const c = await open();
      await c.authenticate(fx.users.editor.token, fx.boardId);
      await c.sync();
      const before = await countRows(rt.pool, fx.boardId);
      c.sendText('{not json');
      c.sendJson({ t: 'who.knows' });
      c.sendBinary(99, new Uint8Array([1, 2, 3])); // unknown tag
      c.sendRaw(new Uint8Array([])); // empty binary frame
      c.sendBinary(TAG.SYNC, new Uint8Array([7, 1, 2])); // unknown sync type
      c.sendBinary(TAG.SYNC, new Uint8Array([2, 200, 200])); // truncated
      c.sendBinary(TAG.CLIENT_UPDATE, new Uint8Array([])); // no id
      c.sendBinary(TAG.CLIENT_UPDATE, new Uint8Array([5, 250, 251, 252, 253])); // id + garbage update
      await waitUntil(() => c.texts.filter((m) => m.t === 'denied' && m.reason === 'invalid').length >= 8, { label: '8 invalid replies' });
      expect(c.closeInfo).toBeNull();
      expect(await countRows(rt.pool, fx.boardId)).toBe(before);
      expect(c.acked.size).toBe(0);
      c.autoSend = true;
      await c.editAndAck(() => createObject(c.doc, { type: 'sticky', text: 'still works' })); // and it still works afterwards
    });

    it('closes the connection with 4429 after too many invalid messages', async () => {
      const c = await open();
      await c.authenticate(fx.users.viewer.token, fx.boardId);
      for (let i = 0; i < 12; i++) c.sendText('{nope');
      expect((await c.waitClosed()).code).toBe(4429);
    });

    it('a garbage update never corrupts the live document for other clients', async () => {
      const good = await TestClient.join(rt.url, fx.users.owner.token, fx.boardId);
      clients.push(good);
      const bad = await open();
      await bad.authenticate(fx.users.editor.token, fx.boardId);
      await bad.sync();
      const sizeBefore = getObjects(good.doc).size;
      bad.sendBinary(TAG.CLIENT_UPDATE, new Uint8Array([1, 0xff, 0xff, 0xff, 0xff, 0xff]));
      bad.sendBinary(TAG.CLIENT_UPDATE, new Uint8Array([2, 1, 1, 1, 1, 1, 1, 1, 1]));
      await bad.waitForText((m) => m.t === 'denied' && m.reason === 'invalid');
      await good.editAndAck(() => createObject(good.doc, { type: 'ellipse', text: 'after garbage' }));
      const fresh = await TestClient.join(rt.url, fx.users.viewer.token, fx.boardId);
      clients.push(fresh);
      await waitUntil(() => getObjects(fresh.doc).size === sizeBefore + 1, { label: 'fresh client sees the good object' });
    });
  });

  describe('limits', () => {
    it('closes with 4429 when a client floods the server with messages', async () => {
      const limited = await startRealtime({ env: { REALTIME_MAX_MSGS_PER_SEC: '20' } });
      try {
        const c = await TestClient.open(limited.url);
        clients.push(c);
        await c.authenticate(fx.users.viewer.token, fx.boardId);
        for (let i = 0; i < 100; i++) c.sendJson({ t: 'ping' });
        expect((await c.waitClosed()).code).toBe(4429);
      } finally {
        await limited.stop();
        await limited.end();
      }
    });

    it('closes a connection that sends a frame larger than the synchronisation limit', async () => {
      // The hard frame limit is the larger of the control limit and the sync limit, so shrink both.
      const small = await startRealtime({ env: { REALTIME_MAX_SYNC_BYTES: '4096', REALTIME_MAX_PAYLOAD_BYTES: '2048' } });
      try {
        const c = await TestClient.open(small.url);
        clients.push(c);
        await c.authenticate(fx.users.editor.token, fx.boardId);
        c.sendBinary(TAG.CLIENT_UPDATE, new Uint8Array(10_000));
        expect((await c.waitClosed()).code).toBe(1009);
      } finally {
        await small.stop();
        await small.end();
      }
    });
  });
});
