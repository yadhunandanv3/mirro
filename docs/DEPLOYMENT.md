# Deployment guide (Render free web service + hosted MySQL-compatible database)

**Current status (2026-12-27): deployed.** The application runs on Render (a single free web service, region Singapore) with TiDB Cloud Starter as the database. The production database was migrated with the numbered migrations and a restricted runtime account was created and verified. Production verification runs are listed in the README ("Verification evidence"). **This document is kept as the setup reference for a fresh deployment**; it was written before the first deployment, so passages that describe things as "prepared", "not done" or "nothing created" are historical wording. Items marked **[verify]** were facts from the hosts' documentation or assumptions to be checked on a first real deployment (see "Verification checklist"). Reference documentation (read 2026-12-24): [Render Blueprint reference](https://render.com/docs/blueprint-spec), [Render health checks](https://render.com/docs/health-checks), [Render web services](https://render.com/docs/web-services), [Render Node version](https://render.com/docs/node-version), [Render free instances](https://render.com/docs/free).

## 1. Architecture

```
Browser ──HTTPS/WSS──> Render edge (TLS) ──> ONE public port (PORT, 10000 on Render)
                                               Express API process (0.0.0.0:PORT)
                                                 ├─ /                static React build (client/dist), SPA fallback
                                                 ├─ /api/*           REST API (incl. /api/eval/*, /api/health)
                                                 └─ /ws              WebSocket upgrade -> byte tunnel ─┐
                                                                                                     ▼
                                      Realtime process (127.0.0.1:5001, private)  <── internal HTTP gateway (INTERNAL_SECRET)
                                      AI worker process (127.0.0.1:5002, private, health only)
                                      All three ──TLS──> hosted MySQL-compatible database (3 small pools)
```
* `npm start` (`scripts/start-all.mjs`) starts the three processes. The host's `PORT` belongs to the API only; the launcher passes `REALTIME_PORT` / `WORKER_PORT`, `REALTIME_HOST=127.0.0.1` / `WORKER_HOST=127.0.0.1`, the matching internal URLs, and **removes `PORT`** from the realtime and worker environments. It refuses to start if two ports would be equal.
* The realtime process and the worker are **not reachable from outside the container**; the browser never talks to them directly.
* The proxy is `server/src/wsProxy.js` (design notes in `docs/REALTIME_PROTOCOL.md`, "Public /ws proxy"). Only `GET /ws` is tunnelled, the destination is fixed by configuration, the Origin is checked (same origin as the Host header, or `CORS_ORIGIN`), cookies and Authorization headers are not forwarded, and the internal `/internal/*` gateway is never exposed.
* Exactly one authoritative realtime writer: one container, one realtime process. **Do not scale this service to more than one instance** (the free plan cannot).

## 2. Build, start, runtime
| | |
|---|---|
| Runtime | Node 22. Pin it with the `.node-version` file (contains `22`) and/or `NODE_VERSION=22` **[verify]** |
| Build command | `npm ci --include=dev && npm run build` (the Vite build needs devDependencies even when `NODE_ENV=production`) |
| Start command | `npm start`. Migrations are **not** run at start: they are applied once by hand with the admin database account before the first deploy (section 10), so the service can run with a restricted account (the migration runner needs CREATE/ALTER rights even when nothing is pending). |
| Health check path | `/api/health` (200 when the database answers; 503 otherwise) |
| Plan | `free` only. No disk, no extra services, no paid add-ons |
| Region | `singapore` (next to the TiDB Cloud Starter database in AWS Singapore) |

`render.yaml` in the repository root describes exactly this. It is a Blueprint for a single free web service; secrets use `sync: false` (Render asks for them) or `generateValue: true`. It has not been applied.

## 3. Environment variables (names only; never commit values)
Required:
`NODE_ENV=production`, `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_SSL=true`, `DB_SSL_REJECT_UNAUTHORIZED=true`, `JWT_SECRET`, `INTERNAL_SECRET`, `TRUST_PROXY=1`.

