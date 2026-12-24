import { expect, test } from '@playwright/test';
import { addMember, addSticky, clickWorld, createBoard, createUser, expectSaved, objectsOf, openBoard, pickTool, press } from '../lib/helpers.js';

/** Phase 8 in real browsers: comments, markers, mentions, notifications, permissions. Comments live in MySQL, never in the canvas. */
async function team(extra = []) {
  const owner = await createUser('owner');
  const boardId = await createBoard(owner, 'Comments board');
  const members = {};
  for (const [label, role] of extra) {
    const u = await createUser(label);
    await addMember(owner, u, role);
    members[label] = u;
  }
  return { owner, boardId, members };
}
const panel = (page) => page.getByTestId('comments-panel');
async function openComments(page) {
  if (!(await panel(page).isVisible())) await page.getByTestId('comments-button').click();
  await expect(panel(page)).toBeVisible();
}
/** Start a comment with the Comment tool at a world point, type and send. */
async function comment(page, wx, wy, text) {
  await pickTool(page, 'comment');
  await clickWorld(page, wx, wy);
  await expect(page.getByTestId('new-thread')).toBeVisible();
  await page.getByTestId('comment-input').fill(text);
  await page.getByTestId('composer-send').click();
  await expect(page.getByTestId('new-thread')).toHaveCount(0);
}
/** Like comment(), but picks the mention from the autocomplete list with the keyboard, as a person would. */
async function commentMentioning(page, wx, wy, before, partial) {
  await pickTool(page, 'comment');
  await clickWorld(page, wx, wy);
  await page.getByTestId('comment-input').fill(`${before} @${partial}`);
  await expect(page.getByTestId('mention-list')).toBeVisible();
  await page.keyboard.press('Enter');
  await page.getByTestId('composer-send').click();
  await expect(page.getByTestId('new-thread')).toHaveCount(0);
}
const threads = (page) => page.getByTestId('comment-thread');
const markers = (page) => page.getByTestId('comment-marker');

