const REDACT_KEY = /pass(word)?|secret|token|authorization|cookie|api[-_]?key|credential/i;
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function serializeError(err) {
  return { name: err.name, message: err.message, code: err.code, stack: err.stack };
}

/** Return a copy of `value` where any property whose name looks sensitive is replaced by "[redacted]". */
export function redact(value, depth = 0) {
  if (value instanceof Error) return serializeError(value);
  if (value === null || typeof value !== 'object' || depth > 4) return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    out[key] = REDACT_KEY.test(key) ? '[redacted]' : redact(val, depth + 1);
  }
  return out;
}

/**
 * Minimal JSON-lines logger with automatic redaction of sensitive keys.
 * @param {{service: string, level?: string, silent?: boolean, sink?: Pick<Console,'log'|'error'>}} options
 */
export function createLogger({ service, level = 'info', silent = false, sink = console } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const write = (lvl, msg, fields) => {
    if (silent || LEVELS[lvl] < threshold) return;
    const line = JSON.stringify({ ts: new Date().toISOString(), level: lvl, service, msg, ...redact(fields ?? {}) });
    (lvl === 'error' || lvl === 'warn' ? sink.error : sink.log)(line);
  };
  return {
    debug: (msg, fields) => write('debug', msg, fields),
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
  };
}
