import * as Y from 'yjs';

/** The only root types a board document may contain. Updates that create any other root type are refused. */
const ROOT_TYPES = new Set(['objects', 'meta']);
export const MAX_STRUCTS_PER_UPDATE = 100_000;

/**
 * Cheap structural check of an incoming Yjs update BEFORE it touches the authoritative document.
 *  - it must decode (garbage bytes are rejected here, not half-applied)
 *  - it must not contain an absurd number of items
 *  - it must not create root types other than `objects` and `meta` (a client cannot add arbitrary shared types to a board)
 * Semantic validation of the objects an update changes happens after it is applied (see Room._apply).
 * @param {Uint8Array} update
 * @returns {{ok: true, structs: number} | {ok: false, reason: string}}
 */
export function inspectUpdate(update) {
  let decoded;
  try {
    decoded = Y.decodeUpdate(update);
  } catch {
    return { ok: false, reason: 'undecodable' };
  }
  if (decoded.structs.length > MAX_STRUCTS_PER_UPDATE) return { ok: false, reason: 'too_many_structs' };
  for (const s of decoded.structs) {
    if (typeof s.parent === 'string' && !ROOT_TYPES.has(s.parent)) return { ok: false, reason: 'unknown_root_type' };
  }
  return { ok: true, structs: decoded.structs.length };
}

/**
 * Does this update add any NEW content (structs)? A sync handshake reply from a client that is merely up to date still carries
 * the document's delete set (every overwritten or deleted item), so it is never byte-empty on a board that has history, but it
 * adds nothing. Undecodable bytes count as "adds" so that garbage from a read-only client is still reported.
 */
export function updateAddsContent(update) {
  try {
    return Y.decodeUpdate(update).structs.length > 0;
  } catch {
    return true;
  }
}
