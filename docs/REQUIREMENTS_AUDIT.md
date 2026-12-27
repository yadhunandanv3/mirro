# Requirements audit (Phase 9A)

Audit date: 2026-12-24. Every row was checked against the code and the tests, not against documentation alone. "Evidence" names tests that exist and that passed in the final run of Phase 9A (see `docs/PROGRESS.md`). Evidence levels: **A** automated test, **M** manual or screenshot, **I** inferred from the implementation, **U** unverified. Local measurements say nothing about a deployed system: **nothing has been deployed**, so every "deployment dependency" below is still open.

Summary: M1 to M6 complete and tested locally. G2 met locally. **G1 (export and templates) is missing.** All three bonus items are missing (not started on purpose). Deployment, the public repository and the live Gemini check are not done.

| ID | Status |
|---|---|
| M1 authentication, workspaces, boards, roles, share links | complete |
| M2 canvas and editing | complete |
| M3 realtime collaboration, presence, offline | complete (scale limits stated below) |
| M4 compaction, versions, restore, 2,000-object load | complete; load time verified in production on 2026-12-27 (4 of 5 samples under 2 s, median 1.92 s, worst 4.357 s: see `docs/PROGRESS.md` Phase 9N.1) |
| M5 comments, threads, mentions, notifications | complete |
| M6 Mirro AI | complete; a two-user live-Gemini session (cluster, diagram, summary, undo, redo, permissions, persistence) passed 14 of 14 in production (Phase 9O) |
| G1 PNG, SVG, PDF export and templates | **missing** |
| G2 smooth panning with 2,000 objects | complete locally |
| Bonus: voice to sticky notes | implemented in Phase 10; verified with a simulated recognizer only, real microphone check pending (`docs/VOICE_NOTES.md`) |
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
- **Limitations:** **ten or more concurrent browsers were not tested**; ten or more editors are covered at the protocol level only (12 clients). Realtime runs as a single writer process per board (see "Realtime scaling" below). There is no global connection cap (only a per-socket message rate, a payload cap and an authentication timeout).
- **Remaining work:** none required; a 10-browser e2e run would turn the protocol-level evidence into browser evidence (estimated half a day, machine-limited).
- **Deployment dependencies:** a host that keeps WebSockets open (proxy idle timeouts above the 25 s heartbeat), `CORS_ORIGIN` listing the real page origin (WebSocket Origin check), exactly one realtime instance.
- **Status:** complete (scale claim limited as stated).

## M4 Snapshot compaction, incremental persistence, version history, restore, 2,000 objects in under two seconds
- **Implementation:** `realtime/src/persistence`, `realtime/src/versions`, `server/src/services/versionService.js`, `client/src/history/`.
- **Tests:** `realtime-compaction.test.js`, `durability-phase7.test.js`, `versions-restore.test.js`, `provider-restore.test.js`; e2e `history.spec.js`, `culling.spec.js`, `benchmark.spec.js` (opt-in).
- **Evidence (A):** compaction on by default; restore is an ordinary update; crashes mid-compaction lose nothing; versions are independent copies. **Measured locally** (production build, headless Edge, software rendering): 2,000 objects load to interactive in 683 ms median of 3 (656 to 738 ms) in Phase 9A; 648 ms in Phase 5, 671 ms in Phase 7 (`docs/PERFORMANCE.md`).
- **Limitations:** the number is for a local machine with a local database; a hosted database, network latency and a slower CPU will add to it. This paragraph is the Phase 9A state. Since then the target was measured in production (2026-12-27): four of five empty-cache samples were under 2 s (1.73 to 1.99 s), the fifth took 4.357 s, the median was 1.92 s; the cold-room and cold-start cases were not measured. See `docs/PROGRESS.md`, Phase 9N.1.
- **Remaining work:** re-measure once on the deployed system (Phase 9B).
- **Deployment dependencies:** a MySQL that accepts one snapshot row of about 0.5 MB (about 420 KB for 2,000 objects) and `max_allowed_packet` of at least a few MB (smoke check V3).
- **Status:** complete locally; deployed performance unverified.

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
- **Limitations:** the free tier limits (10 per minute and 400 per day by default) apply; output quality depends on the model; **no real Gemini request was made in Phase 8 or 9A**, so the current key and model were not re-verified; data sent to the free tier may be used by the provider.
- **Remaining work:** one approved live check on the deployed worker (smoke V5, one request).
- **Deployment dependencies:** an always-on worker process, `GEMINI_API_KEY`, `GEMINI_MODEL`, region availability of the free tier.
- **Status:** complete locally; live deployment unverified.

## G1 PNG, SVG, PDF export and templates
- **Implementation:** none. No export code, no templates (checked by searching the client for canvas export, `toDataURL`, PDF libraries and template code).
- **Tests:** none.
- **Remaining work:** PNG via the Konva stage (`toDataURL`), SVG by serialising objects, PDF through a small client library, and a handful of built-in templates created as normal objects. Estimated 1.5 to 2 days including tests. Not started on purpose (the Phase 9A brief forbids optional features).
- **Deployment dependencies:** none.
- **Status:** **missing**.

## G2 Smooth panning with 2,000 objects
- **Implementation:** viewport culling and level of detail (`client/src/canvas/culling.js`), layer split.
- **Tests / evidence (A, local):** `benchmark.spec.js` (opt-in): average pan frame 16.7 ms (the display limit) with 2,051 objects both normally (90 to 92 mounted) and zoomed out (all mounted); drag and resize 16.7 ms. Phase 9A numbers: `docs/PERFORMANCE.md` section 11.
- **Limitations:** headless software rendering at 60 Hz caps the metric; real hardware and a deployed system were not measured.
- **Status:** complete locally.

## Bonus items
| Item | Status | Notes |
|---|---|---|
| Voice to sticky notes | implemented (Phase 10) | microphone button for owners and editors, editable transcript, one undoable sticky per confirmed transcript; uses the browser's SpeechRecognition (Chrome, Edge, Safari prefixed; not Firefox). Automated tests use a simulated recognizer; **real recognition is not yet verified** (manual checklist in `docs/VOICE_NOTES.md`). |
| AI system design critique through comments | missing | comments exist (M5) and AI jobs exist (M6), so the pieces are present, the feature is not |
| Realtime scaling across two server instances | missing | the architecture is deliberately single-writer per board (one authoritative Y.Doc in one process, fenced by the `board_updates` primary key). Two instances need cross-instance fan-out (for example Redis, which is excluded by the project rules, or MySQL polling) and board ownership routing. Not started |

## Cross-cutting facts
- **Deployed / public repository (state at the audit, 2026-12-24; superseded):** the application was not deployed and no repository existed then. Both exist now: see the README and `docs/PROGRESS.md` (Phases 9C to 9K). **Billing:** none.
- **Tests at the end of Phase 9A:** see `docs/PROGRESS.md` for the exact counts of the final run.
