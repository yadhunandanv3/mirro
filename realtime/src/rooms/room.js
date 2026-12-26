import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { getMeta, getObjects, touchedObjectIds, validateObjectMap } from '@mirro/shared/doc';
import { WS_BINARY_TAG, WS_CLOSE } from '@mirro/shared/protocol';
import { BoardPersistence } from '../persistence/boardPersistence.js';
import { sanitizeAwarenessUpdate } from '../ws/awarenessGuard.js';
import { inspectUpdate, updateAddsContent } from '../ws/updateGuard.js';

/** Transaction origins used by the server itself (never a Connection, so they are broadcast to everyone). */
export const GATEWAY_ORIGIN = Symbol('gateway');
const SCRATCH_ORIGIN = Symbol('scratch');

/** A time-limited transaction slot ran out of time before it committed; nothing was written. */
export class SlotTimeout extends Error {
  constructor(ms) {
    super(`the board was busy for more than ${ms} ms; nothing was changed`);
    this.name = 'SlotTimeout';
  }
}

const MAX_INVALID_MESSAGES = 10;
const SYNC_STEP1 = 0;
const SYNC_STEP2 = 1;
const SYNC_UPDATE = 2;

const isEmptyUpdate = (u) => u.length <= 2 && u.every((b) => b === 0);

/**
 * The single authoritative Y.Doc for one board, its connections, its awareness (presence) state and its persistence.
 * Lifecycle (driven by RoomRegistry): loading -> active -> closing -> closed, or failed.
 */
export class Room {
  constructor({ boardId, config, log, registry }) {
    this.boardId = boardId;
    this.config = config;
    this.log = log;
    this.registry = registry;
    this.state = 'loading';
    this.conns = new Set();
    this.awarenessOwners = new Map(); // awareness client id -> Connection
    this.doc = null;
    this.awareness = null;
    this.persistence = null;
    this.failure = null;
    this.retryAt = 0;
    this.ready = null;
    this.closed = null;
    this._idleTimer = null;
    this._changed = false;
    this._scratch = null; // validation copy of the document, see _apply
    this._applyingValidated = false;
    this._skipPersist = false; // set while an already-committed update (an AI operation) is published to the live document
    this._hold = null; // a promise while an AI transaction holds the write gate
    this._slots = Promise.resolve(); // AI transactions of one board run one at a time
    this._pendingSlots = 0; // queued or running AI transactions: the room must not unload while there are any
  }

  /** Called by the registry once the document has been rebuilt from MySQL. */
  init(loaded) {
    this.doc = loaded.doc;
    // Materialise the two root types NOW. If they were created lazily, Yjs would first hold them as untyped placeholders and
    // later swap them for real maps, and a transaction's change set would then refer to the placeholder (so the post-apply
    // validation would not see which objects an incoming update touched).
    getObjects(this.doc);
    getMeta(this.doc);
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    this.awareness.setLocalState(null); // the server itself is not a participant
    this.persistence = new BoardPersistence({
      db: this.registry.db,
      boardId: this.boardId,
      lastSeq: loaded.lastSeq,
      snapshotSeq: loaded.snapshotSeq,
      rowsSince: loaded.rowsSince,
      bytesSince: loaded.bytesSince,
      config: this.config.persist,
      log: this.log,
      onStatus: (persist) => this.broadcastJson({ t: 'status', persist }),
      onFatal: (err) => this.fail(err),
      onOverload: () => this._overload(),
    });
    // Registered AFTER the load, so replayed history is not written back to MySQL.
    this.doc.on('update', this._onDocUpdate);
    this.awareness.on('update', this._onAwarenessUpdate);
    this.state = 'active';
    this._armIdle();
  }

  get readyConnections() {
    return [...this.conns].filter((c) => c.state === 'ready');
  }

  broadcastJson(message) {
    for (const c of this.conns) c.sendJson(message);
  }

  // ---- document and presence events -----------------------------------------------------------------------------

  _onDocUpdate = (update, origin) => {
    this._changed = true;
    // Keep the validation copy in step with changes that did not come through _apply (gateway mutations).
    if (this._scratch && !this._applyingValidated) {
      try {
        Y.applyUpdate(this._scratch, update, SCRATCH_ORIGIN);
      } catch {
        this._scratch = null; // rebuilt from the live document on next use
      }
    }
    if (!this._skipPersist) this.persistence.enqueue(update);
    const e = encoding.createEncoder();
    syncProtocol.writeUpdate(e, update);
    const frame = encoding.toUint8Array(e);
    for (const c of this.conns) if (c !== origin && c.state === 'ready') c.sendBinary(WS_BINARY_TAG.SYNC, frame);
  };

