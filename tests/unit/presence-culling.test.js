import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness';
import { describe, expect, it } from 'vitest';
import { createObject } from '@mirro/shared/doc';
import { BoardView } from '../../client/src/canvas/boardView.js';
import { cullBox, objectBox, sameIds, viewBounds, visibleIds } from '../../client/src/canvas/culling.js';
import { collectPresence, createCursorPublisher } from '../../client/src/presence/presenceModel.js';
import { createPresenceStore } from '../../client/src/presence/usePresence.js';
import { screenToWorld, worldToScreen } from '../../client/src/canvas/viewport.js';

const user = (id, name, extra = {}) => ({ id, name, color: `#${id.repeat(6).slice(0, 6)}`, role: 'editor', ...extra });

describe('collectPresence', () => {
  const states = new Map([
    [1, { user: user('a', 'Ada'), cursor: null, selection: null }], // this browser
    [2, { user: user('b', 'Bob'), cursor: { x: 10, y: 20 }, selection: ['o1', 'o2'] }],
    [3, { user: user('b', 'Bob'), cursor: { x: 30, y: 40 }, selection: ['o2'] }], // Bob's second tab
    [4, { user: user('a', 'Ada'), cursor: { x: 5, y: 5 }, selection: ['o9'] }], // Ada's OTHER tab
    [5, { user: user('c', 'Cy', { role: 'viewer' }), cursor: null, selection: [] }],
    [6, { cursor: { x: 1, y: 1 } }], // no identity: ignored
  ]);
  const p = collectPresence(states, { selfClientId: 1, selfUserId: 'a' });

  it('groups connections by person and counts tabs', () => {
    expect(p.users.map((u) => [u.id, u.connections])).toEqual([['a', 2], ['b', 2], ['c', 1]]);
    expect(p.users[0].self).toBe(true);
    expect(p.users.find((u) => u.id === 'c').role).toBe('viewer');
  });

  it('never shows the own user\'s cursor or selection, not even from the own second tab', () => {
    expect(p.cursors.map((c) => c.clientId).sort()).toEqual([2, 3]);
    expect(p.selections.has('o9')).toBe(false);
  });

  it('merges selections per object and per person, and ignores identity-less states', () => {
    expect(p.selections.get('o1').map((x) => x.userId)).toEqual(['b']);
    expect(p.selections.get('o2').map((x) => x.userId)).toEqual(['b']); // two tabs of Bob: one entry
    expect(p.cursors.every((c) => c.name === 'Bob')).toBe(true);
  });

  it('ignores cursors with non-numeric coordinates', () => {
    const q = collectPresence(new Map([[2, { user: user('b', 'Bob'), cursor: { x: 'a', y: null } }]]), { selfClientId: 1, selfUserId: 'a' });
    expect(q.cursors).toEqual([]);
  });
});

describe('cursor publisher (throttle, dedupe, leave)', () => {
  const rig = () => {
    let t = 0;
    const sent = [];
    const timers = [];
    const pub = createCursorPublisher((p) => sent.push(p), { intervalMs: 60, now: () => t, setTimer: (fn, ms) => timers.push({ fn, at: t + ms }) && timers.length, clearTimer: () => {} });
    const advance = (ms) => {
      t += ms;
      for (const x of timers.splice(0)) (x.at <= t ? x.fn() : timers.push(x));
    };
    return { pub, sent, advance, now: () => t };
  };

  it('sends at most about 16 a second, and always the last position', () => {
    const { pub, sent, advance } = rig();
    for (let i = 1; i <= 100; i++) {
      pub.push({ x: i, y: i });
      advance(5); // a mouse event every 5 ms for half a second
    }
    advance(100);
    expect(sent.length).toBeLessThanOrEqual(10);
    expect(sent.length).toBeGreaterThan(3);
    expect(sent.at(-1)).toEqual({ x: 100, y: 100 });
  });

  it('does not repeat an unchanged position (rounded to half a unit)', () => {
    const { pub, sent, advance } = rig();
    pub.push({ x: 10, y: 10 });
    advance(100);
    pub.push({ x: 10.1, y: 10.2 });
    advance(100);
    pub.push({ x: 10, y: 10 });
    advance(100);
    expect(sent).toEqual([{ x: 10, y: 10 }]);
  });

  it('sends null (pointer left) at once, even inside the throttle window, and sends the position again afterwards', () => {
    const { pub, sent, advance } = rig();
    pub.push({ x: 1, y: 1 });
    pub.push(null);
    expect(sent).toEqual([{ x: 1, y: 1 }, null]);
    advance(1);
    pub.push({ x: 1, y: 1 });
    advance(100);
    expect(sent.at(-1)).toEqual({ x: 1, y: 1 });
    pub.reset(); // after a reconnect everybody forgot us
    pub.push({ x: 1, y: 1 });
    advance(100);
    expect(sent.filter((s) => s && s.x === 1).length).toBe(3);
  });
});

