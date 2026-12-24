/**
 * The worker's only way to read or change a board: the realtime service's internal HTTP API (X-Internal-Secret, and the
 * requesting user as X-Actor-User-Id; realtime re-checks that user's role in MySQL on every call). The worker never opens a
 * Y.Doc and never writes board update rows.
 */
export class RealtimeError extends Error {
  constructor(status, code, message, { delivered = true } = {}) {
    super(message);
    this.name = 'RealtimeError';
    this.status = status;
    this.code = code;
    this.delivered = delivered;
  }

  get transient() {
    return this.status === 0 || this.status >= 500;
  }
}

export function createRealtimeClient({ baseUrl, secret, fetchImpl = globalThis.fetch, timeoutMs = 30_000 }) {
  const base = baseUrl.replace(/\/+$/, '');
  async function call(method, path, { actorUserId, body }) {
    if (!secret) throw new RealtimeError(0, 'not_configured', 'INTERNAL_SECRET is not configured for the worker');
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        headers: { 'x-internal-secret': secret, 'x-actor-user-id': actorUserId, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new RealtimeError(0, 'unreachable', `The realtime service did not answer (${err?.cause?.code ?? err?.name ?? 'error'})`);
    }
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (res.ok) return json;
    throw new RealtimeError(res.status, json?.error?.code ?? 'error', json?.error?.message ?? `The realtime service answered ${res.status}`);
  }
  const enc = encodeURIComponent;
  return {
    async listObjects({ boardId, actorUserId }) {
      return (await call('GET', `/internal/boards/${enc(boardId)}/objects`, { actorUserId })).objects;
    },
    apply({ boardId, actorUserId, body }) {
      return call('POST', `/internal/boards/${enc(boardId)}/ai/apply`, { actorUserId, body });
    },
  };
}
