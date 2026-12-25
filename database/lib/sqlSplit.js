/**
 * Statement-level helpers for the migration runner (no database access, unit-tested).
 *
 * Why: MySQL applies a multi-clause `ALTER TABLE t ADD COLUMN a ..., ADD COLUMN b ... AFTER a, ADD KEY k (a)` as one statement in which
 * later clauses may refer to columns added by earlier ones. TiDB (a MySQL-compatible database) does not allow a clause to refer to a
 * column added in the SAME statement (error 1054 "Unknown column"). Running the clauses one after another, in the same order, produces the
 * same final schema on both. The migration FILES are never edited (their checksums stay valid); only the way the runner sends them changes.
 */

/** Split SQL text into top-level statements. Understands `--` and block comments, quoted strings and backticks. Comments are dropped. */
export function splitStatements(sql) {
  const out = [];
  let cur = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c === '-' && next === '-' && (i + 2 >= n || /\s/.test(sql[i + 2]))) {
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === '\\' && c !== '`') j += 2;
        else if (sql[j] === c && sql[j + 1] === c) j += 2; // doubled quote
        else if (sql[j] === c) break;
        else j++;
      }
      cur += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === ';') {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    cur += c;
    i++;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Split on commas that are not inside parentheses or quotes. */
export function splitTopLevelCommas(text) {
  const parts = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === '\\' && c !== '`' ? 2 : 1;
      cur += text.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (c === ',' && depth === 0) {
      parts.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

const ALTER = /^ALTER\s+TABLE\s+`?(\w+)`?\s+([\s\S]+)$/i;

/**
 * Turn a migration file into executable steps. Each step is `{ sql, table?, clause? }`; a multi-clause ALTER TABLE becomes one step per
 * clause, in order. Every other statement is kept whole.
 */
export function planSteps(sql, { splitAlter }) {
  const steps = [];
  for (const statement of splitStatements(sql)) {
    const m = splitAlter ? ALTER.exec(statement) : null;
    if (!m) {
      steps.push({ sql: statement });
      continue;
    }
    const [, table, rest] = m;
    for (const clause of splitTopLevelCommas(rest)) steps.push({ sql: `ALTER TABLE \`${table}\` ${clause}`, table, clause });
  }
  return steps;
}

/** What a single ALTER clause adds, so an interrupted run can be resumed safely (a step that is already in place is skipped). */
export function describeClause(clause) {
  let m = /^ADD\s+COLUMN\s+`?(\w+)`?/i.exec(clause);
  if (m) return { kind: 'column', name: m[1] };
  m = /^ADD\s+(?:UNIQUE\s+|FULLTEXT\s+)?(?:KEY|INDEX)\s+`?(\w+)`?/i.exec(clause);
  if (m) return { kind: 'index', name: m[1] };
  return null;
}

/** Is the schema change described by this step already present? Only columns and indexes added by name can be detected. */
export async function stepAlreadyApplied(conn, step) {
  if (!step.clause) return false;
  const what = describeClause(step.clause);
  if (!what) return false;
  if (what.kind === 'column') {
    const [rows] = await conn.query('SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1', [step.table, what.name]);
    return rows.length > 0;
  }
  const [rows] = await conn.query('SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1', [step.table, what.name]);
  return rows.length > 0;
}