AI: `AI_PROVIDER=gemini`, `GEMINI_API_KEY`, `GEMINI_MODEL`. Optional limits: `AI_RPM_LIMIT` (default 10), `AI_DAILY_LIMIT` (default 400). Without a key the AI honestly reports "not configured"; nothing else breaks.

Evaluation: `EVAL_ENABLED=true` turns on the company's REST hooks (`/api/eval/session`, `/api/boards/{id}/objects...`). It must be `true` on the service for the automated check; any other value returns 404 for those routes.

Hosted-database health probes: `PROBE_TIMEOUT_MS=3000` and `DB_PROBE_TIMEOUT_MS=3000` (defaults 1500 ms; see `docs/PRODUCTION_READINESS.md` 9.10 for the measurements behind this; `render.yaml` sets them). Optional: `DB_POOL_IDLE_TIMEOUT_MS` (default 60000; idle pooled connections are closed, 0 disables), `ALLOWED_HOSTS` (see "Origin handling" below), `DB_POOL_SIZE` (default 3 per process, so 9 connections plus one for a migration), `COOKIE_SAMESITE` (default `lax`; same origin needs nothing else), `COOKIE_SECURE` (defaults to true in production), `CLIENT_DIST_DIR` (**not needed**: `npm start` finds `client/dist` itself, resolves a relative value against the project root, and in production **refuses to start** if the build is missing; `SERVE_CLIENT=false` runs the API alone), `WS_PROXY_MAX_CONNECTIONS` (default 400), `WS_PROXY_CONNECT_TIMEOUT_MS`, `RATE_LIMIT_ENABLED`, `REALTIME_PORT` / `WORKER_PORT` (defaults 5001 / 5002), `NODE_OPTIONS` (for example `--max-old-space-size=160`).

