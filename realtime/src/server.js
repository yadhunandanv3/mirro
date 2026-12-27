import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { WS_CLOSE, WS_MSG, WS_PATH } from '@mirro/shared/protocol';
import { AiService } from './ai/aiService.js';
import { VersionService } from './versions/versionService.js';
import { BoardGateway } from './gateway/boardGateway.js';
import { createInternalApi } from './internal/internalApi.js';
import { RoomRegistry, RoomUnavailable } from './rooms/roomRegistry.js';
import { AuthFailure, authenticate, reauthenticate, reauthorize } from './ws/authenticate.js';
import { Connection } from './ws/connection.js';

/**
 * Realtime server: HTTP health plus the WebSocket endpoint (/ws).
 *
 * Connection protocol (architecture section 9):
 *   - Nothing about any board is sent until the client's FIRST message, {t:'auth', token, boardId}, has been verified and the
 *     user's role on that board has been resolved from MySQL. Then the server sends {t:'ready', role, userId, color}.
 *   - Before that, binary frames and anything except `auth` (or the development `dev.ping`) close the connection.
 *   - After `ready`, SYNC / AWARENESS / CLIENT_UPDATE frames are handled by the board's Room. Every write-capable message is
 *     authorised against the connection's CURRENT role.
 *
 * @param {{config: object, db?: object, probeDatabase: () => Promise<object>, logger: object, version?: string,
 *          loadFn?: Function}} deps  `db` is the mysql2 pool (omit it and authentication reports "auth_unavailable")
 */
