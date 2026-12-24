/**
 * Bounded exponential backoff with jitter. attempt 1 -> about base, 2 -> about 2x base, ... never more than `max`.
 * A server-provided Retry-After wins when it is longer (but is itself capped by `max`).
 * `random` is injectable so tests are deterministic.
 */
export function backoffMs(attempt, { base, max, retryAfterMs = null, random = Math.random }) {
  const exp = Math.min(max, base * 2 ** Math.max(0, attempt - 1));
  const jittered = exp * (0.75 + random() * 0.5);
  return Math.min(max, Math.max(jittered, retryAfterMs ?? 0));
}
