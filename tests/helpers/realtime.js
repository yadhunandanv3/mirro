import crypto from 'node:crypto';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import WebSocket from 'ws';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { signAccessToken } from '@mirro/shared/auth';
import { createPool } from '@mirro/shared/db';
import { createLogger } from '@mirro/shared/logger';
import { runMigrations } from '../../database/lib/runner.js';
import { parseRealtimeConfig } from '../../realtime/src/config.js';
import { createRealtimeServer } from '../../realtime/src/server.js';
import { TEST_SECRET, testDbConfig, uniqueEmail } from './api.js';

/**
 * Test harness for the realtime service: a real server on a random port backed by mirro_test_db, board fixtures with every
 * role, a fault-injecting database wrapper and a WebSocket client that speaks the real protocol.
 * (All writes go to mirro_test_db; cleanup is done with cleanupTestData() from ./api.js.)
 */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitUntil(predicate, { timeout = 4000, interval = 15, label = 'condition' } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`timed out after ${timeout} ms waiting for ${label}`);
    await sleep(interval);
  }
}

export function capturingLogger() {
  const lines = [];
  const sink = { log: (l) => lines.push(l), error: (l) => lines.push(l) };
  return { logger: createLogger({ service: 'realtime-test', level: 'debug', sink }), lines };
}

const TUNING = {
  REALTIME_AUTH_TIMEOUT_MS: '400',
  REALTIME_FLUSH_MS: '20',
  REALTIME_ROLE_SWEEP_MS: '200',
  REALTIME_ROOM_IDLE_MS: '300',
  REALTIME_ROOM_RETRY_MS: '200',
  REALTIME_RETRY_MIN_MS: '20',
  REALTIME_RETRY_MAX_MS: '100',
  // Compaction is ON by default in production (Phase 7). The older suites assert exact row counts, so the harness switches it off
  // unless a test asks for it with `env: { REALTIME_COMPACTION_ENABLED: 'true' }`.
  REALTIME_COMPACTION_ENABLED: 'false',
  REALTIME_COMPACT_ROWS: '100000',
  REALTIME_COMPACT_IDLE_MS: '3600000',
  REALTIME_SHUTDOWN_FLUSH_MS: '3000',
  REALTIME_HEARTBEAT_MS: '60000',
};

/** Wraps the pool so tests can slow down or fail specific statements (to prove acknowledgements wait for COMMIT). */
export class FlakyDb {
  constructor(pool) {
    this.pool = pool;
    this.failWhen = null; // (sql) => boolean
    this.delayMs = 0;
    this.attempts = 0;
    this.failures = 0;
  }

  failInserts(on = true) {
    this.failWhen = on ? (sql) => /INSERT INTO board_updates/.test(sql) : null;
  }

