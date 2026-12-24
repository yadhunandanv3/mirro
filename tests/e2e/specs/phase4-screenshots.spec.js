import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  addMember, addSticky, addText, boardState, clickWorld, createBoard, createUser, drawConnector, drawShape, dragHandle, dragWorld, expectObjects, expectSaved, expectSelected, marquee, objectsOf, openBoard, press, objectById,
} from '../lib/helpers.js';

/** Real screenshots of the running editor for docs/screenshots/phase4/. */
const OUT = path.resolve('docs/screenshots/phase4');
fs.mkdirSync(OUT, { recursive: true });
const shot = (page, name, options = {}) => page.screenshot({ path: path.join(OUT, name), ...options });

async function label(page, id, text) {
  const o = await objectById(page, id);
  await clickWorld(page, o.x + o.w / 2, o.y + o.h / 2, { clickCount: 2 });
  await expect(page.getByTestId('text-editor')).toBeFocused();
  await page.keyboard.type(text);
  await press(page, 'Escape');
  await expect.poll(async () => (await objectById(page, id)).text).toBe(text);
}
async function recolor(page, id, hex) {
  const o = await objectById(page, id);
  await clickWorld(page, o.x + 8, o.y + 8);
  await page.getByTestId('ctx-fill').click();
  await page.getByTestId(`fill-${hex}`).click();
}

