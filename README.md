# Mirro

Mirro is a realtime collaborative whiteboard with an AI facilitator. Many people edit one infinite canvas at the same time, work done offline merges cleanly when a device reconnects, and an assistant can cluster sticky notes, turn a text description into a diagram, or summarise a board.

![Two browsers editing the same board](docs/screenshots/03-two-browsers-synchronized.png)

**Live application:** <https://mirro-b3in.onrender.com> (Render, TiDB Cloud). The free-tier instance may need up to about a minute to wake after idle time.

**Status:** all six mandatory requirements, both good-to-have features (export, templates), smooth panning and the voice-to-sticky bonus are implemented ([`docs/REQUIREMENTS_AUDIT.md`](docs/REQUIREMENTS_AUDIT.md)). Evidence is listed **by run, date and the commit each run tested** in [Verification evidence](#verification-evidence); a test result belongs to the commit named in its row, not to later commits. Not implemented: AI design critique through comments and multi-instance realtime scaling. See [Verification evidence](#verification-evidence) · [Known limitations](#known-limitations).

## Contents
[Test login and evaluator access](#test-login-and-evaluator-access) · [Feature status](#feature-status) · [Features](#features) · [Architecture](#architecture) · [Technology](#technology-and-why) · [Repository layout](#repository-layout) · [Local setup](#local-setup) · [Configuration](#configuration) · [Commands](#commands) · [Production build](#production-build-and-start) · [Evaluation API](#evaluation-api) · [Testing](#testing) · [Performance](#performance) · [How it works](#how-it-works) · [Verification evidence](#verification-evidence) · [Known limitations](#known-limitations) · [AI usage log](#ai-usage-log) · [Walkthrough](docs/WALKTHROUGH.md) · [Known limitations](#known-limitations) · [Documentation](#documentation)

## Test Login and Evaluator Access
**Live application:** <https://mirro-b3in.onrender.com>. Open it in a normal or an Incognito window. The free instance sleeps when idle, so the first request can take up to about a minute; the page works normally afterwards.

There are **no shared test accounts and no published passwords**: every evaluator creates their own, in seconds, or uses isolated evaluation identities (below).

**1. Register a fresh account.** Open the live URL, choose **Register**, enter any name, an email address (it is not verified and no email is sent) and a password of 8 to 72 characters. You land on your dashboard with a personal workspace.

**2. Create and open a board.** On the dashboard press **New board** (or **Create your first board**), give it a title, press **Create board** and open it. Add notes with the Sticky tool (`S`), shapes, text, connectors and frames from the left toolbar. Wait for **Connected** and **Saved** in the header.

**3. Test collaboration with two accounts.** Register a second account in another browser or an Incognito window. As the first user press **Share**, choose a role (editor, commenter or viewer), **Generate link**, copy it, and open it in the second window (the second user must be signed in). Both people now see each other's cursors and edits live; type in the same note from both, or switch one window offline in the browser's developer tools, edit, and reconnect. A viewer or commenter cannot edit and does not see the AI, Templates and microphone buttons.

**4. Templates, export and voice notes** (editors and owners; export is available to everyone who can open the board). At the bottom of the left toolbar: the **microphone** (voice note: allow the microphone, speak, edit the transcript, **Create sticky**; Chrome or Edge recommended), the **Templates** icon (Retrospective or User Journey Map, then **Use template**; Ctrl+Z removes it) and the **Export** icon (PNG, SVG or PDF, entire board or selected objects).

**5. AI facilitator** (editors and owners; needs the live Gemini free tier, so very heavy use can hit its quota). Create or select a few sticky notes (`Ctrl+A` selects all), press **Mirro AI** in the header, then **Cluster Notes**, **Generate Diagram** (type a description, for example "Draw a URL shortener architecture") or **Summarize Board**. Watch the progress stages; every change is one step you can undo and redo with **Undo AI** and **Redo AI** or Ctrl+Z, for everyone on the board.

**6. Evaluation API: isolated identities and role tokens.** `POST /api/eval/session` needs no body and no login. It creates an isolated sandbox (a workspace, one board and four evaluation users) and returns exactly five keys: `board_id`, `owner_token`, `editor_token`, `commenter_token`, `viewer_token`. Tokens are Bearer tokens valid for 24 hours by default. Replace the placeholders below with the values you receive; never share them.

```bash
BASE=https://mirro-b3in.onrender.com
curl -s -X POST $BASE/api/eval/session          # -> {"board_id": "...", "owner_token": "...", ...}

curl -s -X POST $BASE/api/boards/<board_id>/objects \
  -H "Authorization: Bearer <editor_token>" -H "Content-Type: application/json" \
  -d '{"type":"sticky","x":120,"y":80,"text":"Hello from REST"}'      # -> {"id": "..."}

curl -s $BASE/api/boards/<board_id>/objects -H "Authorization: Bearer <viewer_token>"   # -> {"objects": [...]}

curl -s -X PATCH $BASE/api/boards/<board_id>/objects/<object_id> \
  -H "Authorization: Bearer <editor_token>" -H "Content-Type: application/json" -d '{"text":"Edited"}'
```
A viewer or commenter token cannot create or change objects (HTTP 403).

**Open an evaluation board in a browser.** Visit `https://mirro-b3in.onrender.com/board/<board_id>#eval_token=<one of the four tokens>`. The token is in the URL **fragment**, which is never sent to a server; the app reads it once, removes it from the address bar at once, and signs you in as that evaluation user (the owner, editor, commenter or viewer of that sandbox board) without a password, a cookie refresh or a registration. Objects created through the REST calls above appear live in that browser, and edits made in the browser are what `GET` returns. Details: [`docs/EVALUATION.md`](docs/EVALUATION.md).

## Feature status
| ID | Requirement | Status |
|---|---|---|
| M1 | Authentication, workspaces, boards, roles (owner, editor, commenter, viewer) enforced on the server, share links | Implemented, verified in production |
| M2 | Infinite canvas: pan, zoom, sticky notes, rectangles, ellipses, text, connectors, frames; selection, move, resize, per-user undo | Implemented, verified in production |
| M3 | Realtime CRDT collaboration (Yjs), live cursors, 10+ editors, reconnect and offline merge | Implemented; eleven simultaneous browser contexts and an offline regression verified in production |
| M4 | Snapshots and incremental updates, version history, restore, 2,000-object boards | Implemented; production load time below |
| M5 | Comments, threads, `@mentions`, notifications | Implemented |
| M6 | Asynchronous AI facilitator: cluster notes, text to editable diagram, board summary; collaborative undo and redo | Implemented; live Gemini collaboration verified in production |
| G1 | Export to PNG, SVG and PDF; Retrospective and User Journey Map templates | Implemented and deployed; the downloaded SVG file's content was not inspected by the independent acceptance test (blocked by its sandbox) |
| G2 | Smooth panning with 2,000 objects | Implemented; 16.7 ms per frame in the production run |
| Bonus | Voice to sticky notes | Implemented and deployed; a sticky was created through the voice panel in Chrome; the full manual microphone checklist is not yet executed |
| Not built | AI design critique through comments; multi-instance realtime scaling | Not implemented |

**Performance (2,000-object board, production, fresh browser cache):** the assignment requires that it loads in under two seconds. Four of five fresh-browser samples were under 2 s; the median was **1.920 s** and the worst **4.357 s**. Cold-room and Render cold-start loads were not measured. Evidence by run and commit: [Verification evidence](#verification-evidence).

## Features
* **Accounts and boards:** registration and login (15-minute access token kept in memory, opaque HttpOnly refresh cookie), workspaces, boards (create, rename, delete, search, recent, shared with me).
* **Roles and sharing:** owner, editor, commenter and viewer, enforced on the server for every action; share links grant editor, commenter or viewer, never owner.
* **Canvas:** sticky notes, rectangles, ellipses, text, connectors and frames; resize, multi-select, colours, copy and paste, layers, per-user undo and redo, pan and zoom.
* **Realtime collaboration:** live cursors, selections and avatars; concurrent edits converge (Yjs).
* **Offline work:** edits made offline are stored in the browser and merged on reconnect.
* **AI facilitator:** cluster sticky notes, generate a diagram from text, summarise a board; every AI change is one undoable step.
* **Export:** PNG, SVG and PDF of the entire board or of the selected objects, made in the browser (no upload). See [`docs/CANVAS.md`](docs/CANVAS.md) section 15.
* **Templates:** a Templates gallery (Retrospective, User Journey Map) that inserts ready-made, fully editable boards made of normal frames, notes and shapes, as one undoable step in free space. See [`docs/CANVAS.md`](docs/CANVAS.md) section 16.
* **Voice to sticky notes (bonus):** a microphone button for owners and editors; speak, check or edit the transcript, and confirm to create one sticky note at the middle of your view. Uses the browser's own speech recognition (Chrome, Edge, Safari; not Firefox), which may send audio to the browser vendor; Mirro stores no audio. See [`docs/VOICE_NOTES.md`](docs/VOICE_NOTES.md).
* **Version history:** automatic and manual versions, restore with a safety copy.
* **Comments:** anchored threads, replies, `@mentions`, resolve, and a notification bell.
* **Evaluation API:** the four REST hooks required by the assignment, see [Evaluation API](#evaluation-api).

| Collaboration and presence | AI clustering |
|---|---|
| ![Cursors, selections and avatars of several users](docs/screenshots/phase5/01-multi-user-cursors-avatars-selection.png) | ![Sticky notes grouped into clusters by the AI facilitator](docs/screenshots/phase6/03-clustered-sticky-notes.png) |

| Version history | Comment thread |
|---|---|
| ![List of saved board versions](docs/screenshots/phase7/03-version-list.png) | ![A comment thread with replies on an object](docs/screenshots/phase8/02-thread-with-replies.png) |

| Offline mode | Sharing |
|---|---|
| ![Editing while offline](docs/screenshots/05-offline-mode.png) | ![Share dialog with the join link masked](docs/screenshots/06-share-dialog.png) |

| Export dialog (PNG, SVG, PDF) | Templates gallery |
|---|---|
| ![Export dialog](docs/screenshots/phase11/01-export-dialog.png) | ![Templates gallery with the Retrospective and User Journey Map previews](docs/screenshots/phase11/05-template-gallery.png) |

| Retrospective template | User Journey Map template |
|---|---|
| ![Retrospective template inserted on a board](docs/screenshots/phase11/03-template-retrospective.png) | ![User Journey Map template inserted on a board](docs/screenshots/phase11/04-template-user-journey.png) |

| Voice note: listening | Voice note: editable transcript |
|---|---|
| ![Voice panel while listening](docs/screenshots/phase10/01-voice-listening.png) | ![Voice panel with an editable transcript](docs/screenshots/phase10/02-voice-transcript.png) |

## Architecture
```mermaid
flowchart LR
  B[Browser<br/>React + Yjs + IndexedDB outbox]
  subgraph Host[One container, one public port]
    A[API process<br/>Express]
    R[Realtime process<br/>ws + Yjs rooms]
    W[AI worker process<br/>job queue]
  end
  DB[(MySQL)]
  G[Gemini API<br/>free tier]
  B -- "HTTPS: static app and /api/*" --> A
  B -- "WSS /ws (byte tunnel)" --> A
  A -- "private loopback tunnel" --> R
  A -- "internal HTTP + secret" --> R
  W -- "internal HTTP + secret" --> R
  A --> DB
  R --> DB
  W --> DB
  W -- "HTTPS, quota-guarded" --> G
```
* The **realtime process owns every live board** (one Yjs document per board). Browsers, REST calls, AI edits and restores all change a board only through it, so there is one writer per board.
* Board content is stored as an ordered log of Yjs updates plus snapshots in MySQL; an update is acknowledged only after the database commit.
* Comments and notifications live in ordinary MySQL tables, never in the Yjs document.
* The **worker never touches a board directly**: it reads through the internal gateway and returns validated operations that the realtime process applies atomically.
* In development the three services listen on 5000, 5001 and 5002 and the Vite dev server on 5173. In production the API is the only public process (see [Production build](#production-build-and-start)).

Architecture, data model (ER diagram) and trade-offs: [`ARCHITECTURE.md`](ARCHITECTURE.md). Original detailed design: [`docs/MIRRO_ARCHITECTURE.md`](docs/MIRRO_ARCHITECTURE.md).

## Technology and why
| Choice | Reason |
|---|---|
| React, Vite, Tailwind, React Konva | fast component UI; canvas rendering that stays smooth with 2,000 objects |
| Yjs (CRDT), `ws`, `y-protocols`, `y-indexeddb` | conflict-free concurrent and offline editing without a custom merge algorithm |
| Express, Zod | a plain REST API with one validated contract per endpoint |
| MySQL 8 (`mysql2`, no ORM) | required by the assignment; transactions give the commit-before-acknowledge guarantee |
| MySQL job queue (no Redis) | one fewer service to host; leases and quotas are rows in the same database |
| Google Gemini behind a provider interface | free tier fits the assignment; the interface keeps tests on a deterministic provider |
| Vitest, Playwright | fast unit and integration tests; real-browser tests of collaboration, offline and roles |

## Repository layout
```
client/    React app                      server/    Express API, auth, permissions, evaluation hooks, /ws proxy
realtime/  WebSocket service, Yjs rooms   worker/    AI worker, Gemini provider, quota
shared/    schemas, roles, protocol, config helpers (the root export is browser-safe)
database/  numbered SQL migrations, runner, db:check, db:compat
tests/     unit, integration, end-to-end, smoke, performance scripts
scripts/   production launcher (start-all) and the optional Windows MySQL helper
docs/      architecture, protocol, API, evaluation, performance, deployment
```

## Local setup
Requirements: Node.js 20 or newer (22 recommended), npm, and MySQL 8.0 or newer you can log in to.

```bash
npm install
cp .env.example .env     # Windows PowerShell: Copy-Item .env.example .env
# edit .env: DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, JWT_SECRET, INTERNAL_SECRET
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"   # use for each secret
npm run db:migrate       # creates the database if your user may, then applies the 7 migrations
npm run db:check         # read-only check
npm run dev              # client 5173, API 5000, realtime 5001, worker 5002
```
Open <http://localhost:5173>, create an account, create a board and press **Share** to invite a second browser. Without `GEMINI_API_KEY` and `GEMINI_MODEL` the AI panel reports that AI is not configured; everything else works.

On Windows, `scripts/mysql/` can run a Mirro-only MySQL instance on `127.0.0.1:3399`; see [`docs/LOCAL_MYSQL.md`](docs/LOCAL_MYSQL.md). Any MySQL 8 works equally well.

## Configuration
Every variable is documented in [`.env.example`](.env.example). Only `VITE_*` variables reach the browser. Names that matter:

| Group | Variables |
|---|---|
| Database | `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_SSL`, `DB_SSL_REJECT_UNAUTHORIZED`, `DB_POOL_SIZE`, `DB_SERVER_PUBLIC_KEY_FILE` (local MySQL without TLS only) |
| Secrets | `JWT_SECRET`, `INTERNAL_SECRET` (at least 32 characters, never committed) |
| Ports | `SERVER_PORT` or the host's `PORT` (API only), `REALTIME_PORT`, `WORKER_PORT`, optional `SERVER_HOST`, `REALTIME_HOST`, `WORKER_HOST` |
| Hosting | `NODE_ENV`, `TRUST_PROXY`, `CORS_ORIGIN`, `ALLOWED_HOSTS`, `CLIENT_DIST_DIR`, `SERVE_CLIENT`, `COOKIE_SECURE`, `COOKIE_SAMESITE`, `WS_PROXY_*` |
| Features | `EVAL_ENABLED`, `AI_PROVIDER`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `AI_RPM_LIMIT`, `AI_DAILY_LIMIT` |

Never put `NODE_ENV` in `.env` (Vite would build the client in development mode); set it in the host's settings.

## Commands
| Command | Purpose |
|---|---|
| `npm run dev` | client, API, realtime and worker together (`dev:client`, `dev:server`, `dev:realtime`, `dev:worker` for one) |
| `npm run db:migrate` / `db:check` | apply migrations (safe to repeat; `--no-create-db` for hosted databases) / read-only check |
| `npm run db:compat` | compatibility check for a dedicated empty candidate database (never touches `mirro_db`) |
| `npm run build` | production build of the client |
| `npm start` | production launcher: API, realtime and worker as three processes |
| `npm run lint`, `npm test` | ESLint; Vitest (unit and integration; database tests use `mirro_test_db`) |
| `npm run test:e2e` | Playwright in Microsoft Edge on isolated ports against `mirro_test_db` (`E2E_PROXY=1` runs it through the single public port) |
| `npm run test:eval` | evaluation smoke test of the four REST hooks (own isolated stack) |
| `npm run smoke -- v1..v8` | deployment feasibility checks |

## Production build and start
```bash
npm ci --include=dev
npm run build                     # client/dist
node database/migrate.js --no-create-db   # or npm run db:migrate
NODE_ENV=production PORT=10000 npm start
```
`npm start` ([`scripts/start-all.mjs`](scripts/start-all.mjs)) runs three separate processes. The host's `PORT` goes to the **API only** (bound to `0.0.0.0`); realtime and the worker bind private loopback ports (5001, 5002) and never read `PORT`. The API serves `client/dist` (found automatically; `npm start` refuses to run in production without a build) and tunnels `WSS /ws` to the private realtime process, so the browser only ever talks to one origin. Deployment notes and a `render.yaml` for a single free Render web service are in [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md); the application runs on Render (see Live application above).

## Evaluation API
Enabled only when `EVAL_ENABLED=true` (otherwise these routes answer 404). Bearer tokens come from the session endpoint. Details, rate limits and the browser bootstrap link: [`docs/EVALUATION.md`](docs/EVALUATION.md).

| Request | Response (HTTP 200) |
|---|---|
| `POST /api/eval/session` | `{ "board_id", "owner_token", "editor_token", "commenter_token", "viewer_token" }` |
| `GET /api/boards/{id}/objects` | `{ "objects": [ { "id", "type", "x", "y", "w", "h", "text", ... } ] }` |
| `POST /api/boards/{id}/objects` (owner or editor) | `{ "id": "..." }`; `type` is `sticky`, `rect`, `ellipse`, `text`, `connector` or `frame` |
| `PATCH /api/boards/{id}/objects/{objectId}` (owner or editor) | the updated object |

```bash
curl -s -X POST http://localhost:5000/api/eval/session
```
`npm run test:eval` exercises all four hooks, all four roles, all six types and a concurrent burst.

## Testing
Results on the author's machine (Windows 11, Node 22). **Local** and **hosted-database** runs are different things and are kept apart; this table is not a deployment result. Production results are in [Verification evidence](#verification-evidence).

| Where | Suite | Result |
|---|---|---|
| Local MySQL | `npm test` (Vitest, 68 files; Phase 11B, 2026-12-27) | 892 passed (Phase 9J.2, 59 files: 778 passed) |
| Local MySQL | Browser specs run after the Phase 10 to 11B changes (templates, export, voice, responsive UI, roles, UI polish, canvas, history, frames, collaboration; Playwright, one worker) | 91 passed, 0 failed |
| Local MySQL | Browser suite through the single public port (`E2E_PROXY=1`, run on 2026-12-24, before the database-pool and test-isolation changes) | 121 passed, 0 failed, 4 skipped (opt-in benchmarks) |
| Local MySQL | Browser suite after the Phase 9I UI fixes (development server; run in two parts, see `docs/PROGRESS.md`) | first part 114 passed, 2 failed (one timeout, one machine suspension); rerun of the remaining and failed specs 46 passed, 1 test race fixed |
| Local | `npm run test:eval`, `npm run lint`, `npm run build` | 10 of 10, clean, clean |
| Hosted TiDB Cloud Starter (isolated test database) | Compatibility check `npm run db:compat` | 16 passed, 1 expected warning, 0 failed; all 7 migrations and 17 tables verified |
| Hosted TiDB | First full `tests/integration` run (before the fixes) | 429 of 440 passed, 11 failed in 8 files (all diagnosed: test timing and isolation, no TiDB incompatibility) |
| Hosted TiDB | Focused rerun of those 8 files after the fixes | 160 passed, 0 failed |
| Hosted TiDB | Second full run, files one after another | 453 of 455 passed (30 of 32 files); 2 failures diagnosed |
| Hosted TiDB | Focused rerun of those 2 files after the fixes | 31 passed, 1 MySQL-only test skipped, 0 failed |
| Hosted TiDB | Application pool after 400 s idle (`tests/perf/pool-idle-probe.mjs`) | the production pool recovered (query, transaction, binary write, API request, no leaks, clean shutdown) in two runs |

The complete hosted suite has **not** passed in a single run: each full run had failures, which were diagnosed, fixed and rerun as the focused sets above. The browser suite was not run against a hosted database. Earlier full browser runs included one timing-related failure that passed when rerun alone ([`docs/PROGRESS.md`](docs/PROGRESS.md)). Automated tests never call Gemini. Details and the evidence for every hosted failure: [`docs/PRODUCTION_READINESS.md`](docs/PRODUCTION_READINESS.md) section 9.

## Performance
Measured on one development machine with a production build in headless Edge using software rendering. These are **local figures, not a prediction for any host**; the method and raw data are in [`docs/PERFORMANCE.md`](docs/PERFORMANCE.md) and `docs/perf-*.json`.

| Measurement | Result |
|---|---|
| Board with 2,000 objects, cold load to interactive | median about 0.68 to 0.70 s (range 0.65 to 0.86 s, 3 to 5 runs) |
| Pan, drag and resize at normal zoom with 2,000 objects | about 16.7 ms per frame |
| 2,000 objects plus 300 comment threads, zoomed-out pan | about 20 ms average (about 17 ms without comments) |
| Server memory (API + realtime + worker), 2,000-object board, 11 clients, 300 threads | about 190 to 240 MiB working set (Windows) |

The canvas mounts only the objects near the viewport; Yjs remains the single source of truth.

**Production (owner-run, https://mirro-b3in.onrender.com, empty browser cache, 2,000-object board, five fresh browser contexts):** the median time until the document was synchronised, the canvas drawn and the board interactive was **1.92 s** (samples 1.73, 1.75, 1.92, 1.99 and 4.36 s; worst 4.36 s), against **2.38 s** (2.29 to 2.63 s) before the Phase 9N.1 startup optimisations. The assignment requires that a 2,000-object board loads in under two seconds. **Four of the five samples were under 2 s (1.73, 1.75, 1.92 and 1.99 s); the first load took 4.357 s, so the requirement was not met on every single load.** The harness's pass criterion (the median of five loads under 2 s) was met, and the margin is thin: one sample was 1.995 s. Panning and zooming stayed at about 16.7 ms per frame. These runs measured a board whose server room was already loaded; **cold-room loads (board idle on the server) and a cold Render start were not measured in production** and can be slower. Details: [`docs/PROGRESS.md`](docs/PROGRESS.md), Phase 9N.1.

## How it works
**AI facilitator.** A request becomes a row in `ai_jobs`; the worker claims it, reserves quota in `ai_usage_log` (10 requests per minute and 400 per day by default, retries counted, no fallback model), sends the board text to Gemini as delimited untrusted data, validates the reply against strict schemas and hands a fixed set of operations (create frame, create object, connect, adopt) to the realtime process. Realtime applies them to a fork, commits them with the AI operation record in one MySQL transaction, then publishes them. Model output can never change anything outside that operation set. See [`docs/AI_FACILITATOR.md`](docs/AI_FACILITATOR.md).

**AI undo and redo.** Each applied AI job stores the inverse operations. Undo restores a field only if it still holds the AI's value and deletes a created object only if it is unchanged, so it never overwrites later human edits or brings back something a person deleted. Ctrl+Z steps over AI changes for the person who requested them; redo is symmetric.

**Offline synchronisation.** Local edits go into a Yjs document and a durable outbox in IndexedDB. While offline the board stays editable; on reconnect the client runs the Yjs sync handshake and uploads what the server has not acknowledged. The save indicator shows "Saved" only when the handshake is complete and the outbox is empty. If a board was restored while a device was away, unsynced work is saved as a recovery copy first. See [`docs/CANVAS.md`](docs/CANVAS.md) and [`docs/REALTIME_PROTOCOL.md`](docs/REALTIME_PROTOCOL.md).

**Version history.** Versions are full copies independent of the update log (automatic versions are kept up to 20, manual up to 50). Restoring is an ordinary Yjs update against the current document, computed on a fork and committed with a "before restore" safety version, so connected users see it live and it can be undone. A background compaction keeps the update log small. See [`docs/VERSION_HISTORY.md`](docs/VERSION_HISTORY.md).

## Verification evidence
Owner-run harness runs against the deployed application (harness and raw reports are kept outside the repository). Each line names the run, date and **deployed commit**; nothing is carried over from a different version.

| Date (2026) | Run | Deployed commit | Result |
|---|---|---|---|
| 26 Dec | Evaluation API contract, 30 checks (`43ac2f`) | `f3a2ee3` | 30 of 30 passed |
| 26 Dec | Eleven simultaneous authenticated browser contexts, one owner and ten editors, 18 checks (`83b381`) | `f3a2ee3` | 18 of 18 passed |
| 26 Dec | Offline reconnect regression, 9 checks (`5bf16b`) | `f3a2ee3` | 9 of 9 passed |
| 26 Dec | 2,000-object performance, 15 checks (`675e0d`) | `f3a2ee3` | 12 passed, **3 failed**: median load 2.38 s (the cause of the Phase 9N.1 optimisations) |
| 27 Dec | 2,000-object performance, 15 checks (`ed8734`) | `48f4278` | 15 of 15 harness checks passed (see below) |
| 27 Dec | Live Gemini two-user collaboration, 14 checks (`be9c1a`): cluster, diagram, summary, undo, redo, permissions, persistence, human edits preserved | `48f4278` | 14 of 14 passed |
| 27 Dec | Independent acceptance test of the whole application ("Phase 12", 71 scenarios) | `6766d90` (as reported by the owner) | 65 passed, 1 failed (a cosmetic duplicate dropdown indicator on the Share button in one test browser), 5 blocked (not run, not passed: SVG file inspection, real microphone recognition, Ctrl+V paste, simultaneous two-user template use, re-login after logout); no critical or high-severity defects. Export and templates in this test: both templates, PNG (Standard and High) and PDF passed, an SVG download started, and inspection of the downloaded SVG file's content was blocked by the testing sandbox |

**Load time with 2,000 objects (run `ed8734`, fresh browser cache):** the assignment requires that a 2,000-object board loads in under two seconds. Four of five fresh-browser loads were under 2 s (1.73, 1.75, 1.92 and 1.99 s); one took 4.357 s (worst); the median was 1.920 s. The harness's own pass rule is a median under 2 s; the assignment does not specify a median. **Loading with a cold server room (board idle on the server) and after a Render cold start was not measured in production** and can be slower. Panning and zooming averaged 16.7 ms per frame.

**Features whose live behaviour was only partly verified:** voice to sticky notes (deployed; a sticky was created through the voice panel in Chrome by the owner, but the complete manual microphone checklist in [`docs/VOICE_NOTES.md`](docs/VOICE_NOTES.md) has not been executed); export and templates (implemented in commits `8822766` and `6766d90`; covered by the acceptance test except the blocked scenarios above).

## Known limitations
* Not implemented: AI design critique through comments, multi-instance realtime scaling.
* **Production verification (owner-run against the deployed build):** evaluation API 30 of 30 and eleven simultaneous users 18 of 18 (both at commit `f3a2ee3`), offline reconnect regression 9 of 9 (`f3a2ee3`), 2,000-object performance 15 of 15 (commit `48f4278`). The AI facilitator in a two-user session against live Gemini (cluster, diagram, summary, undo and redo, permissions, persistence, preserved human edits) passed 14 of 14 in production (run be9c1a). Not verified in production: load time with a cold server room or a cold Render start, and the full browser suite against the hosted database. `docs/DEPLOYMENT.md` has the checklist.
* One realtime process per deployment (single writer per board); no horizontal scaling.
* Rate limits are per process and in memory; the hosted database's backups are the host's responsibility.
* "10 or more concurrent editors" is verified with 12 WebSocket clients locally and, in production, with eleven independent authenticated browser contexts (one owner and ten editors) running at the same time (18 of 18 checks, run 83b381).
* Automated tests use a deterministic AI provider. Live Gemini was exercised with a few real requests during development and in the Phase 9O production run (3 model requests when nothing fails); free-tier quotas apply.

## AI Usage Log
This project was built with AI assistance, and the product itself calls an AI model at runtime. The two are different things and are listed separately.

**AI tools used to develop the project**

| Tool | Purpose | Contribution | Verification |
|---|---|---|---|
| Claude Code (Anthropic) | Implementation, debugging, automated tests, architecture review, documentation | Wrote most of the source code and tests and the documentation under the project owner's direction, phase by phase; ran the local test suites and investigated failures | Automated tests (Vitest unit and integration, Playwright in a real browser, the evaluation smoke test), lint and production builds run after the changes; local reproduction of reported defects; review of results by the project owner at each phase |
| ChatGPT (OpenAI) | Requirement analysis, planning, testing strategy, review guidance, walkthrough preparation | Helped interpret the assignment, plan the phases and the test strategy, review reports and prepare for the technical walkthrough | Its guidance was turned into concrete requirements and checked against the code, the tests and the production runs; it did not write the deployed code |
| Google Antigravity | Independent browser testing, production regression, defect reporting | Ran an independent acceptance test against the deployed application and reported defects (71 scenarios: 65 passed, 1 cosmetic failure, 5 blocked by its sandbox) | Findings were reproduced and fixed, or recorded as limitations, by the owner and Claude Code; blocked scenarios are not counted as passed |

**AI used by the running product:** the Mirro AI facilitator (cluster sticky notes, text to diagram, board summary) calls the **Google Gemini API** on its free tier from the AI worker (`worker/src`). Board text is sent as delimited untrusted data, the reply is validated against strict schemas and can only produce four fixed operations, and every request is recorded in the `ai_usage_log` table with the quotas described in [`docs/AI_FACILITATOR.md`](docs/AI_FACILITATOR.md). No audio is ever sent to Gemini. Automated tests use a deterministic test provider and never call Gemini; live requests were made only in a few manually approved checks.

**How the output was checked.** AI-assisted code, tests and documents were verified by the automated and manual checks named above, by independent tests of the deployed application, and by the project owner's review of the results; this log does not claim that every generated line was reviewed manually. No prompts, usage counts or dates are listed because they were not recorded for this log.

## Documentation
| Topic | Document |
|---|---|
| Architecture and decisions | [`ARCHITECTURE.md`](ARCHITECTURE.md), [`docs/MIRRO_ARCHITECTURE.md`](docs/MIRRO_ARCHITECTURE.md), [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md) |
| REST API | [`docs/API.md`](docs/API.md), [`docs/EVALUATION.md`](docs/EVALUATION.md) |
| Realtime protocol and `/ws` proxy | [`docs/REALTIME_PROTOCOL.md`](docs/REALTIME_PROTOCOL.md) |
| Canvas, presence, performance | [`docs/CANVAS.md`](docs/CANVAS.md), [`docs/PERFORMANCE.md`](docs/PERFORMANCE.md) |
| AI facilitator | [`docs/AI_FACILITATOR.md`](docs/AI_FACILITATOR.md) |
| Version history | [`docs/VERSION_HISTORY.md`](docs/VERSION_HISTORY.md) |
| Comments and notifications | [`docs/COMMENTS_AND_NOTIFICATIONS.md`](docs/COMMENTS_AND_NOTIFICATIONS.md) |
| Requirements audit | [`docs/REQUIREMENTS_AUDIT.md`](docs/REQUIREMENTS_AUDIT.md) |
| Voice notes, export and templates | [`docs/VOICE_NOTES.md`](docs/VOICE_NOTES.md), [`docs/CANVAS.md`](docs/CANVAS.md) sections 15 and 16 |
| Walkthrough preparation (architecture explained from the source, demo plans, interview questions) | [`docs/WALKTHROUGH.md`](docs/WALKTHROUGH.md) |
| Production readiness and database compatibility | [`docs/PRODUCTION_READINESS.md`](docs/PRODUCTION_READINESS.md) |
| Deployment and hosting research | [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md), [`docs/DEPLOYMENT_FEASIBILITY.md`](docs/DEPLOYMENT_FEASIBILITY.md) |
| Local MySQL helper (Windows) | [`docs/LOCAL_MYSQL.md`](docs/LOCAL_MYSQL.md) |
| Development log | [`docs/PROGRESS.md`](docs/PROGRESS.md) |
