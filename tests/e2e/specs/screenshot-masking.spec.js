import { expect, test } from '@playwright/test';
import { maskSecrets } from '../lib/mask.mjs';
import { createBoard, createUser, signIn } from '../lib/helpers.js';

// The capture script masks every token-like run before it takes a screenshot. This checks that against the REAL share dialog
// (isolated test data in mirro_test_db): the generated join link must be fully masked and nothing token-like may remain visible.
test('the real share dialog shows no part of the join token after masking', async ({ page }) => {
  const owner = await createUser('mask');
  const boardId = await createBoard(owner, 'Masking board');
  await signIn(page, owner);
  await page.goto(`/board/${boardId}`);
  await page.getByTestId('share-button').click();
  await page.getByRole('button', { name: 'Generate link' }).click();
  await page.getByTestId('created-link').waitFor();
  const before = await page.getByTestId('created-link').evaluate((el) => (el.value ?? el.textContent ?? '') + el.innerHTML);
  expect(before).toMatch(/[A-Za-z0-9_-]{20,}/); // the dialog really did show a long token before masking
  await maskSecrets(page);
  const visible = await page.evaluate(() => document.body.innerText + ' ' + [...document.querySelectorAll('input, textarea')].map((e) => e.value).join(' '));
  expect(visible).not.toMatch(/[A-Za-z0-9_-]{20,}/);
  expect(visible).toContain('/join/');
});
