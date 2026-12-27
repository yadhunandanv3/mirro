import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import { can } from '@mirro/shared/roles';
import { WS_BINARY_TAG, WS_CLOSE, WS_MSG } from '@mirro/shared/protocol';
import { frame, encodeClientUpdate } from './frames.js';
import { takeEarlySocket } from './earlySocket.js';
import { listObjects } from '@mirro/shared/doc';
import { RECOVERY_ORIGIN, REMOTE_ORIGIN } from './origins.js';

const ID_BLOCK = 1_000_000;
const ID_REFILL_AT = 1_000;

/** Failures that retry without limit (a laptop may be offline for hours), with bounded exponential back-off and jitter. */
const TRANSIENT_CLOSES = new Set([1000, 1001, 1005, 1006, 1011, 1012, 1013, WS_CLOSE.SERVER_RESTARTING, WS_CLOSE.ROOM_UNAVAILABLE]);
/** Failures that retry a few times and then stop: retrying forever would just repeat the same mistake. */
const LIMITED_CLOSES = new Set([WS_CLOSE.AUTH_TIMEOUT, WS_CLOSE.RATE_LIMITED]);
const MAX_LIMITED_RETRIES = 3;

const initialStatus = () => ({
  conn: 'idle', // idle | connecting | authenticating | syncing | connected | reconnecting | offline | failed | closed
  synced: false, // the handshake of THIS connection finished (everything we had is on the server and committed)
  role: null,
  persistDegraded: false,
  serverRestarting: false,
  pending: 0, // local changes the server has not yet confirmed as committed to MySQL
  rejected: 0, // local changes the server refused (kept on this device)
  attempt: 0, // consecutive failed connection attempts
  fatal: null, // null | 'session_expired' | 'forbidden' | 'not_found' | 'too_large' | 'unreachable'
  online: true,
  expiresAt: null,
  restoreGeneration: null, // the board's restore generation as last announced by the server
  recovery: null, // null | { count, savedAt, fromGeneration, toGeneration }: a recovery copy of unsynced work made across a restore
});

/**
 * Connects ONE local Y.Doc to the Mirro realtime service (docs/REALTIME_PROTOCOL.md). It owns the WebSocket, the sync
 * handshake, durable acknowledgements through the outbox, reconnect with back-off, token refresh over the open socket and
 * the translation of server notifications into one observable status object. It never touches React or any store.
 *
 * Collaborators are injected so the same class runs in the browser, in Vitest (real server, in-memory storage) and in
 * Playwright:  getToken({force}) -> access token | null (session over) | throws (network),  outbox,  WebSocket.
 */
export class MirroProvider {
  constructor({
    boardId,
    url,
    doc,
    getToken,
    outbox,
    role = null,
    ignoreOrigins = [],
    WebSocketImpl = globalThis.WebSocket,
    backoff = { min: 500, max: 15_000 },
    reauthLeadMs = 60_000,
    reauthMinMs = 5_000,
    random = Math.random,
    now = Date.now,
  }) {
    this.boardId = boardId;
    this.url = url;
    this.doc = doc;
    this.getToken = getToken;
    this.outbox = outbox;
    this.WebSocketImpl = WebSocketImpl;
    this.backoff = backoff;
    this.reauthLeadMs = reauthLeadMs;
    this.reauthMinMs = reauthMinMs;
    this.random = random;
    this.now = now;
    this.ignoreOrigins = new Set([REMOTE_ORIGIN, RECOVERY_ORIGIN, ...ignoreOrigins]);

    this.awareness = new awarenessProtocol.Awareness(doc);
    this.awareness.setLocalState(null);

    this._status = { ...initialStatus(), role };
    this._listeners = new Set();
    this._events = new Map();
    this._pending = new Map(); // id -> true (pending ids)
    this._rejectedIds = new Set();
    this._ws = null;
    this._gen = 0;
    this._timers = { retry: null, reauth: null };
    this._io = Promise.resolve();
    this._nextId = 0;
    this._idEnd = 0;
    this._refilling = false;
    this._lastId = 0;
    this._conn = null; // per-connection handshake state
    this._wantConnected = false;
    this._started = false;
    this._destroyed = false;
    this._authRetries = 0;
    this._limitedRetries = 0;
    this._lastErrorCode = null;
    this._resetRequested = false;

    this._onDocUpdate = (update, origin) => this._handleLocalUpdate(update, origin);
    this._onAwarenessUpdate = ({ added, updated, removed }, origin) => {
      if (origin === REMOTE_ORIGIN || !this._connOpen()) return;
      this._sendFrame(WS_BINARY_TAG.AWARENESS, awarenessProtocol.encodeAwarenessUpdate(this.awareness, [...added, ...updated, ...removed]));
    };
  }