test('phase 4 screenshots', async ({ browser }) => {
  test.setTimeout(240_000);
  const owner = await createUser('olivia');
  const editor = await createUser('edgar');
  await addMember(owner, editor, 'editor');
  const boardId = await createBoard(owner, 'Q3 planning workshop');
  const a = await openBoard(browser, owner, boardId);
  const b = await openBoard(browser, editor, boardId);

  // ---- 3: pastel sticky notes ----------------------------------------------------------------------------------------
  const notes = [
    ['Ship the editor', 'FEF08A'],
    ['Write the docs', 'BBF7D0'],
    ['Fix offline sync', 'BFDBFE'],
    ['Plan the demo', 'DDD6FE'],
    ['Collect feedback', 'FBCFE8'],
    ['Book the room', 'FED7AA'],
  ];
  const noteIds = [];
  for (const [i, [text, hex]] of notes.entries()) {
    const id = await addSticky(a.page, 340 + (i % 3) * 210, 230 + Math.floor(i / 3) * 210, text);
    if (hex !== 'FEF08A') await recolor(a.page, id, hex);
    noteIds.push(id);
  }
  await press(a.page, 'Escape');
  await expectSaved(a.page);
  await a.page.waitForTimeout(300);
  await shot(a.page, '03-pastel-sticky-notes.png');

  // ---- 5: contextual toolbar with the colour palette open ------------------------------------------------------------
  await clickWorld(a.page, 560, 250);
  await a.page.getByTestId('ctx-fill').click();
  await a.page.waitForTimeout(200);
  await shot(a.page, '05-contextual-color-toolbar.png');
  await press(a.page, 'Escape');

  // ---- 6: multi-selection ----------------------------------------------------------------------------------------------
  await marquee(a.page, { x: 200, y: 100 }, { x: 1000, y: 560 });
  await expectSelected(a.page, noteIds);
  await a.page.waitForTimeout(200);
  await shot(a.page, '06-multi-selection.png');
  await press(a.page, 'Escape');

  // ---- clear for the object tour ---------------------------------------------------------------------------------------
  await press(a.page, 'Control+a');
  await press(a.page, 'Delete');
  await expectObjects(a.page, (l) => l.length === 0);

  // ---- 2 and 4: every interactive object type, and resize handles ------------------------------------------------------
  const sticky = await addSticky(a.page, 200, 200, 'Sticky note');
  const rect = await drawShape(a.page, 'rect', { x: 380, y: 140 }, { x: 560, y: 240 });
  await label(a.page, rect, 'Rectangle');
  const ell = await drawShape(a.page, 'ellipse', { x: 640, y: 140 }, { x: 820, y: 240 });
  await label(a.page, ell, 'Ellipse');
  const text = await addText(a.page, 120, 360, 'Standalone text');
  const conn = await drawConnector(a.page, { x: 330, y: 400 }, { x: 560, y: 340 });
  void sticky;
  void text;
  void conn;
  await clickWorld(a.page, 470, 190);
  await dragHandle(a.page, rect, 'se', 40, 20);
  await expectSaved(a.page);
  await a.page.waitForTimeout(300);
  await shot(a.page, '02-all-interactive-object-types.png');
  await shot(a.page, '04-resize-handles.png', { clip: { x: 320, y: 90, width: 560, height: 340 } });
  await press(a.page, 'Control+a');
  await press(a.page, 'Delete');

  // ---- 7: a connected architecture diagram -----------------------------------------------------------------------------
  const nodes = {};
  const box = async (key, from, to, text, kind = 'rect', hex = 'FFFFFF') => {
    nodes[key] = await drawShape(a.page, kind, from, to);
    await label(a.page, nodes[key], text);
    if (hex !== 'FFFFFF') {
      await clickWorld(a.page, (from.x + to.x) / 2, (from.y + to.y) / 2);
      await a.page.getByTestId('ctx-fill').click();
      await a.page.getByTestId(`fill-${hex}`).click();
    }
  };
  await box('browser', { x: 110, y: 250 }, { x: 300, y: 340 }, 'Browser (React + Konva)', 'rect', 'BFDBFE');
  await box('api', { x: 450, y: 110 }, { x: 640, y: 200 }, 'Express API', 'rect', 'BBF7D0');
  await box('rt', { x: 450, y: 400 }, { x: 640, y: 490 }, 'Realtime (Yjs)', 'rect', 'DDD6FE');
  await box('db', { x: 820, y: 250 }, { x: 1020, y: 350 }, 'MySQL', 'ellipse', 'FED7AA');
  const centre = async (k) => {
    const o = await objectById(a.page, nodes[k]);
    return { x: o.x + o.w / 2, y: o.y + o.h / 2 };
  };
  for (const [from, to] of [['browser', 'api'], ['browser', 'rt'], ['api', 'rt'], ['rt', 'db'], ['api', 'db']]) {
    const c = await drawConnector(a.page, await centre(from), await centre(to));
    const made = await objectById(a.page, c);
    expect(made.from.id).toBe(nodes[from]);
    expect(made.to.id).toBe(nodes[to]);
  }
  await expectSaved(a.page);
  // moving a box drags its arrows along
  await dragWorld(a.page, { x: 545, y: 190 }, { x: 545, y: 160 });
  await press(a.page, 'Escape');
  await a.page.waitForTimeout(300);
  await shot(a.page, '07-connected-architecture-diagram.png');

  // ---- 8: collaborative undo, seen from both browsers -------------------------------------------------------------------
  await expectObjects(b.page, (l) => l.length === 9);
  const stickyB = await addSticky(b.page, 700, 560, 'B: remember the demo');
  await expectObjects(a.page, (l) => l.some((o) => o.id === stickyB));
  const moved = await objectById(a.page, nodes.rt);
  await dragWorld(a.page, { x: moved.x + 20, y: moved.y + 20 }, { x: moved.x + 220, y: moved.y + 60 }); // A moves the Realtime box
  await expect.poll(async () => (await objectById(b.page, nodes.rt)).x).toBe(moved.x + 200);
  await clickWorld(b.page, 700, 560, { clickCount: 2 });
  await press(b.page, 'Control+a');
  await b.page.keyboard.type('B: demo is at 3pm');
  await press(b.page, 'Escape');
  await expect.poll(async () => (await objectById(a.page, stickyB)).text).toBe('B: demo is at 3pm');
  await press(a.page, 'Control+z'); // A undoes ITS move only
  await expect.poll(async () => (await objectById(a.page, nodes.rt)).x).toBe(moved.x);
  await expect.poll(async () => (await objectById(b.page, nodes.rt)).x).toBe(moved.x);
  expect((await objectById(b.page, stickyB)).text).toBe('B: demo is at 3pm'); // B's work is untouched
  await expectSaved(a.page);
  await expectSaved(b.page);
  await a.page.waitForTimeout(300);
  const pa = await a.page.screenshot();
  const pb = await b.page.screenshot();
  const composite = await browser.newPage({ viewport: { width: 2580, height: 740 } });
  await composite.setContent(
    `<body style="margin:0;background:#0f172a;display:flex;gap:20px;padding:10px;font-family:system-ui;color:#e2e8f0">
       <figure style="margin:0"><figcaption style="padding:4px 0">Browser A (Olivia): moved the Realtime box, then pressed Undo</figcaption><img style="width:1260px;border-radius:8px" src="data:image/png;base64,${pa.toString('base64')}"></figure>
       <figure style="margin:0"><figcaption style="padding:4px 0">Browser B (Edgar): his note and its text are untouched, and the box is back in place</figcaption><img style="width:1260px;border-radius:8px" src="data:image/png;base64,${pb.toString('base64')}"></figure>
     </body>`,
  );
  await composite.screenshot({ path: path.join(OUT, '08-collaborative-undo.png') });
  await composite.close();

  // ---- 1: the toolbar, all seven tools and the undo and redo buttons ---------------------------------------------------
  await press(a.page, 'Escape');
  await shot(a.page, '01-updated-toolbar.png', { clip: { x: 0, y: 0, width: 1280, height: 720 } });
  expect((await objectsOf(a.page)).length).toBe(10);
  expect((await boardState(a.page)).history.undoDepth).toBeGreaterThan(5);
  await a.context.close();
  await b.context.close();
});
