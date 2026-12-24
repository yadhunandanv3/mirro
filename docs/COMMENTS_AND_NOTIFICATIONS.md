# Comments, threads, mentions and notifications (Phase 8)

Requirement M5. Comments and notifications are **MySQL data, not canvas data**: they never enter the Yjs document, the canvas
undo history, the outbox, snapshots, versions or compaction, and they never change what the evaluation REST API returns for a board.

## 1. Architecture

```
browser (CommentsPanel, CommentMarkers, NotificationBell)
   | polling (comments ~4 s open / ~15 s closed, notifications ~12 s), refresh after every mutation and on focus
   v
Express  routes/comments.js, routes/notifications.js  ->  services/commentService.js, notificationService.js  ->  MySQL
                                                              |
                                                              +--> realtime gateway (targeted lookup: does this object exist on this board?)
worker / realtime AiService  --- INSERT IGNORE notification in the same transaction as the job's terminal state ---> MySQL
```

* One-level threads: a root comment plus replies. A reply to a reply is attached to the root (`parent_id` is always a root).
* A comment is anchored by a **stable object id** (`object_id`) or by a **canvas point** (`x`, `y`), never both.
* Deleting is a soft delete (`deleted_at`). A deleted root with live replies is shown as a placeholder; one with none is hidden.
* The object check goes through the realtime gateway (`listObjects({ids:[id]})`): a targeted lookup, never the whole board.

## 2. Database

Existing tables from the first migration are reused: `comments` and `notifications`. Migration `0007_comment_idempotency.sql` (additive) adds:

| Change | Why |
|---|---|
| `comments.request_key CHAR(36) NULL` + `UNIQUE(author_id, request_key)` | A retry or double click with the same `requestId` returns the existing comment (HTTP 200, `duplicate: true`) instead of creating a second one. |
| `UNIQUE(user_id, type, ai_job_id)` on `notifications` | The existing key `(user_id, type, comment_id)` never collides when `comment_id` is NULL, so AI notifications needed their own idempotency key. |

Relations: `comments.board_id -> boards` (cascade), `comments.parent_id -> comments` (cascade), `comments.author_id -> users`,
`notifications.user_id -> users` (cascade), `notifications.comment_id -> comments`, `notifications.ai_job_id -> ai_jobs`.

## 3. Permission matrix (server-enforced on every call, role read from MySQL each time)

| Action | Viewer | Commenter | Editor | Owner |
|---|---|---|---|---|
| Read comments (`comment.read`) | yes | yes | yes | yes |
| Create, reply, mention members (`comment.create`) | no | yes | yes | yes |
| Edit / delete own comment | no | yes | yes | yes |
| Resolve / reopen (`comment.resolve`) | no | no | yes | yes |
| Delete someone else's comment (`comment.moderate`) | no | no | no | yes |
| Edit someone else's comment | no | no | no | no (moderation is deletion) |
| Change canvas objects | no | no | yes | yes |
| Read / mark read own notifications | yes | yes | yes | yes |

Comment-by-id routes answer **404** for a board the caller cannot open (no existence leak); board routes answer 403. A downgrade or
removal takes effect on the next request and the open panel adapts on its next poll.

## 4. Mentions

