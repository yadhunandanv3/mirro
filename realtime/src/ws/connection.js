import { can } from '@mirro/shared/roles';

let connectionSeq = 0; // opening order of connections in this process: a later connection of the same person is the newer one

/** One WebSocket client. Messages for a connection are handled strictly in order (see enqueue). */
export class Connection {
  constructor(ws, { id, maxMessagesPerSecond }) {
    this.ws = ws;
    this.id = id;
    this.openedSeq = ++connectionSeq;
    this.maxMessagesPerSecond = maxMessagesPerSecond;
    /** 'unauthenticated' -> 'authenticating' -> 'ready' -> 'closed' */
    this.state = 'unauthenticated';
    this.alive = true;
    this.user = null;
    this.role = null;
    this.roleVerifiedAt = 0;
    this.sid = null;
    this.expiresAtMs = null;
    this.tokenExpMs = null;
    this.boardId = null;
    this.room = null;
    this.awarenessIds = new Set();
    this.serverStep1Sent = false;
    this.awaitingStep2 = false;
    this.invalidCount = 0;
    this.authTimer = null;
    this._windowStart = Date.now();
    this._count = 0;
    this._chain = Promise.resolve();
  }

  get open() {
    return this.ws.readyState === 1;
  }

  canWrite() {
    return this.state === 'ready' && can(this.role, 'object.write');
  }

  /** True while under the per-second message budget. */
  allowMessage() {
    const now = Date.now();
    if (now - this._windowStart >= 1000) {
      this._windowStart = now;
      this._count = 0;
    }
    return ++this._count <= this.maxMessagesPerSecond;
  }

  sendJson(message) {
    if (this.open) this.ws.send(JSON.stringify(message));
  }

  sendBinary(tag, payload) {
    if (!this.open) return;
    const frame = new Uint8Array(1 + payload.length);
    frame[0] = tag;
    frame.set(payload, 1);
    this.ws.send(frame);
  }

  close(code, reason = '') {
    if (this.ws.readyState === 0 || this.ws.readyState === 1) this.ws.close(code, String(reason).slice(0, 100));
  }

  /** Send an error message and close. The close reason is the machine-readable code only. */
  fail(closeCode, code, message) {
    this.sendJson({ t: 'error', code, message });
    this.close(closeCode, code);
  }

  /** Run `fn` after every earlier task of this connection has finished (keeps message order across awaits). */
  enqueue(fn, onError) {
    this._chain = this._chain.then(fn).catch((err) => onError?.(err));
    return this._chain;
  }
}
