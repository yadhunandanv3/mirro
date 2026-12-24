import { expect, test } from '@playwright/test';
import {
  addMember, addRect, addSticky, boardState, createBoard, createUser, setWorkspaceRole, expectObjects, expectSaved, fingerprint, idbNames, logOutUi, objectById, objectsOf, openBoard, realtime, signIn, socketCount,
} from '../lib/helpers.js';

async function pair() {
  const owner = await createUser('owner');
  const editor = await createUser('editor');
  await addMember(owner, editor, 'editor');
  return { owner, editor, boardId: await createBoard(owner, 'Offline board') };
}

const same = async (...pages) => {
  await expect
    .poll(async () => {
      const prints = await Promise.all(pages.map(async (p) => fingerprint(await objectsOf(p))));
      return prints.every((x) => x === prints[0]) ? 'equal' : 'different';
    }, { timeout: 20_000 })
    .toBe('equal');
};
const connection = (page) => page.getByTestId('connection-status');
const save = (page) => page.getByTestId('save-status');

// These scenarios stop and restart real processes and wait out the reconnect back-off (up to 15 s by design).
test.describe.configure({ timeout: 120_000 });

test.afterEach(async () => {
  // whatever a test did, the realtime service must be running for the next one
  await realtime.start().catch(() => {});
});

