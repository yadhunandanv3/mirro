# Mirro canvas and browser realtime layer (Phase 2B)

How a board is opened in the browser, kept in sync with the realtime service, saved on the device, and drawn. The wire format itself is in [`REALTIME_PROTOCOL.md`](REALTIME_PROTOCOL.md); this page is about the client.

## 1. Files

| Folder | Contents |
|---|---|
| `client/src/realtime/` | `MirroProvider.js` (WebSocket, handshake, outbox, reconnect, reauth), `outbox.js` (durable outbox in IndexedDB, plus an in-memory twin for tests), `boardSession.js` (one board: document + persistence + provider + reset), `sessionRegistry.js` (one session per board across React remounts), `useBoardSession.js` (React hook and token source), `localStore.js` (user-scoped IndexedDB, logout cleanup), `origins.js` (transaction origins), `frames.js` (binary frames), `statusModel.js` (what the UI says) |
| `client/src/canvas/` | `boardView.js` (render data derived from Yjs), `viewport.js` (world/screen math), `canvasStore.js` (Zustand, UI state only), `operations.js` (all edits, using `@mirro/shared/doc`), `CanvasStage.jsx`, `ObjectNode.jsx`, `TextEditorOverlay.jsx`, `actions.js`, `hooks.js` |
| `client/src/components/board/` | `BoardWorkspace.jsx` (page), `Toolbar.jsx`, `ZoomControls.jsx`, `StatusPills.jsx`, `EditableTitle.jsx` |
| `client/src/e2e/helpers.js` | Read-only inspection hooks (`window.__mirro`) that exist only when `VITE_E2E_HELPERS=true` |

## 2. How MirroProvider works

`MirroProvider` connects ONE local `Y.Doc` to the realtime service with the browser's native `WebSocket` (`binaryType = 'arraybuffer'`). It knows nothing about React; the token source, the outbox and the WebSocket class are injected, so the same class is tested in Vitest against the real server (`tests/integration/mirro-provider.test.js`) and runs in the browser.

```
connect()
  getToken()                      access token from the in-memory auth store (refreshed through the existing single-flight refresh)
  open /ws, send {t:'auth', token, boardId}                 (no token in the URL)
  <- ready {role, expiresAt}                                status: syncing
  -> SYNC step 1 (our state vector)
  <- SYNC step 2 (what we miss)   applied with REMOTE_ORIGIN
  <- SYNC step 1 (server vector)  -> SYNC step 2 (everything the server misses: our offline edits)
  <- synced {seq}                 the server COMMITTED those edits to MySQL: status connected, outbox entries covered by the handshake are removed
  local edit -> CLIENT_UPDATE(id, update) -> ... <- ack {ids, seq} after the MySQL commit: entries removed
```

Control messages handled: `ready`, `ack` (several ids at once), `synced`, `denied`, `role`, `reauthed`, `status` (`persist: degraded|ok`, `server: restarting`), `error`. Binary: SYNC, AWARENESS (presence), CLIENT_UPDATE.

- `connect()`, `disconnect()`, `destroy()`, `reauthenticate()`, `setOnline(bool)`, `subscribe(fn)` / `getStatus()` (an immutable snapshot, ready for `useSyncExternalStore`), `on(event)`, `flushIo()`, `discardRejected()`.
- **Exactly one socket per board.** `connect()` is idempotent; `BoardSession`s are shared through `sessionRegistry.js`, which delays the release by 150 ms so React StrictMode's mount, unmount, mount reuses the same session.
- **Cleanup:** `destroy()` closes the socket, clears the retry and reauth timers, removes the document and awareness listeners and waits for queued storage writes.

### Close codes and reconnecting

| Code | Meaning | Client behaviour |
|---|---|---|
| 1012, 4500, 1006, 1001, other network closes | server restarting, room unavailable, connection lost | reconnect forever with bounded exponential back-off (500 ms doubling to 15 s) and jitter (50 to 100 % of the delay); the counter resets after a successful handshake |
| 4401 | authentication ended | one forced token refresh when the error was `token_expired` or `unauthenticated` and the connection never reached `ready`; otherwise (`session_revoked`, `identity_mismatch`, `session_mismatch`) stop: **Session expired**. If the refresh itself is refused the auth store is cleared and the router sends the user to sign in |
| 4403 | no access any more | stop, never reconnect: **Access denied** |
| 4404 | board deleted or unknown | stop, never reconnect: **Board unavailable** |
| 4408, 4429 | slow first message, too many messages | retry at most 3 times (at least 5 s apart), then stop: **Disconnected** |
| 4413, 1009 | frame too large | stop: the offline changes are too large to send in one piece |

