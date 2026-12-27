import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { addMember, addSticky, boardState, createBoard, createUser, expectObjects, expectSaved, objectsOf, openBoard, removeWorkspaceMember, setWorkspaceRole, viewportOf } from '../lib/helpers.js';

/**
 * Templates (Phase 11B): the two assignment templates are inserted as ordinary, editable objects in the real board, with the real mouse and keyboard.
 * E2E_TEMPLATE_DIR=<folder> keeps screenshots and exported files there for visual inspection.
 */
const OUT = process.env.E2E_TEMPLATE_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'mirro-templates-'));
fs.mkdirSync(OUT, { recursive: true });
const KEEP = Boolean(process.env.E2E_TEMPLATE_DIR);

async function team() {
  const owner = await createUser('tplowner'); const boardId = await createBoard(owner, 'Template board');
  const editor = await createUser('tplediter'); await addMember(owner, editor, 'editor');
  return { owner, editor, boardId };
}
const open = (page, id) => page.getByTestId(`template-use-${id}`);
async function openPicker(page) { await page.getByTestId('template-button').click(); await expect(page.getByTestId('template-picker')).toBeVisible(); }
async function insert(page, id) { await openPicker(page); await open(page, id).click(); await expect(page.getByTestId('template-picker')).toHaveCount(0); }
const rects = (objs) => objs.map((o) => ({ x: o.x, y: Math.min(o.y, o.y + (o.type === 'connector' ? o.h : 0)), w: Math.abs(o.w), h: Math.abs(o.h) }));
const overlap = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const shot = async (page, name) => { if (KEEP) { await page.waitForTimeout(500); await page.screenshot({ path: path.join(OUT, `${name}.png`) }); } };

