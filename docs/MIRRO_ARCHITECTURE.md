# MIRRO_ARCHITECTURE.md

**Status:** Approved with corrections (second senior architect review). Phases 0 (foundation), 1 (authentication, workspaces, boards, roles, share links) 2A (realtime CRDT backend and durable persistence) 2B (browser provider, durable outbox, first canvas) 3 (evaluation REST API) and 4 (complete editor with per-user undo) are implemented; Phases 5 to 9 are pending. Section 0.3 lists the approved corrections, which take precedence over any older wording below.
**Date:** 2026-12-22
**Audience:** the single developer building Mirro, and a second senior architect reviewing it.
**Location:** `docs/MIRRO_ARCHITECTURE.md`. Move it into the real repository when that is created (the repo must be public and created after the brief unlocks).

---

## 0. Reconciliation with the original assignment

This section lists every place where earlier proposals contradicted the assignment or your final decisions, and the resolution adopted in this document.

### 0.1 Contradictions found and resolved

| # | Topic | Earlier proposal | Assignment / final decision | Resolution in this document |
|---|---|---|---|---|
| C1 | `POST /api/eval/session` | Created one eval user and returned one token | Creates **a board with four users**, returns `{board_id, owner_token, editor_token, commenter_token, viewer_token}` | Four users (`kind='eval'`), one workspace, one board, five exact response keys (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§14) |
| C2 | Which hooks the flag controls | Only the session endpoint | "Test hooks ... enable them with an env flag" | All four hooks are registered only when `EVAL_ENABLED=true`. Otherwise they return 404 (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§14) |
| C3 | Connector geometry | Connectors stored `from`/`to` endpoints only | The contract gives **every** object `x,y,w,h`, including connectors | Free connectors: a line from `(x,y)` to `(x+w,y+h)` (w, h may be negative). Anchored connectors: `x,y,w,h` are **derived** from the endpoints at read time (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§7.3) |
| C4 | Browser sync client | Reuse `y-websocket`'s `WebsocketProvider` | Authenticate with the **first WS message**, send no data before auth, ack durable writes | Custom `MirroProvider` built on `y-protocols`. `y-websocket` is not used (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§9, ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§11) |
| C5 | Where AI undo metadata lives | In the Y.Doc (review recommendation) | **MySQL**, atomic with the AI update (decision 7) | MySQL `ai_operations`. Atomicity is achieved by preparing the change on a **forked scratch doc**, committing one MySQL transaction, and only then applying to the live doc (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§13) |
| C6 | Who may undo AI edits | Requester or owner | "undoable ... **for everyone**" (walkthrough question) | Any user with role ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°Ãƒâ€šÃ‚Â¥ editor can undo or redo any AI batch. The requester also gets Ctrl+Z / Ctrl+Shift+Z integration (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§13.6) |
| C7 | AI redo | Not offered | Explicit undo **and redo** (decision 7) | Redo is a first-class, persisted, synchronized transaction (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§13.5) |
| C8 | Mock AI provider | `MockProvider` as demo fallback and "canned last-known-good" | Mocks **only for tests**; production uses a real provider and fails honestly (decision 9) | The mock is loadable only when `NODE_ENV=test`. Production failures surface as `failed` jobs with a real error message (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§13.8) |
| C9 | Combined mode | In-process `MODE=all` gateway | Separate runnable apps; combined mode acceptable for **development** only | Four separate processes always. Combined dev mode = one `npm run dev` command that starts all of them. No in-process shortcut (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§5) |
| C10 | "Persistence" as a service | Module inside realtime | The assignment lists persistence as a component | Persistence is a distinct **layer** inside `realtime/` (`persistence/` module, sole writer of `board_updates` / `board_snapshots` / `board_versions`) plus the `database/` package for schema. Documented as a deliberate choice (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§3) |
| C11 | Export | PNG only | G1: **PNG, SVG and PDF**, plus templates (**retro, user journey**) | PNG and SVG are client-side with no new dependency. PDF needs one extra library (flagged in ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§1.2). Two templates (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§16 stretch) |
| C12 | Comments | Basic | "**Threads**, mentions, notifications" | One-level threads via `parent_id`, `@mention` tokens, notification rows (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§6, ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§8) |
| C13 | Restore permission | Owner only | "restore works" is tested; tester role unknown | **Editor and owner** may restore. A `pre_restore` version is always saved first, so restore is reversible (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§12.7) |
| C14 | Roadmap arithmetic | 35h presented as a 28h plan | Must be consistent | Core 28.0h + contingency 2.0h = 30.0h productive. Stretch work is listed separately and is **not** in the 30h (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§16) |
| C15 | Bonus value | Treated as optional polish | A working bonus can add up to +30, but the award is **not guaranteed** | One cheap bonus (AI critique ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ comments) is the first stretch item. Redis two-instance scaling is not planned (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§16.3) |
| C16 | Observing a canvas in tests | Not considered | Tests "open the board in several browsers". A `<canvas>` has no DOM | Add DOM-visible test hooks: `data-testid` attributes, an object-count attribute, remote cursors as DOM elements, and a read-only `window.__mirro` (assumption A5) |
| C17 | How browsers authenticate in tests | Not considered | Only tokens are returned; eval users have no known password | Evaluation-only URL-fragment bootstrap (section 0.3). Query strings and `localStorage` are not used |

### 0.2 Assumptions (A1, A2, A3, A5, A6, A7, A8 confirmed in review round 2; A4 superseded by section 0.3)

The assignment is silent on these. Each is isolated behind a constant or a single module so it is cheap to change.

| # | Assumption | Risk if wrong | Mitigation |
|---|---|---|---|
| A1 | Successful `POST /api/eval/session`, `POST .../objects`, `PATCH .../objects/{id}` return HTTP **200** | A test asserting 201 fails | One constant per endpoint (`EVAL_STATUS_*`). Easy flip |
| A2 | `PATCH` responds with the **full updated object** (superset of `{id}`) | A test expecting a different body | Includes `id` and every field, so most assertions pass |
| A3 | Error body is `{"error":{"code","message"}}` with 400/401/403/404 | A test checking `detail` or another key | Single error middleware, one place to change |
| A4 | **SUPERSEDED (section 0.3, correction 1).** Browsers use short-lived in-memory access tokens plus an HttpOnly refresh cookie. Only in evaluation mode may a token be bootstrapped from the URL fragment | The grader may not know the bootstrap mechanism | Documented evaluation-only bootstrap (section 0.3). Board routes `/board/:id` and `/boards/:id`. **Ask the organizers how their browsers authenticate, if possible** |
| A5 | Tests observe the canvas through DOM hooks or screenshots, not canvas internals (DOM attributes approved; `window.__mirro` restricted, see section 0.3 correction 2) | Tests cannot count objects | `data-testid` and `data-object-count` attributes, DOM cursors, evaluation-mode-only `window.__mirro` |
| A6 | When `EVAL_ENABLED` is not `true`, the four hooks return 404 | A test expects 403 | One constant |
| A7 | Share links require a logged-in user (no anonymous guests) | A test opens a share link anonymously | Out of mandatory scope. Cheap read-only guest mode only if time remains |
| A8 | `text` is always a string in GET responses (`""` when empty) | A test expects `null` | Stated here |

### 0.3 Approved corrections (review round 2)

These decisions were approved after the second architect review. They override any older wording in this document.

**Correction 1: Browser authentication**

| Topic | Decision |
|---|---|
| Access token | A JWT valid for 15 minutes (`ACCESS_TOKEN_TTL_MINUTES`) with claims `sub`, `kind`, `sid` (session id), `iat`, `exp`. The browser keeps it **in memory only**: never in a URL query string and never in `localStorage` |
| Browser session | Login creates a row in `auth_sessions` and sets an **opaque refresh token** in an `HttpOnly` cookie (`Secure` in production, `SameSite=Lax` when the SPA and API share a site; `SameSite=None; Secure` only if a cross-site deployment is unavoidable). Only the SHA-256 of the token is stored. Each refresh rotates the token; reuse of an old token revokes the session |
| Reload | On page load the SPA calls `POST /api/auth/refresh` (the cookie is sent automatically) to get a new access token. `POST /api/auth/logout` revokes the session and clears the cookie |
| CSRF | Refresh and logout require `Content-Type: application/json` and an exact `Origin` match against `CORS_ORIGIN`. `SameSite` adds a second layer. Bearer-authenticated API calls are not cookie-based and are not CSRF-exposed |
| Cross-site hosting risk | If the SPA and API sit on different registrable domains, browsers may block the refresh cookie as a third-party cookie. Check V8 detects this. Preferred fix: serve the API under the SPA's domain (host rewrite/proxy or shared parent domain). If neither is possible, the fallback is a per-tab `sessionStorage` token with a sliding one-hour expiry, which needs your explicit approval because it is weaker against XSS |
| WebSocket | Unchanged: first-message `auth` with the in-memory access token. The server records `sid`, and the 10 s permission sweep also checks that the session is not revoked. The client sends a fresh `auth` on every reconnect |
| HTTP API | Unchanged: `Authorization: Bearer <token>`, exactly as the evaluation API requires |
| Evaluation-only bootstrap | Only when `EVAL_ENABLED=true` (the SPA learns this from `GET /api/config`). The grader's browser opens `/board/<board_id>#eval_token=<jwt>`. The token travels in the URL **fragment**, which is never sent to a server, proxy log or Referer header. The SPA reads it, **removes it from the address bar immediately** with `history.replaceState`, keeps it in memory and in `sessionStorage` (this tab only, so a reload works), and uses it as the Bearer and WebSocket token. Evaluation tokens have `kind='eval'`, last 24 h, are accepted **only** while `EVAL_ENABLED=true`, and grant access only to evaluation sandbox boards. With the flag off the fragment is ignored and nothing is stored |
| Evaluation REST tokens | Unchanged: the four tokens returned by `POST /api/eval/session` are plain Bearer tokens |

**Correction 2: Test hooks**

- `window.__mirro` exists **only** when evaluation mode is on (server `EVAL_ENABLED=true`) **and** the open board is an evaluation sandbox (`boards.is_eval=1`). Otherwise it is not defined.
- It is read-only (frozen getters) and exposes non-sensitive state only: `ready`, `connection`, `role`, `objectCount`, `pendingCount`, `syncedSeq`, and `objects()` returning `{id,type,x,y,w,h}` with no text, user ids, emails or tokens.
- The approved `data-testid` attributes and `data-object-count` stay on the board root in all modes and never contain object text or user data.

**Correction 3: Persistence**

- *Durable acknowledgement:* an `ack` is sent only after the MySQL `COMMIT` of the row containing that update. Durability assumes MySQL runs with `innodb_flush_log_at_trx_commit=1` (the default); the deployment checks verify it.
- *Pending changes survive reloads:* `y-indexeddb` stores document state but not which updates the server acknowledged. The client therefore keeps an **outbox** in IndexedDB (`mirro-outbox-<boardId>`): each local update is written there with a monotonically increasing `clientUpdateId` (the counter is persisted too, so ids stay unique across reloads) **before** it is sent, and removed only when `ack` arrives. On load the outbox is read, the sync handshake runs, and unacknowledged updates are re-sent (idempotent).
- *"Saved" indicator:* shown only when the socket is connected, the handshake `synced` message has arrived, the outbox is empty, and no local change is newer than the last `ack`. Otherwise it shows **SavingÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦**, or **Offline, saved on this device** when disconnected. It never shows Saved on the strength of local IndexedDB alone.
- *Snapshot watermark:* a snapshot is built from the database, not from the live document. Compaction reads the previous snapshot and every committed update row up to the watermark `S` (the highest committed `seq`), replays them into a scratch document, and stores that state with `up_to_seq = S`. The snapshot therefore represents **exactly** the committed sequence up to S and never contains uncommitted edits (section 12.5).

**Correction 4: AI operations**

- *Write gate during the apply window:* while an AI apply, undo, redo or restore transaction slot is active, the room holds a **write gate**. Incoming human updates (WebSocket and REST) are queued in order and applied right after the slot finishes and its result has been published to the live document. The fork, the database commit and the live publication therefore all see the same document, and the recorded before/after values are exact. The gate has a 5 s limit; if the slot cannot finish in time it is aborted (rolled back, nothing visible) and the job is retried.
- *Protection of human edits:* operations skip any object or field whose current value differs from the `expected` value captured when the job read the board. Undo and redo skip fields and objects a human changed afterwards (section 13.5).
- *Redo never resurrects human deletions:* `ai_operations.created_state` records the fate of every created object: `present`, `removed_by_undo`, `kept_edited` or `deleted_by_human`. At undo time an object that is already absent is marked `deleted_by_human` and is never recreated. Redo recreates only objects marked `removed_by_undo`.

**Correction 5: Deployment claims**

- Production never serves fake AI results (the mock provider is accepted only when `NODE_ENV=test`).
- No free hosting, MySQL service or AI quota is assumed to be available. `docs/DEPLOYMENT_FEASIBILITY.md` records what official pages said on the date read, and every item stays **pending** until the Phase 0 gate (checks V1 to V8) passes on the chosen provider.
- The assignment's bonus (up to +30) is not guaranteed. Bonus work starts only after every mandatory item is verified.

### 0.4 Phase 1 implementation decisions

These were made while implementing Phase 1 and are binding for later phases. Full endpoint details are in `docs/API.md`.

