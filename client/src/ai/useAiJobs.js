import { useCallback, useEffect, useRef, useState } from 'react';
import { listAiJobs } from './aiApi.js';

export const isActiveJob = (j) => j && ['queued', 'running', 'applying'].includes(j.status);

/**
 * Bounded polling of a board's AI jobs. The interval depends on what is happening: every 1.2 s while a job is active, every
 * 6 s while the panel is open and idle, and not at all when nothing is active and the panel is closed. Polling pauses while
 * the tab is hidden and always stops on unmount. (There is no push channel for jobs; the board itself syncs over the socket.)
 */
export function useAiJobs(boardId, { enabled, panelOpen }) {
  const [state, setState] = useState({ jobs: [], quota: null, available: true, loaded: false, error: null });
  const stateRef = useRef(state);
  stateRef.current = state;
  const timer = useRef(null);
  const abort = useRef(null);
  const tick = useRef(null);

  const refresh = useCallback(async () => {
    abort.current?.abort();
    const ctl = new AbortController();
    abort.current = ctl;
    try {
      const data = await listAiJobs(boardId, ctl.signal);
      setState({ jobs: data.jobs, quota: data.quota, available: data.ai?.available !== false, loaded: true, error: null });
      return data.jobs;
    } catch (err) {
      if (err?.name === 'AbortError') return null;
      setState((s) => ({ ...s, loaded: true, error: err?.status === 403 ? 'forbidden' : 'unreachable' }));
      return null;
    }
  }, [boardId]);

  useEffect(() => {
    if (!enabled) return undefined;
    let stopped = false;
    const schedule = () => {
      if (stopped) return;
      const active = stateRef.current.jobs.some(isActiveJob);
      const ms = active ? 1200 : panelOpen ? 6000 : 0;
      clearTimeout(timer.current);
      if (ms) timer.current = setTimeout(tick.current, ms);
    };
    tick.current = async () => {
      if (stopped) return;
      if (!document.hidden) await refresh();
      schedule();
    };
    void refresh().then(schedule);
    const onVisible = () => {
      if (!document.hidden) void tick.current();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      clearTimeout(timer.current);
      abort.current?.abort();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [boardId, enabled, panelOpen, refresh]);

  /** Put a job we just created (or changed) into the list at once and make sure polling is running. */
  const track = useCallback(
    (j) => {
      setState((s) => ({ ...s, jobs: [j, ...s.jobs.filter((x) => x.id !== j.id)] }));
      clearTimeout(timer.current);
      timer.current = setTimeout(() => tick.current?.(), 600);
    },
    [],
  );

  return { ...state, refresh, track, active: state.jobs.find(isActiveJob) ?? null };
}
