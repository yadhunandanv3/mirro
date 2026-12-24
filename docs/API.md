# Mirro API (Phase 1)

Base URL in development: `http://localhost:5000`. All bodies are JSON. Phase 1 covers authentication, workspaces, boards, people and share links. Canvas content, comments, AI and the evaluation endpoints arrive in later phases.

> **Realtime (WebSocket) API:** board content is not edited through REST. Clients connect to the realtime service and authenticate with the same access token as the first WebSocket message. The protocol is documented in [`REALTIME_PROTOCOL.md`](REALTIME_PROTOCOL.md). The evaluation REST endpoints for objects arrive in a later phase and will go through the same realtime service. That service already exposes an internal board gateway (`/internal/boards/...`, secret plus acting user; section 7b of that document), and this API notifies it after logout, role changes, member removal and board or workspace deletion (fire-and-forget; no effect on API responses).

## 1. Conventions

| Item | Value |
|---|---|
| Authentication | `Authorization: Bearer <access token>` on every endpoint except register, login, refresh, logout, `GET /api/config` and `GET /api/health` |
| Errors | `{"error":{"code":"...","message":"...","details":[...]}}`. `message` is safe to show to people. `details` (validation only) is a list of `{path, message}` |
| Status codes | 200 OK, 201 created, 204 no content, 400 validation or rule violation, 401 not signed in, 403 signed in but not allowed, 404 not found, 409 conflict, 410 gone (expired or revoked link), 429 too many requests, 503 not configured |
| Ids | UUID strings. A malformed id is a 404 |
| Times | ISO 8601 in UTC |
| Unknown JSON fields | Ignored. A `role` sent in a request body never changes anything: roles always come from the database |

## 2. Authentication flow

```
register / login Ã¢â€â‚¬Ã¢â€“Âº server creates a row in auth_sessions
                    Ã¢â€Å“Ã¢â€â‚¬ response body: { user, accessToken (JWT, 15 min), expiresIn }
                    Ã¢â€â€Ã¢â€â‚¬ Set-Cookie: mirro_refresh=<opaque random token>; HttpOnly; Path=/api/auth; SameSite=Lax

browser keeps accessToken IN MEMORY ONLY (never localStorage, never a URL)
every API call:  Authorization: Bearer <accessToken>

access token expired (401)  Ã¢â€â‚¬Ã¢â€“Âº POST /api/auth/refresh (cookie sent automatically)
                               Ã¢â€Å“Ã¢â€â‚¬ new accessToken + NEW refresh cookie (the old token is now "previous")
                               Ã¢â€â€Ã¢â€â‚¬ all parallel failed requests share ONE refresh call, then retry once

page reload                 Ã¢â€â‚¬Ã¢â€“Âº in-memory token is gone Ã¢â€â‚¬Ã¢â€“Âº the app calls /api/auth/refresh first,
                               so a signed-in user is never bounced to the login page

logout                      Ã¢â€â‚¬Ã¢â€“Âº POST /api/auth/logout revokes the session and clears the cookie;
                               the access token stops working immediately (it is tied to the session)
```

Security properties:

- Passwords: bcrypt (`bcryptjs`, cost 10). The hash is never returned. Unknown email and wrong password give the same 401 message and similar timing.
- Refresh tokens are 256-bit random values. Only their SHA-256 is stored.
- Rotation: every refresh issues a new token. The previous one is tolerated for 10 seconds (two tabs refreshing together). Presenting it later revokes the whole session (`session_reused`).
- CSRF: `refresh` and `logout` (the cookie-authenticated endpoints) require `X-Requested-With: mirro` and, if an `Origin` header is present, an exact match with `CORS_ORIGIN`. Everything else uses the bearer header, which a forged cross-site request cannot send.
- Each request re-checks that the token's session is still active, so revoked sessions end at once.
- Production: set `NODE_ENV=production` (or `COOKIE_SECURE=true`) so the cookie gets the `Secure` flag. `COOKIE_SAMESITE=none` is only allowed together with `Secure`.

