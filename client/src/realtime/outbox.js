/**
 * The durable outbox: every local document change gets a numeric update id and a record here until the server confirms it is
 * committed to MySQL. Records survive page reloads (IndexedDB). Ids come from a persisted counter that is advanced in
 * blocks inside one IndexedDB transaction, so an id is never handed out twice, not after a reload and not between two tabs.
 *
 * Interface (both implementations):  reserveIds(count) -> first id, list(), put(entry), remove(ids), setStatus(ids, status),
 * clearRejected().   entry = { id, update: Uint8Array, status: 'pending' | 'rejected', createdAt }
 */
const DB_NAME = 'mirro-outbox';
const DB_VERSION = 2; // 2 adds the `meta` store (restore generation and the recovery copy)

const request = (req) =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

const done = (tx) =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
  });

function openDb(idb) {
  return new Promise((resolve, reject) => {
    const open = idb.open(DB_NAME, DB_VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains('entries')) {
        const entries = db.createObjectStore('entries', { keyPath: ['scope', 'id'] });
        entries.createIndex('scope', 'scope');
      }
      if (!db.objectStoreNames.contains('counters')) db.createObjectStore('counters', { keyPath: 'scope' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: ['scope', 'key'] });
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

export class IndexedDbOutbox {
  /** @param {string} scope `${userId}:${boardId}` */
  constructor(scope, { indexedDB: idb = globalThis.indexedDB } = {}) {
    this.scope = scope;
    this.idb = idb;
    this._db = null;
  }

  async _open() {
    this._db ??= openDb(this.idb);
    return this._db;
  }

  async reserveIds(count) {
    const db = await this._open();
    const tx = db.transaction('counters', 'readwrite');
    const store = tx.objectStore('counters');
    const row = await request(store.get(this.scope));
    const first = row?.next ?? 1;
    store.put({ scope: this.scope, next: first + count });
    await done(tx);
    return first;
  }

  /** Small per-board values that must survive a reload (restore generation, recovery copy). */
  async getMeta(key) {
    const db = await this._open();
    const tx = db.transaction('meta', 'readonly');
    const row = await request(tx.objectStore('meta').get([this.scope, key]));
    return row ? row.value : undefined;
  }

  async setMeta(key, value) {
    const db = await this._open();
    const tx = db.transaction('meta', 'readwrite');
    if (value === undefined) tx.objectStore('meta').delete([this.scope, key]);
    else tx.objectStore('meta').put({ scope: this.scope, key, value });
    await done(tx);
  }

  async list() {
    const db = await this._open();
    const tx = db.transaction('entries', 'readonly');
    const rows = await request(tx.objectStore('entries').index('scope').getAll(this.scope));
    return rows.sort((a, b) => a.id - b.id).map(({ id, update, status, createdAt }) => ({ id, update, status, createdAt }));
  }

  async put(entry) {
    const db = await this._open();
    const tx = db.transaction('entries', 'readwrite');
    tx.objectStore('entries').put({ scope: this.scope, ...entry });
    await done(tx);
  }

  async remove(ids) {
    if (!ids.length) return;
    const db = await this._open();
    const tx = db.transaction('entries', 'readwrite');
    for (const id of ids) tx.objectStore('entries').delete([this.scope, id]);
    await done(tx);
  }

  async setStatus(ids, status) {
    if (!ids.length) return;
    const db = await this._open();
    const tx = db.transaction('entries', 'readwrite');
    const store = tx.objectStore('entries');
    for (const id of ids) {
      const row = await request(store.get([this.scope, id]));
      if (row) store.put({ ...row, status });
    }
    await done(tx);
  }

  async clearRejected() {
    const rejected = (await this.list()).filter((e) => e.status === 'rejected').map((e) => e.id);
    await this.remove(rejected);
  }

  close() {
    this._db?.then((db) => db.close()).catch(() => {});
    this._db = null;
  }
}

/** Scopes (`userId:boardId`) of one user that still hold outbox entries; used by logout cleanup. */
export async function listOutboxScopes(userId, idb = globalThis.indexedDB) {
  const db = await openDb(idb);
  try {
    const tx = db.transaction('entries', 'readonly');
    const cursorRequest = tx.objectStore('entries').index('scope').openKeyCursor(IDBKeyRange.bound(`${userId}:`, `${userId}:\uffff`));
    const scopes = new Set();
    await new Promise((resolve, reject) => {
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) return resolve();
        scopes.add(cursor.key); // the index key is the scope string
        cursor.continue();
        return undefined;
      };
      cursorRequest.onerror = () => reject(cursorRequest.error);
    });
    return scopes;
  } finally {
    db.close();
  }
}

/** Same interface, in memory. Used by tests; pass the SAME instance to a new provider to simulate a page reload. */
export class MemoryOutbox {
  constructor() {
    this.rows = new Map();
    this.next = 1;
    this.meta = new Map();
  }

  async getMeta(key) {
    return this.meta.get(key);
  }

  async setMeta(key, value) {
    if (value === undefined) this.meta.delete(key);
    else this.meta.set(key, value);
  }

  async reserveIds(count) {
    const first = this.next;
    this.next += count;
    return first;
  }

  async list() {
    return [...this.rows.values()].sort((a, b) => a.id - b.id).map((e) => ({ ...e }));
  }

  async put(entry) {
    this.rows.set(entry.id, { ...entry });
  }

  async remove(ids) {
    for (const id of ids) this.rows.delete(id);
  }

  async setStatus(ids, status) {
    for (const id of ids) if (this.rows.has(id)) this.rows.get(id).status = status;
  }

  async clearRejected() {
    for (const [id, e] of this.rows) if (e.status === 'rejected') this.rows.delete(id);
  }

  close() {}
}
