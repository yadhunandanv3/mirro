import { WS_MSG } from '@mirro/shared/protocol';
import { WS_URL } from '../lib/config.js';

/**
 * Early realtime connection (Phase 9N.1). When the page is opened directly on a board address, the WebSocket (TCP/TLS, upgrade, authentication and
 * the server's board lookup) takes about half a second, and it used to start only after the board's code and metadata had been loaded. It now starts
 * as soon as the sign-in is known and the MirroProvider ADOPTS it when the board opens, so that time overlaps the loading of the board page.
 *
 * Rules (unchanged from the provider): the token travels only as the FIRST message (never in the address), the server authenticates and authorises it
 * exactly as for any connection, and everything the server says is kept in order and handed to the provider, which then owns the socket. A socket
 * that nobody adopts within MAX_AGE_MS is closed. A mismatch (other board, other token, closed, too old) simply means the provider opens its own.
 */
const MAX_AGE_MS = 15_000;
let early = null;

export function startEarlySocket({ boardId, token, url = WS_URL, WebSocketImpl = globalThis.WebSocket }) {
  if (early || !boardId || !token || typeof WebSocketImpl !== 'function') return;
  let ws;
  try {
    ws = new WebSocketImpl(url);
  } catch {
    return;
  }
  ws.binaryType = 'arraybuffer';
  const e = { ws, boardId, token, url, at: Date.now(), queue: [], closed: false };
  early = e;
  ws.onopen = () => ws.send(JSON.stringify({ t: WS_MSG.AUTH, token, boardId }));
  ws.onmessage = (ev) => e.queue.push(ev);
  ws.onclose = () => { e.closed = true; };
  ws.onerror = () => { e.closed = true; };
  const timer = setTimeout(() => { if (early === e) { early = null; try { ws.close(1000, 'unused'); } catch { /* already closed */ } } }, MAX_AGE_MS);
  timer.unref?.();
}

/** The early socket for exactly this board, token and address (once), with the messages received so far; otherwise null. */
export function takeEarlySocket({ boardId, token, url, WebSocketImpl }) {
  const e = early;
  early = null;
  if (!e) return null;
  const usable = WebSocketImpl === globalThis.WebSocket && e.boardId === boardId && e.token === token && e.url === url && !e.closed && Date.now() - e.at < MAX_AGE_MS;
  if (!usable) {
    try { e.ws.close(1000, 'unused'); } catch { /* already closed */ }
    return null;
  }
  return e;
}

/** Closes the early socket, if any (used when the session ends: a connection opened for the old session must not outlive it). */
export function discardEarlySocket() {
  const e = early;
  early = null;
  if (e) { try { e.ws.close(1000, 'discarded'); } catch { /* already closed */ } }
}
