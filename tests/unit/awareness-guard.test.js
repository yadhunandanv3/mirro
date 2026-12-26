import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { sanitizeAwarenessUpdate } from '../../realtime/src/ws/awarenessGuard.js';

let seq = 0;
const conn = () => ({ user: { id: 'u1', name: 'Ada', color: '#123456' }, awarenessIds: new Set(), openedSeq: ++seq });
const noOwner = () => undefined;

function updateFor(state, { clientId } = {}) {
  const doc = new Y.Doc();
  if (clientId) doc.clientID = clientId;
  const a = new awarenessProtocol.Awareness(doc);
  a.setLocalState(state);
  const bytes = awarenessProtocol.encodeAwarenessUpdate(a, [doc.clientID]);
  const id = doc.clientID;
  a.destroy();
  return { bytes, id };
}

function parse(payload) {
  const d = decoding.createDecoder(payload);
  const n = decoding.readVarUint(d);
  const out = [];
  for (let i = 0; i < n; i++) out.push({ id: decoding.readVarUint(d), clock: decoding.readVarUint(d), state: JSON.parse(decoding.readVarString(d)) });
  return out;
}

describe('awareness guard', () => {
  it('stamps the user from the authenticated connection and keeps only cursor and selection', () => {
    const { bytes, id } = updateFor({ user: { id: 'someone-else', name: 'Mallory' }, cursor: { x: 1, y: 2 }, selection: ['a', 'b', 42], admin: true });
    const result = sanitizeAwarenessUpdate(bytes, conn(), noOwner);
    expect(result.ok).toBe(true);
    const [entry] = parse(result.payload);
    expect(entry.id).toBe(id);
    expect(entry.state).toEqual({ user: { id: 'u1', name: 'Ada', color: '#123456', role: null }, cursor: { x: 1, y: 2 }, selection: ['a', 'b'] }); // role is the connection's, null for this fake one
    expect(result.ids).toEqual([id]);
  });

  it('rejects a client id that belongs to another connection (spoofing)', () => {
    const { bytes, id } = updateFor({ cursor: { x: 0, y: 0 } });
    const other = { ...conn(), user: { id: 'u2', name: 'Grace', color: '#654321' } }; // ANOTHER person
    const result = sanitizeAwarenessUpdate(bytes, conn(), (cid) => (cid === id ? other : undefined));
    expect(result).toEqual({ ok: false, reason: 'foreign_client_id' });
  });

  it("lets the SAME person's new connection take over an id still held by their dropped connection (half-open socket), and reports it", () => {
    const { bytes, id } = updateFor({ cursor: { x: 3, y: 4 } });
    const stale = conn(); // same user id 'u1', opened earlier
    stale.awarenessIds.add(id);
    const fresh = conn(); // opened later
    const result = sanitizeAwarenessUpdate(bytes, fresh, (cid) => (cid === id ? stale : undefined));
    expect(result.ok).toBe(true);
    expect(result.takeover).toEqual([id]);
    expect(parse(result.payload)[0].state.user.id).toBe('u1'); // still stamped by the server
  });

  it("an OLDER connection of the same person can never reclaim an id the newer one holds (delayed frames from a stale socket)", () => {
    const { bytes, id } = updateFor({ cursor: { x: 1, y: 1 } });
    const stale = conn();
    const fresh = conn();
    fresh.awarenessIds.add(id);
    expect(sanitizeAwarenessUpdate(bytes, stale, (cid) => (cid === id ? fresh : undefined))).toEqual({ ok: false, reason: 'stale_connection' });
  });

  it('never lets one person take over another person\'s id, even with the same display name', () => {
    const { bytes, id } = updateFor({ cursor: { x: 0, y: 0 } });
    const victim = { ...conn(), user: { id: 'u9', name: 'Ada', color: '#123456' } };
    expect(sanitizeAwarenessUpdate(bytes, conn(), (cid) => (cid === id ? victim : undefined))).toEqual({ ok: false, reason: 'foreign_client_id' });
  });

  it('a takeover still counts towards the per-connection id limit', () => {
    const stale = conn();
    const fresh = conn();
    for (let i = 1; i <= 8; i++) fresh.awarenessIds.add(1000 + i); // already at the limit
    const { bytes, id } = updateFor({ cursor: { x: 0, y: 0 } });
    stale.awarenessIds.add(id);
    expect(sanitizeAwarenessUpdate(bytes, fresh, (cid) => (cid === id ? stale : undefined))).toEqual({ ok: false, reason: 'too_many_client_ids' });
  });

  it('accepts updates for ids the connection already owns, including its own departure (null state)', () => {
    const mine = conn();
    const { bytes, id } = updateFor(null);
    mine.awarenessIds.add(id);
    const result = sanitizeAwarenessUpdate(bytes, mine, (cid) => (cid === id ? mine : undefined));
    expect(result.ok).toBe(true);
    expect(parse(result.payload)[0].state).toBeNull();
  });

  it('limits how many client ids one connection may use', () => {
    const c = conn();
    for (let i = 1; i <= 8; i++) c.awarenessIds.add(i);
    const { bytes } = updateFor({ cursor: { x: 1, y: 1 } });
    expect(sanitizeAwarenessUpdate(bytes, c, noOwner)).toEqual({ ok: false, reason: 'too_many_client_ids' });
  });

  it('rejects oversized, malformed and non-object states', () => {
    const e1 = encoding.createEncoder();
    encoding.writeVarUint(e1, 1);
    encoding.writeVarUint(e1, 7);
    encoding.writeVarUint(e1, 1);
    encoding.writeVarString(e1, JSON.stringify({ cursor: 'x'.repeat(5000) }));
    expect(sanitizeAwarenessUpdate(encoding.toUint8Array(e1), conn(), noOwner)).toEqual({ ok: false, reason: 'state_too_large' });

    const e2 = encoding.createEncoder();
    encoding.writeVarUint(e2, 1);
    encoding.writeVarUint(e2, 7);
    encoding.writeVarUint(e2, 1);
    encoding.writeVarString(e2, '"just a string"');
    expect(sanitizeAwarenessUpdate(encoding.toUint8Array(e2), conn(), noOwner)).toEqual({ ok: false, reason: 'bad_state' });

    expect(sanitizeAwarenessUpdate(new Uint8Array([9, 9, 9, 9]), conn(), noOwner).ok).toBe(false);
    expect(sanitizeAwarenessUpdate(new Uint8Array([]), conn(), noOwner).ok).toBe(false);
    const withTrailing = new Uint8Array([...updateFor({ cursor: null }).bytes, 1, 2, 3]);
    expect(sanitizeAwarenessUpdate(withTrailing, conn(), noOwner)).toEqual({ ok: false, reason: 'trailing_bytes' });
  });

  it('drops an invalid cursor instead of passing it on', () => {
    const { bytes } = updateFor({ cursor: { x: 'left', y: 3 }, selection: 'all' });
    const [entry] = parse(sanitizeAwarenessUpdate(bytes, conn(), noOwner).payload);
    expect(entry.state.cursor).toBeNull();
    expect(entry.state.selection).toBeNull();
  });
});
