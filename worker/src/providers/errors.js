/**
 * Provider failures, mapped to the few kinds the job engine needs to decide on.
 *   rate_limited  HTTP 429 (retry after `retryAfterMs`, bounded)
 *   server        HTTP 5xx or a transient provider fault (retry, bounded)
 *   timeout       our request timeout fired (retry, bounded)
 *   network       no answer at all (retry, bounded)
 *   auth          401/403: the key is wrong or lacks access (never retried)
 *   client        any other 4xx, a blocked prompt, an unsupported schema (never retried)
 *   invalid       the answer was not valid structured output (never retried)
 *   unavailable   no key or model configured (never retried)
 *   quota         the application's own free-tier budget is used up (never retried today)
 */
export const RETRYABLE_KINDS = new Set(['rate_limited', 'server', 'timeout', 'network']);

export class ProviderError extends Error {
  constructor(kind, message, { status = null, retryAfterMs = null, usage = null, latencyMs = null } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.usage = usage;
    this.latencyMs = latencyMs; // time spent before the failure, so a timeout and a fast refusal can be told apart in the usage log
  }

  get retryable() {
    return RETRYABLE_KINDS.has(this.kind);
  }
}

/** Seconds (or an HTTP date) from a Retry-After value; null when absent or unusable. Bounded to ten minutes. */
export function parseRetryAfter(value, now = Date.now()) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (Number.isFinite(n)) return Math.min(Math.max(0, n) * 1000, 600_000);
  const t = Date.parse(String(value));
  return Number.isFinite(t) ? Math.min(Math.max(0, t - now), 600_000) : null;
}
