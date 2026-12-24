import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

const raw = fs.readFileSync(new URL('../../.env.example', import.meta.url), 'utf8');
const active = Object.fromEntries(
  raw
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.trim().startsWith('#'))
    .map((line) => {
      const i = line.indexOf('=');
      return [line.slice(0, i), line.slice(i + 1)];
    }),
);

describe('.env.example', () => {
  it('does not set NODE_ENV (Vite would read it and build React in development mode)', () => {
    expect(active).not.toHaveProperty('NODE_ENV');
  });

  it('keeps the evaluation hooks off by default', () => {
    expect(active.EVAL_ENABLED).toBe('false');
  });

  it('ships no secrets or credentials', () => {
    for (const key of ['DB_PASSWORD', 'JWT_SECRET', 'INTERNAL_SECRET', 'GEMINI_API_KEY']) expect(active[key]).toBe('');
  });

  it('documents the default ports and the VITE_ variables the client needs', () => {
    expect(active.SERVER_PORT).toBe('5000');
    expect(active.REALTIME_PORT).toBe('5001');
    expect(active.WORKER_PORT).toBe('5002');
    expect(active.VITE_API_URL).toBeTruthy();
    expect(active.VITE_WS_URL).toBeTruthy();
  });

  it('never exposes a secret through a VITE_ variable', () => {
    for (const key of Object.keys(active).filter((k) => k.startsWith('VITE_'))) {
      expect(key).not.toMatch(/SECRET|PASSWORD|TOKEN|KEY/);
    }
  });
});
