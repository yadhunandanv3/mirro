import { expect, test } from '@playwright/test';
import {
  addMember, addSticky, at, boardState, clickWorld, createBoard, createUser, drawShape, dragWorld, expectObjects, expectSaved, fingerprint, objectById, objectsOf, openBoard, pickTool, press, setWorkspaceRole, worldPoint,
} from '../lib/helpers.js';

async function team(role) {
  const owner = await createUser('owner');
  const member = await createUser(role);
  await addMember(owner, member, role);
  return { owner, member, boardId: await createBoard(owner, 'Roles board') };
}

for (const role of ['viewer', 'commenter']) {
  test.describe(`a ${role} cannot edit with any of the Phase 4 tools`, () => {
    test(`${role === 'viewer' ? '30' : '31'}. no tools, no shortcuts, no handles, no toolbar, no undo, no paste`, async ({ browser }) => {
      const { owner, member, boardId } = await team(role);
      const o = await openBoard(browser, owner, boardId);
      const rect = await drawShape(o.page, 'rect', { x: 300, y: 250 }, { x: 440, y: 330 });
      const note = await addSticky(o.page, 600, 250, 'look but do not touch');
      await expectSaved(o.page);
      // the owner copies something so the viewer can try to paste... (the clipboard is per tab, so this only proves nothing leaks)
      const r = await openBoard(browser, member, boardId);
      await expectObjects(r.page, (l) => l.length === 2);
      const before = fingerprint(await objectsOf(r.page));

      for (const tool of ['sticky', 'rect', 'ellipse', 'text', 'connector']) await expect(r.page.getByTestId(`tool-${tool}`)).toHaveCount(0);
      await expect(r.page.getByTestId('tool-select')).toBeVisible();
      await expect(r.page.getByTestId('tool-hand')).toBeVisible();
      await expect(r.page.getByTestId('undo')).toBeDisabled();
      await expect(r.page.getByTestId('redo')).toBeDisabled();

      // shortcuts do nothing
      for (const key of ['s', 'r', 'o', 't', 'c']) {
        await press(r.page, key);
        await expect(r.page.getByTestId('canvas-container')).toHaveAttribute('data-tool', 'select');
      }
      await clickWorld(r.page, 370, 290); // selecting is allowed: the object can be looked at
      expect((await boardState(r.page)).selectedIds).toEqual([rect]);
      await expect(r.page.getByTestId('ctx-toolbar')).toHaveCount(0); // but there is no formatting toolbar
      for (const combo of ['Control+d', 'Control+c', 'Control+v', 'Delete', 'Backspace', 'Control+z', 'Control+y', 'Control+Shift+z']) await press(r.page, combo);
      // no resize handle to grab: dragging where the east handle would be only pans nothing / moves nothing
      await dragWorld(r.page, { x: 440, y: 290 }, { x: 520, y: 290 });
      await dragWorld(r.page, { x: 370, y: 290 }, { x: 420, y: 340 }); // and the object itself cannot be dragged
      await clickWorld(r.page, 600, 250, { clickCount: 2 });
      await expect(r.page.getByTestId('text-editor')).toHaveCount(0);
      await r.page.waitForTimeout(600);
      expect(fingerprint(await objectsOf(r.page))).toBe(before);
      expect(fingerprint(await objectsOf(o.page))).toBe(before); // nothing reached anybody else
      expect((await boardState(r.page)).status.pending).toBe(0);

      // they can still look around
      await r.page.getByTestId('zoom-in').click();
      await expect.poll(async () => (await boardState(r.page)).viewport.scale).toBeGreaterThan(1);
      await marqueeOnly(r.page);
      expect(await objectById(o.page, note)).toMatchObject({ text: 'look but do not touch' });
      await o.context.close();
      await r.context.close();
    });
  });
}

async function marqueeOnly(page) {
  await pickTool(page, 'select');
  const a = await at(page, 60, 60);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(a.x + 800, a.y + 500, { steps: 6 });
  await page.mouse.up();
  expect((await boardState(page)).selectedIds.length).toBeGreaterThan(0); // selection is local, harmless, and allowed
}

