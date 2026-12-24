import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Run an async loader and track { data, error, loading }. Re-runs when `deps` change and exposes reload().
 * Out-of-order responses are ignored, so a slow older request can never overwrite a newer one.
 */
export function useAsync(loader, deps) {
  const [state, setState] = useState({ data: null, error: null, loading: true });
  const run = useRef(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const load = useCallback(loader, deps);

  const reload = useCallback(
    async ({ silent = false } = {}) => {
      const id = ++run.current;
      if (!silent) setState((s) => ({ ...s, loading: true, error: null }));
      try {
        const data = await load();
        if (id === run.current) setState({ data, error: null, loading: false });
      } catch (error) {
        if (id === run.current && error?.name !== 'AbortError') setState({ data: null, error, loading: false });
      }
    },
    [load],
  );

  useEffect(() => {
    const counter = run;
    reload();
    return () => {
      counter.current++; // invalidate any request still in flight when the component unmounts or deps change
    };
  }, [reload]);

  return { ...state, reload };
}
