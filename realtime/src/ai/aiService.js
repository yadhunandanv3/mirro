import crypto from 'node:crypto';
import * as Y from 'yjs';
import { applyRequestSchema } from '@mirro/shared/ai';
import { getBoardAccess } from '@mirro/shared/access';
import { can } from '@mirro/shared/roles';
import { GatewayError } from '../gateway/boardGateway.js';
import { CommitTimeoutError } from '../persistence/boardPersistence.js';
import { RoomUnavailable } from '../rooms/roomRegistry.js';
import * as store from '../persistence/store.js';
import { AI_ORIGIN, ApplyError, applyOps, boundsOfCreated, forkOf, redoOperation, undoOperation } from './applyOps.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

/** Thrown inside the commit transaction to roll it back on purpose (nothing is written, nothing is fatal). */
class Rollback extends Error {
  constructor(status, code, message) {
    super(message);
    this.expected = true;
    this.status = status;
    this.code = code;
  }
}

/**
 * Applies, undoes and redoes AI operations on a board (architecture section 13.4 and 13.5).
 *
 * Every operation is a "transaction slot" of the room (Room.exclusive): the write gate holds human edits and REST writes,
 * pending edits are flushed to MySQL, then
 *   fork the committed state -> run the operations on the fork -> capture the Yjs delta ->
 *   ONE MySQL transaction (board update row + ai_operations + ai_jobs, with the lease verified inside it) ->
 *   only then apply the committed delta to the live document (everyone receives it as a normal Yjs update).
 * The network call to the AI provider happened long before and outside all of this, so people keep editing while Gemini thinks.
 */
export class AiService {
  constructor({ db, registry, log }) {
    this.db = db;
    this.registry = registry;
    this.log = log;
  }

  async _room(boardId) {
    try {
      return await this.registry.acquire(boardId);
    } catch (err) {
      if (err instanceof RoomUnavailable) throw new GatewayError(503, 'room_unavailable', 'This board is temporarily unavailable');
      throw err;
    }
  }

  async _roleOk(actorUserId, boardId, action) {
    if (typeof boardId !== 'string' || !UUID.test(boardId)) throw new GatewayError(404, 'board_not_found', 'Board not found');
    if (typeof actorUserId !== 'string' || !UUID.test(actorUserId)) throw new GatewayError(401, 'actor_required', 'A valid acting user is required');
    const access = await getBoardAccess(this.db, actorUserId, boardId);
    if (!access.exists || access.deleted) throw new GatewayError(404, 'board_not_found', 'Board not found');
    return Boolean(access.role && can(access.role, action));
  }

  _wrap(err, room) {
    if (err instanceof GatewayError) return err;
    if (err instanceof ApplyError) return new GatewayError(err.status, err.code, err.message);
    if (err instanceof Rollback) return new GatewayError(err.status, err.code, err.message);
    if (err instanceof CommitTimeoutError) return new GatewayError(503, 'not_durable', err.message);
    this.log.error('ai operation failed', { boardId: room?.boardId, err });
    return new GatewayError(503, 'persistence_unavailable', 'The AI change could not be saved');
  }

  async _operation(jobId, { forUpdate = false, conn = this.db } = {}) {
    const [rows] = await conn.execute(`SELECT * FROM ai_operations WHERE job_id = ?${forUpdate ? ' FOR UPDATE' : ''}`, [jobId]);
    return rows[0] ?? null;
  }

  async _job(jobId, boardId) {
    const [rows] = await this.db.execute('SELECT * FROM ai_jobs WHERE id = ? AND board_id = ?', [jobId, boardId]);
    return rows[0] ?? null;
  }

  // ---- apply ---------------------------------------------------------------------------------------------------------

