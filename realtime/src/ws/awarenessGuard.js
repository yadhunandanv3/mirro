import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';

const MAX_ENTRIES = 8;
const MAX_STATE_BYTES = 4096;
const MAX_SELECTION = 200;

const isPoint = (p) => p && typeof p === 'object' && Number.isFinite(p.x) && Number.isFinite(p.y);

/**
 * Validate and rewrite an awareness update from one connection.
 *  - every client id in the update must belong to THIS connection (not claimed by another one), at most 8 ids per connection
 *  - the `user` field is stamped by the server from the authenticated identity; clients cannot choose it
 *  - only `cursor` ({x,y}) and `selection` (up to 200 object ids) are kept, everything else is dropped
 *  - null states (a client announcing its own departure) are allowed for the connection's own ids
 * @param {Uint8Array} bytes
 * @param {{user: {id, name, color}, awarenessIds: Set<number>}} conn
 * @param {(clientId: number) => unknown} ownerOf  returns the connection that already owns an id, if any
 * @returns {{ok: true, payload: Uint8Array, ids: number[], takeover: number[]} | {ok: false, reason: string}}  `takeover`: ids that the same person's stale connection still owned
 */
export function sanitizeAwarenessUpdate(bytes, conn, ownerOf) {
  let entries;
  try {
    const decoder = decoding.createDecoder(bytes);
    const count = decoding.readVarUint(decoder);
    if (count < 1 || count > MAX_ENTRIES) return { ok: false, reason: 'bad_entry_count' };
    entries = [];
    for (let i = 0; i < count; i++) {
      const clientId = decoding.readVarUint(decoder);
      const clock = decoding.readVarUint(decoder);
      const raw = decoding.readVarString(decoder);
      if (raw.length > MAX_STATE_BYTES) return { ok: false, reason: 'state_too_large' };
      entries.push({ clientId, clock, state: JSON.parse(raw) });
    }
    if (decoding.hasContent(decoder)) return { ok: false, reason: 'trailing_bytes' };
  } catch {
    return { ok: false, reason: 'malformed' };
  }

  const newIds = new Set();
  const takeover = [];
  for (const { clientId, state } of entries) {
    const owner = ownerOf(clientId);
    if (owner && owner !== conn) {
      // The SAME authenticated person's earlier connection can still be open on the server (a half-open socket: the browser dropped it, the hosting
      // proxy or the network never told us) and still owns this id, because a browser keeps its client id across reconnects. That is the person
      // reconnecting, not a foreign claim: the id moves to the new connection. Another person's id is never movable.
      if (!owner.user?.id || owner.user.id !== conn.user?.id) return { ok: false, reason: 'foreign_client_id' };
      // ... and only a NEWER connection may take it: a delayed frame from the older (stale) socket can never reclaim an id the newer one holds.
      if (!(Number(conn.openedSeq) > Number(owner.openedSeq))) return { ok: false, reason: 'stale_connection' };
      takeover.push(clientId);
    }
    if (!owner || owner !== conn) newIds.add(clientId);
    if (state !== null && (typeof state !== 'object' || Array.isArray(state))) return { ok: false, reason: 'bad_state' };
  }
  if (conn.awarenessIds.size + newIds.size > MAX_ENTRIES) return { ok: false, reason: 'too_many_client_ids' };

  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, entries.length);
  for (const { clientId, clock, state } of entries) {
    let clean = null;
    if (state !== null) {
      clean = {
        // identity AND role are the server's knowledge about this connection; nothing the client sends can change them
        user: { id: conn.user.id, name: conn.user.name, color: conn.user.color, role: conn.role ?? null },
        cursor: isPoint(state.cursor) ? { x: state.cursor.x, y: state.cursor.y } : null,
        selection: Array.isArray(state.selection) ? state.selection.filter((s) => typeof s === 'string' && s.length <= 64).slice(0, MAX_SELECTION) : null,
      };
    }
    encoding.writeVarUint(encoder, clientId);
    encoding.writeVarUint(encoder, clock);
    encoding.writeVarString(encoder, JSON.stringify(clean));
  }
  return { ok: true, payload: encoding.toUint8Array(encoder), ids: entries.map((e) => e.clientId), takeover };
}
