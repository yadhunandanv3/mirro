/**
 * Comments (Phase 8), browser-safe. Mention tokens in a stored comment body look like  @[Display Name](user:<uuid>).
 * The server is the only place that decides which tokens are valid and what name they carry; the browser uses the same
 * parser to find tokens for highlighting and for the autocomplete.
 */
export const COMMENT_BODY_MAX = 2000;
export const MAX_MENTIONS = 10;
export const COMMENT_PAGE_DEFAULT = 50;
export const COMMENT_PAGE_MAX = 100;

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
// A fresh RegExp per call: a shared /g regexp keeps state between calls.
const tokenRe = () => new RegExp(`@\\[([^\\]\\[\\n]{1,80})\\]\\(user:(${UUID})\\)`, 'g');

/** Every well-formed token in `body`: [{ start, end, name, userId }], in order. Malformed tokens are simply not found. */
export function findMentions(body) {
  const out = [];
  if (typeof body !== 'string') return out;
  for (const m of body.matchAll(tokenRe())) out.push({ start: m.index, end: m.index + m[0].length, name: m[1], userId: m[2].toLowerCase() });
  return out;
}

/** The distinct mentioned user ids, first occurrence first, capped. */
export function mentionedIds(body, cap = MAX_MENTIONS) {
  return [...new Set(findMentions(body).map((m) => m.userId))].slice(0, cap);
}

/** Rebuild a body keeping only tokens `keep(userId)` returns a trusted name for (a string); every other token becomes plain "@Name" text. */
export function rewriteMentions(body, keep) {
  let out = '';
  let at = 0;
  for (const m of findMentions(body)) {
    out += body.slice(at, m.start);
    const trusted = keep(m.userId);
    out += typeof trusted === 'string' ? `@[${trusted.replace(/[[\]\n]/g, ' ').trim().slice(0, 80) || 'member'}](user:${m.userId})` : `@${m.name}`;
    at = m.end;
  }
  return out + body.slice(at);
}

/** Split a body into plain-text and mention parts for rendering: [{ text }, { mention: { userId, name } }, ...]. Never produces HTML. */
export function bodyParts(body) {
  const parts = [];
  let at = 0;
  for (const m of findMentions(body)) {
    if (m.start > at) parts.push({ text: body.slice(at, m.start) });
    parts.push({ mention: { userId: m.userId, name: m.name } });
    at = m.end;
  }
  if (at < body.length) parts.push({ text: body.slice(at) });
  return parts;
}

/** A plain-text version (mentions shown as @Name), used for notification excerpts. */
export const plainBody = (body, max = 140) => {
  const text = bodyParts(body ?? '')
    .map((p) => (p.mention ? `@${p.mention.name}` : p.text))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
