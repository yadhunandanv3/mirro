import { expect, test } from '@playwright/test';
import {
  addMember, addSticky, boardState, childrenOfFrame, clickFrame, clickWorld, createBoard, createUser, drawConnector, drawShape, dragHandle, dragWorld, expectObjects, expectSaved, expectSelected, fingerprint, newEvalSession, objectById, objectsOf, openBoard, openEvalBoard,
  press, rest, restObjects, setWorkspaceRole, worldPoint, objectCount,
} from '../lib/helpers.js';

async function newBoard(browser, label = 'framer') {
  const user = await createUser(label);
  const boardId = await createBoard(user, 'Frames board');
  const { context, page } = await openBoard(browser, user, boardId);
  return { user, boardId, context, page };
}
const obj = (page, id) => objectById(page, id);

/** Draw a frame with the frame tool, type its title (the editor opens at once) and confirm with Enter. */
async function makeFrame(page, from, to, title) {
  const id = await drawShape(page, 'frame', from, to);
  await expect(page.getByTestId('text-editor')).toBeFocused();
  if (title) await page.keyboard.type(title);
  await press(page, 'Enter');
  await expect(page.getByTestId('text-editor')).toHaveCount(0);
  if (title) await expect.poll(async () => (await obj(page, id)).text).toBe(title);
  return id;
}

