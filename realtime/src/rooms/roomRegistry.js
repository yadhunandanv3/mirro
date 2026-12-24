import { loadBoardState } from '../persistence/loader.js';
import { Room } from './room.js';

export class RoomUnavailable extends Error {
  constructor(cause) {
    super('This board is temporarily unavailable', { cause });
    this.name = 'RoomUnavailable';
  }
}

/**
 * Owns every live room. SINGLE-FLIGHT: however many connections ask for the same board at once, exactly one Room (and one
 * Y.Doc) is created, and they all wait for the same load. Room states: loading, active, closing, failed.
 *  - loading: callers wait for the shared load
 *  - closing: new callers wait for the close (flush) to finish, then a fresh room is created
 *  - failed:  callers get RoomUnavailable until the cooldown (doubling, max 60 s) passes, then loading is retried
 */
export class RoomRegistry {
  constructor({ db, config, log, refreshConnection, reauthenticate, loadFn = loadBoardState }) {
    this.db = db;
    this.config = config;
    this.log = log;
    this.refreshConnection = refreshConnection;
    this.reauthenticate = reauthenticate ?? (async () => {});
    this.loadFn = loadFn;
    this.rooms = new Map();
    this.failures = new Map();
    this.stats = { loads: 0, failedLoads: 0 };
  }

  get size() {
    return this.rooms.size;
  }

  get(boardId) {
    return this.rooms.get(boardId);
  }

  async acquire(boardId) {
    for (;;) {
      let room = this.rooms.get(boardId);
      if (!room) room = this._create(boardId);
      if (room.state === 'closing') {
        await room.closed;
        continue;
      }
      if (room.state === 'closed') {
        this.forget(room);
        continue;
      }
      if (room.state === 'failed') {
        if (Date.now() < room.retryAt) throw new RoomUnavailable(room.failure);
        if (this.rooms.get(boardId) === room) this.rooms.delete(boardId);
        continue;
      }
      if (room.state === 'loading') {
        try {
          await room.ready;
        } catch (err) {
          throw new RoomUnavailable(err);
        }
      }
      if (room.state === 'active') return room;
      // closed or failed while we waited: look again
    }
  }

  _create(boardId) {
    const room = new Room({ boardId, config: this.config, log: this.log, registry: this });
    this.rooms.set(boardId, room);
    room.ready = (async () => {
      this.stats.loads++;
      try {
        const loaded = await this.loadFn(this.db, boardId, this.log);
        room.init(loaded);
        this.failures.delete(boardId);
      } catch (err) {
        this.stats.failedLoads++;
        this.log.error('could not load board', { boardId, err });
        room.state = 'failed';
        room.failure = err;
        this.noteFailure(room);
        throw err;
      }
    })();
    room.ready.catch(() => {}); // callers observe the failure through acquire()
    return room;
  }

  /** Remember that a room failed: the next attempt is delayed (5 s, doubling, at most 60 s). */
  noteFailure(room) {
    const n = (this.failures.get(room.boardId) ?? 0) + 1;
    this.failures.set(room.boardId, n);
    room.retryAt = Date.now() + Math.min(this.config.roomRetryMs * 2 ** (n - 1), 60000);
  }

  forget(room) {
    if (this.rooms.get(room.boardId) === room) this.rooms.delete(room.boardId);
  }

  closeRoom(room) {
    return room.close();
  }

  /** Flush every active room in parallel (graceful shutdown). Each room is bounded by REALTIME_SHUTDOWN_FLUSH_MS. */
  async shutdown() {
    const rooms = [...this.rooms.values()].filter((r) => r.state === 'active' || r.state === 'closing');
    await Promise.allSettled(rooms.map((r) => r.close({ shutdown: true })));
  }

  /** Forget everything without flushing: simulates a crash. Tests only. */
  abandonAll() {
    for (const room of this.rooms.values()) if (room.state === 'active') room.abandon();
    this.rooms.clear();
  }
}
