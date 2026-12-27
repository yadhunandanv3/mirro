# Mirro progress log

## Phase 7: Version history, snapshot compaction, durability and AI undo integration. COMPLETE (2026-12-24, awaiting review)

Reference: `docs/VERSION_HISTORY.md`. Screenshots: `docs/screenshots/phase7/` (9 images). Measurements: `docs/PERFORMANCE.md` section 10 and `docs/perf-phase7.json`.

### Delivered
- [x] **7A compaction, on by default** (flag and thresholds kept): 200 rows, 2 MB, 60 s idle and room close; nothing-changed means no compaction; never two at once; snapshot validated, committed, read back, and only then the log trimmed back to the PREVIOUS snapshot (two transactions); newest two snapshots kept; explicit load error instead of an invented empty board when history is missing.
- [x] **7B versions and API**: auto (during compaction, at most every 10 minutes, newest 20), manual (named, newest 50), `pre_restore` (newest 20); metadata columns (`object_count`, `byte_size`); listing never reads blobs; routes `GET/POST /api/boards/:id/versions`, `POST .../versions/:versionId/restore` plus internal realtime routes; owner and editor save and restore, commenter and viewer list only; cross-board ids are 404.
- [x] **7C restore and offline safety**: restore is an ordinary Yjs update against the current document in the board's exclusive slot (5 s limit that cannot commit later), checked equal to the version, committed with the `pre_restore` version and the restore generation in one transaction, then published; Undo restore; two simultaneous restores serialised; role re-checked in the slot; durable `restore_generation` in `ready` plus the informational `restored` message; recovery copy for offline devices with unsynced work; AI jobs older than a restore are cancelled and older AI operations become stale.
- [x] **7D UI and keyboard**: History button and panel (save, list with badges, restore with confirmation, Undo restore with warning, empty/error/read-only states) sharing a side column with the AI panel; Ctrl+Z, Ctrl+Shift+Z and the buttons cover the user's edits AND their own AI operations in order.
- [x] Migrations `0005_version_metadata.sql` (approved) and `0006_restore_generation.sql` (the "durable restore-generation tracking" the review allowed; explained in the plan and in `docs/MIRRO_ARCHITECTURE.md` 0.11).

### Verification (real runs, this machine, final)
- `mysql:status` running on 127.0.0.1:3399; `db:migrate` applied 0005 and 0006 (6 migrations); `db:check` OK; `lint` clean; `build` OK; `test:eval` **10 of 10** (evaluation contract unchanged).
- `npm test`: **654 passed in 45 files** (Phase 6 close: 601). New: `realtime-compaction` 13, `versions-restore` 20, `durability-phase7` 6, `provider-restore` 5, `history-ai` 9.
- `npm run test:e2e` (one full run after all implementation and targeted fixes): **106 passed, 0 failed, 4 skipped** (the benchmark and profile specs, enabled only by environment flags), 14.9 minutes. New: `history.spec.js` (9) and `phase7-screenshots.spec.js` (1).
- Targeted runs during development: compaction tests 13 of 13; versions and restore 20 of 20; the four AI-related integration files together 67 of 67 (before the Phase 7 additions); history browser tests 9 of 9 after two fixes.

### Performance (headless Edge, one machine, production build; `docs/PERFORMANCE.md` section 10)
2,000-object board after compaction: cold interactive **671 ms** median (649 to 757; Phase 5: 648 ms, ranges overlap), warm 543 ms, pans 16.7 ms (display cap). Snapshot creation 134 to 817 ms (typically 135 to 190), room rebuild from snapshot 25 to 32 ms, restore of a changed 2,000-object board 259 ms server side, snapshot about 410 KB. Compaction cut replayable update rows from 9 to 3 but stored bytes rose (two snapshots are kept).

### Bugs found and fixed during Phase 7
1. History panel stuck on "Loading versions": the unmount guard stayed false after React StrictMode's mount, unmount, remount.
2. Restore refused a board (422 `restore_invalid`) because objects without an author were given the restoring user as author; objects are now rebuilt exactly as stored (regression test added).
3. The Undo restore warning used stale data and a meaningless row count; the list is re-read when the confirmation opens and the wording no longer counts rows.
4. Test hygiene: AI test files that run a worker now share one MySQL lock; the slot-limit test needed a pending edit to make the flush slow; the recovery banner no longer prints a raw update count.

### Mapping to the 58 requested scenarios
Compaction 1 to 12: `realtime-compaction.test.js` (and the existing persistence tests for corrupt-snapshot fallback and concurrent writes). Versions 13 to 22: `versions-restore.test.js` (13 to 18, 21, 22), `realtime-compaction.test.js` (19, 20), `history.spec.js`. Restore 23 to 37: `versions-restore.test.js` (23 to 31, 33 to 37, with 32 in `history.spec.js` six browsers). Offline and concurrency 38 to 43: `provider-restore.test.js`, `history.spec.js` (offline across a restore, reload), `versions-restore.test.js` (43). AI history 44 to 50: `history-ai.test.js`, `history.spec.js` (44 to 47), `durability-phase7.test.js` (49, 50). Durability and regression 51 to 58: `durability-phase7.test.js` (51 real process kill, 52, 53, 54, 55, 57), `ai.spec.js` (56, realtime restart with six browsers), `versions-restore.test.js` and `history.spec.js` (58).

### Existing tests and files changed (disclosed, no assertion weakened)
The realtime test harness (`tests/helpers/realtime.js`) now runs with `REALTIME_COMPACTION_ENABLED=false` by default because older suites assert exact row counts (production default is on; e2e runs with it on); one persistence test title was reworded; the e2e supervisor can write the realtime output to a file (`E2E_REALTIME_LOG`); the benchmark can record compaction storage (`E2E_BENCH_COMPACT`); `AiPanel` became a flexible child of the shared side column (its width test still passes); `HistoryManager` keeps returning booleans for local steps.

### Known limitations and unverified
- **Graceful `SIGTERM` was not verified with a real operating-system signal**: Windows cannot deliver it to a Node process; graceful shutdown is tested through the server's `stop()`. Abrupt termination WAS verified with a real `taskkill /F` of an isolated realtime process.
- No version preview (cut by decision). A restore does not touch board metadata.
- The recovery copy is a JSON download, not an automatic re-apply of offline edits.
- Edits that race a compaction are covered for correctness but not timed. Local measurements only, not deployed performance.
- Real Gemini was not used (not authorised in Phase 7); all AI paths ran on the test provider.

## Next: Phase 8 (plan in the Phase 7 report; awaiting your review)

## Phase 6: Mirro AI facilitator (clustering, text to diagram, board summary). CLOSED (2026-12-24)

Reference: `docs/AI_FACILITATOR.md`. Screenshots: `docs/screenshots/phase6/` (all made with the deterministic **test** provider).

