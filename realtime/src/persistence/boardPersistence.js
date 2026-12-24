import crypto from 'node:crypto';
import * as Y from 'yjs';
import { VERSION_RETENTION } from '@mirro/shared';
import { getObjects } from '@mirro/shared/doc';
import { withTransaction } from '@mirro/shared/db';
import { replayBoard } from './loader.js';
import * as store from './store.js';

/** Another process wrote to the same board's log (or the log was altered): this writer must stop. */
export class DualWriterError extends Error {
  constructor(boardId, seq) {
    super(`update ${seq} of board ${boardId} already exists with different content (a second writer?)`);
    this.name = 'DualWriterError';
  }
}

const isFatal = (err) => err instanceof DualWriterError || err?.code === 'ER_NO_REFERENCED_ROW_2' || err?.code === 'ER_ROW_IS_REFERENCED_2';

/** Runs async functions one at a time, in order. */
class Mutex {
  constructor() {
    this._tail = Promise.resolve();
  }

  run(fn) {
    const result = this._tail.then(fn, fn);
    this._tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

const emptyBatch = () => ({ updates: [], bytes: 0, callbacks: [] });

/** A caller waited for durability and the commit did not happen in time. The update may still be committed later. */
export class CommitTimeoutError extends Error {
  constructor(ms) {
    super(`the update was applied but is not durable yet (no database commit within ${ms} ms)`);
    this.name = 'CommitTimeoutError';
  }
}

/**
 * Durable persistence for ONE board.
 *
 * Group commit: updates accumulate for `flushMs` (or until `flushBytes`), are merged with Y.mergeUpdates and written as ONE
 * row in ONE MySQL transaction. Callbacks registered with onCommit() run ONLY after that transaction committed, which is
 * what acknowledgements to clients are built on. A failed write keeps the batch (nothing is acknowledged), reports
 * "degraded", and retries with exponential backoff; the sequence number is only consumed by a successful commit, and a retry
 * after an ambiguous failure is recognised by finding the identical row already stored.
 *
 * Compaction builds a snapshot from the DATABASE (previous snapshot + committed rows up to the watermark S), never from the
 * live document, so a snapshot can never contain uncommitted edits.
 */
export class BoardPersistence {
  constructor({ db, boardId, lastSeq, snapshotSeq, rowsSince, bytesSince, config, log, onStatus, onFatal, onOverload }) {
    this.db = db;
    this.boardId = boardId;
    this.cfg = config;
    this.log = log;
    this.onStatus = onStatus ?? (() => {});
    this.onFatal = onFatal ?? (() => {});
    this.onOverload = onOverload ?? (() => {});
    this.lastCommittedSeq = lastSeq;
    this.snapshotSeq = snapshotSeq;
    this.rowsSince = rowsSince;
    this.bytesSince = bytesSince;
    this.status = 'ok';
    this.stopped = false;
    this.fatal = null;
    this.stats = { commits: 0, failures: 0, compactions: 0 };

    this._pending = emptyBatch();
    this._inFlight = null;
    // A batch whose write failed. It is retried with EXACTLY the same bytes (never merged with newer updates), so if the
    // failed attempt had in fact committed (connection lost during COMMIT) the retry finds an identical row at that sequence.
    this._retry = null;
    this._commitWaiters = new Set();
    this._pumping = false;
    this._timer = null;
    this._idleTimer = null;
    this._sleepTimer = null;
    this._backoff = config.retryMinMs;
    this._waiters = [];
    this._lock = new Mutex();
    this._compacting = false;
  }

  get pendingBytes() {
    return this._pending.bytes + (this._inFlight?.bytes ?? 0) + (this._retry?.bytes ?? 0);
  }

  get isIdle() {
    return this._pending.updates.length === 0 && this._inFlight === null && this._retry === null;
  }

  /** Queue an update for the next group commit. */
  enqueue(update) {
    if (this.stopped || this.fatal) return;
    this._pending.updates.push(update);
    this._pending.bytes += update.byteLength;
    if (this._pending.bytes >= this.cfg.flushBytes) this._kick();
    else if (!this._timer) {
      this._timer = setTimeout(() => {
        this._timer = null;
        this._kick();
      }, this.cfg.flushMs);
    }
    if (this.pendingBytes > this.cfg.maxPendingBytes) this.onOverload();
  }

  /**
   * Run `cb(seq)` once everything queued so far is committed. If nothing is queued or in flight it runs immediately.
   * This is the ONLY way an acknowledgement is produced.
   */
  onCommit(cb) {
    // Attach to the NEWEST uncommitted batch: it commits after every older one, so everything queued so far is durable then.
    if (this._pending.updates.length) this._pending.callbacks.push(cb);
    else if (this._retry) this._retry.callbacks.push(cb);
    else if (this._inFlight) this._inFlight.callbacks.push(cb);
    else cb(this.lastCommittedSeq);
  }

  /**
   * Promise form of onCommit for callers that must not answer before the data is durable (the REST bridge).
   * Rejects if persistence stops for good, or with CommitTimeoutError if no commit happens within `timeoutMs`.
   */
  whenCommitted(timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      if (this.fatal) return reject(this.fatal);
      if (this.stopped) return reject(new Error('persistence stopped'));
      const waiter = {};
      const timer = setTimeout(() => {
        this._commitWaiters.delete(waiter);
        reject(new CommitTimeoutError(timeoutMs));
      }, timeoutMs);
      waiter.reject = (err) => {
        clearTimeout(timer);
        reject(err);
      };
      this._commitWaiters.add(waiter);
      this.onCommit((seq) => {
        if (this._commitWaiters.delete(waiter)) {
          clearTimeout(timer);
          resolve(seq);
        }
      });
      return undefined;
    });
  }

