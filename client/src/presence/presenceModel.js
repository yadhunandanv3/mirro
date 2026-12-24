/**
 * Pure presence logic (no React, no Yjs types), so it is unit-tested directly.
 * `states` is awareness.getStates(): Map<clientId, {user:{id,name,color,role}, cursor:{x,y}|null, selection:string[]|null}>.
 * Every identity field was stamped by the SERVER; nothing here trusts or even looks at what a client claims about itself.
 */

/**
 * Group the awareness states into what the UI needs.
 *  - users: one entry per PERSON (several tabs of one person are one avatar, `connections` says how many)
 *  - cursors: one per OTHER person's connection that currently has a cursor on the board (never the own user's, not even from
 *    the own second tab)
 *  - selections: object id -> the people who have it selected
 */
export function collectPresence(states, { selfClientId, selfUserId }) {
  const users = new Map();
  const cursors = [];
  const selections = new Map();
  for (const [clientId, state] of states) {
    const u = state?.user;
    if (!u?.id) continue;
    const own = clientId === selfClientId || u.id === selfUserId;
    let entry = users.get(u.id);
    if (!entry) {
      entry = { id: u.id, name: u.name ?? 'Someone', color: u.color ?? '#4F46E5', role: u.role ?? null, connections: 0, self: u.id === selfUserId };
      users.set(u.id, entry);
    }
    entry.connections += 1;
    if (u.role) entry.role = u.role;
    if (own) continue;
    if (state.cursor && Number.isFinite(state.cursor.x) && Number.isFinite(state.cursor.y)) cursors.push({ clientId, userId: u.id, name: entry.name, color: entry.color, x: state.cursor.x, y: state.cursor.y });
    for (const objectId of Array.isArray(state.selection) ? state.selection : []) {
      if (!selections.has(objectId)) selections.set(objectId, new Map());
      selections.get(objectId).set(u.id, { userId: u.id, name: entry.name, color: entry.color });
    }
  }
  return {
    users: [...users.values()].sort((a, b) => Number(b.self) - Number(a.self) || a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1)),
    cursors,
    selections: new Map([...selections].map(([id, people]) => [id, [...people.values()]])),
  };
}

/** Stable text key for the parts of presence that React renders (not cursor positions), to avoid re-rendering for pure movement. */
export const usersKey = (users) => users.map((u) => `${u.id}:${u.name}:${u.color}:${u.role}:${u.connections}`).join('|');
export const selectionsKey = (selections) => [...selections].map(([id, p]) => `${id}=${p.map((x) => x.userId).join(',')}`).sort().join(';');
export const cursorClientsKey = (cursors) => cursors.map((c) => `${c.clientId}:${c.name}:${c.color}`).sort().join('|');

/**
 * Outgoing cursor throttle: at most one send per `intervalMs` (about 16 a second by default), a trailing send so the last
 * position always arrives, nothing is sent when the position has not changed (rounded to half a world unit), and `null`
 * (pointer left, tab hidden) is sent at once.
 */
export function createCursorPublisher(send, { intervalMs = 60, now = () => performance.now(), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let last; // last value actually sent
  let pending;
  let hasPending = false;
  let sentAt = -Infinity;
  let timer = null;
  const same = (a, b) => (a === null && b === null) || (a && b && a.x === b.x && a.y === b.y);
  const round = (p) => (p ? { x: Math.round(p.x * 2) / 2, y: Math.round(p.y * 2) / 2 } : null);
  const flush = () => {
    clearTimer(timer);
    timer = null;
    if (!hasPending) return;
    hasPending = false;
    if (last !== undefined && same(pending, last)) return;
    last = pending;
    sentAt = now();
    send(pending);
  };
  return {
    push(point) {
      const p = round(point);
      if (p === null) {
        pending = null;
        hasPending = true;
        flush();
        return;
      }
      pending = p;
      hasPending = true;
      const wait = intervalMs - (now() - sentAt);
      if (wait <= 0) flush();
      else if (!timer) timer = setTimer(flush, wait);
    },
    /** Forget what was sent (after a reconnect the others no longer know our position). */
    reset() {
      last = undefined;
    },
    flush,
    cancel() {
      clearTimer(timer);
      timer = null;
      hasPending = false;
    },
  };
}