export function createRealtimeServer({ config, db, probeDatabase, logger, version = '0.0.0', loadFn }) {
  const conns = new Set();
  let heartbeat = null;
  let sweep = null;
  let stopping = false;

  const authReady = Boolean(db && config.jwtSecret);

  /** Re-check a live connection against MySQL. Returns true while the connection stays usable. */
  async function refreshConnection(conn) {
    if (conn.state !== 'ready') return false;
    let result;
    try {
      result = await reauthorize({ db, config }, conn);
    } catch (err) {
      // We could not verify the role. Never guess: end the connection. The client reconnects and re-sends anything unacknowledged.
      logger.warn('could not re-verify a connection, closing it', { id: conn.id, code: err?.code ?? err?.name });
      conn.fail(WS_CLOSE.ROOM_UNAVAILABLE, 'unavailable', 'Could not verify your access, please reconnect');
      return false;
    }
    if (conn.state !== 'ready') return false;
    if (!result.ok) {
      conn.fail(result.closeCode, result.code, result.message);
      return false;
    }
    if (result.role !== conn.role) {
      conn.role = result.role;
      conn.sendJson({ t: WS_MSG.ROLE, role: result.role });
    }
    conn.roleVerifiedAt = Date.now();
    return true;
  }

  /** `{t:'reauth', token}`: accept a refreshed access token on a live connection (same user, same session). */
  async function reauthenticateConnection(conn, message) {
    if (conn.state !== 'ready') return;
    try {
      const r = await reauthenticate({ db, config }, conn, message?.token);
      if (conn.state !== 'ready') return;
      if (r.expiresAtMs) conn.expiresAtMs = r.expiresAtMs;
      conn.tokenExpMs = r.tokenExpMs;
      if (r.role !== conn.role) {
        conn.role = r.role;
        conn.sendJson({ t: WS_MSG.ROLE, role: r.role });
      }
      conn.roleVerifiedAt = Date.now();
      conn.sendJson({ t: WS_MSG.REAUTHED, expiresAt: r.tokenExpMs, role: conn.role });
    } catch (err) {
      if (err instanceof AuthFailure) conn.fail(err.closeCode, err.code, err.message);
      else {
        logger.error('reauthentication failed unexpectedly', { id: conn.id, err });
        conn.fail(WS_CLOSE.ROOM_UNAVAILABLE, 'unavailable', 'The server could not verify your token');
      }
    }
  }

  const registry = new RoomRegistry({ db, config, log: logger, refreshConnection, reauthenticate: reauthenticateConnection, ...(loadFn ? { loadFn } : {}) });
  const gateway = db ? new BoardGateway({ db, registry, log: logger }) : null;
  const ai = db ? new AiService({ db, registry, log: logger }) : null;
  const versions = db ? new VersionService({ db, registry, log: logger, config }) : null;

  /** A permission changed for a board: re-verify every connection of its room now instead of waiting for the sweep. */
  async function refreshBoard(boardId) {
    const room = registry.get(boardId);
    if (!room || room.state !== 'active') return { refreshed: 0 };
    const n = room.conns.size;
    await room.refreshAll();
    return { refreshed: n };
  }

  /** A user's access changed (membership, role, logout): re-verify all of their connections on every board. */
  async function refreshUser(userId) {
    const mine = [...conns].filter((c) => c.state === 'ready' && c.user?.id === userId);
    await Promise.allSettled(mine.map((c) => refreshConnection(c)));
    return { refreshed: mine.length };
  }

  const internal = gateway ? createInternalApi({ config, gateway, ai, versions, refreshBoard, refreshUser, log: logger }) : null;

  const httpServer = http.createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (path.startsWith('/internal/')) {
      if (internal) return internal(req, res, path);
      res.writeHead(503, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { code: 'internal_unavailable', message: 'The internal API is not configured' } }));
    }
    if (req.method === 'GET' && path === '/health') {
      const database = await probeDatabase();
      const dbUp = database.status === 'up';
      res.writeHead(dbUp ? 200 : 503, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          status: dbUp ? 'ok' : 'degraded',
          service: 'realtime',
          version,
          uptimeSec: Math.round(process.uptime()),
          connections: conns.size,
          rooms: registry.size,
          devEcho: config.devEnabled,
          auth: authReady,
          database,
        }),
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'not_found', message: 'Route not found' } }));
  });

  const wss = new WebSocketServer({
    noServer: true,
    // The hard frame limit is the (larger) synchronisation limit. Anything sent before authentication is checked against
    // the smaller control limit by hand (see onMessage).
    maxPayload: Math.max(config.maxPayloadBytes, config.maxSyncBytes),
    perMessageDeflate: { threshold: 4096, zlibDeflateOptions: { level: 1 } },
  });

  function reject(socket, code, text) {
    socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  }

  httpServer.on('upgrade', (req, socket, head) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (path !== WS_PATH) return reject(socket, 404, 'Not Found');
    if (stopping) return reject(socket, 503, 'Service Unavailable');
    if (!config.devEnabled && !authReady) return reject(socket, 503, 'Service Unavailable');
    // Browsers always send Origin; refuse origins that are not on the allow-list. Non-browser clients send none.
    const origin = req.headers.origin;
    if (origin && !config.corsOrigins.includes(origin)) return reject(socket, 403, 'Forbidden');
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  async function handleAuth(conn, message) {
    if (!authReady) return conn.fail(WS_CLOSE.ROOM_UNAVAILABLE, 'auth_unavailable', 'Authentication is not configured on this server');
    conn.state = 'authenticating';
    clearTimeout(conn.authTimer);
    try {
      const auth = await authenticate({ db, config }, { token: message.token, boardId: message.boardId });
      if (conn.state !== 'authenticating' || !conn.open) return undefined;

      // The restore generation (a plain read of the board row) runs while the room is acquired. At most two database statements run at the same time here
      // (the pool keeps two idle connections: a third at once would open a new connection, which costs more than it saves).
      const generationRead = db.execute('SELECT restore_generation FROM boards WHERE id = ?', [message.boardId]).catch(() => null);
      let room = null;
      for (let attempt = 0; attempt < 3 && !room; attempt++) {
        const candidate = await registry.acquire(message.boardId);
        if (conn.state !== 'authenticating' || !conn.open) return undefined;
        if (candidate.addConnection(conn)) room = candidate;
      }
      if (!room) throw new RoomUnavailable(new Error('could not join a room'));

      conn.user = auth.user;
      conn.sid = auth.sid;
      conn.expiresAtMs = auth.expiresAtMs;
      conn.tokenExpMs = auth.tokenExpMs;
      conn.role = auth.role;
      conn.boardId = message.boardId;
      conn.roleVerifiedAt = Date.now();
      conn.state = 'ready';
      // `expiresAt` is when the presented access token expires (ms). Browser connections are tied to the session and stay open
      // past it; evaluation connections end at that time unless the client sends {t:'reauth', token}.
      // The restore generation is part of the handshake: a client that missed the informational `restored` message (offline, asleep,
      // reconnecting) still learns that the board was restored since it last looked.
      const [[gen]] = (await generationRead) ?? (await db.execute('SELECT restore_generation FROM boards WHERE id = ?', [message.boardId]));
      conn.sendJson({ t: WS_MSG.READY, role: conn.role, userId: conn.user.id, color: conn.user.color, expiresAt: conn.tokenExpMs, sessionBound: Boolean(conn.sid), restoreGeneration: Number(gen?.restore_generation ?? 0) });
      room.sendInitialAwareness(conn);
      logger.info('ws ready', { id: conn.id, boardId: conn.boardId, role: conn.role });
    } catch (err) {
      if (err instanceof AuthFailure) {
        logger.info('ws auth rejected', { id: conn.id, code: err.code });
        conn.fail(err.closeCode, err.code, err.message);
      } else if (err instanceof RoomUnavailable) {
        conn.fail(WS_CLOSE.ROOM_UNAVAILABLE, 'room_unavailable', 'This board is temporarily unavailable');
      } else {
        logger.error('ws auth error', { id: conn.id, err });
        conn.fail(WS_CLOSE.ROOM_UNAVAILABLE, 'unavailable', 'The server could not complete authentication');
      }
    }
    return undefined;
  }

  /** Messages before authentication: only `auth` (and the development ping). Never any board data. */
  function onUnauthenticatedMessage(conn, data, isBinary) {
    if (conn.state !== 'unauthenticated') return conn.fail(WS_CLOSE.UNAUTHENTICATED, 'unauthenticated', 'Authentication in progress'); // messages before `ready`
    if (isBinary) return conn.fail(WS_CLOSE.UNAUTHENTICATED, 'unauthenticated', 'Authenticate first');
    if (data.length > config.maxPayloadBytes) return conn.fail(WS_CLOSE.TOO_LARGE, 'payload_too_large', 'Message too large');
    let message;
    try {
      message = JSON.parse(data.toString('utf8'));
    } catch {
      return conn.fail(WS_CLOSE.UNAUTHENTICATED, 'bad_json', 'Message must be JSON');
    }
    if (message?.t === WS_MSG.DEV_PING && config.devEnabled) {
      return conn.sendJson({ t: WS_MSG.DEV_PONG, nonce: String(message.nonce ?? '').slice(0, 64), serverTime: Date.now(), connections: conns.size });
    }
    if (message?.t === WS_MSG.AUTH) return handleAuth(conn, message);
    return conn.fail(WS_CLOSE.UNAUTHENTICATED, 'unauthenticated', 'The first message must be {"t":"auth", ...}');
  }

  wss.on('connection', (ws) => {
    const conn = new Connection(ws, { id: randomUUID().slice(0, 8), maxMessagesPerSecond: config.maxMessagesPerSecond });
    conns.add(conn);
    logger.info('ws connected', { id: conn.id, connections: conns.size });
    // No data is sent to a client that does not authenticate in time.
    conn.authTimer = setTimeout(() => {
      if (conn.state === 'unauthenticated') conn.fail(WS_CLOSE.AUTH_TIMEOUT, 'auth_timeout', 'No authentication received in time');
    }, config.authTimeoutMs);

    ws.on('pong', () => {
      conn.alive = true;
    });

    ws.on('message', (data, isBinary) => {
      if (!conn.allowMessage()) return conn.fail(WS_CLOSE.RATE_LIMITED, 'rate_limited', 'Too many messages');
      if (conn.state !== 'ready') return onUnauthenticatedMessage(conn, data, isBinary);
      // Handle this connection's messages strictly in order, even when one of them awaits the database.
      return conn.enqueue(
        () => conn.room?.onMessage(conn, data, isBinary),
        (err) => logger.error('error while handling a message', { id: conn.id, err }),
      );
    });

    ws.on('error', (err) => logger.warn('ws error', { id: conn.id, code: err?.code ?? err?.name }));
    ws.on('close', (code) => {
      clearTimeout(conn.authTimer);
      conn.state = 'closed';
      conns.delete(conn);
      conn.room?.removeConnection(conn);
      logger.info('ws closed', { id: conn.id, code, connections: conns.size });
    });
  });

  httpServer.on('error', (err) => logger.error('http server error', { err }));

  async function sweepPermissions() {
    for (const conn of [...conns]) {
      if (conn.state === 'ready') await refreshConnection(conn);
    }
  }

  return {
    httpServer,
    wss,
    registry,
    gateway,
    ai,
    versions,
    connectionCount: () => conns.size,
    refreshConnection,
    refreshBoard,
    refreshUser,
    sweepPermissions,

    start(port = config.port) {
      return new Promise((resolve, reject2) => {
        httpServer.once('error', reject2);
        const onListening = () => {
          httpServer.off('error', reject2);
          heartbeat = setInterval(() => {
            for (const conn of conns) {
              if (!conn.alive) {
                conn.ws.terminate();
                continue;
              }
              conn.alive = false;
              conn.ws.ping();
            }
          }, config.heartbeatMs);
          heartbeat.unref();
          if (authReady) {
            // Safety net: roles and sessions are re-checked periodically so revoked access ends within seconds.
            sweep = setInterval(() => void sweepPermissions().catch((err) => logger.error('permission sweep failed', { err })), config.roleSweepMs);
            sweep.unref();
          }
          resolve(httpServer.address());
        };
        if (config.host) httpServer.listen(port, config.host, onListening);
        else httpServer.listen(port, onListening);
      });
    },

    /**
     * Graceful shutdown: refuse new connections, tell clients the server is restarting, FLUSH every room to MySQL
     * (bounded by REALTIME_SHUTDOWN_FLUSH_MS), then close the sockets with 1012 so clients reconnect.
     */
    async stop({ graceMs = 3000 } = {}) {
      stopping = true;
      clearInterval(heartbeat);
      clearInterval(sweep);
      for (const conn of conns) conn.sendJson({ t: WS_MSG.STATUS, server: 'restarting' });
      await registry.shutdown();
      for (const conn of conns) conn.close(WS_CLOSE.SERVER_RESTARTING, 'server restarting');
      const deadline = Date.now() + graceMs;
      while (conns.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      for (const conn of conns) conn.ws.terminate();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
    },

    /** Simulate a crash: drop everything WITHOUT flushing. Used by tests to prove recovery. */
    async crash() {
      stopping = true;
      clearInterval(heartbeat);
      clearInterval(sweep);
      registry.abandonAll();
      for (const conn of conns) conn.ws.terminate();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
    },
  };
}
