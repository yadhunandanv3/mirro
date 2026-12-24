import crypto from 'node:crypto';
import { AI_ACTIVE_STATUSES, AI_LIMITS, AI_STAGES } from '@mirro/shared/ai';
import { AppError, notFound } from '@mirro/shared/errors';
import { getBoardAccess } from '@mirro/shared/access';
import { can } from '@mirro/shared/roles';

const STALE_QUEUED_MS = 15 * 60_000;
const parseJson = (v) => (v == null ? null : typeof v === 'string' ? JSON.parse(v) : v);
const iso = (d) => (d ? new Date(d).toISOString() : null);

/** Stable hash of "who wants what": an identical active request is answered with the existing job. */
export function requestHash(boardId, type, params) {
  const norm = { type, boardId, ...(type === 'cluster' ? { selectedIds: [...params.selectedIds].sort() } : {}), ...(type === 'diagram' ? { prompt: params.prompt.replace(/\s+/g, ' ').trim().toLowerCase() } : {}) };
  return crypto.createHash('sha256').update(JSON.stringify(norm)).digest('hex');
}

/**
 * AI job requests (the Express side). It creates jobs, reports them and forwards undo and redo to the realtime service. It
 * never talks to the AI provider and never touches board content except to READ the selected notes through the realtime
 * gateway (as the requesting user).
 */
