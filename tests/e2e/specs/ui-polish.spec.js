import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { API, addMember, addSticky, clickWorld, createBoard, createUser, drawShape, objectById, objectsOf, openBoard, pickTool, signIn, viewportOf, worldPoint } from '../lib/helpers.js';

/**
 * Phase 9I regression tests for the defects found by the independent production QA: the dashboard board-card menu (clipped by the card), the
 * sticky-note colour popover covering the note, the text editor's accessible name, the Share dialog selects, and the Arrange menu getting in
 * the way of a double-click. All geometry is measured in the browser. E2E_SHOT_DIR=<folder outside the repository> saves screenshots.
 */
const shotDir = process.env.E2E_SHOT_DIR;
const shot = async (page, name) => {
  if (!shotDir) return;
  fs.mkdirSync(shotDir, { recursive: true });
  await page.screenshot({ path: path.join(shotDir, `${name}.png`) });
};
/** Konva.dblClickWindow: two clicks closer together than this count as a double-click. */
const KONVA_DBLCLICK_WINDOW_MS = 400;
const TITLES = Array.from({ length: 8 }, (_, i) => `Menu board ${i + 1}`);

async function dashboardWith(browser, titles = TITLES, { role = null } = {}) {
  const owner = await createUser('menuowner');
  for (const t of titles) await createBoard(owner, t);
  let user = owner;
  if (role) {
    user = await createUser(`menu${role}`);
    await addMember(owner, user, role);
  }
  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, user);
  return { owner, user, context, page };
}

const card = (page, title) => page.getByTestId('board-card').filter({ hasText: title });
const actionsOf = (page, title) => card(page, title).getByRole('button', { name: new RegExp(`Actions for ${title}`) });

/** The open menu is entirely inside the viewport and every item is really clickable (nothing covers it). */
async function expectMenuUsable(page, label = 'menu') {
  const menu = page.getByTestId('menu-panel');
  await expect(menu, `${label}: one open menu`).toHaveCount(1);
  await expect(menu).toBeVisible();
  const r = await page.evaluate(() => {
    const m = document.querySelector('[data-testid="menu-panel"]');
    const b = m.getBoundingClientRect();
    const items = [...m.querySelectorAll('[role="menuitem"]')].map((it) => {
      const ib = it.getBoundingClientRect();
      const hit = document.elementFromPoint(ib.x + ib.width / 2, ib.y + ib.height / 2);
      return { name: it.textContent.trim(), clickable: Boolean(hit && (hit === it || it.contains(hit))), inside: ib.top >= -0.5 && ib.bottom <= innerHeight + 0.5 && ib.left >= -0.5 && ib.right <= innerWidth + 0.5, h: ib.height };
    });
    return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, vw: innerWidth, vh: innerHeight, items, scrollable: m.scrollHeight > m.clientHeight + 1 };
  });
  expect(r.left, `${label}: left edge`).toBeGreaterThanOrEqual(-0.5);
  expect(r.top, `${label}: top edge`).toBeGreaterThanOrEqual(-0.5);
  expect(r.right, `${label}: right edge`).toBeLessThanOrEqual(r.vw + 0.5);
  expect(r.bottom, `${label}: bottom edge`).toBeLessThanOrEqual(r.vh + 0.5);
  for (const it of r.items) {
    expect(it.clickable, `${label}: "${it.name}" is not covered by anything`).toBe(true);
    expect(it.inside, `${label}: "${it.name}" is inside the viewport`).toBe(true);
  }
  return r;
}