## 3. Permission resolution

Roles: `owner` > `editor` > `commenter` > `viewer` (lower case, as stored). A person's **effective role on a board** is the first rule that applies:

1. The **workspace owner** is always `owner` of every board in the workspace.
2. An explicit **board-level role** (`board_members`: board shared with them, or a per-board override). It can raise or lower the workspace role.
3. Their **workspace role** (`workspace_members`).
4. Otherwise: **no access** (403). An unrecognised stored role also means no access.

| Action | viewer | commenter | editor | owner |
|---|:-:|:-:|:-:|:-:|
| View board, members, presence | yes | yes | yes | yes |
| Add comments (Phase 5) | no | yes | yes | yes |
| Edit canvas (Phase 2+), run AI, AI undo (Phase 6, implemented), save/restore versions (Phase 7) | no | no | yes | yes |
| Rename board, create boards in a workspace | no | no | yes | yes |
| Create/revoke share links, change or remove people, delete board, manage the workspace | no | no | no | yes |

The matrix lives in `shared/src/roles` and is tested cell by cell (`tests/unit/permissions.test.js`). Unknown roles and unknown actions are always denied. The role is never taken from the client.

## 4. Endpoints

### Auth

| Method and path | Auth | Body | Success |
|---|---|---|---|
| `GET /api/config` | none | none | 200 `{evalEnabled}` |
| `POST /api/auth/register` | none | `{name, email, password}` (password 8 to 72 characters) | 201 `{user, accessToken, expiresIn, workspaceId}` + cookie. Creates the user, a personal workspace "NAME's workspace" and the owner membership in one transaction. 409 `email_taken` |
| `POST /api/auth/login` | none | `{email, password}` | 200 `{user, accessToken, expiresIn}` + cookie. 401 `invalid_credentials`, 429 `rate_limited` |
| `POST /api/auth/refresh` | cookie + CSRF header | none | 200 `{user, accessToken, expiresIn}` (+ rotated cookie). 401 `invalid_session` / `session_reused` |
| `POST /api/auth/logout` | cookie + CSRF header | none | 204, cookie cleared. Idempotent |
| `GET /api/auth/me` | bearer | none | 200 `{user}` where `user = {id, name, email, color, kind}` |

Emails are trimmed and lower-cased. Login accepts the email in any case.

Token errors on protected routes: 401 `unauthenticated` (missing, malformed, forged or unsigned token), 401 `token_expired` (valid but expired: refresh and retry), 401 `session_revoked` (the session was ended).

### Workspaces

| Method and path | Needs | Notes |
|---|---|---|
| `GET /api/workspaces` | signed in | `{workspaces:[{id,name,role,ownerId,boardCount,memberCount,createdAt}]}` (only ones you belong to) |
| `POST /api/workspaces` | signed in | `{name}` Ã¢â€ â€™ 201 `{workspace}`; you become owner (one transaction) |
| `GET /api/workspaces/:workspaceId` | member | `{workspace}` |
| `PATCH /api/workspaces/:workspaceId` | owner | `{name}` |
| `DELETE /api/workspaces/:workspaceId` | owner | 204. Deletes its boards. 409 `last_workspace` if it is your only workspace |
| `GET /api/workspaces/:workspaceId/members` | member | `{members:[{userId,name,email,color,role,isOwner,joinedAt}]}` |
| `POST /api/workspaces/:workspaceId/members` | owner | `{email, role: editor\|commenter\|viewer}` Ã¢â€ â€™ 201. 404 `user_not_found`, 409 `already_member` |
| `PATCH /api/workspaces/:workspaceId/members/:userId` | owner | `{role}`. 400 `owner_protected` for the owner |
| `DELETE /api/workspaces/:workspaceId/members/:userId` | owner, or the member themselves (leave) | 204. Also removes their board grants inside this workspace. 400 `last_owner` for the owner |
| `GET /api/workspaces/:workspaceId/boards` | member | `{boards:[...]}` |
| `POST /api/workspaces/:workspaceId/boards` | editor+ | `{title}` Ã¢â€ â€™ 201 `{board}`. The creator gets owner on it |

