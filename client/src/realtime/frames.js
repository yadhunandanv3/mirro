import * as encoding from 'lib0/encoding';
import { WS_BINARY_TAG } from '@mirro/shared/protocol';

/** One binary frame: the tag byte followed by the payload. */
export function frame(tag, payload) {
  const out = new Uint8Array(1 + payload.length);
  out[0] = tag;
  out.set(payload, 1);
  return out;
}

/** CLIENT_UPDATE: varUint clientUpdateId followed by the Yjs update (docs/REALTIME_PROTOCOL.md section 2). */
export function encodeClientUpdate(id, update) {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, id);
  encoding.writeUint8Array(e, update);
  return frame(WS_BINARY_TAG.CLIENT_UPDATE, encoding.toUint8Array(e));
}
