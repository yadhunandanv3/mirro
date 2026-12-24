/**
 * Role definitions and the permission matrix (architecture section 10.2).
 * This is the single source of truth used by server, realtime, worker and the client UI.
 */
export const ROLES = Object.freeze({
  VIEWER: 'viewer',
  COMMENTER: 'commenter',
  EDITOR: 'editor',
  OWNER: 'owner',
});

/** Lowest to highest privilege. */
export const ROLE_ORDER = Object.freeze([ROLES.VIEWER, ROLES.COMMENTER, ROLES.EDITOR, ROLES.OWNER]);

/** Minimum role required for each action. */
export const ACTION_MIN_ROLE = Object.freeze({
  'workspace.read': ROLES.VIEWER,
  'workspace.create_board': ROLES.EDITOR,
  'workspace.manage': ROLES.OWNER,
  'board.read': ROLES.VIEWER,
  'board.rename': ROLES.EDITOR,
  'presence.view': ROLES.VIEWER,
  'object.read': ROLES.VIEWER,
  'object.write': ROLES.EDITOR,
  'comment.read': ROLES.VIEWER,
  'comment.create': ROLES.COMMENTER,
  'comment.resolve': ROLES.EDITOR,
  'comment.moderate': ROLES.OWNER, // delete other people's comments
  'ai.run': ROLES.EDITOR,
  'ai.undo': ROLES.EDITOR,
  'version.read': ROLES.VIEWER,
  'version.save': ROLES.EDITOR,
  'version.restore': ROLES.EDITOR,
  'board.manage': ROLES.OWNER,
  'share.manage': ROLES.OWNER,
  'member.manage': ROLES.OWNER,
  'board.delete': ROLES.OWNER,
});

export function isRole(value) {
  return ROLE_ORDER.includes(value);
}

/** Rank of a role, or -1 for anything that is not a valid role (including null/undefined). */
export function roleRank(role) {
  return ROLE_ORDER.indexOf(role);
}

/** True only when both roles are valid and `role` is at least as privileged as `minRole` (fails closed). */
export function hasRoleAtLeast(role, minRole) {
  const rank = roleRank(role);
  const minRank = roleRank(minRole);
  return rank !== -1 && minRank !== -1 && rank >= minRank;
}

/** True when `role` may perform `action`. Unknown roles and unknown actions are always denied. */
export function can(role, action) {
  // Own properties only: names like "constructor" or "__proto__" must never resolve to an inherited value.
  if (typeof action !== 'string' || !Object.hasOwn(ACTION_MIN_ROLE, action)) return false;
  return hasRoleAtLeast(role, ACTION_MIN_ROLE[action]);
}