test.describe('role downgrade in the middle of a gesture', () => {
  test('32. downgrade during a resize: the resize is cancelled, nothing unauthorised is saved, everyone agrees', async ({ browser }) => {
    const { owner, member, boardId } = await team('editor');
    const o = await openBoard(browser, owner, boardId);
    const e = await openBoard(browser, member, boardId);
    const id = await drawShape(e.page, 'rect', { x: 300, y: 250 }, { x: 440, y: 330 });
    await expectObjects(o.page, (l) => l.some((x) => x.id === id));
    await expectSaved(e.page);
    await clickWorld(e.page, 370, 290);
    const start = await objectById(e.page, id);
    // press the east handle and drag part of the way
    const h = await worldPoint(e.page, start.x + start.w, start.y + start.h / 2);
    await e.page.mouse.move(h.x, h.y);
    await e.page.mouse.down();
    await e.page.mouse.move(h.x + 60, h.y, { steps: 6 });
    await expect.poll(async () => (await objectById(o.page, id)).w).toBeGreaterThan(start.w); // the owner already sees the live resize
    await setWorkspaceRole(owner, member, 'viewer'); // downgrade while the button is still down
    await expect(e.page.getByTestId('role-badge')).toHaveText('Viewer', { timeout: 10_000 });
    await e.page.mouse.move(h.x + 200, h.y, { steps: 6 });
    await e.page.mouse.up();
    await expect(e.page.getByTestId('save-status')).toHaveAttribute('data-state', 'read-only', { timeout: 10_000 });
    // the gesture ended; whatever the server accepted before the downgrade is all there is, and everybody agrees on it
    await expect
      .poll(async () => fingerprint(await objectsOf(e.page)) === fingerprint(await objectsOf(o.page)), { timeout: 15_000 })
      .toBe(true);
    const final = await objectById(o.page, id);
    expect(final.w).toBeLessThan(start.w + 120); // the post-downgrade drag (another 140 px) was never applied
    expect(final.w).toBeGreaterThanOrEqual(start.w);
    await expect(e.page.getByTestId('tool-rect')).toHaveCount(0);
    await e.context.close();
    await o.context.close();
  });

  test('downgrade while drawing a connector or dragging a selection: nothing is created or moved afterwards', async ({ browser }) => {
    const { owner, member, boardId } = await team('editor');
    const o = await openBoard(browser, owner, boardId);
    const e = await openBoard(browser, member, boardId);
    const a = await drawShape(e.page, 'rect', { x: 200, y: 200 }, { x: 300, y: 280 });
    const b = await drawShape(e.page, 'rect', { x: 500, y: 200 }, { x: 600, y: 280 });
    await expectObjects(o.page, (l) => l.length === 2);
    await expectSaved(e.page);

    await pickTool(e.page, 'connector');
    const from = await worldPoint(e.page, 250, 240);
    await e.page.mouse.move(from.x, from.y);
    await e.page.mouse.down();
    const mid = await worldPoint(e.page, 400, 240);
    await e.page.mouse.move(mid.x, mid.y, { steps: 5 });
    await setWorkspaceRole(owner, member, 'viewer');
    await expect(e.page.getByTestId('role-badge')).toHaveText('Viewer', { timeout: 10_000 });
    const to = await worldPoint(e.page, 550, 240);
    await e.page.mouse.move(to.x, to.y, { steps: 5 });
    await e.page.mouse.up();
    await e.page.waitForTimeout(500);
    expect((await objectsOf(o.page)).filter((x) => x.type === 'connector')).toHaveLength(0);
    expect((await objectsOf(e.page)).filter((x) => x.type === 'connector')).toHaveLength(0);

    // a selection can no longer be moved or deleted
    await press(e.page, 'Control+a');
    await dragWorld(e.page, { x: 250, y: 240 }, { x: 350, y: 340 });
    await press(e.page, 'Delete');
    await e.page.waitForTimeout(500);
    expect(await objectById(o.page, a)).toMatchObject({ x: 200, y: 200 });
    expect(await objectById(o.page, b)).toMatchObject({ x: 500, y: 200 });
    expect((await objectsOf(o.page)).length).toBe(2);
    await e.context.close();
    await o.context.close();
  });

  test('undo history is dropped when write access is lost, and undo stays unavailable', async ({ browser }) => {
    const { owner, member, boardId } = await team('editor');
    const e = await openBoard(browser, member, boardId);
    await drawShape(e.page, 'rect', { x: 300, y: 250 }, { x: 440, y: 330 });
    await expect(e.page.getByTestId('undo')).toBeEnabled();
    await setWorkspaceRole(owner, member, 'viewer');
    await expect(e.page.getByTestId('role-badge')).toHaveText('Viewer', { timeout: 10_000 });
    await expect(e.page.getByTestId('undo')).toBeDisabled();
    expect((await boardState(e.page)).history.undoDepth).toBe(0);
    await setWorkspaceRole(owner, member, 'editor');
    await expect(e.page.getByTestId('role-badge')).toHaveText('Editor', { timeout: 10_000 });
    await expect(e.page.getByTestId('undo')).toBeDisabled(); // the old history does not come back
    await e.context.close();
  });
});
