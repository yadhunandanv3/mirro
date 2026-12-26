import * as encoding from 'lib0/encoding';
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

  it("the same person's NEW connection takes over the presence id of their stale connection; closing the stale one leaves the new presence intact, and it cannot reclaim the id", async () => {
    const board = await createBoard(rt.pool, fx);
    const watcher = await join('editor', board);
    const stale = await join('owner', board); // the person's old connection (the network dropped, the server has not noticed)
    stale.awareness.setLocalState({ cursor: { x: 1, y: 1 } });
    await waitUntil(() => stateOf(watcher, stale)?.cursor, { label: 'the watcher sees the stale connection' });
    const fresh = await join('owner', board); // the same person reconnects with the SAME presence client id (a browser keeps it)
    // a presence frame for the old id, with a newer clock (a browser's awareness clock only grows)
    const frameFor = (x, y, clock) => { const e = encoding.createEncoder(); encoding.writeVarUint(e, 1); encoding.writeVarUint(e, stale.doc.clientID); encoding.writeVarUint(e, clock); encoding.writeVarString(e, JSON.stringify({ cursor: { x, y } })); return encoding.toUint8Array(e); };
    fresh.sendBinary(TAG.AWARENESS, frameFor(50, 60, 1000));
    await waitUntil(() => stateOf(watcher, stale)?.cursor?.x === 50, { label: 'the new connection speaks for the id' });
    // a delayed frame from the OLD socket is refused and changes nothing
    stale.sendBinary(TAG.AWARENESS, frameFor(777, 777, 2000));
    const denied = await stale.waitForText((m) => m.t === 'denied' && /stale_connection/.test(m.detail ?? ''), 'denied stale');
    expect(denied.detail).toBe('awareness_stale_connection');
    await sleep(80);
    expect(stateOf(watcher, stale).cursor).toEqual({ x: 50, y: 60 });
    // closing the old socket must not remove the person's presence (the id now belongs to the new connection)
    await stale.close();
    await sleep(300);
    expect(stateOf(watcher, stale)?.cursor).toEqual({ x: 50, y: 60 });
  });

  it('two tabs of the same person (different presence ids) keep working independently', async () => {
    const board = await createBoard(rt.pool, fx);
    const watcher = await join('editor', board);
    const tab1 = await join('owner', board);
    const tab2 = await join('owner', board);
    tab1.awareness.setLocalState({ cursor: { x: 10, y: 10 } });
    tab2.awareness.setLocalState({ cursor: { x: 20, y: 20 } });
    await waitUntil(() => stateOf(watcher, tab1)?.cursor && stateOf(watcher, tab2)?.cursor, { label: 'both tabs visible' });
    await tab1.close();
    await waitUntil(() => !stateOf(watcher, tab1), { label: 'tab 1 left' });
    expect(stateOf(watcher, tab2).cursor).toEqual({ x: 20, y: 20 }); // tab 2 untouched
    expect(tab2.rejectedTexts?.length ?? 0).toBe(0);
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