  // ---- observable status and events ---------------------------------------------------------------------------

  /** Stable snapshot: a NEW object whenever anything changed (works with useSyncExternalStore). */
  getStatus() {
    return this._status;
  }

  subscribe(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  on(event, listener) {
    if (!this._events.has(event)) this._events.set(event, new Set());
    this._events.get(event).add(listener);
    return () => this._events.get(event)?.delete(listener);
  }

  _emit(event, payload) {
    for (const l of this._events.get(event) ?? []) {
      try {
        l(payload);
      } catch {
        /* a listener must never break the provider */
      }
    }
  }

  _set(patch) {
    let changed = false;
    for (const [k, v] of Object.entries(patch)) if (this._status[k] !== v) changed = true;
    if (!changed) return;
    this._status = { ...this._status, ...patch };
    for (const l of [...this._listeners]) l(this._status);
  }

  get canWrite() {
    return can(this._status.role, 'object.write');
  }

  // ---- lifecycle ----------------------------------------------------------------------------------------------

  /**
   * Load the outbox (changes that survived a reload), reserve a block of update ids and start watching the document.
   * Call once, after local persistence has been hydrated into the document and before the user can edit.
   */
  async init() {
    const entries = await this.outbox.list();
    for (const e of entries) {
      this._lastId = Math.max(this._lastId, e.id);
      if (e.status === 'rejected') this._rejectedIds.add(e.id);
      else this._pending.set(e.id, true);
    }
    await this._reserveBlock();
    this._lastId = Math.max(this._lastId, this._nextId - 1);
    const recovery = await this.outbox.getMeta('recovery');
    if (recovery) this._set({ recovery: { count: recovery.count, savedAt: recovery.savedAt, fromGeneration: recovery.fromGeneration, toGeneration: recovery.toGeneration } });
    this.doc.on('update', this._onDocUpdate);
    this.awareness.on('update', this._onAwarenessUpdate);
    this._started = true;
    this._syncCounts();
  }

  async _reserveBlock() {
    const first = await this.outbox.reserveIds(ID_BLOCK);
    // ids already handed out but not yet used (a refill) stay valid; the new block starts above everything seen so far
    this._nextId = Math.max(first, this._lastId + 1);
    this._idEnd = first + ID_BLOCK;
  }

  _allocId() {
    if (this._idEnd - this._nextId < ID_REFILL_AT && !this._refilling) {
      this._refilling = true;
      this._reserveBlock().finally(() => (this._refilling = false));
    }
    const id = this._nextId++;
    this._lastId = Math.max(this._lastId, id);
    return id;
  }

  /** Start (or resume) connecting. Safe to call repeatedly; a second call never opens a second socket. */
  connect() {
    if (this._destroyed || this._status.fatal) return;
    this._wantConnected = true;
    this._clearTimer('retry');
    if (this._ws || this._opening) return;
    if (!this._status.online) {
      this._set({ conn: 'offline' });
      return;
    }
    void this._open();
  }

  /** Close the socket and stop reconnecting. Local editing and persistence keep working. */
  disconnect() {
    this._wantConnected = false;
    this._clearTimer('retry');
    this._closeSocket();
    this._set({ conn: this._status.fatal ? 'failed' : this._status.online ? 'idle' : 'offline', synced: false });
  }

  /** The browser reports the network went away or came back. */
  setOnline(online) {
    if (online === this._status.online) return;
    this._set({ online });
    if (!online) {
      this._closeSocket();
      this._clearTimer('retry');
      this._set({ conn: 'offline', synced: false });
    } else if (this._wantConnected && !this._status.fatal) {
      this._set({ conn: 'reconnecting', attempt: 0 });
      this.connect();
    }
  }

  async destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._wantConnected = false;
    this._gen++;
    this._clearTimer('retry');
    this._clearTimer('reauth');
    this._closeSocket();
    this.doc.off('update', this._onDocUpdate);
    this.awareness.off('update', this._onAwarenessUpdate);
    this.awareness.destroy();
    this._set({ conn: 'closed', synced: false });
    this._listeners.clear();
    await this._io.catch(() => {});
  }

