/**
 * Yjs transaction origins used by the browser. The provider decides what to send to the server purely from the origin of a
 * document update, so every write path must pass one of these (or a localOrigin()).
 *
 *   REMOTE_ORIGIN    updates that the provider applies from the server       -> never sent back
 *   HYDRATE          updates replayed from IndexedDB (the persistence object) -> never sent, never queued
 *   RECOVERY_ORIGIN  reserved for restoring rejected local work              -> never sent automatically
 *   localOrigin(...) everything the user does                                -> queued in the outbox and sent
 *
 * A localOrigin carries an `action` and a `group` id. All writes of one gesture (a whole drag, one text-editing session)
 * share the group, so Phase 4's per-user undo/redo can treat them as ONE logical action (Y.UndoManager trackedOrigins +
 * captureTransaction, or a stack keyed by `group`).
 */
export const REMOTE_ORIGIN = Object.freeze({ type: 'remote' });
export const RECOVERY_ORIGIN = Object.freeze({ type: 'recovery' });

let groupCounter = 0;
export const newGroup = () => `g${Date.now().toString(36)}-${(groupCounter++).toString(36)}`;

/**
 * The class of every user-made transaction origin. Y.UndoManager is told to track THIS CLASS (not individual origins), so exactly
 * the user's own edits are undoable and nothing else: remote updates, REST changes, IndexedDB hydration, reconnect syncs and
 * recovery all use other origins and are never recorded.
 */
export class LocalOrigin {
  constructor(action, group) {
    this.type = 'local';
    this.action = action;
    this.group = group;
    Object.freeze(this);
  }
}

export function localOrigin(action, group = newGroup()) {
  return new LocalOrigin(action, group);
}

export const isLocalOrigin = (origin) => origin === null || origin === undefined || origin?.type === 'local' || (typeof origin !== 'object' && typeof origin !== 'function');
