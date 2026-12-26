import { expect, test } from '@playwright/test';
import { API, addMember, addSticky, apiLogin, createBoard, createUser, expectObjects, expectSaved, objectsOf, openBoard, removeWorkspaceMember, signIn } from '../lib/helpers.js';

/**
 * Phase 9K.1 (production QA failure P23): when an owner removes a member, the member's open board must stop offering editing,
 * reading new content and writing, whichever channel notices first. The server is the authority; these tests also prove the effects.
 */
async function team() {
  const owner = await createUser('revowner');
  const editor = await createUser('reveditor');
  await addMember(owner, editor, 'editor');
  const boardId = await createBoard(owner, 'Revocation board');
  const ownBoard = await createBoard(editor, 'The editor own board');
  return { owner, editor, boardId, ownBoard };
}

test.describe('revoking a member who has the board open', () => {
  test('removing the member: no new content, no accepted writes, a blocked page, reload and reconnect stay denied, other boards unaffected', async ({ browser }) => {
    const { owner, editor, boardId, ownBoard } = await team();
    const o = await openBoard(browser, owner, boardId);
    const e = await openBoard(browser, editor, boardId);
    await addSticky(o.page, 300, 200, 'before removal');
    await expectObjects(e.page, (l) => l.some((x) => x.text === 'before removal'));
    const removedAt = Date.now();
    await removeWorkspaceMember(owner, editor);
    // the realtime service closes the member's connection; the page is blocked
    await expect(e.page.getByTestId('board-blocked')).toBeVisible({ timeout: 20_000 });
    const latency = Date.now() - removedAt;
    expect(latency, 'revocation took a few seconds at most').toBeLessThan(20_000);
    // new owner content never reaches the removed member
    await addSticky(o.page, 600, 300, 'after removal');
    await expectSaved(o.page);
    await e.page.waitForTimeout(1500);
    expect((await objectsOf(e.page)).some((x) => x.text === 'after removal')).toBe(false);
    // the removed member cannot write or read (server side), whatever the page shows
    const token = await apiLogin(editor);
    const call = (method, path, body) => fetch(`${API}${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    expect((await call('POST', `/api/boards/${boardId}/objects`, { type: 'sticky', x: 1, y: 1, w: 100, h: 100, text: 'write by removed member' })).status).toBe(403);
    expect((await call('GET', `/api/boards/${boardId}/objects`)).status).toBe(403);
    expect((await call('GET', `/api/boards/${boardId}/comments`)).status).toBe(403);
    // reload stays denied
    await e.page.reload();
    await expect(e.page.getByTestId('board-blocked').or(e.page.getByText(/no longer have access|not found|don.t have access/i)).first()).toBeVisible({ timeout: 20_000 });
    // access that was never revoked is unaffected: the editor's own board still opens
    await e.page.goto(`/board/${ownBoard}`);
    await expect(e.page.getByTestId('canvas-container')).toBeVisible();
    await expect(e.page.getByTestId('board-blocked')).toHaveCount(0);
    expect((await o.page.evaluate(() => 1)) === 1 && (await objectsOf(o.page)).every((x) => x.text !== 'write by removed member')).toBe(true);
    await e.context.close();
    await o.context.close();
  });

  test('the page is blocked even when the realtime connection never reaches the board (only the REST side notices)', async ({ browser }) => {
    const { owner, editor, boardId } = await team();
    const o = await openBoard(browser, owner, boardId);
    const context = await browser.newContext();
    const page = await context.newPage();
    let blockWs = false;
    const live = new Set();
    await page.routeWebSocket(/\/ws/, (ws) => {
      if (blockWs) { ws.close({ code: 1006, reason: 'simulated network failure' }); return; }
      ws.connectToServer();
      live.add(ws);
      ws.onClose(() => live.delete(ws));
    });
    await signIn(page, editor);
    await page.goto(`/board/${boardId}`);
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
    await page.getByTestId('comments-button').click(); // the open panel polls every 4 s
    // the realtime path fails (as production showed: "Connecting" forever) and the member is removed
    blockWs = true;
    for (const ws of live) ws.close({ code: 1006, reason: 'simulated network failure' });
    await removeWorkspaceMember(owner, editor);
    await expect(page.getByTestId('board-blocked')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('board-blocked')).toHaveAttribute('data-reason', 'forbidden');
    await expect(page.getByTestId('tool-sticky')).toHaveCount(0);
    await context.close();
    await o.context.close();
  });

  test('an answer about a revoked board never blocks a different board opened afterwards in the same page', async ({ browser }) => {
    const { owner, editor, boardId, ownBoard } = await team();
    const context = await browser.newContext();
    const page = await context.newPage();
    await signIn(page, editor);
    await page.goto(`/board/${boardId}`);
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
    await page.getByTestId('comments-button').click();
    await removeWorkspaceMember(owner, editor);
    await expect(page.getByTestId('board-blocked')).toBeVisible({ timeout: 30_000 }); // board A: access really gone
    // an in-page (single page app) move to the editor's own board; any blocked screen that appears from now on is a bug
    await page.evaluate(() => {
      window.__blockedSeen = false; window.__goneOnce = false;
      // board A's own screen may still be in the page for a moment after the move; a blocked screen that appears AGAIN afterwards is the bug
      new MutationObserver(() => {
        if (!window.__movedToB) return;
        const present = Boolean(document.querySelector('[data-testid="board-blocked"]'));
        if (!present) window.__goneOnce = true; else if (window.__goneOnce) window.__blockedSeen = true;
      }).observe(document.body, { childList: true, subtree: true, attributes: true });
    });
    await page.evaluate((id) => { window.__movedToB = true; history.pushState({}, '', `/board/${id}`); window.dispatchEvent(new PopStateEvent('popstate')); }, ownBoard);
    await expect(page.getByTestId('canvas-container')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected', { timeout: 20_000 });
    await page.waitForTimeout(5000); // longer than the slow comments poll interval would need for a late answer to arrive
    expect(await page.evaluate(() => window.__blockedSeen), 'the other board was never shown as blocked').toBe(false);
    await expect(page.getByTestId('board-blocked')).toHaveCount(0);
    await context.close();
    void owner;
  });
});