describe('world coordinates map to the receiver\'s own screen', () => {
  it('the same world point lands on the right pixel for different zoom levels and camera positions', () => {
    const world = { x: 1234.5, y: -300 };
    for (const vp of [{ x: 0, y: 0, scale: 1 }, { x: -800, y: 200, scale: 0.5 }, { x: 55, y: -40, scale: 2.5 }]) {
      const screen = worldToScreen(vp, world);
      expect(screenToWorld(vp, screen)).toEqual(world);
      // moving the camera moves the cursor with the board: the offset between cursor and an object stays the same in world units
      const object = { x: 1200, y: -280 };
      const dScreen = { x: screen.x - worldToScreen(vp, object).x, y: screen.y - worldToScreen(vp, object).y };
      expect(dScreen.x / vp.scale).toBeCloseTo(world.x - object.x, 9);
      expect(dScreen.y / vp.scale).toBeCloseTo(world.y - object.y, 9);
    }
  });
});

describe('presence store over a real awareness', () => {
  it('only tells React about things it renders; cursor movement alone is not a re-render', () => {
    const doc = new Y.Doc();
    const awareness = new Awareness(doc);
    const provider = { awareness, doc };
    const store = createPresenceStore(provider, 'me');
    let renders = 0;
    let moves = 0;
    store.subscribe(() => renders++);
    store.onPositions(() => moves++);
    const remote = new Y.Doc();
    const remoteAwareness = new Awareness(remote);
    const push = (state) => {
      remoteAwareness.setLocalState(state);
      const { encodeAwarenessUpdate, applyAwarenessUpdate } = awarenessModule;
      applyAwarenessUpdate(awareness, encodeAwarenessUpdate(remoteAwareness, [remote.clientID]), 'remote');
    };
    push({ user: user('b', 'Bob'), cursor: { x: 1, y: 1 }, selection: null });
    expect(renders).toBe(1);
    expect(store.getSnapshot().cursorClients.map((c) => c.name)).toEqual(['Bob']);
    for (let i = 2; i < 30; i++) push({ user: user('b', 'Bob'), cursor: { x: i, y: i }, selection: null });
    expect(renders).toBe(1); // 28 cursor moves, no further React render
    expect(moves).toBeGreaterThan(20);
    expect(store.current()[0]).toMatchObject({ x: 29, y: 29 });
    push({ user: user('b', 'Bob'), cursor: { x: 29, y: 29 }, selection: ['o1'] });
    expect(renders).toBe(2); // a selection is rendered
    expect(store.getSnapshot().selections.get('o1')[0].name).toBe('Bob');
    awarenessModule.removeAwarenessStates(awareness, [remote.clientID], 'gone');
    expect(store.getSnapshot().users).toEqual([]);
    store.destroy();
  });
});

import * as awarenessModule from 'y-protocols/awareness';

