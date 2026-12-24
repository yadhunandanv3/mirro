import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { sanitizeAwarenessUpdate } from '../../realtime/src/ws/awarenessGuard.js';

const conn = () => ({ user: { id: 'u1', name: 'Ada', color: '#123456' }, awarenessIds: new Set() });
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
    const other = conn();
    const result = sanitizeAwarenessUpdate(bytes, conn(), (cid) => (cid === id ? other : undefined));
    expect(result).toEqual({ ok: false, reason: 'foreign_client_id' });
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
