import { expect, test } from '@playwright/test';
import { createObject } from '@mirro/shared/doc';
import { TestClient, waitUntil } from '../../helpers/realtime.js';
import { apiLogin, boardState, clickWorld, createBoard, createUser, dragWorld, openBoard, press } from '../lib/helpers.js';

/** Viewport culling on a real 2,000-object board: correctness first (nothing lost, selection kept), then the counts. */
async function seeded(count) {
  const owner = await createUser('culler');
  const boardId = await createBoard(owner, 'Culling board');
  const client = await TestClient.join(process.env.E2E_WS_URL, await apiLogin(owner), boardId);
  const kinds = ['sticky', 'rect', 'ellipse', 'text'];
  for (let s = 0; s < count; s += 250) {
    client.doc.transact(() => {
      for (let i = s; i < Math.min(count, s + 250); i++) {
        const type = kinds[i % 4];
        createObject(client.doc, { type, x: (i % 50) * 220 - 2000, y: Math.floor(i / 50) * 220 - 1000, w: 180, h: type === 'text' ? 40 : 100, text: `N${i}` });
      }
    });
    await waitUntil(() => client.pendingIds.size === 0, { timeout: 60_000, label: 'seed acknowledged' });
  }
  await client.close();
  return { owner, boardId };
}
const quick = (page) => page.evaluate(() => window.__mirro.quick());

test('34. 2,000 objects: only the visible ones are mounted, nothing is lost, selection and fit-to-content work', async ({ browser }) => {
  test.setTimeout(240_000);
  const { owner, boardId } = await seeded(2000);
  const started = Date.now();
  const { context, page } = await openBoard(browser, owner, boardId);
  await expect.poll(async () => (await quick(page)).count, { timeout: 30_000 }).toBe(2000);
  const loadMs = Date.now() - started;
  console.log(`CULLING load incl. sign-in and navigation: ${loadMs} ms`);
  expect((await quick(page)).synced).toBe(true);
  // normal view: a small part is mounted, all of it is in the document
  const first = await quick(page);
  expect(first.mounted).toBeGreaterThan(0);
  expect(first.mounted).toBeLessThan(400);
  expect(first.count).toBe(2000);
  // select something, pan far away: the selected object stays mounted, the objects of the new area appear
  const st = await boardState(page);
  const cx = (640 - st.viewport.x) / st.viewport.scale;
  const cy = (400 - st.viewport.y) / st.viewport.scale;
  const before = st.objects.filter((o) => o.type === 'rect').sort((p, q) => Math.hypot(p.x + p.w / 2 - cx, p.y + p.h / 2 - cy) - Math.hypot(q.x + q.w / 2 - cx, q.y + q.h / 2 - cy))[0];
  await clickWorld(page, before.x + 20, before.y + 20);
  await expect.poll(async () => (await boardState(page)).selectedIds).toEqual([before.id]);
  await page.keyboard.down('Space'); // pan with space + drag: the tool and the selection stay
  await dragWorld(page, { x: 600, y: 500 }, { x: 100, y: 100 }, { steps: 12 });
  await page.keyboard.up('Space');
  await expect.poll(async () => (await boardState(page)).selectedIds).toEqual([before.id]);
  const moved = await quick(page);
  expect(moved.mounted).toBeLessThan(500);
  expect(moved.count).toBe(2000);
  // Delete the selected object although it is outside the view: culling must not block editing
  await press(page, 'Delete');
  await expect.poll(async () => (await quick(page)).count).toBe(1999);
  await press(page, 'Control+z');
  await expect.poll(async () => (await quick(page)).count).toBe(2000);
  // fit to content: everything is mounted again, in a level-of-detail rendering
  await page.getByTestId('zoom-fit').click();
  await expect.poll(async () => (await quick(page)).mounted, { timeout: 10_000 }).toBeGreaterThanOrEqual(2000);
  const fit = (await boardState(page)).viewport;
  expect(fit.scale).toBeLessThan(0.35);
  // zoom back into a small area: culled again
  await page.getByTestId('zoom-reset').click();
  await expect.poll(async () => (await quick(page)).mounted, { timeout: 10_000 }).toBeLessThan(500);
  await context.close();
});
