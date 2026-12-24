import * as awarenessProtocol from 'y-protocols/awareness';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { cleanupTestData, dbAvailable } from '../helpers/api.js';
import { TAG, TestClient, countRows, createBoard, createFixture, sleep, startRealtime, waitUntil } from '../helpers/realtime.js';

const available = await dbAvailable();
if (!available) console.warn('[presence.test] skipped: MySQL is not configured or not reachable.');

/** Presence over the real awareness transport: identity is stamped by the server, nothing is stored. */
describe.skipIf(!available)('live presence (awareness)', () => {
  let rt;
  let fx;
  const clients = [];

  const join = async (role, board) => {
    const c = await TestClient.join(rt.url, fx.users[role].token, board);
    clients.push(c);
    return c;
  };
  const stateOf = (viewer, subject) => [...viewer.awareness.getStates()].find(([id]) => id === subject.doc.clientID)?.[1];

  beforeAll(async () => {
    rt = await startRealtime();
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

  it('relays cursor and selection to the others, with the identity the SERVER stamped', async () => {
    const board = await createBoard(rt.pool, fx);
    const a = await join('owner', board);
    const b = await join('editor', board);
    a.awareness.setLocalState({ user: { id: 'someone-else', name: 'Totally The CEO', color: '#000000' }, cursor: { x: 120.5, y: -40 }, selection: ['obj-1', 'obj-2'], extra: 'dropped' });
    await waitUntil(() => stateOf(b, a)?.cursor, { label: 'b sees a' });
    const seen = stateOf(b, a);
    expect(seen.cursor).toEqual({ x: 120.5, y: -40 });
    expect(seen.selection).toEqual(['obj-1', 'obj-2']);
    expect(seen.user.id).toBe(fx.users.owner.id); // not 'someone-else'
    expect(seen.user.name).not.toBe('Totally The CEO');
    expect(seen.user.color).not.toBe('#000000');
    expect(seen.extra).toBeUndefined(); // unknown fields are dropped
    expect(seen.user.role).toBe('owner'); // the server also states the connection's role
  });

  it('refuses to let a client speak for ANOTHER connection\'s awareness id', async () => {
    const board = await createBoard(rt.pool, fx);
    const victim = await join('owner', board);
    const attacker = await join('editor', board);
    victim.awareness.setLocalState({ cursor: { x: 1, y: 1 } });
    await waitUntil(() => stateOf(attacker, victim)?.cursor, { label: 'attacker sees the victim' });
    const forged = new awarenessProtocol.Awareness(victim.doc); // same client id as the victim
    forged.setLocalState({ cursor: { x: 999, y: 999 } });
    attacker.sendBinary(TAG.AWARENESS, awarenessProtocol.encodeAwarenessUpdate(forged, [victim.doc.clientID]));
    const denied = await attacker.waitForText((m) => m.t === 'denied' && /foreign_client_id/.test(m.detail ?? ''), 'denied foreign id');
    expect(denied.reason).toBe('invalid');
    await sleep(80);
    expect(stateOf(victim, victim).cursor).toEqual({ x: 1, y: 1 }); // untouched
    forged.destroy();
  });

  it('read-only roles may show presence too (they are on the board), and it never reaches MySQL or the document', async () => {
    const board = await createBoard(rt.pool, fx);
    const viewer = await join('viewer', board);
    const owner = await join('owner', board);
    let docUpdates = 0;
    owner.doc.on('update', () => docUpdates++);
    const rows = await countRows(rt.pool, board);
    for (let i = 0; i < 20; i++) {
      viewer.awareness.setLocalState({ cursor: { x: i, y: i }, selection: [] });
      await sleep(5);
    }
    await waitUntil(() => stateOf(owner, viewer)?.cursor?.x === 19, { label: 'viewer cursor arrives' });
    expect(stateOf(owner, viewer).user.role).toBe('viewer');
    await sleep(150);
    expect(await countRows(rt.pool, board)).toBe(rows); // no update rows
    expect(docUpdates).toBe(0); // the Y.Doc never changed
    expect(owner.pendingIds.size).toBe(0);
  });

  it('removes a collaborator\'s presence for everybody when their connection ends', async () => {
    const board = await createBoard(rt.pool, fx);
    const a = await join('owner', board);
    const b = await join('editor', board);
    b.awareness.setLocalState({ cursor: { x: 5, y: 5 } });
    await waitUntil(() => stateOf(a, b)?.cursor);
    const gone = b.doc.clientID;
    await b.close();
    await waitUntil(() => !a.awareness.getStates().has(gone), { label: 'presence removed' });
  });

  it('two tabs of one user are two connections of the same identity', async () => {
    const board = await createBoard(rt.pool, fx);
    const watcher = await join('owner', board);
    const tab1 = await join('editor', board);
    const tab2 = await join('editor', board);
    tab1.awareness.setLocalState({ cursor: { x: 1, y: 1 } });
    tab2.awareness.setLocalState({ cursor: { x: 2, y: 2 } });
    await waitUntil(() => stateOf(watcher, tab1)?.cursor && stateOf(watcher, tab2)?.cursor, { label: 'both tabs seen' });
    expect(stateOf(watcher, tab1).user.id).toBe(fx.users.editor.id);
    expect(stateOf(watcher, tab2).user.id).toBe(fx.users.editor.id);
    expect(tab1.doc.clientID).not.toBe(tab2.doc.clientID);
    await tab1.close();
    await waitUntil(() => !watcher.awareness.getStates().has(tab1.doc.clientID));
    expect(stateOf(watcher, tab2).cursor).toEqual({ x: 2, y: 2 }); // the other tab is still there
  });

  it('presence is restored after a reconnect once the client publishes its state again', async () => {
    const board = await createBoard(rt.pool, fx);
    const watcher = await join('owner', board);
    const mover = await join('editor', board);
    mover.awareness.setLocalState({ cursor: { x: 3, y: 4 }, selection: ['a'] });
    await waitUntil(() => stateOf(watcher, mover)?.cursor);
    mover.terminate();
    await waitUntil(() => !watcher.awareness.getStates().has(mover.doc.clientID), { label: 'presence dropped with the connection' });
    await mover.reconnect(fx.users.editor.token, board);
    mover.awareness.setLocalState({ cursor: { x: 30, y: 40 }, selection: ['a'] });
    await waitUntil(() => stateOf(watcher, mover)?.cursor?.x === 30, { label: 'presence is back' });
    expect(stateOf(watcher, mover).selection).toEqual(['a']);
  });

  it('a late joiner receives everybody\'s current presence', async () => {
    const board = await createBoard(rt.pool, fx);
    const a = await join('owner', board);
    a.awareness.setLocalState({ cursor: { x: 7, y: 8 }, selection: ['x'] });
    await sleep(100);
    const late = await join('commenter', board);
    await waitUntil(() => stateOf(late, a)?.cursor, { label: 'late joiner sees the existing cursor' });
    expect(stateOf(late, a).cursor).toEqual({ x: 7, y: 8 });
  });
});
