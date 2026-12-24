# Mirro realtime protocol and service (Phase 2A)

The `realtime` app is the **only** process that holds live board documents and the **only** writer of `board_updates` and `board_snapshots`. This page is the contract for the Phase 2B browser provider (`MirroProvider`) and for later REST and AI callers. The browser client, the public evaluation endpoints, versions and AI are later phases.

Code: `realtime/src/` (`server.js`, `ws/`, `rooms/`, `persistence/`, `gateway/`, `internal/`), `server/src/clients/realtimeNotifier.js` and `shared/src/doc/` (document layout, operations, validation).

## 0. The sync lifecycle in plain words

1. The browser opens a WebSocket and, as its **first message**, sends its access token and the board id. Nothing else is accepted before that.
2. The server checks the token, the login session and the user's role in MySQL, then answers `ready`. Only now does it send board data.
3. The two sides exchange what each is missing (Yjs "state vectors"). The browser receives the whole board; if it has offline edits the server receives them too.
4. While connected, every edit is a small Yjs update. The server applies it, **immediately forwards it to the other people**, and saves it to MySQL in small batches (about every 100 ms).
5. Only **after MySQL confirms the save** does the server send `ack` to the author. Until the ack arrives the browser keeps the edit and re-sends it after any reconnect, so nothing is lost even if the server crashes.
6. Yjs merges concurrent edits deterministically, so every browser, the server and the MySQL replay end with the identical board.
7. If permissions change (role lowered, member removed, board deleted, logout), the API tells the realtime service at once; a 10 s sweep covers a missed notification.

Three levels of "done" for an edit: **applied** (server accepted it), **broadcast** (others can see it) and **durable** (committed to MySQL; the only level that is acknowledged).

## 1. Connecting

Endpoint `ws://<host>:5001/ws` (`wss://` in production). **No board id and no token in the URL.** Browser origins must be in `CORS_ORIGIN`.

```
client                                      server
  â”‚â”€â”€ open /ws â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â–ºâ”‚  starts a 5 s authentication timer; sends NOTHING
  â”‚â”€â”€ {"t":"auth","token":â€¦,"boardId":â€¦} â”€â”€â”€â–ºâ”‚  verifies token, session, role (MySQL), joins the board's room
  â”‚â—„â”€â”€ {"t":"ready","role":â€¦,"userId":â€¦,"color":â€¦,"expiresAt":ms,"sessionBound":bool}
  â”‚â—„â”€â”€ (current presence of other users, binary 0x01)
  â”‚â”€â”€ SYNC step 1 (state vector) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â–ºâ”‚
  â”‚â—„â”€â”€ SYNC step 2 (what the client is missing) + SYNC step 1 (server's state vector)
  â”‚â”€â”€ SYNC step 2 (what the server is missing) â–ºâ”‚  applied if the role may write; committed to MySQL
  â”‚â—„â”€â”€ {"t":"synced","seq":N}                â”‚  sent only after that commit
  â”‚â”€â”€ CLIENT_UPDATE (id, update) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â–ºâ”‚  applied, broadcast to the others immediately
  â”‚â—„â”€â”€ {"t":"ack","ids":[id],"seq":N}        â”‚  sent only after the MySQL COMMIT containing it
```

### Before `ready`
| Event | Result |
|---|---|
| No `auth` within `REALTIME_AUTH_TIMEOUT_MS` (5 s) | `error auth_timeout`, close **4408** |
| Binary frame | close **4401** |
| Text that is not JSON, or any message other than `auth` | `error`, close **4401** (`dev.ping` is answered only when the development echo is enabled) |
| Text over `REALTIME_MAX_PAYLOAD_BYTES` (64 KB) | close **4413** |
| Bad, forged, unsigned or expired token | `error unauthenticated` / `token_expired`, close **4401** |
| Browser token whose session was revoked or expired | `error session_revoked`, close **4401** |
| Evaluation token while `EVAL_ENABLED` is false | close **4401** |
| Board unknown, malformed id or deleted | `error board_not_found`, close **4404** |
| User has no role on the board | `error forbidden`, close **4403** |
| Server has no database or `JWT_SECRET` | `error auth_unavailable`, close **4500** |
| Board cannot be loaded (see persistence) | `error room_unavailable`, close **4500** |

