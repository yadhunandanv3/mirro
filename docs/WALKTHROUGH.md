# Walkthrough preparation

A study guide for the technical walkthrough. Every explanation points at the real file that does the work; where the code does something specific, the file name is given so you can open it while you talk. If you are asked about something that is not in this document, open the file and read it rather than guessing.

## 1. How the application is put together

```
Browser (React, Konva canvas, Yjs document, IndexedDB)
   |  HTTPS: pages and /api/*            |  WSS /ws  (first message = auth)
   v                                      v
API process (Express) ----byte tunnel----> Realtime process (ws, one Yjs doc per open board)
   |  server/src                              |  realtime/src
   |                                          |
   +-----------------> MySQL <-----------------+      Worker process (AI jobs) -- internal HTTP --> Realtime
                  (TiDB Cloud in production)           worker/src                                   -> Gemini (free tier)
```

* **Three Node processes** (`scripts/start-all.mjs`): the API (`server/src`) is the only public one; it serves the built client, answers `/api/*`, and forwards `/ws` as a plain byte tunnel to the realtime process (`server/src/wsProxy.js`). The realtime process (`realtime/src`) owns every live board. The worker (`worker/src`) runs AI jobs. All three share one MySQL database.
* **One writer per board.** A board is changed only inside the realtime process (`realtime/src/rooms/room.js`, found through `roomRegistry.js`). Browsers, the evaluation REST API, AI edits and version restores all go through it, so there is exactly one authoritative document per board and one place that persists it.
* **Shared code** (`shared/src`): the document operations (`doc/index.js`), roles (`roles`), protocol constants (`protocol`), Zod schemas (`schemas`), database and config helpers.
* **Client** (`client/src`): `canvas/` (Konva rendering and tools), `realtime/` (the provider, offline outbox, history), `presence/`, `ai/`, `comments/`, `history/`, plus `export/`, `templates/` and `voice/`.

## 2. Why Yjs

The assignment needs realtime editing, offline editing that merges on reconnect, and many concurrent editors. A CRDT gives all three without writing a merge algorithm: every replica can apply the same set of updates in any order and ends in the same state. Yjs is the mature JavaScript CRDT, has a compact binary update format, a sync protocol (`y-protocols`), an undo manager that is scoped per user (`Y.UndoManager`, used in `client/src/realtime/history.js`), and awareness for cursors. Alternatives (operational transform with a server that orders every operation, Automerge) were ruled out in `docs/MIRRO_ARCHITECTURE.md`.

## 3. The document and how conflicts are resolved

* **Layout** (`shared/src/doc/index.js`): `doc.getMap('objects')` maps an object id to a `Y.Map` of its fields (`type x y w h z fill stroke ... parentId from to`). The only text field, `text`, is a `Y.Text` inside that map. There is no objects table in MySQL.
* **Scalar fields** (`x`, `y`, `fill`, `w`, ...) are map entries. If two people set the same field at the same time, Yjs keeps one value for everyone: concurrent writes to the same key are ordered deterministically by Yjs's rules (client ids break the tie), so every replica picks the same winner; in practice this behaves like "last write wins". The loser's value is simply overwritten, never half-merged. If they set *different* fields (one moves a note, the other recolours it) both changes stay, because they are different map keys.
* **Text** is a sequence CRDT. Each character is an item with a unique id and a position relative to its neighbours. If two people type into the same note at the same time, both insertions survive and every replica orders them the same way. Typing is written as a minimal character diff (`diffText` in `shared/src/doc`, used by `client/src/canvas/TextEditorOverlay.jsx` and `setText`), so editing one word does not rewrite the whole text.
* **Same note, two users, concretely:** A moves it, B types in it: both apply (different keys, and text is separate). A and B both drag it: the later write to `x` and `y` wins for everyone (the note ends in one place). A deletes it while B edits it: delete wins (the map entry is gone); B's edit has nothing to attach to, and the object stays deleted on every replica.
* **Connectors** do not store their geometry when attached: `connectorGeometry` (in `shared/src/doc`, read through `client/src/canvas/boardView.js`) computes the end points from the objects they attach to each time, so moving a note never writes to a connector.
* **Per-user undo:** `Y.UndoManager` tracks only changes whose origin is a local origin object (`client/src/realtime/origins.js`). Remote, AI and REST changes use other origins, so Ctrl+Z only undoes your own steps.

## 4. WebSocket authentication

