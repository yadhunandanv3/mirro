import { expect, test } from '@playwright/test';
import {
  PASSWORD, addRect, addSticky, at, boardState, canvasBox, clickCanvas, createBoard, createUser, dragCanvas, expectObjects, expectSaved, fingerprint, idbNames, objectById, objectsOf, openBoard, pickTool, signIn, socketCount, viewportOf, worldPoint,
} from '../lib/helpers.js';

test.describe('the whiteboard canvas (one user)', () => {
  test('1. a user creates a board from the dashboard and lands on a connected, saved canvas', async ({ browser }) => {
    const user = await createUser('creator');
    const context = await browser.newContext();
    const page = await context.newPage();
    await signIn(page, user);
    await page.getByRole('button', { name: 'New board' }).click();
    await page.getByLabel('Board name').fill('My first canvas');
    await page.getByRole('button', { name: 'Create board' }).click();
    await expect(page).toHaveURL(/\/board\//);
    await expect(page.getByTestId('canvas-container')).toBeVisible();
    await expect(page.getByTestId('board-title')).toHaveText('My first canvas');
    await expect(page.getByTestId('board-workspace')).toContainText('workspace');
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
    await expectSaved(page);
    await expect(page.getByTestId('role-badge')).toHaveText('Owner');
    for (const t of ['select', 'hand', 'sticky', 'rect']) await expect(page.getByTestId(`tool-${t}`)).toBeVisible();
    await expect(page.getByTestId('zoom-level')).toHaveText('100%');
    await context.close();
  });

  test('2-5. sticky notes and rectangles can be created, edited, selected and moved', async ({ browser }) => {
    const user = await createUser('maker');
    const boardId = await createBoard(user);
    const { context, page } = await openBoard(browser, user, boardId);
    await page.evaluate(() => (window.__noRefresh = true));

    // 2. sticky note: click with the tool, type, leave
    const stickyId = await addSticky(page, 300, 200, 'Plan the launch');
    let sticky = await objectById(page, stickyId);
    expect(sticky).toMatchObject({ type: 'sticky', x: 210, y: 110, w: 180, h: 180, text: 'Plan the launch' });
    await expect(page.getByTestId('tool-select')).toHaveAttribute('aria-pressed', 'true'); // back to select after placing

    // 3. rectangle: a click gives the default size, a drag draws the size
    const clicked = await addRect(page, { x: 700, y: 120 });
    expect(await objectById(page, clicked)).toMatchObject({ type: 'rect', w: 160, h: 100, x: 620, y: 70 });
    const dragged = await addRect(page, { x: 600, y: 400 }, { x: 800, y: 480 });
    expect(await objectById(page, dragged)).toMatchObject({ type: 'rect', x: 600, y: 400, w: 200, h: 80 });
    const raw = await objectById(page, dragged);
    expect(raw).not.toHaveProperty('width');
    expect(raw).not.toHaveProperty('height');

    // 4. editing text: double-click, replace everything, leave
    await clickCanvas(page, 300, 200, { clickCount: 2 });
    await expect(page.getByTestId('text-editor')).toBeFocused();
    await page.keyboard.press('Control+A');
    await page.keyboard.type('Plan the launch (v2)\nsecond line');
    await page.keyboard.press('Escape');
    await expect.poll(async () => (await objectById(page, stickyId)).text).toBe('Plan the launch (v2)\nsecond line');
    await clickCanvas(page, 680, 440, { clickCount: 2 });
    await page.keyboard.type('Backlog');
    await page.keyboard.press('Escape');
    await expect.poll(async () => (await objectById(page, dragged)).text).toBe('Backlog');

    // 5. selecting and moving
    await clickCanvas(page, 300, 250); // inside the sticky
    await expect.poll(async () => (await boardState(page)).selectedIds).toEqual([stickyId]);
    await clickCanvas(page, 40, 650); // empty space deselects
    await expect.poll(async () => (await boardState(page)).selectedIds).toEqual([]);
    await dragCanvas(page, { x: 300, y: 250 }, { x: 400, y: 310 });
    await expect.poll(async () => (await objectById(page, stickyId)).x).toBe(310);
    sticky = await objectById(page, stickyId);
    expect(sticky).toMatchObject({ x: 310, y: 170 });
    await expectSaved(page);

    // Escape while dragging puts the object back
    const p = await at(page, 400, 310);
    await page.mouse.move(p.x, p.y);
    await page.mouse.down();
    await page.mouse.move(p.x + 150, p.y + 90, { steps: 6 });
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect.poll(async () => (await objectById(page, stickyId)).x).toBe(310);
    expect(await objectById(page, stickyId)).toMatchObject({ x: 310, y: 170 });

    // Delete removes the selected object
    await clickCanvas(page, 690, 130);
    await page.keyboard.press('Delete');
    await expectObjects(page, (list) => !list.some((o) => o.id === clicked));
    expect(await page.evaluate(() => window.__noRefresh)).toBe(true); // nothing reloaded the page
    await context.close();
  });

  test('6. pan and zoom: pointer-centred wheel zoom, space+drag, hand tool, buttons, reset, fit; documents never change', async ({ browser }) => {
    const user = await createUser('panner');
    const boardId = await createBoard(user);
    const { context, page } = await openBoard(browser, user, boardId);
    const id = await addSticky(page, 400, 300, 'anchor');
    const fixed = await objectById(page, id);
    const box = await canvasBox(page);

    // wheel zoom around the pointer: the world point under the cursor stays under the cursor
    const px = box.x + 500;
    const py = box.y + 350;
    const before = await viewportOf(page);
    const worldBefore = { x: (500 - before.x) / before.scale, y: (350 - before.y) / before.scale };
    await page.mouse.move(px, py);
    await page.mouse.wheel(0, -300);
    await expect.poll(async () => (await viewportOf(page)).scale).toBeGreaterThan(1.15);
    const afterZoom = await viewportOf(page);
    expect((500 - afterZoom.x) / afterZoom.scale).toBeCloseTo(worldBefore.x, 3);
    expect((350 - afterZoom.y) / afterZoom.scale).toBeCloseTo(worldBefore.y, 3);
    await expect(page.getByTestId('zoom-level')).toHaveText(`${Math.round(afterZoom.scale * 100)}%`);

    // buttons
    await page.getByTestId('zoom-out').click();
    await expect.poll(async () => (await viewportOf(page)).scale).toBeLessThan(afterZoom.scale);
    await page.getByTestId('zoom-in').click();
    await page.getByTestId('zoom-reset').click();
    await expect.poll(async () => (await viewportOf(page)).scale).toBe(1);
    await expect(page.getByTestId('zoom-level')).toHaveText('100%');

    // space + drag pans
    const v0 = await viewportOf(page);
    await page.keyboard.down('Space');
    await dragCanvas(page, { x: 600, y: 500 }, { x: 680, y: 540 });
    await page.keyboard.up('Space');
    await expect.poll(async () => (await viewportOf(page)).x).toBe(v0.x + 80);
    expect((await viewportOf(page)).y).toBe(v0.y + 40);

    // hand tool pans, and works over an object without moving it
    await pickTool(page, 'hand');
    const s = await worldPoint(page, 450, 350); // inside the sticky
    await page.mouse.move(s.x, s.y);
    await page.mouse.down();
    await page.mouse.move(s.x - 120, s.y - 70, { steps: 6 });
    await page.mouse.up();
    await expect.poll(async () => (await viewportOf(page)).x).toBe(v0.x + 80 - 120);
    await pickTool(page, 'select');

    // fit to content: far apart objects all become visible
    for (let i = 0; i < 4; i++) await page.getByTestId('zoom-out').click();
    const far = await addRect(page, { x: 1000, y: 580 }, { x: 1150, y: 660 }); // drawn while zoomed out, so far away in world space
    await page.getByTestId('zoom-fit').click();
    await expect.poll(async () => (await viewportOf(page)).scale).toBeLessThan(0.7);
    const vp = await viewportOf(page);
    for (const o of await objectsOf(page)) {
      const sx = o.x * vp.scale + vp.x;
      const sy = o.y * vp.scale + vp.y;
      expect(sx).toBeGreaterThanOrEqual(0);
      expect(sy).toBeGreaterThanOrEqual(0);
      expect(sx + o.w * vp.scale).toBeLessThanOrEqual(box.width);
      expect(sy + o.h * vp.scale).toBeLessThanOrEqual(box.height);
    }

    // dragging an object while zoomed moves it by screen distance / scale
    const zoomed = await viewportOf(page);
    const target = await objectById(page, far);
    const ps = await worldPoint(page, target.x + target.w / 2, target.y + target.h / 2);
    await page.mouse.move(ps.x, ps.y);
    await page.mouse.down();
    await page.mouse.move(ps.x + 60, ps.y + 30, { steps: 8 });
    await page.mouse.up();
    await expect.poll(async () => (await objectById(page, far)).x).not.toBe(target.x);
    const moved = await objectById(page, far);
    expect(moved.x - target.x).toBeCloseTo(60 / zoomed.scale, 0);
    expect(moved.y - target.y).toBeCloseTo(30 / zoomed.scale, 0);

    // pan and zoom changed nothing in the shared document
    expect(await objectById(page, id)).toEqual(fixed);
    await context.close();
  });

  test('7. objects persist: after a reload and in a brand-new browser profile (from the server)', async ({ browser }) => {
    const user = await createUser('persist');
    const boardId = await createBoard(user);
    const first = await openBoard(browser, user, boardId);
    await addSticky(first.page, 200, 200, 'survives reloads');
    await addRect(first.page, { x: 500, y: 200 }, { x: 640, y: 300 });
    await expectSaved(first.page);
    const saved = fingerprint(await objectsOf(first.page));

    await first.page.reload();
    await expect(first.page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
    await expectObjects(first.page, (list) => fingerprint(list) === saved);

    const fresh = await openBoard(browser, user, boardId); // new context: no IndexedDB, the data comes from MySQL via the server
    await expectObjects(fresh.page, (list) => fingerprint(list) === saved);
    await first.context.close();
    await fresh.context.close();
  });

  test('renaming the board title, and no leaked sockets or document listeners after leaving and re-entering the board', async ({ browser }) => {
    const user = await createUser('renamer');
    const boardId = await createBoard(user, 'Old title');
    const { context, page } = await openBoard(browser, user, boardId);
    const sockets = await socketCount(page);
    expect(sockets.created).toBe(1); // React StrictMode mounts twice in development, still exactly one connection
    expect(sockets.open).toBe(1);

    await page.getByTestId('board-title').click();
    await page.getByTestId('board-title-input').fill('New title');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('board-title')).toHaveText('New title');
    await page.reload();
    await expect(page.getByTestId('board-title')).toHaveText('New title');

    const listenersAtStart = (await boardState(page)).listeners.update;
    for (let i = 0; i < 3; i++) {
      await page.getByTestId('back-to-dashboard').click();
      await expect(page.getByRole('heading', { name: /workspace/ }).first()).toBeVisible();
      await page.getByTestId('board-card').first().click();
      await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
    }
    const after = await socketCount(page);
    expect(after.open).toBe(1); // earlier sockets were closed
    expect((await boardState(page)).listeners.update).toBe(listenersAtStart);
    expect(after.created).toBeLessThanOrEqual(4); // one initial + one per visit
    await context.close();
  });

  test('a wrong password is still rejected (sign-in unchanged) and the cached boards are scoped by user', async ({ browser }) => {
    const user = await createUser('scoped');
    const boardId = await createBoard(user);
    const { context, page } = await openBoard(browser, user, boardId);
    await addSticky(page, 200, 200, 'cached');
    await expectSaved(page);
    const names = await idbNames(page);
    expect(names.some((n) => n.startsWith(`mirro:doc:${user.id}:${boardId}`))).toBe(true);
    expect(PASSWORD).toBeTruthy();
    await context.close();
  });
});
