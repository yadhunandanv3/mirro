# Mirro deployment feasibility (Phase 0)

**Research date:** 2026-12-22. **Method:** official provider pages, read through a page-summarising fetch tool (so figures are "as summarised", not copied text). Where a page did not say something, this document says **not confirmed**.
**Nothing here has been signed up for, created, deployed or paid for.** No resource exists on any provider. Every hosting claim below is a *finding to re-check*, not a guarantee. Re-verify the numbers on the provider's page on the day you choose it.

## Phase 9B note (2026-12-24)

The single-port blocker named below ("no `/ws` proxy for single-port hosts") is **fixed in code**: see `docs/DEPLOYMENT.md`, `docs/PRODUCTION_READINESS.md` section 9 and `docs/REALTIME_PROTOCOL.md`. Hosted-database compatibility (TiDB Cloud Starter or another) is still **unverified**; `npm run db:compat` is ready to run against a dedicated empty candidate database. Render facts re-read on 2026-12-24 (render.com docs): web services use one public port (`PORT`, default 10000), `healthCheckPath` and `plan: free` are valid Blueprint fields, `.node-version` / `NODE_VERSION` pin Node, free instances are 512 MB / 0.1 CPU, spin down after 15 minutes without inbound traffic (HTTP or WebSocket messages), have an ephemeral filesystem and may restart at any time.

## 0. Phase 9A refresh (2026-12-24)

**Nothing was signed up for, created or deployed.** Facts below come from web searches of provider documentation on 2026-12-24 (search summaries, not full page reads; the "re-verify" rule above still applies). The older sections 2 to 6 are kept as written on 2026-12-22.

