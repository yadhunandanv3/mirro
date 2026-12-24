import { IndexeddbPersistence } from 'y-indexeddb';
import { IndexedDbOutbox, listOutboxScopes } from './outbox.js';

/**
 * Browser-side storage, scoped by the signed-in user AND the board, so one person's cached board can never appear in
 * another person's session on a shared computer.
 */
export const scopeOf = (userId, boardId) => `${userId}:${boardId}`;
export const docDbName = (scope) => `mirro:doc:${scope}`;

export const createOutbox = (scope) => new IndexedDbOutbox(scope);

/** Document persistence: replays the cached board into `doc` and stores every change (y-indexeddb). */
export function createPersistence(scope, doc) {
  return new IndexeddbPersistence(docDbName(scope), doc);
}

/**
 * Logout cleanup: delete the cached documents of this user, EXCEPT boards that still hold changes the server has not
 * confirmed (or refused). Those stay on the device, still scoped to this user, so signing back in restores them.
 * The update-id counters are never deleted (ids must not be reused).
 */
export async function clearUserCaches(userId) {
  try {
    if (!globalThis.indexedDB?.databases) return;
    const keep = await listOutboxScopes(userId);
    const prefix = `mirro:doc:${userId}:`;
    const dbs = await globalThis.indexedDB.databases();
    await Promise.all(
      dbs
        .filter((d) => d.name?.startsWith(prefix))
        .filter((d) => !keep.has(d.name.slice('mirro:doc:'.length)))
        .map(
          (d) =>
            new Promise((resolve) => {
              const req = globalThis.indexedDB.deleteDatabase(d.name);
              req.onsuccess = req.onerror = req.onblocked = () => resolve();
              setTimeout(resolve, 1500); // a still-open connection only delays the delete; never block logout on it
            }),
        ),
    );
  } catch {
    /* cleanup is best effort */
  }
}
