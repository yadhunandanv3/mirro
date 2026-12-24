import fs from 'node:fs';
import { test } from '@playwright/test';
import { createObject } from '@mirro/shared/doc';
import { TestClient, waitUntil } from '../../helpers/realtime.js';
import { apiLogin, boardState, createBoard, createUser, signIn } from '../lib/helpers.js';

/**
 * Where does the time go? (Phase 5 profiling; run with E2E_PROFILE=1.) Seeds a 2,000-object board and records
 *   1. the LOAD TIMELINE: requests, WebSocket frames, document synchronised, first paint
 *   2. a CPU PROFILE (Chrome DevTools Profiler, 1 ms sampling) while panning in the normal view and while panning zoomed out,
 *      summed by library: konva, react, yjs, zustand, application code, browser internals.
 * Output: docs/perf-profile-<label>.json
 */
test.skip(process.env.E2E_PROFILE !== '1', 'profile: set E2E_PROFILE=1');
test.setTimeout(10 * 60_000);
const LABEL = process.env.E2E_BENCH_LABEL ?? 'before';
const COUNT = Number(process.env.E2E_PROFILE_SIZE ?? 2000);

const category = (url, fn) => {
  const u = url || '';
  if (/konva/i.test(u)) return 'konva';
  if (/react-dom|react-konva|\/react\//i.test(u)) return 'react';
  if (/\/yjs|lib0|y-protocols|y-indexeddb/i.test(u)) return 'yjs';
  if (/zustand/i.test(u)) return 'zustand';
  if (/\/client\/src\//i.test(u) || /\/shared\/src\//i.test(u)) return 'application';
  if (!u && /^\((program|idle|garbage collector|root)\)$/.test(fn)) return `browser:${fn}`;
  return u ? 'other-library' : 'browser-internal';
};

async function cpuProfile(page, action) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 1000 });
  await cdp.send('Profiler.start');
  await action();
  const { profile } = await cdp.send('Profiler.stop');
  await cdp.detach();
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const self = new Map();
  profile.samples.forEach((id, i) => self.set(id, (self.get(id) ?? 0) + (profile.timeDeltas[i] ?? 0)));
  const cats = {};
  const fns = new Map();
  let total = 0;
  for (const [id, us] of self) {
    const n = byId.get(id);
    const fn = n.callFrame.functionName || '(anonymous)';
    const cat = category(n.callFrame.url, fn);
    cats[cat] = (cats[cat] ?? 0) + us;
    const key = `${cat}: ${fn} ${n.callFrame.url.split('/').slice(-2).join('/')}:${n.callFrame.lineNumber}`;
    fns.set(key, (fns.get(key) ?? 0) + us);
    total += us;
  }
  const ms = (us) => +(us / 1000).toFixed(1);
  return {
    totalMs: ms(total),
    byCategoryMs: Object.fromEntries(Object.entries(cats).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, ms(v)])),
    topFunctionsMs: [...fns].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, v]) => `${ms(v)} ms  ${k}`),
  };
}

