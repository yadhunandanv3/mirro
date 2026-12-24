import { expect, test } from '@playwright/test';
import {
  addSticky, addMember, boardState, clickWorld, createBoard, createUser, drawShape, dragHandle, dragWorld, expectObjects, expectSaved, expectSelected, fingerprint, marquee, objectById, objectsOf, openBoard, press, restObjects, rest, newEvalSession, openEvalBoard, undo,
} from '../lib/helpers.js';

async function newBoard(browser, label = 'undoer') {
  const user = await createUser(label);
  const boardId = await createBoard(user, 'Undo board');
  const { context, page } = await openBoard(browser, user, boardId);
  return { user, boardId, context, page };
}
const obj = (page, id) => objectById(page, id);
const depth = async (page) => (await boardState(page)).history;
const exists = async (page, id) => Boolean(await obj(page, id));

test.describe('per-user undo and redo in the browser', () => {
  test('19-20. undo and redo creation: keyboard, buttons and their enabled states', async ({ browser }) => {
    const { context, page } = await newBoard(browser);
    await expect(page.getByTestId('undo')).toBeDisabled();
    await expect(page.getByTestId('redo')).toBeDisabled();
    const id = await drawShape(page, 'rect', { x: 300, y: 250 }, { x: 440, y: 330 });
    await expect(page.getByTestId('undo')).toBeEnabled();
    await press(page, 'Control+z');
    await expect.poll(() => exists(page, id)).toBe(false);
    await expect(page.getByTestId('redo')).toBeEnabled();
    await press(page, 'Control+y');
    await expect.poll(() => exists(page, id)).toBe(true);
    await undo(page); // the button
    await expect.poll(() => exists(page, id)).toBe(false);
    await press(page, 'Control+Shift+z');
    await expect.poll(() => exists(page, id)).toBe(true);
    await expect(page.getByTestId('redo')).toBeDisabled();
    await expectSaved(page); // undo and redo were saved like any edit
    await page.reload();
    await expectObjects(page, (l) => l.some((o) => o.id === id));
    await context.close();
  });

  test('21-22. undo a movement; a long, slow drag is ONE undo step', async ({ browser }) => {
    const { context, page } = await newBoard(browser);
    const id = await drawShape(page, 'rect', { x: 300, y: 250 }, { x: 420, y: 320 });
    const start = await obj(page, id);
    const before = (await depth(page)).undoDepth;
    await dragWorld(page, { x: 350, y: 285 }, { x: 650, y: 485 }, { steps: 20, pauseMs: 60 }); // more than a second, many writes
    await expect.poll(async () => (await obj(page, id)).x).toBe(start.x + 300);
    expect((await depth(page)).undoDepth).toBe(before + 1);
    expect((await depth(page)).undoLabel).toBe('drag');
    await press(page, 'Control+z');
    await expect.poll(async () => (await obj(page, id)).x).toBe(start.x);
    expect(await obj(page, id)).toMatchObject({ x: start.x, y: start.y });
    await press(page, 'Control+z'); // the next undo is the creation, not a piece of the drag
    await expect.poll(() => exists(page, id)).toBe(false);
    await context.close();
  });

  test('23-26. undo a resize, a deletion (with its text), a formatting change and a multi-selection move', async ({ browser }) => {
    const { context, page } = await newBoard(browser);
    const note = await addSticky(page, 300, 250, 'precious words');
    const rect = await drawShape(page, 'rect', { x: 500, y: 200 }, { x: 620, y: 280 });
    // resize
    await clickWorld(page, 560, 240);
    const r0 = await obj(page, rect);
    await dragHandle(page, rect, 'se', 100, 60);
    await expect.poll(async () => (await obj(page, rect)).w).toBe(r0.w + 100);
    await press(page, 'Control+z');
    await expect.poll(async () => (await obj(page, rect)).w).toBe(r0.w);
    expect(await obj(page, rect)).toMatchObject({ x: r0.x, y: r0.y, h: r0.h }); // one resize, one step
    // format
    await page.getByTestId('ctx-fill').click();
    await page.getByTestId('fill-FBCFE8').click();
    await expect.poll(async () => (await obj(page, rect)).fill).toBe('#FBCFE8');
    await press(page, 'Control+z');
    await expect.poll(async () => (await obj(page, rect)).fill).toBeUndefined();
    // delete + undo
    await clickWorld(page, 300, 250);
    await press(page, 'Delete');
    await expect.poll(() => exists(page, note)).toBe(false);
    await press(page, 'Control+z');
    await expect.poll(() => exists(page, note)).toBe(true);
    expect((await obj(page, note)).text).toBe('precious words');
    // multi-selection move
    await marquee(page, { x: 100, y: 100 }, { x: 800, y: 400 });
    await expectSelected(page, [note, rect]);
    const s0 = await Promise.all([note, rect].map((id) => obj(page, id)));
    await dragWorld(page, { x: 300, y: 300 }, { x: 380, y: 380 });
    await expect.poll(async () => (await obj(page, note)).x).toBe(s0[0].x + 80);
    await press(page, 'Control+z');
    await expect.poll(async () => (await obj(page, note)).x).toBe(s0[0].x);
    expect(await obj(page, rect)).toMatchObject({ x: s0[1].x, y: s0[1].y }); // both came back with ONE undo
    // paste is one step
    await press(page, 'Control+c');
    await press(page, 'Control+v');
    await expectObjects(page, (l) => l.length === 4);
    await press(page, 'Control+z');
    await expectObjects(page, (l) => l.length === 2);
    await expectSaved(page);
    await context.close();
  });

  test('29. undo and redo after a network loss and reconnect', async ({ browser }) => {
    const { context, page } = await newBoard(browser);
    const id = await drawShape(page, 'rect', { x: 300, y: 250 }, { x: 420, y: 320 });
    await dragWorld(page, { x: 350, y: 285 }, { x: 450, y: 285 });
    await expectSaved(page);
    await context.setOffline(true);
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'offline');
    await dragWorld(page, { x: 450, y: 285 }, { x: 450, y: 400 }); // an edit while offline
    const x0 = (await obj(page, id)).x;
    await context.setOffline(false);
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected', { timeout: 30_000 });
    await expectSaved(page, 30_000);
    expect((await depth(page)).undoDepth).toBe(3); // creation, first drag, offline drag: the reconnect added nothing
    await press(page, 'Control+z'); // undo the offline drag, after the reconnect
    await expect.poll(async () => (await obj(page, id)).y).toBeLessThan(300);
    await expectSaved(page);
    await press(page, 'Control+Shift+z');
    await expect.poll(async () => (await obj(page, id)).y).toBeGreaterThan(300);
    await expectSaved(page);
    await page.reload();
    await expectObjects(page, (l) => l.find((o) => o.id === id)?.x === x0);
    await context.close();
  });
});