No board data of any kind is sent before `ready`. Tokens are never logged.

## 2. Messages

Text frames are JSON with a field `t`. Binary frames start with a tag byte.

| Tag | Name | Payload |
|---|---|---|
| `0x00` | SYNC | y-protocols sync message (step 1, step 2, update) |
| `0x01` | AWARENESS | y-protocols awareness update |
| `0x02` | CLIENT_UPDATE | varUint `clientUpdateId`, then a Yjs update |

Server to client JSON: `ready`, `ack {ids, seq}`, `synced {seq}`, `denied {reason, detail?, clientUpdateId?}` (`read_only` or `invalid`), `role {role}`, `reauthed {expiresAt, role}`, `status {persist:'ok'|'degraded'}` and `status {server:'restarting'}`, `error {code, message}` (followed by a close).

Client to server JSON: `auth {token, boardId}` (first message only) and `reauth {token}` (any time after `ready`).

### Token refresh on a live connection (`reauth`)
The client refreshes its access token over REST as usual, then sends `{"t":"reauth","token":<new>}`. The new token must belong to the **same user and the same login session** (evaluation tokens: same user). The server re-resolves the role and answers `{"t":"reauthed","expiresAt","role"}` (a `role` message precedes it if the role changed). Failure closes with **4401** and `error` code `identity_mismatch`, `session_mismatch`, `token_expired` or `unauthenticated`. `ready.sessionBound` is true for browser tokens: such connections are tied to the session and stay open after the access token expires (they end when the session is revoked); evaluation connections end at `expiresAt` unless the client reauthenticates first.

### Update guard (validation on an isolated copy, all or nothing)
Phase 2B correction: an invalid update can never damage previously valid content. The room keeps a **validation copy** of the document (created lazily, kept in step with the live document, rebuilt whenever a rejection dirtied it). Each incoming update is:
1. inspected (must decode; at most 100,000 structs; only the root types `objects` and `meta`),
2. applied to the validation copy, where it must **integrate completely** (an update that depends on data the server does not have, for example one that follows a rejected update from the same client, would otherwise be acknowledged but never become visible) and every object it touched must be valid (known type, finite numeric `x y w h`, known fields only, no nested shared types, text length),
3. only then applied to the live document, broadcast and persisted, exactly as received.

A rejected update changes **nothing**: not the live document, not MySQL, not any other client. **Valid and invalid changes in one update are rejected together** (an update is the unit of acceptance, so the outcome is predictable). The sender gets `denied {reason:'invalid', detail, clientUpdateId?, objectIds?}` with `detail` `bad_update` or `unresolved_dependency`, is never sent an `ack`, and (during the handshake) is still sent `synced` for the server state it received. The tenth invalid message closes the connection (4429). A well-behaved client treats `denied` as final for that update and everything after it (see `CANVAS.md` section 5: it resets to a fresh document and keeps the refused changes on the device), so a rejected update is never retried endlessly.

Close codes used: 1009 (frame over the hard limit), 1012 (restarting), 4401, 4403, 4404, 4408, 4413, 4429, 4500.

### Malformed input
After `ready`, invalid JSON, unknown tags or message types, truncated sync messages and undecodable updates are answered with `denied {reason:'invalid'}` and change nothing. The 10th invalid message closes the connection with 4429. More than `REALTIME_MAX_MSGS_PER_SEC` (200) messages per second closes with 4429. A frame over `REALTIME_MAX_SYNC_BYTES` (8 MiB) closes with 1009.

## 3. Permissions on every write

Writes are SYNC step 2 / update with a non-empty update, and CLIENT_UPDATE. (An empty step 2, which every read-only client sends during the handshake, is not a write.)

1. The connection's role must allow `object.write` (editor or owner).
2. The role must have been verified in MySQL within `REALTIME_ROLE_FRESH_MS` (15 s); otherwise it is re-checked **before** the write is applied.
3. A rejected write gets `denied read_only` (with `clientUpdateId` for CLIENT_UPDATE), changes nothing, is never persisted and never acknowledged.
4. If the re-check itself cannot reach the database the connection is closed (4500). The server never guesses, and the client re-sends everything unacknowledged after reconnecting.

