import { BoardSession } from './boardSession.js';

/**
 * One BoardSession per (user, board) no matter how many times React mounts the page. React StrictMode mounts, unmounts and
 * mounts again; releasing is delayed so the second mount re-acquires the SAME session and only one WebSocket is ever opened.
 */
const sessions = new Map();
const RELEASE_DELAY_MS = 150;

export function acquireSession(key, factory) {
  let entry = sessions.get(key);
  if (!entry) {
    entry = { session: factory(), refs: 0, timer: null };
    sessions.set(key, entry);
  }
  clearTimeout(entry.timer);
  entry.refs++;
  return {
    session: entry.session,
    release() {
      entry.refs--;
      if (entry.refs > 0) return;
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        if (entry.refs > 0 || sessions.get(key) !== entry) return;
        sessions.delete(key);
        void entry.session.destroy();
      }, RELEASE_DELAY_MS);
    },
  };
}

export const activeSessionCount = () => sessions.size;
export { BoardSession };
