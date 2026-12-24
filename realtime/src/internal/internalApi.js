import { safeEqual } from '@mirro/shared/auth';
import { GatewayError } from '../gateway/boardGateway.js';

const MAX_BODY_BYTES = 1024 * 1024;
const ID = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
const OBJ = '([A-Za-z0-9_-]{1,64})';
const ROUTES = [
  { method: 'GET', re: new RegExp(`^/internal/boards/${ID}/objects$`), name: 'listObjects' },
  { method: 'POST', re: new RegExp(`^/internal/boards/${ID}/objects$`), name: 'createObject' },
  { method: 'GET', re: new RegExp(`^/internal/boards/${ID}/objects/${OBJ}$`), name: 'getObject' },
  { method: 'PATCH', re: new RegExp(`^/internal/boards/${ID}/objects/${OBJ}$`), name: 'patchObject' },
  { method: 'DELETE', re: new RegExp(`^/internal/boards/${ID}/objects/${OBJ}$`), name: 'deleteObject' },
  { method: 'POST', re: new RegExp(`^/internal/boards/${ID}/ai/apply$`), name: 'aiApply' },
  { method: 'POST', re: new RegExp(`^/internal/boards/${ID}/ai/jobs/${ID}/undo$`), name: 'aiUndo' },
  { method: 'POST', re: new RegExp(`^/internal/boards/${ID}/ai/jobs/${ID}/redo$`), name: 'aiRedo' },
  { method: 'POST', re: new RegExp(`^/internal/boards/${ID}/versions$`), name: 'versionCreate' },
  { method: 'POST', re: new RegExp(`^/internal/boards/${ID}/versions/${ID}/restore$`), name: 'versionRestore' },
  { method: 'POST', re: new RegExp(`^/internal/boards/${ID}/permissions/refresh$`), name: 'refreshBoard' },
  { method: 'POST', re: new RegExp(`^/internal/users/${ID}/permissions/refresh$`), name: 'refreshUser' },
];

function send(res, status, body) {
  const text = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(text);
}

const sendError = (res, status, code, message, details) => send(res, status, { error: { code, message, ...(details ? { details } : {}) } });

const HARD_BODY_LIMIT = 16 * 1024 * 1024;

async function readJson(req) {
  const chunks = [];
  let size = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > HARD_BODY_LIMIT) {
      req.destroy(); // somebody is streaming far beyond any sane request: stop reading altogether
      throw new GatewayError(413, 'payload_too_large', 'Request body is too large');
    }
    if (size > MAX_BODY_BYTES) {
      // Keep reading (and discarding) so the client can finish sending and receive the 413 instead of a connection reset.
      tooLarge = true;
      chunks.length = 0;
    } else if (!tooLarge) chunks.push(chunk);
  }
  if (tooLarge) throw new GatewayError(413, 'payload_too_large', 'Request body is too large');
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new GatewayError(400, 'bad_request', 'Request body is not valid JSON');
  }
}

/**
 * The internal HTTP API (architecture section 8.8). It is for other Mirro services, never for browsers:
 *  - every request needs the shared INTERNAL_SECRET in `X-Internal-Secret` (constant-time comparison)
 *  - a request carrying an `Origin` header is a browser and is refused outright
 *  - object routes need `X-Actor-User-Id`: the user the caller acts for. Their role is looked up in MySQL on every request;
 *    a role supplied by the caller is not even read
 * Returns a handler `(req, res, path) => Promise<void>` for paths starting with /internal/.
 */
export function createInternalApi({ config, gateway, ai, versions, refreshBoard, refreshUser, log }) {
  return async function handle(req, res, path) {
    try {
      if (!config.internalSecret) return sendError(res, 503, 'internal_unavailable', 'The internal API is not configured');
      if (req.headers.origin) return sendError(res, 403, 'forbidden', 'Not available to browsers');
      const presented = req.headers['x-internal-secret'];
      if (typeof presented !== 'string' || !safeEqual(presented, config.internalSecret)) {
        log.warn('internal API request with a missing or wrong secret', { method: req.method, path: path.replace(/[0-9a-f-]{36}/gi, ':id') });
        return sendError(res, 401, 'unauthorized', 'Invalid internal credentials');
      }

      let match = null;
      let route = null;
      for (const r of ROUTES) {
        const m = r.re.exec(path);
        if (m) {
          match = m;
          route = r;
          if (r.method === req.method) break;
          route = null; // path matches but the method does not; keep looking, then answer 405
        }
      }
      if (!match) return sendError(res, 404, 'not_found', 'Route not found');
      if (!route) return sendError(res, 405, 'method_not_allowed', 'Method not allowed');

      const actorUserId = req.headers['x-actor-user-id'];
      const [, boardOrUserId, objectId] = match; // for the AI routes the second group is the job id
      const url = new URL(req.url, 'http://internal');
      switch (route.name) {
        case 'listObjects': {
          const ids = url.searchParams.get('ids')?.split(',').filter(Boolean);
          return send(res, 200, await gateway.listObjects({ boardId: boardOrUserId, actorUserId, ids }));
        }
        case 'getObject':
          return send(res, 200, await gateway.getObject({ boardId: boardOrUserId, objectId, actorUserId }));
        case 'createObject': {
          const body = await readJson(req);
          const { id, ...input } = body && typeof body === 'object' ? body : {};
          return send(res, 201, await gateway.createObject({ boardId: boardOrUserId, actorUserId, input, id }));
        }
        case 'patchObject':
          return send(res, 200, await gateway.patchObject({ boardId: boardOrUserId, objectId, actorUserId, patch: await readJson(req) }));
        case 'deleteObject':
          return send(res, 200, await gateway.deleteObject({ boardId: boardOrUserId, objectId, actorUserId }));
        case 'aiApply':
          return send(res, 200, await ai.apply({ boardId: boardOrUserId, actorUserId, body: await readJson(req) }));
        case 'aiUndo':
          return send(res, 200, await ai.undo({ boardId: boardOrUserId, jobId: objectId, actorUserId }));
        case 'aiRedo':
          return send(res, 200, await ai.redo({ boardId: boardOrUserId, jobId: objectId, actorUserId }));
        case 'versionCreate': {
          const body = await readJson(req);
          return send(res, 201, await versions.create({ boardId: boardOrUserId, actorUserId, name: body?.name }));
        }
        case 'versionRestore':
          return send(res, 200, await versions.restore({ boardId: boardOrUserId, versionId: objectId, actorUserId }));
        case 'refreshBoard':
          return send(res, 200, await refreshBoard(boardOrUserId));
        case 'refreshUser':
          return send(res, 200, await refreshUser(boardOrUserId));
        default:
          return sendError(res, 404, 'not_found', 'Route not found');
      }
    } catch (err) {
      if (err instanceof GatewayError) return sendError(res, err.status, err.code, err.message, err.details);
      log.error('internal API error', { method: req.method, err });
      return sendError(res, 500, 'internal_error', 'Internal error');
    }
  };
}
