# Mirro architecture

Mirro is a realtime collaborative whiteboard with an AI facilitator. This document is self-contained: what the system is made of, how data flows, how conflicts and offline work are handled, what is stored where, and which trade-offs were taken. It describes the code as it is. The long design document written before implementation is [`docs/MIRRO_ARCHITECTURE.md`](docs/MIRRO_ARCHITECTURE.md); where the two differ, this document and the code win.

## 1. System overview

* **Browser (React + Konva + Yjs).** The canvas is drawn with React Konva. The board is a Yjs document in the browser, mirrored to IndexedDB, with a durable outbox of unacknowledged changes.
* **API process (Express).** Authentication, workspaces, boards, roles, share links, comments, notifications, AI intake, version listing, and the company's evaluation REST hooks. In production it is also the only public process: it serves the built client and tunnels `/ws` to the realtime process.
* **Realtime process (`ws` + Yjs).** Owns every live board: one Yjs document per open board, authentication of each WebSocket, permission checks on every write, persistence (updates, snapshots, versions), the internal gateway used by REST and AI, and presence (awareness).
* **AI worker process.** Polls a MySQL job queue, calls Gemini, validates the reply and hands operations to the realtime process. It never touches a board directly.
* **MySQL-compatible database.** TiDB Cloud Starter in production, a local MySQL 8 in development. No Redis, no ORM.

All three Node processes run in one Render web service (`scripts/start-all.mjs`).

```mermaid
flowchart LR
  B["Browser<br/>React, Konva, Yjs<br/>IndexedDB outbox"]
  subgraph HOST["Render web service - one public port"]
    A["API process<br/>Express"]
    R["Realtime process<br/>ws and Yjs rooms"]
    W["AI worker<br/>MySQL job queue"]
  end
  DB[("TiDB Cloud / MySQL")]
  G["Gemini API<br/>free tier"]
  B -->|"HTTPS: static app and api"| A
  B -->|"WSS /ws"| A
  A -->|"private byte tunnel"| R
  A -->|"internal HTTP and secret"| R
  W -->|"internal HTTP and secret"| R
  A --> DB
  R --> DB
  W --> DB
  W -->|"HTTPS, quota guarded"| G
```

## 2. Frontend (`client/`)

* `canvas/`: Konva stage, one `ObjectNode` per object that subscribes only to its own data, pan and zoom, selection, frames, connectors, undo wiring. Only objects near the viewport are mounted (`culling.js`), with level of detail when zoomed out, which keeps 2,000 objects smooth.
* `realtime/`: `MirroProvider` (the only WebSocket client), the outbox (`outbox.js`), local persistence (`localStore.js`), per-user undo (`history.js`).
* Zustand holds only ephemeral UI state (tool, selection, viewport). **Canvas content lives in Yjs only.**
* Other modules: `presence/` (cursors and selections), `ai/` (panel and job polling), `comments/`, `history/` (versions), `export/`, `templates/`, `voice/`.

## 3. API server (`server/`)

Layered as routes (Zod-parse, call one service) then services (rules) then repositories (SQL, parameterised only). Access middleware (`middleware/auth.js`) provides `requireAuth` and `requireBoardRole(action)`; the role table is `shared/src/roles`. Responses use `{error:{code,message,details}}`; 401 not signed in, 403 role too low, 404 unknown or inaccessible.

## 4. Realtime service (`realtime/`)

