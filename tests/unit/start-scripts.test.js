import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('../../', import.meta.url);
const pkg = (p) => JSON.parse(fs.readFileSync(new URL(p, root), 'utf8'));

describe('production start scripts', () => {
  it('every service has a plain `start` script that needs no dev dependency', () => {
    for (const w of ['server', 'realtime', 'worker']) expect(pkg(`${w}/package.json`).scripts.start).toBe('node src/index.js');
  });
  it('the root offers start, start:server, start:realtime and start:worker, and does not depend on devDependencies', () => {
    const { scripts } = pkg('package.json');
    expect(scripts.start).toBe('node scripts/start-all.mjs');
    for (const s of ['start:server', 'start:realtime', 'start:worker']) expect(scripts[s]).toMatch(/^npm start -w /);
    expect(scripts.start).not.toMatch(/concurrently/);
  });
  it('the launcher lists exactly the three services', () => {
    const out = execFileSync(process.execPath, ['scripts/start-all.mjs', '--list'], { cwd: new URL('.', root), encoding: 'utf8' });
    expect(out.trim().split('\n').map((l) => l.split(':')[0])).toEqual(['server', 'realtime', 'worker']);
  });
});
