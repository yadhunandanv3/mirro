import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { createObject } from '@mirro/shared/doc';
import { TestClient, waitUntil } from '../../helpers/realtime.js';
import {
  addMember, addSticky, apiLogin, clickWorld, createBoard, createUser, drawConnector, drawShape, expectObjects, expectSaved, objectById, openBoard, presenceOf, press, worldPoint,
} from '../lib/helpers.js';

/** Real screenshots of the running app for docs/screenshots/phase5/ (cursors, avatars, outlines, frames, 2,000 objects). */
const OUT = path.resolve('docs/screenshots/phase5');
fs.mkdirSync(OUT, { recursive: true });
const shot = (page, name) => page.screenshot({ path: path.join(OUT, name) });
const hover = async (page, x, y) => {
  const p = await worldPoint(page, x, y);
  await page.mouse.move(p.x, p.y, { steps: 5 });
};
async function label(page, id, text) {
  const o = await objectById(page, id);
  await clickWorld(page, o.x + o.w / 2, o.y + o.h / 2, { clickCount: 2 });
  await expect(page.getByTestId('text-editor')).toBeFocused();
  await page.keyboard.type(text);
  await press(page, 'Escape');
  await expect.poll(async () => (await objectById(page, id)).text).toBe(text);
}

test('phase 5 screenshots: presence and frames', async ({ browser }) => {
  test.setTimeout(300_000);
  const owner = await createUser('olivia');
  const editor = await createUser('edgar');
  const third = await createUser('thea');
  await addMember(owner, editor, 'editor');
  await addMember(owner, third, 'editor');
  const boardId = await createBoard(owner, 'Sprint 14 retrospective');
  const a = await openBoard(browser, owner, boardId);
  const b = await openBoard(browser, editor, boardId);
  const c = await openBoard(browser, third, boardId);

  // ---- a sprint retrospective made of three frames -------------------------------------------------------------------
  const cols = [['Went well', 120, ['Shipped on time', 'Great pairing']], ['To improve', 470, ['Flaky offline tests', 'Slow standups']], ['Actions', 820, ['Add retry tests', 'Timebox standups']]];
  for (const [name, x] of cols) {
    const id = await drawShape(a.page, 'frame', { x, y: 110 }, { x: x + 320, y: 590 });
    await expect(a.page.getByTestId('text-editor')).toBeFocused();
    await a.page.keyboard.type(name);
    await press(a.page, 'Enter');
    await expect.poll(async () => (await objectById(a.page, id)).text).toBe(name);
  }
  for (const [, x, notes] of cols) for (const [i, text] of notes.entries()) await addSticky(a.page, x + 160, 260 + i * 200, text);
  await press(a.page, 'Escape');
  await expectSaved(a.page);
  await expectObjects(b.page, (l) => l.length === 9);
  await expectObjects(c.page, (l) => l.length === 9);

  // Edgar selects a note and Thea points at another one; Olivia's own screen shows both, with names
  const notesNow = (await a.page.evaluate(() => window.__mirro.board().objects)).filter((o) => o.type === 'sticky');
  const flaky = notesNow.find((o) => o.text === 'Flaky offline tests');
  await clickWorld(b.page, flaky.x + 90, flaky.y + 90);
  await hover(c.page, 960, 330);
  await hover(b.page, flaky.x + 140, flaky.y + 150);
  await expect.poll(async () => ((await presenceOf(a.page)).cursors.length)).toBe(2);
  await expect.poll(async () => Object.keys((await presenceOf(a.page)).selections).length).toBe(1);
  await a.page.waitForTimeout(500);
  await shot(a.page, '01-multi-user-cursors-avatars-selection.png');
  await a.page.getByTestId('presence-button').click();
  await a.page.waitForTimeout(200);
  await shot(a.page, '02-presence-list-popover.png');
  await a.page.keyboard.press('Escape');
  await a.page.mouse.click(5, 300);
  await shot(b.page, '03-second-browser-edgar.png');
  await shot(c.page, '04-third-browser-thea.png');
  await a.context.close();
  await b.context.close();
  await c.context.close();

  // ---- an architecture diagram made of frames, boxes and connectors ---------------------------------------------------
  const diagramBoard = await createBoard(owner, 'Architecture overview');
  const d = await openBoard(browser, owner, diagramBoard);
  const e = await openBoard(browser, editor, diagramBoard);
  const frames = [['Browser', 120, 330], ['Services', 500, 270], ['Storage', 820, 290]];
  for (const [name, x, w] of frames) {
    const id = await drawShape(d.page, 'frame', { x, y: 110 }, { x: x + w, y: 520 });
    await expect(d.page.getByTestId('text-editor')).toBeFocused();
    await d.page.keyboard.type(name);
    await press(d.page, 'Enter');
    await expect.poll(async () => (await objectById(d.page, id)).text).toBe(name);
  }
  const boxes = [['React canvas', 195, 200], ['Yjs document', 195, 340], ['Realtime service', 545, 200], ['REST API', 545, 340], ['MySQL', 875, 270]];
  const ids = {};
  for (const [name, x, y] of boxes) {
    ids[name] = await drawShape(d.page, 'rect', { x, y }, { x: x + 180, y: y + 70 });
    await label(d.page, ids[name], name);
  }
  await press(d.page, 'Escape');
  await drawConnector(d.page, { x: 285, y: 235 }, { x: 635, y: 235 });
  await drawConnector(d.page, { x: 635, y: 235 }, { x: 965, y: 305 });
  await drawConnector(d.page, { x: 635, y: 375 }, { x: 965, y: 305 });
  await drawConnector(d.page, { x: 285, y: 375 }, { x: 285, y: 235 });
  await press(d.page, 'Escape');
  await expectSaved(d.page);
  await hover(e.page, 700, 450);
  await expect.poll(async () => (await presenceOf(d.page)).cursors.length).toBe(1);
  await d.page.waitForTimeout(500);
  await shot(d.page, '05-frame-architecture-diagram.png');
  await d.context.close();
  await e.context.close();
});