test.describe('frames', () => {
  test('11-12. create frames (drag and click, key F), name them, rename by double-click; they look and sit differently from rectangles', async ({ browser }) => {
    const { context, page } = await newBoard(browser);
    const a = await makeFrame(page, { x: 200, y: 150 }, { x: 560, y: 400 }, 'Sprint retrospective');
    expect(await obj(page, a)).toMatchObject({ type: 'frame', x: 200, y: 150, w: 360, h: 250, text: 'Sprint retrospective' });
    await press(page, 'f'); // the keyboard shortcut
    await expect(page.getByTestId('canvas-container')).toHaveAttribute('data-tool', 'frame');
    await clickWorld(page, 900, 300);
    await expect(page.getByTestId('text-editor')).toBeFocused();
    await press(page, 'Escape');
    const clicked = (await objectsOf(page)).find((o) => o.id !== a);
    expect(clicked).toMatchObject({ type: 'frame', w: 400, h: 300, text: 'Frame' }); // the default size and title
    // rename by double-clicking the frame's border
    await clickWorld(page, 380, 150, { clickCount: 2 });
    await expect(page.getByTestId('text-editor')).toBeFocused();
    await press(page, 'Control+a');
    await page.keyboard.type('Retro: what went well');
    await press(page, 'Enter');
    await expect.poll(async () => (await obj(page, a)).text).toBe('Retro: what went well');
    // frames sit below everything else
    const rect = await drawShape(page, 'rect', { x: 250, y: 220 }, { x: 350, y: 280 });
    expect((await objectsOf(page)).sort((x, y) => x.z - y.z)[0].type).toBe('frame');
    expect(rect).toBeTruthy();
    await expectSaved(page);
    await page.reload();
    await expectObjects(page, (l) => l.find((o) => o.id === a)?.text === 'Retro: what went well');
    await context.close();
  });

  test('13. resize a frame; objects whose centre ends up inside are adopted, those outside are released', async ({ browser }) => {
    const { context, page } = await newBoard(browser);
    const frame = await makeFrame(page, { x: 200, y: 150 }, { x: 500, y: 350 }, 'Box');
    const inside = await addSticky(page, 300, 250, 'in');
    const outside = await addSticky(page, 700, 250, 'out');
    expect(await childrenOfFrame(page, frame)).toEqual([inside]);
    await clickFrame(page, frame);
    await expectSelected(page, [frame]);
    await dragHandle(page, frame, 'e', 330, 0); // grow to the right: the second sticky's centre is now inside
    await expect.poll(async () => (await obj(page, frame)).w).toBe(630);
    await expect.poll(() => childrenOfFrame(page, frame)).toEqual([inside, outside].sort());
    await dragHandle(page, frame, 'e', -330, 0); // and back
    await expect.poll(() => childrenOfFrame(page, frame)).toEqual([inside]);
    expect((await obj(page, outside)).parentId ?? null).toBeNull();
    await context.close();
  });

  test('14-15. moving a frame moves its children (one undo step); a child moves on its own and joins or leaves a frame by its centre', async ({ browser }) => {
    const { context, page } = await newBoard(browser);
    const frame = await makeFrame(page, { x: 200, y: 150 }, { x: 560, y: 400 }, 'Team A');
    const one = await addSticky(page, 300, 260, 'one');
    const two = await drawShape(page, 'rect', { x: 400, y: 230 }, { x: 520, y: 300 });
    const free = await addSticky(page, 800, 260, 'free');
    expect(await childrenOfFrame(page, frame)).toEqual([one, two].sort());
    const link = await drawConnector(page, { x: 300, y: 260 }, { x: 460, y: 265 }); // between the two children
    const before = await Promise.all([frame, one, two, free, link].map((id) => obj(page, id)));
    const depth0 = (await boardState(page)).history.undoDepth;

    await dragWorld(page, { x: 200, y: 200 }, { x: 300, y: 300 }, { steps: 10 }); // grab the frame by its left border
    await expect.poll(async () => (await obj(page, frame)).x).toBe(before[0].x + 100);
    for (const [i, id] of [frame, one, two].entries()) expect(await obj(page, id)).toMatchObject({ x: before[i === 0 ? 0 : i].x + 100, y: before[i].y + 100 });
    expect(await obj(page, free)).toMatchObject({ x: before[3].x, y: before[3].y }); // others stay
    const c = await obj(page, link);
    expect(c.x - before[4].x).toBeGreaterThan(95); // the attached connector followed
    expect((await boardState(page)).history.undoDepth).toBe(depth0 + 1); // ONE undo step
    expect(await childrenOfFrame(page, frame)).toEqual([one, two].sort()); // membership kept

    await press(page, 'Control+z'); // everything goes back at once
    await expect.poll(async () => (await obj(page, frame)).x).toBe(before[0].x);
    for (const [i, id] of [one, two].entries()) expect(await obj(page, id)).toMatchObject({ x: before[i + 1].x, y: before[i + 1].y });
    await press(page, 'Control+y');
    await expect.poll(async () => (await obj(page, frame)).x).toBe(before[0].x + 100);

    // a child moves independently and leaves the frame when its centre does
    await clickWorld(page, 500 + 100, 265 + 100); // child "two" (moved with the frame)
    await dragWorld(page, { x: 600, y: 365 }, { x: 1000, y: 700 });
    await expect.poll(async () => (await obj(page, two)).parentId ?? null).toBeNull();
    expect(await obj(page, frame)).toMatchObject({ x: before[0].x + 100 }); // the frame did not move
    expect(await childrenOfFrame(page, frame)).toEqual([one]);
    // drag the free sticky into the frame
    const target = await obj(page, frame);
    const fp = await obj(page, free);
    await dragWorld(page, { x: fp.x + 90, y: fp.y + 90 }, { x: target.x + 150, y: target.y + 120 });
    await expect.poll(async () => (await obj(page, free)).parentId).toBe(frame);
    await expectSaved(page);
    await context.close();
  });

  test('16-17. deleting a frame keeps its children (unparented, same place); undo brings the frame and the links back', async ({ browser }) => {
    const { context, page } = await newBoard(browser);
    const frame = await makeFrame(page, { x: 200, y: 150 }, { x: 560, y: 400 }, 'Doomed');
    const a = await addSticky(page, 300, 260, 'a');
    const b = await addSticky(page, 460, 260, 'b');
    const where = [await obj(page, a), await obj(page, b)];
    expect(await childrenOfFrame(page, frame)).toEqual([a, b].sort());
    await clickFrame(page, frame);
    await press(page, 'Delete');
    await expect.poll(async () => Boolean(await obj(page, frame))).toBe(false);
    for (const [i, id] of [a, b].entries()) {
      const o = await obj(page, id);
      expect(o).toMatchObject({ x: where[i].x, y: where[i].y, text: i ? 'b' : 'a' });
      expect(o.parentId ?? null).toBeNull();
    }
    await press(page, 'Control+z');
    await expect.poll(async () => (await obj(page, frame))?.text).toBe('Doomed');
    await expect.poll(() => childrenOfFrame(page, frame)).toEqual([a, b].sort());
    await press(page, 'Control+y');
    await expect.poll(async () => Boolean(await obj(page, frame))).toBe(false);
    await expectSaved(page);
    await page.reload();
    await expectObjects(page, (l) => l.length === 2 && l.every((o) => !o.parentId));
    await context.close();
  });

  test('18-19. duplicate and copy-paste a frame with its contents: new ids, links and connectors remapped, originals untouched, one undo step', async ({ browser }) => {
    const { context, page } = await newBoard(browser);
    const frame = await makeFrame(page, { x: 150, y: 120 }, { x: 560, y: 330 }, 'Cell');
    const a = await addSticky(page, 260, 220, 'a');
    const b = await drawShape(page, 'rect', { x: 380, y: 200 }, { x: 500, y: 260 });
    const link = await drawConnector(page, { x: 260, y: 220 }, { x: 440, y: 230 });
    expect((await obj(page, link)).from.id).toBe(a);
    const total = await objectCount(page);
    await clickFrame(page, frame);
    const depth0 = (await boardState(page)).history.undoDepth;
    await press(page, 'Control+d');
    await expectObjects(page, (l) => l.length === total + 3); // frame + two children (the connector is not part of the frame's contents)
    expect((await boardState(page)).history.undoDepth).toBe(depth0 + 1);
    const copies = (await objectsOf(page)).filter((o) => ![frame, a, b, link].includes(o.id));
    const copyFrame = copies.find((o) => o.type === 'frame');
    expect(copyFrame).toMatchObject({ text: 'Cell', x: 174, y: 144 });
    for (const c of copies.filter((o) => o.type !== 'frame')) expect(c.parentId).toBe(copyFrame.id);
    expect(await childrenOfFrame(page, frame)).toEqual([a, b].sort()); // the originals still belong to the original
    await press(page, 'Control+z');
    await expectObjects(page, (l) => l.length === total);
    // copy and paste, then select everything and duplicate: connectors between copied objects point at the copies
    await press(page, 'Control+a');
    await press(page, 'Control+c');
    await press(page, 'Control+v');
    await expectObjects(page, (l) => l.length === total * 2);
    const all = await objectsOf(page);
    const live = new Set(all.map((o) => o.id));
    const connectorCopy = all.find((o) => o.type === 'connector' && o.id !== link);
    expect(connectorCopy.from.id).not.toBe(a);
    expect(live.has(connectorCopy.from.id) && live.has(connectorCopy.to.id)).toBe(true);
    for (const o of all) if (o.parentId) expect(live.has(o.parentId)).toBe(true);
    await context.close();
  });

  test('a frame drawn over existing objects adopts them; its title and fill can be styled', async ({ browser }) => {
    const { context, page } = await newBoard(browser);
    const a = await addSticky(page, 300, 250, 'a');
    const b = await addSticky(page, 520, 250, 'b');
    const frame = await makeFrame(page, { x: 150, y: 120 }, { x: 650, y: 400 }, 'Around them');
    expect(await childrenOfFrame(page, frame)).toEqual([a, b].sort());
    await clickFrame(page, frame);
    await page.getByTestId('ctx-fill').click();
    await page.getByTestId('fill-BFDBFE').click();
    await expect.poll(async () => (await obj(page, frame)).fill).toBe('#BFDBFE');
    await page.getByTestId('ctx-stroke').click();
    await page.getByTestId('stroke-E11D48').click();
    await expect.poll(async () => (await obj(page, frame)).stroke).toBe('#E11D48');
    // objects inside are still selectable and editable (the frame does not block them)
    await clickWorld(page, 300, 250);
    await expectSelected(page, [a]);
    await clickWorld(page, 300, 250, { clickCount: 2 });
    await expect(page.getByTestId('text-editor')).toBeFocused();
    await press(page, 'Escape');
    await context.close();
  });
});

