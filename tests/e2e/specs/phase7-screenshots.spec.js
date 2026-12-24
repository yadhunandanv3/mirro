import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { addMember, addSticky, clickWorld, createBoard, createUser, drawShape, expectObjects, expectSaved, objectsOf, openBoard, press } from '../lib/helpers.js';

/** Real screenshots of the running app for docs/screenshots/phase7/. Sample content is a fictional sprint board. */
const OUT = path.resolve('docs/screenshots/phase7');
fs.mkdirSync(OUT, { recursive: true });
const shot = (page, name, options = {}) => page.screenshot({ path: path.join(OUT, name), ...options });
const versionRow = (page, name) => page.locator('[data-testid=history-version]').filter({ hasText: new RegExp(`^\\s*${name}`) });
const openHistory = async (page) => {
  if (!(await page.getByTestId('history-panel').isVisible())) await page.getByTestId('history-button').click();
  await expect(page.getByTestId('history-panel')).toBeVisible();
};
async function frame(page, title, x, y, w, h) {
  const id = await drawShape(page, 'frame', { x, y }, { x: x + w, y: y + h });
  await expect(page.getByTestId('text-editor')).toBeFocused();
  await page.keyboard.type(title);
  await press(page, 'Enter');
  await expect.poll(async () => (await objectsOf(page)).find((o) => o.id === id).text).toBe(title);
}
async function saveVersion(page, name) {
  await openHistory(page);
  await page.getByTestId('history-name').fill(name);
  await page.getByTestId('history-save').click();
  await expect(versionRow(page, name)).toBeVisible();
}
const tidy = async (page) => {
  await page.keyboard.press('Escape');
  await page.mouse.click(page.viewportSize().width * 0.4, 45);
  await page.waitForTimeout(250);
};