  async getConnection() {
    const conn = await this.pool.getConnection();
    const self = this;
    return new Proxy(conn, {
      get(target, prop) {
        if (prop === 'execute') {
          return async (sql, ...rest) => {
            if (/INSERT INTO board_updates/.test(sql)) {
              self.attempts++;
              if (self.delayMs) await sleep(self.delayMs);
            }
            if (self.failWhen?.(sql)) {
              self.failures++;
              throw Object.assign(new Error('simulated database failure'), { code: 'ECONNRESET' });
            }
            return target.execute(sql, ...rest);
          };
        }
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  execute(...args) {
    return this.pool.execute(...args);
  }

  query(...args) {
    return this.pool.query(...args);
  }
}

export const INTERNAL_SECRET = TEST_SECRET;

/**
 * Call the realtime service's internal HTTP API like the Express API would.
 * `actor` is the user id acting; `secret` and `headers` can be overridden to test rejection.
 */
export async function internalCall(rt, method, path, { actor, body, secret = INTERNAL_SECRET, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (secret !== null) h['x-internal-secret'] = secret;
  if (actor) h['x-actor-user-id'] = actor;
  const init = { method, headers: h };
  if (raw !== undefined) init.body = raw;
  else if (body !== undefined) {
    h['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${rt.httpUrl}${path}`, init);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, body: json, text };
}

/** Start a real realtime server on a random port. `env` overrides the fast test timings. */
export async function startRealtime({ env = {}, flaky = false, logger, loadFn, port: listenPort = 0 } = {}) {
  const dbConfig = testDbConfig();
  await runMigrations({ db: dbConfig });
  const pool = createPool({ ...dbConfig, poolSize: 8 });
  const db = flaky ? new FlakyDb(pool) : pool;
  const config = parseRealtimeConfig({
    JWT_SECRET: TEST_SECRET,
    INTERNAL_SECRET: TEST_SECRET,
    CORS_ORIGIN: 'http://localhost:5173',
    DB_HOST: dbConfig.host,
    DB_PORT: String(dbConfig.port),
    DB_USER: dbConfig.user,
    DB_PASSWORD: dbConfig.password,
    DB_NAME: dbConfig.database,
    ...TUNING,
    ...env,
  });
  const server = createRealtimeServer({
    config,
    db,
    logger: logger ?? createLogger({ service: 'realtime-test', silent: true }),
    probeDatabase: async () => ({ status: 'up', latencyMs: 1 }),
    loadFn,
  });
  const { port } = await server.start(listenPort);
  return {
    server,
    pool,
    db,
    config,
    url: `ws://127.0.0.1:${port}/ws`,
    httpUrl: `http://127.0.0.1:${port}`,
    port,
    registry: server.registry,
    async stop() {
      await server.stop({ graceMs: 500 });
    },
    async end() {
      await pool.end();
    },
  };
}

/** Users with every role on one board, each with a real session and a valid access token. */
export async function createFixture(pool) {
  const mk = async (label) => {
    const id = crypto.randomUUID();
    const sid = crypto.randomUUID();
    await pool.query("INSERT INTO users (id, email, display_name, kind, color) VALUES (?, ?, ?, 'user', '#4F46E5')", [id, uniqueEmail(label), `Test ${label}`]);
    await pool.query('INSERT INTO auth_sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)', [sid, id, crypto.randomBytes(32).toString('hex'), new Date(Date.now() + 3_600_000)]);
    return { id, sid, label, token: signAccessToken({ secret: TEST_SECRET, userId: id, sid, ttlSeconds: 900 }) };
  };
  const users = { owner: await mk('owner'), editor: await mk('editor'), commenter: await mk('commenter'), viewer: await mk('viewer'), outsider: await mk('outsider') };
  const workspaceId = crypto.randomUUID();
  const boardId = crypto.randomUUID();
  await pool.query('INSERT INTO workspaces (id, name, owner_id) VALUES (?, ?, ?)', [workspaceId, 'RT test workspace', users.owner.id]);
  await pool.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'owner'), (?, ?, 'editor'), (?, ?, 'commenter'), (?, ?, 'viewer')", [
    workspaceId,
    users.owner.id,
    workspaceId,
    users.editor.id,
    workspaceId,
    users.commenter.id,
    workspaceId,
    users.viewer.id,
  ]);
  await pool.query('INSERT INTO boards (id, workspace_id, title, created_by) VALUES (?, ?, ?, ?)', [boardId, workspaceId, 'RT test board', users.owner.id]);
  return { workspaceId, boardId, users, mk };
}

/** A second board in the same workspace (for tests that need several boards). */
export async function createBoard(pool, fixture, title = 'Another board') {
  const boardId = crypto.randomUUID();
  await pool.query('INSERT INTO boards (id, workspace_id, title, created_by) VALUES (?, ?, ?, ?)', [boardId, fixture.workspaceId, title, fixture.users.owner.id]);
  return boardId;
}

export const tokenFor = (user, ttlSeconds = 900, extra = {}) => signAccessToken({ secret: TEST_SECRET, userId: user.id, sid: user.sid, ttlSeconds, ...extra });

export async function countRows(pool, boardId) {
  const [[r]] = await pool.query('SELECT COUNT(*) AS n FROM board_updates WHERE board_id = ?', [boardId]);
  return Number(r.n);
}

export async function listSeqs(pool, boardId) {
  const [rows] = await pool.query('SELECT seq FROM board_updates WHERE board_id = ? ORDER BY seq', [boardId]);
  return rows.map((r) => Number(r.seq));
}

export async function snapshotMetas(pool, boardId) {
  const [rows] = await pool.query('SELECT id, up_to_seq FROM board_snapshots WHERE board_id = ? ORDER BY up_to_seq', [boardId]);
  return rows.map((r) => ({ id: r.id, upToSeq: Number(r.up_to_seq) }));
}

const TAG = { SYNC: 0, AWARENESS: 1, CLIENT_UPDATE: 2 };

/** A WebSocket client that behaves like the future browser provider: first-message auth, sync handshake, acknowledged updates. */
export class TestClient {
  constructor(url, { origin, doc } = {}) {
    this.url = url;
    this.origin = origin;
    this.doc = doc ?? new Y.Doc();
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    // Registered once (not per connection) so reconnecting with the same document never double-sends. While the socket is
    // not open, local edits simply stay in the document; the next handshake uploads them (this is what "offline" means).
    this.doc.on('update', (update, origin) => {
      if (origin !== 'remote' && this.autoSend && this.ws?.readyState === 1) this._sendTracked(update);
    });
    this.awareness.on('update', ({ added, updated, removed }, origin) => {
      if (origin === 'remote' || this.ws?.readyState !== 1) return;
      this.sendBinary(TAG.AWARENESS, awarenessProtocol.encodeAwarenessUpdate(this.awareness, [...added, ...updated, ...removed]));
    });
    this.texts = []; // every JSON message received
    this.binaryTags = []; // tags of every binary frame received
    this.closeInfo = null;
    this.acked = new Set();
    this.ackSeq = new Map();
    this.nextId = 1;
    this.lastId = 0;
    this.pendingIds = new Set();
    this.autoSend = false;
    this.ws = null;
    this.rawFrames = 0;
  }

  static async open(url, options) {
    const c = new TestClient(url, options);
    await c.open();
    return c;
  }

  open() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url, this.origin ? { headers: { Origin: this.origin } } : undefined);
      this.ws.binaryType = 'nodebuffer';
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
      this.ws.once('unexpected-response', (_r, res) => reject(Object.assign(new Error('unexpected response'), { status: res.statusCode })));
      this.ws.on('message', (data, isBinary) => this._onMessage(data, isBinary));
      this.ws.on('close', (code, reason) => {
        this.closeInfo = { code, reason: reason.toString() };
      });
    });
  }