test(`profile ${COUNT} objects (${LABEL})`, async ({ browser }) => {
  const owner = await createUser('profile');
  const boardId = await createBoard(owner, 'Profile');
  const client = await TestClient.join(process.env.E2E_WS_URL, await apiLogin(owner), boardId);
  const kinds = ['sticky', 'rect', 'ellipse', 'text', 'sticky', 'rect'];
  for (let s = 0; s < COUNT; s += 250) {
    client.doc.transact(() => {
      for (let i = s; i < Math.min(COUNT, s + 250); i++) {
        const type = kinds[i % 6];
        createObject(client.doc, { type, x: (i % 50) * 220, y: Math.floor(i / 50) * 220, w: 180, h: type === 'sticky' ? 180 : 100, text: `Item ${i} ${type}` });
      }
    });
    await waitUntil(() => client.pendingIds.size === 0, { timeout: 60_000 });
  }
  await client.close();
  if (process.env.E2E_PROFILE_COLD !== '0') await new Promise((r) => setTimeout(r, 70_000)); // let the realtime room unload, so the first load below is a COLD room (rebuilt from MySQL)

  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, owner);
  const events = [];
  const t0 = { v: 0 };
  const mark = (name, extra = '') => events.push({ ms: Date.now() - t0.v, name, extra });
  page.on('response', (r) => {
    const u = new URL(r.url());
    if (/\/api\/(auth\/refresh|boards\/[^/]+$)/.test(u.pathname)) mark(`http ${r.status()} ${u.pathname.replace(/[0-9a-f-]{36}/, ':id')}`);
  });
  page.on('websocket', (ws) => {
    if (!ws.url().includes(':5101')) return;
    mark('websocket created');
    let binary = 0;
    let sent = 0;
    ws.on('framesent', (f) => {
      if (++sent <= 4) mark(`ws sent ${typeof f.payload === 'string' ? f.payload.slice(0, 14).replace(/"token.*/, '') : 'binary'}`, typeof f.payload === 'string' ? '' : `${f.payload.length} B`);
    });
    ws.on('framereceived', (f) => {
      if (typeof f.payload === 'string') mark(`ws ${f.payload.slice(0, 40).replace(/"userId.*/, '')}`);
      else if (++binary <= 3) mark(`ws binary frame ${binary}`, `${(f.payload.length / 1024).toFixed(0)} KB`);
    });
  });
  t0.v = Date.now();
  await page.goto(`/board/${boardId}`);
  mark('goto resolved (load event)');
  await page.waitForFunction(`(() => { const q = window.__mirro?.quick?.(); return Boolean(q) && q.count >= ${COUNT} && q.synced; })()`, undefined, { polling: 10, timeout: 60_000 });
  mark('document synchronised', `${COUNT} objects`);
  await page.waitForFunction("(window.__mirro.quick().mounted ?? 0) > 0", undefined, { polling: 10 });
  mark('objects mounted', `${(await page.evaluate(() => window.__mirro.quick().mounted))} mounted`);
  await page.waitForFunction("document.querySelector('[data-testid=save-status]')?.dataset.state === 'saved'", undefined, { polling: 10 });
  mark('interactive (connected, saved)');
  const nav = await page.evaluate(() => {
    const e = performance.getEntriesByType('resource').filter((r) => /\.(js|css)/.test(r.name)).map((r) => ({ n: r.name.split('/').pop().slice(0, 40), ms: Math.round(r.duration), kb: Math.round((r.transferSize || r.encodedBodySize) / 1024) }));
    return e.sort((a, b) => b.ms - a.ms).slice(0, 6);
  });

  // a second, fresh browser context: CPU profile of the whole LOAD (navigation until the board is interactive)
  const ctx2 = await browser.newContext();
  const page2 = await ctx2.newPage();
  await signIn(page2, owner);
  const loadProfile = await cpuProfile(page2, async () => {
    await page2.goto(`/board/${boardId}`);
    await page2.waitForFunction(`(() => { const q = window.__mirro?.quick?.(); return Boolean(q) && q.count >= ${COUNT} && q.synced && q.mounted > 0; })()`, undefined, { polling: 10, timeout: 60_000 });
  });
  await ctx2.close();

  const box = await page.getByTestId('canvas-container').boundingBox();
  await page.getByTestId('tool-hand').click();
  const panNormal = await cpuProfile(page, async () => {
    await page.mouse.move(box.x + 400, box.y + 300);
    await page.mouse.down();
    for (let i = 1; i <= 90; i++) await page.mouse.move(box.x + 400 + i * 4, box.y + 300 + i * 2);
    await page.mouse.up();
  });
  await page.getByTestId('zoom-fit').click();
  await page.waitForTimeout(500);
  const panAll = await cpuProfile(page, async () => {
    await page.mouse.move(box.x + 500, box.y + 300);
    await page.mouse.down();
    for (let i = 1; i <= 90; i++) await page.mouse.move(box.x + 500 + i * 2, box.y + 300 + i);
    await page.mouse.up();
  });
  const state = await boardState(page);
  const out = { label: LABEL, objects: COUNT, mounted: state.mountedObjects, loadTimeline: events, slowestAssets: nav, loadCpuProfile: loadProfile, panNormalView: panNormal, panZoomedOutAll: panAll };
  fs.writeFileSync(`docs/perf-profile-${LABEL}.json`, JSON.stringify(out, null, 2));
  console.log('PROFILE', JSON.stringify({ timeline: events.map((e) => `${e.ms}ms ${e.name} ${e.extra}`), load: loadProfile.byCategoryMs, loadTop: loadProfile.topFunctionsMs.slice(0, 8), normal: panNormal.byCategoryMs, all: panAll.byCategoryMs }));
  await context.close();
});
