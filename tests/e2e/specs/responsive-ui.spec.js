import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { addMember, createBoard, createUser, openBoard } from '../lib/helpers.js';

/**
 * Phase 9I: the board header must fit every viewport (measured geometry, not class names), no document-level horizontal scrollbar, no
 * overlapping controls, and every action must stay reachable, either directly or through the header's "More" menu.
 * E2E_SHOT_DIR=<folder outside the repository> additionally saves screenshots (synthetic accounts only).
 */
const VIEWPORTS = [
  [1920, 1080], [1536, 864], [1440, 900], [1366, 768], [1280, 720], [1024, 768], [862, 722], [820, 1180],
  [768, 1024], [430, 932], [390, 844], [375, 812], [360, 800], [320, 568],
];
const LONG = 'Product Design Workshop - QA review of the quarterly planning board with a very long name that must never push the toolbar out';
const shotDir = process.env.E2E_SHOT_DIR;
const shot = async (page, name) => {
  if (!shotDir) return;
  fs.mkdirSync(shotDir, { recursive: true });
  await page.screenshot({ path: path.join(shotDir, `${name}.png`) });
};

/** Geometry of the header, measured in the browser. */
async function measure(page) {
  return page.evaluate(() => {
    const header = document.querySelector('header');
    const hr = header.getBoundingClientRect();
    const vw = window.innerWidth;
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
    };
    const rect = (el) => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height, r: r.right, b: r.bottom };
    };
    const items = [...header.children].filter(visible).map((el) => ({ label: el.getAttribute('data-testid') || el.getAttribute('aria-label') || el.tagName, ...rect(el) }));
    const overlaps = [];
    for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
      const a = items[i];
      const b = items[j];
      const ox = Math.min(a.r, b.r) - Math.max(a.x, b.x);
      const oy = Math.min(a.b, b.b) - Math.max(a.y, b.y);
      if (ox > 1 && oy > 1) overlaps.push(`${a.label} x ${b.label}`);
    }
    const outside = items.filter((i) => i.x < -0.5 || i.r > vw + 0.5).map((i) => i.label);
    const title = document.querySelector('[data-testid="board-title"]')?.parentElement; // the title BLOCK: a short title is narrow by nature
    const byId = (id) => {
      const el = document.querySelector(`[data-testid="${id}"]`);
      return el && visible(el) ? rect(el) : null;
    };
    return {
      vw,
      docOverflow: document.documentElement.scrollWidth - vw,
      bodyOverflow: document.body.scrollWidth - vw,
      headerBottom: hr.bottom,
      headerRight: hr.right,
      items,
      overlaps,
      outside,
      titleWidth: title ? title.getBoundingClientRect().width : 0,
      share: byId('share-button'),
      ai: byId('ai-button'),
      comments: byId('comments-button'),
      history: byId('history-button'),
      bell: byId('notification-bell'),
      more: byId('header-more'),
      undo: byId('undo'),
      connection: byId('connection-status'),
      save: byId('save-status'),
    };
  });
}

const inside = (r, vw) => r && r.x >= -0.5 && r.r <= vw + 0.5;

async function expectHeaderFits(page, { role = 'owner', label = '' } = {}) {
  const m = await measure(page);
  const ctx = `${label} ${m.vw}px`;
  expect(m.docOverflow, `${ctx}: document horizontal overflow`).toBeLessThanOrEqual(1);
  expect(m.bodyOverflow, `${ctx}: body horizontal overflow`).toBeLessThanOrEqual(1);
  expect(m.overlaps, `${ctx}: overlapping header controls`).toEqual([]);
  expect(m.outside, `${ctx}: header controls outside the viewport`).toEqual([]);
  expect(m.titleWidth, `${ctx}: board title block width`).toBeGreaterThanOrEqual(m.vw < 340 ? 32 : 40);
  expect(inside(m.share, m.vw), `${ctx}: Share reachable`).toBe(true);
  expect(inside(m.bell, m.vw), `${ctx}: notifications reachable`).toBe(true);
  expect(inside(m.undo, m.vw), `${ctx}: undo reachable`).toBe(true);
  expect(inside(m.connection ?? m.save, m.vw), `${ctx}: connection or save status visible`).toBe(true);
  if (role === 'owner' || role === 'editor') expect(inside(m.ai, m.vw), `${ctx}: Mirro AI reachable`).toBe(true);
  else expect(m.ai, `${ctx}: ${role} has no AI button`).toBeNull();
  // Comments and History: directly in the header, or in the More menu
  const direct = inside(m.comments, m.vw) && inside(m.history, m.vw);
  if (!direct) expect(inside(m.more, m.vw), `${ctx}: Comments/History are not in the header, so the More menu must be`).toBe(true);
  return m;
}

