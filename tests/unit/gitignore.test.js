import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

const rules = fs
  .readFileSync(new URL('../../.gitignore', import.meta.url), 'utf8')
  .split(/\r?\n/)
  .map((l) => l.trim())
  .filter((l) => l && !l.startsWith('#'));

describe('.gitignore protects secrets', () => {
  it.each(['.env', '.env.*', 'root.cnf', '*.cnf', '*.pem', '*.key', 'mirro-mysql-data/', 'node_modules/'])('ignores %s', (rule) => {
    expect(rules).toContain(rule);
  });

  it('still allows .env.example to be committed, and nothing else secret-like', () => {
    expect(rules).toContain('!.env.example');
    expect(rules.filter((r) => r.startsWith('!'))).toEqual(['!.env.example', '!.vscode/extensions.json']);
  });

  it('keeps the negation after the .env.* rule (order matters in .gitignore)', () => {
    expect(rules.indexOf('!.env.example')).toBeGreaterThan(rules.indexOf('.env.*'));
  });
});

describe('committed files contain no real secret values', () => {
  it('.env.example has every secret blank', () => {
    const text = fs.readFileSync(new URL('../../.env.example', import.meta.url), 'utf8');
    for (const key of ['DB_PASSWORD', 'JWT_SECRET', 'INTERNAL_SECRET', 'GEMINI_API_KEY']) {
      expect(text).toMatch(new RegExp(`^${key}=\\s*$`, 'm'));
    }
  });

  it('the dedicated-MySQL scripts never contain a hard-coded password', () => {
    const dir = new URL('../../scripts/mysql/', import.meta.url);
    for (const file of fs.readdirSync(dir)) {
      const text = fs.readFileSync(new URL(file, dir), 'utf8');
      expect(text, file).not.toMatch(/password\s*=\s*['"]?[A-Za-z0-9]{16,}/i);
    }
  });
});