  async apply({ boardId, actorUserId, body }) {
    const parsed = applyRequestSchema.safeParse(body ?? {});
    if (!parsed.success) throw new GatewayError(400, 'validation_failed', parsed.error.issues[0]?.message ?? 'Invalid AI operations');
    const req = parsed.data;
    if (!(await this._roleOk(actorUserId, boardId, 'ai.run'))) {
      await this._settleJob(req.jobId, boardId, 'canceled', 'permission_revoked', 'You no longer have permission to use AI on this board');
      throw new GatewayError(403, 'forbidden', 'You do not have permission to use AI on this board');
    }
    const room = await this._room(boardId);
    try {
      return await room.exclusive(async () => {
        // 1. idempotency: this job may already have been applied (a retry after a lost answer, or a crash after the commit)
        const done = await this._operation(req.jobId);
        if (done) return this._republish(room, done);

        // 2. the job, the lease and the requester
        const job = await this._job(req.jobId, boardId);
        if (!job) throw new GatewayError(404, 'job_not_found', 'Job not found');
        if (job.requested_by !== actorUserId) throw new GatewayError(403, 'forbidden', 'This job belongs to another user');
        if (job.type !== req.type) throw new GatewayError(400, 'validation_failed', 'The job type does not match');
        if (!['running', 'applying'].includes(job.status) || job.locked_by !== req.workerId || new Date(job.lease_expires_at).getTime() <= Date.now()) throw new GatewayError(409, 'lease_lost', 'This worker no longer holds the job');
        if (job.cancel_requested) {
          await this._settleJob(req.jobId, boardId, 'canceled', 'canceled', 'The job was canceled');
          throw new GatewayError(409, 'canceled', 'The job was canceled');
        }
        // 2b. a job that started before a restore worked against a board that no longer exists in that form: it is not applied
        const [[restoreInfo]] = await this.db.execute('SELECT restore_generation, restored_at FROM boards WHERE id = ?', [boardId]);
        if (restoreInfo?.restored_at && new Date(job.created_at).getTime() < new Date(restoreInfo.restored_at).getTime()) {
          await this._settleJob(req.jobId, boardId, 'canceled', 'board_restored', 'A version was restored while this job ran, so its result was not applied');
          throw new GatewayError(409, 'board_restored', 'A version was restored while this job ran');
        }
        // 3. permissions are re-read from MySQL immediately before applying (the check above may be old by now)
        if (!(await this._roleOk(actorUserId, boardId, 'ai.run'))) {
          await this._settleJob(req.jobId, boardId, 'canceled', 'permission_revoked', 'You no longer have permission to use AI on this board');
          throw new GatewayError(403, 'forbidden', 'You do not have permission to use AI on this board');
        }

        // 4. fork the committed state and apply the operations there
        const fork = forkOf(room.doc);
        const before = Y.encodeStateVector(fork);
        const rec = applyOps(fork, req.ops, { jobId: req.jobId, userId: actorUserId });
        const delta = Y.encodeStateAsUpdate(fork, before);
        const bounds = boundsOfCreated(fork, rec.createdIds) ?? req.bounds ?? null;
        const result = {
          createdIds: rec.createdIds,
          movedIds: rec.movedIds,
          bounds,
          counts: { created: rec.createdIds.length, moved: rec.movedIds.length, skipped: rec.skipped.length },
          skipped: rec.skipped.slice(0, 50),
          ...(req.meta ? { meta: req.meta } : {}),
          ...(req.summary ? { summary: req.summary } : {}),
        };
        const operationId = crypto.randomUUID();
        fork.destroy();

        // 5. ONE MySQL transaction: the board update, the operation record and the finished job
        let seqCommitted;
        try {
          seqCommitted = await room.persistence.commitExternal({
            data: delta,
            kind: 'ai',
            actorUserId,
            refId: req.jobId,
            inTransaction: async (conn, seq) => {
              await conn.execute(
                `INSERT INTO ai_operations (id, job_id, board_id, update_seq, state, forward_ops, inverse_ops, created_hashes, created_state, skipped, cas_version, operation_version, applied_by)
                 VALUES (?, ?, ?, ?, 'applied', ?, ?, ?, ?, ?, 1, 1, ?)`,
                [operationId, req.jobId, boardId, seq, JSON.stringify(rec.forward), JSON.stringify(rec.inverse), JSON.stringify(rec.hashes), JSON.stringify(rec.state), JSON.stringify({ apply: rec.skipped, undo: [], redo: [] }), actorUserId],
              );
              const [res] = await conn.execute(
                `UPDATE ai_jobs SET status = 'succeeded', stage = 'done', progress = 100, result = ?, error_code = NULL, error_message = NULL, active_board_id = NULL,
                        finished_at = UTC_TIMESTAMP(3), locked_by = NULL, lease_expires_at = NULL
                  WHERE id = ? AND locked_by = ? AND status IN ('running','applying') AND cancel_requested = 0 AND lease_expires_at > UTC_TIMESTAMP(3)`,
                [JSON.stringify(result), req.jobId, req.workerId],
              );
              if (res.affectedRows !== 1) throw new Rollback(409, 'lease_lost', 'The job lease was lost before the commit');
              // Phase 8: the requester is told in the SAME transaction (UNIQUE(user_id, type, ai_job_id) makes a retry harmless)
              await conn.execute("INSERT IGNORE INTO notifications (id, user_id, type, board_id, ai_job_id) SELECT UUID(), requested_by, 'ai_done', board_id, id FROM ai_jobs WHERE id = ?", [req.jobId]);
            },
          });
        } catch (err) {
          if (err?.code === 'ER_DUP_ENTRY' && String(err.message).includes('uq_ai_operations_job')) {
            const existing = await this._operation(req.jobId);
            if (existing) return this._republish(room, existing);
          }
          throw err;
        }

        // 6. publish the committed delta to the live document: everyone receives it as a normal sync update
        room.publishCommitted(delta, AI_ORIGIN);
        this.log.info('ai operation applied', { boardId, jobId: req.jobId, type: req.type, seq: seqCommitted, created: rec.createdIds.length, skipped: rec.skipped.length });
        return { applied: true, jobId: req.jobId, operationId, seq: seqCommitted, ...result };
      });
    } catch (err) {
      throw this._wrap(err, room);
    }
  }

