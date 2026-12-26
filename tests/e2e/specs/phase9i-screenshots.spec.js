import fs from 'node:fs';
import path from 'node:path';
import { test } from '@playwright/test';
import { addMember, addSticky, clickWorld, createBoard, createUser, objectById, openBoard, pickTool, signIn, worldPoint } from '../lib/helpers.js';

/**
 * Phase 9I before/after screenshots. Only runs with E2E_SHOT_DIR=<folder outside the repository>; synthetic accounts only. The share dialog is
 * captured BEFORE any link is generated, so no invitation token can appear.
 */
const dir = process.env.E2E_SHOT_DIR;
test.skip(!dir, 'set E2E_SHOT_DIR to capture the Phase 9I screenshots');
const SIZES = [[1920, 1080], [1366, 768], [1280, 720], [1024, 768], [862, 722], [768, 1024], [390, 844], [360, 800]];
const shot = async (page, name) => {
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${name}.png`) });
};

test('dashboard and the Actions menu at every size', async ({ browser }) => {
  test.setTimeout(180_000);
  const owner = await createUser('shotdash');
  for (let i = 1; i <= 8; i++) await createBoard(owner, i === 1 ? 'Product Design Workshop - QA' : `Planning board ${i}`);
  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, owner);
  for (const [w, h] of SIZES) {
    await page.setViewportSize({ width: w, height: h });
    await page.getByTestId('board-card').first().waitFor();
    await shot(page, `dashboard-${w}x${h}`);
    const card = page.getByTestId('board-card').nth(w < 700 ? 0 : 4);
    await card.scrollIntoViewIfNeeded();
    await card.getByRole('button', { name: /Actions for/ }).click();
    await page.getByRole('menu').waitFor();
    await shot(page, `dashboard-actions-menu-${w}x${h}`);
    await page.keyboard.press('Escape');
    await page.mouse.click(2, 300);
  }
  await context.close();
});

test('board header, six participants, narrow menu, share dialog, palette, arrange menu and text editor', async ({ browser }) => {
  test.setTimeout(300_000);
  const owner = await createUser('shotboard');
  const boardId = await createBoard(owner, 'Product Design Workshop - QA');
  const sessions = [await openBoard(browser, owner, boardId)];
  for (const n of ['ana', 'ben', 'cleo', 'dev', 'eli']) {
    const u = await createUser(n);
    await addMember(owner, u, 'editor');
    sessions.push(await openBoard(browser, u, boardId));
  }
  const page = sessions[0].page;
  await page.getByTestId('presence').waitFor();
  for (const [w, h] of SIZES) {
    await page.setViewportSize({ width: w, height: h });
    await shot(page, `board-header-six-people-${w}x${h}`);
  }
  for (const s of sessions.slice(1)) await s.context.close();
  for (const [w, h] of SIZES) {
    await page.setViewportSize({ width: w, height: h });
    await shot(page, `board-header-${w}x${h}`);
  }
  // narrow: the More menu (only exists on the new layout; skipped there if absent)
  await page.setViewportSize({ width: 390, height: 844 });
  const more = page.getByTestId('header-more');
  if (await more.count()) {
    await more.click();
    await shot(page, 'board-header-more-menu-390x844');
    await page.keyboard.press('Escape');
  }
  // share dialog (no link generated)
  for (const [w, h] of [[1280, 720], [390, 844], [360, 800]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.getByTestId('share-button').click();
    await page.getByRole('button', { name: 'Generate link' }).waitFor();
    await shot(page, `share-modal-${w}x${h}`);
    await page.keyboard.press('Escape');
  }
  // palette, arrange menu, text editor on the canvas
  await page.setViewportSize({ width: 1280, height: 720 });
  const id = await addSticky(page, 520, 330, 'Top line of the note\nsecond line');
  const o = await objectById(page, id);
  const p = await worldPoint(page, o.x + o.w / 2, o.y + o.h / 2);
  await page.mouse.click(p.x, p.y);
  await page.getByTestId('ctx-fill').click();
  await shot(page, 'sticky-palette-1280x720');
  await page.getByTestId('ctx-fill').click();
  await page.getByTestId('ctx-arrange').click();
  await shot(page, 'arrange-menu-1280x720');
  await page.keyboard.press('Escape');
  await pickTool(page, 'text');
  await clickWorld(page, 820, 200);
  await shot(page, 'text-editor-1280x720');
  await sessions[0].context.close();
});
