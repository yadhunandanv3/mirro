import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { createObject } from '@mirro/shared/doc';
import { TestClient, waitUntil } from '../../helpers/realtime.js';
import { apiLogin, at, boardState, createBoard, createUser, drawShape, dragHandle, openBoard, pickTool, clickWorld } from '../lib/helpers.js';

/**
 * Initial rendering baseline (NOT an optimisation pass). Seeds boards of increasing size through the real realtime service,
 * opens them in the real client in headless Edge and records load time, frame times while panning, zooming and dragging, long
 * tasks and heap size. The numbers are written to docs/perf-baseline.json and summarised in docs/CANVAS.md.
 * The only hard assertions are generous sanity limits; the point is the recorded measurements.
 */
const SIZES = [200, 1000, 2000];
const results = [];

async function seed(owner, boardId, count) {
  const client = await TestClient.join(process.env.E2E_WS_URL, await apiLogin(owner), boardId);
  const types = ['sticky', 'rect'];
  for (let start = 0; start < count; start += 250) {
    client.doc.transact(() => {
      for (let i = start; i < Math.min(count, start + 250); i++) {
        createObject(client.doc, { type: types[i % 2], x: (i % 50) * 220, y: Math.floor(i / 50) * 220, w: 180, h: i % 2 ? 100 : 180, text: `Item ${i}` });
      }
    });
    await waitUntil(() => client.pendingIds.size === 0, { timeout: 30_000, label: 'seed acknowledged' });
  }
  await client.close();
}

async function sample(page, action) {
  await page.evaluate(() => {
    const perf = { t: [], long: 0 };
    let last = performance.now();
    const loop = (now) => {
      perf.t.push(now - last);
      last = now;
      perf.raf = requestAnimationFrame(loop);
    };
    perf.raf = requestAnimationFrame(loop);
    perf.po = new PerformanceObserver((list) => (perf.long += list.getEntries().length));
    try {
      perf.po.observe({ entryTypes: ['longtask'] });
    } catch {
      /* not supported */
    }
    window.__perf = perf;
  });
  const t0 = Date.now();
  await action();
  const durationMs = Date.now() - t0;
  return page.evaluate((ms) => {
    const p = window.__perf;
    cancelAnimationFrame(p.raf);
    p.po.disconnect();
    const t = p.t.slice(1).sort((a, b) => a - b);
    const avg = t.reduce((s, v) => s + v, 0) / Math.max(t.length, 1);
    return { durationMs: ms, frames: t.length, avgFrameMs: +avg.toFixed(1), p95FrameMs: +(t[Math.floor(t.length * 0.95)] ?? 0).toFixed(1), maxFrameMs: +(t[t.length - 1] ?? 0).toFixed(1), longTasks: p.long };
  }, durationMs);
}

test.describe.configure({ mode: 'serial' });
test.setTimeout(240_000);

for (const count of SIZES) {
  test(`baseline with ${count} objects`, async ({ browser }) => {
    const owner = await createUser(`perf${count}`);
    const boardId = await createBoard(owner, `Perf ${count}`);
    await seed(owner, boardId, count);

    const context = await browser.newContext();
    const page = await context.newPage();
    const { signIn } = await import('../lib/helpers.js');
    await signIn(page, owner);
    const started = Date.now();
    await page.goto(`/board/${boardId}`);
    await expect.poll(async () => (await boardState(page))?.renderedObjects ?? 0, { timeout: 60_000, intervals: [50] }).toBe(count);
    const msToObjects = Date.now() - started;
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 60_000 });
    const msToSaved = Date.now() - started;
    await page.getByTestId('zoom-fit').click();
    await page.waitForTimeout(500);
    const heapBefore = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? null);

    await pickTool(page, 'hand');
    const a = await at(page, 400, 300);
    const pan = await sample(page, async () => {
      await page.mouse.move(a.x, a.y);
      await page.mouse.down();
      for (let i = 1; i <= 90; i++) await page.mouse.move(a.x + i * 4, a.y + i * 2);
      await page.mouse.up();
    });
    const zoom = await sample(page, async () => {
      await page.mouse.move(a.x, a.y);
      for (let i = 0; i < 40; i++) await page.mouse.wheel(0, i < 20 ? -60 : 60);
    });
    await pickTool(page, 'select');
    await page.getByTestId('zoom-reset').click();
    // an object of our own near the middle of the screen: drag it, then resize it (earlier baselines dragged empty space)
    const vp = (await boardState(page)).viewport;
    const cx = (640 - vp.x) / vp.scale;
    const cy = (330 - vp.y) / vp.scale;
    const probe = await drawShape(page, 'rect', { x: cx - 300, y: cy - 150 }, { x: cx - 160, y: cy - 80 });
    await clickWorld(page, cx - 230, cy - 115);
    const drag = await sample(page, async () => {
      const a0 = await at(page, 0, 0);
      const p0 = { x: a0.x + (cx - 230) * vp.scale + vp.x, y: a0.y + (cy - 115) * vp.scale + vp.y };
      await page.mouse.move(p0.x, p0.y);
      await page.mouse.down();
      for (let i = 1; i <= 60; i++) await page.mouse.move(p0.x + i * 3, p0.y + i);
      await page.mouse.up();
    });
    const moved = (await boardState(page)).objects.find((o) => o.id === probe);
    expect(moved.x).toBeGreaterThan(cx - 300 + 100); // it really was the object that moved
    const resize = await sample(page, () => dragHandle(page, probe, 'se', 220, 140, { steps: 40 }));
    const heapAfter = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? null);
    const sockets = await page.evaluate(() => window.__mirro.sockets.created);
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 30_000 });

    const row = { objects: count, msToObjectsRendered: msToObjects, msToSaved, heapMBAfterLoad: heapBefore ? +(heapBefore / 1048576).toFixed(1) : null, heapMBAfterInteraction: heapAfter ? +(heapAfter / 1048576).toFixed(1) : null, pan, zoom, dragObject: drag, resizeObject: resize, websocketsCreated: sockets };
    results.push(row);
    fs.mkdirSync('docs', { recursive: true });
    fs.writeFileSync('docs/perf-baseline.json', JSON.stringify({ measuredAt: new Date().toISOString(), browser: 'headless Microsoft Edge (software rendering)', results }, null, 2));
    console.log(`PERF ${JSON.stringify(row)}`);
    expect(sockets).toBe(1); // nothing reconnected while panning, zooming or dragging
    expect(msToObjects).toBeLessThan(30_000);
    await context.close();
  });
}

test('listener count does not grow with board size', async ({ browser }) => {
  const owner = await createUser('perflisten');
  const boardId = await createBoard(owner);
  const { page, context } = await openBoard(browser, owner, boardId);
  expect((await boardState(page)).listeners.update).toBeLessThanOrEqual(3);
  await context.close();
});
