import * as Y from 'yjs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MirroProvider } from '../../client/src/realtime/MirroProvider.js';
import { MemoryOutbox } from '../../client/src/realtime/outbox.js';
import { discardEarlySocket, startEarlySocket, takeEarlySocket } from '../../client/src/realtime/earlySocket.js';
import { useAuthStore } from '../../client/src/stores/authStore.js';
import { cleanupTestData, dbAvailable } from '../helpers/api.js';
import { createBoard, createFixture, sleep, startRealtime, tokenFor, waitUntil } from '../helpers/realtime.js';

const available = await dbAvailable();
if (!available) console.warn('[early-socket.test] skipped: MySQL is not configured or not reachable.');

/** The early connection (Phase 9N.1) against the real realtime service: adopted when it matches, discarded or bypassed when it does not, never more access than a normal connection. */
describe.skipIf(!available)('early realtime socket against the real service', () => {
  let rt; let fx;
  const Native = globalThis.WebSocket;
  const opened = [];
  const toClose = [];
  class Counting extends Native { constructor(...a) { super(...a); opened.push(this); } }
  beforeAll(async () => { rt = await startRealtime(); fx = await createFixture(rt.pool); });
  afterEach(async () => { discardEarlySocket(); globalThis.WebSocket = Native; opened.length = 0; for (const x of toClose.splice(0)) await x().catch(() => {}); });
  afterAll(async () => { await rt.stop().catch(() => {}); await cleanupTestData(rt.pool); await rt.end(); });

  const provider = async (boardId, user, extra = {}) => {
    const p = new MirroProvider({ boardId, url: rt.url, doc: new Y.Doc(), outbox: new MemoryOutbox(), getToken: async () => tokenFor(user, 900), backoff: { min: 20, max: 100 }, reauthMinMs: 30, ...extra });
    await p.init(); toClose.push(() => p.destroy());
    return p;
  };
  // (a browser closes a still-connecting socket at once; Node's client keeps it in CLOSING for seconds, so the tests start from an open socket)
  const early = async (args) => { startEarlySocket({ url: rt.url, ...args }); const ws = opened[opened.length - 1]; await waitUntil(() => ws.readyState >= 1, { label: 'early socket open' }); return ws; };
  const live = () => opened.filter((s) => s.readyState === 0 || s.readyState === 1);

  it('is adopted by the provider: one connection in total, synchronised as the right user, token never in the address', async () => {
    globalThis.WebSocket = Counting;
    const board = await createBoard(rt.pool, fx);
    const tok = tokenFor(fx.users.editor, 900);
    await early({ boardId: board, token: tok });
    expect(opened).toHaveLength(1);
    expect(opened[0].url).not.toContain(tok);
    const p = await provider(board, fx.users.editor, { WebSocketImpl: Counting });
    // the provider asks for a token itself: it must be the SAME token for the early socket to be used
    p.getToken = async () => tok;
    p.connect();
    await waitUntil(() => p.getStatus().synced && p.getStatus().conn === 'connected', { timeout: 6000, label: 'synced' });
    expect(opened).toHaveLength(1);
    expect(p.getStatus().role).toBe('editor');
  });

  it('is not used with another token, another board or after logout: the provider opens its own and the early socket is closed', async () => {
    globalThis.WebSocket = Counting;
    const board = await createBoard(rt.pool, fx);
    const other = await createBoard(rt.pool, fx);
    // another user's token
    const first = await early({ boardId: board, token: tokenFor(fx.users.owner, 900) });
    const p = await provider(board, fx.users.viewer, { WebSocketImpl: Counting });
    p.connect();
    await waitUntil(() => p.getStatus().synced, { timeout: 6000, label: 'synced' });
    expect(p.getStatus().role).toBe('viewer'); // never the early socket's (owner) identity
    await waitUntil(() => first.readyState === 3, { label: `early socket closed (state ${first.readyState}, sockets ${opened.length})` });
    expect(opened.length).toBe(2);
    // another board
    const second = await early({ boardId: other, token: tokenFor(fx.users.editor, 900) });
    const p2 = await provider(board, fx.users.editor, { WebSocketImpl: Counting });
    p2.connect();
    await waitUntil(() => p2.getStatus().synced, { timeout: 6000, label: 'synced 2' });
    await waitUntil(() => second.readyState === 3, { label: 'wrong-board early socket closed' });
    // logout
    const third = await early({ boardId: board, token: tokenFor(fx.users.editor, 900) });
    useAuthStore.getState().clear();
    await waitUntil(() => third.readyState === 3, { label: 'closed by logout' });
    expect(takeEarlySocket({ boardId: board, token: 'x', url: rt.url, WebSocketImpl: Counting })).toBeNull();
  });

  it('rapid board switching leaves no open early sockets behind: only the newest is kept at most', async () => {
    globalThis.WebSocket = Counting;
    const a = await createBoard(rt.pool, fx);
    await early({ boardId: a, token: tokenFor(fx.users.editor, 900) });
    for (let i = 0; i < 5; i++) {
      takeEarlySocket({ boardId: crypto.randomUUID(), token: 'x', url: rt.url, WebSocketImpl: Counting }); // a different board asks: the early one is closed, not kept
      await early({ boardId: a, token: tokenFor(fx.users.editor, 900) });
    }
    await sleep(300);
    expect(live().length).toBeLessThanOrEqual(1);
    discardEarlySocket();
    await waitUntil(() => live().length === 0, { label: 'all closed' });
  });

  it('a refused early socket (no role) is never adopted; the provider falls back and ends in the same permanent "forbidden" a normal connection gets, with no board data', async () => {
    globalThis.WebSocket = Counting;
    const board = await createBoard(rt.pool, fx);
    const tok = tokenFor(fx.users.outsider, 900);
    startEarlySocket({ boardId: board, token: tok, url: rt.url });
    await waitUntil(() => opened[0].readyState === 3, { timeout: 6000, label: 'server closed the early socket' });
    const p = await provider(board, fx.users.outsider, { WebSocketImpl: Counting, getToken: async () => tok });
    let objects = 0;
    p.doc?.on?.('update', () => { objects++; });
    p.connect();
    await waitUntil(() => p.getStatus().fatal === 'forbidden', { timeout: 6000, label: 'forbidden' });
    expect(p.getStatus().synced).toBe(false);
    expect(objects).toBe(0);
  });

  it('a member removed while the early socket waited is refused like any connection (the server decides at connect time)', async () => {
    globalThis.WebSocket = Counting;
    const board = await createBoard(rt.pool, fx);
    const user = await fx.mk('earlyremoved');
    await rt.pool.query("INSERT INTO board_members (board_id, user_id, role) VALUES (?, ?, 'editor')", [board, user.id]);
    await rt.pool.query('DELETE FROM board_members WHERE board_id = ? AND user_id = ?', [board, user.id]);
    const tok = tokenFor(user, 900);
    startEarlySocket({ boardId: board, token: tok, url: rt.url });
    await waitUntil(() => opened[0].readyState === 3, { timeout: 6000, label: 'refused' });
    const p = await provider(board, user, { WebSocketImpl: Counting, getToken: async () => tok });
    p.connect();
    await waitUntil(() => p.getStatus().fatal === 'forbidden', { timeout: 6000, label: 'forbidden' });
  });
});