  /** The job is already applied (committed earlier). Make sure the live document has it (a no-op when it does) and return the stored result. */
  async _republish(room, op) {
    const row = await store.getUpdate(this.db, room.boardId, Number(op.update_seq));
    if (row) room.publishCommitted(new Uint8Array(row.data), AI_ORIGIN);
    const [[job]] = await this.db.execute('SELECT result FROM ai_jobs WHERE id = ?', [op.job_id]);
    return { applied: true, duplicate: true, jobId: op.job_id, operationId: op.id, seq: Number(op.update_seq), ...(parse(job?.result) ?? {}) };
  }

  async _settleJob(jobId, boardId, status, code, message) {
    await this.db.execute(
      `UPDATE ai_jobs SET status = ?, stage = ?, error_code = ?, error_message = ?, active_board_id = NULL, finished_at = UTC_TIMESTAMP(3), locked_by = NULL, lease_expires_at = NULL
        WHERE id = ? AND board_id = ? AND status IN ('queued','running','applying')`,
      [status, status, code, message, jobId, boardId],
    );
  }

  // ---- undo and redo ---------------------------------------------------------------------------------------------------

  undo(args) {
    return this._reverse({ ...args, kind: 'undo' });
  }

  redo(args) {
    return this._reverse({ ...args, kind: 'redo' });
  }

  async _reverse({ boardId, jobId, actorUserId, kind }) {
    if (typeof jobId !== 'string' || !UUID.test(jobId)) throw new GatewayError(404, 'job_not_found', 'Job not found');
    if (!(await this._roleOk(actorUserId, boardId, 'ai.undo'))) throw new GatewayError(403, 'forbidden', 'You do not have permission to undo AI changes');
    const job = await this._job(jobId, boardId);
    if (!job) throw new GatewayError(404, 'job_not_found', 'Job not found');
    const room = await this._room(boardId);
    try {
      return await room.exclusive(async () => {
        const op = await this._operation(jobId);
        if (!op) throw new GatewayError(409, 'not_applied', 'This AI job did not change the board, so there is nothing to undo');
        const [[restoreInfo]] = await this.db.execute('SELECT restored_at FROM boards WHERE id = ?', [boardId]);
        if (restoreInfo?.restored_at && new Date(op.created_at).getTime() < new Date(restoreInfo.restored_at).getTime()) {
          throw new GatewayError(409, 'stale_after_restore', 'A version was restored after this AI change, so it can no longer be undone or redone');
        }
        const target = kind === 'undo' ? 'undone' : 'applied';
        if (op.state === target) return { state: op.state, changed: false, idempotent: true, jobId, reverted: 0, skipped: parse(op.skipped)[kind] ?? [] };
        if (!(await this._roleOk(actorUserId, boardId, 'ai.undo'))) throw new GatewayError(403, 'forbidden', 'You do not have permission to undo AI changes');

        const record = { forward: parse(op.forward_ops), hashes: parse(op.created_hashes), state: parse(op.created_state) };
        const fork = forkOf(room.doc);
        const before = Y.encodeStateVector(fork);
        const out = kind === 'undo' ? undoOperation(fork, record) : redoOperation(fork, record);
        const delta = Y.encodeStateAsUpdate(fork, before);
        fork.destroy();
        const skippedAll = parse(op.skipped);
        skippedAll[kind] = out.skipped.slice(0, 50);
        const seq = await room.persistence.commitExternal({
          data: delta,
          kind: kind === 'undo' ? 'ai_undo' : 'ai_redo',
          actorUserId,
          refId: jobId,
          inTransaction: async (conn) => {
            const locked = await this._operation(jobId, { forUpdate: true, conn });
            if (!locked || locked.cas_version !== op.cas_version) throw new Rollback(409, 'conflict', 'The AI operation was changed by someone else; please retry');
            await conn.execute('UPDATE ai_operations SET state = ?, created_state = ?, skipped = ?, cas_version = cas_version + 1 WHERE id = ?', [target, JSON.stringify(out.state), JSON.stringify(skippedAll), op.id]);
          },
        });
        room.publishCommitted(delta, AI_ORIGIN);
        const count = (kind === 'undo' ? out.reverted : out.applied).length;
        this.log.info(`ai operation ${kind}`, { boardId, jobId, seq, changed: count, skipped: out.skipped.length });
        return { state: target, changed: true, idempotent: false, jobId, seq, [kind === 'undo' ? 'reverted' : 'applied']: count, reverted: kind === 'undo' ? count : undefined, skipped: out.skipped };
      });
    } catch (err) {
      throw this._wrap(err, room);
    }
  }
}
