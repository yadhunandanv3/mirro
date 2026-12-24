import { expect, test } from '@playwright/test';
import {
  addSticky, addText, boardState, clickWorld, createBoard, createUser, drawConnector, drawShape, dragHandle, dragWorld, expectObjects, expectSaved, expectSelected, objectById, objectCount, openBoard, press,
} from '../lib/helpers.js';

async function newBoard(browser, label = 'editor') {
  const user = await createUser(label);
  const boardId = await createBoard(user, 'Editing board');
  const { context, page } = await openBoard(browser, user, boardId);
  return { user, boardId, context, page };
}
const obj = (page, id) => objectById(page, id);
const near = (value, expected, tolerance = 1) => expect(Math.abs(value - expected)).toBeLessThanOrEqual(tolerance);

test.describe('new tools: ellipse, text, connectors', () => {
  test('1. ellipse: click for the default, drag for a size, Shift for a circle, label editing, and it persists', async ({ browser }) => {
    const { context, page } = await newBoard(browser);
    const a = await drawShape(page, 'ellipse', { x: 300, y: 250 });
    expect(await obj(page, a)).toMatchObject({ type: 'ellipse', w: 160, h: 100, x: 220, y: 200 });
    const b = await drawShape(page, 'ellipse', { x: 500, y: 150 }, { x: 640, y: 210 });
    expect(await obj(page, b)).toMatchObject({ type: 'ellipse', x: 500, y: 150, w: 140, h: 60 });
    const c = await drawShape(page, 'ellipse', { x: 700, y: 300 }, { x: 790, y: 340 }, { hold: ['Shift'] });
    const circle = await obj(page, c);
    expect(circle.w).toBe(circle.h); // Shift makes a circle (the larger side)
    expect(circle.w).toBe(90);
    // label
    await clickWorld(page, 300, 250, { clickCount: 2 });
    await page.keyboard.type('Decision');
    await page.keyboard.press('Escape');
    await expect.poll(async () => (await obj(page, a)).text).toBe('Decision');
    await expectSaved(page);
    await page.reload();
    await expectObjects(page, (l) => l.find((o) => o.id === a)?.text === 'Decision' && l.length === 3);
    await context.close();
  });

  test('2. standalone text: click to create, multiline, double-click to edit, empty text is not kept', async ({ browser }) => {
    const { context, page } = await newBoard(browser);
    const t = await addText(page, 200, 200, 'Quarterly goals\nship v2');
    expect(await obj(page, t)).toMatchObject({ type: 'text', text: 'Quarterly goals\nship v2', fontSize: 20 });
    await clickWorld(page, 220, 200, { clickCount: 2 });
    await expect(page.getByTestId('text-editor')).toBeFocused();
    await press(page, 'Control+A');
    await page.keyboard.type('Edited text');
    await press(page, 'Escape');
    await expect.poll(async () => (await obj(page, t)).text).toBe('Edited text');
    const before = await objectCount(page);
    await addText(page, 500, 400, ''); // click, type nothing, leave
    expect(await objectCount(page)).toBe(before); // the empty text object was removed again
    await context.close();
  });

  test('3-4. connectors: free in every direction, and attached between two objects', async ({ browser }) => {
    const { context, page } = await newBoard(browser);
    const dirs = [
      [{ x: 100, y: 100 }, { x: 300, y: 160 }],
      [{ x: 100, y: 100 }, { x: 40, y: 20 }],
      [{ x: 400, y: 400 }, { x: 460, y: 330 }],
      [{ x: 500, y: 100 }, { x: 420, y: 180 }],
    ];
    for (const [from, to] of dirs) {
      const id = await drawConnector(page, from, to);
      const c = await obj(page, id);
      expect(c).toMatchObject({ type: 'connector', x: from.x, y: from.y, w: to.x - from.x, h: to.y - from.y });
      expect(c.from).toBeUndefined();
    }
    const a = await drawShape(page, 'rect', { x: 150, y: 450 }, { x: 250, y: 520 });
    const b = await drawShape(page, 'ellipse', { x: 600, y: 450 }, { x: 740, y: 530 });
    const link = await drawConnector(page, { x: 200, y: 485 }, { x: 670, y: 490 });
    const c = await obj(page, link);
    expect(c.from).toMatchObject({ id: a });
    expect(c.to).toMatchObject({ id: b });
    expect(c.x).toBeGreaterThanOrEqual(249); // leaves the rectangle through its border...
    expect(c.x + c.w).toBeLessThanOrEqual(671); // ...and enters the ellipse at its border
    await context.close();
  });

  test('5-6. an attached connector follows when its objects move or are resized; nothing is rewritten on the connector', async ({ browser }) => {
    const { context, page } = await newBoard(browser);
    const a = await drawShape(page, 'rect', { x: 150, y: 200 }, { x: 250, y: 280 });
    const b = await drawShape(page, 'rect', { x: 600, y: 200 }, { x: 700, y: 280 });
    const link = await drawConnector(page, { x: 200, y: 240 }, { x: 650, y: 240 });
    const first = await obj(page, link);
    await clickWorld(page, 650, 270);
    await dragWorld(page, { x: 650, y: 270 }, { x: 650, y: 470 }); // move b down 200
    await expect.poll(async () => (await obj(page, link)).h).toBeGreaterThan(first.h + 100);
    expect((await obj(page, b)).y).toBe(400);
    const moved = await obj(page, link);
    // resize a: its right border moves right, and so does the connector's start
    await clickWorld(page, 200, 270);
    await expectSelected(page, [a]);
    await dragHandle(page, a, 'e', 120, 0);
    await expect.poll(async () => (await obj(page, link)).x).toBeGreaterThan(moved.x + 60);
    expect((await obj(page, a)).w).toBe(220);
    await expectSaved(page);
    await context.close();
  });
});

