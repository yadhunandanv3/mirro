# Version history, compaction and durability (Phase 7)

This document explains how Mirro keeps a board safe over time: how the update log is compacted into snapshots, how versions are saved, how a restore works without replacing the live document, what happens to people who were offline during a restore, and how AI undo fits into Ctrl+Z.

## 1. The three kinds of stored data (beginner version)

| Thing | What it is | Why it exists | Lifetime |
|---|---|---|---|
| **Update log** (`board_updates`) | One row per saved batch of edits (a Yjs update), numbered `seq` 1, 2, 3 ... | The truth: every acknowledged edit is a row here, committed in MySQL before the user is told "Saved". | Trimmed by compaction |
| **Snapshot** (`board_snapshots`) | The whole board as of one `seq` | So loading a board does not replay thousands of rows; recovery points | The newest two are kept |
| **Version** (`board_versions`) | A named copy of the whole board | For people: "go back to how it was" | Auto 20, manual 50, before-restore 20 per board |

Snapshots are for the machine (fast loading and crash recovery). Versions are for people (history, restore). They are stored separately on purpose: trimming the log or pruning snapshots never touches a version.

## 2. Snapshot compaction

Automatic triggers (all four, `REALTIME_COMPACTION_ENABLED`, default **on**; the flag and every threshold can still be overridden):

* 200 update rows since the last snapshot (`REALTIME_COMPACT_ROWS`)
* 2 MB of update data (`REALTIME_COMPACT_BYTES`)
* 60 seconds without a commit while something is uncompacted (`REALTIME_COMPACT_IDLE_MS`)
* the room closing (no connections for `REALTIME_ROOM_IDLE_MS`, or a graceful shutdown that completes its flush)

A trigger does nothing when nothing changed since the last snapshot (`seq` equals the snapshot watermark), and compactions of one board run one at a time under the board's persistence lock, so two cannot overlap and no commit can slip in halfway.

Steps (`BoardPersistence.compact`):

1. **Watermark** `S` = the highest committed `seq`.
2. **Rebuild from MySQL, not from memory**: the newest readable snapshot plus every committed row up to `S` are replayed into a scratch document and encoded. Uncommitted edits (still waiting for the database) can never be in a snapshot. A gap or an unresolved dependency aborts the compaction.
3. **Validate**: the encoded state must decode again and have the same state vector and object count as the replayed document.
4. **Transaction A**: insert the snapshot (`up_to_seq = S`) and, when due, an automatic version. Commit.
5. **Read it back** from MySQL and decode it. Only if that works:
6. **Transaction B**: delete log rows up to the snapshot that was used as the BASE (the previous one, never the new one) and keep the newest two snapshots. Rows above `S` are never touched.

Because trimming only goes back to the *previous* snapshot, a damaged newest snapshot can always be recovered from the previous snapshot plus the log. Failure behaviour (all tested): failure before A leaves everything as it was; a crash between A and B leaves an untrimmed log, which is harmless (the loader ignores rows at or below the newest snapshot, and the next compaction trims); B is one transaction.

**Loading** (`replayBoard`): newest readable snapshot, else the previous one, then the log. It fails explicitly, never serving an invented board, when snapshots exist but none can be read, or when update rows are missing right after the base (a trimmed log with no readable snapshot).

**AI and compaction.** AI operations keep their own rows (`ai_operations`) and their update rows are ordinary log rows, so after trimming a retried apply finds the operation record, answers from it and, when the log row is gone, simply does not re-publish (the snapshot already contains it). AI undo and redo work from `ai_operations`, not from the log, and were verified after compaction and restart.

## 3. Versions

| Kind | Created | Retention | Name |
|---|---|---|---|
| `auto` | during an eligible compaction, at most once per `REALTIME_AUTO_VERSION_INTERVAL_MS` (10 minutes, measured with the database clock) | newest 20 | "Automatic version" |
| `manual` | `POST /api/boards/:id/versions {name}` by an editor or owner | newest 50 | the user's name, 1 to 120 characters, one line |
| `pre_restore` | automatically, in the same transaction as a restore | newest 20 | `Before restoring "<name>"` |

