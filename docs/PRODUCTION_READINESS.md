# Production readiness (Phase 9A audit, updated in Phase 9B)

**Phase 9B update (2026-12-24):** the single-port architecture is implemented (API serves the client and tunnels `/ws` to a private realtime process), the PORT collision is fixed, a hosted-database compatibility check exists, and memory was measured. See section 9. Sections 1 to 8 below were written in Phase 9A; statements about a missing `/ws` proxy are superseded by section 9 and `docs/DEPLOYMENT.md`.

Audit date: 2026-12-24. **Status note (updated in Phase 9I): the audit text below is from 2026-12-24 and predates the Render deployment of commit `304ccaa`; later fixes are not deployed (superseded: the application was redeployed and verified in production at commits `f3a2ee3` and `48f4278`, see `docs/PROGRESS.md`, Phases 9K to 9O).** This document says what the code does today, what was fixed in Phase 9A, and what is still open. Environment variable **names** only; never values.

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
Run in an isolated copy under the system temp folder (never touching the repository folder or its `node_modules`): see section 7 of this file for the recorded result.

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

### Result (2026-12-24, isolated copy under the system temp folder, since deleted; the repository folder and its `node_modules` untouched)
* Copy made without `node_modules`, `.env*` and build output; `npm ci` installed 447 packages in 19 s from `package-lock.json` (no errors; deprecation warnings only); `npm run build` succeeded in about 1 s and produced `client/dist/index.html`.
* Started with `npm start` (the new launcher) in production mode against `mirro_test_db`, other ports, `CLIENT_DIST_DIR` set, no `VITE_*` variables: `GET /api/health` 200 with database, realtime and worker all "up"; realtime and worker `/health` 200; `/` and `/board/<id>` return the SPA page; `/api/nope` 404 JSON; `POST /api/eval/session` 404 (flag off by default); worker reported honestly "AI is not configured" (no Gemini key supplied) and did not fall back to the mock; realtime dev echo off. The launcher stopped all three processes on SIGTERM.
* The built bundle (4 files) contains none of the values of `JWT_SECRET`, `INTERNAL_SECRET`, `DB_PASSWORD` or `GEMINI_API_KEY`. It still contains the strings `localhost:5000` and `localhost:5001`: they are the **development** fallbacks in `client/src/lib/config.js` and are not used by a production build without `VITE_*` variables (proved by the same-origin result above and by `client-production-config.test.js`).
* Not verified: a hosted database (TLS), a real reverse proxy with `wss`, a host's `PORT` injection, Node versions other than 22.

## 8. Public repository readiness (historical: the state on 2026-12-24; the repository has existed since Phase 9C and the application has been deployed since Phase 9E)
Method: a throw-away git directory **outside the project** (`--git-dir` in the temp folder, work tree the repository folder) listed what `git add .` would include under the real `.gitignore`: **397 files**. No `.git` folder was created in the repository folder.
* **Would be committed:** `client/`, `server/`, `realtime/`, `worker/`, `shared/`, `database/` (including the seven migrations), `scripts/` (including the MySQL helper scripts, which contain no credentials), `tests/` (unit, integration, e2e, smoke, eval), `docs/` (including the screenshots and the `perf-*.json` benchmark data), `README.md`, `CLAUDE.md`, `package.json`, `package-lock.json`, `eslint.config.js`, `vitest.config.js`, `.gitignore`, `.env.example`.
* **Ignored (verified with `git check-ignore`):** `.env`, `.env.backup-before-dedicated-mysql`, `node_modules/`, `client/dist/`, `test-results/`. The MySQL data folder (`DataDir` in `scripts/mysql/common.ps1`, outside the repository) (data directory and `root.cnf`) is outside the project folder.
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
* Machine-specific text was removed from public files: the personal MySQL service name, the personal path in the `db:*` error messages, `.env.example` default port (now 3306). The optional Windows MySQL helper under `scripts/mysql/` keeps its documented default folder (the data folder (`DataDir` in `scripts/mysql/common.ps1`, outside the repository), editable in `common.ps1`).
* `tests/e2e/capture-screenshots.mjs` and `tests/e2e/lib/mask.mjs`: every screenshot is taken after token-like runs (20 or more URL-safe characters) in text and input values are replaced by bullets; a remaining match aborts the capture (verified on a synthetic page with a join link in text and in an input). The earlier hand-masked `06-share-dialog.png` was not regenerated (the app was not running on the development port); regenerate it with the script when convenient.
* Throw-away Git directory outside the project: **411 files** would be committed (`.env`, `.env.*`, `CLAUDE.md`, `client/dist*`, `node_modules`, test results are ignored). Secret scan of those files (live values of `JWT_SECRET`, `INTERNAL_SECRET`, `DB_PASSWORD`, `GEMINI_API_KEY`, key shapes, private keys, JWT-like strings, personal paths and e-mail): **no hits**; nothing printed.
* Proposed first commits: (1) repository scaffolding and docs, (2) shared/database/server/realtime/worker, (3) client, (4) tests and scripts, (5) deployment files (`render.yaml`, `.node-version`, `docs/DEPLOYMENT.md`).