Not needed and must stay **unset** on Render: `PORT` (Render sets it), `VITE_API_URL`, `VITE_WS_URL` (the client then uses its own origin and `wss://<host>/ws`), `DB_SERVER_PUBLIC_KEY_FILE` (local-only), `CORS_ORIGIN` (the page's own origin is accepted automatically; set it only if another site must call the API), `REALTIME_INTERNAL_URL` (the launcher sets it).

**Origin handling (single origin).** Because the page, the API and `/ws` share one host, no `CORS_ORIGIN` is needed: a request counts as same-origin when its `Origin` header names exactly the `Host` header the server received. Only the real `Host` header is used; `X-Forwarded-Host` and similar headers are never read. This applies to the refresh/logout CSRF guard and to the `/ws` proxy (which then drops `Origin` on the private loopback hop, where only the API can connect). Optional hardening: set `ALLOWED_HOSTS` to the public hostname(s); a same-origin page whose `Host` is not listed is then refused (blocks a DNS-rebinding page that points its own hostname at the service). Authentication is unchanged either way: the access token is the first WebSocket message, and refresh needs the HttpOnly cookie plus the `X-Requested-With` header.

**Why `TRUST_PROXY=1`:** behind Render's proxy every request would otherwise appear to come from one address, and the per-IP rate limits (login, register, evaluation) would apply to all users together. `TRUST_PROXY` is a number of proxy hops **[verify that 1 is right on Render by checking the client IP in a request log]**.

## 4. Database
* Use a **dedicated, empty** database and a user that has rights on it. TLS must be on and verified (`DB_SSL=true`, `DB_SSL_REJECT_UNAUTHORIZED=true`; Node uses its built-in public CA list, so a database certified by a public CA needs no extra file **[verify for the chosen database]**).
* Before the first deploy run the compatibility check from your own machine against the candidate database (it creates and drops only its own `mirro_compat_*` tables, and applies the migrations when the database is empty):
  ```powershell
  $env:DB_HOST='...'; $env:DB_PORT='...'; $env:DB_USER='...'; $env:DB_PASSWORD='...'; $env:DB_NAME='...'; $env:DB_SSL='true'
  npm run db:compat
  ```
  (or put the values in a local `.env` that is never committed). Any `FAIL` is a real incompatibility and needs a design decision; see "Database compatibility" in `docs/PRODUCTION_READINESS.md`.
* Migrations: applied by hand with the admin account (section 10, step 4): `node database/migrate.js --no-create-db`; check with `node database/check.js`. On TiDB the runner sends `ALTER TABLE` clauses one at a time automatically (detected from the server version); the migration files and their checksums are unchanged.
* Limits to confirm on the host: `max_allowed_packet` (at least 16 MiB recommended; a 2,000-object snapshot row is about 0.42 MB, a 5 MiB row is tested), the maximum number of connections (Mirro needs up to 3 pools of `DB_POOL_SIZE`), storage quota, and what happens at the quota (a database that refuses writes makes saving fail visibly; Mirro never claims "Saved" without a commit).

## 5. WebSocket and TLS
Render terminates TLS; the browser connects to `wss://<host>/ws` on the same host as the page. Inside the container the proxy speaks plain HTTP to the realtime process on loopback. No certificate handling is needed in the application. Render documents WebSocket support for web services **[verify end to end with the checklist]**. A free service spins down after 15 minutes without inbound traffic (WebSocket messages count as traffic) and restarts at any time, so the realtime process restarts; clients reconnect with back-off and nothing acknowledged is lost, because every acknowledgement follows a MySQL COMMIT.

## 6. Gemini free tier
Use the free-tier API key and model only, with billing disabled in Google AI Studio. Mirro reserves every request in `ai_usage_log` before calling the provider (10 per minute, 400 per day by default, retries count, no fallback model, invalid output is never retried). The mock provider is refused outside `NODE_ENV=test`. Do not run the live smoke script on a deployment unless you intend to spend the real request budget.

## 7. Known free-host limitations
* **Cold start:** after 15 idle minutes the service stops; the next request wakes it (expect tens of seconds to about a minute **[verify]**), then migrations run again (a no-op) and three processes start. The company's automated check must tolerate the first request being slow. Do **not** add uptime pings or other tricks to keep it awake; that circumvents the free tier's rules.
* **0.1 CPU / 512 MB:** local numbers do not predict hosted speed. Measured locally (Windows, production processes): about 190 to 240 MiB working set for all three processes together, including a 2,000-object board with 11 clients and 300 comment threads (`docs/perf-phase9b-memory.json`). Linux resident memory can differ; the margin to 512 MB is likely but **unverified on Render**.
* **Ephemeral filesystem:** nothing is written to disk (all state is in MySQL).
* **One instance:** no horizontal scaling (single realtime writer).
* **Rate limits** are per process and in memory (reset on restart).

## 8. Verification checklist after the first deploy (all unverified until done)
1. `GET https://<host>/api/health` returns 200 with database, realtime and worker `up`.
2. `https://<host>/` and `https://<host>/board/<id>` load (SPA refresh works).
3. Register, sign in, reload (refresh cookie), sign out; create a workspace and a board; open a share link in a second browser.
4. Two browsers on one board synchronise (this proves `wss://<host>/ws` through Render's proxy).
5. `POST https://<host>/api/eval/session` returns the five keys; create, list and patch objects with the owner and viewer tokens.
6. Restart the service from the dashboard; confirm clients reconnect and nothing acknowledged is missing.
7. Open the evaluation browser link (`#eval_token=` fragment) for a board.
8. One 2,000-object board loads in a browser and stays responsive (measure; do not assume).
9. **One** approved live AI request (counts against the free quota).

## 9. Recovery and rollback
* **Bad deploy:** in Render use "Rollback" to the previous deploy, or redeploy the previous Git commit. Migrations are additive; never edit an applied migration (the runner refuses a checksum mismatch). A rollback to code older than the newest migration is safe only because the migrations only add columns, tables and keys.
* **Service will not start:** read the log: `[start-all] <service> exited` names the failing process; configuration errors print variable names only. A missing `JWT_SECRET` / `INTERNAL_SECRET` fails the start in production.
* **Database unavailable:** `/api/health` answers 503, the board shows "Offline/Not saved", and the browser outbox keeps unsynced edits until the database returns.
* **Data loss protection:** hosted-database backups are the host's responsibility (confirm what the free tier offers **[verify]**); Mirro keeps board versions (`docs/VERSION_HISTORY.md`) but they live in the same database.
* **Secrets leaked:** rotate `JWT_SECRET` (signs everyone out), `INTERNAL_SECRET`, `DB_PASSWORD`, and the Gemini key at their sources, then update the service environment.

## 10. Render deployment checklist (exact, for this repository)
This checklist was written before the first deployment and has since been carried out (Render service created from `render.yaml`, production database migrated, restricted runtime account created and verified). It is kept unchanged as the exact procedure for a new deployment. Hosted-database behaviour was first validated on an isolated TiDB Cloud Starter test database (see `docs/PRODUCTION_READINESS.md` section 9).

**1. Method.** Blueprint (`render.yaml` in the repository root): Render dashboard, New, Blueprint, pick the GitHub repository `yadhunandanv3/mirro`, branch `main`. A manual Web Service with the same values also works; the Blueprint is preferred because the file is reviewed in Git. Confirm every field against the current Blueprint reference first.
**2. Build command:** `npm ci --include=dev && npm run build`
**3. Start command:** `npm start`
**4. Root directory:** the repository root (leave empty).
**5. Node.js:** 22 (`.node-version` contains `22`; `NODE_VERSION=22` is also set).
**6. Region:** Singapore (`region: singapore` in the file).
**7. Instance:** plan `free` (512 MB, 0.1 CPU; spins down after 15 idle minutes). No disk, no database service, no paid add-on.
**8. Health check path:** `/api/health`.

**Environment variables (exact names).**
* *Generated by Render (`generateValue: true`, created once, never shown in Git):* `JWT_SECRET`, `INTERNAL_SECRET`. Render also injects `PORT`.
* *Fixed values in `render.yaml`:* `NODE_VERSION=22`, `NODE_ENV=production`, `TRUST_PROXY=1`, `DB_SSL=true`, `DB_SSL_REJECT_UNAUTHORIZED=true`, `DB_POOL_SIZE=3`, `PROBE_TIMEOUT_MS=3000`, `DB_PROBE_TIMEOUT_MS=3000`, `AI_PROVIDER=gemini`, `EVAL_ENABLED=true`.
* *Manual values (Render asks; `sync: false`):* `DB_HOST` (the TiDB host), `DB_PORT` (`4000`), `DB_USER`, `DB_PASSWORD`, `DB_NAME` (`mirro_production`), `GEMINI_API_KEY`, `GEMINI_MODEL`.
* *Must stay unset:* `PORT` (Render sets it), `VITE_API_URL`, `VITE_WS_URL`, `DB_SERVER_PUBLIC_KEY_FILE`, `CORS_ORIGIN`, `REALTIME_INTERNAL_URL`, `WORKER_INTERNAL_URL`, `CLIENT_DIST_DIR`, `SERVE_CLIENT`, `COOKIE_SECURE` (defaults to true in production), `MIRRO_REMOTE_TEST_DB`, `MIRRO_TEST_SLOW_DB`, `MIRRO_PROBE_SELFTEST`, `REALTIME_DEV_ENABLED`, `AI_PROVIDER=mock`.
* *Optional, only after the first deploy:* `ALLOWED_HOSTS=<your-service>.onrender.com` (narrows same-origin acceptance to your hostname), `DB_POOL_IDLE_TIMEOUT_MS` (default 60000, leave).

**13. New production secrets.** Let Render generate `JWT_SECRET` and `INTERNAL_SECRET` (`generateValue`). Do not reuse the local ones. If you prefer your own, generate them locally and paste them only into the Render form, never into chat or a file: `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`. The `GEMINI_API_KEY` must be the free-tier key with billing disabled in Google AI Studio.
**14. Verified database TLS.** `DB_SSL=true` and `DB_SSL_REJECT_UNAUTHORIZED=true` are the exact settings with which TLS 1.3 with certificate verification was proven against TiDB Cloud Starter (Node's built-in CA list; no certificate file). Never set the second one to `false`.
**15. Production URL and WebSocket.** Nothing to configure: the page and `/api` share one origin, and the browser connects to `wss://<host>/ws` on the same host; the API tunnels it to the private realtime process. The URL is known only after the first deploy.
**16. Evaluation mode for the graders.** `EVAL_ENABLED=true` (already in the file). The graders call `POST https://<host>/api/eval/session`, then `GET`/`POST /api/boards/{id}/objects` and `PATCH /api/boards/{id}/objects/{id}` with the returned Bearer tokens. A free service that has been idle needs up to about a minute to wake; the first request may time out for an impatient client. Do not add pings.
**17. Migrations, safely (step by step, from your own PC, not on Render):**
 1. In the TiDB console create the empty database `mirro_production` (already done) and note that no Mirro table exists yet.
 2. With the **admin** account (the console's root-style user) run, from the repository root, with `DB_HOST`, `DB_PORT=4000`, `DB_USER`, `DB_PASSWORD`, `DB_NAME=mirro_production`, `DB_SSL=true`, `DB_SSL_REJECT_UNAUTHORIZED=true` and `DB_SERVER_PUBLIC_KEY_FILE` empty, set only in that PowerShell process (hidden password prompt; the owner's local helper script, kept outside the repository, does exactly this): `node database/migrate.js --no-create-db`, then `node database/migrate.js --no-create-db` again (everything must say "skip"), then `node database/check.js` (7 migrations, 17 tables).
 3. Only then create the restricted runtime account (below) and give its credentials to Render.
**Restricted production credentials (written before the account existed; the restricted runtime account has since been created and verified).** The account used for validation is an administrative one. TiDB Cloud Starter has an SQL Users page with built-in roles (Database Admin, Read-Write, Read-Only); user names carry a cluster prefix. Mirro's running services need `SELECT, INSERT, UPDATE, DELETE` on `mirro_production` only (they also use `GET_LOCK`, transactions and `SELECT ... FOR UPDATE`, which need no extra right) and never run DDL, so a Read-Write role limited to `mirro_production` is enough **if it can be scoped to that database** (a built-in role may cover the whole cluster; then create the user with `CREATE USER` and `GRANT SELECT, INSERT, UPDATE, DELETE ON mirro_production.* TO ...` as the admin). The admin account is used only for step 17.2 and for later migrations. Exact statements and the rights test are in `docs/PRODUCTION_READINESS.md` 9.12. The test and probe tools in `database/` and `tests/perf/` deliberately refuse `mirro_production`, so the restricted account is verified by `SHOW GRANTS` in the TiDB console and by the deployed service itself (health check, registration, a saved board).
**18. Startup and memory.** `npm start` starts three processes: measured locally about 190 to 240 MiB working set in total (Windows, 2,000-object board, 11 clients, 300 comment threads); Render's limit is 512 MB, so the margin is likely but **unverified on Linux**. The first request after a spin-down pays the process start (a few seconds) plus a new database connection (about 0.3 s on this host); the cold-start total on Render is unmeasured.
**19. Verify the deployment** with the checklist in section 8, in this order: health, SPA, register and sign in, two browsers (proves `wss`), evaluation session and objects, restart from the dashboard, one 2,000-object board, then one approved live AI request. `npm run test:eval -- --base-url https://<host>` runs the evaluation smoke test against the deployment (it creates evaluation sessions there).
**20. Rollback and troubleshooting.**
* Bad deploy: Render, Events, Rollback to the previous deploy. Migrations are additive, so older code still runs.
* Build fails: check that the build command is exactly the one above (devDependencies are required) and `NODE_VERSION=22`.
* The service restarts or shows 503: read the log; `[start-all] <service> exited` names the failing process; `/api/health` 503 means the database is unreachable (check `DB_HOST`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, and that the TiDB cluster is not paused or over its free quota).
* Login works but nothing saves: the tables are missing (step 17 not done) or the runtime account lacks DML rights on `mirro_production`.
* A request fails once after a quiet period: expected at most once; idle connections older than 60 s are closed and reopened (section 9.10 of the readiness document).
* Secrets leaked: rotate in this order: database password (TiDB console), `JWT_SECRET` and `INTERNAL_SECRET` (Render; signs everyone out), Gemini key.