  /** Open a NEW socket with the SAME document (like a browser reconnecting) and run auth + handshake again. */
  async reconnect(token, boardId, { autoSend = true } = {}) {
    this.closeInfo = null;
    this.texts = [];
    this.binaryTags = [];
    this.pendingIds.clear();
    this.autoSend = false;
    await this.open();
    await this.authenticate(token, boardId);
    await this.sync();
    this.autoSend = autoSend;
    return this;
  }

  _onMessage(data, isBinary) {
    this.rawFrames++;
    if (!isBinary) {
      const msg = JSON.parse(data.toString('utf8'));
      this.texts.push(msg);
      if (msg.t === 'ack') for (const id of msg.ids) {
        this.acked.add(id);
        this.ackSeq.set(id, msg.seq);
        this.pendingIds.delete(id);
      }
      return;
    }
    this.binaryTags.push(data[0]);
    const payload = data.subarray(1);
    if (data[0] === TAG.SYNC) {
      const decoder = decoding.createDecoder(payload);
      const type = decoding.readVarUint(decoder);
      if (type === 0) {
        const reply = encoding.createEncoder();
        syncProtocol.readSyncStep1(decoder, reply, this.doc);
        this.sendBinary(TAG.SYNC, encoding.toUint8Array(reply));
      } else {
        Y.applyUpdate(this.doc, decoding.readVarUint8Array(decoder), 'remote');
      }
    } else if (data[0] === TAG.AWARENESS) {
      awarenessProtocol.applyAwarenessUpdate(this.awareness, payload, 'remote');
    }
  }

  sendJson(message) {
    this.ws.send(JSON.stringify(message));
  }

  sendText(text) {
    this.ws.send(text);
  }

  sendBinary(tag, payload) {
    const frame = new Uint8Array(1 + payload.length);
    frame[0] = tag;
    frame.set(payload, 1);
    this.ws.send(frame);
  }

  sendRaw(bytes) {
    this.ws.send(bytes);
  }

  _sendTracked(update, id = this.nextId++) {
    this.lastId = id;
    this.pendingIds.add(id);
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, id);
    encoding.writeUint8Array(e, update);
    this.sendBinary(TAG.CLIENT_UPDATE, encoding.toUint8Array(e));
    return id;
  }

  /** Send an update as a tracked CLIENT_UPDATE with a chosen id (for duplicate/retry tests). */
  sendClientUpdate(update, id) {
    return this._sendTracked(update, id);
  }

  find(predicate) {
    return this.texts.find(predicate);
  }

  waitForText(predicate, label = 'a message', timeout = 4000) {
    return waitUntil(() => this.texts.find(predicate), { timeout, label });
  }

  /** Authenticate. Resolves with the `ready` message, or rejects with the close/error that happened instead. */
  async authenticate(token, boardId, { timeout = 4000 } = {}) {
    this.sendJson({ t: 'auth', token, boardId });
    return waitUntil(
      () => {
        const ready = this.texts.find((m) => m.t === 'ready');
        if (ready) return ready;
        if (this.closeInfo) throw Object.assign(new Error(`closed ${this.closeInfo.code}`), { close: this.closeInfo, error: this.texts.find((m) => m.t === 'error') });
        return null;
      },
      { timeout, label: 'ready' },
    );
  }

  /** Run the sync handshake and wait for `synced`. */
  async sync() {
    const e = encoding.createEncoder();
    syncProtocol.writeSyncStep1(e, this.doc);
    this.sendBinary(TAG.SYNC, encoding.toUint8Array(e));
    await this.waitForText((m) => m.t === 'synced', 'synced');
  }

  /** Connect + authenticate + handshake, then forward local edits to the server as acknowledged updates. */
  static async join(url, token, boardId, { origin, doc } = {}) {
    const c = await TestClient.open(url, { origin, doc });
    await c.authenticate(token, boardId);
    await c.sync();
    c.autoSend = true;
    return c;
  }

  /** Make a local edit and wait until the server acknowledged it as durable. Returns the ack message sequence. */
  async editAndAck(fn, { timeout = 4000 } = {}) {
    this.doc.transact(fn);
    const id = this.lastId;
    await waitUntil(() => this.acked.has(id), { timeout, label: `ack of update ${id}` });
    return this.ackSeq.get(id);
  }

  waitClosed(timeout = 4000) {
    return waitUntil(() => this.closeInfo, { timeout, label: 'close' });
  }

  async close() {
    if (this.ws && this.ws.readyState < 2) {
      this.ws.close();
      await waitUntil(() => this.closeInfo, { timeout: 2000, label: 'close' }).catch(() => {});
    }
    this.awareness.destroy();
  }

  terminate() {
    this.ws.terminate();
  }
}

export { TAG };