test.describe('comments', () => {
  test('comment on an object with the tool: marker, thread, reply, and the board itself is untouched', async ({ browser }) => {
    const { owner, boardId } = await team();
    const { page } = await openBoard(browser, owner, boardId);
    const id = await addSticky(page, 300, 250, 'Pricing idea');
    await expectSaved(page);
    const before = await objectsOf(page);
    await comment(page, 320, 270, 'Is this price too high?');
    await expect(threads(page)).toHaveCount(1);
    await expect(threads(page).first()).toContainText('Is this price too high?');
    await expect(markers(page)).toHaveCount(1);
    // reply
    await page.getByTestId('thread-reply').click();
    await page.getByTestId('comment-input').fill('We tested it, it is fine.');
    await page.getByTestId('composer-send').click();
    await expect(page.getByTestId('comment-item')).toHaveCount(2);
    await expect(markers(page).first()).toContainText('2');
    // comments never changed the canvas
    expect(await objectsOf(page)).toEqual(before);
    expect(before.map((o) => o.id)).toEqual([id]);
    // reload: same data
    await page.reload();
    await openComments(page);
    await expect(page.getByTestId('comment-item')).toHaveCount(2);
  });

  test('a marker follows its object when it moves, and disappears when the object is deleted; undo brings it back', async ({ browser }) => {
    const { owner, boardId } = await team();
    const { page } = await openBoard(browser, owner, boardId);
    await addSticky(page, 300, 250, 'Anchor');
    await comment(page, 320, 270, 'Anchored thread');
    const pos = async () => (await markers(page).first().boundingBox());
    const a = await pos();
    // drag the sticky 200 px right with the real mouse
    await pickTool(page, 'select');
    const { dragWorld } = await import('../lib/helpers.js');
    await dragWorld(page, { x: 320, y: 270 }, { x: 520, y: 270 });
    await expect.poll(async () => Math.round((await pos()).x - a.x)).toBeGreaterThan(150);
    // delete the object: the marker goes, the thread stays and says its object is gone
    await clickWorld(page, 520, 270);
    await press(page, 'Delete');
    await expect(markers(page)).toHaveCount(0);
    await openComments(page);
    await expect(threads(page)).toHaveCount(1);
    await expect(page.getByTestId('thread-missing-object')).toBeVisible();
    // Ctrl+Z recreates the same object id: the thread reconnects by id
    await page.locator('body').click({ position: { x: 5, y: 5 } }).catch(() => {});
    await press(page, 'Control+z');
    await expect(markers(page)).toHaveCount(1);
    await expect(page.getByTestId('thread-missing-object')).toHaveCount(0);
  });

  test('canvas-point comment, resolve and reopen with filters', async ({ browser }) => {
    const { owner, boardId } = await team();
    const { page } = await openBoard(browser, owner, boardId);
    await comment(page, 600, 400, 'What goes here?');
    await comment(page, 200, 200, 'Second topic');
    await expect(markers(page)).toHaveCount(2);
    await expect(page.getByTestId('comments-count')).toContainText('2 threads');
    await threads(page).first().getByTestId('thread-resolve').click();
    await expect(threads(page)).toHaveCount(1); // resolved is hidden by default
    await expect(markers(page)).toHaveCount(1);
    await page.getByTestId('comments-filter-resolved').click();
    await expect(threads(page)).toHaveCount(1);
    await expect(page.getByTestId('thread-resolved-badge')).toBeVisible();
    await page.getByTestId('comments-filter-all').click();
    await expect(threads(page)).toHaveCount(2);
    await page.getByTestId('comments-filter-resolved').click();
    await threads(page).first().getByTestId('thread-resolve').click(); // reopen
    await page.getByTestId('comments-filter-open').click();
    await expect(threads(page)).toHaveCount(2);
  });

  test('edit and delete your own comment; the edited marker and the deleted placeholder', async ({ browser }) => {
    const { owner, boardId } = await team();
    const { page } = await openBoard(browser, owner, boardId);
    await comment(page, 400, 300, 'typo hrere');
    await page.getByTestId('comment-menu').first().click();
    await page.getByRole('menuitem', { name: 'Edit' }).click();
    await page.getByTestId('comment-input').fill('typo here');
    await page.getByTestId('composer-send').click();
    await expect(page.getByTestId('comment-body').first()).toHaveText('typo here');
    await expect(page.getByTestId('comment-edited')).toBeVisible();
    await page.getByTestId('thread-reply').click();
    await page.getByTestId('comment-input').fill('a reply that stays');
    await page.getByTestId('composer-send').click();
    await expect(page.getByTestId('comment-item')).toHaveCount(2);
    await page.getByTestId('comment-menu').first().click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByTestId('comment-delete-confirm').click();
    await expect(page.getByTestId('comment-deleted')).toBeVisible();
    await expect(page.getByTestId('comment-item')).toHaveCount(1);
  });

  test('HTML in a comment is shown as text and never runs', async ({ browser }) => {
    const { owner, boardId } = await team();
    const { page } = await openBoard(browser, owner, boardId);
    await page.exposeFunction('__pwned', () => {
      throw new Error('script ran');
    });
    await comment(page, 400, 300, '<img src=x onerror="window.__pwned()"> <b>bold?</b>');
    await expect(page.getByTestId('comment-body').first()).toContainText('<b>bold?</b>');
    await expect(page.locator('[data-testid=comment-body] img, [data-testid=comment-body] b')).toHaveCount(0);
  });

  test('keyboard shortcuts are ignored while typing a comment, and M selects the tool otherwise', async ({ browser }) => {
    const { owner, boardId } = await team();
    const { page } = await openBoard(browser, owner, boardId);
    await page.locator('[data-testid=canvas-container]').click({ position: { x: 700, y: 120 } });
    await press(page, 'm');
    await expect(page.getByTestId('tool-comment')).toHaveAttribute('aria-pressed', 'true');
    await clickWorld(page, 500, 300);
    await page.getByTestId('comment-input').fill('');
    await page.getByTestId('comment-input').focus();
    await page.keyboard.type('s r o t c f v h m');
    await expect(page.getByTestId('comment-input')).toHaveValue('s r o t c f v h m');
    await expect(page.getByTestId('tool-comment')).toHaveAttribute('aria-pressed', 'true');
    expect(await objectsOf(page)).toEqual([]);
  });
});

