import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';

const EVERY = 12000;

/**
 * Light polling of the signed-in user's notifications (one request at a time, none while the tab is hidden, a fresh read on focus
 * and when the network returns, bounded back-off on failures, one timer even under React StrictMode).
 */
export function useNotifications({ enabled = true } = {}) {
  const [state, setState] = useState({ notifications: [], unreadCount: 0, loaded: false, error: false, nextCursor: null });
  const inflight = useRef(null);
  const failures = useRef(0);
  const alive = useRef(false);
  const timer = useRef(null);

  const refresh = useCallback(async () => {
    if (inflight.current) return inflight.current;
    const run = (async () => {
      try {
        const data = await api('/api/notifications?limit=20');
        failures.current = 0;
        if (alive.current) setState({ notifications: data.notifications, unreadCount: data.unreadCount, nextCursor: data.nextCursor ?? null, loaded: true, error: false });
      } catch {
        failures.current++;
        if (alive.current) setState((s) => ({ ...s, loaded: true, error: true }));
      } finally {
        inflight.current = null;
      }
    })();
    inflight.current = run;
    return run;
  }, []);

  const markRead = useCallback(
    async (payload) => {
      try {
        const out = await api('/api/notifications/read', { method: 'POST', body: payload });
        setState((s) => ({
          ...s,
          unreadCount: out.unreadCount,
          notifications: s.notifications.map((n) => (payload.all || payload.ids?.includes(n.id) ? { ...n, read: true } : n)),
        }));
        return true;
      } catch {
        return false;
      }
    },
    [],
  );

  useEffect(() => {
    if (!enabled) return undefined;
    alive.current = true;
    let stopped = false;
    const schedule = () => {
      clearTimeout(timer.current);
      if (stopped) return;
      const delay = Math.min(EVERY * 2 ** Math.min(failures.current, 3), 90000);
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
      clearTimeout(timer.current);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('online', onOnline);
    };
  }, [enabled, refresh]);

  return { ...state, refresh, markRead };
}
