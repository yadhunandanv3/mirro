# Mirro AI facilitator (Phase 6)

Three features, all asynchronous, all producing **native, editable, synchronised canvas objects**, all undoable:

| Feature | In | Out on the board |
|---|---|---|
| **Cluster notes** | the selected sticky notes | one labelled pastel **frame** per theme; the *same* notes (same ids, same text) are moved into the frames |
| **Generate diagram** | a description (3 to 500 characters) | rectangles and ellipses with labels plus **anchored connectors**, laid out by Dagre |
| **Summarize board** | the text of the board | a "Board Summary" **frame** with text blocks and one **sticky per action item** |

## 1. Architecture in one picture

```
browser --POST /api/boards/:id/ai/...--> Express API --INSERT ai_jobs (queued)--> MySQL      (HTTP 202 at once)
                                                                                    ^   |
browser <--poll GET job--------------- Express API <--------------------------------+   | claim (atomic UPDATE)
                                                                                        v
                                   worker: read board (realtime gateway, as the user) -> reserve quota -> Gemini (outside every lock)
                                           -> Zod + semantic validation -> deterministic layout -> operations
                                                                                        |  POST /internal/boards/:id/ai/apply
                                                                                        v
                                   realtime: write gate -> flush -> fork -> apply ops on the fork -> ONE MySQL transaction
                                             (board_updates + ai_operations + ai_jobs, lease re-verified inside it)
                                             -> publish the committed delta to the live Y.Doc -> everyone syncs as usual
```

Rules that never change: the worker **never touches a Y.Doc and never writes board rows**; the API never talks to the AI provider; the realtime service stays the only writer of canvas state; there is one authoritative document per board; the user's key never leaves the worker.

## 2. Code map

| Area | Files |
|---|---|
| Contracts (requests, model outputs, operations, Gemini response schemas, limits, stage names) | `shared/src/ai/index.js` |
| API | `server/src/routes/ai.js`, `server/src/services/aiService.js`, `server/src/clients/realtimeGatewayClient.js` (undo and redo), config in `server/src/config.js` |
| Worker | `worker/src/engine.js` (poll, claim, heartbeat, run, retry), `services/jobStore.js` (all `ai_jobs` SQL), `services/quota.js`, `services/backoff.js`, `services/realtimeClient.js`, `providers/*`, `jobs/*`, `prompts/*`, `layout/*` |
| Realtime | `realtime/src/ai/aiService.js` (apply, undo, redo), `realtime/src/ai/applyOps.js` (pure document logic), `Room.exclusive` / `whenWritable` / `publishCommitted`, `BoardPersistence.commitExternal`, routes in `realtime/src/internal/internalApi.js` |
| Browser | `client/src/ai/` (`AiPanel.jsx`, `useAiJobs.js`, `aiApi.js`), the *Mirro AI* button in `BoardWorkspace.jsx` |
| Database | `database/migrations/0004_ai_facilitator.sql` |

## 3. Gemini integration and configuration

| Variable | Meaning |
|---|---|
| `GEMINI_API_KEY`, `GEMINI_MODEL` | read by the worker only (the API only checks that both exist, to answer 503 honestly). Never sent to the browser, never logged. The configured model is used as is; there is **no fallback model** and nothing ever enables billing |
| `AI_PROVIDER` | `gemini` (default) or `mock`. `mock` is **refused** by the config of the API and the worker, by the provider factory and by the `TestProvider` constructor unless `NODE_ENV=test` |
| `AI_RPM_LIMIT` (10), `AI_DAILY_LIMIT` (400) | application limits, validated to stay below the free tier (at most 14 and 480 with Gemini) |
| `AI_LLM_TIMEOUT_MS` (45000), `AI_MAX_ATTEMPTS` (3), `AI_BACKOFF_BASE_MS` (5000), `AI_BACKOFF_MAX_MS` (120000), `AI_POLL_MS`, `AI_LEASE_MS` (120000), `AI_WORKER_ID` | job engine tuning |

Provider interface: `generate({ system, user, schema, signal, timeoutMs }) -> { data, usage, status, latencyMs }`, throwing a `ProviderError` of kind `rate_limited | server | timeout | network | auth | client | invalid | unavailable`. `GeminiProvider` uses `@google/genai` with `responseMimeType: application/json` and a response schema (hand-written, small, in `shared/src/ai`), low temperature, an abort signal, **the SDK's own retry loop switched off** (every request must be counted), and scrubs the key out of every message. Without a key or model the worker uses an `UnavailableProvider` that fails every job with `ai_unavailable`: it never invents output.