  _rejectCommitWaiters(err) {
    for (const w of this._commitWaiters) w.reject(err);
    this._commitWaiters.clear();
  }

  _kick() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    void this._pump();
  }

  async _pump() {
    if (this._pumping || this.stopped || this.fatal) return;
    this._pumping = true;
    try {
      while ((this._retry || this._pending.updates.length) && !this.stopped && !this.fatal) {
        let batch = this._retry;
        this._retry = null;
        if (!batch) {
          batch = this._pending;
          this._pending = emptyBatch();
        }
        this._inFlight = batch;
        let seq;
        try {
          seq = await this._lock.run(() => this._write(batch));
        } catch (err) {
          this._inFlight = null;
          this.stats.failures++;
          if (isFatal(err)) {
            this._failFatal(err);
            return;
          }
          this._retry = batch; // keep it as it was and acknowledge nothing; newer updates stay queued behind it
          this._setStatus('degraded', err);
          await this._sleep(this._backoff);
          this._backoff = Math.min(this._backoff * 2, this.cfg.retryMaxMs);
          continue;
        }
        this._inFlight = null;
        this._backoff = this.cfg.retryMinMs;
        this.lastCommittedSeq = seq;
        this.rowsSince++;
        this.bytesSince += batch.bytes;
        this.stats.commits++;
        this._setStatus('ok');
        for (const cb of batch.callbacks) {
          try {
            cb(seq);
          } catch (err) {
            this.log.error('commit callback failed', { boardId: this.boardId, err });
          }
        }
        // Checked after EVERY commit (not only when the queue goes idle), so continuous editing still gets compacted.
        this._afterCommit();
      }
    } finally {
      this._pumping = false;
      this._resolveWaiters();
    }
  }

  async _write(batch) {
    const data = batch.updates.length === 1 ? batch.updates[0] : Y.mergeUpdates(batch.updates);
    const seq = this.lastCommittedSeq + 1;
    try {
      await withTransaction(this.db, async (conn) => {
        await store.insertUpdate(conn, { boardId: this.boardId, seq, data, kind: 'client' });
        await store.touchBoard(conn, this.boardId);
      });
    } catch (err) {
      if (err?.code === 'ER_DUP_ENTRY') {
        // Either an earlier attempt actually committed (connection lost during COMMIT) and this is a retry,
        // or somebody else owns this sequence number.
        const existing = await store.getUpdate(this.db, this.boardId, seq);
        if (existing && Buffer.compare(Buffer.from(existing.data), Buffer.from(data.buffer, data.byteOffset, data.byteLength)) === 0) return seq;
        throw new DualWriterError(this.boardId, seq);
      }
      throw err;
    }
    return seq;
  }

  /**
   * Commit ONE externally produced update (an AI operation) together with extra rows, in ONE MySQL transaction:
   *   INSERT board_updates, touch the board, then `inTransaction(conn, seq)` (the AI operation record and the job result).
   * The caller must have flushed first (persistence idle) and must hold the room's write gate, so the sequence number is
   * ours and no group commit can interleave. Returns the committed seq. The live document is NOT touched here.
   *
   * Failure handling: a clean failure rolls everything back and is rethrown. An AMBIGUOUS failure (the connection died around
   * COMMIT) is resolved by looking for our row at that seq: identical bytes = committed (so are the extra rows, same
   * transaction); absent = not committed; if the database cannot even answer, persistence stops (the room fails and is rebuilt
   * from MySQL on next use) instead of risking a second writer claiming the same seq.
   */
  commitExternal({ data, kind, actorUserId = null, refId = null, inTransaction }) {
    return this._lock.run(async () => {
      if (this.fatal || this.stopped) throw new Error('persistence is not available');
      if (!this.isIdle) throw new Error('commitExternal needs an idle persistence (flush first)');
      const seq = this.lastCommittedSeq + 1;
      try {
        await withTransaction(this.db, async (conn) => {
          await store.insertUpdate(conn, { boardId: this.boardId, seq, data, kind, actorUserId, refId });
          await store.touchBoard(conn, this.boardId);
          await inTransaction(conn, seq);
        });
      } catch (err) {
        if (err?.expected) throw err; // a deliberate rollback (lease lost, concurrent change): nothing was written
        let verdict = 'unknown';
        try {
          const existing = await store.getUpdate(this.db, this.boardId, seq);
          if (!existing) verdict = 'absent';
          else if (Buffer.compare(Buffer.from(existing.data), Buffer.from(data.buffer, data.byteOffset, data.byteLength)) === 0) verdict = 'ours';
          else verdict = 'foreign';
        } catch {
          verdict = 'unknown';
        }
        if (verdict === 'absent') throw err;
        if (verdict !== 'ours') {
          this._failFatal(verdict === 'foreign' ? new DualWriterError(this.boardId, seq) : err);
          throw err;
        }
      }
      this.lastCommittedSeq = seq;
      this.rowsSince++;
      this.bytesSince += data.byteLength;
      this.stats.commits++;
      this._afterCommit();
      return seq;
    });
  }

  _setStatus(status, err) {
    if (status === this.status) return;
    this.status = status;
    if (status === 'degraded') this.log.warn('persistence degraded: writes are failing and will be retried', { boardId: this.boardId, code: err?.code ?? err?.name });
    else this.log.info('persistence recovered', { boardId: this.boardId });
    this.onStatus(status);
  }

  _failFatal(err) {
    this.fatal = err;
    this.log.error('persistence stopped: fatal error', { boardId: this.boardId, err });
    for (const w of this._waiters.splice(0)) w.reject(err);
    this._rejectCommitWaiters(err);
    this.onFatal(err);
  }

  _sleep(ms) {
    return new Promise((resolve) => {
      this._wake = resolve;
      this._sleepTimer = setTimeout(() => {
        this._sleepTimer = null;
        this._wake = null;
        resolve();
      }, ms);
    });
  }

  _resolveWaiters() {
    if (!this.isIdle) return;
    for (const w of this._waiters.splice(0)) w.resolve();
  }

  /** Resolves when every queued update is committed. Rejects on a fatal error or after `timeoutMs`. */
  flush(timeoutMs = Infinity) {
    if (this.fatal) return Promise.reject(this.fatal);
    if (this.isIdle) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let timer = null;
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      this._waiters.push(waiter);
      if (Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
          const i = this._waiters.indexOf(waiter);
          if (i >= 0) this._waiters.splice(i, 1);
          reject(new Error(`flush did not finish within ${timeoutMs} ms`));
        }, timeoutMs);
      }
      this._kick();
    });
  }

  // ---- snapshot compaction -------------------------------------------------------------------------------------

  _afterCommit() {
    // Automatic compaction is OFF in Phase 2A (REALTIME_COMPACTION_ENABLED=false). compact() still works when called
    // explicitly, which is how the watermark logic is tested; the automatic triggers arrive with the history phase.
    if (!this.cfg.compactEnabled) return;
    if (this.rowsSince >= this.cfg.compactRows || this.bytesSince >= this.cfg.compactBytes) {
      void this.compactSafely();
      return;
    }
    clearTimeout(this._idleTimer);
    if (this.rowsSince > 0) {
      this._idleTimer = setTimeout(() => void this.compactSafely(), this.cfg.compactIdleMs);
      this._idleTimer.unref?.();
    }
  }

  async compactSafely() {
    if (this._compacting || this.stopped || this.fatal) return null;
    this._compacting = true;
    try {
      return await this.compact();
    } catch (err) {
      this.log.error('snapshot compaction failed (will retry at the next trigger)', { boardId: this.boardId, err });
      return null;
    } finally {
      this._compacting = false;
    }
  }

  /**
   * Snapshot the COMMITTED state. Holds the write lock for the whole run, so no commit can interleave and a second compaction
   * of the same board cannot overlap. Steps:
   *  1. S = highest committed seq (the watermark).
   *  2. Rebuild previous snapshot + committed rows (<= S) from MySQL into a scratch document (never the live one) and encode it.
   *  3. VALIDATE the encoded state: it must decode again and describe exactly the replayed document.
   *  4. Transaction A: insert the snapshot (up_to_seq = S) and, when due, an automatic version (retention 20), commit.
   *  5. Read the snapshot back from MySQL and decode it. Only if that works:
   *  6. Transaction B: trim the log back to the snapshot that was used as the BASE (never newer, so a damaged latest snapshot can
   *     always be recovered from the previous one plus the log) and keep the newest two snapshots.
   * A crash or failure before A leaves everything as it was; between A and B an untrimmed log is harmless (the loader ignores rows
   * at or below the newest snapshot and the next compaction trims); B is one transaction. Rows above S are never touched.
   */
  compact() {
    return this._lock.run(async () => {
      const S = this.lastCommittedSeq;
      if (S <= this.snapshotSeq) return { skipped: true, reason: 'nothing new' };
      const replay = await replayBoard(this.db, this.boardId, { upToSeq: S, log: this.log });
      try {
        if (replay.gap || replay.pendingStructs || Math.max(replay.baseSeq, replay.lastRowSeq) !== S) {
          this.log.error('compaction aborted: the committed history is inconsistent', { boardId: this.boardId, S, base: replay.baseSeq, last: replay.lastRowSeq });
          return { skipped: true, reason: 'inconsistent history' };
        }
        const state = Y.encodeStateAsUpdate(replay.doc);
        const objectCount = getObjects(replay.doc).size;
        const check = new Y.Doc({ gc: true });
        try {
          Y.applyUpdate(check, state);
          const same = getObjects(check).size === objectCount && Buffer.compare(Buffer.from(Y.encodeStateVector(check)), Buffer.from(Y.encodeStateVector(replay.doc))) === 0;
          if (!same) {
            this.log.error('compaction aborted: the encoded snapshot does not describe the replayed document', { boardId: this.boardId, S });
            return { skipped: true, reason: 'snapshot validation failed' };
          }
        } finally {
          check.destroy();
        }
        const trimTo = replay.usedSnapshot ? replay.baseSeq : 0;
        let autoVersion = false;
        await withTransaction(this.db, async (conn) => {
          await store.insertSnapshot(conn, { boardId: this.boardId, upToSeq: S, state });
          if (!(await store.hasRecentVersion(conn, this.boardId, 'auto', this.cfg.autoVersionIntervalMs ?? 600_000))) {
            await store.insertVersion(conn, { id: crypto.randomUUID(), boardId: this.boardId, label: 'Automatic version', kind: 'auto', baseSeq: S, objectCount, state });
            await store.pruneVersions(conn, this.boardId, 'auto', VERSION_RETENTION.auto);
            autoVersion = true;
          }
        });
        // the snapshot is committed: prove it can be read back before anything is deleted because of it
        const stored = await store.getSnapshotRow(this.db, this.boardId, S);
        const readBack = new Y.Doc({ gc: true });
        try {
          if (!stored) throw new Error('the snapshot row is missing after its commit');
          Y.applyUpdate(readBack, new Uint8Array(stored.state));
          if (getObjects(readBack).size !== objectCount) throw new Error('the stored snapshot differs from the replayed document');
        } catch (err) {
          this.log.error('compaction: the stored snapshot failed validation; the log was NOT trimmed', { boardId: this.boardId, S, err });
          this.snapshotSeq = S;
          return { skipped: true, reason: 'stored snapshot failed validation' };
        } finally {
          readBack.destroy();
        }
        this.snapshotSeq = S;
        this.rowsSince = 0;
        this.bytesSince = 0;
        await withTransaction(this.db, async (conn) => {
          if (trimTo > 0) await store.trimLog(conn, this.boardId, trimTo);
          await store.pruneSnapshots(conn, this.boardId, 2);
        });
        this.stats.compactions++;
        return { skipped: false, upToSeq: S, bytes: state.byteLength, trimmedTo: trimTo, objectCount, autoVersion };
      } finally {
        replay.doc.destroy();
      }
    });
  }

  /** Stop all timers and refuse further writes (used when a room closes and in crash simulations). */
  stop() {
    this.stopped = true;
    clearTimeout(this._timer);
    clearTimeout(this._idleTimer);
    clearTimeout(this._sleepTimer);
    this._timer = this._idleTimer = this._sleepTimer = null;
    this._wake?.(); // let a pump that is sleeping in its retry back-off finish instead of hanging forever
    this._wake = null;
    for (const w of this._waiters.splice(0)) w.reject(new Error('persistence stopped'));
    this._rejectCommitWaiters(new Error('persistence stopped'));
  }
}
