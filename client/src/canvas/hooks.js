import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { BoardView } from './boardView.js';

/** A BoardView for `doc`, created and destroyed with it (no copy of the board is kept anywhere else). */
export function useBoardView(doc) {
  const view = useMemo(() => (doc ? new BoardView(doc) : null), [doc]);
  useEffect(() => () => view?.destroy(), [view]);
  return view;
}

const NO_IDS = [];
const never = () => () => {};

export function useObjectIds(view) {
  return useSyncExternalStore(view ? view.subscribeIds : never, view ? view.getIds : () => NO_IDS);
}

/** One object's render data; re-renders only when THIS object changes. */
export function useObject(view, id) {
  return useSyncExternalStore(
    (fn) => view.subscribeObject(id, fn),
    () => view.get(id),
  );
}

export function useProviderStatus(provider) {
  return useSyncExternalStore(provider ? (fn) => provider.subscribe(fn) : never, provider ? () => provider.getStatus() : () => null);
}
