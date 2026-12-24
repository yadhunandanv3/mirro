# Evaluation API (company test hooks)

The four endpoints the company's automated tests call, how to switch them on, how to open an evaluation board in a browser, and how to check everything yourself. Contract schemas: `shared/src/schemas/eval.js`. Implementation: `server/src/routes/eval.js`, `server/src/routes/objects.js`, `server/src/services/evalService.js`, `server/src/clients/realtimeGatewayClient.js`.

## 1. Switching it on

The hooks exist only while `EVAL_ENABLED=true`. With the flag off (the default in `.env.example`) every one of the four routes answers **404** `not_found`, evaluation tokens are refused by the API (401) and by the realtime service (close 4401), and the browser bootstrap does nothing.

| Where | How |
|---|---|
| Local development | put `EVAL_ENABLED=true` in `.env`, restart `npm run dev:server` and `npm run dev:realtime` (both read it) |
| Automated tests | the test helpers and the Playwright config set it for their own isolated processes; `mirro_db` is never involved |
| Final deployment | set `EVAL_ENABLED=true` in the hosting settings of **both** the API and the realtime service, and `INTERNAL_SECRET` (same value in both) and `REALTIME_INTERNAL_URL` on the API. Leave it `false` everywhere else |

`EVAL_TOKEN_TTL_HOURS` (default 24, 1 to 168) sets how long the tokens returned by the session endpoint stay valid. An expired token is answered with 401 `token_expired`. There is no refresh: ask for a new session. The tokens are ordinary signed Bearer tokens (`kind=eval`), they identify an evaluation user, and what they may do is decided by that user's database membership, never by anything in the request.

## 2. The four endpoints

All errors use `{"error": {"code": "...", "message": "...", "details": ...}}`.

### POST /api/eval/session
No authentication, no body. Creates, in **one database transaction**, an isolated sandbox workspace, one board (`is_eval = 1`) and four evaluation users (owner, editor, commenter, viewer) with the matching memberships. They have no password.

```
HTTP 200
{
  "board_id": "2f7c4c0e-...",
  "owner_token": "eyJhbGciOi...",
  "editor_token": "eyJhbGciOi...",
  "commenter_token": "eyJhbGciOi...",
  "viewer_token": "eyJhbGciOi..."
}
```
Exactly these five keys. Rate limit: 120 sessions per minute per address.

### GET /api/boards/{board_id}/objects
`Authorization: Bearer <token>`. Any of the four roles.
```
HTTP 200
{ "objects": [ { "id": "...", "type": "sticky", "x": 100, "y": 200, "w": 180, "h": 180, "text": "Hello", "z": 1, "fill": "#FEF08A", "createdBy": "...", "createdAt": 1798000000000 } ] }
```
An empty board returns `{"objects": []}`. Every object has `id, type, x, y, w, h, text` (`text` is always a string); further fields (`z`, `fill`, `stroke`, `from`, `to`, ...) may be present.