describe('viewport culling', () => {
  const size = { width: 1000, height: 600 };

  it('computes the visible world rectangle from camera and zoom (including negative coordinates)', () => {
    expect(viewBounds({ x: 0, y: 0, scale: 1 }, size)).toEqual({ x: 0, y: 0, w: 1000, h: 600 });
    expect(viewBounds({ x: 500, y: 300, scale: 2 }, size)).toEqual({ x: -250, y: -150, w: 500, h: 300 });
    expect(viewBounds({ x: -2000, y: 0, scale: 0.5 }, size)).toEqual({ x: 4000, y: 0, w: 2000, h: 1200 });
  });

  it('the cull box contains the viewport with a margin, is snapped to a grid, and stays the same while the camera moves a little', () => {
    const vp = { x: -300, y: -100, scale: 1 };
    const v = viewBounds(vp, size);
    const box = cullBox(vp, size);
    expect(box.x).toBeLessThanOrEqual(v.x - 450);
    expect(box.x + box.w).toBeGreaterThanOrEqual(v.x + v.w + 450);
    expect(box.y).toBeLessThanOrEqual(v.y);
    expect(cullBox({ x: -310, y: -105, scale: 1 }, size)).toEqual(box); // a few pixels of panning: nothing to re-mount
    expect(cullBox({ x: -300 - 600, y: -100, scale: 1 }, size)).not.toEqual(box); // a big move: new box
  });

  it('keeps objects that touch the area, drops others, and never removes anything from the document', () => {
    const doc = new Y.Doc();
    const inside = createObject(doc, { type: 'rect', x: 100, y: 100, w: 50, h: 50 });
    const partly = createObject(doc, { type: 'rect', x: -20, y: 10, w: 100, h: 50 });
    const far = createObject(doc, { type: 'rect', x: 9000, y: 9000, w: 50, h: 50 });
    const negative = createObject(doc, { type: 'rect', x: -9000, y: -9000, w: 50, h: 50 });
    const view = new BoardView(doc);
    const box = cullBox({ x: 0, y: 0, scale: 1 }, size);
    const ids = visibleIds(view, box);
    expect(ids).toContain(inside);
    expect(ids).toContain(partly);
    expect(ids).not.toContain(far);
    expect(ids).not.toContain(negative);
    expect(view.getIds()).toHaveLength(4); // the view still knows every object ...
    expect(doc.getMap('objects').size).toBe(4); // ... and so does the document
    expect(visibleIds(view, cullBox({ x: 9000, y: 9000, scale: 1 }, size))).toContain(negative); // objects at negative world coordinates: camera at +9000
    view.destroy();
  });

  it('keeps a long connector that crosses the screen while both ends are far away, and a frame around the viewport', () => {
    const doc = new Y.Doc();
    const connector = createObject(doc, { type: 'connector', x: -5000, y: 300, w: 10000, h: 0 });
    const frame = createObject(doc, { type: 'frame', x: -2000, y: -2000, w: 6000, h: 6000 });
    const titled = createObject(doc, { type: 'frame', x: 0, y: 2000, w: 300, h: 200, text: 'below' });
    const view = new BoardView(doc);
    const box = cullBox({ x: 0, y: 0, scale: 1 }, size);
    const ids = visibleIds(view, box);
    expect(ids).toContain(connector);
    expect(ids).toContain(frame);
    expect(ids).not.toContain(titled);
    expect(objectBox(view.get(titled)).y).toBe(2000 - 34); // the title above the top edge counts
    // the frame is first in drawing order (behind everything)
    expect(view.getIds()[0]).toBe(frame);
    view.destroy();
  });

  it('always keeps what is selected or edited, wherever it is', () => {
    const doc = new Y.Doc();
    const far = createObject(doc, { type: 'rect', x: 50000, y: 50000, w: 10, h: 10 });
    const view = new BoardView(doc);
    const box = cullBox({ x: 0, y: 0, scale: 1 }, size);
    expect(visibleIds(view, box)).toEqual([]);
    expect(visibleIds(view, box, [far])).toEqual([far]);
    view.destroy();
  });

  it('fit-to-content shows everything: every object is inside the cull box afterwards', () => {
    const doc = new Y.Doc();
    for (let i = 0; i < 200; i++) createObject(doc, { type: 'rect', x: (i % 20) * 400 - 3000, y: Math.floor(i / 20) * 400 - 1000, w: 100, h: 60 });
    const view = new BoardView(doc);
    const fit = { x: 330, y: 12, scale: 0.12 }; // what fitToBounds would choose here
    expect(visibleIds(view, cullBox(fit, size))).toHaveLength(200);
    view.destroy();
  });

  it('sameIds compares by content', () => {
    expect(sameIds(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(sameIds(['a', 'b'], ['b', 'a'])).toBe(false);
  });
});
