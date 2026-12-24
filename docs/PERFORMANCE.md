# Mirro: presence, frames and performance (Phase 5)

This document explains how live presence works, the frame rules, how the canvas stays fast with 2,000 objects, how it was measured, and what is still limited. Numbers are from one machine; read the methodology before quoting them.

## 1. Awareness (presence) architecture

Presence is **ephemeral** and travels beside the document, never in it.

```
 browser A  --awareness frame (0x01)-->  realtime awarenessGuard  --stamped state-->  all other connections of the board
 {cursor:{x,y}, selection:[ids]}          stamps user{id,name,color,role}
                                          drops everything else, max 8 client ids/connection
```

- **Not stored anywhere.** Cursor and selection never touch the Y.Doc, the undo history (`Y.UndoManager` tracks only `LocalOrigin` transactions), the outbox or MySQL. A Playwright test counts `board_updates` rows and the undo depth while two people move and select for several seconds and asserts both stay unchanged.
- **Identity is server-stamped.** A client may claim any `user` it likes; the guard replaces it with the id, name, colour and role of the authenticated connection (the role is new in Phase 5, used for the "Editor/Viewer" labels). Foreign client ids and malformed or oversized states are rejected (Phase 2A tests, plus the role test).
- **Every role may publish presence**, viewers included.
- **World coordinates.** A cursor is sent as a point of the board, so it lands on the same object whatever each person's zoom and camera are. The receiver converts it with its own viewport on every frame.
- **Publisher** (`client/src/presence/presenceModel.js`, `createCursorPublisher`): at most one update per 60 ms (about 16 per second), the last position is always sent, positions are rounded to half a unit and an unchanged one is not sent again, `null` is sent at once when the pointer leaves the canvas, the tab is hidden or the connection closes, and the state is re-announced after a reconnect.
- **Consumer**: `collectPresence` groups connections by person (two tabs are one avatar, "2 tabs open"), never draws the local user's cursor or selection (including the own second tab), and ignores states without a stamped identity. The cursors are drawn by `CursorOverlay`, a DOM layer with `pointer-events: none`, in a `requestAnimationFrame` loop with light smoothing; the React tree is told only when the set of people, the cursor owners or the selections change, **not** on every cursor move (a unit test sends 28 moves and counts one React render).
- **Remote selections**: a non-listening Konva layer draws an outline in the person's colour with their name; several people may select the same object, and nothing is locked.
- **Avatars**: `PresenceBar` shows up to four avatars, a "+N" overflow, "N online", and a list (name, role, "you", tab count). The local user is added from the auth store because y-protocols does not echo a client's own state.

## 2. Frame rules

A frame groups objects visually and for movement. Stored data: the object `type: 'frame'` with `x y w h text fill stroke strokeWidth`; each child has an optional `parentId`. Coordinates stay **absolute world coordinates**; a frame never changes its children's coordinates by itself.

| Rule | Behaviour |
|---|---|
| Who may be a child | sticky, rect, ellipse, text. Never a connector, never a frame (no nesting) |
| Membership | the **centre point** of the object decides; the border counts as inside |
| Several frames | the smallest containing frame wins; equal area: the lower id |
| Invalid parent | an unknown, deleted or non-frame `parentId` is treated as no parent; the server rejects a frame with a `parentId` |
| Create an object on a frame | it is adopted in the same transaction as the creation |
| Move or resize an object | membership is re-evaluated when the gesture ends |
| Resize a frame | objects now inside are adopted, objects now outside are released |

Operations live in `shared/src/doc` and are reusable by Phase 6: `assignParents`, `reparentForFrame`, `moveObjects`, `expandWithChildren`, `containingFrameId`, `createFrame`, `createFrameAround`, `layoutFrameChildren` (columns grid with a title area).

**Moving a frame** writes the frame and all of its children in one transaction with one gesture group, so it is **one undo step**; selected children are not moved twice; connectors attached to children follow by derivation. **Deleting a frame** keeps its children (their `parentId` is cleared in the same transaction); undo restores the frame and the links. **Duplicate and copy-paste** copy a frame with its contents under new ids; the clones keep the copied frame as parent (they are not re-adopted by an equal-sized original), and connectors between copied objects point at the copies; one undo step. Frames are always drawn behind other objects and only their border and title catch clicks (the body does not, so empty parts of a frame can start a marquee).