  // ---- connecting ---------------------------------------------------------------------------------------------

  async _open() {
    this._opening = true;
    const gen = ++this._gen;
    this._set({ conn: this._status.attempt > 0 ? 'reconnecting' : 'connecting' });
    let token;
    try {
      token = await this.getToken({ force: false });
    } catch {
      this._opening = false;
      if (gen === this._gen && !this._destroyed && this._wantConnected) this._scheduleRetry();
      return;
    }
    this._opening = false;
    if (this._destroyed || gen !== this._gen || !this._wantConnected) return;
    if (!token) return this._fatal('session_expired');

    // The very first connection of a page opened on this board may already be on its way (see earlySocket.js): use it, with what it has received so far.
    const early = this._status.attempt === 0 ? takeEarlySocket({ boardId: this.boardId, token, url: this.url, WebSocketImpl: this.WebSocketImpl }) : null;
    let ws;
    if (early) {
      ws = early.ws;
    } else {
      try {
        ws = new this.WebSocketImpl(this.url);
      } catch {
        return this._scheduleRetry();
      }
    }
    ws.binaryType = 'arraybuffer';
    this._ws = ws;
    this._conn = { gen, ready: false, step2Sent: false, covered: 0, handshakeRejected: false, sawError: null };
    const sendAuth = () => {
      if (gen !== this._gen) return;
      this._set({ conn: 'authenticating' });
      ws.send(JSON.stringify({ t: WS_MSG.AUTH, token, boardId: this.boardId }));
    };
    ws.onopen = sendAuth;
    ws.onmessage = (event) => {
      if (gen === this._gen) this._onMessage(event);
    };
    ws.onclose = (event) => {
      if (gen === this._gen && this._ws === ws) this._onClose(event);
    };
    // A connection that never opened reports `error`; browsers follow it with `close`, some runtimes (Node) do not.
    // Treat it as an abnormal close (1006) once; the idempotence guard above ignores a later real close event.
    ws.onerror = () => {
      if (gen === this._gen && this._ws === ws && ws.readyState !== 1) this._onClose({ code: 1006 });
    };
    if (early) {
      // The authentication message was already sent by the early connection; replay what the server has said so far, in order.
      this._set({ conn: 'authenticating' });
      for (const event of early.queue) if (gen === this._gen && this._ws === ws) this._onMessage(event);
      if (ws.readyState > 1 && gen === this._gen && this._ws === ws) this._onClose({ code: early.closed ? 1006 : 1000 });
    }
  }