### Boards

A board in lists: `{id,title,workspaceId,workspaceName,role,createdBy,createdAt,updatedAt,lastOpenedAt?}`.

| Method and path | Needs | Notes |
|---|---|---|
| `GET /api/boards` | signed in | Every board you can open. Query: `q` (title search, wildcards matched literally), `workspaceId`. Never includes deleted or evaluation boards |
| `GET /api/boards/recent` | signed in | Up to 12 boards you opened, newest first |
| `GET /api/boards/shared` | signed in | Boards you reach only through a board-level grant (not through your own workspaces) |
| `GET /api/boards/:boardId` | any role | `{board}` with `role` and `permissions:{edit,comment,rename,share,delete}` |
| `POST /api/boards/:boardId/visit` | any role | 204. Records "recently opened" |
| `PATCH /api/boards/:boardId` | editor+ | `{title}` |
| `DELETE /api/boards/:boardId` | owner | 204. Soft delete; the board is 404 for everyone afterwards |

### People with access

| Method and path | Needs | Notes |
|---|---|---|
| `GET /api/boards/:boardId/members` | any role | `{members:[{userId,name,email,color,role,source,locked}]}`. `source` is `owner`, `workspace` or `board`; `locked` is true for the workspace owner |
| `PUT /api/boards/:boardId/members/:userId` | owner | `{role: editor\|commenter\|viewer}`. Sets a board-level role for someone who already has access. 400 `owner_protected` for the workspace owner, 404 if the person has no access, 400 for `owner` |
| `DELETE /api/boards/:boardId/members/:userId` | owner | 204. Removes a board-level grant. 400 `workspace_member` (remove them from the workspace instead), 400 `last_owner` |

### Share links

| Method and path | Needs | Notes |
|---|---|---|
| `POST /api/boards/:boardId/share-links` | owner | `{role: editor\|commenter\|viewer, expiresInHours?}` Ã¢â€ â€™ 201 `{link:{id,token,role,expiresAt,createdAt}}`. **The token is returned once** and cannot be retrieved later. `owner` is rejected with 400. Join URL: `<site>/join/<token>` |
| `GET /api/boards/:boardId/share-links` | owner | Active links only (not revoked, not expired). Never includes tokens |
| `DELETE /api/boards/:boardId/share-links/:linkId` | owner | 204. **Stops new joins only. People who already joined keep their access** until an owner removes them |
| `POST /api/share/:token/redeem` | signed in | Ã¢â€ â€™ 200 `{boardId, boardTitle, workspaceName, role, changed}`. Grants the link's role **unless you already have an equal or higher one** (`changed:false`). Never grants owner. 404 `invalid_link`, 410 `link_expired` / `link_revoked`. Anonymous visitors are sent to `/login?returnTo=/join/<token>` by the web app |

### Evaluation hooks (only while `EVAL_ENABLED=true`, otherwise 404)
Full reference with examples: [`EVALUATION.md`](EVALUATION.md).

| Method and path | Role | Result |
|---|---|---|
| `POST /api/eval/session` | none | 200 `{board_id, owner_token, editor_token, commenter_token, viewer_token}` (exactly these five keys) |
| `GET /api/boards/:id/objects` | any member | 200 `{objects: [...]}` |
| `POST /api/boards/:id/objects` | editor, owner | 200 `{id}` |
| `PATCH /api/boards/:id/objects/:objectId` | editor, owner | 200 the serialized object |

Objects are read and written through the realtime service's authoritative Yjs document; POST and PATCH answer after the MySQL commit. `GET /api/config` reports `{"evalEnabled": true|false}`.

### Health

