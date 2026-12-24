import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, formatConfigError } from '@mirro/shared/config';
import { parseRealtimeConfig } from '../../realtime/src/config.js';
import { parseServerConfig } from '../../server/src/config.js';
import { parseWorkerConfig } from '../../worker/src/config.js';

const SECRET = 'x'.repeat(40);
const PROD = { NODE_ENV: 'production', JWT_SECRET: SECRET, INTERNAL_SECRET: SECRET };

describe('server config', () => {
  it('applies the documented defaults', () => {
    const c = parseServerConfig({});
    expect(c.port).toBe(5000);
    expect(c.evalEnabled).toBe(false);
    expect(c.db.configured).toBe(false);
    expect(c.db.database).toBe('mirro_db');
    expect(c.corsOrigins).toContain('http://localhost:5173');
  });

  it('lets PORT (set by hosting platforms) override SERVER_PORT', () => {
    expect(parseServerConfig({ SERVER_PORT: '5000', PORT: '8080' }).port).toBe(8080);
  });

  it('treats empty strings from .env as unset', () => {
    const c = parseServerConfig({ SERVER_PORT: '', DB_USER: '', JWT_SECRET: '', EVAL_ENABLED: '' });
    expect(c.port).toBe(5000);
    expect(c.db.configured).toBe(false);
    expect(c.evalEnabled).toBe(false);
  });

  it('parses EVAL_ENABLED=true', () => {
    expect(parseServerConfig({ EVAL_ENABLED: 'true' }).evalEnabled).toBe(true);
    expect(parseServerConfig({ EVAL_ENABLED: 'false' }).evalEnabled).toBe(false);
  });

  it('rejects an invalid port and reports only the variable name', () => {
    expect(() => parseServerConfig({ SERVER_PORT: '99999' })).toThrow(ConfigError);
    try {
      parseServerConfig({ SERVER_PORT: '99999' });
    } catch (err) {
      expect(err.problems[0].key).toBe('SERVER_PORT');
      expect(formatConfigError(err)).not.toContain('99999');
    }
  });

  it('never echoes a rejected secret value', () => {
    try {
      parseServerConfig({ JWT_SECRET: 'too-short-secret' });
      throw new Error('expected a ConfigError');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect(err.problems.map((p) => p.key)).toContain('JWT_SECRET');
      expect(err.message).not.toContain('too-short-secret');
    }
  });

  it('requires both secrets in production', () => {
    expect(() => parseServerConfig({ NODE_ENV: 'production' })).toThrow(ConfigError);
    expect(parseServerConfig(PROD).env).toBe('production');
  });

  it('rejects an unsafe database name', () => {
    expect(() => parseServerConfig({ DB_NAME: 'mirro_db; DROP DATABASE x' })).toThrow(ConfigError);
  });

  it('maps DB_SSL to the mysql2 ssl option', () => {
    expect(parseServerConfig({ DB_USER: 'u', DB_SSL: 'true' }).db.ssl).toEqual({ rejectUnauthorized: true });
    expect(parseServerConfig({ DB_USER: 'u' }).db.ssl).toBeUndefined();
    expect(parseServerConfig({ DB_USER: 'u' }).db.configured).toBe(true);
  });
});

describe('database server public key (local MySQL 8 without TLS)', () => {
  it('reads the PEM file named by DB_SERVER_PUBLIC_KEY_FILE into the connection settings', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirro-key-'));
    const file = path.join(dir, 'public_key.pem');
    fs.writeFileSync(file, '-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----\n');
    try {
      const c = parseServerConfig({ DB_USER: 'u', DB_SERVER_PUBLIC_KEY_FILE: file });
      expect(c.db.serverPublicKey).toContain('BEGIN PUBLIC KEY');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is optional, and an unreadable file is a clear configuration error', () => {
    expect(parseServerConfig({ DB_USER: 'u' }).db.serverPublicKey).toBeUndefined();
    expect(parseServerConfig({ DB_USER: 'u', DB_SERVER_PUBLIC_KEY_FILE: '' }).db.serverPublicKey).toBeUndefined();
    try {
      parseServerConfig({ DB_USER: 'u', DB_SERVER_PUBLIC_KEY_FILE: path.join(os.tmpdir(), 'definitely-missing-mirro-key.pem') });
      throw new Error('expected a ConfigError');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect(err.problems[0].key).toBe('DB_SERVER_PUBLIC_KEY_FILE');
    }
  });
});

describe('realtime config', () => {
  it('defaults to port 5001 with the dev echo enabled in development', () => {
    const c = parseRealtimeConfig({});
    expect(c.port).toBe(5001);
    expect(c.devEnabled).toBe(true);
    expect(c.maxPayloadBytes).toBe(65536);
  });

  it('disables the dev echo in production unless explicitly enabled', () => {
    expect(parseRealtimeConfig(PROD).devEnabled).toBe(false);
    expect(parseRealtimeConfig({ ...PROD, REALTIME_DEV_ENABLED: 'true' }).devEnabled).toBe(true);
  });

  it('rejects a payload limit that is too small', () => {
    expect(() => parseRealtimeConfig({ REALTIME_MAX_PAYLOAD_BYTES: '10' })).toThrow(ConfigError);
  });
});

describe('worker config', () => {
  it('defaults to port 5002 and reports missing AI settings by name', () => {
    const c = parseWorkerConfig({});
    expect(c.port).toBe(5002);
    expect(c.aiStatus).toEqual({ provider: 'gemini', configured: false, missing: ['GEMINI_API_KEY', 'GEMINI_MODEL'] });
  });

  it('reports AI as configured without exposing the key', () => {
    const c = parseWorkerConfig({ GEMINI_API_KEY: 'secret-key-value', GEMINI_MODEL: 'some-model' });
    expect(c.aiStatus.configured).toBe(true);
    expect(JSON.stringify(c.aiStatus)).not.toContain('secret-key-value');
  });

  it('refuses the mock AI provider outside NODE_ENV=test', () => {
    expect(() => parseWorkerConfig({ AI_PROVIDER: 'mock' })).toThrow(ConfigError);
    expect(() => parseWorkerConfig({ AI_PROVIDER: 'mock', NODE_ENV: 'production', ...PROD })).toThrow(ConfigError);
    expect(parseWorkerConfig({ AI_PROVIDER: 'mock', NODE_ENV: 'test' }).ai.provider).toBe('mock');
  });
});