### 0.1 What changed or was re-confirmed
| Topic | Finding | Source |
|---|---|---|
| Render free web service | 750 free instance hours per user or team per calendar month, no rollover; spins down after 15 minutes without inbound traffic (HTTP requests **and WebSocket messages on an open connection** count as traffic); about one minute to spin up on the next request or new WebSocket connection; all free services are suspended when the hours run out; filesystem is ephemeral; **no free plan for background workers** (a third-party review claiming otherwise contradicts the official FAQ). | [Render: Deploy for Free](https://render.com/docs/free), [Do Render apps sleep](https://render.com/articles/do-render-apps-sleep-or-have-cold-starts) |
| TiDB Cloud Starter (MySQL-compatible) | Free for the first five instances per organisation: 5 GiB row storage and 50 million request units per month **per instance**; no credit card to start (a card is needed only for extra instances or a spend limit); when a free instance passes 5 GiB, **new connections are refused**. MySQL-compatible, not MySQL: JSON columns, `GET_LOCK` and `SELECT ... FOR UPDATE` must be proven on the real service (smoke V3). | [TiDB Cloud Starter limits](https://docs.pingcap.com/tidbcloud/serverless-limitations/), [select plan](https://docs.pingcap.com/tidbcloud/select-cluster-tier), [spend limit](https://docs.pingcap.com/tidbcloud/manage-serverless-spend-limit/) |
| Aiven | Free MySQL is **gone**: free databases are deleted on 21 December 2026; only free PostgreSQL remains (Mirro is MySQL-only). | [Aiven free MySQL page](https://aiven.io/free-mysql-database) |
| Other "free MySQL" hosts | Mostly vendor or affiliate listings with inconsistent dates (for example GoogieHost, a shared-hosting product): **not evaluated and not recommended** without live proof of transactions, row-level locks and TLS. Oracle and Azure ask for a card as a verification hold; Google Cloud needs a billing account. | [search summary](https://www.hostingadvice.com/how-to/best-free-mysql-hosting/) |
| MySQL version | One comparison page (a vendor with its own product) says MySQL 8.0 reached end of life in April 2026 and recommends 8.4. Mirro uses `caching_sha2_password`, which 8.4 keeps; Mirro on 8.4 is **untested**. | [Raff comparison](https://rafftechnologies.com/learn/compare/free-mysql-hosting) |
| Koyeb | One free web service per organisation (512 MB, 0.1 vCPU), scales to zero after 1 hour without traffic and this cannot be disabled; an open WebSocket is reported (third party) to keep it awake; credit-card requirement **not confirmed from Koyeb's own pages**; the site now says Koyeb is joining Mistral AI, so terms may change. | [Koyeb scale to zero](https://www.koyeb.com/docs/run-and-scale/scale-to-zero), [pricing](https://koyeb.com/pricing) |
| Oracle Cloud Always Free | Compute stays free, but **idle instances can be reclaimed** (documented thresholds: network under 20 percent; for Arm A1 also memory under 20 percent) and A1 usage above the free quota is disabled; card requirement not answered by the pages found. | [Always Free resources](https://docs.oracle.com/iaas/Content/FreeTier/resourceref.htm) |
| Cloudflare Pages | Static assets: free, 500 builds per month, 20,000 files; SPA fallback to `index.html` works when there is no top-level `404.html`; `_redirects` limited to 2,000 static plus 100 dynamic rules and **not applied to Functions**. Pages cannot host Mirro's WebSocket server. | [Pages limits](https://developers.cloudflare.com/pages/platform/limits), [serving pages](https://developers.cloudflare.com/pages/platform/serving-pages/) |

### 0.2 Mirro facts that drive the choice (measured or read from code)
* Three always-on Node processes (API, realtime, worker) plus MySQL. The worker needs no public port.
* A 2,000-object board snapshot is about 0.42 MB, far below TiDB's default 6 MiB row limit; version rows are the same size class. Larger boards were not measured.
* Connections: 3 services x `DB_POOL_SIZE` (default 3) = about 9 plus tooling.
* The API can now **serve the built client itself** (`CLIENT_DIST_DIR`), which gives same-origin pages and API and removes the third-party-cookie problem.
* The browser needs `wss://` to the realtime service. On a host with one public port, the API would have to **proxy `/ws` to the realtime process**; that proxy does not exist yet (Phase 9B, about half a day with tests).
* `npm start` starts the three processes (`scripts/start-all.mjs`), so one container can run all of them.

### 0.3 Recommended architecture (not verified, needs live testing)
**One free Render web service running everything, TiDB Cloud Starter for MySQL, Gemini free tier.**
* Render web service (Node): `npm ci`, `npm run build`, start `npm start` with `CLIENT_DIST_DIR=client/dist`. The API process is the public one (`PORT`); realtime and worker run in the same container on private ports; the API proxies `/ws` (Phase 9B work). Same origin for page, API and WebSocket.
* Database: TiDB Cloud Starter over TLS (`DB_SSL=true`, no `DB_SERVER_PUBLIC_KEY_FILE`).
* AI: `AI_PROVIDER=gemini`, free-tier limits unchanged.
* Cost: $0 if neither Render nor TiDB asks for a card at sign-up (Render's own page does not say; not confirmed).
**Limitations, exactly:** the service sleeps after 15 idle minutes and takes about a minute to wake, so it must be woken (a request) before the evaluation window and kept busy during it (an open WebSocket with the 25 s heartbeat counts as traffic); 0.1 CPU and 512 MB are shared by three Node processes and every board in memory, so the 2,000-object load time on that host is **unknown** and probably slower than the local 0.7 s; 750 hours per month is enough for one always-on service; free instances can be restarted at any time (rooms flush and clients resync); the free filesystem is ephemeral (Mirro stores nothing on disk).
**Unknowns that need a live test:** TiDB supports every SQL feature in the migrations and the pipeline (V3 against the real service), Render's WebSocket proxy under the 25 s heartbeat for ten minutes (V2), cold start timing, card requirement at sign-up, and whether three processes fit in 512 MB with a 2,000-object board and a 300-thread comment load.

### 0.4 Alternative architecture
**An always-on VM with Docker (Oracle Cloud Always Free Arm, or a Google Cloud free e2-micro):** all four pieces on one machine (real MySQL 8 in a container, or TiDB), a reverse proxy for HTTPS and WSS. No sleeping and a real MySQL, but: a card or billing account is needed for verification, Arm capacity and sign-up approval are uncertain, idle instances can be reclaimed, a domain name and certificate are needed (a free dynamic-DNS name with Let's Encrypt is possible), and the machine is the owner's to patch. This is the better technical fit and the worse "no card" fit.
**Not recommended:** splitting services across several free hosts (each free tier has its own idle policy and only one free web service; the worker has no free slot on Render); Koyeb (one free service, one-hour scale-to-zero, unconfirmed card); static hosts for the client plus a separate API origin (third-party cookie risk for the refresh cookie); free "MySQL" shared hosting.

### 0.5 If no genuinely free option works
If TiDB Starter fails the V3 checks and Oracle or Google need a card the owner will not give, **no fully free, always-on, no-card deployment is established**. The honest fallback is a paid MySQL or VM of a few dollars per month; that needs the owner's decision and is not used without approval.

## 1. What Mirro needs

| Need | Why |
|---|---|
| Static hosting with HTTPS | The React SPA |
| A Node service with public HTTPS | `server` (REST API and the four evaluation endpoints) |
| A Node service with long-lived WSS | `realtime` (10+ concurrent editors, connections open for many minutes, must not sleep during grading) |
| A Node process that only makes outbound calls | `worker` (polls MySQL, calls the LLM) |
| MySQL 8 compatible database | Transactions, `SELECT ... FOR UPDATE`, `GET_LOCK`, JSON columns, `LONGBLOB` values of 1 to 5 MB, TLS, about 10 connections across three services |
| Gemini API | Structured JSON output for the three AI features |

## 2. Findings per provider

### 2.1 Static hosting

| Provider | Free today? | Key limits | Proxy `/api` to another origin | Notes / source |
|---|---|---|---|---|
| Vercel Hobby | Yes | 100 GB transfer, 1M CDN requests, 100 deployments/day. **Terms: Hobby is for personal, non-commercial use.** Going over a limit can pause the team for about 30 days | Yes, `vercel.json` rewrites to external origins are documented. WebSocket proxying not mentioned. The fair-use page lists "proxies" as never fair use, which is ambiguous for API proxying | vercel.com/docs/plans/hobby, /docs/routing/rewrites |
| Netlify Free | Yes | 300 credits per month, hard limit, no auto-recharge (about 15 GB bandwidth or about 20 production deploys). When credits run out **all projects are paused** | Yes (`/api/* https://... 200`), proxy timeout 26 s. WebSocket through the proxy not mentioned | netlify.com/pricing, docs.netlify.com |
| Cloudflare Pages / Workers static assets | Yes | Pages: 500 builds per month, 25 MiB per file. Static asset requests free and unlimited on Workers | Pages proxy rules not documented on the limits page. A Workers proxy counts against 100k requests/day | developers.cloudflare.com/pages |

Card requirement: **not stated** on the pages read, for all three.

### 2.2 Compute for the Node services

| Provider | Free tier today? | Key limits | Sleep / idle | WebSockets | Free background worker? | Card |
|---|---|---|---|---|---|---|
| Render | Yes (free web service) | 0.1 CPU, 512 MB. **750 instance-hours per workspace per month**, single instance, no persistent disk, outbound SMTP ports blocked | Spins down after 15 min without inbound HTTP or WebSocket messages. Cold start about 1 minute | Supported, no maximum connection duration. Messages on an open connection reset the idle timer, so periodic pings keep it awake | **No** per the docs (the pricing page conflicts; confirm in the dashboard) | Not stated |
| Koyeb | Yes: one free web service per organisation | 512 MB, 0.1 vCPU, 100 GB egress | Scales to zero after 1 hour without traffic. An open WebSocket keeps it awake, but the page says a connection "may last only a few minutes" | Supported with that caveat | Not stated (one web service only) | **Yes** (pre-authorisation hold for fraud prevention) |
| Fly.io | **No real free tier** | $1 starting credit without a card. With a card, $5 of usage per month. A 256 MB machine is about $2.19 per 30 days | Auto-stop can be turned off | Not addressed | Any machine works | Needed for the $5 allowance |
| Railway | "Free" plan with $5 per month of usage | 0.5 GB RAM, 1 vCPU per service. Described as "for small apps that can sleep when idle" | Can sleep (details not given) | Not stated | Not stated | Not for the Free plan |
| Oracle Cloud Always Free VM | Yes | Arm A1 (2 OCPU and 12 GB in total) or two small x86 micro VMs | Does not sleep, but **Oracle may reclaim idle instances** (low CPU, network and memory over 7 days) | Anything (you run the VM) | Yes | Not stated on the page read |
| Google Cloud e2-micro | Yes (Free Tier) | One e2-micro in three US regions, 30 GB disk, 1 GB egress per month | Does not sleep | Anything | Yes | Needs a billing account / card |
| Cloudflare Durable Objects | Free plan | 100k requests/day, SQLite backend only | n/a | Possible but needs a **rewrite to the Workers runtime** (not plain Node `ws`) | No | Not stated |

**Consequence for Render:** 750 hours per month is about one always-on service (a 31-day month is 744 hours). Three free services cannot all stay awake. Either one container runs all three Node processes (architecture Option B), or services are allowed to sleep, which is not acceptable for an evaluation window.

### 2.3 MySQL

| Provider | Free today? | Allowance | MySQL compatibility | Idle policy | TLS | Card |
|---|---|---|---|---|---|---|
| TiDB Cloud Starter | **Yes** | First 5 instances per organisation, 5 GiB row storage each, 50M request units per month. Over quota: new connections are refused until next month unless a spending limit above $0 is set | MySQL 5.7 and 8.0 syntax "mostly". `SELECT ... FOR UPDATE` and `GET_LOCK` supported. **`SKIP LOCKED` unsupported** (Mirro does not use it). JSON and generated columns **not confirmed** | No inactivity pause or deletion policy found | Required | No (only for a spending limit above $0) |
| Aiven | **No free MySQL** (retired). Paid Developer plan about $5 per month | n/a | n/a | n/a | n/a | n/a |
| Oracle MySQL HeatWave | Yes per Oracle's page | One standalone DB system, 50 GB storage plus 50 GB backup | Real MySQL (version not stated) | n/a | Not stated | Not stated |
| PlanetScale | **No free plan** (cheapest MySQL-compatible plan is about $39 per month) | n/a | n/a | n/a | n/a | n/a |
| Railway MySQL | Not verified | n/a | n/a | n/a | n/a | n/a |

**TiDB row-size finding that affects the design.** The default maximum size of a single row is **6 MiB** (adjustable up to 120 MiB on self-managed clusters; whether Starter lets you change it is not confirmed). Mirro stores a whole snapshot or version as one `LONGBLOB` row. A board of about 2,000 objects should be well under 6 MiB, but a larger board, or a merged update batch, could exceed it. **Planned mitigation (Phase 7):** split snapshot, version and update blobs into chunks of at most 4 MiB. Smoke check V3 (`--blob-mb=7`) probes the real limit of any candidate database.

### 2.4 Gemini API

| Question | Finding (pages on aistudio.google.com/docs, which ai.google.dev redirects to) |
|---|---|
| Free tier exists? | Yes, for a listed set of models. The pricing page marks several text models as free (several "flash-lite" and "flash" ids plus others) and several "pro" and image models as not free |
| Model ids | The pages list ids that do **not** match the names I expected (for example ids containing "3.5", "3.8" or "helium"). **Do not copy ids from this document.** Pick one in Google AI Studio and put it in `GEMINI_MODEL` |
| Free-tier limits (requests per minute and per day, tokens per minute) | **Not confirmed.** The rate-limits page lists no free rows for text models and says limits are viewable in AI Studio and "not guaranteed" |
| Structured JSON output | Supported. The docs now describe a new `response_format` shape; the older `responseMimeType` / `responseSchema` names were not mentioned. The V5 script and the worker must be checked against the current SDK docs before use. Large or deeply nested schemas can return 400 |
| Data use | Free-tier prompts and responses can be used to improve Google products and reviewed by humans, so do not send sensitive data. In the EEA, Switzerland and the UK the paid-services data terms apply even to free usage, **but** the terms say only paid services may be used when making API clients available to users. This may rule out the free tier for a public app in those regions |
| Region availability | Limited to a listed set of countries (list not read) |

## 3. Recommended options

Ranked by fit, all subject to the checks in section 5.

| Option | Pieces | Cost estimate | Main limitations |
|---|---|---|---|
| **A. Single container on one free web service** (architecture Option B) | SPA on Cloudflare Pages or Netlify. One Render web service running `server`, `realtime` and `worker` as separate processes behind a small supervisor, with `server` proxying `/ws`. MySQL on TiDB Cloud Starter. Gemini free tier | $0, if no card is needed | Render sleeps after 15 min without traffic (use an uptime ping and pre-warm before grading). One 512 MB / 0.1 CPU instance for everything. TiDB 6 MiB row limit and request-unit quota. Free Gemini limits unknown. The SPA and API are on different domains, so the refresh cookie needs a rewrite or shared domain (check V8) |
| **B. Always-on VM** (architecture Option C) | Oracle Always Free VM or Google e2-micro running all processes with Docker, a reverse proxy for HTTPS and WSS, and MySQL on the same VM or TiDB | $0 on paper | Account approval and capacity are uncertain (Oracle can refuse sign-ups and reclaim idle VMs), you operate the machine, and a card may be needed |
| **C. Small paid fallback** | Fly.io machines (about $2 per month for a small one plus egress) and/or a paid MySQL (Aiven Developer about $5 per month) | Roughly $5 to $15 per month (as summarised, re-check) | Costs money and needs a card. **Not used without your approval** |

## 4. Account requirements

| Provider | Needed |
|---|---|
| Cloudflare, Netlify, Vercel | A free account (card requirement not stated) |
| Render | An account (card not stated; the pricing page mentions a small verification charge when a card is added) |
| Koyeb | **Card required** |
| Fly.io | Card required for the free allowance |
| TiDB Cloud | An account; no card for Starter |
| Oracle Cloud | An account; card requirement not confirmed |
| Google AI Studio | A Google account and an API key (created by you; never pasted into chat) |

## 5. Smoke checks V1 to V8

Scripts live in `tests/smoke/smoke.mjs` (`npm run smoke -- <check>`). They are non-destructive: they read, ping, or use session-scoped temporary tables.

| Check | What it proves | How to run | Status |
|---|---|---|---|
| V1 | Static host serves the SPA over HTTPS, with SPA deep-link fallback | `npm run smoke -- v1 --url=https://...` | **Pending** (nothing deployed) |
| V2 | A WSS connection stays open with 25 s pings for N minutes, plus cold-start timing | `SMOKE_WS_URL=wss://.../ws npm run smoke -- v2 --minutes=10` | **Pending** |
| V3 | MySQL 8+, TLS, `max_allowed_packet`, 5 MiB blob, transactions with `FOR UPDATE`, `GET_LOCK`, JSON columns | `npm run smoke -- v3` (uses `DB_*` from `.env`) | **Passed locally** against a throwaway MySQL 8.0.46 on this machine (not a hosted database). **Pending** for the chosen host |
| V4 | The deployed API can reach the database, realtime and worker | `SMOKE_SERVER_URL=https://... npm run smoke -- v4` | **Pending**. Verified locally by `GET /api/health` and the status page |
| V5 | One real Gemini request returns valid JSON; reports any rate-limit headers | `npm run smoke -- v5 --confirm` (needs `GEMINI_API_KEY` and `GEMINI_MODEL`) | **Pending your approval.** Sends exactly one small request. Not run |
| V6 | Required variables are set; no secret values are in `client/dist` | `npm run smoke -- v6` | **Passed locally** (3 bundle files scanned, canary values not found) |
| V7 | Process-count and sleep policy of the chosen host | Manual checklist printed by `npm run smoke -- v7` | **Pending** a chosen host |
| V8 | SPA and API are same-site (so the HttpOnly refresh cookie is not blocked) and CORS allows credentials | `SMOKE_STATIC_URL=... SMOKE_SERVER_URL=... npm run smoke -- v8` | **Pending** |

## 6. Decisions needed from you

1. Which hosting option (A, B or C) to try first, and whether you are willing to add a card anywhere.
2. Permission to run V5 (one real Gemini request) once you have created a key and put it in `.env`.
3. Whether the evaluation will be run from a region where the free Gemini tier is allowed for apps with users.
4. Approval to chunk large blobs into at most 4 MiB rows in Phase 7 if TiDB Starter is chosen.
