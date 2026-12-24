/**
 * Developer utility: drives the running app (npm run dev) in Edge and saves screenshots to docs/screenshots.
 * Usage: node tests/e2e/capture-screenshots.mjs   (the app must be running; it registers a demo user)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { chromium } from '@playwright/test';

const base = process.env.MIRRO_URL ?? 'http://localhost:5173';
const out = new URL('../../docs/screenshots/', import.meta.url);
fs.mkdirSync(out, { recursive: true });
import { maskSecrets } from './lib/mask.mjs';
const shot = async (page, name) => {
  await maskSecrets(page);
  await page.screenshot({ path: new URL(`${name}.png`, out).pathname.replace(/^\/([A-Za-z]:)/, '$1') });
};

const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  await page.goto(`${base}/login`);
  await shot(page, '01-login');
  await page.goto(`${base}/register`);
  await page.getByRole('button', { name: 'Create account' }).click(); // shows the validation messages
  await shot(page, '02-register-validation');

  const email = `demo-${crypto.randomBytes(3).toString('hex')}@example.com`;
  await page.getByLabel('Full name').fill('Dana Demo');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill('demo-password-123');
  await page.getByLabel('Confirm password').fill('demo-password-123');
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByText('No boards yet').waitFor();
  await shot(page, '03-dashboard-empty');

  for (const title of ['Sprint retrospective', 'URL shortener architecture', 'User journey map']) {
    await page.getByRole('button', { name: 'New board' }).click();
    await page.getByLabel('Board name').fill(title);
    await page.getByRole('button', { name: 'Create board' }).click();
    await page.getByTestId('board-title').waitFor();
    if (title === 'URL shortener architecture') await shot(page, '05-board-page');
    await page.getByRole('link', { name: 'Back to dashboard' }).click();
    await page.getByTestId('board-card').filter({ hasText: title }).waitFor();
  }
  await shot(page, '04-dashboard');

  await page.getByTestId('board-card').filter({ hasText: 'URL shortener architecture' }).getByRole('link', { name: /Open board/ }).click();
  await page.getByTestId('share-button').click();
  await page.getByRole('button', { name: 'Generate link' }).click();
  await page.getByTestId('created-link').waitFor();
  await shot(page, '06-share-dialog');
  await page.keyboard.press('Escape');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}/`);
  await page.getByTestId('board-card').first().waitFor();
  await shot(page, '07-dashboard-mobile');
  console.log('Saved screenshots to docs/screenshots');
} finally {
  await browser.close();
}