The model is **untrusted**. Every answer is validated again with Zod (`.strict()`: no extra keys, bounded lengths and counts) and then semantically (below). Board text and prompts are sent inside delimited data blocks with a system prompt that says they are data; the model can only return a validated structure that the application maps to a fixed set of canvas operations, so it cannot run code, change permissions, touch other boards or reach secrets. The panel tells users that board content is sent to Google Gemini.

## 4. Free-tier safeguards

Google AI Studio showed 15 requests per minute, 250,000 tokens per minute and 500 requests per day on the free tier.

* **Persistent accounting, per model.** Every provider request is *reserved* by inserting a row into `ai_usage_log` **before** it is sent, under a MySQL named lock (`GET_LOCK`), so the check and the reservation cannot race, across restarts and across worker processes. Retries and failed requests count (the row is updated afterwards with the outcome, status and tokens).
* **10 requests per minute across the worker** (rolling 60 seconds) and **400 per UTC day** by default. When the minute budget is full the job goes back to `queued` with stage `waiting_quota` and a `next_run_at` when a slot opens; this does **not** use up an attempt. When the daily budget is used up the job fails at once with `quota_exhausted` and a message saying it resets at 00:00 UTC (no further retries).
* **Duplicate prevention.** `UNIQUE(active_board_id)` allows one active job per board. An identical request (hash of board, type, normalised prompt or selection) returns the existing job (`duplicate: true`) and spends nothing. A different request gets `409 ai_busy`.
* **HTTP 429** is a normal event: the job is retried later (honouring `Retry-After`, or the `retryDelay` in Google's error body, capped at ten minutes), the whole worker pauses new requests until then, and the panel shows "Waiting for the AI quota".
* **Bounded retries.** Retryable: 429, 5xx, timeouts, network errors, an unreachable board service. At most 3 attempts, exponential backoff with +/-25% jitter, capped (`backoffMs`). **Never retried:** invalid or off-schema output (asking again would spend quota on the same kind of answer), blocked prompts, 4xx, authentication errors.
* **Empty board summaries** are answered without calling the model.
* **Tests never reach Gemini**: automated tests use the deterministic `TestProvider` (restricted to `NODE_ENV=test`); the live smoke test is a manual script with a hard budget (section 12).

## 5. Job lifecycle (MySQL queue, existing `ai_jobs` table)

`queued -> running -> applying -> succeeded`, or `failed` / `canceled`. Migration 0004 adds `request_hash` and `cancel_requested` to `ai_jobs`, `operation_version` to `ai_operations`, and the `ai_usage_log` table.

| Mechanism | Detail |
|---|---|
| Claim | `UPDATE ... SET status='running', locked_by=?, lease_expires_at=..., attempts=attempts+1 WHERE id=? AND status='queued' AND next_run_at<=now`. Exactly one worker sees `affectedRows=1` (tested with two racing workers) |
| Lease and heartbeat | 120 s lease, extended every third of it while the job is healthy. A failed extension means the lease is lost: the worker aborts the provider call and writes nothing |
| Reaper | every 5 s: expired `running`/`applying` jobs are requeued, or failed with `lease_expired` when attempts are used up, or marked `succeeded` if their operation row exists; queued jobs older than 15 minutes expire |
| Stale worker | realtime refuses an apply unless `locked_by` equals the caller and the lease is still valid, and the commit transaction re-checks both, so an interrupted worker can never apply after losing its lease |
| Transactions | none is held while the provider thinks |
| Retry after an apply failure | the validated plan is stored in `ai_jobs.result`, so the retry applies it without a second provider call |
| Permission | re-checked when the worker claims, again by realtime immediately before applying; a lost editor role cancels the job with `permission_revoked` and nothing is applied |
| Cancel | `POST /api/ai/jobs/:id/cancel`: a queued job is canceled at once; for a running one `cancel_requested` is checked at every stage change and again before the commit |
| Progress | real stages only: Queued, Reading board, Generating with Gemini, Validating response, Applying to board, Completed (plus Waiting for the AI quota). The browser polls (1.2 s while a job is active, 6 s while the panel is open, never when idle and closed) |

## 6. Clustering

1. Eligible notes = the selected ids that currently exist and are sticky notes (others are ignored); fewer than 2 means a clear failure before any request. At most 40.
2. Only `{id, text}` (text cut to 400 characters) is sent.
3. Validation: every eligible id **exactly once**, no invented ids, no duplicates, no empty group, labels 1 to 60 characters, at most 12 themes.
4. Layout (`worker/src/layout/clusterLayout.js`, deterministic): each frame is sized exactly as the shared `layoutFrameChildren` will arrange its notes (columns = min(3, ceil(sqrt(n))), 24 padding, 24 gap), frames are placed in rows starting at the selection's top-left, and moved right of or below everything if they would cover existing content. Pastel fill/border pairs cycle through eight colours.
5. Realtime applies it with the Phase 5 shared functions: `createFrame(..., {adopt:false})` (so unrelated notes are never adopted), `parentId` for each note, then `layoutFrameChildren` to place them. Each note is adopted **only if it still has the x, y and parent the job read**; otherwise it is skipped and reported (`changed_since_read`). Text is never compared or written. A frame left without notes is removed.

## 7. Diagram generation

Validation: unique node keys (case-insensitive), every edge endpoint exists, types limited to `rect` and `ellipse`, at most 30 nodes and 60 edges. The model's keys are replaced by internal ones and **all object ids are generated inside Mirro** (the model never supplies an id). Self-loops and duplicate edges are dropped. Dagre (`@dagrejs/dagre`) lays the graph out (left to right up to 8 nodes, top to bottom above), nodes are sized from their label, positions are rounded, and the block is placed near the top-left of the requester's view, moving right of or below existing content if needed. Colours mean something: data stores green, entry points indigo, end points amber, others neutral. Edges become the existing **anchored connectors**, so moving a generated shape moves its arrows (geometry is derived on read).

## 8. Board summary

Input (`buildDigest`): frame titles with the notes inside them, loose text, and connector relationships ("A -> B (label)"). No coordinates, ids, user ids or timestamps. Earlier AI "Board Summary" frames and their children are left out. Bounded (300 objects, 20,000 characters, 300 per object); what does not fit is counted, told to the model and shown to the user. Output: summary, key points, decisions (only explicitly stated ones), action items (`owner` and `deadline` are `null` unless the text names them), open questions. The frame is laid out right of the board (or free space), every text block is sized from its content, and each action item is an editable sticky note.

## 9. Atomic application on the authoritative room

`Room.exclusive(fn)` is the "board mutation slot":

1. it holds a **write gate**: human WebSocket updates and REST writes wait (in order) and are applied right afterwards, so nothing can slip in between the fork and the publication; the AI network call happened long before and outside the gate, so people edit freely while Gemini works;
2. it flushes pending edits to MySQL, so database and live document agree;
3. the room cannot unload while a slot is pending (an idle room would otherwise be re-created from MySQL before the commit);
4. `AiService.apply` checks idempotency (`ai_operations.job_id` is UNIQUE; a repeat returns the stored result and re-publishes the stored update, which is a no-op when already present), the lease and the role, forks the live document, runs the operations on the fork (validating every created or changed object), and takes the Yjs delta;
5. `BoardPersistence.commitExternal` writes **in one MySQL transaction** the `board_updates` row (kind `ai`), the `ai_operations` row (forward and inverse operations, content hashes, created state, skipped list) and the `ai_jobs` update to `succeeded`, whose `WHERE` re-checks the lease and `cancel_requested`. A lease loss rolls everything back;
6. only after the commit is the delta applied to the live document with `publishCommitted` (not queued for persistence again, because it is already stored), and every client receives it as an ordinary Yjs update.

Failure cases: before the commit nothing is visible and nothing is recorded (503, retried by the worker with the stored plan); an **ambiguous commit** (connection lost around COMMIT) is resolved by looking for the row at that `seq` (identical bytes = committed, absent = not committed; if the database cannot answer the room stops writing and is rebuilt from MySQL rather than risking two writers at one `seq`); a **crash after commit, before publishing** is recovered from the log when the room loads, and a retried apply finds the operation row and cannot apply twice (tested by making the publish step throw).

## 10. Undo and redo

`Y.UndoManager` only tracks the local user's own edits and the AI's edits arrive as remote updates, so AI undo is a **persisted compensating transaction** on the same fork-commit-publish path (kinds `ai_undo` and `ai_redo`), available to owners and editors, visible to everyone, and independent of anyone's Ctrl+Z history.

* One job = one operation = one undo action. Undo and redo are idempotent (a repeat answers with the stored state), serialised by the room slot and guarded by `cas_version` with `SELECT ... FOR UPDATE`.
* **Undo:** modified fields (a note's `x`, `y`, `parentId`) are restored **only if they still hold the value the AI wrote**. Created objects are deleted **only if their stored content still hashes to what the AI created**; an object a person changed is **kept** (`kept_edited`) and reported; an object a person deleted is remembered (`deleted_by_human`). Objects people added inside an AI frame are un-parented, never deleted.
* **Redo:** recreates only what *undo* removed (`removed_by_undo`), under the **same ids**; never what a person deleted; re-applies a field change only if the field still has its pre-AI value and the target frame exists.
* The result lists what was skipped and why, and the panel shows it ("N changes skipped to protect work done meanwhile").
* Everything is in MySQL, so undo works after a reload and after a realtime restart (both tested).

Ctrl+Z and Ctrl+Shift+Z drive AI undo and redo for the requesting user since Phase 7 (section 15), in addition to the explicit **Undo AI / Redo AI** buttons in the activity panel.

## 11. Conflict resolution summary

| Situation | Outcome |
|---|---|
| A note is **moved or re-parented** while the job runs | the AI skips that note (`changed_since_read`): the guard covers exactly the fields the AI would change (`x`, `y`, `parentId`) |
| A note's **text** is edited while the job runs | nothing is skipped and nothing is lost: the AI never writes text, a text edit is a merged character-level CRDT change, and the note still joins its frame carrying the person's new text. (The grouping decision was made from the text as read; a note whose text changed a lot may therefore sit in a theme that no longer fits. That is accepted and the person can move it; undo leaves the edited text alone.) Tested in `ai-pipeline.test.js` |
| A person edits an AI-created object, then someone undoes | the object stays, the rest is undone, the skip is reported |
| A person deletes an AI-created object, then undo and redo | undo notes it, redo does not bring it back |
| Two people press Undo at once | one changes the board, the other gets "already undone" |
| An editor is downgraded while the job runs | the job is canceled, nothing is applied |
| The board is busy | a different request gets 409; the same request returns the same job |

## 12. Real Gemini smoke tests (manual, budgeted)

`node tests/smoke/ai-live.mjs` drives the **real worker engine and the real realtime service** against `mirro_test_db` with synthetic content, retries off and a hard counter that refuses requests beyond the budget (`AI_LIVE_BUDGET`, at most 3). `AI_LIVE_DRY=1` rehearses with the test provider and no network; `AI_LIVE_ONLY=cluster|diagram|summary` runs one case. The script does not clear the usage log. Results are appended to `docs/ai-live-smoke.json` (a history, newest last).

| Run | Test | Provider | Time | Tokens (in/out) | Outcome |
|---|---|---|---|---|---|
| 1 (3 requests) | Clustering | **timeout after 45 s, no answer** | n/a | n/a | job failed, nothing changed |
| 1 | URL shortener diagram | HTTP 200 | 1.1 s | 321 / 262 | validated; 8 objects; synced; undo and redo |
| 1 | Board summary | HTTP 200 | 5.6 s | 424 / 217 | validated; 11 objects; synced; undo and redo |
| 2 (1 extra request, approved) | **Clustering** | **HTTP 200** | **1.2 s** | **488 / 304** | validated; 3 frames; all checks below |

**Clustering, run 2 (real Gemini, synthetic notes).** The model grouped the six notes into "New Features" (payment integration, chatbot support), "UI/UX Improvements" (button colors, mobile navigation) and "Technical Issues" (login API errors, slow queries): meaningful themes. Checked and passed: schema and semantic validation (every note id exactly once); original ids, text, size and colour preserved; three native frames created and nothing else invented; MySQL holds one `ai` update row and one `ai_operations` row (`applied`, 3 created objects); two connected protocol-level test clients (not real browsers) both saw the 3 frames; **Undo AI** restored the six notes to their original place and parent and both clients saw it; **Redo AI** restored the frames; after a **realtime restart** (the room rebuilt from MySQL) the frames, the memberships and the operation state were intact and a brand-new client synchronised everything; a frame could be renamed and a note moved through the normal gateway (editable, ordinary objects).

### What was verified how (real Gemini versus deterministic browsers)

| | Real Gemini | Test provider |
|---|---|---|
| **Provider call, response schema, validation, planning** | yes: diagram, summary (run 1) and clustering (run 2), synthetic data | yes (unit tests) |
| **Apply, MySQL persistence, undo, redo, restart persistence, sync** | yes, driven through the real worker and realtime service, observed by **protocol-level test clients** (Yjs over WebSocket, no browser, no UI) | yes, plus real browsers |
| **Real browsers (Microsoft Edge via Playwright): panel, stages, Zoom to result, Undo AI and Redo AI buttons, two and six browsers, reload, realtime restart, role changes** | **no** | **yes** (`ai.spec.js`, `phase6-screenshots.spec.js`) |
| **Real Gemini through the browser UI** | **not done** | n/a |

Real Gemini was exercised four times in total (three requests in run 1, one in run 2). Everything the user sees in a browser was verified with the deterministic provider only; every screenshot is a test-provider screenshot.

**About the run-1 clustering timeout.** What is confirmed: the request payload was small (about 540 characters of user text, 830 of instructions) and its schema has the same shape as the diagram schema that worked in the same run; the failure was recorded as a 45 s client-side timeout with no HTTP status and no response; the same request shape answered in 1.2 s in run 2; DNS and a TLS handshake to the API host took 32 ms and 108 ms just before run 2. What is **not** known: why the first request stalled. It was the first request of that process, and a transient stall on Google's side or in the first connection are both consistent with the evidence; neither is proven, and the usage rows of run 1 were removed by later automated test runs (they clear `ai_usage_log` in `mirro_test_db`), so no more detail survives. Diagnostics added afterwards: a failed request now records its elapsed time (`latency_ms`) in `ai_usage_log`, and the smoke script probes DNS and TLS (no API call) and records the result. The timeout and the bounded retry (a timeout is retryable) are the designed handling for such a stall in normal use.

## 13. Privacy

Sent to Gemini: note and shape text (cut to the limits above), frame titles, connector relationships, or the user's diagram prompt. Not sent: coordinates (except implicit ordering), user ids and names, tokens, other boards. Not logged: board content and prompts (logs carry job ids, stages, token counts and error kinds). The key is read from the environment inside `GeminiProvider` only.

## 14. Interview-ready explanation

* *Why a worker and a queue in MySQL?* Provider calls take seconds and fail; the HTTP request must not wait. MySQL already exists, gives atomic claims (`UPDATE ... WHERE status='queued'`) and leases, and avoids Redis.
* *Why not let the worker edit the document?* Exactly one writer per board keeps ordering, persistence and permissions in one place. The worker only produces validated operations.
* *How is "AI result visible only if durable" guaranteed?* Fork, commit, publish. The browser never sees something that is not in MySQL, and the job's state, the operation record and the board update share one transaction.
* *Why can users keep typing?* The gate is held only for the short flush, fork, commit and publish. The seconds-long model call is outside it.
* *Why a custom undo?* AI edits are not the user's local transactions; the persisted inverse lets any collaborator undo, survives restarts, and, with value and hash checks, can never destroy later human work.
* *How do you protect the free tier?* A persistent, locked, pre-reserved counter; bounded, jittered retries that count; one active job per board; duplicate detection; no fallback, no billing.

## 15. Phase 7 additions

* **Ctrl+Z and Ctrl+Shift+Z now cover AI operations** of the requesting user, in chronological order with their own edits (`client/src/realtime/history.js`). The AI step calls the same guarded server undo and redo as the *Undo AI* button; it is skipped when somebody else already undid it (the user is told), refused when stale, and ignored while a previous AI step is in flight. This closes the architecture 13.6 item that Phase 6 had left open.
* **Restore interaction:** an AI job created before a restore is cancelled (`board_restored`), and an AI operation older than the restore can no longer be undone or redone (`stale_after_restore`). The panel hides Undo AI and Redo AI for such operations.
* **Compaction interaction:** AI operations survive log trimming (undo works from `ai_operations`; a retried apply is answered from the stored record).

## Notifications (Phase 8)
The person who requested a job gets one `ai_done` or `ai_failed` notification when it reaches a terminal state: success is written inside the same MySQL transaction that records the applied operation (`AiService.apply`), a no-change success and every terminal failure (`fail`, lease expiry, queued-job expiry) inside the worker's status update. `UNIQUE(user_id, type, ai_job_id)` makes repeats harmless; retries and cancellations send nothing; the text is fixed and never contains a provider error. Clicking one opens the board with the Mirro AI panel (`?ai=<job id>`).