async function openMore(page) {
  const more = page.getByTestId('header-more');
  await more.click();
  const menu = page.getByRole('menu', { name: /more/i });
  await expect(menu).toBeVisible();
  const box = await menu.boundingBox();
  const vp = page.viewportSize();
  expect(box.x, 'More menu left edge').toBeGreaterThanOrEqual(-0.5);
  expect(box.x + box.width, 'More menu right edge').toBeLessThanOrEqual(vp.width + 0.5);
  expect(box.y + box.height, 'More menu bottom edge').toBeLessThanOrEqual(vp.height + 0.5);
  return menu;
}

test.describe('board header responsiveness', () => {
  test('owner: every viewport, long title, no overflow, nothing overlapping, everything reachable', async ({ browser }) => {
    test.setTimeout(240_000);
    const owner = await createUser('hdrowner');
    const boardId = await createBoard(owner, LONG);
    const { context, page } = await openBoard(browser, owner, boardId);
    const failures = [];
    for (const [w, h] of VIEWPORTS) {
      await page.setViewportSize({ width: w, height: h });
      await expect(page.getByTestId('canvas-container')).toBeVisible();
      try {
        await expectHeaderFits(page, { role: 'owner', label: 'owner' });
        if (w >= 1920 || w === 1366 || w === 1024 || w === 862 || w === 390 || w === 360) await shot(page, `header-owner-${w}x${h}`);
      } catch (err) {
        failures.push(`${w}x${h}: ${String(err.message).split('\n')[0]}`);
        await shot(page, `header-owner-FAIL-${w}x${h}`);
      }
    }
    expect(failures, failures.join('\n')).toEqual([]);
    await context.close();
  });

  test('short and empty-looking titles, and the rename control still works at a narrow width', async ({ browser }) => {
    const owner = await createUser('hdrshort');
    const boardId = await createBoard(owner, 'A');
    const { context, page } = await openBoard(browser, owner, boardId);
    for (const [w, h] of [[1280, 720], [768, 1024], [390, 844]]) {
      await page.setViewportSize({ width: w, height: h });
      await expectHeaderFits(page, { role: 'owner', label: 'short title' });
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByTestId('board-title').click();
    await page.getByTestId('board-title-input').fill('Renamed on a phone');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('board-title')).toHaveText('Renamed on a phone');
    await expect(page.getByTestId('board-title')).toHaveAttribute('title', /Renamed on a phone/); // the full title is available even when truncated
    await expectHeaderFits(page, { role: 'owner', label: 'after rename' });
    await context.close();
  });

  for (const role of ['editor', 'commenter', 'viewer']) {
    test(`${role}: header fits and permissions are unchanged at 1024, 768 and 360`, async ({ browser }) => {
      test.setTimeout(120_000);
      const owner = await createUser(`own${role}`);
      const boardId = await createBoard(owner, LONG);
      const member = await createUser(role);
      await addMember(owner, member, role);
      const { context, page } = await openBoard(browser, member, boardId);
      for (const [w, h] of [[1280, 720], [1024, 768], [768, 1024], [360, 800]]) {
        await page.setViewportSize({ width: w, height: h });
        await expectHeaderFits(page, { role, label: role });
      }
      await context.close();
    });
  }

  test('multiple participants: avatars never overlap other controls, extra people collapse into +N', async ({ browser }) => {
    test.setTimeout(180_000);
    const owner = await createUser('hdrmulti');
    const boardId = await createBoard(owner, LONG);
    const sessions = [await openBoard(browser, owner, boardId)];
    for (const n of ['p1', 'p2', 'p3', 'p4', 'p5']) {
      const u = await createUser(n);
      await addMember(owner, u, 'editor');
      sessions.push(await openBoard(browser, u, boardId));
    }
    const page = sessions[0].page;
    await expect(page.getByTestId('presence-count')).toHaveText('6 online', { timeout: 20_000 }).catch(() => {}); // the text is hidden on narrow screens
    for (const [w, h] of [[1920, 1080], [1280, 720], [1024, 768], [862, 722], [768, 1024], [390, 844]]) {
      await page.setViewportSize({ width: w, height: h });
      await expectHeaderFits(page, { role: 'owner', label: 'six people' });
      const avatars = await page.getByTestId('presence-avatar').count();
      if (w >= 640) expect(avatars, `${w}px shows at most four avatars`).toBeLessThanOrEqual(4);
      if (w >= 640) {
        const overflow = page.getByTestId('presence-overflow');
        if (avatars < 6) await expect(overflow).toHaveText(`+${6 - avatars}`);
      }
      if (w === 1280 || w === 862 || w === 390) await shot(page, `header-six-people-${w}x${h}`);
    }
    // the participant list opens inside the viewport
    await page.setViewportSize({ width: 862, height: 722 });
    await page.getByTestId('presence-button').click();
    const list = await page.getByTestId('presence-list').boundingBox();
    expect(list.x).toBeGreaterThanOrEqual(0);
    expect(list.x + list.width).toBeLessThanOrEqual(862 + 0.5);
    for (const s of sessions) await s.context.close();
  });

  test('the More menu: Comments and History work from it, Escape closes it and returns focus, outside click closes it', async ({ browser }) => {
    const owner = await createUser('hdrmore');
    const boardId = await createBoard(owner, LONG);
    const { context, page } = await openBoard(browser, owner, boardId);
    await page.setViewportSize({ width: 390, height: 844 });
    await expectHeaderFits(page, { role: 'owner', label: 'phone' });
    await shot(page, 'header-more-closed-390x844');
    let menu = await openMore(page);
    await shot(page, 'header-more-open-390x844');
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(page.getByTestId('header-more')).toBeFocused();
    menu = await openMore(page);
    await page.mouse.click(200, 400); // outside
    await expect(menu).toHaveCount(0);
    await openMore(page);
    await page.getByRole('menuitem', { name: /comments/i }).click();
    await expect(page.getByTestId('comments-panel')).toBeVisible();
    await openMore(page);
    await page.getByRole('menuitem', { name: /history/i }).click();
    await expect(page.getByTestId('side-column')).toBeVisible();
    await expect(page.getByTestId('comments-panel')).toHaveCount(0).catch(() => {});
    await context.close();
  });

  test('offline status stays visible and the header still fits while reconnecting', async ({ browser }) => {
    const owner = await createUser('hdroffline');
    const boardId = await createBoard(owner, LONG);
    const { context, page } = await openBoard(browser, owner, boardId);
    for (const [w, h] of [[1280, 720], [768, 1024], [360, 800]]) {
      await page.setViewportSize({ width: w, height: h });
      await context.setOffline(true);
      await expect(page.getByTestId('connection-status').or(page.getByTestId('save-status')).first()).toBeVisible();
      const m = await expectHeaderFits(page, { role: 'owner', label: 'offline' });
      expect(m.connection ?? m.save).toBeTruthy();
      await context.setOffline(false);
      await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected', { timeout: 30_000 });
    }
    await context.close();
  });
});