test.describe('frame permissions and synchronisation', () => {
  async function team(role) {
    const owner = await createUser('owner');
    const member = await createUser(role);
    await addMember(owner, member, role);
    return { owner, member, boardId: await createBoard(owner, 'Frame roles') };
  }

  for (const role of ['viewer', 'commenter']) {
    test(`${role === 'viewer' ? '20' : '21'}. a ${role} sees frames but cannot create, move, resize, rename or delete them`, async ({ browser }) => {
      const { owner, member, boardId } = await team(role);
      const o = await openBoard(browser, owner, boardId);
      const frame = await makeFrame(o.page, { x: 200, y: 150 }, { x: 560, y: 400 }, 'Read only');
      const child = await addSticky(o.page, 300, 260, 'inside');
      await expectSaved(o.page);
      const r = await openBoard(browser, member, boardId);
      await expectObjects(r.page, (l) => l.length === 2);
      await expect(r.page.getByTestId('tool-frame')).toHaveCount(0);
      await press(r.page, 'f');
      await expect(r.page.getByTestId('canvas-container')).toHaveAttribute('data-tool', 'select');
      const before = fingerprint(await objectsOf(r.page));
      await dragWorld(r.page, { x: 200, y: 200 }, { x: 300, y: 300 }); // grab the border
      await clickFrame(r.page, frame, { clickCount: 2 });
      await expect(r.page.getByTestId('text-editor')).toHaveCount(0);
      await clickFrame(r.page, frame);
      await press(r.page, 'Delete');
      await press(r.page, 'Control+d');
      await r.page.waitForTimeout(500);
      expect(fingerprint(await objectsOf(r.page))).toBe(before);
      expect(fingerprint(await objectsOf(o.page))).toBe(before);
      expect(await obj(o.page, child)).toMatchObject({ parentId: frame });
      await o.context.close();
      await r.context.close();
    });
  }

  test('22. a frame moved while offline merges on reconnect, with its children, without losing the other person\'s work', async ({ browser }) => {
    const { owner, member, boardId } = await team('editor');
    const a = await openBoard(browser, owner, boardId);
    const b = await openBoard(browser, member, boardId);
    const frame = await makeFrame(a.page, { x: 200, y: 150 }, { x: 560, y: 400 }, 'Offline mover');
    const child = await addSticky(a.page, 300, 260, 'child');
    await expectObjects(b.page, (l) => l.length === 2);
    await expectSaved(a.page);
    const f0 = await obj(a.page, frame);
    const c0 = await obj(a.page, child);
    await a.context.setOffline(true);
    await expect(a.page.getByTestId('connection-status')).toHaveAttribute('data-state', 'offline');
    await dragWorld(a.page, { x: 200, y: 200 }, { x: 200, y: 500 }, { steps: 8 }); // move the frame down 300 while offline (grab its left border)
    expect((await obj(a.page, child)).y).toBe(c0.y + 300); // the child went along, offline too
    const other = await addSticky(b.page, 900, 200, 'B works meanwhile'); // B keeps working online
    await expectSaved(b.page);
    await a.context.setOffline(false);
    await expect(a.page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected', { timeout: 30_000 });
    await expectSaved(a.page, 30_000);
    await expect.poll(async () => (await obj(b.page, frame)).y, { timeout: 20_000 }).toBe(f0.y + 300);
    expect((await obj(b.page, child)).parentId).toBe(frame);
    await expectObjects(a.page, (l) => l.some((o) => o.id === other));
    expect(fingerprint(await objectsOf(a.page))).toBe(fingerprint(await objectsOf(b.page)));
    await a.context.close();
    await b.context.close();
  });

  test('23. a frame created through the REST API is fully interactive, and GET shows the geometry after browser edits', async ({ browser }) => {
    const session = await newEvalSession();
    const created = await rest(session.owner_token, 'POST', `/api/boards/${session.board_id}/objects`, { type: 'frame', x: 200, y: 150, w: 360, h: 260, text: 'From REST' });
    expect(created.status).toBe(200);
    const sticky = await rest(session.owner_token, 'POST', `/api/boards/${session.board_id}/objects`, { type: 'sticky', x: 260, y: 200, w: 120, h: 100, text: 'inside' });
    const { context, page } = await openEvalBoard(browser, session, 'editor');
    await expectObjects(page, (l) => l.length === 2);
    await dragWorld(page, { x: 200, y: 200 }, { x: 300, y: 250 }); // the left border of the REST-created frame
    await expect.poll(async () => (await restObjects(session)).find((o) => o.id === created.body.id).x).toBe(300);
    await dragHandle(page, created.body.id, 'se', 40, 30);
    const fr = await obj(page, created.body.id);
    await clickWorld(page, fr.x + fr.w * 0.75, fr.y + fr.h, { clickCount: 2 }); // the bottom border: the sticky covers the top-left
    await expect(page.getByTestId('text-editor')).toBeFocused();
    await press(page, 'Control+a');
    await page.keyboard.type('Renamed in the browser');
    await press(page, 'Enter');
    await expect.poll(async () => (await obj(page, created.body.id)).text).toBe('Renamed in the browser');
    await expectSaved(page);
    const viaRest = await restObjects(session);
    expect(viaRest.find((o) => o.id === created.body.id)).toMatchObject({ type: 'frame', x: 300, y: 200, w: 400, h: 290, text: 'Renamed in the browser' });
    expect(viaRest.find((o) => o.id === sticky.body.id)).toMatchObject({ x: 260, y: 200, w: 120, h: 100 }); // objects created through REST are not adopted by a frame (documented): it stays where it was
    for (const o of viaRest) for (const k of ['id', 'type', 'x', 'y', 'w', 'h', 'text']) expect(o, k).toHaveProperty(k);
    await context.close();
  });

  test('downgrade while moving a frame, or while editing its title, stops the gesture without writing more', async ({ browser }) => {
    const { owner, member, boardId } = await team('editor');
    const o = await openBoard(browser, owner, boardId);
    const e = await openBoard(browser, member, boardId);
    const frame = await makeFrame(e.page, { x: 200, y: 150 }, { x: 560, y: 400 }, 'Held');
    await expectObjects(o.page, (l) => l.length === 1);
    const start = await obj(e.page, frame);
    // title editing
    await clickFrame(e.page, frame, { clickCount: 2 });
    await expect(e.page.getByTestId('text-editor')).toBeFocused();
    await setWorkspaceRole(owner, member, 'viewer');
    await expect(e.page.getByTestId('text-editor')).toHaveCount(0, { timeout: 10_000 });
    await expect(e.page.getByTestId('role-badge')).toHaveText('Viewer');
    await setWorkspaceRole(owner, member, 'editor');
    await expect(e.page.getByTestId('tool-frame')).toBeVisible({ timeout: 10_000 });
    // moving
    const from = await worldPoint(e.page, start.x, start.y + start.h / 4);
    await e.page.mouse.move(from.x, from.y);
    await e.page.mouse.down();
    await e.page.mouse.move(from.x + 40, from.y + 40, { steps: 5 });
    await setWorkspaceRole(owner, member, 'viewer');
    await expect(e.page.getByTestId('role-badge')).toHaveText('Viewer', { timeout: 10_000 });
    await e.page.mouse.move(from.x + 400, from.y + 400, { steps: 5 });
    await e.page.mouse.up();
    await expect.poll(async () => fingerprint(await objectsOf(e.page)) === fingerprint(await objectsOf(o.page)), { timeout: 15_000 }).toBe(true);
    expect((await obj(o.page, frame)).x).toBeLessThan(start.x + 200); // the post-downgrade part of the drag never landed
    await o.context.close();
    await e.context.close();
  });
});
