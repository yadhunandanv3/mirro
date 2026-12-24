import { expect, test } from '@playwright/test';
import {
  addMember, addRect, addSticky, at, boardState, clickCanvas, createBoard, createUser, deleteBoard, dragCanvas, expectObjects, expectSaved, fingerprint, objectById, objectsOf, openBoard, removeWorkspaceMember, setWorkspaceRole, socketCount, worldPoint,
} from '../lib/helpers.js';

/** An owner with a board, plus one member per requested role (workspace roles). */
async function team(roles) {
  const owner = await createUser('owner');
  const boardId = await createBoard(owner, 'Team board');
  const members = {};
  for (const role of roles) {
    members[role] = await createUser(role);
    await addMember(owner, members[role], role);
  }
  return { owner, boardId, members };
}

const same = async (...pages) => {
  await expect
    .poll(async () => {
      const prints = await Promise.all(pages.map(async (p) => fingerprint(await objectsOf(p))));
      return prints.every((x) => x === prints[0]) ? 'equal' : 'different';
    }, { timeout: 15_000 })
    .toBe('equal');
};

test.describe('two browsers on one board', () => {
  test('8-11. both open the board; creation, movement and concurrent independent changes appear on the other side', async ({ browser }) => {
    const { owner, boardId, members } = await team(['editor']);
    const a = await openBoard(browser, owner, boardId);
    const b = await openBoard(browser, members.editor, boardId);

    // the second browser sees the first as a collaborator
    await expect(b.page.getByTestId('presence').locator('li').first()).toBeVisible();

    // 9. creation in A appears in B
    const stickyId = await addSticky(a.page, 300, 200, 'written in A');
    await expectObjects(b.page, (l) => l.some((o) => o.id === stickyId && o.text === 'written in A'));
    expect(await objectById(b.page, stickyId)).toMatchObject({ type: 'sticky', x: 210, y: 110 });

    // 10. movement in B appears in A
    await dragCanvas(b.page, { x: 300, y: 250 }, { x: 420, y: 330 });
    await expectObjects(a.page, (l) => l.find((o) => o.id === stickyId)?.x === 330);
    expect(await objectById(a.page, stickyId)).toMatchObject({ x: 330, y: 190 });

    // 11. at the same time A draws a rectangle and B places a sticky: both survive everywhere
    await Promise.all([addRect(a.page, { x: 700, y: 400 }, { x: 860, y: 480 }), addSticky(b.page, 900, 150, 'written in B')]);
    await expectObjects(a.page, (l) => l.length === 3);
    await expectObjects(b.page, (l) => l.length === 3);
    await same(a.page, b.page);
    await expectSaved(a.page);
    await expectSaved(b.page);

    // 21. exactly one WebSocket per page (React StrictMode mounts twice in development)
    for (const p of [a.page, b.page]) {
      const sockets = await socketCount(p);
      expect(sockets.created).toBe(1);
      expect(sockets.open).toBe(1);
    }
    await a.context.close();
    await b.context.close();
  });

  test('22. the save status is honest: Saved never appears while changes are unconfirmed', async ({ browser }) => {
    const { owner, boardId } = await team([]);
    const { context, page } = await openBoard(browser, owner, boardId);
    const violations = [];
    const watch = async () => {
      const s = await page.evaluate(() => ({ ui: document.querySelector('[data-testid=save-status]')?.dataset.state, st: window.__mirro.board().status }));
      if (s.ui === 'saved' && (s.st.pending > 0 || !s.st.synced)) violations.push(s);
      return s;
    };
    const sawSaving = { value: false };
    const sampler = (async () => {
      for (let i = 0; i < 80; i++) {
        const s = await watch();
        if (s.ui === 'saving') sawSaving.value = true;
        await page.waitForTimeout(25);
      }
    })();
    for (let i = 0; i < 4; i++) await addRect(page, { x: 100 + i * 150, y: 300 }, { x: 200 + i * 150, y: 360 });
    await sampler;
    await expectSaved(page);
    expect(violations).toEqual([]);
    expect((await boardState(page)).status.pending).toBe(0);
    expect(sawSaving.value).toBe(true);
    await context.close();
  });

  test('23. two people type into the same sticky note at once: both texts survive and carets stay where they were', async ({ browser }) => {
    const { owner, boardId, members } = await team(['editor']);
    const a = await openBoard(browser, owner, boardId);
    const b = await openBoard(browser, members.editor, boardId);
    const id = await addSticky(a.page, 300, 200, 'middle');
    await expectObjects(b.page, (l) => l.find((o) => o.id === id)?.text === 'middle');

    await clickCanvas(a.page, 300, 200, { clickCount: 2 });
    await clickCanvas(b.page, 300, 200, { clickCount: 2 });
    await expect(a.page.getByTestId('text-editor')).toBeFocused();
    await expect(b.page.getByTestId('text-editor')).toBeFocused();
    await a.page.keyboard.press('Control+Home');
    await b.page.keyboard.press('Control+End');
    await Promise.all([a.page.keyboard.type('AAAA ', { delay: 40 }), b.page.keyboard.type(' BBBB', { delay: 40 })]);
    await a.page.keyboard.press('Escape');
    await b.page.keyboard.press('Escape');
    await expectObjects(a.page, (l) => l.find((o) => o.id === id)?.text === 'AAAA middle BBBB');
    await expectObjects(b.page, (l) => l.find((o) => o.id === id)?.text === 'AAAA middle BBBB');
    await expectSaved(a.page);
    await expectSaved(b.page);
    await a.context.close();
    await b.context.close();
  });
});

