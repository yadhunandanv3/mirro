import net from 'node:net';
import { WS_PATH } from '@mirro/shared/protocol';

/**
 * Public WebSocket path -> private realtime process, for hosts that expose ONE public port.
 *
 * How it works: the API's HTTP server receives the browser's `Upgrade: websocket` request, validates it (exact path, GET, Origin,
 * connection cap), opens ONE TCP connection to the configured realtime process and, after rewriting the request head, pipes the two
 * sockets together. From then on it is a byte tunnel: the realtime service itself performs the WebSocket handshake and speaks
 * the protocol, so binary Yjs frames, the first-message authentication, awareness, ping/pong, permessage-deflate, close codes and
 * the heartbeat all behave exactly as on a direct connection. Backpressure is handled by `pipe` (it pauses the source while the
 * destination's buffer is full). The proxy never parses or logs frames.
 *
 * Safety:
 *  - the destination is fixed from configuration (REALTIME_INTERNAL_URL), never from the request: this is not an open proxy;
 *  - only GET /ws (query ignored) is tunnelled; every other upgrade is refused;
 *  - the Origin is checked here (allow-list or same origin as the Host header); the internal hop carries no Origin, no cookies and
 *    no Authorization header; client-supplied X-Forwarded-* headers are replaced;
 *  - the internal HTTP gateway (/internal/*) is never reachable through this path, and INTERNAL_SECRET is never sent;
 *  - both sockets are destroyed together on any error or close; the number of tunnels is capped.
 */

const STRIPPED = new Set(['origin', 'cookie', 'authorization', 'proxy-authorization', 'forwarded', 'x-real-ip']);

/** Is this browser Origin acceptable? No Origin = a non-browser client (same rule as the realtime service). */
export function originAllowed(origin, hostHeader, corsOrigins, allowedHosts = []) {
  if (!origin) return true;
  if (corsOrigins.includes(origin)) return true;
  if (allowedHosts.length && !allowedHosts.includes(String(hostHeader ?? '').toLowerCase())) return false;
  try {
    const u = new URL(origin);
    return (u.protocol === 'https:' || u.protocol === 'http:') && Boolean(hostHeader) && u.host.toLowerCase() === String(hostHeader).toLowerCase();
  } catch {
    return false;
  }
}

/** Rebuild the request head for the private hop. */
export function buildUpstreamHead(req, remoteAddress) {
  const lines = [`GET ${WS_PATH} HTTP/1.1`];
  const raw = req.rawHeaders;
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i];
    const lower = name.toLowerCase();
    if (STRIPPED.has(lower) || lower.startsWith('x-forwarded-')) continue;
    if (/[\r\n]/.test(raw[i + 1]) || /[\r\n]/.test(name)) continue;
    lines.push(`${name}: ${raw[i + 1]}`);
  }
  lines.push(`X-Forwarded-For: ${remoteAddress ?? 'unknown'}`);
  return `${lines.join('\r\n')}\r\n\r\n`;
}

function refuse(socket, code, text) {
  if (socket.writable) socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

/**
 * @param {import('node:http').Server} server
 * @param {{realtimeUrl: string, corsOrigins: string[], maxConnections?: number, connectTimeoutMs?: number}} options
 * @param {{info: Function, warn: Function}} [log]
 */
export function attachWsProxy(server, { realtimeUrl, corsOrigins, allowedHosts = [], maxConnections = 400, connectTimeoutMs = 5000 }, log = { info() {}, warn() {} }) {
  const target = new URL(realtimeUrl);
  if (target.protocol !== 'http:') throw new Error('REALTIME_INTERNAL_URL must be an http:// URL for the WebSocket proxy');
  const targetPort = Number(target.port || 80);
  const targetHost = target.hostname.replace(/^\[|\]$/g, '');
  const tunnels = new Set();
  let closing = false;

  function onUpgrade(req, socket, head) {
    socket.on('error', () => {}); // errors after the tunnel is up are handled by the pair below; this stops an unhandled 'error'
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (path !== WS_PATH) return refuse(socket, 404, 'Not Found');
    if (req.method !== 'GET' || String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket') return refuse(socket, 400, 'Bad Request');
    if (closing) return refuse(socket, 503, 'Service Unavailable');
    if (!originAllowed(req.headers.origin, req.headers.host, corsOrigins, allowedHosts)) return refuse(socket, 403, 'Forbidden');
    if (tunnels.size >= maxConnections) {
      log.warn('websocket proxy at capacity', { max: maxConnections });
      return refuse(socket, 503, 'Service Unavailable');
    }

    const upstream = net.connect({ host: targetHost, port: targetPort });
    const pair = { socket, upstream };
    tunnels.add(pair);
    let connected = false;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      tunnels.delete(pair);
      socket.destroy();
      upstream.destroy();
    };
    const timer = setTimeout(() => {
      if (!connected) {
        log.warn('realtime did not accept the proxied connection in time');
        if (!done) refuse(socket, 504, 'Gateway Timeout');
        finish();
      }
    }, connectTimeoutMs);

    upstream.on('connect', () => {
      connected = true;
      clearTimeout(timer);
      socket.setNoDelay(true);
      upstream.setNoDelay(true);
      socket.setKeepAlive(true, 30_000); // detect a browser that vanished without closing
      upstream.write(buildUpstreamHead(req, socket.remoteAddress));
      if (head?.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    upstream.on('error', (err) => {
      // The realtime process is down or refused: tell the browser (it reconnects with back-off) unless the tunnel is already running.
      if (!connected && socket.writable) {
        log.warn('realtime unavailable for a proxied connection', { code: err?.code });
        refuse(socket, 503, 'Service Unavailable');
      }
      finish();
    });
    upstream.on('close', finish);
    socket.on('close', finish);
    socket.on('error', finish);
    return undefined;
  }

  server.on('upgrade', onUpgrade);

  return {
    count: () => tunnels.size,
    /** Stop accepting tunnels; give the realtime service `graceMs` to close its sockets itself (it sends 1012), then cut the rest. */
    async close({ graceMs = 3000 } = {}) {
      closing = true;
      server.off('upgrade', onUpgrade);
      const deadline = Date.now() + graceMs;
      while (tunnels.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      for (const { socket, upstream } of [...tunnels]) {
        socket.destroy();
        upstream.destroy();
      }
      tunnels.clear();
    },
  };
}