Permissions: viewers and commenters get no frame tool, no shortcut, no handles and no title editor; losing the editor role in the middle of a move or a title edit cancels the gesture and writes nothing further. Frame operations made offline are ordinary Yjs updates and merge on reconnect. Objects created through the REST API are **not** adopted into a frame (the evaluation contract is unchanged and has no `parentId`); a frame created through REST is fully interactive in the browser.

## 3. Viewport culling

Implemented in `client/src/canvas/culling.js` and used by `CanvasStage`.

1. `viewBounds(viewport, size)`: the visible rectangle in world coordinates (works for negative coordinates and any zoom).
2. `cullBox`: that rectangle plus an **overscan of 50 %** on each side, snapped outwards to a grid whose cell is the margin itself (half the larger side of the visible area, so a coarser grid when zoomed out). Small pans therefore produce the *same* box, so the set of mounted objects does not change and nothing is mounted or unmounted; a larger move changes the box and swaps only the objects that crossed it.
3. `visibleIds(view, box, keep)`: every object whose box intersects the cull box, in drawing order (frames first). `keep` always includes the **selected** and the **edited** objects, which are mounted wherever they are, so a drag, resize or text edit never loses its node. A connector's box is its derived geometry, so a long connector crossing the screen is kept while both ends are far away. Frames get 34 units of title room, so a frame around the viewport, or one whose title is visible, is kept.
4. The document and `BoardView` still hold **every** object: culling only decides which Konva nodes exist. Fit-to-content and zoom-out mount everything again (with level of detail). Hit-testing for the marquee and select-all uses the view, not the nodes.
5. The mounted count is exposed to tests as `window.__mirroMounted` (read-only).

## 4. Layers and level of detail

- Layer split: **objects** (culled, listening is switched off while panning), **remote selections** (Konva, non-listening), **selection overlay** (handles at constant screen size, subscribes only to the selected objects instead of every change), **cursor overlay** (DOM, not canvas). A cursor move therefore never redraws the objects layer.
- **Level of detail** below scale `0.35` (`LOD_SCALE`): no shadows, no text, dashed borders become solid, connectors become plain lines, frame titles are drawn at a zoom-compensated size. **Every type stays visible and distinguishable** (filled squares are stickies, outlined rectangles and ellipses keep their outlines, thin bars are text, frames keep a border and title); no category is ever hidden. See `docs/screenshots/phase5/07-2000-objects-zoomed-out-all.png`.
- Selected objects keep full detail.

## 5. Benchmark methodology

- Spec `tests/e2e/specs/benchmark.spec.js` (run with `E2E_BENCH=1`; `E2E_BENCH_LABEL`, `E2E_BENCH_RUNS`, `E2E_BENCH_SIZES`). It seeds each board once through the real realtime service (a Yjs client, so the same path as users), then repeats every measurement **3 times in fresh browser contexts** and records the median, minimum, maximum and every run. Raw output: `docs/perf-before.json`, `docs/perf-after.json`.
- Environment (same for both columns): headless **Microsoft Edge with software rendering**, one local machine, API, realtime service, MySQL and the browser all on it, production build served by `vite preview` (`E2E_PRODUCTION=1`). **These are not deployed-system numbers** and must not be quoted as such.
- Cold load: first visit, empty browser storage. Warm load: second visit with the IndexedDB copy present. Times are from `page.goto` to: **document synced** (all objects present and handshake complete), **first meaningful paint** (the canvas contains non-transparent pixels and objects are mounted), **interactive** (connected and "Saved").
- Pan, drag, resize and zoom: frame times from `requestAnimationFrame` deltas during a scripted real-mouse gesture (about 1.5 s), average and 95th percentile. Both a **normal view** (the first screen of the board at 100 %) and a **zoomed-out view showing all objects** were measured. Drag and resize act on one object.
- The "before" column is the Phase 4 renderer (every object mounted); the "after" column adds culling, level of detail and the layer split. The only change to the before build was the harmless `reportMounted` counter.
- A development-server profile (`profile.spec.js`) first suggested the load was dominated by React development mode (`jsxDEV`, StrictMode double rendering). That is why every number here is from a **production build**; the dev-server baseline is kept in `docs/perf-before-dev-server.json` for comparison only.
- **Limitation of the frame metric:** headless Edge runs at 60 Hz, so a frame time of 16.7 ms means "kept up with the display" and is a floor, not a precise cost. Differences below that are not visible in this environment.