| Topic | Decision |
|---|---|
| Role resolution | `shared/src/access` `resolveRole`: workspace owner is always board owner; otherwise a `board_members` row overrides the workspace role (either direction); otherwise the workspace role; an unrecognised stored role means no access. `can(role, action)` accepts only own properties of the action table, so `constructor` or `__proto__` are denied |
| 404 versus 403 | A malformed or unknown id is 404. A board or workspace that exists but where the caller has no role is 403. A deleted board is 404 for everyone |
| Ownership | Nobody can be promoted to owner through the API and share links can never grant it. The workspace owner is fixed (cannot be demoted or removed). A board creator who is not the workspace owner receives an explicit `board_members` owner row, so the last owner of a board can never be removed |
| Boards | Soft-deleted (`deleted_at`). Renaming needs editor or owner (`board.rename`); deleting, sharing and managing people need owner. Evaluation boards (`is_eval=1`) and workspaces owned by evaluation users never appear in any listing and cannot be joined through a link |
| Workspaces | Hard delete (cascades to boards). A user cannot delete their only owned workspace. Removing a member from a workspace also removes their board-level grants inside it |
| Share links | 256-bit random token, only its SHA-256 stored, shown once. Redeeming needs sign-in, never lowers an existing role, never creates redundant grants and is idempotent. Expired or revoked links answer 410; unknown ones 404. **Revoking a link stops new joins but does not remove people who already joined**; owners remove them from "People with access" |
| Refresh tokens | Rotated on every use with a compare-and-swap update. The previous token is tolerated for 10 seconds (two tabs refreshing at once); presenting it later revokes the whole session. The sliding expiry is 14 days |
| CSRF | Refresh and logout require the header `X-Requested-With: mirro` and, when an `Origin` header is present, an exact match with `CORS_ORIGIN` |
| Rate limits | Failed logins are limited per IP and email (10 per 15 minutes), registration 20 per hour per IP, refresh 60 per minute, link redemption 30 per minute, other API routes 600 per minute. `RATE_LIMIT_ENABLED=false` turns them off (used by the end-to-end tests) |
| Time zone | Every connection runs `SET time_zone = '+00:00'`; all timestamps are UTC |
| Tests and data safety | API tests and end-to-end tests use only the database `mirro_test_db`, refuse any other name, and delete only the rows they created (scoped by a per-run email suffix) |

### 0.5 Phase 2A implementation decisions

Implemented in `realtime/` and `shared/src/doc`. Full behaviour, configuration and limits are in `docs/REALTIME_PROTOCOL.md`.

| Topic | Decision |
|---|---|
| Scope | WebSocket first-message authentication, role-gated sync, awareness relay, single-flight room registry, group-commit persistence with acknowledgements, snapshot compaction from committed rows (implemented, automatic trigger off by default), load with snapshot fallback, graceful shutdown, the internal board gateway (`/internal/*`, secret plus acting user) and permission notifications from the API. **Not in 2A:** the browser provider and canvas (2B), the public evaluation endpoints (Phase 3, they will call the gateway), versions and restore (Phase 7), AI apply/undo (Phase 6) |
| Two size limits | `REALTIME_MAX_PAYLOAD_BYTES` (64 KB) limits control messages and everything before authentication (close 4413). The new `REALTIME_MAX_SYNC_BYTES` (8 MiB) limits frames after authentication (close 1009). Before this phase the single limit was enforced by the socket library (1009) |
| Pre-authentication contract | Binary frames close with 4401 (Phase 0 used 1003). Only `auth` (and the development `dev.ping` echo) is accepted. Phase 0 tests that asserted the placeholder behaviour were updated to this contract |
| Connection lifetime | Browser connections follow the **session** (checked by the 10 s sweep), not the 15-minute access token, so they are not dropped when the token expires. Evaluation connections end at token expiry. This follows correction 1 in section 0.3 |
| Role freshness | Every write-capable message re-checks MySQL if the verified role is older than `REALTIME_ROLE_FRESH_MS` (15 s). If the check cannot run, the connection is closed (4500) rather than guessing |
| Read-only handshake | A viewer's empty sync step 2 is not a write. Any non-empty update from a viewer or commenter gets `denied read_only` and is neither applied, persisted nor acknowledged |
| Extra fields | `denied` may carry `detail` (a short machine-readable reason) in addition to `reason` and `clientUpdateId` |
| Acknowledgement | Produced only by `BoardPersistence.onCommit`. Duplicates of committed data are acknowledged at once; duplicates of in-flight data wait for that commit |
| Compaction | Built from MySQL under the write lock, so a snapshot is exactly the committed state at its watermark. Full compaction is a later-phase deliverable, so the automatic triggers (after every commit, idle timer, room unload) are disabled unless `REALTIME_COMPACTION_ENABLED=true` |
| Reauth | `{t:'reauth',token}` refreshes the token of a live connection (same user and session). Evaluation connections end at token expiry unless reauthenticated |
| Update guard | Incoming updates are inspected, applied to a validation copy of the document and validated there (complete integration, valid touched objects); only an update that passes is applied to the live document. A rejected update changes nothing, valid and invalid parts of one update are rejected together, and the sender gets `denied invalid` (Phase 2B correction: nothing is ever deleted to repair the board) |
| Gateway and notifier | The gateway authorizes the acting user from MySQL on every call and answers only after the commit. The API notifies realtime after DB commits of permission changes (fire-and-forget); the 10 s sweep is the fallback |
| Fatal persistence errors | A different row at the next `seq` (second writer) or a missing board fails the room: no acknowledgement, clients closed with 4500, cooldown before reload |
| Update kind | All Phase 2A rows (including gateway mutations) use `kind='client'`. The other kinds (`rest`, `ai`, `restore`) are written by later phases |

### 0.6 Phase 2B implementation decisions

Implemented in `client/src/realtime`, `client/src/canvas` and `client/src/components/board`. Details and rationale: `docs/CANVAS.md`.

