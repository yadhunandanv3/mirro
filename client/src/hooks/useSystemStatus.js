import { useCallback, useEffect, useRef, useState } from 'react';
import { API_URL, WS_URL } from '../lib/config.js';
import { fetchHealth, probeWebSocket } from '../lib/probes.js';

/** Poll the API health endpoint and test the realtime WebSocket. Results are real probe outcomes, never defaults. */
export function useSystemStatus(intervalMs = 5000) {
  const [state, setState] = useState({ api: null, ws: null, checkedAt: null, checking: true });
  const mounted = useRef(true);

  const check = useCallback(async () => {
    setState((s) => ({ ...s, checking: true }));
    const [api, ws] = await Promise.all([fetchHealth(API_URL), probeWebSocket(WS_URL)]);
    if (mounted.current) setState({ api, ws, checkedAt: new Date(), checking: false });
  }, []);

  useEffect(() => {
    mounted.current = true;
    check();
    const timer = setInterval(check, intervalMs);
    return () => {
      mounted.current = false;
      clearInterval(timer);
    };
  }, [check, intervalMs]);

  return { ...state, refresh: check };
}
