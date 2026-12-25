import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('hosted database compatibility check', () => {
  it('refuses to run against the application database', () => {
    const r = spawnSync(process.execPath, ['database/compat-check.js'], { cwd: new URL('../../', import.meta.url), env: { ...process.env, DB_NAME: 'mirro_db', DB_USER: process.env.DB_USER || 'x' }, encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Refusing to run against mirro_db/);
  });
});

describe('compat-check target guards (all refuse before connecting)', () => {
  const run = (args, env) => spawnSync(process.execPath, ['database/compat-check.js', ...args], { cwd: new URL('../../', import.meta.url), env: { ...process.env, DB_USER: 'x', ...env }, encoding: 'utf8' });
  it('--expect-db refuses a different database name', () => {
    const r = run(['--expect-db=mirro_compat'], { DB_NAME: 'mirro_test_db' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/--expect-db requires "mirro_compat"/);
  });
  it('--remote-only refuses a loopback host', () => {
    for (const host of ['127.0.0.1', 'localhost', '127.5.5.5']) {
      const r = run(['--remote-only'], { DB_NAME: 'mirro_compat', DB_HOST: host });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/loopback/);
    }
  });
});

describe('compat-check --dry-run', () => {
  it('validates the guards and exits 0 without connecting (the host does not even resolve)', () => {
    const r = spawnSync(process.execPath, ['database/compat-check.js', '--expect-db=mirro_compat', '--remote-only', '--dry-run'], { cwd: new URL('../../', import.meta.url), env: { ...process.env, DB_USER: 'x', DB_NAME: 'mirro_compat', DB_HOST: 'db.example.invalid', DB_PORT: '4000', DB_SSL: 'true', DB_SSL_REJECT_UNAUTHORIZED: 'true', DB_SERVER_PUBLIC_KEY_FILE: '' }, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Dry run/);
    expect(r.stdout).toMatch(/port 4000, host \.\.\.example\.invalid, TLS verified/);
  });
});

describe('latency-check and remote test-database guards', () => {
  const run = (script, args, env) => spawnSync(process.execPath, [script, ...args], { cwd: new URL('../../', import.meta.url), env: { ...process.env, DB_USER: 'x', ...env }, encoding: 'utf8' });
  it('latency-check refuses mirro_db, production names, a wrong --expect-db and loopback with --remote-only; the dry run exits 0', () => {
    for (const name of ['mirro_db', 'mirro_production']) expect(run('database/latency-check.js', ['--dry-run'], { DB_NAME: name }).status).toBe(1);
    expect(run('database/latency-check.js', ['--expect-db=mirro_compat_v2', '--dry-run'], { DB_NAME: 'mirro_compat' }).status).toBe(1);
    expect(run('database/latency-check.js', ['--remote-only', '--dry-run'], { DB_NAME: 'mirro_compat_v2', DB_HOST: '127.0.0.1' }).status).toBe(1);
    const ok = run('database/latency-check.js', ['--expect-db=mirro_compat_v2', '--remote-only', '--dry-run'], { DB_NAME: 'mirro_compat_v2', DB_HOST: 'db.example.invalid', DB_SSL: 'true', DB_SERVER_PUBLIC_KEY_FILE: '' });
    expect(ok.status).toBe(0);
  });
  it('MIRRO_REMOTE_TEST_DB is accepted only for a remote, TLS-verified test/candidate database', async () => {
    const { resolveTestDbName } = await import('../helpers/api.js');
    expect(resolveTestDbName({})).toBe('mirro_test_db');
    expect(resolveTestDbName({ MIRRO_REMOTE_TEST_DB: 'mirro_compat_v2', DB_HOST: 'db.example.com', DB_SSL: 'true' })).toBe('mirro_compat_v2');
    expect(() => resolveTestDbName({ MIRRO_REMOTE_TEST_DB: 'mirro_db', DB_HOST: 'db.example.com', DB_SSL: 'true' })).toThrow(/allowed/);
    for (const other of ['mirro_compat', 'mirro_test_db_2', 'mirro_compat_v3', 'mirro_production_test']) {
      expect(() => resolveTestDbName({ MIRRO_REMOTE_TEST_DB: other, DB_HOST: 'db.example.com', DB_SSL: 'true' }), other).toThrow(/allowed/);
    }
    expect(() => resolveTestDbName({ MIRRO_REMOTE_TEST_DB: 'mirro_production', DB_HOST: 'db.example.com', DB_SSL: 'true' })).toThrow(/allowed/);
    expect(() => resolveTestDbName({ MIRRO_REMOTE_TEST_DB: 'mirro_compat_v2', DB_HOST: '127.0.0.1', DB_SSL: 'true' })).toThrow(/remote/);
    expect(() => resolveTestDbName({ MIRRO_REMOTE_TEST_DB: 'mirro_compat_v2', DB_HOST: 'db.example.com' })).toThrow(/DB_SSL/);
    expect(() => resolveTestDbName({ MIRRO_REMOTE_TEST_DB: 'mirro_compat_v2', DB_HOST: 'db.example.com', DB_SSL: 'true', DB_SSL_REJECT_UNAUTHORIZED: 'false' })).toThrow(/verification/);
  });
});
