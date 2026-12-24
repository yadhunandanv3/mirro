import crypto from 'node:crypto';
import * as Y from 'yjs';
import { VERSION_NAME_MAX, VERSION_RETENTION } from '@mirro/shared';
import { getBoardAccess } from '@mirro/shared/access';
import { createObject, getMeta, getObjects, validateObjectMap } from '@mirro/shared/doc';
import { withTransaction } from '@mirro/shared/db';
import { can } from '@mirro/shared/roles';
import { contentOf, forkOf, hashOf } from '../ai/applyOps.js';
import { GatewayError } from '../gateway/boardGateway.js';
import { CommitTimeoutError } from '../persistence/boardPersistence.js';
import * as store from '../persistence/store.js';
import { RoomUnavailable } from '../rooms/roomRegistry.js';
import { SlotTimeout } from '../rooms/room.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const RESTORE_ORIGIN = Symbol('restore');

/** Thrown inside the commit transaction to roll it back on purpose. */
class Rollback extends Error {
  constructor(status, code, message) {
    super(message);
    this.expected = true;
    this.status = status;
    this.code = code;
  }
}

/** Version names: trimmed, single line, 1 to 120 characters, no control characters. */
export function cleanVersionName(raw) {
  const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  // eslint-disable-next-line no-control-regex
  if (!name || name.length > VERSION_NAME_MAX || /[\u0000-\u001f\u007f]/.test(name)) return null;
  return name;
}

/**
 * Create the document of a version's state and check it: it must decode, and every object must be a valid object. A damaged
 * version is reported, never half-applied.
 */
export function openVersionState(stateBytes) {
  const doc = new Y.Doc();
  getObjects(doc);
  getMeta(doc);
  try {
    Y.applyUpdate(doc, new Uint8Array(stateBytes));
  } catch {
    throw new GatewayError(422, 'version_unreadable', 'This version is damaged and cannot be restored');
  }
  if (doc.store.pendingStructs || doc.store.pendingDs) throw new GatewayError(422, 'version_unreadable', 'This version is incomplete and cannot be restored');
  const objects = getObjects(doc);
  const bad = [];
  objects.forEach((m, id) => {
    const check = validateObjectMap(m);
    if (!check.ok) bad.push(`${id}: ${check.errors[0]}`);
  });
  if (bad.length) throw new GatewayError(422, 'version_invalid', `This version contains invalid objects (${bad[0]})`);
  return doc;
}

/**
 * Turn the board on `fork` into exactly the objects of `target`, as ordinary Yjs changes on the CURRENT document (never a swap of
 * the document): objects the version does not have are deleted, objects that are identical are left alone (their CRDT identity and
 * any concurrent history stay), every other object is replaced by a fresh map built from the version's data under the SAME id.
 * Returns what changed. Order (`z`), colours, sizes, frame membership (`parentId`) and connector ends travel inside the data.
 */
export function restoreObjects(fork, target) {
  const objects = getObjects(fork);
  const wanted = getObjects(target);
  const out = { removed: 0, replaced: 0, added: 0, kept: 0 };
  fork.transact(() => {
    for (const id of [...objects.keys()]) {
      if (!wanted.has(id)) {
        objects.delete(id);
        out.removed++;
      }
    }
    wanted.forEach((_m, id) => {
      const content = contentOf(target, id);
      const current = objects.has(id) ? contentOf(fork, id) : null;
      if (current && hashOf(current) === hashOf(content)) {
        out.kept++;
        return;
      }
      if (current) {
        objects.delete(id);
        out.replaced++;
      } else out.added++;
      const { createdBy, createdAt, ...rest } = content;
      // the object is rebuilt EXACTLY as the version had it: an object without an author does not get the restoring user as its author
      createObject(fork, rest, { id, origin: RESTORE_ORIGIN, userId: createdBy ?? null, now: createdAt });
    });
  }, RESTORE_ORIGIN);
  return out;
}

/** True when every object of `fork` equals the version's object (same ids, same content). The final check before committing. */
export function sameBoard(fork, target) {
  const a = getObjects(fork);
  const b = getObjects(target);
  if (a.size !== b.size) return false;
  for (const id of b.keys()) if (!a.has(id) || hashOf(contentOf(fork, id)) !== hashOf(contentOf(target, id))) return false;
  return true;
}

/**
 * Versions and restore on the authoritative room (architecture 12.7, corrected by 0.3 correction 4).
 *
 *  save    a version is a COPY of the committed document state (Yjs state, object count, byte size). Taken inside the room slot
 *          after a flush, so it is exactly what MySQL holds.
 *  restore a transaction slot with a time limit: flush, capture the current board as a `pre_restore` version, rebuild the version's
 *          objects on a FORK of the current document (an ordinary Yjs update against the current state, so every client, including
 *          late and offline ones, merges it like any other edit), check the fork equals the version, then ONE MySQL transaction
 *          writes the `restore` update row, the `pre_restore` version and the board's restore generation; only then the committed
 *          update is published to the live document and everybody is told.
 */
export class VersionService {
  constructor({ db, registry, log, config }) {
    this.db = db;
    this.registry = registry;
    this.log = log;
    this.config = config;
  }

  async _role(actorUserId, boardId, action) {
    if (typeof boardId !== 'string' || !UUID.test(boardId)) throw new GatewayError(404, 'board_not_found', 'Board not found');
    if (typeof actorUserId !== 'string' || !UUID.test(actorUserId)) throw new GatewayError(401, 'actor_required', 'A valid acting user is required');
    const access = await getBoardAccess(this.db, actorUserId, boardId);
    if (!access.exists || access.deleted) throw new GatewayError(404, 'board_not_found', 'Board not found');
    return Boolean(access.role && can(access.role, action));
  }

