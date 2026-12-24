import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { createObject } from '@mirro/shared/doc';
import { TestClient, waitUntil } from '../../helpers/realtime.js';
import { createPool } from '@mirro/shared/db';
import { testDbConfig } from '../../helpers/api.js';
import { apiLogin, boardState, clickWorld, createBoard, createUser, dragHandle, drawShape, signIn, worldPoint } from '../lib/helpers.js';

/**
 * The repeatable performance benchmark (Phase 5). Not part of the normal suite: run with  E2E_BENCH=1 [E2E_BENCH_LABEL=before|after]
 *   E2E_BENCH=1 E2E_BENCH_LABEL=after npm run test:e2e -- benchmark.spec
 * Each board size is seeded once; every measurement is repeated RUNS times in fresh browser contexts; results (every run, the
 * median and the spread) go to docs/perf-<label>.json. Environment: headless Microsoft Edge with SOFTWARE rendering on one machine.
 */
const ENABLED = process.env.E2E_BENCH === '1';
const LABEL = process.env.E2E_BENCH_LABEL ?? 'after';
const RUNS = Number(process.env.E2E_BENCH_RUNS ?? 3);
const COMMENTS = Number(process.env.E2E_BENCH_COMMENTS ?? 0); // Phase 9A: comment threads to seed on each board (0 = none)
const SIZES = (process.env.E2E_BENCH_SIZES ?? '200,1000,2000').split(',').map(Number);

const log = (...a) => process.env.E2E_BENCH_VERBOSE && console.log('[bench]', ...a);
const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const summarize = (values) => ({ median: +median(values).toFixed(1), min: +Math.min(...values).toFixed(1), max: +Math.max(...values).toFixed(1), runs: values.map((v) => +v.toFixed(1)) });

async function seed(owner, boardId, count) {
  const client = await TestClient.join(process.env.E2E_WS_URL, await apiLogin(owner), boardId);
  const kinds = ['sticky', 'rect', 'ellipse', 'text', 'sticky', 'rect'];
  for (let start = 0; start < count; start += 250) {
    client.doc.transact(() => {
      for (let i = start; i < Math.min(count, start + 250); i++) {
        const type = kinds[i % kinds.length];
        createObject(client.doc, { type, x: (i % 50) * 220, y: Math.floor(i / 50) * 220, w: type === 'text' ? 200 : 180, h: type === 'text' ? 40 : type === 'sticky' ? 180 : 100, text: `Item ${i} ${type}`, ...(type === 'sticky' ? { fill: ['#FEF08A', '#BBF7D0', '#BFDBFE', '#FBCFE8'][i % 4] } : {}) });
      }
    });
    await waitUntil(() => client.pendingIds.size === 0, { timeout: 60_000, label: 'seed acknowledged' });
  }
  // a few connectors between neighbours, like a real board
  const ids = [...client.doc.getMap('objects').keys()];
  client.doc.transact(() => {
    for (let i = 0; i + 51 < Math.min(ids.length, 400); i += 7) createObject(client.doc, { type: 'connector', from: { id: ids[i] }, to: { id: ids[i + 1] }, x: 0, y: 0, w: 10, h: 0 });
  });
  await waitUntil(() => client.pendingIds.size === 0, { timeout: 60_000, label: 'connectors acknowledged' });
  await client.close();
}

