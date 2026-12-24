import bcrypt from 'bcryptjs';
import { generateOpaqueToken, hashToken, signAccessToken } from '@mirro/shared/auth';
import { withTransaction } from '@mirro/shared/db';
import { AppError, unauthenticated } from '@mirro/shared/errors';
import { noopNotifier } from '../clients/realtimeNotifier.js';
import { newId } from '../lib/http.js';
import * as sessions from '../repositories/sessions.js';
import * as users from '../repositories/users.js';

/** Two tabs may refresh at the same moment. The old token is tolerated for this long after a rotation. */
export const REFRESH_GRACE_MS = 10_000;

// A real bcrypt hash of a random string, used to keep unknown-email logins as slow as known ones.
const DUMMY_HASH = bcrypt.hashSync('mirro-dummy-password-for-timing', 8);

export function createAuthService({ db, config, notifier = noopNotifier }) {
  const { accessTtlSeconds, refreshTtlSeconds, bcryptCost } = config.auth;

  const accessTokenFor = (user, sid) =>
    signAccessToken({ secret: config.jwtSecret, userId: user.id, kind: user.kind, sid, ttlSeconds: accessTtlSeconds });

  async function startSession(user, userAgent) {
    const sid = newId();
    const refreshToken = generateOpaqueToken();
    await sessions.insert(db, {
      id: sid,
      userId: user.id,
      tokenHash: hashToken(refreshToken),
      userAgent,
      expiresAt: new Date(Date.now() + refreshTtlSeconds * 1000),
    });
    return { sid, refreshToken };
  }

  const authResult = (user, sid, refreshToken) => ({
    user: users.toPublicUser(user),
    accessToken: accessTokenFor(user, sid),
    expiresIn: accessTtlSeconds,
    refreshToken,
  });

  return {
    /** Create the user, their personal workspace and the owner membership in ONE transaction. */
    async register({ name, email, password }, { userAgent } = {}) {
      if (await users.findByEmail(db, email)) throw new AppError(409, 'email_taken', 'An account with this email already exists');
      const passwordHash = await bcrypt.hash(password, bcryptCost);
      const userId = newId();
      const workspaceId = newId();
      const user = { id: userId, email, display_name: name, kind: 'user', color: users.colorFor(userId) };
      try {
        await withTransaction(db, async (conn) => {
          await users.insert(conn, { id: userId, email, name, passwordHash, color: user.color });
          await conn.execute('INSERT INTO workspaces (id, name, owner_id) VALUES (?, ?, ?)', [workspaceId, `${name}'s workspace`.slice(0, 120), userId]);
          await conn.execute("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'owner')", [workspaceId, userId]);
        });
      } catch (err) {
        if (err?.code === 'ER_DUP_ENTRY') throw new AppError(409, 'email_taken', 'An account with this email already exists');
        throw err;
      }
      const { sid, refreshToken } = await startSession(user, userAgent);
      return { ...authResult(user, sid, refreshToken), workspaceId };
    },

    async login({ email, password }, { userAgent } = {}) {
      const row = await users.findByEmail(db, email);
      const ok = await bcrypt.compare(password, row?.password_hash ?? DUMMY_HASH);
      if (!row || !row.password_hash || row.kind !== 'user' || !ok) {
        throw new AppError(401, 'invalid_credentials', 'Incorrect email or password');
      }
      const { sid, refreshToken } = await startSession(row, userAgent);
      return authResult(row, sid, refreshToken);
    },

    /**
     * Exchange the refresh cookie for a new access token and a rotated refresh token.
     * Returns { ..., refreshToken: null } when a concurrent refresh already rotated the cookie (grace window).
     */
    async refresh(presentedToken) {
      if (!presentedToken) throw unauthenticated('No session');
      const hash = hashToken(presentedToken);
      const session = await sessions.findByTokenHash(db, hash);
      if (!session || session.revoked_at || new Date(session.expires_at).getTime() <= Date.now()) {
        throw new AppError(401, 'invalid_session', 'Your session has expired. Please sign in again.');
      }
      const user = await users.findById(db, session.user_id);
      if (!user) throw new AppError(401, 'invalid_session', 'Your session has expired. Please sign in again.');

      if (session.token_hash === hash) {
        const next = generateOpaqueToken();
        const rotated = await sessions.rotate(db, {
          id: session.id,
          oldHash: hash,
          newHash: hashToken(next),
          expiresAt: new Date(Date.now() + refreshTtlSeconds * 1000),
        });
        if (rotated) return authResult(user, session.id, next);
        // Lost a race with another refresh: fall through to the grace handling below.
        return { ...authResult(user, session.id, null) };
      }

      // The presented token is the PREVIOUS one.
      const rotatedAt = session.rotated_at ? new Date(session.rotated_at).getTime() : 0;
      if (Date.now() - rotatedAt <= REFRESH_GRACE_MS) return authResult(user, session.id, null);
      await sessions.revoke(db, session.id); // an old token came back later: assume it was stolen
      void notifier.user(session.user_id); // end this session's live board connections at once
      throw new AppError(401, 'session_reused', 'Your session was ended for security. Please sign in again.');
    },

    /** Revoke the session behind a refresh token. Idempotent: an unknown token is simply ignored. */
    async logout(presentedToken) {
      if (!presentedToken) return;
      const session = await sessions.findByTokenHash(db, hashToken(presentedToken));
      if (!session) return;
      await sessions.revoke(db, session.id);
      // The realtime service checks each connection's own session, so only this session's WebSockets are closed.
      void notifier.user(session.user_id);
    },
  };
}
