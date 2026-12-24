# Production readiness (Phase 9A audit, updated in Phase 9B)

**Phase 9B update (2026-12-24):** the single-port architecture is implemented (API serves the client and tunnels `/ws` to a private realtime process), the PORT collision is fixed, a hosted-database compatibility check exists, and memory was measured. See section 9. Sections 1 to 8 below were written in Phase 9A; statements about a missing `/ws` proxy are superseded by section 9 and `docs/DEPLOYMENT.md`.

Audit date: 2026-12-24. **Nothing is deployed.** This document says what the code does today, what was fixed in Phase 9A, and what is still open. Environment variable **names** only; never values.

## 1. Architecture as it would run

```
browser ──https──> static client (dist) ──┐
   │                                      │  same origin, or API_URL / WS_URL
   ├──https──> API (Express, :SERVER_PORT/PORT) ──┐
   └──wss────> realtime (ws, :REALTIME_PORT, path /ws)  ── MySQL (3 pools of DB_POOL_SIZE)
                      ▲                              ▲
              internal HTTP (INTERNAL_SECRET)        │
   worker (:WORKER_PORT, health only) ───────────────┘  (MySQL job queue, Gemini)
```
Exactly **one** realtime process may own the boards (single writer per board, fenced by the `board_updates` primary key). The API, the realtime service and the worker talk to each other only through MySQL and the internal gateway (`X-Internal-Secret`, compared in constant time).

## 2. Environment variables (names)

Shared database (all three services): `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_SSL`, `DB_SSL_REJECT_UNAUTHORIZED`, `DB_POOL_SIZE`, `DB_SERVER_PUBLIC_KEY_FILE` (**local only and optional**: it exists for a TLS-less local MySQL; leave it unset for a hosted database, which uses TLS: `DB_SSL=true` with `DB_SSL_REJECT_UNAUTHORIZED=true`).

| Service | Required in production | Optional |
|---|---|---|
| API (`server`) | `NODE_ENV=production`, `DB_*`, `JWT_SECRET`, `INTERNAL_SECRET`, `CORS_ORIGIN`, `REALTIME_INTERNAL_URL`, `COOKIE_SECURE` (defaults to true in production) | `SERVER_PORT` or the host's `PORT`, `TRUST_PROXY`, `WORKER_INTERNAL_URL`, `PROBE_TIMEOUT_MS`, `EVAL_ENABLED`, `EVAL_TOKEN_TTL_HOURS`, `AI_PROVIDER`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `AI_RPM_LIMIT`, `AI_DAILY_LIMIT`, `ACCESS_TOKEN_TTL_MINUTES`, `REFRESH_TOKEN_TTL_DAYS`, `COOKIE_SAMESITE`, `RATE_LIMIT_ENABLED`, `BCRYPT_COST`, `CLIENT_DIST_DIR`, `CSP_CONNECT_SRC` |
| Realtime | `NODE_ENV=production`, `DB_*`, `JWT_SECRET`, `INTERNAL_SECRET`, `CORS_ORIGIN` (the WebSocket Origin allow-list) | `REALTIME_PORT` or `PORT`, `EVAL_ENABLED` (same value as the API), `REALTIME_COMPACTION_ENABLED` (default true), `REALTIME_HEARTBEAT_MS`, `REALTIME_MAX_PAYLOAD_BYTES`, `REALTIME_MAX_SYNC_BYTES`, `REALTIME_MAX_MSGS_PER_SEC`, `REALTIME_AUTH_TIMEOUT_MS`, `REALTIME_ROLE_SWEEP_MS`, `REALTIME_ROLE_FRESH_MS`, `REALTIME_ROOM_IDLE_MS`, `REALTIME_FLUSH_MS`, `REALTIME_SHUTDOWN_FLUSH_MS`, `REALTIME_DEV_ENABLED` (**defaults to off in production**) and the other `REALTIME_*` tuning names in `.env.example` |
| Worker | `NODE_ENV=production`, `DB_*`, `INTERNAL_SECRET`, `REALTIME_INTERNAL_URL`, `AI_PROVIDER=gemini`, `GEMINI_API_KEY`, `GEMINI_MODEL` | `WORKER_PORT` or `PORT`, `AI_RPM_LIMIT`, `AI_DAILY_LIMIT`, `AI_LLM_TIMEOUT_MS`, `AI_MAX_ATTEMPTS`, `AI_BACKOFF_BASE_MS`, `AI_BACKOFF_MAX_MS`, `AI_POLL_MS`, `AI_LEASE_MS`, `AI_WORKER_ID`, `DB_PROBE_TIMEOUT_MS` |
| Client build (public, baked into the bundle) | none for same-origin hosting | `VITE_API_URL`, `VITE_WS_URL` (set when the services live on other origins) |