### 9.7 First live TiDB Cloud Starter check (Phase 9D, database `mirro_compat`): 11 passed, 5 failed; causes and fixes
* **Real incompatibility, fixed in the runner (files untouched):** TiDB rejects a multi-clause `ALTER TABLE` whose later clause uses a column added by an earlier clause of the same statement (error 1054 "Unknown column prev_token_hash", migration 0002; 0005 and 0007 have the same shape). `database/lib/runner.js` now sends such statements one clause at a time, in the same order, when the server identifies itself as TiDB (`splitAlter: 'auto'`; `--split-alter` / `--no-split-alter` force it). A clause whose column or index already exists is skipped, so an interrupted run can be repeated. Migration files and checksums are unchanged. MySQL is unaffected (whole files, as before).
* **Defect in the check itself, fixed:** the scratch table `restrict_child` did not name a character set, so on TiDB it differed from its parent (`ER_FK_INCOMPATIBLE_COLUMNS` 3780); the failure then cascaded into the blob, Yjs and foreign-key steps. Every scratch table now declares `utf8mb4` / `utf8mb4_unicode_ci`, as all real tables already did. No check was weakened.
* New step in `db:compat`: the dependent-ALTER shape, reported as a WARN if the one-statement form is refused and a FAIL unless the clause-by-clause form works.
* Tests: `tests/unit/sql-split.test.js`, `tests/integration/migration-split.test.js` (the real SQL of 0002, 0005, 0007 applied clause by clause to scratch copies yields the same columns, order and indexes as the real tables).
* **Not yet verified on TiDB after the fix:** run the helper against the new empty database `mirro_compat_v2`.

