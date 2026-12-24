import * as Y from 'yjs';
import { getObjects } from '@mirro/shared/doc';
import { LocalOrigin } from './origins.js';

/**
 * Per-user undo and redo for ONE board session (Phase 4), built on Y.UndoManager.
 *
 * What is recorded: only transactions whose origin is a LocalOrigin, i.e. the user's own edits in this browser. Remote updates
 * from other people, REST evaluation writes, IndexedDB hydration, reconnect synchronisation and recovery are never tracked, so
 * undo can never touch somebody else's work. Undo is not a snapshot restore: Yjs applies the INVERSE of this user's own change
 * as a new, ordinary transaction (origin: the undo manager). That transaction is sent, acknowledged and persisted like any other
 * edit and it leaves independent concurrent changes of other people (and other fields of the same object) alone.
 *
 * Capture boundaries are explicit. Yjs normally merges edits that happen within `captureTimeout` ms of each other; here the
 * timeout is effectively infinite and a NEW undo step starts exactly when the gesture group changes (see origins.js). So one
 * drag, one resize, one paste, one delete, one formatting change and one burst of typing are each ONE step, however long they
 * take, and two separate actions never merge.
 *
 * Limits (inherent to CRDT undo): if someone else overwrote the very same property afterwards, undo cannot restore the older
 * value over their newer one; if someone deleted an object, undoing a move of it does nothing.
 *
 * Phase 7: AI operations of THIS user join the chronological history. `actions` is a stack of what Ctrl+Z will undo next, interleaving
 * `{kind:'local'}` entries (one per Y.UndoManager item, in the order they were made) and `{kind:'ai', jobId}` entries (pushed by
 * `recordAi` when the user's own AI job finished). A local entry is undone with the UndoManager; an AI entry calls the server's
 * persisted AI undo (the injected `aiHandler`), which keeps its own guards (it never overwrites later human edits). AI writes
 * are remote updates and never enter the UndoManager. While an asynchronous AI step is running, further undo or redo requests are
 * ignored (`pending`), so keyboard repeat cannot undo twice.
 */
const NEVER = 2 ** 31; // ms: "never merge by time"

export class HistoryManager {
  constructor(doc, { captureTimeout = NEVER } = {}) {
    this.doc = doc;
    this.manager = new Y.UndoManager(getObjects(doc), {
      trackedOrigins: new Set([LocalOrigin]),
      captureTimeout,
    });
    this.currentGroup = null;
    this.listeners = new Set();
    this.actions = []; // undo order, newest last
    this.redoActions = [];
    this.pending = false; // an asynchronous AI undo or redo is running
    this._applying = false; // true while WE drive the UndoManager (its events must not create entries)
    this.aiHandler = null; // async (direction, jobId) => { ok, idempotent?, skipped?, error? }
    this.onNotice = null; // (message) => void, for failures and "already undone"
    this._snapshot = this._read();

    // Runs before the UndoManager's own afterTransaction handler: a new gesture group closes the previous undo step.
    this._before = (tr) => {
      if (tr.origin instanceof LocalOrigin && tr.origin.group !== this.currentGroup) {
        this.currentGroup = tr.origin.group;
        this.manager.stopCapturing();
      }
    };
    doc.on('beforeTransaction', this._before);

    this._added = (event) => {
      const origin = event.origin;
      if (!this._applying && event.type === 'undo') {
        // a NEW step of the user's own: it becomes the newest action and ends any redo chain
        this.actions.push({ kind: 'local' });
        this.redoActions = [];
      }
      if (origin instanceof LocalOrigin && !event.stackItem.meta.has('action')) {
        event.stackItem.meta.set('action', origin.action);
        event.stackItem.meta.set('group', origin.group);
      }
      this._changed();
    };
    this._changed = () => {
      this._snapshot = this._read();
      for (const l of [...this.listeners]) l();
    };
    this.manager.on('stack-item-added', this._added);
    this.manager.on('stack-item-popped', this._changed);
    this.manager.on('stack-cleared', () => {
      if (!this._applying) {
        this.actions = this.actions.filter((a) => a.kind === 'ai');
        this.redoActions = this.redoActions.filter((a) => a.kind === 'ai');
      }
      this._changed();
    });
    this.manager.on('stack-item-updated', this._changed);
  }

  _read() {
    return Object.freeze({
      canUndo: this.actions.length > 0 && !this.pending,
      canRedo: this.redoActions.length > 0 && !this.pending,
      undoDepth: this.actions.length,
      redoDepth: this.redoActions.length,
      pending: this.pending,
    });
  }

  /** Stable snapshot for useSyncExternalStore. */
  getSnapshot = () => this._snapshot;

  subscribe = (fn) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  /** The user's own AI job finished and changed the board: Ctrl+Z can now undo it, in chronological order. */
  recordAi(jobId) {
    if (this.actions.some((a) => a.kind === 'ai' && a.jobId === jobId) || this.redoActions.some((a) => a.kind === 'ai' && a.jobId === jobId)) return;
    this.actions.push({ kind: 'ai', jobId });
    this.redoActions = [];
    this._changed();
  }