## 6. Results: before and after (medians of 3 runs)

| Objects | | Cold: synced / first paint / interactive | Warm interactive | Pan avg / p95 | Drag avg | Resize avg | Mounted / total |
|---|---|---|---|---|---|---|---|
| 200 | before | 608 / 624 / 632 ms | 530 ms | 16.7 / 16.8 ms | 16.7 ms | 16.7 ms | 223 / 223 |
| 200 | **after** | 542 / 559 / 566 ms | 492 ms | 16.7 / 16.9 ms | 16.6 ms | 16.7 ms | 42 / 223 |
| 1,000 | before | 769 / 800 / 811 ms | 697 ms | 19.7 / 33.3 ms | 20.9 ms | 26.3 ms | 1,051 / 1,051 |
| 1,000 | **after** | 622 / 640 / 649 ms | 526 ms | 16.7 / 17.0 ms | 16.7 ms | 16.7 ms | 91 / 1,051 |
| 2,000 | before | 3,135 / 3,191 / 3,218 ms | 2,600 ms | 51.6 / 199.9 ms | 44.4 ms | 43.4 ms | 2,051 / 2,051 |
| 2,000 | **after** | 627 / 642 / **648 ms** | 575 ms | 16.7 / 16.9 ms | 16.7 ms | 16.7 ms | 91 / 2,051 |

Zoomed out to show everything (all objects mounted, level of detail on):

| Objects | | Pan avg / p95 | Zoom avg / p95 |
|---|---|---|---|
| 1,000 | before | 67.7 / 116.5 ms | 43.0 ms |
| 1,000 | **after** | 16.7 / 16.9 ms | 16.7 ms |
| 2,000 | before | 142.0 / 249.4 ms | 85.4 ms |
| 2,000 | **after** | 16.7 / 16.9 ms | 16.7 ms |

(The objects counts include the seeded connectors, so "2,000" boards hold 2,051 objects.)

Spread: the 2,000-object cold interactive runs were 648, 703 and 643 ms after (2,907, 3,218 and 3,372 ms before). The one-off outlier before (1,000 objects, 2,445 ms) shows that single runs vary a lot on this machine; use the medians and ranges in the JSON.

Why load improved so much: the cost was creating 2,000 Konva nodes and React elements on the main thread while the document was syncing (the sync reply arrived late because the thread was busy). With culling about 90 nodes are created.

## 7. Targets

| Target | Result |
|---|---|
| 2,000 objects loaded in under 2 s (mandatory) | **Met** in this environment: 648 ms median, 703 ms worst of three (the culling spec, which includes sign-in and navigation, measured 1.8 s end to end) |
| Average pan frame under 33 ms | **Met**: 16.7 ms normal and zoomed out (display-limited, see section 5) |
| Smooth drag, resize and zoom | Met in this environment: 16.7 ms averages |
| Same environment before and after | Yes (section 5) |

Nothing here predicts the deployed system: network latency, a real GPU, a slower CPU and database load all differ.

## 8. Remaining limitations

- Frame times are capped by the 60 Hz headless display; real hardware with a GPU will differ either way. A board far beyond 2,000 objects was not measured.
- With everything on screen (fit to content) all objects are still mounted, simplified by level of detail; the 2,000 measurement shows this is fast enough here, but 10,000 objects would need canvas-level caching or tiling.
- A cursor is only as fresh as the throttle (about 60 ms) plus the network.
- REST-created objects are not adopted by frames; REST frames do not move objects that were not adopted.
- Frame membership uses the centre point only; an object that is half inside belongs to the frame of its centre.
- Level of detail removes text below 35 % zoom; at that size it is not legible anyway.
- The memory figures are a single run each (`heapMB` in the JSON) and are indicative only.

## 10. Phase 7: compaction, snapshots and restore (2,000-object board)

Same method and the same environment as sections 5 to 7 (headless software-rendered Microsoft Edge, one machine, production build, 3 runs, medians and ranges; `docs/perf-phase7.json`). The board was compacted before measuring: the realtime service ran with `REALTIME_COMPACT_ROWS=3` and `REALTIME_ROOM_IDLE_MS=4000`, so snapshots were written during seeding and when the room closed. **These are local numbers, not deployed-system numbers.**

