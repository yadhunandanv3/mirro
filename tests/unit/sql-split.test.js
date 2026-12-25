import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checksumOf, loadMigrationFiles } from '../../database/lib/runner.js';
import { describeClause, planSteps, splitStatements, splitTopLevelCommas } from '../../database/lib/sqlSplit.js';

describe('migration statement splitting (pure)', () => {
  it('ignores semicolons and commas inside comments, strings and parentheses', () => {
    const sql = "-- a; b\nCREATE TABLE t (a ENUM('x;y','z,w') NOT NULL, b INT); /* c; d */\nALTER TABLE t ADD COLUMN c INT, ADD KEY k (a, b);";
    const s = splitStatements(sql);
    expect(s).toHaveLength(2);
    expect(s[0]).toContain("'x;y','z,w'");
    expect(splitTopLevelCommas('ADD COLUMN c INT, ADD KEY k (a, b)')).toEqual(['ADD COLUMN c INT', 'ADD KEY k (a, b)']);
  });

  it('splits an ALTER TABLE into ordered one-clause statements, and leaves everything else whole', () => {
    const steps = planSteps('ALTER TABLE x ADD COLUMN a INT AFTER id, ADD COLUMN b INT AFTER a, ADD UNIQUE KEY u (a, b); CREATE TABLE IF NOT EXISTS y (id INT);', { splitAlter: true });
    expect(steps.map((s) => s.sql)).toEqual(['ALTER TABLE `x` ADD COLUMN a INT AFTER id', 'ALTER TABLE `x` ADD COLUMN b INT AFTER a', 'ALTER TABLE `x` ADD UNIQUE KEY u (a, b)', 'CREATE TABLE IF NOT EXISTS y (id INT)']);
    expect(planSteps('ALTER TABLE x ADD COLUMN a INT, ADD COLUMN b INT;', { splitAlter: false })).toHaveLength(1);
  });

  it('recognises what a clause adds', () => {
    expect(describeClause('ADD COLUMN `a` INT NULL')).toEqual({ kind: 'column', name: 'a' });
    expect(describeClause('ADD UNIQUE KEY uq (a, b)')).toEqual({ kind: 'index', name: 'uq' });
    expect(describeClause('DROP COLUMN a')).toBeNull();
  });

  it('the real migrations produce the expected steps, and every file only contains statements the splitter understands', async () => {
    const files = await loadMigrationFiles();
    expect(files).toHaveLength(7);
    const by = Object.fromEntries(files.map((f) => [f.version, planSteps(f.sql, { splitAlter: true }).map((s) => s.sql.replace(/\s+/g, ' '))]));
    expect(by[2]).toEqual([
      'ALTER TABLE `auth_sessions` ADD COLUMN prev_token_hash CHAR(64) NULL AFTER token_hash',
      'ALTER TABLE `auth_sessions` ADD COLUMN rotated_at DATETIME(3) NULL AFTER prev_token_hash',
      'ALTER TABLE `auth_sessions` ADD KEY idx_auth_sessions_prev_token (prev_token_hash)',
    ]);
    expect(by[5]).toEqual(['ALTER TABLE `board_versions` ADD COLUMN object_count INT UNSIGNED NULL AFTER base_seq', 'ALTER TABLE `board_versions` ADD COLUMN byte_size INT UNSIGNED NULL AFTER object_count']);
    expect(by[7]).toEqual([
      'ALTER TABLE `comments` ADD COLUMN request_key CHAR(36) NULL AFTER object_id',
      'ALTER TABLE `comments` ADD UNIQUE KEY uq_comments_request (author_id, request_key)',
      'ALTER TABLE `notifications` ADD UNIQUE KEY uq_notifications_ai (user_id, type, ai_job_id)',
    ]);
    // no statement may be lost: re-joining the whole-file plan equals the statement count of the unsplit plan for non-ALTER statements
    for (const f of files) expect(planSteps(f.sql, { splitAlter: false }).length).toBe(splitStatements(f.sql).length);
  });

  it('the migration files are untouched: checksums still match the recorded form', async () => {
    for (const f of await loadMigrationFiles()) {
      expect(f.checksum).toBe(checksumOf(fs.readFileSync(new URL(`../../database/migrations/${f.file}`, import.meta.url), 'utf8')));
    }
  });
});
