import { expect, test } from '@playwright/test';
import { addMember, addSticky, boardState, createBoard, createUser, expectObjects, objectsOf, openBoard, setWorkspaceRole, signIn } from '../lib/helpers.js';

/**
 * Phase 9K.2: production QA saw offline notes refused after a reconnect: the realtime service answered the browser's first presence frame with
 * `denied: invalid / awareness_foreign_client_id`, and the browser took that as a refusal of ALL its pending document edits (banner "15 edits",
 * notes missing, yet the pill read "Saved"). Cause: the dropped connection was still open on the server (a half-open socket behind the hosting
 * proxy), and it still owned this browser's presence client id. These tests reproduce exactly that with a WebSocket route that closes only the
 * page's side and leaves the server side open.
 */
const connection = (page) => page.getByTestId('connection-status');
const save = (page) => page.getByTestId('save-status');

async function halfOpenEditor(browser, user, boardId) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const gate = { open: true, live: [] };
  await page.routeWebSocket(/\/ws$/, (ws) => {
    if (!gate.open) { ws.close({ code: 1006, reason: 'network down' }); return; }
    ws.connectToServer();
    ws.onClose(() => {}); // when the page drops its side, the SERVER side stays open: a half-open connection
    gate.live.push(ws);
  });
  await signIn(page, user);
  await page.goto(`/board/${boardId}`);
  await expect(connection(page)).toHaveAttribute('data-state', 'connected');
  /** The network goes away without the server noticing; the page cannot reconnect until `restore()`. */
  const drop = async () => { gate.open = false; for (const ws of gate.live.splice(0)) ws.close({ code: 1006, reason: 'network down' }); await expect(connection(page)).not.toHaveAttribute('data-state', 'connected', { timeout: 20_000 }); };
  const restore = () => { gate.open = true; };
  return { context, page, drop, restore };
}

async function pair() {
  const owner = await createUser('rpowner');
  const editor = await createUser('rpeditor');
  await addMember(owner, editor, 'editor');
  return { owner, editor, boardId: await createBoard(owner, 'Reconnect board') };
}