| Measurement (2,000 objects) | Phase 5 (no compaction) | **Phase 7 (compacted)** |
|---|---|---|
| Cold: synced / first paint / interactive | 627 / 642 / 648 ms (runs 643 to 703) | 645 / 662 / **671 ms** (runs 649, 671, 757) |
| Warm interactive | 575 ms | 543 ms |
| Normal pan avg / p95 | 16.7 / 16.9 ms | 16.7 / 16.9 ms |
| Zoomed-out pan avg / p95 | 16.7 / 16.9 ms | 16.7 / 16.9 ms |
| Drag avg | 16.7 ms | 16.7 ms |
| Mounted objects (normal view) | 91 of 2,051 | 90 to 92 of 2,051 |

The browser-side load is the same within noise: the ranges overlap, and the 23 ms difference in medians is smaller than the spread between runs. The company's under-two-second target is still met in this environment (671 ms, worst run 757 ms). As before, 16.7 ms is the 60 Hz display cap of the headless browser, a floor and not a precise cost.

Server side (`durability-phase7.test.js`, test 57, a 2,000-object board of stickies, rects, ellipses and text):

| Measurement | Result (4 runs) |
|---|---|
| Snapshot creation (replay, validate, encode, two transactions, read-back) | 134 to 817 ms (the first run was the slowest; typical 135 to 190 ms) |
| Rebuilding the room from the snapshot after a restart | 25 to 32 ms |
| Restore of a 2,000-object board in which a quarter of the objects were deleted and others moved (214 replaced, 500 added, 1,286 kept untouched) | 259 ms server side (this was the only run where the edit had reached the server; the earlier runs restored an unchanged board in 172 ms) |
| Snapshot size | about 407 to 425 KB for 2,000 objects |

Incremental updates and storage (benchmark run: 9 update rows were written while seeding; compaction ran every 3 rows):

| | Update rows | Update bytes | Snapshots (bytes) |
|---|---|---|---|
| While seeding, before the last compaction | 6 | 304,430 | 166,219 + 339,759 + 470,578 (three, one about to be pruned) |
| After compaction | **3** | 130,854 | 339,759 + 470,578 (the newest two) |

So compaction cut the rows that must be replayed from 9 to 3 (the rest are covered by a snapshot), but total bytes stored are **higher**, not lower (about 131 KB of rows plus about 810 KB of two snapshots, against about 435 KB of rows before): the design keeps two snapshots so a damaged newest one can be recovered. Compaction trades storage for loading speed and safety. Versions add their own copies (a few hundred KB each at this size, at most 90 per board).

Limits: one machine; 3 browser runs and 4 to 5 server-side runs; the compaction time includes the first-run warm-up; no concurrent load was applied during compaction in these measurements (concurrent edits are covered for correctness by tests, not timed).

## 11. Phase 9A: final local verification with comments (production build)

**Environment (all rows):** headless Microsoft Edge with software rendering at 60 Hz, one Windows machine running the browser, API, realtime service, worker and MySQL; production client build served by `vite preview`; real mouse gestures; the board was seeded through the real realtime service. Same method as sections 5 to 7 (`benchmark.spec.js`, `E2E_BENCH=1 E2E_PRODUCTION=1`). Raw data: `docs/perf-phase9a.json`, `perf-phase9a-2000-no-comments.json`, `perf-phase9a-2000-comments*.json`. **These are local numbers. They say nothing about a deployed system.** Frame times of 16.7 ms mean "kept up with the 60 Hz display" (a floor, see section 5).
Spread is shown as median (min to max). With 3 to 5 runs a p95 is not meaningful (it equals the maximum), so ranges are given instead; frame-time p95 below is per gesture, as in the earlier sections.