test('phase 7 screenshots', async ({ browser }) => {
  test.setTimeout(300_000);
  const owner = await createUser('olivia');
  const editor = await createUser('edgar');
  const viewer = await createUser('vera');
  await addMember(owner, editor, 'editor');
  await addMember(owner, viewer, 'viewer');
  const boardId = await createBoard(owner, 'Sprint 15 planning');
  const a = await openBoard(browser, owner, boardId);
  const b = await openBoard(browser, editor, boardId);

  // a realistic board: three frames with notes
  await frame(a.page, 'Backlog', 90, 110, 270, 400);
  await frame(a.page, 'This sprint', 400, 110, 270, 400);
  await frame(a.page, 'Done', 710, 110, 270, 400);
  await addSticky(a.page, 225, 230, 'Checkout redesign');
  await addSticky(a.page, 535, 230, 'Fix login timeout');
  await addSticky(a.page, 535, 420, 'Search relevance');
  await addSticky(a.page, 845, 230, 'Release notes');
  await expectObjects(b.page, (l) => l.length === 7);
  await expectSaved(a.page);
  await saveVersion(a.page, 'Sprint 15 kickoff');

  // the board moves on: more notes, a note removed, then a named checkpoint
  await addSticky(a.page, 225, 420, 'Onboarding emails');
  await addSticky(b.page, 845, 420, 'Mobile nav bug');
  await expectObjects(a.page, (l) => l.length === 9);
  const release = (await objectsOf(a.page)).find((o) => o.text === 'Release notes');
  await clickWorld(a.page, release.x + 60, release.y + 60);
  await press(a.page, 'Delete');
  await expectObjects(a.page, (l) => l.length === 8);
  await expectSaved(a.page);
  await saveVersion(a.page, 'Mid-sprint checkpoint');

  await a.page.waitForTimeout(4500); // let the "saved" toasts disappear before taking pictures
  // ---- 01 / 02 / 03 ------------------------------------------------------------------------------------------------
  await tidy(a.page);
  await shot(a.page, '01-history-panel.png');
  await a.page.getByTestId('history-name').fill('Before the demo');
  await a.page.waitForTimeout(150);
  await shot(a.page, '02-save-version.png');
  await a.page.getByTestId('history-save').click();
  await expect(versionRow(a.page, 'Before the demo')).toBeVisible();
  await a.page.waitForTimeout(4500);
  await shot(a.page, '03-version-list.png');

  // ---- 04: restore confirmation ---------------------------------------------------------------------------------------
  await versionRow(a.page, 'Sprint 15 kickoff').getByTestId('history-restore').click();
  await expect(a.page.getByTestId('history-confirm')).toBeVisible();
  await a.page.waitForTimeout(250);
  await shot(a.page, '04-restore-confirmation.png');
  await a.page.getByTestId('history-confirm-restore').click();
  await expect(a.page.getByTestId('history-confirm')).toHaveCount(0);

  // ---- 05 / 06: the restored board, for both people ---------------------------------------------------------------------
  await expectObjects(a.page, (l) => l.length === 7 && l.some((o) => o.text === 'Release notes'));
  await expectObjects(b.page, (l) => l.length === 7 && l.some((o) => o.text === 'Release notes'));
  await tidy(a.page);
  await expect(a.page.getByTestId('history-restored-note')).toBeVisible();
  await shot(a.page, '05-restored-board.png');
  await b.page.getByTestId('history-button').click();
  await tidy(b.page);
  const left = (await shot(a.page, '.tmp-left.png')) && fs.readFileSync(path.join(OUT, '.tmp-left.png'));
  const right = (await shot(b.page, '.tmp-right.png')) && fs.readFileSync(path.join(OUT, '.tmp-right.png'));
  const composite = await browser.newPage({ viewport: { width: 2580, height: 780 } });
  await composite.setContent(`<body style="margin:0;background:#e2e8f0;font-family:Inter,Segoe UI,sans-serif"><div style="display:flex;gap:20px;padding:20px"><figure style="margin:0"><figcaption style="padding:0 0 8px;font-weight:600;color:#334155">Olivia (owner): restored "Sprint 15 kickoff"</figcaption><img style="width:1260px;border:1px solid #94a3b8" src="data:image/png;base64,${left.toString('base64')}"></figure><figure style="margin:0"><figcaption style="padding:0 0 8px;font-weight:600;color:#334155">Edgar (editor, second browser): the same restored board, live</figcaption><img style="width:1260px;border:1px solid #94a3b8" src="data:image/png;base64,${right.toString('base64')}"></figure></div></body>`);
  await shot(composite, '06-two-browsers-restored.png', { fullPage: true });
  fs.rmSync(path.join(OUT, '.tmp-left.png'));
  fs.rmSync(path.join(OUT, '.tmp-right.png'));
  await composite.close();

  // ---- 07: undo restore, with the warning about newer changes ---------------------------------------------------------------
  await addSticky(b.page, 225, 420, 'Added after the restore');
  await expectObjects(a.page, (l) => l.length === 8);
  await a.page.getByTestId('history-undo-restore').click();
  await expect(a.page.getByTestId('history-confirm-warning')).toBeVisible();
  await a.page.waitForTimeout(250);
  await shot(a.page, '07-undo-restore.png');
  await a.page.getByTestId('history-confirm-restore').click();
  await expect(a.page.getByTestId('history-confirm')).toHaveCount(0);
  await expectObjects(a.page, (l) => l.length === 8 && !l.some((o) => o.text === 'Added after the restore'));

  // ---- 08: a viewer sees the history but cannot save or restore ------------------------------------------------------------------
  const v = await openBoard(browser, viewer, boardId);
  await openHistory(v.page);
  await expect(v.page.getByTestId('history-readonly')).toBeVisible();
  await v.page.waitForTimeout(300);
  await shot(v.page, '08-viewer-history-read-only.png');
  await v.context.close();

  // ---- 09: offline work across a restore: the recovery banner after reconnecting ----------------------------------------------------
  await b.context.setOffline(true);
  await expect(b.page.getByTestId('connection-status')).toHaveAttribute('data-state', /offline|reconnecting/, { timeout: 15_000 });
  await addSticky(b.page, 845, 420, 'Written while offline');
  await openHistory(a.page);
  await versionRow(a.page, 'Sprint 15 kickoff').getByTestId('history-restore').click();
  await a.page.getByTestId('history-confirm-restore').click();
  await expect(a.page.getByTestId('history-confirm')).toHaveCount(0);
  await b.context.setOffline(false);
  await expect(b.page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected', { timeout: 30_000 });
  await expect(b.page.getByTestId('recovery-banner')).toBeVisible({ timeout: 15_000 });
  await expectSaved(b.page);
  await b.page.getByTestId('history-close').click({ timeout: 2000 }).catch(() => {});
  await b.page.waitForTimeout(400);
  await shot(b.page, '09-offline-reconnected.png');

  fs.writeFileSync(
    path.join(OUT, 'README.md'),
    `# Phase 7 screenshots (version history)

Made by \`tests/e2e/specs/phase7-screenshots.spec.js\` from the running app (headless Edge, fictional "Sprint 15 planning" board). No AI provider is involved. No tokens, passwords or share links appear.

| File | Shows |
|---|---|
| 01-history-panel.png | The History panel: save form and the version list (Saved and Automatic versions) |
| 02-save-version.png | Naming a version before saving it |
| 03-version-list.png | The list after saving: newest first, with badge, creator, time and object count |
| 04-restore-confirmation.png | The confirmation: everyone sees the restored board; a copy of the current board is saved first |
| 05-restored-board.png | The board after restoring "Sprint 15 kickoff", with the Undo restore box |
| 06-two-browsers-restored.png | Two browsers: the restore reaches the second person live |
| 07-undo-restore.png | Undo restore with the warning that newer changes will be replaced |
| 08-viewer-history-read-only.png | A viewer sees the list but has no save form and no Restore buttons |
| 09-offline-reconnected.png | A device that worked offline during a restore: merged, with the recovery-copy notice |
`,
  );
  await a.context.close();
  await b.context.close();
});