### Token refresh on the open socket

`ready.expiresAt` is the access token's expiry. 60 s before it, the provider calls the app's single-flight refresh (`getToken({force:true})`) and sends `{t:'reauth', token}`; `reauthed` carries the new expiry and re-arms the timer. The server requires the same user and the same session, which the refresh preserves. If refresh fails with a network error the provider retries every 15 s; if the session is gone the provider stops with **Session expired**.

## 3. Document lifecycle

1. `BoardPage` loads `GET /api/boards/:id`. That request is the authorization: only after it succeeds is a session created, so **cached board content is never rendered for a user the server has not authorised**.
2. `BoardSession` creates a `Y.Doc`, attaches `y-indexeddb` (`mirro:doc:<userId>:<boardId>`), waits for it to hydrate, builds a `MirroProvider`, loads the outbox, then calls `connect()`.
3. The canvas renders from the document through `BoardView`; the server's state arrives with the handshake.
4. Leaving the page destroys the session (after the StrictMode grace period): socket closed, observers removed, IndexedDB handles closed.

### Transaction origins (`origins.js`)

| Origin | Used for | Provider |
|---|---|---|
| `REMOTE_ORIGIN` | updates applied from the server | never sent back, never queued |
| the `IndexeddbPersistence` object | cached content loaded from IndexedDB | never sent, never queued |
| `RECOVERY_ORIGIN` | reserved for restoring rejected work (not used by Phase 2B) | never sent automatically |
| `localOrigin(action, group)` | everything the user does | queued in the outbox and sent |

Every gesture gets one `group`: all writes of one drag share it, as do all keystrokes of one text-editing session. Phase 4's per-user undo/redo can use the group as the unit of one logical action. Unlabelled writes (`origin` null) are treated as local, so nothing is silently lost.

## 4. IndexedDB, the durable outbox and offline editing

- **Document cache:** `y-indexeddb`, database `mirro:doc:<userId>:<boardId>`. The user id is part of the name, so a second person on the same browser never opens it.
- **Outbox:** database `mirro-outbox` with a store `entries` (key `[scope, id]`, fields `update`, `status` `pending|rejected`, `createdAt`) and a store `counters`. Every local change gets a numeric update id and an entry **before** it is considered pending; the entry is removed only when the server confirms it is committed to MySQL.
- **Ids are never reused.** Ids come from a persisted counter that is advanced in blocks of 1,000,000 inside one IndexedDB transaction. Two tabs of the same user, or a reload, can never be handed the same id, and the provider never allocates below an id still present in the outbox.
- **Confirmation:** `ack {ids}` removes the listed entries. `synced` removes every entry that was already in the document when the handshake's step 2 was computed (the handshake is how offline edits and edits from before a reload are uploaded; a duplicate with a live CLIENT_UPDATE is harmless because Yjs updates are idempotent).
- **Four different things, never conflated:** local persistence (IndexedDB), connectivity (WebSocket), initial synchronisation (`synced`), durable confirmation (the MySQL commit). "Saved" requires the last two.
- **Offline edits:** with the network gone the document keeps working; every edit is stored locally and counted as pending, and the UI says "Offline, saved locally". On reconnect the handshake uploads everything the server lacks and Yjs merges it with what others did meanwhile, with no duplicated objects.
- **Reload with unsent edits:** the document comes back from IndexedDB, the outbox is reloaded, the status shows the pending count, and the next handshake uploads and confirms them.

### What "offline" covers, and what it does not

The tests cover (a) the browser losing the network (`context.setOffline`), (b) the realtime service being down or restarted while the page and the API are reachable, including a page **reload** in that state. A fully offline **application launch** (type the URL while there is no network at all) is not supported: the page shell is served by the web server and the session is restored through `POST /api/auth/refresh`. Supporting it would need a service worker that caches the app shell plus a cached, user-scoped identity (so the board can be opened without the refresh call). That is deliberately outside Phase 2B.

### Logout and shared computers

`logout()` deletes this user's cached documents from the device, **except** boards that still hold changes the server has not confirmed (or refused). Those stay on the device, still scoped to the user's id, and are restored the next time that same user signs in. The id counter is never deleted.

