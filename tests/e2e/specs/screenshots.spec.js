import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { addMember, addRect, addSticky, clickCanvas, createBoard, createUser, expectObjects, expectSaved, openBoard } from '../lib/helpers.js';

/** Captures the real UI for docs/screenshots/. Every image is a screenshot of the running application, never a mock-up. */
const OUT = path.resolve('docs/screenshots');
fs.mkdirSync(OUT, { recursive: true });
const shot = (page, name, options = {}) => page.screenshot({ path: path.join(OUT, name), ...options });

test('screenshots: collaboration, read-only, offline, reconnected', async ({ browser }) => {
  test.setTimeout(180_000);
  const owner = await createUser('olivia');
  const editor = await createUser('edgar');
  const viewer = await createUser('violet');
  const boardId = await createBoard(owner, 'Product launch retro');
  await addMember(owner, editor, 'editor');
  await addMember(owner, viewer, 'viewer');

  const a = await openBoard(browser, owner, boardId);
  const b = await openBoard(browser, editor, boardId);

  await addSticky(a.page, 260, 200, 'What went well?\n- shipped on time\n- great demo');
  await addSticky(b.page, 520, 160, 'What to improve?\n- clearer owners\n- fewer meetings');
  await addRect(a.page, { x: 820, y: 170 }, { x: 1040, y: 270 });
  await clickCanvas(a.page, 930, 220, { clickCount: 2 });
  await a.page.keyboard.type('Action items');
  await a.page.keyboard.press('Escape');
  await addSticky(a.page, 400, 470, 'Next release:\nDecember 15');
  await addRect(b.page, { x: 700, y: 400 }, { x: 900, y: 500 });
  await expectObjects(a.page, (l) => l.length === 5);
  await expectObjects(b.page, (l) => l.length === 5);
  await expectSaved(a.page);
  await expectSaved(b.page);
  await clickCanvas(a.page, 300, 260); // select one object for the outline
  await a.page.waitForTimeout(400);

  // 1 and 2: the collaborative board, sticky notes and rectangles
  await shot(a.page, '01-collaborative-board.png');
  const box = await a.page.getByTestId('canvas-container').boundingBox();
  await shot(a.page, '02-sticky-notes-and-rectangles.png', { clip: { x: box.x + 60, y: box.y + 60, width: 1000, height: 520 } });

  // 3: two browsers showing the same objects, side by side
  const pa = await a.page.screenshot();
  const pb = await b.page.screenshot();
  const composite = await browser.newPage({ viewport: { width: 2580, height: 740 } });
  await composite.setContent(
    `<body style="margin:0;background:#0f172a;display:flex;gap:20px;padding:10px;font-family:system-ui;color:#e2e8f0">
       <figure style="margin:0"><figcaption style="padding:4px 0">Browser A: Olivia (owner)</figcaption><img style="width:1260px;border-radius:8px" src="data:image/png;base64,${pa.toString('base64')}"></figure>
       <figure style="margin:0"><figcaption style="padding:4px 0">Browser B: Edgar (editor)</figcaption><img style="width:1260px;border-radius:8px" src="data:image/png;base64,${pb.toString('base64')}"></figure>
     </body>`,
  );
  await composite.screenshot({ path: path.join(OUT, '03-two-browsers-synchronized.png') });
  await composite.close();

  // 4: a viewer sees everything and has no editing tools
  const v = await openBoard(browser, viewer, boardId);
  await expectObjects(v.page, (l) => l.length === 5);
  await expect(v.page.getByTestId('save-status')).toHaveAttribute('data-state', 'read-only');
  await shot(v.page, '04-viewer-read-only.png');
  await v.context.close();

  // 5: offline, with local edits
  await a.context.setOffline(true);
  await expect(a.page.getByTestId('connection-status')).toHaveAttribute('data-state', 'offline');
  await addSticky(a.page, 150, 560, 'Written on the plane');
  await expect(a.page.getByTestId('save-status')).toHaveAttribute('data-state', 'offline-saved-locally');
  await a.page.waitForTimeout(300);
  await shot(a.page, '05-offline-mode.png');

  // 6: reconnected and saved, the offline note is now on the other browser too
  await a.context.setOffline(false);
  await expect(a.page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected', { timeout: 30_000 });
  await expectSaved(a.page, 30_000);
  await expectObjects(b.page, (l) => l.length === 6);
  await a.page.waitForTimeout(300);
  await shot(a.page, '06-reconnected-and-saved.png');
  await a.context.close();
  await b.context.close();
});