/** Phase 9A: representative comment threads (about 80 % on objects, 20 % on canvas points, a third with two replies), created through the real API. */
async function seedComments(owner, boardId, count) {
  const token = await apiLogin(owner);
  const api = process.env.E2E_API_URL ?? 'http://localhost:5100';
  const call = async (method, path, body) => {
    const r = await fetch(`${api}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    if (!r.ok) throw new Error(`${method} ${path} ${r.status}`);
    return r.json();
  };
  const { objects } = await call('GET', `/api/boards/${boardId}/objects`);
  const targets = objects.filter((o) => o.type !== 'connector');
  const jobs = Array.from({ length: count }, (_, i) => async () => {
    // the first 40 threads sit on the first screen so the normal view has visible markers; the rest are spread over the whole board
    const t = i < 40 ? targets[i % 15] : targets[(i * 7) % targets.length];
    const root = i % 5 === 4 ? await call('POST', `/api/boards/${boardId}/comments`, { body: `Point comment ${i}`, x: (i % 50) * 220 + 10, y: Math.floor(i / 50) * 220 + 10 }) : await call('POST', `/api/boards/${boardId}/comments`, { body: `Thread ${i} about ${t.id.slice(0, 4)}`, objectId: t.id });
    if (i % 3 === 0) for (const r of ['Agreed.', 'Let us discuss.']) await call('POST', `/api/boards/${boardId}/comments`, { body: r, parentId: root.comment.id });
  });
  for (let i = 0; i < jobs.length; i += 10) await Promise.all(jobs.slice(i, i + 10).map((f) => f()));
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
    perf.po = new PerformanceObserver((l) => (perf.long += l.getEntries().length));
    try {
      perf.po.observe({ entryTypes: ['longtask'] });
    } catch {
      /* unsupported */
    }
    window.__perf = perf;
  });
  await action();
  return page.evaluate(() => {
    const p = window.__perf;
    cancelAnimationFrame(p.raf);
    p.po.disconnect();
    const t = p.t.slice(1).sort((a, b) => a - b);
    const avg = t.reduce((s, v) => s + v, 0) / Math.max(t.length, 1);
    return { avg, p95: t[Math.floor(t.length * 0.95)] ?? 0, frames: t.length, longTasks: p.long };
  });
}

/** Time until `check` is true inside the page, polled every 20 ms from the moment `started` (a performance.now() in node). */
async function until(page, started, expression, timeout = 60_000) {
  const handle = await page.waitForFunction(expression, undefined, { polling: 20, timeout });
  await handle.dispose();
  return Date.now() - started;
}

async function load(page, url, count) {
  const started = Date.now();
  await page.goto(url);
  const synced = await until(page, started, `(() => { const q = window.__mirro?.quick?.(); return Boolean(q) && q.count >= ${count} && q.synced; })()`);
  const painted = await until(page, started, `(() => { const c = document.querySelector('[data-testid=canvas-container] canvas'); if (!c || (window.__mirro.quick().mounted ?? 0) === 0) return false; const ctx = c.getContext('2d'); const d = ctx.getImageData(0, 0, c.width, c.height).data; for (let i = 3; i < d.length; i += 97) if (d[i] > 0) return true; return false; })()`);
  const interactive = await until(page, started, `document.querySelector('[data-testid=save-status]')?.dataset.state === 'saved' && document.querySelector('[data-testid=connection-status]')?.dataset.state === 'connected'`);
  return { documentSyncedMs: synced, firstPaintMs: painted, interactiveMs: interactive };
}

test.describe.configure({ mode: 'serial' });
test.skip(!ENABLED, 'benchmark: set E2E_BENCH=1');
test.setTimeout(30 * 60_000);

const report = { label: LABEL, measuredAt: new Date().toISOString(), environment: 'headless Microsoft Edge, software rendering, one local machine, MySQL, API and realtime on the same machine', runs: RUNS, sizes: {} };

for (const count of SIZES) {
  test(`benchmark ${count} objects (${LABEL})`, async ({ browser }) => {
    const owner = await createUser(`bench${count}`);
    const boardId = await createBoard(owner, `Bench ${count}`);
    await seed(owner, boardId, count);
    log('seeded', count);
    if (COMMENTS) await seedComments(owner, boardId, COMMENTS);
    // Phase 7: E2E_BENCH_COMPACT=1 waits until compaction has produced a snapshot (the realtime service runs with a low
    // REALTIME_ROOM_IDLE_MS and REALTIME_COMPACT_ROWS for this run) and records what MySQL holds for the board.
    let storage = null;
    if (process.env.E2E_BENCH_COMPACT === '1') {
      const pool = createPool({ ...testDbConfig(), poolSize: 1 });
      try {
        const stats = async () => {
          const [[u]] = await pool.query('SELECT COUNT(*) AS rows_, COALESCE(SUM(LENGTH(update_data)), 0) AS bytes FROM board_updates WHERE board_id = ?', [boardId]);
          const [snaps] = await pool.query('SELECT up_to_seq, LENGTH(state) AS bytes FROM board_snapshots WHERE board_id = ? ORDER BY up_to_seq', [boardId]);
          return { updateRows: Number(u.rows_), updateBytes: Number(u.bytes), snapshots: snaps.map((x) => ({ upToSeq: Number(x.up_to_seq), bytes: Number(x.bytes) })) };
        };
        storage = { beforeCompaction: await stats() };
        const started = Date.now();
        for (let i = 0; i < 120; i++) {
          const now = await stats();
          if (now.snapshots.length && now.updateRows < storage.beforeCompaction.updateRows + 5 && Date.now() - started > 6000) {
            storage.afterCompaction = now;
            break;
          }
          await new Promise((r) => setTimeout(r, 1000));
        }
        storage.afterCompaction ??= await stats();
        log('storage', JSON.stringify(storage));
      } finally {
        await pool.end();
      }
    }
    const url = `/board/${boardId}`;
    const rows = [];
    for (let run = 0; run < RUNS; run++) {
      const context = await browser.newContext();
      const page = await context.newPage();
      page.setDefaultTimeout(30_000); // a stuck step must fail, not hang
      await signIn(page, owner);
      log('run', run);
      const cold = await load(page, url, count + (await expectedExtras(count)));
      log('cold', JSON.stringify(cold));
      await page.reload();
      const warm = await load(page, url, count + (await expectedExtras(count)));

      log('warm', JSON.stringify(warm));
      // view A: normal viewport at 100 %, most of the board off-screen
      const a0 = await page.getByTestId('canvas-container').boundingBox();
      const mountedNormal = (await boardState(page)).mountedObjects;
      await page.getByTestId('tool-hand').click();
      const pan = await sample(page, async () => {
        await page.mouse.move(a0.x + 400, a0.y + 300);
        await page.mouse.down();
        for (let i = 1; i <= 90; i++) await page.mouse.move(a0.x + 400 + i * 4, a0.y + 300 + i * 2);
        await page.mouse.up();
      });
      log('pan', JSON.stringify(pan));
      let commentStats = null;
      if (COMMENTS) {
        const markersNormal = await page.evaluate(() => [...document.querySelectorAll('[data-testid=comment-marker]')].filter((e) => e.style.display !== 'none').length);
        let requests = 0;
        const onReq = (r) => r.url().includes('/comments') && requests++;
        await page.getByTestId('comments-button').click();
        await page.getByTestId('comments-panel').waitFor();
        await page.getByTestId('comments-empty').waitFor({ state: 'detached' }).catch(() => {});
        const box = await page.getByTestId('canvas-container').boundingBox();
        await page.getByTestId('tool-hand').click();
        const panPanel = await sample(page, async () => {
          await page.mouse.move(box.x + 300, box.y + 300);
          await page.mouse.down();
          for (let i = 1; i <= 90; i++) await page.mouse.move(box.x + 300 + i * 4, box.y + 300 + i * 2);
          await page.mouse.up();
        });
        // idle with the panel open: several polls must not redraw the canvas (clearRect is called by every Konva layer draw)
        await page.evaluate(() => {
          window.__draws = 0;
          const orig = CanvasRenderingContext2D.prototype.clearRect;
          window.__origClear = orig;
          CanvasRenderingContext2D.prototype.clearRect = function (...a) {
            window.__draws++;
            return orig.apply(this, a);
          };
        });
        await page.waitForTimeout(600);
        const before = await page.evaluate(() => (window.__draws = 0));
        page.on('request', onReq);
        await page.waitForTimeout(13_000); // at least three polls (every 4 s while the panel is open)
        page.off('request', onReq);
        const idleDraws = await page.evaluate(() => {
          const n = window.__draws;
          CanvasRenderingContext2D.prototype.clearRect = window.__origClear;
          return n;
        });
        const threadRows = await page.getByTestId('comment-thread').count();
        commentStats = { markersNormal, panPanelAvg: panPanel.avg, panPanelP95: panPanel.p95, idleSeconds: 13, idleCanvasClears: idleDraws, idlePollRequests: requests, threadsInPanel: threadRows, before };
        await page.getByTestId('comments-button').click();
      }
      await page.getByTestId('tool-select').click();
      await page.getByTestId('zoom-reset').click();
      const vp = (await boardState(page)).viewport;
      const cx = (640 - vp.x) / vp.scale;
      const cy = (330 - vp.y) / vp.scale;
      const probe = await drawShape(page, 'rect', { x: cx - 300, y: cy - 150 }, { x: cx - 160, y: cy - 80 });
      await clickWorld(page, cx - 230, cy - 115);
      const p0 = await worldPoint(page, cx - 230, cy - 115);
      const drag = await sample(page, async () => {
        await page.mouse.move(p0.x, p0.y);
        await page.mouse.down();
        for (let i = 1; i <= 60; i++) await page.mouse.move(p0.x + i * 3, p0.y + i);
        await page.mouse.up();
      });
      log('drag', JSON.stringify(drag));
      const resize = await sample(page, () => dragHandle(page, probe, 'se', 220, 140, { steps: 40 }));

      log('resize', JSON.stringify(resize));
      // view B: zoomed out so that EVERY object is visible
      await page.keyboard.press('Escape');
      await page.getByTestId('zoom-fit').click();
      await page.waitForTimeout(400);
      const state = await boardState(page);
      const mountedAll = state.mountedObjects;
      const markersAll = COMMENTS ? await page.evaluate(() => [...document.querySelectorAll('[data-testid=comment-marker]')].filter((e) => e.style.display !== 'none').length) : 0;
      await page.getByTestId('tool-hand').click();
      const box = await page.getByTestId('canvas-container').boundingBox();
      const panAll = await sample(page, async () => {
        await page.mouse.move(box.x + 500, box.y + 300);
        await page.mouse.down();
        for (let i = 1; i <= 90; i++) await page.mouse.move(box.x + 500 + i * 2, box.y + 300 + i);
        await page.mouse.up();
      });
      const zoomAll = await sample(page, async () => {
        await page.mouse.move(box.x + 500, box.y + 300);
        for (let i = 0; i < 30; i++) await page.mouse.wheel(0, i < 15 ? -40 : 40);
      });
      const heap = await page.evaluate(() => (performance.memory ? performance.memory.usedJSHeapSize / 1048576 : null));
      rows.push({ commentStats, markersAll, cold, warm, mountedNormal, mountedAll, total: state.objects.length, pan, drag, resize, panAll, zoomAll, heap });
      await context.close();
    }
    const pick = (f) => rows.map(f);
    report.sizes[count] = {
      objects: count,
      coldLoad: { documentSyncedMs: summarize(pick((r) => r.cold.documentSyncedMs)), firstPaintMs: summarize(pick((r) => r.cold.firstPaintMs)), interactiveMs: summarize(pick((r) => r.cold.interactiveMs)) },
      warmLoad: { documentSyncedMs: summarize(pick((r) => r.warm.documentSyncedMs)), firstPaintMs: summarize(pick((r) => r.warm.firstPaintMs)), interactiveMs: summarize(pick((r) => r.warm.interactiveMs)) },
      normalViewport: { mountedObjects: pick((r) => r.mountedNormal), totalObjects: rows[0].total, panAvgMs: summarize(pick((r) => r.pan.avg)), panP95Ms: summarize(pick((r) => r.pan.p95)), dragAvgMs: summarize(pick((r) => r.drag.avg)), dragP95Ms: summarize(pick((r) => r.drag.p95)), resizeAvgMs: summarize(pick((r) => r.resize.avg)), resizeP95Ms: summarize(pick((r) => r.resize.p95)) },
      zoomedOutAll: { mountedObjects: pick((r) => r.mountedAll), totalObjects: rows[0].total, panAvgMs: summarize(pick((r) => r.panAll.avg)), panP95Ms: summarize(pick((r) => r.panAll.p95)), zoomAvgMs: summarize(pick((r) => r.zoomAll.avg)), zoomP95Ms: summarize(pick((r) => r.zoomAll.p95)) },
      heapMB: summarize(pick((r) => r.heap ?? 0)),
      ...(COMMENTS ? { comments: { threadsSeeded: COMMENTS, markersNormalView: pick((r) => r.commentStats.markersNormal), markersZoomedOut: pick((r) => r.markersAll), panWithPanelOpenAvgMs: summarize(pick((r) => r.commentStats.panPanelAvg)), panWithPanelOpenP95Ms: summarize(pick((r) => r.commentStats.panPanelP95)), idleCanvasClearsIn13s: pick((r) => r.commentStats.idleCanvasClears), idleCommentRequestsIn13s: pick((r) => r.commentStats.idlePollRequests), threadsListed: pick((r) => r.commentStats.threadsInPanel) } } : {}),
      ...(storage ? { storage } : {}),
    };
    fs.mkdirSync('docs', { recursive: true });
    fs.writeFileSync(`docs/perf-${LABEL}.json`, JSON.stringify(report, null, 2));
    console.log(`BENCH ${count} ${JSON.stringify(report.sizes[count].coldLoad.interactiveMs)} pan ${report.sizes[count].normalViewport.panAvgMs.median} all ${report.sizes[count].zoomedOutAll.panAvgMs.median}`);
    expect(report.sizes[count]).toBeTruthy();
  });
}

// the connectors added by seed(): one per 7th of the first 400 objects, counted the same way
async function expectedExtras(count) {
  let n = 0;
  for (let i = 0; i + 51 < Math.min(count, 400); i += 7) n++;
  return n;
}