`NODE_ENV` must be set by the host, **never** in `.env` (Vite would build React in development mode; a test guards `.env.example`).

## 3. Audit by component

### Client
| Item | Finding |
|---|---|
| Production build | `npm run build` (Vite, React in production mode). Output `client/dist`. |
| API and WebSocket URLs | **Fixed in 9A.** The code used to fall back to `localhost` when `VITE_API_URL` was empty, even in a production build. A production build without the variables now uses its own origin and `wss://<host>/ws` (`client/src/lib/config.js`, tested in `tests/unit/client-production-config.test.js`). |
| SPA routing and refresh | **Fixed in 9A.** Nothing served the built client, so a refresh on `/board/<id>` needed host-specific rewrites. The API can now serve `client/dist` with SPA fallback (`CLIENT_DIST_DIR`; `/api/*` stays JSON 404; hashed assets immutable; `index.html` no-cache) with a CSP that allows only `'self'` plus `CSP_CONNECT_SRC` (tested in `tests/integration/client-hosting.test.js`). Static hosts need a catch-all rewrite to `index.html` instead (documented in DEPLOYMENT_FEASIBILITY). |
| Error handling | **Fixed in 9A.** There was no error boundary, so a render error left a blank page. `RootErrorBoundary` shows a plain "reload" page and no error details. |
| Secrets in the bundle | Only `VITE_*` names are exposed. Smoke check V6 (passed locally in Phase 0) scans the bundle for secret values; re-run it on the final build. |
| Evaluation fragment | `#eval_token=` is read, removed from the URL and kept in memory and that tab's `sessionStorage`; the SPA fallback preserves fragments (a fragment never reaches the server). |