`GET /api/health` (Phase 0) reports the database, realtime and worker probes. 200 when the database is reachable, otherwise 503.

## 5. Error codes

`validation_failed`, `bad_request`, `unauthenticated`, `token_expired`, `session_revoked`, `invalid_credentials`, `invalid_session`, `session_reused`, `csrf_failed`, `forbidden`, `not_found`, `email_taken`, `user_not_found`, `already_member`, `last_workspace`, `owner_protected`, `last_owner`, `workspace_member`, `invalid_role`, `invalid_link`, `link_expired`, `link_revoked`, `rate_limited`, `payload_too_large`, `service_unavailable`, `internal_error`.

## 6. Examples (PowerShell with curl.exe)

```powershell
# Register (the cookie is saved to a file so refresh/logout can use it)
curl.exe -s -c cookies.txt -H "Content-Type: application/json" -d '{\"name\":\"Ada\",\"email\":\"ada@example.com\",\"password\":\"correct horse battery\"}' http://localhost:5000/api/auth/register
```
```powershell
# Use the accessToken from the response
curl.exe -s -H "Authorization: Bearer <accessToken>" http://localhost:5000/api/workspaces
```
```powershell
# Refresh (needs the cookie and the CSRF header)
curl.exe -s -b cookies.txt -c cookies.txt -X POST -H "X-Requested-With: mirro" http://localhost:5000/api/auth/refresh
```

## AI facilitator (Phase 6)

All endpoints need a Bearer access token. Creating a job is asynchronous: the request is validated, a job is queued and **HTTP 202** is returned immediately. The worker does the rest; poll the job. Roles: `owner` and `editor` may generate, read progress, cancel, undo and redo; `viewer` and `commenter` get **403** (and the results of AI still appear for them through the normal board sync). A job id of a board you cannot open answers **404**.

| Method and path | Body | Answer |
|---|---|---|
| `POST /api/boards/:id/ai/cluster` | `{ "selectedIds": ["id1", "id2"] }` (2 to 40 ids; only sticky notes count, at least 2 must be sticky) | `202 { job, duplicate }` |
| `POST /api/boards/:id/ai/diagram` | `{ "prompt": "Draw ...", "viewport": {"x":100,"y":200} }` (prompt 3 to 500 characters, viewport optional) | `202 { job, duplicate }` |
| `POST /api/boards/:id/ai/summary` | `{}` | `202 { job, duplicate }` |
| `GET /api/boards/:id/ai/jobs` | | `200 { jobs: [...20 newest], quota: {perMinuteLimit, usedLastMinute, dailyLimit, usedToday}, ai: {available} }` |
| `GET /api/ai/jobs/:id` | | `200 { job }` |
| `POST /api/ai/jobs/:id/cancel` | | `200 { job }` (a queued job is canceled at once; a running one stops before anything is applied) |
| `POST /api/ai/jobs/:id/undo` | | `200 { result: { state: "undone", changed, idempotent, reverted, skipped: [...] } }` |
| `POST /api/ai/jobs/:id/redo` | | `200 { result: { state: "applied", changed, idempotent, applied, skipped: [...] } }` |

**Job** (`status` is `queued`, `running`, `applying`, `succeeded`, `failed` or `canceled`; `stage` is one of `queued`, `reading`, `waiting_quota`, `generating`, `validating`, `applying`, `done`, `failed`, `canceled` with a human `stageLabel`; there are no percentages):
`{ id, boardId, type, status, stage, stageLabel, attempts, maxAttempts, retryAt, error: {code, message}|null, request, requestedBy: {id,name}, createdAt, finishedAt, cancelRequested, result: {counts, bounds, createdIds, skipped, meta, summary, empty, message}|null, operation: {state: "applied"|"undone", canUndo, canRedo, skipped}|null }`.