test.describe('offline editing and reconnection', () => {
  test('15-17. network loss: the board stays usable, work is saved locally, and merges on reconnect', async ({ browser }) => {
    const { owner, editor, boardId } = await pair();
    const a = await openBoard(browser, owner, boardId);
    const b = await openBoard(browser, editor, boardId);
    const shared = await addSticky(a.page, 300, 200, 'shared note');
    await expectObjects(b.page, (l) => l.some((o) => o.id === shared));
    await expectSaved(a.page);

    // 15. the network disappears
    await a.context.setOffline(true);
    await expect(connection(a.page)).toHaveAttribute('data-state', 'offline');
    await expect(connection(a.page)).toHaveText('Offline');
    await expect(save(a.page)).not.toHaveAttribute('data-state', 'saved');

    // 16. objects can still be created offline; the UI says they are only on this device
    const offlineSticky = await addSticky(a.page, 600, 200, 'made offline');
    const offlineRect = await addRect(a.page, { x: 600, y: 420 }, { x: 760, y: 500 });
    await expect(save(a.page)).toHaveAttribute('data-state', 'offline-saved-locally');
    await expect(save(a.page)).toHaveText('Offline, saved locally');
    expect((await boardState(a.page)).status.pending).toBeGreaterThanOrEqual(2);
    // meanwhile B works online, including on the shared note
    const onlineSticky = await addSticky(b.page, 900, 200, 'made online by B');
    await expectSaved(b.page);
    expect((await objectsOf(b.page)).some((o) => o.id === offlineSticky)).toBe(false); // B cannot see A's offline work yet

    // 17. the network returns: everything merges, nothing is lost or duplicated
    await a.context.setOffline(false);
    await expect(connection(a.page)).toHaveAttribute('data-state', 'connected', { timeout: 20_000 });
    await expectSaved(a.page, 20_000);
    await expectObjects(b.page, (l) => [offlineSticky, offlineRect].every((id) => l.some((o) => o.id === id)));
    await expectObjects(a.page, (l) => l.some((o) => o.id === onlineSticky));
    await same(a.page, b.page);
    expect((await objectsOf(a.page)).length).toBe(4);
    expect((await boardState(a.page)).status.pending).toBe(0);
    expect((await socketCount(a.page)).open).toBe(1);

    // it really is in the database: a brand-new browser profile sees all four objects
    const fresh = await openBoard(browser, owner, boardId);
    await expectObjects(fresh.page, (l) => l.length === 4);
    for (const x of [a, b, fresh]) await x.context.close();
  });

  test('18. a page reload with unsent offline edits keeps them, and they upload when the realtime service is back', async ({ browser }) => {
    const { owner, editor, boardId } = await pair();
    const a = await openBoard(browser, owner, boardId);
    await addSticky(a.page, 200, 200, 'before the outage');
    await expectSaved(a.page);

    // Dependency note: this is a reload while the realtime service is unreachable but the app server (page shell + API) is
    // reachable. A full OFFLINE app launch would additionally need a service worker for the page shell and a cached identity,
    // which are outside Phase 2B (docs/CANVAS.md).
    expect((await realtime.stop()).stopped).toBe(true);
    await expect(connection(a.page)).not.toHaveAttribute('data-state', 'connected', { timeout: 10_000 });
    const offlineId = await addSticky(a.page, 500, 200, 'typed during the outage');
    const rectId = await addRect(a.page, { x: 500, y: 400 }, { x: 640, y: 470 });
    await expect(save(a.page)).toHaveAttribute('data-state', 'offline-saved-locally');

    await a.page.reload();
    await expect(a.page.getByTestId('canvas-container')).toBeVisible();
    await expectObjects(a.page, (l) => [offlineId, rectId].every((id) => l.some((o) => o.id === id))); // restored from this browser's IndexedDB
    await expect(save(a.page)).toHaveAttribute('data-state', 'offline-saved-locally');
    expect((await boardState(a.page)).status.pending).toBeGreaterThanOrEqual(2); // the outbox survived the reload

    expect((await realtime.start()).running).toBe(true);
    await expect(connection(a.page)).toHaveAttribute('data-state', 'connected', { timeout: 30_000 });
    await expectSaved(a.page, 30_000);
    expect((await objectsOf(a.page)).length).toBe(3); // each exactly once

    const other = await openBoard(browser, editor, boardId);
    await expectObjects(other.page, (l) => l.length === 3 && l.some((o) => o.id === offlineId && o.text === 'typed during the outage'));
    await a.context.close();
    await other.context.close();
  });

  test('19. the realtime service restarts (a hard crash): clients reconnect on their own and keep converging', async ({ browser }) => {
    const { owner, editor, boardId } = await pair();
    const a = await openBoard(browser, owner, boardId);
    const b = await openBoard(browser, editor, boardId);
    const first = await addSticky(a.page, 300, 200, 'before restart');
    await expectObjects(b.page, (l) => l.some((o) => o.id === first));
    await expectSaved(a.page);

    await realtime.stop();
    await expect(connection(a.page)).toHaveAttribute('data-state', /reconnecting|offline/, { timeout: 10_000 });
    const during = await addRect(a.page, { x: 600, y: 300 }, { x: 760, y: 380 }); // made while the server is down
    await realtime.start();

    await expect(connection(a.page)).toHaveAttribute('data-state', 'connected', { timeout: 30_000 });
    await expect(connection(b.page)).toHaveAttribute('data-state', 'connected', { timeout: 30_000 });
    await expectObjects(b.page, (l) => l.some((o) => o.id === during));
    await expectSaved(a.page, 30_000);
    // after the restart the room is rebuilt from MySQL: old data intact, new edits flow both ways
    const after = await addSticky(b.page, 900, 200, 'after restart');
    await expectObjects(a.page, (l) => l.some((o) => o.id === after));
    await same(a.page, b.page);
    expect(await objectById(a.page, first)).toMatchObject({ text: 'before restart' });
    expect((await socketCount(a.page)).open).toBe(1); // no duplicate connections after reconnecting
    expect((await socketCount(a.page)).urls.length).toBeLessThan(30); // bounded back-off, no reconnect storm
    await a.context.close();
    await b.context.close();
  });
});

test.describe('permission revoked while offline', () => {
  test('offline edits of a demoted user are not sent, are kept and explained, and the board shows the authorised content', async ({ browser }) => {
    const { owner, editor, boardId } = await pair();
    const a = await openBoard(browser, editor, boardId);
    const o = await openBoard(browser, owner, boardId);
    const existing = await addSticky(o.page, 300, 200, 'owner content');
    await expectObjects(a.page, (l) => l.some((x) => x.id === existing));

    await a.context.setOffline(true);
    await expect(connection(a.page)).toHaveAttribute('data-state', 'offline');
    const lost = await addSticky(a.page, 700, 300, 'typed offline, then demoted');
    await expect(save(a.page)).toHaveAttribute('data-state', 'offline-saved-locally');

    await setWorkspaceRole(owner, editor, 'viewer'); // while the editor is away
    await a.context.setOffline(false);

    await expect(a.page.getByTestId('rejected-banner')).toBeVisible({ timeout: 30_000 });
    await expect(a.page.getByTestId('rejected-banner')).toContainText('could not be saved');
    await expect(a.page.getByTestId('role-badge')).toHaveText('Viewer');
    await expect(connection(a.page)).toHaveAttribute('data-state', 'connected', { timeout: 30_000 });
    await expect(save(a.page)).toHaveAttribute('data-state', 'read-only');
    await expectObjects(a.page, (l) => l.length === 1 && l[0].id === existing); // reconciled with the server
    expect((await objectsOf(o.page)).some((x) => x.id === lost)).toBe(false); // nothing unauthorised was applied
    expect((await boardState(a.page)).status.rejected).toBeGreaterThanOrEqual(1); // one entry per keystroke-sized edit
    await expect(a.page.getByTestId('tool-sticky')).toHaveCount(0);

    await a.page.getByRole('button', { name: 'Dismiss' }).click();
    await expect(a.page.getByTestId('rejected-banner')).toHaveCount(0);
    expect((await objectsOf(a.page)).length).toBe(1);
    await a.context.close();
    await o.context.close();
  });
});

