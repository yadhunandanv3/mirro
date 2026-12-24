/**
 * SQL for ai_jobs on the worker's side. Every state change names the worker (`locked_by`) and the expected status, so a worker
 * that lost its lease (another worker claimed the job, or the reaper requeued it) changes nothing.
 * No transaction is ever held open while waiting for the AI provider.
 */
const ACTIVE = "status IN ('running','applying')";

/** One notification per user and job, ever: INSERT IGNORE on UNIQUE(user_id, type, ai_job_id). Only terminal outcomes call this. */
const NOTIFY = "INSERT IGNORE INTO notifications (id, user_id, type, board_id, ai_job_id) SELECT UUID(), requested_by, ?, board_id, id FROM ai_jobs WHERE id = ?";

/** Run `update` and, only if it changed the row, the notification, in one transaction. */
async function finishWithNotice(pool, update, params, type, jobId) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [res] = await conn.query(update, params);
    if (res.affectedRows === 1) await conn.query(NOTIFY, [type, jobId]);
    await conn.commit();
    return res.affectedRows === 1;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

const parseJson = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
export const hydrate = (row) => row && { ...row, params: parseJson(row.params), result: row.result == null ? null : parseJson(row.result) };

export function createJobStore(pool, { workerId, leaseMs }) {
  const leaseSql = `UTC_TIMESTAMP(3) + INTERVAL ${Math.max(1, Math.round(leaseMs / 1000))} SECOND`;
  return {
    /** Atomically take the oldest due queued job. Exactly one worker sees affectedRows = 1. */
    async claim() {
      const [rows] = await pool.query("SELECT id FROM ai_jobs WHERE status = 'queued' AND next_run_at <= UTC_TIMESTAMP(3) AND cancel_requested = 0 ORDER BY created_at LIMIT 5");
      for (const { id } of rows) {
        const [res] = await pool.query(
          `UPDATE ai_jobs SET status = 'running', locked_by = ?, lease_expires_at = ${leaseSql}, attempts = attempts + 1, started_at = COALESCE(started_at, UTC_TIMESTAMP(3)), stage = 'reading', progress = 15
            WHERE id = ? AND status = 'queued' AND next_run_at <= UTC_TIMESTAMP(3)`,
          [workerId, id],
        );
        if (res.affectedRows === 1) {
          const [[job]] = await pool.query('SELECT * FROM ai_jobs WHERE id = ?', [id]);
          return hydrate(job);
        }
      }
      return null;
    },

    /** Extend the lease. false = this worker no longer holds the job. */
    async heartbeat(id) {
      const [res] = await pool.query(`UPDATE ai_jobs SET lease_expires_at = ${leaseSql} WHERE id = ? AND locked_by = ? AND ${ACTIVE}`, [id, workerId]);
      return res.affectedRows === 1;
    },

    /** Record a real stage. Returns {held, cancel}: whether the lease is still ours and whether cancellation was requested. */
    async setStage(id, stage, progress, status = 'running') {
      const [res] = await pool.query(`UPDATE ai_jobs SET stage = ?, progress = ?, status = ? WHERE id = ? AND locked_by = ? AND ${ACTIVE}`, [stage, progress, status, id, workerId]);
      if (res.affectedRows !== 1) return { held: false, cancel: false };
      const [[row]] = await pool.query('SELECT cancel_requested FROM ai_jobs WHERE id = ?', [id]);
      return { held: true, cancel: Boolean(row.cancel_requested) };
    },

    async savePlan(id, plan) {
      const [res] = await pool.query(`UPDATE ai_jobs SET result = ? WHERE id = ? AND locked_by = ? AND ${ACTIVE}`, [JSON.stringify({ plan }), id, workerId]);
      return res.affectedRows === 1;
    },

    /** Give the job back to the queue for a later attempt (rate limit, transient failure). `countAttempt:false` keeps the attempt budget. */
    async requeue(id, { delayMs, stage, errorCode = null, errorMessage = null, countAttempt = true }) {
      const [res] = await pool.query(
        `UPDATE ai_jobs SET status = 'queued', stage = ?, progress = 0, locked_by = NULL, lease_expires_at = NULL,
                next_run_at = UTC_TIMESTAMP(3) + INTERVAL ? MICROSECOND, error_code = ?, error_message = ?, attempts = GREATEST(attempts - ?, 0)
          WHERE id = ? AND locked_by = ? AND ${ACTIVE}`,
        [stage, Math.max(0, Math.round(delayMs)) * 1000, errorCode, errorMessage ? errorMessage.slice(0, 500) : null, countAttempt ? 0 : 1, id, workerId],
      );
      return res.affectedRows === 1;
    },

    async fail(id, code, message) {
      return finishWithNotice(
        pool,
        `UPDATE ai_jobs SET status = 'failed', stage = 'failed', error_code = ?, error_message = ?, active_board_id = NULL, finished_at = UTC_TIMESTAMP(3), locked_by = NULL, lease_expires_at = NULL
          WHERE id = ? AND locked_by = ? AND ${ACTIVE}`,
        [code, String(message).slice(0, 500), id, workerId],
        'ai_failed',
        id,
      );
    },

    async cancel(id, code = 'canceled', message = 'The job was canceled') {
      const [res] = await pool.query(
        `UPDATE ai_jobs SET status = 'canceled', stage = 'canceled', error_code = ?, error_message = ?, active_board_id = NULL, finished_at = UTC_TIMESTAMP(3), locked_by = NULL, lease_expires_at = NULL
          WHERE id = ? AND locked_by = ? AND ${ACTIVE}`,
        [code, message, id, workerId],
      );
      return res.affectedRows === 1;
    },

    /** Completed without changing the board (for example an empty board). */
    async succeedWithoutChange(id, result) {
      return finishWithNotice(
        pool,
        `UPDATE ai_jobs SET status = 'succeeded', stage = 'done', progress = 100, result = ?, error_code = NULL, error_message = NULL, active_board_id = NULL, finished_at = UTC_TIMESTAMP(3), locked_by = NULL, lease_expires_at = NULL
          WHERE id = ? AND locked_by = ? AND ${ACTIVE}`,
        [JSON.stringify(result), id, workerId],
        'ai_done',
        id,
      );
    },

    async get(id) {
      const [[row]] = await pool.query('SELECT * FROM ai_jobs WHERE id = ?', [id]);
      return hydrate(row);
    },

    /**
     * Abandoned work: a lease that ran out. Safe because realtime refuses an apply from a worker that does not hold the lease,
     * and it commits the job's result and the board change in ONE transaction (so a job with an operation is already succeeded).
     * Also expires jobs that sat in the queue for too long (for example when no worker ran).
     */
    async reap({ maxAttempts, queuedTtlMs }) {
      const out = { requeued: 0, failed: 0, expired: 0, recovered: 0 };
      const [stale] = await pool.query(`SELECT id, attempts FROM ai_jobs WHERE ${ACTIVE} AND lease_expires_at < UTC_TIMESTAMP(3)`);
      for (const job of stale) {
        const [[op]] = await pool.query('SELECT id FROM ai_operations WHERE job_id = ?', [job.id]);
        if (op) {
          const ok = await finishWithNotice(pool, "UPDATE ai_jobs SET status = 'succeeded', stage = 'done', progress = 100, active_board_id = NULL, finished_at = UTC_TIMESTAMP(3), locked_by = NULL, lease_expires_at = NULL WHERE id = ? AND status IN ('running','applying')", [job.id], 'ai_done', job.id);
          out.recovered += ok ? 1 : 0;
        } else if (job.attempts >= maxAttempts) {
          const ok = await finishWithNotice(
            pool,
            `UPDATE ai_jobs SET status = 'failed', stage = 'failed', error_code = 'lease_expired', error_message = 'The worker stopped responding and the job ran out of attempts', active_board_id = NULL, finished_at = UTC_TIMESTAMP(3), locked_by = NULL, lease_expires_at = NULL
              WHERE id = ? AND ${ACTIVE} AND lease_expires_at < UTC_TIMESTAMP(3)`,
            [job.id],
            'ai_failed',
            job.id,
          );
          out.failed += ok ? 1 : 0;
        } else {
          const [res] = await pool.query(
            `UPDATE ai_jobs SET status = 'queued', stage = 'queued', progress = 0, locked_by = NULL, lease_expires_at = NULL, next_run_at = UTC_TIMESTAMP(3)
              WHERE id = ? AND ${ACTIVE} AND lease_expires_at < UTC_TIMESTAMP(3)`,
            [job.id],
          );
          out.requeued += res.affectedRows;
        }
      }
      const [waiting] = await pool.query("SELECT id FROM ai_jobs WHERE status = 'queued' AND created_at < (UTC_TIMESTAMP(3) - INTERVAL ? SECOND)", [Math.round(queuedTtlMs / 1000)]);
      for (const { id } of waiting) {
        const ok = await finishWithNotice(
          pool,
          "UPDATE ai_jobs SET status = 'failed', stage = 'failed', error_code = 'expired', error_message = 'The job waited too long and was dropped', active_board_id = NULL, finished_at = UTC_TIMESTAMP(3) WHERE id = ? AND status = 'queued'",
          [id],
          'ai_failed',
          id,
        );
        out.expired += ok ? 1 : 0;
      }
      return out;
    },
  };
}
