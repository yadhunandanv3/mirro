import { getBoardAccess } from '@mirro/shared/access';
import { createObject, deleteObject, getObjects, listObjects, patchObject, readObject, validateObjectFields } from '@mirro/shared/doc';
import { can } from '@mirro/shared/roles';
import { createObjectBodySchema, patchObjectBodySchema } from '@mirro/shared/schemas';
import { CommitTimeoutError } from '../persistence/boardPersistence.js';
import { RoomUnavailable } from '../rooms/roomRegistry.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OBJECT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** An error with an HTTP status, safe to show to the calling service. */
export class GatewayError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'GatewayError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * The internal board gateway: how other Mirro services (the Express API today, the AI worker and version restore later)
 * read and change canvas objects. Every operation
 *   1. re-checks the ACTOR's role on the board in MySQL (the caller says WHO is acting, never what they may do),
 *   2. acquires the SAME authoritative room that WebSocket clients use (single-flight registry),
 *   3. mutates the live Y.Doc inside that room, so connected browsers receive the change immediately,
 *   4. for mutations, answers only after the change is committed to MySQL.
 */
export class BoardGateway {
  constructor({ db, registry, log }) {
    this.db = db;
    this.registry = registry;
    this.log = log;
  }

  async _authorize(actorUserId, boardId, action) {
    if (typeof boardId !== 'string' || !UUID.test(boardId)) throw new GatewayError(404, 'board_not_found', 'Board not found');
    if (typeof actorUserId !== 'string' || !UUID.test(actorUserId)) throw new GatewayError(401, 'actor_required', 'A valid acting user is required');
    const access = await getBoardAccess(this.db, actorUserId, boardId);
    if (!access.exists || access.deleted) throw new GatewayError(404, 'board_not_found', 'Board not found');
    if (!access.role || !can(access.role, action)) throw new GatewayError(403, 'forbidden', 'You do not have permission to do that');
    return access.role;
  }

  async _room(boardId) {
    try {
      return await this.registry.acquire(boardId);
    } catch (err) {
      if (err instanceof RoomUnavailable) throw new GatewayError(503, 'room_unavailable', 'This board is temporarily unavailable');
      throw err;
    }
  }

  /** Run a mutation in the room and translate persistence failures into honest HTTP errors. */
  async _mutate(room, fn) {
    try {
      return await room.mutate(fn);
    } catch (err) {
      if (err instanceof CommitTimeoutError) {
        // The change IS applied and visible to connected users and will be written when the database recovers, but it is not durable yet.
        throw new GatewayError(503, 'not_durable', err.message);
      }
      this.log.error('gateway mutation could not be made durable', { boardId: room.boardId, err });
      throw new GatewayError(503, 'persistence_unavailable', 'The change could not be saved');
    }
  }

  _parse(schema, body) {
    const parsed = schema.safeParse(body ?? {});
    if (!parsed.success) {
      const details = parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
      throw new GatewayError(400, 'validation_failed', details[0]?.message ?? 'Validation failed', details);
    }
    return parsed.data;
  }

  /** All objects of the board in the evaluation API shape. `ids` optionally narrows the result. */
  async listObjects({ boardId, actorUserId, ids }) {
    await this._authorize(actorUserId, boardId, 'object.read');
    const room = await this._room(boardId);
    let objects = listObjects(room.doc);
    if (Array.isArray(ids) && ids.length) {
      const wanted = new Set(ids);
      objects = objects.filter((o) => wanted.has(o.id));
    }
    return { objects };
  }

  async getObject({ boardId, objectId, actorUserId }) {
    await this._authorize(actorUserId, boardId, 'object.read');
    const room = await this._room(boardId);
    const object = typeof objectId === 'string' ? readObject(room.doc, objectId) : null;
    if (!object) throw new GatewayError(404, 'object_not_found', 'Object not found');
    return { object };
  }

  /** Create one object. Returns after the MySQL commit. */
  async createObject({ boardId, actorUserId, input, id }) {
    await this._authorize(actorUserId, boardId, 'object.write');
    const data = this._parse(createObjectBodySchema, input);
    const checked = validateObjectFields(data);
    if (!checked.ok) throw new GatewayError(400, 'validation_failed', checked.errors[0], checked.errors.map((message) => ({ path: message.split(':')[0], message })));
    if (id !== undefined && (typeof id !== 'string' || !OBJECT_ID.test(id))) throw new GatewayError(400, 'validation_failed', 'id: must be a short URL-safe string');
    const room = await this._room(boardId);
    if (id !== undefined && getObjects(room.doc).has(id)) throw new GatewayError(409, 'object_exists', 'An object with that id already exists');
    const { result, seq } = await this._mutate(room, (doc, origin) => {
      const newId = createObject(doc, data, { ...(id ? { id } : {}), origin, userId: actorUserId });
      return readObject(doc, newId);
    });
    return { id: result.id, object: result, seq };
  }

  /** Change fields of one object (only the fields supplied). Returns after the MySQL commit. */
  async patchObject({ boardId, objectId, actorUserId, patch }) {
    await this._authorize(actorUserId, boardId, 'object.write');
    const data = this._parse(patchObjectBodySchema, patch);
    const checked = validateObjectFields(data, { partial: true });
    if (!checked.ok) throw new GatewayError(400, 'validation_failed', checked.errors[0], checked.errors.map((message) => ({ path: message.split(':')[0], message })));
    const room = await this._room(boardId);
    if (typeof objectId !== 'string' || !getObjects(room.doc).has(objectId)) throw new GatewayError(404, 'object_not_found', 'Object not found');
    const { result, seq } = await this._mutate(room, (doc, origin) => patchObject(doc, objectId, data, { origin }));
    // The object can only be missing here if a concurrent delete won; report it as not found.
    if (!result) throw new GatewayError(404, 'object_not_found', 'Object not found');
    return { object: result, seq };
  }

  /** Delete one object (children are un-parented, connector ends keep their position). Returns after the MySQL commit. */
  async deleteObject({ boardId, objectId, actorUserId }) {
    await this._authorize(actorUserId, boardId, 'object.write');
    const room = await this._room(boardId);
    if (typeof objectId !== 'string' || !getObjects(room.doc).has(objectId)) throw new GatewayError(404, 'object_not_found', 'Object not found');
    const { seq } = await this._mutate(room, (doc, origin) => deleteObject(doc, objectId, { origin }));
    return { deleted: true, seq };
  }
}
