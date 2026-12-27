import * as Y from 'yjs';
import * as store from './store.js';

export class LoadError extends Error {
  constructor(message, cause) {
    super(message, { cause });
    this.name = 'LoadError';
  }
}

const ROW_BATCH = 500;

/**
 * Rebuild a board's document from MySQL: the newest readable snapshot at or below `upToSeq`, then every committed
 * update row after it, in seq order. Used to load rooms AND to build compaction snapshots, so a snapshot is by construction
 * exactly the committed state at its watermark.
 *
 * Fallback rule: if the newest snapshot cannot be decoded, the previous one is used (the log is only ever trimmed back to
 * the previous snapshot, so the rows needed for that fallback still exist). If snapshots exist but none can be read, loading
 * fails rather than silently serving a partial board.
 *
 * @returns {{doc: Y.Doc, baseSeq: number, lastRowSeq: number, maxSeq: number, rows: number, bytes: number,
 *            usedSnapshot: boolean, skippedSnapshots: number, gap: boolean, pendingStructs: boolean}}
 */
export async function replayBoard(db, boardId, { upToSeq = Infinity, log } = {}) {
  // Snapshots are read ONE AT A TIME, newest first: a room normally needs only the newest, and each snapshot is the whole board (hundreds of kilobytes
  // for a large one), so fetching the older ones as well (the earlier code read up to five at once) only added transfer time on a hosted database.
  let doc = null;
  let baseSeq = 0;
  let skipped = 0;
  let eligibleSeen = 0;
  let snapshotMax = 0;
  for (let offset = 0; offset < 5; offset++) {
    const s = await store.snapshotAt(db, boardId, offset);
    if (!s) break;
    if (offset === 0) snapshotMax = s.up_to_seq;
    if (s.up_to_seq > upToSeq) continue; // newer than the requested watermark: not eligible
    eligibleSeen++;
    try {
      const candidate = new Y.Doc({ gc: true });
      Y.applyUpdate(candidate, new Uint8Array(s.state));
      doc = candidate;
      baseSeq = s.up_to_seq;
      break;
    } catch (err) {
      skipped++;
      log?.error('snapshot is unreadable, trying the previous one', { boardId, upToSeq: s.up_to_seq, err });
    }
  }
  if (!doc) {
    if (eligibleSeen > 0) throw new LoadError(`all ${eligibleSeen} snapshot(s) of board ${boardId} are unreadable`);
    doc = new Y.Doc({ gc: true });
  }

  let after = baseSeq;
  let lastRowSeq = 0;
  let rows = 0;
  let bytes = 0;
  let gap = false;
  let expected = baseSeq + 1; // sequence numbers are contiguous; anything else means rows are missing
  for (;;) {
    const batch = await store.listUpdates(db, boardId, after, upToSeq, ROW_BATCH);
    if (batch.length === 0) break;
    const lastBatch = batch.length < ROW_BATCH; // a short batch is the last one: no extra query to find that out
    for (const row of batch) {
      if (row.seq !== expected) {
        gap = true;
        // Updates missing right after the base (or from the very start) mean history was lost: serving the rest would be a partial board.
        if (expected === baseSeq + 1 && rows === 0) throw new LoadError(`updates ${expected} to ${row.seq - 1} of board ${boardId} are missing (the log was trimmed but no readable snapshot covers them)`);
      }
      expected = row.seq + 1;
      try {
        Y.applyUpdate(doc, new Uint8Array(row.data));
      } catch (err) {
        throw new LoadError(`update row ${row.seq} of board ${boardId} is unreadable`, err);
      }
      after = row.seq;
      lastRowSeq = row.seq;
      rows++;
      bytes += row.data.length;
    }
    if (lastBatch) break;
  }
  const pendingStructs = doc.store.pendingStructs !== null || doc.store.pendingDs !== null;
  if (gap) log?.warn('gap in the update sequence', { boardId, baseSeq, lastRowSeq });
  if (pendingStructs) log?.warn('document has unresolved dependencies after replay', { boardId });

  return {
    doc,
    baseSeq,
    lastRowSeq,
    maxSeq: Math.max(baseSeq, lastRowSeq, snapshotMax),
    rows,
    bytes,
    usedSnapshot: baseSeq > 0,
    skippedSnapshots: skipped,
    gap,
    pendingStructs,
  };
}

/** Load a board for a room. Also reports the counters the compaction triggers start from. */
export async function loadBoardState(db, boardId, log) {
  // the highest stored sequence number is a separate read: it runs while the board is replayed (two statements at most at the same time)
  const [r, dbMax] = await Promise.all([replayBoard(db, boardId, { log }), store.maxUpdateSeq(db, boardId)]);
  return {
    doc: r.doc,
    lastSeq: Math.max(r.maxSeq, dbMax),
    snapshotSeq: r.baseSeq,
    rowsSince: r.rows,
    bytesSince: r.bytes,
    warnings: { gap: r.gap, pendingStructs: r.pendingStructs, skippedSnapshots: r.skippedSnapshots },
  };
}
