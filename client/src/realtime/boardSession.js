import * as Y from 'yjs';
import { MirroProvider } from './MirroProvider.js';

/**
 * Everything the browser needs for ONE open board: the local Y.Doc, its IndexedDB persistence, the durable outbox and the
 * MirroProvider. It also performs the RESET that follows a rejected local change: when the server refuses part of what this
 * browser did (permission revoked, invalid data), the local document contains changes that will never be accepted, and
 * because Yjs numbers every change per client, everything that was written after it can never reach the server either.
 * The only safe recovery is a fresh document (and a new Yjs client id) rebuilt from the server. The refused changes stay in
 * the outbox as `rejected` so they are not silently destroyed.
 *
 * Snapshot (for useSyncExternalStore): { generation, doc, provider, localReady, resetting }
 */
export class BoardSession {
  constructor({ boardId, userId, role, url, getToken, createOutbox, createPersistence, WebSocketImpl, providerOptions = {}, onResetCompleted }) {
    this.boardId = boardId;
    this.userId = userId;
    this.role = role;
    this.url = url;
    this.getToken = getToken;
    this.createPersistence = createPersistence;
    this.WebSocketImpl = WebSocketImpl;
    this.providerOptions = providerOptions;
    this.onResetCompleted = onResetCompleted;
    this.outbox = createOutbox();
    this._listeners = new Set();
    this._snapshot = { generation: 0, doc: null, provider: null, localReady: false, resetting: false };
    this._destroyed = false;
    this._current = null;
    this.subscribe = this.subscribe.bind(this);
    this.getSnapshot = this.getSnapshot.bind(this);
    this.starting = this._build();
  }

  subscribe(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  getSnapshot() {
    return this._snapshot;
  }

  _publish(patch) {
    this._snapshot = { ...this._snapshot, ...patch };
    for (const l of [...this._listeners]) l();
  }

  async _build() {
    const doc = new Y.Doc();
    const persistence = this.createPersistence(doc);
    await persistence.whenSynced; // cached content of THIS user and board is in the document now
    if (this._destroyed) {
      await persistence.destroy?.();
      doc.destroy();
      return;
    }
    const provider = new MirroProvider({
      boardId: this.boardId,
      url: this.url,
      doc,
      outbox: this.outbox,
      role: this.role,
      getToken: this.getToken,
      ignoreOrigins: [persistence],
      WebSocketImpl: this.WebSocketImpl,
      ...this.providerOptions,
    });
    await provider.init();
    if (this._destroyed) {
      await provider.destroy();
      await persistence.destroy?.();
      doc.destroy();
      return;
    }
    this._current = { doc, persistence, provider };
    provider.on('reset-required', () => void this._reset(provider));
    this._publish({ generation: this._snapshot.generation + 1, doc, provider, localReady: true, resetting: false });
    provider.connect();
  }

  async _reset(provider) {
    if (this._destroyed || this._current?.provider !== provider) return;
    const old = this._current;
    this._current = null;
    this._publish({ resetting: true, localReady: false });
    await old.provider.destroy();
    await (old.persistence.clearData?.() ?? old.persistence.destroy?.());
    old.doc.destroy();
    if (this._destroyed) return;
    await this._build();
    this.onResetCompleted?.();
  }

  async destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    await this.starting.catch(() => {});
    const cur = this._current;
    this._current = null;
    this._listeners.clear();
    if (cur) {
      await cur.provider.destroy();
      await cur.persistence.destroy?.();
      cur.doc.destroy();
    }
    this.outbox.close?.();
  }
}