  _closeSocket() {
    const ws = this._ws;
    this._ws = null;
    this._conn = null;
    this._gen++; // events from the old socket are ignored from now on
    this._clearTimer('reauth');
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close(1000, 'client closing');
      } catch {
        /* already closed */
      }
      this._dropRemotePresence();
    }
  }

  _connOpen() {
    return this._ws?.readyState === 1 && this._conn?.ready === true;
  }

  _sendFrame(tag, payload) {
    if (this._ws?.readyState === 1) this._ws.send(frame(tag, payload));
  }

  _sendJson(message) {
    if (this._ws?.readyState === 1) this._ws.send(JSON.stringify(message));
  }

  _dropRemotePresence() {
    const others = [...this.awareness.getStates().keys()].filter((id) => id !== this.doc.clientID);
    if (others.length) awarenessProtocol.removeAwarenessStates(this.awareness, others, REMOTE_ORIGIN);
  }

  // ---- incoming messages --------------------------------------------------------------------------------------

  _onMessage(event) {
    if (typeof event.data === 'string') {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      this._onControl(message);
      return;
    }
    if (!(event.data instanceof ArrayBuffer) || !this._conn?.ready) return;
    const data = new Uint8Array(event.data);
    if (data.length < 1) return;
    const payload = data.subarray(1);
    if (data[0] === WS_BINARY_TAG.SYNC) this._onSync(payload);
    else if (data[0] === WS_BINARY_TAG.AWARENESS) awarenessProtocol.applyAwarenessUpdate(this.awareness, payload, REMOTE_ORIGIN);
  }

  _onSync(payload) {
    const decoder = decoding.createDecoder(payload);
    const reply = encoding.createEncoder();
    let type;
    try {
      // Applying the server's state uses REMOTE_ORIGIN, so it is stored locally but never queued or sent back.
      type = syncProtocol.readSyncMessage(decoder, reply, this.doc, REMOTE_ORIGIN);
    } catch {
      return; // a damaged frame must not break the connection
    }
    if (type === syncProtocol.messageYjsSyncStep1 && encoding.length(reply) > 0) {
      // Our answer to the server's state vector: everything it is missing. Local changes made before this moment are
      // inside it, so `synced` confirms them (see _onSynced). Changes made after it travel as CLIENT_UPDATEs.
      this._conn.covered = this._lastId;
      this._conn.step2Sent = true;
      this._sendFrame(WS_BINARY_TAG.SYNC, encoding.toUint8Array(reply));
    }
  }

  _onControl(msg) {
    switch (msg?.t) {
      case WS_MSG.READY:
        return this._onReady(msg);
      case WS_MSG.SYNCED:
        return this._onSynced();
      case WS_MSG.ACK:
        return this._onAck(msg);
      case WS_MSG.DENIED:
        return this._onDenied(msg);
      case WS_MSG.ROLE:
        return this._onRole(msg.role);
      case WS_MSG.RESTORED:
        return this._onRestored(msg);
      case WS_MSG.REAUTHED:
        return this._onReauthed(msg);
      case WS_MSG.STATUS:
        if (msg.persist) this._set({ persistDegraded: msg.persist === 'degraded' });
        if (msg.server === 'restarting') this._set({ serverRestarting: true });
        return undefined;
      case WS_MSG.ERROR:
        this._lastErrorCode = msg.code ?? null;
        return undefined;
      default:
        return undefined;
    }
  }

  _onReady(msg) {
    if (!this._conn) return;
    this._conn.ready = true;
    this._authRetries = 0;
    this._lastErrorCode = null;
    this._set({ conn: 'syncing', role: msg.role ?? null, expiresAt: msg.expiresAt ?? null, serverRestarting: false });
    this._scheduleReauth(msg.expiresAt);
    // Presence: tell the others we are here (the server stamps our identity).
    this.awareness.setLocalState({ cursor: null, selection: null });
    // The handshake only starts after the restore-generation check: if the board was restored while this device was away, a
    // recovery copy of its unsynced work is saved FIRST, so nothing can be lost silently by the merge that follows.
    const conn = this._conn;
    void this._checkRestoreGeneration(Number(msg.restoreGeneration ?? 0)).finally(() => {
      if (this._destroyed || this._conn !== conn || !conn.ready) return;
      const e = encoding.createEncoder();
      syncProtocol.writeSyncStep1(e, this.doc);
      this._sendFrame(WS_BINARY_TAG.SYNC, encoding.toUint8Array(e));
      this._emit('ready', msg);
    });
  }

  /**
   * Restore policy for a device that was away (offline, asleep, reloaded) while somebody restored a version. A restore is an
   * ordinary Yjs update, so the merge itself is safe: objects that were deleted do not come back, edits to objects the restore
   * replaced have nowhere to land, and genuinely new objects made offline are kept. What a merge cannot do is tell the user that
   * some of their offline edits no longer apply. So, when unsynced work exists, the board as THIS device had it (including that
   * work) is saved as a recovery copy before the handshake, and the status says so until the user dismisses it.
   */
  async _checkRestoreGeneration(generation) {
    try {
      const known = await this.outbox.getMeta('restoreGeneration');
      this._set({ restoreGeneration: generation });
      if (known === undefined) {
        await this.outbox.setMeta('restoreGeneration', generation);
        return;
      }
      if (generation <= known) return;
      const pending = this._pending.size;
      if (pending > 0) {
        const recovery = { count: pending, savedAt: this.now(), fromGeneration: known, toGeneration: generation, objects: listObjects(this.doc) };
        await this.outbox.setMeta('recovery', recovery);
        this._set({ recovery: { count: pending, savedAt: recovery.savedAt, fromGeneration: known, toGeneration: generation } });
      }
      await this.outbox.setMeta('restoreGeneration', generation);
      this._emit('restored', { generation, recovered: pending > 0, whileAway: true });
    } catch {
      /* storage trouble must not block synchronisation; the merge itself is safe */
    }
  }

  /** The unsynced-work copy made across a restore, for download. */
  async getRecovery() {
    return (await this.outbox.getMeta('recovery')) ?? null;
  }

  async dismissRecovery() {
    await this.outbox.setMeta('recovery', undefined);
    this._set({ recovery: null });
  }

  /** Informational only: the durable correctness comes from the generation in `ready`. */
  _onRestored(msg) {
    const generation = Number(msg.generation ?? 0);
    this._set({ restoreGeneration: generation });
    void this.outbox.setMeta('restoreGeneration', generation).catch(() => {});
    this._emit('restored', { generation, versionId: msg.versionId ?? null, recovered: false, whileAway: false });
  }

  /** The server committed everything from our handshake to MySQL. */
  _onSynced() {
    const c = this._conn;
    if (!c) return;
    this._set({ conn: 'connected', synced: true, attempt: 0 });
    this._limitedRetries = 0;
    if (!c.handshakeRejected) {
      const covered = [...this._pending.keys()].filter((id) => id <= c.covered);
      this._confirm(covered);
    }
    this._emit('synced');
  }

  _onAck(msg) {
    if (!Array.isArray(msg.ids)) return;
    this._confirm(msg.ids.filter((id) => Number.isSafeInteger(id)));
  }

  _confirm(ids) {
    const known = ids.filter((id) => this._pending.has(id));
    if (!known.length) return;
    for (const id of known) this._pending.delete(id);
    this._enqueueIo(() => this.outbox.remove(known));
    this._syncCounts();
  }

  _onRole(role) {
    const before = this._status.role;
    this._set({ role });
    this._emit('role', { role, before });
    // Lost the right to write: whatever is still waiting to be sent must NOT be sent. It is kept on this device.
    if (!can(role, 'object.write') && this._pending.size > 0) this._reject([...this._pending.keys()], 'read_only', 'permission_changed');
  }

  _onDenied(msg) {
    if (msg.reason !== 'read_only' && msg.reason !== 'invalid') return;
    // A refused PRESENCE frame (cursor, selection) is ephemeral and says nothing about the document: it must never reject the user's edits.
    // (Production QA: `awareness_foreign_client_id` after a reconnect used to reject every pending edit, reset the board and show "Saved".)
    if (typeof msg.detail === 'string' && msg.detail.startsWith('awareness_')) return;
    const ids = [...this._pending.keys()];
    let victims;
    if (Number.isSafeInteger(msg.clientUpdateId)) {
      // The server handles one connection strictly in order, and later updates of the same document depend on this one
      // (their clock ranges follow it), so this update and everything after it are lost together.
      victims = ids.filter((id) => id >= msg.clientUpdateId);
    } else {
      // Refused during the handshake: our whole offline state was refused.
      victims = ids;
      if (this._conn) this._conn.handshakeRejected = true;
    }
    this._reject(victims, msg.reason, msg.detail ?? null);
  }

  _reject(ids, reason, detail) {
    if (!ids.length && !this._conn?.handshakeRejected) return;
    for (const id of ids) {
      this._pending.delete(id);
      this._rejectedIds.add(id);
    }
    this._enqueueIo(() => this.outbox.setStatus(ids, 'rejected'));
    this._syncCounts();
    this._emit('rejected', { reason, detail, count: ids.length });
    this._requestReset();
  }

  /** The local document contains changes the server refused; it must be rebuilt from the server (see BoardSession). */
  _requestReset() {
    if (this._resetRequested) return;
    this._resetRequested = true;
    this._wantConnected = false; // stop sending and reconnecting with a document the server will keep refusing
    this._clearTimer('retry');
    this._closeSocket();
    this._set({ conn: 'idle', synced: false });
    this._emit('reset-required');
  }

  // ---- local changes ------------------------------------------------------------------------------------------

  _handleLocalUpdate(update, origin) {
    if (this._destroyed || this._resetRequested) return;
    if (this.ignoreOrigins.has(origin)) return;
    const id = this._allocId();
    this._pending.set(id, true);
    this._enqueueIo(() => this.outbox.put({ id, update, status: 'pending', createdAt: this.now() }));
    this._syncCounts();
    if (this._status.role && !this.canWrite) {
      // The server told us we may no longer write: do not send it. The change is kept on this device (see _reject).
      this._reject([id], 'read_only', 'permission_changed');
      return;
    }
    if (this._conn?.ready && this._conn.step2Sent && this._ws?.readyState === 1) this._ws.send(encodeClientUpdate(id, update));
  }

  _syncCounts() {
    this._set({ pending: this._pending.size, rejected: this._rejectedIds.size });
  }

  /** The user dismissed the "changes could not be saved" notice. */
  async discardRejected() {
    this._rejectedIds.clear();
    this._syncCounts();
    await this._enqueueIo(() => this.outbox.clearRejected());
  }

  /** Resolves when every outbox write queued so far has reached storage. */
  flushIo() {
    return this._io;
  }

  _enqueueIo(fn) {
    this._io = this._io.then(fn).catch(() => {});
    return this._io;
  }

  // ---- token refresh over the open connection -------------------------------------------------------------------

  _scheduleReauth(expiresAt) {
    this._clearTimer('reauth');
    if (!Number.isFinite(expiresAt)) return;
    const delay = Math.max(this.reauthMinMs, expiresAt - this.now() - this.reauthLeadMs);
    this._timers.reauth = setTimeout(() => void this.reauthenticate(), Math.min(delay, 2_147_000_000));
  }

  /** Obtain a fresh access token (single-flight refresh in the app) and present it on the live connection. */
  async reauthenticate() {
    const gen = this._gen;
    let token;
    try {
      token = await this.getToken({ force: true });
    } catch {
      if (gen === this._gen && this._conn?.ready) this._timers.reauth = setTimeout(() => void this.reauthenticate(), 15_000);
      return;
    }
    if (gen !== this._gen || !this._connOpen()) return;
    if (!token) return this._fatal('session_expired');
    this._sendJson({ t: WS_MSG.REAUTH, token });
  }

  _onReauthed(msg) {
    this._set({ expiresAt: msg.expiresAt ?? null });
    if (msg.role && msg.role !== this._status.role) this._onRole(msg.role);
    this._scheduleReauth(msg.expiresAt);
  }

  // ---- closing and reconnecting ---------------------------------------------------------------------------------

  _onClose(event) {
    const hadReady = this._conn?.ready === true;
    this._ws = null;
    this._conn = null;
    this._clearTimer('reauth');
    this._dropRemotePresence();
    this._set({ synced: false, serverRestarting: false });
    if (this._destroyed || !this._wantConnected) return;
    const code = event?.code ?? 1006;
    const errorCode = this._lastErrorCode;

    if (code === WS_CLOSE.FORBIDDEN) return this._fatal('forbidden');
    if (code === WS_CLOSE.BOARD_NOT_FOUND) return this._fatal('not_found');
    if (code === WS_CLOSE.TOO_LARGE || code === 1009) return this._fatal('too_large');
    if (code === WS_CLOSE.UNAUTHENTICATED) return void this._onAuthClose(errorCode, hadReady);
    if (LIMITED_CLOSES.has(code)) {
      if (++this._limitedRetries > MAX_LIMITED_RETRIES) return this._fatal('unreachable');
      return this._scheduleRetry(5_000);
    }
    if (TRANSIENT_CLOSES.has(code) || code >= 1000) return this._scheduleRetry();
    return this._scheduleRetry();
  }

  /** 4401: the server does not accept our identity. Try ONE token refresh when it can help; never loop. */
  async _onAuthClose(errorCode, hadReady) {
    const refreshable = errorCode === 'token_expired' || errorCode === 'unauthenticated' || errorCode === null;
    if (refreshable && this._authRetries < 1 && !hadReady) {
      this._authRetries++;
      let token = null;
      try {
        token = await this.getToken({ force: true });
      } catch {
        return this._scheduleRetry();
      }
      if (this._destroyed || !this._wantConnected) return undefined;
      if (token) {
        this._ws = null;
        return void this._open();
      }
    }
    return this._fatal('session_expired');
  }

  _fatal(kind) {
    this._wantConnected = false;
    this._clearTimer('retry');
    this._clearTimer('reauth');
    this._closeSocket();
    this._set({ conn: 'failed', fatal: kind, synced: false });
    this._emit('fatal', kind);
  }

  _scheduleRetry(minDelay = 0) {
    this._clearTimer('retry');
    const attempt = this._status.attempt;
    const base = Math.min(this.backoff.max, this.backoff.min * 2 ** Math.min(attempt, 16));
    const delay = Math.max(minDelay, base * (0.5 + this.random() * 0.5));
    this._set({ attempt: attempt + 1, conn: this._status.online ? 'reconnecting' : 'offline' });
    this._timers.retry = setTimeout(() => {
      this._timers.retry = null;
      if (this._wantConnected && !this._destroyed && !this._ws) void this._open();
    }, delay);
  }

  _clearTimer(name) {
    clearTimeout(this._timers[name]);
    this._timers[name] = null;
  }
}
