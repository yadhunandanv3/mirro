import { errorCode } from '@mirro/shared/db';

/**
 * Probe another Mirro service's GET /health. Returns a small, non-sensitive summary:
 * { status: 'up'|'degraded'|'down', latencyMs, httpStatus?, error?, ...pick(body) }.
 * Hostnames, URLs and response headers are never included.
 */
export async function probeHttpHealth(baseUrl, { timeoutMs = 1500, pick } = {}) {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  try {
    const res = await fetch(new URL('/health', baseUrl), {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: 'application/json' },
    });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return {
      status: res.ok ? 'up' : 'degraded',
      latencyMs: elapsed(),
      httpStatus: res.status,
      ...(pick && body ? pick(body) : {}),
    };
  } catch (err) {
    return { status: 'down', latencyMs: elapsed(), error: errorCode(err) };
  }
}

export const pickRealtime = (body) => ({ connections: Number(body.connections ?? 0), devEcho: Boolean(body.devEcho) });

export const pickWorker = (body) => ({
  ai: body.ai
    ? {
        provider: String(body.ai.provider ?? ''),
        configured: Boolean(body.ai.configured),
        missing: Array.isArray(body.ai.missing) ? body.ai.missing.map(String) : [],
      }
    : undefined,
});
