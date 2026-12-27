# Requirements audit (Phase 9A)

Audit date: 2026-12-24. Every row was checked against the code and the tests, not against documentation alone. "Evidence" names tests that exist and that passed in the final run of Phase 9A (see `docs/PROGRESS.md`). Evidence levels: **A** automated test, **M** manual or screenshot, **I** inferred from the implementation, **U** unverified. The detailed per-requirement sections below are the Phase 9A text; where a later phase changed a status, the line says so and the current-status block that follows is authoritative. Local measurements say nothing about a deployed system by themselves; the production evidence recorded since is listed in the current-status block.

**Current status (2026-12-27).** M1 to M6 are complete. The application is deployed (Render, TiDB Cloud) and these were verified there by the owner: evaluation API 30 of 30 (run 43ac2f); eleven simultaneous authenticated browser contexts (one owner, ten editors) 18 of 18 (run 83b381); offline reconnect regression 9 of 9 (run 5bf16b); 2,000-object performance 15 of 15 harness checks (run ed8734): four of five empty-cache loads under two seconds, median 1.920 s, worst 4.357 s (an earlier run, 675e0d, had a median of 2.38 s and failed); live Gemini two-user collaboration 14 of 14 (run be9c1a: cluster, diagram, summary, undo, redo, permissions, persistence, human edits preserved). Cold-room and cold-start load times were not measured in production. An independent acceptance test of the whole application ("Phase 12", 2026-12-27, commit `6766d90` as reported by the owner) ran 71 scenarios: 65 passed, 1 failed (cosmetic: a duplicate dropdown indicator on the Share button in one test browser), 5 were blocked and are **not** counted as passed (SVG file inspection, real microphone recognition, Ctrl+V paste, simultaneous two-user template use, re-login after logout); no critical or high-severity defects. The owner will verify the blocked scenarios manually. **G1:** export to PNG, SVG and PDF (Phase 11A) and the Retrospective and User Journey Map templates (Phase 11B) are implemented and deployed; in the production acceptance test both templates, PNG (Standard and High) and PDF passed and an SVG download started, while inspection of the downloaded SVG file's content was blocked by the testing sandbox (not counted as passed). **Bonus:** voice to sticky notes is implemented and a sticky was created through the voice panel on the deployed application, but the complete manual microphone checklist (`docs/VOICE_NOTES.md`) has not been executed; AI critique through comments and two-instance scaling are not implemented.

| ID | Status |
|---|---|
| M1 authentication, workspaces, boards, roles, share links | complete |
| M2 canvas and editing | complete |
| M3 realtime collaboration, presence, offline | complete (scale limits stated below) |
| M4 compaction, versions, restore, 2,000-object load | complete; load time measured in production on 2026-12-27: 4 of 5 empty-cache samples under 2 s, median 1.920 s, worst 4.357 s (see `docs/PROGRESS.md`, Phase 9N.1); cold-room and cold-start not measured |
| M5 comments, threads, mentions, notifications | complete |
| M6 Mirro AI | complete; a two-user live-Gemini session (cluster, diagram, summary, undo, redo, permissions, persistence) passed 14 of 14 in production (Phase 9O) |
| G1 PNG, SVG, PDF export and templates | implemented (Phase 11A and 11B) and deployed; production acceptance passed for both templates, PNG (Standard and High), PDF and the start of an SVG download; inspection of the downloaded SVG file's content was blocked by the testing sandbox (not counted as passed) |
| G2 smooth panning with 2,000 objects | complete locally |
| Bonus: voice to sticky notes | implemented (Phase 10); deployed and a sticky was created through the voice panel in Chrome; the full manual microphone checklist is not yet executed (`docs/VOICE_NOTES.md`) |
| Bonus: AI critique through comments, two-instance scaling | missing |