### POST /api/boards/{board_id}/objects
`Authorization: Bearer <token>`. Owner and editor only.
```
{ "type": "sticky", "x": 100, "y": 200, "w": 180, "h": 180, "text": "Hello" }
HTTP 200
{ "id": "6c1d9f70-..." }
```
`type` is one of `sticky`, `rect`, `ellipse`, `text`, `connector`, `frame`. Omitted `x`, `y` default to 0, omitted `w`, `h` to a per-type default, omitted `text` to `""`. Decimals and negative numbers are kept as sent (a connector's `w` and `h` are its direction and may be negative). Numbers may be sent as numeric strings; `null`, empty strings and booleans are rejected. Optional: `fill`, `stroke`, `strokeWidth`, `fontSize`, `color` (text colour), `align` (`left`, `center`, `right`), `rotation`, `z`, `parentId`, and for connectors `from` and `to` (`{"id": "<object id>"}` or `{"x": 1, "y": 2}`). Unknown fields are ignored. The **server** generates the id; callers cannot choose it. Limits: coordinates up to 10,000,000 in absolute value, text up to 10,000 characters, shapes may not have negative `w` or `h`.

### PATCH /api/boards/{board_id}/objects/{id}
`Authorization: Bearer <token>`. Owner and editor only. Send only the fields to change (`x y w h text fill stroke strokeWidth fontSize color align rotation z parentId from to`).
```
{ "x": 500, "y": 300 }
HTTP 200
{ "id": "6c1d9f70-...", "type": "sticky", "x": 500, "y": 300, "w": 180, "h": 180, "text": "Hello", ... }
```
The response is the full serialized object. Omitted fields keep their values; changes to different fields made at the same moment by different requests all survive. `id` and `type` in the body are ignored.

## 3. Permission matrix and status codes

| Role | GET objects | POST object | PATCH object |
|---|---|---|---|
| owner | 200 | 200 | 200 |
| editor | 200 | 200 | 200 |
| commenter | 200 | 403 | 403 |
| viewer | 200 | 403 | 403 |

| Status | When |
|---|---|
| 400 | invalid body: unknown `type`, non-numeric or out-of-range number, text too long, broken JSON (`validation_failed` or `bad_request`) |
| 401 | no token, bad signature, wrong scheme, expired token (`token_expired`) |
| 403 | the user has no role on that board, or the role is too low. The role check comes **before** body validation, so a viewer sending bad JSON gets 403 |
| 404 | route disabled, malformed or unknown board id, deleted board, unknown object id (`object_not_found`) |
| 503 | realtime service unreachable (`realtime_unavailable`), database cannot commit (`not_durable`, `persistence_unavailable`), unknown outcome after a timeout (`outcome_unknown`) |

Roles come from the database (workspace owner, board override, workspace role) through the same `shared/src/roles` table as the rest of the application. Nothing in a request body or header can select a user or a role.

## 4. How it works (and what "durable" means here)

```
Express route -> Bearer token (401) -> board and role from MySQL (404/403) -> body check (400)
  -> internal gateway client -> realtime /internal/boards/... (X-Internal-Secret + X-Actor-User-Id; the role is re-checked there)
  -> the board's single authoritative Y.Doc (the same one connected browsers use)
  -> shared createObject / patchObject -> group commit to MySQL -> response
```
POST and PATCH answer **only after the MySQL commit**; connected browsers see the change at once, before the commit. Objects live only in the Yjs document and its `board_updates` log; there is no objects table and Express never holds a document.

* **No duplicate objects on retry.** The object id is generated by the API before it calls the realtime service. A write is retried (once, with the same id) only when the connection was refused, meaning the request provably never arrived. A timeout or reset after the request was sent is reported as 503 `outcome_unknown` (with the id in `details`) and is never retried automatically.
* **503 `not_durable`:** the database could not commit within `REALTIME_INTERNAL_COMMIT_TIMEOUT_MS` (10 s). The change is applied in memory and visible, and is written when MySQL recovers, but it was not acknowledged as durable.

## 5. Opening an evaluation board in a browser

The company has not specified how its browsers authenticate, so this is an application decision. Canonical URL (the board route of the SPA):

```
http://<web host>/board/<board_id>#eval_token=<owner_token | editor_token | commenter_token | viewer_token>
```
(`#token=<...>` is accepted as an alias.) The token travels in the URL **fragment**, which is never sent to a server or logged. The app reads it once, **removes it from the address bar at once**, asks `GET /api/config` whether evaluation mode is on and verifies the token with `GET /api/auth/me`. The token is then kept in memory and in `sessionStorage` of that tab only (so reloading the tab works; this deviates from "memory only" and follows the approved architecture section 0.3). It is never written to `localStorage` or a cookie, and never sent as a query parameter. No sign-in or registration form appears. The board then behaves like for any member of that role: owner and editor get the drawing tools; commenter and viewer can only look. Evaluation sessions never touch a normal user's cookie session in the same browser and never call the cookie refresh or logout endpoints. When the token expires the page reports "Session expired".

With `EVAL_ENABLED=false` the fragment is discarded and ignored. `GET /api/config` reports `{"evalEnabled": true|false}`.

The board shows objects of all six types. Since Phase 4 sticky notes, rectangles, ellipses, text and connectors can be edited in the browser (move, resize, format, delete, undo your own changes); frames are still drawn only. The connector geometry returned by GET is derived from the objects it is attached to (`from`, `to`), so it follows them when they move. The board root element carries `data-object-count` and `data-mirro-ready`.

## 6. Isolation

* One session = one workspace, one board, four users. Nothing is shared between sessions; a token of one session gets 403 on any other board.
* Evaluation users cannot see normal workspaces; normal users get 403 on evaluation boards (they hold no membership).
* Evaluation boards, and workspaces owned by evaluation users, never appear in the normal dashboard, recent or shared lists, and share links cannot be created for them.
* Evaluation email addresses use the reserved domain `eval.mirro.invalid`.
* Sessions are **not deleted automatically**; on a deployment they accumulate (small rows). Delete them from the database when an evaluation is over, or ignore them. The automated tests delete exactly the sessions they created.

## 7. Trying it by hand (PowerShell)

Start the stack with `EVAL_ENABLED=true` (see section 1), then:

```powershell
$base = 'http://localhost:5000'
$s = Invoke-RestMethod -Method Post "$base/api/eval/session"
$s.PSObject.Properties.Name            # the five keys
$board = $s.board_id
$h = @{ Authorization = "Bearer $($s.owner_token)" }

# create
$new = Invoke-RestMethod -Method Post "$base/api/boards/$board/objects" -Headers $h -ContentType 'application/json' `
  -Body '{"type":"sticky","x":100,"y":200,"w":180,"h":180,"text":"Hello"}'
$new                                   # id

# read
(Invoke-RestMethod "$base/api/boards/$board/objects" -Headers $h).objects

# partial update
Invoke-RestMethod -Method Patch "$base/api/boards/$board/objects/$($new.id)" -Headers $h -ContentType 'application/json' -Body '{"x":500,"y":300}'

# a viewer may read but not write (the second call fails with 403)
$v = @{ Authorization = "Bearer $($s.viewer_token)" }
(Invoke-RestMethod "$base/api/boards/$board/objects" -Headers $v).objects.Count
Invoke-RestMethod -Method Post "$base/api/boards/$board/objects" -Headers $v -ContentType 'application/json' -Body '{"type":"sticky"}'

# open it in the browser as the editor
Start-Process "http://localhost:5173/board/$board#eval_token=$($s.editor_token)"
```
Windows PowerShell 5.1 raises an exception on 403; add `-SkipHttpErrorCheck` (PowerShell 7) or wrap the call in `try { ... } catch { $_.Exception.Response.StatusCode }`.

## 8. The automated checks

| Command | What it does |
|---|---|
| `npm run test:eval` | Standalone smoke test with a PASS/FAIL summary. By default it starts its **own isolated stack** (Express and realtime on random ports, `mirro_test_db`, rate limiters on), tests all four roles, all six types, errors, isolation, a partial patch and concurrent creates and patches, then removes what it created |
| `npm run test:eval -- --base-url https://host` | The same checks against an already running deployment (also `EVAL_BASE_URL`). Only sessions it creates itself are used; they are not deleted. Add `--concurrency 100` to change the burst size |
| `npm test` | includes `tests/integration/eval-api.test.js` (the contract) and `eval-concurrency.test.js` (concurrency, cold board, REST and WebSocket together, guard overhead) |
| `npm run test:e2e` | includes `tests/e2e/specs/eval.spec.js` (REST and real browsers together) |

The script never prints a complete token (only the first and last characters).

## 9. Assumptions and limitations

* PATCH returns the serialized object itself (assumption A2 of the architecture), and both POST and PATCH answer HTTP 200, not 201.
* Browsers open evaluation boards through the fragment convention above; if the company's harness uses another mechanism it must be added.
* The internal gateway is only reachable with `INTERNAL_SECRET`; the realtime port must not be exposed publicly without that secret being strong.
* Rate limits: 120 sessions and 6,000 object requests per minute per address. A harness behind one proxy address shares them.
* A deletion endpoint is not part of the contract and is not exposed.
* Performance figures are from one local machine; nothing is claimed for the deployed system until it is measured there.
