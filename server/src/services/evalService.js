import crypto from 'node:crypto';
import { signAccessToken } from '@mirro/shared/auth';
import { withTransaction } from '@mirro/shared/db';
import { colorFor } from '../repositories/users.js';

/** Evaluation accounts use this reserved, non-routable domain so they can never collide with (or be mistaken for) real people. */
export const EVAL_EMAIL_DOMAIN = 'eval.mirro.invalid';
const ROLES = ['owner', 'editor', 'commenter', 'viewer'];

/**
 * Evaluation provisioning (the company's POST /api/eval/session).
 * One call creates, in ONE database transaction: an isolated workspace owned by an evaluation user, four evaluation users
 * (owner, editor, commenter, viewer) with the matching workspace memberships, and one sandbox board (is_eval = 1).
 * Nothing is written when any statement fails. The users have no password; the only way in is the signed token returned here.
 */
export function createEvalService({ db, config }) {
  return {
    async createSession() {
      const tag = crypto.randomBytes(6).toString('hex');
      const workspaceId = crypto.randomUUID();
      const boardId = crypto.randomUUID();
      const users = Object.fromEntries(ROLES.map((role) => [role, crypto.randomUUID()]));

      await withTransaction(db, async (conn) => {
        for (const role of ROLES) {
          const id = users[role];
          await conn.execute("INSERT INTO users (id, email, display_name, password_hash, kind, color) VALUES (?, ?, ?, NULL, 'eval', ?)", [
            id,
            `eval-${role}-${tag}@${EVAL_EMAIL_DOMAIN}`,
            `Eval ${role}`,
            colorFor(id),
          ]);
        }
        await conn.execute('INSERT INTO workspaces (id, name, owner_id) VALUES (?, ?, ?)', [workspaceId, `Evaluation sandbox ${tag}`, users.owner]);
        for (const role of ROLES) await conn.execute('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)', [workspaceId, users[role], role]);
        await conn.execute('INSERT INTO boards (id, workspace_id, title, created_by, is_eval) VALUES (?, ?, ?, ?, 1)', [boardId, workspaceId, 'Evaluation board', users.owner]);
      });

      const token = (role) => signAccessToken({ secret: config.jwtSecret, userId: users[role], kind: 'eval', ttlSeconds: config.evalTokenTtlSeconds });
      // Exactly the five keys of the company contract.
      return {
        board_id: boardId,
        owner_token: token('owner'),
        editor_token: token('editor'),
        commenter_token: token('commenter'),
        viewer_token: token('viewer'),
      };
    },
  };
}