* Stored form: `@[Name](user:<uuid>)`. The browser keeps a readable `@Name` in the box and builds tokens only for people picked from the list.
* The server (`shared/src/comments`, `commentService`) parses tokens, **verifies current membership with access to this board**, replaces the name with the
  database name (the client's text is never trusted), turns tokens of non-members and malformed tokens into plain text, caps at 10, dedupes, and never notifies
  yourself. A mention grants no access.
* Names are looked up when rendering, so a renamed person shows their current name.
* Editing: only mentions that were **not** in the previous version create a notification.

## 5. Notifications

Types: `mention`, `reply`, `ai_done`, `ai_failed`. Created in the **same transaction** as the comment. A person who qualifies for both a reply and a mention gets the mention only.
AI notifications are written in the transaction that finalises the job (`AiService.apply`, worker `fail`, `succeedWithoutChange`, and the reaper's terminal
failures); retries and cancellations produce none; text is fixed and friendly, never a provider error.
`GET /api/notifications` re-checks board access per row: a board the user can no longer open yields `{inaccessible:true}` with no title, excerpt or board id, and
does not count as unread. Deleted comments show as deleted without their text.

## 6. Polling

One request in flight at a time; paused while the tab is hidden; refresh on focus, on `online` and straight after every mutation; bounded exponential back-off
after failures; timers are cleaned up on unmount, so React StrictMode does not double them. The board is never downloaded: comments are a separate endpoint.
Markers are DOM buttons outside the Konva scene, computed from the live `BoardView` and the viewport, and only those on screen are rendered.

## 7. Objects, restore, offline

* Delete an object: the thread stays, the marker disappears and the panel says the object is gone. It is never re-attached elsewhere.
* Undo or restore an object with the **same id**: the marker reconnects by id.
* Version restore only rewrites canvas content; comments, replies and notifications are untouched.
* Duplicating or pasting objects never copies comments (new ids).
* Offline: the canvas keeps working as before. The Comments panel shows an honest offline note, an unsent comment stays in the box (and in memory), nothing unsent is shown as posted,
  and Retry re-sends with the **same** `requestId`, so a request that actually reached the server is not duplicated. Comments are never put in the Yjs outbox.
  Limitation: a draft survives panel changes and retries but not a page reload.

## 8. API

| Method and path | Purpose |
|---|---|
| `GET /api/boards/:id/comments` with `status`, `limit`, `cursor` | threads with replies, `users`, `counts`, `nextCursor` (ascending by creation time) |
| `POST /api/boards/:id/comments` | `{body, objectId}` or `{body, x, y}` or `{body, parentId}`, optional `requestId` (uuid) |
| `PATCH /api/comments/:id` | `{body}` (author only) |
| `DELETE /api/comments/:id` | author or board owner |
| `POST /api/comments/:id/resolve` | `{resolved: true}` or `{resolved: false}` (threads only) |
| `GET /api/boards/:id/comments/mentionable` | people who can be mentioned on this board: `{members:[{userId,name,color,role}]}`, never e-mail addresses |
| `GET /api/notifications?limit&cursor&unread=1` | newest first, `unreadCount` |
| `POST /api/notifications/read` | `{all:true}` or `{ids:[...]}` (own rows only) |

Errors use the usual `{error:{code,message,details}}` envelope. Bodies are trimmed, 1 to 2000 characters, never HTML (React renders them as text).

## 9. Manual demo

1. Sign in as an owner, create a board, add a sticky note. Press `M`, click the note, type a comment and send. A marker appears on the note.
2. Share the board with a commenter and an editor. As the editor reply with `@` mention; the other browser's bell shows a badge within about 12 seconds.
3. Click the notification: the board opens, the Comments panel shows the thread and the object is selected.
4. Resolve the thread as the editor: it leaves the Open list and the marker disappears; the Resolved filter shows it.
5. Delete the sticky note, see the thread keep its text with the missing-object note, press Ctrl+Z and watch the marker return.

## 10. Phase 8 completion report (added in Phase 9A)

Evidence levels used below: **A** automated test that ran and passed, **M** manual or screenshot check, **I** inferred from the implementation (no test), **U** unverified.
The scenario numbers are the ones used in the Phase 8 brief and in the test titles. The brief's exact wording is not reproduced here; a row says what the test really asserts.

### 10.1 Mapping of the 60 scenarios to tests

| Scenarios | Topic | Evidence | Where (`tests/integration/api-comments.test.js` unless stated) |
|---|---|---|---|
| 1 to 5 | Owner, editor, commenter can comment; viewer can read but not create; outsider and anonymous refused | A | "1-5 ..." |
| 6 | A commenter cannot change the canvas (internal gateway answers 403) | A | "6 ..." |
| 7 to 9 | Edit and delete own; not others'; owner moderates by deleting, nobody edits others' text | A | "7-9 ..." |
| 10 | No cross-board access (edit, delete, resolve, reply, object of another board) | A | "10 ..." |
| 11 and 12 | Member removed, editor downgraded: access ends at once | A | "11-12 ..." and `comments-authorization.test.js` (5 deterministic tests, stale role, 3-connection pool); UI downgrade with the panel open: `comments.spec.js` "a role downgrade while the panel is open" |
| 13 and 14 | Object and point threads; replies flatten to one level; validation | A | "13-14 ..." |
| 15 | Concurrent replies persist | A | "15 ..." and the 30-reply test on a 3-connection pool |
| 16 and 17 | Delete a reply; delete a root with replies keeps a placeholder | A | "16-17 ..." and e2e "edit and delete your own comment" |
| 18 to 20 | Resolve, reopen, hidden by default, filters, role limits | A | "18-20 ..." and e2e "canvas-point comment, resolve and reopen" |
| 21 and 22 | Reload shows the same data; duplicate submission creates one comment | A | "21-22 ..." and e2e reload; the idempotent retry in the browser: e2e "an offline send keeps the text" |
| 23 to 25 | Mentions notify once, names from the server, repeated mention deduped | A | "23-24 ..." |
| 26 to 28 | Self mention, non-member, malformed token | A | "26-28 ..." and `tests/unit/comments.test.js` |
| 29 | Editing adds only new mentions | A | "29 ..." |
| 30 | A renamed user shows the current name | A | "30 ..." |
| autocomplete | Keyboard selection, Escape, only authorized people, no e-mail addresses | A (API list and keyboard flow), M (screenshot 03) | "the mention list ..." and e2e "@ autocomplete with the keyboard" |
| 31 to 35 | Mention and reply notifications, mention wins over reply, unread count, mark one and all | A | "31-35 ..." and e2e "mark all as read" |
| 36 | Nobody reads or changes another user's notifications | A | "36 ..." |
| 37 | The bell and the dropdown (badge, list, empty and error states) | A (badge, list, empty, mark all), **partial**: the error state with retry is not exercised by a test | e2e "@ autocomplete ...", "mark all as read and the empty state" |
| 38 | Access removed: no protected data, not counted as unread | A | "38 ..." and "removing a member ..." |
| 39 to 41 | AI done and failed notifications, once, never for a retry, no raw error text | A | "39-41 ..." |
| 42 to 45 | Markers follow moves, resize, frame children, pan and zoom | A for a move and for the marker staying under the object after a drag (e2e "a marker follows its object"); **partial**: resize, frame-children and pan/zoom are **I** (the marker is computed from the live `BoardView` box and the viewport on every render; no test) |
| 46 | Deleted object keeps the thread, no marker, never re-attached | A | "46 and 50 ..." and e2e marker disappears |
| 47 | Restored or undone object with the same id reconnects | A | e2e "a marker follows its object ... undo brings it back" and "comments survive a version restore ..." |
| 48 and 49 | Comments are not duplicated by duplicate or paste, are untouched by restore | A for restore; **I** for duplicate and paste (new object ids, comments are keyed by object id; no test) |
| 50 | Comments change neither the object list nor counts | A | "46 and 50 ..." and e2e "comment on an object with the tool" |
| 51 to 53 | Two browsers see comments and replies without reload; role changes while open | A | e2e "two browsers see each other's ..." and "commenter ... viewer ... editor resolves" (the owner's page updates by polling) |
| 54 and 55 | Offline: honest state, unsent text kept, retry makes one comment, reload shows one | A | e2e "an offline send keeps the text ..." |
| 56 | Polling is light (no board download, few requests) | A (request count with the panel closed), **partial**: "paused while hidden" and "bounded back-off" are **I** (implemented in `useComments.js` and `useNotifications.js`, not tested), idle redraw measured in the benchmark (PERFORMANCE.md section 11) |
| 57 | HTML and script in a comment are shown as text | A | "stores text safely ..." and e2e "HTML in a comment is shown as text" |
| 58 | Shortcuts are ignored while typing | A | e2e "keyboard shortcuts are ignored while typing a comment" |
| 59 | The evaluation API contract is unchanged | A | "59 ..." and the whole `eval-api` / `eval-concurrency` suites and `npm run test:eval` |
| 60 | Regression: earlier phases still pass | A | full runs at the end of Phase 8 and Phase 9A (see `docs/PROGRESS.md`) |

**Partially covered or not covered by a test:** scenarios 37 (error state), 42 to 45 (resize, frame children, pan and zoom), 48 (duplicate and paste), the hidden-tab pause and the back-off of polling. Each is implemented as described in section 6; none is verified by a test.

### 10.2 Performance with comments enabled

Measured in Phase 9A on a production build with 300 seeded threads: `docs/PERFORMANCE.md` section 11.

### 10.3 Interview-ready explanation

*Why not put comments in Yjs?* Comments are discussions about the board, not board content. In MySQL they get ordinary relational guarantees (a comment and its notifications commit in one transaction, unique keys deduplicate retries, permissions are re-read from the database on every write), and they cannot leak into undo, snapshots, compaction, versions or the evaluation API.
*How does a marker stay on its object?* A thread stores the object's stable id. The browser looks the object up in the live `BoardView` on every render and converts its box with the viewport, so moves, resizes, pan and zoom need no extra messages. A deleted object has no box, so there is no marker; if the id returns (undo or restore) the marker returns.
*How are duplicates prevented?* Each composer submission carries a `requestId`; `UNIQUE(author_id, request_key)` makes a retry return the existing comment. Notifications have unique keys per recipient, type and comment (or AI job).
*What happens when someone loses access mid-action?* Routes check the role first for a cheap refusal; the service re-reads the role on the transaction's own connection immediately before writing, so a stale role cannot write. Notification lists re-check board access per row and reveal nothing about a board the person can no longer open.
*Why polling?* Comments are low frequency, the realtime service is reserved for the canvas, and polling (4 s with the panel open, 15 s otherwise, 12 s for notifications, paused when hidden) needs no new infrastructure and degrades gracefully offline. The cost is up to a few seconds of delay.