| Topic | Decision |
|---|---|
| Provider | A custom `MirroProvider` (native WebSocket, `y-protocols` sync, no `y-websocket`) that follows `REALTIME_PROTOCOL.md` exactly. Storage, token source and WebSocket class are injected, so it is tested against the real server in Vitest |
| Durable outbox | IndexedDB store of local changes with persisted, block-allocated update ids (never reused across reloads or tabs). An entry leaves the outbox only on `ack`, or on `synced` when it was part of the handshake upload. "Saved" needs a finished handshake and an empty outbox |
| Rejected changes | A refused update and everything after it (a Yjs client's changes are sequential) is kept on the device as `rejected`, and the local document is replaced by a fresh one (new client id) synced from the server. No retry loop is possible |
| Cache scoping | `mirro:doc:<userId>:<boardId>` in IndexedDB; board content is only opened after `GET /api/boards/:id` authorised the user; logout deletes the user's caches except boards with unsynced changes |
| Canvas | React Konva stage transformed by a local viewport; content in world coordinates; render data derived from Yjs per object (`BoardView`); Zustand holds only tool, selection, viewport and editing state |
| Offline scope | Edits survive network loss, realtime outages, restarts and page reloads. A fully offline application launch needs a service worker and cached identity and is not part of 2B |
| Test environment | The e2e run now also starts the real realtime service, controllable (stop, start, kill) through a test-only supervisor |

### 0.7 Phase 3 implementation decisions

Implemented in `server/src/routes/eval.js`, `objects.js`, `services/evalService.js`, `clients/realtimeGatewayClient.js`, `client/src/lib/evalBootstrap.js`. Reference: `docs/EVALUATION.md`.

| Topic | Decision |
|---|---|
| Public contract | Exactly the four company hooks, HTTP 200 for POST and PATCH, `{id}` for POST and the serialized object for PATCH. Errors use the usual envelope. All four are 404 unless `EVAL_ENABLED=true` |
| Where objects live | Only in the authoritative Yjs document: Express authenticates and authorizes, then calls the realtime gateway, which re-checks the role, mutates the same room browsers use and answers after the MySQL commit. No second document, no objects table |
| Identity of a write | The API generates the object id. A create is retried only after a refused connection (it provably never arrived); an ambiguous outcome is reported as 503 `outcome_unknown`, never retried |
| Provisioning | One transaction: 4 passwordless `kind='eval'` users, an eval-owned workspace, an `is_eval=1` board. Tokens are signed `kind='eval'` JWTs valid for `EVAL_TOKEN_TTL_HOURS` (default 24) |
| Rate limits | Evaluation limiters of their own (120 sessions and 6,000 object calls per minute per address) because the company's checks arrive as bursts; the normal API limiter is unchanged |
| Browser access | Fragment `#eval_token=<jwt>` (alias `#token=`), removed from the address bar immediately, kept in memory and this tab's `sessionStorage`. Chosen by us because the company did not specify one |
| Number parsing | `null`, empty strings and booleans are rejected as coordinates instead of becoming 0 or 1 |
| Rendering | Ellipse, text, connector and frame are drawn passively; sticky and rectangle remain the only editable types |
| Bug fixed | A read-only client could never finish the sync handshake on a board with history (its reply contains the delete set, which was treated as a write) |

### 0.8 Phase 4 implementation decisions

Implemented in `client/src/canvas`, `client/src/realtime/history.js`, `client/src/components/board` and `shared/src/doc`. Reference: `docs/CANVAS.md` section 11.

| Topic | Decision |
|---|---|
| Undo | One `Y.UndoManager` per document tracking only the `LocalOrigin` class. Undo applies the inverse of the user's own change as a normal transaction, so it is sent, acknowledged and persisted like any edit. Step boundaries follow the gesture group, not time. History is rebuilt with the document and cleared when write access is lost |
| Resize | Custom handles in world coordinates instead of a Konva Transformer, so no scale factor is ever stored and each resize is one undo step |
| Connectors | Ends are `{id}` or `{x, y}`; the visible geometry of an attached end is derived on read by the shared `connectorGeometry` (ellipse-aware); moving or resizing objects writes nothing to connectors |
| Style fields | `color` (text colour) and `align` added to the document schema, validation and the evaluation schemas (optional, additive); existing evaluation objects are unaffected |
| Layer order | Numeric `z` with half-step insertion and a one-off renumber only when equal values leave no room; ties by creation time then id |
| Copies | `cloneObjects` (shared): new ids, offset, connector remapping, all in one transaction; ends pointing at objects that were not copied become free points |
| Not done (Phase 5) | Frame editing, live cursors, viewport culling and rendering optimisation |

---

### 0.9 Phase 5 implementation decisions

- **Presence stays in awareness.** The server stamps `user {id,name,color,role}` (the role is new) and keeps only `cursor` and `selection`; presence never enters the Y.Doc, the update log, the outbox or the undo history. Cursors are sent in world coordinates, throttled to about 16 per second, deduplicated, and cleared on leave, hidden tab and disconnect.
- **Frames use `parentId`** with absolute world coordinates. Membership is decided by the centre point; the smallest containing frame wins, equal areas go to the lower id; no nesting; only sticky, rect, ellipse and text can be children; a dangling parent means no parent. This resolves the earlier open question about "frame children use absolute coordinates" (limitations list). Frame operations are shared functions (`shared/src/doc`) so Phase 6 AI actions can reuse them (`createFrame`, `layoutFrameChildren`). Objects created through REST are not adopted; the evaluation contract is unchanged.
- **Performance by not mounting.** Viewport culling (50 % overscan on a grid, selected and edited objects always mounted) and level of detail below 35 % zoom, instead of changing the canvas engine or the CRDT model. No new protocol and no change to the evaluation API.
- **Changed existing tests (disclosed):** `tests/unit/awareness-guard.test.js` and the Phase 2A presence test in `tests/integration/realtime-sync.test.js` now expect `role` in the stamped user; `selection.spec.js` test 35 clicks the frame's border because a frame's body no longer catches clicks.

### 0.10 Phase 6 implementation decisions

- **Apply path:** the worker sends validated operations (`createFrame`, `create`, `connect`, `adopt`) to the realtime internal API; realtime forks the committed state inside a room **transaction slot** (write gate, flush first), commits `board_updates` (kinds `ai`, `ai_undo`, `ai_redo`), `ai_operations` and `ai_jobs` in one MySQL transaction that re-verifies the worker lease, then publishes the committed delta to the live document. The room does not unload while a slot is pending. Ambiguous commits are resolved by looking for the row at that `seq`.
- **Undo and redo** follow section 13.5 (value checks for fields, content hashes for created objects, `kept_edited`, `deleted_by_human`, `removed_by_undo`). **Not implemented:** the Ctrl+Z action stack of section 13.6; the explicit Undo AI and Redo AI buttons are the interface.
- **Differences from section 13 as drafted:** invalid or off-schema model output is **never retried** (the draft said retryable) because the free tier is scarce; 429 does not consume an attempt when it is the application's own per-minute budget; the quota is persisted in a new table `ai_usage_log` (migration 0004) and reserved before every request; the unused progress percentages of the draft are not shown (real stages only); `ai_done` notifications are not written (the notification UI is a later phase).
- **Routes:** `POST /api/boards/:id/ai/{cluster,diagram,summary}`, `GET /api/boards/:id/ai/jobs`, `GET /api/ai/jobs/:id`, `POST /api/ai/jobs/:id/{cancel,undo,redo}`.
- **Changed existing tests (disclosed):** none weakened; `EXPECTED_TABLES` gained `ai_usage_log`; `playwright.config.js` now also starts the worker (test provider).

### 0.11 Phase 7 implementation decisions

- **Compaction** follows 12.5 with two refinements: the snapshot is validated and read back from MySQL before the log is trimmed (two transactions: snapshot and automatic version first, trimming second), and a log that is trimmed without a readable snapshot is a load error, never an empty board. It is on by default; the flag and thresholds stay configurable. Auto versions are written inside the snapshot transaction (at most once per 10 minutes, newest 20).
- **Versions and restore** follow 12.7 with the corrections requested in review: the restore is an ordinary Yjs update made against the current document inside `Room.exclusive` (time limit 5 s that cannot let an abandoned slot commit later), checked equal to the version before committing, and written with the `pre_restore` version in one transaction.
- **Additional schema (explained and approved in the plan):** migration `0005_version_metadata.sql` (`object_count`, `byte_size` on `board_versions`) as approved, and migration `0006_restore_generation.sql` (`boards.restore_generation`, `boards.restored_at`), which the review asked for as "durable restore-generation tracking if needed": it is needed because the offline policy must not rely on the informational WebSocket message, and the other places a restore could be recorded are pruned or trimmed.
- **Offline policy:** the restore generation travels in `ready`; a device that was away with unsynced work saves a recovery copy before merging. Stale AI jobs are cancelled and stale AI operations are not undoable after a restore.
- **Ctrl+Z for AI** (architecture 13.6) is implemented in the client history manager; the server endpoints are unchanged.
- **Retention:** auto 20, manual 50, `pre_restore` 20 (the architecture gave no number for the last).
- **Changed existing tests or files (disclosed):** the realtime test harness sets `REALTIME_COMPACTION_ENABLED=false` by default because older suites assert exact row counts (the production default is now true, and e2e runs with it on); the persistence test title that said "no automatic compaction in Phase 2A" was reworded; `EXPECTED_TABLES` is unchanged; `HistoryManager.undo()/redo()` still return booleans for local steps and a Promise for AI steps; the e2e supervisor can log the realtime output to a file (`E2E_REALTIME_LOG`).

## 1. Final technology stack

### 1.1 Decided stack

| Layer | Choice | Role |
|---|---|---|
| Language / modules | JavaScript, ES Modules everywhere | No TypeScript. Zod provides runtime contracts |
| Monorepo | npm workspaces | `client`, `server`, `realtime`, `worker`, `shared`, `database`, `tests` |
| Client UI | React + Vite | SPA |
| Styling / icons | Tailwind CSS, Lucide React | |
| Canvas | React Konva | Declarative per-object nodes |
| Ephemeral UI state | Zustand | Tool, selection, viewport, panel state. **Never board content** |
| API | Node.js + Express | REST, auth, permissions, evaluation hooks |
| Database | MySQL 8 + `mysql2/promise` | Parameterized queries only. Versioned SQL migrations |
| Auth | JWT (HS256) + `bcryptjs` | No native build |
| Realtime | `ws` + `y-protocols` + Yjs | Custom server and custom client provider |
| Offline | `y-indexeddb` | Local persistence per board |
| Job queue | MySQL table | Atomic claim, lease, retry, reaper |
| AI | Gemini API behind a provider interface | Real provider in production |
| Diagram layout | Dagre | Deterministic layered layout |
| Validation | Zod | Shared schemas |
| Tests | Vitest, Playwright | |

### 1.2 Supporting libraries and additions beyond your list

These are ordinary supporting dependencies, not architectural choices. **PDF export is the only one needing your approval.**

| Library | Purpose | Status |
|---|---|---|
| `cors`, `helmet`, `express-rate-limit` | API hardening | Include |
| `dotenv`, `concurrently` | Config and combined development mode | Include |
| `pino` (or `console` with a tiny wrapper) | Structured logs | Optional |
| PDF library (for example `jspdf`) | G1 PDF export | **Needs approval**, stretch only. Fallback: SVG export plus the browser's print-to-PDF |

### 1.3 Explicitly excluded

Redis and BullMQ (mandatory scope), Prisma and other ORMs, Socket.IO, `y-websocket` (client and server), Fabric.js, Automerge, Docker for development, any mock AI in production. Redis may return **only** for the two-instance bonus (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§16.3).

### 1.4 Identifier and token conventions

| Item | Convention |
|---|---|
| Entity ids | UUID v4 strings from `crypto.randomUUID()`, stored as `CHAR(36)`. No library |
| Time | `DATETIME(3)` in UTC |
| Update sequence | `BIGINT UNSIGNED`, per-board, assigned by `realtime` |
| JWT | HS256, algorithm pinned on verify. Access tokens: 15 minutes, claims `sub`, `kind`, `sid`, `iat`, `exp`, held in memory only. Evaluation tokens: 24 hours, `kind='eval'`. Browser sessions use an opaque refresh cookie (section 0.3) |
| Share link token | 32 random bytes, base64url. Only its SHA-256 is stored |

---

## 2. High-level architecture

```mermaid
flowchart LR
  subgraph Browser
    SPA["client (React + Konva)<br/>Y.Doc + y-indexeddb<br/>MirroProvider"]
  end

  subgraph Services
    API["server (Express)<br/>auth, workspaces, boards,<br/>comments, AI intake, eval hooks"]
    RT["realtime (ws + Yjs)<br/>authoritative Y.Docs<br/>persistence layer"]
    WK["worker<br/>AI jobs"]
  end

  DB[("MySQL 8")]
  LLM["Gemini API"]

  SPA -- "HTTPS REST<br/>Bearer JWT" --> API
  SPA -- "WSS /ws<br/>first-message auth" --> RT
  API -- "SQL" --> DB
  RT -- "SQL" --> DB
  WK -- "SQL (queue)" --> DB
  WK -- "HTTPS" --> LLM
  API -- "internal HTTP<br/>X-Internal-Secret" --> RT
  WK -- "internal HTTP<br/>X-Internal-Secret" --> RT
```

### 2.1 Communication summary

| Path | Protocol | Purpose |
|---|---|---|
| client ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ server | HTTPS REST, `Authorization: Bearer` | Auth, CRUD, comments, AI job intake, versions |
| client ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ realtime | WSS, first message authenticates | Sync, awareness, durable acks |
| server ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ realtime | Internal HTTP + secret | Evaluation object operations, restore, permission refresh, AI undo/redo |
| worker ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ realtime | Internal HTTP + secret | Read board objects for AI input, apply AI batch |
| server / realtime / worker ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ MySQL | SQL | Each service owns the tables listed in ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§3 |
| worker ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ Gemini | HTTPS | LLM calls |

### 2.2 Single sources of truth

| Data | Authority |
|---|---|
| Canvas objects | The Yjs document held by `realtime`, persisted as snapshot plus update log. **There is no objects table** |
| Identity, roles, membership, share links | `server` (MySQL) |
| Comments, notifications | `server` (MySQL) |
| AI jobs and AI undo metadata | MySQL. `worker` owns job lifecycle. `realtime` owns `ai_operations` |
| Versions | `realtime` (derived copies of document state) |

---

## 3. Service responsibilities

| App | Owns | Must not do |
|---|---|---|
| **client** | Rendering, local Y.Doc, local undo (`Y.UndoManager`), IndexedDB, UI state, export (PNG/SVG), AI panel, comments UI | Trust its own role. Write board data over REST |
| **server** | Registration, login, JWT, workspaces, members, boards, share links, comments, notifications, AI job creation and polling, version listing, evaluation hooks. Writes: `users`, `workspaces`, `workspace_members`, `boards`, `board_members`, `share_links`, `comments`, `notifications`, `ai_jobs` (insert) | Mutate canvas content directly. Always calls `realtime` |
| **realtime** | WebSocket auth and room lifecycle, authoritative Y.Docs, permission enforcement on every write, awareness, group commit, acks, snapshot compaction, versions and restore, AI apply/undo/redo transactions, internal HTTP API. Writes: `board_updates`, `board_snapshots`, `board_versions`, `ai_operations`, and the AI-completion fields of `ai_jobs` | Issue or accept JWTs for login. Call the LLM |
| **worker** | Claim jobs, call the LLM, validate output, compute layout, ask `realtime` to apply, retries, lease heartbeats, reaper. Writes: `ai_jobs` (status, progress, attempts) | Touch the Y.Doc directly or write board tables |
| **shared** | Zod schemas, role matrix, `getEffectiveRole`, document operations (`objectOps`), protocol constants, layout functions | Hold service-specific state |
| **database** | Versioned SQL migrations and the migration runner. Optional benchmark seeding script | |
| **tests** | Vitest integration/contract tests and Playwright end-to-end tests | |

**Why persistence is a layer, not a fifth deployable.** The assignment lists persistence as a component. It is the part of `realtime` that exclusively reads and writes the snapshot and update tables, so there is exactly one writer per board. Splitting it into a network service would add a hop and a consistency problem with no benefit.

**Trust boundaries.** Browsers are untrusted. `server` and `realtime` both verify JWTs and resolve roles through the **same** `shared` function. Internal HTTP is authenticated by a secret compared in constant time. The worker is trusted but its output is validated as untrusted.

---

## 4. Low-level architecture

### 4.1 client

| Area | Design |
|---|---|
| Pages | `Login`, `Register`, `Dashboard`, `Board`, `Join` (share-link redemption) |
| Board page | `CanvasStage`, `Toolbar`, `PresenceBar`, side panels: `CommentsPanel`, `AiPanel`, `HistoryPanel`, `SharePanel`, plus `ConnectionStatus` |
| Document layer | `createBoardDoc(boardId)` builds the `Y.Doc`, `IndexeddbPersistence`, `MirroProvider`, and `Y.UndoManager` (scope `objects`, tracked origin `LOCAL`) |
| Shape rendering | A hook returns the list of object ids (changes only on create/delete). Each `<ObjectNode id>` subscribes to **its own** `Y.Map` through `useSyncExternalStore`, so a move re-renders one node |
| Viewport | Stage scale and position live in Zustand. `screenToWorld(p) = (p ÃƒÆ’Ã‚Â¢Ãƒâ€¹Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ pos) / scale`. Zoom around the cursor, clamp 0.1ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â€šÂ¬Ã…â€œ4 |
| Culling and level of detail | A linear bounds scan on `requestAnimationFrame`, with a margin. At low zoom: no text, `listening=false`, simple shapes |
| Perf fallback | If a 2,000-node react-konva spike mounts too slowly, build the scene imperatively (plain Konva nodes in a loop). React keeps only the UI chrome |
| Interaction | Select, marquee, multi-select, move, resize (Konva `Transformer`), text overlay (`<textarea>` bound to `Y.Text` through prefix/suffix diff), connectors, frames, shortcuts, per-user undo/redo |
| Writes | All board mutations call `shared/doc` operations inside `doc.transact(fn, LOCAL)`. Drag writes are throttled to ~30/s. `stopCapturing()` on pointer-down makes a drag one undo step |
| Presence | Awareness: `{user:{id,name,color}, cursor, selection}`. Remote cursors render as **DOM elements** with names |
| Action stack | Interleaves local undo steps and AI batches for Ctrl+Z (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§13.6) |
| Offline UI | `ConnectionStatus`: Connected, Reconnecting, Offline (saved locally), Saving, Saved |
| Test hooks | `data-testid` values, `data-object-count` on the board root and `data-mirro-ready` in all modes. `window.__mirro` only for evaluation sandbox boards while evaluation mode is on (section 0.3, correction 2) |
| Export | PNG via `stage.toDataURL`. SVG generated from the object list. PDF stretch |

### 4.2 server

Layering: `routes ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ services ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ repositories ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ mysql2`. (Phase 1 merged the thin "controller" layer into the route modules: a handler parses input with Zod, calls one service method and shapes the response.)

| Concern | Design |
|---|---|
| Middleware order | `requestId ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ helmet/cors ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ rateLimit ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ authenticate ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ requireBoardRole(min) ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ validate(zod) ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ controller ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ errorHandler` |
| `authenticate` | Verify JWT (HS256 pinned), load user, attach `req.user` |
| `requireBoardRole` | Resolves the board from **any** id in the path (board, comment, job, version) and then calls `getEffectiveRole`. This removes the IDOR class of bugs |
| `realtimeClient` | Internal HTTP wrapper with timeout and secret |
| Errors | One envelope, `{error:{code,message}}` |
| Rate limits | Login/register: modest. Evaluation hooks and general API: high (600/min per token) so a parallel grader is never throttled |
| Proxy | `trust proxy` set for accurate client IPs |

### 4.3 realtime

| Module | Responsibility |
|---|---|
| `wsServer` | Upgrade at `/ws`. Per-connection state machine (below). `maxPayload` limit. Ping/pong every 25s, drop at 60s. Per-connection message rate limit |
| `connection` | Holds `userId`, `role`, `roleVerifiedAt`, `tokenExp`, awareness client ids |
| `roomRegistry` | **Single-flight** room acquisition. Owns room states |
| `room` | The Y.Doc, awareness, connections, persistence queue, idle timer |
| `persistence/queue` | Per-room serialized queue. Group commit, ack, snapshot compaction, serialized "transaction slots" for AI/restore |
| `persistence/loader` | Snapshot + log replay with fallback |
| `versions` | Auto/manual versions, restore |
| `aiOps` | AI apply, undo, redo (fork ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ MySQL tx ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ live apply) |
| `permissions` | Role refresh every 10s, invalidation endpoint |
| `internalApi` | `/internal/*` routes guarded by secret |
| `shutdown` | SIGTERM/SIGINT flush |

**Connection state machine.** `connected(unauthenticated) ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ authenticated(ready) ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ closed`. Unauthenticated connections: 5s timeout, no outbound data, binary frames cause close `4401`.

**Room states.**

```mermaid
stateDiagram-v2
  [*] --> loading: acquire(boardId)
  loading --> active: snapshot + log replayed
  loading --> failed: load error
  active --> closing: idle 60s with 0 connections, or shutdown
  closing --> [*]: flushed, compacted, destroyed
  failed --> loading: retry after cooldown
```

| Rule | Behavior |
|---|---|
| Single-flight | `rooms: Map<boardId, Room>`. Each entry holds a `ready` promise. Concurrent `acquire` calls await the same promise |
| loading | Callers wait. A load error moves the room to `failed` and rejects all waiters |
| active | Normal operation |
| closing | New `acquire` calls **wait for close to finish**, then create a fresh room. A room with unflushed data never completes closing until the flush succeeds |
| failed | Holds the error and a cooldown (5s, doubling to 60s). Requests get 503 / WS close `4500`. A later `acquire` after cooldown retries load |
| Dual-writer detection | `board_updates` has `PRIMARY KEY (board_id, seq)`. A duplicate-key error on insert means another process wrote the same board. The room goes `failed` and logs loudly |

### 4.4 worker

| Module | Responsibility |
|---|---|
| `poller` | Every 1s selects a due queued job and claims it atomically |
| `heartbeat` | Extends the lease every 20s while a job runs |
| `reaper` | Every 15s recovers abandoned jobs (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§13.3) |
| `handlers/{cluster,diagram,summary}` | Fetch input from `realtime`, build the prompt, validate output, compute ops |
| `providers/{gemini,mock}` | `generateJson({system,user,schema,signal})`. `mock` only loads when `NODE_ENV=test` |
| `validators` | Zod then semantic checks |
| `applyClient` | Calls `realtime` internal apply |

### 4.5 shared

| Module | Content |
|---|---|
| `roles` | Rank `viewer < commenter < editor < owner`, `can(role, action)`, `getEffectiveRole(db, userId, boardId)` |
| `schemas` | Zod: auth, workspaces, boards, comments, AI params and AI outputs, evaluation bodies |
| `doc` | `createObject`, `patchObject`, `deleteObject`, `readObject`, `listObjects`, `connectorGeometry`, `hashObject`, `applyOps` (with human-edit protection), `buildInverse` |
| `protocol` | WS message tags and shapes, close codes |
| `layout` | Cluster grid layout, Dagre diagram layout (pure functions) |

### 4.6 Performance design (2,000 objects)

| Concern | Design |
|---|---|
| Load path | WS auth ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ sync step 2 payload (~0.5ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â€šÂ¬Ã…â€œ1.5 MB) ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ `applyUpdate` ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ ids ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ cull ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ mount visible nodes |
| Payload | `permessage-deflate` enabled for large frames. Lean objects: create `Y.Text` only for types that need it |
| Rendering | Per-object subscription, culling, level of detail, `perfectDrawEnabled=false`, `listening=false` for inert shapes |
| Early spike | In Phase 4, mount 2,000 nodes at fit-to-screen **before** building more features. Decide react-konva vs imperative scene on a measured number |
| Measurement | Playwright: seed 2,000 objects through the evaluation API, open in a production build, measure `navigationStart ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ data-mirro-ready`. Run 10 times, record p50/p95, target p95 < 2000ms. Separately sample `requestAnimationFrame` deltas during a scripted pan/zoom for smoothness |

---

## 5. Folder structure

```
mirro/
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ package.json                  # npm workspaces + root scripts (dev, migrate, test)
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ .env.example
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ README.md
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ client/
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡  ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ index.html, vite.config.js         # Tailwind v4 through the Vite plugin (no tailwind.config.js)
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡  ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ src/
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ main.jsx, App.jsx, routes.jsx
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ pages/                  # Login, Register, Dashboard, Board, Join
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ components/
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡  ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ canvas/              # CanvasStage, ObjectNode, shapes/*, Transformer, ConnectorNode,
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡  ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡                       #   FrameNode, TextEditor, CursorsOverlay
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡  ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ panels/              # CommentsPanel, AiPanel, HistoryPanel, SharePanel
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡  ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ ui/                  # Button, Dialog, Toast, ConnectionStatus
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ collab/                 # createBoardDoc, MirroProvider, ackTracker, awarenessBridge
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ hooks/                  # useObjectIds, useObject, usePresence, useUndo, useViewport,
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡                          #   useActionStack, useAiJobs
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ stores/                 # uiStore, viewportStore (Zustand)
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ services/               # apiClient, auth, boards, comments, ai, versions
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ export/                 # png, svg, (pdf)
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ templates/              # retro.json, userJourney.json
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ lib/                    # coords, geometry, testHooks
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ server/
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡  ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ src/
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ index.js, app.js, config.js
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ routes/                 # auth, workspaces, boards, members, shareLinks, versions,
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡                          #   comments, notifications, ai, eval, health
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ controllers/ services/ repositories/
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ middleware/             # authenticate, requireBoardRole, validate, rateLimit, error
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ clients/realtimeClient.js
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ realtime/
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡  ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ src/
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ index.js, config.js
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ ws/                     # wsServer, connection, messages, awarenessGuard
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ rooms/                  # roomRegistry, room
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ persistence/            # queue, loader, snapshotter, versions
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ ai/                     # aiOps (apply/undo/redo), forkDoc
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ permissions/            # refresher
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ internal/               # internalApi, secretGuard
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ shutdown.js
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ worker/
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡  ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ src/
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ index.js, config.js
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ queue/                  # poller, claim, heartbeat, reaper
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ handlers/               # cluster, diagram, summary
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ providers/              # gemini, mock (test only), providerFactory
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ prompts/ validators/
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ applyClient.js
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ shared/
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡  ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ src/
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡     ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ roles/ schemas/ doc/ protocol/ layout/ constants.js
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ database/
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡  ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ migrations/                # 0001_init.sql, 0002_..., forward-only
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡  ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ lib/runner.js              # migration runner (checksums, advisory lock, status)
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡  ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ migrate.js, check.js       # npm run db:migrate / db:check
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡  ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ seed/                      # benchmark seeding (2,000 objects through the evaluation API)
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ tests/
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡  ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ contract/                  # evaluation API contract tests (any base URL)
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡  ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ integration/               # permissions, persistence, convergence, AI (Vitest)
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡  ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ e2e/                       # Playwright
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡  ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ perf/                      # 2,000-object timing
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ docs/
   ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ MIRRO_ARCHITECTURE.md
   ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ (README assets, walkthrough notes, Phase 0 feasibility results)
```

**Combined development mode:** `npm run dev` at the root starts `server`, `realtime`, `worker`, and the Vite dev server with `concurrently`. Each can also be started alone (`npm run dev -w realtime`). Combined mode changes nothing in the code paths: services still talk over HTTP and WS.

**Ports (defaults):** client 5173, server 5000, realtime 5001 (WS `/ws`, `/health` and later `/internal/*`), worker 5002 (health only).

---

## 6. MySQL schema

MySQL 8, InnoDB, `utf8mb4`. All queries are parameterized. Migrations are **forward-only SQL files** applied by `database/migrate.js`, recorded in `schema_migrations(version, name, checksum, applied_at)`. Each service checks on startup that no migration is pending and refuses to start otherwise.

### 6.1 Tables

| Table | Columns | Keys and indexes |
|---|---|---|
| `users` | `id CHAR(36)`, `email VARCHAR(255)`, `display_name VARCHAR(80)`, `password_hash VARCHAR(100) NULL`, `kind ENUM('user','eval','system')`, `color CHAR(7)`, `created_at` | PK `id`. UNIQUE `email` |
| `auth_sessions` | `id CHAR(36)`, `user_id`, `token_hash CHAR(64)` (SHA-256 of the opaque refresh token), `prev_token_hash CHAR(64) NULL` and `rotated_at NULL` (reuse detection, migration 0002), `user_agent VARCHAR(255) NULL`, `created_at`, `last_used_at NULL`, `expires_at`, `revoked_at NULL` | PK `id`. UNIQUE `token_hash`. INDEX `user_id`. FK `user_id ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ users` ON DELETE CASCADE |
| `workspaces` | `id`, `name VARCHAR(120)`, `owner_id`, `created_at` | FK `owner_id ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ users`. INDEX `owner_id` |
| `workspace_members` | `workspace_id`, `user_id`, `role ENUM('owner','editor','commenter','viewer')`, `created_at` | PK `(workspace_id,user_id)`. INDEX `user_id`. FKs |
| `boards` | `id`, `workspace_id`, `title VARCHAR(160)`, `created_by`, `is_eval TINYINT(1)` (1 for evaluation sandbox boards), `deleted_at NULL`, `created_at`, `updated_at` | INDEX `workspace_id`. FKs |
| `board_members` | `board_id`, `user_id`, `role ENUM(...)`, `created_at` | PK `(board_id,user_id)`. INDEX `user_id` |
| `share_links` | `id`, `board_id`, `token_hash CHAR(64)`, `role ENUM('editor','commenter','viewer')`, `created_by`, `expires_at NULL`, `revoked_at NULL`, `created_at` | UNIQUE `token_hash`. INDEX `board_id` |
| `board_updates` | `board_id CHAR(36)`, `seq BIGINT UNSIGNED`, `update_data LONGBLOB`, `kind ENUM('client','rest','ai','ai_undo','ai_redo','restore')`, `actor_user_id NULL`, `ref_id CHAR(36) NULL`, `created_at` | **PK `(board_id, seq)`**. FK `board_id` |
| `board_snapshots` | `id BIGINT UNSIGNED AUTO_INCREMENT`, `board_id`, `up_to_seq BIGINT UNSIGNED`, `state LONGBLOB`, `byte_size INT`, `created_at` | PK `id`. UNIQUE `(board_id, up_to_seq)` |
| `board_versions` | `id CHAR(36)`, `board_id`, `label VARCHAR(120)`, `kind ENUM('auto','manual','pre_restore')`, `base_seq BIGINT UNSIGNED`, `state LONGBLOB`, `created_by NULL`, `created_at` | INDEX `(board_id, created_at)` |
| `comments` | `id`, `board_id`, `parent_id NULL`, `author_id`, `object_id CHAR(36) NULL`, `x DOUBLE NULL`, `y DOUBLE NULL`, `body TEXT`, `resolved_at NULL`, `resolved_by NULL`, `edited_at NULL`, `deleted_at NULL`, `created_at` | INDEX `(board_id, created_at)`. INDEX `parent_id`. INDEX `object_id` |
| `notifications` | `id`, `user_id`, `type ENUM('mention','reply','ai_done','ai_failed')`, `board_id`, `comment_id NULL`, `ai_job_id NULL`, `actor_id NULL`, `read_at NULL`, `created_at` | INDEX `(user_id, read_at, created_at)`. UNIQUE `(user_id, type, comment_id)` for dedupe |
| `ai_jobs` | `id`, `board_id`, `requested_by`, `type ENUM('cluster','diagram','summary','critique')`, `params JSON`, `status ENUM('queued','running','applying','succeeded','failed','canceled')`, `stage VARCHAR(60)`, `progress TINYINT`, `attempts TINYINT`, `max_attempts TINYINT DEFAULT 3`, `next_run_at DATETIME(3)`, `locked_by VARCHAR(60) NULL`, `lease_expires_at DATETIME(3) NULL`, `result JSON NULL`, `error_code VARCHAR(40) NULL`, `error_message VARCHAR(500) NULL`, `active_board_id CHAR(36) NULL`, `created_at`, `started_at NULL`, `finished_at NULL` | INDEX `(status, next_run_at)`. INDEX `(board_id, created_at)`. **UNIQUE `active_board_id`**: set at creation, cleared on terminal state, which enforces one active job per board |
| `ai_operations` | `id`, `job_id`, `board_id`, `update_seq BIGINT UNSIGNED`, `state ENUM('applied','undone')`, `forward_ops JSON`, `inverse_ops JSON`, `created_hashes JSON`, `created_state JSON` (per created object: present, removed_by_undo, kept_edited, deleted_by_human), `skipped JSON`, `cas_version INT`, `applied_by`, `updated_at`, `created_at` | **UNIQUE `job_id`** (idempotency marker). INDEX `board_id` |
| `board_visits` | `user_id`, `board_id`, `last_opened_at` (migration 0003, powers "Recent boards") | PK `(user_id, board_id)`. INDEX `(user_id, last_opened_at)`. FKs ON DELETE CASCADE |
| `schema_migrations` | `version`, `name`, `checksum`, `applied_at` | PK `version` |

### 6.2 ER diagram

```mermaid
erDiagram
  users ||--o{ workspaces : owns
  workspaces ||--o{ workspace_members : has
  users ||--o{ workspace_members : joins
  workspaces ||--o{ boards : contains
  boards ||--o{ board_members : has
  users ||--o{ board_members : joins
  boards ||--o{ share_links : has
  boards ||--o{ board_updates : logs
  boards ||--o{ board_snapshots : compacts
  boards ||--o{ board_versions : keeps
  boards ||--o{ comments : has
  comments ||--o{ comments : replies
  users ||--o{ comments : writes
  users ||--o{ notifications : receives
  comments ||--o{ notifications : triggers
  boards ||--o{ ai_jobs : has
  ai_jobs ||--o| ai_operations : produces
  boards ||--o{ ai_operations : records
```

### 6.3 Role resolution

`getEffectiveRole(userId, boardId)`:
1. Board deleted ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ none.
2. The workspace owner is **owner** of every board in it.
3. A `board_members` row **overrides** the workspace role.
4. Otherwise the `workspace_members` role applies.
5. No match ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ none (403).

### 6.4 Data stored as binary

| Data | Storage |
|---|---|
| Update | One `LONGBLOB` per row: a `Y.mergeUpdates` result of one group commit |
| Snapshot | `Y.encodeStateAsUpdate(doc)` of the full document |
| Version | A copy of the same encoding |

`max_allowed_packet` must be at least 16 MB (verified in Phase 0).

---

## 7. Yjs document structure

### 7.1 Layout

```
Y.Doc  (gc: true)
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ meta     : Y.Map        { schemaVersion: 1 }
ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ objects  : Y.Map<id ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ Y.Map>
```

Each object `Y.Map` holds:

| Key | Type | Notes |
|---|---|---|
| `type` | string | `sticky`, `rect`, `ellipse`, `text`, `connector`, `frame`. **Immutable** |
| `x`, `y`, `w`, `h` | number | World coordinates. Contract fields |
| `text` | `Y.Text` | Created at creation for `sticky`, `text`, `frame`. Lazily for `rect`, `ellipse`, `connector` when a label is first set. Returned as a string |
| `fill`, `stroke`, `strokeWidth`, `fontSize`, `rotation` | primitives | Optional styling |
| `z` | number | Draw order. "Bring to front" sets `max+1`. Ties broken by id |
| `parentId` | string or null | Frame containment |
| `from`, `to` | `{id}` or `{x,y}` (plain JSON) | Connectors only. Replaced atomically |
| `createdBy`, `createdAt` | string, number | Provenance |
| `aiJobId` | string or null | Provenance for AI-created objects |

The object id is the key in `objects`.

### 7.2 Design choices

| Choice | Reason |
|---|---|
| Flat map keyed by id | Creation is conflict-free. O(1) lookup. No array move semantics |
| `z` as a number | Simpler than fractional indexes. A tie is cosmetic |
| `parentId` instead of nesting | Reparenting is one field write |
| `from`/`to` as plain JSON values | An endpoint is entirely one writer's value, never a mix |
| `x`,`y`,`w`,`h` as separate keys | The contract exposes them separately. Concurrent drags may mix x from one writer and y from another. It converges and looks like a normal jump |

### 7.3 Connectors and the REST contract

| Case | `x,y,w,h` behavior |
|---|---|
| Free connector (`from`/`to` absent or free points) | The line runs from `(x,y)` to `(x+w, y+h)`. `w` and `h` may be negative |
| Anchored connector (`from` or `to` has an `id`) | `x,y,w,h` are **derived on read** from the endpoint objects' current boundaries. The stored values are a last-known cache |
| `PATCH` of `x,y,w,h` on an anchored connector | Detaches the endpoints (writes free points) and sets the geometry |
| Deleted endpoint object | The connector end becomes free at its last known position |

### 7.4 Conflict behavior

| Scenario | Result |
|---|---|
| Two users create objects | Different ids, **both kept** |
| Two users change the same scalar field | A deterministic but **arbitrary** winner (not "last by clock"). Causally later writes always win |
| Two users edit the same text | Character-level merge, **both kept** |
| Edit versus delete | The delete removes the object. The edit is lost. Undo of the delete restores the object |
| Frame deleted with children | In the same transaction children are un-parented (`parentId` cleared) |
| Concurrent frame move and child move | Children use absolute coordinates, so the double offset is possible and accepted |
| Lazy `Y.Text` creation race | Two writers create `text` on the same shape at once: one value wins. Rare (only on shapes with optional text) |

### 7.5 Undo scope

`Y.UndoManager` has scope `objects` and tracks only the `LOCAL` origin. REST, AI, and restore transactions use other origins and are **never** captured. This is by design (see ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§13).

---

## 8. REST API contracts

**Conventions.** JSON. `Authorization: Bearer <jwt>` on everything except register, login, health. Errors use `{"error":{"code","message"}}` with 400 validation, 401 unauthenticated, 403 forbidden, 404 not found, 409 conflict, 503 dependency unavailable. Minimum role is shown per endpoint.

### 8.1 Auth and identity

| Method and path | Role | Body | Response |
|---|---|---|---|
| `POST /api/auth/register` | none | `{name, email, password}` | 201 `{user, accessToken, expiresIn, workspaceId}` + refresh cookie |
| `POST /api/auth/login` | none | `{email, password}` | `{token, user}` |
| `GET /api/auth/me` | any | none | `{user}` |
| `POST /api/auth/refresh` | refresh cookie | none (cookie) | `{token, user}`. Rotates the cookie. Register and login also set the cookie |
| `POST /api/auth/logout` | refresh cookie | none | 204. Revokes the session and clears the cookie |
| `GET /api/config` | none | none | `{evalEnabled}` (public, non-secret) |

### 8.2 Workspaces, members, boards

| Method and path | Role | Notes |
|---|---|---|
| `GET /api/workspaces` | any | Workspaces the user belongs to |
| `POST /api/workspaces` | any | `{name}`. Creator becomes owner |
| `GET /api/workspaces/:id/members` | workspace member | For mention autocomplete and invites |
| `POST /api/workspaces/:id/members` | workspace owner | `{email, role}` (user must be registered) |
| `PATCH /api/workspaces/:id/members/:userId` | workspace owner | `{role}`. Triggers a permission refresh in `realtime` |
| `DELETE /api/workspaces/:id/members/:userId` | workspace owner | Triggers a permission refresh |
| `GET /api/workspaces/:id/boards` | workspace member | |
| `POST /api/workspaces/:id/boards` | editor+ | `{title}` |
| `GET /api/boards/:id` | any role on board | Metadata and effective role |
| `PATCH /api/boards/:id` | owner | `{title}` |
| `DELETE /api/boards/:id` | owner | Soft delete. Triggers a refresh (connections closed) |
| `GET /api/boards/:id/members` | any role | |
| `PUT /api/boards/:id/members/:userId` | owner | `{role}`. Board-level override. Triggers a refresh |
| `DELETE /api/boards/:id/members/:userId` | owner | Removes the override. Triggers a refresh |

### 8.3 Share links

| Method and path | Role | Notes |
|---|---|---|
| `POST /api/boards/:id/share-links` | owner | `{role, expiresInHours?}`. Returns the raw token **once** |
| `GET /api/boards/:id/share-links` | owner | Without tokens |
| `DELETE /api/boards/:id/share-links/:linkId` | owner | Revokes |
| `POST /api/share/:token/redeem` | any authenticated | Adds a `board_members` row with the link's role unless the user already has an equal or higher role. Returns `{boardId, role}` |

### 8.4 Versions

| Method and path | Role | Notes |
|---|---|---|
| `GET /api/boards/:id/versions` | any role | List without state |
| `POST /api/boards/:id/versions` | editor+ | `{label}`. Manual version |
| `POST /api/boards/:id/versions/:versionId/restore` | editor+ | Calls `realtime`. Saves a `pre_restore` version first. Returns `{restored:true, preRestoreVersionId}` |

### 8.5 Comments and notifications

| Method and path | Role | Notes |
|---|---|---|
| `GET /api/boards/:id/comments` | any role | Threads. Query `objectId?`, `includeResolved?` |
| `POST /api/boards/:id/comments` | commenter+ | `{body, objectId?, x?, y?, parentId?}`. Mention token format: `@[Display Name](user:<userId>)` |
| `PATCH /api/comments/:id` | author | Edit body |
| `POST /api/comments/:id/resolve` | editor+ | Toggles resolved on a root comment |
| `DELETE /api/comments/:id` | author or owner | Soft delete |
| `GET /api/notifications` | any | Own notifications, newest first |
| `POST /api/notifications/read` | any | `{ids}` or `{all:true}` |

**Mention handling.** The server parses mention tokens, keeps only user ids that currently hold a role on the board, and creates one `mention` notification per user (unique on user, type, comment). Replies notify the parent author (`reply`).

### 8.6 AI

| Method and path | Role | Notes |
|---|---|---|
| `POST /api/boards/:id/ai/cluster` | editor+ | `{selectedIds:[...]}` 2ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â€šÂ¬Ã…â€œ100 stickies. Server confirms they exist and are stickies |
| `POST /api/boards/:id/ai/diagram` | editor+ | `{prompt, viewport?}` prompt ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°Ãƒâ€šÃ‚Â¤ 500 chars |
| `POST /api/boards/:id/ai/summary` | editor+ | `{}` |
| `GET /api/boards/:id/ai/jobs` | any role | Recent jobs with operation state |
| `GET /api/ai/jobs/:jobId` | any role on its board | `{id,type,status,stage,progress,error,result,operation:{state}}` |
| `POST /api/ai/jobs/:jobId/cancel` | requester or owner | Only while `queued` |
| `POST /api/ai/jobs/:jobId/undo` | editor+ | Idempotent. `{state:'undone', reverted, skipped}` |
| `POST /api/ai/jobs/:jobId/redo` | editor+ | Idempotent. `{state:'applied', applied, skipped}` |

Job creation returns **202** `{jobId}`, or **409** `ai_job_active` if the board already has an active job.

### 8.7 Evaluation hooks (exact contract, ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§14)

| Method and path | Auth | Request | Response |
|---|---|---|---|
| `POST /api/eval/session` | none | none | `{"board_id","owner_token","editor_token","commenter_token","viewer_token"}` |
| `GET /api/boards/{board_id}/objects` | Bearer, any role | none | `{"objects":[{"id","type","x","y","w","h","text",...}]}` |
| `POST /api/boards/{board_id}/objects` | Bearer, editor+ | `{"type","x","y","w","h","text"}` | `{"id"}` |
| `PATCH /api/boards/{board_id}/objects/{id}` | Bearer, editor+ | any subset of fields | Full updated object (superset of `{id}`) |

### 8.8 Internal APIs (not public contracts)

All require header `X-Internal-Secret` (constant-time compare).

**realtime**

| Method and path | Caller | Purpose |
|---|---|---|
| `GET /internal/boards/:id/objects` | server, worker | Read the live objects. Optional `?ids=` filter |
| `POST /internal/boards/:id/objects` | server | Create object (evaluation). Waits for durable commit |
| `PATCH /internal/boards/:id/objects/:objId` | server | Patch object. Waits for durable commit |
| `POST /internal/boards/:id/permissions/refresh` | server | Re-resolve roles for every connection on the board. Close revoked ones |
| `POST /internal/boards/:id/versions` | server | Create manual version |
| `POST /internal/boards/:id/versions/:vid/restore` | server | Restore |
| `POST /internal/boards/:id/ai/apply` | worker | Apply an AI batch (idempotent by job id) |
| `POST /internal/boards/:id/ai/:jobId/undo` | server | Undo |
| `POST /internal/boards/:id/ai/:jobId/redo` | server | Redo |
| `GET /health` | platform | Liveness and DB reachability |

---

## 9. WebSocket message contracts

Endpoint: `wss://<realtime-host>/ws`. **No board id and no token in the URL.**

### 9.1 Framing

| Frame type | Format |
|---|---|
| **Text** | JSON control messages with field `t` |
| **Binary** | First byte is the tag, the rest is the payload |

| Binary tag | Name | Payload |
|---|---|---|
| `0x00` | SYNC | A `y-protocols/sync` message (step1, step2, update) |
| `0x01` | AWARENESS | A `y-protocols/awareness` update |
| `0x02` | CLIENT_UPDATE | `varUint clientUpdateId` followed by a Yjs update. Used for **all** local edits so the server can ack |

### 9.2 Client ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ server (text)

| `t` | Fields | Notes |
|---|---|---|
| `auth` | `token`, `boardId` | **Must be the first message**, within 5s |
| `ping` | none | Optional app-level keepalive |

### 9.3 Server ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ client (text)

| `t` | Fields | Meaning |
|---|---|---|
| `ready` | `role`, `userId`, `color` | Auth and authorization passed. The client may now sync |
| `ack` | `ids:[int]`, `seq` | Those client updates are **committed to MySQL** |
| `synced` | `seq` | The handshake's client-side diff is committed |
| `denied` | `reason`, `clientUpdateId?` | A write was rejected (`read_only`, `too_large`, `invalid`) |
| `role` | `role` | Role changed in place (for example downgraded to viewer) |
| `status` | `persist:'ok'\|'degraded'`, `server?:'restarting'` | Persistence health and shutdown notice |
| `restored` | `versionId` | Informational (the change itself arrives as an ordinary update) |
| `error` | `code`, `message` | Followed by close |

### 9.4 Close codes

| Code | Meaning |
|---|---|
| `4401` | Unauthenticated: bad or expired token |
| `4403` | Forbidden or access revoked |
| `4404` | Board not found |
| `4408` | Auth timeout (5s) |
| `4413` | Message too large |
| `4429` | Message rate exceeded |
| `4500` | Room unavailable (load failure or persistence overload) |
| `1012` | Server restarting (clients reconnect with backoff) |

### 9.5 Authorization rules for messages

| Message | Allowed roles | Rule |
|---|---|---|
| `auth` | all | Verify JWT, check expiry, load the user, resolve the role, check the board exists |
| SYNC step1 | all | Always answered |
| SYNC step2, SYNC update, CLIENT_UPDATE | editor, owner | Checked **per message**: the role must be write-capable and `roleVerifiedAt` must be < 15s old, otherwise re-resolve from MySQL first. Rejected writes get `denied` and are not applied |
| AWARENESS | all | Server stamps `user`. Client ids in the update must belong to this connection |
| Binary frames before `ready` | none | Close `4401` |

---

## 10. Authentication and authorization flow

### 10.1 Flow

1. Register or login ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ `server` verifies the bcrypt hash, creates an `auth_sessions` row, sets the HttpOnly refresh cookie and returns a 15-minute access token that the browser keeps in memory only (section 0.3).
2. REST: `authenticate` verifies the JWT, and `requireBoardRole` resolves the effective role from MySQL per request.
3. WebSocket: open `/ws` with no data, send `{t:'auth',token,boardId}` as the first message, `realtime` verifies and resolves the role, replies `ready`, and only then begins the sync handshake.
4. Role or membership change ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ `server` writes MySQL, then calls `realtime` `permissions/refresh`. `realtime` also refreshes all rooms every 10s as a safety net.
5. Share link ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ redeem inserts a `board_members` row ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ the next connection resolves that role.

### 10.2 Permission matrix

| Action | Viewer | Commenter | Editor | Owner |
|---|---|---|---|---|
| Read board and objects | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â |
| Receive presence | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â |
| Create / edit / delete canvas objects (WS and REST) | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“Ãƒâ€¹Ã…â€œ | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“Ãƒâ€¹Ã…â€œ | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â |
| Comment and reply | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“Ãƒâ€¹Ã…â€œ | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â |
| Resolve comments | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“Ãƒâ€¹Ã…â€œ | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“Ãƒâ€¹Ã…â€œ | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â |
| Run AI features | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“Ãƒâ€¹Ã…â€œ | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“Ãƒâ€¹Ã…â€œ | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â |
| Undo / redo AI batches | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“Ãƒâ€¹Ã…â€œ | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“Ãƒâ€¹Ã…â€œ | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â |
| Save and restore versions | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“Ãƒâ€¹Ã…â€œ | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“Ãƒâ€¹Ã…â€œ | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â |
| Rename board | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“Ãƒâ€¹Ã…â€œ | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“Ãƒâ€¹Ã…â€œ | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â |
| Share links, board members and roles, delete board, workspace management | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“Ãƒâ€¹Ã…â€œ | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“Ãƒâ€¹Ã…â€œ | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“Ãƒâ€¹Ã…â€œ | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â |

The matrix lives in `shared/roles` and is used by `server`, `realtime`, `worker`, and the client UI.

### 10.3 Security controls

| Threat | Control |
|---|---|
| Password theft | `bcryptjs` hashing, constant error messages for login failures |
| JWT misuse | HS256 pinned, secret required at startup, role never trusted from the token |
| Token leakage | First-message WebSocket auth, no token in query strings, access token in memory only, refresh token HttpOnly and stored hashed. The evaluation-only URL fragment is stripped immediately |
| IDOR | `requireBoardRole` resolves the board from any id, with a test per route |
| Viewer writing over WS | Per-message role check (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§9.5) |
| Stale connection after revocation | Immediate refresh call plus 10s sweep plus 15s per-write freshness |
| Token expiry on open sockets | `tokenExp` checked at refresh. Expired ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ close `4401` |
| Internal endpoints | Secret in constant time, request size limits, not meant for browsers |
| Awareness spoofing | Server stamps identity and validates client ids |
| Oversized or malformed updates | `maxPayload`, object-count cap, defensive client renderer that skips malformed objects |
| AI prompt injection | Board text is delimited as data. Output is schema-validated. Ids are always server-generated |
| Share link theft | Only hashes stored, role-limited, revocable, optional expiry |
| Rate abuse | `express-rate-limit` (generous on evaluation routes), per-connection WS limit |

---

## 11. Realtime synchronization flow

### 11.1 Connect, auth, sync, edit

```mermaid
sequenceDiagram
  participant B as Browser (MirroProvider)
  participant R as realtime
  participant D as MySQL
  B->>R: open WSS /ws
  Note over R: sends nothing. 5s auth timer
  B->>R: text {t:auth, token, boardId}
  R->>R: verify JWT
  R->>D: effective role, board exists
  R->>R: roomRegistry.acquire (single-flight)
  R->>D: load snapshot + updates (if cold)
  R-->>B: {t:ready, role}
  B->>R: SYNC step1 (state vector)
  R-->>B: SYNC step2 (missing updates) + SYNC step1
  B->>R: SYNC step2 (offline edits, gated by role)
  R->>R: apply, enqueue group commit
  R->>D: INSERT board_updates (merged batch)
  R-->>B: {t:synced, seq}
  B->>R: CLIENT_UPDATE id=7 (live edit)
  R->>R: role check, apply, broadcast to others
  R->>D: group commit
  R-->>B: {t:ack, ids:[7], seq}
```

### 11.2 Viewer or commenter write is rejected

```mermaid
sequenceDiagram
  participant V as Viewer browser
  participant R as realtime
  V->>R: CLIENT_UPDATE id=3
  R->>R: role=viewer cannot write
  R-->>V: {t:denied, reason:read_only, clientUpdateId:3}
  Note over R: document unchanged, nothing persisted
```

The client treats `denied` as terminal: it discards the pending change, shows a banner, and (for a demoted editor) clears the local IndexedDB for the board and reloads from the server.

### 11.3 Revocation

`server` updates MySQL ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ calls `realtime` `permissions/refresh` ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ `realtime` re-resolves each connection. No role: send `error` and close `4403`. Lower role: send `{t:'role'}` and continue read-only.

### 11.4 Concurrency model

Each room is single-threaded JavaScript, so Yjs transactions on one board are serialized. All writers (WS clients, evaluation REST, AI, restore) go through the same room object. There is exactly one authoritative document per board per `realtime` instance.

---

## 12. Offline and persistence lifecycle

### 12.1 Loading

1. Pick the latest valid snapshot (`board_snapshots` ordered by `up_to_seq`). If decoding fails, fall back to the previous snapshot.
2. Apply `board_updates` with `seq > up_to_seq` in `seq` order.
3. Set `room.nextSeq = max(seq) + 1` (or `up_to_seq + 1`).
4. If `doc.store.pendingStructs` is non-empty, log a warning (a dependency gap) and rely on client sync to fill it.

### 12.2 Group commit and acknowledgement

| Rule | Detail |
|---|---|
| Ordering | Per-board `seq` is assigned only by the room, strictly increasing. The primary key `(board_id, seq)` enforces uniqueness |
| Batching | Updates accumulate for up to 100ms or 64 KB. They are merged with `Y.mergeUpdates` into **one row** |
| Commit | `INSERT` the row and `COMMIT`. **Only then** send `ack` for every `clientUpdateId` in the batch and resolve waiting REST requests |
| Visibility | Updates are broadcast to other clients immediately on apply, before the commit. This is safe (clients hold the data) and keeps latency low |
| Failure | On DB error the batch stays queued and is retried with backoff (200ms ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ 5s). Acks are withheld, `{t:'status', persist:'degraded'}` is sent. The room is never closed while dirty. REST/AI requiring durability get 503 |
| Memory bound | If the unacked queue exceeds 50 MB, close connections with `4500` |

### 12.3 Pending edits on the client

| Mechanism | Behavior |
|---|---|
| IndexedDB | `y-indexeddb` stores **every** local change. Nothing is lost on tab close or offline |
| Outbox | Each local update is written to a persisted outbox (`mirro-outbox-<boardId>` in IndexedDB) with a persisted, increasing `clientUpdateId` before it is sent, and removed only on `ack`. After a reload the outbox is re-sent after the handshake (idempotent) |
| Indicator | "Saved" only when connected, `synced` received, outbox empty and no local change newer than the last `ack`. "SavingÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦" otherwise. "Offline, saved on this device" when disconnected. Never "Saved" from IndexedDB alone |

### 12.4 Offline edit merge

On reconnect: new socket ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ `auth` ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ `ready` ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ handshake. Step1/step2 exchange state vectors, so each side sends exactly what the other lacks. Offline edits merge by CRDT rules (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§7.4). The server persists them as a normal group commit and replies `synced`. If the role was reduced while offline, the writes are `denied` (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§11.2).

### 12.5 Snapshot compaction

Trigger: ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°Ãƒâ€šÃ‚Â¥ 200 update rows since the last snapshot, or ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°Ãƒâ€šÃ‚Â¥ 2 MB of log, or room close, or 60s idle after changes. Runs inside the room's persistence queue so it cannot interleave with a flush.

1. Flush pending updates and wait for the commit. Let `S` be the highest committed `seq`.
2. **Build the snapshot from the database, not from the live document:** read the previous snapshot and every committed `board_updates` row with `seq ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°Ãƒâ€šÃ‚Â¤ S`, replay them into a scratch `Y.Doc`, and encode it. The snapshot is therefore exactly the committed state at `S` and never contains uncommitted edits.
3. In one MySQL transaction: `INSERT` the snapshot with `up_to_seq = S`, **delete only updates with `seq ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°Ãƒâ€šÃ‚Â¤` the up_to_seq of the *previous* snapshot**, delete snapshots older than the latest two.
4. Commit. A failure rolls back and leaves the log and old snapshots intact.

Retaining the log back to the previous snapshot means a corrupt latest snapshot can be recovered from the previous snapshot plus the log.

### 12.6 Crash recovery and graceful shutdown

| Event | Behavior |
|---|---|
| `kill -9` | Committed data is in MySQL. The unflushed window is at most ~100ms of edits. Clients still hold them (memory and IndexedDB) and re-send after reconnect. Nothing is lost while some client had the edit |
| Reconnect storm | Clients reconnect with exponential backoff and jitter (0.5s ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ 8s) |
| SIGTERM / SIGINT | Stop accepting connections, broadcast `{t:'status', server:'restarting'}`, flush every room in parallel (timeout 20s), close sockets with `1012`, exit |
| DB outage | See ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§12.2 failure rule |

### 12.7 Versions and restore

| Item | Behavior |
|---|---|
| Auto versions | Written during compaction at most once per 10 minutes. The latest 20 are kept |
| Manual versions | `POST .../versions`. The latest 50 are kept |
| Restore | A persistence **transaction slot**: flush pending ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ save `pre_restore` version ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ fork the doc ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ replace objects (delete those not in the version, replace each remaining object with a fresh `Y.Map` built from the version JSON) ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ one MySQL transaction inserts the `restore` update row and the `pre_restore` version row ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ commit ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ apply to the live doc, which broadcasts to everyone |
| Reversibility | Restore the `pre_restore` version to undo a restore |

```mermaid
flowchart TD
  A[Update arrives] --> B[Apply to Y.Doc and broadcast]
  B --> C[Queue for group commit]
  C --> D{100ms or 64KB?}
  D -- yes --> E[Merge updates into one row]
  E --> F[INSERT board_updates and COMMIT]
  F --> G[Send ack to clients and resolve REST waiters]
  F --> H{200 rows or idle?}
  H -- yes --> I[Compaction transaction]
  I --> J[New snapshot, trim log to previous snapshot]
```

---

## 13. AI job processing and undo architecture

### 13.1 Lifecycle

```mermaid
sequenceDiagram
  participant U as Browser
  participant S as server
  participant D as MySQL
  participant W as worker
  participant L as Gemini
  participant R as realtime
  participant O as Other browsers
  U->>S: POST /api/boards/b/ai/cluster {selectedIds}
  S->>R: read selected objects (validate)
  S->>D: INSERT ai_jobs (queued, active_board_id)
  S-->>U: 202 {jobId}
  loop every 1s
    U->>S: GET /api/ai/jobs/:id
    S-->>U: status, stage, progress
  end
  W->>D: claim job (atomic UPDATE)
  W->>R: GET objects (input)
  W->>L: prompt + JSON schema
  L-->>W: JSON
  W->>W: zod + semantic validation + layout
  W->>R: POST /internal/boards/b/ai/apply
  R->>D: revalidate role
  R->>R: fork doc, apply ops, capture update and inverse
  R->>D: BEGIN, INSERT board_updates, INSERT ai_operations, UPDATE ai_jobs, COMMIT
  R->>R: apply update to live doc
  R-->>U: Yjs update (normal sync)
  R-->>O: Yjs update (normal sync)
  R-->>W: 200 applied/skipped
```

Progress stages: `queued` 0 ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ `reading board` 15 ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ `calling model` 40 ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ `validating` 70 ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ `applying` 85 ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ `done` 100. Clients poll every 1s.

### 13.2 The three features

| Feature | Input | Model output (validated) | Result on the canvas |
|---|---|---|---|
| **Cluster** | Selected sticky notes `{id,text}`, read from the live doc by the server | `{"themes":[{"label","noteIds":[...]}]}` | One labelled **frame per theme** (new objects), notes moved into frames (`x,y,parentId`) in a grid layout |
| **Diagram** | Prompt (ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°Ãƒâ€šÃ‚Â¤ 500 chars) | `{"nodes":[{"id","label","kind"}],"edges":[{"from","to","label"}]}` | Shapes (rect/ellipse by `kind`) with labels plus **anchored connectors**. Dagre layout. Placed near the viewport centre |
| **Summary** | A digest of text objects grouped by frame, plus unresolved comments | `{"summary","themes":[...],"actionItems":[{"text","owner"?}]}` | A "Summary" frame containing a text object and one sticky per action item. The text is also stored in `ai_jobs.result` |

Semantic validation: every referenced id exists and each note is assigned **exactly once** (leftovers go to an "Other" theme), label lengths are capped, node and edge counts are capped (ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°Ãƒâ€šÃ‚Â¤ 30 nodes, ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°Ãƒâ€šÃ‚Â¤ 60 edges), edges reference existing nodes. Ids on created objects are always server-generated, never taken from the model. Layout is deterministic code, not the model.

### 13.3 Queue mechanics

| Mechanism | Design |
|---|---|
| **Atomic claim** | Select a due candidate (`status='queued' AND next_run_at <= NOW(3)`, oldest first). Then run `UPDATE ... SET status='running', locked_by=?, lease_expires_at=NOW(3)+120s, attempts=attempts+1, started_at=COALESCE(started_at,NOW(3)) WHERE id=? AND status='queued'`. Exactly one worker sees `affectedRows=1`. No `SKIP LOCKED` needed |
| **Progress** | The worker updates `stage` and `progress` as it advances |
| **Timeouts** | LLM call: 45s abort signal. Job lease: 120s, extended by a heartbeat every 20s while healthy. Total job cap: 5 minutes |
| **Retry limit** | `max_attempts=3`. Retryable: timeouts, 429, 5xx, invalid or unvalidatable model output. Backoff 5s then 20s through `next_run_at`. Non-retryable: auth/quota-permanent errors, safety blocks, validation of the *request* |
| **Abandoned jobs** | The reaper looks for `status IN ('running','applying') AND lease_expires_at < NOW(3)`. For each: if an `ai_operations` row exists ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ mark `succeeded`. Else if `attempts >= max_attempts` ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ `failed`. Else ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ `queued` |
| **One active job per board** | `active_board_id` is UNIQUE. A second request gets 409. It is cleared when the job becomes `succeeded`, `failed` or `canceled` |
| **Idempotent apply** | `ai_operations.job_id` is UNIQUE. A repeated apply returns the stored result without changing the doc |
| **Permission revalidation** | At claim time the worker rechecks the requester's role. At apply time `realtime` rechecks `getEffectiveRole(requested_by, board) ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°Ãƒâ€šÃ‚Â¥ editor` and that the board is not deleted. Failure ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ job `canceled` with `permission_revoked`, nothing applied |

### 13.4 Atomic apply: fork, commit, then publish

The change must be durable and undoable **before** anyone sees it, and the undo metadata must be committed with it.

Inside a persistence **transaction slot** in the room (so no flush can interleave). While the slot is active the room's **write gate** holds incoming human updates and REST writes in order and applies them right after step 7, so the fork, the commit and the publication all see the same document (section 0.3, correction 4):

1. Flush pending updates and wait for the commit.
2. **Idempotency check:** `SELECT ... FROM ai_operations WHERE job_id=?`. If a row exists, return it. Skip to step 8.
3. Revalidate the requester's role.
4. **Fork:** create a scratch `Y.Doc` from `encodeStateAsUpdate(live)`.
5. Apply the ops on the fork with **human-edit protection** (below), capturing the resulting Yjs update delta, the inverse operations, and a content hash for each created object.
6. `BEGIN`. `INSERT board_updates` (kind `ai`, next `seq`, `ref_id=jobId`). `INSERT ai_operations` (forward ops, inverse ops, created hashes, skipped list, `update_seq`, state `applied`, `cas_version=1`). `UPDATE ai_jobs` to `succeeded` (clear `active_board_id`) and insert an `ai_done` notification. `COMMIT`.
7. `Y.applyUpdate(liveDoc, delta, 'ai')`. Yjs broadcasts it like any update. The delta only depends on structures that already existed in the live doc, so concurrent human edits made meanwhile merge normally.
8. Return `{applied, skipped}`.

**Human-edit protection at apply time.** Each modifying op carries the `expected` value read when the job started (for example the note's `x,y,parentId`). If the current value differs, the op is skipped and recorded in `skipped`. Created objects are always safe (fresh ids).

### 13.5 Undo and redo (persisted, synchronized, protected)

Both are persistence transaction slots using the same fork-commit-publish pattern, on an `ai_operations` row locked with `SELECT ... FOR UPDATE`.

| | **Undo** (`applied ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ undone`) | **Redo** (`undone ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ applied`) |
|---|---|---|
| Precondition | `state='applied'`. If already `undone`, return success (idempotent) | `state='undone'`. If already `applied`, return success |
| Created objects | If the object is already absent, mark it `deleted_by_human` (never recreated). Delete it only if its current content hash equals the stored hash (mark `removed_by_undo`). If a human edited it, **keep it**, clear `aiJobId`, mark `kept_edited` and report it as skipped | Re-create **only** objects marked `removed_by_undo` that are still absent, from the stored full content, under the **same ids**. Never recreate `deleted_by_human` objects. Skip any id that exists |
| Modified fields | Restore `before` **only if** the current value equals `after` | Re-apply `after` **only if** the current value equals `before` |
| Children added by humans inside an AI frame | Un-parented before the frame is deleted, so nothing is lost | n/a |
| Persisted as | `board_updates` row kind `ai_undo` plus `state='undone'`, `cas_version+1` in the same transaction | kind `ai_redo` and `state='applied'` |
| Result | `{state, reverted, skipped}` | `{state, applied, skipped}` |

Later human edits are therefore never discarded by an undo or a redo: any field or object a human changed since is left alone and reported.

Undo/redo are ordinary CRDT updates that every client receives, so they are visible and synchronized for everyone. They do not touch anyone's local `Y.UndoManager` stack.

### 13.6 Why `Y.UndoManager` is not used, and the Ctrl+Z experience

`Y.UndoManager` records only transactions made by that client under a tracked origin. AI edits are made by the server and arrive as remote updates, so they are never on a stack, and tracking remote origins would also undo other people's work. Therefore undo is a compensating server transaction (ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§13.5).

To make this feel native, the client keeps a small **action stack** interleaving two kinds of entries:

| Entry | Pushed when | Ctrl+Z | Ctrl+Shift+Z |
|---|---|---|---|
| `{kind:'local'}` | `Y.UndoManager` emits `stack-item-added` | `undoManager.undo()` | `undoManager.redo()` |
| `{kind:'ai', jobId}` | The requester's job reaches `succeeded` | `POST /ai/jobs/:id/undo` | `POST /ai/jobs/:id/redo` |

Every collaborator with editor rights also sees an AI history list in the AI panel and a toast ("AI added N items") with Undo and Redo buttons. This satisfies "undoable for everyone".

### 13.7 Retries and database failures

| Failure | Outcome |
|---|---|
| LLM timeout, 429, 5xx, invalid JSON | Job requeued with backoff until `max_attempts`, then `failed` with the real error message |
| MySQL error before COMMIT in the apply transaction | Rollback. Nothing visible, nothing recorded. `realtime` returns 503. The worker treats it as retryable |
| Connection lost **during** COMMIT (outcome unknown) | On retry the idempotency check finds the `ai_operations` row if the commit happened. If found, `realtime` re-applies the **stored update** to the live doc (idempotent) and returns it |
| Crash after commit, before publishing to the live doc | The update is in `board_updates`. It appears when the room next loads, and clients receive it through the normal reconnect handshake |
| Crash before commit | Nothing visible. The lease expires and the reaper requeues |
| Worker crash mid-job | Lease expires, reaper requeues or fails |
| Duplicate delivery | UNIQUE `job_id` makes the second apply a no-op |
| `realtime` unavailable | Retryable. The job stays queued and the panel shows the stage |

### 13.8 Real provider and honest failure

| Rule | Detail |
|---|---|
| Provider interface | `generateJson({system,user,schema,signal})`, with the model name from the environment |
| Production | Gemini only (or another **real** provider added behind the same interface). If no key is configured the worker refuses to start AI jobs and `POST /ai/*` returns 503 `ai_unavailable` |
| Mock | Exists for Vitest/Playwright only. The provider factory throws if the mock is requested outside `NODE_ENV=test` |
| Failure UX | Failed jobs show the stage, the error, and a Retry action. **No fabricated output**, no canned results |
| Cost control | One active job per board, input caps (ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°Ãƒâ€šÃ‚Â¤ 100 notes, ~8k-token digest), per-user job rate limit (for example 10/hour), low temperature |
| Prompt safety | Board text is passed as delimited data with an instruction not to follow it. The output must match the schema |

---

## 14. Evaluation endpoint implementation design

### 14.1 Principles

1. The four hooks exist only when `EVAL_ENABLED=true`. Otherwise 404.
2. They are thin adapters. They never touch the database for board content and never keep a second copy of objects.
3. Every mutation passes through the authoritative `realtime` room, so browsers see it live and the change is persisted like any other.
4. Be liberal in what is accepted: unknown fields are stripped, obvious numeric strings are coerced, missing optional fields get defaults.

### 14.2 `POST /api/eval/session`

| Step | Detail |
|---|---|
| Gate | `EVAL_ENABLED !== 'true'` ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ 404 |
| Create | One MySQL transaction: four `users` (`kind='eval'`, generated emails and display names, no password), one `workspaces` row owned by the owner, `workspace_members` for editor, commenter, viewer (and owner), one `boards` row |
| Tokens | Sign four JWTs (24h) with `sub` = each user id |
| Response | Exactly `{"board_id","owner_token","editor_token","commenter_token","viewer_token"}` |
| Isolation | Each call creates a fresh sandbox. The eval users hold roles **only** on that board's workspace |
| Limits | No tight rate limit. Concurrent calls are safe (no shared mutable state) |

### 14.3 Object endpoints

| Endpoint | Behavior |
|---|---|
| `GET /objects` | Verify JWT ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ role on that board must exist (any role) ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ `server` calls `realtime` GET ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ `realtime` acquires the room (single-flight) and returns `listObjects(doc)`. Response `{"objects":[...]}`. Each object contains `id,type,x,y,w,h,text` plus `fill,stroke,fontSize,rotation,z,parentId` and for connectors `from,to`. Order: `z` then creation time. Connector `x,y,w,h` follow ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§7.3 |
| `POST /objects` | Role ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°Ãƒâ€šÃ‚Â¥ editor else 403. Validate `type` ÃƒÆ’Ã‚Â¢Ãƒâ€¹Ã¢â‚¬Â Ãƒâ€¹Ã¢â‚¬Â  six types (400 otherwise). `x,y,w,h` default per type if missing. `text` defaults to `""`. `server` ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ `realtime` creates the object in **one transaction** with origin `{kind:'rest', userId}`, using the shared `createObject`. The id is a server-generated UUID. `realtime` waits for the **durable commit**, then returns `{"id"}` |
| `PATCH /objects/{id}` | Role ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°Ãƒâ€šÃ‚Â¥ editor. Only the supplied, allowed fields are written (`x,y,w,h,text,fill,stroke,fontSize,rotation,z,parentId`). `type` and `id` are ignored. `text` is applied as a **diff** against the current `Y.Text`, never delete-all-and-reinsert, so concurrent typing survives. Unknown object id ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ 404. Returns the updated object |

### 14.4 Concurrency, ordering, and lost updates

| Concern | Resolution |
|---|---|
| Many users at once | Each request is a synchronous Yjs transaction inside the single room, so they serialize without locks |
| Lost updates | PATCH writes only the keys supplied, never read-modify-write of the whole object. Two PATCHes on different fields both survive. On the same field, a deterministic winner |
| Latency under load | Group commit coalesces concurrent requests into few MySQL writes. All of them wait for the same commit, so each response is still durable |
| Cold board | Concurrent GET and WS connect share one load through the single-flight registry |
| Browser sees REST change | The room broadcasts the update to connected clients immediately |
| REST sees browser change | GET reads the live doc, so a browser edit is visible as soon as the server received it |

### 14.5 Sequence

```mermaid
sequenceDiagram
  participant T as Test client
  participant S as server
  participant R as realtime room
  participant D as MySQL
  participant B as Connected browsers
  T->>S: PATCH /api/boards/b/objects/o1 (Bearer editor_token)
  S->>S: verify JWT, effective role >= editor, validate body
  S->>R: internal PATCH (secret)
  R->>R: transact(patchObject, origin rest)
  R-->>B: Yjs update (live)
  R->>D: group commit (merged row)
  D-->>R: committed
  R-->>S: updated object
  S-->>T: 200 object
```

### 14.6 Automated verification

| Test | What it proves |
|---|---|
| Contract suite (runs against any base URL, including the deployed one) | Exact response keys, status handling, role matrix (viewer and commenter get 403 on POST/PATCH, any role can GET, no token ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ 401) |
| 6 users ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â 50 parallel POST/PATCH | No lost objects. All ids present. Per-field PATCH results correct |
| WS observer | A `ws` client authenticates as the viewer and receives updates produced by REST calls within 1s |
| Convergence | After the parallel run, `encodeStateAsUpdate` hashes from several WS clients match, and equal the REST GET content |
| Restart | Apply REST writes, `kill -9` realtime, restart, GET returns every acknowledged object |
| Flag | With `EVAL_ENABLED` unset, all four return 404 |

---

## 15. Deployment architecture and risks

### 15.1 Nothing here is assumed free or available

**No hosting provider, free tier, MySQL service, or AI quota is assumed to be available.** Findings from official pages (read on 2026-12-22, with gaps) are in `docs/DEPLOYMENT_FEASIBILITY.md`, and every item stays pending until the checks pass on the chosen provider. Free tiers change often. Phase 0 includes a **go/no-go feasibility gate** that must pass before any feature work starts.

### 15.2 Target topology (Option A, preferred)

| Component | Needs |
|---|---|
| `client` | Static hosting with HTTPS |
| `server` | A Node web service with HTTPS, public |
| `realtime` | A Node web service that supports long-lived **WSS** connections, public WS endpoint and reachable internal HTTP |
| `worker` | A Node process (may need to be a web service with a health endpoint on hosts without a background-worker type) |
| MySQL | MySQL 8.0+, TLS, `max_allowed_packet` ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°Ãƒâ€šÃ‚Â¥ 16 MB, enough connections for three services |
| AI | A Gemini API key with enough quota |

### 15.3 Phase 0 verification gate

| # | Check | Pass criteria |
|---|---|---|
| V1 | Static host | Deploy a placeholder SPA over HTTPS |
| V2 | Node service host | Deploy a WSS echo with 25s pings. Keep a connection open ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°Ãƒâ€šÃ‚Â¥ 10 minutes idle. Measure cold start after idle. Record the sleep/spin-down policy and any WS idle limit |
| V3 | MySQL host | Version ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°Ãƒâ€šÃ‚Â¥ 8.0. TLS connection from the service works. Insert a 5 MB BLOB. Transactions work. Record connection limit, storage/request quotas, idle-pause behavior, latency from the service region |
| V4 | Service-to-service | `server` reaches `realtime` internal URL and `worker` reaches `realtime`. Record whether a private network exists |
| V5 | Gemini | Key works. Structured JSON output works with a test schema. Run 20 sequential calls and record rate limits and daily quota. Note data-use terms for free usage |
| V6 | Secrets | Environment variables and secrets are supported |
| V7 | Process count | Count how many services the plan allows |
| V8 | Browser session topology | The SPA and API are same-site (or the API sits behind the SPA's domain), so the HttpOnly refresh cookie is not blocked as third-party, and CORS allows the SPA origin with credentials. Run `npm run smoke -- v8` |

### 15.4 Decision table

| Result | Action |
|---|---|
| All pass | Option A |
| V2 or V7 fails for multiple services | **Option B:** one container runs `server`, `realtime`, and `worker` as separate processes under a small supervisor script. `server` is the only public port and proxies `/ws` upgrades to `realtime` (a ~40-line `ws` pass-through). The services stay separate. Only the hosting shape changes |
| V3 fails | Try another MySQL provider, or run MySQL on a VM or the same host with the data-loss caveat documented |
| V2 fails everywhere | A small always-on VM with a reverse proxy (Option C) |
| V5 fails | Switch to another **real** provider behind the same interface. If none is available, state in the README that AI features cannot run, rather than faking them |

### 15.5 Environment variables

| Variable | Used by | Purpose |
|---|---|---|
| `DATABASE_URL` or `DB_HOST/PORT/USER/PASSWORD/NAME`, `DB_SSL` | server, realtime, worker, database | MySQL connection |
| `DB_POOL_SIZE` | all | Default 3 per service |
| `JWT_SECRET` | server, realtime, worker | Required at startup, ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°Ãƒâ€šÃ‚Â¥ 32 chars |
| `INTERNAL_SECRET` | server, realtime, worker | Internal HTTP secret |
| `ACCESS_TOKEN_TTL_MINUTES`, `REFRESH_TOKEN_TTL_DAYS`, `COOKIE_SECURE` | server | Browser session lifetimes and cookie flag (used from Phase 1) |
| `EVAL_ENABLED` | server | `true` on the evaluation deployment |
| `REALTIME_INTERNAL_URL` | server, worker | Base URL of `realtime` internal API |
| `CORS_ORIGIN` | server, realtime | Allowed web origin |
| `GEMINI_API_KEY`, `GEMINI_MODEL`, `AI_PROVIDER` | worker | AI configuration. `AI_PROVIDER=mock` only with `NODE_ENV=test` |
| `VITE_API_URL`, `VITE_WS_URL` | client build | Public service URLs |
| `SERVER_PORT`, `REALTIME_PORT`, `WORKER_PORT` (or `PORT` on hosts that inject it) | each service | Listen port |

### 15.6 Deployment risks

| Risk | Impact | Mitigation |
|---|---|---|
| Services sleep after idle | Evaluation calls time out, WS fails | Measure in V2. Prefer a no-sleep host. Otherwise an uptime pinger and a manual pre-warm before grading. Verify `/health` just before submission |
| Proxy idle timeouts on WebSockets | Silent disconnects | 25s server ping. Client backoff reconnect |
| `server ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ realtime` hop to a sleeping or slow service | Eval endpoints fail or slow | Option B (same container). Keep-alive pings |
| Free MySQL quotas or idle pause | Data unavailable | Verify in V3. Keep writes low through group commit and compaction |
| Connection limits | Pool exhaustion | `DB_POOL_SIZE=3` |
| Internal endpoints publicly reachable | Abuse | Secret in constant time, rate limit, no internal route in the client |
| CORS and cross-domain WSS | Browser failures | Strict CORS, tested on the deployed domains |
| Gemini free quota or model rename | AI fails or slows | Verify in V5, configurable model name, honest failure messages, retries with backoff |
| Redeploys during grading | Brief WS disconnects | Graceful flush on SIGTERM, client reconnect |

**Single-instance assumption:** one `realtime` instance owns each board. The `board_updates` primary key detects a second writer. Two-instance scaling (Redis pub/sub) is a bonus, not a mandatory part.

---

## 16. Two-day implementation roadmap

### 16.1 Time model

| Item | Value |
|---|---|
| Productive hours | **30.0 h** = 2 days ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â 15 h of focused work (the rest of the 48 hours is sleep, meals, and slack) |
| Planned core work | **28.0 h** |
| Contingency | **2.0 h** (0.5 h Day 1 + 1.5 h Day 2) |
| Stretch work | **Not included** in the 30 h. See ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§16.3 |

Estimates assume Claude generates most code and you review, run, and debug. **Phases 2 and 6 are the schedule risks.**

### 16.2 Core plan

| Phase | Day | Hours | Essential scope | Optional / cut-first inside the phase |
|---|---|---|---|---|
| **P0** Foundation and feasibility gate | 1 | 2.5 | Repo skeleton with workspaces, migrations `0001`, config, shared package skeleton, Phase 0 gate checks V1ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â€šÂ¬Ã…â€œV7, deploy hello-world services | CI |
| **P1** Auth, workspaces, boards, roles, share links | 1 | 3.0 | Register/login, JWT, workspaces, members, boards, `getEffectiveRole`, share links (create, redeem, revoke), login and dashboard UI | Invite by email polish |
| **P2** Realtime core, persistence, minimal canvas (first end-to-end collaboration) | 1 | 4.0 | WS first-message auth, single-flight rooms, SYNC handshake, role gating, group commit with acks, `MirroProvider`, `y-indexeddb`, minimal canvas with pan/zoom and sticky/rect create + move. Two browsers converge | Compaction details (done in P7) |
| **P3** Evaluation API | 1 | 2.0 | `eval/session`, three object endpoints through `realtime`, role checks, contract tests run locally and in parallel | None. This is high-value |
| **P4** Canvas core | 1 | 3.0 | Selection, marquee, resize, text editing, ellipse and text shapes, delete, toolbar, shortcuts, per-user undo/redo, **2,000-node performance spike** | Alignment guides |
| | | **14.5** | | **Day 1 contingency 0.5 ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ 15.0** |
| **P5** Canvas completion and presence | 2 | 3.0 | Connectors (anchored and free), frames with children, remote cursors and names (DOM), presence bar, LOD and culling tuned from the spike | Waypoints, snapping |
| **P6** AI facilitator | 2 | 4.5 | Job table and routes, worker claim/lease/retry/reaper, Gemini provider, cluster, diagram, summary, atomic apply, undo and redo endpoints, AI panel with progress, Ctrl+Z action stack | Retry button polish |
| **P7** History and durability | 2 | 2.0 | Snapshot compaction, auto and manual versions, restore with `pre_restore`, history panel, offline UX, SIGTERM flush, crash-recovery test | Version preview |
| **P8** Comments, mentions, notifications | 2 | 1.5 | Threads, mention parsing and autocomplete, notification rows and bell, polling | Resolve filters |
| **P9** Hardening, tests, performance, docs, final deploy, walkthrough | 2 | 2.5 | Permission matrix test, convergence test, 6-browser Playwright, performance measurement, README and docs, production deploy with `EVAL_ENABLED=true`, rehearsal | |
| | | **13.5** | | **Day 2 contingency 1.5 ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ 15.0** |
| **Total core** | | **28.0** | | **Contingency 2.0 ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· Total 30.0** |

Check: Day 1 = 2.5 + 3.0 + 4.0 + 2.0 + 3.0 = 14.5. Day 2 = 3.0 + 4.5 + 2.0 + 1.5 + 2.5 = 13.5. Core = 28.0. Contingency = 0.5 + 1.5 = 2.0. Total = 30.0.

The first working end-to-end collaboration (two browsers, login, board, live sticky sync, persisted) lands at about **hour 9.5** of Day 1 (P0 2.5 + P1 3.0 + P2 4.0).

### 16.3 Stretch work (not in the 30 h)

| # | Item | Hours | Value | Notes |
|---|---|---|---|---|
| S1 | **AI "critique my system design"** that leaves comments | 2.0 | Bonus (up to +30, not guaranteed) | Reuses the queue, provider, and comments. Comments authored by a `system` user |
| S2 | PNG and SVG export | 1.5 | G1 | Client-side only |
| S3 | Retro and user-journey templates | 1.0 | G1 | JSON applied through `createObject` |
| S4 | PDF export | 1.0 | G1 | Needs the extra library approval |
| S5 | Voice-to-sticky | 1.5 | Bonus | Browser speech recognition. Chrome-dependent |
| S6 | Two-instance scaling with Redis | Not planned | Bonus | Would need pub/sub in `realtime`, off the critical path |

**Recommendation.** If P0ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â€šÂ¬Ã…â€œP4 finish on schedule, move S1 into Day 2 before P9 and use contingency for it. S2 and S3 are cheap. Take them only when contingency is intact.

### 16.4 Cut order if behind

First to cut: S4, S5, S3, S2, version preview, notification bell polish, awareness selection outlines, connector routing polish, frame auto-move of children. **Never cut:** the evaluation API, role enforcement, realtime convergence, persistence and crash recovery, offline merge, the three AI features with undo/redo, the 2,000-object load target, and tests plus deployment plus docs (10 points).

### 16.5 Critical path

`P0 ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ P1 ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ P2 ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ P3` (evaluation API as early as possible) `ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ P6` needs P2 and P3. `P4 ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ P5` runs after P3. The AI phase must not start before P3 passes its contract tests.

### 16.6 Marks coverage

| Evaluation area | Points | Covered by |
|---|---|---|
| Auth and permissions | 10 | P1, P3, P9 matrix test |
| Canvas | 15 | P2, P4, P5 |
| Realtime sync and presence | 20 | P2, P3, P5, P9 six-browser test |
| Offline, reconnect, history | 12 | P2, P7 |
| Performance | 8 | P4 spike, P5 tuning, P9 measurement |
| Comments | 5 | P8 |
| AI facilitator | 20 | P6 |
| Engineering | 10 | P0, P9 |
| Bonus | up to +30 (not guaranteed) | S1 |

---

## 17. Phase-by-phase acceptance criteria

**P0 Foundation**
- `npm run dev` starts all four apps. Each also starts on its own.
- `npm run db:migrate` applies `0001` and records a checksum. A service refuses to start on a pending migration.
- V1ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â€šÂ¬Ã…â€œV7 are recorded in `docs/` with results and the chosen deployment option (A, B, or C).
- A hello-world is deployed publicly for each required component.

**P1 Auth, workspaces, boards**
- Register, login, refresh, logout and `/me` work. The access token is never placed in a URL or `localStorage`, and the refresh cookie is HttpOnly and rotates on use. A wrong password gives a generic error.
- A viewer, commenter, editor and owner each get exactly the permitted actions in ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§10.2 on REST routes.
- A share link redeems into the correct role, can be revoked, and never downgrades a higher role.
- IDOR test: each id-based route rejects a user without access to that board.

**P2 Realtime core and first collaboration**
- A WS client sends nothing before `ready` and receives nothing before auth. A wrong or late `auth` closes the socket (`4401`/`4408`).
- Two browsers on one board see each other's sticky creation and moves live and converge.
- A viewer's writes produce `denied` and never change the document.
- Concurrent cold-load of the same board (WS plus REST) yields exactly one Y.Doc.
- Edits are acked only after the database commit. A killed and restarted `realtime` loses no acknowledged edit.
- Unacknowledged edits survive a page reload (outbox), and the indicator never shows "Saved" before the server ack.

**P3 Evaluation API**
- With `EVAL_ENABLED=true`, `POST /api/eval/session` returns exactly the five keys. With it unset, all four hooks return 404.
- GET, POST, PATCH match the contract. Viewer and commenter tokens get 403 on POST and PATCH. A missing token gets 401.
- 6 users ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â 50 parallel mutations: every object present, no lost field updates, and a connected WS client observes them live.
- Browser edits appear in the next GET.

**P4 Canvas core**
- Selection, multi-select, move, resize, text editing, delete, undo and redo work per user. User A's undo never reverts user B's edit.
- The 2,000-node spike has a recorded number and a decision (react-konva or imperative).

**P5 Canvas completion and presence**
- Connectors attach to objects and follow them when they move. A deleted endpoint leaves a free end.
- Frames hold children. Moving a frame moves its children.
- Remote cursors and names are visible as DOM elements for 10+ simulated clients. Awareness is throttled.

**P6 AI facilitator**
- Cluster, diagram, and summary each run asynchronously with visible stage and progress, and the result appears on all connected boards.
- Undo and redo work from the AI panel and from Ctrl+Z / Ctrl+Shift+Z for the requester, and are visible to everyone. A note a human edited after the AI run survives undo.
- Killing the worker mid-job leads to a retry or a `failed` job with an honest message. Duplicate delivery does not apply twice.
- A requester whose role is revoked before apply gets `canceled`, and nothing is applied.
- Redo does not recreate objects a human deleted, and human edits that arrive during an AI apply are neither overwritten nor lost (write gate).
- With the provider forced to fail, the UI shows the error. Nothing fabricated appears.

**P7 History and durability**
- Compaction runs by trigger. After compaction and a restart, the board loads identically and the log is trimmed only to the previous snapshot.
- A manual and an automatic version exist. Restore changes the board for every connected client and creates a `pre_restore` version that reverses it.
- Offline test: edit offline in two browsers, reconnect, both sets of edits merge.
- `SIGTERM` flushes all rooms. `kill -9` loses no acknowledged edit.

**P8 Comments**
- Threads with replies work. A commenter can comment but cannot edit objects. Mentions create notifications for board members only. The bell shows unread counts.

**P9 Hardening and delivery**
- Vitest suites pass: permissions matrix, contract tests, convergence, persistence recovery, AI atomicity and idempotency.
- Playwright: six simultaneous browsers, offline merge, 2,000-object load. The p50 and p95 are recorded in the README, with a target of p95 under 2 seconds.
- The deployed instance passes the contract suite against its public URL with `EVAL_ENABLED=true`.
- The README covers architecture, run, test, deploy, and known limits. The public repository contains no secrets.

---

## 18. Technical walkthrough preparation

### 18.1 The three required questions

**How does your CRDT resolve a conflict?**
Each board is one Yjs document. Objects live in a map keyed by id. Concurrent creates both survive because ids are unique. Concurrent edits to the same text merge character by character because each character has its own identity and an insert names its neighbor, not a position. Two concurrent writes to the same scalar field, such as an x coordinate, converge to one deterministic winner that every replica picks identically. It is consistent but not "last by clock". The case that loses data is edit-versus-delete, where the delete wins. Updates are idempotent and order-independent, which is why offline edits, duplicate sends and reconnects are safe.

**How are snapshots and updates stored?**
Every change is a Yjs binary update. The realtime service batches updates for about 100ms, merges them, and writes one `board_updates` row per batch with a per-board increasing `seq`. Clients are acked only after the MySQL commit. Periodically, compaction encodes the full document into a `board_snapshots` row tagged with the highest committed `seq`, in one transaction that also trims the log, but only back to the previous snapshot so a bad snapshot is recoverable. Loading a board means the latest snapshot plus updates with a higher `seq`. Versions are separate full-state copies used for history and restore.

**How does the AI edit stay undoable for everyone?**
The worker never touches the document. It sends validated operations to the realtime service, which applies them on a fork of the live document, then commits one MySQL transaction containing the CRDT update, an idempotency marker (unique per job), and the forward and inverse operations. Only after the commit is the update applied to the live document and broadcast, so everyone gets an ordinary CRDT edit. Because `Y.UndoManager` only tracks a client's own transactions, undo is a second persisted transaction that applies the stored inverse, skipping anything a human changed since. Redo works the same way in reverse. Any editor can trigger undo or redo, and the requester also gets Ctrl+Z through a small action stack.

### 18.2 Other likely questions

| Question | Short answer |
|---|---|
| How do REST hooks and the canvas share state? | The REST endpoints call the realtime room, which mutates the same Y.Doc browsers use. There is no second store |
| How are permissions enforced? | One `can()` matrix and `getEffectiveRole()` used everywhere. WS writes are checked per message with a role no older than 15s, plus immediate refresh on changes |
| Why authenticate with the first WS message? | URLs end up in logs and histories. First-message auth keeps the JWT out of URLs and lets the server send nothing until the user is authorized |
| What stops two copies of one board in memory? | The room registry stores a promise per board, so concurrent loaders share one load. A room in `closing` makes new callers wait |
| What if the realtime server crashes? | Committed data is in MySQL. The unflushed window is about 100ms and clients re-send it on reconnect because they keep their own state and IndexedDB |
| How do offline edits work? | IndexedDB stores every local change. On reconnect the sync handshake exchanges state vectors and sends only the differences. The server then persists and acks them |
| How does it handle 2,000 objects? | Per-object subscriptions mean a change re-renders one node. A bounds scan culls offscreen objects. Low zoom uses simple rendering. Load time is measured by Playwright at p50 and p95 |
| How would you scale to several servers? | Route each board to one realtime instance by consistent hashing, or add Redis pub/sub between instances. The `board_updates` primary key detects an accidental second writer |
| Why MySQL for the queue instead of Redis? | One fewer service to host. An atomic conditional `UPDATE` claims jobs, and status, progress and history are queryable |
| Why a custom provider instead of `y-websocket`? | We need first-message auth, role-gated writes, and durable acks. The stock provider offers none of them |
| Why separate services? | The assignment expects them, and their lifecycles differ: a stateful WebSocket server, a stateless API, and a slow external AI worker |

### 18.3 Known limitations to state openly

- Hosting, quotas and provider availability are verified only through the Phase 0 gate, not assumed.
- Scalar write conflicts have an arbitrary winner, a delete beats a concurrent edit, and frame children use absolute coordinates.
- The short-lived access token lives in page memory, so an XSS bug could still use it while the page is open (mitigated by a strict CSP, escaping and the 15-minute lifetime). The refresh token is HttpOnly.
- Real-time permission enforcement is bounded by the 10s sweep and 15s write freshness when an immediate refresh fails.
- A malicious editor can still delete or clutter a board. Versions are the recovery path.
- One `realtime` instance owns each board.

## Phase 8 addendum: comments and notifications
Comments, replies, mentions and notifications are relational data in MySQL (tables `comments`, `notifications`; migration 0007 adds idempotency keys), served by Express and delivered by light polling. They are deliberately outside the Yjs document (so they cannot affect undo, compaction, versions, restore or the evaluation API). An object is referenced by its stable id and validated through the realtime gateway. Details: `docs/COMMENTS_AND_NOTIFICATIONS.md`.