### 9.8 Result of the corrected TiDB check and the integration validation tooling (Phase 9D)
* **`db:compat` against the empty TiDB Cloud Starter database `mirro_compat_v2`: 17 checks, 16 PASS, 1 WARN, 0 FAIL, exit 0** (reported by the owner from a manual run; the output was not pasted here). All seven migrations applied (ALTER TABLE sent clause by clause) and all 17 tables were verified; the dependent-ALTER step passed. The one WARN is the expected "single multi-clause statement is refused here" notice (or, if it appeared on the TLS line, a local-only note; confirm from the owner's output).
* **Suites against a remote test database:** `MIRRO_REMOTE_TEST_DB=<name>` switches `tests/helpers/api.js` (and the tests that checked for the literal local name) to an isolated hosted database. It is accepted only for a name that contains `test` or `compat` (never `mirro_db` or a production name), a non-loopback host and verified TLS (`tests/unit/compat-check.test.js`). The runner only issues `CREATE DATABASE` when the database is missing.
* **`database/latency-check.js`:** measures connection time, `SELECT 1`, autocommit insert, a persistence-style commit (BEGIN, 2 KB insert, COMMIT), a three-statement transaction, `GET_LOCK`, 420 KB snapshot write/read, 5 MiB write/read and 10 concurrent sessions, with the same target guards. Local MySQL baseline on this machine: commit about 11 to 25 ms median, `SELECT 1` 0.2 ms, 5 MiB write about 0.9 s.
* Helper (outside the repository, owner runs it): a helper script (stages: status, migrate twice, latency, `tests/integration`).

### 9.9 Diagnosis of the first hosted-database integration run (Phase 9D)
Run against the isolated TiDB Cloud Starter test database (about 51 ms round trip, commit about 173 ms): 440 tests, 429 passed, 11 failed in 8 files, plus one "Connection lost" error while closing a pool. **No TiDB incompatibility was found by this run.** To separate causes, the same suites were also run locally with MySQL behind `tests/perf/db-latency-proxy.mjs` (a delaying TCP proxy; about 63 ms round trip, Windows timer steps make 31 or 62 ms the only choices). Four of the failures reproduced there with the same messages, which confirms their causes.

| Failure | Cause | Status | Kind |
|---|---|---|---|
| `realtime-lifecycle`: closed 4408 | the test opened two sockets, then authenticated the first (several database round trips); the second sat idle past the harness's 400 ms authentication timer and was closed by design | **confirmed** (reproduced with the old test under the proxy, fixed) | test timing assumption |
| `versions-restore`: reading `doc` of undefined | a room with no connection is unloaded 300 ms after its last slot (harness setting); the test then asked the registry for it | **confirmed** (reproduced, fixed by holding a connection) | test timing assumption |
| `mirro-provider`: 2 <= 1 | the other client receives an edit BEFORE it is committed; the baseline row count was read after a fixed 150 ms, before the 173 ms commit | **confirmed** (reproduced, fixed by waiting for the acknowledgement; the no-echo assertion is unchanged) | test timing assumption |
| `ai-pipeline`: requeued 2 | an earlier test claims a job by hand and leaves it `running` with a 3 s lease; with a slow database the lease expires during a later test and its `reap()` requeues that job too | **confirmed** (reproduced, fixed by closing leftover running jobs of this file's own boards after each test) | test isolation |
| `realtime-compaction` 20, `eval-concurrency` sequential latency | 23 (or 76) strictly sequential steps of several round trips each; 20 s was sized for a local database | **confirmed** by arithmetic and the proxy run; limits scaled x5 for the hosted/simulated database only | test timing assumption |
| `api-comments` AI notification test, 300 s timeout | the test waited for the cross-file AI lock INSIDE the test, and other AI files held the lock for 265 to 430 s each against the hosted database | **confirmed** by the file timings (416 s, 431 s, 268 s); the wait now happens in a hook with the long timeout | test isolation (lock queue) |
| `api-comments`: three later tests got no `unreadCount` / `version` / `notifications` | after about 300 s of waiting, requests failed (the status was not printed) | **hypothesis, not proven**: pooled connections idle for 5 minutes were silently dropped by the cloud load balancer. The pool error "Connection lost: The server closed the connection" at `pool.end()` fits. The tests now print the real HTTP status and error code. | probable connection lifecycle (see 9.10: the host closes idle connections; the pool recovers) |
| `durability-phase7` 49-50: AI row still in the log | **not reproduced** locally, not even at 125 ms round trip | **open**. A real mechanism exists (a connection-less room can unload between steps, leaving the test with a stopped room whose compactions run against a stale sequence), so the test now holds a connection; it also reports every compaction result and snapshot in its failure message, so a rerun identifies the cause. | unknown until rerun |

**Production changes (separate from tests):**
* `shared/src/db/index.js`: **superseded by 9.10.** An earlier version of this change added TCP keep-alive probes after 30 s; the idle probe then showed both a keep-alive and a plain connection dead after 400 s, so the keep-alive setting was removed again (no measured benefit). See 9.10 for what the pool does now.
* `database/lib/runner.js` now issues `CREATE DATABASE` only when the database does not exist (Phase 9D, earlier).
No other application code changed. Test infrastructure changes: `lockAiTests` waits in 10 s slices; `MIRRO_REMOTE_TEST_DB` is limited to the single name `mirro_compat_v2` (plus a non-loopback host and verified TLS); `remoteTimeout()` scales two sequential-step limits for the hosted database only; the AI notification test takes the lock in a hook; leftover claimed jobs are closed per file; a keeper connection in two tests.

**Verification of the corrections:** locally 762 tests pass (58 files); the eight failing files also pass (48 + 160 tests) when run one after another against MySQL behind the latency proxy.
**Result of that confirmation (owner-run, 2026-12-25):** the eight files passed on TiDB (160 tests, 787 s). The idle probe is analysed in 9.10.

### 9.10 Idle connections on the hosted database: evidence, pool behaviour, hardening (Phase 9D)
**What was measured (owner-run, TiDB Cloud Starter, about 54 ms per query):** a plain raw connection and a raw connection with TCP keep-alive probes after 30 s were BOTH dead after 400 s idle; both failed within 0 to 1 ms.
* *Evidence:* the keep-alive setting made no difference, and the instant failure means the driver already knew the connection was closed (mysql2 refuses to queue a command on a closed connection) instead of waiting for a lost packet. So the connection was closed visibly, by the server or the network path, at some time during the 400 s. TCP keep-alive packets do not count as database activity, which is why they do not help against an application-level idle limit.
* *Not known:* whether the closing party is TiDB (an idle limit such as `wait_timeout`) or a load balancer, and the actual limit (only "less than 400 s" is known; "5 minutes" was an assumption). The new curve probe (`-Only curve`) tests idle times of 15, 30, 60, 120, 240 and 330 s and prints `wait_timeout`.
* The earlier probe's exit code 0 was correct for what it did (it only reported); it is superseded by the pool probe below, which returns 1 when the production pool does not recover.

**How the installed mysql2 (3.27.0) pool behaves (read from its source and confirmed by `tests/integration/db-pool.test.js`):**
* A pooled connection listens for its own `end` and `error` events; when the server closes an idle connection the pool removes it at that moment, so it is not handed out later, and the next request opens a new connection. With `SET SESSION wait_timeout = 2` the pool recovered on the first request (query and transaction). First request after an idle close: no failure.
* The case the pool cannot see is a connection that died WITHOUT any close notice (a silently dropped flow): the next request on it fails (or waits for a TCP error). Nothing in mysql2 validates a connection before handing it out.
* `idleTimeout` and `maxIdle` are inert by default: mysql2 starts its eviction timer only when `maxIdle` is below `connectionLimit`, and its default `maxIdle` equals the limit. Before this change Mirro's pools never evicted anything.
* `end()` resolves before the driver's internal lists are emptied, so shutdown must be verified on the server (done in the tests and the probe).

**Production change (one):** `createPool` now activates eviction: `maxIdle = poolSize - 1` and `idleTimeout = DB_POOL_IDLE_TIMEOUT_MS` (default 60000, 0 disables; a pool of 1 is left alone). Once a second mysql2 closes free connections idle longer than that and any free connection beyond `maxIdle`. Effect: a quiet pool hands out freshly opened connections, which bounds the window in which a silently dead connection could be reused to one minute (and the platform's own health checks keep one connection warm). Cost: a request after more than a minute of silence pays one new TLS connection (about 0.33 s on this host). **No retries were added anywhere**: a statement that fails on a dead connection fails once, visibly; transactions, inserts, CRDT writes, AI operations and restores keep their existing idempotency and ambiguity handling (`commitExternal` and the persistence retry look the row up before deciding; the API returns an error for that single request). Keep-alive packets and artificial queries were not added.
Tests: `tests/integration/db-pool.test.js` (9: eviction after the timeout, no eviction inside it, eviction off with 0, recovery after a server-side idle close including a transaction, a transaction whose connection is killed fails once with no retry and no leftover row, unique-key protection against a double write, binary round trip, connection limit never exceeded, clean shutdown seen from the server) and `tests/unit/shared.test.js` (settings reach the driver).

**Pool probe (owner-run, `tidb-integration.ps1 -Only pool`):** `tests/perf/pool-idle-probe.mjs` builds the production pool and a control pool without eviction, plus one retained raw connection, leaves all of them idle for 400 s, and then reports separately: the raw connection (information: expected dead), the control pool (information: shows whether mysql2 itself recovers from closed connections on this host) and the production pool (must pass): first query, transaction commit, 300 KB binary write and read, a real HTTP API request (register a synthetic user, then delete it), no leaked connections (open equals free, within the limit of 3) and, after `end()`, the database seeing zero of this probe's connections. Exit code 1 only if the production pool fails. It is limited to `mirro_compat_v2`, a scratch table and one synthetic user.

**Latency tolerance of the production timeouts (measured on the hosted test database; single runs, so ranges not guarantees):** new connection median 0.33 s (p95 0.68 s, 5 samples), query median 54 ms (p95 0.72 s, max 1.15 s, 60 samples), commit median 174 ms (p95 0.25 s, max 0.39 s), 420 KB snapshot read 0.18 s (p95 0.48 s), 5 MiB write and read about 1.3 s.
| Setting | Default | Verdict |
|---|---|---|
| pool `connectTimeout` | 5 s | enough (worst connect 0.68 s) |
| `REALTIME_AUTH_TIMEOUT_MS` | 5 s | enough (a few round trips, under 1 s); the harness value 400 ms is test-only |
| `REALTIME_INTERNAL_COMMIT_TIMEOUT_MS` | 10 s | enough (commit max 0.39 s, 5 MiB 1.4 s) |
| `REALTIME_SLOT_LIMIT_MS` (AI apply, restore) | 5 s | enough for a 2,000-object restore measured at 1.4 s on this host, but with about 3.5x margin only |
| `AI_LEASE_MS` / heartbeat | 120 s / 40 s | no concern |
| `PROBE_TIMEOUT_MS`, `DB_PROBE_TIMEOUT_MS` (health) | 1.5 s | **tight when a probe must also open a connection** (0.68 + 1.15 s worst observed). `render.yaml` sets both to 3 s for the hosted deployment; the defaults stay for local use. |
Nothing else was changed globally.

### 9.11 Hosted regression results and the last two failures (Phase 9D)
**Owner-run hosted results:** migration idempotency passed; the complete integration suite (files one after another): 453 of 455 tests, 30 of 32 files, 1477 s. The two failures were analysed here.

**The pool probe ran successfully twice on the hosted database (logs of 15:00 and 22:31); only the run at 21:50 failed, with `ER_ACCESS_DENIED_ERROR` before connecting.** Evidence on the idle question, which supersedes the open points of 9.10:
* `wait_timeout` on the hosted database is **28800 s**, so the idle closure is not the database's session timeout.
* After 400 s idle a **pool without eviction failed its first request with `ECONNRESET`** (both runs); in the second run the pool had noticed one of its three connections closing (all=2) but still handed out another dead one. A retained raw connection was dead too. So connections are dropped with no close notice (a network or gateway idle limit below 400 s; the exact limit is still unmeasured: run `-Only curve`).
* The **production pool (eviction on) recovered every time**: first query 0.9 s and 1.2 s (opening a new TLS connection), transaction, binary write and read, a real API request, no leaked connections, and the database saw all five probe connections closed after `end()`. This validates the eviction change on the real host.
* Access denied at 21:50: same code and options as the successful runs minutes earlier and later, so the likely cause is a mistyped password in that single invocation (every run asks again). **Likely, not proven.** The helper now runs a connection check (`database/ping.js`: one verified-TLS connection, `SELECT DATABASE()`) before any stage and stops with a plain message if the user name or password is refused.

**`db-pool.test.js`, "recovers on the first request after the SERVER closed an idle connection (session wait_timeout)":** a database-specific test assumption, not an application failure. The test made the server close an idle session with `SET SESSION wait_timeout = 2` and waited up to 8 s for the pool to be told. TiDB Cloud (wait_timeout 28800 s) did not close the session visibly in that time, so the premise never held. The test now runs only on MySQL (named as such), and a new test that works on both databases covers the hosted case: after `KILL CONNECTION` of an idle pooled connection, at most one request may fail (only with a connection-class error), nothing is retried, and the pool then serves a query and a transaction with no leak. The recovery guarantee of the production configuration itself is proven by the pool probe above.

**`realtime-gateway.test.js`, "simultaneous cold access ... loads the board once" (expected 29, received 30):** a test assumption plus a shared counter, not a defect in the single-flight loading. Mechanism: a room with no connection unloads after `REALTIME_ROOM_IDLE_MS` (300 ms in the harness, 60 s in production), and REST traffic does not extend that. With a database where authenticating a WebSocket takes several hundred milliseconds, the room created by the first REST request could be unloaded before the first browser was in, and the next arrival loaded the board again. The registry never had two rooms for the board at once: a `closing` room is awaited before a new one is created. **Status: the mechanism is certain from the code and reproduced in a new deterministic test (idle 150 ms: the board is loaded two or three times in a row); that this exact mechanism caused the hosted +1 is not proven** (the hosted counter was global and no timeline was logged; it did not reproduce under delays of 63, 94 and 220 ms round trip). Changes: the cold-access test now runs on its own server with a 60 s idle time and counts loads **per board** (the failure message lists every load with its time), so it keeps asserting exactly one load and one room; a new test asserts the lifecycle property: after an unload the next arrivals create a new room, there is never more than one room for the board at once (sampled every 5 ms), the acknowledged object from before the unload is still there, the object written after it too, and MySQL holds both. No acknowledged edit can be lost by this path: the room flushes everything before it closes (`close()` waits for `persistence.flush`), and a REST write is answered only after its commit.
Production code changed in this step: none.

### 9.12 Hosted-database evidence summary and the production account (Phase 9E)
**What was run, by whom, against what (the isolated TiDB Cloud Starter database `mirro_compat_v2`, AWS Singapore, TLS 1.3 verified, about 54 ms per query):**
| Evidence | Source | Result |
|---|---|---|
| Compatibility check | owner-run helper | 16 PASS, 1 expected WARN (a single multi-clause `ALTER` is refused; the runner sends clauses one at a time), 0 FAIL; 7 migrations, 17 tables |
| Migration idempotency | owner-run, repeated | second run skipped everything |
| First full `tests/integration` run | owner-run | 429 of 440, 11 failed in 8 files (test timing and isolation; section 9.9) |
| Rerun of those 8 files after fixes | owner-run | 160 passed |
| Second full run, files one after another | owner-run | 453 of 455, 30 of 32 files; 2 failures (section 9.11) |
| Rerun of the 2 files after fixes | owner-run | 31 passed, 1 MySQL-only test skipped, 0 failed |
| Application pool, 400 s idle (two runs) | owner-run | pool without eviction: first request `ECONNRESET`; production pool (eviction on): recovered every time |
| Latency | owner-run | query median 54 ms (p95 0.72 s), commit median 174 ms (p95 0.25 s), new connection about 0.33 s |
**Local, not hosted:** 774 Vitest tests, `test:eval` 10 of 10, lint and build clean, and 121 browser tests through the single public port (run before the pool and test-isolation changes). **Never run on a hosted database:** the browser suite and anything against Render. **Not claimed:** that the complete hosted suite passed in one run, that anything is deployed, or any property of `mirro_production` (never touched).

**Restricted runtime account (reviewed, nothing created).** The accounts used so far are administrative. No Mirro service runs DDL (checked: no `CREATE`, `ALTER`, `DROP` or `TRUNCATE` in `server/src`, `realtime/src`, `worker/src`, `shared/src`), so the running service needs only `SELECT, INSERT, UPDATE, DELETE` on `mirro_production`; `GET_LOCK`, transactions and `SELECT ... FOR UPDATE` need no extra right. The migration runner does need DDL rights (it issues `CREATE TABLE IF NOT EXISTS schema_migrations` even when nothing is pending), which is why Render's start command no longer runs it. Plan, to be done by the owner as the admin once the database is migrated (**not executed**; names are examples, TiDB Cloud prefixes user names with the cluster prefix):
```sql
CREATE USER '<prefix>.mirro_app'@'%' IDENTIFIED BY '<new strong password, typed only in the console>';
GRANT SELECT, INSERT, UPDATE, DELETE ON mirro_production.* TO '<prefix>.mirro_app'@'%';
SHOW GRANTS FOR '<prefix>.mirro_app'@'%';
```
The console's SQL Users page can also create a user with a built-in Read-Write role; check with `SHOW GRANTS` that it is not wider than `mirro_production` before using it. Test of the account: after the first deploy, the health check, registration, saving a board and an AI-free evaluation session must work; a `CREATE TABLE` attempt by that account must be refused. If the restricted account causes any problem, the fallback is the admin account (works, wider than necessary).

### 9.13 Phase 9H independent QA and Phase 9I UI fixes
Summary, root causes, the aborted-request investigation and the verification table are in `docs/PROGRESS.md` (section "Phase 9H and 9I"). Status at that phase: fixes existed **locally only**; the application deployed at that time (commit 304ccaa) still had the defects until the fixed code was redeployed and retested (done later; see Phases 9K to 9O). One observation needs an owner decision (a cancelled session refresh followed by a return after more than 10 seconds can sign the user out).