test.describe('logout and cache isolation', () => {
  test('20. logging out removes the cached board, another user never sees it, and unsynced work stays private and is restored', async ({ browser }) => {
    const alice = await createUser('alice');
    const bob = await createUser('bob');
    const boardId = await createBoard(alice, 'Alice board');
    await addMember(alice, bob, 'viewer');
    const secretBoard = await createBoard(alice, 'Alice private board'); // bob is a workspace member, so make a board only Alice can open via a separate workspace
    void secretBoard;

    const context = await browser.newContext();
    const page = await context.newPage();
    await signIn(page, alice);
    await page.goto(`/board/${boardId}`);
    await expect(connection(page)).toHaveAttribute('data-state', 'connected');
    const id = await addSticky(page, 300, 200, 'alice only for now');
    await expectSaved(page);
    expect((await idbNames(page)).some((n) => n.startsWith(`mirro:doc:${alice.id}:`))).toBe(true);

    // clean logout (everything synced): Alice's cached board is deleted from this device
    await logOutUi(page);
    await expect.poll(async () => (await idbNames(page)).filter((n) => n.startsWith(`mirro:doc:${alice.id}:`)).length, { timeout: 10_000 }).toBe(0);

    // Bob signs in on the same browser: he sees the server's content only, from his own scope
    await signIn(page, bob);
    await page.goto(`/board/${boardId}`);
    await expect(connection(page)).toHaveAttribute('data-state', 'connected');
    await expectObjects(page, (l) => l.some((o) => o.id === id));
    const names = await idbNames(page);
    expect(names.some((n) => n.includes(alice.id))).toBe(false);
    expect(names.some((n) => n.startsWith(`mirro:doc:${bob.id}:`))).toBe(true);
    await logOutUi(page);

    // Alice works while realtime is down, then logs out: unsynced work is NOT thrown away, and Bob cannot see it
    await realtime.stop();
    await signIn(page, alice);
    await page.goto(`/board/${boardId}`);
    await expect(page.getByTestId('canvas-container')).toBeVisible();
    const secret = await addSticky(page, 600, 300, 'unsynced secret');
    await expect(save(page)).toHaveAttribute('data-state', 'offline-saved-locally');
    await logOutUi(page);
    expect((await idbNames(page)).some((n) => n.startsWith(`mirro:doc:${alice.id}:${boardId}`))).toBe(true); // kept because it holds unsynced changes

    await signIn(page, bob);
    await page.goto(`/board/${boardId}`);
    await expect(page.getByTestId('canvas-container')).toBeVisible();
    await page.waitForTimeout(800);
    expect((await objectsOf(page)).some((o) => o.id === secret)).toBe(false); // Bob never sees Alice's local cache
    await logOutUi(page);

    // realtime returns; Alice signs in again and her unsynced work is restored and uploaded
    await realtime.start();
    await signIn(page, alice);
    await page.goto(`/board/${boardId}`);
    await expectObjects(page, (l) => l.some((o) => o.id === secret && o.text === 'unsynced secret'));
    await expect(connection(page)).toHaveAttribute('data-state', 'connected', { timeout: 30_000 });
    await expectSaved(page, 30_000);
    const check = await openBoard(browser, bob, boardId);
    await expectObjects(check.page, (l) => l.some((o) => o.id === secret));
    await check.context.close();
    await context.close();
  });
});