`client/src/realtime/MirroProvider.js` opens the socket and sends `{t:'auth', token, boardId}` as the **first message**; the token is never in the URL. The server side is `realtime/src/ws/authenticate.js`: it verifies the HS256 access token, checks (for browser tokens) that the session in `auth_sessions` is still active, and looks the user's role on that board up in MySQL (`getBoardAccess`). Nothing about the board is sent before that succeeds; failures close the socket with a specific code (`WS_CLOSE`: unauthenticated, forbidden, board not found). Evaluation tokens are accepted only when `EVAL_ENABLED=true`. After `ready` the sync handshake runs (`room.js`): the client sends its state vector, the server answers with what is missing, and the server sends `synced` only after the database commit.

## 5. Permissions on the server

* HTTP: `server/src/middleware/auth.js` (`requireAuth`, `requireBoardRole(action)`); the action table is `shared/src/roles`. The role is read from MySQL on every request, never from the request body.
* WebSocket: every write-capable message goes through `Room._mayWrite` (`realtime/src/rooms/room.js`), which re-checks the role against the database if it was not verified recently, then through the update guard (`realtime/src/ws/updateGuard.js`) and validation on a scratch copy of the document (`Room._apply`). A refused update is rejected as a whole; the client keeps it as "rejected" in its outbox.
* When roles or membership change, the API calls the realtime notifier (`server/src/clients/realtimeNotifier.js`) so open sockets are re-checked at once; the periodic sweep is the fallback.
* The UI hides actions with `can()` from `shared/src/roles`, but that is only cosmetics; the server is the authority.

## 6. Offline edits

`client/src/realtime/boardSession.js` and `MirroProvider.js` keep the Yjs document in the browser (`localStore.js`, y-indexeddb) and every local change in a durable **outbox** in IndexedDB (`outbox.js`, database `mirro-outbox`). While offline the board stays editable and the status pill says it is saved locally. On reconnect the provider runs the normal Yjs handshake, which uploads everything the server has not seen; each upload carries a client update id and the server answers `ack` only after the MySQL commit, at which point the outbox entry is removed. "Saved" is shown only when the handshake finished and the outbox is empty (`statusModel.js`). Because the merge is the CRDT's, offline edits combine with what others did meanwhile; text from two devices both survive. Details of the edge cases (rejected updates, restored boards, reconnect races) are in `docs/CANVAS.md` and `docs/REALTIME_PROTOCOL.md`.

## 7. Snapshots, incremental updates and loading a board

* **Incremental updates:** every accepted update is a row in `board_updates` with a per-board sequence number `seq`. `BoardPersistence` (`realtime/src/persistence/boardPersistence.js`) batches updates (group commit), assigns `seq` after the transaction commits, and only then runs the acknowledgement callbacks (`onCommit`). The primary key on `(board_id, seq)` fences a second writer.
* **Snapshots:** when a board accumulates 200 rows or 2 MiB of updates or sits idle for 60 s (`realtime/src/config.js`), `compact()` rebuilds the board from MySQL (never from the live document), validates it, inserts a snapshot in `board_snapshots`, reads it back, and only in a second transaction trims old rows back to the *previous* snapshot (two snapshots are kept).
* **Loading a room** (`realtime/src/persistence/loader.js`, `replayBoard`): read the newest snapshot (an older one only if it cannot be decoded), then apply every update row after it in `seq` order. If rows are missing or nothing readable remains, loading fails loudly instead of inventing an empty board.

## 8. Version history and restore

Versions (`board_versions`) are full copies of a board, independent of the update log. Automatic versions are created by compaction (up to 20 kept), manual ones by users (up to 50). **Restore** (`realtime/src/versions/versionService.js`) is an ordinary Yjs update, not a swap of the document: inside `Room.exclusive` (a write gate) it flushes, builds a `pre_restore` safety version of the current board, rebuilds the chosen version's objects on a fork of the live document (`restoreObjects`), checks the fork equals the version (`sameBoard`), then commits the `restore` update row, the safety version and `boards.restore_generation` in one transaction and only then publishes the update to connected clients. A client that was offline and finds a higher generation saves a recovery copy before the handshake. Because it is a normal update, connected users see it live and it can be undone.

## 9. The AI facilitator (asynchronous)