**Immediate notification.** The Express API calls the realtime internal endpoints after the database commit of: logout and session revoke (user), workspace member role change or removal (user), board member role change or removal (user), board delete (board) and workspace delete (every board in it). The call is fire-and-forget (2 s timeout), never blocks or fails the API request, and is skipped when `INTERNAL_SECRET` is not set. If it is lost, the sweep below catches up.

A background sweep (`REALTIME_ROLE_SWEEP_MS`, 10 s) re-checks every connection: a lower role sends `{t:'role'}`; lost access closes with 4403; a deleted board 4404; an ended or expired session 4401 (logout takes effect within seconds). Evaluation connections end when their token expires. Browser connections are tied to the **session**, not to the 15-minute access token, so they are not dropped when the token expires.

Messages of one connection are processed strictly in order, even while a role check waits for the database.

## 4. Presence (awareness)

Any authenticated role, viewers included, may publish presence. The server only accepts updates for client ids that belong to that connection (at most 8), **stamps `user` {id, name, color, role} itself** (the `role` is the connection's role at join time; it was added in Phase 5 so other clients can label people), and keeps only `cursor {x,y}` and `selection` (up to 200 ids). Spoofed ids and oversized or malformed states are rejected. When a connection closes its presence is removed for everyone.

## 5. Rooms

One `Room` (one `Y.Doc`) per board, created by a **single-flight registry**: any number of simultaneous connections or requests share one load. States: `loading`, `active`, `closing`, `failed`.

- A caller that arrives while a room is `closing` waits for its flush to finish and then gets a fresh room.
- A failed load or a fatal persistence error puts the room in `failed`; callers get `room_unavailable` (4500) without hitting the database again until a cooldown passes (`REALTIME_ROOM_RETRY_MS`, doubling per failure, at most 60 s).
- A room with no connections unloads after `REALTIME_ROOM_IDLE_MS` (60 s): flush, compact, release.

## 6. Persistence

All of it is in `realtime/src/persistence/`.

| Topic | Behaviour |
|---|---|
| Loading | Newest readable snapshot, then every `board_updates` row after its `up_to_seq`, in `seq` order. If the newest snapshot cannot be decoded the previous one is used; if snapshots exist but none can be read, or a row cannot be applied, the room **fails** instead of serving a partial board. Gaps and unresolved dependencies are logged |
| Order | `seq` is per board, contiguous, assigned only by the room after a successful commit. `PRIMARY KEY (board_id, seq)` fences a second writer |
| Group commit | Updates wait up to `REALTIME_FLUSH_MS` (100 ms) or `REALTIME_FLUSH_BYTES` (64 KB), are merged with `Y.mergeUpdates` and written as **one row in one transaction**, which also advances `boards.updated_at` |
| Acknowledgement | `ack` and `synced` are produced only by `onCommit`, after the transaction committed. A duplicate of data that is already committed is acknowledged at once; a duplicate of data still in flight waits for that commit |
| Broadcast | Other clients receive an update immediately (before the commit); only the acknowledgement waits |
| Database failure | The batch is kept, **nothing is acknowledged**, `status degraded` is broadcast, the write is retried with back-off (`REALTIME_RETRY_MIN_MS` 200 ms to `REALTIME_RETRY_MAX_MS` 5 s), `status ok` follows recovery. The failed batch is retried **byte-identical**; data arriving meanwhile queues behind it and is written in order |
| Ambiguous commit | If the connection dies during COMMIT, the retry meets the duplicate key, finds its own identical row and treats it as committed. A different row at that `seq` is a **second writer**: the room fails (4500), nothing is acknowledged |
| Overload | If unacknowledged data exceeds `REALTIME_MAX_PENDING_BYTES` (50 MiB) connections are closed with 4500 |
| Compaction | **Off by default in Phase 2A** (`REALTIME_COMPACTION_ENABLED=false`; full compaction is a later phase). `compact()` is implemented and tested and runs automatically only when enabled. When enabled: triggered by `REALTIME_COMPACT_ROWS` (200) rows, `REALTIME_COMPACT_BYTES` (2 MiB), after `REALTIME_COMPACT_IDLE_MS` (60 s) of quiet, and when a room unloads. Holds the write lock, reads the watermark `S` (highest committed `seq`), rebuilds previous snapshot + committed rows up to `S` **from MySQL** (never from the live document) and stores that as the snapshot with `up_to_seq = S`. One transaction inserts it, trims the log only back to the snapshot used as the base, and keeps the newest two snapshots |
| Graceful shutdown | Refuse new connections, broadcast `status restarting`, flush every room in parallel (bounded by `REALTIME_SHUTDOWN_FLUSH_MS`, 20 s), then close sockets with 1012. If the database stays down the flush gives up at the timeout, logs it and never acknowledges the data |
| Crash | Anything not yet committed (at most about 100 ms of edits) is lost on the server only. Clients keep their documents and re-send their unacknowledged edits in the handshake after reconnecting |

Not done in 2A: versions and restore, AI apply/undo, the public evaluation endpoints (they use `board_versions`, `ai_*` and later phases).

## 7. Document operations (`@mirro/shared/doc`)

`createObject`, `patchObject` (only the fields given; text as a character diff; moving an anchored connector detaches it), `deleteObject` (un-parents children, frees connector ends), `getObject`, `readObject`, `listObjects`, `serializeObject`, `updateText`, `connectorGeometry`, `diffText`, `snapshotJson`, and validation: `validateObjectFields`, `validateObjectMap`, `validateDocStructure`, `touchedObjectIds`. Layout: `Y.Doc { meta: Y.Map, objects: Y.Map<id, Y.Map> }`, objects are flat `Y.Map`s (property-level merging), text is `Y.Text`, connector geometry is derived on read for anchored ends. Room creation materialises both root maps before applying remote updates (required for `touchedObjectIds`). See architecture section 7.

## 7b. Internal board gateway (for REST and AI callers)

Phase 3: the public evaluation routes of the Express API (`/api/boards/:id/objects`, see `EVALUATION.md`) are the first caller. They authenticate the bearer token themselves, then call this gateway with `X-Actor-User-Id` set to the authenticated user; the role is read from MySQL again here. The API chooses the object id, so a create is idempotent in effect (a second attempt with the same id gets 409 `object_exists`).

Read-only connections: a sync handshake reply that adds no content (only the delete set of a board that has history) is ignored silently; only a reply or update that adds new content from a viewer or commenter is answered with `denied read_only`.


HTTP on the realtime port, paths under `/internal/`. Not for browsers: requests with an `Origin` header are refused (403).

| Header | Meaning |
|---|---|
| `X-Internal-Secret` | Must equal `INTERNAL_SECRET` (constant-time compare). Missing or wrong: 401. No secret configured: 503 |
| `X-Actor-User-Id` | The user on whose behalf the call is made. Their role is read from MySQL on **every** call and checked with `can()` |

| Route | Action needed | Result |
|---|---|---|
| `GET /internal/boards/:id/objects` | `object.read` | `{objects}` |
| `POST /internal/boards/:id/objects` | `object.write` | 201 `{id, object, seq}`; optional `id` (`[A-Za-z0-9_-]{1,64}`), duplicate 409 `object_exists` |
| `GET /internal/boards/:id/objects/:objId` | `object.read` | `{object}` |
| `PATCH /internal/boards/:id/objects/:objId` | `object.write` | `{object, seq}` |
| `DELETE /internal/boards/:id/objects/:objId` | `object.write` | `{deleted:true, seq}` |
| `POST /internal/boards/:id/permissions/refresh` | secret only | `{refreshed:n}` |
| `POST /internal/users/:id/permissions/refresh` | secret only | `{refreshed:n}` |

Mutations use the same room as the WebSockets (live clients see them at once) and answer **only after the MySQL commit**. If the commit does not happen within `REALTIME_INTERNAL_COMMIT_TIMEOUT_MS` the answer is 503 `not_durable` (the change is applied and will be committed when MySQL recovers); a persistence outage is 503 `persistence_unavailable`. Errors use `{error:{code,message,details?}}`: 400 `validation_failed` / bad JSON, 401, 403, 404, 405, 413 (over 1 MiB), 503.

## 8. Configuration

All optional, in `.env` or the environment. The existing `REALTIME_PORT`, `REALTIME_MAX_PAYLOAD_BYTES`, `REALTIME_HEARTBEAT_MS`, `REALTIME_DEV_ENABLED`, `JWT_SECRET`, `EVAL_ENABLED` and the `DB_*` settings are unchanged.

| Variable | Default | Meaning |
|---|---|---|
| `REALTIME_MAX_SYNC_BYTES` | 8388608 | Largest frame after authentication. `REALTIME_MAX_PAYLOAD_BYTES` (64 KB) now limits control messages and anything before authentication |
| `REALTIME_MAX_MSGS_PER_SEC` | 200 | Per-connection message budget |
| `REALTIME_AUTH_TIMEOUT_MS` | 5000 | Time allowed for the first message |
| `REALTIME_ROLE_FRESH_MS` / `REALTIME_ROLE_SWEEP_MS` | 15000 / 10000 | Role freshness for writes / periodic re-check |
| `REALTIME_ROOM_IDLE_MS` / `REALTIME_ROOM_RETRY_MS` | 60000 / 5000 | Unload delay / failed-room cooldown |
| `REALTIME_FLUSH_MS` / `REALTIME_FLUSH_BYTES` | 100 / 65536 | Group-commit window |
| `REALTIME_RETRY_MIN_MS` / `REALTIME_RETRY_MAX_MS` | 200 / 5000 | Write retry back-off |
| `REALTIME_MAX_PENDING_BYTES` | 52428800 | Unacknowledged-data limit |
| `REALTIME_COMPACT_ROWS` / `_BYTES` / `_IDLE_MS` | 200 / 2097152 / 60000 | Compaction triggers |
| `REALTIME_SHUTDOWN_FLUSH_MS` | 20000 | Flush budget at shutdown |
| `REALTIME_COMPACTION_ENABLED` | false | Automatic snapshot compaction (the compact triggers above apply only when true) |
| `REALTIME_INTERNAL_COMMIT_TIMEOUT_MS` | 10000 | How long a gateway mutation waits for the commit before 503 `not_durable` |
| `INTERNAL_SECRET` | none | Shared secret for `/internal/*` and the API's notifier (never log or commit) |

## 9. Tests

| File | Covers |
|---|---|
| `tests/unit/doc-ops.test.js` | Object operations, connector geometry, text diff, randomised convergence of three replicas |
| `tests/unit/board-persistence.test.js` | Group commit, ack-after-commit, outage and retry, ambiguous commit, second writer, overload (fake transactional database, no MySQL needed) |
| `tests/unit/room-registry.test.js` | Single-flight, failed-load cooldown, closing rooms, idle unload, parallel shutdown flush |
| `tests/unit/awareness-guard.test.js` | Presence validation and spoof rejection |
| `tests/integration/realtime-auth.test.js` | Authentication, authorization, per-role write refusal, malformed input, limits (real WebSockets, `mirro_test_db`) |
| `tests/integration/realtime-sync.test.js` | Convergence, duplicates, presence, live permission changes, ordering |
| `tests/integration/realtime-persistence.test.js` | Durable acks, outages, restart and crash recovery, compaction, snapshot consistency and corruption fallback, failure handling |
| `tests/integration/realtime-lifecycle.test.js` | Reauth, token expiry, malformed and semantically invalid updates, offline edits and reconnect, 12 simultaneous clients converging |
| `tests/integration/realtime-gateway.test.js` | Internal gateway security, per-role permissions, operations, shared room and concurrency, durability (`not_durable`) |
| `tests/integration/realtime-permission-hooks.test.js` | Real API plus real realtime: role downgrade, member removal, board and workspace delete, logout, unreachable realtime |
| `tests/unit/doc-validation.test.js` | Shared document validation functions |
| `tests/helpers/realtime.js` | Server starter, role fixture, fault-injecting database wrapper, protocol-speaking `TestClient` |

Run: `npm test` (database tests are skipped automatically without MySQL credentials).

## 10. Known limitations

- Updates that depend on data the server never received stay pending inside Yjs (a client could grow this); there is no per-document size or object-count cap yet.
- The permission notification is best effort; if it is lost, the 10 s sweep and the per-write check (15 s) bound the delay.
- Automatic compaction is disabled, so the update log of a very active board grows until a later phase turns it on; loading replays all rows.
- A malicious editor can still create many valid objects (no object-count cap yet). The validation copy doubles the memory of an active room.
- A failed snapshot compaction (when enabled) is retried only at the next trigger.
- Corrupt-snapshot recovery keeps two snapshots; losing both readable snapshots in one incident makes the board fail to load (by design, with no data deleted).
- Single realtime instance per board (a second writer is detected and stopped, not merged).

Phase 5 usage: the browser publishes `cursor` as a point in **world coordinates** (about 16 updates per second at most, unchanged positions are not repeated, `null` when the pointer leaves, the tab is hidden or the socket closes) and `selection` as the ids of the selected objects. Presence is never written to the document, the update log, the outbox or the undo history. See `docs/PERFORMANCE.md` section 1.

## Phase 7 additions (compaction, restore, restore generation)

* **`ready`** now carries `restoreGeneration` (integer, 0 = never restored). A client compares it with the value it stored last time; a larger number means the board was restored while it was away, whether or not it received the `restored` message. This is the durable signal.
* **`restored`** `{t:'restored', versionId, generation}` is broadcast to every connected client after a restore commits and is published. It is informational: the restore itself arrives as an ordinary sync update.
* **Update kinds** in `board_updates` now in use: `client`, `ai`, `ai_undo`, `ai_redo`, `restore`.
* **Compaction is on by default** (`REALTIME_COMPACTION_ENABLED=true`). New settings: `REALTIME_AUTO_VERSION_INTERVAL_MS` (default 600000) and `REALTIME_SLOT_LIMIT_MS` (default 5000, the time limit of a restore's exclusive slot). The existing thresholds `REALTIME_COMPACT_ROWS` (200), `REALTIME_COMPACT_BYTES` (2 MiB), `REALTIME_COMPACT_IDLE_MS` (60 s) and the room-close trigger are unchanged. Details: `docs/VERSION_HISTORY.md`.
* **Internal routes** (secret and `X-Actor-User-Id`): `POST /internal/boards/:id/versions {name}` and `POST /internal/boards/:id/versions/:versionId/restore`.
* **Loading** fails explicitly (`LoadError`) when update rows are missing right after the base snapshot.

## Public /ws proxy (Phase 9B)

Hosts such as Render expose ONE public port, so the browser cannot reach the realtime process directly. The API (`server/src/wsProxy.js`) accepts the browser's HTTP `Upgrade` on `GET /ws`, validates it and then pipes the TCP socket to the private realtime process. It is a **byte tunnel** (no frame parsing): the realtime service performs the WebSocket handshake itself, so binary Yjs frames, the first-message `auth`, awareness, ping/pong, `permessage-deflate`, close codes (4xxx, 1012) and the heartbeat are unchanged. Chosen over a frame-level proxy (`ws` client plus server) because it adds no buffering of its own, preserves close codes exactly, and needs no new dependency; chosen over `http-proxy` to avoid a new dependency and an open-proxy surface.

* Enabled when `CLIENT_DIST_DIR` is set (`npm start`) or `WS_PROXY_ENABLED=true`; target is always `REALTIME_INTERNAL_URL` (http only), never taken from the request.
* Accepts only `GET /ws` with `Upgrade: websocket` (query ignored); other upgrade paths, including `/internal/*`, get 404; wrong method 400.
* Origin: no Origin (non-browser) is accepted; otherwise it must be in `CORS_ORIGIN` or equal the request's `Host` (same origin). The private hop carries no `Origin`, cookies or `Authorization`; client `X-Forwarded-*` headers are replaced by one `X-Forwarded-For`. Authentication is still the first WebSocket message, checked by realtime.
* At most `WS_PROXY_MAX_CONNECTIONS` tunnels (default 400; 503 beyond); connect timeout `WS_PROXY_CONNECT_TIMEOUT_MS` (504); realtime down answers 503; TCP keep-alive on the browser side; errors or close on either side destroy both, and `count()` returns to zero (tested, including abrupt drops).
* Backpressure: `pipe` pauses the source while the destination buffer is full.
* Shutdown: the API stops accepting tunnels, waits up to 4 s for realtime (which sends `restarting`, flushes and closes with 1012), then cuts the rest.
* Tests: `tests/integration/ws-proxy.test.js`, `tests/integration/production-stack.test.js`; browser suite with `E2E_PROXY=1`.
* Realtime reads **no** `PORT`; it binds `REALTIME_PORT` and optionally `REALTIME_HOST` (the launcher sets `127.0.0.1`).
