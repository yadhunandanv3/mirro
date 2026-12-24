import { createPool } from '@mirro/shared/db';
import { expect, test } from '@playwright/test';
import { testDbConfig } from '../../helpers/api.js';
import {
  addMember, addSticky, at, boardState, clickWorld, createBoard, createUser, cursorScreenPos, drawShape, dragWorld, expectObjects, expectSaved, objectsOf, openBoard, presenceOf, press, remoteCursors, worldPoint, marquee,
} from '../lib/helpers.js';

async function team(names) {
  const owner = await createUser('owner');
  const boardId = await createBoard(owner, 'Presence board');
  const members = [];
  for (const n of names) {
    const u = await createUser(n);
    await addMember(owner, u, 'editor');
    members.push(u);
  }
  return { owner, boardId, members };
}
const displayName = (u) => `E2E ${u.label}`;
const moveOverCanvas = async (page, wx, wy) => {
  const p = await worldPoint(page, wx, wy);
  await page.mouse.move(p.x, p.y, { steps: 4 });
};
const rowsIn = async (boardId) => {
  const pool = createPool({ ...testDbConfig(), poolSize: 1 });
  try {
    const [[r]] = await pool.query('SELECT COUNT(*) n FROM board_updates WHERE board_id = ?', [boardId]);
    return Number(r.n);
  } finally {
    await pool.end();
  }
};

