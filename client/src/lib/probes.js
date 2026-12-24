import { WS_MSG } from '@mirro/shared/protocol';

/**
 * Call GET /api/health on the Express API.
 * Returns { reachable, httpStatus?, body?, latencyMs, error? }. Never throws.
 */
export async function fetchHealth(apiUrl, timeoutMs = 4000) {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  try {
    const res = await fetch(`${apiUrl}/api/health`, { signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { reachable: true, httpStatus: res.status, body, latencyMs: elapsed() };
  } catch (err) {
    return { reachable: false, latencyMs: elapsed(), error: err?.name === 'TimeoutError' ? 'timeout' : 'network' };
  }
}

/**
 * Open a real WebSocket to the realtime service, send dev.ping and wait for the matching dev.pong.
 * Returns { status: 'up'|'down', latencyMs, error? }. Never throws.
 */
export function probeWebSocket(wsUrl, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const started = performance.now();
    const nonce = Math.random().toString(36).slice(2, 10);
    let settled = false;
    let socket;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket?.close(1000);
      } catch {
        // already closed
      }
      resolve({ latencyMs: Math.round(performance.now() - started), ...result });
    };

    const timer = setTimeout(() => finish({ status: 'down', error: 'timeout' }), timeoutMs);
    try {
      socket = new WebSocket(wsUrl);
    } catch {
      finish({ status: 'down', error: 'invalid_url' });
      return;
    }
    socket.onopen = () => socket.send(JSON.stringify({ t: WS_MSG.DEV_PING, nonce }));
    socket.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data);
        if (message.t === WS_MSG.DEV_PONG && message.nonce === nonce) finish({ status: 'up' });
        else if (message.t === WS_MSG.ERROR) finish({ status: 'down', error: message.code });
      } catch {
        finish({ status: 'down', error: 'bad_response' });
      }
    };
    socket.onerror = () => finish({ status: 'down', error: 'connection_failed' });
    socket.onclose = () => finish({ status: 'down', error: 'closed' });
  });
}