## 5. Rejected changes and reconciliation

The server judges every update as a whole (see the update guard in `REALTIME_PROTOCOL.md`): valid and invalid parts of one update are rejected together, nothing is half applied, and the rejected update is never acknowledged. The browser reacts as follows.

1. `denied {reason: 'read_only' | 'invalid', clientUpdateId?}` arrives. The provider marks that update **and every later pending one** as `rejected` in the outbox (a Yjs client's changes are numbered in sequence, so everything after the refused one can never be integrated by the server either).
2. It stops sending and stops reconnecting with that document (`reset-required`), so there is no retry loop.
3. `BoardSession` discards the local document and its IndexedDB cache, builds a **fresh document with a new Yjs client id**, and syncs it from the server. The board on screen now shows exactly what the server holds.
4. The rejected entries stay on the device (status `rejected`). A banner says "N of your changes could not be saved (your permission changed or the changes were not valid). They are kept on this device and the board was refreshed from the server." Dismissing it deletes them.

The same path handles a role downgrade: a `role` message that removes write access stops the current drag and text edit, and later local writes are refused at the source and kept as rejected instead of being sent.

## 6. Role changes

The role shown in the top bar and used to enable tools is the one the realtime service reports (`ready`, `role`, `reauthed`), not the one the page was loaded with. Owner and editor get all four tools; commenter and viewer get select and hand only, the shortcut keys for the others do nothing, objects cannot be dragged, double-clicked or deleted, and they can still pan, zoom and select. Losing write access while typing closes the text box, and while dragging stops the drag, without writing again. 4403 and 4404 show a blocking message with a way back to the dashboard.

## 7. Connection and save status

Two indicators (`StatusPills.jsx`, logic in `statusModel.js`, unit-tested):

| Connection | When |
|---|---|
| Connecting | token and socket opening, or IndexedDB loading |
| Synchronizing | `ready` received, handshake running |
| Connected | handshake finished and committed |
| Reconnecting | the socket dropped and retries are running |
| Offline | the browser reports no network |
| Access denied, Board unavailable, Session expired | permanent closes (4403, 4404, 4401) |

| Save | When |
|---|---|
| Saved | connected, synchronised, **no pending change**, persistence healthy |
| Saving changes | connected, changes waiting for the durable acknowledgement |
| Saving delayed | the server reported `status persist: degraded` (its database is unreachable); edits are kept |
| Offline, saved locally | not connected and N changes exist only on this device |
| Read-only | viewer or commenter |

An open socket on its own never shows "Saved".

## 8. React Konva rendering and world coordinates

- Content is in **world coordinates** (what is stored in Yjs). The viewport is `{x, y, scale}` with `screen = world * scale + (x, y)`. The Konva `Stage` is given that transform, so every object is drawn at its world position; pointer positions are converted with `screenToWorld` before they touch the document. Pan and zoom live only in the Zustand store, are never written to Yjs and never reach other users.
- Zoom: mouse wheel (smooth exponential, clamped to 10 to 400 %), buttons, reset to 100 % and fit to content. Wheel and buttons keep the world point under the pointer (or the screen centre) fixed.
- Pan: hand tool, Space + drag, or middle mouse button.
- The dotted background is CSS on the container, aligned to pan and zoom (spacing doubles when zoomed far out so it never gets dense).
- **Rendering data is derived from Yjs.** `BoardView` observes `objects` once and keeps, per object, a plain snapshot that only changes when that object changes. React renders one memoised `ObjectNode` per object that subscribes to its own snapshot (`useSyncExternalStore`), so a remote move or a drag re-renders one node, not the board. Nothing copies the board into Zustand or React state.
- Moving: Konva drags the node locally; writes to Yjs are throttled to one per 50 ms and the final position is always written. Escape during a drag restores the start position.
- Text: an HTML `<textarea>` is positioned over the object using the current viewport. Typing becomes a minimal character diff on `Y.Text` (`updateText`), so concurrent typing elsewhere survives; text arriving from others is merged into the box and the caret offsets are transformed through the diff.
- Stored fields follow the shared schema exactly: `id, type, x, y, w, h, z, text, fill, ...`. A rectangle is `{type:'rect', x, y, w, h, text}`.

Keyboard: V select, H hand, S sticky, R rectangle, Space (hold) pan, Escape cancel or deselect, Delete or Backspace remove the selection (owner and editor).

## 9. End-to-end test environment

`npm run test:e2e` starts, against `mirro_test_db` only: the Express API (5100), the Vite client (5174, with `VITE_E2E_HELPERS=true`), and the **real realtime service** (5101) through `tests/e2e/supervisor.mjs`, a tiny controller on 127.0.0.1:5199 that lets specs stop, start and hard-kill the realtime process. Each simulated person has an independent browser context (own cookies and IndexedDB). Canvas work uses real mouse and keyboard input; `window.__mirro.board()` is used only to READ the resulting state. Specs: `canvas`, `collab` (two and six browsers, roles), `offline`, `performance`, `screenshots`.

## 10. Performance baseline

Measured on 2026-12-23 by `tests/e2e/specs/performance.spec.js`: boards are seeded through the real realtime service, opened in the real client, then panned (90 pointer moves), zoomed (40 wheel events) and one object is dragged (60 moves). Raw numbers: `docs/perf-baseline.json` (regenerated by `performance.spec.js`). Measured in headless Edge with software rendering, so absolute numbers are pessimistic; the relative growth is what matters.

| Objects | Load to all objects rendered | Heap after load / after interaction | Pan: avg / p95 / max frame, long tasks | Zoom: avg / p95 / max frame | Drag one object: avg / p95 frame |
|---|---|---|---|---|---|
| 200 | 1.2 s | 39 / 48 MB | 20.6 / 33.4 / 33.4 ms, 0 | 20.4 / 33.4 / 50 ms | 16.7 / 16.8 ms (60 fps) |
| 1,000 | 1.6 s | 62 / 79 MB | 60.6 / 183 / 200 ms, 92 | 47.4 / 150 / 183 ms | 16.7 / 16.8 ms |
| 2,000 | 1.8 s | 80 / 121 MB | 102 / 300 / 350 ms, 92 | 69.5 / 266 / 333 ms | 16.7 / 16.8 ms |

Findings, to be addressed in Phases 4 and 5 (nothing was optimised in 2B):
- Loading is fine (about 2 s for 2,000 objects, one WebSocket, no reconnects), dragging one object stays at 60 fps, and memory grows moderately.
- **Panning and zooming are not smooth from about 1,000 objects**: every object is redrawn every frame (stickies carry a blurred shadow). At 2,000 objects a pan averages about 10 frames per second. The 2,000-object requirement is therefore **not met yet**; it has been measured, not claimed.
- Likely fixes: draw only objects inside the viewport, cache static shapes or drop shadows while panning, split static and active layers.
- No listener leaks were found (the document keeps the same observers after leaving and re-entering a board) and no reconnect storms occurred during interaction.

## 11. Phase 4: the complete editor

### Tools and shortcuts
| Tool | Key | How it works |
|---|---|---|
| Select | V | click, Shift+click (add or remove), drag on empty space for a marquee, drag objects to move them |
| Hand | H | pan (also Space + drag, or middle mouse button) |
| Sticky note | S | click to place, type at once |
| Rectangle | R | click for the default size, drag for a size |
| Ellipse | O | click or drag; hold Shift for a circle |
| Text | T | click and type (multiline); left empty it is not kept |
| Connector | C | drag from a point or an object to a point or an object |

Ctrl or Cmd + Z undo, Ctrl+Shift+Z or Ctrl+Y redo, Ctrl+A select all, Ctrl+C copy, Ctrl+V paste, Ctrl+D duplicate, Delete or Backspace delete, Escape cancels the running gesture (a drag goes back, a resize goes back, a drawing is dropped) or deselects, double-click edits text. Shortcuts are ignored while typing in a text box, an input or a dialog. Read-only roles have no creating tools, and none of the editing shortcuts does anything for them.

### Resize
`SelectionOverlay.jsx` draws eight handles for one selected sticky, rectangle, ellipse or text object, always 9 screen pixels whatever the zoom. A handle drag is turned into world coordinates and into a new canonical box by `resizeBox` (`geometry.js`): the opposite edge or corner stays, the size is clamped to a per-type minimum (it can never flip or go negative), and Shift keeps the aspect ratio. Konva `scale` is never used as the size: only `x y w h` are stored. While dragging, the box is written at most every 50 ms and the last one is always written; the whole drag is one undo step. Escape, or losing write access, puts the old box back.

### Multi-selection
`selectedIds` lives in the Zustand store (local, never shared, never written to Yjs). Shift+click toggles, a drag on empty space draws a marquee (world coordinates, any object whose box touches it is selected, Shift adds), Ctrl+A selects everything, Escape clears. Dragging any selected object moves all selected movable objects together: the other nodes follow visually at once and the writes go out as ONE transaction every 50 ms. Delete and duplicate act on the whole selection in one transaction. Pressing inside an existing multi-selection keeps it (so it can be dragged).

### Connectors and their geometry
A connector is the normal object `{type:'connector', x, y, w, h}` where `w` and `h` are the (possibly negative) vector from the start to the end, so every drawing direction works. Each end may additionally be attached: `from` and `to` are `{id}` (follows that object) or `{x, y}` (a free point). The visible geometry of an attached end is **derived whenever it is read** by `connectorGeometry` in `shared/src/doc`, which clips the line to the border of the target (the curved border for an ellipse, the box for everything else). Nothing is rewritten when an attached object moves or is resized: `BoardView` keeps an index of which connectors are attached to which object and simply recomputes those connectors' render data, and the REST `GET` derives the same numbers from the same function. `setConnectorEnds` (one transaction) changes an end and refreshes the cached `x y w h`. Dragging an end handle onto an object attaches it, onto empty space frees it. When an attached object is deleted its connectors keep a free end at the last position (the approved dangling behaviour). Copying objects re-points connectors between copied objects at the copies and frees every other end, so a copy can never reference an object it was not copied with. Connectors are selected, formatted and deleted, but their bodies are not dragged (their ends are).

### Formatting
Stored on the object, written with the shared `patchObject`, validated by `validateObjectFields` and accepted by the evaluation schemas (additive, optional): `fill`, `stroke`, `strokeWidth`, `fontSize`, `color` (text colour), `align` (`left|center|right`). `fill` may be `transparent`. The contextual toolbar floats next to the selection (inside the canvas, below it when there is no room above, hidden while a gesture runs or text is edited) and offers only what applies: pastel note colours, fill and stroke colours with transparency, stroke width, text size, text colour and alignment, arrange, duplicate, delete. Every change is one undo step.

### Clipboard, duplicate and layer order
Copy keeps plain snapshots in memory for the tab (the system clipboard is never touched). Paste and duplicate use `cloneObjects`: new ids, offset by 24 px (each further paste another 24), relative positions kept, connectors remapped, new objects on top in their old order, all in one transaction. Layer order uses the numeric `z`: bring to front and send to back move the chosen objects past everything else (keeping their relative order); forward and backward step past the nearest other object using a half step between two distinct values (renumbering every object once only if equal values leave no room). Equal `z` from concurrent edits is resolved by creation time, then id, in the renderer, the REST list and the server alike.

### Per-user undo and redo
`client/src/realtime/history.js` (`HistoryManager`) wraps one `Y.UndoManager` per document.
- **What is recorded:** only transactions whose origin is a `LocalOrigin` (every user edit carries one; see `origins.js`). Remote updates, REST evaluation writes, IndexedDB hydration, reconnect handshakes and recovery use other origins and are never tracked, so undo cannot touch other people's work and no history is built from synchronisation. The tracked scope is the `objects` map (deep).
- **Not a snapshot restore:** Yjs applies the inverse of the user's own change as a new, ordinary transaction (origin: the undo manager). `MirroProvider` treats it as a local edit, so undo and redo are queued in the durable outbox, sent, acknowledged and persisted in MySQL like anything else, and other browsers (and REST) see them.
- **Step boundaries are explicit.** The capture timeout is effectively infinite and a new step starts exactly when the gesture group of the next local transaction differs: one drag, one resize, one multi-selection move, one paste or duplicate, one delete, one formatting change is one step however long it takes; two actions never merge. Typing shares the group of the object's creation (create plus first typing is one step), and a pause of 1.2 s in typing starts a new step.
- **Concurrency:** the other user's changes stay. If A moves a rectangle and B recolours it, A's undo restores only the position. If B overwrote the very same property afterwards, undo cannot restore A's older value over B's newer one, and undoing a change to an object someone else deleted does nothing; these are inherent to CRDT undo and are not promised otherwise.
- **Lifecycle:** a new `HistoryManager` is created for every `Y.Doc`, so after a rejected-update reset the history starts empty; it is also cleared when write access is lost and does not come back when it returns. Undo, redo and their buttons are disabled for read-only roles and while a gesture runs.
- **Phase 6 hook:** each stack item carries `meta.action` and `meta.group`; `peekUndoLabel()` exposes the next step's label. An AI step can be recorded by writing with a `LocalOrigin` whose action is `ai`, or kept in a parallel stack through `subscribe`, without changing how user steps work.

### Role changes during a gesture
Losing write access cancels the running gesture (`cancelGesture({restore:false})`): a drag, a resize and a connector end drag stop without writing again, an unfinished drawing is dropped, the text box closes, creating tools are deselected, and the undo history is cleared. Anything the server had already accepted stays.

## 12. Phase 5: presence, frames and performance

Full detail, numbers and methodology are in `docs/PERFORMANCE.md`; this is the map of the code.

- **Presence** (`client/src/presence/`): `presenceModel.js` (grouping, cursor publisher), `usePresence.js` (store that notifies React only for people, selections and cursor owners), `usePresencePublisher.js` (pointer, visibility, selection, re-announce on `ready`), `CursorOverlay.jsx` (DOM, `pointer-events: none`), `RemoteSelections.jsx` (Konva outlines with names), `PresenceBar.jsx` (avatars, overflow, list). Nothing in it writes to Yjs.
- **Frames**: the Frame tool (key F) in `CanvasStage`/`Toolbar`; the rules and operations are in `shared/src/doc` (`assignParents`, `reparentForFrame`, `moveObjects`, `createFrame`, `layoutFrameChildren`...). `ObjectNode` moves a frame with its children in one gesture group; `SelectionOverlay` resizes it and re-parents afterwards; `TextEditorOverlay` edits the title in a one-line input above the frame; `ContextToolbar` has fill, border colour and width; `clipboard.js` duplicates with contents. `BoardView` sorts frames first and keeps a children index (`childrenOf`).
- **Culling and level of detail**: `culling.js` (`viewBounds`, `cullBox`, `visibleIds`), used by `CanvasStage` to mount only visible, selected and edited objects; `LOD_SCALE` (0.35) in `canvasStore.js` switches `ObjectNode` to the cheap rendering.
- **Test hooks**: `window.__mirro.presence()` and `window.__mirroMounted` (read-only), the benchmark and profile specs (`E2E_BENCH=1`, `E2E_PROFILE=1`, `E2E_PRODUCTION=1`).

## 12b. Phase 6: Mirro AI in the browser

`client/src/ai/` holds the panel (`AiPanel.jsx`), the bounded polling hook (`useAiJobs.js`) and the API wrappers (`aiApi.js`). The **Mirro AI** button in the board header (editors and owners only) opens a 340 to 400 px side panel next to the canvas; closing it never stops a job and the board stays editable. The panel shows the eligible selected sticky notes (from the local selection), the diagram prompt with examples and a character counter, the real job stages, recent activity with *Undo AI*, *Redo AI*, *Zoom to result* (only this browser's viewport changes), *Cancel* and *Try again*, the skipped-changes note, and the quota line. AI results are ordinary Yjs updates, so they reach every browser (viewers and commenters too) through the normal sync and do not enter anyone's local undo history. Details: `docs/AI_FACILITATOR.md`.

## 12c. Phase 7: history panel and keyboard undo

**History panel** (`client/src/history/`): the *History* button next to *Mirro AI*; both panels share one side column (`data-testid=side-column`, 380 px, stacked, each scrolls inside itself) so they never cover the canvas controls. Contents: save form (editors), version list with Automatic, Saved and Before restore badges, creator, time and object count, Restore with a confirmation dialog, Undo restore, an honest error state with Try again, and a read-only note for viewers and commenters. **Undo, redo and Ctrl+Z** go through `HistoryManager`, which now interleaves the user's edits with their own finished AI jobs (`recordAi`, `syncAi`, `aiHandler`); a restore (or losing write access) clears it. The recovery banner (`recovery-banner`) appears after a restore that happened while the device was offline with unsynced work. See `docs/VERSION_HISTORY.md`.

## 13. Phase 4 performance (2,000-object board, before Phase 5)

Measured by `tests/e2e/specs/performance.spec.js` (headless software-rendered Edge, one shared machine; raw numbers in `docs/perf-baseline.json`). Boards are seeded through the real realtime service; the drag and resize are made on an object of our own with the real mouse (earlier baselines dragged an empty area, which then did nothing, so the drag figures are not comparable with the Phase 2B and 3 ones).

| Objects | Load to all objects rendered | Pan avg / p95 frame | Zoom avg / p95 | Drag one object avg / p95 | Resize one object avg / p95 | Heap after load / interaction |
|---|---|---|---|---|---|---|
| 200 | 0.9 s | 17.8 / 33 ms | 18.8 / 33 ms | 19.2 / 33 ms | 17.8 / 33 ms | 43 / 51 MB |
| 1,000 | 1.3 s | 34.8 / 83 ms | 28.2 / 83 ms | 24.1 / 67 ms | 25.4 / 67 ms | 62 / 85 MB |
| 2,000 | 1.5 s | 54.3 / 150 ms | 44.2 / 133 ms | 42.6 / 133 ms | 34.1 / 116 ms | 80 / 98 MB |

Findings: loading is fast and memory moderate; the editor's extra layers (selection overlay, contextual toolbar, connector index) add no measurable cost on small boards, and with 2,000 objects a drag or resize still runs at roughly 25 frames per second (a 133 ms 95th percentile), a pan at 18 frames per second. Interaction on a board this large is usable but not smooth because every object is redrawn each frame; viewport culling, cached shapes and layer splitting are Phase 5. Nothing is claimed about the deployed system; numbers vary from run to run by tens of percent on this machine.

## 14. Known limitations (after Phase 5)

- Objects created through the REST API are not adopted by a frame, and a frame's body does not catch clicks (use its border or title).
- Culling mounts everything when the board is fit to the screen; level of detail keeps that fast at 2,000 objects, but boards of many thousands would need tiling or caching (see `docs/PERFORMANCE.md`).
- A connector's body cannot be dragged (move its ends), and connectors are straight lines only.
- Resizing works for one object at a time; a multi-selection is moved, copied, deleted and re-ordered together but not resized together.
- Standalone text keeps its stored height: it does not grow automatically with its content.
- Two people typing at exactly the same position in one text can interleave characters (inherent to sequence CRDTs).
- The clipboard is per tab and in memory; it does not use the system clipboard.
- No full offline application launch (see section 4); the board title is not live for others; rejected work is kept but cannot be re-applied from the UI.

## 13. Comment markers and the Comment tool (Phase 8)
The Comment tool (`M`, available to commenters and above, not a drawing tool) anchors a draft to the object under the pointer (by its stable id; frames included) or, on empty canvas, to a world point. Nothing is written to the board. A connector can be commented through the panel's "Comment on the selected object" button.
Markers are DOM buttons in `CommentMarkers` (outside the Konva scene, so polling never repaints the canvas). The position is the top-right corner of the object's current box from `BoardView`, converted with the viewport, so it follows moves, resizes, frame moves, pan and zoom; only markers on screen are rendered. A thread whose object no longer exists has no marker; if the same id comes back (undo, restore) the marker returns. See `docs/COMMENTS_AND_NOTIFICATIONS.md`.

## 15. Export to PNG, SVG and PDF (Phase 11A)
**Use.** The **Export** icon at the bottom of the left toolbar (all screen sizes), the **Export** button in the board header on very wide screens (1536 px and up, where it fits without disturbing the header), or **Export…** in the More menu on phones. Choose the format, **Entire board** or **Selected objects** (enabled when something is selected), and for PNG and PDF **Standard** or **High (2x)** resolution, then **Export**. The file is created in the browser and downloaded as `<board name>-YYYY-MM-DD.<ext>`. Cancel stops a running export; success shows the file name, size and pixel size; errors are shown in the dialog. Anyone who can open the board (viewers included) can export; the button disappears when access is lost. Nothing is sent to a server.

**How it works** (`client/src/export/`):
* `svgBuilder.js` builds a genuine SVG from `BoardView`'s render data (the same data the canvas draws): frames first, then objects in the board's order; sticky notes (colour, rounded corners, soft shadow), rectangles, ellipses, text objects, frames (dashed border and title above) and connectors with arrowheads (ends already resolved by `BoardView`). Text is real `<text>`, wrapped by words to the object's box like the canvas (the last visible line ends with an ellipsis when it does not fit), multiline and Unicode safe. All text is XML-escaped, characters XML cannot carry are dropped, and colours are used only when they look like plain CSS colours. The SVG contains no script, image, link or external reference.
* `raster.js` draws that SVG into an off-screen canvas for **PNG** (white background); `pdf.js` writes a one-page **PDF** around a JPEG of the same picture (A4, landscape when the content is wider than tall, 36 pt margins, aspect ratio kept, never enlarged beyond 1 pt per pixel, about 200 dpi). No library is used; no dependency was added.
* `exportBoard.js` selects the objects (a selected frame brings its contents; a connector is included when it is selected or when both its ends are included), names the file and downloads it. `ExportDialog.jsx` is loaded lazily, only when the dialog opens. **Bundle effect (actual production build, Phase 11B state):** the export code is two lazy chunks, `ExportDialog` 11.8 kB (4.9 kB gzip) and the shared `svgBuilder` 6.0 kB (2.8 kB gzip), together about 17.8 kB (7.7 kB gzip) downloaded on the first Export; the template gallery adds `TemplatePicker` 7.9 kB (3.7 kB gzip) and reuses `svgBuilder`. The board chunk, which every board loads, is 497.8 kB (153.3 kB gzip) against 494.7 kB (152.6 kB gzip) in the build before Phase 11A (+3.1 kB, +0.7 kB gzip for the toolbar buttons, menu entries and the lazy loading glue of export and templates); the entry chunk is unchanged (535.5 kB, 164.5 kB gzip). Start-up time was not re-measured.
* **Read only:** export reads the view and never writes the Y.Doc, creates no undo entry, does not touch the viewport or the selection, sends no request.

**Safeguards.** PNG and PDF are limited to 8,192 px per side and 16 million pixels (about 64 MB of canvas memory). A larger request is scaled down automatically and the dialog says so (a 2,000-object board at the usual 220 by 200 spacing is exported at about 40 % scale); content that would need to shrink below 10 % of its size is refused with advice to select fewer objects or use SVG, which has no pixel limit. An empty board or empty selection is reported, not exported.

**Limits.** PDF text is not selectable (it is a picture; use SVG for vector text). Export draws what the document holds: live cursors, selection handles, toolbars, comment markers and drafts are never included. `rotation` is not drawn because the canvas does not draw it either. The font is Inter if the system has it, otherwise the system sans-serif, so text may differ slightly from the canvas on another computer; the SVG names the same font stack. Selecting objects inside a frame does not export the frame itself.

## 16. Templates (Phase 11B)
**Use.** The **Templates** icon in the left toolbar (owners and editors only; viewers and commenters do not see it), the header button on very wide screens (1536 px and up) or **Templates…** in the More menu on phones opens a gallery with a small preview, description and object count for each template. **Use template** inserts it, closes the gallery and fits THIS browser's view to the new content (other participants' views are not changed). Cancel, Escape and the close button insert nothing. A double click inserts once.

**Templates.** *Retrospective* (17 objects): a title and a hint line, three native frames (What went well? green, What could improve? yellow, Action items blue) with four example sticky notes each in the matching colour and about half of each frame left empty for new notes. *User Journey Map* (35 objects): a title and hint line, five stage rectangles (Discovery, Registration, First use, Engagement, Retention) joined by four attached connectors, and four lanes (frames) titled User actions, Thoughts and feelings, Pain points and Opportunities, each with five example sticky notes, one per stage, aligned under the stage headers.

**How it works** (`client/src/templates/`): a template is plain data (`templates.js`: objects with coordinates relative to the template, `parent` and `from`/`to` references by key). `insertTemplate.js` creates the real objects with `createObject` from `@mirro/shared/doc` inside ONE `doc.transact` with one `localOrigin('insert-template')`: every object gets a new id, children get `parentId` of their frame (their centres lie inside it, the usual frame rule), connectors are attached to the new ids. So an insertion is one Yjs update for everyone else and one undo step for the inserter (Ctrl+Z removes the whole template, redo restores it; objects other people added meanwhile are not touched). Nothing existing is changed or deleted.

**Placement.** The middle of the visible area if that is free (a margin of 40 units around every existing object, frame titles and connectors included); otherwise to the right of everything on the board, then below it; the last choice is always clear. Repeated insertions therefore never overlap each other or existing work. The gallery previews are the export module's SVG of the template data, shown as an image (no script can run in an image); the gallery code is lazy (see the bundle figures in section 15).

**Limits.** There is no object-count limit in Mirro to respect (none exists in the document, the server or the evaluation API). Templates are English-only examples. Inserted objects are ordinary: edit, move, resize, delete, comment on and export them like any other (export of both templates in PNG, SVG and PDF is tested).