### Delivered
- [x] **Worker**: MySQL job queue engine (atomic claim, worker id, 120 s lease with heartbeat, reaper, bounded retries with jittered backoff, cancel, one active job per board, duplicate detection), provider abstraction (`GeminiProvider` on `@google/genai`, `TestProvider` only under `NODE_ENV=test`, honest `UnavailableProvider`), strict Zod validation of every model answer, deterministic layouts (grid for clusters, **Dagre** for diagrams, sized text blocks for summaries).
- [x] **API**: `POST /api/boards/:id/ai/{cluster,diagram,summary}` (HTTP 202), `GET /api/boards/:id/ai/jobs`, `GET /api/ai/jobs/:id`, `POST /api/ai/jobs/:id/{cancel,undo,redo}`; owner and editor only; cross-board job access answers 404.
- [x] **Realtime**: write gate and transaction slot (`Room.exclusive`), fork, **one MySQL transaction** for board update + `ai_operations` + `ai_jobs` with the lease re-checked inside it, then publish; idempotent apply; ambiguous-commit resolution; rooms do not unload during a slot. AI undo and redo (value checks, content hashes, `kept_edited`, `deleted_by_human`, `removed_by_undo`).
- [x] **Free-tier safeguards**: persistent reserve-before-send accounting (`ai_usage_log`, named lock), 10 per minute and 400 per day by default (capped below Google's 15 and 500), retries counted, SDK retry loop off, 429 and `Retry-After` handled, invalid output never retried, no fallback model, billing never touched.
- [x] **UI**: Mirro AI button and 340 to 400 px side panel (cluster, diagram with examples, summary, real stages, activity, Undo AI, Redo AI, Zoom to result, Cancel, Try again, quota line, privacy notice).
- [x] Migration `0004_ai_facilitator.sql` (17 tables, 4 migrations).

### Real Gemini smoke tests (`node tests/smoke/ai-live.mjs`, history in `docs/ai-live-smoke.json`)
Synthetic content, real worker engine, real realtime service, `mirro_test_db`, retries off, hard budget. **Run 1 used 3 requests; run 2 used 1 additional approved request (4 in total).**

| Run | Test | Provider | Time | Tokens (in/out) | Validation | Objects | Sync | Undo and redo |
|---|---|---|---|---|---|---|---|---|
| 1 | Clustering | timeout after 45 s, no answer | n/a | n/a | not reached | 0 | n/a | n/a |
| 1 | URL shortener diagram | HTTP 200 | 1.1 s | 321 / 262 | passed | 8 | second protocol-level client saw all 8 | yes |
| 1 | Board summary | HTTP 200 | 5.6 s | 424 / 217 | passed | 11 | second protocol-level client saw all 19 | yes |
| 2 | **Clustering** | **HTTP 200** | **1.2 s** | **488 / 304** | **passed** | **3 frames** | **two protocol-level clients saw 3 frames** | **undo restored the 6 notes, redo restored the frames** |

**Real clustering is now verified.** Themes: New Features, UI/UX Improvements, Technical Issues. Ids, text, size and colour of all six notes preserved; one `ai` update row and one `ai_operations` row in MySQL; state intact after a realtime restart with a new client syncing; frames and notes remain editable. The run-1 timeout is **unexplained** (payload, schema and timeout handling inspected and found sound; no HTTP status was recorded; the same request answered in 1.2 s later). Details and the evidence limits are in `docs/AI_FACILITATOR.md` section 12.

### Closing verification (2026-12-24, final)
- `mysql:status` running on 127.0.0.1:3399; `db:check` OK (17 tables, 4 migrations); `lint` clean; `build` OK; `test:eval` **10 of 10**.
- `npm test`: **601 passed in 40 files** (before the closing checks 597; four new tests: two usage-log isolation tests and two concurrent text-edit regression tests). The AI integration files passed 3 of 3 consecutive runs after the last change.
- `npm run test:e2e` (final run): **96 passed, 0 failed, 4 skipped** (the env-gated benchmark and profile specs), 16.1 minutes.
- Earlier full runs during closing were **not** clean, and are recorded here as they happened: (1) one run failed `ai.spec` "six browsers" (one browser still "reconnecting" 40 s after a realtime restart); it then passed 11 of 11 isolated runs with realtime logging and the log held no warnings or errors, so the cause is **not established**; (2) one run failed `presence.spec` 3-4 after a single test took 13.5 minutes, which means the computer was suspended mid-run (the app had also been quit and MySQL had stopped; it was restarted with `npm run mysql:start`); the test passed 3 of 3 alone; (3) one run failed `ai.spec` "cluster" with a test timeout: that test needs about 50 s when idle against a 60 s default, so it now has a 150 s limit (no assertion changed) and passed 3 of 3. Items (1) and (2) are unexplained or environmental, not fixed.

### Closing checks requested after approval
- **Usage-log isolation (fixed).** Quota accounting is now per model, so rows of the test provider (`test-model`) neither count against nor can erase the real model's records. Every automated cleanup is `DELETE FROM ai_usage_log WHERE model = 'test-model'` (or by id for a probe row), and a test scans every test file and fails on any other form. A probe row of another model survives the cleanup (tested). The three run-1 usage rows had already been erased by the earlier unscoped cleanup; `docs/ai-live-smoke.json` is the record of that run.
- **Concurrent note edits (already handled, now tested).** The AI never writes text. It only changes `x`, `y` and `parentId`, and guards exactly those fields with the values read when the job started. A text edit made while Gemini works is a normal merged CRDT change: the note keeps the person's text and still joins its frame, and undo leaves the text alone. A note that was moved while the job ran is skipped and reported, with its new text kept. This matches architecture 0.3 correction 4 (guard the fields that are modified); the documentation had said "moved or edited" and was corrected to say precisely this.
- **Documentation.** Protocol-level test clients are no longer described as browsers; four real Gemini requests are stated where appropriate (the run-1 timeout and its unknown cause are preserved); a table separates what real Gemini verified from what real browsers verified with the test provider only.

### Mapping to the 50 requested scenarios
Authorization 1 to 6: `api-ai` (owner, editor 202; viewer, commenter 403; cross-board 404) and `ai-pipeline` (permission revoked while processing). Jobs 7 to 15: atomic claim race, duplicate request, per-minute throttle, daily budget, HTTP 429, bounded retries and backoff, lease expiry, abandoned recovery, cancel, duplicate apply. Clustering 16 to 21, diagram 22 to 26, summary 27 to 30, undo and redo 31 to 39 (including concurrent undo, after reload via e2e, after realtime restart), collaboration 40 to 45 (two browsers, read-only viewer, editing meanwhile, six browsers, REST GET, undo propagation), reliability 46 to 50 (database failure during apply, crash between commit and publish, missing credentials, invalid output, production cannot load the mock provider).

### Changed existing tests or files (disclosed, none weakened)
`database/lib/runner.js` `EXPECTED_TABLES` gained `ai_usage_log`; `tests/e2e/playwright.config.js` starts the worker and gives the API and worker `NODE_ENV=test AI_PROVIDER=mock`; `tests/e2e/lib/helpers.js` unchanged except nothing removed. Worker and server config schemas gained AI variables (existing config tests pass unchanged).

### Known limitations
- The one real-Gemini timeout of run 1 is unexplained (above). A timeout is retryable with bounded backoff, but that retry path was never exercised against Google.
- **Ctrl+Z does not drive AI undo**; the Undo AI and Redo AI buttons do.
- The waiting-for-quota panel state and the HTTP 429 path are covered by integration tests, not by a browser test (the window is too short to observe reliably).
- Quota counters are per database and **per model**; the four real requests were counted in `mirro_test_db` only (and the rows of run 1 were erased by an unscoped test cleanup that has since been fixed, see the closing section).
- Job progress is polled (1.2 s), not pushed; AI results themselves are pushed through the normal board sync.
- No notifications, comments or version history (out of scope).

## Phase 5: Live presence, interactive frames and 2,000-object performance. COMPLETE (2026-12-24, awaiting review)

### Delivered
- [x] **Presence:** server-stamped identity (now with `role`), named remote cursors in world coordinates (DOM overlay, `pointer-events: none`), throttled and deduplicated publishing, cleared on leave, hidden tab and disconnect, avatar stack with "N online", overflow and a people list, remote selection outlines with names, two tabs of one person grouped, own cursor never shown. Presence never touches the Y.Doc, undo history, outbox or MySQL (tested).
- [x] **Frames:** tool (key F, click or drag), editable title, move (children travel in one undo step), resize (re-parenting by centre point), duplicate and copy-paste with contents, delete keeps children, colour and border controls, centre-point membership rule without nesting, viewer and commenter blocked, role downgrade mid-gesture handled, offline moves merge, REST-created frames are interactive. Shared reusable operations for Phase 6 (`layoutFrameChildren`, `createFrame`...).
- [x] **Performance:** viewport culling (50 % overscan, selected and edited objects kept), level of detail below 35 % zoom, layer split, per-object selection subscriptions, `PresenceBar`/`CursorOverlay` outside the canvas. Measured before and after in a production build: 2,000-object cold load **3.2 s to 0.65 s**, zoomed-out pan **142 ms to 16.7 ms**, normal pan **51.6 ms to 16.7 ms** (details and caveats: `docs/PERFORMANCE.md`).
- [x] Docs: `docs/PERFORMANCE.md` (new), `CLAUDE.md`, `README.md`, `docs/CANVAS.md` (section 12), `docs/REALTIME_PROTOCOL.md`, `docs/MIRRO_ARCHITECTURE.md` (0.9). Screenshots: `docs/screenshots/phase5/` (7 images and a README).

### Verification (real runs, this machine)
- `mysql:status` running on 127.0.0.1:3399; `db:check` OK (16 tables, 3 migrations); `lint` clean; `build` OK.
- Vitest: **531 passed in 37 files** (baseline 493; new: frames, presence, presence-culling unit tests).
- `test:eval`: **10 of 10 checks passed**.
- Playwright: full run **86 passed, 1 failed, 4 skipped** (the skipped ones are the benchmark and profile specs, enabled only with `E2E_BENCH=1` and `E2E_PROFILE=1`). The one failure (presence 3-4, a 1.6 px tolerance in how the test read the cursor position) was fixed in the test and the test passed 3 of 3 reruns; the whole suite was not rerun after that last test edit.
- Previously intermittent offline specs (`offline.spec.js`, 5 tests): 3 of 3 runs green.
- Benchmarks: `docs/perf-before.json`, `docs/perf-after.json` (3 runs per size, medians and ranges). Headless software-rendered Edge, one machine; not deployed numbers; frame times are capped by the 60 Hz display.

### Existing tests changed (disclosed, none weakened)
1. `tests/unit/awareness-guard.test.js` and the presence test in `tests/integration/realtime-sync.test.js`: the stamped user now also contains `role` (`null` in the unit test, `'editor'` in the integration test); the identity assertions are unchanged.
2. `tests/e2e/specs/selection.spec.js` test 35: the frame is clicked on its border instead of inside its body, because a frame's body no longer catches clicks (still asserts that the frame is selected).
3. `tests/e2e/playwright.config.js`: optional `E2E_PRODUCTION=1` mode for benchmarks; the default path is unchanged.
4. The collab test's `presence` list still works: avatars are `li` elements in `ul[data-testid=presence]`.

### Bugs found and fixed during Phase 5
1. The contextual toolbar overlapped the left tool palette and blocked the hand tool (left clamp added).
2. Copy and paste of a frame re-parented the clones to an equal-sized original frame (tie-break); clones that kept their copied frame are no longer re-adopted.
3. Benchmark artefacts: the probe object left behind by a run, and `window.__mirro.board()` serialising all objects while polling (replaced by a cheap probe); a dev-server baseline was dominated by React development mode, so all numbers are from a production build.

### Known limitations
See `docs/PERFORMANCE.md` section 8 and `docs/CANVAS.md` section 14. Notably: REST-created objects are not adopted into frames; headless frame times floor at 16.7 ms; boards far beyond 2,000 objects were not measured.

### Phase 6 integration notes
Use `createFrame`, `layoutFrameChildren`, `assignParents` and `moveObjects` from `@mirro/shared/doc` for AI-made groupings (one transaction, one gesture group, so one undo step); read presence only through `collectPresence`/the presence store, never from the document.

## Next: Phase 6 (awaiting your review of Phase 5)

## Phase 4: Complete interactive canvas editing and per-user undo. COMPLETE (2026-12-23)

Scope: ellipse, standalone text and connector tools, resize handles, multi-selection and marquee, delete, duplicate, copy and paste, formatting, layer order, keyboard shortcuts, a contextual toolbar, and per-user undo and redo. Frames stay passive and live cursors are Phase 5. How it works: [`CANVAS.md`](CANVAS.md) section 11. Screenshots: `docs/screenshots/phase4/`.

### Verified results (database `mirro_test_db`; `mirro_db` only for `db:check`)

| Check | Result |
|---|---|
| `npm run mysql:status` | Running, 127.0.0.1:3399, MySQL 8.0.46 |
| `npm run db:check` | OK: 16 tables, 3 migrations (no migration needed) |
| `npm run lint` | 0 errors, 0 warnings |
| `npm test` | **34 files, 493 passed, 0 failed, 0 skipped** (451 at the start of this phase) |
| `npm run build` | Success. Entry chunk 512 kB, board chunk 400 kB (124 kB gzip) |
| `npm run test:e2e` | **65 of 65 passed** (38 existing, 27 new), 8.5 minutes. See the note on one earlier failing run below |
| `npm run test:eval` | **PASS: 10 of 10** |

New tests: 42 in Vitest (`doc-phase4` 13, `history` 24 including the collaborative undo scenarios, `undo-sync` 5 through the real provider and server) and 27 in Playwright (`editing` 8, `selection` 6, `undo` 7, `roles-editing` 5, `phase4-screenshots` 1).

### What was built
- **Shared (`shared/src/doc`):** style fields `color` and `align` (validated, serialized, accepted by the evaluation schemas), `setConnectorEnds`, `reorderObjects` and `orderedIds`, `cloneObjects`, ellipse-aware connector clipping.
- **History (`client/src/realtime/history.js`):** `HistoryManager` on `Y.UndoManager`, tracking only the `LocalOrigin` class, with explicit step boundaries per gesture group, per-document lifetime, clearing when write access is lost, step labels for Phase 6.
- **Canvas:** seven tools; `ObjectNode` (all five editable types, styles, multi-drag); `SelectionOverlay` (eight constant-size resize handles, connector end handles, multi-selection box); marquee, connector drawing with attach-on-drop; `ContextToolbar`; clipboard; gestures registry; keyboard shortcuts; undo and redo buttons in the top bar; empty text objects are dropped; connectors recomputed from `BoardView` dependency tracking.

### Bugs found and fixed on the way
- A shortcut test helper passed `modifiers` to `page.mouse.click`, which ignores them (so Shift-click tests were clicking without Shift); the helper now holds the keys itself.
- An empty-text cleanup placed in a React effect cleanup deleted new text objects at once under StrictMode's simulated unmount; moved to a transition watcher in `CanvasStage`.
- Layer ordering with fractional or equal `z` could land on a tie and put an object in the wrong place; replaced by "halfway between two distinct values, renumber once if there is no room".
- The earlier performance baselines "dragged an object" by dragging empty space (a no-op then). The spec now drags and resizes a real object; the Phase 2B and 3 drag figures were therefore not measuring a drag.
- `tests/e2e/supervisor.mjs` could forget a restarted realtime process when the exit event of the old one arrived late (it cleared the shared reference). Fixed. **Disclosure:** one full Playwright run failed three of the 65 tests (the realtime stop and restart scenarios in `offline.spec.js`, which had passed in every earlier run and passed alone); after the fix the full run passed 65 of 65. I believe the race above was the cause but did not reproduce the failure on demand, so this is likely, not proven.

### The 35 requested scenarios
All have an automated test: 1 ellipse, 2 text, 3 free connector (all four directions), 4 connecting two objects, 5 and 6 moving and resizing an attached object (the connector follows with no write to it), 7 to 9 resizing rectangle, sticky and ellipse (also at another zoom, minimum size, Shift), 10 multi-selection, 11 marquee, 12 to 14 move, delete and duplicate several, 15 copy and paste, 16 and 17 sticky and shape styling, 18 layer order, 19 and 20 undo and redo creation, 21 and 22 undo movement and a long slow drag as ONE step, 23 to 26 undo resize, delete (with text), format and multi-selection move, 27 and 28 undo and redo under concurrent remote edits, 29 undo and redo after a network loss and reconnect, 30 and 31 viewer and commenter, 32 downgrade during a resize (plus during connector drawing and a selection drag), 33 two-browser synchronisation, 34 persistence after reload, 35 evaluation-created objects of all six types edited with the new tools and the REST API still compatible.

### Collaborative undo results
* A creates a rectangle, B creates a sticky note, A moves the rectangle, B edits the note's text, A presses undo: A's rectangle returns to its previous position, B's note still exists with B's text, both browsers converge and the REST GET equals both (`undo.spec.js`, also in `undo-sync` through the real provider and in MySQL replay).
* A moves an object, B recolours it, A undoes: B's colour stays, A's redo brings the move back and the colour is still there.
* REST (evaluation) writes are never part of anyone's history and survive a user's undo; whatever arrives from the server never creates steps.
* Undo and redo are ordinary updates: they enter the outbox, are acknowledged and are what MySQL replays (`undo-sync`).

### Performance (2,000 objects, measured, not optimised, local machine only)
Load 1.5 s; pan 54 ms average and 150 ms 95th percentile per frame; dragging one object 43 and 133 ms; resizing one 34 and 116 ms (about 25 frames per second at the 95th percentile, usable but not smooth). The 200 and 1,000 object boards are smoother (see `CANVAS.md` section 12). The 2,000-object smoothness requirement is not met; culling and layer work are Phase 5.

### Not verified, and why
Browsers other than Edge, real GPU rendering, touch input, the deployed system, undo across very long histories (no limit is set), a Konva-level pixel check of the new shapes (the e2e tests check state and screenshots were reviewed by eye).

### Known limitations
See `CANVAS.md` section 13: frames are passive, no live cursors, no multi-object resize, connector bodies are not draggable, straight connectors only, standalone text does not auto-grow, per-tab in-memory clipboard.

### Phase 4 completion checklist
- [x] Ellipse, text and connector tools; sticky and rectangle kept
- [x] Resize handles with minimums, Shift ratio, constant screen size, canonical geometry, one undo step
- [x] Multi-selection, marquee, select all, group move, delete and duplicate
- [x] Connectors: free, attached, end dragging, derived geometry, dangling behaviour, copy remapping
- [x] Contextual toolbar, pastel palette, transparent fills, text size, colour and alignment
- [x] Copy, paste, duplicate, layer order, all keyboard shortcuts, typing never intercepted
- [x] Per-user undo and redo on Y.UndoManager, explicit boundaries, isolated from remote, REST and hydration writes
- [x] Role handling in UI and during gestures; read-only roles have no editing path
- [x] Tests, performance numbers, real screenshots, documentation

## Phase 3: Exact automated evaluation REST API. COMPLETE (2026-12-23)

Scope: the company's four hooks (`POST /api/eval/session`, `GET|POST /api/boards/{id}/objects`, `PATCH /api/boards/{id}/objects/{id}`), isolated evaluation provisioning, the evaluation browser bootstrap, passive rendering of all six object types, and the checks around them. Reference for graders and operators: [`EVALUATION.md`](EVALUATION.md).

### Verified results (database `mirro_test_db`; `mirro_db` only for `db:check`)

| Check | Result |
|---|---|
| `npm run mysql:status` | Running, 127.0.0.1:3399, MySQL 8.0.46 |
| `npm run db:check` | OK: 16 tables, 3 migrations (no migration was needed) |
| `npm run lint` | 0 errors, 0 warnings |
| `npm test` | **31 files, 451 passed, 0 failed, 0 skipped** (417 at the start of this phase) |
| `npm run build` | Success. Entry chunk 504 kB, lazily loaded board chunk 375 kB |
| `npm run test:e2e` | **38 of 38 passed** (29 existing, 9 new in `eval.spec.js`), 6.9 minutes |
| `npm run test:eval` | **PASS: 10 of 10 checks** (isolated stack, rate limiters on, 60 concurrent creates) |

New tests (34 in Vitest plus 9 Playwright): `eval-api` 25 (the 25 requested contract scenarios plus extras: identity immutability, defaults, numeric strings, connector ends, cross-user isolation, 503 `realtime_unavailable`, 503 `not_durable`), `eval-concurrency` 7, 2 handshake regression tests in `realtime-lifecycle`, 9 evaluation browser specs.

### What was built
- **Server:** `routes/eval.js` (session), `routes/objects.js` (the three object hooks), `services/evalService.js` (one-transaction provisioning), `clients/realtimeGatewayClient.js` (internal gateway client: forwards the authenticated actor, passes the gateway's verdicts through, safe retry rules), dedicated limiters (`evalSession` 120/min, `evalApi` 6,000/min per address), `EVAL_TOKEN_TTL_HOURS`.
- **Shared:** connector `from` and `to` accepted by the contract schemas; numbers reject `null`, empty strings and booleans instead of coercing them to 0 or 1.
- **Client:** `lib/evalBootstrap.js` (fragment bootstrap, tab-scoped, never touches the cookie session; evaluation sessions never call the cookie refresh or logout), passive Konva shapes for ellipse, text, connector (arrow with free geometry, negative sizes) and frame, `data-object-count` and `data-mirro-ready` on the board root.
- **E2E environment:** the run now has its own ports (5100, 5101, 5174, 5199) and bypasses Vite's single-instance lock, so it runs beside a development stack. Evaluation mode is on for it.
- **Script:** `npm run test:eval` (`tests/eval/eval-smoke.mjs`).

### Bug found by the new browser tests and fixed (Phase 2A)
A viewer or commenter could not finish the sync handshake on any board that had history (an overwritten or deleted item). Their handshake reply always contains the board's delete set, which is never byte-empty, and the server treated it as an attempted write: it answered `denied read_only`, and since Phase 2B treats a refused handshake as rejected work, the client reset and reconnected in a loop. Phase 2B's viewer tests used boards without history, so this was not seen. The server now ignores replies that add no content (`updateAddsContent`) and still refuses real new content. Regression tests prove both (and fail without the fix).

### Role permission results (`eval-api`, `eval.spec`)
Owner and editor: GET, POST, PATCH 200. Commenter and viewer: GET 200, POST and PATCH 403, and nothing is written. 401 for a missing, malformed, forged, wrong-scheme or expired token (`token_expired`); 404 for a missing board, object or malformed id; 400 for twelve kinds of bad body; 403 before 400 for read-only roles. A session's tokens get 403 on every other board; normal users get 403 on evaluation boards and evaluation users get 403 on normal boards; evaluation workspaces and boards never appear in dashboards, recent or shared lists. With `EVAL_ENABLED=false` all four hooks are 404, evaluation tokens are 401 on the API and 4401 on realtime, and normal authentication works.

### Concurrent results (one machine, real Express, realtime and MySQL, rate limiters ON; `docs/eval-concurrency.json`)
| Scenario | Result |
|---|---|
| 120 concurrent creates, owner and editor alternating | 120 of 120 returned 200, 0 failed, 0 rate-limited, 120 unique ids, 120 objects afterwards, API list equals MySQL replay. About 1.4 to 1.7 s for the whole burst (group commit batches the writes) |
| 60 concurrent PATCHes of different fields on 15 objects | 60 of 60 200, no independent field lost |
| 30 concurrent PATCHes of the same field | all 200; the final value is one of the written values; the API, a WebSocket client and the MySQL replay agree |
| Cold board: 8 GET, 8 POST and 5 WebSocket connections at once | the board was loaded from MySQL exactly once; one room; all clients hold the same 8 objects |
| 40 REST creates and 40 WebSocket creates at once | 80 objects, identical over REST, in every WebSocket client and in the MySQL replay |
| Sequential latency (including the MySQL commit) | POST p50 57 to 72 ms, PATCH p50 57 to 78 ms, GET p50 9 to 11 ms (two runs) |

### Browser results (`eval.spec.js`, real browsers on the real stack)
REST create and PATCH appear live in an open evaluation browser without a reload; browser creates, text edits and moves are what REST `GET` returns; all six REST-created types are present and painted (pixel check); four roles show the right tools and restrictions; 40 REST and 4 browser creations at once all land; six isolated browsers (owner, editor, commenter, viewer, owner, editor) and REST converge on 16 objects including a REST patch; after a hard realtime restart all 10 acknowledged objects are still there and new REST writes appear in the open browser; an evaluation tab leaves a normal user's cookie session and dashboard untouched; an invalid token in the fragment creates no session and is removed from the URL.

### Performance observations
* **Validation on the isolated copy (Phase 2B guard)**, 2,000-object board, 300 small updates: 0.019 ms per update applied directly versus 0.102 ms with validation copy, validation and live apply, roughly 5 times more CPU but about 0.08 ms in absolute terms, negligible next to the 55 to 80 ms MySQL commit of a request. The copy doubles a room's memory (noted for Phase 4 and 5).
* **Rendering baseline re-measured** (headless software-rendered Edge, noisy because the machine was shared): 2,000 objects load in 2.9 s (1.8 s in the Phase 2B run), pan averages 46 ms per frame (102 ms in the Phase 2B run), dragging one object stays at 60 fps. The spread between runs is larger than anything this phase changed; the numbers are indicative only. The 2,000-object smoothness requirement is still not met and nothing was optimised here. Passive shapes add Konva nodes of the same kind as before.
* Nothing is claimed about the deployed system until it is measured there.

### Not verified, and why
* The deployed environment (no deployment exists yet), real GPU rendering, browsers other than Edge.
* A company harness: the browser bootstrap format is our own convention because none was specified.
* Behaviour after an evaluation token expires inside an open browser tab (the server closes the connection and the page reports "Session expired"); covered by realtime tests, not by a browser test.

### Changes to existing tests (disclosed)
None were weakened or removed. The e2e configuration changed its ports and now enables evaluation mode; a Phase 2B lifecycle expectation was unaffected.

### Known limitations
See `EVALUATION.md` section 9: PATCH returns the object (assumption A2), evaluation sessions are not purged automatically, the rate limits are per address, no delete endpoint, passive types cannot be edited in the browser yet.

### Phase 3 completion checklist
- [x] Four hooks match the contract (status codes, exact shapes), all behind `EVAL_ENABLED`
- [x] Isolated one-transaction provisioning, rollback proven, no password for evaluation users
- [x] Permission matrix and error codes through the central role utilities; cross-board isolation
- [x] All objects live in the authoritative Yjs document via the internal gateway; responses after durable commit; no duplicate creation on retry
- [x] Six object types round-trip (decimals, negatives, text as string); passive rendering in the browser
- [x] Evaluation browser bootstrap (fragment, in-memory plus tab storage, no impact on normal sessions)
- [x] Contract, concurrency and browser tests; `npm run test:eval`
- [x] Documentation including `EVALUATION.md`

## Phase 2B: Frontend realtime integration and the first collaborative whiteboard. COMPLETE (2026-12-23)

Scope: validation correction on the realtime server; browser `MirroProvider`, durable outbox and IndexedDB cache; the board page with an infinite Konva canvas, sticky notes and rectangles, roles, status UI; an end-to-end environment that includes the real realtime service. How it works: [`CANVAS.md`](CANVAS.md). Screenshots: `docs/screenshots/`.

### Verified results (database: `mirro_test_db` on 127.0.0.1:3399; nothing run against `mirro_db` except `db:check`)

| Check | Result |
|---|---|
| `npm run mysql:status` | Running, 127.0.0.1:3399, MySQL 8.0.46, databases `mirro_db` and `mirro_test_db` |
| `npm run db:check` | OK: 16 tables, 3 migrations (no migration needed) |
| `npm run lint` | 0 errors, 0 warnings |
| `npm test` | **29 files, 417 passed, 0 failed, 0 skipped** (374 at the start of this phase) |
| `npm run build` | Success. Entry bundle 502 kB (154 kB gzip); the board (Konva, Yjs, canvas) is a separate lazily loaded chunk of 373 kB (116 kB gzip) |
| `npm run test:e2e` | **29 of 29 passed** (4 existing Phase 1 tests, 25 new), about 6 minutes, in Microsoft Edge against the real API, client and realtime service |

### What was built
- **Backend correction (`realtime/src/rooms/room.js`):** the update guard no longer repairs by deleting. Updates are applied to an isolated validation copy first; the live board only receives updates that integrate completely and contain only valid objects. A rejected update changes nothing (not the board, not MySQL, nobody else's screen), valid and invalid parts of one update are rejected together, the sender gets `denied invalid` with `detail` and `objectIds`, and nothing is ever acknowledged for it.
- **`client/src/realtime`:** `MirroProvider` (native WebSocket, first-message auth, y-protocols sync, CLIENT_UPDATE with ids, ack/synced/denied/role/reauthed/status/error, bounded back-off with jitter, token refresh over the socket, one socket per board even under StrictMode), the IndexedDB outbox with block-allocated never-reused ids, `BoardSession` with reset-after-rejection, user-scoped y-indexeddb cache, logout cleanup, the status model.
- **`client/src/canvas` and `components/board`:** React Konva infinite canvas (wheel zoom around the pointer, Space or hand pan, zoom buttons, reset, fit, aligned dotted background), sticky notes and rectangles (create, select, move, edit text, label), throttled drags with final write, Escape to cancel, Delete, live role changes, presence avatars, editable title, save and connection pills, rejected-changes banner, blocking screens for 4403/4404/session end.
- **Tests:** `mirro-provider` (21, real provider against the real server), `canvas-core` (10), `status-model` (4), 8 new/changed lifecycle tests for the validation correction, and 25 Playwright tests (below).

### Bugs found and fixed on the way
- The Phase 2A guard deleted previously valid objects when an update turned an existing object invalid (an invalid edit of a valid object removed it for everybody). Replaced by validate-then-apply on an isolated copy (item above). Found by reviewing the guard as instructed, reproduced and covered by new tests.
- Updates that depended on a rejected update (a gap in the client's change sequence) were silently stored as "pending" by Yjs and acknowledged although they never became visible. They are now rejected as `unresolved_dependency`.
- Node's WebSocket reports a failed connection with `error` and no `close`; the provider treats an error before open as a close so reconnecting works everywhere.
- The logout cleanup compared the wrong IndexedDB key and would have deleted boards holding unsynced work; fixed and covered by the logout end-to-end test.
- Test hygiene: two Phase 2A lifecycle tests used 1 s tokens, which can already be expired when presented (JWT expiry has whole-second resolution); raised to 2 to 3 s after one intermittent failure.
- Leftover `npm run dev:*` processes of my own from the earlier live check were still holding ports 5000/5001 and made the first browser run authenticate against the wrong database; stopped by process id.

### Changes to existing tests (disclosed)
- `tests/e2e/specs/app.spec.js`: the Phase 1 placeholder page showed a list of capabilities ("Edit canvas: not allowed"). That page is replaced by the real canvas, so the one assertion that read the list now asserts the equivalent facts for a viewer (save status "Read-only", no drawing tools, select tool present). Nothing else changed; the share-dialog assertions are untouched.
- `tests/integration/realtime-lifecycle.test.js`: the Phase 2A test "removes invalid objects, keeps the valid one" encoded the behaviour this phase deliberately removes; it was replaced by tests of the new all-or-nothing rule (invalid new objects, invalid edits of existing objects, mixed updates, dependency gaps, handshake).

### The 24 requested browser scenarios
All have an automated test (`tests/e2e/specs/`): 1 board creation, 2 sticky, 3 rectangle, 4 text editing, 5 movement, 6 pan and zoom, 7 persistence after reload and in a fresh profile, 8 to 11 two browsers (creation, movement, concurrent independent changes), 12 viewer, 13 commenter, 14 live demotion, 15 to 17 network loss, offline creation and merge, 18 reload with pending offline edits, 19 realtime hard restart, 20 logout and cache isolation, 21 no duplicate sockets, 22 honest save status, 23 concurrent typing in one sticky, 24 six browsers. Extras: demotion while typing or dragging, demotion while offline, removal and board deletion, title rename, listener leaks.

### Six-browser and two-browser results
Six isolated contexts (owner plus five editors) each created a sticky and a rectangle, moved their own sticky and typed into their own line of one shared sticky, all at once: all six boards ended with the same 13 objects and the same text, every status "Saved", 0 pending, 0 rejected, exactly one WebSocket each. Two-browser tests: creation, movement, concurrent creation and concurrent typing at different positions of the same note all converge.

### Performance baseline (measured, not optimised)
See `CANVAS.md` section 10: 2,000 objects load in about 2 s but panning averages about 10 fps in headless software-rendered Edge; **the 2,000-object requirement is not met yet**. For Phases 4 and 5.

### Not verified, and why
- A real GPU browser (the baseline is software rendering), Chrome and Firefox (only Edge was run), touch input and small screens.
- A full offline application launch (needs a service worker; see `CANVAS.md` section 4).
- Real OS signals for realtime shutdown on Windows (unchanged from 2A).
- The behaviour of `context.setOffline` in other browsers; the app also listens for the browser's `online` and `offline` events.

### Known limitations
See `CANVAS.md` section 11 (no resize, connectors, frames, ellipses, standalone text, undo, comments or cursors yet; same-position concurrent typing can interleave; the board title is not live for others; rejected work is kept but cannot be re-applied from the UI yet).

### Phase 2B completion checklist
- [x] Validation correction with tests (valid content preserved, malformed updates harmless, mixed updates atomic, rejected never acknowledged)
- [x] Konva, react-konva, y-indexeddb installed; one Yjs version across the monorepo
- [x] MirroProvider, auth/reauth, reconnect rules per close code
- [x] IndexedDB cache scoped by user and board; durable outbox; no id reuse
- [x] Connection and save status with all required states
- [x] Whiteboard page, infinite canvas, sticky notes, rectangles, selection, movement, read-only roles
- [x] Playwright environment with the real realtime service; the 24 scenarios
- [x] Performance baseline recorded; screenshots in `docs/screenshots/`
- [x] Documentation

## Phase 2A: Realtime CRDT backend and durable persistence. COMPLETE (2026-12-23)

Scope: the `realtime` service and the shared document operations. No browser provider, canvas, REST bridge, versions or AI (Phase 2B and later). Full behaviour: [`REALTIME_PROTOCOL.md`](REALTIME_PROTOCOL.md).

### Verified results (database: the dedicated `mirro_test_db` on 127.0.0.1:3399)

| Check | Result |
|---|---|
| `npm run mysql:status` | Running, 127.0.0.1:3399, MySQL 8.0.46, databases `mirro_db` and `mirro_test_db` |
| `npm run db:check` | OK: 16 tables, 3 migrations (no new migration was needed) |
| `npm run lint` | 0 errors, 0 warnings |
| `npm test` | **26 files, 374 passed, 0 failed, 0 skipped** (198 at the original baseline, 307 on disk when this phase was resumed) |
| `npm run build` | Success. Client bundle 412.43 kB (Yjs is not bundled into the client yet) |
| `npm run test:e2e` | 4 of 4 passed (Playwright, Edge). The API logs a warning that realtime was unreachable (the e2e stack does not start realtime); this is the intended fail-open behaviour of the permission notifier |
| Live check against real `npm run dev:server` and `dev:realtime` with the real `.env` and `mirro_db` | 11 of 11 checks passed: health, 5 acknowledged creates, viewer receives the board and is denied writes, internal gateway create (201) reaches both browsers live, gateway refuses a request without the secret, rows in MySQL; then the realtime process was killed and restarted: a fresh connection received the same 6 objects, the gateway read them, and a new edit was acknowledged. All rows the check created were removed (0 left) |

Specific results: **12 simultaneous clients** (5 owners, 5 editors, 1 commenter, 1 viewer) each created 6 objects plus conflicting patches and text edits on one shared sticky; all 61 objects, the 10 concurrent text edits, the server state and the MySQL replay were identical; the 2 read-only clients changed nothing (`realtime-lifecycle`). Gateway with 6 WebSocket editors plus 20 concurrent REST-style mutations converged with the MySQL replay (`realtime-gateway`). Restart and crash recovery, outages and ambiguous commits: `realtime-persistence` and `board-persistence`.

New tests since the 198 baseline: 176 (`doc-ops`, `doc-validation`, `board-persistence`, `room-registry`, `awareness-guard`, `realtime-auth`, `realtime-sync`, `realtime-persistence`, `realtime-lifecycle` 19, `realtime-gateway` 21, `realtime-permission-hooks` 12, `gitignore`, plus 1 added in `realtime-ws`).

**Provenance, stated honestly:** when this phase was resumed, a substantial earlier Phase 2A implementation (room registry, persistence, sync, auth, 307 tests) was already on disk. It was audited rather than rewritten. Added or fixed afterwards: the persistence retry bug (below), the internal board gateway, the permission notifier and its hooks into the Phase 1 services, reauth, the semantic update guard, shared document validation, compaction gated off, and the lifecycle, gateway and hook test files.

### What was built
- **`shared/src/doc`:** `createObject`, `patchObject` (field-level, text as a character diff, connector detaching), `deleteObject` (un-parents children, frees connector ends), `readObject`, `listObjects`, `connectorGeometry`. Randomised three-replica convergence test.
- **`realtime/src/ws`:** first-message authentication (token, session, evaluation-token rule, role from MySQL), connection state machine, per-connection ordered processing, rate and size limits, awareness guard.
- **`realtime/src/rooms`:** single-flight `RoomRegistry` (loading, active, closing, failed), `Room` (one authoritative `Y.Doc`, sync handshake, role-gated writes, presence, idle unload).
- **`realtime/src/persistence`:** loader with snapshot fallback, group-commit `BoardPersistence` (ack only after COMMIT, retry with back-off, ambiguous-commit and second-writer detection), compaction from committed rows with a consistent watermark.
- **Server:** permission sweep, graceful shutdown that flushes every room, `crash()` for tests.
- **Docs:** `REALTIME_PROTOCOL.md`, architecture section 0.5, API.md pointer, CLAUDE.md.

### Changes to existing behaviour (deliberate, contract-driven)
Four Phase 0 assertions in `tests/integration/realtime-ws.test.js` encoded placeholder behaviour that the approved architecture replaces, so they were updated (none removed or weakened; one test was added):
1. Binary frame before authentication: close **4401** (was 1003), per architecture 9.5.
2. Message over the control limit before authentication: close **4413** (was 1009), per 9.4.
3. `auth` message: now implemented. A server without a database answers `auth_unavailable` (was `not_implemented`).
4. New: any non-`auth` message before authentication closes with 4401.

Also built in this phase: **internal board gateway** (`realtime/src/gateway`, `realtime/src/internal`; get/create/patch/delete authorized from MySQL per call, answers after the commit), **permission notifier** (`server/src/clients/realtimeNotifier.js`, called after the DB commit of logout, workspace and board role changes, removals and deletes), **reauth** over the open socket, **update guard** (inspect, validate on an isolated copy; corrected in Phase 2B), **shared validation** in `shared/src/doc`.

### Bugs found by the new tests and fixed
- **Persistence retry:** after a failed write the batch was merged with newer pending updates; if the failed attempt had actually committed (ambiguous COMMIT) the differing retry bytes raised a false second-writer error. The failed batch is now retried byte-identical and newer data queues behind it (2 unit tests).
- **Update validation saw nothing:** Yjs reports changes of a lazily created root map against an untyped placeholder, so touched objects were not recognised. Rooms now create both root maps on load (regression tests in `doc-validation`).
- **Internal API 413:** an oversized body left unread data on a keep-alive connection; it is now drained and discarded before answering.
- `patchObject` on an anchored connector kept the old end points after detaching.
- Compaction was only considered when the write queue went idle, so continuous editing could grow the log without bound. It is now checked after every commit.
- A retry back-off sleep could hang forever after the persistence was stopped; `flush()` timeouts could not remove their waiter.

### Not verified, and why
- **SIGINT/SIGTERM on Windows:** the shutdown code path (`stop()`) is tested, including a flush that is in progress and an unreachable database, but real OS signals are not delivered to Node child processes the same way on Windows.
- **Multiple realtime instances for one board:** detected (second-writer fencing) and tested, not supported.
- **Large boards:** no 2,000-object load measurement yet (it needs the client; Phase 2B/9).
- On this machine MySQL commits take hundreds of milliseconds (fsync), which makes timing-sensitive tests slower; the tests use explicit waits, not fixed sleeps, for durability.

### Known limitations
See `REALTIME_PROTOCOL.md` section 10: no per-document size or object-count cap; automatic compaction is switched off (`REALTIME_COMPACTION_ENABLED`), so the log grows until a later phase; the permission notification is best effort (the 10 s sweep and the per-write re-check are the fallback).

### Phase 2A completion checklist
- [x] Yjs, y-protocols and lib0 installed (nothing else)
- [x] Shared document layout and object operations
- [x] Authenticated WebSocket connections; no board data before `ready`
- [x] Permission check on every write-capable message; viewer and commenter writes refused
- [x] Single-flight room registry; one `Y.Doc` per board; loading, active, closing and failed states
- [x] Sync handshake, live broadcast, presence with identity stamping
- [x] Ordered per-board sequences, transactional group commit, acknowledgement only after COMMIT
- [x] Internal board gateway, permission notifier hooks, reauth, update guard
- [x] Snapshot compaction at a committed watermark; log trimmed only to the previous snapshot (implemented and tested, automatic trigger disabled by default)
- [x] Recovery: reload, snapshot fallback, crash window healed by client re-send, graceful shutdown flush
- [x] Failure tests: bad/expired tokens, unauthorized access, malformed messages, concurrent init, database failure, duplicates, disconnects
- [x] Existing 198 tests preserved; lint, test, build and db:check run

## Maintenance: dedicated persistent MySQL for Mirro (2026-12-22)

A separate MySQL 8.0.46 instance now runs for Mirro (data folder `DataDir` in `scripts/mysql/common.ps1`, `127.0.0.1:3399`, user `mirro_user`, databases `mirro_db` and `mirro_test_db`), created by `scripts/mysql/setup-mirro-mysql.ps1`. The user's the other local MySQL service service on 3307 was not touched.

| Check | Result |
|---|---|
| `npm run db:migrate` (twice) | First run applied 3 migrations, second run skipped all 3 |
| `npm run db:check` | OK: 16 tables, 3 migrations |
| Clean stop and start with the scripts | Same 16 tables and 3 migrations afterwards; port 3399 freed on stop; 3307 unaffected |
| `npm run lint`, `npm test` using only the `.env` credentials | 0 problems; 14 files, 186 passed, 0 skipped |
| `npm run dev` | All four apps listening; `/api/health` status `ok` (database, realtime, worker up) |
| Live functional check | 13 of 13 passed: register, personal workspace, board creation, session restore from the cookie, logout, login, board listing, rows present in MySQL. Test rows removed afterwards |

Finding fixed on the way: the current `mysql2` driver refuses MySQL 8's default `caching_sha2_password` login over a non-TLS connection unless the server's public key is trusted. Added the optional `DB_SERVER_PUBLIC_KEY_FILE` setting (read in `shared/config`, passed to the pool, the migration runner and the tests) instead of weakening the account's authentication method.

Not verified: a real computer reboot (data is on disk and survived a clean stop and start; the instance does not auto-start unless `register-autostart.ps1` is run).

## Phase 1: Authentication, workspaces, boards, roles, share links. COMPLETE (2026-12-22)

### Verified results

| Check | Result |
|---|---|
| `npm run lint` | 0 errors, 0 warnings |
| `npm test`, no DB credentials (your current state) | 14 files, **117 passed, 67 skipped** (the skipped ones need MySQL) |
| `npm test`, against a throwaway MySQL 8.0.46 | 14 files, **184 passed, 0 skipped** (was 76 after Phase 0) |
| `npm run test:e2e` (Playwright in Edge, own server + client, database `mirro_test_db`) | **4 passed** (validation, register, reload restore, logout, login, duplicate email, board create/rename/search/delete, two-user sharing: invite redirect, viewer access, role change, revoke, removal) |
| `npm run build` | Success, 412.39 kB JS (126.05 kB gzipped), 27.23 kB CSS |
| `npm run db:check` (throwaway `mirro_db`) | OK: 16 tables, 3 migrations applied |
| Secret scan of `client/dist` | No secret values found |
| Manual browser check (built-in browser, two real accounts) | Registration validation, workspace creation, board creation, session survives a hard reload, share dialog, copy link, logout, invite redirect to login and back, second user joins as viewer, read-only share dialog, "Shared with me", desktop and narrow layouts. Browser JavaScript saw no cookies and no token in localStorage/sessionStorage |

The "throwaway MySQL" is a separate MySQL 8.0 instance on port 3399 from a temporary data folder. It did not touch your MySQL service on port 3307. It has been stopped.

### What was built
- **Backend:** auth (register, login, refresh with rotation and reuse detection, logout, me), workspaces and members, boards (create, list, search, recent, shared, rename, soft delete), board people (change role, remove), share links (create, list, revoke, redeem), role middleware (`requireAuth`, `requireWorkspaceAccess`, `requireBoardRole`), CSRF guard, rate limiting, one error envelope.
- **Shared:** `access` (role resolution from the database), `auth` (JWT and token hashing), request schemas, new permission actions.
- **Database:** migration `0002` (refresh-token reuse detection columns) and `0003` (`board_visits`). Why they were necessary is in the file headers.
- **Frontend:** login, register, dashboard (sidebar, workspace switcher, search, recent, shared, cards with role-aware actions), create/rename/delete dialogs, workspace settings (members), share dialog, join page, board entry page, route guards, single-flight token refresh. The Phase 0 status page moved to `/status` (development builds only).
- **Docs:** `docs/API.md`, architecture section 0.4, README, CLAUDE.md. Screenshots in `docs/screenshots/`.

### Test and bug notes
- A shared-cleanup race in my own test harness (parallel test files deleting each other's users) was found and fixed by scoping cleanup to a per-file run id. After the e2e and API runs, `mirro_test_db` holds 0 test users.
- `can()` was hardened so inherited property names (`constructor`, `__proto__`) are rejected explicitly.
- Unknown routes stay 404 even in limited mode (no database or secret), so the Phase 0 health tests are unchanged.

### Not verified, and why
- **Your own MySQL (port 3307):** still no credentials in `.env`, so migrations `0002` and `0003` have not been applied there. Run `npm run db:migrate` after setting `DB_USER` and `DB_PASSWORD`.
- **Browsers other than Edge:** Playwright ran in the installed Microsoft Edge only (no browser downloads were made).
- **Automated accessibility audit:** keyboard support, labels, roles and focus handling were implemented and exercised in tests, but no axe-style audit was run.
- **Production hosting and HTTPS (at that phase; the application has been deployed since Phase 9E):** nothing was deployed then. Cross-site cookie behaviour is still gated by smoke check V8.

### Known limitations
- No password reset, email verification, password change or account deletion (not requested).
- Workspace ownership cannot be transferred.
- Workspace invitations by email work only for people who already have an account.
- A share link cannot be shown again after its dialog closes (by design: only a hash is stored). Generate a new one.
- Rate limits are counted in memory, so they reset when the server restarts and are not shared between server instances.
- Changing a role does not yet disconnect live WebSocket sessions, because the realtime service does not authenticate users until Phase 2.

### Phase 1 completion checklist
- [x] Register, login, logout, refresh, me, with secure sessions and CSRF protection
- [x] Default personal workspace created transactionally at registration
- [x] Workspace APIs: create, list, get, rename, delete, members, add/change/remove
- [x] Board APIs: create, list, search, recent, shared, get, rename, delete
- [x] `getEffectiveRole`, `can`, `requireAuth`, `requireWorkspaceAccess`, `requireBoardRole`
- [x] Four-role permission matrix tested cell by cell; unknown roles and actions fail closed
- [x] Share links: create, list, revoke, redeem, expiry, hashed tokens, no owner, no downgrade, login redirect
- [x] People with access: list, change role, remove, last-owner protection
- [x] Evaluation sandbox boards excluded from every listing
- [x] Login, register, dashboard, share dialog, board entry page; `/status` kept for development
- [x] API, client and e2e tests; Phase 0 tests preserved
- [x] README, API.md, CLAUDE.md, architecture document updated
- [ ] **You:** set DB credentials, then `npm run db:migrate` and `npm run db:check` against your MySQL

## Next: Phase 2 (awaiting your review)
Realtime service core: first-message WebSocket auth, single-flight rooms, group-commit persistence, the sync protocol, and a first canvas so two browsers can edit the same board.

## Phase 0: Foundation and feasibility. COMPLETE (2026-12-22)

### Verified results

| Check | Result |
|---|---|
| `npm run lint` | 0 errors, 0 warnings |
| `npm test`, no DB credentials (your current state) | 9 files, **70 passed, 6 skipped** (the 6 skipped are the database tests, which need MySQL credentials) |
| `npm test`, against a throwaway MySQL 8.0.46 | 9 files, **76 passed, 0 skipped** |
| `npm run build` | Success, client bundle 270.70 kB (86.71 kB gzipped) |
| Secret scan of `client/dist` | No secret values found (canary values planted in the environment were not bundled) |
| `npm run db:migrate` twice | First run applied `0001_init.sql`, second run skipped it (repeatable) |
| `npm run db:check` | OK: 15 tables, 1 migration applied |
| `npm run dev` | All four apps listened on 5173, 5000, 5001, 5002. The status page showed real results in both states: database not configured (MySQL Down, Realtime and Worker Degraded) and database configured (all Operational except the Worker, Degraded because no Gemini key) |
| Smoke V3 against the throwaway MySQL | 5 of 5 passed (version, 5 MiB blob, transactions with `FOR UPDATE`, `GET_LOCK`, JSON) |
| Smoke V6 | Passed |
| Smoke V1, V2, V4, V5, V7, V8 | **Pending** (need a deployed URL, a chosen host or your approval; V5 sends one real AI request and was not run) |

The "throwaway MySQL" was a separate MySQL 8.0 instance started on port 3399 from a temporary data folder. It did not touch your MySQL service on port 3307 or any of your data. It has been stopped.

### Not verified, and why
- **Your own MySQL (port 3307):** no credentials are configured, so `db:migrate` and `db:check` have not been run against it. This is the first thing for you to do.
- **Signal-based graceful shutdown (SIGINT/SIGTERM):** Windows does not deliver these signals to child processes the way Linux does. The shutdown logic (`stop()`: close clients with code 1012, wait, close servers) is covered by an automated test, but the signal handlers themselves have not been exercised on Windows.
- **Hosting, free tiers, Gemini quota (at that phase; deployed since Phase 9E):** nothing was deployed then. See `docs/DEPLOYMENT_FEASIBILITY.md`.
- **Playwright:** not configured yet (no browser tests exist until the canvas exists). It is added in the phase that needs it.

### Deviations from the architecture document (all small)
| Item | Document said | Built | Reason |
|---|---|---|---|
| Tailwind | `tailwind.config.js` | Tailwind v4 via `@tailwindcss/vite`, no config file | v4 needs none |
| ESLint | unspecified | v9 | `eslint-plugin-react` does not support v10 yet |
| Ports | 4000/4100/4200 | 5000/5001/5002 | Your instruction. Document updated |
| MySQL port | 3306 | 3307 in `.env.example` | Your local MySQL listens on 3307 |
| Migration `0001` | architecture section 6 | Plus `auth_sessions`, `boards.is_eval`, `ai_operations.created_state` | Approved corrections 1, 2 and 4 |
| Client dependency | unspecified | `@mirro/shared/protocol` imported by deep path | Keeps zod out of the browser bundle |

### Phase 0 completion checklist
- [x] Environment inspected (Node 22.18.0, npm 10.9.3, Git 2.50.1, MySQL 8.0 service on port 3307)
- [x] Architecture document updated with the approved corrections (section 0.3 plus 33 in-place edits)
- [x] npm workspaces monorepo with `client`, `server`, `realtime`, `worker`, `shared`, `database`, `tests`, `docs`
- [x] Client: React, Vite, Tailwind, React Router, Lucide, real status page
- [x] Server: Express, config validation, CORS, Helmet, JSON, redacted request logs, error and 404 middleware, DB pool, `GET /api/health`
- [x] MySQL: `mysql2/promise` utilities, parameterized queries, versioned migrations with checksums and advisory lock, migration `0001`, `db:check`
- [x] Realtime: `ws`, `/health`, ping/pong heartbeat, payload limit, origin check, restricted `dev.ping` echo, graceful shutdown
- [x] Worker: config, health, DB check, honest AI-configuration reporting, graceful shutdown
- [x] Shared: config, constants, roles, errors, Zod evaluation contract, protocol constants, Yjs layout constants
- [x] Root scripts (`dev`, `dev:*`, `db:migrate`, `db:check`, `lint`, `test`, `build`, plus `smoke`)
- [x] `.env.example` (`EVAL_ENABLED=false`), `.gitignore`, secrets never bundled
- [x] ESLint and Vitest configured, 76 tests
- [x] Deployment feasibility researched from official pages; V1 to V8 smoke scripts written
- [x] `CLAUDE.md`, `README.md`, `docs/PROGRESS.md`, `docs/DEPLOYMENT_FEASIBILITY.md`
- [ ] **You:** set `DB_USER` / `DB_PASSWORD` in `.env`, then run `npm run db:migrate` and `npm run db:check` against your MySQL
- [ ] **You:** choose a hosting option and approve V5 (one real Gemini request) when ready

### Bugs found and fixed during Phase 0
1. `hasRoleAtLeast('owner', 'nonsense')` returned true (fail-open authorization). Fixed to fail closed; covered by a test.
2. A `NODE_ENV` line in the shared `.env` made Vite build React in development mode (bundle 480 kB instead of 271 kB). Removed from `.env.example`; a test guards it.
3. Smoke check V3 needed a selected database for its temporary tables. Fixed.

## Next: Phase 1 (awaiting your review)
Auth, workspaces, boards, roles and share links with the browser-session design (access token in memory, HttpOnly refresh cookie), plus the login and dashboard screens.

## Phase 8: comments, threads, mentions and notifications (complete, awaiting review)
- [x] 8A comments API: object and canvas-point threads, replies, edit and delete own, resolve and reopen, owner moderation, pagination, idempotent submission
- [x] 8B mentions (server-validated tokens), mention/reply notifications, AI done/failed notifications in the same transaction as the job result, notification API
- [x] 8C Comments panel, canvas markers that follow objects, Comment tool (`M`), polling hook
- [x] 8D notification bell (dashboard and board header), click-through navigation (`?thread=`, `?ai=`)
- [x] 8E tests (see the final report), 10 screenshots in `docs/screenshots/phase8/`, `docs/COMMENTS_AND_NOTIFICATIONS.md`
- Migration `0007_comment_idempotency.sql` (additive): `comments.request_key` unique per author, and `UNIQUE(user_id, type, ai_job_id)` on notifications.
- Decisions: shortcut is `M` (`C` is Connector); resolved threads are hidden by default; comments never enter Yjs, undo, compaction, versions or the evaluation responses.
- Verification: `npm test` 684 passed (47 files; +23 comments/notifications API tests, +6 mention parser tests, permission matrix extended); browser suite 121 passed, 4 skipped (opt-in benchmarks; was 106 passed; +14 comments specs, +1 screenshot spec); `test:eval` 10/10; lint and build clean; no Gemini request made.
- Test infrastructure change: `vitest.config.js` `hookTimeout` raised from 30 s to 300 s, because three files queue behind the AI worker lock (`lockAiTests`) and a wait longer than 30 s used to fail the hook. No assertion changed.

## Phase 9A: final audit and production readiness (complete, awaiting review; nothing deployed)
- [x] Phase 8 report completed (60-scenario map with partial coverage listed, comments performance, interview explanation): `docs/COMMENTS_AND_NOTIFICATIONS.md` section 10
- [x] `docs/REQUIREMENTS_AUDIT.md`: M1 to M6 complete; **G1 missing**; bonus items missing
- [x] Comment authorization re-checked inside the transaction (no extra pool connection) + 5 deterministic tests; mentionable-members endpoint without e-mails
- [x] Test lock contention: global `hookTimeout` back to 30 s; the lock-taking hooks use `AI_LOCK_WAIT_MS`
- [x] Production readiness: `npm start` launcher, same-origin client hosting with SPA fallback and CSP, production client URL defaults, root error boundary, clean install and production boot verified in an isolated copy
- [x] Performance with comments (found and fixed a zoomed-out pan regression with 210 markers): `docs/PERFORMANCE.md` section 11
- [x] Deployment research refreshed (no accounts created): `docs/DEPLOYMENT_FEASIBILITY.md` section 0
- [x] Repository readiness and secret scan (no hits); one screenshot masked
- Open: deployment, public repository, live Gemini check, WebSocket proxy for single-port hosts, G1 and bonus items (not started)
- **Phase 9A final verification:** `db:check` OK (7 migrations), `lint` clean, `npm test` **706 passed, 51 files** (global hook timeout 30 s), `build` OK, `test:eval` 10/10. Browser suite: **120 passed, 1 failed, 4 skipped** (opt-in benchmarks). The one failure, `presence.spec.js` "31. six browsers", timed out at the 5 s sign-in step in a run that took 3.1 hours (the machine appears to have been suspended; a normal run takes about 35 minutes); it **passed when rerun alone** (56.6 s). No code change was made for it; treat it as a timing flake under a suspended machine, not as proven fixed. No real Gemini request was made.


## Phase 9B: single-port production, `/ws` proxy, deployment preparation (complete, awaiting review; nothing deployed)
- [x] `/ws` byte-tunnel proxy in the API (`server/src/wsProxy.js`), enabled with `CLIENT_DIST_DIR` or `WS_PROXY_ENABLED`; design in `docs/REALTIME_PROTOCOL.md`
- [x] PORT collision fixed: realtime and worker no longer read `PORT`; `scripts/lib-plan.mjs` gives each child its own port, loopback host and internal URLs; `npm run dev` unchanged (5000/5001/5002/5173)
- [x] `scripts/start-all.mjs`: logs pids and ports, spawn errors handled, non-zero exit when a child dies (tested by killing the worker)
- [x] Same-origin hosting bug found by the public-port browser run and fixed: the CSRF guard refused the page's own origin unless `CORS_ORIGIN` named it (login worked, refresh/logout did not). `/internal/*` no longer falls into the SPA fallback
- [x] `npm run db:compat` (`database/compat-check.js`) for a dedicated empty candidate database; `node database/migrate.js --no-create-db`; docs correction (GET_LOCK is used at runtime by the migration runner and the AI quota)
- [x] Memory measured (`tests/perf/memory-measure.mjs`, `docs/perf-phase9b-memory.json`): 190 to 240 MiB for the three processes together (Windows working set)
- [x] Six-browser flake investigated; `signIn` waits on conditions with diagnostics (20 s limit in that helper only)
- [x] Repo preparation: `CLAUDE.md` git-ignored, `docs/DEVELOPMENT.md`, screenshot masking (`tests/e2e/lib/mask.mjs`), machine-specific text removed, `render.yaml`, `.node-version`, `docs/DEPLOYMENT.md`
- **Tests run (real results):**
  - `db:check` OK (7 migrations); `mysql:status` OK; `lint` 0 errors, 1 warning (`CommentMarkers.jsx` `useMemo` dependency, from Phase 9A, left as is).
  - `npm test`: first run **737 passed, 1 failed** (`realtime-persistence` "does not acknowledge while the commit is still pending": a timing-sensitive test; passed 3 of 3 alone), second full run **738 passed, 55 files**.
  - New tests: `ws-proxy.test.js` 16, `production-stack.test.js` 9 (real `npm start`, production mode, one public port), `start-plan.test.js` 6, `compat-check.test.js` 1.
  - `build` OK; `test:eval` 10 of 10.
  - Browser, public port only (`E2E_PROXY=1`): run 1 **120 passed, 1 failed, 4 skipped** (`presence.spec.js` "7. presence is restored after a reconnect"); that test then passed 12 of 12 through the proxy and 12 of 12 directly; run 2 (full) **121 passed, 0 failed, 4 skipped** (22.3 min). Direct mode subset (app, collab, eval): 22 passed.
  - Six-browser test repeated 10 times through the proxy: 10 of 10 passed; 60 sign-ins took 392 to 860 ms (median 464, p95 582).
- **Not verified:** real HTTPS/WSS (no local test certificate), Render's proxy, any hosted database (TiDB or other), graceful SIGTERM propagation on Windows, Linux memory, a hosted 2,000-object load. No Gemini request was made.

## Phase 9C: public repository preparation (local only; nothing pushed or published)
- [x] `CommentMarkers.jsx` lint warning resolved without a suppression: the memo now calls `collect(view, threads, version)`, which stamps its result with the view version, so `version` is a real input; the Phase 9A rendering approach is unchanged. `npm run lint`: 0 errors, 0 warnings; comments browser suite 14 of 14.
- [x] Launcher: a relative `CLIENT_DIST_DIR` is resolved against the project root (the API runs in `server/`, so a relative value used to miss `client/dist`); production start fails with a clear message when `client/dist` is missing (`SERVE_CLIENT=false` to run the API alone). `npm start` finds `client/dist` itself, so `CLIENT_DIST_DIR` is not a deployment variable.
- [x] Origin handling documented and hardened: only the `Host` header is used (never forwarded headers); optional `ALLOWED_HOSTS`; the proxy validates at the public boundary, the private hop is loopback-only.
- [x] Professional README rewrite; `docs/LOCAL_MYSQL.md` split out; `.gitattributes`.
- [x] New browser check of the screenshot masking against the real share dialog (`screenshot-masking.spec.js`).
- [x] Local Git repository initialised (`git init -b main`), files staged and verified; secret scan of the staged files: no hits.
- Verification: `npm test` 741 passed (55 files; two timing-sensitive realtime tests failed once under load and passed alone and in the next full run), `npm run lint` clean, `npm run build` OK, `db:check` OK.

## Phase 9D and 9E: TiDB Cloud validation and final repository preparation (local commit, nothing pushed or deployed)
- [x] Hosted compatibility check on TiDB Cloud Starter: two real incompatibilities were found and handled without editing any migration: scratch-table collation (a defect of the check) and dependent multi-clause `ALTER TABLE` (migrations 0002, 0005, 0007), which the runner now sends one clause at a time on TiDB (checksums unchanged)
- [x] Hosted integration validation (owner-run helpers outside the repository): first full run 429 of 440, second full run 453 of 455, focused reruns 160 and 31 (+1 skipped) passed; every failure was diagnosed (test timing, isolation and database-specific assumptions) with local reproductions through `tests/perf/db-latency-proxy.mjs`; no TiDB incompatibility
- [x] Production changes: pool idle eviction (`DB_POOL_IDLE_TIMEOUT_MS`, default 60 s) after the hosted probe showed a pool without eviction failing its first request after 400 s idle; the migration runner issues `CREATE DATABASE` only when missing; health-probe timeouts of 3 s for the hosted deployment (`render.yaml`)
- [x] Tooling: `db:compat`, `database/latency-check.js`, `database/ping.js`, `tests/perf/pool-idle-probe.mjs`, `tests/perf/db-latency-proxy.mjs`
- [x] `render.yaml` and `docs/DEPLOYMENT.md` section 10: exact Render checklist; start command is now `npm start` (migrations applied once by hand with the admin account); region Singapore
- Verification: 774 local Vitest tests, `test:eval` 10 of 10, lint and build clean. Not run again: the browser suite (121 passed before these changes).
- **Not verified:** Render (proxy, `wss`, cold start, 512 MB), `mirro_production`, the restricted runtime account, a live Gemini request.

## Phase 9H and 9I: independent production QA and the UI defect fixes (historical: written when these were local commits; the application was redeployed later, see Phases 9K to 12A)
**Phase 9H (independent production QA by a browser agent, as reported to the owner; the agent's own report was not available to this session):** two rounds against the deployed application. Round 1: 44 evaluated, 37 passed, 1 failed, 4 skipped, 2 blocked. Round 2: 313 checks reported (243 passed, 2 failed, 50 blocked, 19 not executed), but its categories add up to 314, so **these totals are not reconciled and are not used as statistics here**. No critical defect; registration, login, boards, all object types, undo and redo, versions and restore, sharing and roles, comments and mentions, AI panel visibility and zero steady-state console errors were reported as passing. Findings: two high-priority groups (BUG-01 board header, BUG-02 dashboard card menu), three low-priority (BUG-03 palette, BUG-04 text editor label, BUG-05 share selects and arrange menu) and one investigation (BUG-06 aborted requests). Several scenarios could not be run by that agent's sandbox (paste, two or six simultaneous users, offline, performance, live role changes, real Gemini, production restart); those are **verification gaps, not defects**, and are covered locally by the existing automated suites.

**Phase 9I fixes (five defects reproduced and corrected, one hardened without a reproduction, one investigation with no defect; local only):**
| Bug | Root cause (confirmed by reproduction) | Fix |
|---|---|---|
| BUG-01 header | every control except the title was fixed-size and nothing was dropped as the window narrowed: at 1024 px and below the controls were wider than the viewport, the title block shrank to about 16 px, Share and Mirro AI were pushed out (document overflow up to 380 px at 320 px) | direct children are `shrink-0` except the title block; detail is dropped by breakpoint; Comments and History, the role and the participant count move into a "More actions" menu below 768 px; avatars collapse into +N; one status pill on phones; the notification list can no longer leave a phone screen |
| BUG-02 card menu | the card has `overflow-hidden` (to round the thumbnail) and the menu was an absolutely positioned child, so everything below the card edge was cut off (only "Open" reachable) | `Menu` renders in a portal with fixed positioning, flips upward, clamps to the viewport, follows scroll and resize, closes on outside click, Escape and Tab, one menu at a time, focus returns to the trigger |
| BUG-03 palette | the popover was placed directly under the toolbar, which is above the note, so it covered the note's top text | popovers open on the side away from the selection (above the toolbar, else below the note), clamped to the canvas |
| BUG-04 label | the editor label was `Rectangle label` or `Sticky note text` for everything else | label by object type (Text content, Ellipse label, Frame title, ...) |
| BUG-05A selects | native select with a native caret; **could not be reproduced** in Chromium (heights were already equal); hardened anyway | drawn caret, `appearance-none`, fixed 40 px height, truncation, two-column layout on phones; the dialog is named `Share "<board title>"` (the earlier "QA" was the board's own title, not a defect) |
| BUG-05B arrange | the Arrange popover covered the top of the selected note, so a double-click on the note landed on a menu item; the popover also stayed open when editing began | placement away from the note; the popover closes on any outside pointer press (the press still reaches the canvas), on Escape, and when the selection, tool or editing state changes |
| BUG-06 aborted requests | **not a defect** (below) | none |

**BUG-06 findings.** `net::ERR_ABORTED` on `POST .../visit`, `DELETE ...` and link revocation is the browser cancelling a request that is still in flight when the page performs a hard navigation (a scripted `goto` right after a click). Source evidence: mutations are plain `fetch` calls with no `AbortController` and none is tied to a React unmount (only the polling reads use abort signals); `visit` is a fire-and-forget, idempotent mark. Local reproduction (`ui-polish.spec.js`, last test): deleting a board and navigating at once reports `DELETE /api/boards/<id> net::ERR_ABORTED` in the browser, while the server completes the deletion and the next page shows exactly the server's state; repeated quick navigation away from a board aborted no API mutation. No production code was changed and no retry was added.

**Tests added:** `tests/e2e/specs/responsive-ui.spec.js` (8), `ui-polish.spec.js` (12) and `session-refresh.spec.js` (3) measure rendered geometry; `tests/e2e/specs/phase9i-screenshots.spec.js` is an opt-in capture (`E2E_SHOT_DIR`). Before the fix the new header test failed at 1024, 862, 820, 768, 430, 390, 375, 360 and 320 px; the old dashboard menu left Share, Rename and Delete unreachable; the palette and the Arrange menu covered the note; a text object's editor was named "Sticky note text". Screenshots: `docs/screenshots/phase9i/`.

**Verification of the Phase 9I changes (local only; nothing deployed, nothing run against production):**
| Check | Result |
|---|---|
| Vitest (`npm test`, 58 files; the count dropped from 774 to 768 only because a scratch test file of Phase 9D was removed) | 768 passed |
| `npm run test:eval` | 10 of 10 |
| `npm run lint`, `npm run build` | clean, built |
| Browser suite, development server, first pass (interrupted when the desktop app quit after test 122) | 114 passed, 2 failed: `presence` "never reaches the document..." (1.1 min timeout, cause not identified) and the new More-menu test, whose duration of 23 minutes shows the machine was suspended |
| Rerun of the remaining and the failed specs (presence, responsive-ui, screenshot-masking, selection, ui-polish, undo, roles-editing) | 46 passed, 1 failed: the new Arrange test could not select its note once (a test race, see below). Both earlier failures passed in this rerun |
| Final focused verification (development server): presence, roles-editing, editing and app specs | 45 passed in one run (the new specs were run separately, see the following rows) |
| Previously unstable scenarios repeated: presence "never reaches the document..." and the More actions menu, 3 consecutive runs each | 3 of 3 and 3 of 3 |
| Arrange + double-click scenario, 10 consecutive runs, one strict click, no retry loop | 10 of 10 |
| `session-refresh.spec.js` (new, 3 scenarios, see below) | 3 of 3 |
| `screenshots.spec.js` (regenerates the old documentation screenshots; the generated files were discarded) | passed |
| New specs against the PRODUCTION build (`E2E_PRODUCTION=1`) | responsive-ui 8 of 8, ui-polish 12 of 12 after one test expectation was widened (an aborted `POST /api/auth/refresh`, see below) |
| Not run in this phase | benchmarks, the hosted-database suites, anything against Render, TiDB or Gemini |
`git diff --check` clean; secret scan of the changed files: no hits.

**The Arrange test race (root cause).** A click that arrives less than Konva's 400 ms double-click window after the previous click can be interpreted as a double-click on the note and open the editor instead of selecting it. The test's setup (create note, type, Escape, click) could trigger that in roughly 1 of 6 runs with the old and the new application code alike (a probe against the stashed pre-fix client failed 3 of 16 runs). It is therefore a test-setup race, not a Phase 9I regression. An earlier retry loop was replaced by a wait for the named Konva window followed by one strict click and a strict assertion that the toolbar appears; all assertions of the scenario are unchanged.

**Session refresh investigation (`tests/e2e/specs/session-refresh.spec.js`).** Scenarios: five reloads in a row after sign-in then waiting 11 s; six rapid dashboard/board navigations then returning after 11 s; a refresh held in flight after the server rotated the token, the page left, and the board reopened after 11 s. In every scenario the user stayed signed in and the final application state (board open, connected) was correct; no refresh was rejected. Limitation: the third scenario cannot make the browser lose the rotated cookie deterministically (Playwright stores the response cookie), so the exact window described below remains **theoretical, not reproduced**. The 10 s grace period was not changed.

**Browser zoom:** 125, 150 and 200 % are only covered indirectly, through the 1024, 853 and 640 px layouts those zoom levels produce at a 1280 px window; real browser zoom was **not** verified.

**Observation, not changed (needs an owner decision):** in the production build a quick page change can abort the session refresh (`POST /api/auth/refresh`). The server rotates the refresh token on every refresh and tolerates the previous one for 10 seconds; presenting it later revokes the session (`session_reused`). So if a refresh is cancelled after the server rotated the token but before the browser stored the new cookie, and the user comes back after more than 10 seconds, they would be signed out. The window is a few tens of milliseconds and was not reproduced as a sign-out here; widening the grace period would be a security-policy change, so nothing was altered.

**Remaining gaps:** all production retests (the whole of 9H's list) are pending; the blocked scenarios of the QA agent (paste, simultaneous users, offline, live role changes, real Gemini, production restart) are only covered by the existing local automated suites; documentation screenshots of earlier phases still show the old header.

## Phase 9J.2: production sign-out after rapid navigation (NEW-01), Share caret (BUG-05A), 502 review (historical: written when these were local commits; the application was redeployed later, see Phases 9K to 12A)
**Evidence from the independent production regression after the Phase 9I deployment (commit 7bae947), as reported to the owner:** 79 scenarios identified, 71 executed, 69 passed, 2 failed, 6 blocked, 2 not run. BUG-01 to BUG-04 and BUG-05B were verified fixed in production. Two failures remained: NEW-01 (an unexpected sign-out) and BUG-05A (a second caret in the Share selects). A 502 page was also seen after the run; it is under separate investigation and is not attributed to this application.

**NEW-01 root cause (reproduced locally, deterministic).** `POST /api/auth/refresh` rotates the refresh token when the SERVER processes it. If the browser leaves the page before the response arrives (a reload or navigation during the startup refresh), the request is cancelled, the new cookie is never stored and the browser keeps the old token. The old token is still accepted for the 10 s grace period, but a grace answer never carries a new cookie, so nothing re-syncs. When the user returns later than 10 s, the old token is a replay and the server revokes the whole session (`session_reused`); the app redirects to `/login`. This is case B of the investigation (processed on the server, result never received). Cases A (cancelled before the server processed it: harmless, the cookie is unchanged), C (overlapping refreshes: handled by the grace period; five concurrent requests with one cookie all succeed and exactly one rotates), D, E, F (expired, logged out, revoked: always 401, correct) and G (network interruption: the cookie is untouched) were checked and behave correctly.
Reproduction: the browser test lets the request reach the server (which rotates), delays the answer, navigates the page away so the browser never receives it, waits 15 s and returns. Result before the fix: redirected to `/login` in 3 of 3 runs. A second reproduction (answer dropped entirely) gives the same result. The earlier Phase 9I test could not show this because Playwright's own request stored the rotated cookie; the new harness uses a separate cookie jar.

**Fix (client only).** (1) The refresh request is sent with `fetch(..., { keepalive: true })` (only that request; mutations, AI, persistence, comments, logout, the Authorization header, cookie flags and the CSRF header are untouched), so leaving the page no longer cancels it and the browser always stores the rotated cookie. (2) While testing the logout interplay a second, smaller defect was reproduced: a refresh the server had processed before a logout, whose answer arrived after it, set the in-memory session back to "authenticated" for a moment (the server session was already revoked, so the token was refused at the next call). The auth store now counts sign-ins and sign-outs (`epoch`); a refresh is applied only if it started under the current count, and a refusal that belongs to an older session no longer signs out a newer one. Server rotation, the 10 s grace period, replay revocation, logout, cookie flags (HttpOnly, Secure, SameSite, path), the CSRF guard, token lifetimes and the API contract are unchanged; no retry was added.
**Results.** Interrupted refresh then a return after 15 s: before the fix 0 of 3 stayed signed in, after it 3 of 3 (development server) and 10 of 10 session tests in the local production build. The late-answer-after-logout test saw `["authenticated"]` before change (2) and sees no "authenticated" state after it. Coverage: single, three rapid and repeated reloads, repeated dashboard/board navigation, returns after 15 s and 30 s, two tabs refreshing together, refresh in flight then logout (same page and other tab), a delayed refresh with a pre-logout cookie (401), logout then reload, logout in one tab then use in another, an expired and a revoked session (integration tests), a temporary network failure (one attempt, no loop), offline then online, no refresh storm, identity unchanged, an unrelated user's session unaffected, replay protection (existing tests).
**Accepted residual risk (owner decision: option 3).** A refresh answer that is genuinely lost on the network (a connection that drops after the server processed the request), or a browser that ignores `keepalive`, can still leave the browser with the old cookie; returning after more than 10 s then ends the session. The grace period, rotation and replay protection were deliberately not changed. Independent production verification of the fix is pending; it has not been deployed. Alternatives that were not chosen: a wider grace period, or re-rotating when the previous token arrives inside the grace window (it hands a refresh token to the holder of a just-replaced token).

**The AI pipeline failures seen in the full Vitest run (investigated, cause found, fixed in the test infrastructure).** Two full runs each failed one `ai-pipeline.test.js` test with "timed out after 10000 ms waiting for job ... to finish" (first: "never restores a field a person changed later, and never recreates an object a person deleted", waiting for the cluster job; second: "never exceeds the per-minute budget...", waiting for the job after the quota window opened). The same file passed 36 of 36 twice on its own. After adding diagnostics to the wait helper (message only; timeout and assertions unchanged) the second failure reported the job as `running`, stage `generating`, attempts 1, with a lease of exactly 120 s after it became due. The test engines use a 3 s lease, 120 s is the default of a real worker, so a different worker had claimed the job. Cause: `tests/integration/production-stack.test.js` starts the real production launcher, which runs a real AI worker against `mirro_test_db`; the AI job queue is global and that worker claims any queued job, including those of `ai-pipeline`, and cannot reach their realtime service, so they stall. Every other file that runs a worker takes `lockAiTests`; this one did not, so the overlap depended on vitest's file scheduling. The file now takes the same lock (no timeout, assertion or test was changed). Result after the change: two consecutive full runs, 59 files, 778 tests, all passed. No production execution path is affected: it was test-queue contention between two test files; the production worker only ever sees its own database.

**BUG-05A (Share select caret): not reproducible.** In the production build, at 1366x768, 1024x768, 862x722, 390x844, 360x800 and 320x568, each select has `appearance: none`, no background image, no `::before`/`::after` generated content, exactly one SVG indicator that lies inside the control and is vertically centred, a 40 px height and an unclipped value. The screenshots show a single chevron on the same line as the value. A native select's open list is drawn by the browser outside the page and is not part of the control, so a screenshot taken while it is open, or an accessibility-tree listing, may look like a second indicator; this is a hypothesis, not a finding. No code was changed; a regression test now asserts the properties above (`ui-polish.spec.js`, last test).

**BUG-06:** no change. Aborted requests during rapid navigation are browser cancellations; the owner's production tests confirmed no lost or duplicated change.

**502 (read-only source review; no change made; cause unknown).** Points that could produce a 502 or restart and that Render's data can confirm or exclude: (1) `npm start` runs three processes and stops all of them if any one exits; a crash or out-of-memory kill of the worker or realtime process therefore restarts the whole service (memory limit of the free plan is 512 MB for three Node processes); (2) `/api/health` returns 503 when the database probe fails (3 s timeout) and Render's health check uses it, so a slow hosted-database moment during a check can count as a failed check; (3) the free plan spins down after idle time and answers 502/503 while it wakes up; (4) a deploy or restart in progress. Logs and metrics to collect for the 502 time window: the service Events page (deploy, restart reason such as "out of memory" or "health check failed"), the log lines `[start-all] <service> exited`, `unhandled rejection`, database connection errors and `/api/health` 503 responses, the memory and CPU graphs, the instance start time (uptime in `/api/health`) against the 502 time, and the time since the last request (spin-down). Nothing in the source proves any of these; no hosting setting was changed.

## Phase 9K.1: investigation of the three failures of the first production browser run
The owner-run production run of the Phase 9K harness (136 checks) produced 133 passes and three failures: C19, P23 and F23. Evidence: the owner's local archive of that run (report, results, log and screenshots; kept unchanged and outside the repository). Classification, each with its basis:

| Check | Classification | Basis |
|---|---|---|
| C19 same-property concurrent text edit | **Confirmed test-harness defect** | The collaborative text type (Y.Text) merges two concurrent whole-text replacements character by character, so the result can contain neither complete edit. Production showed `-wins?-99284A9-wins?-992849`; the same merge was reproduced locally at 0, 25, 50 and 100 ms one-way latency (for example `dit-dB6ba78-edit-d6ba78`). In every case the server, both browsers and the text after a refresh were identical, so convergence held. The assertion required a complete edit to survive, which the data model does not promise. It now requires identical text everywhere, made only of the edits' characters, unchanged after a refresh, and records the diagnostics. |
| P23 live access revocation | **Unresolved root cause; one confirmed application gap fixed** | Production screenshot: the removed member's page stayed on the board with the realtime badge on "Connecting" and the comments panel saying "You no longer have access to these comments" (HTTP 403). Locally, revocation closes the socket with 4403 and the page is blocked within 0.3 s (also at 200 and 400 ms round trip), so the production symptom was not reproduced, and the production evidence does not show why the realtime path never reached the "forbidden" state. What is confirmed: the REST side knew access was gone while the page kept offering the board. The page now treats a 403 from the board's comments as loss of access and shows the blocked screen (`BoardWorkspace.jsx`), proven by a test that makes the WebSocket fail (it failed before the change, passes after). The rule is scoped: only an HTTP 403 answer about the board that is currently open counts (network errors and 5xx answers are "unreachable", never "forbidden"), and a late answer about a previously opened board is ignored (`useComments` now records the board of each answer and cancels the old board's request when the board changes). A test checks that a revoked board never blocks a different board opened afterwards in the same page; it also passes without the board check, because the page currently remounts per board, so that check is defence in depth rather than a proven fix. Server enforcement is unchanged. No exposure was observed: REST reads and writes of the removed member were denied (HTTP 403) in production (P24), and the member's realtime connection was not in the ready state (no presence of other users). That the removed member received no live updates through the socket was not measured in production; the focused run now measures it. |
| F23 repeated offline/online cycles | **Unresolved root cause** | Production screenshot of the offline user: "Some of your changes could not be saved (59 edits): your permission changed or the changes were not valid ... kept on this device", and the three cycle notes missing on the server and on the refreshed board. That banner is the client's reaction to a `denied` message from the realtime service. The data was rejected, never acknowledged, so no acknowledged edit was lost; the rejected edits stayed on the device. The scenario passed locally at 0, 200 and 400 ms round trip (3 cycles, 5 rapid cycles) with no rejection; the realtime log has no rejection entries locally. Which rule produced the denial (a role re-check that failed, an update that did not integrate, or a validation) cannot be told from the screenshot. The harness now records the control messages (`denied` with reason and detail, `error`, `role`, close) and per-cycle state, so the next production run names the cause. |

**Render logs that would settle P23 and F23 (for the time window of the run):** the realtime lines `could not re-verify a connection, closing it`, `ws auth rejected`, `ws auth error`, `rejected a document update before applying it`, `rejected a malformed document update`, `rejected an update that would create invalid objects`, and the API lines for the member removal and the notifier call; plus database errors or timeouts at that time.

**Local test environment note:** one browser tab crash occurred once during a 400 ms-latency run while the local database had stopped; three later runs at that latency passed. It is recorded as an unexplained environment event.

**Harness changes** (the external QA harness, kept outside the repository): `-Only focused` (11 checks, 2 new accounts, 3 boards) for C19, F23 and P23 with diagnostics, a latency proxy for local reproductions, WebSocket control-message capture, merge-aware C19, per-cycle F23 and a timeline for P23 in the full stages. Local result: full 136 of 136, focused 11 of 11 (also at 100 ms and 200 ms one way).

**Application change:** `client/src/components/board/BoardWorkspace.jsx` (blocked screen on a 403 for the board's comments), the board scoping in `client/src/comments/useComments.js`, and the new browser test `tests/e2e/specs/access-revocation.spec.js` (3 tests). Local checks: 778 Vitest passed (59 files), 43 browser tests of the affected specs passed, lint and build clean. Not deployed.

## Phase 9K.2: offline notes refused after a reconnect in production (F23) (committed as f3a2ee3; verified in production 9 of 9)
**Evidence.** Two owner-run production runs failed F23 (59 and later 15, then 90 rejected edits). The focused run recorded the control messages: after each reconnect the realtime service answered with `denied: reason=invalid, detail=awareness_foreign_client_id` about 100 ms after `ready`. The Render logs of the same run show the old owner connection still open (closed with 1006 only about 5 s after the browser went offline) while the new connection of the same person had already reached `ready`.

**Root cause (reproduced deterministically).** A browser keeps its presence client id across reconnects. When the network drops without the server noticing (a half-open socket behind a proxy; Playwright's offline mode does the same through the hosting proxy), the old connection still owns that id on the server. The new connection's first presence frame was therefore refused as a "foreign client id". That refusal arrived as a generic `denied: invalid` without an update number, which the browser treats as "the server refused my whole offline state": every pending edit was marked rejected, the board was reset from the server, the banner appeared, and because nothing was pending any more the pill read "Saved". Local runs never showed it because a local close is noticed at once. Reproduction: a browser-side WebSocket route that drops only the page's side and leaves the server side open; before the fix the offline notes never arrived (banner with 45 rejected edits, pill "Saved"), after it they do.

**Fixes.** (1) `realtime/src/ws/awarenessGuard.js`, `ws/connection.js` and `rooms/room.js`: the SAME authenticated person's NEWER connection takes over a presence id still held by their own stale connection. Another person's id can never be taken, and an older connection can never reclaim an id the newer one holds (a delayed frame from the stale socket is refused as `awareness_stale_connection`); closing the stale socket does not remove the new connection's presence. Two tabs of one person have different ids and are unaffected. Covered by unit tests and by real-socket tests in `tests/integration/presence.test.js`. (2) `client/src/realtime/MirroProvider.js`: ONLY a refusal whose detail starts with `awareness_` (produced solely by the presence handler) is excluded from document rejection; document validation failures, `read_only` refusals and every other `invalid` detail are handled exactly as before (existing provider and offline tests cover them). (3) `client/src/realtime/statusModel.js`: when edits were refused and nothing is pending, the save pill reads "Not saved" (with the count), never "Saved"; read-only roles keep "Read-only". (4) `room.js`: every refused client message is now logged with its reason code, connection id, user id, board id and update number only (no tokens, cookies, document content or payloads). No validation, permission, acknowledgement or durability rule changed; rejected edits are still kept on the device and the banner still appears for real refusals (a test covers a demoted editor).

**Before and after.** New browser tests `tests/e2e/specs/reconnect-presence.spec.js` (5): all failed before the fixes (4 of 4 that apply; the fifth tests a legitimate refusal), all pass after. Also: awareness-guard and status-model unit tests; offline-focused harness stage passes at 0 and 200 ms round trip on the production build. Local regression: 788 Vitest, affected browser specs (offline, presence, collab, roles-editing, access-revocation, responsive-ui, history) pass.

**Open points.** The production confirmation of the fix needs a deployment and the focused retest (`-Only offline-focused`). The same-user takeover assumes presence ids are unique per browser document; two tabs have different ids and are not affected.

**Production verification (owner-run, 26 December 2026, deployed commit `f3a2ee3`, run `5bf16b`):** the offline-only diagnostic stage passed 9 of 9 on the live deployment: three offline/online cycles, five rapid interruptions, ten bounded interruptions, several pending edits to one note while offline, a partner editing meanwhile, no denied message and no rejection banner, the save pill never showing "Saved" while a note was missing from the server, and identical final state in both browsers and on the server after a refresh. The earlier F23 failures (runs of the preceding commits) are therefore resolved in production for this scenario. Remaining caveat: this run used two accounts and one board; it does not by itself cover a many-user outage.

## Phase 9N: production results of the evaluation, ten-editor and performance runs (owner-run, commit `f3a2ee3`; the performance run FAILED its time target, see Phase 9N.1)
- **Evaluation API:** 30 of 30 checks passed on the live deployment (exact contract, four roles, six object types, isolation, REST and browser agree, persistence).
- **Eleven simultaneous users (one owner and ten editors):** 18 of 18 passed (presence, cursors, concurrent creation and movement, per-user undo and redo, a same-note conflict, two editors offline and back, refresh).
- **2,000-object performance:** 12 of 15 passed. The three failures were the mandatory time target: with an empty browser cache the board was synchronised, drawn and interactive in 2291 to 2632 ms (median about 2.38 s), above the required 2 s. Pan and zoom frames were smooth (16.7 ms average, no long tasks); warm loads took about 1.6 s.
- **Offline-focused run (Phase 9K.2 fix):** 9 of 9 passed in production.

## Phase 9N.1: 2,000-object load time (local work, then one production run; committed as 48f4278)
**Method.** A seeded 2,000-object evaluation board is opened by five or more fresh browser contexts (empty cache, empty local storage) through a local latency proxy; the stack is the production build with the database behind a latency proxy (54 ms round trip, pool of 3 as on the host). Times are from navigation start to "all objects in the browser, canvas drawn, connected and saved". The proxy settings (100 ms round trip, 16 Mbit/s) were chosen so that the structure of the production waterfall is reproduced; they run about 20 % slower than the production numbers, so the local figures are a conservative stand-in, not a prediction.

**Waterfall of the starting point (measured locally; the production run showed the same shape: page mounted at 1.07 s, WebSocket ready at 1.65 s, synchronised at 2.3 s):** one serial chain: HTML, then about 1.06 MB of JavaScript and CSS (uncompressed), then `/api/config`, `/api/auth/me` and the board request one after another, then the 469 KB board code chunk, then WebSocket connect, authentication (several database round trips), the room, and the two-step synchronisation. Comments, AI jobs, notifications and the "visited" request started together with the synchronisation and competed with it for the server and its three database connections.

**Changes (all local, none deployed):**
1. `server/src/lib/staticCompression.js`: Brotli/gzip for the client files (1,036 KB to about 296 KB on the wire), compressed once in the background after start and cached.
2. `client/src/main.jsx`: the board code chunk starts loading at once on a board address instead of after sign-in and the board request.
3. `client/src/lib/evalBootstrap.js`, `boardPrefetch.js`, `BoardPage.jsx`: the configuration and identity requests run together, and the board metadata request starts with them (BoardPage uses it once, otherwise asks normally; the server still decides access).
4. `client/src/realtime/earlySocket.js` and `MirroProvider.js`: the WebSocket (connect, token as the first message, server authentication and room) starts as soon as the sign-in is known and the provider adopts it when the board opens; any mismatch (board, token, closed, age) falls back to the normal connection.
5. `BoardWorkspace.jsx`, `NotificationBell.jsx`, `BoardPage.jsx`: comments, AI jobs, notifications and the "visited" request start after the board is synchronised (or after 5 s).
6. `realtime/src/ws/authenticate.js`, `server.js`: the board lookup runs together with the user or session check, and the restore generation is read while the room is acquired (never more than two statements at once, because the pool keeps two idle connections).
7. `realtime/src/persistence/loader.js`, `store.js`: loading a room reads the newest snapshot only (an older one only if the newer cannot be decoded; the fallback rule, the retained log rows and the failure on an unreadable history are unchanged), skips the extra query that confirmed the last batch (a batch shorter than the page size is the last), and reads the highest sequence number in parallel.
8. `client/src/stores/authStore.js`: ending the session also closes an unadopted early socket.
No pool setting, protocol message, permission rule, acknowledgement rule or evaluation contract changed.

**Safety review before the commit.** Compression: Brotli/gzip negotiation honours `q=0`, answers `Vary`, `ETag` (per coding), `Last-Modified` and 304, serves nothing below `/api` or `/internal`, refuses paths outside the client folder, and keeps at most 24 MB of compressed copies (least recently used evicted, a changed file replaces its old copy). Early socket: the token is only ever the first message; the server authenticates and authorises it exactly as for any connection (existing tests for forged, expired, revoked, removed, demoted and wrong-board credentials still pass); it is adopted only for the same board, token and address, otherwise closed; ending the session closes it. Loader: unit tests with a database stand-in cover every row at batch edges, fallback to the previous snapshot plus its log, failure when no snapshot is readable or rows are missing, and the watermark rules.

**Measurement method (identical before and after).** Both sides were measured with the same tool and the same in-page timer: a fresh browser context for every run (empty HTTP cache and storage), the same board, the same latency profile. A run ends ("interactive") only when ALL of these hold: the page reports synchronised with exactly 2,000 objects, the canvas has drawn content (at least 5 % of a 24-point sample grid shows ink; the sampling starts only after the objects are available), the connection indicator says connected and the save indicator says saved. An incomplete canvas is never counted as loaded. The four situations below are kept apart because they are different things; all four use a fresh browser cache.

| Situation (fresh browser cache each time) | Before | After |
|---|---|---|
| Server running, board room already loaded in memory (the headline figure; 24 runs per side) | 2.83 to 2.87 s median | 1.73 to 1.80 s median (range 1.71 to 1.90 s) |
| Server running, room NOT loaded (board idle longer than the room idle time; test setting 10 s) | not measured | about 2.0 to 2.2 s (5 runs) |
| Fresh server process, first load ever (room and code paths cold) | about 3.6 to 4.5 s (first load after each start, 2 starts) | about 2.8 to 2.95 s (first load after each of 6 starts) |
| Transfer of scripts and styles | 1,036 KB | 296 KB |

The room-not-loaded and fresh-process cases are still near or above 2 s locally; they depend on how fast the hosted database returns the board (about 475 ms for the snapshot and rows in the calibrated setup). The headline figure applies when the room is loaded, which is the situation of the five loads of one performance run after the first one. This paragraph describes the LOCAL measurements. The production result is at the end of this section.

**Not changed (and why):** the two-step handshake still waits for the server's `synced` message after the document arrives (one more round trip); changing that would alter the "Saved means saved" ordering and is not worth the risk. The initial state is encoded for every join (about 30 to 120 ms of server CPU locally). `DB_POOL_SIZE` and idle settings are untouched.

### Production verification of Phase 9N.1 (owner-run, commit `48f4278`, run ed8734)
All 15 performance checks passed (0 failed, 0 blocked, 0 not run). The evaluation API (30/30), the eleven-user run (18/18) and the offline-focused run (9/9) were verified in production at the earlier commit `f3a2ee3` and were not repeated at `48f4278`.

| Empty browser cache, 2,000 objects, 5 fresh contexts | Before (run 675e0d, `f3a2ee3`) | After (run ed8734, `48f4278`) |
|---|---|---|
| Document synchronised, ms | 2403, 2381, 2291, 2627, 2280 (median 2381) | 4350, 1733, 1990, 1745, 1916 (median 1916) |
| First meaningful canvas and interactive, ms | 2402, 2386, 2291, 2632, 2288 (median 2386) | 4357, 1743, 1995, 1756, 1920 (median 1920) |
| Worst sample, ms | 2632 | 4357 |
| WebSocket ready, ms | 1717, 1659, 1617, 1905, 1630 | 3676, 1057, 1285, 1070, 1234 |
| Page mounted (canvas element present), ms | 1059 to 1086 (runs 1 to 3) | 878 to 1693 (runs 1 to 3; run 1: 1693) |
| Pan average frame / zoom average frame | 16.7 / 16.9 ms, no long tasks | 16.7 / 16.8 ms, no long tasks |
| Warm load (IndexedDB copy), not evidence for the requirement | 1628, 1593 ms | 973, 959 ms |

Reading the result honestly: the assignment says a 2,000-object board must load in under two seconds; it does not mention a median (the median-of-five rule is this project's own harness criterion, which passed: 1.92 s against 2 s; about 2.4 s before, an improvement of about 0.47 s). **Four of five samples were under 2 s; the worst was 4.357 s, so one load in five did not meet the requirement.** The margin is small. Four of five samples were between 1.73 s and 1.99 s, the second slowest being 5 ms under the limit; the first load took 4.36 s, with WebSocket ready at 3.68 s, which is not explained by this data (it was the first browser load right after seeding 2,000 objects and the first read; a cold CDN or edge path, a cold instance cache or the post-seeding database activity are hypotheses, not findings). A median over five hides that outlier, and the outlier is exactly what the plain reading of the requirement would count.

Situations, kept separate: **empty browser cache with the board's room already loaded on the server** (this run: seeding and the REST read had just loaded it) is what these numbers measure. **Cold room** (board idle on the server for longer than the room idle time) and **Render cold start** (sleeping or restarted instance) were **not measured in production**; locally they were slower (see above), so they should be expected to exceed 2 s on a hosted database. The saved-session retest for a cold room (`-ReuseSession` after at least five minutes idle) has not been run.

## Phase 9O: AI facilitator in a multi-user session (verified in production)
An owner-run harness stage (`aicollab`, outside the repository) drives two isolated browser contexts (owner and editor) plus a viewer and a commenter against a board: cluster, diagram and summary visible to both participants and the server, AI undo and redo synchronised, persistence after a refresh, an unrelated human edit preserved, and permission refusals (HTTP 403, no job created). It passed 14 of 14 locally against the deterministic mock provider. It was later run by the owner in production (see below). In production it sends 3 model requests when nothing fails (cluster, diagram, summary) and at most 9 with the product's own retries; it refuses to start without an explicit live-AI switch.

**Production verification (owner-run, run be9c1a, 76 s):** 14 of 14 passed, 0 failed, 0 blocked, 0 not run, with live Gemini: cluster, diagram and summary visible to both participants and the server, AI undo and redo synchronised, persistence after a refresh, the unrelated human note preserved, viewer and commenter refused (403) with no job created, no console errors. This verifies the AI facilitator for a two-user session on the deployed build; it is not a load or quota test.

## Phase 10: voice to sticky notes (bonus)
Added a microphone button for owners and editors and a compact voice panel (`client/src/voice/`, reference `docs/VOICE_NOTES.md`). It uses the browser's SpeechRecognition (`webkitSpeechRecognition` in Chrome and Edge, prefixed in Safari, absent in Firefox), with feature detection and an explanation where it is missing. States: Ready, requesting permission, listening with live interim words, editable transcript, creating, success, and error (denied, no microphone, no speech, network, language, unavailable, unsupported). Recognition only starts after a click, handles one utterance and is never restarted by the code; interim results never create anything; one confirmed transcript creates exactly one sticky at the centre of the visible canvas through the existing `createSticky` operation (which gained an optional `text`), so undo, redo, realtime sharing, the offline outbox and server permission checks are unchanged. Cancel, Escape, closing, leaving the board, signing out or losing the edit role abort the recognition and ignore late callbacks. No server, schema, protocol, worker, evaluation API, dependency or configuration change; audio is never stored or sent by Mirro, and the panel says the browser vendor may receive it.

**Automated tests (simulated recognition only; no real microphone or speech service):** `tests/unit/voice-capture.test.js` (22) and `tests/e2e/specs/voice.spec.js` (10, desktop and phone layouts, roles, exactly-once, pan and zoom placement, undo and redo, persistence, a second participant, cancel, late callbacks, errors, limits, unsupported browser, role downgrade). Full Vitest 852 passed (64 files); related browser specs (canvas, editing, roles, responsive UI, UI polish, selection, collaboration, history, frames, evaluation, offline, voice) 99 passed. **Not verified:** real microphone and real recognition in Chrome, Edge or Safari: use the manual checklist in `docs/VOICE_NOTES.md` after deployment.

## Phase 11A: export to PNG, SVG and PDF (assignment G1; at the time of writing committed locally and not deployed, deployed later: see Phase 12A)
Added an **Export** entry (an icon at the bottom of the left toolbar at every size, the header on screens of 1536 px and up, the More menu on phones; the header button is not shown at 1280 px because the six-people header-fit test showed it would overflow) and a dialog: PNG, SVG or PDF; entire board or selected objects; standard or high resolution for PNG and PDF; loading, success and error feedback; Cancel aborts a running export. Everything is generated in the browser from the board's render data (`client/src/export/`), read-only: no document write, no undo entry, no viewport or selection change, no request. The SVG is a genuine vector document (real escaped text with word wrap, colours, frames with titles, connectors with arrowheads, layering as on the canvas); PNG and PDF are rasterised from it. The PDF is a one-page A4 (landscape or portrait to fit, margins, aspect ratio kept) around a JPEG, written by a 60-line writer: **no dependency was added**. PNG and PDF are limited to 8,192 px per side and 16 million pixels; larger exports are scaled down and reported, hopeless ones refused (SVG has no pixel limit). The export code is lazy (measured in the Phase 11A build: dialog chunk 17.7 kB, 7.4 kB gzip; the Phase 11B build splits it into ExportDialog 11.8 kB plus a shared svgBuilder 6.0 kB, 17.8 kB and 7.7 kB gzip together); the board chunk grew from 494.7 kB (152.6 kB gzip) before Phase 11A to 496.3 kB (153.1 kB gzip) with export, and to 497.8 kB (153.3 kB gzip) with templates (final build), the entry chunk by 0.03 kB. Start-up time was not re-measured, so no claim is made about it. Reference and limits: `docs/CANVAS.md` section 15.

**Automated tests:** `tests/unit/export-svg.test.js` and `export-pdf-raster.test.js` (22: escaping, hostile colours and text, wrapping, bounds with negative coordinates, layering, 2,000 objects, frame and connector selection against a real `BoardView`, PDF xref offsets, page layout, raster limits, file names) and `tests/e2e/specs/export.spec.js` (10: real downloads whose bytes are decoded and sampled pixel by pixel against the objects' colours and positions, SVG parsed by the browser's XML parser, the PDF's embedded picture decoded, selection scope, empty board, cancellation, a 2,000-object board, viewer access and removal, an export finishing after access was revoked produces no download, phone layout and lazy loading). Sample files were produced from a synthetic board and inspected by eye (PNG against the live canvas, SVG and PDF opened in the browser's viewers). **Not verified at that time:** production (see Phase 12A for the later acceptance result), and other browsers' rendering of the SVG fonts. Templates were implemented in Phase 11B.

## Phase 11B: templates (assignment G1; at the time of writing committed locally and not deployed, deployed later: see Phase 12A)
Added a Templates gallery with the two required templates, **Retrospective** (17 objects: title, hint, three coloured frames "What went well?", "What could improve?" and "Action items", twelve example notes) and **User Journey Map** (35 objects: title, hint, five stage rectangles Discovery to Retention joined by four attached connectors, four lanes "User actions", "Thoughts and feelings", "Pain points" and "Opportunities" with twenty example notes). They are plain data in `client/src/templates/` and are inserted as ordinary editable objects (frames with children by `parentId`, notes, rectangles, text, connectors) in one Yjs transaction with one local origin: one undo step, one update for other participants, persistence and the offline outbox as for any edit. Placement uses free space (visible centre, else right of the content, else below) and never overlaps existing objects; only owners and editors see the entry (toolbar, header from 1536 px, More menu on phones); the gallery is a lazy chunk (TemplatePicker 7.9 kB, 3.7 kB gzip, reusing the shared svgBuilder chunk); the final-build figures for the board chunk are given in the Phase 11A section above and in `docs/CANVAS.md` section 15 (start-up time not re-measured). No backend, schema, protocol, worker or dependency change. Reference: `docs/CANVAS.md` section 16.

**Automated tests:** `tests/unit/templates.test.js` (14: valid object fields, unique keys, children inside their frames, no overlaps or clipped text under a deliberately wide font estimate, required titles and counts, one transaction and one update, new ids, wired parents and connectors, repeated insertion, existing work untouched and not overlapped, free-space search) and `tests/e2e/specs/templates.spec.js` (8: roles, gallery contents and cancel paths, 17 objects with double click, undo and redo as one step, another participant's view untouched, persistence, populated board and repeated insertion without overlap, other people's edits surviving an undo, keyboard editing with realtime propagation, pan and zoom placement, export of both templates to SVG, PNG and PDF, phone layout, role loss). Both inserted templates and their exported files were inspected by eye. **Not verified at that time:** production (see Phase 12A).

## Phase 12A: final submission readiness audit (2026-12-27)
* **Independent acceptance test ("Phase 12"), 2026-12-27, against the build the owner reported as commit `6766d90`:** 71 scenarios, 65 passed, 1 failed (BUG-05A, a cosmetic duplicate dropdown indicator on the Share button in the test browser), 5 blocked, 0 not run; 0 critical and 0 high-severity defects; verdict "go with minor issues". Blocked, not passed: downloaded SVG file inspection, real microphone recognition, Ctrl+V paste, simultaneous two-user template use, re-login after logout (to be verified manually by the owner).
* **Production acceptance of export and templates:** passed: Retrospective template, User Journey Map template, PNG at Standard and High resolution, PDF, and the start of an SVG download. **Blocked (not counted as passed):** inspection of the downloaded SVG file's content, because the testing sandbox could not open it.
* **Repository audit (read-only):** branch `main` equals `origin/main` at `6766d90`; no tracked `.env`, key, certificate or `.cnf` files; `.env` and `CLAUDE.md` are ignored; `.env.example` holds placeholders only; the live secret values from the local `.env` do not occur in any tracked file or in any commit of the history (checked by value, counts only); pattern scans of the tracked files and of the full history found no API keys, tokens, private keys or credentialed connection strings. Machine-specific absolute paths were removed from the README and docs (they remain only in the local helper scripts under `scripts/mysql/`). No history was rewritten.
* **Documentation:** the README now has the live URL, a verification-evidence table by run, date and deployed commit, screenshots of export, templates and voice, and the corrected performance disclosure; `docs/WALKTHROUGH.md` was added (architecture explained from the source, demonstration plans, 30 interview questions).
