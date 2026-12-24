import { randomUUID } from 'node:crypto';
import { AppError, notFound } from '@mirro/shared/errors';

export const newId = () => randomUUID();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value) => typeof value === 'string' && UUID.test(value);

/** Path ids that are not UUIDs can never exist, so answer 404 without touching the database. */
export function uuidParam(req, name) {
  const value = req.params[name];
  if (!isUuid(value)) throw notFound();
  return value;
}

/** Parse cookies from the Cookie header (no dependency needed for one cookie). */
export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    if (key && !(key in out)) {
      try {
        out[key] = decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        // ignore malformed cookie values
      }
    }
  }
  return out;
}

/** Parse `value` with a Zod schema. A failure becomes the standard 400 validation envelope. */
export const parse = (schema, value) => schema.parse(value ?? {});

export const apiError = (status, code, message, details) => new AppError(status, code, message, details);

/** Escape LIKE wildcards so user search text is matched literally. */
export const escapeLike = (text) => text.replace(/[\\%_]/g, (c) => `\\${c}`);

/** A safe integer for inlining into LIMIT (prepared statements reject numeric LIMIT parameters). */
export const safeLimit = (n, fallback = 50, max = 200) => {
  const v = Number.parseInt(n, 10);
  return Number.isInteger(v) && v > 0 ? Math.min(v, max) : fallback;
};