test.describe('undo with other people (the collaborative undo scenarios)', () => {
  async function pair(browser) {
    const owner = await createUser('owner');
    const editor = await createUser('editor');
    const boardId = await createBoard(owner, 'Collab undo');
    await addMember(owner, editor, 'editor');
    const a = await openBoard(browser, owner, boardId);
    const b = await openBoard(browser, editor, boardId);
    return { owner, editor, boardId, a, b };
  }
  const same = async (...pages) => {
    await expect
      .poll(async () => {
        const prints = await Promise.all(pages.map(async (p) => fingerprint(await objectsOf(p))));
        return prints.every((x) => x === prints[0]);
      }, { timeout: 15_000 })
      .toBe(true);
  };

  test('CRITICAL: A undoes its move; B\'s sticky note and B\'s text survive; both browsers and REST agree', async ({ browser }) => {
    const { owner, boardId, a, b } = await pair(browser);
    // A creates a rectangle
    const rect = await drawShape(a.page, 'rect', { x: 200, y: 200 }, { x: 340, y: 280 });
    await expectObjects(b.page, (l) => l.some((o) => o.id === rect));
    // B creates a sticky note
    const sticky = await addSticky(b.page, 600, 250, 'B original');
    await expectObjects(a.page, (l) => l.some((o) => o.id === sticky));
    // A moves the rectangle
    const r0 = await obj(a.page, rect);
    await dragWorld(a.page, { x: 270, y: 240 }, { x: 370, y: 340 });
    await expect.poll(async () => (await obj(b.page, rect)).x).toBe(r0.x + 100);
    // B changes the sticky note's text
    await clickWorld(b.page, 600, 250, { clickCount: 2 });
    await press(b.page, 'Control+a');
    await b.page.keyboard.type('B edited text');
    await press(b.page, 'Escape');
    await expect.poll(async () => (await obj(a.page, sticky)).text).toBe('B edited text');
    await expectSaved(a.page);
    await expectSaved(b.page);

    // A performs undo: the LAST step of A is the move
    await press(a.page, 'Control+z');
    await expect.poll(async () => (await obj(a.page, rect)).x).toBe(r0.x);
    await expect.poll(async () => (await obj(b.page, rect)).x).toBe(r0.x); // B sees A's undo
    for (const p of [a.page, b.page]) {
      expect(await obj(p, rect)).toMatchObject({ x: r0.x, y: r0.y }); // back at its previous position
      expect(await obj(p, sticky)).toMatchObject({ text: 'B edited text', type: 'sticky' }); // B's sticky exists, B's text unchanged
    }
    await same(a.page, b.page);
    await expectSaved(a.page);
    await expectSaved(b.page);
    // the REST GET result matches both browsers
    const viaRest = await restObjects({ board_id: boardId, viewer_token: owner.token });
    expect(fingerprint(viaRest)).toBe(fingerprint(await objectsOf(a.page)));
    expect(fingerprint(viaRest)).toBe(fingerprint(await objectsOf(b.page)));
    // B's own history is untouched by A's undo, and A cannot undo B's edit
    expect((await depth(b.page)).undoDepth).toBeGreaterThanOrEqual(2);
    await press(a.page, 'Control+z'); // A's next step is its own creation
    await expect.poll(async () => await exists(a.page, rect)).toBe(false);
    await expect.poll(async () => await exists(b.page, rect)).toBe(false);
    expect(await obj(b.page, sticky)).toMatchObject({ text: 'B edited text' });
    await press(a.page, 'Control+z'); // nothing left to undo: no effect on B's object
    expect(await obj(a.page, sticky)).toMatchObject({ text: 'B edited text' });
    await a.context.close();
    await b.context.close();
  });

  test('27-28. A moves, B recolours the same object, A undoes: B\'s colour stays; A redoes: still there', async ({ browser }) => {
    const { a, b } = await pair(browser);
    const id = await drawShape(a.page, 'rect', { x: 300, y: 250 }, { x: 440, y: 330 });
    await expectObjects(b.page, (l) => l.some((o) => o.id === id));
    const r0 = await obj(a.page, id);
    await dragWorld(a.page, { x: 370, y: 290 }, { x: 570, y: 390 });
    await expect.poll(async () => (await obj(b.page, id)).x).toBe(r0.x + 200);
    // B selects the object where it is now and changes its fill
    await clickWorld(b.page, 570, 390);
    await expectSelected(b.page, [id]);
    await b.page.getByTestId('ctx-fill').click();
    await b.page.getByTestId('fill-BFDBFE').click();
    await expect.poll(async () => (await obj(a.page, id)).fill).toBe('#BFDBFE');

    await press(a.page, 'Control+z'); // undo A's move
    await expect.poll(async () => (await obj(a.page, id)).x).toBe(r0.x);
    await expect.poll(async () => (await obj(b.page, id)).x).toBe(r0.x);
    for (const p of [a.page, b.page]) expect(await obj(p, id)).toMatchObject({ x: r0.x, y: r0.y, fill: '#BFDBFE' }); // colour preserved
    await press(a.page, 'Control+y'); // redo under the same conditions
    await expect.poll(async () => (await obj(b.page, id)).x).toBe(r0.x + 200);
    for (const p of [a.page, b.page]) expect(await obj(p, id)).toMatchObject({ x: r0.x + 200, fill: '#BFDBFE' });
    await same(a.page, b.page);
    await a.context.close();
    await b.context.close();
  });

  test('REST (evaluation) edits are not undoable and survive the user\'s undo', async ({ browser }) => {
    const session = await newEvalSession();
    const { context, page } = await openEvalBoard(browser, session, 'editor');
    const id = await drawShape(page, 'rect', { x: 300, y: 250 }, { x: 440, y: 330 });
    await expectSaved(page);
    expect((await rest(session.owner_token, 'PATCH', `/api/boards/${session.board_id}/objects/${id}`, { fill: '#BBF7D0', text: 'set by REST' })).status).toBe(200);
    await expectObjects(page, (l) => l.find((o) => o.id === id)?.text === 'set by REST');
    expect((await depth(page)).undoDepth).toBe(1); // only the creation
    const other = (await rest(session.owner_token, 'POST', `/api/boards/${session.board_id}/objects`, { type: 'sticky', text: 'REST made me' })).body.id;
    await expectObjects(page, (l) => l.some((o) => o.id === other));
    await press(page, 'Control+z'); // undo MY creation
    await expect.poll(async () => await exists(page, id)).toBe(false);
    expect((await restObjects(session)).map((o) => o.id)).toEqual([other]);
    await press(page, 'Control+z'); // nothing more to undo: the REST object stays
    expect(await exists(page, other)).toBe(true);
    await context.close();
  });
});
