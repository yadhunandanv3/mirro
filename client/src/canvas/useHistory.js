import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { HistoryManager } from '../realtime/history.js';

const EMPTY = Object.freeze({ canUndo: false, canRedo: false, undoDepth: 0, redoDepth: 0 });
const never = () => () => {};

/**
 * The per-user undo history of the open document. A new HistoryManager exists for every Y.Doc (so a document replacement after a
 * rejected update starts a clean history), and it is emptied whenever the user may no longer write.
 */
export function useHistory(doc, canWrite) {
  const history = useMemo(() => (doc ? new HistoryManager(doc) : null), [doc]);
  useEffect(() => () => history?.destroy(), [history]);
  useEffect(() => {
    if (!canWrite) history?.clear();
  }, [canWrite, history]);
  const state = useSyncExternalStore(history ? history.subscribe : never, history ? history.getSnapshot : () => EMPTY);
  return { history, ...state };
}