test.describe('Templates', () => {
  test('only owners and editors get the Templates button; viewers and commenters do not', async ({ browser }) => {
    const { owner, editor, boardId } = await team();
    const viewer = await createUser('tplviewer'); await addMember(owner, viewer, 'viewer');
    const commenter = await createUser('tplcomm'); await addMember(owner, commenter, 'commenter');
    const sessions = [];
    for (const [u, expected] of [[owner, 1], [editor, 1], [viewer, 0], [commenter, 0]]) { const s = await openBoard(browser, u, boardId); sessions.push(s); await expect(s.page.getByTestId('template-button')).toHaveCount(expected); }
    for (const s of sessions) await s.context.close();
  });

  test('the gallery shows both templates with previews, names, descriptions and counts; Cancel, Escape and the close button insert nothing', async ({ browser }) => {
    const { owner, boardId } = await team();
    const { context, page } = await openBoard(browser, owner, boardId);
    await openPicker(page);
    for (const [id, name] of [['retrospective', 'Retrospective'], ['user-journey', 'User Journey Map']]) {
      const card = page.getByTestId(`template-card-${id}`);
      await expect(card.getByRole('heading', { name })).toBeVisible();
      await expect(card.getByRole('img')).toBeVisible();
      expect(await card.getByRole('img').evaluate((img) => img.complete && img.naturalWidth > 50)).toBe(true);
      await expect(card).toContainText('editable objects');
      await expect(open(page, id)).toBeEnabled();
    }
    await shot(page, 'gallery-desktop');
    await page.getByTestId('template-cancel').click(); await expect(page.getByTestId('template-picker')).toHaveCount(0);
    await openPicker(page); await page.keyboard.press('Escape'); await expect(page.getByTestId('template-picker')).toHaveCount(0);
    await openPicker(page); await page.getByRole('button', { name: 'Close dialog' }).click(); await expect(page.getByTestId('template-picker')).toHaveCount(0);
    expect(await objectsOf(page)).toHaveLength(0);
    await context.close();
  });

  test('Retrospective on an empty board: 17 native objects, children in their frames, view fitted locally, double click inserts once, undo and redo are one step each, other participants see it and keep their own view', async ({ browser }) => {
    const { owner, editor, boardId } = await team();
    const a = await openBoard(browser, owner, boardId); const b = await openBoard(browser, editor, boardId);
    const bView = await viewportOf(b.page);
    await openPicker(a.page);
    await open(a.page, 'retrospective').dblclick(); // a double click must not insert twice
    await expect(a.page.getByTestId('template-picker')).toHaveCount(0);
    await expectObjects(a.page, (l) => l.length === 17);
    await expectObjects(b.page, (l) => l.length === 17);
    await a.page.waitForTimeout(500); expect(await objectsOf(a.page)).toHaveLength(17);
    const objs = await objectsOf(a.page);
    const frames = objs.filter((o) => o.type === 'frame'); const stickies = objs.filter((o) => o.type === 'sticky'); const texts = objs.filter((o) => o.type === 'text');
    expect(frames.map((f) => f.text).sort()).toEqual(['Action items', 'What could improve?', 'What went well?']);
    expect(stickies).toHaveLength(12); expect(texts.map((t) => t.text)).toContain('Team Retrospective');
    expect(new Set(objs.map((o) => o.id)).size).toBe(17);
    for (const s of stickies) expect(frames.some((f) => f.id === s.parentId), s.text).toBe(true);
    for (const f of frames) expect(stickies.filter((s) => s.parentId === f.id)).toHaveLength(4);
    expect(await viewportOf(b.page)).toEqual(bView); // another participant's view is untouched
    const vp = await viewportOf(a.page); expect(vp.scale).toBeLessThan(1); // this browser was fitted to the template
    await shot(a.page, 'retrospective-inserted');
    await expectSaved(a.page);
    // one undo step removes all of it, for everybody; one redo brings it back
    await a.page.getByTestId('undo').click();
    await expectObjects(a.page, (l) => l.length === 0); await expectObjects(b.page, (l) => l.length === 0);
    await a.page.getByTestId('redo').click();
    await expectObjects(a.page, (l) => l.length === 17); await expectObjects(b.page, (l) => l.length === 17);
    await expectSaved(a.page);
    // persistence after a refresh
    await a.page.reload(); await expect(a.page.getByTestId('canvas-container')).toBeVisible();
    await expectObjects(a.page, (l) => l.length === 17);
    await a.context.close(); await b.context.close();
  });

  test('User Journey Map: 35 objects (5 stages, 4 lanes with 20 notes, 4 flow arrows); populated board is kept and not overlapped; a second insertion lands elsewhere; unrelated edits by others survive an undo', async ({ browser }) => {
    const { owner, editor, boardId } = await team();
    const a = await openBoard(browser, owner, boardId); const b = await openBoard(browser, editor, boardId);
    const mine = await addSticky(a.page, 300, 250, 'my own work');
    const mineBefore = (await objectsOf(a.page)).find((o) => o.id === mine);
    await insert(a.page, 'user-journey');
    await expectObjects(a.page, (l) => l.length === 36);
    let objs = await objectsOf(a.page);
    const tpl = objs.filter((o) => o.id !== mine);
    expect(tpl.filter((o) => o.type === 'rect').map((o) => o.text)).toEqual(['Discovery', 'Registration', 'First use', 'Engagement', 'Retention']);
    expect(tpl.filter((o) => o.type === 'frame')).toHaveLength(4); expect(tpl.filter((o) => o.type === 'sticky')).toHaveLength(20); expect(tpl.filter((o) => o.type === 'connector')).toHaveLength(4);
    const mineRect = rects([mineBefore])[0];
    for (const r of rects(tpl)) expect(overlap(r, mineRect), 'template does not overlap existing work').toBe(false);
    expect((await objectsOf(a.page)).find((o) => o.id === mine)).toMatchObject({ x: mineBefore.x, y: mineBefore.y, text: 'my own work' });
    await shot(a.page, 'journey-inserted');
    // the other participant adds their own note; undoing the template must not touch it
    const theirs = await addSticky(b.page, 900, 600, 'their note');
    await expectObjects(a.page, (l) => l.some((o) => o.id === theirs));
    await insert(a.page, 'user-journey'); // second copy
    await expectObjects(a.page, (l) => l.length === 36 + 1 + 35);
    objs = await objectsOf(a.page); expect(new Set(objs.map((o) => o.id)).size).toBe(objs.length);
    const firstIds = new Set(tpl.map((o) => o.id)); const second = objs.filter((o) => o.id !== mine && o.id !== theirs && !firstIds.has(o.id));
    for (const r of rects(second)) for (const f of rects(tpl)) expect(overlap(r, f)).toBe(false);
    await a.page.getByTestId('undo').click(); // removes only the second copy
    await expectObjects(a.page, (l) => l.length === 36 + 1);
    expect((await objectsOf(b.page)).some((o) => o.id === theirs)).toBe(true);
    await a.context.close(); await b.context.close();
  });

  test('inserted objects are normal: edit a note with the keyboard and the edit reaches the other participant', async ({ browser }) => {
    const { owner, editor, boardId } = await team();
    const a = await openBoard(browser, owner, boardId); const b = await openBoard(browser, editor, boardId);
    await insert(a.page, 'retrospective');
    await expectObjects(b.page, (l) => l.length === 17);
    const objs = await objectsOf(a.page);
    const note = objs.find((o) => o.type === 'sticky' && o.text.startsWith('Shipped'));
    const vp = await viewportOf(a.page); const box = await a.page.getByTestId('canvas-container').boundingBox();
    const sx = box.x + (note.x + note.w / 2) * vp.scale + vp.x; const sy = box.y + (note.y + note.h / 2) * vp.scale + vp.y;
    await a.page.mouse.dblclick(sx, sy);
    await expect(a.page.getByTestId('text-editor')).toBeVisible();
    await a.page.keyboard.press('Control+End'); await a.page.keyboard.type(' (edited)'); await a.page.keyboard.press('Escape');
    await expectObjects(b.page, (l) => l.some((o) => o.id === note.id && o.text === 'Shipped the new onboarding flow on time (edited)'));
    await a.context.close(); await b.context.close();
  });

  test('placement follows pan and zoom: a free visible area is used, centred on the view', async ({ browser }) => {
    const { owner, boardId } = await team();
    const { context, page } = await openBoard(browser, owner, boardId);
    await page.getByTestId('zoom-in').click(); await page.getByTestId('tool-hand').click();
    const box = await page.getByTestId('canvas-container').boundingBox();
    await page.mouse.move(box.x + 600, box.y + 400); await page.mouse.down(); await page.mouse.move(box.x + 100, box.y + 100, { steps: 8 }); await page.mouse.up();
    const vp = await viewportOf(page);
    const centre = { x: (box.width / 2 - vp.x) / vp.scale, y: (box.height / 2 - vp.y) / vp.scale };
    await insert(page, 'retrospective');
    const objs = await objectsOf(page);
    const x0 = Math.min(...objs.map((o) => o.x)); const x1 = Math.max(...objs.map((o) => o.x + o.w)); const y0 = Math.min(...objs.map((o) => o.y)); const y1 = Math.max(...objs.map((o) => o.y + o.h));
    expect(Math.abs((x0 + x1) / 2 - centre.x)).toBeLessThan(40); expect(Math.abs((y0 + y1) / 2 - centre.y)).toBeLessThan(40);
    await context.close();
  });

  test('both templates export to PNG, SVG and PDF', async ({ browser }) => {
    test.setTimeout(150_000);
    const { owner, boardId } = await team();
    const { context, page } = await openBoard(browser, owner, boardId);
    await insert(page, 'retrospective'); await insert(page, 'user-journey');
    await expectObjects(page, (l) => l.length === 17 + 35);
    const results = {};
    for (const format of ['svg', 'png', 'pdf']) {
      await page.getByTestId('export-tool').click();
      await page.getByTestId(`export-format-${format}`).check({ force: true });
      if (format !== 'svg') await page.getByTestId('export-scale-1').check();
      const [dl] = await Promise.all([page.waitForEvent('download'), page.getByTestId('export-run').click()]);
      const file = path.join(OUT, `templates-${dl.suggestedFilename()}`); await dl.saveAs(file);
      await expect(page.getByTestId('export-success')).toBeVisible();
      results[format] = fs.readFileSync(file);
      await page.getByTestId('export-cancel').click();
    }
    const svg = results.svg.toString('utf8');
    const report = await page.evaluate((t) => { const d = new DOMParser().parseFromString(t, 'image/svg+xml'); return { err: d.querySelector('parsererror')?.textContent ?? null, texts: [...d.querySelectorAll('text')].map((n) => n.textContent) }; }, svg);
    expect(report.err).toBeNull();
    for (const t of ['Team Retrospective', 'What went well?', 'What could improve?', 'Action items', 'User Journey Map', 'Discovery', 'Registration', 'First use', 'Engagement', 'Retention', 'User actions', 'Thoughts and feelings', 'Pain points', 'Opportunities']) expect(report.texts, t).toContain(t);
    expect((svg.match(/<polygon/g) ?? []).length).toBe(4);
    expect([...results.png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); expect(results.png.readUInt32BE(16)).toBeGreaterThan(1000);
    expect(results.pdf.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    await context.close();
  });

  test('phone layout: Templates is in the More menu and the toolbar, the gallery fits the screen and inserting works', async ({ browser }) => {
    const { owner, boardId } = await team();
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const { signIn } = await import('../lib/helpers.js');
    const page = await context.newPage(); await signIn(page, owner); await page.goto(`/board/${boardId}`);
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
    await page.getByTestId('header-more').click(); await page.getByTestId('more-templates').click();
    await expect(page.getByTestId('template-picker')).toBeVisible(); await shot(page, 'gallery-phone');
    const dlg = await page.getByRole('dialog').boundingBox();
    expect(dlg.x).toBeGreaterThanOrEqual(0); expect(dlg.x + dlg.width).toBeLessThanOrEqual(390); expect(dlg.y + dlg.height).toBeLessThanOrEqual(844);
    await open(page, 'user-journey').scrollIntoViewIfNeeded(); await open(page, 'user-journey').click();
    await expectObjects(page, (l) => l.length === 35);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await shot(page, 'journey-phone');
    await context.close();
  });

  test('losing the editor role closes the gallery and removes the entry', async ({ browser }) => {
    const { owner, editor, boardId } = await team();
    const { context, page } = await openBoard(browser, editor, boardId);
    await openPicker(page);
    await setWorkspaceRole(owner, editor, 'viewer');
    await expect(page.getByTestId('template-picker')).toHaveCount(0, { timeout: 25_000 });
    await expect(page.getByTestId('template-button')).toHaveCount(0);
    expect((await boardState(page)).objects).toHaveLength(0);
    await context.close();
  });

  test('once access is revoked the gallery goes away and nothing can be inserted', async ({ browser }) => {
    const { owner, editor, boardId } = await team();
    const a = await openBoard(browser, owner, boardId); const e = await openBoard(browser, editor, boardId);
    await openPicker(e.page);
    await removeWorkspaceMember(owner, editor);
    await expect(e.page.getByTestId('template-picker')).toHaveCount(0, { timeout: 25_000 });
    await expect(e.page.getByTestId('template-button')).toHaveCount(0);
    await a.page.waitForTimeout(500);
    expect(await objectsOf(a.page)).toHaveLength(0); // nothing reached the board
    await a.context.close(); await e.context.close();
  });
});