A version stores the full Yjs state of the board at `base_seq`, plus `object_count` and `byte_size` (migration 0005) so the panel lists versions without reading the blobs. Creation and pruning share one transaction. Every query is scoped by board id: a version id of another board is "not found". The blobs never leave the server.

Roles: owners and editors save and restore; commenters and viewers can only list (`version.read`). The API enforces it with `requireBoardRole`, and the realtime service re-reads the role from MySQL again at the write boundary, and once more inside the exclusive slot immediately before anything is prepared.

## 4. Restore

A restore is **not** "load an old document". An old Yjs state merged into the current document would change nothing (CRDT merges only add), and swapping the live document would break every connected client. Instead the restore is an *ordinary Yjs update made against the current document*, exactly like an edit, that turns the board into the version's board:

1. Authenticate, check `version.restore`, check the version belongs to this board.
2. Take the board's **exclusive slot** (`Room.exclusive`, time limit `REALTIME_SLOT_LIMIT_MS`, default 5 s). While the slot is held, human edits and REST writes wait in order and are applied right after.
3. Flush pending edits to MySQL, so database and live document agree.
4. Re-check the role (a downgrade while waiting stops the restore here).
5. Decode the version into a scratch document and validate every object. A damaged version gives a clear 422; nothing is touched.
6. Capture the current board as a `pre_restore` version (id chosen now).
7. Fork the current document and rebuild the version's objects on the fork (`restoreObjects`): objects the version lacks are deleted; objects that are already identical are left alone (their CRDT identity stays); every other object is replaced by a fresh map built from the version's data under the **same id**. Order (`z`), colours, sizes, frame membership (`parentId`) and connector ends live in that data. Objects are rebuilt exactly as stored (an object without an author does not get the restoring user as author).
8. Check that the fork equals the version object for object.
9. Take the Yjs delta of the fork.
10. **One MySQL transaction**: the `restore` update row, the `pre_restore` version (and its pruning), and `boards.restore_generation + 1` with `restored_at`. The slot can no longer expire once this has begun (the commit is atomic); before it begins, a slot that ran out of time is abandoned and can never commit later.
11. Only after the commit: apply the committed delta to the live document (everybody receives it as a normal sync update), broadcast the informational `restored` message, and answer `{restored, preRestoreVersionId, generation, ...}`.

A failure at any step before 10 leaves the board, the versions and the generation exactly as they were. An ambiguous commit is resolved by looking for the row at that `seq` (identical bytes mean it committed). If the commit succeeded but publishing was interrupted, the restore is in MySQL, the next room load shows it, and a retry does not apply it twice (tested).

**Undo restore** is simply restoring the `pre_restore` version. The panel warns when the board changed after that restore (newer changes are replaced), and always saves another `pre_restore`, so even undoing is reversible.

**Two restores at once** are serialised by the slot; both succeed one after the other and the board ends as the second one says. Each creates its own `pre_restore` version.

## 5. Offline users and restore (policy)

User A restores a version while user B is offline with unsynced edits. What happens when B comes back:

* **The merge is safe because a restore is an ordinary update.** B's edits to objects that the restore deleted or replaced have no live object to land on, so they do not come back to life; B's *new* objects (made offline) merge in and are kept; edits to objects the restore left alone merge normally. Deleted objects are never resurrected by a stale client.
* **B must not lose edits silently.** The server stores a `restore_generation` per board (migration 0006) and sends it in the `ready` message of every connection. The browser keeps the generation it last saw in IndexedDB. If the number went up while unsynced work exists, the provider saves a **recovery copy** (the board as that device had it, including the offline edits) *before* the handshake merges anything, shows a banner ("A version was restored while you were offline ... merged where they still apply") and offers **Download copy** (JSON). The notice stays until dismissed and survives a reload.
* **No reliance on the WebSocket `restored` message.** It is informational (it also clears the user's undo history and shows a toast). A client that missed it (offline, asleep, reconnecting) learns from the generation in `ready`. Both paths are tested, including a reload.
* A device without unsynced work simply syncs; nothing needs recovering.

Other cases: edits that arrive *during* a restore wait at the write gate and apply on top of the restored board; a role downgrade stops the restore; an **AI job created before a restore** is cancelled (`board_restored`) instead of being applied to the new board; an **AI operation older than the restore** can no longer be undone or redone (`stale_after_restore`; the panel hides the buttons and Ctrl+Z drops the step); everyone's local undo history is cleared by a restore.

## 6. AI operations in Ctrl+Z

`HistoryManager` keeps one chronological stack of the user's own steps: local edits (Y.UndoManager items) and their own finished AI jobs (`recordAi`). Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y and the toolbar buttons all go through it. A local step uses the UndoManager; an AI step calls the server's persisted AI undo or redo (the same guarded endpoints as the Undo AI button, which still work and are kept in step through `syncAi`). While an AI step is in flight further presses are ignored (no double undo). If someone else already undid it, the step is consumed with a notice ("Already undone by someone else") and nothing else is undone. A temporary failure keeps the step; a permanent one (stale after a restore, permission, not found) drops it so the next press reaches the older steps. Typing in inputs keeps the browser's own undo.

## 7. Durability guarantees and how they were verified

| Guarantee | Verified by |
|---|---|
| An edit is acknowledged only after its MySQL commit | Phase 2A tests, unchanged |
| An abrupt kill loses no acknowledged edit, also while compactions run | simulated crash (`abandonAll`, 5 timings) and a **real OS process kill** (`taskkill /F` of an isolated realtime process) |
| Graceful shutdown flushes every room | `stop()` with slow commits and three rooms |
| A corrupt newest snapshot is recovered from the previous one; no readable snapshot with a trimmed log is a hard error | integration tests |
| Failure before the snapshot commit or while trimming loses nothing | injected database failures |
| Restart rebuilds the restored board; commit-without-publish is recovered | integration tests |
| MySQL outage gives honest unsaved states | Phase 2B and 7 (the status model never says Saved without an acknowledgement) |

Windows note: a Node process cannot receive a graceful `SIGTERM` or `SIGINT` from another process, so graceful shutdown is verified through the server's own `stop()`; an operating-system *signal* was not verified. The destructive tests only ever touch processes they started and `mirro_test_db`.

## 8. Known limitations

* No version preview (deliberately cut). A restore is confirmed by name, time and object count.
* A restore replaces *objects*, not board metadata such as the title or permissions, by design.
* The recovery copy is a JSON export for people; there is no one-click "re-apply my offline edits".
* Compaction trims the log only after a second snapshot exists, so a board's first snapshot does not reduce the row count by itself (the storage figures in `docs/PERFORMANCE.md` show this).
* Versions are full copies, so a board with thousands of objects stores a few hundred KB per version (at most 90 versions per board).
* After a restore, AI operations made before it cannot be undone (they refer to objects the restore replaced).

## 9. Manual demonstration

1. `npm run mysql:start`, `npm run dev`, sign in, open a board and add a few notes.
2. **History** in the header: type a name, **Save version**. Add more notes or delete some.
3. **Restore** on the first version: read the confirmation, confirm. The board changes; a "Before restore" version appears. Open the board in a second browser: it changed live.
4. **Undo restore** (the green box, or restore the "Before restore" entry). The warning appears if the board changed after the restore.
5. Offline test: in a second browser go offline (DevTools, Network, Offline), add a note, restore a version in the first browser, go online: the recovery banner offers the download.
6. Generate an AI diagram, add a note, press **Ctrl+Z** twice (the note, then the diagram) and **Ctrl+Shift+Z** twice.

## 10. Comments and restore (Phase 8)
Comments, replies and notifications live in MySQL tables that restore never touches. After a restore, threads whose object id exists in the restored board show their markers again; threads about objects that the restored version does not contain stay readable with a "no longer on the board" note and no marker. Comments are not part of versions, snapshots or compaction.