**Errors:** `400` validation (including `not_enough_notes`), `401`, `403` role too low, `404`, `409 ai_busy` (a *different* job is already active on the board; details carry `activeJobId`), `409 not_applied` (undo of a job that changed nothing), `409 conflict` (a concurrent change; retry), `503 ai_unavailable` (no AI configured on this server: honest, never a canned answer), `503` from the realtime service when it is unreachable.

**Duplicates:** one job is active per board. An **identical** request (same board, type, normalised prompt or the same notes) returns the existing job with `duplicate: true` and does not queue anything. Job states: `queued -> running -> applying -> succeeded`, or `failed` or `canceled` from any active state. Retryable failures (HTTP 429, 5xx, timeouts, an unreachable board service) put the job back to `queued` with a `retryAt` (bounded exponential backoff with jitter, at most 3 attempts); invalid model output and permanent request errors fail at once.

## Version history (Phase 7)

Bearer token required. Everyone who can open the board may list; owners and editors save and restore; commenters and viewers get **403** on save and restore; a user with no role gets 403 (same as every board route); an unknown or other board's version id is **404**. State blobs are never returned.

| Method and path | Body | Answer |
|---|---|---|
| `GET /api/boards/:id/versions` | | `200 { versions: [...newest first, max 100], currentSeq, restoreGeneration }` |
| `POST /api/boards/:id/versions` | `{ "name": "Before the workshop" }` (1 to 120 characters, one line, nothing else allowed) | `201 { version }` |
| `POST /api/boards/:id/versions/:versionId/restore` | none | `200 { restored: true, versionId, preRestoreVersionId, generation, seq, objectCount, changes: {removed, replaced, added, kept}, ms }` |

**Version:** `{ id, name, kind: "auto"|"manual"|"pre_restore", createdAt, createdBy: {id,name}|null, objectCount, byteSize, baseSeq, changesSince }` (`changesSince` is only set for `pre_restore`: updates committed after the restore it undoes; the panel warns when it is above 0).

**Errors:** `400 validation_failed`, `403 forbidden`, `404 version_not_found`, `422 version_unreadable` or `version_invalid` (the stored version is damaged; nothing is changed), `422 restore_invalid`, `503 board_busy` (the board's slot did not become ready within `REALTIME_SLOT_LIMIT_MS`; nothing was changed and the request cannot commit later), `503 not_durable` or `persistence_unavailable`. After a restore, `GET /api/ai/jobs/:id` reports AI operations older than it with `operation.stale: true`, and their undo and redo answer `409 stale_after_restore`.

## Comments and notifications (Phase 8)

Full reference: [`COMMENTS_AND_NOTIFICATIONS.md`](COMMENTS_AND_NOTIFICATIONS.md). All routes need a Bearer token. Roles are re-read from MySQL on every call.

| Method and path | Role | Notes |
|---|---|---|
| `GET /api/boards/:id/comments` | viewer+ | `status` = `open`, `resolved` or `all` (default `open`), `limit` (1-100), `cursor`; returns `threads` (with `replies`), `users`, `counts`, `nextCursor` |
| `POST /api/boards/:id/comments` | commenter+ | `{body, objectId}`, `{body, x, y}` or `{body, parentId}`; optional `requestId` (uuid) makes retries idempotent (200 with `duplicate:true`) |
| `PATCH /api/comments/:id` | author | `{body}` |
| `DELETE /api/comments/:id` | author or owner | soft delete |
| `POST /api/comments/:id/resolve` | editor+ | `{resolved}` (true to resolve, false to reopen), threads only |
| `GET /api/boards/:id/comments/mentionable` | viewer+ | people who can be mentioned on this board: `{members:[{userId,name,color,role}]}`, never e-mail addresses |
| `GET /api/notifications` | signed in | own notifications, newest first, `unread=1`, `limit`, `cursor`, `unreadCount` |
| `POST /api/notifications/read` | signed in | `{all:true}` or `{ids:[...]}`, own rows only |

Error codes added: `object_not_found` (400), `comment_not_found` (404), `not_a_thread` (400), `request_reused` (409).
