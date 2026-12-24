import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { addMember, addSticky, clickWorld, createBoard, createUser, expectSaved, openBoard, pickTool } from '../lib/helpers.js';

/** Real screenshots of the running app for docs/screenshots/phase8/. Sample content is a fictional product-launch board. */
const OUT = path.resolve('docs/screenshots/phase8');
fs.mkdirSync(OUT, { recursive: true });
const shot = (page, name, options = {}) => page.screenshot({ path: path.join(OUT, name), ...options });
const panel = (page) => page.getByTestId('comments-panel');
const openComments = async (page) => {
  if (!(await panel(page).isVisible())) await page.getByTestId('comments-button').click();
  await expect(panel(page)).toBeVisible();
};
async function say(page, wx, wy, text, { pick } = {}) {
  await pickTool(page, 'comment');
  await clickWorld(page, wx, wy);
  await page.getByTestId('comment-input').fill(text);
  if (pick) {
    await expect(page.getByTestId('mention-list')).toBeVisible();
    await page.keyboard.press('Enter');
  }
  await page.getByTestId('composer-send').click();
  await expect(page.getByTestId('new-thread')).toHaveCount(0);
}
async function reply(page, index, text, { pick } = {}) {
  await page.getByTestId('comment-thread').nth(index).getByTestId('thread-reply').click();
  await page.getByTestId('comment-input').fill(text);
  if (pick) {
    await expect(page.getByTestId('mention-list')).toBeVisible();
    await page.keyboard.press('Enter');
  }
  await page.getByTestId('composer-send').click();
}
const tidy = async (page) => {
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
};

test('phase 8 screenshots', async ({ browser }) => {
  test.setTimeout(300_000);
  const owner = await createUser('olivia');
  const editor = await createUser('edgar');
  const commenter = await createUser('carla');
  const viewer = await createUser('vera');
  await addMember(owner, editor, 'editor');
  await addMember(owner, commenter, 'commenter');
  await addMember(owner, viewer, 'viewer');
  const boardId = await createBoard(owner, 'Product launch plan');
  const o = await openBoard(browser, owner, boardId);
  await addSticky(o.page, 260, 200, 'Launch date: 12 March');
  await addSticky(o.page, 520, 200, 'Pricing: three tiers');
  await addSticky(o.page, 780, 200, 'Press kit owner?');
  await expectSaved(o.page);

  // 01 a comment on an object
  await say(o.page, 280, 220, 'Is 12 March realistic given the legal review?');
  await openComments(o.page);
  await tidy(o.page);
  await shot(o.page, '01-comment-on-object.png');

  // 02 a thread with replies
  const e = await openBoard(browser, editor, boardId);
  await openComments(e.page);
  await expect(e.page.getByTestId('comment-thread')).toHaveCount(1, { timeout: 20_000 });
  await reply(e.page, 0, 'Legal signed off yesterday, so we are fine.');
  await expect(e.page.getByTestId('comment-item')).toHaveCount(2);
  const c = await openBoard(browser, commenter, boardId);
  await openComments(c.page);
  await expect(c.page.getByTestId('comment-item')).toHaveCount(2, { timeout: 20_000 });
  await reply(c.page, 0, 'Great. Marketing can start the countdown then.');
  await expect(o.page.getByTestId('comment-item')).toHaveCount(3, { timeout: 20_000 });
  await tidy(o.page);
  await shot(o.page, '02-thread-with-replies.png');

  // 03 mention autocomplete (not yet sent)
  await pickTool(o.page, 'comment');
  await clickWorld(o.page, 540, 220);
  await o.page.getByTestId('comment-input').fill('Can you check the tiers @E2E');
  await expect(o.page.getByTestId('mention-list')).toBeVisible();
  await o.page.waitForTimeout(250);
  await shot(o.page, '03-mention-autocomplete.png');
  await o.page.getByTestId('comment-input').fill('Can you check the tiers @E2E ed');
  await o.page.keyboard.press('Enter');
  await o.page.getByTestId('composer-send').click();
  await expect(o.page.getByTestId('new-thread')).toHaveCount(0);

  // 04 the bell with an unread badge (the editor was mentioned)
  await expect(e.page.getByTestId('notification-badge')).toBeVisible({ timeout: 20_000 });
  await e.page.getByTestId('comments-button').click(); // close the panel so the header is clear
  await tidy(e.page);
  await shot(e.page, '04-notification-bell.png');

  // 05 the notification list
  await e.page.getByTestId('notification-bell').click();
  await expect(e.page.getByTestId('notification-item').first()).toBeVisible();
  await e.page.waitForTimeout(250);
  await shot(e.page, '05-notification-list.png');

  // 10 clicking the notification navigates: panel open, thread focused, object selected
  await e.page.getByTestId('notification-item').first().click();
  await expect(panel(e.page)).toBeVisible();
  await expect.poll(async () => (await e.page.evaluate(() => window.__mirro.board().selectedIds)).length).toBe(1);
  await e.page.waitForTimeout(300);
  await shot(e.page, '10-notification-navigation.png');

  // 06 a commenter: comment tool, no drawing tools, no resolve button
  await openComments(c.page);
  await expect(c.page.getByTestId('tool-comment')).toBeVisible();
  await tidy(c.page);
  await shot(c.page, '06-commenter-permissions.png');

  // 07 a viewer: read only
  const v = await openBoard(browser, viewer, boardId);
  await openComments(v.page);
  await expect(v.page.getByTestId('comments-readonly')).toBeVisible();
  await expect(v.page.getByTestId('comment-thread')).toHaveCount(2, { timeout: 20_000 });
  await tidy(v.page);
  await shot(v.page, '07-viewer-read-only.png');

  // 08 a resolved thread (Resolved filter)
  await openComments(e.page);
  await e.page.getByTestId('comment-thread').first().getByTestId('thread-resolve').click();
  await e.page.getByTestId('comments-filter-resolved').click();
  await expect(e.page.getByTestId('thread-resolved-badge')).toBeVisible();
  await tidy(e.page);
  await shot(e.page, '08-resolved-thread.png');

  // 09 two browsers in one discussion, side by side
  const both = await browser.newContext({ viewport: { width: 1500, height: 560 } });
  const view = await both.newPage();
  await view.setContent('<html><body style="margin:0;background:#e2e8f0;display:flex;gap:6px"><img id="a" style="width:50%"><img id="b" style="width:50%"></body></html>');
  await openComments(o.page);
  await o.page.getByTestId('comments-filter-all').click();
  await tidy(o.page);
  await openComments(c.page);
  await c.page.getByTestId('comments-filter-all').click();
  await tidy(c.page);
  const [pa, pb] = await Promise.all([o.page.screenshot(), c.page.screenshot()]);
  await view.evaluate(([a, b]) => {
    document.getElementById('a').src = `data:image/png;base64,${a}`;
    document.getElementById('b').src = `data:image/png;base64,${b}`;
  }, [pa.toString('base64'), pb.toString('base64')]);
  await view.waitForTimeout(400);
  await view.screenshot({ path: path.join(OUT, '09-two-browser-discussion.png') });
  await both.close();
});
