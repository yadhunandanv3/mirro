import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { addSticky, createBoard, createUser, signIn } from '../lib/helpers.js';
import { FAKE, NONE } from '../lib/fakeSpeech.js';

/** Phase 10 screenshots of the voice note panel. Only with E2E_SHOT_DIR=<folder outside the repository>; synthetic accounts and notes only (controlled recognizer, no microphone). */
const dir = process.env.E2E_SHOT_DIR;
test.skip(!dir, 'set E2E_SHOT_DIR to capture the Phase 10 screenshots');
const shot = async (page, name) => { fs.mkdirSync(dir, { recursive: true }); await page.waitForTimeout(450); await page.screenshot({ path: path.join(dir, `${name}.png`) }); };
const sp = (page, fn, ...args) => page.evaluate(([f, a]) => window.__sp[f](...a), [fn, args]);

test('voice panel states on desktop and phone', async ({ browser }) => {
  test.setTimeout(180_000);
  const owner = await createUser('shotvoice');
  const boardId = await createBoard(owner, 'Sprint planning');
  for (const [name, vp, speech] of [['desktop', { width: 1366, height: 768 }, true], ['phone', { width: 390, height: 844 }, true], ['unsupported', { width: 1366, height: 768 }, false]]) {
    const context = await browser.newContext({ viewport: vp });
    await context.addInitScript(speech ? FAKE : NONE);
    const page = await context.newPage();
    await signIn(page, owner);
    await page.goto(`/board/${boardId}`);
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
    if (name === 'desktop') { await addSticky(page, 400, 200, 'Review the roadmap'); await addSticky(page, 640, 260, 'Book the offsite'); }
    await page.getByTestId('voice-button').click();
    await shot(page, `${name}-1-ready`);
    if (!speech) { await shot(page, `${name}-2-unsupported`); await context.close(); continue; }
    await page.getByTestId('voice-start').click();
    await shot(page, `${name}-2-requesting`);
    await sp(page, 'audio'); await sp(page, 'say', [['Ask finance for the', true], [' updated budget numb', false]]);
    await shot(page, `${name}-3-listening`);
    await page.getByTestId('voice-stop').click(); await sp(page, 'say', [['Ask finance for the updated budget numbers', true]]); await sp(page, 'end');
    await shot(page, `${name}-4-transcript`);
    await page.getByTestId('voice-create').click();
    await expect(page.getByTestId('voice-success')).toBeVisible();
    await shot(page, `${name}-5-success`);
    await page.getByTestId('voice-done').click(); await page.waitForTimeout(300);
    await shot(page, `${name}-6-note-on-board`);
    await page.getByTestId('voice-button').click(); await page.getByTestId('voice-start').click(); await sp(page, 'fail', 'not-allowed');
    await shot(page, `${name}-7-permission-denied`);
    await context.close();
  }
});
