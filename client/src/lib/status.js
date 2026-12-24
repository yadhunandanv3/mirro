// Pure functions that turn raw probe results into what the status page shows. No React, no network.

export const STATE = Object.freeze({
  CHECKING: 'checking',
  UP: 'up',
  DEGRADED: 'degraded',
  DOWN: 'down',
  UNKNOWN: 'unknown',
});

const ms = (n) => (typeof n === 'number' ? `${n} ms` : '');

function expressCard(api) {
  if (!api) return { state: STATE.CHECKING, detail: 'Checking…' };
  if (!api.reachable) {
    return { state: STATE.DOWN, detail: api.error === 'timeout' ? 'No response (timed out)' : 'Cannot reach the API' };
  }
  const version = api.body?.version ? `v${api.body.version} · ` : '';
  return { state: STATE.UP, detail: `${version}${ms(api.latencyMs)}` };
}

function mysqlCard(api) {
  if (!api) return { state: STATE.CHECKING, detail: 'Checking…' };
  if (!api.reachable) return { state: STATE.UNKNOWN, detail: 'Unknown: the API is unreachable' };
  const db = api.body?.checks?.database;
  if (!db) return { state: STATE.UNKNOWN, detail: 'The API did not report database status' };
  if (db.status === 'up') return { state: STATE.UP, detail: `Connected · ${ms(db.latencyMs)}` };
  if (db.error === 'NOT_CONFIGURED') return { state: STATE.DOWN, detail: 'Not configured: set DB_USER / DB_PASSWORD in .env' };
  return { state: STATE.DOWN, detail: `Unreachable (${db.error ?? 'unknown error'})` };
}

function realtimeCard(api, ws) {
  if (!api && !ws) return { state: STATE.CHECKING, detail: 'Checking…' };
  const httpCheck = api?.reachable ? api.body?.checks?.realtime : undefined;
  const httpUp = httpCheck?.status === 'up';
  const wsUp = ws?.status === 'up';
  const parts = [];
  if (httpCheck) parts.push(`HTTP ${httpCheck.status}`);
  if (ws) parts.push(wsUp ? `WebSocket ok · ${ms(ws.latencyMs)}` : `WebSocket failed (${ws.error ?? 'error'})`);
  const detail = parts.join(' · ') || 'Checking…';
  if (wsUp && (httpUp || !api?.reachable)) return { state: STATE.UP, detail };
  if (wsUp || httpUp) return { state: STATE.DEGRADED, detail };
  return { state: STATE.DOWN, detail: detail || 'Cannot reach the realtime server' };
}

function workerCard(api) {
  if (!api) return { state: STATE.CHECKING, detail: 'Checking…' };
  if (!api.reachable) return { state: STATE.UNKNOWN, detail: 'Unknown: the API is unreachable' };
  const worker = api.body?.checks?.worker;
  if (!worker) return { state: STATE.UNKNOWN, detail: 'The API did not report worker status' };
  if (worker.status === 'down') return { state: STATE.DOWN, detail: `Not running (${worker.error ?? 'unreachable'})` };
  if (worker.ai && !worker.ai.configured) {
    return { state: STATE.DEGRADED, detail: `Running · AI not configured (missing ${worker.ai.missing.join(', ')})` };
  }
  return {
    state: worker.status === 'up' ? STATE.UP : STATE.DEGRADED,
    detail: `Running · ${worker.ai ? `AI ${worker.ai.provider} configured` : 'AI status unknown'} · ${ms(worker.latencyMs)}`,
  };
}

/** @returns {{id: string, title: string, state: string, detail: string}[]} */
export function deriveCards({ api, ws }) {
  return [
    { id: 'express', title: 'Express API', ...expressCard(api) },
    { id: 'mysql', title: 'MySQL database', ...mysqlCard(api) },
    { id: 'realtime', title: 'Realtime server', ...realtimeCard(api, ws) },
    { id: 'worker', title: 'AI worker', ...workerCard(api) },
  ];
}