test.describe('reconnecting while the server still holds the dropped connection', () => {
  test('offline notes survive the reconnect: no refusal, no banner, saved only when really saved', async ({ browser }) => {
    const { owner, editor, boardId } = await pair();
    const b = await openBoard(browser, owner, boardId);
    const a = await halfOpenEditor(browser, editor, boardId);
    await addSticky(a.page, 200, 200, 'before the drop');
    await expect(save(a.page)).toHaveAttribute('data-state', 'saved');
    await a.drop();
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await addSticky(a.page, 300 + i * 220, 400, `offline note ${i}`));
    await expect(save(a.page)).toHaveAttribute('data-state', 'offline-saved-locally');
    a.restore();
    await expect(connection(a.page)).toHaveAttribute('data-state', 'connected', { timeout: 30_000 });
    // the truth: every note reaches the server, and only then does the pill say Saved
    await expectObjects(b.page, (l) => ids.every((id) => l.some((x) => x.id === id)), { timeout: 20_000 });
    await expect(save(a.page)).toHaveAttribute('data-state', 'saved', { timeout: 20_000 });
    await expect(a.page.getByTestId('rejected-banner')).toHaveCount(0);
    expect((await boardState(a.page)).status.rejected).toBe(0);
    const all = await objectsOf(b.page);
    expect(new Set(all.map((o) => o.id)).size, 'no duplicates').toBe(all.length);
    expect(all.length).toBe(4);
    await a.context.close();
    await b.context.close();
  });

  test('five rapid half-open interruptions, each creating a note: all arrive once', async ({ browser }) => {
    const { owner, editor, boardId } = await pair();
    const b = await openBoard(browser, owner, boardId);
    const a = await halfOpenEditor(browser, editor, boardId);
    const ids = [];
    for (let i = 0; i < 5; i++) {
      await a.drop();
      ids.push(await addSticky(a.page, 150 + i * 200, 300 + (i % 2) * 220, `rapid ${i}`));
      a.restore();
      await expect(connection(a.page)).toHaveAttribute('data-state', 'connected', { timeout: 30_000 });
    }
    await expectObjects(b.page, (l) => ids.every((id) => l.some((x) => x.id === id)), { timeout: 20_000 });
    await expect(save(a.page)).toHaveAttribute('data-state', 'saved', { timeout: 20_000 });
    await expect(a.page.getByTestId('rejected-banner')).toHaveCount(0);
    expect((await boardState(a.page)).status.rejected).toBe(0);
    expect((await objectsOf(b.page)).length).toBe(5);
    await a.context.close();
    await b.context.close();
  });

  test('a refused presence frame never rejects document edits (the client ignores awareness-scoped refusals)', async ({ browser }) => {
    const { owner, editor, boardId } = await pair();
    const b = await openBoard(browser, owner, boardId);
    const context = await browser.newContext();
    const page = await context.newPage();
    let toPage = null;
    await page.routeWebSocket(/\/ws$/, (ws) => { ws.connectToServer(); toPage = ws; });
    await signIn(page, editor);
    await page.goto(`/board/${boardId}`);
    await expect(connection(page)).toHaveAttribute('data-state', 'connected');
    const id = await addSticky(page, 300, 300, 'typed while a presence refusal arrives');
    toPage.send(JSON.stringify({ t: 'denied', reason: 'invalid', detail: 'awareness_foreign_client_id' }));
    await expectObjects(b.page, (l) => l.some((x) => x.id === id), { timeout: 15_000 });
    await expect(save(page)).toHaveAttribute('data-state', 'saved', { timeout: 15_000 });
    await expect(page.getByTestId('rejected-banner')).toHaveCount(0);
    expect((await boardState(page)).status.rejected).toBe(0);
    await context.close();
    await b.context.close();
  });

  test('ten bounded interruptions with typing, a partner editing meanwhile; "Saved" is never shown while a note is missing from the server', async ({ browser }) => {
    test.setTimeout(150_000);
    const { owner, editor, boardId } = await pair();
    const b = await openBoard(browser, owner, boardId);
    const a = await halfOpenEditor(browser, editor, boardId);
    const made = [];
    let falseSaved = null;
    const watch = async () => { // while A's notes travel, the pill must only say Saved once all of them are on the server
      for (let k = 0; k < 40; k++) {
        const pill = await save(a.page).getAttribute('data-state');
        const onServer = await objectsOf(b.page);
        if (pill === 'saved') { const missing = made.filter((id) => !onServer.some((x) => x.id === id)); if (missing.length) falseSaved = { pill, missing: missing.length }; return; }
        await a.page.waitForTimeout(150);
      }
    };
    for (let i = 0; i < 10; i++) {
      await a.drop();
      made.push(await addSticky(a.page, 120 + (i % 7) * 190, 150 + Math.floor(i / 7) * 220, `ten ${i} typed with several updates`));
      if (i % 3 === 0) await addSticky(b.page, 1250, 120 + i * 60, `partner ${i}`); // another participant edits while A is away
      a.restore();
      await expect(connection(a.page)).toHaveAttribute('data-state', 'connected', { timeout: 30_000 });
      await watch();
    }
    expect(falseSaved, 'the pill never said Saved while a created note was missing from the server').toBeNull();
    await expectObjects(b.page, (l) => made.every((id) => l.some((x) => x.id === id)), { timeout: 20_000 });
    await expect(save(a.page)).toHaveAttribute('data-state', 'saved', { timeout: 20_000 });
    await expect(a.page.getByTestId('rejected-banner')).toHaveCount(0);
    expect((await boardState(a.page)).status.rejected).toBe(0);
    const all = await objectsOf(b.page);
    expect(new Set(all.map((o) => o.id)).size, 'no duplicates').toBe(all.length);
    expect(all.length).toBe(14); // 10 of A + partner notes of rounds 0, 3, 6, 9
    // a refresh keeps everything
    await a.page.reload();
    await expect(connection(a.page)).toHaveAttribute('data-state', 'connected');
    await expectObjects(a.page, (l) => l.length === 14, { timeout: 20_000 });
    await a.context.close();
    await b.context.close();
  });

  test('a genuinely refused change (a demoted editor) is still refused, kept on the device, and the pill does not say Saved', async ({ browser }) => {
    const { owner, editor, boardId } = await pair();
    const o = await openBoard(browser, owner, boardId);
    const a = await openBoard(browser, editor, boardId);
    await a.context.setOffline(true);
    await expect(connection(a.page)).toHaveAttribute('data-state', 'offline');
    await addSticky(a.page, 300, 300, 'typed offline, then demoted');
    await setWorkspaceRole(owner, editor, 'commenter'); // refused for real
    await a.context.setOffline(false);
    await expect(a.page.getByTestId('rejected-banner')).toBeVisible({ timeout: 30_000 });
    await expect(save(a.page)).not.toHaveAttribute('data-state', 'saved');
    expect((await boardState(a.page)).status.rejected).toBeGreaterThanOrEqual(1);
    expect((await objectsOf(o.page)).length).toBe(0); // nothing unauthorised was applied
    await a.context.close();
    await o.context.close();
  });
});