test('phase 5 screenshots: a 2,000-object board', async ({ browser }) => {
  test.setTimeout(300_000);
  const owner = await createUser('olivia2k');
  const boardId = await createBoard(owner, 'Large planning board (2,000 objects)');
  const client = await TestClient.join(process.env.E2E_WS_URL, await apiLogin(owner), boardId);
  const kinds = ['sticky', 'rect', 'ellipse', 'text', 'sticky', 'rect'];
  const topics = ['Login', 'Billing', 'Search', 'Export', 'Alerts', 'Sync', 'Import', 'Reports'];
  for (let start = 0; start < 2000; start += 250) {
    client.doc.transact(() => {
      for (let i = start; i < start + 250; i++) {
        const type = kinds[i % kinds.length];
        createObject(client.doc, { type, x: (i % 50) * 220, y: Math.floor(i / 50) * 220, w: type === 'text' ? 200 : 180, h: type === 'text' ? 40 : type === 'sticky' ? 180 : 100, text: `${topics[i % topics.length]} ${i}`, ...(type === 'sticky' ? { fill: ['#FEF08A', '#BBF7D0', '#BFDBFE', '#FBCFE8'][i % 4] } : {}) });
      }
    });
    await waitUntil(() => client.pendingIds.size === 0, { timeout: 60_000, label: 'seed acknowledged' });
  }
  await client.close();
  const a = await openBoard(browser, owner, boardId);
  await expect.poll(async () => (await a.page.evaluate(() => window.__mirro.quick())).count, { timeout: 30_000 }).toBeGreaterThanOrEqual(2000);
  await a.page.waitForTimeout(800);
  await shot(a.page, '06-2000-objects-normal-view.png');
  await a.page.getByTestId('zoom-fit').click();
  await a.page.waitForTimeout(1200);
  const q = await a.page.evaluate(() => window.__mirro.quick());
  expect(q.count).toBeGreaterThanOrEqual(2000);
  await shot(a.page, '07-2000-objects-zoomed-out-all.png');
  fs.writeFileSync(path.join(OUT, 'README.md'), `# Phase 5 screenshots\n\nTaken by \`tests/e2e/specs/phase5-screenshots.spec.js\` from the running app (headless Edge, software rendering).\n\n| File | Shows |\n|---|---|\n| 01 | Three people on a frame-based sprint retrospective: remote cursors with names, the avatar stack with the online count, and a remote selection outline with the selecting person's name |\n| 02 | The presence list (names, roles, "you") |\n| 03, 04 | The other two browsers of the same session |\n| 05 | A frame-based architecture diagram (frames, boxes, connectors) with a collaborator's cursor |\n| 06 | A 2,000-object board in a normal view (${'$'}{mounted} objects mounted) |\n| 07 | The same board zoomed out to show everything (level of detail: shapes stay distinguishable) |\n\nNo tokens, credentials or invitation links appear in the images.\n`.replace('${mounted}', String(q.mounted)));
  await a.context.close();
});
