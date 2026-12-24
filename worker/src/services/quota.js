/**
 * Persistent free-tier accounting. EVERY provider request is reserved here BEFORE it is sent, in MySQL, so the limits
 *   - hold across worker restarts and several worker processes,
 *   - count retries and failed attempts (a request that fails still used quota),
 *   - cannot be raced (a named lock serialises the check-and-reserve).
 * Two budgets: `rpmLimit` requests in any rolling 60 seconds (default 10, under Google's 15) and `dailyLimit` requests per UTC
 * day (default 400, under Google's 500).
 */
const LOCK = 'mirro_ai_quota';

export function createQuota({ pool, rpmLimit, dailyLimit, model }) {
  // The budgets are PER MODEL, as Google's are: rows of other models (for example the test provider's "test-model") are neither
  // counted nor touched, so automated tests can never consume or erase the real model's accounting.
  const accountedModel = model ?? 'unknown';
  async function withLock(fn) {
    const conn = await pool.getConnection();
    try {
      const [[row]] = await conn.query('SELECT GET_LOCK(?, 5) AS got', [LOCK]);
      if (row.got !== 1) throw new Error('could not take the AI quota lock');
      try {
        return await fn(conn);
      } finally {
        await conn.query('SELECT RELEASE_LOCK(?)', [LOCK]).catch(() => {});
      }
    } finally {
      conn.release();
    }
  }

  return {
    rpmLimit,
    dailyLimit,

    /** @returns {{ok:true, id:number} | {ok:false, reason:'rate'|'daily', retryAt?: Date}} */
    reserve(jobId) {
      return withLock(async (conn) => {
        const [[day]] = await conn.query('SELECT COUNT(*) AS n FROM ai_usage_log WHERE day_utc = UTC_DATE() AND model = ?', [accountedModel]);
        if (Number(day.n) >= dailyLimit) return { ok: false, reason: 'daily' };
        const [[minute]] = await conn.query('SELECT COUNT(*) AS n, MIN(called_at) AS oldest FROM ai_usage_log WHERE called_at > (UTC_TIMESTAMP(3) - INTERVAL 60 SECOND) AND model = ?', [accountedModel]);
        if (Number(minute.n) >= rpmLimit) {
          const oldest = new Date(minute.oldest);
          return { ok: false, reason: 'rate', retryAt: new Date(oldest.getTime() + 60_000 + 250) };
        }
        const [res] = await conn.query('INSERT INTO ai_usage_log (called_at, day_utc, job_id, model) VALUES (UTC_TIMESTAMP(3), UTC_DATE(), ?, ?)', [jobId, model ?? 'unknown']);
        return { ok: true, id: Number(res.insertId) };
      });
    },

    async finish(id, { outcome, httpStatus = null, usage = null, latencyMs = null }) {
      await pool.query('UPDATE ai_usage_log SET outcome = ?, http_status = ?, prompt_tokens = ?, output_tokens = ?, latency_ms = ? WHERE id = ?', [
        outcome,
        httpStatus,
        usage?.promptTokens ?? null,
        usage?.outputTokens ?? null,
        latencyMs,
        id,
      ]);
    },

    async snapshot() {
      const [[day]] = await pool.query('SELECT COUNT(*) AS n FROM ai_usage_log WHERE day_utc = UTC_DATE() AND model = ?', [accountedModel]);
      const [[minute]] = await pool.query('SELECT COUNT(*) AS n FROM ai_usage_log WHERE called_at > (UTC_TIMESTAMP(3) - INTERVAL 60 SECOND) AND model = ?', [accountedModel]);
      return { perMinuteLimit: rpmLimit, usedLastMinute: Number(minute.n), dailyLimit, usedToday: Number(day.n) };
    },
  };
}