1. The browser calls `POST /api/boards/:id/ai/cluster|diagram|summary` (`server/src/routes/ai.js`, `server/src/services/aiService.js`). The API checks the role (`ai.run`: editors and owners), stores a row in `ai_jobs` (one active job per board; an identical request returns the existing job) and answers immediately with the job id.
2. The worker (`worker/src/engine.js`) polls the MySQL queue, claims a job atomically with a lease, and runs it (`worker/src/jobs/clusterJob.js`, `diagramJob.js`, `summaryJob.js`). It reads the board through the realtime internal gateway as the requesting user. It never touches the Y.Doc or `board_updates`.
3. Before every provider call it reserves quota (`worker/src/services/quota.js`: 10 requests per minute and 400 per day by default, retries counted, no fallback model). Board text is sent as delimited untrusted data; the reply is validated against strict Zod schemas (`shared/src/ai`) and mapped to a **fixed set of operations** (create frame, create object, connect, adopt). Invalid output is never retried and never applied.
4. The worker posts the validated operations to realtime (`POST /internal/boards/:id/ai/apply`). `realtime/src/ai/aiService.js` applies them to a fork inside the write gate, commits the board update, the `ai_operations` record and the job status in one transaction (`commitExternal`), and only then publishes to the live document. Object ids come from realtime, never from the model.
5. The browser polls the job (`client/src/ai/useAiJobs.js`) and shows the stages (reading, generating, applying).

## 10. AI undo and how human edits are protected

Each applied AI job stores its forward operations and content hashes. **Undo** (`undoOperation` in `realtime/src/ai/applyOps.js`) is a persisted compensating transaction: it restores a field only if it still holds the value the AI wrote, deletes an object the AI created only if its content hash is unchanged, and never recreates an object a person deleted. So anything a person changed after the AI keeps their change. Redo is the mirror image. Both are idempotent, serialised by the room, and checked against `cas_version`. In the browser, Ctrl+Z for the requesting user drives them (`client/src/realtime/history.js`, `HistoryManager`), mixed with that user's ordinary local undo steps.

**How AI changes reach everyone, and how undo and redo do too.** Applying a job (`realtime/src/ai/aiService.js`) commits the change in the database and then calls `room.publishCommitted(delta, AI_ORIGIN)`, which sends the resulting Yjs update to **every** connected client of the board; clients apply it like any remote update. Undo and redo take the same road: the browser calls `POST /api/ai/jobs/:id/undo` or `/redo` (`server/src/routes/ai.js`, role `ai.undo`: editors and owners), the API asks realtime, which computes the compensating change on a fork, commits it in a transaction and publishes it to everyone, so all participants see the AI result appear, disappear and come back together. Because the AI origin is not a local origin, it never enters anyone's `Y.UndoManager`; the requesting user's Ctrl+Z reaches the job through `HistoryManager.recordAi` (`client/src/realtime/history.js`).

## 11. The evaluation API shares the canvas CRDT

`POST /api/eval/session` creates four evaluation users, an owner workspace and one board (`server/src/services/evalService.js`) and returns exactly five keys. The object routes (`server/src/routes/objects.js`) check the flag, the bearer token, the board role and the body, then call `server/src/clients/realtimeGatewayClient.js`, which talks to the realtime gateway (`realtime/src/gateway/boardGateway.js`). The gateway authorises again from MySQL and calls `room.mutate`, so REST creates and patches are ordinary Yjs changes in the same live document: they appear in open browsers immediately, are persisted through the same commit path, and a browser edit is what `GET` returns. There is no second copy of the data. Responses are HTTP 200 with exactly the documented bodies; with `EVAL_ENABLED` off the routes answer 404.

## 12. The 2,000-object load time

What the production waterfall showed (details in `docs/PROGRESS.md`, Phase 9N.1): uncompressed assets, a serial startup chain (config, then identity, then the board request, then the board code, then the WebSocket) and secondary requests competing with the connection for three database connections. Changes: Brotli/gzip of the client files (`server/src/lib/staticCompression.js`), starting the board code, board metadata and WebSocket in parallel (`client/src/main.jsx`, `lib/boardPrefetch.js`, `realtime/earlySocket.js`), deferring comments, AI jobs and notifications until the board is synchronised (`BoardWorkspace.jsx`), overlapping database lookups during authentication, and reading only the newest snapshot when loading a room. Rendering itself stays cheap because only objects near the viewport are mounted (`canvas/culling.js`). Production result: four of five fresh loads under 2 s (median 1.92 s, worst 4.357 s); cold-room and cold-start loads were not measured.

## 13. Voice to sticky notes

`client/src/voice/speech.js` wraps the browser's SpeechRecognition with feature detection: one attempt at a time, started only by a click, never restarted, late callbacks ignored (each attempt has a number), results rebuilt from the full results list. `VoicePanel.jsx` shows the states and an editable transcript; **Create sticky** calls the existing `createSticky` operation once (a guard prevents double creation) with the existing local origin, so it is one undo step and an ordinary synced object. The browser (Chrome, Edge) may send the audio to its vendor; Mirro stores no audio. Real-microphone behaviour is checked with the manual checklist in `docs/VOICE_NOTES.md`.