test.describe('dashboard board-card Actions menu', () => {
  test('first, middle and last card at desktop, tablet and phone sizes: the whole menu is visible and clickable', async ({ browser }) => {
    test.setTimeout(180_000);
    const { context, page } = await dashboardWith(browser);
    for (const [w, h] of [[1280, 720], [1024, 768], [390, 844]]) {
      await page.setViewportSize({ width: w, height: h });
      await expect(page.getByTestId('board-card')).toHaveCount(TITLES.length);
      for (const idx of [0, 3, TITLES.length - 1]) {
        const title = (await page.getByTestId('board-card').nth(idx).locator('h3').textContent()).trim();
        await page.getByTestId('board-card').nth(idx).scrollIntoViewIfNeeded();
        const trigger = actionsOf(page, title);
        await trigger.click();
        const m = await expectMenuUsable(page, `${w}x${h} card ${idx}`);
        expect(m.items.map((i) => i.name)).toEqual(expect.arrayContaining(['Open', 'Share', 'Rename', 'Delete']));
        if (idx === TITLES.length - 1 && w === 1280) await shot(page, `dashboard-menu-last-card-${w}x${h}`);
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('menu-panel')).toHaveCount(0);
        await expect(trigger, 'focus returns to the trigger').toBeFocused();
      }
    }
    await context.close();
  });

  test('a card near the bottom of the screen opens its menu upward, fully visible', async ({ browser }) => {
    const { context, page } = await dashboardWith(browser);
    await page.setViewportSize({ width: 1280, height: 560 });
    const last = page.getByTestId('board-card').last();
    await last.scrollIntoViewIfNeeded();
    const box = await last.boundingBox();
    const trigger = actionsOf(page, TITLES[TITLES.length - 1]);
    await trigger.click();
    const m = await expectMenuUsable(page, 'bottom row');
    const t = await trigger.boundingBox();
    if (t.y + t.height + m.bottom - m.top + 14 > 560) expect(m.bottom, 'the menu is above the trigger when it does not fit below').toBeLessThanOrEqual(t.y + 1);
    expect(box).toBeTruthy();
    await shot(page, 'dashboard-menu-bottom-row-1280x560');
    await context.close();
  });

  test('the card is not opened by menu clicks; Share, Rename and Delete (cancel, then confirm) work', async ({ browser }) => {
    const { context, page } = await dashboardWith(browser, ['Alpha board', 'Beta board', 'Gamma board']);
    await expect(page).toHaveURL(/\/($|w\/)/);
    const home = page.url();
    // Share: the dialog opens, the page does not navigate
    await actionsOf(page, 'Beta board').click();
    await page.getByRole('menuitem', { name: 'Share' }).click();
    await expect(page.getByRole('dialog', { name: /Share/ })).toBeVisible();
    expect(page.url()).toBe(home);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(actionsOf(page, 'Beta board'), 'focus returns to the card trigger after the dialog').toBeFocused();
    // Rename
    await actionsOf(page, 'Beta board').click();
    await page.getByRole('menuitem', { name: 'Rename' }).click();
    await page.getByLabel('Board name').fill('Beta renamed');
    await page.getByRole('button', { name: /^(Save|Rename)/ }).click();
    await expect(card(page, 'Beta renamed')).toBeVisible();
    // Delete: cancel keeps it, confirm removes it
    await actionsOf(page, 'Gamma board').click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(card(page, 'Gamma board')).toBeVisible();
    await actionsOf(page, 'Gamma board').click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('button', { name: 'Delete board' }).click();
    await expect(card(page, 'Gamma board')).toHaveCount(0);
    await expect(card(page, 'Alpha board')).toBeVisible();
    // Open navigates
    await actionsOf(page, 'Alpha board').click();
    await page.getByRole('menuitem', { name: 'Open' }).click();
    await expect(page).toHaveURL(/\/board\//);
    await context.close();
  });

  test('only one menu is open at a time; outside click, Tab, scrolling and resizing behave; repeated open and close is stable', async ({ browser }) => {
    const { context, page } = await dashboardWith(browser);
    await actionsOf(page, TITLES[0]).click();
    await expect(page.getByTestId('menu-panel')).toHaveCount(1);
    await actionsOf(page, TITLES[1]).click(); // the first menu closes (outside press), the second opens
    await expect(page.getByTestId('menu-panel')).toHaveCount(1);
    await page.mouse.click(5, 300); // outside
    await expect(page.getByTestId('menu-panel')).toHaveCount(0);
    for (let i = 0; i < 6; i++) {
      await actionsOf(page, TITLES[2]).click();
      await expect(page.getByTestId('menu-panel')).toHaveCount(1);
      await actionsOf(page, TITLES[2]).click(); // the trigger toggles
      await expect(page.getByTestId('menu-panel')).toHaveCount(0);
    }
    // keyboard: arrows, Home, End, Tab closes
    await actionsOf(page, TITLES[2]).click();
    const items = page.getByRole('menuitem');
    await expect(items.first()).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(items.nth(1)).toBeFocused();
    await page.keyboard.press('End');
    await expect(items.last()).toBeFocused();
    await page.keyboard.press('Home');
    await expect(items.first()).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(items.last()).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('menu-panel')).toHaveCount(0);
    // scrolling while open: the menu follows its trigger
    await page.setViewportSize({ width: 1280, height: 600 });
    await actionsOf(page, TITLES[1]).click();
    const gap = async () => (await page.evaluate(() => { const m = document.querySelector('[data-testid="menu-panel"]').getBoundingClientRect(); const t = document.querySelector('[aria-expanded="true"]').getBoundingClientRect(); return { dy: m.top - t.bottom, flipped: m.bottom <= t.top + 1 }; }));
    const before = await gap();
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(250);
    const after = await gap();
    if (await page.getByTestId('menu-panel').count()) expect(Math.abs(after.dy - before.dy), 'the menu stays attached to its trigger while scrolling').toBeLessThanOrEqual(2);
    await page.keyboard.press('Escape');
    // resizing while open keeps it inside the viewport
    await page.setViewportSize({ width: 1280, height: 720 });
    await actionsOf(page, TITLES[0]).click();
    await page.setViewportSize({ width: 420, height: 700 });
    await page.waitForTimeout(250);
    if (await page.getByTestId('menu-panel').count()) await expectMenuUsable(page, 'after resize');
    await context.close();
  });

  test('recent boards, search results and shared-with-me use the same working menu; a viewer sees no Rename or Delete', async ({ browser }) => {
    const { owner, context, page: _unused } = await dashboardWith(browser, ['Shared one', 'Shared two']);
    await context.close();
    // a guest redeems a viewer link for each board (the real flow), then looks at "Shared with me"
    const guest = await createUser('menuguest');
    const boards = (await (await fetch(`${API}/api/boards`, { headers: { authorization: `Bearer ${owner.token}` } })).json()).boards;
    for (const b of boards) {
      const link = await (await fetch(`${API}/api/boards/${b.id}/share-links`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${owner.token}`, 'x-requested-with': 'mirro' }, body: JSON.stringify({ role: 'viewer', expiresInHours: null }) })).json();
      const res = await fetch(`${API}/api/share/${link.link.token}/redeem`, { method: 'POST', headers: { authorization: `Bearer ${guest.token}`, 'x-requested-with': 'mirro' } });
      expect(res.status, 'redeeming the link').toBeLessThan(300);
    }
    const gctx = await browser.newContext();
    const page = await gctx.newPage();
    await signIn(page, guest);
    await page.goto('/shared');
    await expect(page.getByTestId('board-card').first()).toBeVisible();
    await actionsOf(page, 'Shared one').click();
    const names = (await expectMenuUsable(page, 'shared')).items.map((i) => i.name);
    expect(names).toContain('Open');
    expect(names).toContain('Share');
    expect(names).not.toContain('Rename');
    expect(names).not.toContain('Delete');
    await page.keyboard.press('Escape');
    // search results
    await page.goto('/');
    await page.getByRole('searchbox', { name: 'Search boards' }).fill('Shared');
    await expect(page.getByRole('heading', { name: /Results for/ })).toBeVisible();
    await actionsOf(page, 'Shared two').click();
    await expectMenuUsable(page, 'search results');
    await page.keyboard.press('Escape');
    await gctx.close();
    // as the owner: recent boards (a board counts as recent once it was opened)
    const ctx2 = await browser.newContext();
    const p2 = await ctx2.newPage();
    await signIn(p2, owner);
    const list = await (await fetch(`${API}/api/boards`, { headers: { authorization: `Bearer ${owner.token}` } })).json();
    for (const b of list.boards.slice(0, 2)) await fetch(`${API}/api/boards/${b.id}/visit`, { method: 'POST', headers: { authorization: `Bearer ${owner.token}`, 'x-requested-with': 'mirro' } });
    await p2.goto('/recent');
    await expect(p2.getByTestId('board-card').first()).toBeVisible();
    await p2.getByTestId('board-card').first().getByRole('button', { name: /Actions for/ }).click();
    const rn = (await expectMenuUsable(p2, 'recent')).items.map((i) => i.name);
    expect(rn).toEqual(expect.arrayContaining(['Open', 'Share', 'Rename', 'Delete']));
    await ctx2.close();
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------

async function zoomTo(page, target) {
  for (let i = 0; i < 14; i++) {
    const s = (await viewportOf(page)).scale;
    if (Math.abs(s - target) / target < 0.2) return s;
    await page.getByTestId(s < target ? 'zoom-in' : 'zoom-out').click();
  }
  return (await viewportOf(page)).scale;
}
const screenRectOf = async (page, o) => {
  const a = await worldPoint(page, o.x, o.y);
  const b = await worldPoint(page, o.x + o.w, o.y + o.h);
  return { left: a.x, top: a.y, right: b.x, bottom: b.y };
};
const overlap = (a, b) => Math.min(a.right, b.right) > Math.max(a.left, b.left) + 1 && Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top) + 1;

test.describe('floating formatting toolbar popovers', () => {
  test('the note colour palette does not cover the selected note at any zoom, and stays on screen; colour change and undo still work', async ({ browser }) => {
    test.setTimeout(180_000);
    const owner = await createUser('palette');
    const boardId = await createBoard(owner, 'Palette board');
    const { context, page } = await openBoard(browser, owner, boardId);
    await page.setViewportSize({ width: 1280, height: 720 });
    const id = await addSticky(page, 520, 340, 'Top line of the note\nsecond line');
    const failures = [];
    for (const target of [0.25, 0.5, 1, 1.5, 2]) {
      const scale = await zoomTo(page, target);
      // deselect (a click on empty canvas), then select the note again; the buttons zoom around the canvas centre, so the note stays in view
      await page.mouse.click(300, 660); // empty canvas at every zoom (clear of the note around the centre, the tool palette and the zoom controls)
      const o = await objectById(page, id);
      const p2 = await worldPoint(page, o.x + o.w / 2, o.y + o.h / 2);
      await page.mouse.click(p2.x, p2.y);
      await expect(page.getByTestId('ctx-toolbar'), `zoom ${Math.round(scale * 100)}%: the toolbar follows the selection`).toBeVisible();
      await page.getByTestId('ctx-fill').click();
      const pop = await page.getByTestId('ctx-popover').boundingBox();
      const canvas = await page.getByTestId('canvas-container').boundingBox();
      const sel = await screenRectOf(page, o);
      const popRect = { left: pop.x, top: pop.y, right: pop.x + pop.width, bottom: pop.y + pop.height };
      const label = `zoom ${Math.round(scale * 100)}%`;
      if (overlap(popRect, sel)) failures.push(`${label}: the palette covers the note`);
      if (popRect.left < canvas.x - 1 || popRect.right > canvas.x + canvas.width + 1 || popRect.top < canvas.y - 1 || popRect.bottom > canvas.y + canvas.height + 1) failures.push(`${label}: the palette leaves the canvas`);
      if (target === 1) await shot(page, 'sticky-palette-100');
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('ctx-popover')).toHaveCount(0);
    }
    expect(failures, failures.join('\n')).toEqual([]);
    // colour change and undo
    await page.getByTestId('zoom-reset').click();
    await page.mouse.click(300, 660);
    const o = await objectById(page, id);
    const p = await worldPoint(page, o.x + o.w / 2, o.y + o.h / 2);
    await page.mouse.click(p.x, p.y);
    await page.getByTestId('ctx-fill').click();
    await page.getByTestId('fill-BFDBFE').click();
    await expect.poll(async () => (await objectById(page, id)).fill).toBe('#BFDBFE');
    await expect(page.getByTestId('ctx-popover')).toHaveCount(0);
    await page.getByTestId('undo').click();
    await expect.poll(async () => (await objectById(page, id)).fill).not.toBe('#BFDBFE');
    await context.close();
  });

  test('notes near the edges of the canvas: the palette is clamped inside it and every swatch is reachable', async ({ browser }) => {
    const owner = await createUser('paledge');
    const boardId = await createBoard(owner, 'Palette edges');
    const { context, page } = await openBoard(browser, owner, boardId);
    const spots = [[40, 40], [900, 40], [40, 520], [900, 520]];
    for (const [i, [x, y]] of spots.entries()) await addSticky(page, x + 90, y + 90, `edge ${i}`);
    const notes = await objectsOf(page);
    for (const o of notes) {
      const p = await worldPoint(page, o.x + o.w / 2, o.y + o.h / 2);
      await page.mouse.click(p.x, p.y);
      await page.getByTestId('ctx-fill').click();
      const canvas = await page.getByTestId('canvas-container').boundingBox();
      const pop = await page.getByTestId('ctx-popover').boundingBox();
      expect(pop.x).toBeGreaterThanOrEqual(canvas.x - 1);
      expect(pop.x + pop.width).toBeLessThanOrEqual(canvas.x + canvas.width + 1);
      expect(pop.y).toBeGreaterThanOrEqual(canvas.y - 1);
      expect(pop.y + pop.height).toBeLessThanOrEqual(canvas.y + canvas.height + 1);
      for (const swatch of await page.getByTestId('ctx-popover').locator('button').all()) await expect(swatch).toBeVisible();
      await page.keyboard.press('Escape');
    }
    await context.close();
  });
});

test.describe('arrange menu and double-click editing', () => {
  test('a double-click on the selected note enters editing even while the Arrange menu is open, and no arrange command runs by accident', async ({ browser }) => {
    const owner = await createUser('arrange');
    const boardId = await createBoard(owner, 'Arrange board');
    const { context, page } = await openBoard(browser, owner, boardId);
    const a = await addSticky(page, 300, 260, 'under');
    const b = await addSticky(page, 340, 280, 'over');
    expect(b).not.toBe(a);
    const zBefore = (await objectById(page, a)).z;
    const oa = await objectById(page, a);
    const p = await worldPoint(page, oa.x + 20, oa.y + 20);
    // A click that follows the previous click by less than Konva's double-click window (400 ms) can be taken for a double-click and open the editor
    // instead of selecting. That is what the setup above can do (create note, type, Escape, click), so the setup waits the window out: a named
    // library constant, not a guess. Then ONE strict click must select the note and show its toolbar (no retries).
    await page.waitForTimeout(KONVA_DBLCLICK_WINDOW_MS + 100);
    await page.mouse.click(p.x, p.y);
    await expect(page.getByTestId('ctx-toolbar')).toBeVisible();
    await page.getByTestId('ctx-arrange').click();
    await expect(page.getByTestId('arrange-front')).toBeVisible();
    await shot(page, 'arrange-menu-open');
    // the menu is not placed over the selected note's text area when there is room
    const menu = await page.getByTestId('ctx-popover').boundingBox();
    const sel = await screenRectOf(page, oa);
    expect(overlap({ left: menu.x, top: menu.y, right: menu.x + menu.width, bottom: menu.y + menu.height }, sel), 'the Arrange menu does not cover the selected note').toBe(false);
    await page.mouse.dblclick(p.x, p.y);
    await expect(page.getByTestId('text-editor')).toBeVisible();
    await expect(page.getByTestId('ctx-popover')).toHaveCount(0);
    expect((await objectById(page, a)).z, 'no arrange command ran').toBe(zBefore);
    await page.keyboard.press('Escape');
    // choosing an item works once and closes the menu
    await page.mouse.click(p.x, p.y);
    await page.getByTestId('ctx-arrange').click();
    await page.getByTestId('arrange-front').click();
    await expect.poll(async () => (await objectById(page, a)).z).toBeGreaterThan((await objectById(page, b)).z);
    const zAfter = (await objectById(page, a)).z;
    await page.waitForTimeout(300);
    expect((await objectById(page, a)).z, 'the command ran once').toBe(zAfter); // the menu stays open after a command, as before
    // Escape dismisses the menu
    if (!(await page.getByTestId('ctx-popover').count())) await page.getByTestId('ctx-arrange').click();
    await expect(page.getByTestId('ctx-popover')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('ctx-popover')).toHaveCount(0);
    // an outside press closes it and the same press still works on the canvas (selects the other note)
    if (!(await page.getByTestId('ctx-arrange').count())) await page.mouse.click(p.x, p.y); // Escape also cleared the selection
    await page.getByTestId('ctx-arrange').click();
    await expect(page.getByTestId('ctx-popover')).toBeVisible();
    const ob = await objectById(page, b);
    const pb = await worldPoint(page, ob.x + ob.w - 20, ob.y + ob.h - 20);
    await page.mouse.click(pb.x, pb.y);
    await expect(page.getByTestId('ctx-popover')).toHaveCount(0);
    await context.close();
  });
});

test.describe('accessible names of the inline editors', () => {
  test('each object type labels its own editor', async ({ browser }) => {
    const owner = await createUser('labels');
    const boardId = await createBoard(owner, 'Label board');
    const { context, page } = await openBoard(browser, owner, boardId);
    // sticky
    await pickTool(page, 'sticky');
    await clickWorld(page, 200, 200);
    await expect(page.getByTestId('text-editor')).toHaveAccessibleName('Sticky note text');
    await page.keyboard.type('s');
    await page.keyboard.press('Escape');
    // text object (the case the QA found)
    await pickTool(page, 'text');
    await clickWorld(page, 520, 200);
    await expect(page.getByTestId('text-editor')).toHaveAccessibleName('Text content');
    await expect(page.getByRole('textbox', { name: 'Sticky note text' })).toHaveCount(0);
    await page.keyboard.type('t');
    await page.keyboard.press('Escape');
    // rectangle and ellipse: double-click to edit
    for (const [tool, name, x] of [['rect', 'Rectangle label', 200], ['ellipse', 'Ellipse label', 520]]) {
      const id = await drawShape(page, tool, { x, y: 380 }, { x: x + 160, y: 480 });
      const o = await objectById(page, id);
      const p = await worldPoint(page, o.x + o.w / 2, o.y + o.h / 2);
      await page.mouse.dblclick(p.x, p.y);
      await expect(page.getByTestId('text-editor')).toHaveAccessibleName(name);
      await page.keyboard.press('Escape');
    }
    await context.close();
  });
});

test.describe('Share dialog', () => {
  test('selects keep value and caret on one line at every width; the dialog is named after the board; focus and Escape behave', async ({ browser }) => {
    test.setTimeout(120_000);
    const owner = await createUser('sharesel');
    const boardId = await createBoard(owner, 'QA');
    const { context, page } = await openBoard(browser, owner, boardId);
    for (const [w, h] of [[1280, 720], [768, 1024], [390, 844], [320, 568]]) {
      await page.setViewportSize({ width: w, height: h });
      await page.getByTestId('share-button').click();
      const dialog = page.getByRole('dialog', { name: /Share/ });
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveAccessibleName('Share “QA”');
      await page.getByRole('button', { name: 'Generate link' }).waitFor();
      const m = await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] select')].filter((s) => s.offsetParent).map((s) => {
        const r = s.getBoundingClientRect();
        const caret = s.parentElement.querySelector('svg')?.getBoundingClientRect();
        return { h: Math.round(r.height), w: Math.round(r.width), left: r.left, right: r.right, caretInside: caret ? caret.left >= r.left && caret.right <= r.right && caret.top >= r.top && caret.bottom <= r.bottom : null, overflow: s.scrollWidth - s.clientWidth };
      }));
      const vw = w;
      const labelled = m.filter((x) => x.caretInside !== null);
      expect(labelled.length, `${w}px: both link selects are drawn`).toBeGreaterThanOrEqual(2);
      for (const s of labelled) {
        expect(s.h, `${w}px: select height`).toBe(40);
        expect(s.caretInside, `${w}px: the caret is inside the select`).toBe(true);
        expect(s.left, `${w}px: select inside the viewport`).toBeGreaterThanOrEqual(0);
        expect(s.right, `${w}px: select inside the viewport`).toBeLessThanOrEqual(vw);
      }
      expect(new Set(labelled.map((s) => s.h)).size, `${w}px: all selects have the same height`).toBe(1);
      // the options are intact and keyboard selectable
      await expect(dialog.getByLabel('Access level').locator('option')).toHaveText(['Editor', 'Commenter', 'Viewer']);
      await expect(dialog.getByLabel('Expires').locator('option')).not.toHaveCount(0);
      await dialog.getByLabel('Access level').selectOption({ label: 'Commenter' });
      await expect(dialog.getByLabel('Access level')).toHaveValue('commenter');
      if (w === 1280 || w === 390 || w === 320) await shot(page, `share-modal-${w}x${h}`);
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(page.getByTestId('share-button'), 'focus returns to Share').toBeFocused();
    }
    await context.close();
  });
});

test.describe('network requests that look aborted', () => {
  test('quickly leaving a board, repeating recent-board navigation and deleting a disposable board leave consistent server state', async ({ browser }) => {
    test.setTimeout(120_000);
    const owner = await createUser('abort');
    const ids = [];
    for (const t of ['Abort one', 'Abort two', 'Abort three']) ids.push(await createBoard(owner, t));
    const context = await browser.newContext();
    const page = await context.newPage();
    const calls = [];
    page.on('requestfailed', (r) => calls.push({ method: r.method(), url: r.url().replace(/^https?:\/\/[^/]+/, ''), error: r.failure()?.errorText }));
    await signIn(page, owner);
    // open and immediately navigate away, repeatedly
    for (let i = 0; i < 6; i++) {
      await page.goto(`/board/${ids[i % 3]}`, { waitUntil: 'commit' });
      await page.goto('/', { waitUntil: 'commit' });
    }
    await page.goto('/');
    await expect(page.getByTestId('board-card')).toHaveCount(3);
    const aborted = calls.filter((c) => /ERR_ABORTED/.test(c.error ?? '') && c.url.startsWith('/api/'));
    // every aborted API request is a navigation-time cancellation of a read or of the idempotent "visit" mark, never a deletion or edit (the session refresh is rotation-safe: the server keeps the previous refresh token valid for a short grace period)
    for (const c of aborted) expect(`${c.method} ${c.url}`).toMatch(/^(GET \/api\/|POST \/api\/boards\/[0-9a-f-]+\/visit|POST \/api\/auth\/refresh)/);
    if (process.env.E2E_REPORT_ABORTS) console.log('aborted API requests:', JSON.stringify(aborted));
    // delete a disposable board, then reload: the server state matches what the page showed
    await actionsOf(page, 'Abort three').click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('button', { name: 'Delete board' }).click();
    await expect(card(page, 'Abort three')).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId('board-card')).toHaveCount(2);
    // double-clicking Delete must not delete a second board or fail
    await actionsOf(page, 'Abort two').click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('button', { name: 'Delete board' }).dblclick();
    await expect(card(page, 'Abort two')).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId('board-card')).toHaveCount(1);
    await context.close();
  });

  test('a mutation followed at once by a hard navigation: the browser may cancel the request, the server state and the next page always agree', async ({ browser }) => {
    test.setTimeout(120_000);
    const owner = await createUser('abort2');
    const boardId = await createBoard(owner, 'Abort victim');
    await createBoard(owner, 'Abort survivor');
    const context = await browser.newContext();
    const page = await context.newPage();
    const failed = [];
    page.on('requestfailed', (r) => failed.push(`${r.method()} ${r.url().replace(/^https?:\/\/[^/]+/, '')} ${r.failure()?.errorText}`));
    await signIn(page, owner);
    const listApi = async () => (await (await fetch(`${API}/api/boards`, { headers: { authorization: `Bearer ${owner.token}` } })).json()).boards.map((b) => b.title).sort();
    // delete, then leave the page in the same instant (what a scripted browser does when it navigates right after a click)
    await actionsOf(page, 'Abort victim').click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('button', { name: 'Delete board' }).click();
    await page.goto('/', { waitUntil: 'commit' });
    await page.waitForLoadState('load');
    await expect.poll(listApi, { message: 'the server finished the deletion' }).toEqual(['Abort survivor']);
    await expect(page.getByTestId('board-card')).toHaveCount(1); // and the page shows exactly that
    // revoke a share link, then navigate at once
    await page.goto(`/board/${(await (await fetch(`${API}/api/boards`, { headers: { authorization: `Bearer ${owner.token}` } })).json()).boards[0].id}`);
    await page.getByTestId('share-button').click();
    await page.getByRole('button', { name: 'Generate link' }).click();
    await expect(page.getByTestId('created-link')).toBeVisible();
    await page.getByRole('button', { name: /Revoke/ }).first().click();
    await page.goto('/', { waitUntil: 'commit' });
    await page.waitForLoadState('load');
    const id = boardId; // the deleted board id: reading it is refused, never half-deleted
    const gone = await fetch(`${API}/api/boards/${id}`, { headers: { authorization: `Bearer ${owner.token}` } });
    expect(gone.status).toBe(404);
    if (process.env.E2E_REPORT_ABORTS) console.log('requests the browser reported as failed:', JSON.stringify(failed.filter((f) => f.includes('/api/'))));
    await context.close();
  });
});

test.describe('Share dialog select indicator (BUG-05A, re-verified in Phase 9J.2)', () => {
  test('each select shows exactly one dropdown indicator, on the same line as its value, at every checked viewport', async ({ browser }) => {
    test.setTimeout(120_000);
    const owner = await createUser('caret');
    const boardId = await createBoard(owner, 'QA');
    const { context, page } = await openBoard(browser, owner, boardId);
    for (const [w, h] of [[1366, 768], [1024, 768], [862, 722], [390, 844], [360, 800], [320, 568]]) {
      await page.setViewportSize({ width: w, height: h });
      await page.getByRole('button', { name: 'Share' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.waitFor();
      await expect(dialog.getByLabel('Access level')).toBeVisible(); // the dialog's content is loaded and shown
      await expect(dialog.getByLabel('Expires')).toBeVisible();
      const selects = await dialog.evaluate((d) =>
        [...d.querySelectorAll('select')].filter((el) => el.offsetParent).map((el) => {
          const cs = getComputedStyle(el);
          const box = el.getBoundingClientRect();
          const icons = [...el.parentElement.querySelectorAll('svg')].map((i) => i.getBoundingClientRect());
          return {
            appearance: cs.appearance,
            nativeImage: cs.backgroundImage,
            pseudo: [getComputedStyle(el, '::before').content, getComputedStyle(el, '::after').content, getComputedStyle(el.parentElement, '::after').content],
            icons: icons.length,
            iconInsideAndMiddle: icons.every((r) => r.left >= box.left && r.right <= box.right && Math.abs(r.top + r.height / 2 - (box.top + box.height / 2)) <= 2),
            height: Math.round(box.height),
            valueClipped: el.scrollWidth > el.clientWidth + 1,
          };
        }),
      );
      expect(selects.length, `selects visible at ${w}x${h}`).toBeGreaterThanOrEqual(2);
      for (const s of selects) {
        expect(s.appearance, `native appearance removed at ${w}`).toBe('none');
        expect(s.nativeImage).toBe('none');
        expect(s.pseudo, 'no generated arrow text').toEqual(['none', 'none', 'none']);
        expect(s.icons, `exactly one indicator at ${w}`).toBe(1);
        expect(s.iconInsideAndMiddle, `indicator inside the control, vertically centred at ${w}`).toBe(true);
        expect(s.height).toBe(40);
        expect(s.valueClipped, `the value is not clipped at ${w}`).toBe(false);
      }
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
    }
    // native keyboard operation still works
    await page.getByRole('button', { name: 'Share' }).click();
    const access = page.getByLabel('Access level');
    await access.focus();
    await page.keyboard.press('ArrowUp');
    await expect(access).not.toHaveValue('viewer');
    await context.close();
  });
});
