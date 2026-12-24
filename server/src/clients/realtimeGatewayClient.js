import { AppError } from '@mirro/shared/errors';

/**
 * The Express side of the internal board gateway (realtime/src/internal). The public evaluation routes call this; it forwards
 * the ALREADY AUTHENTICATED actor, and the realtime service re-checks that actor's role in MySQL.
 *
 * Retry policy: reads may be retried once. A write is retried only when the connection was refused (the request provably never
 * reached the service), and then with the SAME object id, so it can never create a duplicate. A timeout or a reset after the
 * request was sent is an ambiguous outcome: it is reported honestly (503 outcome_unknown) and never retried.
 */
const NOT_DELIVERED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

export function createRealtimeGatewayClient({ config, fetchImpl = globalThis.fetch, timeoutMs = 15_000 }) {
  const base = config.realtimeUrl.replace(/\/+$/, '');

  async function call(method, path, { actorUserId, body, retryable }) {
    if (!config.internalSecret) throw new AppError(503, 'service_unavailable', 'The realtime service is not configured');
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetchImpl(`${base}${path}`, {
          method,
          headers: { 'x-internal-secret': config.internalSecret, 'x-actor-user-id': actorUserId, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        const code = err?.cause?.code ?? err?.code;
        const delivered = !NOT_DELIVERED.has(code);
        if (attempt === 0 && (retryable || !delivered)) continue;
        if (!delivered) throw new AppError(503, 'realtime_unavailable', 'The realtime service is not reachable');
        if (method === 'GET') throw new AppError(503, 'realtime_unavailable', 'The realtime service did not answer in time');
        throw new AppError(503, 'outcome_unknown', 'The realtime service did not confirm the change; it may or may not have been saved', body?.id ? { id: body.id } : undefined);
      }
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      if (res.ok) return json;
      const e = json?.error;
      // Pass the gateway's verdict through (400, 403, 404, 409, 413 and its own 503s) in the public error envelope.
      throw new AppError(res.status >= 500 ? 503 : res.status, e?.code ?? 'service_unavailable', e?.message ?? 'The realtime service could not complete the request', e?.details);
    }
  }

  const enc = encodeURIComponent;
  return {
    async listObjects({ boardId, actorUserId, ids }) {
      const query = ids?.length ? `?ids=${ids.map(enc).join(',')}` : '';
      return (await call('GET', `/internal/boards/${enc(boardId)}/objects${query}`, { actorUserId, retryable: true })).objects;
    },
    // AI undo and redo are idempotent on the realtime side (a repeated request answers with the stored state), so a refused connection may be retried.
    // Saving a version is not idempotent (a retry could save a second copy), so it is never retried after the request may have been sent.
    createVersion({ boardId, actorUserId, name }) {
      return call('POST', `/internal/boards/${enc(boardId)}/versions`, { actorUserId, body: { name }, retryable: false });
    },
    restoreVersion({ boardId, versionId, actorUserId }) {
      return call('POST', `/internal/boards/${enc(boardId)}/versions/${enc(versionId)}/restore`, { actorUserId, body: {}, retryable: false });
    },
    aiUndo({ boardId, jobId, actorUserId }) {
      return call('POST', `/internal/boards/${enc(boardId)}/ai/jobs/${enc(jobId)}/undo`, { actorUserId, body: {}, retryable: false });
    },
    aiRedo({ boardId, jobId, actorUserId }) {
      return call('POST', `/internal/boards/${enc(boardId)}/ai/jobs/${enc(jobId)}/redo`, { actorUserId, body: {}, retryable: false });
    },
    async createObject({ boardId, actorUserId, id, body }) {
      const out = await call('POST', `/internal/boards/${enc(boardId)}/objects`, { actorUserId, body: { ...body, id }, retryable: false });
      return out.object;
    },
    async patchObject({ boardId, objectId, actorUserId, body }) {
      return (await call('PATCH', `/internal/boards/${enc(boardId)}/objects/${enc(objectId)}`, { actorUserId, body, retryable: false })).object;
    },
  };
}
