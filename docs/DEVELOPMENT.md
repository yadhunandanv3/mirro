# Developer guide

Read [`MIRRO_ARCHITECTURE.md`](MIRRO_ARCHITECTURE.md) first (section 0.3 "Approved corrections" overrides older wording). This page is the short list of rules every change must respect.

## Layout
npm workspaces, JavaScript ES Modules, Node 20+ (22 recommended).

| Folder | App | Default port |
|---|---|---|
| `client/` | React + Vite + Tailwind v4 + React Router | 5173 (dev) |
| `server/` | Express REST API (auth, workspaces, boards, comments, AI intake, evaluation hooks), also serves the built client and proxies `/ws` in production | 5000 |
| `realtime/` | `ws` WebSocket service; owns the live Yjs documents and persistence | 5001 |
| `worker/` | AI worker (MySQL job queue, Gemini); health endpoint only | 5002 |
| `shared/` | Zod contracts, roles, errors, protocol constants, Node config/db/logger helpers | n/a |
| `database/` | Versioned SQL migrations, runner, `db:check`, `db:compat` | n/a |
| `tests/` | Vitest (unit, integration), Playwright end-to-end, smoke and benchmark scripts | n/a |

`@mirro/shared` root export is browser-safe. Node-only helpers are subpaths (`@mirro/shared/config`, `/db`, `/logger`); never import those from `client/`.

## Technology decisions
React + Vite, Tailwind, Lucide, React Konva, Zustand (ephemeral UI state only), Express, MySQL 8 with `mysql2/promise` (no ORM), JWT + `bcryptjs`, `ws` + `y-protocols` + Yjs, `y-indexeddb`, a MySQL-backed job queue, Gemini behind a provider interface, Dagre, Zod, Vitest, Playwright. Not used: Redis/BullMQ, an ORM, MongoDB, Socket.IO, `y-websocket`, Fabric.js, TypeScript.

## Architecture rules
1. **Yjs is the single source of truth for canvas objects.** Browsers, REST evaluation calls, AI edits and restores all go through the authoritative realtime service. There is no objects table. Comments and notifications are MySQL only.
2. **One Y.Doc per board**, created through the single-flight room registry.
3. **WebSocket auth is the first message** over WSS; no tokens in URLs; nothing about a board is sent before authorisation; every write-capable message is re-authorised.
4. **Browser auth:** 15-minute access token in memory only, opaque HttpOnly refresh cookie stored hashed in `auth_sessions`.
5. **The evaluation API contract is exact** (`POST /api/eval/session`, `GET|POST /api/boards/{id}/objects`, `PATCH /api/boards/{id}/objects/{id}`), HTTP 200, Bearer auth, enabled only with `EVAL_ENABLED=true` (404 otherwise). See [`EVALUATION.md`](EVALUATION.md).
6. **Persistence:** ordered per-board `seq`, group commit, acknowledge only after MySQL COMMIT, graceful shutdown flushes rooms.
7. **AI:** the worker never touches a Y.Doc; realtime applies validated operations atomically; the mock provider exists only when `NODE_ENV=test`; free-tier quota is reserved before every provider request. See [`AI_FACILITATOR.md`](AI_FACILITATOR.md).
8. **Roles** (`viewer < commenter < editor < owner`) are enforced on the server in one place, `shared/src/roles`; unknown roles and actions are denied.

## Conventions
* SQL: parameterised queries only; schema changes only through new numbered files in `database/migrations/` (never edit an applied file; the runner checks checksums); never drop databases or tables.
* Server layering: `routes/` (parse, call one service, shape the response) -> `services/` (rules) -> `repositories/` (SQL). Guard board routes with `requireBoardRole('<action>')`.
* Secrets only in `.env` (ignored by Git); `.env.example` documents every variable; only `VITE_*` reach the browser; never log secrets. **Never put `NODE_ENV` in `.env`** (Vite would build React in development mode); set it in the host's settings.
* Tests: API and realtime tests use their helpers and the separate `mirro_test_db`; use explicit waits (`waitUntil`), not fixed sleeps; Playwright specs drive the canvas with the real mouse and keyboard and only read state through `window.__mirro`. Each end-to-end run uses its own ports, so it can run beside `npm run dev`.
* Canvas: write only through `client/src/canvas/operations.js` with a `localOrigin(action, group)`; geometry is canonical `x y w h`; zoom, pan and selection never touch Yjs; comment markers are positioned outside React and must not use box shadows.
* UI layout (Phase 9I): menus use `components/ui/Menu.jsx`, which renders in a portal with fixed positioning (never `position:absolute` inside a card or panel that clips). The board header's direct children are fixed-size (`shrink-0`) except the title block; detail is dropped by breakpoint (xl labels, md Comments/History, sm avatars) and the rest lives in the "More actions" menu. A responsive `hidden`/`inline-flex` class on a component whose own classes already set `display` does not work (the later CSS rule wins): put the class on a wrapper element, and use the important modifier (`px-2!`) when overriding a size class of `Button`. Floating popovers must open on the side away from the selected object. Every layout claim has a geometry test in `tests/e2e/specs/responsive-ui.spec.js` or `ui-polish.spec.js`.
* Free-tier AI limits (10 requests per minute, 400 per day by default) are enforced in `worker/src/services/quota.js`; automated tests never call Gemini.

## Commands
See the table in the [README](../README.md#commands) and [`DEPLOYMENT.md`](DEPLOYMENT.md) for production.
