import { expect, test } from '@playwright/test';
import { addSticky, boardState, clickWorld, createBoard, createUser, drawShape, dragWorld, expectObjects, expectSaved, expectSelected, marquee, objectById, objectCount, objectsOf, openBoard, press, rest, newEvalSession, restObjects } from '../lib/helpers.js';

async function newBoard(browser, label = 'selector') {
  const user = await createUser(label);
  const boardId = await createBoard(user, 'Selection board');
  const { context, page } = await openBoard(browser, user, boardId);
  return { user, boardId, context, page };
}
const obj = (page, id) => objectById(page, id);
const row = async (page, specs) => {
  const ids = [];
  for (const [i, s] of specs.entries()) ids.push(await drawShape(page, s, { x: 200 + i * 200, y: 200 }, { x: 320 + i * 200, y: 280 }));
  return ids;
};

test.describe('selection, clipboard, formatting and layers', () => {
  test('10-14. multi-selection: shift-click, marquee, select all, move, delete and duplicate several objects together', async ({ browser }) => {
    const { context, page } = await newBoard(browser);
    const [a, b, c] = await row(page, ['rect', 'ellipse', 'rect']);
    await clickWorld(page, 260, 240);
    await expectSelected(page, [a]);
    await clickWorld(page, 460, 240, { modifiers: ['Shift'] });
    await expectSelected(page, [a, b]);
    await clickWorld(page, 260, 240, { modifiers: ['Shift'] }); // shift-click again removes it
    await expectSelected(page, [b]);
    await press(page, 'Escape');
    await expectSelected(page, []);

    // marquee in world coordinates, also over a pan: selecting does not change the document
    const before = JSON.stringify(await objectsOf(page));
    await marquee(page, { x: 150, y: 150 }, { x: 520, y: 330 });
    await expectSelected(page, [a, b]);
    await marquee(page, { x: 150, y: 150 }, { x: 800, y: 330 });
    await expectSelected(page, [a, b, c]);
    expect(JSON.stringify(await objectsOf(page))).toBe(before);
    await clickWorld(page, 600, 450); // empty space clears
    await expectSelected(page, []);
    await press(page, 'Control+a');
    await expectSelected(page, [a, b, c]);

    // 12. move all three by dragging one of them
    const starts = await Promise.all([a, b, c].map((id) => obj(page, id)));
    await dragWorld(page, { x: 260, y: 250 }, { x: 330, y: 330 });
    await expect.poll(async () => (await obj(page, a)).x).toBe(starts[0].x + 70);
    for (const [i, id] of [a, b, c].entries()) expect(await obj(page, id)).toMatchObject({ x: starts[i].x + 70, y: starts[i].y + 80 });
    await expectSelected(page, [a, b, c]); // still selected

    // 14. duplicate all three (Ctrl+D): offset copies, originals untouched
    await press(page, 'Control+d');
    await expectObjects(page, (l) => l.length === 6);
    const after = await objectsOf(page);
    const copies = after.filter((o) => ![a, b, c].includes(o.id));
    expect(copies.map((o) => o.x).sort((x, y) => x - y)).toEqual([a, b, c].map((id) => starts[[a, b, c].indexOf(id)].x + 70 + 24).sort((x, y) => x - y));
    await expectSelected(page, copies.map((o) => o.id)); // the copies are selected

    // 13. delete the selection (the three copies)
    await press(page, 'Delete');
    await expectObjects(page, (l) => l.length === 3 && [a, b, c].every((id) => l.some((o) => o.id === id)));
    await expectSelected(page, []);
    await expectSaved(page);
    await context.close();
  });

  test('15. copy and paste: new ids, a small offset, relative positions kept, repeated pastes move further', async ({ browser }) => {
    const { context, page } = await newBoard(browser);
    const s = await addSticky(page, 300, 250, 'copy me');
    const r = await drawShape(page, 'rect', { x: 500, y: 200 }, { x: 600, y: 260 });
    await marquee(page, { x: 100, y: 100 }, { x: 700, y: 400 });
    await expectSelected(page, [s, r]);
    await press(page, 'Control+c');
    expect(await objectCount(page)).toBe(2);
    await press(page, 'Control+v');
    await expectObjects(page, (l) => l.length === 4);
    const first = (await objectsOf(page)).filter((o) => ![s, r].includes(o.id));
    const ox = (await obj(page, r)).x - (await obj(page, s)).x;
    const copyS = first.find((o) => o.type === 'sticky');
    const copyR = first.find((o) => o.type === 'rect');
    expect(copyS.text).toBe('copy me');
    expect(copyR.x - copyS.x).toBe(ox);
    expect(copyS.x).toBe((await obj(page, s)).x + 24);
    await press(page, 'Control+v');
    await expectObjects(page, (l) => l.length === 6);
    expect(new Set((await objectsOf(page)).map((o) => o.id)).size).toBe(6);
    await context.close();
  });

  test('copying and pasting must not interfere with typing: shortcuts are ignored inside text editing', async ({ browser }) => {
    const { context, page } = await newBoard(browser);
    const s = await addSticky(page, 300, 250, 'abc');
    await clickWorld(page, 300, 250, { clickCount: 2 });
    await expect(page.getByTestId('text-editor')).toBeFocused();
    await press(page, 'Control+a');
    await press(page, 'Delete'); // deletes the TEXT, not the object
    await page.keyboard.type('s and o and t and c'); // tool letters are just text here
    await press(page, 'Escape');
    await expect.poll(async () => (await obj(page, s))?.text).toBe('s and o and t and c');
    expect(await objectCount(page)).toBe(1);
    await context.close();
  });

  test('16-17. formatting: sticky colours, shape fill, stroke, width and transparency, all synchronised and persistent', async ({ browser }) => {
    const { context, page, boardId, user } = await newBoard(browser);
    void boardId;
    void user;
    const note = await addSticky(page, 250, 250, 'palette');
    await clickWorld(page, 250, 250);
    await expect(page.getByTestId('ctx-toolbar')).toBeVisible();
    for (const [hex, name] of [['BBF7D0', 'green'], ['BFDBFE', 'blue'], ['DDD6FE', 'purple'], ['FBCFE8', 'pink'], ['FED7AA', 'orange']]) {
      await page.getByTestId('ctx-fill').click();
      await page.getByTestId(`fill-${hex}`).click();
      await expect.poll(async () => (await obj(page, note)).fill, { message: name }).toBe(`#${hex}`);
    }
    await page.getByTestId('ctx-font-size').selectOption('28');
    await expect.poll(async () => (await obj(page, note)).fontSize).toBe(28);

    const rect = await drawShape(page, 'rect', { x: 500, y: 200 }, { x: 640, y: 290 });
    await page.getByTestId('ctx-fill').click();
    await page.getByTestId('fill-BFDBFE').click();
    await page.getByTestId('ctx-stroke').click();
    await page.getByTestId('stroke-E11D48').click();
    await page.getByTestId('ctx-width').click();
    await page.getByTestId('width-4').click();
    await expect.poll(async () => (await obj(page, rect)).strokeWidth).toBe(4);
    expect(await obj(page, rect)).toMatchObject({ fill: '#BFDBFE', stroke: '#E11D48', strokeWidth: 4 });
    const ell = await drawShape(page, 'ellipse', { x: 500, y: 350 }, { x: 640, y: 430 });
    await page.getByTestId('ctx-fill').click();
    await page.getByTestId('fill-transparent').click();
    await expect.poll(async () => (await obj(page, ell)).fill).toBe('transparent');

    const text = await (async () => {
      const { addText } = await import('../lib/helpers.js');
      return addText(page, 150, 450, 'Heading');
    })();
    await clickWorld(page, 160, 450);
    await page.getByTestId('ctx-font-size').selectOption('36');
    await page.getByTestId('ctx-align-center').click();
    await page.getByTestId('ctx-text-color').click();
    await page.getByTestId('color-4F46E5').click();
    await expect.poll(async () => (await obj(page, text)).align).toBe('center');
    expect(await obj(page, text)).toMatchObject({ fontSize: 36, color: '#4F46E5' });
    await expectSaved(page);
    await page.reload();
    await expectObjects(page, (l) => l.find((o) => o.id === note)?.fill === '#FED7AA' && l.find((o) => o.id === rect)?.stroke === '#E11D48' && l.find((o) => o.id === text)?.color === '#4F46E5');
    await context.close();
  });

  test('18. layer order: bring to front, send to back, forward and backward change z and what is drawn on top', async ({ browser }) => {
    const { context, page } = await newBoard(browser);
    const a = await drawShape(page, 'rect', { x: 300, y: 200 }, { x: 420, y: 300 });
    const b = await drawShape(page, 'rect', { x: 360, y: 240 }, { x: 480, y: 340 });
    const c = await drawShape(page, 'rect', { x: 420, y: 280 }, { x: 540, y: 380 });
    const order = async () => (await objectsOf(page)).sort((x, y) => x.z - y.z).map((o) => o.id);
    expect(await order()).toEqual([a, b, c]);
    await clickWorld(page, 310, 210); // only a is there
    await expectSelected(page, [a]);
    await page.getByTestId('ctx-arrange').click();
    await page.getByTestId('arrange-front').click();
    await expect.poll(order).toEqual([b, c, a]);
    await page.getByTestId('arrange-backward').click();
    await expect.poll(order).toEqual([b, a, c]);
    await page.getByTestId('arrange-back').click();
    await expect.poll(order).toEqual([a, b, c]);
    await page.getByTestId('arrange-forward').click();
    await expect.poll(order).toEqual([b, a, c]);
    // what is on top is what a click picks: a overlaps b and c's corner areas
    await clickWorld(page, 400, 280); // inside a, b (and not c)
    await expectSelected(page, [a]); // a is above b now
    await expectSaved(page);
    await page.reload();
    await expectObjects(page, (l) => JSON.stringify(l.sort((x, y) => x.z - y.z).map((o) => o.id)) === JSON.stringify([b, a, c]));
    await context.close();
  });

  test('35. evaluation-created objects of all six types can be selected, formatted, resized, moved and deleted with the new tools, and the REST API stays compatible', async ({ browser }) => {
    const session = await newEvalSession();
    const specs = [
      { type: 'sticky', x: 100, y: 100, w: 180, h: 120, text: 'sticky' },
      { type: 'rect', x: 340, y: 100, w: 160, h: 100, text: 'rect' },
      { type: 'ellipse', x: 560, y: 100, w: 160, h: 100, text: 'ellipse' },
      { type: 'text', x: 100, y: 300, w: 220, h: 40, text: 'text' },
      { type: 'connector', x: 380, y: 320, w: 200, h: -60, text: '' },
      { type: 'frame', x: 640, y: 280, w: 260, h: 180, text: 'frame' },
    ];
    const ids = {};
    for (const s of specs) ids[s.type] = (await rest(session.owner_token, 'POST', `/api/boards/${session.board_id}/objects`, s)).body.id;
    const { openEvalBoard } = await import('../lib/helpers.js');
    const { context, page } = await openEvalBoard(browser, session, 'editor');
    await expectObjects(page, (l) => l.length === 6);

    await clickWorld(page, 560 + 80, 150); // ellipse
    await expectSelected(page, [ids.ellipse]);
    await page.getByTestId('ctx-fill').click();
    await page.getByTestId('fill-FBCFE8').click();
    const { dragHandle } = await import('../lib/helpers.js');
    await dragHandle(page, ids.ellipse, 'se', 40, 30);
    await dragWorld(page, { x: 640, y: 150 }, { x: 700, y: 200 }); // move it
    await clickWorld(page, 200, 320);
    await expectSelected(page, [ids.text]); // text: selectable, resizable
    await dragHandle(page, ids.text, 'e', 60, 0);
    await clickWorld(page, 480, 290); // the connector's line
    await expectSelected(page, [ids.connector]);
    await page.getByTestId('ctx-stroke').click();
    await page.getByTestId('stroke-E11D48').click();
    await clickWorld(page, 900, 320); // the frame's right border (Phase 5: the body of a frame no longer catches clicks)
    await expectSelected(page, [ids.frame]);

    await expectSaved(page);
    const viaRest = await restObjects(session);
    const ell = viaRest.find((o) => o.id === ids.ellipse);
    expect(ell).toMatchObject({ type: 'ellipse', fill: '#FBCFE8', w: 200, h: 130 });
    expect(ell.x).toBe(620);
    expect(viaRest.find((o) => o.id === ids.text).w).toBe(280);
    expect(viaRest.find((o) => o.id === ids.connector).stroke).toBe('#E11D48');
    for (const o of viaRest) for (const k of ['id', 'type', 'x', 'y', 'w', 'h', 'text']) expect(o, `${o.type}.${k}`).toHaveProperty(k);
    // REST can still PATCH what the browser edited, and the browser sees it
    const patched = await rest(session.owner_token, 'PATCH', `/api/boards/${session.board_id}/objects/${ids.ellipse}`, { text: 'from REST', fill: 'transparent' });
    expect(patched.status).toBe(200);
    await expectObjects(page, (l) => l.find((o) => o.id === ids.ellipse)?.text === 'from REST');
    // delete the connector with the keyboard
    await clickWorld(page, 480, 290);
    await press(page, 'Delete');
    await expect.poll(async () => (await restObjects(session)).some((o) => o.id === ids.connector)).toBe(false);
    expect((await restObjects(session)).length).toBe(5);
    expect((await boardState(page)).objects.length).toBe(5);
    await context.close();
  });
});