export function createAiService({ db, config, gateway }) {
  const describe = (row, now = Date.now()) => {
    const result = parseJson(row.result);
    const waiting = row.status === 'queued' && new Date(row.next_run_at).getTime() > now + 500;
    const params = parseJson(row.params) ?? {};
    const state = row.op_state ?? null;
    // An operation older than the latest restore refers to objects the restore replaced: it can no longer be undone or redone.
    const stale = Boolean(row.op_created_at && row.restored_at && new Date(row.op_created_at).getTime() < new Date(row.restored_at).getTime());
    return {
      id: row.id,
      boardId: row.board_id,
      type: row.type,
      status: row.status,
      stage: row.stage,
      stageLabel: AI_STAGES[row.stage] ?? row.stage,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      retryAt: waiting ? iso(row.next_run_at) : null,
      error: row.error_code ? { code: row.error_code, message: row.error_message } : null,
      request: row.type === 'diagram' ? { prompt: params.prompt, viewport: params.viewport ?? null } : row.type === 'cluster' ? { notes: params.selectedIds?.length ?? 0, selectedIds: params.selectedIds ?? [] } : {},
      requestedBy: { id: row.requested_by, name: row.requested_by_name ?? null },
      createdAt: iso(row.created_at),
      finishedAt: iso(row.finished_at),
      cancelRequested: Boolean(row.cancel_requested),
      result: result && !result.plan ? { counts: result.counts ?? null, bounds: result.bounds ?? null, createdIds: result.createdIds?.slice(0, 500) ?? [], skipped: result.skipped ?? [], meta: result.meta ?? null, summary: result.summary ?? null, empty: result.empty ?? false, message: result.message ?? null } : null,
      operation: row.op_state ? { state, stale, canUndo: !stale && row.status === 'succeeded' && state === 'applied', canRedo: !stale && row.status === 'succeeded' && state === 'undone', skipped: parseJson(row.op_skipped) } : null,
    };
  };

  const SELECT = `SELECT j.*, u.display_name AS requested_by_name, o.state AS op_state, o.skipped AS op_skipped, o.created_at AS op_created_at, b.restored_at
                    FROM ai_jobs j JOIN users u ON u.id = j.requested_by JOIN boards b ON b.id = j.board_id LEFT JOIN ai_operations o ON o.job_id = j.id`;

  async function activeJob(boardId) {
    const [rows] = await db.execute(`${SELECT} WHERE j.active_board_id = ?`, [boardId]);
    return rows[0] ?? null;
  }

  async function quota() {
    const accountedModel = config.ai.model ?? 'unknown'; // per model, matching the worker's accounting
    const [[day]] = await db.query('SELECT COUNT(*) AS n FROM ai_usage_log WHERE day_utc = UTC_DATE() AND model = ?', [accountedModel]);
    const [[minute]] = await db.query('SELECT COUNT(*) AS n FROM ai_usage_log WHERE called_at > (UTC_TIMESTAMP(3) - INTERVAL 60 SECOND) AND model = ?', [accountedModel]);
    return { perMinuteLimit: config.ai.rpmLimit, usedLastMinute: Number(minute.n), dailyLimit: config.ai.dailyLimit, usedToday: Number(day.n) };
  }

  return {
    describe,
    quota,
    available: config.ai.configured,

    async prepareCluster({ boardId, userId, selectedIds }) {
      const objects = await gateway.listObjects({ boardId, actorUserId: userId, ids: selectedIds });
      const eligible = objects.filter((o) => o.type === 'sticky').map((o) => o.id);
      if (eligible.length < AI_LIMITS.clusterMinNotes) throw new AppError(400, 'not_enough_notes', `Select at least ${AI_LIMITS.clusterMinNotes} sticky notes (${eligible.length} of the selection are sticky notes)`);
      return { selectedIds: eligible };
    },

    /** Create a job, or return the identical one that is already active. @returns {{job, duplicate:boolean}} */
    async create({ board, user, type, params }) {
      if (!config.ai.configured) throw new AppError(503, 'ai_unavailable', 'AI is not configured on this server');
      const hash = requestHash(board.id, type, params);
      const id = crypto.randomUUID();
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await db.execute(
            `INSERT INTO ai_jobs (id, board_id, requested_by, type, params, request_hash, status, stage, progress, active_board_id, next_run_at)
             VALUES (?, ?, ?, ?, ?, ?, 'queued', 'queued', 0, ?, UTC_TIMESTAMP(3))`,
            [id, board.id, user.id, type, JSON.stringify(params), hash, board.id],
          );
          const [[row]] = await db.execute(`${SELECT} WHERE j.id = ?`, [id]);
          return { job: describe(row), duplicate: false };
        } catch (err) {
          if (err?.code !== 'ER_DUP_ENTRY') throw err;
          const active = await activeJob(board.id);
          if (!active) continue; // it finished between the insert and the lookup: try once more
          if (active.request_hash === hash && active.type === type) return { job: describe(active), duplicate: true };
          if (active.status === 'queued' && Date.now() - new Date(active.created_at).getTime() > STALE_QUEUED_MS) {
            await db.execute("UPDATE ai_jobs SET status = 'canceled', stage = 'canceled', error_code = 'expired', error_message = 'The job waited too long and was dropped', active_board_id = NULL, finished_at = UTC_TIMESTAMP(3) WHERE id = ? AND status = 'queued'", [active.id]);
            continue;
          }
          throw new AppError(409, 'ai_busy', 'Mirro AI is already working on this board. Wait for it to finish or cancel it.', { activeJobId: active.id, type: active.type, status: active.status });
        }
      }
      throw new AppError(409, 'ai_busy', 'Mirro AI is already working on this board.');
    },

    async list(boardId, limit = 20) {
      const [rows] = await db.query(`${SELECT} WHERE j.board_id = ? ORDER BY j.created_at DESC LIMIT ${Math.min(50, Math.max(1, Number(limit) || 20))}`, [boardId]);
      return rows.map((r) => describe(r));
    },

    async get(id) {
      const [rows] = await db.execute(`${SELECT} WHERE j.id = ?`, [id]);
      return rows[0] ?? null;
    },

    /** Load a job for a user: 404 when they have no access to its board (never reveal other boards' jobs), 403 when their role is too low. */
    async getForUser(jobId, userId, action = 'ai.run') {
      const row = await this.get(jobId);
      if (!row) throw notFound('Job not found');
      const access = await getBoardAccess(db, userId, row.board_id);
      if (!access.exists || access.deleted || !access.role) throw notFound('Job not found');
      if (!can(access.role, action)) throw new AppError(403, 'forbidden', 'You do not have permission to do that');
      return row;
    },

    async cancel(row) {
      const [queued] = await db.execute(
        "UPDATE ai_jobs SET status = 'canceled', stage = 'canceled', error_code = 'canceled', error_message = 'Canceled by a collaborator', cancel_requested = 1, active_board_id = NULL, finished_at = UTC_TIMESTAMP(3) WHERE id = ? AND status = 'queued'",
        [row.id],
      );
      if (!queued.affectedRows) await db.execute("UPDATE ai_jobs SET cancel_requested = 1 WHERE id = ? AND status IN ('running','applying')", [row.id]);
      return describe(await this.get(row.id));
    },

    isActive: (row) => AI_ACTIVE_STATUSES.includes(row.status),

    async undo(row, userId) {
      return gateway.aiUndo({ boardId: row.board_id, jobId: row.id, actorUserId: userId });
    },
    async redo(row, userId) {
      return gateway.aiRedo({ boardId: row.board_id, jobId: row.id, actorUserId: userId });
    },
  };
}
