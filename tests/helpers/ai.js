import crypto from 'node:crypto';
import { createLogger } from '@mirro/shared/logger';
import { createEngine } from '../../worker/src/engine.js';
import { TestProvider } from '../../worker/src/providers/TestProvider.js';
import { INTERNAL_SECRET, internalCall, waitUntil } from './realtime.js';

/** A worker engine for tests: in-process, real MySQL, real realtime over HTTP, the deterministic TestProvider (never the network). */
export function makeEngine(rt, overrides = {}, { provider } = {}) {
  const config = {
    env: 'test',
    realtimeUrl: rt.httpUrl,
    internalSecret: INTERNAL_SECRET,
    ai: { provider: 'mock' },
    aiStatus: { configured: true, missing: [] },
    aiEngine: { rpmLimit: 100000, dailyLimit: 1_000_000, llmTimeoutMs: 5000, maxAttempts: 3, backoffBaseMs: 20, backoffMaxMs: 120, pollMs: 15, leaseMs: 3000, workerId: `test-worker-${crypto.randomBytes(3).toString('hex')}`, ...overrides },
  };
  const prov = provider ?? new TestProvider({ env: 'test' });
  const engine = createEngine({ pool: rt.pool, config, provider: prov, logger: createLogger({ service: 'worker-test', silent: true }), random: () => 0.5 });
  return { engine, provider: prov, config };
}

/** Insert a queued job exactly like the API does. */
export async function queueJob(pool, { boardId, userId, type, params = {} }) {
  const id = crypto.randomUUID();
  await pool.query(
    "INSERT INTO ai_jobs (id, board_id, requested_by, type, params, request_hash, status, stage, progress, active_board_id, next_run_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', 'queued', 0, ?, UTC_TIMESTAMP(3))",
    [id, boardId, userId, type, JSON.stringify(params), crypto.createHash('sha256').update(id).digest('hex'), boardId],
  );
  return id;
}

export const TERMINAL = ['succeeded', 'failed', 'canceled'];
export async function jobRow(pool, id) {
  const [[row]] = await pool.query('SELECT * FROM ai_jobs WHERE id = ?', [id]);
  if (row) for (const k of ['params', 'result']) if (typeof row[k] === 'string') row[k] = JSON.parse(row[k]);
  return row;
}
export async function waitTerminal(pool, id, timeout = 8000) {
  try {
    return await waitUntil(async () => {
      const row = await jobRow(pool, id);
      return TERMINAL.includes(row.status) ? row : null;
    }, { timeout, label: `job ${id} to finish` });
  } catch (err) {
    // Diagnostics only (same timeout, same failure): say where the job was stuck and what else was in the shared queue.
    const row = await jobRow(pool, id).catch(() => null);
    const [queue] = await pool.query("SELECT status, COUNT(*) AS n FROM ai_jobs WHERE status IN ('queued','running') GROUP BY status").catch(() => [[]]);
    const state = row ? { status: row.status, stage: row.stage, attempts: row.attempts, progress: row.progress, error_code: row.error_code, lease_expires_at: row.lease_expires_at, next_run_at: row.next_run_at } : null;
    err.message += ` | job state: ${JSON.stringify(state)} | other active jobs in the shared queue: ${JSON.stringify(queue)}`;
    throw err;
  }
}

export async function addObject(rt, boardId, actor, body) {
  const res = await internalCall(rt, 'POST', `/internal/boards/${boardId}/objects`, { actor, body });
  if (res.status !== 201) throw new Error(`could not create ${body.type}: ${res.status} ${res.text}`);
  return res.body.object;
}
export const readObjects = async (rt, boardId, actor) => (await internalCall(rt, 'GET', `/internal/boards/${boardId}/objects`, { actor })).body.objects;
export const patchOn = (rt, boardId, actor, id, patch) => internalCall(rt, 'PATCH', `/internal/boards/${boardId}/objects/${id}`, { actor, body: patch });
export const removeOn = (rt, boardId, actor, id) => internalCall(rt, 'DELETE', `/internal/boards/${boardId}/objects/${id}`, { actor });
export const undoJob = (rt, boardId, actor, jobId) => internalCall(rt, 'POST', `/internal/boards/${boardId}/ai/jobs/${jobId}/undo`, { actor });
export const redoJob = (rt, boardId, actor, jobId) => internalCall(rt, 'POST', `/internal/boards/${boardId}/ai/jobs/${jobId}/redo`, { actor });
export async function sticky(rt, boardId, actor, text, x, y) {
  return addObject(rt, boardId, actor, { type: 'sticky', x, y, w: 180, h: 180, text });
}

/**
 * Wait for a job to finish AND, when it changed the board, for the committed result to reach the live document. (The job row turns
 * `succeeded` inside the commit transaction; the delta is published to the live document a moment later, by design.)
 */
export async function waitDone(rt, id, timeout = 10000) {
  const row = await waitTerminal(rt.pool, id, timeout);
  const created = row.result?.createdIds;
  if (row.status === 'succeeded' && created?.length) {
    await waitUntil(async () => {
      const have = new Set((await readObjects(rt, row.board_id, row.requested_by)).map((o) => o.id));
      return created.every((c) => have.has(c));
    }, { timeout: 5000, label: 'the committed result to reach the live document' });
  }
  return row;
}

/**
 * The AI job queue is global (a worker claims ANY queued job in the database), so test FILES that run an in-process worker must not
 * overlap. This takes a MySQL named lock on a dedicated connection and keeps it until release() (and releases it if the process dies).
 */
/**
 * Files that run an AI worker queue behind one MySQL named lock (workers claim ANY queued job, so two of them must not overlap).
 * The wait can legitimately take minutes while other files hold it, so ONLY the hooks that take the lock get this long timeout;
 * every other hook keeps the 30 s default and a genuine hang elsewhere still fails fast. The lock itself waits at most 600 s.
 */
export const AI_LOCK_WAIT_MS = 620_000;

export async function lockAiTests(pool, { waitMs = 600_000, sliceSeconds = 10 } = {}) {
  const conn = await pool.getConnection();
  // Wait in short slices instead of one 600 s GET_LOCK: a hosted database sits behind a load balancer that silently drops a connection
  // after minutes without traffic, and a single long wait would look exactly like that (and could not be diagnosed). Each slice is a real
  // round trip, and the wait is still bounded by `waitMs`.
  const deadline = Date.now() + waitMs;
  try {
    for (;;) {
      const [[row]] = await conn.query("SELECT GET_LOCK('mirro_ai_tests', ?) AS got", [sliceSeconds]);
      if (Number(row.got) === 1) break;
      if (Date.now() > deadline) throw new Error(`could not get the AI test lock within ${Math.round(waitMs / 1000)} s (another test file holds it)`);
    }
  } catch (err) {
    conn.release();
    throw err;
  }
  return async () => {
    await conn.query("SELECT RELEASE_LOCK('mirro_ai_tests')").catch(() => {});
    conn.release();
  };
}
