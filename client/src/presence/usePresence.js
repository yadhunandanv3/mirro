import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { collectPresence, cursorClientsKey, selectionsKey, usersKey } from './presenceModel.js';

/**
 * A small external store over the provider's awareness. Awareness changes arrive many times a second while people move their
 * mouse; React is only told when something it RENDERS changed (who is online, who has a cursor, who selected what). Cursor
 * positions are read directly from `store.current()` by the cursor overlay's animation loop, outside React.
 */
export function createPresenceStore(provider, selfUserId) {
  const awareness = provider.awareness;
  const read = () => collectPresence(awareness.getStates(), { selfClientId: provider.doc.clientID, selfUserId });
  let current = read();
  let snapshot = { users: current.users, selections: current.selections, cursorClients: current.cursors.map(({ clientId, userId, name, color }) => ({ clientId, userId, name, color })) };
  let keys = { u: usersKey(current.users), s: selectionsKey(current.selections), c: cursorClientsKey(current.cursors) };
  const listeners = new Set();
  const positionListeners = new Set();
  const onChange = () => {
    current = read();
    for (const l of [...positionListeners]) l();
    const next = { u: usersKey(current.users), s: selectionsKey(current.selections), c: cursorClientsKey(current.cursors) };
    if (next.u === keys.u && next.s === keys.s && next.c === keys.c) return;
    keys = next;
    snapshot = { users: current.users, selections: current.selections, cursorClients: current.cursors.map(({ clientId, userId, name, color }) => ({ clientId, userId, name, color })) };
    for (const l of [...listeners]) l();
  };
  awareness.on('change', onChange);
  return {
    getSnapshot: () => snapshot,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    /** Latest cursor positions (world coordinates), for the animation loop. */
    current: () => current.cursors,
    onPositions(fn) {
      positionListeners.add(fn);
      return () => positionListeners.delete(fn);
    },
    destroy() {
      awareness.off('change', onChange);
      listeners.clear();
      positionListeners.clear();
    },
  };
}

const EMPTY = { users: [], selections: new Map(), cursorClients: [] };

export function usePresenceStore(provider, selfUserId) {
  const store = useMemo(() => (provider ? createPresenceStore(provider, selfUserId) : null), [provider, selfUserId]);
  useEffect(() => () => store?.destroy(), [store]);
  return store;
}

export function usePresenceSnapshot(store) {
  return useSyncExternalStore(store ? store.subscribe : () => () => {}, store ? store.getSnapshot : () => EMPTY);
}
