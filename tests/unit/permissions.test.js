import { describe, expect, it } from 'vitest';
import { resolveRole } from '@mirro/shared/access';
import { ACTION_MIN_ROLE, ROLES, can, hasRoleAtLeast } from '@mirro/shared/roles';
import { createRequireBoardRole } from '../../server/src/middleware/auth.js';

const { VIEWER, COMMENTER, EDITOR, OWNER } = ROLES;

// The complete expected matrix. Every action in ACTION_MIN_ROLE must appear here (checked below).
const MATRIX = {
  //                          viewer commenter editor owner
  'workspace.read': [true, true, true, true],
  'workspace.create_board': [false, false, true, true],
  'workspace.manage': [false, false, false, true],
  'board.read': [true, true, true, true],
  'presence.view': [true, true, true, true],
  'object.read': [true, true, true, true],
  'comment.read': [true, true, true, true],
  'version.read': [true, true, true, true],
  'object.write': [false, false, true, true],
  'board.rename': [false, false, true, true],
  'comment.create': [false, true, true, true],
  'comment.resolve': [false, false, true, true],
  'comment.moderate': [false, false, false, true],
  'ai.run': [false, false, true, true],
  'ai.undo': [false, false, true, true],
  'version.save': [false, false, true, true],
  'version.restore': [false, false, true, true],
  'board.manage': [false, false, false, true],
  'share.manage': [false, false, false, true],
  'member.manage': [false, false, false, true],
  'board.delete': [false, false, false, true],
};
const ORDER = [VIEWER, COMMENTER, EDITOR, OWNER];

describe('permission matrix', () => {
  it('covers every defined action (no action can be added without updating this test)', () => {
    expect(Object.keys(MATRIX).sort()).toEqual(Object.keys(ACTION_MIN_ROLE).sort());
  });

  for (const [action, expected] of Object.entries(MATRIX)) {
    it(`${action}: ${ORDER.map((r, i) => `${r}=${expected[i] ? 'yes' : 'no'}`).join(', ')}`, () => {
      ORDER.forEach((role, i) => expect(can(role, action), `${role} / ${action}`).toBe(expected[i]));
    });
  }

  it('matches the product rules: owner everything, editor no sharing or ownership, commenter comments only, viewer view only', () => {
    expect(['board.read', 'object.write', 'comment.create', 'ai.run', 'share.manage', 'member.manage', 'board.delete'].every((a) => can(OWNER, a))).toBe(true);
    expect(['board.read', 'object.write', 'comment.create', 'ai.run'].every((a) => can(EDITOR, a))).toBe(true);
    expect(['share.manage', 'member.manage', 'board.delete', 'board.manage'].some((a) => can(EDITOR, a))).toBe(false);
    expect(can(COMMENTER, 'board.read') && can(COMMENTER, 'comment.create')).toBe(true);
    expect(['object.write', 'ai.run', 'share.manage'].some((a) => can(COMMENTER, a))).toBe(false);
    expect(can(VIEWER, 'board.read')).toBe(true);
    expect(['comment.create', 'object.write', 'ai.run', 'share.manage'].some((a) => can(VIEWER, a))).toBe(false);
  });

  it('fails closed for unknown roles', () => {
    for (const role of [undefined, null, '', 'admin', 'OWNER', 'Owner', 'superuser', 0, {}, [], 'owner ']) {
      for (const action of Object.keys(MATRIX)) expect(can(role, action), `${String(role)} / ${action}`).toBe(false);
    }
  });

  it('fails closed for unknown actions, even for the owner', () => {
    for (const action of [undefined, null, '', 'nope', 'object.delete_everything', 'BOARD.READ', '__proto__', 'constructor', 'toString']) {
      for (const role of ORDER) expect(can(role, action), `${role} / ${String(action)}`).toBe(false);
    }
  });

  it('compares roles safely', () => {
    expect(hasRoleAtLeast(EDITOR, COMMENTER)).toBe(true);
    expect(hasRoleAtLeast(COMMENTER, EDITOR)).toBe(false);
    expect(hasRoleAtLeast(OWNER, 'nonsense')).toBe(false);
    expect(hasRoleAtLeast('nonsense', VIEWER)).toBe(false);
  });
});

describe('role resolution', () => {
  it('makes the workspace owner the owner of every board, whatever the override says', () => {
    expect(resolveRole({ isWorkspaceOwner: true, boardRole: VIEWER, workspaceRole: VIEWER })).toBe(OWNER);
  });

  it('lets a board-level role override the workspace role in both directions', () => {
    expect(resolveRole({ boardRole: VIEWER, workspaceRole: EDITOR })).toBe(VIEWER);
    expect(resolveRole({ boardRole: EDITOR, workspaceRole: VIEWER })).toBe(EDITOR);
  });

  it('falls back to the workspace role, then to no access', () => {
    expect(resolveRole({ workspaceRole: COMMENTER })).toBe(COMMENTER);
    expect(resolveRole({})).toBeNull();
    expect(resolveRole()).toBeNull();
  });

  it('treats an unrecognised stored role as no access rather than falling back', () => {
    expect(resolveRole({ boardRole: 'root', workspaceRole: OWNER })).toBeNull();
    expect(resolveRole({ workspaceRole: 'root' })).toBeNull();
  });
});

describe('requireBoardRole middleware', () => {
  const board = {
    id: '11111111-1111-4111-8111-111111111111',
    workspace_id: '22222222-2222-4222-8222-222222222222',
    workspace_owner_id: 'owner-id',
    deleted_at: null,
    board_role: null,
    workspace_role: 'viewer',
  };
  const run = async (action, { rows = [board], userId = 'someone' } = {}) => {
    const db = { execute: async () => [rows] };
    const mw = createRequireBoardRole({ db })(action);
    const req = { params: { boardId: board.id }, user: { id: userId } };
    let error;
    await mw(req, {}, (e) => {
      error = e;
    });
    return { error, req };
  };

  it('allows an action the role has, and attaches the board and role from the database', async () => {
    const { error, req } = await run('board.read');
    expect(error).toBeUndefined();
    expect(req.role).toBe('viewer');
    expect(req.board.id).toBe(board.id);
  });

  it('rejects an action the role lacks with 403', async () => {
    expect((await run('object.write')).error.status).toBe(403);
  });

  it('rejects unknown actions with 403 even for the owner (fails closed)', async () => {
    expect((await run('totally.unknown', { userId: 'owner-id' })).error.status).toBe(403);
  });

  it('answers 404 for missing or deleted boards and malformed ids, and 403 when there is no role', async () => {
    expect((await run('board.read', { rows: [] })).error.status).toBe(404);
    expect((await run('board.read', { rows: [{ ...board, deleted_at: new Date() }] })).error.status).toBe(404);
    expect((await run('board.read', { rows: [{ ...board, workspace_role: null }] })).error.status).toBe(403);
    const mw = createRequireBoardRole({ db: { execute: async () => [[]] } })('board.read');
    let error;
    await mw({ params: { boardId: 'not-a-uuid' }, user: { id: 'x' } }, {}, (e) => {
      error = e;
    });
    expect(error.status).toBe(404);
  });
});