## M1 Authentication, workspaces, boards, server-enforced roles, share links
- **Implementation:** `server/src/routes/auth.js`, `workspaces.js`, `boards.js`, `share.js`; services in `server/src/services/`; role table `shared/src/roles`; access resolution `shared/src/access`; client `client/src/pages`, `components`, `stores/authStore.js`.
- **Tests:** `tests/integration/api-auth.test.js`, `api-workspaces-boards.test.js`, `api-sharing.test.js`, `realtime-auth.test.js`, `realtime-permission-hooks.test.js`, `tests/unit/permissions.test.js` (matrix fails if actions drift), `tests/e2e/specs/app.spec.js`, `roles-editing.spec.js`.
- **Evidence (A):** register, login, rotating refresh cookie, logout; role changes take effect on open WebSockets; viewer and commenter cannot write through any path; share links never grant owner and never downgrade; roles enforced in MySQL on every write (comments re-check on the transaction's own connection since Phase 9A).
- **Limitations:** access token in memory only, so a reload needs the refresh cookie (HttpOnly, `SameSite=Lax` by default). A cross-site deployment (static host on one site, API on another) would need `COOKIE_SAMESITE=none` plus `COOKIE_SECURE=true`, and some browsers block third-party cookies: **same-site or same-origin hosting is strongly preferred** (docs/DEPLOYMENT_FEASIBILITY.md).
- **Remaining work:** none functional.
- **Deployment dependencies:** HTTPS, `COOKIE_SECURE`, `CORS_ORIGIN`, `TRUST_PROXY` set for the host's proxy depth, `JWT_SECRET`.
- **Status:** complete.

## M2 Canvas: pan, zoom, sticky, rect, ellipse, text, connectors, frames, selection, move, resize, per-user undo
- **Implementation:** `client/src/canvas/` (`CanvasStage.jsx`, `ObjectNode.jsx`, `operations.js`, `geometry.js`, `culling.js`), `client/src/realtime/history.js`, `shared/src/doc`.
- **Tests:** `tests/unit/canvas-core.test.js`, `doc-ops.test.js`, `doc-phase4.test.js`, `frames.test.js`, `history.test.js`, `tests/integration/undo-sync.test.js`; e2e `canvas.spec.js`, `editing.spec.js`, `selection.spec.js`, `frames.spec.js`, `undo.spec.js`.
- **Evidence (A):** all six object types are created, moved, resized, restyled, grouped by frames and deleted with the real mouse and keyboard; undo and redo are per user and never undo someone else's edit.
- **Limitations:** a multi-selection cannot be resized as a group; standalone text keeps its stored height; connectors have no routing around objects (`docs/CANVAS.md` section 11).
- **Remaining work:** none required.
- **Deployment dependencies:** none beyond the client build.
- **Status:** complete.

## M3 Yjs sync, live cursors and names, 10 or more concurrent editors, six-browser collaboration, reconnect, offline merge
- **Implementation:** `realtime/src` (rooms, persistence, gateway), `client/src/realtime/MirroProvider.js` and the IndexedDB outbox, `client/src/presence/`.
- **Tests:** `tests/integration/realtime-sync.test.js` (12 concurrent WebSocket clients converge), `realtime-ws.test.js`, `realtime-lifecycle.test.js`, `realtime-persistence.test.js`, `mirro-provider.test.js`, `presence.test.js`; e2e `collab.spec.js` ("24. six independent sessions edit the same board concurrently and converge"), `presence.spec.js`, `offline.spec.js` (network loss, reload with unsent edits, hard realtime crash, demoted user's offline edits).
- **Evidence (A):** convergence with 12 protocol-level clients and six real browsers locally, and eleven independent authenticated browser contexts at the same time in production (run 83b381, 18 of 18); cursors and names in six browsers; offline edits merge on reconnect; acknowledgement only after the MySQL commit.
- **Limitations:** at the time of Phase 9A ten or more concurrent browsers had not been tested (historical); this is superseded by the production run with eleven simultaneous authenticated browser contexts (18 of 18, run 83b381). Locally, ten or more editors are covered at the protocol level (12 clients). Realtime runs as a single writer process per board (see "Realtime scaling" below). There is no global connection cap (only a per-socket message rate, a payload cap and an authentication timeout).
- **Remaining work:** none required (the 10-browser evidence now exists from production).
- **Deployment dependencies:** a host that keeps WebSockets open (proxy idle timeouts above the 25 s heartbeat), `CORS_ORIGIN` listing the real page origin (WebSocket Origin check), exactly one realtime instance.
- **Status:** complete (scale claim limited as stated).

## M4 Snapshot compaction, incremental persistence, version history, restore, 2,000 objects in under two seconds
- **Implementation:** `realtime/src/persistence`, `realtime/src/versions`, `server/src/services/versionService.js`, `client/src/history/`.
- **Tests:** `realtime-compaction.test.js`, `durability-phase7.test.js`, `versions-restore.test.js`, `provider-restore.test.js`; e2e `history.spec.js`, `culling.spec.js`, `benchmark.spec.js` (opt-in).
- **Evidence (A):** compaction on by default; restore is an ordinary update; crashes mid-compaction lose nothing; versions are independent copies. **Measured locally** (production build, headless Edge, software rendering): 2,000 objects load to interactive in 683 ms median of 3 (656 to 738 ms) in Phase 9A; 648 ms in Phase 5, 671 ms in Phase 7 (`docs/PERFORMANCE.md`).
- **Limitations:** the number is for a local machine with a local database; a hosted database, network latency and a slower CPU will add to it. This paragraph is the Phase 9A state. Since then the target was measured in production (2026-12-27): four of five empty-cache samples were under 2 s (1.73 to 1.99 s), the fifth took 4.357 s, the median was 1.92 s; the cold-room and cold-start cases were not measured. See `docs/PROGRESS.md`, Phase 9N.1.
- **Remaining work (updated):** the deployed system was measured on 2026-12-27 (see Status); cold-room and cold-start remain unmeasured.
- **Deployment dependencies:** a MySQL that accepts one snapshot row of about 0.5 MB (about 420 KB for 2,000 objects) and `max_allowed_packet` of at least a few MB (smoke check V3).
- **Status:** complete; production load time measured on 2026-12-27 (4 of 5 under 2 s, median 1.920 s, worst 4.357 s); cold-room and cold-start performance unverified.

## M5 Object comments, threads, mentions, notifications
- **Implementation:** `server/src/services/commentService.js`, `notificationService.js`, routes `comments.js`, `notifications.js`; `client/src/comments/`, `client/src/notifications/`; migration 0007.
- **Tests:** `tests/integration/api-comments.test.js` (28), `comments-authorization.test.js` (5), `tests/unit/comments.test.js`, e2e `comments.spec.js` (14), screenshots `phase8-screenshots.spec.js`; scenario map in `docs/COMMENTS_AND_NOTIFICATIONS.md` section 10.
- **Evidence (A):** see the scenario table; partial coverage is listed there (error state of the bell, marker behaviour under resize/frames/zoom, duplicate and paste, hidden-tab pause).
- **Limitations:** polling delivery (a few seconds of delay); a draft survives retries and panel changes but not a reload; a connector is commented through the panel button.
- **Remaining work:** none required.
- **Deployment dependencies:** none beyond the API and MySQL.
- **Status:** complete.

## M6 Mirro AI: cluster selected sticky notes, editable text-to-diagram, board summary with action items, asynchronous progress, collaborative undoable AI operations
- **Implementation:** `worker/src` (engine, Gemini provider, quota), `realtime/src/ai` (atomic apply, undo and redo), `server/src/routes/ai.js`, `client/src/ai/`, `shared/src/ai`.
- **Tests:** `tests/unit/ai-worker.test.js`, `history-ai.test.js`, `tests/integration/ai-pipeline.test.js`, `api-ai.test.js`, `durability-phase7.test.js`; e2e `ai.spec.js` (including six browsers converging after an AI operation and its undo). All with the deterministic test provider.
- **Evidence:** A for the pipeline, progress stages, atomic apply, undo and redo, quota and retry rules; four real Gemini requests were made in Phase 6 (live behaviour checked then, details in `docs/AI_FACILITATOR.md`).
- **Limitations:** the free tier limits (10 per minute and 400 per day by default) apply; output quality depends on the model; no real Gemini request was made in Phase 8 or 9A (historical); the deployed worker was then exercised with live Gemini in the Phase 9O production run (14 of 14); data sent to the free tier may be used by the provider.
- **Remaining work:** none required; the live check was done in Phase 9O (three model requests when nothing fails).
- **Deployment dependencies:** an always-on worker process, `GEMINI_API_KEY`, `GEMINI_MODEL`, region availability of the free tier.
- **Status:** complete; live two-user collaboration verified in production (run be9c1a, 14 of 14).

## G1 PNG, SVG, PDF export and templates
- **Export (Phase 11A, implemented):** `client/src/export/` (SVG builder, PNG and PDF from it, dialog), opened from the left toolbar, the board header on very wide screens, or the More menu on phones. Entire board or selected objects; all six object types; made entirely in the browser; the code is loaded only when the dialog opens. Details, limits and safeguards: `docs/CANVAS.md` section 15.
- **Tests:** `tests/unit/export-svg.test.js`, `export-pdf-raster.test.js`; e2e `export.spec.js` (real downloads decoded and sampled, 2,000-object board, selection, empty board, cancel, viewer access, phone layout).
- **Production acceptance (2026-12-27, independent test):** passed: Retrospective template, User Journey Map template, PNG at Standard and High resolution, PDF, and initiation of an SVG download. **Blocked, not passed:** inspection of the downloaded SVG file's content (the testing sandbox could not open it; the SVG output is covered by local tests that parse it). Limitation: PDF text is not selectable (the PDF holds a picture of the board; SVG is the vector format).
- **Templates (Phase 11B):** `client/src/templates/` (data, insertion, gallery); Retrospective (17 objects) and User Journey Map (35 objects) as native editable objects; Templates button in the left toolbar (editors and owners), the header on very wide screens and the More menu on phones. Tests: `tests/unit/templates.test.js`, e2e `templates.spec.js`. Details: `docs/CANVAS.md` section 16.
- **Status:** export and templates **implemented, deployed and accepted in production** (except the blocked SVG content inspection).

## G2 Smooth panning with 2,000 objects
- **Implementation:** viewport culling and level of detail (`client/src/canvas/culling.js`), layer split.
- **Tests / evidence (A, local):** `benchmark.spec.js` (opt-in): average pan frame 16.7 ms (the display limit) with 2,051 objects both normally (90 to 92 mounted) and zoomed out (all mounted); drag and resize 16.7 ms. Phase 9A numbers: `docs/PERFORMANCE.md` section 11.
- **Limitations:** headless software rendering at 60 Hz caps the metric; real hardware was not measured. In the production performance run (ed8734) panning averaged 16.7 ms and zooming 16.8 ms per frame with no long tasks (also display-limited).
- **Status:** complete locally; confirmed in the production run.

## Bonus items
| Item | Status | Notes |
|---|---|---|
| Voice to sticky notes | implemented (Phase 10); a sticky was created through the voice panel on the deployed application | microphone button for owners and editors, editable transcript, one undoable sticky per confirmed transcript; uses the browser's SpeechRecognition (Chrome, Edge, Safari prefixed; not Firefox). Automated tests use a simulated recognizer; the complete manual microphone checklist in `docs/VOICE_NOTES.md` has **not** been executed. |
| AI system design critique through comments | missing | comments exist (M5) and AI jobs exist (M6), so the pieces are present, the feature is not |
| Realtime scaling across two server instances | missing | the architecture is deliberately single-writer per board (one authoritative Y.Doc in one process, fenced by the `board_updates` primary key). Two instances need cross-instance fan-out (for example Redis, which is excluded by the project rules, or MySQL polling) and board ownership routing. Not started |

## Cross-cutting facts
- **Deployed / public repository (state at the audit, 2026-12-24; superseded):** the application was not deployed and no repository existed then. Both exist now: see the README and `docs/PROGRESS.md` (Phases 9C to 9K). **Billing:** none.
- **Tests at the end of Phase 9A:** see `docs/PROGRESS.md` for the exact counts of the final run.
