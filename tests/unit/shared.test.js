import { describe, expect, it } from 'vitest';
import { ACTION_MIN_ROLE, DOC_ROOT_KEYS, ROLES, WS_BINARY_TAG, can, hasRoleAtLeast, roleRank } from '@mirro/shared';
import { createLogger, redact } from '@mirro/shared/logger';

describe('role matrix', () => {
  it('orders roles from viewer to owner', () => {
    expect(roleRank('viewer')).toBeLessThan(roleRank('commenter'));
    expect(roleRank('commenter')).toBeLessThan(roleRank('editor'));
    expect(roleRank('editor')).toBeLessThan(roleRank('owner'));
    expect(roleRank('admin')).toBe(-1);
  });

  it('lets only editors and owners write canvas objects', () => {
    expect(can(ROLES.VIEWER, 'object.write')).toBe(false);
    expect(can(ROLES.COMMENTER, 'object.write')).toBe(false);
    expect(can(ROLES.EDITOR, 'object.write')).toBe(true);
    expect(can(ROLES.OWNER, 'object.write')).toBe(true);
  });

  it('lets commenters comment but not run AI', () => {
    expect(can(ROLES.VIEWER, 'comment.create')).toBe(false);
    expect(can(ROLES.COMMENTER, 'comment.create')).toBe(true);
    expect(can(ROLES.COMMENTER, 'ai.run')).toBe(false);
    expect(can(ROLES.EDITOR, 'ai.undo')).toBe(true);
  });

  it('reserves board management for owners', () => {
    for (const action of ['board.manage', 'share.manage', 'member.manage', 'board.delete']) {
      expect(can(ROLES.EDITOR, action)).toBe(false);
      expect(can(ROLES.OWNER, action)).toBe(true);
    }
  });

  it('denies unknown roles and unknown actions', () => {
    expect(can(undefined, 'board.read')).toBe(false);
    expect(can(null, 'board.read')).toBe(false);
    expect(can('superuser', 'board.read')).toBe(false);
    expect(can(ROLES.OWNER, 'does.not.exist')).toBe(false);
    expect(hasRoleAtLeast('owner', 'nonsense')).toBe(false);
  });

  it('only references valid roles in the matrix', () => {
    for (const min of Object.values(ACTION_MIN_ROLE)) expect(roleRank(min)).toBeGreaterThanOrEqual(0);
  });
});

describe('shared layout constants', () => {
  it('fixes the Yjs root keys and binary tags', () => {
    expect(DOC_ROOT_KEYS).toEqual({ OBJECTS: 'objects', META: 'meta' });
    expect(WS_BINARY_TAG).toEqual({ SYNC: 0, AWARENESS: 1, CLIENT_UPDATE: 2 });
  });
});

describe('logger redaction', () => {
  it('redacts sensitive keys at any depth', () => {
    const out = redact({ ok: 1, password: 'p', nested: { Authorization: 'Bearer abc', apiKey: 'k', fine: 'yes' } });
    expect(out).toEqual({ ok: 1, password: '[redacted]', nested: { Authorization: '[redacted]', apiKey: '[redacted]', fine: 'yes' } });
  });

  it('writes JSON lines without leaking secrets', () => {
    const lines = [];
    const log = createLogger({ service: 't', sink: { log: (l) => lines.push(l), error: (l) => lines.push(l) } });
    log.info('hello', { token: 'secret-token', n: 1 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('secret-token');
    expect(JSON.parse(lines[0])).toMatchObject({ level: 'info', service: 't', msg: 'hello', n: 1 });
  });
});

import { createPool, idleSettings } from '../../shared/src/db/index.js';
describe('database pool options', () => {
  it('turns idle eviction on for pools of two or more connections, and leaves a pool of one alone', () => {
    expect(idleSettings(3)).toEqual({ maxIdle: 2, idleTimeout: 60_000 });
    expect(idleSettings(20, 30_000)).toEqual({ maxIdle: 19, idleTimeout: 30_000 });
    expect(idleSettings(2)).toEqual({ maxIdle: 1, idleTimeout: 60_000 });
    expect(idleSettings(1)).toEqual({});
    expect(idleSettings(3, 0)).toEqual({});
  });
  it('the created pool really has eviction active in the installed mysql2 (maxIdle below the limit)', async () => {
    const pool = createPool({ host: '127.0.0.1', port: 1, user: 'x', password: 'x', database: 'x', poolSize: 3 });
    expect(pool.pool.config.connectionLimit).toBe(3);
    expect(pool.pool.config.maxIdle).toBe(2);
    expect(pool.pool.config.idleTimeout).toBe(60_000);
    expect(pool.pool._removeIdleTimeoutConnectionsTimer).toBeTruthy(); // mysql2 starts its eviction timer only when maxIdle < connectionLimit
    await pool.end();
  });
});