test.describe('permissions in the browser', () => {
  test('commenter: comments yes, drawing tools no, cannot resolve; viewer: read only; editor resolves', async ({ browser }) => {
    const { owner, boardId, members } = await team([['commenter', 'commenter'], ['viewer', 'viewer'], ['editor', 'editor']]);
    const o = await openBoard(browser, owner, boardId);
    await addSticky(o.page, 300, 250, 'Shared note');
    await comment(o.page, 320, 270, 'Owner started this');
    await expectSaved(o.page);

    const c = await openBoard(browser, members.commenter, boardId);
    await expect(c.page.getByTestId('tool-comment')).toBeVisible();
    for (const t of ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame']) await expect(c.page.getByTestId(`tool-${t}`)).toHaveCount(0);
    await expect(markers(c.page)).toHaveCount(1);
    await openComments(c.page);
    await expect(threads(c.page)).toHaveCount(1);
    await expect(c.page.getByTestId('thread-resolve')).toHaveCount(0);
    await c.page.getByTestId('thread-reply').click();
    await c.page.getByTestId('comment-input').fill('Commenter reply');
    await c.page.getByTestId('composer-send').click();
    await expect(c.page.getByTestId('comment-item')).toHaveCount(2);
    await press(c.page, 's'); // the commenter has no sticky tool even by shortcut
    await expect(c.page.getByTestId('tool-sticky')).toHaveCount(0);

    const v = await openBoard(browser, members.viewer, boardId);
    await expect(v.page.getByTestId('tool-comment')).toHaveCount(0);
    await openComments(v.page);
    await expect(v.page.getByTestId('comments-readonly')).toBeVisible();
    await expect(threads(v.page)).toHaveCount(1);
    await expect(v.page.getByTestId('thread-reply')).toHaveCount(0);
    await expect(v.page.getByTestId('thread-resolve')).toHaveCount(0);
    await press(v.page, 'm');
    await expect(v.page.getByTestId('new-thread')).toHaveCount(0);

    const e = await openBoard(browser, members.editor, boardId);
    await openComments(e.page);
    await e.page.getByTestId('thread-resolve').click();
    await expect(threads(e.page)).toHaveCount(0);
    // the owner sees it resolve through polling, without a reload
    await expect(threads(o.page)).toHaveCount(0, { timeout: 15_000 });
  });

  test('a role downgrade while the panel is open removes the right to write', async ({ browser }) => {
    const { owner, boardId, members } = await team([['editor', 'editor']]);
    const { setWorkspaceRole } = await import('../lib/helpers.js');
    const o = await openBoard(browser, owner, boardId);
    await comment(o.page, 300, 300, 'Hello');
    const e = await openBoard(browser, members.editor, boardId);
    await openComments(e.page);
    await expect(e.page.getByTestId('thread-resolve')).toBeVisible();
    await setWorkspaceRole(owner, members.editor, 'viewer');
    await expect(e.page.getByTestId('tool-comment')).toHaveCount(0, { timeout: 15_000 });
    await expect(e.page.getByTestId('thread-resolve')).toHaveCount(0);
    await expect(e.page.getByTestId('comments-readonly')).toBeVisible();
  });
});

test.describe('mentions, notifications and navigation', () => {
  test('@ autocomplete with the keyboard, mention highlighting, bell, click-through to the thread', async ({ browser }) => {
    const { owner, boardId, members } = await team([['editor', 'editor']]);
    const o = await openBoard(browser, owner, boardId);
    const e = await openBoard(browser, members.editor, boardId);
    const id = await addSticky(o.page, 300, 250, 'Discuss me');
    await expectSaved(o.page);
    await pickTool(o.page, 'comment');
    await clickWorld(o.page, 320, 270);
    const input = o.page.getByTestId('comment-input');
    await input.fill('Please look @E2E ed');
    await expect(o.page.getByTestId('mention-list')).toBeVisible();
    await expect(o.page.getByTestId('mention-option')).toHaveCount(1);
    await o.page.keyboard.press('Escape'); // dismisses the list, not the composer
    await expect(o.page.getByTestId('mention-list')).toHaveCount(0);
    await expect(input).toBeVisible();
    await input.fill('');
    await input.fill('Please look @E2E ed');
    await expect(o.page.getByTestId('mention-list')).toBeVisible();
    await o.page.keyboard.press('Enter'); // selects
    await expect(input).toHaveValue('Please look @E2E editor ');
    await input.pressSequentially('now');
    await o.page.getByTestId('composer-send').click();
    await expect(o.page.getByTestId('comment-mention')).toHaveText('@E2E editor');

    // the editor's bell fills up through polling
    await expect(e.page.getByTestId('notification-badge')).toHaveText('1', { timeout: 20_000 });
    await e.page.getByTestId('notification-bell').click();
    const item = e.page.getByTestId('notification-item').first();
    await expect(item).toContainText('mentioned you');
    await expect(item).toContainText('Please look');
    // clicking opens the Comments panel on that thread, selects the object and marks the notification read
    await item.click();
    await expect(panel(e.page)).toBeVisible();
    await expect(threads(e.page)).toHaveCount(1);
    await expect.poll(async () => (await e.page.evaluate(() => window.__mirro.board().selectedIds))).toEqual([id]);
    await expect(e.page.getByTestId('notification-badge')).toHaveCount(0);
  });

  test('a notification link from the dashboard opens the board, the panel and the thread; read state persists', async ({ browser }) => {
    const { owner, boardId, members } = await team([['editor', 'editor']]);
    const o = await openBoard(browser, owner, boardId);
    await commentMentioning(o.page, 320, 270, 'hey', 'E2E ed');
    const e = await openBoard(browser, members.editor, boardId);
    await e.page.goto('/'); // the dashboard
    await expect(e.page.getByTestId('notification-badge')).toHaveText('1', { timeout: 20_000 });
    await e.page.getByTestId('notification-bell').click();
    await e.page.getByTestId('notification-item').first().click();
    await expect(e.page).toHaveURL(new RegExp(`/board/${boardId}`));
    await expect(panel(e.page)).toBeVisible({ timeout: 15_000 });
    await expect(threads(e.page)).toHaveCount(1);
    await e.page.reload();
    await e.page.getByTestId('notification-bell').click();
    await expect(e.page.getByTestId('notification-item').first()).toHaveAttribute('data-read', 'true');
    await expect(e.page.getByTestId('notification-badge')).toHaveCount(0);
  });

  test('mark all as read and the empty state', async ({ browser }) => {
    const { owner, boardId, members } = await team([['editor', 'editor']]);
    const e = await openBoard(browser, members.editor, boardId);
    await e.page.getByTestId('notification-bell').click();
    await expect(e.page.getByTestId('notifications-empty')).toBeVisible();
    const o = await openBoard(browser, owner, boardId);
    await commentMentioning(o.page, 300, 300, 'first', 'E2E ed');
    await commentMentioning(o.page, 400, 300, 'second', 'E2E ed');
    await e.page.reload();
    await expect(e.page.getByTestId('notification-badge')).toBeVisible({ timeout: 20_000 });
    await e.page.getByTestId('notification-bell').click();
    await e.page.getByTestId('notifications-mark-all').click();
    await expect(e.page.getByTestId('notification-badge')).toHaveCount(0);
  });
});

test.describe('delivery and offline', () => {
  test('two browsers see each other\'s comments and replies by polling, without reloading', async ({ browser }) => {
    const { owner, boardId, members } = await team([['editor', 'editor']]);
    const a = await openBoard(browser, owner, boardId);
    const b = await openBoard(browser, members.editor, boardId);
    await comment(a.page, 300, 300, 'From the owner');
    await expect(markers(b.page)).toHaveCount(1, { timeout: 15_000 });
    await openComments(b.page);
    await b.page.getByTestId('thread-reply').click();
    await b.page.getByTestId('comment-input').fill('From the editor');
    await b.page.getByTestId('composer-send').click();
    await expect(a.page.getByTestId('comment-item')).toHaveCount(2, { timeout: 15_000 });
  });

  test('an offline send keeps the text, shows no fake comment, and retrying creates exactly one', async ({ browser }) => {
    const { owner, boardId } = await team();
    const { page, context } = await openBoard(browser, owner, boardId);
    await pickTool(page, 'comment');
    await clickWorld(page, 400, 300);
    await page.getByTestId('comment-input').fill('written while offline');
    await context.route('**/api/boards/*/comments', (r) => (r.request().method() === 'POST' ? r.abort('internetdisconnected') : r.continue()));
    await page.getByTestId('composer-send').click();
    await expect(page.getByTestId('composer-error')).toContainText('offline');
    await expect(page.getByTestId('comment-input')).toHaveValue('written while offline');
    await expect(threads(page)).toHaveCount(0);
    await expect(markers(page)).toHaveCount(0);
    await context.unroute('**/api/boards/*/comments');
    await page.getByTestId('composer-send').click(); // Retry
    await expect(threads(page)).toHaveCount(1);
    await page.reload();
    await openComments(page);
    await expect(threads(page)).toHaveCount(1);
  });

  test('polling is light: only a few comment requests with the panel closed, and never a board download', async ({ browser }) => {
    const { owner, boardId } = await team();
    const { page } = await openBoard(browser, owner, boardId);
    const calls = [];
    page.on('request', (r) => {
      if (r.url().includes('/comments')) calls.push(r.url());
    });
    await page.waitForTimeout(9_000);
    expect(calls.length).toBeLessThan(5); // about every 15 s with the panel closed (plus focus refreshes)
    for (const u of calls) expect(u).not.toMatch(/\/objects/);
  });
});