* `rooms/roomRegistry.js` creates exactly one room per board (single-flight). `rooms/room.js` holds the Yjs document, the connections, the write gate (`exclusive`) and `publishCommitted`.
* `ws/authenticate.js`, `ws/updateGuard.js` and `Room._mayWrite` implement authentication and per-write authorisation (section 6).
* `persistence/` stores updates and snapshots (section 8). `versions/` restores versions. `ai/` applies and undoes AI operations. `gateway/` is the internal door used by the API (evaluation hooks, comments' object checks) and the worker.

## 5. Yjs document model

`doc.getMap('objects')` maps an object id to a `Y.Map` with the fields `type x y w h z fill stroke strokeWidth fontSize color align parentId from to createdBy createdAt`; `text` is a `Y.Text`. Object types: `sticky`, `rect`, `ellipse`, `text`, `connector`, `frame`. A frame contains objects by `parentId` with absolute coordinates (the child's centre decides membership). Attached connectors store only the ids they attach to; their geometry is derived when read, so moving a note never rewrites a connector. All writes go through `shared/src/doc` operations, so the browser, REST and AI use identical rules. There is no objects table.

## 6. Authentication and authorization

```mermaid
sequenceDiagram
  participant U as Browser
  participant A as API
  participant R as Realtime
  participant D as Database
  U->>A: POST /api/auth/login
  A->>D: check password hash, create auth_sessions row
  A-->>U: 15 minute access token (memory) and HttpOnly refresh cookie
  U->>R: WebSocket open to /ws
  U->>R: first message auth with token and boardId
  R->>D: session still active? role on this board?
  R-->>U: ready, then Yjs sync handshake
  U->>R: updates (each checked for role and validity)
  R->>D: commit update row
  R-->>U: ack or synced after the commit
```

* **Browser:** access token in memory only; the refresh token is an opaque HttpOnly cookie stored hashed in `auth_sessions` (rotating, with a short grace for the previous token). Never in `localStorage` or a URL.
* **WebSocket:** the token is the **first message**, never in the URL. Nothing about a board is sent before the token, the session and the role are verified against the database.
* **Roles:** `viewer < commenter < editor < owner`, enforced on the server for every action (`shared/src/roles`), re-read from the database, and re-checked when membership changes (the API notifies realtime; a periodic sweep is the fallback). Unknown roles and actions are denied. Share links grant editor, commenter or viewer, never owner.
* **Evaluation tokens** are signed JWTs of users with `kind = 'eval'`, accepted only while `EVAL_ENABLED=true`.

## 7. Data model (actual tables)

Sixteen application tables plus `schema_migrations` (the migration runner's own record), created by the seven numbered files in `database/migrations/`. Migrations are append-only; the runner checks checksums.

```mermaid
erDiagram
  users ||--o{ auth_sessions : "has"
  users ||--o{ workspaces : "owns"
  workspaces ||--o{ workspace_members : "has"
  users ||--o{ workspace_members : "joins"
  workspaces ||--o{ boards : "contains"
  boards ||--o{ board_members : "has"
  users ||--o{ board_members : "joins"
  boards ||--o{ share_links : "has"
  boards ||--o{ board_updates : "log"
  boards ||--o{ board_snapshots : "compacted"
  boards ||--o{ board_versions : "history"
  boards ||--o{ comments : "has"
  comments ||--o{ comments : "replies"
  boards ||--o{ ai_jobs : "requests"
  ai_jobs ||--o| ai_operations : "undo record"
  users ||--o{ notifications : "receives"
  boards ||--o{ notifications : "about"
  users ||--o{ board_visits : "opened"
  boards ||--o{ board_visits : "opened by"
  users {
    char id PK
    string email UK
    string display_name
    string password_hash
    enum kind "user, eval, system"
  }
  auth_sessions {
    char id PK
    char user_id FK
    char token_hash UK
    datetime expires_at
    datetime revoked_at
  }
  workspaces {
    char id PK
    string name
    char owner_id FK
  }
  workspace_members {
    char workspace_id PK
    char user_id PK
    enum role
  }
  boards {
    char id PK
    char workspace_id FK
    string title
    bool is_eval
    datetime deleted_at
    int restore_generation
  }
  board_members {
    char board_id PK
    char user_id PK
    enum role
  }
  share_links {
    char id PK
    char board_id FK
    char token_hash UK
    enum role
    datetime expires_at
    datetime revoked_at
  }
  board_updates {
    char board_id PK
    bigint seq PK
    blob update_data
    enum kind "client, rest, ai, ai_undo, ai_redo, restore"
  }
  board_snapshots {
    bigint id PK
    char board_id FK
    bigint up_to_seq
    blob state
  }
  board_versions {
    char id PK
    char board_id FK
    string label
    enum kind "auto, manual, pre_restore"
    bigint base_seq
    blob state
  }
  comments {
    char id PK
    char board_id FK
    char parent_id FK
    char author_id FK
    char object_id
    text body
    datetime resolved_at
  }
  ai_jobs {
    char id PK
    char board_id FK
    char requested_by FK
    enum type
    enum status
    json params
    json result
    char active_board_id UK
  }
  ai_operations {
    char id PK
    char job_id UK
    char board_id FK
    json forward_ops
    json inverse_ops
    json created_hashes
    enum state "applied, undone"
    int cas_version
  }
  notifications {
    char id PK
    char user_id FK
    enum type "mention, reply, ai_done, ai_failed"
    char board_id FK
    datetime read_at
  }
  board_visits {
    char user_id PK
    char board_id PK
    datetime last_opened_at
  }
```

`ai_usage_log` (one row per reserved or finished Gemini request: model, outcome, tokens, latency) is the quota ledger and has no foreign keys. `comments.object_id` names a canvas object by its stable id; the object itself lives in Yjs, so it is not a foreign key. Board content is only in `board_updates`, `board_snapshots` and `board_versions` (Yjs binary).

## 8. Snapshots and incremental updates

1. Every accepted client update is queued in `BoardPersistence` and written as a row in `board_updates` with the next `seq`; the primary key `(board_id, seq)` fences a second writer. Rows are written in groups (group commit).
2. The server answers `ack` (for one update) or `synced` (after a handshake) **only after the database commit**.
3. When a board accumulates 200 update rows or 2 MiB, or has been idle for 60 s (all configurable), compaction rebuilds the board **from the committed rows** (never from the live document), validates it, inserts a row in `board_snapshots` and reads it back; only in a separate transaction does it delete rows older than the **previous** snapshot (two snapshots are kept). A due automatic version is stored in the same step.
4. Loading a board (`persistence/loader.js`): newest snapshot (an older one only if it cannot be decoded), then every update row after it in order. A damaged history makes the load fail explicitly instead of inventing an empty board.
5. **Versions** (`board_versions`) are full copies independent of the log (20 automatic, 50 manual, 20 pre-restore kept). **Restore** is an ordinary Yjs update computed on a fork under the write gate, committed in one transaction together with a `pre_restore` safety version and `boards.restore_generation`, then published to everyone.

## 9. Offline IndexedDB outbox and reconnection

Local changes are applied to the in-browser Yjs document at once and stored as entries in the IndexedDB outbox (`mirro-outbox`) with a client update id. The document itself is also kept in IndexedDB, scoped by user and board (and deleted on logout unless it holds unsynced work). Offline, the board stays editable and the status says "saved locally". On reconnect the provider runs the Yjs handshake, which uploads whatever the server lacks; an entry leaves the outbox when its `ack` (sent after the commit) arrives. "Saved" is shown only when the handshake is complete and the outbox is empty. An update the server refuses (for example a lost role) is kept as "rejected" and never retried automatically. A device that finds a higher `restore_generation` saves a recovery copy before syncing.

## 10. CRDT conflict resolution

* **Different fields** of an object (move versus recolour) both survive: they are different keys in the object's map.
* **The same scalar field** (two people drag the same note): Yjs orders concurrent writes deterministically, so every replica keeps the same single value; it behaves like last-write-wins.
* **Text** is a sequence CRDT (`Y.Text`): concurrent insertions by two people in one note are both kept, in the same order everywhere. The editor writes minimal character diffs.
* **Deletes** win over concurrent edits of the deleted object.
* **Undo** is per user (`Y.UndoManager` tracking only local origins), so it never undoes someone else's change.

## 11. Asynchronous AI facilitator, collaborative undo and redo

```mermaid
sequenceDiagram
  participant U as Browser
  participant A as API
  participant D as Database
  participant W as AI worker
  participant G as Gemini
  participant R as Realtime
  U->>A: POST /api/boards/id/ai/cluster or diagram or summary
  A->>D: insert ai_jobs row (one active job per board)
  A-->>U: job id at once
  W->>D: claim job with a lease
  W->>R: read board through the internal gateway as the user
  W->>D: reserve quota in ai_usage_log
  W->>G: request with board text as delimited data
  G-->>W: JSON reply, validated with strict schemas
  W->>R: validated operations to apply
  R->>D: one transaction: board update, ai_operations, job status
  R-->>U: update published to every connected client
  U->>A: poll job status
```

* The reply can only map to four fixed operations (create frame, create object, connect, adopt); ids come from realtime, never from the model. Quotas: 10 requests per minute and 400 per day by default, retries counted, at most three attempts, no fallback model.
* **Applying** takes the room's write gate, applies the operations to a fork, commits, and only then publishes to the live document, so no one ever sees half of an AI change.
* **Undo and redo** (`POST /api/ai/jobs/:id/undo|redo`) are persisted compensating transactions built from `ai_operations` (`forward_ops`, `inverse_ops`, content hashes): a field is restored only if it still holds the AI's value, a created object is deleted only if its content hash is unchanged, and an object a person deleted is never recreated. The result is published to everybody exactly like the original change. The AI origin is not a local origin, so Ctrl+Z reaches it through the client's `HistoryManager`, for the requesting user.

## 12. Evaluation API architecture

`POST /api/eval/session`, `GET|POST /api/boards/{id}/objects` and `PATCH /api/boards/{id}/objects/{id}` (`server/src/routes/eval.js`, `objects.js`; schemas in `shared/src/schemas/eval.js`; behaviour in `docs/EVALUATION.md`). They exist only when `EVAL_ENABLED=true` (otherwise 404), answer HTTP 200 with exactly the documented bodies, and use Bearer tokens. The routes never read a role from the request: they check the flag, the token, then the board role in MySQL, then the body, and call the realtime gateway (`server/src/clients/realtimeGatewayClient.js` to `realtime/src/gateway/boardGateway.js`). The gateway authorises again and changes the **same live Yjs document** the browsers use, so REST writes appear in open browsers immediately and browser edits are what `GET` returns. Evaluation sessions are four `kind='eval'` users plus an `is_eval` board in an isolated workspace, hidden from every listing.

## 13. Export, templates and voice notes

* **Export** (`client/src/export/`): board data to a genuine SVG (escaped text, validated colours); PNG and a one-page A4 PDF are rasterised from it on an off-screen canvas with limits of 8,192 px per side and 16 million pixels. Client-side, read-only, lazy-loaded.
* **Templates** (`client/src/templates/`): Retrospective and User Journey Map as plain data inserted as real objects in one Yjs transaction (one undo step), placed in free space.
* **Voice notes** (`client/src/voice/`): the browser's SpeechRecognition, started only by a click, producing an editable transcript that becomes one sticky note through the ordinary create operation. Audio is handled by the browser (which may send it to its vendor); Mirro stores none.

## 14. Production deployment

One Render web service (free instance, Singapore) built from `render.yaml`: build `npm ci --include=dev && npm run build`, start `npm start`, health check `/api/health`. The API binds the public port; realtime and the worker bind private loopback ports and never read `PORT`. The `/ws` proxy is a fixed-destination byte tunnel to the realtime process. TLS to TiDB Cloud Starter is verified (`DB_SSL=true`, `DB_SSL_REJECT_UNAUTHORIZED=true`), the pool is small (`DB_POOL_SIZE=3`), the API compresses static files (Brotli or gzip). Secrets (`JWT_SECRET`, `INTERNAL_SECRET`) are generated by Render; database and Gemini credentials are entered in the Render dashboard and are not in the repository. Details: [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

## 15. Technology decisions and trade-offs

| Decision | Why | Trade-off |
|---|---|---|
| Yjs CRDT as the single source of truth | Offline merge and many editors without writing a merge algorithm; compact binary updates | Conflict resolution on scalar fields is "last writer wins"; history is a log, not a table of objects, so there is no SQL query over objects |
| One realtime process owns each board | One writer means simple ordering, atomic AI and restore operations, and a primary-key fence in `board_updates` | No horizontal scaling of realtime; a single process restart drops live connections (clients reconnect) |
| Persist updates and snapshots, ack after commit | An acknowledged edit survives a crash | Every edit waits for a database round trip; group commit softens it |
| MySQL job queue instead of Redis | One fewer service to host, free tiers, leases and quotas are rows | Polling latency (about a second) and database load; fine at this scale |
| Gemini behind a provider interface, validated operations only | Free tier; the model can only cause four fixed kinds of change | Output quality depends on the model; free-tier quotas can reject requests |
| One Render service running three processes on one port | Free hosting, one origin (no CORS, simple cookies) | 512 MB and 0.1 CPU; idle spin-down means a slow first request |
| Client-side export and templates | No server load, nothing uploaded, no new dependency | PDF is a picture (text not selectable); very large boards are scaled down |
| Browser speech recognition for voice | No paid service, no keys | Chrome and Edge quality and availability; audio may go to the vendor |
| Comments and notifications in MySQL, polled | Not part of the CRDT, simple to authorise | A few seconds of delay instead of a push |

## 16. Known limitations and future scaling

* **Scaling:** one realtime process. Two instances would need routing of each board to one instance or a cross-instance fan-out; Redis is excluded by the assignment's technology rules. Not implemented.
* Rate limits are per process and in memory; comments and notifications are polled.
* Free tiers: Render idle spin-down; Gemini quotas; the hosted database's backups are the host's responsibility.
* Cold-room and cold-start board loads were not measured in production. Measured in production with a loaded room: four of five fresh-browser loads of a 2,000-object board under two seconds (median 1.920 s, worst 4.357 s).
* PDF export is a picture; voice notes depend on the browser; AI design critique through comments is not implemented.

## 17. More detail

| Topic | Document |
|---|---|
| Original design and reconciliation with the assignment | [`docs/MIRRO_ARCHITECTURE.md`](docs/MIRRO_ARCHITECTURE.md) |
| Realtime protocol and `/ws` proxy | [`docs/REALTIME_PROTOCOL.md`](docs/REALTIME_PROTOCOL.md) |
| Canvas, export and templates | [`docs/CANVAS.md`](docs/CANVAS.md) |
| REST API and evaluation API | [`docs/API.md`](docs/API.md), [`docs/EVALUATION.md`](docs/EVALUATION.md) |
| AI facilitator | [`docs/AI_FACILITATOR.md`](docs/AI_FACILITATOR.md) |
| Version history | [`docs/VERSION_HISTORY.md`](docs/VERSION_HISTORY.md) |
| Comments and notifications | [`docs/COMMENTS_AND_NOTIFICATIONS.md`](docs/COMMENTS_AND_NOTIFICATIONS.md) |
| Voice notes | [`docs/VOICE_NOTES.md`](docs/VOICE_NOTES.md) |
| Performance | [`docs/PERFORMANCE.md`](docs/PERFORMANCE.md) |
| Deployment and production readiness | [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md), [`docs/PRODUCTION_READINESS.md`](docs/PRODUCTION_READINESS.md) |
| Requirements audit and progress log | [`docs/REQUIREMENTS_AUDIT.md`](docs/REQUIREMENTS_AUDIT.md), [`docs/PROGRESS.md`](docs/PROGRESS.md) |
| Walkthrough preparation | [`docs/WALKTHROUGH.md`](docs/WALKTHROUGH.md) |
