import { listObjects } from '@mirro/shared/doc';
import { useCanvasStore } from '../canvas/canvasStore.js';

/**
 * Read-only inspection hooks for the automated browser tests. Present ONLY when the client is built or served with
 * VITE_E2E_HELPERS=true (the Playwright environment sets it); a normal build contains no `window.__mirro`. Nothing here
 * changes the board: tests drive the real UI and only READ state to verify it.
 */
export const E2E_ENABLED = import.meta.env.VITE_E2E_HELPERS === 'true';

export function installSocketCounter() {
  if (!E2E_ENABLED || window.__mirro?.sockets) return;
  const Native = window.WebSocket;
  const sockets = { created: 0, open: 0, urls: [] };
  window.WebSocket = class extends Native {
    constructor(...args) {
      super(...args);
      sockets.created++;
      sockets.urls.push(String(args[0]));
      let counted = false;
      this.addEventListener('open', () => {
        counted = true;
        sockets.open++;
      });
      this.addEventListener('close', () => {
        if (counted) sockets.open--;
      });
    }
  };
  window.__mirro = { ...(window.__mirro ?? {}), sockets };
}

/** The canvas reports how many objects it actually mounts (viewport culling), so benchmarks can compare it with the total. */
export function reportMounted(n) {
  if (E2E_ENABLED) window.__mirroMounted = n;
}

export function installE2EBoard({ session, view, provider, boardId, history, presence }) {
  if (!E2E_ENABLED || !session) return undefined;
  window.__mirro = {
    ...(window.__mirro ?? {}),
    // Cheap probe for benchmarks: board() serialises every object, which would itself slow a large board down while polled.
    quick: () => ({ count: session.getSnapshot().doc?.getMap('objects').size ?? 0, synced: provider?.getStatus().synced ?? false, mounted: window.__mirroMounted ?? 0, save: provider ? provider.getStatus().pending : null }),
    // read-only view of what presence currently knows (world coordinates of remote cursors, who selected what)
    presence: () => {
      if (!presence) return null;
      const snap = presence.getSnapshot();
      return { users: snap.users.map((u) => ({ ...u })), cursors: presence.current().map((c) => ({ ...c })), selections: Object.fromEntries([...snap.selections].map(([id, people]) => [id, people.map((p) => p.name)])) };
    },
    board: () => ({
      boardId,
      generation: session.getSnapshot().generation,
      objects: session.getSnapshot().doc ? listObjects(session.getSnapshot().doc) : [],
      status: provider ? { ...provider.getStatus() } : null,
      viewport: { ...useCanvasStore.getState().viewport },
      selectedIds: [...useCanvasStore.getState().selectedIds],
      tool: useCanvasStore.getState().tool,
      renderedObjects: view?.getIds().length ?? 0,
      mountedObjects: window.__mirroMounted ?? view?.getIds().length ?? 0,
      history: history ? { ...history.getSnapshot(), undoLabel: history.peekUndoLabel(), redoLabel: history.peekRedoLabel() } : null,
      listeners: { update: session.getSnapshot().doc?._observers?.get('update')?.size ?? 0 },
    }),
  };
  return () => {
    if (window.__mirro) delete window.__mirro.board;
  };
}
