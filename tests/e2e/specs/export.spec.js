import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { addMember, boardState, clickWorld, createBoard, createUser, newEvalSession, objectsOf, openBoard, openEvalBoard, removeWorkspaceMember, rest, viewportOf } from '../lib/helpers.js';

/**
 * Export (Phase 11A): PNG, SVG and PDF made in the browser. Real downloads are captured and their BYTES are checked (signatures, sizes, structure) and,
 * for PNG and PDF, decoded in the browser and sampled pixel by pixel against the objects' known colours and positions.
 * E2E_EXPORT_DIR=<folder> keeps the downloaded files there (for visual inspection); otherwise they go to a temporary folder.
 */
const OUT = process.env.E2E_EXPORT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'mirro-export-'));
fs.mkdirSync(OUT, { recursive: true });

const mk = async (session, body) => { const r = await rest(session.owner_token, 'POST', `/api/boards/${session.board_id}/objects`, body); if (r.status !== 200) throw new Error(`create ${body.type}: ${r.status}`); return r.body.id; };

/** A synthetic board: negative coordinates, a frame with a child, every object type, a connector, multiline Unicode and markup text, and one note far outside the first view. */
async function sampleBoard() {
  const s = await newEvalSession();
  const frame = await mk(s, { type: 'frame', x: -400, y: -300, w: 520, h: 340, text: 'Plan ✓ <&> "Q"' });
  const a = await mk(s, { type: 'sticky', x: -380, y: -260, w: 180, h: 150, fill: '#FEF08A', text: 'Zażółć gęślą 日本語\nsecond line <b>x</b> & "q"', parentId: frame });
  const r = await mk(s, { type: 'rect', x: 200, y: -250, w: 160, h: 90, fill: '#DBEAFE', stroke: '#1D4ED8', text: 'Rectangle' });
  await mk(s, { type: 'ellipse', x: 200, y: -100, w: 160, h: 100, fill: '#FCE7F3', text: 'Round' });
  await mk(s, { type: 'text', x: -380, y: 120, w: 320, h: 40, text: 'Free text, free spirit' });
  await mk(s, { type: 'sticky', x: 3000, y: 2000, w: 180, h: 150, fill: '#BBF7D0', text: 'far away' });
  await mk(s, { type: 'connector', x: 0, y: 0, w: 10, h: 10, from: { id: a }, to: { id: r } });
  return { s, ids: { frame, a, r } };
}

async function openExport(page, { format = 'png', scope = 'board', scale } = {}) {
  await page.getByTestId('export-tool').click();
  await expect(page.getByTestId('export-dialog')).toBeVisible();
  await page.getByTestId(`export-format-${format}`).check({ force: true });
  await page.getByTestId(scope === 'selection' ? 'export-scope-selection' : 'export-scope-board').check();
  if (scale && format !== 'svg') await page.getByTestId(`export-scale-${scale}`).check();
}
async function download(page, name) {
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByTestId('export-run').click()]);
  const file = path.join(OUT, `${name}-${dl.suggestedFilename()}`);
  await dl.saveAs(file);
  await expect(page.getByTestId('export-success')).toBeVisible();
  return { file, bytes: fs.readFileSync(file), filename: dl.suggestedFilename() };
}
const pngSize = (b) => ({ w: b.readUInt32BE(16), h: b.readUInt32BE(20) });
const viewBoxOf = (svg) => { const m = /viewBox="([-\d.]+) ([-\d.]+) ([\d.]+) ([\d.]+)"/.exec(svg); return { x: +m[1], y: +m[2], w: +m[3], h: +m[4] }; };
const decode = (page, bytes, mime) => page.evaluate(async ({ b64, mime }) => {
  const img = new Image(); img.src = `data:${mime};base64,${b64}`; await img.decode();
  const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight; const g = c.getContext('2d'); g.drawImage(img, 0, 0);
  window.__px = (x, y) => [...g.getImageData(Math.round(x), Math.round(y), 1, 1).data];
  window.__nonWhite = () => { const d = g.getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] < 240 || d[i + 1] < 240 || d[i + 2] < 240) n++; return n; };
  return { w: img.naturalWidth, h: img.naturalHeight };
}, { b64: bytes.toString('base64'), mime });
const near = (px, rgb, tol = 6) => rgb.every((v, i) => Math.abs(px[i] - v) <= tol);