test.describe('resizing', () => {
  for (const [n, type] of [[7, 'rect'], [8, 'sticky'], [9, 'ellipse']]) {
    test(`${n}. resize a ${type} with its handles at 100 % and at another zoom; stored as x y w h, never as scale`, async ({ browser }) => {
      const { context, page } = await newBoard(browser);
      let id;
      if (type === 'sticky') id = await addSticky(page, 400, 300, 'resize me');
      else id = await drawShape(page, type, { x: 300, y: 250 }, { x: 460, y: 350 });
      await clickWorld(page, 380, 300);
      await expectSelected(page, [id]);
      const start = await obj(page, id);
      await dragHandle(page, id, 'se', 80, 50);
      await expect.poll(async () => (await obj(page, id)).w).toBe(start.w + 80);
      expect(await obj(page, id)).toMatchObject({ x: start.x, y: start.y, h: start.h + 50 });
      await dragHandle(page, id, 'nw', -30, -20); // from the other corner: the box grows up and left
      await expect.poll(async () => (await obj(page, id)).x).toBe(start.x - 30);
      expect(await obj(page, id)).toMatchObject({ y: start.y - 20, w: start.w + 110, h: start.h + 70 });
      const stored = await obj(page, id);
      expect(Object.keys(stored)).not.toContain('scaleX');
      expect(Object.keys(stored)).not.toContain('width');

      // zoomed in: 60 SCREEN pixels are fewer WORLD units
      await page.getByTestId('zoom-in').click();
      await page.getByTestId('zoom-in').click();
      const scale = (await boardState(page)).viewport.scale;
      const before = await obj(page, id);
      const hx = (await boardState(page)).viewport.x + (before.x + before.w) * scale;
      const hy = (await boardState(page)).viewport.y + (before.y + before.h / 2) * scale;
      expect(hx).toBeGreaterThan(0);
      await dragHandle(page, id, 'e', 60 / scale, 0);
      await expect.poll(async () => (await obj(page, id)).w).toBeGreaterThan(before.w + 30);
      near((await obj(page, id)).w, before.w + 60 / scale, 2);
      expect(hy).toBeGreaterThan(0);
      await expectSaved(page);
      await page.reload();
      await expectObjects(page, (l) => l.find((o) => o.id === id)?.w === Math.round(before.w + 60 / scale) || Math.abs(l.find((o) => o.id === id)?.w - (before.w + 60 / scale)) <= 2);
      await context.close();
    });
  }

  test('resizing never goes below the minimum or negative, Shift keeps the ratio', async ({ browser }) => {
    const { context, page } = await newBoard(browser);
    const id = await drawShape(page, 'rect', { x: 300, y: 250 }, { x: 500, y: 350 });
    await clickWorld(page, 400, 300);
    await dragHandle(page, id, 'se', -900, -900); // far past the opposite corner
    await expect.poll(async () => (await obj(page, id)).w).toBe(24);
    expect(await obj(page, id)).toMatchObject({ w: 24, h: 24, x: 300, y: 250 });
    await dragHandle(page, id, 'se', 100, 40, { hold: ['Shift'] });
    const r = await obj(page, id);
    near(r.w / r.h, 1, 0.05);
    await context.close();
  });
});