## 14. Export and templates

* **Export** (`client/src/export/`): `svgBuilder.js` turns the board's render data into an SVG document (real text, escaped; colours validated). PNG and PDF are made by drawing that SVG on an off-screen canvas (`raster.js`) with limits of 8,192 px per side and 16 million pixels; the PDF is a one-page A4 around a JPEG (`pdf.js`, written by hand, no library). Entirely client-side and read-only. The dialog is a lazy chunk.
* **Templates** (`client/src/templates/`): a template is plain data (objects with relative coordinates, parent and connector references by key). `insertTemplate.js` creates the real objects in one `doc.transact` with one local origin (one undo step, one update for others), finds free space, and the picker fits only the inserter's own view.

## 15. Limitations and future scaling

* **One realtime process per board deployment.** Rooms live in memory in one process; scaling out needs board-to-instance routing or a cross-instance fan-out (Redis is excluded by the assignment's technology rules). Not implemented.
* Rate limits are per process and in memory. Comments and notifications are polled (a few seconds of delay), not pushed.
* The free tiers: Render sleeps idle instances (first request can take about a minute); Gemini free-tier quotas apply and an AI job can fail if they are exhausted.
* Loading a board that is not in memory costs a database read (about half a second on the hosted database); cold-room and cold-start load times were not measured in production.
* PDF export is a picture (text not selectable). Voice notes depend on the browser's recognition support. AI design critique through comments is not implemented.

## 16. Five-minute demonstration plan
1. (30 s) Open the live URL, sign in, open a board with notes. Say: React and Konva client, Yjs document, realtime service owns the board, MySQL stores updates and snapshots.
2. (60 s) Open a second browser as another user: cursors and live edits; type in the same note from both; drag the same note from both (explain text merge versus last-write-wins on position).
3. (45 s) Go offline in one browser (DevTools Network offline), edit, reconnect: "Saved" returns and both sides match.
4. (60 s) Select notes, run **Cluster Notes**: frames appear for both users; press **Undo AI**, then redo; mention human edits are protected.
5. (45 s) Insert the **Retrospective** template, then export the board as PNG.
6. (30 s) Close with the evidence table in the README (30/30 evaluation API, 18/18 with eleven users, 14/14 AI collaboration) and the honest performance note (four of five loads under 2 s).

## 17. Ten-minute demonstration plan
Add to the five-minute plan, in this order: (a) sign-in, workspace, share link with a viewer role, and show the viewer cannot edit or see AI/Templates/voice buttons (1 min); (b) **Generate Diagram** from a prompt, edit a generated shape in the second browser (1 min); (c) **Summarize Board** and its action items (30 s); (d) **History**: save a version, change the board, restore (1 min); (e) a comment thread with an `@mention` and the notification bell (45 s); (f) **Voice note** in Chrome, edit the transcript, create the sticky, Ctrl+Z (45 s); (g) the evaluation API with `curl`: create a session, POST an object, see it appear live in the browser, PATCH it (1 min); (h) the architecture diagram in the README and the single-writer design, limitations and future scaling (1 min).

## 18. Likely questions and short, accurate answers

1. **Why a CRDT instead of a central server that orders operations?** Offline editing and merging come for free: replicas converge without a coordinator, and the server only has to persist and authorise updates. (`shared/src/doc`, Yjs.)
2. **Is the server still needed?** Yes, for authorisation, persistence, snapshots, presence, AI and the REST API. It is the single writer per board, not the arbiter of ordering.
3. **What happens when two people drag the same sticky?** Both write `x` and `y`; Yjs keeps one value per key identically on all replicas, so the note ends in the later writer's position.
4. **And when both type in the same sticky?** Text is a `Y.Text` sequence CRDT; both insertions are kept, in the same order everywhere.
5. **What if one user deletes an object another is editing?** The map entry is removed; the edit has nothing to attach to; the object stays deleted for everyone.
6. **How do you avoid storing the whole document on every keystroke?** Updates are small binary deltas appended to `board_updates`; snapshots are made by compaction after 200 rows, 2 MiB or 60 s idle.
7. **How is a board loaded?** Newest snapshot, then replay of rows after it in `seq` order (`loader.js`). If the history is damaged it fails loudly.
8. **When is an edit acknowledged?** Only after the MySQL commit (`BoardPersistence.onCommit`), so an acknowledged edit survives a restart.
9. **How is the token sent to the WebSocket?** As the first message, not in the URL; nothing is sent back before authentication and the role lookup succeed.
10. **How do you stop a viewer from writing through the WebSocket?** `Room._mayWrite` and the update guard on every write message; the client UI is only cosmetic.
11. **What if someone is removed from a board while connected?** The API notifies realtime, which re-checks the connection and closes it; the sweep covers a missed notification. The client then shows it is blocked.
12. **How does offline work technically?** Local Yjs document plus an IndexedDB outbox; on reconnect the Yjs handshake uploads everything unacknowledged; `ack` removes entries after commit.
13. **What does "Saved" mean?** Connected, handshake finished and the outbox empty (`statusModel.js`), never just "socket open".
14. **How does restore avoid breaking collaboration?** It is a normal update computed on a fork inside a write gate, with a `pre_restore` safety version, committed in one transaction; clients apply it like any other update.
15. **What is `restore_generation`?** A counter on the board that increments on restore; an offline device that sees a higher number saves a recovery copy before syncing.
16. **How does the AI feature stay asynchronous?** The API only enqueues a job; a separate worker claims it with a lease, calls Gemini, and hands validated operations to realtime; the browser polls the job.
17. **Why does the worker not write the document?** One writer per board: only realtime applies changes, atomically, with the AI operation record in the same transaction.
18. **How do you protect against prompt injection or bad model output?** Board text is delimited untrusted data; the reply must pass strict schemas and can only map to four fixed operation types; ids from the model are ignored.
19. **How is quota protected?** A reservation row in `ai_usage_log` before every provider request: 10 per minute and 400 per day by default, retries counted, three attempts at most, no billing.
20. **How can AI changes be undone without destroying human edits?** Undo restores a field only if it still has the AI's value and deletes a created object only if its content hash is unchanged (`applyOps.js`).
21. **How does the evaluation API see browser edits?** It goes through the same realtime room (`boardGateway`, `room.mutate`); there is no separate objects table.
22. **What is exact about the evaluation contract?** Four routes, HTTP 200, bodies with exactly the documented keys, Bearer auth, 404 when `EVAL_ENABLED` is off (`shared/src/schemas/eval.js`, `server/src/routes/eval.js`, `objects.js`).
23. **How do you handle 2,000 objects?** Only objects near the viewport are mounted with level of detail when zoomed out; load time was cut by compression, parallel startup and a smaller critical path.
24. **What was your measured load time?** In production four of five fresh loads were under 2 s (median 1.92 s, worst 4.357 s); the assignment requires under two seconds, so it is a pass on most loads, not all. Cold-room and cold-start were not measured.
25. **How does the early WebSocket stay safe?** It sends the token as the first message exactly like the normal connection and is adopted only for the same board, token and address; otherwise it is closed (`earlySocket.js`).
26. **How is export made?** Client-side: board data to SVG (escaped text), then rasterised for PNG/PDF with pixel limits; nothing is uploaded and the board is not changed.
27. **How do templates avoid breaking existing work?** They only add objects, in free space, in one transaction; ids are new; frames get `parentId`; one Ctrl+Z removes them.
28. **How does voice-to-sticky avoid accidental notes?** It starts only on a click, interim text creates nothing, the confirmed transcript creates exactly one note, and leaving the panel aborts the recognizer.
29. **What would you do to scale beyond one realtime process?** Route each board to one instance (consistent hashing or a board-owner table) or add cross-instance fan-out; the single-writer fence in `board_updates` already prevents two writers corrupting a log.
30. **What are the known weak points?** In-memory rate limits, polling for comments, free-tier cold starts, PDF text not selectable, voice depends on the browser, and cold-room load time not measured in production.

## 19. The files to understand first
1. `shared/src/doc/index.js`: the document model and every write operation.
2. `realtime/src/rooms/room.js`: joining, permission checks, applying updates, acknowledgements.
3. `realtime/src/persistence/boardPersistence.js` and `loader.js`: commit, snapshots, loading.
4. `realtime/src/ws/authenticate.js` and `server/src/middleware/auth.js`: who may do what.
5. `client/src/realtime/MirroProvider.js` and `outbox.js`: the client side of sync and offline.
6. `client/src/canvas/boardView.js`, `CanvasStage.jsx`, `ObjectNode.jsx`: how the document becomes pixels.
7. `realtime/src/ai/applyOps.js` and `worker/src/engine.js`: AI apply, undo, and the job queue.
8. `server/src/routes/objects.js` with `realtime/src/gateway/boardGateway.js`: the evaluation API.
9. `realtime/src/versions/versionService.js`: restore.
10. `client/src/export/svgBuilder.js`, `client/src/templates/insertTemplate.js`, `client/src/voice/speech.js`: the late features.
