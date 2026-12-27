import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startEarlySocket, takeEarlySocket } from '../../client/src/realtime/earlySocket.js';

class FakeSocket {
  static instances = [];
  constructor(url) { this.url = url; this.sent = []; this.readyState = 0; this.closedWith = null; FakeSocket.instances.push(this); }
  send(m) { this.sent.push(m); }
  close(code, reason) { this.closedWith = [code, reason]; this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  receive(data) { this.onmessage?.({ data }); }
}

describe('early realtime socket', () => {
  const original = globalThis.WebSocket;
  beforeEach(() => { FakeSocket.instances = []; globalThis.WebSocket = FakeSocket; });
  afterEach(() => { takeEarlySocket({ boardId: 'x', token: 'x', url: 'x', WebSocketImpl: FakeSocket }); globalThis.WebSocket = original; vi.useRealTimers(); });

  it('sends the token as the FIRST MESSAGE (never in the address) and keeps what the server says, in order', () => {
    startEarlySocket({ boardId: 'b1', token: 'tok', url: 'wss://host/ws' });
    const s = FakeSocket.instances[0];
    expect(s.url).toBe('wss://host/ws');
    expect(s.url).not.toContain('tok');
    s.open();
    expect(JSON.parse(s.sent[0])).toEqual({ t: 'auth', token: 'tok', boardId: 'b1' });
    s.receive('{"t":"ready"}'); s.receive('second');
    const e = takeEarlySocket({ boardId: 'b1', token: 'tok', url: 'wss://host/ws', WebSocketImpl: FakeSocket });
    expect(e.ws).toBe(s);
    expect(e.queue.map((m) => m.data)).toEqual(['{"t":"ready"}', 'second']);
  });

  it('is handed over once; a second take finds nothing', () => {
    startEarlySocket({ boardId: 'b1', token: 'tok', url: 'u' });
    expect(takeEarlySocket({ boardId: 'b1', token: 'tok', url: 'u', WebSocketImpl: FakeSocket })).not.toBeNull();
    expect(takeEarlySocket({ boardId: 'b1', token: 'tok', url: 'u', WebSocketImpl: FakeSocket })).toBeNull();
  });

  it('is not used for another board, another token or another address, and is closed instead', () => {
    for (const [i, other] of [{ boardId: 'b2' }, { token: 'new' }, { url: 'v' }].entries()) {
      startEarlySocket({ boardId: 'b1', token: 'tok', url: 'u' });
      const s = FakeSocket.instances[i];
      expect(takeEarlySocket({ boardId: 'b1', token: 'tok', url: 'u', WebSocketImpl: FakeSocket, ...other })).toBeNull();
      expect(s.closedWith).not.toBeNull();
    }
  });

  it('is not used when it closed meanwhile (for example the server refused it) or when the provider uses another WebSocket class', () => {
    startEarlySocket({ boardId: 'b1', token: 'tok', url: 'u' });
    const s = FakeSocket.instances[0];
    s.onclose();
    expect(takeEarlySocket({ boardId: 'b1', token: 'tok', url: 'u', WebSocketImpl: FakeSocket })).toBeNull();
    startEarlySocket({ boardId: 'b1', token: 'tok', url: 'u' });
    expect(takeEarlySocket({ boardId: 'b1', token: 'tok', url: 'u', WebSocketImpl: class Other {} })).toBeNull();
  });

  it('does nothing without a token or board, and only one early socket exists at a time', () => {
    startEarlySocket({ boardId: 'b1', token: '', url: 'u' });
    startEarlySocket({ boardId: '', token: 't', url: 'u' });
    expect(FakeSocket.instances).toHaveLength(0);
    startEarlySocket({ boardId: 'b1', token: 't', url: 'u' });
    startEarlySocket({ boardId: 'b1', token: 't', url: 'u' });
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('closes a socket nobody adopted after 15 seconds', () => {
    vi.useFakeTimers();
    startEarlySocket({ boardId: 'b1', token: 'tok', url: 'u' });
    const s = FakeSocket.instances[0];
    vi.advanceTimersByTime(15_001);
    expect(s.closedWith).toEqual([1000, 'unused']);
  });
});
