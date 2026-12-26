import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchThreads } from './commentsApi.js';

const FAST = 4000; // the panel is open: about every 4 s
const SLOW = 15000; // only the markers need the data

/**
 * Light polling of a board's comment threads (no WebSocket, and never the board itself). Rules: one request at a time, paused while
 * the tab is hidden, a fresh read when the window gets focus or the network returns, bounded back-off after failures, and the
 * timer is cleared on unmount (React StrictMode mounts twice in development: the effect cleans up after itself, so there is one timer).
 */
export function useComments(boardId, { enabled, fast }) {
  const [state, setState] = useState({ threads: [], users: {}, counts: { open: 0, resolved: 0 }, truncated: false, loaded: false, error: null, offline: false, boardId: null });
  const timer = useRef(null);
  const inflight = useRef(null);
  const failures = useRef(0);
  const alive = useRef(false);
  const fastRef = useRef(fast);
  fastRef.current = fast;
  const boardRef = useRef(boardId); // the board this hook is CURRENTLY for: a late answer about another board is ignored
  boardRef.current = boardId;

  const refresh = useCallback(async () => {
    if (inflight.current) return inflight.current; // never two requests at once
    const ctl = new AbortController();
    const run = (async () => {
      try {
        const data = await fetchThreads(boardId, ctl.signal);
        failures.current = 0;
        if (alive.current && boardRef.current === boardId) setState({ ...data, boardId, loaded: true, error: null, offline: false });
      } catch (err) {
        if (err?.name === 'AbortError') return;
        failures.current++;
        if (alive.current && boardRef.current === boardId) setState((s) => ({ ...s, boardId, loaded: true, error: err?.status === 403 ? 'forbidden' : 'unreachable', offline: err?.code === 'network_error' }));
      } finally {
        if (inflight.current === run) inflight.current = null; // a newer request (another board) keeps its own marker
      }
    })();
    inflight.current = run;
    run.abort = () => ctl.abort();
    return run;
  }, [boardId]);

  useEffect(() => {
    if (!enabled) return undefined;
    alive.current = true;
    let stopped = false;
    const schedule = () => {
      clearTimeout(timer.current);
      if (stopped) return;
      const base = fastRef.current ? FAST : SLOW;
      const delay = Math.min(base * 2 ** Math.min(failures.current, 3), 60000); // bounded back-off while the server is unhappy
      timer.current = setTimeout(async () => {
        if (!document.hidden) await refresh();
        schedule();
      }, delay);
    };
    void refresh().then(schedule);
    const onVisible = () => {
      if (!document.hidden) void refresh();
    };
    const onOnline = () => {
      failures.current = 0;
      void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    window.addEventListener('online', onOnline);
    return () => {
      stopped = true;
      alive.current = false;
      inflight.current?.abort?.(); // switching boards: the old board's request is cancelled, and a new one may start at once
      inflight.current = null;
      clearTimeout(timer.current);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('online', onOnline);
    };
  }, [boardId, enabled, refresh]);

  return { ...state, refresh };
}