test.describe('Export', () => {
  test('PNG: a real download, valid signature, correct proportions, objects outside the view and at negative coordinates drawn in their colours; the board is not changed', async ({ browser }) => {
    const { s } = await sampleBoard();
    const { context, page } = await openEvalBoard(browser, s);
    if (process.env.E2E_EXPORT_DIR) { await page.getByTestId('zoom-fit').click(); await page.waitForTimeout(500); await page.getByTestId('canvas-container').screenshot({ path: path.join(OUT, 'canvas-fit-for-comparison.png') }); await page.getByTestId('export-tool').click(); await page.waitForTimeout(300); await page.screenshot({ path: path.join(OUT, 'dialog-desktop.png') }); await page.getByTestId('export-cancel').click(); await page.getByTestId('zoom-reset').click().catch(() => {}); }
    const before = { vp: await viewportOf(page), objs: JSON.stringify(await objectsOf(page)), undo: await page.getByTestId('undo').isDisabled() };
    await openExport(page, { format: 'svg' });
    const svgFile = await download(page, 'ref'); // the same bounds, to map world coordinates to image pixels
    const vb = viewBoxOf(svgFile.bytes.toString('utf8'));
    await page.getByTestId('export-cancel').click();
    await openExport(page, { format: 'png', scale: 1 });
    const png = await download(page, 'board');
    expect(png.filename).toMatch(/^.+-\d{4}-\d{2}-\d{2}\.png$/);
    expect([...png.bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(png.bytes.subarray(-12).toString('latin1')).toContain('IEND');
    const { w, h } = pngSize(png.bytes);
    expect(Math.abs(w / h - vb.w / vb.h)).toBeLessThan(0.01);
    expect(w).toBeGreaterThan(3000); // the far note at (3000, 2000) is part of the picture
    await page.getByTestId('export-cancel').click();
    const verify = await context.newPage();
    await verify.goto('about:blank');
    const dims = await decode(verify, png.bytes, 'image/png');
    expect(dims).toEqual({ w, h });
    const k = w / vb.w;
    const px = (wx, wy) => verify.evaluate(([x, y]) => window.__px(x, y), [(wx - vb.x) * k, (wy - vb.y) * k]);
    expect(near(await px(-380 + 150, -260 + 130), [254, 240, 138])).toBe(true); // sticky inside the frame, negative coordinates
    expect(near(await px(3000 + 150, 2000 + 130), [187, 247, 208])).toBe(true); // note far outside the first view
    expect(near(await px(280, -10), [252, 231, 243])).toBe(true); // ellipse fill
    expect(near(await px(210, -205), [219, 234, 254], 8)).toBe(true); // rectangle fill (near its left edge, away from the label)
    expect(near(await px(vb.x + 4, vb.y + 4), [255, 255, 255])).toBe(true); // white background and padding
    expect(await verify.evaluate(() => window.__nonWhite())).toBeGreaterThan(5000);
    // exporting changed nothing: same document, same view, no undo entry
    expect(JSON.stringify(await objectsOf(page))).toBe(before.objs);
    expect(await viewportOf(page)).toEqual(before.vp);
    expect(await page.getByTestId('undo').isDisabled()).toBe(before.undo);
    await context.close();
  });

  test('SVG: well-formed, genuine vector elements and real text, escaped, with no script, image or external reference', async ({ browser }) => {
    const { s } = await sampleBoard();
    const { context, page } = await openEvalBoard(browser, s);
    await openExport(page, { format: 'svg' });
    const svg = await download(page, 'board');
    expect(svg.filename).toMatch(/\.svg$/);
    const text = svg.bytes.toString('utf8');
    const report = await page.evaluate((t) => {
      const doc = new DOMParser().parseFromString(t, 'image/svg+xml');
      const q = (sel) => doc.querySelectorAll(sel).length;
      return { error: doc.querySelector('parsererror')?.textContent ?? null, root: doc.documentElement.nodeName, rects: q('rect'), ellipses: q('ellipse'), lines: q('line'), polygons: q('polygon'), texts: [...doc.querySelectorAll('text')].map((n) => n.textContent), scripts: q('script,image,foreignObject,use,a'), dashed: q('[stroke-dasharray]') };
    }, text);
    expect(report.error).toBeNull(); expect(report.root).toBe('svg');
    expect(report.rects).toBeGreaterThanOrEqual(6); expect(report.ellipses).toBe(1); expect(report.lines).toBe(1); expect(report.polygons).toBe(1); expect(report.dashed).toBe(1); expect(report.scripts).toBe(0);
    expect(report.texts).toEqual(expect.arrayContaining(['Plan ✓ <&> "Q"', 'Zażółć gęślą 日本語', 'second line', '<b>x</b> & "q"', 'Rectangle', 'Round', 'Free text, free spirit', 'far away']));
    expect(text).not.toMatch(/<script|javascript:|data:image|xlink:href|token|eval_token/i);
    // the frame is drawn before its child, the child before the connector
    expect(text.indexOf('Plan ✓')).toBeLessThan(text.indexOf('Zażółć'));
    await context.close();
  });

  test('PDF: a valid document whose embedded picture decodes and shows the board; page orientation fits the content', async ({ browser }) => {
    const { s } = await sampleBoard();
    const { context, page } = await openEvalBoard(browser, s);
    await openExport(page, { format: 'pdf' });
    const pdf = await download(page, 'board');
    expect(pdf.filename).toMatch(/\.pdf$/);
    const str = pdf.bytes.toString('latin1');
    expect(str.startsWith('%PDF-1.4')).toBe(true); expect(str.trimEnd().endsWith('%%EOF')).toBe(true);
    const start = Number(/startxref\n(\d+)\n%%EOF/.exec(str)[1]);
    expect(str.slice(start, start + 4)).toBe('xref');
    const rows = str.slice(start).split('\n').slice(3, 9);
    rows.forEach((row, i) => { const off = Number(row.slice(0, 10)); expect(str.slice(off, off + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`); });
    const media = /\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/.exec(str);
    expect(Number(media[1])).toBeGreaterThan(Number(media[2])); // this board is wider than tall: landscape
    const dim = /\/Width (\d+) \/Height (\d+)/.exec(str);
    const at = str.indexOf('stream\n') + 7; const len = Number(/\/Length (\d+)/.exec(str)[1]);
    const jpeg = pdf.bytes.subarray(at, at + len);
    expect([jpeg[0], jpeg[1], jpeg[len - 2], jpeg[len - 1]]).toEqual([0xff, 0xd8, 0xff, 0xd9]);
    const verify = await context.newPage(); await verify.goto('about:blank');
    const dims = await decode(verify, jpeg, 'image/jpeg');
    expect(dims).toEqual({ w: Number(dim[1]), h: Number(dim[2]) });
    expect(dims.w).toBeGreaterThan(1000);
    expect(await verify.evaluate(() => window.__nonWhite())).toBeGreaterThan(5000);
    await context.close();
  });

  test('selected objects: only the selection (a frame brings its contents, a connector needs both ends); the scope is disabled without a selection', async ({ browser }) => {
    const { s, ids } = await sampleBoard();
    const { context, page } = await openEvalBoard(browser, s);
    await page.getByTestId('export-tool').click();
    await expect(page.getByTestId('export-scope-selection')).toBeDisabled();
    await page.getByTestId('export-cancel').click();
    await page.getByTestId('zoom-fit').click();
    // the ellipse and the rectangle (two objects, no connector between them)
    const objs = await objectsOf(page);
    const r = objs.find((o) => o.id === ids.r);
    await clickWorld(page, r.x + r.w - 10, r.y + r.h - 10);
    await clickWorld(page, 280, -20, { modifiers: ['Shift'] });
    await openExport(page, { format: 'svg', scope: 'selection' });
    await expect(page.getByTestId('export-scope-selection')).toBeChecked();
    const svg = (await download(page, 'selection')).bytes.toString('utf8');
    expect(svg).toContain('>Rectangle<'); expect(svg).toContain('>Round<');
    expect(svg).not.toContain('far away'); expect(svg).not.toContain('Free text'); expect(svg).not.toContain('<line');
    const vb = viewBoxOf(svg); expect(vb.w).toBeLessThan(500); // cropped to the selection plus padding
    await context.close();
  });

  test('an empty board explains itself and downloads nothing, and Cancel makes no file', async ({ browser }) => {
    const s = await newEvalSession();
    const { context, page } = await openEvalBoard(browser, s);
    let downloads = 0; page.on('download', () => { downloads++; });
    await openExport(page, { format: 'png' });
    await page.getByTestId('export-run').click();
    await expect(page.getByTestId('export-error')).toContainText('empty');
    await page.getByTestId('export-cancel').click();
    await expect(page.getByTestId('export-dialog')).toHaveCount(0);
    await page.waitForTimeout(300);
    expect(downloads).toBe(0);
    await context.close();
  });

  test('cancelling while the file is being made produces no download and no success message', async ({ browser }) => {
    const { s } = await sampleBoard();
    const { context, page } = await openEvalBoard(browser, s);
    await page.evaluate(() => { const orig = HTMLCanvasElement.prototype.toBlob; HTMLCanvasElement.prototype.toBlob = function (...a) { setTimeout(() => orig.apply(this, a), 2500); }; });
    let downloads = 0; page.on('download', () => { downloads++; });
    await openExport(page, { format: 'png' });
    await page.getByTestId('export-run').click();
    await expect(page.getByTestId('export-working')).toBeVisible();
    await page.getByTestId('export-cancel').click();
    await expect(page.getByTestId('export-dialog')).toHaveCount(0);
    await page.waitForTimeout(3500);
    expect(downloads).toBe(0);
    await context.close();
  });

  test('a 2,000-object board exports: SVG with every object, PNG scaled to the safe pixel limit, in reasonable time', async ({ browser }) => {
    test.setTimeout(300_000);
    const s = await newEvalSession();
    let next = 0;
    await Promise.all(Array.from({ length: 10 }, async () => { for (;;) { const i = next++; if (i >= 2000) return; await mk(s, { type: i % 3 === 0 ? 'rect' : 'sticky', x: (i % 50) * 220 - 2000, y: Math.floor(i / 50) * 200 - 1500, w: 180, h: 150, text: `Note ${i} ✓` }); } }));
    const { context, page } = await openEvalBoard(browser, s);
    await expect.poll(async () => (await objectsOf(page)).length, { timeout: 60_000 }).toBe(2000);
    await openExport(page, { format: 'svg' });
    const t0 = Date.now();
    const svg = await download(page, 'large');
    const text = svg.bytes.toString('utf8');
    expect((text.match(/>Note \d+ ✓</g) ?? []).length).toBe(2000);
    expect(Date.now() - t0).toBeLessThan(30_000);
    await page.getByTestId('export-cancel').click();
    await openExport(page, { format: 'png', scale: 2 });
    const png = await download(page, 'large');
    const { w, h } = pngSize(png.bytes);
    expect(w).toBeLessThanOrEqual(8192); expect(h).toBeLessThanOrEqual(8192); expect(w * h).toBeLessThanOrEqual(16_000_000 * 1.001);
    await expect(page.getByTestId('export-success')).toContainText('reduced');
    await context.close();
  });

  test('anyone who can open the board can export (a viewer too); once access is removed the export button is gone', async ({ browser }) => {
    const owner = await createUser('expowner'); const boardId = await createBoard(owner, 'Export access');
    const viewer = await createUser('expviewer'); await addMember(owner, viewer, 'viewer');
    const o = await openBoard(browser, owner, boardId);
    const v = await openBoard(browser, viewer, boardId);
    await expect(v.page.getByTestId('export-tool')).toBeVisible();
    // create something to export, as the owner, through the canvas helpers' own path (the board must not be empty)
    await o.page.getByTestId('tool-sticky').click(); const box = await o.page.getByTestId('canvas-container').boundingBox(); await o.page.mouse.click(box.x + 300, box.y + 300); await o.page.keyboard.type('hello'); await o.page.keyboard.press('Escape');
    await expect.poll(async () => (await objectsOf(v.page)).length).toBeGreaterThan(0);
    await openExport(v.page, { format: 'svg' });
    const file = await download(v.page, 'viewer');
    expect(file.bytes.toString('utf8')).toContain('hello');
    await v.page.getByTestId('export-cancel').click();
    await removeWorkspaceMember(owner, viewer);
    await expect(v.page.getByTestId('export-tool')).toHaveCount(0, { timeout: 25_000 });
    await o.context.close(); await v.context.close();
  });

  test('phone layout: Export is in the toolbar and the More menu (not the header), the dialog fits the screen, and the export code is only loaded when the dialog opens', async ({ browser }) => {
    const { s } = await sampleBoard();
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const requests = []; context.on('request', (r) => requests.push(r.url()));
    const { page } = await openEvalBoard(browser, s, 'owner', { context });
    expect(requests.some((u) => /ExportDialog|export/i.test(path.basename(new URL(u).pathname)))).toBe(false);
    await expect(page.getByTestId('export-button')).toBeHidden();
    await page.getByTestId('header-more').click();
    await page.getByTestId('more-export').click();
    await expect(page.getByTestId('export-dialog')).toBeVisible();
    expect(requests.some((u) => /ExportDialog/.test(u))).toBe(true);
    if (process.env.E2E_EXPORT_DIR) { await page.waitForTimeout(300); await page.screenshot({ path: path.join(OUT, 'dialog-phone.png') }); }
    const box = await page.getByRole('dialog').boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(390); expect(box.y + box.height).toBeLessThanOrEqual(844);
    await expect(page.getByTestId('export-run')).toBeInViewport();
    expect((await boardState(page)).viewport.scale).toBeGreaterThan(0);
    await context.close();
  });

  test('an export that finishes after access was revoked produces no download', async ({ browser }) => {
    const owner = await createUser('exprevoke'); const boardId = await createBoard(owner, 'Revoked export');
    const editor = await createUser('exprevokee'); await addMember(owner, editor, 'editor');
    const o = await openBoard(browser, owner, boardId); const e = await openBoard(browser, editor, boardId);
    await o.page.getByTestId('tool-sticky').click(); const box = await o.page.getByTestId('canvas-container').boundingBox(); await o.page.mouse.click(box.x + 300, box.y + 300); await o.page.keyboard.type('private note'); await o.page.keyboard.press('Escape');
    await expect.poll(async () => (await objectsOf(e.page)).length).toBeGreaterThan(0);
    await e.page.evaluate(() => { const orig = HTMLCanvasElement.prototype.toBlob; HTMLCanvasElement.prototype.toBlob = function (...a) { setTimeout(() => orig.apply(this, a), 6000); }; });
    let downloads = 0; e.page.on('download', () => { downloads++; });
    await openExport(e.page, { format: 'png' });
    await e.page.getByTestId('export-run').click();
    await expect(e.page.getByTestId('export-working')).toBeVisible();
    await removeWorkspaceMember(owner, editor);
    await expect(e.page.getByTestId('export-dialog')).toHaveCount(0, { timeout: 25_000 }); // the dialog goes with the access
    await e.page.waitForTimeout(7000);
    expect(downloads).toBe(0);
    await o.context.close(); await e.context.close();
  });
});