### API (Express)
| Item | Finding |
|---|---|
| Port and host | `SERVER_PORT`, overridden by the host's `PORT` (API only); `SERVER_HOST` optional (`npm start` sets `0.0.0.0`). Realtime and worker no longer read `PORT` at all (Phase 9B). |
| CORS | exact allow-list `CORS_ORIGIN` (comma separated), credentials allowed; unknown origins get no CORS headers. |
| Helmet | on (defaults); with `CLIENT_DIST_DIR` the CSP is narrowed to the origin plus `CSP_CONNECT_SRC`. |
| Cookies and CSRF | refresh cookie: `HttpOnly`, `Secure` (default on in production), `SameSite=Lax` by default, path `/api/auth`; `SameSite=None` is refused unless `COOKIE_SECURE=true`. Refresh and logout require the `X-Requested-With: mirro` header and an allowed `Origin` (in `CORS_ORIGIN`, or, when the API serves the client, the page's own origin: Phase 9B). |
| Proxy | `TRUST_PROXY` (number of proxy hops, default 0). **Must be set (usually 1) behind a host proxy**, or rate limits will key on the proxy's address and `req.ip` will be wrong. |
| Rate limiting | in-memory per process: login/register/refresh/redeem/AI/eval limits (`server/src/middleware/security.js`). Correct for one API instance; not shared across instances. |
| Database pool | `DB_POOL_SIZE` (default 3, max 20) per process. Three services use up to 3 x pool size connections; check the host's connection cap. |
| Health | `GET /api/health` (database, realtime, worker probes). Realtime and worker expose `GET /health`. |
| Error envelope | `{error:{code,message,details}}`; unknown API routes 404 as JSON. |

### Realtime
| Item | Finding |
|---|---|
| Secure WebSocket | the service speaks plain `ws` behind the host's TLS terminator; the client uses `wss` when the page is https (verified by the new config test, not on a real proxy). |
| Origin validation | browser origins not in `CORS_ORIGIN` are refused with 403 on upgrade (`realtime/src/server.js`). |
| Authentication | first message `{t:'auth', token, boardId}` within `REALTIME_AUTH_TIMEOUT_MS`; role re-verified on every write and by a sweep every `REALTIME_ROLE_SWEEP_MS`. |
| Internal gateway | `INTERNAL_SECRET` header, constant-time comparison; bind it to a private network where the host allows. |
| Limits | per-socket message rate and payload caps. **No global connection cap** (open risk, see section 6). |
| Heartbeat and idle timeouts | ping every `REALTIME_HEARTBEAT_MS` (25 s), below the usual 55 to 100 s proxy idle timeouts. |
| Shutdown | SIGTERM and SIGINT flush rooms (up to `REALTIME_SHUTDOWN_FLUSH_MS`). |
| Compaction | on by default. |
| Single writer | one realtime process only; a second instance would fight over `board_updates` (the primary key fences it, so writes fail rather than corrupt, but it is not a supported topology). |

### Worker
Start command `npm start -w worker`; MySQL job queue with leases (`AI_LEASE_MS`) and a reaper that recovers or terminally fails abandoned jobs; the mock provider is refused unless `NODE_ENV=test`; quota is reserved in `ai_usage_log` before every provider call (10 per minute, 400 per day by default, never above the free tier); health on `GET /health`.

### Database
MySQL 8.0 features used: transactions, `SELECT ... FOR UPDATE`, `GET_LOCK` (migration runner lock `mirro_migrations`, the worker's AI quota lock `mirro_ai_quota`, the test AI lock and smoke check V3; see section 9.3), JSON columns, `LONGBLOB` (snapshots about 0.42 MB for 2,000 objects), `utf8mb4`, `caching_sha2_password`. Needs `max_allowed_packet` of a few MB (smoke V3 checks 5 MiB), TLS for hosted use, roughly 3 x `DB_POOL_SIZE` connections, and backups: Mirro takes none itself, so the host's backup or a scheduled `mysqldump` is the owner's job. The migration runner applies numbered files in order with checksums (`npm run db:migrate`), is repeatable, and never edits an applied file. MySQL 8.0 reaches end of life in 2026; MySQL 8.4 changes default authentication plugin handling but Mirro already uses `caching_sha2_password` (unverified on 8.4 itself).

## 4. Reproducibility (clean install check)
Run in an isolated copy under the system temp folder (never touching `D:\mirro` or its `node_modules`): see section 7 of this file for the recorded result.

Commands for a new developer or evaluator:
```powershell
git clone <repo>; cd mirro
npm ci
copy .env.example .env      # then fill in DB_* , JWT_SECRET, INTERNAL_SECRET
npm run db:migrate
npm run build
$env:NODE_ENV="production"; $env:CLIENT_DIST_DIR="client/dist"; npm start     # API + realtime + worker
```
Individual services: `npm run start:server`, `npm run start:realtime`, `npm run start:worker`. Start order does not matter (the API reports realtime and worker as "down" until they are up); MySQL must be reachable first. Node 20 or newer (tested on 22).

## 5. Evaluation API configuration and harness assumptions
Set `EVAL_ENABLED=true` on **both** the API and the realtime service, the same `INTERNAL_SECRET` on both, and `REALTIME_INTERNAL_URL` on the API. The contract (paths, keys, status codes, roles) is unchanged by Phases 8 and 9A and is covered by `tests/integration/eval-api.test.js` (25 tests), `eval-concurrency.test.js` (7), `tests/unit/eval-contract.test.js`, `npm run test:eval` (10 checks) and `tests/e2e/specs/eval.spec.js` (four roles, six browsers, persistence after a hard realtime restart).
Assumptions about the company's browser harness (not verifiable here): it opens `https://<app>/board/<board_id>#eval_token=<token>` (or `#token=`) for the wanted role; the page needs WebSocket access to the realtime origin; the SPA fallback must return `index.html` for `/board/<id>` (done by `CLIENT_DIST_DIR`, or a catch-all rewrite on a static host). GET objects may return extra optional fields (`z`, `fill`, `createdBy`, ...) in addition to the required `id, type, x, y, w, h, text`.

## 6. Open risks (none fixed by 9A)
1. No global WebSocket connection cap and no per-IP connection limit.
2. Rate limiting is per process memory.
3. Single realtime instance: a restart drops live sessions (clients reconnect and resync; verified locally).
4. Free hosts may sleep or restart processes (DEPLOYMENT_FEASIBILITY).
5. A hosted database was never tested (TLS, row-size limits, latency).
6. No automated backup.
7. The refresh cookie is `SameSite=Lax`: a deployment where the page and the API are different sites needs the `none` setting and is exposed to third-party-cookie blocking.

## 7. Clean installation result
See the end of this file (appended after the check ran).

### Result (2026-12-24, isolated copy under the system temp folder, since deleted; `D:\mirro` and its `node_modules` untouched)
* Copy made without `node_modules`, `.env*` and build output; `npm ci` installed 447 packages in 19 s from `package-lock.json` (no errors; deprecation warnings only); `npm run build` succeeded in about 1 s and produced `client/dist/index.html`.
* Started with `npm start` (the new launcher) in production mode against `mirro_test_db`, other ports, `CLIENT_DIST_DIR` set, no `VITE_*` variables: `GET /api/health` 200 with database, realtime and worker all "up"; realtime and worker `/health` 200; `/` and `/board/<id>` return the SPA page; `/api/nope` 404 JSON; `POST /api/eval/session` 404 (flag off by default); worker reported honestly "AI is not configured" (no Gemini key supplied) and did not fall back to the mock; realtime dev echo off. The launcher stopped all three processes on SIGTERM.
* The built bundle (4 files) contains none of the values of `JWT_SECRET`, `INTERNAL_SECRET`, `DB_PASSWORD` or `GEMINI_API_KEY`. It still contains the strings `localhost:5000` and `localhost:5001`: they are the **development** fallbacks in `client/src/lib/config.js` and are not used by a production build without `VITE_*` variables (proved by the same-origin result above and by `client-production-config.test.js`).
* Not verified: a hosted database (TLS), a real reverse proxy with `wss`, a host's `PORT` injection, Node versions other than 22.

## 8. Public repository readiness (nothing was initialised or pushed; `D:\mirro` is still not a git repository)
Method: a throw-away git directory **outside the project** (`--git-dir` in the temp folder, work tree `D:\mirro`) listed what `git add .` would include under the real `.gitignore`: **397 files**. No `.git` folder was created in `D:\mirro`.
* **Would be committed:** `client/`, `server/`, `realtime/`, `worker/`, `shared/`, `database/` (including the seven migrations), `scripts/` (including the MySQL helper scripts, which contain no credentials), `tests/` (unit, integration, e2e, smoke, eval), `docs/` (including the screenshots and the `perf-*.json` benchmark data), `README.md`, `CLAUDE.md`, `package.json`, `package-lock.json`, `eslint.config.js`, `vitest.config.js`, `.gitignore`, `.env.example`.
* **Ignored (verified with `git check-ignore`):** `.env`, `.env.backup-before-dedicated-mysql`, `node_modules/`, `client/dist/`, `test-results/`. `D:\mirro-mysql-data` (data directory and `root.cnf`) is outside the project folder.
* **Secret scan** (a script reading the live values of `JWT_SECRET`, `INTERNAL_SECRET`, `DB_PASSWORD` and `GEMINI_API_KEY` from `.env` in memory and searching every text file in the commit list; values never printed): **no hits**; also no Google API key shape, private-key block, JWT-shaped token, AWS key or `Bearer <token>` literal, and no `C:\Users\<name>` path or personal e-mail address in any file.
* **Screenshots:** 58 PNGs. Reviewed the ones that can show identifiers (login, dashboard, share dialog, Phase 8 set): users are throw-away demo or `E2E` accounts with `example.com` / `.invalid` addresses. **One finding fixed:** `docs/screenshots/06-share-dialog.png` showed a full viewer join link; the token area was masked and the image replaced. The generating script `tests/e2e/capture-screenshots.mjs` runs against the development app and would show a token again: mask it before re-running.
* **Judgement calls for the owner:** `CLAUDE.md` is a working-rules file for Claude sessions (the brief asks that the project must not depend on Claude-specific files to run: it does not, but you may prefer not to publish it); `docs/perf-*.json` are benchmark data (small); `.env.example` documents variable names only.
* **Before the first commit:** run the secret scan again on the final tree.

## 9. Phase 9B: single-port production, hosted database compatibility, memory

### 9.1 Single-port architecture (implemented and tested locally)
* `npm start` runs API, realtime and worker as three processes. The API binds `0.0.0.0:$PORT`; realtime binds `127.0.0.1:$REALTIME_PORT` (5001), the worker `127.0.0.1:$WORKER_PORT` (5002). `PORT` is removed from the children's environment and the launcher refuses equal ports (`scripts/lib-plan.mjs`, `tests/unit/start-plan.test.js`). Local development (`npm run dev`) keeps 5000/5001/5002/5173 and binds as before.
* `/ws` proxy: `server/src/wsProxy.js`, a byte tunnel (details in `docs/REALTIME_PROTOCOL.md`, "Public /ws proxy"). `tests/integration/ws-proxy.test.js` (16 tests) and `tests/integration/production-stack.test.js` (9 tests, real `npm start` processes in production mode through one port) cover it.
* Same-origin hosting needs no hostname setting: the CSRF guard and the proxy accept the page's own origin. Found and fixed in Phase 9B: before it, refresh and logout from a same-origin page were refused with `csrf_failed` unless `CORS_ORIGIN` named the page's origin.
* Phase 9C: a relative `CLIENT_DIST_DIR` is now resolved against the project root by the launcher (the API runs in `server/`, so the old relative value silently missed `client/dist`); production start fails loudly when no client build exists; optional `ALLOWED_HOSTS` narrows same-origin acceptance. Only the `Host` header is used (never `X-Forwarded-Host`).
* `/internal/*` is not part of the public surface (the SPA fallback now answers 404 for it).
* Verified through one port in a browser: `E2E_PROXY=1 npm run test:e2e` builds the production client with no `VITE_*` URLs, serves it from the API and keeps realtime on loopback (results in `docs/PROGRESS.md`).
* **Not verified:** real HTTPS/WSS (no local test certificate was set up; TLS is terminated by the host and the application code never touches it), Render's own proxy behaviour, graceful `SIGTERM` propagation on Windows (Windows terminates a process on a signal; on Linux `start-all` forwards it and realtime flushes before exit; graceful flushing is tested through `stop()`).

### 9.2 Process supervision
`scripts/start-all.mjs` starts three independent processes, logs `started <name> pid=... on host:port`, exits non-zero and stops the others when one dies or cannot be spawned (tested by killing the worker), forwards SIGINT/SIGTERM, and force-exits after 30 s. There is no PM2 and no restart loop inside the container: the host restarts the whole group. Only one realtime process exists per container, and the `board_updates` primary key fences a second writer.

### 9.3 Database features actually used (corrects the earlier "GET_LOCK (tests only)")
| Feature | Where |
|---|---|
| `GET_LOCK` / `RELEASE_LOCK` | `database/lib/runner.js` (`mirro_migrations`, 15 s), `worker/src/services/quota.js` (`mirro_ai_quota`, 5 s, **runtime**: every AI request reservation), `tests/helpers/ai.js`, `tests/smoke` V3 |
| `SELECT ... FOR UPDATE` | `server/src/services/commentService.js` (edit), `realtime/src/ai/aiService.js` (operation row) |
| Transactions | `withTransaction` in `shared/src/db`; persistence commits, AI apply, restore, comments, notifications, sessions |
| Duplicate-key fencing | `board_updates` primary key `(board_id, seq)`: `ER_DUP_ENTRY` means "another writer" (`boardPersistence.js`); `uq_ai_operations_job` is matched by name in the error text (`aiService.js`) |
| `INSERT IGNORE`, `ON DUPLICATE KEY UPDATE` | notifications dedupe (`commentService`, `aiService`, `jobStore`), `board_members`, `board_visits` |
| JSON columns | `ai_jobs.params/result`, `ai_operations.*_ops` and others (written as strings, read back parsed) |
| `LONGBLOB` | `board_updates.update_data`, `board_snapshots.state`, `board_versions.state` |
| Foreign keys | CASCADE, RESTRICT and SET NULL across all tables; deletes of users/boards rely on them |
| Unique indexes | e-mail (case-insensitive under `utf8mb4_unicode_ci`), tokens, `uq_ai_jobs_active_board` (NULLs allowed), comment `request_key`, notification dedupe keys |
| Time | `DATETIME(3)`, session `time_zone = '+00:00'`, `UTC_TIMESTAMP(3)`, `ON UPDATE CURRENT_TIMESTAMP(3)` |
| Migrations | multi-clause `ALTER TABLE` in 0002, 0004, 0005, 0006, 0007; `CREATE TABLE IF NOT EXISTS`; no generated columns, triggers, views, stored routines or full-text indexes |

### 9.4 Hosted database compatibility check
`npm run db:compat` (`database/compat-check.js`, flags `--json`, `--skip-migrations`) is written for a dedicated empty candidate database. It checks: verified TLS (`stream.encrypted` and `authorized`; fails for a non-local host without `DB_SSL=true` or with `DB_SSL_REJECT_UNAUTHORIZED=false`), the selected database and version, limits (`max_allowed_packet`, `max_connections`), a 5 MiB LONGBLOB round trip read by a second session, a real 2,000-object Yjs document stored and restored, COMMIT and ROLLBACK visibility across sessions, row-lock blocking with no lost update, `GET_LOCK` exclusion across sessions, JSON round trip, AUTO_INCREMENT, foreign keys (errors 1452 and 1451, CASCADE), unique constraints (`INSERT IGNORE`, `ON DUPLICATE KEY UPDATE`, several NULLs, case-insensitive e-mail), `DATETIME(3)` and `ON UPDATE CURRENT_TIMESTAMP(3)`, and the seven migrations (applied only to an empty database). It creates and drops only tables named `mirro_compat_<run>_*`, refuses `mirro_db`, and prints no credentials or hosts.
* **Run locally against MySQL 8.0.46 (`mirro_test_db`, no TLS, migrations already applied): 14 PASS, 1 WARN (no TLS on loopback), 1 SKIP (migrations), 0 FAIL.** This proves the check works, not that any hosted database passes.
* **Never run against TiDB Cloud or any hosted database yet.** Likely questions for TiDB that only a live run can answer: multi-clause `ALTER TABLE` mixing `ADD COLUMN` and `ADD KEY` (migration 0002; TiDB restricts some multi-schema changes), `GET_LOCK` semantics (the AI quota depends on it; if unsupported the fallback would be a design change, for example a row lock on a single `ai_quota_lock` row, **not made**), `SELECT ... FOR UPDATE` blocking, the exact text of duplicate-key errors (`uq_ai_operations_job` is matched by name), foreign-key enforcement, `utf8mb4_unicode_ci` case-insensitivity, `max_allowed_packet` / transaction size limits for 5 MiB rows, and the connection cap. Migrations can be applied statement by statement as an owner decision if only the multi-clause `ALTER` fails; applied files must never be edited.
* A real incompatibility would require an owner decision (change the SQL or the host). Mirro's SQL was not weakened to fit any candidate.

### 9.5 Memory (production processes, measured 2026-12-24)
Method (`tests/perf/memory-measure.mjs`, output `docs/perf-phase9b-memory.json`): the real `npm start` in production mode on a simulated platform PORT against `mirro_test_db`, driven only through the public port, each of the three Node processes sampled from outside (PowerShell `WorkingSet64` and `PrivateMemorySize64`, three samples, largest total). Browser and MySQL excluded. Windows working set is trimmed by the OS, so single samples jump by tens of MiB.

| State | API | Realtime | Worker | Total working set |
|---|---|---|---|---|
| Just started, idle | 82 | 76 | 74 | 232 MiB |
| One board, 200 objects, 1 client | 66 | 65 | 62 | 194 MiB |
| 200 + 2,000-object boards loaded, 2 clients | 67 | 104 | 62 | 233 MiB |
| 2,000-object board, 11 clients, live edits | 68 | 92 | 62 | 222 MiB |
| Same plus 300 comment threads and replies listed | 86 | 88 | 63 | 237 MiB |
| Clients gone, 12 s later | 86 | 89 | 63 | 238 MiB |

Reading: about 60 to 105 MiB per process, **about 190 to 240 MiB in total, below 512 MiB with roughly 2x margin on this machine**. That does not prove it fits Render's free instance: Linux resident memory differs, the shared 0.1 CPU shapes behaviour, and a big import or burst can raise the heap. Mitigation if needed: `NODE_OPTIONS=--max-old-space-size=...` per service or `DB_POOL_SIZE=2`. The API process grew from about 67 to 86 MiB while serving 300 comment threads. Idle rooms are unloaded after `REALTIME_ROOM_IDLE_MS`; nothing leaked visibly in the 12 s after disconnect (a longer soak was not run).
Database connections: default `DB_POOL_SIZE=3` per process gives at most 9 plus one for a migration run, one GET_LOCK-holding worker connection counted in that. Lower `DB_POOL_SIZE` to 2 if the host allows few connections.

### 9.6 Repository readiness update (Phase 9B; still no `git init`, remote or push)
* `CLAUDE.md` (private working rules with machine details) is now git-ignored; its public replacement is `docs/DEVELOPMENT.md`, linked from the README.
* Machine-specific text was removed from public files: the personal MySQL service name, the personal path in the `db:*` error messages, `.env.example` default port (now 3306). The optional Windows MySQL helper under `scripts/mysql/` keeps its documented default folder (`D:\mirro-mysql-data`, editable in `common.ps1`).
* `tests/e2e/capture-screenshots.mjs` and `tests/e2e/lib/mask.mjs`: every screenshot is taken after token-like runs (20 or more URL-safe characters) in text and input values are replaced by bullets; a remaining match aborts the capture (verified on a synthetic page with a join link in text and in an input). The earlier hand-masked `06-share-dialog.png` was not regenerated (the app was not running on the development port); regenerate it with the script when convenient.
* Throw-away Git directory outside the project: **411 files** would be committed (`.env`, `.env.*`, `CLAUDE.md`, `client/dist*`, `node_modules`, test results are ignored). Secret scan of those files (live values of `JWT_SECRET`, `INTERNAL_SECRET`, `DB_PASSWORD`, `GEMINI_API_KEY`, key shapes, private keys, JWT-like strings, personal paths and e-mail): **no hits**; nothing printed.
* Proposed first commits: (1) repository scaffolding and docs, (2) shared/database/server/realtime/worker, (3) client, (4) tests and scripts, (5) deployment files (`render.yaml`, `.node-version`, `docs/DEPLOYMENT.md`).
