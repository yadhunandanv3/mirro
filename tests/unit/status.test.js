import { describe, expect, it } from 'vitest';
import { STATE, deriveCards } from '../../client/src/lib/status.js';

const up = { status: 'up', latencyMs: 4 };
const healthy = {
  reachable: true,
  httpStatus: 200,
  latencyMs: 12,
  body: {
    version: '0.1.0',
    checks: {
      database: up,
      realtime: up,
      worker: { status: 'up', latencyMs: 3, ai: { provider: 'gemini', configured: true, missing: [] } },
    },
  },
};
const byId = (cards, id) => cards.find((c) => c.id === id);

describe('deriveCards', () => {
  it('shows every service as checking before the first result', () => {
    for (const card of deriveCards({ api: null, ws: null })) expect(card.state).toBe(STATE.CHECKING);
  });

  it('shows all services up only when real probes say so', () => {
    const cards = deriveCards({ api: healthy, ws: { status: 'up', latencyMs: 5 } });
    expect(cards.map((c) => c.state)).toEqual([STATE.UP, STATE.UP, STATE.UP, STATE.UP]);
  });

  it('marks the API down and the dependent cards unknown when the API is unreachable', () => {
    const cards = deriveCards({ api: { reachable: false, error: 'network', latencyMs: 1 }, ws: { status: 'up', latencyMs: 5 } });
    expect(byId(cards, 'express').state).toBe(STATE.DOWN);
    expect(byId(cards, 'mysql').state).toBe(STATE.UNKNOWN);
    expect(byId(cards, 'worker').state).toBe(STATE.UNKNOWN);
    expect(byId(cards, 'realtime').state).toBe(STATE.UP);
  });

  it('flags a database that is not configured', () => {
    const api = { ...healthy, body: { ...healthy.body, checks: { ...healthy.body.checks, database: { status: 'down', error: 'NOT_CONFIGURED' } } } };
    const card = byId(deriveCards({ api, ws: null }), 'mysql');
    expect(card.state).toBe(STATE.DOWN);
    expect(card.detail).toMatch(/DB_USER/);
  });

  it('degrades realtime when only one of HTTP and WebSocket works', () => {
    const wsDown = { status: 'down', error: 'timeout' };
    expect(byId(deriveCards({ api: healthy, ws: wsDown }), 'realtime').state).toBe(STATE.DEGRADED);
    const api = { ...healthy, body: { ...healthy.body, checks: { ...healthy.body.checks, realtime: { status: 'down' } } } };
    expect(byId(deriveCards({ api, ws: { status: 'up', latencyMs: 2 } }), 'realtime').state).toBe(STATE.DEGRADED);
    expect(byId(deriveCards({ api, ws: wsDown }), 'realtime').state).toBe(STATE.DOWN);
  });

  it('shows the worker as degraded when AI is not configured and names what is missing', () => {
    const worker = { status: 'up', latencyMs: 2, ai: { provider: 'gemini', configured: false, missing: ['GEMINI_API_KEY'] } };
    const api = { ...healthy, body: { ...healthy.body, checks: { ...healthy.body.checks, worker } } };
    const card = byId(deriveCards({ api, ws: null }), 'worker');
    expect(card.state).toBe(STATE.DEGRADED);
    expect(card.detail).toContain('GEMINI_API_KEY');
  });

  it('marks the worker down when it cannot be reached', () => {
    const api = { ...healthy, body: { ...healthy.body, checks: { ...healthy.body.checks, worker: { status: 'down', error: 'ECONNREFUSED' } } } };
    expect(byId(deriveCards({ api, ws: null }), 'worker').state).toBe(STATE.DOWN);
  });
});
