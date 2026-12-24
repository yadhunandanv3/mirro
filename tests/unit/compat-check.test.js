import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('hosted database compatibility check', () => {
  it('refuses to run against the application database', () => {
    const r = spawnSync(process.execPath, ['database/compat-check.js'], { cwd: new URL('../../', import.meta.url), env: { ...process.env, DB_NAME: 'mirro_db', DB_USER: process.env.DB_USER || 'x' }, encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Refusing to run against mirro_db/);
  });
});