### 11.1 Object counts without comments (3 runs each)
| Objects | Cold interactive | Warm interactive | Mounted (normal view) | Pan avg / p95 (normal) | Drag / resize avg | Zoomed-out pan avg / p95 | Zoom avg |
|---|---|---|---|---|---|---|---|
| 200 (223 total) | 644 (567 to 765) ms | 505 ms | 42 | 16.7 / 16.9 ms | 16.7 / 16.7 ms | 16.7 / 16.9 ms | 16.7 ms |
| 1,000 (1,051) | 645 (634 to 765) ms | 585 ms | 91 | 16.7 / 17.0 ms | 16.7 / 16.7 ms | 16.7 / 16.8 ms | 17.0 ms |
| 2,000 (2,051) | 683 (656 to 738) ms | 532 ms | 91 | 16.7 / 16.8 ms | 16.6 / 16.7 ms | 17.1 / 16.8 ms | 17.9 ms |

### 11.2 The critical 2,000-object board, five runs, with and without 300 comment threads
Threads: 300 seeded through the API (about 80 percent on objects, 20 percent on canvas points, a third with two replies; 40 of them on the first screen).

| Measurement | No comments (5 runs) | 300 threads, first version (5 runs) | 300 threads, **final** (3 runs) |
|---|---|---|---|
| Cold: synced / interactive | 671 / 697 ms (interactive runs 653 to 860) | 721 / 770 ms (701 to 784) | n/a / 714 ms (707 to 886) |
| Warm interactive | 589 ms (540 to 658) | 603 ms (557 to 614) | see JSON |
| Normal view pan avg / p95 | 16.7 / 16.9 ms | 16.7 / 16.8 ms | 16.7 / 16.9 ms |
| Drag, resize avg | 16.7, 16.8 ms | 16.6, 16.7 ms | 16.7, see JSON |
| **Zoomed out (all 2,051 objects mounted), pan avg / p95** | 17.4 / 17.1 ms | **31.9 / 50.4 ms** | **20.2 (17.7 to 20.2) / 33.4 ms** |
| Zoomed-out zoom avg | 21.2 ms | 23.7 ms | 22.5 ms |
| Comments panel open, normal-view pan avg / p95 | n/a | 17.6 / 33.2 ms | 19.2 / see JSON ms |
| Mounted objects normal view / total | 90 to 94 / 2,051 | same | same |
| Comment markers on screen, normal view / zoomed out | 0 | 17 / 210 | 17 / 210 |
| Canvas redraws in 13 s idle with the panel open (clearRect calls) | n/a | **0** in all 5 runs | not repeated |
| Comment requests in those 13 s | n/a | 9 to 12 | not repeated |

The 2,000-object cold load stays under the two-second target with comments (about 0.7 s, worst single run 1.6 s in one of the five runs of an earlier version, which was the first run after a browser start).

**What the measurement found and what was changed.** The first version re-rendered every marker on each pan frame, and with 210 markers on screen at once the zoomed-out pan average rose from 17.4 to about 32 ms. Two changes were made: markers are now positioned outside React (one transform write per marker per animation frame, like the remote cursors), and marker styling no longer uses box shadows (software rendering paints a shadow per element). Result: 20.2 ms average, 33.4 ms p95. That is **still about 3 ms slower than without comments** in the worst case (every object and 210 markers visible together); it stays under the 33 ms average target. A deliberately large number of simultaneous markers is the remaining cost; a clustering of markers at low zoom would remove it and was not built.

**Polling.** The board's polling does not redraw the canvas: zero canvas clears during 13 idle seconds with the panel open (the check wraps `CanvasRenderingContext2D.clearRect`, which every Konva layer draw calls). With 300 threads a poll costs three requests, because the list is fetched in pages of at most 100 threads (so 9 to 12 requests in 13 seconds with a 4 s interval). With the panel closed the interval is 15 s and the page was never downloaded (e2e "polling is light"). Notification polling is separate (every 12 s).

### 11.3 Comparison with earlier phases (2,000 objects, cold interactive, no comments)
Phase 5: 648 ms (643 to 703). Phase 7 (compacted): 671 ms (649 to 757). Phase 9A: 683 ms (656 to 738) in the 3-run set and 697 ms (653 to 860) in the 5-run set. The differences are inside the run-to-run spread; no regression is claimed or excluded below roughly 50 ms.

### 11.4 Not measured
Realtime update propagation latency between browsers (covered for correctness, not timed here); any hosted system; GPU rendering; boards above 2,051 objects; a different seed layout for the marker distribution; the reason why 210 of the 300 threads have a marker on screen at the fit-to-content zoom (the rest were not investigated: they may be outside the fitted area, resolved is not involved because none were resolved).