  async _room(boardId) {
    try {
      return await this.registry.acquire(boardId);
    } catch (err) {
      if (err instanceof RoomUnavailable) throw new GatewayError(503, 'room_unavailable', 'This board is temporarily unavailable');
      throw err;
    }
  }

  _wrap(err, room) {
    if (err instanceof GatewayError) return err;
    if (err instanceof Rollback) return new GatewayError(err.status, err.code, err.message);
    if (err instanceof SlotTimeout) return new GatewayError(503, 'board_busy', err.message);
    if (err instanceof CommitTimeoutError) return new GatewayError(503, 'not_durable', err.message);
    this.log.error('version operation failed', { boardId: room?.boardId, err });
    return new GatewayError(503, 'persistence_unavailable', 'The version could not be saved');
  }

  // ---- save ------------------------------------------------------------------------------------------------------------

  async create({ boardId, actorUserId, name }) {
    if (!(await this._role(actorUserId, boardId, 'version.save'))) throw new GatewayError(403, 'forbidden', 'You do not have permission to save versions');
    const label = cleanVersionName(name);
    if (!label) throw new GatewayError(400, 'validation_failed', `name: must be 1 to ${VERSION_NAME_MAX} characters on one line`);
    const room = await this._room(boardId);
    try {
      return await room.exclusive(async (ctx) => {
        if (!(await this._role(actorUserId, boardId, 'version.save'))) throw new GatewayError(403, 'forbidden', 'You do not have permission to save versions');
        const state = Y.encodeStateAsUpdate(room.doc); // after the flush: exactly the committed state
        const id = crypto.randomUUID();
        const baseSeq = room.persistence.lastCommittedSeq;
        const objectCount = getObjects(room.doc).size;
        ctx.assertOpen();
        await withTransaction(this.db, async (conn) => {
          await store.insertVersion(conn, { id, boardId, label, kind: 'manual', baseSeq, objectCount, state, createdBy: actorUserId });
          await store.pruneVersions(conn, boardId, 'manual', VERSION_RETENTION.manual);
        });
        this.log.info('version saved', { boardId, versionId: id, objects: objectCount });
        return { id, name: label, kind: 'manual', baseSeq, objectCount, byteSize: state.byteLength };
      });
    } catch (err) {
      throw this._wrap(err, room);
    }
  }

  // ---- restore ---------------------------------------------------------------------------------------------------------

  async restore({ boardId, versionId, actorUserId }) {
    if (typeof versionId !== 'string' || !UUID.test(versionId)) throw new GatewayError(404, 'version_not_found', 'Version not found');
    if (!(await this._role(actorUserId, boardId, 'version.restore'))) throw new GatewayError(403, 'forbidden', 'You do not have permission to restore versions');
    const room = await this._room(boardId);
    const started = Date.now();
    try {
      return await room.exclusive(
        async (ctx) => {
          // Permissions are read again inside the slot, immediately before anything is prepared: a downgrade during the wait counts.
          if (!(await this._role(actorUserId, boardId, 'version.restore'))) throw new GatewayError(403, 'forbidden', 'You do not have permission to restore versions');
          const version = await store.getVersion(this.db, boardId, versionId); // scoped to THIS board: another board's version id is "not found"
          if (!version) throw new GatewayError(404, 'version_not_found', 'Version not found');
          ctx.assertOpen();
          const target = openVersionState(version.state);
          const preState = Y.encodeStateAsUpdate(room.doc);
          const preObjects = getObjects(room.doc).size;
          const fork = forkOf(room.doc);
          const before = Y.encodeStateVector(fork);
          const changes = restoreObjects(fork, target);
          if (!sameBoard(fork, target)) throw new GatewayError(422, 'restore_invalid', 'The restored board did not match the version; nothing was changed');
          const delta = Y.encodeStateAsUpdate(fork, before);
          const objectCount = getObjects(target).size;
          target.destroy();
          fork.destroy();
          const preRestoreId = crypto.randomUUID();
          const label = `Before restoring "${version.label}"`.slice(0, VERSION_NAME_MAX);
          let generation = null;
          ctx.beginCommit(); // from here the slot cannot expire: the commit is atomic and runs to its end
          const seq = await room.persistence.commitExternal({
            data: delta,
            kind: 'restore',
            actorUserId,
            refId: versionId,
            inTransaction: async (conn, newSeq) => {
              await store.insertVersion(conn, { id: preRestoreId, boardId, label, kind: 'pre_restore', baseSeq: newSeq - 1, objectCount: preObjects, state: preState, createdBy: actorUserId });
              await store.pruneVersions(conn, boardId, 'pre_restore', VERSION_RETENTION.pre_restore);
              await conn.execute('UPDATE boards SET restore_generation = restore_generation + 1, restored_at = UTC_TIMESTAMP(3) WHERE id = ?', [boardId]);
              const [[row]] = await conn.execute('SELECT restore_generation FROM boards WHERE id = ?', [boardId]);
              generation = Number(row.restore_generation);
            },
          });
          room.publishCommitted(delta, RESTORE_ORIGIN);
          room.broadcastJson({ t: 'restored', versionId, generation });
          this.log.info('version restored', { boardId, versionId, preRestoreId, seq, generation, ...changes, ms: Date.now() - started });
          return { restored: true, versionId, preRestoreVersionId: preRestoreId, generation, seq, objectCount, changes, ms: Date.now() - started };
        },
        { limitMs: this.config.slotLimitMs },
      );
    } catch (err) {
      throw this._wrap(err, room);
    }
  }
}
