import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

/** Token helpers shared by every service that must verify a Mirro access token. Node-only. */

export class TokenError extends Error {
  /** @param {'token_expired'|'invalid_token'} code */
  constructor(code, message) {
    super(message);
    this.name = 'TokenError';
    this.code = code;
  }
}

/** Sign a short-lived access token. `sid` is the auth_sessions id (omitted for evaluation tokens). */
export function signAccessToken({ secret, userId, kind = 'user', sid, ttlSeconds, now = Math.floor(Date.now() / 1000) }) {
  const payload = { kind, iat: now, exp: now + ttlSeconds };
  if (sid) payload.sid = sid;
  return jwt.sign(payload, secret, { algorithm: 'HS256', subject: userId, noTimestamp: true });
}

/** Verify signature (HS256 only) and expiry. Returns { userId, kind, sid, exp }. */
export function verifyAccessToken(secret, token) {
  try {
    const p = jwt.verify(token, secret, { algorithms: ['HS256'] });
    if (!p.sub || typeof p.sub !== 'string') throw new TokenError('invalid_token', 'Token has no subject');
    return { userId: p.sub, kind: p.kind ?? 'user', sid: p.sid ?? null, exp: p.exp };
  } catch (err) {
    if (err instanceof TokenError) throw err;
    if (err?.name === 'TokenExpiredError') throw new TokenError('token_expired', 'Access token expired');
    throw new TokenError('invalid_token', 'Invalid access token');
  }
}

/** SHA-256 hex digest. Used to store refresh tokens and share-link tokens. */
export const hashToken = (token) => crypto.createHash('sha256').update(token, 'utf8').digest('hex');

/** 256 bits of randomness as base64url. */
export const generateOpaqueToken = () => crypto.randomBytes(32).toString('base64url');

/** Constant-time string comparison. */
export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