test.describe('read-only roles', () => {
  for (const role of ['viewer', 'commenter']) {
    test(`${role === 'viewer' ? '12' : '13'}. a ${role} sees changes live but cannot create, edit, move or delete`, async ({ browser }) => {
      const { owner, boardId, members } = await team([role]);
      const o = await openBoard(browser, owner, boardId);
      const stickyId = await addSticky(o.page, 300, 200, 'read me');
      await expectSaved(o.page);
      const r = await openBoard(browser, members[role], boardId);

      await expectObjects(r.page, (l) => l.some((x) => x.id === stickyId));
      await expect(r.page.getByTestId('role-badge')).toHaveText(role === 'viewer' ? 'Viewer' : 'Commenter');
      await expect(r.page.getByTestId('save-status')).toHaveAttribute('data-state', 'read-only');
      await expect(r.page.getByTestId('tool-sticky')).toHaveCount(0);
      await expect(r.page.getByTestId('tool-rect')).toHaveCount(0);

      // live updates still arrive
      const second = await addRect(o.page, { x: 600, y: 300 }, { x: 760, y: 380 });
      await expectObjects(r.page, (l) => l.some((x) => x.id === second));

      // keyboard shortcuts, double click, drag and delete do nothing
      await r.page.keyboard.press('s');
      await expect(r.page.getByTestId('canvas-container')).toHaveAttribute('data-tool', 'select');
      await clickCanvas(r.page, 300, 250, { clickCount: 2 });
      await expect(r.page.getByTestId('text-editor')).toHaveCount(0);
      await dragCanvas(r.page, { x: 300, y: 250 }, { x: 450, y: 400 });
      await r.page.keyboard.press('Delete');
      await r.page.waitForTimeout(500);
      expect(await objectById(o.page, stickyId)).toMatchObject({ x: 210, y: 110, text: 'read me' });
      expect((await objectsOf(o.page)).length).toBe(2);
      expect((await boardState(r.page)).status.pending).toBe(0);

      // they can still look around
      await r.page.getByTestId('zoom-in').click();
      await expect.poll(async () => (await boardState(r.page)).viewport.scale).toBeGreaterThan(1);
      await o.context.close();
      await r.context.close();
    });
  }

  test('14. the owner changes an editor to viewer while they are connected: the editor is demoted live', async ({ browser }) => {
    const { owner, boardId, members } = await team(['editor']);
    const o = await openBoard(browser, owner, boardId);
    const e = await openBoard(browser, members.editor, boardId);
    const id = await addSticky(e.page, 300, 200, 'mine');
    await expectSaved(e.page);
    await expectObjects(o.page, (l) => l.some((x) => x.id === id));
    await expect(e.page.getByTestId('tool-sticky')).toBeVisible();

    await setWorkspaceRole(owner, members.editor, 'viewer');
    await expect(e.page.getByTestId('role-badge')).toHaveText('Viewer', { timeout: 8000 });
    await expect(e.page.getByTestId('tool-sticky')).toHaveCount(0);
    await expect(e.page.getByTestId('save-status')).toHaveAttribute('data-state', 'read-only');
    await dragCanvas(e.page, { x: 300, y: 250 }, { x: 500, y: 420 });
    await e.page.waitForTimeout(500);
    expect(await objectById(o.page, id)).toMatchObject({ x: 210, y: 110 });

    // and back up again
    await setWorkspaceRole(owner, members.editor, 'editor');
    await expect(e.page.getByTestId('role-badge')).toHaveText('Editor', { timeout: 8000 });
    await expect(e.page.getByTestId('tool-sticky')).toBeVisible();
    await dragCanvas(e.page, { x: 300, y: 250 }, { x: 360, y: 290 });
    await expectObjects(o.page, (l) => l.find((x) => x.id === id)?.x === 270);
    await o.context.close();
    await e.context.close();
  });

  test('a downgrade while typing ends the text editing; a downgrade while dragging stops the drag, and everyone ends up consistent', async ({ browser }) => {
    const { owner, boardId, members } = await team(['editor']);
    const o = await openBoard(browser, owner, boardId);
    const e = await openBoard(browser, members.editor, boardId);
    const id = await addSticky(e.page, 300, 200, 'draft');
    await expectSaved(e.page);

    // editing
    await clickCanvas(e.page, 300, 200, { clickCount: 2 });
    await expect(e.page.getByTestId('text-editor')).toBeFocused();
    await setWorkspaceRole(owner, members.editor, 'viewer');
    await expect(e.page.getByTestId('text-editor')).toHaveCount(0, { timeout: 8000 });
    await expect(e.page.getByTestId('role-badge')).toHaveText('Viewer');
    await setWorkspaceRole(owner, members.editor, 'editor');
    await expect(e.page.getByTestId('tool-sticky')).toBeVisible({ timeout: 8000 });

    // dragging
    const start = await at(e.page, 300, 250);
    await e.page.mouse.move(start.x, start.y);
    await e.page.mouse.down();
    await e.page.mouse.move(start.x + 60, start.y + 40, { steps: 6 });
    await expectObjects(o.page, (l) => (l.find((x) => x.id === id)?.x ?? 0) > 210);
    await setWorkspaceRole(owner, members.editor, 'viewer');
    await expect(e.page.getByTestId('role-badge')).toHaveText('Viewer', { timeout: 8000 });
    await e.page.mouse.move(start.x + 300, start.y + 200, { steps: 6 });
    await e.page.mouse.up();
    await same(o.page, e.page);
    expect((await objectById(o.page, id)).x).toBeLessThan(210 + 200);
    await expect(e.page.getByTestId('save-status')).toHaveAttribute('data-state', 'read-only', { timeout: 8000 });
    await o.context.close();
    await e.context.close();
  });

  test('removing a member ends their access at once, and deleting the board blocks everyone', async ({ browser }) => {
    const { owner, boardId, members } = await team(['editor', 'viewer']);
    const e = await openBoard(browser, members.editor, boardId);
    const v = await openBoard(browser, members.viewer, boardId);
    await removeWorkspaceMember(owner, members.editor);
    await expect(e.page.getByTestId('board-blocked')).toHaveAttribute('data-reason', 'forbidden', { timeout: 8000 });
    await expect(e.page.getByTestId('connection-status')).toHaveAttribute('data-state', 'forbidden');
    const sockets = await socketCount(e.page);
    await e.page.waitForTimeout(1500);
    expect((await socketCount(e.page)).created).toBe(sockets.created); // no reconnect storm after a permanent denial

    await deleteBoard(owner, boardId);
    await expect(v.page.getByTestId('board-blocked')).toHaveAttribute('data-reason', 'not_found', { timeout: 8000 });
    await e.context.close();
    await v.context.close();
  });
});

