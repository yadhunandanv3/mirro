import { z } from 'zod';

/** Request schemas for the Phase 1 application API. Safe to use in both the server and the browser. */

const trimmed = (min, max, what) =>
  z
    .string({ error: `${what} is required` })
    .trim()
    .min(min, `${what} is required`)
    .max(max, `${what} must be at most ${max} characters`);

export const emailSchema = z.preprocess(
  (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
  z.email('Enter a valid email address').max(255, 'Email must be at most 255 characters'),
);

// bcrypt only uses the first 72 bytes, so longer passwords are rejected rather than silently truncated.
export const passwordSchema = z
  .string({ error: 'Password is required' })
  .min(8, 'Password must be at least 8 characters')
  .max(72, 'Password must be at most 72 characters')
  .refine((p) => new TextEncoder().encode(p).length <= 72, 'Password must be at most 72 bytes');

export const registerSchema = z.object({ name: trimmed(1, 80, 'Name'), email: emailSchema, password: passwordSchema });
export const loginSchema = z.object({
  email: emailSchema,
  password: z.string({ error: 'Password is required' }).min(1, 'Password is required').max(200),
});

/** Roles that may be granted to other people. "owner" is never grantable through the API. */
export const GRANTABLE_ROLES = Object.freeze(['editor', 'commenter', 'viewer']);
export const grantableRoleSchema = z.enum(GRANTABLE_ROLES, { error: 'Role must be editor, commenter or viewer' });

export const workspaceNameSchema = z.object({ name: trimmed(1, 120, 'Workspace name') });
export const boardTitleSchema = z.object({ title: trimmed(1, 160, 'Board title') });
export const createBoardSchema = boardTitleSchema;

export const addMemberSchema = z.object({ email: emailSchema, role: grantableRoleSchema });
export const memberRoleSchema = z.object({ role: grantableRoleSchema });

export const createShareLinkSchema = z.object({
  role: grantableRoleSchema,
  expiresInHours: z.coerce.number().int().min(1).max(24 * 365).nullable().optional(),
});

export const boardListQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  workspaceId: z.string().uuid().optional(),
});