test.describe('live presence', () => {
  test('1-2. two people see each other\'s cursors with their names, at the right board position', async ({ browser }) => {
    const { owner, boardId, members } = await team(['editor']);
    const a = await openBoard(browser, owner, boardId);
    const b = await openBoard(browser, members[0], boardId);
    await moveOverCanvas(a.page, 420, 260);
    await expect(remoteCursors(b.page)).toHaveCount(1);
    await expect(remoteCursors(b.page).first()).toHaveAttribute('data-user-name', displayName(owner));
    await expect(remoteCursors(b.page).first()).toContainText(displayName(owner));
    await expect.poll(async () => (await presenceOf(b.page)).cursors[0]?.x).toBeCloseTo(420, 0);
    const cur = (await presenceOf(b.page)).cursors[0];
    expect(cur.y).toBeCloseTo(260, 0);
    // on B's screen the cursor sits exactly where world point (420, 260) is drawn
    const want = await worldPoint(b.page, 420, 260);
    await expect.poll(async () => Math.abs((await cursorScreenPos(b.page, displayName(owner))).x - want.x)).toBeLessThan(3);
    const got = await cursorScreenPos(b.page, displayName(owner));
    expect(Math.abs(got.y - want.y)).toBeLessThan(3);
    // and the other way round
    await moveOverCanvas(b.page, 700, 150);
    await expect(remoteCursors(a.page)).toHaveCount(1);
    await expect.poll(async () => Math.round((await presenceOf(a.page)).cursors[0].x)).toBe(700);
    // you never see your OWN cursor as a collaborator
    await expect(remoteCursors(a.page).filter({ hasText: displayName(owner) })).toHaveCount(0);
    // overlays never swallow clicks: a click through the cursor's position still selects the object under it
    const note = await addSticky(b.page, 420, 260, 'under the cursor');
    await expectObjects(a.page, (l) => l.some((o) => o.id === note));
    await moveOverCanvas(a.page, 420, 260);
    await clickWorld(a.page, 420, 260);
    await expect.poll(async () => (await boardState(a.page)).selectedIds).toEqual([note]);
    await a.context.close();
    await b.context.close();
  });

  test('3-4. different zoom levels and camera positions: cursors are tied to the board, not to the screen', async ({ browser }) => {
    const { owner, boardId, members } = await team(['editor']);
    const a = await openBoard(browser, owner, boardId);
    const b = await openBoard(browser, members[0], boardId);
    // B zooms in twice and pans; A stays at 100 %
    await b.page.getByTestId('zoom-in').click();
    await b.page.getByTestId('zoom-in').click();
    await b.page.getByTestId('tool-hand').click();
    await dragWorld(b.page, { x: 500, y: 300 }, { x: 380, y: 240 });
    await b.page.getByTestId('tool-select').click();
    await moveOverCanvas(a.page, 600, 300);
    await expect(remoteCursors(b.page)).toHaveCount(1);
    const name = displayName(owner);
    const vpB = (await boardState(b.page)).viewport;
    expect(vpB.scale).toBeGreaterThan(1.4);
    await expect.poll(async () => {
      const want = await worldPoint(b.page, 600, 300);
      const got = await cursorScreenPos(b.page, name);
      return got ? Math.hypot(got.x - want.x, got.y - want.y) : 999;
    }).toBeLessThan(3);
    // B pans further: the cursor travels with the board and still sits on world point (600, 300) of B's own screen
    const vp0 = (await boardState(b.page)).viewport;
    await b.page.getByTestId('tool-hand').click();
    const start = await at(b.page, 400, 400);
    await b.page.mouse.move(start.x, start.y);
    await b.page.mouse.down();
    await b.page.mouse.move(start.x + 90, start.y + 40, { steps: 6 });
    await b.page.mouse.up();
    await expect.poll(async () => Math.round((await boardState(b.page)).viewport.x - vp0.x)).toBe(90);
    await expect.poll(async () => {
      const want = await worldPoint(b.page, 600, 300);
      const got = await cursorScreenPos(b.page, name);
      return got ? Math.hypot(got.x - want.x, got.y - want.y) : 999;
    }).toBeLessThan(3);
    // A zooming and panning does not move A's cursor in world space for B
    await a.page.getByTestId('zoom-in').click();
    await a.page.getByTestId('zoom-in').click();
    await moveOverCanvas(a.page, 650, 340);
    await expect.poll(async () => Math.round((await presenceOf(b.page)).cursors[0].x)).toBe(650);
    await a.context.close();
    await b.context.close();
  });

  test('5-6. a cursor disappears when the pointer leaves the canvas or the tab goes away, avatars and counts follow the real connections', async ({ browser }) => {
    const { owner, boardId, members } = await team(['editor', 'third']);
    const a = await openBoard(browser, owner, boardId);
    const b = await openBoard(browser, members[0], boardId);
    await expect(a.page.getByTestId('presence-count')).toHaveText('2 online');
    await expect(b.page.getByTestId('presence-count')).toHaveText('2 online');
    await moveOverCanvas(a.page, 300, 300);
    await expect(remoteCursors(b.page)).toHaveCount(1);
    // pointer leaves the canvas (over the header): the cursor goes, the person stays online
    const header = await at(a.page, 400, -30);
    await a.page.mouse.move(header.x, header.y, { steps: 3 });
    await expect(remoteCursors(b.page)).toHaveCount(0);
    await expect(b.page.getByTestId('presence-count')).toHaveText('2 online');
    await expect(b.page.getByTestId('presence-avatar')).toHaveCount(2);
    // a third person arrives
    const c = await openBoard(browser, members[1], boardId);
    await expect(a.page.getByTestId('presence-count')).toHaveText('3 online');
    await moveOverCanvas(c.page, 500, 200);
    await expect(remoteCursors(a.page)).toHaveCount(1);
    // that person leaves: cursor, avatar and count are removed
    await c.context.close();
    await expect(remoteCursors(a.page)).toHaveCount(0);
    await expect(a.page.getByTestId('presence-count')).toHaveText('2 online');
    await expect(a.page.getByTestId('presence-avatar')).toHaveCount(2);
    // the list shows names and roles
    await a.page.getByTestId('presence-button').click();
    await expect(a.page.getByTestId('presence-row')).toHaveCount(2);
    await expect(a.page.getByTestId('presence-list')).toContainText(displayName(members[0]));
    await expect(a.page.getByTestId('presence-list')).toContainText('(you)');
    await a.context.close();
    await b.context.close();
  });

  test('7. presence is restored after a reconnect', async ({ browser }) => {
    const { owner, boardId, members } = await team(['editor']);
    const a = await openBoard(browser, owner, boardId);
    const b = await openBoard(browser, members[0], boardId);
    await moveOverCanvas(a.page, 350, 350);
    await expect(remoteCursors(b.page)).toHaveCount(1);
    await a.context.setOffline(true);
    await expect(remoteCursors(b.page)).toHaveCount(0); // the server noticed the connection end
    await expect(b.page.getByTestId('presence-count')).toHaveText('1 online');
    await a.context.setOffline(false);
    await expect(a.page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected', { timeout: 30_000 });
    await expect(b.page.getByTestId('presence-count')).toHaveText('2 online', { timeout: 15_000 });
    await moveOverCanvas(a.page, 360, 360);
    await expect(remoteCursors(b.page)).toHaveCount(1);
    await a.context.close();
    await b.context.close();
  });

  test('9. two tabs of one person: one avatar, two connections, and the own other tab is not shown as a collaborator', async ({ browser }) => {
    const { owner, boardId, members } = await team(['editor']);
    const a = await openBoard(browser, owner, boardId);
    const b = await openBoard(browser, members[0], boardId);
    const secondTab = await b.context.newPage();
    await secondTab.goto(`/board/${boardId}`);
    await expect(secondTab.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
    await expect(a.page.getByTestId('presence-count')).toHaveText('2 online'); // two people, three connections
    await expect(a.page.getByTestId('presence-avatar')).toHaveCount(2);
    await a.page.getByTestId('presence-button').click();
    await expect(a.page.getByTestId('presence-list')).toContainText('2 tabs open');
    await moveOverCanvas(b.page, 300, 300);
    await expect(remoteCursors(a.page)).toHaveCount(1);
    await expect(remoteCursors(secondTab)).toHaveCount(0); // the second tab does not draw the first tab's cursor
    await secondTab.close();
    await expect(a.page.getByTestId('presence-avatar')).toHaveCount(2); // still online through the first tab
    await a.context.close();
    await b.context.close();
  });

  test('10. remote selections appear with the person\'s name, support several people, and disappear on deselect, delete and disconnect', async ({ browser }) => {
    const { owner, boardId, members } = await team(['editor', 'third']);
    const a = await openBoard(browser, owner, boardId);
    const b = await openBoard(browser, members[0], boardId);
    const c = await openBoard(browser, members[1], boardId);
    const one = await drawShape(a.page, 'rect', { x: 300, y: 250 }, { x: 420, y: 320 });
    const two = await drawShape(a.page, 'rect', { x: 500, y: 250 }, { x: 620, y: 320 });
    await expectObjects(b.page, (l) => l.length === 2);
    await expectObjects(c.page, (l) => l.length === 2);
    const nameA = displayName(owner);
    // A selects one object: B sees it marked
    await clickWorld(a.page, 360, 285);
    await expect.poll(async () => (await presenceOf(b.page)).selections[one]).toEqual([nameA]);
    // C selects the same one: two outlines, and nothing is locked: B can still move it
    await clickWorld(c.page, 360, 285);
    await expect.poll(async () => ((await presenceOf(b.page)).selections[one] ?? []).sort()).toEqual([nameA, displayName(members[1])].sort());
    await dragWorld(b.page, { x: 360, y: 300 }, { x: 360, y: 400 });
    await expect.poll(async () => (await objectsOf(a.page)).find((o) => o.id === one).y).toBeGreaterThan(300);
    // multi-selection by A
    await marquee(a.page, { x: 250, y: 200 }, { x: 700, y: 500 });
    await expect.poll(async () => Object.keys((await presenceOf(b.page)).selections).sort()).toEqual([one, two].sort());
    // deselect
    await press(a.page, 'Escape');
    await expect.poll(async () => (await presenceOf(b.page)).selections[one]).toEqual([displayName(members[1])]);
    // C disconnects: its selection goes
    await c.context.close();
    await expect.poll(async () => Object.keys((await presenceOf(b.page)).selections)).toEqual([]);
    // delete: A selects, B deletes it, A's marker is gone for everyone
    await clickWorld(a.page, 560, 285);
    await expect.poll(async () => (await presenceOf(b.page)).selections[two]).toEqual([nameA]);
    await clickWorld(b.page, 560, 285);
    await press(b.page, 'Delete');
    await expectObjects(a.page, (l) => l.length === 1);
    await expect.poll(async () => (await presenceOf(b.page)).selections[two] ?? null).toBe(null);
    await a.context.close();
    await b.context.close();
  });

  test('presence never reaches the document, the undo history, the outbox or MySQL', async ({ browser }) => {
    const { owner, boardId, members } = await team(['editor']);
    const a = await openBoard(browser, owner, boardId);
    const b = await openBoard(browser, members[0], boardId);
    await drawShape(a.page, 'rect', { x: 300, y: 250 }, { x: 420, y: 320 });
    await expectSaved(a.page);
    await expectObjects(b.page, (l) => l.length === 1);
    await expectSaved(b.page);
    const rows = await rowsIn(boardId);
    const depthB = (await boardState(b.page)).history.undoDepth;
    const depthA = (await boardState(a.page)).history.undoDepth;
    const objectsBefore = JSON.stringify(await objectsOf(b.page));
    // a lot of cursor movement and selection changes by both people
    for (let i = 0; i < 40; i++) {
      await moveOverCanvas(a.page, 200 + i * 10, 200 + i * 5);
      await moveOverCanvas(b.page, 900 - i * 10, 400 - i * 4);
    }
    await clickWorld(a.page, 360, 285);
    await press(a.page, 'Escape');
    await a.page.waitForTimeout(500);
    expect(await rowsIn(boardId)).toBe(rows); // nothing was written to the update log
    expect((await boardState(b.page)).history.undoDepth).toBe(depthB);
    expect((await boardState(a.page)).history.undoDepth).toBe(depthA);
    expect((await boardState(a.page)).status.pending).toBe(0);
    expect((await boardState(b.page)).status.pending).toBe(0);
    expect(JSON.stringify(await objectsOf(b.page))).toBe(objectsBefore);
    await a.context.close();
    await b.context.close();
  });

  test('31. six browsers: avatars show everybody (with an overflow) and cursors of all five others', async ({ browser }) => {
    test.setTimeout(180_000);
    const { owner, boardId, members } = await team(['p1', 'p2', 'p3', 'p4', 'p5']);
    const all = [await openBoard(browser, owner, boardId)];
    for (const m of members) all.push(await openBoard(browser, m, boardId));
    for (const s of all) await expect(s.page.getByTestId('presence-count')).toHaveText('6 online', { timeout: 20_000 });
    await expect(all[0].page.getByTestId('presence-avatar')).toHaveCount(4);
    await expect(all[0].page.getByTestId('presence-overflow')).toHaveText('+2');
    for (const [i, s] of all.entries()) await moveOverCanvas(s.page, 150 + i * 120, 150 + i * 60);
    for (const s of all) await expect(remoteCursors(s.page)).toHaveCount(5);
    await expect.poll(async () => (await presenceOf(all[0].page)).cursors.map((c) => Math.round(c.x)).sort((x, y) => x - y)).toEqual([270, 390, 510, 630, 750]);
    for (const s of all) await s.context.close();
  });
});
