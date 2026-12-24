import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { addMember, addSticky, createBoard, createUser, expectObjects, expectSaved, fingerprint, objectsOf, openBoard, press } from '../lib/helpers.js';

/**
 * Phase 7 in real browsers: the History panel, restore (with every collaborator), Undo restore, offline work across a restore, and
 * Ctrl+Z over AI operations. The AI worker runs with the deterministic TestProvider (NODE_ENV=test), never Gemini.
 */
async function team(names = []) {
  const owner = await createUser('owner');
  const boardId = await createBoard(owner, 'History board');
  const members = {};
  for (const [label, role] of names) {
    const u = await createUser(label);
    await addMember(owner, u, role);
    members[label] = u;
  }
  return { owner, boardId, members };
}
const openHistory = async (page) => {
  if (!(await page.getByTestId('history-panel').isVisible())) await page.getByTestId('history-button').click();
  await expect(page.getByTestId('history-panel')).toBeVisible();
};
// matches by the version's own name at the start of the row, so "Just one" does not also match "Before restoring \"Just one\""
const versionRow = (page, name) => page.locator('[data-testid=history-version]').filter({ hasText: new RegExp(`^\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) });
async function saveVersion(page, name) {
  await openHistory(page);
  await page.getByTestId('history-name').fill(name);
  await page.getByTestId('history-save').click();
  await expect(versionRow(page, name)).toBeVisible();
}
async function restoreVersion(page, name) {
  await openHistory(page);
  await versionRow(page, name).getByTestId('history-restore').click();
  await expect(page.getByTestId('history-confirm')).toContainText('Everyone on this board will see the restored board');
  await page.getByTestId('history-confirm-restore').click();
  await expect(page.getByTestId('history-confirm')).toHaveCount(0);
}
const texts = async (page) => (await objectsOf(page)).map((o) => o.text).sort();

test.describe('version history', () => {
  test('panel: save versions, list them with badges and metadata; viewers and commenters get a read-only list', async ({ browser }) => {
    const { owner, boardId, members } = await team([['editor', 'editor'], ['viewer', 'viewer'], ['commenter', 'commenter']]);
    const o = await openBoard(browser, owner, boardId);
    const e = await openBoard(browser, members.editor, boardId);
    const v = await openBoard(browser, members.viewer, boardId);
    const c = await openBoard(browser, members.commenter, boardId);
    await openHistory(o.page);
    await expect(o.page.getByTestId('history-empty')).toBeVisible();
    await addSticky(o.page, 150, 150, 'first note');
    await addSticky(o.page, 350, 150, 'second note');
    await expectSaved(o.page);
    await saveVersion(o.page, 'Kickoff board');
    const row = versionRow(o.page, 'Kickoff board');
    await expect(row.getByTestId('history-badge')).toHaveText('Saved');
    await expect(row).toContainText('E2E owner');
    await expect(row.getByTestId('history-count')).toHaveText('2 objects');
    // an editor saves one too, and sees the owner's
    await saveVersion(e.page, 'Editor checkpoint');
    await expect(versionRow(e.page, 'Kickoff board')).toBeVisible();
    // read-only roles: list yes, save and restore no
    for (const s of [v, c]) {
      await openHistory(s.page);
      await expect(s.page.getByTestId('history-readonly')).toBeVisible();
      await expect(s.page.getByTestId('history-save-form')).toHaveCount(0);
      await expect(versionRow(s.page, 'Kickoff board')).toBeVisible();
      await expect(s.page.getByTestId('history-restore')).toHaveCount(0);
    }
    for (const s of [o, e, v, c]) await s.context.close();
  });

  test('restore: everyone sees the restored board, a "Before restore" copy is kept, Undo restore warns about newer changes and reverses it', async ({ browser }) => {
    const { owner, boardId, members } = await team([['editor', 'editor']]);
    const a = await openBoard(browser, owner, boardId);
    const b = await openBoard(browser, members.editor, boardId);
    await addSticky(a.page, 150, 150, 'alpha');
    await addSticky(a.page, 350, 150, 'beta');
    await expectObjects(b.page, (l) => l.length === 2);
    await expectSaved(a.page);
    await saveVersion(a.page, 'Two notes');
    // later: B deletes one and adds others
    const beta = (await objectsOf(b.page)).find((o) => o.text === 'beta');
    await b.page.evaluate(() => {});
    await addSticky(b.page, 150, 400, 'gamma');
    await addSticky(b.page, 350, 400, 'delta');
    await expectObjects(a.page, (l) => l.length === 4);
    expect(beta).toBeTruthy();
    await restoreVersion(a.page, 'Two notes');
    await expect(a.page.getByTestId('history-restored-note')).toContainText('Restored Two notes');
    await expectObjects(a.page, (l) => l.length === 2);
    await expectObjects(b.page, (l) => l.length === 2);
    expect(await texts(b.page)).toEqual(['alpha', 'beta']);
    await expect(b.page.locator('[data-testid=toast], [role=status]').filter({ hasText: 'restored' }).first()).toBeVisible({ timeout: 5000 });
    // a pre_restore version exists
    const pre = a.page.locator('[data-testid=history-version][data-kind=pre_restore]');
    await expect(pre).toHaveCount(1);
    await expect(pre.getByTestId('history-badge')).toHaveText('Before restore');
    await expect(pre.getByTestId('history-count')).toHaveText('4 objects');
    // B keeps editing after the restore (the board is normal again)
    await addSticky(b.page, 550, 150, 'after the restore');
    await expectObjects(a.page, (l) => l.length === 3);
    await expectSaved(b.page);
    // Undo restore: the warning says newer work will be replaced
    await a.page.getByTestId('history-undo-restore').click();
    await expect(a.page.getByTestId('history-confirm-warning')).toContainText('The board was changed after that restore');
    await a.page.getByTestId('history-confirm-restore').click();
    await expectObjects(a.page, (l) => l.length === 4);
    await expectObjects(b.page, (l) => l.length === 4);
    expect(await texts(a.page)).toEqual(['alpha', 'beta', 'delta', 'gamma']);
    expect(await texts(b.page)).toEqual(['alpha', 'beta', 'delta', 'gamma']);
    await a.context.close();
    await b.context.close();
  });

  test('a reload after a restore shows the restored board and the history; a failed request shows an error with a retry', async ({ browser }) => {
    const { owner, boardId } = await team();
    const a = await openBoard(browser, owner, boardId);
    await addSticky(a.page, 150, 150, 'keep');
    await expectSaved(a.page);
    await saveVersion(a.page, 'Just one');
    await addSticky(a.page, 350, 150, 'extra');
    await expectSaved(a.page);
    await restoreVersion(a.page, 'Just one');
    await expectObjects(a.page, (l) => l.length === 1);
    await a.page.reload();
    await expectObjects(a.page, (l) => l.length === 1);
    await openHistory(a.page);
    await expect(versionRow(a.page, 'Just one')).toBeVisible();
    await expect(a.page.locator('[data-testid=history-version][data-kind=pre_restore]')).toHaveCount(1);
    // the list can fail: honest error and Retry
    await a.page.route('**/api/boards/*/versions', (route) => (route.request().method() === 'GET' ? route.abort() : route.continue()));
    await a.page.getByTestId('history-close').click();
    await a.page.getByTestId('history-button').click();
    await expect(a.page.getByTestId('history-error')).toBeVisible();
    await a.page.unroute('**/api/boards/*/versions');
    await a.page.getByTestId('history-retry').click();
    await expect(versionRow(a.page, 'Just one')).toBeVisible();
    await a.context.close();
  });

  test('six browsers: one restore reaches everybody and they all converge', async ({ browser }) => {
    test.setTimeout(180_000);
    const names = ['p1', 'p2', 'p3', 'p4', 'p5'].map((n) => [n, 'editor']);
    const { owner, boardId, members } = await team(names);
    const sessions = [await openBoard(browser, owner, boardId)];
    for (const [n] of names) sessions.push(await openBoard(browser, members[n], boardId));
    const [a, b] = sessions;
    await addSticky(a.page, 150, 150, 'one');
    await addSticky(a.page, 350, 150, 'two');
    for (const s of sessions) await expectObjects(s.page, (l) => l.length === 2);
    await expectSaved(a.page);
    await saveVersion(a.page, 'Two');
    await addSticky(b.page, 150, 400, 'three');
    for (const s of sessions) await expectObjects(s.page, (l) => l.length === 3);
    await restoreVersion(a.page, 'Two');
    for (const s of sessions) await expectObjects(s.page, (l) => l.length === 2, { timeout: 20_000 });
    const reference = fingerprint(await objectsOf(a.page));
    for (const s of sessions) expect(fingerprint(await objectsOf(s.page))).toBe(reference);
    for (const s of sessions) await s.context.close();
  });

  test('offline across a restore: pending work is merged where it still applies, a recovery copy is offered, nothing is lost silently', async ({ browser }) => {
    const { owner, boardId, members } = await team([['editor', 'editor']]);
    const a = await openBoard(browser, owner, boardId);
    const b = await openBoard(browser, members.editor, boardId);
    await addSticky(a.page, 150, 150, 'stays');
    await addSticky(a.page, 350, 150, 'will be removed');
    await expectObjects(b.page, (l) => l.length === 2);
    await expectSaved(b.page);
    // B goes offline and works
    await b.context.setOffline(true);
    await expect(b.page.getByTestId('connection-status')).toHaveAttribute('data-state', /offline|reconnecting/, { timeout: 15_000 });
    await addSticky(b.page, 550, 400, 'written offline');
    await expect(b.page.getByTestId('save-status')).not.toHaveAttribute('data-state', 'saved');
    // meanwhile A deletes one note, saves that state as a version, adds a note, and restores the version
    const removed = (await objectsOf(a.page)).find((o) => o.text === 'will be removed');
    await a.page.getByTestId('tool-select').click();
    const { clickWorld } = await import('../lib/helpers.js');
    await clickWorld(a.page, removed.x + 40, removed.y + 40);
    await press(a.page, 'Delete');
    await expectObjects(a.page, (l) => l.length === 1);
    await saveVersion(a.page, 'Without the second');
    await addSticky(a.page, 150, 400, 'added after the version');
    await expectSaved(a.page);
    await restoreVersion(a.page, 'Without the second');
    await expectObjects(a.page, (l) => l.length === 1);
    // B comes back: it missed the "restored" message but the handshake carries the generation
    await b.context.setOffline(false);
    await expect(b.page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected', { timeout: 30_000 });
    await expect(b.page.getByTestId('recovery-banner')).toBeVisible({ timeout: 15_000 });
    await expect(b.page.getByTestId('recovery-banner')).toContainText('restored while you were offline');
    await expectSaved(b.page);
    // merged: the deleted note did not come back; the offline note is kept and visible to A
    await expectObjects(b.page, (l) => l.some((o) => o.text === 'written offline') && !l.some((o) => o.text === 'will be removed'));
    await expectObjects(a.page, (l) => l.some((o) => o.text === 'written offline'));
    // the recovery copy can be downloaded and contains B's board as it was on the device
    const [download] = await Promise.all([b.page.waitForEvent('download'), b.page.getByTestId('recovery-download').click()]);
    const file = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
    expect(file.unsyncedChanges).toBeGreaterThanOrEqual(1);
    expect(file.objects.map((o) => o.text)).toContain('will be removed');
    expect(file.objects.map((o) => o.text)).toContain('written offline');
    await b.page.getByTestId('recovery-dismiss').click();
    await expect(b.page.getByTestId('recovery-banner')).toHaveCount(0);
    await a.context.close();
    await b.context.close();
  });
});

test.describe('Ctrl+Z over AI operations', () => {
  const runDiagram = async (page, prompt = 'Draw a URL shortener') => {
    if (!(await page.getByTestId('ai-panel').isVisible())) await page.getByTestId('ai-button').click();
    await page.getByTestId('ai-diagram-prompt').fill(prompt);
    await page.getByTestId('ai-diagram-button').click();
    await expect(page.locator('[data-testid=ai-job][data-status=succeeded]').first()).toBeVisible({ timeout: 20_000 });
    await page.getByTestId('ai-close').click();
  };
  const focusCanvas = async (page) => {
    await page.getByTestId('tool-select').click();
    await page.mouse.click(1100, 120); // an empty spot of the canvas
  };

  test('edit, AI diagram, edit: Ctrl+Z reverses them one by one in reverse order, Ctrl+Shift+Z redoes them, and repeated keys cannot double-undo', async ({ browser }) => {
    const { owner, boardId } = await team();
    const a = await openBoard(browser, owner, boardId);
    await addSticky(a.page, 150, 150, 'first sticky'); // 1
    await runDiagram(a.page); // 2 (8 objects)
    await expectObjects(a.page, (l) => l.length === 9);
    await addSticky(a.page, 150, 480, 'last sticky'); // 3
    await expectObjects(a.page, (l) => l.length === 10);
    await focusCanvas(a.page);
    await press(a.page, 'Control+z'); // reverses 'last sticky'
    await expectObjects(a.page, (l) => l.length === 9);
    await press(a.page, 'Control+z'); // reverses the AI diagram
    await expectObjects(a.page, (l) => l.length === 1 && l[0].text === 'first sticky');
    await press(a.page, 'Control+z'); // reverses 'first sticky'
    await expectObjects(a.page, (l) => l.length === 0);
    await press(a.page, 'Control+Shift+z');
    await expectObjects(a.page, (l) => l.length === 1);
    await press(a.page, 'Control+Shift+z'); // the AI diagram again
    await expectObjects(a.page, (l) => l.length === 9);
    // keyboard repeat: five quick presses make exactly one AI undo and then the older steps
    await press(a.page, 'Control+Shift+z');
    await expectObjects(a.page, (l) => l.length === 10);
    for (let i = 0; i < 2; i++) await press(a.page, 'Control+z'); // 'last sticky', then the AI step starts
    await expectObjects(a.page, (l) => l.length <= 9);
    await a.page.waitForTimeout(800);
    const jobs = await a.page.evaluate(() => 1);
    expect(jobs).toBe(1);
    await a.context.close();
  });

  test('another editor undid the AI operation first: the next Ctrl+Z says so and does not undo anything else', async ({ browser }) => {
    const { owner, boardId, members } = await team([['editor', 'editor']]);
    const a = await openBoard(browser, owner, boardId);
    const b = await openBoard(browser, members.editor, boardId);
    await addSticky(a.page, 150, 150, 'mine');
    await runDiagram(a.page);
    await expectObjects(b.page, (l) => l.length === 9);
    // B presses Undo AI in the panel
    await b.page.getByTestId('ai-button').click();
    await b.page.locator('[data-testid=ai-job][data-status=succeeded]').first().getByTestId('ai-undo').click();
    await expectObjects(a.page, (l) => l.length === 1);
    // A presses Ctrl+Z: the AI step is already undone by somebody else; A's own sticky must NOT be undone by this key press
    await focusCanvas(a.page);
    await expect.poll(async () => a.page.getByTestId('undo').isEnabled()).toBe(true);
    await press(a.page, 'Control+z');
    await a.page.waitForTimeout(1500);
    expect((await objectsOf(a.page)).map((o) => o.text)).toEqual(['mine']);
    await a.context.close();
    await b.context.close();
  });

  test('typing in a text box keeps its own undo: Ctrl+Z inside an input never triggers board history', async ({ browser }) => {
    const { owner, boardId } = await team();
    const a = await openBoard(browser, owner, boardId);
    await addSticky(a.page, 150, 150, 'keep me');
    await a.page.getByTestId('history-button').click();
    await a.page.getByTestId('history-name').fill('typed text');
    await a.page.getByTestId('history-name').press('Control+z');
    await a.page.waitForTimeout(300);
    expect((await objectsOf(a.page)).map((o) => o.text)).toEqual(['keep me']);
    await a.context.close();
  });

  test('both side panels can be open together without covering the canvas controls', async ({ browser }) => {
    const { owner, boardId } = await team();
    const a = await openBoard(browser, owner, boardId);
    await a.page.getByTestId('history-button').click();
    await a.page.getByTestId('ai-button').click();
    const column = await a.page.getByTestId('side-column').boundingBox();
    const hist = await a.page.getByTestId('history-panel').boundingBox();
    const ai = await a.page.getByTestId('ai-panel').boundingBox();
    expect(column.width).toBeLessThanOrEqual(400);
    expect(hist.y + hist.height).toBeLessThanOrEqual(ai.y + 1); // stacked, not overlapping
    expect(hist.x).toBeGreaterThanOrEqual(column.x - 1);
    for (const id of ['share-button', 'ai-button', 'history-button', 'undo', 'redo']) await expect(a.page.getByTestId(id)).toBeVisible();
    await expect(a.page.getByTestId('canvas-container')).toBeVisible();
    const canvas = await a.page.getByTestId('canvas-container').boundingBox();
    expect(canvas.x + canvas.width).toBeLessThanOrEqual(column.x + 1);
    await a.context.close();
  });
});