test.describe('six browsers', () => {
  test('24. six independent sessions edit the same board concurrently and converge', async ({ browser }) => {
    test.setTimeout(180_000);
    const { owner, boardId } = await team([]);
    const editors = [];
    for (let i = 0; i < 5; i++) {
      const u = await createUser(`editor${i}`);
      await addMember(owner, u, 'editor');
      editors.push(u);
    }
    const sessions = [];
    sessions.push(await openBoard(browser, owner, boardId));
    for (const u of editors) sessions.push(await openBoard(browser, u, boardId));

    // one shared sticky with a line per person: everybody types into THEIR line at the same moment
    const shared = await addSticky(sessions[0].page, 190, 190, 'L0\nL1\nL2\nL3\nL4\nL5');
    for (const s of sessions) await expectObjects(s.page, (l) => l.some((o) => o.id === shared));

    await Promise.all(
      sessions.map(async ({ page }, i) => {
        const col = 420 + (i % 3) * 230;
        const row = 90 + Math.floor(i / 3) * 280;
        const sticky = await addSticky(page, col + 90, row + 90, `note ${i}`);
        await addRect(page, { x: col, y: row + 200 }, { x: col + 150, y: row + 250 });
        // move my own sticky a little
        await dragCanvas(page, { x: col + 90, y: row + 120 }, { x: col + 90, y: row + 140 });
        void sticky;
      }),
    );

    // (Concurrent typing at the very same position can interleave characters in any CRDT; separate lines avoid that.)
    await Promise.all(
      sessions.map(async ({ page }, i) => {
        await clickCanvas(page, 190, 190, { clickCount: 2 });
        await expect(page.getByTestId('text-editor')).toBeFocused();
        await page.keyboard.press('Control+Home');
        for (let k = 0; k < i; k++) await page.keyboard.press('ArrowDown');
        await page.keyboard.press('End');
        await page.keyboard.type(` [${i}]`, { delay: 25 });
        await page.keyboard.press('Escape');
      }),
    );

    const expected = 1 + 6 * 2;
    for (const s of sessions) await expectObjects(s.page, (l) => l.length === expected, { timeout: 30_000 });
    await same(...sessions.map((s) => s.page));
    for (const s of sessions) await expectSaved(s.page, 30_000);
    const text = (await objectById(sessions[0].page, shared)).text;
    expect(text).toBe([0, 1, 2, 3, 4, 5].map((i) => `L${i} [${i}]`).join('\n'));
    for (const s of sessions) {
      const st = (await boardState(s.page)).status;
      expect(st.pending).toBe(0);
      expect(st.rejected).toBe(0);
      expect((await socketCount(s.page)).created).toBe(1);
    }
    expect(await worldPoint(sessions[0].page, 0, 0)).toBeTruthy();
    for (const s of sessions) await s.context.close();
  });
});