  _onAwarenessUpdate = ({ added, updated, removed }) => {
    const changed = [...added, ...updated, ...removed];
    if (!changed.length) return;
    const frame = awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed);
    for (const c of this.conns) if (c.state === 'ready') c.sendBinary(WS_BINARY_TAG.AWARENESS, frame);
  };

  // ---- connections ----------------------------------------------------------------------------------------------

  /** @returns {boolean} false if the room can no longer accept connections (the caller should acquire a fresh room) */
  addConnection(conn) {
    if (this.state !== 'active') return false;
    clearTimeout(this._idleTimer);
    this.conns.add(conn);
    conn.room = this;
    return true;
  }

  /** Send the current presence of everyone else to a connection that just became ready. */
  sendInitialAwareness(conn) {
    const ids = [...this.awareness.getStates().keys()];
    if (ids.length) conn.sendBinary(WS_BINARY_TAG.AWARENESS, awarenessProtocol.encodeAwarenessUpdate(this.awareness, ids));
  }

  removeConnection(conn) {
    if (!this.conns.delete(conn)) return;
    const ids = [...conn.awarenessIds].filter((id) => this.awarenessOwners.get(id) === conn);
    for (const id of ids) this.awarenessOwners.delete(id);
    if (ids.length && this.awareness) awarenessProtocol.removeAwarenessStates(this.awareness, ids, 'disconnect');
    conn.awarenessIds.clear();
    if (this.conns.size === 0) this._armIdle();
  }

  _armIdle() {
    clearTimeout(this._idleTimer);
    if (this.state !== 'active' || this.conns.size > 0) return;
    this._idleTimer = setTimeout(() => {
      // An AI transaction may be in flight with nobody connected. Unloading now would let a NEW room load from MySQL before the
      // transaction commits (and then miss it), so wait.
      if (this._pendingSlots > 0) return this._armIdle();
      return void this.registry.closeRoom(this);
    }, this.config.roomIdleMs);
    this._idleTimer.unref?.();
  }

  // ---- incoming messages (already authenticated; called through conn.enqueue so order is preserved) --------------

  async onMessage(conn, data, isBinary) {
    if (this.state !== 'active' || conn.state !== 'ready') return;
    if (isBinary) {
      if (data.length < 1) return this._invalid(conn, 'empty_frame');
      const payload = data.subarray(1);
      switch (data[0]) {
        case WS_BINARY_TAG.SYNC:
          return this._handleSync(conn, payload);
        case WS_BINARY_TAG.AWARENESS:
          return this._handleAwareness(conn, payload);
        case WS_BINARY_TAG.CLIENT_UPDATE:
          return this._handleClientUpdate(conn, payload);
        default:
          return this._invalid(conn, 'unknown_tag');
      }
    }
    let message;
    try {
      message = JSON.parse(data.toString('utf8'));
    } catch {
      return this._invalid(conn, 'bad_json');
    }
    if (message?.t === 'ping') return undefined;
    // Token refresh without reconnecting (Phase 2B): the client presents its new access token.
    if (message?.t === 'reauth') return this.registry.reauthenticate(conn, message);
    return this._invalid(conn, 'unknown_message');
  }

  _invalid(conn, reason, extra = {}) {
    // Leave a trace: a refusal used to be invisible in the server log (production QA could only see the browser side). No board content is logged.
    this.log[reason.startsWith('awareness_') ? 'info' : 'warn']('refused a client message', { boardId: this.boardId, conn: conn.id, userId: conn.user?.id, reason, ...(extra.clientUpdateId !== undefined ? { clientUpdateId: extra.clientUpdateId } : {}) });
    conn.sendJson({ t: 'denied', reason: 'invalid', detail: reason, ...extra });
    if (++conn.invalidCount >= MAX_INVALID_MESSAGES) conn.fail(WS_CLOSE.RATE_LIMITED, 'too_many_invalid_messages', 'Too many invalid messages');
  }

  /** Is this connection allowed to change the board RIGHT NOW? Re-checks MySQL when the verified role is stale. */
  async _mayWrite(conn) {
    if (conn.state !== 'ready') return false;
    if (Date.now() - conn.roleVerifiedAt >= this.config.roleFreshMs) {
      if (!(await this.registry.refreshConnection(conn))) return false;
    }
    return conn.canWrite();
  }

  /**
   * Validation copy of the live document. Incoming updates are tried on THIS copy first; the live document only ever sees
   * updates that passed, so a bad update can never damage (or have to be repaired out of) the authoritative board.
   * It is created lazily, kept in step by _onDocUpdate, and thrown away (rebuilt on demand) whenever it was dirtied by a
   * rejected update.
   */
  _scratchDoc() {
    if (!this._scratch) {
      const copy = new Y.Doc();
      getObjects(copy);
      getMeta(copy);
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(this.doc), SCRATCH_ORIGIN);
      this._scratch = copy;
    }
    return this._scratch;
  }

  /**
   * Apply an update from `conn` to the document, ALL OR NOTHING. Layers of protection:
   *  1. inspectUpdate: it must decode, be reasonably small and create no unknown root types
   *  2. the update is applied to the validation copy; it must integrate completely (no missing dependencies, which would
   *     otherwise be acknowledged but never become visible) and every object it touched must be a valid canvas object
   *  3. only then is it applied to the live document (broadcast and persisted exactly as it arrived)
   * A rejected update changes nothing at all: not the live document, not MySQL, no other client. Valid and invalid changes
   * in one update are rejected together (the sender reconciles; see docs/CANVAS.md).
   * @returns {{result:'applied'|'noop'|'invalid', detail?: string, objectIds?: string[]}}
   */
  _apply(conn, update) {
    const inspected = inspectUpdate(update);
    if (!inspected.ok) {
      this.log.warn('rejected a document update before applying it', { boardId: this.boardId, conn: conn.id, reason: inspected.reason });
      return { result: 'invalid', detail: 'bad_update' };
    }
    const scratch = this._scratchDoc();
    const touched = new Set();
    const collect = (tr) => {
      for (const id of touchedObjectIds(tr, scratch)) touched.add(id);
    };
    scratch.on('afterTransaction', collect);
    let rejection = null;
    try {
      Y.applyUpdate(scratch, update, SCRATCH_ORIGIN);
      if (scratch.store.pendingStructs || scratch.store.pendingDs) rejection = { detail: 'unresolved_dependency' };
    } catch (err) {
      this.log.warn('rejected a malformed document update', { boardId: this.boardId, conn: conn.id, code: err?.name });
      rejection = { detail: 'bad_update' };
    } finally {
      scratch.off('afterTransaction', collect);
    }
    if (!rejection) {
      const objects = getObjects(scratch);
      const bad = [];
      for (const id of touched) {
        const m = objects.get(id);
        if (m === undefined) continue; // deleted: nothing to validate
        const check = validateObjectMap(m);
        if (!check.ok) bad.push({ id, errors: check.errors });
      }
      if (bad.length) {
        this.log.warn('rejected an update that would create invalid objects; the board is unchanged', {
          boardId: this.boardId,
          conn: conn.id,
          objects: bad.length,
          problems: bad.slice(0, 3).map((b) => b.errors.slice(0, 2)),
        });
        rejection = { detail: 'bad_update', objectIds: bad.slice(0, 5).map((b) => b.id) };
      }
    }
    if (rejection) {
      this._scratch = null; // dirtied: rebuild from the (untouched) live document next time
      return { result: 'invalid', ...rejection };
    }
    this._changed = false;
    this._applyingValidated = true;
    try {
      Y.applyUpdate(this.doc, update, conn); // scratch already contains it
    } finally {
      this._applyingValidated = false;
    }
    return { result: this._changed ? 'applied' : 'noop' };
  }

  // ---- server-side access (internal gateway) ---------------------------------------------------------------------

  /**
   * Run `fn(doc, GATEWAY_ORIGIN)` against the authoritative document, then wait until everything it changed is committed to
   * MySQL. `fn` runs synchronously, so it is serialised with every WebSocket update. Connected clients receive the change
   * immediately; the returned promise settles only after the database commit (or rejects: persistence failure, timeout).
   */
  async mutate(fn, { timeoutMs = this.config.internalCommitTimeoutMs } = {}) {
    await this.whenWritable();
    if (this.state !== 'active') throw new Error('room is not active');
    const result = fn(this.doc, GATEWAY_ORIGIN);
    const seq = await this.persistence.whenCommitted(timeoutMs);
    return { result, seq };
  }

  // ---- AI transactions (fork, commit, publish) -----------------------------------------------------------------------

  /** Resolves when no AI transaction holds the write gate. Human updates and REST writes wait here, in order, and are applied afterwards. */
  async whenWritable() {
    while (this._hold) await this._hold;
  }

  /**
   * Run `fn` as the board's only writer: the write gate holds every other write, pending edits are flushed to MySQL first (so
   * the database and the live document agree), and AI transactions of one board never overlap. `fn` typically forks the live
   * document, commits the result with persistence.commitExternal() and then calls publishCommitted().
   */
  exclusive(fn, { limitMs = null } = {}) {
    const run = async () => {
      if (this.state !== 'active') throw new Error('room is not active');
      let release;
      this._hold = new Promise((resolve) => {
        release = resolve;
      });
      // The slot context. With a time limit (restore: 5 s) the slot can EXPIRE: everything before the commit is abandoned and a
      // commit that has not begun can never begin later. A commit that already began is never cancelled halfway (it is atomic in
      // MySQL); the slot simply stays held until it finishes.
      const ctx = {
        expired: false,
        committing: false,
        assertOpen() {
          if (this.expired) throw new SlotTimeout(limitMs);
        },
        beginCommit() {
          this.assertOpen();
          this.committing = true;
        },
      };
      const timer = limitMs ? setTimeout(() => (ctx.committing ? undefined : (ctx.expired = true)), limitMs) : null;
      try {
        await this.persistence.flush(limitMs ?? Infinity);
        ctx.assertOpen();
        return await fn(ctx);
      } catch (err) {
        if (ctx.expired && !(err instanceof SlotTimeout)) throw new SlotTimeout(limitMs);
        throw err;
      } finally {
        clearTimeout(timer);
        this._hold = null;
        release();
      }
    };
    this._pendingSlots++;
    clearTimeout(this._idleTimer);
    const p = this._slots.then(run, run);
    this._slots = p.then(
      () => undefined,
      () => undefined,
    );
    const done = () => {
      this._pendingSlots--;
      if (this.conns.size === 0) this._armIdle();
    };
    p.then(done, done);
    return p;
  }

  /** Apply an update that is ALREADY committed to MySQL: connected clients get it through the normal sync broadcast, it is not queued for persistence again. */
  publishCommitted(update, origin) {
    this._skipPersist = true;
    try {
      Y.applyUpdate(this.doc, update, origin);
    } finally {
      this._skipPersist = false;
    }
  }

  /** Re-verify every connection of this room against MySQL now (called when a permission changed). */
  async refreshAll() {
    await Promise.allSettled([...this.conns].map((c) => this.registry.refreshConnection(c)));
  }

  async _handleSync(conn, payload) {
    let type;
    let update;
    const decoder = decoding.createDecoder(payload);
    try {
      type = decoding.readVarUint(decoder);
      if (type === SYNC_STEP1) {
        const reply = encoding.createEncoder();
        syncProtocol.readSyncStep1(decoder, reply, this.doc);
        conn.sendBinary(WS_BINARY_TAG.SYNC, encoding.toUint8Array(reply));
        if (!conn.serverStep1Sent) {
          conn.serverStep1Sent = true;
          conn.awaitingStep2 = true;
          const own = encoding.createEncoder();
          syncProtocol.writeSyncStep1(own, this.doc);
          conn.sendBinary(WS_BINARY_TAG.SYNC, encoding.toUint8Array(own));
        }
        return undefined;
      }
      if (type !== SYNC_STEP2 && type !== SYNC_UPDATE) return this._invalid(conn, 'unknown_sync_type');
      update = decoding.readVarUint8Array(decoder);
    } catch {
      return this._invalid(conn, 'malformed_sync');
    }

    const handshakeReply = type === SYNC_STEP2 && conn.awaitingStep2;
    if (!isEmptyUpdate(update)) {
      // A write-capable message: the role is verified on every one of them.
      const adds = updateAddsContent(update);
      if (!(await this._mayWrite(conn))) {
        // A read-only client that is simply up to date still sends the delete set of the board (never byte-empty once anything
        // was overwritten or deleted). It adds nothing and is ignored silently; only real content is a refused write.
        if (adds && conn.state === 'ready') conn.sendJson({ t: 'denied', reason: 'read_only' });
      } else {
        await this.whenWritable();
        if (conn.state !== 'ready' || this.state !== 'active') return undefined;
        const applied = this._apply(conn, update);
        if (applied.result === 'invalid') this._invalid(conn, applied.detail, applied.objectIds ? { objectIds: applied.objectIds } : {});
      }
    }
    if (handshakeReply) {
      conn.awaitingStep2 = false;
      this.persistence.onCommit((seq) => conn.sendJson({ t: 'synced', seq }));
    }
    return undefined;
  }

  async _handleClientUpdate(conn, payload) {
    let id;
    let update;
    try {
      const decoder = decoding.createDecoder(payload);
      id = decoding.readVarUint(decoder);
      update = decoding.readTailAsUint8Array(decoder);
    } catch {
      return this._invalid(conn, 'malformed_client_update');
    }
    if (!Number.isSafeInteger(id)) return this._invalid(conn, 'bad_update_id');
    if (!(await this._mayWrite(conn))) {
      if (conn.state === 'ready') conn.sendJson({ t: 'denied', reason: 'read_only', clientUpdateId: id });
      return undefined;
    }
    await this.whenWritable();
    if (conn.state !== 'ready' || this.state !== 'active') return undefined;
    const applied = this._apply(conn, update);
    if (applied.result === 'invalid') return this._invalid(conn, applied.detail, { clientUpdateId: id, ...(applied.objectIds ? { objectIds: applied.objectIds } : {}) });
    // Acknowledge ONLY after the MySQL commit that contains this update (immediately if it is already committed).
    this.persistence.onCommit((seq) => conn.sendJson({ t: 'ack', ids: [id], seq }));
    return undefined;
  }

  _handleAwareness(conn, payload) {
    const result = sanitizeAwarenessUpdate(payload, conn, (id) => this.awarenessOwners.get(id));
    if (!result.ok) return this._invalid(conn, `awareness_${result.reason}`);
    for (const id of result.takeover ?? []) this.awarenessOwners.get(id)?.awarenessIds.delete(id); // the person's stale earlier connection lets go of the id
    for (const id of result.ids) {
      conn.awarenessIds.add(id);
      this.awarenessOwners.set(id, conn);
    }
    awarenessProtocol.applyAwarenessUpdate(this.awareness, result.payload, conn);
    return undefined;
  }

  // ---- failure and shutdown -------------------------------------------------------------------------------------

  _overload() {
    this.log.error('room closed: too much unacknowledged data is waiting for the database', { boardId: this.boardId });
    for (const c of [...this.conns]) c.fail(WS_CLOSE.ROOM_UNAVAILABLE, 'room_overloaded', 'The server is overloaded, please reconnect shortly');
  }

  /** Fatal room error (for example a second writer): nothing more is written or acknowledged. */
  fail(err) {
    if (this.state === 'failed' || this.state === 'closed') return;
    this.state = 'failed';
    this.failure = err;
    this.registry.noteFailure(this);
    for (const c of [...this.conns]) c.fail(WS_CLOSE.ROOM_UNAVAILABLE, 'room_unavailable', 'This board is temporarily unavailable');
    this._dispose();
  }

  _dispose() {
    clearTimeout(this._idleTimer);
    this.persistence?.stop();
    this._scratch?.destroy();
    this._scratch = null;
    this.doc?.off('update', this._onDocUpdate);
    this.awareness?.off('update', this._onAwarenessUpdate);
    this.awareness?.destroy();
    this.conns.clear();
  }

  /**
   * Close the room: flush everything to MySQL (never completes while data is unflushed unless `shutdown` times out),
   * compact if there is anything new, then release the document. Safe to call twice.
   */
  close({ shutdown = false } = {}) {
    if (this.closed) return this.closed;
    this.state = 'closing';
    clearTimeout(this._idleTimer);
    this.closed = (async () => {
      try {
        await this.persistence.flush(shutdown ? this.config.shutdownFlushMs : Infinity);
        if (!shutdown && this.config.persist.compactEnabled && this.persistence.rowsSince > 0) await this.persistence.compactSafely();
      } catch (err) {
        this.log.error('room closed with unflushed data', { boardId: this.boardId, err });
      } finally {
        this._dispose();
        this.state = 'closed';
        this.registry.forget(this);
      }
    })();
    return this.closed;
  }

  /** Drop everything WITHOUT flushing (simulates a process crash; used by tests only). */
  abandon() {
    this.state = 'closed';
    this._dispose();
  }
}