  /** Bring an AI entry in line with what the server says (an explicit Undo AI button, or another editor, may have acted). */
  syncAi(jobId, { state, stale }) {
    const inUndo = this.actions.findIndex((a) => a.kind === 'ai' && a.jobId === jobId);
    const inRedo = this.redoActions.findIndex((a) => a.kind === 'ai' && a.jobId === jobId);
    if (stale) {
      if (inUndo >= 0) this.actions.splice(inUndo, 1);
      if (inRedo >= 0) this.redoActions.splice(inRedo, 1);
    } else if (state === 'undone' && inUndo >= 0) {
      const [entry] = this.actions.splice(inUndo, 1);
      this.redoActions.push(entry);
    } else if (state === 'applied' && inRedo >= 0) {
      const [entry] = this.redoActions.splice(inRedo, 1);
      this.actions.push(entry);
    } else return;
    this._changed();
  }

  /** Undo the user's latest step (their own edit, or their own AI operation). Returns true or false for an edit; a Promise of that for an AI step. */
  undo() {
    if (this.pending) return false;
    const top = this.actions.at(-1);
    if (!top) return false;
    if (top.kind === 'ai') return this._aiStep('undo', top); // a Promise: the server does the work
    this.currentGroup = null; // the next edit must start a fresh step, never merge into the one just undone
    return this._localStep('undo', top);
  }

  redo() {
    if (this.pending) return false;
    const top = this.redoActions.at(-1);
    if (!top) return false;
    if (top.kind === 'ai') return this._aiStep('redo', top);
    this.currentGroup = null;
    return this._localStep('redo', top);
  }

  _localStep(direction, entry) {
    const stack = () => (direction === 'undo' ? this.manager.undoStack : this.manager.redoStack);
    const before = stack().length;
    this._applying = true;
    let changed = false;
    try {
      changed = Boolean(direction === 'undo' ? this.manager.undo() : this.manager.redo());
    } finally {
      this._applying = false;
    }
    // Yjs skips steps that no longer change anything (their objects were deleted by somebody else) and may consume several:
    // drop the same number of older local entries so the two stacks stay in step.
    const consumed = Math.max(0, before - stack().length);
    const from = direction === 'undo' ? this.actions : this.redoActions;
    const to = direction === 'undo' ? this.redoActions : this.actions;
    from.pop();
    for (let n = 1; n < consumed; n++) {
      const i = from.map((a) => a.kind).lastIndexOf('local');
      if (i >= 0) from.splice(i, 1);
    }
    if (changed) to.push(entry);
    this._changed();
    return changed;
  }

  async _aiStep(direction, entry) {
    this.pending = true;
    this._changed();
    let result;
    try {
      result = this.aiHandler ? await this.aiHandler(direction, entry.jobId) : { ok: false, error: 'AI undo is not available here' };
    } catch (err) {
      result = { ok: false, error: err?.message || 'The AI change could not be reversed' };
    }
    const from = direction === 'undo' ? this.actions : this.redoActions;
    const to = direction === 'undo' ? this.redoActions : this.actions;
    const i = from.indexOf(entry);
    if (result.ok) {
      // Success, including "somebody else already did it": the step is consumed either way, and the user is told which.
      if (i >= 0) from.splice(i, 1);
      to.push(entry);
      if (result.idempotent) this.onNotice?.(direction === 'undo' ? 'Already undone by someone else' : 'Already restored by someone else');
      else if (result.skipped?.length) this.onNotice?.(`${direction === 'undo' ? 'Undone' : 'Restored'}, ${result.skipped.length} ${result.skipped.length === 1 ? 'change was' : 'changes were'} skipped to protect later edits`);
    } else {
      // A failed or refused step (stale after a restore, permission, network): the entry is kept when the failure may be temporary
      // and dropped when it can never work, so the next Ctrl+Z reaches the older steps instead of looping on this one.
      if (i >= 0 && result.permanent) from.splice(i, 1);
      this.onNotice?.(result.error || 'The AI change could not be reversed');
    }
    this.pending = false;
    this._changed();
    return Boolean(result.ok);
  }

  /** Label of the step undo would revert, for tooltips ("drag", "paste", ...). */
  peekUndoLabel() {
    const top = this.actions.at(-1);
    return top?.kind === 'ai' ? 'ai' : (this.manager.undoStack.at(-1)?.meta.get('action') ?? null);
  }

  peekRedoLabel() {
    const top = this.redoActions.at(-1);
    return top?.kind === 'ai' ? 'ai' : (this.manager.redoStack.at(-1)?.meta.get('action') ?? null);
  }

  /** Forget everything (document replaced, write access lost, session ended). */
  clear() {
    this.manager.clear();
    this.actions = [];
    this.redoActions = [];
    this.currentGroup = null;
    this._changed();
  }

  destroy() {
    this.doc.off('beforeTransaction', this._before);
    this.manager.destroy();
    this.listeners.clear();
  }
}
